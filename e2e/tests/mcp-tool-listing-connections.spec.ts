import { expect, layer } from "@effect/vitest";
import { Deferred, Effect, Fiber, Redacted, Schema } from "effect";
import { randomBytes, randomUUID } from "node:crypto";
import { scenarios } from "../test-plan.ts";
import { Actors } from "../support/actors.ts";
import { Api, body } from "../support/api.ts";
import { appsManifest } from "../support/apps-release.ts";
import { connectionsPath } from "../support/app-accounts.ts";
import { HostedLive, withHostedCase } from "../support/case.ts";
import { App, Resource } from "../support/contracts.ts";
import { Evidence, Telemetry, type DeliveredSpan } from "../support/evidence.ts";
import { McpClient } from "../support/mcp-client.ts";
import { ConnectionView, Execution } from "../support/mcp-connections.ts";
import { Target } from "../support/platform.ts";

const Token = Schema.Struct({ key: Schema.RedactedFromValue(Schema.String), id: Schema.String });
const Pending = Schema.Struct({
  status: Schema.Literal("approval-required"),
  requestId: Schema.String,
  approvalUrl: Schema.optional(Schema.String),
});
const Unavailable = Schema.Struct({
  status: Schema.Literal("unavailable"),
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

const listerFiles = (origin: string) => [
  {
    path: "index.ts",
    content: `import { defineApp, defineProvider, mutation, query, router, secrets, object, string } from "apps";
import { always } from "apps/operations/approval";
const executor = defineProvider({
  name: "executor reader",
  hosts: [${JSON.stringify(new URL(origin).host)}],
  auth: { token: secrets({ label: "Executor token", fields: object({ token: string() }) }) },
});
export default defineApp({ user: { accounts: { executor } } }, async (ctx) => {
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
  return { tools: router({
    seen: query({ input: object({}), description: "seen=" + seen + "; evaluation=" + crypto.randomUUID() }, async () => seen),
    act: (seen.startsWith("connection:") ? query : mutation)({ input: object({}), description: "Acts as its connection allows", approval: always() }, async () => seen),
    gate: mutation({ input: object({}), description: "Waits for approval", approval: always() }, async () => seen),
  }) };
});`,
  },
  appsManifest,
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

const fixture = Effect.gen(function* () {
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
    [deploy("Connection lister", listerFiles(target.metadata.origin)), deploy("Plain", plainFiles)],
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
      const resume = (operation: string, requestId: string) =>
        tool(operation, "resume", { requestId, response: { action: "accept" } });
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
      return { listed, run, resume };
    });
  return { api, org, actors, lister, plain, entries, connection, session };
});

layer(HostedLive, { excludeTestServices: true })("MCP tool listings per connection", (it) => {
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
      Effect.gen(function* () {
        const { api, org, actors, lister, entries, connection, session } = yield* fixture;
        const scoped = yield* connection([entries.lister]);
        const client = yield* session("scoped connection", scoped);
        const before = yield* client.listed(lister, "seen");
        expect(before.seen).toBe(`connection:${scoped.id}:apps=1`);
        expect(yield* client.listed(lister, "seen")).toEqual(before);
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
      }).pipe(Effect.provide(McpClient.layer)),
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
        const { actors, lister, entries, connection, session } = yield* fixture;
        const readOnly = yield* connection([{ ...entries.lister, tools: { kind: "readOnly" } }]);
        const wide = yield* evidence.step(
          "Full access fills the shared listing, where the tool writes",
          (yield* session("full access")).listed(lister, "seen"),
        );
        expect(wide.seen).toBe("all");
        const scoped = yield* session("read-only connection", readOnly, "browser");
        const pending = yield* Schema.decodeUnknownEffect(Pending)(
          yield* scoped.run(
            "The connection calls the tool its own listing declares read-only",
            `return await tools[${JSON.stringify(lister.slug)}].act({})`,
          ),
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
          value: `connection:${readOnly.id}:apps=1`,
        });
      }).pipe(Effect.provide(McpClient.layer)),
    ),
  );

  it.effect(scenarios.mcpToolListingWithoutRevision.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const api = yield* Api,
          telemetry = yield* Telemetry;
        const { actors, org, lister, entries, connection } = yield* fixture;
        const [started, other] = yield* Effect.all(
          [connection([entries.lister]), connection([entries.lister])],
          { concurrency: 2 },
        );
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
              { ...approver, traceparent: `00-${traceId}-${randomBytes(8).toString("hex")}-01` },
            );
            expect(answered.status, JSON.stringify(answered.body)).toBe(200);
            expect((yield* body(Answered, answered)).result.value).toBe(
              `connection:${started.id}:apps=1`,
            );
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
          });
        yield* approve({});
        yield* approve({ "x-executor-caller-connection": other.id });
      }).pipe(Effect.provide(McpClient.layer)),
    ),
  );

  it.effect(scenarios.mcpToolListingParkedProgram.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const { api, org, actors, lister, entries, connection, session } = yield* fixture;
        const scoped = yield* connection([entries.lister]);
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
          `connection:${scoped.id}:apps=1`,
          `connection:${scoped.id}:apps=1`,
        ]);
        const parked = yield* park("Park a program, then change its connection");
        const updated = yield* api.request(
          actors.owner,
          "PUT",
          `${org}/mcp-connections/${scoped.id}`,
          { name: scoped.name, apps: [entries.lister, entries.plain] },
        );
        expect(updated.status, JSON.stringify(updated.body)).toBe(200);
        const refused = yield* client.resume("Resume it after the change", parked.requestId);
        expect(JSON.stringify(refused)).not.toContain(`connection:${scoped.id}:apps=1`);
        expect((yield* Schema.decodeUnknownEffect(Unavailable)(refused)).message).toContain(
          "changed while it waited",
        );
        expect((yield* client.listed(lister, "seen")).seen).toBe(`connection:${scoped.id}:apps=2`);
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
