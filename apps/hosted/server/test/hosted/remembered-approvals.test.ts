import { expect } from "@effect/vitest";
import { HostedApi } from "@executor-js/hosted-server/contracts";
import { OrganizationId } from "@executor-js/hosted-server/organization";
import { hostedTestHostWithApps, tests } from "@executor-js/lab";
import { REMEMBERED_APPROVAL_TTL_MS, RememberedApprovalSummary } from "@executor-js/mcp/browser";
import { Effect, Redacted, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import declarations from "./remembered-approvals.verifies.ts";

const post = (path: string, data?: unknown) =>
  data === undefined
    ? HttpClientRequest.post(path)
    : HttpClientRequest.post(path).pipe(HttpClientRequest.bodyJsonUnsafe(data));

const put = (path: string, data: unknown) =>
  HttpClientRequest.put(path).pipe(HttpClientRequest.bodyJsonUnsafe(data));

const send = (client: HttpClient.HttpClient, request: HttpClientRequest.HttpClientRequest) =>
  client.execute(request).pipe(
    Effect.flatMap((response) =>
      Effect.map(response.text, (text) => ({
        status: response.status,
        session: response.headers["mcp-session-id"],
        text,
      })),
    ),
    Effect.scoped,
  );

const json = <A>(
  client: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
  schema: Schema.Decoder<A>,
  status = 200,
) =>
  Effect.gen(function* () {
    const answer = yield* send(client, request);
    expect(answer.status, `${request.method} ${request.url.split("?")[0]}`).toBe(status);
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(answer.text);
  });

const appSource = `import { defineApp, defineProvider, mutation, object, router, secrets, string } from "apps";
import { always, human } from "apps/operations/approval";
const service = defineProvider({
  name: "Hosted Remember Service",
  auth: { key: secrets({ label: "Key", fields: object({ token: string() }) }) },
});
export default defineApp({ user: { accounts: { service } } }, async (ctx) => ({
  tools: router({
    publish: mutation(
      { input: object({ label: string() }), approval: always() },
      async (_, input) => ({ published: input.label, account: ctx.user.accounts.service.id }),
    ),
    sensitive: mutation(
      { input: object({ label: string() }), approval: human() },
      async (_, input) => ({ sensitive: input.label }),
    ),
  }),
}));
`;

const PendingMcp = Schema.Struct({
  status: Schema.Literal("approval-required"),
  requestId: Schema.String,
  approvalUrl: Schema.String,
});
const CompletedMcp = Schema.Struct({
  status: Schema.Literal("completed"),
  execution: Schema.Struct({
    ok: Schema.Boolean,
    value: Schema.optionalKey(Schema.Unknown),
  }),
});
const expectPending = (value: unknown) => {
  expect(value).toMatchObject({ status: "approval-required" });
  return Schema.decodeUnknownSync(PendingMcp)(value);
};
const expectCompleted = (value: unknown) => {
  expect(value).toMatchObject({ status: "completed" });
  return Schema.decodeUnknownSync(CompletedMcp)(value);
};
const PendingView = Schema.Struct({
  status: Schema.Literal("pending"),
  appName: Schema.optionalKey(Schema.String),
  remember: Schema.optionalKey(
    Schema.Struct({
      ttlMs: Schema.Literal(REMEMBERED_APPROVAL_TTL_MS),
      app: Schema.String,
      tool: Schema.String,
      connection: Schema.optionalKey(Schema.String),
      accounts: Schema.Array(Schema.String),
    }),
  ),
  request: Schema.Struct({
    status: Schema.Literals(["approval-required", "input-required"]),
    requestId: Schema.String,
    human: Schema.optionalKey(Schema.Literal(true)),
  }),
});
const RememberedList = Schema.Array(RememberedApprovalSummary);

const protocol = "2025-06-18";
const rpc = (message: object, session?: string, path = "/mcp?elicitation_mode=browser") =>
  post(path, { jsonrpc: "2.0", ...message }).pipe(
    HttpClientRequest.setHeaders({
      accept: "application/json, text/event-stream",
      ...(session === undefined
        ? {}
        : { "mcp-session-id": session, "mcp-protocol-version": protocol }),
    }),
  );

const makeMcpSession = (client: HttpClient.HttpClient, path: string) =>
  Effect.gen(function* () {
    const init = yield* send(
      client,
      rpc(
        {
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: protocol,
            capabilities: {},
            clientInfo: { name: "Hosted remember test", version: "1" },
          },
        },
        undefined,
        path,
      ),
    );
    expect(init.status, `init response: ${init.text}`).toBe(200);
    const session = init.session;
    yield* send(client, rpc({ method: "notifications/initialized" }, session, path));
    let id = 1;
    return (name: string, args: unknown) =>
      Effect.gen(function* () {
        const answer = yield* send(
          client,
          rpc({ id: ++id, method: "tools/call", params: { name, arguments: args } }, session, path),
        );
        expect(answer.status).toBe(200);
        const message = answer.text
          .split("\n")
          .map((line) => line.replace(/^data:\s*/u, ""))
          .find((line) => line.startsWith("{"));
        const decoded = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Struct({ result: Schema.Struct({ structuredContent: Schema.Unknown }) }),
          ),
        )(message);
        return decoded.result.structuredContent;
      });
  });

