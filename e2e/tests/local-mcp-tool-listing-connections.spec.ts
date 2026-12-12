import { expect, layer } from "@effect/vitest";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect, Fiber, Schema } from "effect";
import { scenarios } from "../test-plan.ts";
import { body, type RequestFailed } from "../support/api.ts";
import { connectLocalAccount } from "../support/app-accounts.ts";
import { appsManifest } from "../support/apps-release.ts";
import { TestLive, withCase } from "../support/case.ts";
import { App } from "../support/contracts.ts";
import { reveal } from "../support/failure-text.ts";
import { localAgent, localLinks } from "../support/local-links.ts";
import { McpClient } from "../support/mcp-client.ts";
import {
  ConnectionView,
  Execution,
  consentTo,
  revokeClientGrants,
} from "../support/mcp-connections.ts";
import { pairLocalOperator } from "../support/mcp-consent.ts";
import { requestGate } from "../support/request-gate.ts";

const Pending = Schema.Struct({
  status: Schema.Literal("approval-required"),
  requestId: Schema.String,
  approvalUrl: Schema.optional(Schema.String),
});
const Marker = Schema.Struct({ seen: Schema.String, id: Schema.NonEmptyString });
const Probe = Schema.Struct({
  cached: Marker,
  worker: Marker,
  live: Schema.String,
  caller: Schema.Unknown,
});

const source = (
  origin: string,
  gate: string,
) => `import { defineApp, defineProvider, mutation, query, router, secrets, object, string } from "apps";
import { always } from "apps/operations/approval";
const host = ${JSON.stringify(origin)};
const executor = defineProvider({
  name: "Local reader", hosts: [${JSON.stringify(new URL(origin).host)}],
  auth: { token: secrets({ label: "Executor credentials", fields: object({
    admin: string(), first: string(), second: string(),
  }) }) },
});
let worker;
export default defineApp({ user: { accounts: { executor } } }, async (ctx) => {
  let fields;
  try { fields = ctx.user.accounts.executor.fields; } catch {}
  const get = (path, token) => ctx.fetch(host + path, {
    headers: { authorization: "Bearer " + token }, signal: ctx.signal,
  });
  let seen = "no-account";
  if (fields) {
    for (const token of [fields.admin, fields.first, fields.second]) {
      const response = await get("/mcp/whoami", token);
      if (!response.ok) { await response.text(); continue; }
      const { access } = await response.json();
      seen = access.kind === "connection" ? access.id : access.kind;
      break;
    }
  }
  const identity = (call) => ({ seen, caller: call.caller, approvedBy: call.approvedBy });
  return { tools: router({
    seen: query({ input: object({}), description: "seen=" + seen + "; evaluation=" + crypto.randomUUID() }, async () => seen),
    probe: query({ input: object({}), description: "Check cache and worker" }, async (call) => {
      const marker = () => ({ seen, id: crypto.randomUUID() });
      worker ??= marker();
      const cached = await call.cache.get({
        key: "access", schema: object({ seen: string(), id: string() }), freshFor: "1 hour",
        load: async () => marker(),
      });
      return { live: seen, cached, worker, caller: call.caller };
    }),
    hold: query({ input: object({}), description: "Wait for the edit" }, async (call) => {
      const response = await call.fetch(${JSON.stringify(`${gate}/wait`)}, { signal: call.signal });
      return response.json();
    }),
    nested: query({ input: object({}), description: "Check the host boundary" }, async () => {
      const statuses = [];
      for (const path of ["/mcp/whoami", "/v1/apps", "/dashboard/api/mcp/connections"]) {
        const response = await get(path, fields.admin);
        statuses.push(response.status);
        await response.text();
      }
      return statuses;
    }),
    review: (seen === "all" ? mutation : query)({
      input: object({}), description: "Review access", approval: always(),
    }, async (call) => identity(call)),
  }) };
});`;

