import { expect } from "@effect/vitest";
import { localHost, tests } from "@executor-js/lab";
import { REMEMBERED_APPROVAL_TTL_MS, RememberedApprovalSummary } from "@executor-js/mcp/browser";
import { Effect, Fiber, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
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
    expect(answer.status, `${request.method} ${request.url.split("?")[0]}: ${answer.text}`).toBe(
      status,
    );
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(answer.text).pipe(
      Effect.mapError(
        (error) => new Error(`${request.method} ${request.url}: ${answer.text}\n${error.message}`),
      ),
    );
  });

const Redirect = Schema.Struct({ url: Schema.String });
const PendingMcp = Schema.Struct({
  status: Schema.Literal("approval-required"),
  requestId: Schema.String,
  approvalUrl: Schema.String,
});
const PendingInputMcp = Schema.Struct({
  status: Schema.Literal("input-required"),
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

const mainAppSource = (tag = "v1") => `import {
  defineApp,
  defineProvider,
  mutation,
  object,
  router,
  secrets,
  string,
} from "apps";
import { always, human } from "apps/operations/approval";

const service = defineProvider({
  name: "Remember Test Service",
  auth: {
    key: secrets({ label: "API Key", fields: object({ token: string() }) }),
  },
});

export default defineApp(
  { user: { accounts: { service } } },
  async (ctx) => ({
    tools: router({
      publish: mutation(
        { input: object({ label: string() }), approval: always() },
        async (_, input) => ({ published: input.label, tag: ${JSON.stringify(tag)}, account: ctx.user.accounts.service.id }),
      ),
      other: mutation(
        { input: object({ label: string() }), approval: always() },
        async (_, input) => ({ other: input.label, account: ctx.user.accounts.service.id }),
      ),
      sensitive: mutation(
        { input: object({ label: string() }), approval: human() },
        async (_, input) => ({ sensitive: input.label }),
      ),
      blocked: mutation(
        { input: object({ label: string() }), approval: () => "denied" },
        async (_, input) => ({ blocked: input.label }),
      ),
      askUser: mutation(
        { input: object({ label: string() }), approval: () => "approved" },
        async (callCtx, input) => {
          const answer = await callCtx.elicit({
            mode: "form",
            message: "Provide confirmation note",
            requestedSchema: {
              type: "object",
              properties: { note: { type: "string" } },
              required: ["note"],
            },
          });
          return { label: input.label, answer };
        },
      ),
    }),
  }),
);
`;

const secondAppSource = `import { defineApp, mutation, object, router, string } from "apps";
import { always } from "apps/operations/approval";
export default defineApp({}, async () => ({
  tools: router({
    publish: mutation(
      { input: object({ label: string() }), approval: always() },
      async (_, input) => ({ secondApp: input.label }),
    ),
  }),
}));
`;

const protocol = "2025-06-18";
const rpc = (message: object, session?: string, path = "/mcp") =>
  post(path, { jsonrpc: "2.0", ...message }).pipe(
    HttpClientRequest.setHeaders({
      accept: "application/json, text/event-stream",
      ...(session === undefined
        ? {}
        : { "mcp-session-id": session, "mcp-protocol-version": protocol }),
    }),
  );

const makeMcpSession = (client: HttpClient.HttpClient, path = "/mcp") =>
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
            clientInfo: { name: "Remember test agent", version: "1" },
          },
        },
        undefined,
        path,
      ),
    );
    expect(init.status).toBe(200);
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