tests(declarations, {
  "mint-reuse-and-revoke": () =>
    Effect.gen(function* () {
      const host = yield* hostedTestHostWithApps;
      const api = yield* host.api(HostedApi);
      const organization = yield* Schema.decodeUnknownEffect(OrganizationId)(host.organization.id);
      const release = yield* api.framework.release({ params: { organization } });
      const app = yield* api.apps.deploy({
        params: { organization },
        payload: {
          name: "Hosted Remember",
          files: [
            { path: "index.ts", content: appSource },
            {
              path: "package.json",
              content: JSON.stringify({ type: "module", dependencies: { apps: release.version } }),
            },
          ],
        },
      });
      const connection = yield* api.appAccounts.userConnect({
        params: { organization, app: app.id, requirement: "service" },
        payload: {},
      });
      const account = yield* api.accounts.submit({
        params: { organization, connection: connection.id },
        payload: { method: "key", label: "Hosted Account", fields: Redacted.make({ token: "k1" }) },
      });

      const browser = yield* host.http();
      const anonymous = yield* host.http({ credential: "none" });
      const bearer = anonymous.pipe(
        HttpClient.mapRequest(
          HttpClientRequest.bearerToken(Redacted.value(host.administratorCredential)),
        ),
      );
      const orgPrefix = `/api/organizations/${organization}`;
      const rememberedPath = `${orgPrefix}/remembered-approvals`;

      const foreignBrowser = yield* host.http({ origin: "https://evil.example" });
      expect((yield* send(bearer, HttpClientRequest.get(rememberedPath))).status).toBe(401);
      expect((yield* send(bearer, HttpClientRequest.delete(rememberedPath))).status).toBe(401);
      expect((yield* send(foreignBrowser, HttpClientRequest.delete(rememberedPath))).status).toBe(
        403,
      );
      expect(
        (yield* send(
          browser,
          HttpClientRequest.get(rememberedPath).pipe(
            HttpClientRequest.setHeader("sec-fetch-site", "cross-site"),
          ),
        )).status,
      ).toBe(403);

      const mcpClient = (yield* HttpClient.HttpClient.pipe(
        Effect.provide(FetchHttpClient.layer),
      )).pipe(
        HttpClient.mapRequest((req) =>
          req.pipe(
            HttpClientRequest.prependUrl(host.baseUrl),
            HttpClientRequest.bearerToken(Redacted.value(host.administratorCredential)),
          ),
        ),
      );
      const call = yield* makeMcpSession(mcpClient, "/mcp?elicitation_mode=browser");
      const approvalPath = (approvalUrl: string, requestId: string) =>
        `/api/mcp/approvals/${encodeURIComponent(requestId)}${new URL(approvalUrl).search}`;

      const humanPending = expectPending(
        yield* call("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].sensitive({ label: "h" })`,
        }),
      );
      const humanPath = approvalPath(humanPending.approvalUrl, humanPending.requestId);
      const humanView = yield* json(browser, HttpClientRequest.get(humanPath), PendingView);
      expect(humanView.request.human).toBe(true);
      expect(humanView.remember).toBeUndefined();
      yield* json(
        browser,
        post(humanPath, { response: { action: "accept", content: {} }, remember: true }),
        Schema.Struct({ status: Schema.Literal("answered") }),
      );
      yield* call("resume", { requestId: humanPending.requestId });
      expect(yield* json(browser, HttpClientRequest.get(rememberedPath), RememberedList)).toEqual(
        [],
      );

      const declinePending = expectPending(
        yield* call("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].publish({ label: "no" })`,
        }),
      );
      const declinePath = approvalPath(declinePending.approvalUrl, declinePending.requestId);
      yield* json(
        browser,
        post(declinePath, { response: { action: "decline" }, remember: true }),
        Schema.Struct({ status: Schema.Literal("answered") }),
      );
      yield* call("resume", { requestId: declinePending.requestId });
      expect(yield* json(browser, HttpClientRequest.get(rememberedPath), RememberedList)).toEqual(
        [],
      );

      const mintPending = expectPending(
        yield* call("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].publish({ label: "first" })`,
        }),
      );
      const mintPath = approvalPath(mintPending.approvalUrl, mintPending.requestId);
      const mintView = yield* json(browser, HttpClientRequest.get(mintPath), PendingView);
      expect(mintView.remember).toMatchObject({
        ttlMs: REMEMBERED_APPROVAL_TTL_MS,
        app: app.slug,
        tool: "publish",
        accounts: ["Hosted Account"],
      });

      expect(
        (yield* send(
          bearer,
          post(mintPath, { response: { action: "accept", content: {} }, remember: true }),
        )).status,
      ).toBe(403);
      expect(
        (yield* send(
          browser,
          post(mintPath, { response: { action: "accept", content: {} }, remember: true }).pipe(
            HttpClientRequest.setHeader("sec-fetch-site", "cross-site"),
          ),
        )).status,
      ).toBe(403);

      yield* json(
        browser,
        post(mintPath, { response: { action: "accept", content: {} }, remember: true }),
        Schema.Struct({ status: Schema.Literal("answered") }),
      );
      const mintedDone = expectCompleted(
        yield* call("resume", { requestId: mintPending.requestId }),
      );
      expect(mintedDone.execution.ok).toBe(true);

      const listed = yield* json(browser, HttpClientRequest.get(rememberedPath), RememberedList);
      expect(listed).toHaveLength(1);
      const grant = listed[0]!;
      expect(grant.id).toMatch(/^rgnt_/u);
      expect(grant.appId).toBe(app.id);
      expect(grant.toolName).toBe("publish");

      const reused = expectCompleted(
        yield* call("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].publish({ label: "second" })`,
        }),
      );
      expect(reused.execution.ok).toBe(true);
      expect(reused.execution.value).toEqual({ published: "second", account: account.id });

      expect(
        (yield* send(browser, HttpClientRequest.delete(`${rememberedPath}/rgnt_0000000000000000`)))
          .status,
      ).toBe(404);
      expect(
        (yield* send(browser, HttpClientRequest.delete(`${rememberedPath}/${grant.id}`))).status,
      ).toBe(200);
      expect(
        (yield* send(browser, HttpClientRequest.delete(`${rememberedPath}/${grant.id}`))).status,
      ).toBe(404);

      const afterRevoke = expectPending(
        yield* call("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].publish({ label: "after-revoke" })`,
        }),
      );
      expect(afterRevoke.status).toBe("approval-required");

      const reMintPath = approvalPath(afterRevoke.approvalUrl, afterRevoke.requestId);
      yield* json(
        browser,
        post(reMintPath, { response: { action: "accept", content: {} }, remember: true }),
        Schema.Struct({ status: Schema.Literal("answered") }),
      );
      yield* call("resume", { requestId: afterRevoke.requestId });
      const revokedAll = yield* json(
        browser,
        HttpClientRequest.delete(rememberedPath),
        Schema.Struct({ revoked: Schema.Int }),
      );
      expect(revokedAll.revoked).toBe(1);
      expect(yield* json(browser, HttpClientRequest.get(rememberedPath), RememberedList)).toEqual(
        [],
      );
      const afterRevokeAll = expectPending(
        yield* call("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].publish({ label: "after-all" })`,
        }),
      );
      expect(afterRevokeAll.status).toBe("approval-required");
      const unlinkMintPath = approvalPath(afterRevokeAll.approvalUrl, afterRevokeAll.requestId);
      yield* json(
        browser,
        post(unlinkMintPath, { response: { action: "accept", content: {} }, remember: true }),
        Schema.Struct({ status: Schema.Literal("answered") }),
      );
      yield* call("resume", { requestId: afterRevokeAll.requestId });
      expect(
        (yield* json(browser, HttpClientRequest.get(rememberedPath), RememberedList)).length,
      ).toBe(1);
      yield* send(
        browser,
        HttpClientRequest.delete(`${orgPrefix}/apps/${app.id}/accounts/user/service/${account.id}`),
      );
      expect(yield* json(browser, HttpClientRequest.get(rememberedPath), RememberedList)).toEqual(
        [],
      );
      yield* json(
        browser,
        put(`${orgPrefix}/apps/${app.id}/accounts/user/service/${account.id}`, {}),
        Schema.Unknown,
      );
    }),
});
