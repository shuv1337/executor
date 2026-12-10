import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { expect, it } from "@effect/vitest";
import { Clock, Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Schema } from "effect";
import { Sharding, ShardingConfig, SqlMessageStorage } from "effect/cluster";
import * as Digest from "effect/crypto/Digest";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { Workflow, WorkflowEngine } from "effect/workflow";
import { makeRecorder, RUNS_TABLE } from "../../src/internal/records.ts";
import * as Retention from "../../src/internal/retention.ts";

const Job = Workflow.make("Job", {
  payload: { key: Schema.String },
  idempotencyKey: ({ key }) => key,
});

/**
 * One app instance's recorder and retention over its own database, with the host's workflow
 * account scopes as a set: binding a run adds its row if it has none (`INSERT OR IGNORE`), and
 * `workflowPruned` deletes it once the test lets the host answer. The engine under the recorder
 * only notes what reaches it, so nothing runs on its own. One run starts under the host's scope
 * and ends past retention; the prune of it is left waiting on the host's answer.
 */
const setup = Effect.gen(function* () {
  const scopes = new Set<string>();
  const binds: Array<string> = [];
  const started: Array<string> = [];
  const clock = yield* Clock.Clock;
  const recorder = makeRecorder({
    now: () => clock.currentTimeMillisUnsafe(),
    bindWorkflow: async (run) => {
      binds.push(run.executionId);
      scopes.add(run.executionId);
      return { ok: true, value: null };
    },
  });
  const sqlLayer = Layer.succeedContext(
    yield* Layer.build(SqliteClient.layer({ filename: ":memory:" })).pipe(Effect.orDie),
  );
  const below = Layer.mergeAll(
    Layer.succeed(WorkflowEngine.WorkflowEngine, {
      execute: (_workflow: unknown, options: { readonly executionId: string }) =>
        Effect.sync(() => void started.push(options.executionId)),
    } as unknown as WorkflowEngine.WorkflowEngine["Service"]),
    Layer.succeed(Sharding.Sharding, {} as Sharding.Sharding["Service"]),
    SqlMessageStorage.layer.pipe(
      Layer.provide([Digest.layerWebCrypto, ShardingConfig.layer({ shardsPerGroup: 1 })]),
      Layer.provideMerge(sqlLayer),
    ),
  );
  const context = yield* Layer.build(
    Layer.merge(below, recorder.layer.pipe(Layer.provide(below))),
  ).pipe(Effect.orDie);
  const executionId = "run-1";
  const start = Context.get(context, WorkflowEngine.WorkflowEngine).execute(Job, {
    executionId,
    payload: { key: "k" },
    discard: true,
  });

  yield* start;
  const sql = Context.get(context, SqlClient.SqlClient);
  yield* sql`UPDATE ${sql(RUNS_TABLE)} SET ended_at = 0 WHERE execution_id = ${executionId}`.pipe(
    Effect.orDie,
  );
  yield* TestClock.adjust(Duration.millis(1));
  expect([binds.splice(0), started.splice(0), [...scopes]]).toEqual([
    [executionId],
    [executionId],
    [executionId],
  ]);

  let answer!: () => void;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const asked = Deferred.makeUnsafe<void>();
  const pruning = yield* Retention.prune(
    { scheduledMs: Duration.toMillis(Retention.SCHEDULED_RUN_RETENTION), workflowMs: 0 },
    async (run) => {
      Deferred.doneUnsafe(asked, Exit.void);
      await answered;
      scopes.delete(run.executionId);
    },
    recorder.pruning,
  ).pipe(Effect.provide(context), Effect.forkChild);
  yield* Deferred.await(asked);
  const restart = start.pipe(Effect.forkChild({ startImmediately: true }));
  return { scopes, binds, started, executionId, pruning, answer, restart };
});

it.effect(
  "a run restarted under a key whose prune waits on the host starts after it, and keeps the account scope it binds",
  () =>
    Effect.gen(function* () {
      const { scopes, binds, started, executionId, pruning, answer, restart } = yield* setup;
      const restarted = yield* restart;
      expect([binds, started]).toEqual([[], []]);
      answer();
      const pruned = yield* Fiber.join(pruning);
      yield* Fiber.join(restarted);
      expect(pruned.removed).toEqual([{ workflow: "Job", executionId }]);
      expect([binds, started, [...scopes]]).toEqual([[executionId], [executionId], [executionId]]);
    }).pipe(Effect.scoped),
);

it.effect("a prune interrupted while the host answers lets the run it held start", () =>
  Effect.gen(function* () {
    const { scopes, binds, started, executionId, pruning, restart } = yield* setup;
    const restarted = yield* restart;
    expect([binds, started]).toEqual([[], []]);
    yield* Fiber.interrupt(pruning);
    yield* Fiber.join(restarted);
    expect([binds, started, [...scopes]]).toEqual([[executionId], [executionId], [executionId]]);
  }).pipe(Effect.scoped),
);