const setupFixture = Effect.gen(function* () {
  const host = yield* localHost;
  const admin = yield* host.http();
  const browser = yield* host.http({ credential: "none", origin: host.baseUrl });
  const agent = yield* host.http({ credential: "none", cookies: "none" });

  const link = yield* json(admin, post("/auth/pair"), Redirect);
  const token = new URLSearchParams(new URL(link.url).hash.slice(1)).get("pair");
  yield* json(
    browser,
    post("/auth/exchange", { token }),
    Schema.Struct({ authenticated: Schema.Literal(true) }),
  );

  const { version } = yield* json(
    admin,
    HttpClientRequest.get("/api/framework/release"),
    Schema.Struct({ version: Schema.String }),
  );

  const deploy = (name: string, content: string, appId?: string) =>
    json(
      admin,
      post("/v1/apps/deploy", {
        owner: "local",
        ...(appId === undefined ? { name } : { app: appId }),
        files: [
          {
            path: "package.json",
            content: JSON.stringify({
              name: name.toLowerCase().replace(/[^a-z0-9]+/gu, "-"),
              type: "module",
              dependencies: { apps: version },
            }),
          },
          { path: "index.ts", content },
        ],
      }),
      Schema.Struct({ app: Schema.Struct({ id: Schema.String, slug: Schema.String }) }),
    ).pipe(Effect.map(({ app }) => app));

  const connectAccount = (appId: string, label: string, secret: string) =>
    Effect.gen(function* () {
      const started = yield* json(
        admin,
        post("/v1/account-connections", {
          owner: "local",
          target: { app: appId, requirement: "service", scope: "user" },
        }),
        Schema.Struct({ id: Schema.String }),
      );
      const saved = yield* json(
        admin,
        post("/v1/account-connections/submit", {
          connection: started.id,
          method: "key",
          label,
          fields: { token: secret },
        }),
        Schema.Struct({ id: Schema.String }),
      );
      return saved.id;
    });

  const reconnectAccount = (appId: string, accountId: string, label: string, secret: string) =>
    Effect.gen(function* () {
      const started = yield* json(
        admin,
        post("/v1/account-connections", {
          owner: "local",
          target: { app: appId, requirement: "service", scope: "user" },
          account: accountId,
        }),
        Schema.Struct({ id: Schema.String }),
      );
      yield* json(
        admin,
        post("/v1/account-connections/submit", {
          connection: started.id,
          method: "key",
          label,
          fields: { token: secret },
        }),
        Schema.Struct({ id: Schema.String }),
      );
    });

  const signInOAuth = (resource: string) =>
    Effect.gen(function* () {
      const redirect = "http://127.0.0.1:9/callback";
      const registered = yield* json(
        agent,
        post("/api/auth/oauth2/register", {
          client_name: "Remember test client",
          redirect_uris: [redirect],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        }),
        Schema.Struct({ client_id: Schema.String }),
        201,
      );
      const client = { client_id: registered.client_id, redirect_uri: redirect, resource };
      const query = new URLSearchParams({
        ...client,
        response_type: "code",
        scope: "mcp offline_access",
        state: "remember-test",
        code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
        code_challenge_method: "S256",
      });
      const opened = yield* json(
        browser,
        HttpClientRequest.get(`/api/auth/oauth2/authorize?${query}`).pipe(
          HttpClientRequest.setHeader("accept", "application/json"),
        ),
        Redirect,
      );
      const consent = yield* json(
        browser,
        post("/api/auth/oauth2/consent", {
          accept: true,
          oauth_query: new URL(opened.url, host.baseUrl).search.slice(1),
        }),
        Redirect,
      );
      const exchanged = yield* json(
        agent,
        HttpClientRequest.post("/api/auth/oauth2/token").pipe(
          HttpClientRequest.bodyUrlParams({
            ...client,
            grant_type: "authorization_code",
            code: new URL(consent.url).searchParams.get("code") ?? "",
            code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
          }),
        ),
        Schema.Struct({ access_token: Schema.RedactedFromValue(Schema.String) }),
      );
      return HttpClient.mapRequest(agent, HttpClientRequest.bearerToken(exchanged.access_token));
    });

  const approvalPath = (approvalUrl: string, requestId: string) =>
    `/dashboard/api/mcp/approvals/${encodeURIComponent(requestId)}${new URL(approvalUrl).search}`;

  const listRemembered = () =>
    json(browser, HttpClientRequest.get("/dashboard/api/remembered-approvals"), RememberedList);

  const app = yield* deploy("Remember App", mainAppSource("v1"));
  const accA = yield* connectAccount(app.id, "Account A", "secret-a");
  yield* json(
    browser,
    put(`/dashboard/api/apps/${app.id}/accounts/user/service/${accA}`, {}),
    Schema.Unknown,
  );

  return {
    host,
    admin,
    browser,
    app,
    accA,
    deploy,
    connectAccount,
    reconnectAccount,
    signInOAuth,
    approvalPath,
    listRemembered,
  };
});

