import { expect, layer } from "@effect/vitest";
import { Deferred, Effect, Fiber, FileSystem, Redacted, Ref, Schema, Stream } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { randomBytes, randomUUID } from "node:crypto";
import { eventRpc } from "../support/events.ts";
import { McpSkillsClient } from "../support/mcp-skills-client.ts";
import { scenarios } from "../test-plan.ts";
import { Actors } from "../support/actors.ts";
import { Api, body } from "../support/api.ts";
import { appsManifest, databaseFiles } from "../support/apps-release.ts";
import { connectionsPath } from "../support/app-accounts.ts";
import { HostedLive, withHostedCase } from "../support/case.ts";
import { App, Resource } from "../support/contracts.ts";
import { Evidence, Telemetry, type DeliveredSpan } from "../support/evidence.ts";
import { McpClient } from "../support/mcp-client.ts";
import { ConnectionView, Execution } from "../support/mcp-connections.ts";
import { Target } from "../support/platform.ts";
import { memberToolsApp, memberToolsManifest } from "../support/member-tools-app.ts";
import { memberMcpUpstream } from "../support/member-mcp-upstream.ts";
import { selfHostAppsHostSetup } from "../support/self-host-apps.ts";
import { newFormatRestApp } from "../support/new-format-rest-app.ts";
import { serverControl } from "../support/server-control.ts";
import { requestGate } from "../support/request-gate.ts";

const Token = Schema.Struct({ key: Schema.RedactedFromValue(Schema.String), id: Schema.String });
const Pending = Schema.Struct({
  status: Schema.Literal("approval-required"),
  requestId: Schema.String,
  approvalUrl: Schema.optional(Schema.String),
});
const Unavailable = Schema.Struct({
  status: Schema.Literal("unavailable"),
  reason: Schema.String,
  message: Schema.String,
  pending: Schema.Array(Schema.Unknown),
});
const Run = Schema.Struct({
  status: Schema.Literal("approval-required"),
  requestId: Schema.String,
});
const Answered = Schema.Struct({
  status: Schema.Literal("answered"),
  result: Schema.Struct({ status: Schema.Literal("completed"), value: Schema.Unknown }),
});

const Marker = Schema.Struct({ seen: Schema.String, id: Schema.NonEmptyString });
const Markers = Schema.Struct({
  live: Schema.String,
  cached: Marker,
  worker: Marker,
  previous: Schema.NullOr(Schema.String),
  written: Schema.NullOr(Schema.String),
  readBack: Schema.NullOr(Schema.String),
  rows: Schema.NullOr(Schema.Int),
});
const markers = (value: unknown, expected: string) =>
  Schema.decodeUnknownEffect(Markers)(value).pipe(
    Effect.tap((result) =>
      Effect.sync(() => {
        expect(result.live).toBe(expected);
        expect(result.cached.seen, "ctx.cache must reflect live access").toBe(expected);
        expect(result.worker.seen, "the warm worker must reflect live access").toBe(expected);
        expect(result.previous, "an approval write leaked into another invocation").toBeNull();
        expect(result.readBack).toBe(result.written);
      }),
    ),
  );

const listerFiles = (origin: string, database = false) => [
  {
    path: "index.ts",
    content: `import { defineApp, defineProvider, mutation, query, router, secrets, object, string } from "apps";
import { always } from "apps/operations/approval";
const executor = defineProvider({
  name: "executor reader",
  hosts: [${JSON.stringify(new URL(origin).host)}],
  auth: { token: secrets({ label: "Executor token", fields: object({ token: string() }) }) },
});
let worker;
export default defineApp({ ${database ? "sharedRuntime: true, " : ""}user: { accounts: { executor } } }, async (ctx) => {
  let seen = "no-account";
  let token;
  try { token = ctx.user.accounts.executor.fields.token; } catch {}
  if (token !== undefined) {
    const response = await ctx.fetch(${JSON.stringify(`${origin}/mcp/whoami`)}, {
      headers: { authorization: "Bearer " + token }, signal: ctx.signal,
    });
    const access = response.ok ? (await response.json()).access : { kind: "status-" + response.status };
    seen = access.kind === "connection" ? "connection:" + access.id + ":apps=" + access.apps : access.kind;
  }
  const probe = async (call, approved) => {
    const marker = () => ({ seen, id: crypto.randomUUID() });
    worker ??= marker();
    const cached = await call.cache.get({
      key: "access", schema: object({ seen: string(), id: string() }), freshFor: "1 hour",
      load: async () => marker(),
    });
    const previous = await call.cache.read("approval", string()) ?? null;
    const written = approved ? crypto.randomUUID() : null;
    if (approved) {
      await call.cache.write([{ key: "approval", value: written }], "1 hour");
      ${database ? 'call.sql.exec("INSERT INTO notes (id) VALUES (?)", written);' : ""}
    }
    const readBack = await call.cache.read("approval", string()) ?? null;
    const rows = ${database ? 'call.sql.exec("SELECT count(*) AS n FROM notes").one().n' : "null"};
    return { live: seen, cached, worker, previous, written, readBack, rows };
  };
  return { tools: router({
    probe: query({ input: object({}), description: "Report app state" }, async (call) => probe(call, false)),
    seen: query({ input: object({}), description: "seen=" + seen + "; evaluation=" + crypto.randomUUID() }, async () => seen),
    act: (seen.startsWith("connection:") ? query : mutation)({ input: object({}), description: "Acts as its connection allows", approval: always() }, async () => seen),
    gate: mutation({ input: object({}), description: "Waits for approval", approval: always() }, async (call) => probe(call, true)),
  }) };
});`,
  },
  appsManifest,
  ...databaseFiles(database),
];
const plainFiles = [
  {
    path: "index.ts",
    content: `import { defineApp, query, router, object } from "apps";
export default defineApp({}, async () => ({ tools: router({
  plain: query({ input: object({}), description: "seen=shared; evaluation=" + crypto.randomUUID() }, async () => "plain"),
}) }));`,
  },
  appsManifest,
];

