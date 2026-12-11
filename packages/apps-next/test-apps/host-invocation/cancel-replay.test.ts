import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { expect, it } from "@effect/vitest";
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Schema } from "effect";
import { Sharding, ShardingConfig, SqlMessageStorage } from "effect/cluster";
import * as Digest from "effect/crypto/Digest";
import { SqlClient } from "effect/sql";
import { Workflow, WorkflowEngine } from "effect/workflow";
import { makeRecorder, RUNS_TABLE } from "../../src/internal/records.ts";
import * as Retention from "../../src/internal/retention.ts";

const payload = { key: "k" };
const Job = Workflow.make("Job", {
  payload: { key: Schema.String },
  idempotencyKey: ({ key }) => key,
});
const JobLive = Job.toLayer(() => Effect.interrupt);

const setup = Effect.gen(function* () {
  const executionId = yield* Job.executionId(payload);
  const sql = Context.get(
    yield* Layer.build(SqliteClient.layer({ filename: ":memory:" })).pipe(Effect.orDie),
    SqlClient.SqlClient,
  );
  const storage = SqlMessageStorage.layer.pipe(
    Layer.provide([Digest.layerWebCrypto, ShardingConfig.layer({ shardsPerGroup: 1 })]),
    Layer.provideMerge(Layer.succeed(SqlClient.SqlClient, sql)),
  );
  const memory = Context.get(
    yield* Layer.build(WorkflowEngine.layerMemory),
    WorkflowEngine.WorkflowEngine,
  );
  const releases: Array<boolean> = [];
  const runner = (
    replay: "registration" | "interrupt" | "held",
    options: {
      readonly failRead?: boolean;
      readonly poll?: WorkflowEngine.WorkflowEngine["Service"]["poll"];
    } = {},
  ) => {
    const recorder = makeRecorder({
      beginRun: () => ({ ok: true, value: { invocation: "lease" } }),
      endRun: (_lease, { terminal }) => void releases.push(terminal),
    });
    let attempt = Effect.void;
    const engine = WorkflowEngine.WorkflowEngine.of({
      ...memory,
      register: (_workflow, execute) => {
        attempt = Effect.asVoid(
          Effect.exit(
            execute(payload as never, executionId).pipe(
              Effect.provideService(
                WorkflowEngine.WorkflowInstance,
                WorkflowEngine.WorkflowInstance.initial(Job, executionId),
              ),
            ),
          ),
        ) as typeof attempt;
        return replay === "registration" ? attempt : Effect.void;
      },
      execute: (_workflow, run) =>
        Effect.as(replay === "registration" ? attempt : Effect.void, run.executionId) as never,
      interrupt: () => Effect.suspend(() => (replay === "interrupt" ? attempt : Effect.void)),
      poll: options.poll ?? memory.poll,
    });
    const recorderSql = options.failRead
      ? new Proxy(sql, {
          get(target, key, receiver) {
            if (key !== "unsafe") return Reflect.get(target, key, receiver);
            return (query: string, params?: ReadonlyArray<unknown>) =>
              target.unsafe(
                query.startsWith(`SELECT workflow, execution_id FROM ${RUNS_TABLE}`)
                  ? "SELECT * FROM missing_cancel_marks"
                  : query,
                params,
              );
          },
        })
      : sql;
    const below = Layer.mergeAll(
      storage,
      Layer.succeed(WorkflowEngine.WorkflowEngine, engine),
      Layer.succeed(Sharding.Sharding, {} as Sharding.Sharding["Service"]),
    );
    return {
      layer: JobLive.pipe(
        Layer.provideMerge(
          recorder.layer.pipe(
            Layer.provide(Layer.merge(below, Layer.succeed(SqlClient.SqlClient, recorderSql))),
          ),
        ),
      ),
      prune: Retention.prune({ scheduledMs: 0, workflowMs: 0 }, undefined, recorder).pipe(
        Effect.provide(storage),
      ),
      reconcile: recorder.reconcile,
      attempt: Effect.suspend(() => attempt),
    };
  };
  const requestCancel = Effect.gen(function* () {
    yield* Job.execute(payload, { discard: true });
    yield* Job.interrupt(executionId);
  }).pipe(Effect.provide(runner("held").layer));
  return { executionId, releases, runner, requestCancel, sql };
});