tests(declarations, {
  "mint-reuse-and-expiry": () =>
    Effect.gen(function* () {
      const { host, admin, browser, app, accA, signInOAuth, approvalPath, listRemembered } =
        yield* setupFixture;

      yield* json(
        admin,
        post("/dashboard/api/mcp/connections", {
          id: "conn-one",
          name: "Conn One",
          apps: [
            {
              app: app.id,
              runsAs: [{ kind: "account", id: accA }],
              tools: { kind: "all" },
            },
          ],
        }),
        Redirect,
      );
      const client = yield* signInOAuth(
        `${host.baseUrl}/mcp?connection=conn-one&elicitation_mode=browser`,
      );
      const call = yield* makeMcpSession(client);
      const runPublish = (label: string) =>
        call("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].publish({ label: ${JSON.stringify(label)} })`,
        });

      const first = expectPending(yield* runPublish("once"));
      const firstPath = approvalPath(first.approvalUrl, first.requestId);
      const view = yield* json(browser, HttpClientRequest.get(firstPath), PendingView);
      expect(view.remember).toEqual({
        ttlMs: REMEMBERED_APPROVAL_TTL_MS,
        app: app.slug,
        tool: "publish",
        connection: "Conn One",
        accounts: ["Account A"],
      });
      yield* json(
        browser,
        post(firstPath, { response: { action: "accept", content: {} } }),
        Schema.Struct({ status: Schema.Literal("answered") }),
      );
      const resumedFirst = expectCompleted(yield* call("resume", { requestId: first.requestId }));
      expect(resumedFirst.execution.ok).toBe(true);
      expect(yield* listRemembered()).toEqual([]);

      const declined = expectPending(yield* runPublish("decline"));
      const declinePath = approvalPath(declined.approvalUrl, declined.requestId);
      yield* json(
        browser,
        post(declinePath, { response: { action: "decline" }, remember: true }),
        Schema.Struct({ status: Schema.Literal("answered") }),
      );
      yield* json(
        browser,
        post(declinePath, { response: { action: "accept", content: {} }, remember: true }),
        Schema.Struct({ status: Schema.Literal("answered") }),
      );
      yield* call("resume", { requestId: declined.requestId });
      expect(yield* listRemembered()).toEqual([]);

      const canceled = expectPending(yield* runPublish("cancel"));
      const cancelPath = approvalPath(canceled.approvalUrl, canceled.requestId);
      yield* json(
        browser,
        post(cancelPath, { response: { action: "cancel" }, remember: true }),
        Schema.Struct({ status: Schema.Literal("answered") }),
      );
      yield* call("resume", { requestId: canceled.requestId });
      expect(yield* listRemembered()).toEqual([]);

      const mintCall = expectPending(yield* runPublish("mint"));
      const mintPath = approvalPath(mintCall.approvalUrl, mintCall.requestId);
      const [r1, r2] = yield* Effect.all(
        [
          json(
            browser,
            post(mintPath, { response: { action: "accept", content: {} }, remember: true }),
            Schema.Struct({ status: Schema.Literal("answered") }),
          ),
          json(
            browser,
            post(mintPath, { response: { action: "accept", content: {} }, remember: true }),
            Schema.Struct({ status: Schema.Literal("answered") }),
          ),
        ],
        { concurrency: 2 },
      );
      expect([r1.status, r2.status]).toEqual(["answered", "answered"]);
      const resumedMint = expectCompleted(yield* call("resume", { requestId: mintCall.requestId }));
      expect(resumedMint.execution.ok).toBe(true);

      const minted = yield* listRemembered();
      expect(minted).toHaveLength(1);
      const grant = minted[0]!;
      expect(grant.id).toMatch(/^rgnt_/u);
      expect(grant.appId).toBe(app.id);
      expect(grant.toolName).toBe("publish");
      expect(grant.connectionId).toBe("conn-one");
      expect(grant.accounts).toEqual(["Account A"]);
      expect(grant.expiresAt - grant.createdAt).toBe(REMEMBERED_APPROVAL_TTL_MS);
      expect(grant.useCount).toBe(0);

      yield* host.clock.advance("29 minutes");
      yield* host.clock.advance("59 seconds");
      const autoApproved = expectCompleted(yield* runPublish("different-arguments-at-29m59s"));
      expect(autoApproved.execution.ok).toBe(true);
      expect(autoApproved.execution.value).toEqual({
        published: "different-arguments-at-29m59s",
        tag: "v1",
        account: accA,
      });

      const afterUse = yield* listRemembered();
      expect(afterUse).toHaveLength(1);
      expect(afterUse[0]!.useCount).toBe(1);
      expect(afterUse[0]!.lastUsedAt).not.toBeNull();

      yield* host.clock.advance("1 second");
      const expiredCall = expectPending(yield* runPublish("at-30m00s"));
      expect(expiredCall.status).toBe("approval-required");
      expect(yield* listRemembered()).toEqual([]);

      const delExpired = yield* send(
        browser,
        HttpClientRequest.delete(`/dashboard/api/remembered-approvals/${grant.id}`),
      );
      expect(delExpired.status).toBe(404);
    }),

  "binding-matrix-and-revocation": () =>
    Effect.gen(function* () {
      const {
        host,
        admin,
        browser,
        app,
        accA,
        deploy,
        connectAccount,
        reconnectAccount,
        signInOAuth,
        approvalPath,
        listRemembered,
      } = yield* setupFixture;

      const secondApp = yield* deploy("Second App", secondAppSource);
      const accB = yield* connectAccount(app.id, "Account B", "secret-b");
      yield* json(
        browser,
        put(`/dashboard/api/apps/${app.id}/accounts/user/service/${accA}`, {}),
        Schema.Unknown,
      );

      const createConn = (id: string, name: string, accountId: string) =>
        json(
          admin,
          post("/dashboard/api/mcp/connections", {
            id,
            name,
            apps: [
              {
                app: app.id,
                runsAs: [{ kind: "account", id: accountId }],
                tools: { kind: "all" },
              },
              {
                app: secondApp.id,
                runsAs: [{ kind: "app" }],
                tools: { kind: "all" },
              },
            ],
          }),
          Redirect,
        );

      yield* createConn("conn-a", "Conn A", accA);
      yield* createConn("conn-b", "Conn B", accA);

      const grant1Client = yield* signInOAuth(
        `${host.baseUrl}/mcp?connection=conn-a&elicitation_mode=browser`,
      );
      const grant2Client = yield* signInOAuth(
        `${host.baseUrl}/mcp?connection=conn-a&elicitation_mode=browser`,
      );
      const connBClient = yield* signInOAuth(
        `${host.baseUrl}/mcp?connection=conn-b&elicitation_mode=browser`,
      );

      const call1 = yield* makeMcpSession(grant1Client);
      const call2 = yield* makeMcpSession(grant2Client);
      const callConnB = yield* makeMcpSession(connBClient);

      const mintFor = (
        call: (name: string, args: unknown) => Effect.Effect<unknown, unknown>,
        slug: string,
        tool: string,
        label: string,
      ) =>
        Effect.gen(function* () {
          const pending = expectPending(
            yield* call("execute", {
              code: `return await tools[${JSON.stringify(slug)}][${JSON.stringify(tool)}]({ label: ${JSON.stringify(label)} })`,
            }),
          );
          yield* json(
            browser,
            post(approvalPath(pending.approvalUrl, pending.requestId), {
              response: { action: "accept", content: {} },
              remember: true,
            }),
            Schema.Struct({ status: Schema.Literal("answered") }),
          );
          const done = expectCompleted(yield* call("resume", { requestId: pending.requestId }));
          expect(done.execution.ok).toBe(true);
        });

      yield* mintFor(call1, app.slug, "publish", "seed");

      const diffTool = expectPending(
        yield* call1("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].other({ label: "diff-tool" })`,
        }),
      );
      expect(diffTool.status).toBe("approval-required");

      const diffApp = expectPending(
        yield* call1("execute", {
          code: `return await tools[${JSON.stringify(secondApp.slug)}].publish({ label: "diff-app" })`,
        }),
      );
      expect(diffApp.status).toBe("approval-required");

      const diffGrant = expectPending(
        yield* call2("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].publish({ label: "diff-grant" })`,
        }),
      );
      expect(diffGrant.status).toBe("approval-required");

      const diffConn = expectPending(
        yield* callConnB("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].publish({ label: "diff-conn" })`,
        }),
      );
      expect(diffConn.status).toBe("approval-required");

      yield* reconnectAccount(app.id, accA, "Account A", "secret-a-rotated");
      const afterRotate = expectPending(
        yield* call1("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].publish({ label: "after-rotate" })`,
        }),
      );
      expect(afterRotate.status).toBe("approval-required");

      yield* mintFor(call1, app.slug, "publish", "before-redeploy");
      yield* deploy("Remember App", mainAppSource("v2"), app.id);
      const afterRedeploy = expectPending(
        yield* call1("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].publish({ label: "after-redeploy" })`,
        }),
      );
      expect(afterRedeploy.status).toBe("approval-required");

      yield* mintFor(call1, app.slug, "publish", "before-conn-edit");
      expect((yield* listRemembered()).length).toBeGreaterThanOrEqual(1);
      yield* json(
        admin,
        put("/dashboard/api/mcp/connections/conn-a", {
          name: "Conn A Renamed",
          apps: [
            {
              app: app.id,
              runsAs: [{ kind: "account", id: accA }],
              tools: { kind: "all" },
            },
            {
              app: secondApp.id,
              runsAs: [{ kind: "app" }],
              tools: { kind: "all" },
            },
          ],
        }),
        Schema.Unknown,
      );
      expect(yield* listRemembered()).toEqual([]);
      const afterConnEdit = expectPending(
        yield* call1("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].publish({ label: "after-edit" })`,
        }),
      );
      expect(afterConnEdit.status).toBe("approval-required");

      yield* json(
        admin,
        put("/dashboard/api/mcp/connections/conn-a", {
          name: "Conn A Stale Revision Test",
          apps: [
            {
              app: app.id,
              runsAs: [{ kind: "account", id: accA }],
              tools: { kind: "all" },
            },
            {
              app: secondApp.id,
              runsAs: [{ kind: "app" }],
              tools: { kind: "all" },
            },
          ],
        }),
        Schema.Unknown,
      );
      const stalePath = approvalPath(afterConnEdit.approvalUrl, afterConnEdit.requestId);
      const staleView = yield* json(browser, HttpClientRequest.get(stalePath), PendingView);
      expect(staleView.remember).toBeUndefined();
      const staleAnswer = yield* json(
        browser,
        post(stalePath, { response: { action: "accept", content: {} }, remember: true }),
        Schema.Struct({ status: Schema.Literals(["answered", "unavailable"]) }),
      );
      expect(staleAnswer.status).toBe("unavailable");
      expect(yield* listRemembered()).toEqual([]);
      const onNewRevision = expectPending(
        yield* call1("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].publish({ label: "on-new-rev" })`,
        }),
      );
      expect(onNewRevision.status).toBe("approval-required");

      yield* mintFor(call1, app.slug, "publish", "before-unlink");
      yield* send(
        browser,
        HttpClientRequest.delete(`/dashboard/api/apps/${app.id}/accounts/user/service/${accA}`),
      );
      expect(yield* listRemembered()).toEqual([]);
      yield* json(
        browser,
        put(`/dashboard/api/apps/${app.id}/accounts/user/service/${accB}`, {}),
        Schema.Unknown,
      );
      yield* json(
        browser,
        put(`/dashboard/api/apps/${app.id}/accounts/user/service/${accA}`, {}),
        Schema.Unknown,
      );

      yield* mintFor(call1, app.slug, "publish", "revoke-one");
      yield* mintFor(call1, app.slug, "other", "revoke-all");
      const active = yield* listRemembered();
      expect(active).toHaveLength(2);
      const publishGrant = active.find((item) => item.toolName === "publish")!;

      const unknownDelete = yield* send(
        browser,
        HttpClientRequest.delete("/dashboard/api/remembered-approvals/rgnt_0000000000000000"),
      );
      expect(unknownDelete.status).toBe(404);

      const firstDelete = yield* send(
        browser,
        HttpClientRequest.delete(`/dashboard/api/remembered-approvals/${publishGrant.id}`),
      );
      expect(firstDelete.status).toBe(200);

      const secondDelete = yield* send(
        browser,
        HttpClientRequest.delete(`/dashboard/api/remembered-approvals/${publishGrant.id}`),
      );
      expect(secondDelete.status).toBe(404);

      const revokedPublish = expectPending(
        yield* call1("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].publish({ label: "revoked" })`,
        }),
      );
      expect(revokedPublish.status).toBe("approval-required");
      const stillRememberedOther = expectCompleted(
        yield* call1("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].other({ label: "still-good" })`,
        }),
      );
      expect(stillRememberedOther.execution.ok).toBe(true);

      const revokeAll = yield* json(
        browser,
        HttpClientRequest.delete("/dashboard/api/remembered-approvals"),
        Schema.Struct({ revoked: Schema.Int }),
      );
      expect(revokeAll.revoked).toBe(1);
      expect(yield* listRemembered()).toEqual([]);

      const afterRevokeAll = expectPending(
        yield* call1("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].other({ label: "revoked-all" })`,
        }),
      );
      expect(afterRevokeAll.status).toBe("approval-required");
    }),

  "ineligible-flows-and-person-only-auth": () =>
    Effect.gen(function* () {
      const { host, admin, browser, app, signInOAuth, approvalPath, listRemembered } =
        yield* setupFixture;

      const browserClient = yield* signInOAuth(`${host.baseUrl}/mcp?elicitation_mode=browser`);
      const modelClient = yield* signInOAuth(`${host.baseUrl}/mcp`);
      const callBrowser = yield* makeMcpSession(browserClient);
      const callModel = yield* makeMcpSession(modelClient);

      const humanPending = expectPending(
        yield* callBrowser("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].sensitive({ label: "h1" })`,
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
      const humanDone = expectCompleted(
        yield* callBrowser("resume", { requestId: humanPending.requestId }),
      );
      expect(humanDone.execution.ok).toBe(true);
      expect(yield* listRemembered()).toEqual([]);

      const humanSecond = expectPending(
        yield* callBrowser("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].sensitive({ label: "h2" })`,
        }),
      );
      expect(humanSecond.status).toBe("approval-required");

      const deniedResult = expectCompleted(
        yield* callBrowser("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].blocked({ label: "no" })`,
        }),
      );
      expect(deniedResult.execution.ok).toBe(false);
      expect(yield* listRemembered()).toEqual([]);

      const inputPending = Schema.decodeUnknownSync(PendingInputMcp)(
        yield* callBrowser("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].askUser({ label: "ask" })`,
        }),
      );
      const inputPath = approvalPath(inputPending.approvalUrl, inputPending.requestId);
      const inputView = yield* json(browser, HttpClientRequest.get(inputPath), PendingView);
      expect(inputView.request.status).toBe("input-required");
      expect(inputView.remember).toBeUndefined();
      yield* json(
        browser,
        post(inputPath, {
          response: { action: "accept", content: { note: "ok" } },
          remember: true,
        }),
        Schema.Struct({ status: Schema.Literal("answered") }),
      );
      const inputDone = expectCompleted(
        yield* callBrowser("resume", { requestId: inputPending.requestId }),
      );
      expect(inputDone.execution.ok).toBe(true);
      expect(yield* listRemembered()).toEqual([]);

      const toolRun = yield* json(
        browser,
        post(`/dashboard/api/apps/${app.id}/tools/run`, {
          tool: "publish",
          kind: "mutation",
          input: { label: "tool-runner" },
        }),
        Schema.Struct({ status: Schema.Literal("approval-required"), requestId: Schema.String }),
      );
      const toolRunView = yield* json(
        browser,
        HttpClientRequest.get(`/dashboard/api/apps/${app.id}/tools/approvals/${toolRun.requestId}`),
        PendingView,
      );
      expect(toolRunView.remember).toBeUndefined();

      const pending = expectPending(
        yield* callBrowser("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].publish({ label: "auth-check" })`,
        }),
      );
      const pendingPath = approvalPath(pending.approvalUrl, pending.requestId);

      const withBearer = yield* send(
        admin,
        post(pendingPath, { response: { action: "accept", content: {} }, remember: true }),
      );
      expect(withBearer.status).toBe(403);

      const crossSite = yield* send(
        browser,
        post(pendingPath, { response: { action: "accept", content: {} }, remember: true }).pipe(
          HttpClientRequest.setHeader("sec-fetch-site", "cross-site"),
        ),
      );
      expect(crossSite.status).toBe(403);

      const foreignBrowser = yield* host.http({
        credential: "none",
        origin: "https://evil.example",
      });
      const foreignOrigin = yield* send(
        foreignBrowser,
        post(pendingPath, { response: { action: "accept", content: {} }, remember: true }),
      );
      expect(foreignOrigin.status).toBe(403);

      const listBearer = yield* send(
        admin,
        HttpClientRequest.get("/dashboard/api/remembered-approvals"),
      );
      expect(listBearer.status).toBe(403);
      const deleteBearer = yield* send(
        admin,
        HttpClientRequest.delete("/dashboard/api/remembered-approvals"),
      );
      expect(deleteBearer.status).toBe(403);
      const deleteForeignOrigin = yield* send(
        foreignBrowser,
        HttpClientRequest.delete("/dashboard/api/remembered-approvals"),
      );
      expect(deleteForeignOrigin.status).toBe(403);

      yield* json(
        browser,
        post(pendingPath, { response: { action: "accept", content: {} }, remember: true }),
        Schema.Struct({ status: Schema.Literal("answered") }),
      );
      yield* callBrowser("resume", { requestId: pending.requestId });
      expect((yield* listRemembered()).length).toBe(1);

      const modelCall = yield* callModel("execute", {
        code: `return await tools[${JSON.stringify(app.slug)}].publish({ label: "model-mode" })`,
      });
      expect(modelCall).toMatchObject({ status: "approval-required" });
    }),

  "stale-browser-approval-wakes-resume": () =>
    Effect.gen(function* () {
      const { host, admin, browser, app, accA, deploy, signInOAuth, approvalPath, listRemembered } =
        yield* setupFixture;

      const secondApp = yield* deploy("Wake Second App", secondAppSource);
      const primaryEntry = {
        app: app.id,
        runsAs: [{ kind: "account", id: accA }],
        tools: { kind: "all" },
      };
      const secondEntry = {
        app: secondApp.id,
        runsAs: [{ kind: "app" }],
        tools: { kind: "all" },
      };
      yield* json(
        admin,
        post("/dashboard/api/mcp/connections", {
          id: "conn-wake",
          name: "Conn Wake",
          apps: [primaryEntry, secondEntry],
        }),
        Redirect,
      );

      const scopedClient = yield* signInOAuth(
        `${host.baseUrl}/mcp?connection=conn-wake&elicitation_mode=browser`,
      );
      const call = yield* makeMcpSession(scopedClient);
      const park = (label: string) =>
        call("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].publish({ label: ${JSON.stringify(label)} })`,
        }).pipe(Effect.map(expectPending));

      const AnswerStatus = Schema.Struct({
        status: Schema.Literals(["answered", "unavailable"]),
      });
      const UnavailableView = Schema.Struct({
        status: Schema.Literal("unavailable"),
        reason: Schema.optionalKey(Schema.String),
      });

      const target = yield* park("stale-remember-target");
      const sibling = yield* park("stale-remember-sibling");
      const poll = yield* host.clock.fork(call("resume", { requestId: target.requestId }));
      yield* host.clock.sleeping("25 seconds");
      const beforeRememberEdit = yield* host.clock.now;

      yield* json(
        admin,
        put("/dashboard/api/mcp/connections/conn-wake", {
          name: "Conn Wake Edited",
          apps: [primaryEntry],
        }),
        Schema.Unknown,
      );

      const targetPath = approvalPath(target.approvalUrl, target.requestId);
      const staleView = yield* json(browser, HttpClientRequest.get(targetPath), PendingView);
      expect(staleView.remember).toBeUndefined();

      const staleRememberAnswer = yield* json(
        browser,
        post(targetPath, { response: { action: "accept", content: {} }, remember: true }),
        AnswerStatus,
      );
      expect(staleRememberAnswer).toEqual({ status: "unavailable" });
      expect(yield* listRemembered()).toEqual([]);

      yield* host.clock.settle;
      const stillSleeping = (yield* host.clock.pending).some(
        (sleeper) => sleeper.request !== undefined && sleeper.millis === 25_000,
      );
      if (stillSleeping) {
        yield* host.clock.advance("25 seconds");
        yield* Fiber.join(poll);
      }
      expect(
        stillSleeping,
        "stale browser POST must wake waiting resume without waiting for pollMs",
      ).toBe(false);
      const stopped = yield* Fiber.join(poll);
      expect(yield* host.clock.now).toBe(beforeRememberEdit);
      expect(stopped).toMatchObject({ status: "unavailable", reason: "ended", pending: [] });
      expect(JSON.stringify(stopped)).toContain("changed while it waited");
      expect(JSON.stringify(stopped)).not.toContain(sibling.requestId);

      const endedView = yield* json(browser, HttpClientRequest.get(targetPath), UnavailableView);
      expect(endedView).toMatchObject({ status: "unavailable", reason: "ended" });

      const retryAnswer = yield* json(
        browser,
        post(targetPath, { response: { action: "accept", content: {} }, remember: true }),
        AnswerStatus,
      );
      expect(retryAnswer).toEqual({ status: "unavailable" });
      expect(yield* listRemembered()).toEqual([]);

      const again = yield* call("resume", { requestId: target.requestId });
      expect(again).toMatchObject({ status: "unavailable", reason: "ended", pending: [] });
      expect(JSON.stringify(again)).toContain("changed while it waited");
      expect(JSON.stringify(again)).not.toContain(sibling.requestId);

      const plainTarget = yield* park("stale-plain-target");
      const plainPoll = yield* host.clock.fork(
        call("resume", { requestId: plainTarget.requestId }),
      );
      yield* host.clock.sleeping("25 seconds");
      const beforePlainEdit = yield* host.clock.now;

      yield* json(
        admin,
        put("/dashboard/api/mcp/connections/conn-wake", {
          name: "Conn Wake Edited Again",
          apps: [primaryEntry, secondEntry],
        }),
        Schema.Unknown,
      );

      const plainPath = approvalPath(plainTarget.approvalUrl, plainTarget.requestId);
      const stalePlainAnswer = yield* json(
        browser,
        post(plainPath, { response: { action: "accept" } }),
        AnswerStatus,
      );
      expect(stalePlainAnswer).toEqual({ status: "unavailable" });

      yield* host.clock.settle;
      const plainStillSleeping = (yield* host.clock.pending).some(
        (sleeper) => sleeper.request !== undefined && sleeper.millis === 25_000,
      );
      if (plainStillSleeping) {
        yield* host.clock.advance("25 seconds");
        yield* Fiber.join(plainPoll);
      }
      expect(
        plainStillSleeping,
        "non-remembered stale browser POST must wake waiting resume without waiting for pollMs",
      ).toBe(false);
      const plainStopped = yield* Fiber.join(plainPoll);
      expect(yield* host.clock.now).toBe(beforePlainEdit);
      expect(plainStopped).toMatchObject({ status: "unavailable", reason: "ended", pending: [] });
      expect(JSON.stringify(plainStopped)).toContain("changed while it waited");
      expect(yield* listRemembered()).toEqual([]);
    }),
});
