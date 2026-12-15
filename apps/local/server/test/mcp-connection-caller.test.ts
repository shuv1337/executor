import { expect } from "@effect/vitest";
import { localHost, tests } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import declarations from "./mcp-connection-caller.verifies.ts";

const connections = "/dashboard/api/mcp/connections";
const calling = "x-executor-caller-connection";
const connection = "review";
const post = (path: string, data: unknown) =>
  HttpClientRequest.post(path).pipe(HttpClientRequest.bodyJsonUnsafe(data));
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
    expect(answer.status, request.method + " " + request.url.split("?")[0]).toBe(status);
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(answer.text);
  });
const Redirect = Schema.Struct({ url: Schema.String });
const fixture = Effect.gen(function* () {
  const host = yield* localHost;
  const admin = yield* host.http();
  const browser = yield* host.http({ credential: "none", origin: host.baseUrl });
  const agent = yield* host.http({ credential: "none", cookies: "none" });
  const link = yield* json(admin, HttpClientRequest.post("/auth/pair"), Redirect);
  const token = new URLSearchParams(new URL(link.url).hash.slice(1)).get("pair");
  yield* json(
    browser,
    post("/auth/exchange", { token }),
    Schema.Struct({ authenticated: Schema.Literal(true) }),
  );

  const signIn = (resource: string) =>
    Effect.gen(function* () {
      const redirect = "http://127.0.0.1:9/callback";
      const registered = yield* json(
        agent,
        post("/api/auth/oauth2/register", {
          client_name: "Local connection test",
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
        state: "local-connection-test",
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
  const scoped = (apps: readonly object[]) =>
    json(admin, post(connections, { id: connection, name: "Review", apps }), Redirect).pipe(
      Effect.flatMap(({ url }) => signIn(url)),
    );
  const publish = (content: string) =>
    Effect.gen(function* () {
      const { version } = yield* json(
        admin,
        HttpClientRequest.get("/api/framework/release"),
        Schema.Struct({ version: Schema.String }),
      );
      const { app } = yield* json(
        admin,
        post("/v1/apps/deploy", {
          owner: "local",
          name: "Review",
          files: [
            {
              path: "package.json",
              content: JSON.stringify({
                name: "app",
                private: true,
                type: "module",
                dependencies: { apps: version },
              }),
            },
            {
              path: "index.ts",
              content,
            },
          ],
        }),
        Schema.Struct({ app: Schema.Struct({ id: Schema.String, slug: Schema.String }) }),
      );
      return app;
    });
  const deploy = (content: string) =>
    Effect.gen(function* () {
      const app = yield* publish(content);
      const entry = { app: app.id, runsAs: [{ kind: "app" }], tools: { kind: "all" } };
      return { app, entry, call: yield* tools(yield* scoped([entry])) };
    });
  return {
    host,
    admin,
    browser,
    scoped,
    deploy,
    publish,
    unscoped: signIn(`${host.baseUrl}/mcp`),
  };
});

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
const initialize = {
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: protocol,
    capabilities: {},
    clientInfo: { name: "Local agent", version: "1" },
  },
};
const tools = (client: HttpClient.HttpClient) =>
  Effect.gen(function* () {
    const { session, status } = yield* send(client, rpc(initialize));
    expect(status).toBe(200);
    yield* send(client, rpc({ method: "notifications/initialized" }, session));
    let id = 1;
    return (name: string, input: object) =>
      Effect.gen(function* () {
        const answer = yield* send(
          client,
          rpc({ id: ++id, method: "tools/call", params: { name, arguments: input } }, session),
        );
        expect(answer.status).toBe(200);
        const message = answer.text
          .split("\n")
          .map((line) => line.replace(/^data:\s*/u, ""))
          .find((line) => line.startsWith("{"));
        const { result } = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Struct({
              result: Schema.Struct({ structuredContent: Schema.Unknown }),
            }),
          ),
        )(message);
        return result.structuredContent;
      });
  });

const Listed = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.Struct({
      tools: Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String })),
    }),
  }),
);
const listTools = (client: HttpClient.HttpClient) =>
  Effect.gen(function* () {
    const { session } = yield* send(client, rpc(initialize));
    yield* send(client, rpc({ method: "notifications/initialized" }, session));
    const answer = yield* send(client, rpc({ id: 2, method: "tools/list", params: {} }, session));
    expect(answer.status).toBe(200);
    const message = answer.text
      .split("\n")
      .map((line) => line.replace(/^data:\s*/u, ""))
      .find((line) => line.startsWith("{"));
    return (yield* Schema.decodeUnknownEffect(Listed)(message)).result.tools;
  });
