import { expect, layer } from "@effect/vitest";
import { Effect, Schedule, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { body } from "../support/api.ts";
import { HostedLive, withHostedCase } from "../support/case.ts";
import { McpClient } from "../support/mcp-client.ts";
import { consentTo } from "../support/mcp-connections.ts";
import { Target } from "../support/platform.ts";
import { appAddress, selfHostAppsHostSetup } from "../support/self-host-apps.ts";
import { scenarios } from "../test-plan.ts";

const files = [
  {
    path: "package.json",
    content: JSON.stringify({
      name: "workflow-account-pins",
      type: "module",
      private: true,
      dependencies: { apps: "2.0.0-next.4", effect: "4.1.6" },
    }),
  },
  {
    path: "migrations/0001_probes.sql",
    content: `CREATE TABLE probes (name TEXT PRIMARY KEY, member TEXT NOT NULL, result TEXT);`,
  },
  {
    path: "index.ts",
    content: `
import { Accounts, Provider, Session, Settings } from "apps"
import { Cron, Effect, Layer, Redacted, Schema } from "effect"
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai"
import { ClusterCron } from "effect/cluster"
import { SqlClient } from "effect/sql"
import { Activity, DurableClock, Workflow, WorkflowEngine } from "effect/workflow"

export const accounts = Accounts.declare({
  user: {
    external: Provider.many(Provider.apiKey({ name: "External workflow key", label: "Key" })),
    executor: Provider.apiKey({ name: "Executor", label: "Key" }),
  },
  app: { shared: Provider.apiKey({ name: "App-owned workflow key", label: "Key" }) },
})
export const settings = Settings.declare({
  RETENTION_FIXTURE: Settings.text("Retention fixture", { default: "initial" }),
})

const check = (account: Accounts.Account) => Effect.all({
  token: account.accessToken.pipe(Effect.isSuccess),
  rejection: account.reportRejected(Redacted.make("a previously issued fixture token")).pipe(Effect.isSuccess),
})

const probe = (name: string, member: string) => Effect.gen(function* () {
  const external = yield* accounts.user.external.of(member)
  const checks = yield* Effect.forEach(external, (account) =>
    Effect.map(check(account), (result) => [account.label, result] as const),
  )
  const executor = yield* accounts.user.executor.of(member)
  const shared = yield* accounts.app.shared
  const result = {
    external: Object.fromEntries(checks),
    executor: yield* check(executor),
    shared: yield* check(shared),
  }
  const sql = yield* SqlClient.SqlClient
  yield* sql\`INSERT INTO probes VALUES (\${name}, \${member}, \${JSON.stringify(result)})
    ON CONFLICT (name) DO UPDATE SET result = excluded.result\`
}).pipe(Effect.orDie)

const Probe = Workflow.make("Probe", {
  payload: { name: Schema.String, member: Schema.String },
  idempotencyKey: ({ name }) => name,
})
const workflow = Probe.toLayer(({ name, member }) => Effect.gen(function* () {
  yield* DurableClock.sleep({ name: "pause", duration: "5 seconds", inMemoryThreshold: "0 seconds" })
  yield* Activity.make({ name: "use-accounts", execute: probe(name, member) })
}))

const job = ClusterCron.make({
  name: "probe-job",
  cron: Cron.parseUnsafe("0 0 1 1 *", "UTC"),
  execute: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const [input] = yield* sql<{ member: string }>\`SELECT member FROM probes WHERE name = 'unpinned'\`
    if (input !== undefined) yield* probe("scheduled", input.member)
  }).pipe(Effect.orDie),
})

const Start = Tool.make("start", {
  parameters: Schema.Struct({ name: Schema.String }),
  success: Schema.String,
  dependencies: [WorkflowEngine.WorkflowEngine],
}).annotate(Tool.Readonly, true)
const Age = Tool.make("age", {
  parameters: Schema.Struct({ executionId: Schema.String }),
  success: Schema.Number,
  dependencies: [SqlClient.SqlClient],
})
const Tools = Toolkit.make(Start, Age)
const handlers = Tools.toLayer({
  start: ({ name }) => Effect.gen(function* () {
    const { user } = yield* Session.current
    const payload = { name, member: user.id }
    return yield* Probe.execute(payload, { discard: true })
  }).pipe(Effect.orDie),
  age: ({ executionId }) => Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const aged = yield* sql\`UPDATE apps_runs SET ended_at = 1
      WHERE workflow = 'Probe' AND execution_id = \${executionId} AND ended_at IS NOT NULL
      RETURNING execution_id\`
    return aged.length
  }).pipe(Effect.orDie),
})

export const app = Layer.mergeAll(workflow, job, McpServer.toolkit(Tools).pipe(
  Layer.provide(handlers),
  Layer.provide(McpServer.layerHttpRequestScoped({
    name: "workflow-account-pins", version: "1.0.0", path: "/mcp",
    protocols: [McpProtocol.v2026_07_28],
  })),
))
`,
  },
];

const warmFiles = [
  {
    path: "package.json",
    content: JSON.stringify({
      name: "warm-workflow-account-pins",
      type: "module",
      private: true,
      dependencies: { apps: "2.0.0-next.4", effect: "4.1.6" },
    }),
  },
  {
    path: "index.ts",
    content: `
import { Access, Accounts, Provider, Session } from "apps"
import { Effect, Layer, Redacted, Schema } from "effect"
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { Activity, Workflow, WorkflowEngine } from "effect/workflow"

export const access = Access.declare({ public: ["/public-start"] })

export const accounts = Accounts.declare({
  user: {
    external: Provider.many(Provider.apiKey({ name: "External workflow key", label: "Key" })),
    executor: Provider.apiKey({ name: "Executor", label: "Key" }),
  },
  app: { shared: Provider.apiKey({ name: "App-owned workflow key", label: "Key" }) },
})

const signals = new Map()
const signal = (name) => {
  let found = signals.get(name)
  if (found === undefined) {
    let resolve = () => {}
    const done = new Promise((settle) => { resolve = settle })
    found = { done, resolve }
    signals.set(name, found)
  }
  return found
}

const outcome = (effect) => Effect.match(effect, {
  onFailure: (error) => error._tag + ": " + (error.message ?? ""),
  onSuccess: () => "ok",
})
const check = (account) => Effect.all({
  token: outcome(account.accessToken),
  rejection: outcome(account.reportRejected(Redacted.make("a previously issued fixture token"))),
})
const each = (listed) => Effect.map(
  Effect.forEach(listed, (account) => Effect.map(check(account), (result) => [account.label, result])),
  Object.fromEntries,
)

const probe = (name, owner, other) => Effect.gen(function* () {
  yield* Effect.promise(() => signal("gate:" + name).done)
  const exit = yield* Effect.exit(Effect.gen(function* () {
    return {
      external: yield* each(yield* accounts.user.external.of(owner)),
      executor: yield* check(yield* accounts.user.executor.of(owner)),
      shared: yield* check(yield* accounts.app.shared),
      other: yield* each(yield* accounts.user.external.of(other)),
    }
  }))
  const result = exit._tag === "Success" ? exit.value : { failed: String(exit.cause) }
  signal("probe:" + name).resolve(result)
  return JSON.stringify(result)
})

const Payload = { name: Schema.String, owner: Schema.String, other: Schema.String }
const Warm = Workflow.make("Warm", { payload: Payload, idempotencyKey: ({ name }) => name })
const WarmParent = Workflow.make("WarmParent", { payload: Payload, idempotencyKey: ({ name }) => name })

const WarmLive = Warm.toLayer(({ name, owner, other }) =>
  Effect.asVoid(Activity.make({ name: "probe", success: Schema.String, execute: probe(name, owner, other) })),
)
const WarmParentLive = WarmParent.toLayer(({ name, owner, other }) =>
  Effect.asVoid(Warm.execute({ name: name + "/child", owner, other }, { discard: true })),
)

const Start = Tool.make("start", {
  parameters: Schema.Struct({ name: Schema.String, other: Schema.String, child: Schema.Boolean }),
  success: Schema.String,
  dependencies: [WorkflowEngine.WorkflowEngine],
}).annotate(Tool.Readonly, true)
const Release = Tool.make("release", {
  parameters: Schema.Struct({ names: Schema.Array(Schema.String) }),
  success: Schema.String,
}).annotate(Tool.Readonly, true)
const Tools = Toolkit.make(Start, Release)
const handlers = Tools.toLayer({
  start: ({ name, other, child }) => Effect.gen(function* () {
    const { user } = yield* Session.current
    const payload = { name, owner: user.id, other }
    if (child) yield* WarmParent.execute(payload, { discard: true })
    else yield* Warm.execute(payload, { discard: true })
    return name
  }).pipe(Effect.orDie),
  release: ({ names }) => Effect.promise(async () => {
    for (const name of names) signal("gate:" + name).resolve()
    const seen = await Promise.all(names.map((name) => signal("probe:" + name).done))
    return JSON.stringify(Object.fromEntries(names.map((name, index) => [name, seen[index]])))
  }),
})

const PublicStart = HttpRouter.add("POST", "/public-start", Effect.gen(function* () {
  const params = new URL((yield* HttpServerRequest.HttpServerRequest).url, "http://app").searchParams
  const payload = { name: params.get("name") ?? "", owner: params.get("owner") ?? "", other: params.get("other") ?? "" }
  yield* Warm.execute(payload, { discard: true })
  return HttpServerResponse.text("started")
}))

export const app = Layer.mergeAll(WarmLive, WarmParentLive, PublicStart, McpServer.toolkit(Tools).pipe(
  Layer.provide(handlers),
  Layer.provide(McpServer.layerHttpRequestScoped({
    name: "warm-workflow-account-pins", version: "1.0.0", path: "/mcp",
    protocols: [McpProtocol.v2026_07_28],
  })),
))
`,
  },
];

const Started = Schema.Struct({
  execution: Schema.Struct({
    ok: Schema.Literal(true),
    value: Schema.Struct({ ok: Schema.Literal(true), value: Schema.String }),
  }),
});
const Connection = Schema.Struct({ id: Schema.String, url: Schema.String });
const Answered = Schema.Struct({
  execution: Schema.Struct({
    ok: Schema.Literal(true),
    value: Schema.Struct({ ok: Schema.Literal(true), value: Schema.String }),
  }),
});
const Run = Schema.Struct({
  run: Schema.String,
  status: Schema.String,
  generation: Schema.Number,
  cleanedUp: Schema.NullOr(Schema.Struct({ stateAt: Schema.String })),
});
const Runs = Schema.Struct({ runs: Schema.Array(Run) });
const Checked = Schema.Struct({ token: Schema.Boolean, rejection: Schema.Boolean });
const Probe = Schema.Struct({
  external: Schema.Record(Schema.String, Checked),
  executor: Checked,
  shared: Checked,
});
const Outcome = Schema.Struct({ token: Schema.String, rejection: Schema.String });
const WarmProbe = Schema.Struct({
  external: Schema.Record(Schema.String, Outcome),
  executor: Outcome,
  shared: Outcome,
  other: Schema.Record(Schema.String, Outcome),
});
const Released = Schema.fromJsonString(Schema.Record(Schema.String, WarmProbe));
const succeeded = (outcome: typeof Outcome.Type) => ({
  token: outcome.token === "ok",
  rejection: outcome.rejection === "ok",
});
const each = (outcomes: Readonly<Record<string, typeof Outcome.Type>>) =>
  Object.fromEntries(
    Object.entries(outcomes).map(([label, outcome]) => [label, succeeded(outcome)]),
  );
const seen = (released: string) =>
  Object.fromEntries(
    Object.entries(Schema.decodeUnknownSync(Released)(released)).map(([name, probe]) => [
      name,
      {
        external: each(probe.external),
        executor: succeeded(probe.executor),
        shared: succeeded(probe.shared),
        other: each(probe.other),
      },
    ]),
  );
const Probes = Schema.Struct({
  rows: Schema.Array(Schema.Tuple([Schema.String, Schema.fromJsonString(Probe)])),
});

layer(HostedLive, { excludeTestServices: true })("Durable workflow account scope", (it) => {
  it.effect(scenarios.selfHostWorkflowAccountPins.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const { api, actors, prefix, deploy, linkKey, agent, setSetting } =
          yield* selfHostAppsHostSetup;
        const mcp = yield* McpClient;
        const owner = actors.owner;
        const app = yield* deploy(owner, `Workflow pins ${randomUUID().slice(0, 8)}`, files);
        const path = `${prefix}/apps/${app.id}`;
        const first = yield* linkKey(owner, app.id, "external", "Account A");
        const second = yield* linkKey(owner, app.id, "external", "Account B");
        const executor = yield* linkKey(owner, app.id, "executor", "Executor fixture");
        yield* linkKey(owner, app.id, "shared", "App-owned fixture");
        const args = (name: string) => ({
          calls: { path: `tools[${JSON.stringify(app.slug)}].start`, input: { name } },
        });
        const pinned = (name: string, account: string) =>
          Effect.gen(function* () {
            const created = yield* api.request(owner, "POST", `${prefix}/mcp-connections`, {
              id: randomUUID(),
              name: `${name} ${randomUUID().slice(0, 8)}`,
              apps: [
                {
                  app: app.id,
                  runsAs: [
                    { kind: "account", id: account },
                    { kind: "account", id: executor },
                  ],
                  tools: { kind: "all" },
                },
              ],
            });
            expect(created.status, JSON.stringify(created.body)).toBe(200);
            const connection = yield* body(Connection, created);
            const consent = yield* consentTo(owner, connection.url);
            const client = yield* mcp.connect(yield* consent.tokens, name, {
              connection: connection.id,
            });
            const called = yield* client.use(name, (client, signal) =>
              client.callTool({ name: "call", arguments: args(name) }, undefined, { signal }),
            );
            return (yield* Schema.decodeUnknownEffect(Started)(called.structuredContent)).execution
              .value.value;
          });
        const asOwner = yield* agent(owner, "workflow-unpinned");
        const unpinned = asOwner.tool("Start an unpinned run", "call", args("unpinned"), Started);
        const [firstRun, secondRun] = yield* Effect.all(
          [pinned("pin-a", first), pinned("pin-b", second), unpinned],
          { concurrency: 3 },
        );

        const until = <A>(read: Effect.Effect<A, unknown>, ready: (value: A) => boolean) =>
          read.pipe(
            Effect.flatMap((value) => (ready(value) ? Effect.succeed(value) : Effect.fail(value))),
            Effect.retry({ schedule: Schedule.spaced("200 millis"), times: 150 }),
          );
        const workflows = api
          .request(owner, "GET", `${path}/runs?name=Probe`)
          .pipe(Effect.flatMap((response) => body(Runs, response)));
        const completed = yield* until(
          workflows,
          ({ runs }) => runs.filter((run) => run.status === "completed").length === 3,
        );
        const selected = completed.runs.find((run) => run.run.endsWith(firstRun));
        if (selected === undefined) return yield* Effect.die("The pinned run was not recorded");
        expect(completed.runs.some((run) => run.run.endsWith(secondRun))).toBe(true);
        const probes = api
          .request(owner, "POST", `${path}/database/query`, {
            sql: "SELECT name, result FROM probes ORDER BY name",
          })
          .pipe(Effect.flatMap((response) => body(Probes, response)));
        const allowed = { token: true, rejection: true };
        const refused = { token: false, rejection: false };
        const expected = {
          "pin-a": {
            external: { "Account A": allowed, "Account B": refused },
            executor: refused,
            shared: allowed,
          },
          "pin-b": {
            external: { "Account A": refused, "Account B": allowed },
            executor: refused,
            shared: allowed,
          },
          unpinned: {
            external: { "Account A": allowed, "Account B": allowed },
            executor: refused,
            shared: allowed,
          },
        };
        expect(Object.fromEntries((yield* probes).rows)).toEqual(expected);
        const rerun = yield* api.request(
          owner,
          "POST",
          `${path}/runs/${encodeURIComponent(selected.run)}/rerun`,
        );
        expect(rerun.status, JSON.stringify(rerun.body)).toBe(200);
        const scheduled = yield* api.request(owner, "POST", `${path}/jobs/probe-job/run`);
        expect(scheduled.status, JSON.stringify(scheduled.body)).toBe(200);
        yield* until(workflows, ({ runs }) =>
          runs.some(
            (run) => run.run === selected.run && run.generation === 2 && run.status === "completed",
          ),
        );
        const after = yield* until(probes, ({ rows }) => rows.length === 4);
        expect(Object.fromEntries(after.rows)).toEqual({
          ...expected,
          scheduled: expected.unpinned,
        });

        const Aged = Schema.Struct({
          execution: Schema.Struct({
            ok: Schema.Literal(true),
            value: Schema.Struct({ ok: Schema.Literal(true), value: Schema.Number }),
          }),
        });
        const aged = yield* asOwner.tool(
          "Age the completed pinned run beyond retention",
          "call",
          {
            calls: {
              path: `tools[${JSON.stringify(app.slug)}].age`,
              input: { executionId: firstRun },
            },
          },
          Aged,
        );
        expect(aged.execution.value.value).toBe(1);
        const trigger = yield* asOwner.tool(
          "Schedule another wake",
          "call",
          args("prune-trigger"),
          Started,
        );
        yield* until(
          workflows,
          ({ runs }) =>
            runs.some((run) => run.run === selected.run && run.cleanedUp !== null) &&
            runs.some(
              (run) =>
                run.run.endsWith(trigger.execution.value.value) && run.status === "completed",
            ),
        );
        const beforeReuse = yield* api.request(owner, "POST", `${path}/database/query`, {
          sql: "SELECT entity_type, tag, processed, deliver_at IS NOT NULL FROM cluster_messages WHERE entity_id = ? ORDER BY entity_type, tag",
          params: [firstRun],
        });
        expect(beforeReuse.body).toMatchObject({ rows: [] });
        // external: age out Effect's old activation too, which the synthetic ended_at cannot do.
        yield* setSetting(owner, app.id, "RETENTION_FIXTURE", "after-retention");
        expect(yield* pinned("pin-a", second), "the original idempotency key can be reused").toBe(
          firstRun,
        );
        yield* until(workflows, ({ runs }) =>
          runs.some(
            (run) =>
              run.run === selected.run &&
              run.generation === 3 &&
              run.status === "completed" &&
              run.cleanedUp === null,
          ),
        );
        expect(Object.fromEntries((yield* probes).rows)["pin-a"]).toEqual(expected["pin-b"]);
      }).pipe(Effect.provide(McpClient.layer)),
    ),
  );

  it.effect(scenarios.selfHostWarmWorkflowAccountPins.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const { api, actors, prefix, deploy, linkKey, agent, appHost, userOf, setAudience } =
          yield* selfHostAppsHostSetup;
        const mcp = yield* McpClient;
        const target = yield* Target;
        const { owner, member } = actors;
        const app = yield* deploy(owner, `Warm pins ${randomUUID().slice(0, 8)}`, warmFiles);
        yield* setAudience(app.id, { kind: "everyone" });
        const first = yield* linkKey(owner, app.id, "external", "Account A");
        yield* linkKey(owner, app.id, "external", "Account B");
        const executor = yield* linkKey(owner, app.id, "executor", "Executor fixture");
        yield* linkKey(owner, app.id, "shared", "App-owned fixture");
        const memberKey = yield* linkKey(member, app.id, "external", "Member account");
        const ownerId = (yield* userOf(owner)).id;
        const memberId = (yield* userOf(member)).id;
        const call = (tool: string, input: unknown) => ({
          calls: { path: `tools[${JSON.stringify(app.slug)}].${tool}`, input },
        });
        const connected = (actor: typeof owner, name: string, accounts: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const created = yield* api.request(actor, "POST", `${prefix}/mcp-connections`, {
              id: randomUUID(),
              name: `${name} ${randomUUID().slice(0, 8)}`,
              apps: [
                {
                  app: app.id,
                  runsAs: accounts.map((id) => ({ kind: "account", id })),
                  tools: { kind: "all" },
                },
              ],
            });
            expect(created.status, JSON.stringify(created.body)).toBe(200);
            const connection = yield* body(Connection, created);
            const consent = yield* consentTo(actor, connection.url);
            const client = yield* mcp.connect(yield* consent.tokens, name, {
              connection: connection.id,
            });
            return (step: string, tool: string, input: unknown) =>
              Effect.flatMap(
                client.use(`${name}: ${step}`, (client, signal) =>
                  client.callTool({ name: "call", arguments: call(tool, input) }, undefined, {
                    signal,
                  }),
                ),
                (called) => Schema.decodeUnknownEffect(Answered)(called.structuredContent),
              ).pipe(Effect.map((answered) => answered.execution.value.value));
          });
        const asMemberA = yield* connected(owner, "warm-pin-a", [first, executor]);
        const asMemberB = yield* connected(member, "warm-pin-b", [memberKey]);

        expect(
          yield* asMemberA("start a detached run", "start", {
            name: "warm-a",
            other: memberId,
            child: false,
          }),
        ).toBe("warm-a");
        expect(
          yield* asMemberA("start a detached parent", "start", {
            name: "warm-parent",
            other: memberId,
            child: true,
          }),
        ).toBe("warm-parent");
        const released = yield* asMemberB("release the runs while this call is open", "release", {
          names: ["warm-a", "warm-parent/child"],
        });
        const allowed = { token: true, rejection: true };
        const refused = { token: false, rejection: false };
        const pinnedToA = {
          external: { "Account A": allowed, "Account B": refused },
          executor: refused,
          shared: allowed,
          other: { "Member account": refused },
        };
        expect(seen(released), released).toEqual({
          "warm-a": pinnedToA,
          "warm-parent/child": pinnedToA,
        });

        const started = yield* appAddress(
          target.metadata.origin,
          yield* appHost(app),
          `/public-start?name=public&owner=${encodeURIComponent(ownerId)}&other=${encodeURIComponent(memberId)}`,
          {},
          { method: "POST", body: "" },
        );
        expect(started, started.text).toMatchObject({ status: 200, text: "started" });
        const asOwner = yield* agent(owner, "warm-unpinned");
        const releasedPublic = yield* asOwner.tool(
          "Release the public request's run",
          "call",
          call("release", { names: ["public"] }),
          Answered,
        );
        expect(
          seen(releasedPublic.execution.value.value),
          releasedPublic.execution.value.value,
        ).toEqual({
          public: {
            external: { "Account A": allowed, "Account B": allowed },
            executor: refused,
            shared: allowed,
            other: { "Member account": allowed },
          },
        });
      }).pipe(Effect.provide(McpClient.layer)),
    ),
  );
});