const Described = /seen=([^;"]+); evaluation=([0-9a-f-]{36})/g;
const declarations = (value: unknown) =>
  [...JSON.stringify(value).matchAll(Described)].map(([, seen, evaluation]) => ({
    seen,
    evaluation,
  }));

const whoamiFiles = (origin: string, gates: ReadonlyArray<string> = []) => [
  memberToolsManifest,
  {
    path: "index.ts",
    content: `import { Accounts, McpServer, Provider } from "apps";
import { Cron, Effect, Layer, Redacted, Schema } from "effect";
import { McpProtocol, Tool, Toolkit } from "effect/ai";
import { ClusterCron } from "effect/cluster";
import { HttpServerRequest } from "effect/http";
import { waitUntil } from "cloudflare:workers";
export const accounts = Accounts.declare({ user: {
  executor: Provider.apiKey({ name: "Executor", label: "Executor token", method: "token",
    hosts: [${JSON.stringify(new URL(origin).host)}], fields: { token: { label: "Token" } } }),
} });
const Identity = Tool.make("identity", { success: Schema.String }).annotate(Tool.Readonly, true);
const Contextless = Tool.make("contextless", { success: Schema.String }).annotate(Tool.Readonly, true);
const Refresh = Tool.make("refresh", { parameters: Schema.Struct({ index: Schema.Int }), success: Schema.String }).annotate(Tool.Readonly, true);
const Write = Tool.make("write", { success: Schema.String });
const tools = Toolkit.make(Identity, Contextless, Refresh, Write);
const mcp = McpServer.toolkit(tools).pipe(
  Layer.provide(tools.toLayer({ identity: () => Effect.gen(function* () {
    const account = yield* accounts.user.executor.mine;
    const credential = yield* account.credential;
    const response = yield* Effect.promise(() => fetch(${JSON.stringify(`${origin}/mcp/whoami`)}, {
      headers: { authorization: "Bearer " + Redacted.value(credential.token) },
    }));
    if (!response.ok) return "HTTP " + response.status;
    const { access } = yield* Effect.promise(() => response.json());
    return access.kind === "connection" ? access.id : access.kind;
   }).pipe(Effect.orDie),
   refresh: ({ index }) => Effect.gen(function* () {
     const gate = ${JSON.stringify(gates)}[index];
     if (!gate) return "no refresh scheduled";
     const account = yield* accounts.user.executor.mine;
     const credential = yield* account.credential;
     const context = yield* Effect.context();
     waitUntil((async () => {
       await fetch(gate + "/wait");
       const who = await fetch(${JSON.stringify(`${origin}/mcp/whoami`)}, {
         headers: { authorization: "Bearer " + Redacted.value(credential.token) },
       });
       const { access } = await who.json();
       const mint = await Effect.runPromiseWith(context)(account.credential.pipe(
         Effect.match({ onSuccess: () => "issued", onFailure: error => error.message }),
       ));
       const result = JSON.stringify({ identity: access.id ?? access.kind, mint });
       await fetch(gate + "/done?result=" + encodeURIComponent(result));
     })());
     return "scheduled";
   }).pipe(Effect.orDie),
   contextless: () => Effect.gen(function* () {
     const account = yield* accounts.user.executor.mine;
     // A background operation has no incoming Executor request.
     return yield* account.credential.pipe(
       Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request("https://example.invalid/"))),
       Effect.match({ onSuccess: () => "issued", onFailure: error => error.message }),
     );
   }).pipe(Effect.orDie),
   write: () => Effect.succeed("written") })),
  Layer.provide(McpServer.layerHttpRequestScoped({
    name: "identity", version: "1.0.0", path: "/mcp", protocols: [McpProtocol.v2026_07_28],
  })),
);
export const app = Layer.merge(mcp, ClusterCron.make({
  name: "review", cron: Cron.parseUnsafe("0 0 1 1 *", "UTC"),
  calculateNextRunFromPrevious: false, execute: Effect.never,
}));`,
  },
];

const setup = Effect.fn(function* (filesFor: (origin: string) => ReturnType<typeof listerFiles>) {
  const api = yield* Api,
    actors = yield* Actors,
    mcp = yield* McpClient,
    target = yield* Target;
  const organization = actors.organization.id;
  const org = `/api/organizations/${organization}`;
  const run = randomUUID().slice(0, 8);
  const deploy = (name: string, files: ReadonlyArray<{ path: string; content: string }>) =>
    Effect.gen(function* () {
      const deployed = yield* api.request(actors.owner, "POST", `${org}/apps/deploy`, {
        name: `${name} ${run}`,
        files,
      });
      expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
      const app = yield* body(App, deployed);
      yield* Effect.addFinalizer(() =>
        api.request(actors.owner, "DELETE", `${org}/apps/${app.id}`).pipe(Effect.orDie),
      );
      return app;
    });
  const issued = yield* api.request(actors.owner, "POST", "/api/auth/api-key/create", {
    name: "Tool listing connections",
    metadata: { organization },
  });
  expect(issued.status).toBe(200);
  const token = yield* body(Token, issued);
  yield* Effect.addFinalizer(() =>
    api
      .request(actors.owner, "POST", "/api/auth/api-key/delete", { keyId: token.id })
      .pipe(Effect.orDie),
  );
  const [lister, plain] = yield* Effect.all(
    [deploy("Connection lister", filesFor(target.metadata.origin)), deploy("Plain", plainFiles)],
    { concurrency: 2 },
  );
  const pending = yield* api.request(
    actors.owner,
    "POST",
    connectionsPath(`${org}/apps/${lister.id}`, "user", "executor"),
    {},
  );
  expect(pending.status, JSON.stringify(pending.body)).toBe(200);
  const submitted = yield* api.request(
    actors.owner,
    "POST",
    `${org}/connections/${(yield* body(Resource, pending)).id}/submit`,
    { method: "token", label: "Executor token", fields: { token: Redacted.value(token.key) } },
  );
  expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
  const account = (yield* body(Resource, submitted)).id;
  yield* Effect.addFinalizer(() =>
    api.request(actors.owner, "DELETE", `${org}/accounts/${account}`).pipe(Effect.orDie),
  );
  const entries = {
    lister: { app: lister.id, runsAs: [{ kind: "account", id: account }], tools: { kind: "all" } },
    plain: { app: plain.id, runsAs: [{ kind: "app" }], tools: { kind: "all" } },
  };
  const connection = (apps: ReadonlyArray<object>) =>
    Effect.gen(function* () {
      const created = yield* api.request(actors.owner, "POST", `${org}/mcp-connections`, {
        id: randomUUID(),
        name: `Listing ${randomUUID().slice(0, 6)}`,
        apps,
      });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const view = yield* body(ConnectionView, created);
      const keyed = yield* api.request(
        actors.owner,
        "POST",
        `${org}/mcp-connections/${view.id}/keys`,
        { name: "Listing key", expiresInSeconds: 3600 },
      );
      expect(keyed.status, JSON.stringify(keyed.body)).toBe(200);
      const { key } = yield* body(Token, keyed);
      return { ...view, key };
    });
  const session = (
    label: string,
    connection?: { readonly id: string; readonly key: Redacted.Redacted<string> },
    mode?: "model" | "browser" | "native",
    whileApproving?: Effect.Effect<void, unknown>,
  ) =>
    Effect.gen(function* () {
      const client = yield* mcp.connect(
        connection === undefined ? token.key : connection.key,
        label,
        {
          organization,
          ...(connection === undefined ? {} : { connection: connection.id }),
          ...(mode === undefined ? {} : { mode }),
          ...(whileApproving === undefined ? {} : { whileApproving }),
        },
      );
      const tool = (operation: string, name: string, args: Record<string, unknown>) =>
        client
          .use(operation, (client, signal) =>
            client.callTool({ name, arguments: args }, undefined, { signal }),
          )
          .pipe(Effect.map((result) => result.structuredContent));
      const run = (operation: string, code: string) => tool(operation, "execute", { code });
      const resume = (
        operation: string,
        requestId: string,
        response: Record<string, unknown> = { action: "accept" },
      ) => tool(operation, "resume", { requestId, response });
      const execute = (operation: string, code: string) =>
        run(operation, code).pipe(
          Effect.flatMap((result) => Schema.decodeUnknownEffect(Execution)(result)),
          Effect.tap((result) =>
            Effect.sync(() => expect(result.execution.ok, JSON.stringify(result)).toBe(true)),
          ),
          Effect.map((result) => result.execution.value),
        );
      const searched = (app: typeof App.Type, tool: string) =>
        execute(
          `Search ${app.name}`,
          `return await tools.search({ query: ${JSON.stringify(tool)}, namespace: ${JSON.stringify(app.slug)} })`,
        ).pipe(Effect.map(declarations));
      const described = (app: typeof App.Type, tool: string) =>
        execute(
          `Describe ${app.slug}.${tool}`,
          `return await tools.search.describe({ paths: [${JSON.stringify(`${app.slug}.${tool}`)}] })`,
        ).pipe(Effect.map(declarations));
      const listed = (app: typeof App.Type, tool: string) =>
        Effect.gen(function* () {
          const found = yield* searched(app, tool);
          const full = yield* described(app, tool);
          expect(found).toHaveLength(1);
          expect(full).toEqual(found);
          return found[0]!;
        });
      const probe = (expected: string) =>
        execute(
          "Read the app's cache, worker and live access",
          `return await tools[${JSON.stringify(lister.slug)}].probe({})`,
        ).pipe(Effect.flatMap((value) => markers(value, expected)));
      return { listed, probe, run, resume, execute, tool, use: client.use };
    });
  return { api, org, actors, lister, plain, entries, connection, session, deploy, account, token };
});
const fixture = setup(listerFiles);
const restFiles = (origin: string, legacy: boolean, hours = 24) => [
  {
    path: "index.ts",
    content: `import { defineApp, defineProvider, mutation, query, router, secrets, object, string, workflow, userInterval } from "apps";
const access = async (fetch, token) => {
  const response = await fetch(${JSON.stringify(`${origin}/mcp/whoami`)}, { headers: { authorization: "Bearer " + token } });
  if (!response.ok) throw new Error("Identity unavailable: " + response.status);
  const { access } = await response.json();
  return access.kind === "connection" ? "scope_" + access.id.replaceAll("-", "") + "_" + access.apps : access.kind;
};
const executor = defineProvider({
  name: "Executor reader",
  hosts: [${JSON.stringify(new URL(origin).host)}],
  auth: { token: secrets({ label: "Executor token", fields: object({ token: string() }) }) },
  async health({ account, fetch }) {
    return { accountInfo: { displayName: await access(fetch, account.fields.token) } };
  },
});
export default defineApp({ user: { accounts: { executor } } }, async (ctx) => {
  const seen = await access(ctx.fetch, ctx.user.accounts.executor.fields.token);
  const observed = (call) => ({
    seen, identity: call.caller?.provenance?.connectionId ?? null,
    count: call.sql.exec("SELECT count(*) AS n FROM notes").one().n,
  });
  const read = query({ input: object({}) }, async (call) => observed(call));
  const write = mutation({ input: object({}) }, async (call) => {
    call.sql.exec("INSERT INTO notes (id) VALUES (?)", crypto.randomUUID());
    return observed(call);
  });
  const verify = (config) => {
    if (seen !== config.expected) throw new Error("Wrong connection during webhook setup");
  };
  return {
    tools: router({ read, write }),
    workflows: { [seen]: workflow({ input: object({}) }, async () => seen) },
    webhooks: { [seen]: {
      account: { user: "executor" }, config: object({ expected: string() }), state: object({}),
      register: async (_, { config }) => { verify(config); return {}; },
      unregister: async (_, { config }) => verify(config),
      handle: async () => Response.json({ ok: true }),
    } },
    schedules: { [seen]: userInterval({ hours: ${hours} }, write, {}) },
  };
});`,
  },
  legacy
    ? { path: "package.json", content: JSON.stringify({ dependencies: { apps: "0.0.1-beta.95" } }) }
    : appsManifest,
  ...databaseFiles(true),
];

const restConnection = (legacy: boolean) =>
  Effect.gen(function* () {
    const { api, org, actors, lister, entries, connection, account, token } = yield* setup(
      (origin) => restFiles(origin, legacy),
    );
    const path = `${org}/apps/${lister.id}`;
    const a = yield* connection([entries.lister]);
    const b = yield* connection([entries.lister]);
    const label = (id: string, count = 1) => `scope_${id.replaceAll("-", "")}_${count}`;
    const scoped = (id: string) => ({ "x-executor-caller-connection": id });
    const expected = { seen: label(a.id), identity: legacy ? null : a.id };
    const request = (
      method: "GET" | "POST" | "PATCH" | "DELETE",
      route: string,
      data?: unknown,
      id = a.id,
    ) => api.request(actors.owner, method, route, data, scoped(id));
    const ok = (response: Effect.Success<ReturnType<typeof request>>) => {
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response.body;
    };
    const query = () => request("POST", path + "/data/query", { name: "read", input: {} });
    const write = () => request("POST", path + "/data/mutate", { name: "write", input: {} });
    expect(ok(yield* query())).toEqual({ ...expected, count: 0 });

    const target = yield* Target;
    const http = yield* HttpClient.HttpClient;
    const first = yield* Deferred.make<void>();
    const updated = yield* Deferred.make<void>();
    const seen = yield* Ref.make("");
    const subscribe = HttpClientRequest.post(
      new URL(path + "/data/subscribe", target.metadata.origin),
      {
        headers: { accept: "text/event-stream", ...scoped(a.id) },
      },
    ).pipe(
      HttpClientRequest.bearerToken(Redacted.value(token.key)),
      HttpClientRequest.bodyJsonUnsafe({ name: "read", input: {} }),
    );
    const live = yield* http.execute(subscribe).pipe(
      Effect.flatMap((response) => {
        expect(response.status).toBe(200);
        return response.stream.pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.runForEach((line) =>
            Effect.gen(function* () {
              yield* Ref.update(seen, (text) => text + line);
              if (!line.startsWith("data:") || !line.includes('"revision"')) return;
              const snapshot = yield* Schema.decodeUnknownEffect(
                Schema.fromJsonString(
                  Schema.Struct({
                    revision: Schema.Int,
                    value: Schema.Unknown,
                  }),
                ),
              )(line.slice(5));
              expect(snapshot.value).toEqual({ ...expected, count: snapshot.revision });
              yield* Deferred.succeed(snapshot.revision === 0 ? first : updated, undefined);
            }),
          ),
        );
      }),
      Effect.scoped,
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.forkScoped,
    );
    const snapshot = (ready: Deferred.Deferred<void>) =>
      Deferred.await(ready).pipe(
        Effect.raceFirst(
          Fiber.join(live).pipe(Effect.andThen(Effect.die("Subscription ended before its update"))),
        ),
        Effect.timeout("20 seconds"),
      );
    yield* snapshot(first);
    expect(ok(yield* write())).toEqual({ ...expected, count: 1 });
    yield* snapshot(updated);

    const definitions = (id: string | undefined, name: string) =>
      Effect.forEach(["workflows", "webhook-definitions"], (route) =>
        Effect.gen(function* () {
          const response = yield* api.request(
            actors.owner,
            "GET",
            path + "/" + route,
            undefined,
            id === undefined ? {} : scoped(id),
          );
          expect(ok(response), route).toMatchObject([{ name }]);
        }),
      );
    yield* definitions(undefined, "all");
    yield* definitions(a.id, label(a.id));
    yield* definitions(b.id, label(b.id));
    yield* definitions(a.id, label(a.id));
    const changed = yield* api.request(actors.owner, "PUT", `${org}/mcp-connections/${a.id}`, {
      name: a.name,
      apps: [entries.lister, entries.plain],
    });
    expect(changed.status).toBe(200);
    const name = label(a.id, 2);
    yield* definitions(a.id, name);
    expect(ok(yield* write())).toEqual({ ...expected, seen: name, count: 2 });
    yield* Fiber.join(live).pipe(Effect.timeout("20 seconds"));
    expect(yield* Ref.get(seen)).toContain("OrganizationForbidden");
    expect(yield* Ref.get(seen)).not.toContain(name);

    const info = { displayName: name };
    expect(ok(yield* request("POST", `${org}/accounts/${account}/health`))).toMatchObject({
      info,
      apps: [{ app: lister.id, check: { status: "healthy", current: true } }],
    });
    const metadata = yield* body(
      Schema.Struct({
        activeVersion: Schema.String,
        requirements: Schema.Struct({
          accounts: Schema.Struct({ executor: Schema.Struct({ provider: Schema.String }) }),
        }),
      }),
      yield* api.request(actors.owner, "GET", path),
    );
    const checked = yield* request("POST", path + "/credential-checks", {
      provider: metadata.requirements.accounts.executor.provider,
      method: "token",
      fields: { token: Redacted.value(token.key) },
    });
    expect(ok(checked)).toMatchObject({ status: "healthy", info });

    const run = yield* request("POST", path + "/workflow-runs", { workflow: name, input: {} });
    expect(run.body).toMatchObject({
      _tag: "WorkflowFailure",
      reason: "unavailable",
      retryable: false,
    });
    const created = yield* request("POST", path + "/webhooks", {
      name,
      key: randomUUID(),
      sourceAccount: account,
      config: { expected: name },
    });
    expect(ok(created)).toMatchObject({ name, status: "active", failure: null });
    const hook = path + "/webhooks/" + (yield* body(Resource, created)).id;
    expect(ok(yield* request("POST", hook + "/reconcile"))).toMatchObject({
      status: "active",
      failure: null,
    });
    expect(ok(yield* request("DELETE", hook))).toMatchObject({ status: "stopped", failure: null });

    const next = yield* api.request(actors.owner, "POST", path + "/deploy", {
      files: restFiles(target.metadata.origin, legacy, 12),
    });
    ok(next);
    const { version } = yield* body(Schema.Struct({ version: Resource }), next);
    expect(
      ok(
        yield* request("PATCH", path + "/schedules/" + name, {
          enabled: false,
          scope: "user",
        }),
      ),
    ).toMatchObject({ name, enabled: false, timing: { milliseconds: 12 * 60 * 60 * 1000 } });
    const hidden = yield* api.request(actors.owner, "PATCH", path + "/schedules/all", {
      enabled: true,
      scope: "user",
    });
    expect(ok(hidden)).toMatchObject({ name: "all", enabled: true });
    ok(
      yield* request("POST", path + "/activate", {
        version: metadata.activeVersion,
        expectedVersion: version.id,
      }),
    );
    const copies = ok(yield* api.request(actors.owner, "GET", path + "/schedules"));
    expect(copies).toContainEqual(hidden.body);
    expect(copies).toContainEqual(
      expect.objectContaining({
        name,
        timing: { kind: "interval", milliseconds: 24 * 60 * 60 * 1000 },
      }),
    );

    expect(
      (yield* api.request(actors.owner, "POST", `${org}/mcp-connections/${a.id}/revoke`, {}))
        .status,
    ).toBe(200);
    for (const route of ["/workflows", "/webhook-definitions"])
      expect((yield* request("GET", path + route)).status).toBe(403);
    expect((yield* query()).status).toBe(403);
  }).pipe(Effect.scoped);

const personalTools = [
  memberToolsManifest,
  {
    path: "index.ts",
    content: `import { Accounts, Ask, McpServer, Provider, Session } from "apps";
import { Effect, Layer, Schema } from "effect";
import { McpProtocol, McpSchema, Tool, Toolkit } from "effect/ai";
export const accounts = Accounts.declare({ user: { work: Provider.apiKey({ name: "Work", label: "Work key" }) } });
const identity = Session.current.pipe(Effect.map(({ connection }) => connection?.id ?? "all"), Effect.orDie);
const uri = "ui://review/form";
const form = Toolkit.make(Tool.make("form", { success: Schema.String }).annotate(Tool.Readonly, true)
  .annotate(Tool.Meta, { ui: { resourceUri: uri } }),
  Tool.make("personal", { success: Schema.String }).annotate(Tool.Readonly, true)
    .annotate(Tool.Meta, { "io.executor/approval": "human" }));
const detail = new McpSchema.Tool({ name: "detail", inputSchema: { type: "object", properties: { approved: { type: "boolean" } }, required: ["approved"] } });
export const app = Layer.mergeAll(
  McpServer.skill({ uri: "skill://review/SKILL.md", files: { "SKILL.md": "---\\nname: review\\ndescription: Review a request.\\n---\\n\\nReview the submitted form.\\n" } }),
  McpServer.events(McpServer.event("reviewed", { description: "A review was completed", payload: Schema.Struct({}) })),
  McpServer.resource({ uri, name: "Review", mimeType: "text/html;profile=mcp-app",
    content: Effect.succeed({ contents: [{ uri, mimeType: "text/html;profile=mcp-app", text: "<p>Review form</p>" }] }) }),
  McpServer.toolCatalog({
    list: accounts.user.work.mine.pipe(Effect.as([detail]), Effect.mapError(error =>
      new McpSchema.McpErrorBase({ code: -32001, message: error.message, data: { reason: "caller-required" } }))),
    describe: name => Effect.succeed(name === "detail" ? detail : undefined),
    call: () => Effect.succeed(undefined),
  }),
  McpServer.toolkit(form).pipe(Layer.provide(form.toLayer({
    personal: () => identity,
    form: () => Effect.gen(function* () {
      const answer = yield* Ask.human({ message: "Confirm this read", schema: Schema.Struct({ confirm: Schema.Boolean }) });
      return answer.confirm ? yield* identity : "declined";
    }).pipe(Effect.orDie),
  }))),
  Ask.layer,
).pipe(Layer.provide(McpServer.layerHttpRequestScoped({
  name: "personal", version: "1", path: "/mcp", protocols: [McpProtocol.v2026_07_28],
})));`,
  },
];

layer(HostedLive, { excludeTestServices: true })("MCP tool listings per connection", (it) => {
  it.effect(scenarios.appsHostLiveMetadata.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const { api, actors, org, entries, deploy, connection, session, token } =
          yield* setup(whoamiFiles);
        const app = yield* deploy("Live review", personalTools);
        const account = yield* (yield* selfHostAppsHostSetup).linkKey(
          actors.owner,
          app.id,
          "work",
          "review-key",
        );
        const bound = yield* connection([
          { app: app.id, runsAs: [{ kind: "account", id: account }], tools: { kind: "all" } },
        ]);
        const scoped = yield* session("live review metadata", bound);
        const full = yield* session("full review metadata");
        const page = `ui://${app.slug}/${encodeURIComponent("ui://review/form")}`;
        const skills = yield* (yield* McpSkillsClient).connect(bound.key, "member metadata", {
          organization: actors.organization.id,
          connection: bound.id,
          revision: "2026-07-28",
        });
        const guide = `skill://${app.slug}/review/SKILL.md`;
        const guides = () =>
          skills
            .use("List the scoped skills", (client) => client.list())
            .pipe(Effect.map((result) => result.skills.map((entry) => entry.uri)));
        const detail = () =>
          scoped.tool("Describe the per-tool schema", "describe", {
            paths: [`tools[${JSON.stringify(app.slug)}].detail`],
          });
        const read = (client: typeof scoped) =>
          client.use("Read the review page", (mcp, signal) =>
            mcp.readResource({ uri: page }, { signal }),
          );
        const rpc = yield* eventRpc(actors.organization.id);
        const events = (client: typeof scoped) =>
          rpc(
            client === scoped ? `/mcp?connection=${bound.id}` : "/mcp",
            client === scoped ? bound.key : token.key,
            "events/list",
          ).pipe(
            Effect.flatMap(
              Schema.decodeUnknownEffect(
                Schema.Struct({
                  result: Schema.Struct({
                    events: Schema.Array(Schema.Struct({ name: Schema.String })),
                  }),
                }),
              ),
            ),
            Effect.map(({ result }) => result),
          );
        const describe = (client: typeof scoped) =>
          client.tool("Describe the review form", "describe", {
            paths: [`tools[${JSON.stringify(app.slug)}].form`],
          });
        const event = { name: `${app.slug}.reviewed` };
        const fullDescription = yield* describe(full);
        const described = {
          items: [
            { path: `tools[${JSON.stringify(app.slug)}].form`, signature: "(): Promise<string>" },
          ],
          missing: [],
        };
        expect(fullDescription).toMatchObject(described);
        expect((yield* read(full)).contents).toMatchObject([{ text: "<p>Review form</p>" }]);
        expect((yield* events(full)).events).toContainEqual(event);
        expect((yield* events(scoped)).events).toContainEqual(event);
        expect(yield* describe(scoped)).toMatchObject(described);
        expect((yield* read(scoped)).contents).toMatchObject([{ text: "<p>Review form</p>" }]);
        expect(yield* detail()).toMatchObject({
          items: [{ signature: expect.stringContaining("approved") }],
        });
        expect(yield* guides()).toContain(guide);
        const { skill } = yield* skills.use("Get the scoped skill", (client) => client.get(guide));
        expect(
          (yield* skills.use("Read the scoped skill", (client) => client.read(skill))).body,
        ).toContain("Review the submitted form.");
        const narrowed = yield* api.request(
          actors.owner,
          "PUT",
          `${org}/mcp-connections/${bound.id}`,
          {
            name: bound.name,
            apps: [entries.plain],
          },
        );
        expect(narrowed.status).toBe(200);
        expect((yield* events(scoped)).events).not.toContainEqual(event);
        expect(yield* describe(scoped)).toMatchObject({ items: [] });
        expect(yield* detail()).toMatchObject({ items: [] });
        expect(yield* guides()).not.toContain(guide);
        expect(
          yield* skills.refusal("Refuse the removed skill", (client) => client.read(skill)),
        ).toBeDefined();
        expect(yield* Effect.result(read(scoped))).toMatchObject({ _tag: "Failure" });
        expect((yield* read(full)).contents).toMatchObject([{ text: "<p>Review form</p>" }]);
        const revoked = yield* api.request(
          actors.owner,
          "POST",
          `${org}/mcp-connections/${bound.id}/revoke`,
          {},
        );
        expect(revoked.status).toBe(200);
        expect(yield* Effect.result(events(scoped))).toMatchObject({ _tag: "Failure" });
        expect((yield* events(full)).events).toContainEqual(event);
      }).pipe(Effect.provide(McpSkillsClient.layer), Effect.provide(McpClient.layer)),
    ),
  );
  it.effect(scenarios.appsHostRemoteListing.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const { api, org, actors, entries, deploy, connection, session } =
          yield* setup(whoamiFiles);
        const { linkKey } = yield* selfHostAppsHostSetup;
        const upstream = yield* memberMcpUpstream({ manyTools: 6 });
        const app = yield* deploy("Remote calendar", newFormatRestApp("before account setup"));
        const appOnly = yield* connection([
          { app: app.id, runsAs: [{ kind: "app" }], tools: { kind: "all" } },
        ]);
        const deployed = yield* api.request(actors.owner, "POST", `${org}/apps/${app.id}/deploy`, {
          files: [memberToolsManifest, memberToolsApp(upstream.url)],
        });
        expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
        const account = yield* linkKey(actors.owner, app.id, "work", upstream.few.token);
        const selected = {
          app: app.id,
          runsAs: [{ kind: "account", id: account }],
          tools: { kind: "all" },
        };
        const a = yield* connection([selected]);
        const b = yield* connection([selected]);
        const first = yield* session("first calendar", a);
        const second = yield* session("second calendar", b);
        const paths = (client: typeof first) =>
          client
            .tool("Find the calendar tools", "search", {
              namespace: app.slug,
              query: "",
              limit: 100,
            })
            .pipe(
              Effect.flatMap(
                Schema.decodeUnknownEffect(
                  Schema.Struct({ items: Schema.Array(Schema.Struct({ path: Schema.String })) }),
                ),
              ),
              Effect.map(({ items }) => items.map((item) => item.path)),
            );
        const path = (name: string) => `tools[${JSON.stringify(app.slug)}].work.${name}`;
        const existing = path((yield* upstream.toolNames(upstream.few))[0]!);
        expect(yield* paths(first)).toContain(existing);
        yield* upstream.addTool(upstream.few, {
          name: "new_calendar",
          description: "List a newly created calendar",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true },
        });
        expect(yield* paths(second)).toContain(path("new_calendar"));
        expect(yield* paths(first)).not.toContain(path("new_calendar"));
        const narrowed = yield* api.request(actors.owner, "PUT", `${org}/mcp-connections/${b.id}`, {
          name: b.name,
          apps: [entries.plain],
        });
        expect(narrowed.status, JSON.stringify(narrowed.body)).toBe(200);
        expect(yield* paths(second)).toEqual([]);
        const empty = yield* paths(yield* session("no member accounts", appOnly));
        expect(empty).not.toContain(existing);
        expect(empty).not.toContain(path("new_calendar"));
        expect(yield* paths(first)).toContain(existing);
        expect(yield* paths(yield* session("full calendar"))).toContain(path("new_calendar"));
      }).pipe(Effect.provide(McpClient.layer)),
    ),
  );
  it.effect(scenarios.appsHostPersonApproval.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const { api, org, actors, entries, deploy, connection, session } =
          yield* setup(whoamiFiles);
        const app = yield* deploy("Person-only", personalTools);
        const account = yield* (yield* selfHostAppsHostSetup).linkKey(
          actors.owner,
          app.id,
          "work",
          "review-key",
        );
        const personal = {
          app: app.id,
          runsAs: [{ kind: "account", id: account }],
          tools: { kind: "all" },
        };
        const scoped = yield* connection([personal]);
        const personRequest = Schema.Struct({
          status: Schema.Literals(["approval-required", "input-required"]),
          requestId: Schema.String,
          approvalUrl: Schema.String,
          human: Schema.Literal(true),
        });
        for (const [mode, target] of [
          [undefined, undefined],
          [undefined, yield* connection([personal])],
          ["model", scoped],
        ] as const) {
          const client = yield* session(`person-${mode ?? "automatic"}`, target, mode);
          for (const tool of ["personal", "form"] as const) {
            const opened = yield* client.run(
              `Request ${tool}`,
              `return await tools[${JSON.stringify(app.slug)}].${tool}({})`,
            );
            expect(opened).toMatchObject({
              human: true,
              status: tool === "form" ? "input-required" : "approval-required",
            });
            const pending = yield* Schema.decodeUnknownEffect(personRequest)(opened);
            const review = `/api/mcp/approvals/${encodeURIComponent(pending.requestId)}${new URL(pending.approvalUrl).search}`;
            const response =
              tool === "form"
                ? { action: "accept", content: { confirm: true } }
                : { action: "accept" };
            expect(
              yield* client.resume(
                "The agent cannot accept for the person",
                pending.requestId,
                response,
              ),
            ).toMatchObject({
              requestId: pending.requestId,
              human: true,
            });
            const view = yield* api.request(actors.owner, "GET", review);
            expect(view.body).toMatchObject({ status: "pending" });
            const accepted = yield* api.request(actors.owner, "POST", review, { response });
            expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
            expect(accepted.body).toMatchObject({ status: "answered" });
            const result = yield* client.resume("Collect the person's answer", pending.requestId);
            expect(result).toMatchObject({
              status: "completed",
              execution: { ok: true, value: target?.id ?? "all" },
            });
            const again = yield* api.request(actors.owner, "POST", review, { response });
            expect(again.body).toMatchObject({ status: "unavailable" });
          }
        }
        const tools = `${org}/apps/${app.id}/tools`;
        const requestReview = (id: string) =>
          Effect.gen(function* () {
            const ran = yield* api.request(
              actors.owner,
              "POST",
              `${tools}/run`,
              { tool: "personal", input: {} },
              { "x-executor-caller-connection": id },
            );
            expect(ran.status, JSON.stringify(ran.body)).toBe(200);
            return `${tools}/approvals/${(yield* body(Run, ran)).requestId}`;
          });
        const saved = yield* requestReview(scoped.id);
        const changed = yield* connection([personal, entries.plain]);
        const changedReview = yield* requestReview(changed.id);
        const beforeRestart = yield* session("saved person-only form", scoped, "model");
        const form = yield* Schema.decodeUnknownEffect(personRequest)(
          yield* beforeRestart.tool("Request a single form", "call", {
            calls: { path: `tools[${JSON.stringify(app.slug)}].form`, input: {} },
          }),
        );
        yield* serverControl("stop");
        yield* serverControl("start");
        const narrowed = yield* api.request(
          actors.owner,
          "PUT",
          `${org}/mcp-connections/${changed.id}`,
          { name: changed.name, apps: [personal] },
        );
        expect(narrowed.status).toBe(200);
        const cannotReview = Effect.gen(function* () {
          expect((yield* api.request(actors.owner, "GET", changedReview)).status).toBe(403);
          expect(
            (yield* api.request(actors.owner, "POST", changedReview, {
              response: { action: "accept" },
            })).status,
          ).toBe(403);
        });
        yield* cannotReview;
        const revoked = yield* api.request(
          actors.owner,
          "POST",
          `${org}/mcp-connections/${changed.id}/revoke`,
          {},
        );
        expect(revoked.status).toBe(200);
        yield* cannotReview;
        const review = yield* api.request(actors.owner, "GET", saved);
        expect(review.body).toMatchObject({ status: "pending", request: { human: true } });
        const answer = yield* api.request(actors.owner, "POST", saved, {
          response: { action: "accept" },
        });
        expect(answer.body).toMatchObject({
          status: "answered",
          result: { status: "completed", value: scoped.id },
        });
        const afterRestart = yield* session("recover person-only form", scoped, "model");
        const confirm = { action: "accept", content: { confirm: true } };
        const restored = yield* afterRestart.resume("Recover the form", form.requestId, confirm);
        expect(restored, JSON.stringify(restored)).toMatchObject({
          status: "input-required",
          requestId: form.requestId,
          human: true,
        });
        const address = `/api/mcp/approvals/${encodeURIComponent(form.requestId)}${new URL(form.approvalUrl).search}`;
        expect(
          (yield* api.request(actors.owner, "POST", address, { response: confirm })).body,
        ).toMatchObject({ status: "answered" });
        const completed = yield* afterRestart.resume(
          "Collect the saved form",
          form.requestId,
          confirm,
        );
        expect(completed, JSON.stringify(completed)).toMatchObject({
          status: "completed",
          execution: { ok: true, value: { value: scoped.id } },
        });
      }).pipe(Effect.provide(McpClient.layer)),
    ),
  );
  it.effect(scenarios.appsHostScopedRest.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const { api, org, actors, lister, entries, connection, session, deploy } =
          yield* setup(whoamiFiles);
        const fs = yield* FileSystem.FileSystem;
        const files = [
          memberToolsManifest,
          {
            path: "index.ts",
            content: yield* fs.readFileString("packages/apps-next/testing/needs-setup/index.ts"),
          },
        ];
        const visible = yield* deploy("Visible setup", files);
        const other = yield* deploy("Other setup", files);
        const scoped = yield* connection([
          { ...entries.lister, tools: { kind: "readOnly" } },
          { app: visible.id, runsAs: [{ kind: "app" }], tools: { kind: "all" } },
        ]);
        const request = (scope: boolean, method: "GET" | "POST", path: string, payload?: unknown) =>
          api.request(
            actors.owner,
            method,
            `${org}/${path}`,
            payload,
            scope ? { "x-executor-caller-connection": scoped.id } : {},
          );
        const read = (scope: boolean, path: string) => request(scope, "GET", path);
        const base = `apps/${lister.id}`;
        for (const [narrow, expected] of [
          [false, "all"],
          [true, scoped.id],
        ] as const) {
          const identity = yield* request(narrow, "POST", `${base}/tools/call`, {
            tool: "identity",
            kind: "query",
            input: {},
          });
          expect(identity.status, JSON.stringify(identity.body)).toBe(200);
          expect(identity.body).toBe(expected);
          const client = yield* session(
            narrow ? "scoped-rest-parity" : "full-rest-parity",
            narrow ? scoped : undefined,
          );
          expect(
            yield* client.execute(
              "Read nested MCP identity",
              `return await tools[${JSON.stringify(lister.slug)}].identity({})`,
            ),
          ).toBe(expected);
          const facts = yield* read(narrow, `apps/${visible.id}/host`);
          expect(facts.status).toBe(200);
          expect(facts.body).toMatchObject({ needsSetup: { settings: ["STRIPE_SECRET"] } });
          const list = yield* read(narrow, "apps-host/setup");
          expect(list.status).toBe(200);
          const waiting = yield* body(
            Schema.Struct({ apps: Schema.Array(Schema.Struct({ app: Schema.String })) }),
            list,
          );
          expect(waiting.apps.map(({ app }) => app).sort()).toEqual(
            (narrow ? [visible.id] : [visible.id, other.id]).sort(),
          );
          expect((yield* read(narrow, `apps/${other.id}/host`)).status).toBe(narrow ? 403 : 200);
          expect((yield* read(narrow, `${base}/records/calls`)).status).toBe(narrow ? 403 : 200);
          for (const path of ["records/query", "database/query"]) {
            const result = yield* request(narrow, "POST", `${base}/${path}`, { sql: "select 1" });
            expect(result.status, JSON.stringify(result.body)).toBe(narrow ? 403 : 200);
          }
        }
        const denied = yield* request(true, "POST", `${base}/tools/call`, {
          tool: "write",
          kind: "mutation",
          input: {},
        });
        expect(denied.status, JSON.stringify(denied.body)).toBe(403);
        const job = `${base}/jobs/review/run`;
        expect((yield* request(true, "POST", job)).status).toBe(403);
        const started = yield* request(false, "POST", job);
        expect(started.status, JSON.stringify(started.body)).toBe(200);
        const { run } = yield* body(Schema.Struct({ run: Schema.String }), started);
        const detail = `${base}/runs/${encodeURIComponent(run)}`;
        expect((yield* read(true, detail)).status).toBe(403);
        expect((yield* read(false, detail)).body).toMatchObject({ actions: ["cancel", "rerun"] });
        for (const action of ["rerun", "cancel"]) {
          expect((yield* request(true, "POST", `${detail}/${action}`)).status).toBe(403);
          const accepted = yield* request(false, "POST", `${detail}/${action}`);
          expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
          expect(accepted.body).toMatchObject({
            status: action === "rerun" ? "running" : "cancelling",
          });
        }
      }).pipe(Effect.provide(McpClient.layer)),
    ),
  );
  it.effect(scenarios.appsHostNestedIdentity.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const gates = yield* Effect.all([requestGate, requestGate, requestGate]);
        const { lister, entries, connection, session } = yield* setup((origin) =>
          whoamiFiles(
            origin,
            gates.map((gate) => gate.origin),
          ),
        );
        const first = yield* connection([entries.lister]);
        const second = yield* connection([entries.lister]);
        const full = yield* session("full");
        const a = yield* session("first", first);
        const b = yield* session("second", second);
        const call = (client: typeof full) =>
          client.execute(
            "Read nested whoami",
            `return await tools[${JSON.stringify(lister.slug)}].identity({})`,
          );
        for (const [client, expected] of [
          [full, "all"],
          [a, first.id],
          [b, second.id],
          [b, second.id],
          [a, first.id],
          [full, "all"],
        ] as const)
          expect(yield* call(client)).toEqual(expected);
        expect(yield* Effect.all([call(a), call(full), call(b)], { concurrency: 3 })).toEqual([
          first.id,
          "all",
          second.id,
        ]);
        for (const client of [full, a]) {
          const result = yield* client.execute(
            "Read the credential without a request",
            `return await tools[${JSON.stringify(lister.slug)}].contextless({})`,
          );
          expect(result).toContain("requires an active verified invocation");
        }
        const clients = [full, a, b];
        expect(
          yield* Effect.all(
            clients.map((client, index) =>
              client.execute(
                "Schedule a refresh",
                `return await tools[${JSON.stringify(lister.slug)}].refresh({ index: ${index} })`,
              ),
            ),
            { concurrency: 3 },
          ),
        ).toEqual(["scheduled", "scheduled", "scheduled"]);
        yield* Effect.all(gates.map((gate) => gate.arrived));
        yield* Effect.all(gates.map((gate) => gate.release));
        const reports = yield* Effect.all(
          gates.map((gate) =>
            gate.report.pipe(
              Effect.flatMap(
                Schema.decodeUnknownEffect(
                  Schema.fromJsonString(
                    Schema.Struct({
                      identity: Schema.String,
                      mint: Schema.String,
                    }),
                  ),
                ),
              ),
            ),
          ),
        );
        expect(reports.map((report) => report.identity)).toEqual(["all", first.id, second.id]);
        for (const report of reports)
          expect(report.mint).toContain("requires an active verified invocation");
      }).pipe(Effect.provide(McpClient.layer)),
    ),
  );
  it.effect(scenarios.restCallerConnection.title, (context) =>
    withHostedCase(
      context,
      Effect.forEach([true, false], restConnection, { discard: true }).pipe(
        Effect.provide(McpClient.layer),
      ),
    ),
  );

  it.effect(scenarios.mcpToolListingScopedConnection.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const evidence = yield* Evidence;
        const { lister, entries, connection, session } = yield* fixture;
        const scoped = yield* connection([entries.lister]);
        const full = yield* session("full access");
        const wide = yield* evidence.step(
          "Full access fills the app's listing first",
          full.listed(lister, "seen"),
        );
        expect(wide.seen).toBe("all");
        const narrow = yield* evidence.step(
          "The scoped connection lists the app as Executor answers that connection",
          (yield* session("scoped connection", scoped)).listed(lister, "seen"),
        );
        expect(narrow.seen).toBe(`connection:${scoped.id}:apps=1`);
        expect(narrow.evaluation).not.toBe(wide.evaluation);
        const again = yield* evidence.step(
          "Full access still gets its own listing, not the connection's",
          (yield* session("full access again")).listed(lister, "seen"),
        );
        expect(again).toEqual(wide);
        const other = yield* connection([entries.lister]);
        const elsewhere = yield* evidence.step(
          "Another connection with the same app and account gets its own listing",
          (yield* session("other connection", other)).listed(lister, "seen"),
        );
        expect(elsewhere.seen).toBe(`connection:${other.id}:apps=1`);
        expect(elsewhere.evaluation).not.toBe(narrow.evaluation);
      }).pipe(Effect.provide(McpClient.layer)),
    ),
  );

  it.effect(scenarios.mcpToolListingConnectionRevision.title, (context) =>
    withHostedCase(
      context,
      Effect.forEach(
        [false, true],
        (database) =>
          Effect.gen(function* () {
            const { api, org, actors, lister, entries, connection, session } = yield* setup(
              (origin) => listerFiles(origin, database),
            );
            const scoped = yield* connection([entries.lister]);
            const client = yield* session("scoped connection", scoped);
            const before = yield* client.listed(lister, "seen");
            expect(before.seen).toBe(`connection:${scoped.id}:apps=1`);
            expect(yield* client.listed(lister, "seen")).toEqual(before);
            const warm = yield* client.probe(before.seen!);
            expect(warm.rows).toBe(database ? 0 : null);
            expect(yield* client.probe(before.seen!)).toEqual(warm);
            const updated = yield* api.request(
              actors.owner,
              "PUT",
              `${org}/mcp-connections/${scoped.id}`,
              {
                name: scoped.name,
                apps: [entries.lister, entries.plain],
              },
            );
            expect(updated.status, JSON.stringify(updated.body)).toBe(200);
            const after = yield* client.listed(lister, "seen");
            expect(after.seen).toBe(`connection:${scoped.id}:apps=2`);
            expect(after.evaluation).not.toBe(before.evaluation);
            const changed = yield* client.probe(after.seen!);
            expect(changed.cached.id).not.toBe(warm.cached.id);
            expect(changed.worker.id).not.toBe(warm.worker.id);
            expect(yield* client.probe(after.seen!)).toEqual(changed);
          }).pipe(Effect.scoped),
        { discard: true },
      ).pipe(Effect.provide(McpClient.layer)),
    ),
  );

  it.effect(scenarios.mcpToolListingShared.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const { lister, plain, entries, connection, session } = yield* fixture;
        const [first, second] = yield* Effect.all(
          [connection([entries.lister, entries.plain]), connection([entries.plain])],
          { concurrency: 2 },
        );
        const [one, two] = yield* Effect.all(
          [session("first session", first), session("second session", first)],
          { concurrency: 2 },
        );
        const [listedOnce, listedTwice] = yield* Effect.all(
          [one.listed(lister, "seen"), two.listed(lister, "seen")],
          { concurrency: 2 },
        );
        expect(listedOnce.seen).toBe(`connection:${first.id}:apps=2`);
        expect(listedTwice).toEqual(listedOnce);
        const plains = yield* Effect.all(
          [
            one.listed(plain, "plain"),
            (yield* session("other connection", second)).listed(plain, "plain"),
            (yield* session("full access")).listed(plain, "plain"),
          ],
          { concurrency: 1 },
        );
        expect(plains[0]?.seen).toBe("shared");
        expect(new Set(plains.map(({ evaluation }) => evaluation)).size).toBe(1);
      }).pipe(Effect.provide(McpClient.layer)),
    ),
  );
  it.effect(scenarios.mcpToolListingBrowserApproval.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const api = yield* Api,
          evidence = yield* Evidence;
        const { actors, org, lister, entries, connection, session } = yield* fixture;
        const selected = { ...entries.lister, tools: { kind: "readOnly" } };
        const readOnly = yield* connection([selected, entries.plain]);
        const wide = yield* evidence.step(
          "Full access fills the shared listing, where the tool writes",
          (yield* session("full access")).listed(lister, "seen"),
        );
        expect(wide.seen).toBe("all");
        const scoped = yield* session("read-only connection", readOnly, "browser");
        const park = (operation: string) =>
          scoped
            .run(operation, `return await tools[${JSON.stringify(lister.slug)}].act({})`)
            .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Pending)));
        const pending = yield* park(
          "The connection calls the tool its own listing declares read-only",
        );
        if (pending.approvalUrl === undefined)
          return yield* Effect.die("A browser-mode call returned no approval link");
        const url = new URL(pending.approvalUrl);
        const review = `/api/mcp/approvals/${encodeURIComponent(pending.requestId)}${url.search}`;
        const viewed = yield* evidence.step(
          "The approval page checks the tool against the connection's own listing",
          api.request(actors.owner, "GET", review),
        );
        expect(viewed.status, JSON.stringify(viewed.body)).toBe(200);
        expect(viewed.body).toMatchObject({ status: "pending" });
        const answered = yield* api.request(actors.owner, "POST", review, {
          response: { action: "accept" },
        });
        expect(answered.status, JSON.stringify(answered.body)).toBe(200);
        const resumed = yield* Schema.decodeUnknownEffect(Execution)(
          yield* scoped.resume("Resume after the browser approval", pending.requestId),
        );
        expect(resumed.execution).toEqual({
          ok: true,
          value: `connection:${readOnly.id}:apps=2`,
        });

        const target = yield* park("Open another browser approval");
        const sibling = yield* park("Keep a sibling pending on the same access");
        if (target.approvalUrl === undefined)
          return yield* Effect.die("Missing the approval link for the browser poll");
        const waiting = yield* Deferred.make<boolean>();
        const poll = yield* scoped
          .use("Wait for the browser answer", (client, signal) =>
            client.callTool(
              { name: "resume", arguments: { requestId: target.requestId } },
              undefined,
              {
                signal,
                onprogress: ({ message }) => {
                  if (message === "Waiting for browser approval")
                    Deferred.doneUnsafe(waiting, Effect.succeed(true));
                },
              },
            ),
          )
          .pipe(Effect.ensuring(Deferred.succeed(waiting, false)), Effect.forkChild);
        expect(yield* Deferred.await(waiting), "resume must be waiting before the edit").toBe(true);
        const edited = yield* api.request(
          actors.owner,
          "PUT",
          `${org}/mcp-connections/${readOnly.id}`,
          {
            name: readOnly.name,
            apps: [selected],
          },
        );
        expect(edited.status, JSON.stringify(edited.body)).toBe(200);
        const answer = yield* api.request(
          actors.owner,
          "POST",
          `/api/mcp/approvals/${encodeURIComponent(target.requestId)}${new URL(target.approvalUrl).search}`,
          { response: { action: "accept" } },
        );
        expect(answer.body).toMatchObject({ status: "unavailable" });
        const stopped = (yield* Fiber.join(poll)).structuredContent;
        expect(stopped).toMatchObject({ status: "unavailable", reason: "ended", pending: [] });
        expect(JSON.stringify(stopped)).toContain("changed while it waited");
        const again = yield* scoped.tool("Collect the stopped request again", "resume", {
          requestId: target.requestId,
        });
        expect(again).toMatchObject({ status: "unavailable", reason: "ended", pending: [] });
        expect(JSON.stringify(again)).not.toContain(sibling.requestId);
      }).pipe(Effect.provide(McpClient.layer)),
    ),
  );

  it.effect(scenarios.mcpToolListingWithoutRevision.title, (context) =>
    withHostedCase(
      context,
      Effect.forEach(
        [false, true],
        (database) =>
          Effect.gen(function* () {
            const api = yield* Api,
              telemetry = yield* Telemetry;
            const { actors, org, lister, entries, connection, session } = yield* setup((origin) =>
              listerFiles(origin, database),
            );
            const [started, other] = yield* Effect.all(
              [connection([entries.lister]), connection([entries.lister])],
              { concurrency: 2 },
            );
            const client = yield* session("revision-bound connection", started);
            const expected = `connection:${started.id}:apps=1`;
            const warm = yield* client.probe(expected);
            expect(warm.rows).toBe(database ? 0 : null);
            const tools = `${org}/apps/${lister.id}/tools`;
            const approve = (approver: Record<string, string>) =>
              Effect.gen(function* () {
                const ran = yield* api.request(
                  actors.owner,
                  "POST",
                  `${tools}/run`,
                  { tool: "gate", input: {} },
                  { "x-executor-caller-connection": started.id },
                );
                expect(ran.status, JSON.stringify(ran.body)).toBe(200);
                const { requestId } = yield* body(Run, ran);
                const traceId = randomBytes(16).toString("hex");
                const answered = yield* api.request(
                  actors.owner,
                  "POST",
                  `${tools}/approvals/${requestId}`,
                  { response: { action: "accept" } },
                  {
                    ...approver,
                    traceparent: `00-${traceId}-${randomBytes(8).toString("hex")}-01`,
                  },
                );
                expect(answered.status, JSON.stringify(answered.body)).toBe(200);
                const observed = yield* markers(
                  (yield* body(Answered, answered)).result.value,
                  expected,
                );
                expect(observed.written).not.toBeNull();
                expect(observed.cached.id).not.toBe(warm.cached.id);
                expect(observed.worker.id).not.toBe(warm.worker.id);
                const listing = (spans: ReadonlyArray<DeliveredSpan>) =>
                  spans.filter(
                    (span) =>
                      span.operationName === "sdk.tools.listing" &&
                      span.tags["executor.app.id"] === lister.id,
                  );
                const spans = listing(
                  yield* telemetry.settled(traceId, (spans) => listing(spans).length > 0),
                );
                expect(
                  spans.map((span) => [
                    span.tags["executor.tools.list.partitioned"],
                    span.tags["executor.declarations.cache"],
                  ]),
                ).toEqual(spans.map(() => ["true", "live"]));
                return observed;
              });
            const first = yield* approve({});
            const second = yield* approve({ "x-executor-caller-connection": other.id });
            expect(second.cached.id).not.toBe(first.cached.id);
            expect(second.worker.id).not.toBe(first.worker.id);
            expect([first.rows, second.rows]).toEqual(database ? [1, 2] : [null, null]);
            expect(yield* client.probe(expected)).toEqual({ ...warm, rows: database ? 2 : null });
          }).pipe(Effect.scoped),
        { discard: true },
      ).pipe(Effect.provide(McpClient.layer)),
    ),
  );

  it.effect(scenarios.mcpToolListingParkedProgram.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const { api, org, actors, lister, entries, connection, session } = yield* fixture;
        const scoped = yield* connection([entries.lister, entries.plain]);
        const client = yield* session("parked connection", scoped, "model");
        const program = `const before = await tools.search.describe({ paths: [${JSON.stringify(`${lister.slug}.seen`)}] });
await tools[${JSON.stringify(lister.slug)}].gate({});
const after = await tools.search.describe({ paths: [${JSON.stringify(`${lister.slug}.seen`)}] });
return { before, after };`;
        const park = (operation: string) =>
          client.run(operation, program).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Pending)));
        const unchanged = yield* park("Park a program on an unchanged connection");
        const kept = yield* Schema.decodeUnknownEffect(Execution)(
          yield* client.resume("Resume it on the same connection", unchanged.requestId),
        );
        expect(kept.execution.ok, JSON.stringify(kept)).toBe(true);
        expect(declarations(kept.execution.value).map(({ seen }) => seen)).toEqual([
          `connection:${scoped.id}:apps=2`,
          `connection:${scoped.id}:apps=2`,
        ]);
        const parked = yield* park("Park a program, then change its connection");
        const sibling = yield* park("Leave a second program pending under the old revision");
        const updated = yield* api.request(
          actors.owner,
          "PUT",
          `${org}/mcp-connections/${scoped.id}`,
          { name: scoped.name, apps: [entries.lister] },
        );
        expect(updated.status, JSON.stringify(updated.body)).toBe(200);
        const refused = yield* client.resume("Resume it after the change", parked.requestId);
        expect(JSON.stringify(refused)).not.toContain(`connection:${scoped.id}:apps=2`);
        expect((yield* Schema.decodeUnknownEffect(Unavailable)(refused)).message).toContain(
          "changed while it waited",
        );
        expect(refused).toMatchObject({ reason: "ended", pending: [] });
        const unknown = `apr_${randomUUID()}`;
        for (const [id, reason] of [
          [parked.requestId, "ended"],
          [unknown, "not-found"],
        ] as const) {
          const result = yield* client.resume("Ask again without exposing the sibling", id);
          expect(result).toMatchObject({ status: "unavailable", reason, pending: [] });
          expect(JSON.stringify(result)).not.toContain(sibling.requestId);
        }
        const current = yield* park("Park a program under the narrowed revision");
        expect(yield* client.resume("List only current requests", unknown)).toMatchObject({
          status: "unavailable",
          reason: "not-found",
          pending: [{ requestId: current.requestId, tool: "gate" }],
        });
        expect((yield* client.listed(lister, "seen")).seen).toBe(`connection:${scoped.id}:apps=1`);
      }).pipe(Effect.provide(McpClient.layer)),
    ),
  );
  it.effect(scenarios.mcpToolListingHeldPrompt.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const { api, org, actors, lister, entries, connection, session } = yield* fixture;
        const scoped = yield* connection([entries.lister]);
        const program = `const before = await tools.search.describe({ paths: [${JSON.stringify(`${lister.slug}.seen`)}] });
await tools[${JSON.stringify(lister.slug)}].gate({});
const after = await tools.search.describe({ paths: [${JSON.stringify(`${lister.slug}.seen`)}] });
return { before, after };`;
        const asked = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const holder = yield* session(
          "prompt held open",
          scoped,
          "native",
          Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(release))),
        );
        const holding = yield* Effect.forkChild(
          holder.run("Park a program on a held prompt", program),
        );
        yield* Deferred.await(asked);
        const change = api
          .request(actors.owner, "PUT", `${org}/mcp-connections/${scoped.id}`, {
            name: scoped.name,
            apps: [entries.lister, entries.plain],
          })
          .pipe(
            Effect.tap((updated) =>
              Effect.sync(() => expect(updated.status, JSON.stringify(updated.body)).toBe(200)),
            ),
            Effect.asVoid,
          );
        const answering = yield* session(
          "prompt answered after a change",
          scoped,
          "native",
          change,
        );
        const answered = yield* answering.run(
          "Change the connection while the prompt is open",
          program,
        );
        expect(JSON.stringify(answered)).not.toContain(`connection:${scoped.id}:apps=1`);
        const stopped = yield* Schema.decodeUnknownEffect(Unavailable)(answered);
        expect(stopped.message).toContain("changed while it waited");
        expect(stopped.pending).toEqual([]);
        yield* Deferred.succeed(release, undefined);
        const held = yield* Fiber.join(holding);
        expect(JSON.stringify(held)).not.toContain(`connection:${scoped.id}:apps=1`);
        expect((yield* Schema.decodeUnknownEffect(Unavailable)(held)).message).toContain(
          "changed while it waited",
        );
      }).pipe(Effect.provide(McpClient.layer)),
    ),
  );
});
