import { expect } from "@effect/vitest";
import { localHost, tests } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import declarations from "./terminal-approvals.verifies.ts";

const post = (path: string, data?: unknown) =>
  data === undefined
    ? HttpClientRequest.post(path)
    : HttpClientRequest.post(path).pipe(HttpClientRequest.bodyJsonUnsafe(data));

const patch = (path: string, data: unknown) =>
  HttpClientRequest.patch(path).pipe(HttpClientRequest.bodyJsonUnsafe(data));

const json = <A>(
  client: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
  schema: Schema.Decoder<A>,
  status = 200,
) =>
  Effect.gen(function* () {
    const response = yield* client.execute(request).pipe(Effect.scoped);
    expect(response.status, `${request.method} ${request.url}`).toBe(status);
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(yield* response.text);
  });

const appSource = `import { defineApp, mutation, object, router, string, userInterval } from "apps";
import { always } from "apps/operations/approval";
const publish = mutation(
  { input: object({ label: string() }), approval: always() },
  async (_, input) => ({ published: input.label }),
);
export default defineApp({}, async () => ({
  tools: router({ publish }),
  schedules: {
    review: userInterval({ minutes: 1 }, publish, { label: "scheduled" }),
  },
}));
`;

const TerminalView = Schema.Struct({
  status: Schema.Literal("unavailable"),
  reason: Schema.optionalKey(Schema.String),
  expiresAt: Schema.optionalKey(Schema.Number),
});