const connections = "/dashboard/api/mcp/connections";
const fixture = Effect.gen(function* () {
  const { api, agent, target } = yield* localAgent;
  const operator = yield* pairLocalOperator;
  const mcp = yield* McpClient;
  const clients: string[] = [];
  yield* revokeClientGrants(operator, () => clients);
  const signIn = (url: string) =>
    Effect.gen(function* () {
      const consent = yield* consentTo(operator, url);
      clients.push(consent.clientId);
      expect(consent.status).toBe(200);
      return { token: yield* consent.tokens, clientId: consent.clientId };
    });
  const connection = (name: string) =>
    Effect.gen(function* () {
      const created = yield* api.request(operator, "POST", connections, {
        id: crypto.randomUUID(),
        name,
        apps: [],
      });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const view = yield* body(ConnectionView, created);
      const revoke = api.request(operator, "POST", `${connections}/${view.id}/revoke`);
      yield* Effect.addFinalizer(() => revoke.pipe(Effect.orDie));
      return { ...view, ...(yield* signIn(view.url)), revoke };
    });
  const first = yield* connection("First listing");
  const second = yield* connection("Second listing");
  const gate = yield* requestGate;
  const deployed = yield* api.request(agent, "POST", "/v1/apps/deploy", {
    owner: "local",
    name: `Listing ${crypto.randomUUID().slice(0, 8)}`,
    files: [
      { path: "index.ts", content: source(target.metadata.origin, gate.origin) },
      appsManifest,
    ],
  });
  expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
  const { app } = yield* body(Schema.Struct({ app: App }), deployed);
  yield* Effect.addFinalizer(() =>
    api.request(agent, "DELETE", `/v1/apps/${app.id}`).pipe(Effect.orDie),
  );
  const account = yield* connectLocalAccount(agent, {
    app: app.id,
    requirement: "executor",
    method: "token",
    fields: {
      admin: reveal(target.apiKey),
      first: reveal(first.token),
      second: reveal(second.token),
    },
  });
  yield* Effect.addFinalizer(() =>
    api.request(agent, "DELETE", `/v1/accounts/${account.id}`).pipe(Effect.orDie),
  );
  const save = (view: typeof first, kind: "readOnly" | "all") =>
    Effect.gen(function* () {
      const response = yield* api.request(operator, "PUT", `${connections}/${view.id}`, {
        name: view.name,
        apps: [{ app: app.id, runsAs: [{ kind: "account", id: account.id }], tools: { kind } }],
      });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
    });
  yield* save(first, "readOnly");
  yield* save(second, "readOnly");
  const path = `tools[${JSON.stringify(app.slug)}]`;
  const session = (
    label: string,
    view?: typeof first,
    mode: "model" | "browser" | "native" = "model",
    whileApproving?: Effect.Effect<void, RequestFailed>,
  ) =>
    Effect.gen(function* () {
      const access =
        view === undefined
          ? { token: target.apiKey, clientId: undefined }
          : mode === "model"
            ? view
            : yield* signIn(`${view.url}&elicitation_mode=${mode}`);
      const client = yield* mcp.connect(access.token, label, {
        mode,
        ...(view === undefined ? {} : { connection: view.id }),
        ...(whileApproving === undefined ? {} : { whileApproving }),
      });
      const tool = (name: string, args: Record<string, unknown>) =>
        client
          .use(`${label} calls ${name}`, (client, signal) =>
            client.callTool({ name, arguments: args }, undefined, { signal }),
          )
          .pipe(Effect.map((result) => result.structuredContent));
      const run = (code: string) => tool("execute", { code });
      const reviewCode = `return await ${path}.review({})`;
      const review = run(reviewCode);
      const resume = (requestId: string) =>
        tool("resume", { requestId, response: { action: "accept" } });
      const execute = (name: string) =>
        run(`return await ${path}.${name}({})`).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Execution)),
          Effect.tap(({ execution }) => Effect.sync(() => expect(execution.ok).toBe(true))),
          Effect.map(({ execution }) => execution.value),
        );
      const listed = Effect.gen(function* () {
        const expected = view?.id ?? "all";
        const description = (result: unknown) => {
          const descriptions = [
            ...JSON.stringify(result).matchAll(/seen=([^;"]+); evaluation=([0-9a-f-]{36})/gu),
          ];
          expect(descriptions.map((match) => match[1])).toEqual([expected]);
          return descriptions[0]![2];
        };
        const found = description(yield* tool("search", { namespace: app.slug, query: "seen" }));
        expect(description(yield* tool("describe", { paths: [`${path}.seen`] }))).toBe(found);
        return found;
      });
      const probe = execute("probe").pipe(Effect.flatMap(Schema.decodeUnknownEffect(Probe)));
      return {
        listed,
        run,
        probe,
        review,
        resume,
        execute,
        clientId: access.clientId,
        client,
        reviewCode,
      };
    });
  return { api, agent, operator, first, second, save, session, path, gate };
});