it.effect("a cold runner ends the bound run when it replays a persisted cancellation", () =>
  Effect.gen(function* () {
    const { releases, runner, requestCancel } = yield* setup;
    yield* requestCancel;
    expect(releases).toEqual([]);
    yield* Layer.build(runner("registration").layer);
    expect(releases).toEqual([true]);
  }).pipe(Effect.scoped),
);

it.effect("an attempt interrupted before the engine answers cancel releases its binding", () =>
  Effect.gen(function* () {
    const { executionId, releases, runner } = yield* setup;
    yield* Effect.gen(function* () {
      yield* Job.execute(payload, { discard: true });
      yield* Job.interrupt(executionId);
    }).pipe(Effect.provide(runner("interrupt").layer));
    expect(releases).toEqual([true]);
  }).pipe(Effect.scoped),
);

it.effect(
  "after pruning a restored cancel, a same-key start can suspend without ending its binding",
  () =>
    Effect.gen(function* () {
      const { executionId, releases, requestCancel, runner, sql } = yield* setup;
      yield* requestCancel;
      yield* sql`UPDATE ${sql(RUNS_TABLE)} SET ended_at = -1 WHERE execution_id = ${executionId}`;
      const cold = runner("registration");
      const resident = yield* Layer.build(cold.layer);
      expect(releases).toEqual([true]);
      expect((yield* cold.prune).removed).toEqual([{ workflow: Job._tag, executionId }]);
      yield* Job.execute(payload, { discard: true }).pipe(Effect.provideContext(resident));
      expect(releases).toEqual([true, false]);
    }).pipe(Effect.scoped),
);

it.effect("a runner rebuild replaces in-memory cancel marks with the persisted marks", () =>
  Effect.gen(function* () {
    const { executionId, releases, requestCancel, runner, sql } = yield* setup;
    yield* requestCancel;
    const cold = runner("registration");
    yield* Layer.build(cold.layer);
    expect(releases).toEqual([true]);
    yield* sql`UPDATE ${sql(RUNS_TABLE)} SET cancel_requested_at = NULL WHERE execution_id = ${executionId}`;
    yield* Layer.build(cold.layer);
    expect(releases).toEqual([true, false]);
  }).pipe(Effect.scoped),
);

it.effect("a runner cannot replay when its persisted cancellation marks cannot be read", () =>
  Effect.gen(function* () {
    const { releases, requestCancel, runner } = yield* setup;
    yield* requestCancel;
    const startup = yield* Effect.exit(
      Layer.build(runner("registration", { failRead: true }).layer),
    );
    expect(startup._tag).toBe("Failure");
    if (Exit.isFailure(startup))
      expect(Cause.pretty(startup.cause)).toMatch(/missing_cancel_marks/u);
    expect(releases).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect(
  "reconciliation does not restore the cancel mark of a run pruned while another poll waits",
  () =>
    Effect.gen(function* () {
      const { executionId, releases, runner, sql } = yield* setup;
      const first = { key: "first" };
      const firstId = yield* Job.executionId(first);
      const pollingFirst = Deferred.makeUnsafe<void>();
      const resumePoll = Deferred.makeUnsafe<void>();
      const resident = runner("held", {
        poll: (_workflow, id) =>
          id === firstId
            ? Deferred.succeed(pollingFirst, undefined).pipe(
                Effect.andThen(Deferred.await(resumePoll)),
                Effect.as(Option.none()),
              )
            : Effect.succeedNone,
      });
      const context = yield* Layer.build(resident.layer);
      yield* Effect.gen(function* () {
        yield* Job.execute(first, { discard: true });
        yield* Job.interrupt(firstId);
        yield* Job.execute(payload, { discard: true });
        yield* Job.interrupt(executionId);
      }).pipe(Effect.provideContext(context));
      yield* sql`UPDATE ${sql(RUNS_TABLE)} SET ended_at = -1 WHERE execution_id = ${executionId}`;

      const reconciling = yield* Effect.forkChild(resident.reconcile);
      yield* Deferred.await(pollingFirst);
      expect((yield* resident.prune).removed).toEqual([{ workflow: Job._tag, executionId }]);
      yield* Deferred.succeed(resumePoll, undefined);
      yield* Fiber.join(reconciling);

      yield* Job.execute(payload, { discard: true }).pipe(Effect.provideContext(context));
      yield* resident.attempt;
      expect(releases).toEqual([false]);
    }).pipe(Effect.scoped),
);