tests(declarations, {
  "preserves-terminal-state": () =>
    Effect.gen(function* () {
      const host = yield* localHost;
      const admin = yield* host.http();
      const browser = yield* host.http({ credential: "none", origin: host.baseUrl });

      const link = yield* json(admin, post("/auth/pair"), Schema.Struct({ url: Schema.String }));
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
      const { app } = yield* json(
        admin,
        post("/v1/apps/deploy", {
          owner: "local",
          name: "Terminal Approvals",
          files: [
            {
              path: "package.json",
              content: JSON.stringify({
                name: "terminal-approvals",
                type: "module",
                dependencies: { apps: version },
              }),
            },
            { path: "index.ts", content: appSource },
          ],
        }),
        Schema.Struct({ app: Schema.Struct({ id: Schema.String, slug: Schema.String }) }),
      );

      const runTool = (label: string) =>
        json(
          browser,
          post(`/dashboard/api/apps/${app.id}/tools/run`, {
            tool: "publish",
            kind: "mutation",
            input: { label },
          }),
          Schema.Struct({ status: Schema.Literal("approval-required"), requestId: Schema.String }),
        );

      const approvedTool = yield* runTool("approve-me");
      const approvedPending = yield* json(
        browser,
        HttpClientRequest.get(
          `/dashboard/api/apps/${app.id}/tools/approvals/${approvedTool.requestId}`,
        ),
        Schema.Struct({
          status: Schema.Literal("pending"),
          request: Schema.Struct({ expiresAt: Schema.Number }),
        }),
      );
      yield* json(
        browser,
        post(`/dashboard/api/apps/${app.id}/tools/approvals/${approvedTool.requestId}`, {
          response: { action: "accept", content: {} },
        }),
        Schema.Struct({ status: Schema.Literal("answered") }),
      );
      expect(
        yield* json(
          browser,
          HttpClientRequest.get(
            `/dashboard/api/apps/${app.id}/tools/approvals/${approvedTool.requestId}`,
          ),
          TerminalView,
        ),
      ).toEqual({
        status: "unavailable",
        reason: "approved",
        expiresAt: approvedPending.request.expiresAt,
      });

      const declinedTool = yield* runTool("decline-me");
      yield* json(
        browser,
        post(`/dashboard/api/apps/${app.id}/tools/approvals/${declinedTool.requestId}`, {
          response: { action: "decline" },
        }),
        Schema.Struct({ status: Schema.Literal("answered") }),
      );
      expect(
        yield* json(
          browser,
          HttpClientRequest.get(
            `/dashboard/api/apps/${app.id}/tools/approvals/${declinedTool.requestId}`,
          ),
          TerminalView,
        ),
      ).toMatchObject({ status: "unavailable", reason: "declined", expiresAt: expect.any(Number) });

      const canceledTool = yield* runTool("cancel-me");
      yield* json(
        browser,
        post(`/dashboard/api/apps/${app.id}/tools/approvals/${canceledTool.requestId}`, {
          response: { action: "cancel" },
        }),
        Schema.Struct({ status: Schema.Literal("answered") }),
      );
      expect(
        yield* json(
          browser,
          HttpClientRequest.get(
            `/dashboard/api/apps/${app.id}/tools/approvals/${canceledTool.requestId}`,
          ),
          TerminalView,
        ),
      ).toMatchObject({ status: "unavailable", reason: "canceled", expiresAt: expect.any(Number) });

      const expiredTool = yield* runTool("expire-me");
      const sdkTool = yield* json(
        admin,
        post("/v1/tools/call", {
          app: app.id,
          tool: "publish",
          kind: "mutation",
          input: { label: "sdk-only" },
        }),
        Schema.Struct({ status: Schema.Literal("approval-required"), requestId: Schema.String }),
      );

      const pendingSdkRefused = yield* browser
        .execute(
          HttpClientRequest.get(
            `/dashboard/api/apps/${app.id}/tools/approvals/${sdkTool.requestId}`,
          ),
        )
        .pipe(Effect.scoped);
      expect(pendingSdkRefused.status).toBe(403);

      yield* host.clock.advance("16 minutes");

      expect(
        yield* json(
          browser,
          HttpClientRequest.get(
            `/dashboard/api/apps/${app.id}/tools/approvals/${expiredTool.requestId}`,
          ),
          TerminalView,
        ),
      ).toMatchObject({ status: "unavailable", reason: "expired", expiresAt: expect.any(Number) });

      expect(
        yield* json(
          browser,
          HttpClientRequest.get(
            `/dashboard/api/apps/${app.id}/tools/approvals/${sdkTool.requestId}`,
          ),
          TerminalView,
        ),
      ).toEqual({ status: "unavailable" });

      expect(
        yield* json(
          browser,
          HttpClientRequest.get(
            `/dashboard/api/apps/${app.id}/tools/approvals/apr_00000000-0000-4000-8000-000000000000`,
          ),
          TerminalView,
        ),
      ).toEqual({ status: "unavailable" });

      yield* json(
        browser,
        patch(`/dashboard/api/apps/${app.id}/schedules/review`, {
          enabled: true,
          approvalMode: "browser",
        }),
        Schema.Struct({ id: Schema.String }),
      );
      const RunRow = Schema.Struct({
        id: Schema.String,
        status: Schema.String,
        expiresAt: Schema.NullOr(Schema.String),
      });
      const listRuns = (pending?: boolean) =>
        json(
          browser,
          HttpClientRequest.get(
            `/dashboard/api/scheduled-runs?app=${app.id}${pending ? "&pending=true" : ""}`,
          ),
          Schema.Array(RunRow),
        );
      const triggerRun = () =>
        Effect.gen(function* () {
          yield* host.clock.advance("2 seconds");
          yield* host.clock.settle;
          yield* json(
            browser,
            post(`/dashboard/api/apps/${app.id}/schedules/review/run`),
            Schema.Struct({ id: Schema.String }),
          );
          yield* host.clock.advance("2 seconds");
          yield* host.clock.settle;
          const runs = yield* listRuns(true);
          expect(runs.length).toBeGreaterThan(0);
          return runs[0]!;
        });

      const approvedRun = yield* triggerRun();
      yield* json(
        browser,
        post(`/dashboard/api/scheduled-runs/${approvedRun.id}/approval`, {
          response: { action: "accept", content: {} },
        }),
        Schema.Struct({ status: Schema.Literal("answered") }),
      );
      expect(
        yield* json(
          browser,
          HttpClientRequest.get(`/dashboard/api/scheduled-runs/${approvedRun.id}/approval`),
          TerminalView,
        ),
      ).toMatchObject({ status: "unavailable", reason: "approved", expiresAt: expect.any(Number) });

      const declinedRun = yield* triggerRun();
      yield* json(
        browser,
        post(`/dashboard/api/scheduled-runs/${declinedRun.id}/approval`, {
          response: { action: "decline" },
        }),
        Schema.Struct({ status: Schema.Literal("answered") }),
      );
      expect(
        yield* json(
          browser,
          HttpClientRequest.get(`/dashboard/api/scheduled-runs/${declinedRun.id}/approval`),
          TerminalView,
        ),
      ).toMatchObject({ status: "unavailable", reason: "declined", expiresAt: expect.any(Number) });

      const expiredRun = yield* triggerRun();
      yield* host.clock.advance("16 minutes");
      expect(
        yield* json(
          browser,
          HttpClientRequest.get(`/dashboard/api/scheduled-runs/${expiredRun.id}/approval`),
          TerminalView,
        ),
      ).toMatchObject({ status: "unavailable", reason: "expired", expiresAt: expect.any(Number) });

      const protocol = "2025-06-18";
      const mcpEndpoint = "/mcp?elicitation_mode=browser";
      const mcpInit = yield* admin
        .execute(
          post(mcpEndpoint, {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: protocol,
              capabilities: {},
              clientInfo: { name: "Terminal test", version: "1" },
            },
          }).pipe(HttpClientRequest.setHeaders({ accept: "application/json, text/event-stream" })),
        )
        .pipe(Effect.scoped);
      expect(mcpInit.status).toBe(200);
      const mcpSession = mcpInit.headers["mcp-session-id"]!;
      const mcpHeaders = {
        accept: "application/json, text/event-stream",
        "mcp-session-id": mcpSession,
        "mcp-protocol-version": protocol,
      };
      yield* admin
        .execute(
          post(mcpEndpoint, { jsonrpc: "2.0", method: "notifications/initialized" }).pipe(
            HttpClientRequest.setHeaders(mcpHeaders),
          ),
        )
        .pipe(Effect.scoped);
      let rpcId = 1;
      const mcpCall = (name: string, args: unknown) =>
        Effect.gen(function* () {
          const response = yield* admin
            .execute(
              post(mcpEndpoint, {
                jsonrpc: "2.0",
                id: ++rpcId,
                method: "tools/call",
                params: { name, arguments: args },
              }).pipe(HttpClientRequest.setHeaders(mcpHeaders)),
            )
            .pipe(Effect.scoped);
          expect(response.status).toBe(200);
          const text = yield* response.text;
          const line = text
            .split("\n")
            .map((entry) => entry.replace(/^data:\s*/u, ""))
            .find((entry) => entry.startsWith("{"));
          return Schema.decodeUnknownSync(
            Schema.fromJsonString(
              Schema.Struct({ result: Schema.Struct({ structuredContent: Schema.Unknown }) }),
            ),
          )(line!).result.structuredContent;
        });

      const PendingMcp = Schema.Struct({
        status: Schema.Literal("approval-required"),
        requestId: Schema.String,
        approvalUrl: Schema.String,
      });
      const mcpDeclined = Schema.decodeUnknownSync(PendingMcp)(
        yield* mcpCall("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].publish({ label: "mcp-decline" })`,
        }),
      );
      const declinedPath = `/dashboard/api/mcp/approvals/${encodeURIComponent(mcpDeclined.requestId)}${new URL(mcpDeclined.approvalUrl).search}`;
      yield* json(
        browser,
        post(declinedPath, { response: { action: "decline" } }),
        Schema.Struct({ status: Schema.Literal("answered") }),
      );
      expect(
        yield* json(
          browser,
          HttpClientRequest.get(declinedPath),
          Schema.Struct({
            status: Schema.Literal("answered"),
            reason: Schema.optionalKey(Schema.String),
            expiresAt: Schema.optionalKey(Schema.Number),
          }),
        ),
      ).toMatchObject({ status: "answered", reason: "declined", expiresAt: expect.any(Number) });

      yield* mcpCall("resume", { requestId: mcpDeclined.requestId });
      expect(yield* json(browser, HttpClientRequest.get(declinedPath), TerminalView)).toMatchObject(
        { status: "unavailable", reason: "declined", expiresAt: expect.any(Number) },
      );

      const mcpExpired = Schema.decodeUnknownSync(PendingMcp)(
        yield* mcpCall("execute", {
          code: `return await tools[${JSON.stringify(app.slug)}].publish({ label: "mcp-expire" })`,
        }),
      );
      const expiredPath = `/dashboard/api/mcp/approvals/${encodeURIComponent(mcpExpired.requestId)}${new URL(mcpExpired.approvalUrl).search}`;
      yield* host.clock.advance("16 minutes");
      expect(yield* json(browser, HttpClientRequest.get(expiredPath), TerminalView)).toMatchObject({
        status: "unavailable",
        reason: "expired",
        expiresAt: expect.any(Number),
      });

      const unknownPath = `/dashboard/api/mcp/approvals/apr_00000000-0000-4000-8000-000000000000${new URL(mcpExpired.approvalUrl).search}`;
      expect(yield* json(browser, HttpClientRequest.get(unknownPath), TerminalView)).toEqual({
        status: "unavailable",
      });
    }),
});