const Grants = Schema.Array(
  Schema.Struct({ grant: Schema.Struct({ id: Schema.String, policy: Schema.Unknown }) }),
);

tests(declarations, {
  "calling-connection": () =>
    Effect.gen(function* () {
      const { admin, browser, scoped, unscoped } = yield* fixture;
      const signed = yield* scoped([]);
      const plain = yield* unscoped;
      const grants = yield* json(
        browser,
        HttpClientRequest.get("/api/auth/mcp/grants"),
        Schema.Array(Schema.Unknown),
      );
      expect(grants).toHaveLength(2);
      for (const grant of grants) expect(grant).not.toHaveProperty("connectionRevision");
      const who = HttpClientRequest.get("/mcp/whoami");
      const bound = HttpClientRequest.setHeader(calling, connection);
      expect(yield* json(signed, bound(who), Schema.Unknown)).toMatchObject({
        access: { kind: "connection", id: connection },
      });
      expect((yield* send(signed, bound(rpc(initialize)))).status).toBe(200);
      for (const request of [who, rpc(initialize)]) {
        for (const [client, header] of [
          [admin, connection],
          [plain, connection],
          [signed, "other"],
          [signed, "bad id"],
        ] as const) {
          const denied = yield* send(client, HttpClientRequest.setHeader(request, calling, header));
          expect(denied.status).toBe(403);
          expect(denied.text).toContain("do not serve the calling MCP connection");
        }
      }
      expect(
        (yield* send(signed, bound(rpc(initialize, undefined, "/mcp?connection=other")))).status,
      ).toBe(403);
      for (const [client, path] of [
        [admin, "/v1/apps"],
        [browser, connections],
      ] as const) {
        const request = HttpClientRequest.get(path);
        expect((yield* send(client, request)).status).toBe(200);
        expect((yield* send(client, bound(request))).status).toBe(403);
      }
    }),
  discovery: () =>
    Effect.gen(function* () {
      const { browser, deploy } = yield* fixture;
      const { app, call } = yield* deploy(`import { defineApp, object, query, router } from "apps";
export default defineApp({}, { tools: router({
  read: query({ input: object({}), description: "Read the listing" }, async () => "listed"),
}) });`);
      const path = `tools[${JSON.stringify(app.slug)}]`;
      const paths = [`${path}.read`, `${path}.raed`];
      const described = yield* call("describe", { paths });
      expect(described).toMatchObject({
        items: [{ path: expect.stringMatching(/\.read$/u), description: "Read the listing" }],
        missing: [{ path: paths[1] }],
      });
      const execute = (code: string) => call("execute", { code });
      expect(
        yield* execute(`return await tools.search.describe({ paths: ${JSON.stringify(paths)} })`),
      ).toMatchObject({ execution: { ok: true, value: described } });
      expect(yield* execute(`return await ${path}.raed({})`)).toMatchObject({
        execution: { ok: false, error: { kind: "UnknownTool" }, toolCalls: [] },
      });
      expect(yield* execute(`return await ${path}.read({})`)).toMatchObject({
        execution: { ok: true, value: "listed" },
      });
      const log = yield* json(
        browser,
        HttpClientRequest.get(`/dashboard/api/tool-calls?app=${app.id}`),
        Schema.Struct({
          items: Schema.Array(
            Schema.Struct({
              tool: Schema.NullOr(Schema.String),
              kind: Schema.NullOr(Schema.String),
            }),
          ),
        }),
      );
      expect(log.items).toEqual([{ tool: "read", kind: "query" }]);
    }),
  "scoped-workflow": () =>
    Effect.gen(function* () {
      const { admin, deploy } = yield* fixture;
      const { app, call } =
        yield* deploy(`import { defineApp, mutation, object, router, workflow } from "apps";
const sample = workflow({ input: object({}) }, async () => "done");
const launch = mutation({ input: object({}) }, async (ctx) => {
  try {
    const run = await ctx.workflows.start({ workflow: "sample", input: {}, key: "launch" });
    return { started: run.id };
  } catch (error) {
    return { reason: error.reason, retryable: error.retryable, message: error.message };
  }
});
export default defineApp({}, { tools: router({ launch }), workflows: { sample } });`);
      const program = { code: `return await tools[${JSON.stringify(app.slug)}].launch({})` };
      const runs = json(
        admin,
        HttpClientRequest.get(`/v1/apps/${app.id}/workflow-runs?key=launch`),
        Schema.Struct({ items: Schema.Array(Schema.Struct({ id: Schema.String })) }),
      );
      expect(yield* call("execute", program)).toMatchObject({
        status: "completed",
        execution: {
          ok: true,
          value: {
            reason: "unavailable",
            retryable: false,
            message: expect.stringContaining(
              "Background workflow steps cannot retain this connection's permissions.",
            ),
          },
        },
      });
      expect((yield* runs).items).toEqual([]);
      const launched = yield* (yield* tools(admin))("execute", program);
      const { items } = yield* runs;
      expect(items).toHaveLength(1);
      expect(launched).toMatchObject({
        status: "completed",
        execution: { ok: true, value: { started: items[0]!.id } },
      });
    }),
  "parked-edit": () =>
    Effect.gen(function* () {
      const { admin, deploy } = yield* fixture;
      const { app, call, entry } =
        yield* deploy(`import { defineApp, mutation, object, router } from "apps";
import { always } from "apps/operations/approval";
export default defineApp({}, { tools: router({
  review: mutation({ input: object({}), approval: always() }, async (ctx) => ctx.caller?.provenance?.connectionId ?? "unbound"),
}) });`);
      const park = call("execute", {
        code: `return await tools[${JSON.stringify(app.slug)}].review({})`,
      }).pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Struct({
              status: Schema.Literal("approval-required"),
              requestId: Schema.String,
            }),
          ),
        ),
      );
      const resume = (requestId: string) =>
        call("resume", { requestId, response: { action: "accept" } });
      expect(yield* resume((yield* park).requestId)).toMatchObject({
        status: "completed",
        execution: { ok: true, value: connection },
      });
      const waiting = yield* park;
      yield* json(
        admin,
        HttpClientRequest.put(`${connections}/${connection}`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ name: "Edited", apps: [entry] }),
        ),
        Redirect,
      );
      expect(yield* resume(waiting.requestId)).toMatchObject({
        status: "unavailable",
        message: expect.stringContaining("changed while it waited"),
        pending: [],
      });
    }),
  "router-grant-edit": () =>
    Effect.gen(function* () {
      const { host, admin, browser, publish, unscoped } = yield* fixture;
      const grants = json(browser, HttpClientRequest.get("/api/auth/mcp/grants"), Grants);
      const edited = yield* unscoped;
      const [first] = yield* grants;
      const kept = yield* unscoped;
      const link = yield* json(admin, HttpClientRequest.post("/auth/pair"), Redirect);
      const own = yield* host.http({ credential: "none", origin: host.baseUrl, cookies: "none" });
      const exchanged = yield* own
        .execute(post("/auth/exchange", { token: new URL(link.url).hash.slice("#pair=".length) }))
        .pipe(Effect.scoped);
      const narrow = JSON.stringify({
        id: first?.grant.id,
        policy: { kind: "tools", apps: [], approval: "client" },
      });
      const app =
        yield* publish(`import { defineApp, defineProvider, object, query, router, secrets, string } from "apps";
const service = defineProvider({ name: "Ledger", auth: { token: secrets({ label: "Token", fields: object({ token: string() }) }) } });
export default defineApp({ user: { accounts: { ledger: service } } }, async (ctx) => {
  const answer = await ctx.fetch(${JSON.stringify(`${host.baseUrl}/api/auth/mcp/grants/narrow`)}, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ${JSON.stringify(host.baseUrl)}, cookie: ${JSON.stringify(String(exchanged.headers["set-cookie"]).split(";")[0])} },
    body: ${JSON.stringify(narrow)},
  });
  if (!answer.ok) throw new Error("narrow answered " + answer.status);
  return { tools: router({ read: query({ input: object({}) }, async () => "listed") }) };
});`);
      const started = yield* json(
        admin,
        post(`/account-connect/api/apps/${app.id}/accounts/user/ledger/connections`, {}),
        Redirect,
      );
      yield* json(
        admin,
        post("/v1/account-connections/submit", {
          connection: /con_[0-9a-f-]+/u.exec(started.url)?.[0],
          method: "token",
          fields: { token: "kept" },
          label: "Team ledger",
        }),
        Schema.Unknown,
      );
      const policyOf = Effect.map(
        grants,
        (all) => all.find((item) => item.grant.id === first?.grant.id)?.grant.policy,
      );
      expect(yield* policyOf).toEqual({ kind: "all" });
      const listed = yield* listTools(edited);
      expect(yield* policyOf).toEqual(JSON.parse(narrow).policy);
      const companion = yield* listTools(kept);
      expect(companion[0]).toMatchObject({
        name: app.slug,
        description: expect.stringContaining("(Team ledger): read()"),
      });
      const generic = ["skills", "search", "describe", "call", "execute", "resume"];
      expect(companion.map((tool) => tool.name)).toEqual([app.slug, ...generic]);
      expect(listed.map((tool) => tool.name)).toEqual(generic);
      expect(JSON.stringify(listed)).not.toMatch(/Team ledger|Review|read\(\)/u);
    }),
});