const stopped = {
  status: "unavailable",
  message: expect.stringContaining("changed while it waited"),
  pending: [],
};

layer(TestLive, { excludeTestServices: true })("Local MCP connection discovery", (it) => {
  it.effect(scenarios.localMcpListingScope.title, (context) =>
    withCase(
      context,
      Effect.gen(function* () {
        const { api, agent, operator, first, second, save, session, path, gate } = yield* fixture;
        const admin = yield* session("administrator");
        const shared = yield* admin.listed;
        expect(yield* admin.execute("nested")).toEqual([200, 200, 200]);
        const one = yield* session("first", first);
        const two = yield* session("second", second);
        const before = yield* one.listed;
        const other = yield* two.listed;
        expect(new Set([shared, before, other]).size).toBe(3);
        expect(yield* (yield* session("another-client", first)).listed).toBe(before);
        expect(yield* one.execute("nested")).toEqual([403, 403, 403]);
        const warm = yield* one.probe;
        expect(warm).toMatchObject({
          live: first.id,
          cached: { seen: first.id },
          worker: { seen: first.id },
          caller: {
            kind: "agent",
            provenance: { trusted: false, clientId: first.clientId, connectionId: first.id },
          },
        });
        expect(yield* one.probe).toEqual(warm);
        const separate = yield* two.probe;
        expect(separate).toMatchObject({
          live: second.id,
          cached: { seen: second.id },
          worker: { seen: second.id },
        });
        expect(separate.cached.id).not.toBe(warm.cached.id);
        expect(separate.worker.id).not.toBe(warm.worker.id);
        const running = yield* one
          .run(`
          await ${path}.hold({});
          const discovery = await tools.search.describe({ paths: [${JSON.stringify(path + ".seen")}] });
          const probe = await ${path}.probe({});
          return { discovery, probe };
        `)
          .pipe(Effect.forkChild);
        yield* gate.arrived;
        yield* save(first, "all");
        yield* gate.release;
        const result = yield* Fiber.join(running);
        expect(yield* one.listed).not.toBe(before);
        const changed = yield* one.probe;
        expect(result).toMatchObject({
          execution: {
            ok: true,
            value: {
              discovery: {
                items: [{ description: expect.stringContaining("evaluation=" + before) }],
              },
              probe: changed,
            },
          },
        });
        expect(changed.cached.id).not.toBe(warm.cached.id);
        expect(changed.worker.id).not.toBe(warm.worker.id);
        expect(yield* one.probe).toEqual(changed);
        expect(yield* two.listed).toBe(other);
        expect(yield* two.probe).toEqual(separate);
        expect(yield* admin.listed).toBe(shared);

        const apps = yield* body(
          Schema.Array(Schema.Struct({ id: Schema.String, owner: Schema.String })),
          yield* api.request(agent, "GET", "/v1/apps"),
        );
        const managed = apps.find((app) => app.owner === "executor-local");
        if (managed === undefined) return yield* Effect.die("The built-in Executor app is missing");
        const [account] = yield* localLinks(agent, managed.id);
        const selected = yield* api.request(operator, "PUT", `${connections}/${first.id}`, {
          name: first.name,
          apps: [
            { app: managed.id, runsAs: [{ kind: "account", id: account }], tools: { kind: "all" } },
          ],
        });
        expect(selected.status, JSON.stringify(selected.body)).toBe(200);
        const list = 'return await tools.executor.accounts.list({ query: { owner: "local" } })';
        expect(yield* admin.run(list)).toMatchObject({ execution: { ok: true } });
        expect(yield* one.run(list)).toMatchObject({
          execution: {
            ok: false,
            error: {
              response: {
                code: "AppProviderFailed",
                message: expect.stringContaining("HTTP 403"),
              },
            },
          },
        });
      }).pipe(Effect.provide(McpClient.layer)),
    ),
  );

  it.effect(scenarios.localMcpListingApproval.title, (context) =>
    withCase(
      context,
      Effect.gen(function* () {
        const { api, operator, first, session } = yield* fixture;
        yield* (yield* session("shared")).listed;
        const client = yield* session("browser", first, "browser");
        const waiting = yield* Schema.decodeUnknownEffect(Pending)(yield* client.review);
        if (waiting.approvalUrl === undefined) return yield* Effect.die("Expected an approval URL");
        const url = new URL(waiting.approvalUrl);
        const path = `/dashboard/api/mcp/approvals/${encodeURIComponent(waiting.requestId)}${url.search}`;
        const viewed = yield* api.request(operator, "GET", path);
        expect(viewed.status, JSON.stringify(viewed.body)).toBe(200);
        expect(viewed.body).toMatchObject({ status: "pending" });
        const answer = yield* api.request(operator, "POST", path, {
          response: { action: "accept" },
        });
        expect(answer.status, JSON.stringify(answer.body)).toBe(200);
        expect(answer.body).toMatchObject({ status: "answered" });
        expect(yield* client.resume(waiting.requestId)).toMatchObject({
          status: "completed",
          execution: {
            ok: true,
            value: {
              seen: first.id,
              caller: {
                kind: "agent",
                channel: "mcp",
                provenance: { clientId: client.clientId, connectionId: first.id },
              },
              approvedBy: {
                kind: "human",
                subject: "local",
                method: "browser",
                channel: "dashboard",
              },
            },
          },
        });
      }).pipe(Effect.provide(McpClient.layer)),
    ),
  );

  it.effect(scenarios.localMcpListingWaits.title, (context) =>
    withCase(
      context,
      Effect.gen(function* () {
        const { first, save, session } = yield* fixture;
        const model = yield* session("model", first);
        const park = model.review.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Pending)));
        expect(yield* model.resume((yield* park).requestId)).toMatchObject({
          status: "completed",
          execution: { ok: true, value: { seen: first.id } },
        });
        const waiting = yield* park;
        yield* save(first, "all");
        expect(yield* model.resume(waiting.requestId)).toMatchObject(stopped);
        const edited = yield* session("native-edit", first, "native", save(first, "readOnly"));
        expect(yield* edited.review).toMatchObject(stopped);
        const revoked = yield* session(
          "native-revoke",
          first,
          "native",
          first.revoke.pipe(
            Effect.map(({ status }) => {
              expect(status).toBe(200);
            }),
          ),
        );
        const refusal = yield* revoked.client.use(
          "Submit a native answer after revocation",
          (client, signal) => {
            const answer = new Promise<Error>((resolve) => {
              client.onerror = resolve;
            });
            return Promise.race([
              answer,
              client.callTool(
                { name: "execute", arguments: { code: revoked.reviewCode } },
                undefined,
                { signal },
              ),
            ]);
          },
        );
        expect(yield* revoked.client.elicitationCount).toBe(1);
        expect(refusal).toBeInstanceOf(StreamableHTTPError);
        expect(refusal).toMatchObject({ code: 401 });
      }).pipe(Effect.provide(McpClient.layer)),
    ),
  );
});
