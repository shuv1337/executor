import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { expect, it } from "@effect/vitest";
import { WorkflowRunPruning } from "apps";
import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Result,
  Schema,
} from "effect";
import { ShardId, Sharding, ShardingConfig, Snowflake, SqlMessageStorage } from "effect/cluster";
import * as Digest from "effect/crypto/Digest";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { Workflow, WorkflowEngine } from "effect/workflow";
import { makeRecorder, MAX_PENDING_HOST_DELETES, RUNS_TABLE } from "../../src/internal/records.ts";
import * as Retention from "../../src/internal/retention.ts";

const Job = Workflow.make("Job", {
  payload: { key: Schema.String },
  idempotencyKey: ({ key }) => key,
});

/**
 * One app instance's recorder and retention over its own database, with the host's workflow
 * account scopes as a set: binding a run adds its row if it has none (`INSERT OR IGNORE`), and
 * `workflowPruned` deletes it once the test lets the host answer. The engine under the recorder
 * records requests in SQLite and polls them there. One run starts under the host's scope
 * and ends past retention. Tests can hold the next bind, poll or host delete at its boundary.
 */
const setup = Effect.gen(function* () {
  const scopes = new Set<string>();
  const binds: Array<string> = [];
  const started: Array<string> = [];
  let beforeBind: Promise<void> | undefined;
  const bound = { ok: true, value: null } as const;
  let bindCompleted = Promise.resolve(bound);
  let beforePoll: Effect.Effect<void> = Effect.void;
  const clock = yield* Clock.Clock;
  const recorder = makeRecorder({
    now: () => clock.currentTimeMillisUnsafe(),
    bindWorkflow: (run) => {
      binds.push(run.executionId);
      scopes.add(run.executionId);
      bindCompleted =
        beforeBind === undefined ? Promise.resolve(bound) : beforeBind.then(() => bound);
      return bindCompleted;
    },
  });
  const database = yield* Layer.build(SqliteClient.layer({ filename: ":memory:" })).pipe(
    Effect.orDie,
  );
  const sql = Context.get(database, SqlClient.SqlClient);
  const sqlLayer = Layer.succeedContext(database);
  const messagesFor = (id: string) =>
    sql`SELECT entity_type FROM cluster_messages WHERE entity_id = ${id} ORDER BY entity_type`;
  const below = Layer.mergeAll(
    Layer.succeed(WorkflowEngine.WorkflowEngine, {
      execute: (_workflow: unknown, { executionId }: { readonly executionId: string }) =>
        Effect.gen(function* () {
          started.push(executionId);
          for (const type of ["Workflow/Job", "Workflow/-/DurableClock"]) {
            yield* sql`INSERT OR IGNORE INTO cluster_messages
              (message_id, shard_id, entity_type, entity_id, kind, processed, request_id)
              VALUES (${type + executionId}, 'default:1', ${type}, ${executionId}, 0, 1, 1)`;
          }
        }),
      interrupt: () => Effect.void,
      poll: (_workflow: unknown, id: string) =>
        Effect.gen(function* () {
          yield* beforePoll;
          const rows = yield* messagesFor(id);
          return rows.some((row) => row.entity_type === "Workflow/Job")
            ? Option.some(new Workflow.Complete({ exit: Exit.void }))
            : Option.none();
        }),
    } as unknown as WorkflowEngine.WorkflowEngine["Service"]),
    Layer.succeed(Sharding.Sharding, {
      getShardId: (_id, group) => ShardId.make(group, 1),
    } as Sharding.Sharding["Service"]),
    SqlMessageStorage.layer.pipe(
      Layer.provide([Digest.layerWebCrypto, ShardingConfig.layer({ shardsPerGroup: 1 })]),
      Layer.provideMerge(sqlLayer),
    ),
  );
  const context = yield* Layer.build(
    Layer.merge(below, recorder.layer.pipe(Layer.provide(below))),
  ).pipe(Effect.orDie);
  const executionId = "run-1";
  const execute = (executionId: string) =>
    Context.get(context, WorkflowEngine.WorkflowEngine).execute(Job, {
      executionId,
      payload: { key: "k" },
      discard: true,
    });

  const start = execute(executionId);
  yield* start;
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
  let reject!: () => void;
  const answered = new Promise<void>((resolve, fail) => {
    answer = resolve;
    reject = () => fail(new Error("host refused the old invocation"));
  });
  yield* Effect.addFinalizer(() => Effect.sync(answer));
  const asked: Array<string> = [];
  const askedOnce = Deferred.makeUnsafe<void>();
  const periods = {
    scheduledMs: Duration.toMillis(Retention.SCHEDULED_RUN_RETENTION),
    workflowMs: 0,
  };
  let firstDelete!: Promise<void>;
  const request = (run: { readonly executionId: string }) => {
    asked.push(run.executionId);
    if (asked.length === 1) {
      firstDelete = answered.then(() => void scopes.delete(run.executionId));
      Deferred.doneUnsafe(askedOnce, Exit.void);
      return firstDelete;
    }
    scopes.delete(run.executionId);
    return Promise.resolve();
  };
  const pruneWith = (host: typeof request | undefined, until?: number) =>
    Retention.prune(periods, host, recorder, until).pipe(Effect.provide(context));
  const prune = pruneWith(request);
  const startPrune = Effect.gen(function* () {
    const until = (yield* Clock.currentTimeMillis) + 25;
    const pruning = yield* Effect.forkChild(pruneWith(request, until));
    yield* Deferred.await(askedOnce);
    return pruning;
  });
  const settled = Effect.promise(() => firstDelete.catch(() => undefined));
  const rows = sql<{
    execution_id: string;
    active: number;
  }>`SELECT execution_id, ended_at IS NULL AS active FROM ${sql(RUNS_TABLE)} ORDER BY execution_id`;
  const endOther = Effect.gen(function* () {
    yield* execute("run-2");
    yield* sql`UPDATE ${sql(RUNS_TABLE)} SET ended_at = 0 WHERE execution_id = 'run-2'`;
    yield* sql`INSERT INTO cluster_messages
      (id, shard_id, entity_type, entity_id, kind, processed, request_id, last_reply_id)
      VALUES (-1, 'default:1', 'ClusterCron/Example', 'slot', 0, 1, -1, 1)`;
  });
  const run = { kind: "workflow", workflow: "Job", executionId } as const;
  return {
    recorder,
    scopes,
    binds,
    started,
    asked,
    executionId,
    run,
    prune,
    startPrune,
    rows,
    endOther,
    settled,
    reject,
    withoutInvocation: pruneWith(undefined),
    pruneWith,
    request,
    messages: messagesFor(executionId),
    interruptRun: Context.get(context, WorkflowEngine.WorkflowEngine).interrupt(Job, executionId),
    sql,
    answer,
    start,
    holdBind: (gate: Promise<void>) => void (beforeBind = gate),
    bindCompleted: Effect.promise(() => bindCompleted),
    holdPoll: (gate: Effect.Effect<void>) => void (beforePoll = gate),
  };
});

const refusal = { _tag: "WorkflowRunPruning", workflow: "Job", executionId: "run-1" };

it.effect(
  "a run restarted or rerun under a key whose prune waits on the host is refused as busy, and starts after it with the account scope it binds",
  () =>
    Effect.gen(function* () {
      const { recorder, scopes, binds, started, executionId, run, startPrune, answer, start } =
        yield* setup;
      const pruning = yield* startPrune;
      const result = yield* Effect.result(start);
      expect(result).toMatchObject({ _tag: "Failure", failure: refusal });
      const error: unknown = Result.isFailure(result) ? result.failure : undefined;
      expect(error instanceof WorkflowRunPruning && error.message).toBe(
        "Retention is removing the ended run under this key. Try again shortly.",
      );
      expect(yield* recorder.rerun(run)).toMatchObject({
        ok: false,
        error: { reason: "RunPruning" },
      });
      expect([binds, started]).toEqual([[], []]);
      answer();
      const pruned = yield* Fiber.join(pruning);
      expect(pruned.removed).toEqual([{ workflow: "Job", executionId }]);
      yield* start;
      expect([binds, started, [...scopes]]).toEqual([[executionId], [executionId], [executionId]]);
    }).pipe(Effect.scoped),
);

it.effect(
  "a prune interrupted while the host answers keeps refusing the run until the host's delete has landed",
  () =>
    Effect.gen(function* () {
      const {
        scopes,
        binds,
        started,
        executionId,
        startPrune,
        answer,
        start,
        prune,
        settled,
        asked,
      } = yield* setup;
      const pruning = yield* startPrune;
      yield* Fiber.interrupt(pruning);
      expect(yield* Effect.result(start)).toMatchObject({ _tag: "Failure", failure: refusal });
      expect((yield* prune).removed).toEqual([]);
      answer();
      yield* settled;
      expect((yield* prune).removed).toEqual([{ workflow: "Job", executionId }]);
      expect(asked).toEqual([executionId]);
      yield* start;
      expect([binds, started, [...scopes]]).toEqual([[executionId], [executionId], [executionId]]);
    }).pipe(Effect.scoped),
);

it.effect("the caller deadline frees the pass for another workflow and scheduled cleanup", () =>
  Effect.gen(function* () {
    const { startPrune, endOther, prune, asked, rows, executionId } = yield* setup;
    yield* TestClock.setTime(
      Snowflake.constEpochMillis + Duration.toMillis(Retention.SCHEDULED_RUN_RETENTION) + 1,
    );
    const pruning = yield* startPrune;
    yield* endOther;
    yield* TestClock.adjust(25);
    expect(pruning.pollUnsafe(), "prune returned at the caller deadline").toBeDefined();
    expect(yield* Fiber.join(pruning)).toEqual({
      scheduled: 0,
      workflows: 0,
      removed: [],
      stopped: true,
    });
    expect(yield* prune).toEqual({
      stopped: false,
      scheduled: 1,
      workflows: 1,
      removed: [{ workflow: "Job", executionId: "run-2" }],
    });
    expect(asked).toEqual([executionId, "run-2"]);
    expect(yield* rows).toEqual([{ execution_id: executionId, active: 0 }]);
  }).pipe(Effect.scoped),
);

it.effect("a timed-out key refuses execute and rerun until late success is reconciled once", () =>
  Effect.gen(function* () {
    const {
      startPrune,
      prune,
      start,
      recorder,
      run,
      answer,
      settled,
      asked,
      scopes,
      rows,
      executionId,
    } = yield* setup;
    const pruning = yield* startPrune;
    yield* TestClock.adjust(25);
    yield* Fiber.join(pruning);
    expect(yield* Effect.result(start)).toMatchObject({ _tag: "Failure", failure: refusal });
    expect(yield* recorder.rerun(run)).toMatchObject({
      ok: false,
      error: { reason: "RunPruning" },
    });
    expect((yield* prune).removed).toEqual([]);
    expect(asked).toEqual([executionId]);
    answer();
    yield* settled;
    expect(yield* Effect.result(start)).toMatchObject({ _tag: "Failure", failure: refusal });
    expect((yield* prune).removed).toEqual([{ workflow: "Job", executionId }]);
    expect(yield* rows).toEqual([]);
    yield* start;
    expect((yield* prune).removed).toEqual([]);
    expect(yield* rows).toEqual([{ execution_id: executionId, active: 1 }]);
    expect([...scopes]).toEqual([executionId]);
    expect(asked).toEqual([executionId]);
  }).pipe(Effect.scoped),
);

it.effect("a late host rejection leaves the row for a fresh authorized wake", () =>
  Effect.gen(function* () {
    const {
      startPrune,
      prune,
      reject,
      settled,
      withoutInvocation,
      asked,
      rows,
      executionId,
      scopes,
    } = yield* setup;
    const pruning = yield* startPrune;
    yield* TestClock.adjust(25);
    yield* Fiber.join(pruning);
    reject();
    yield* settled;
    expect((yield* withoutInvocation).removed).toEqual([]);
    expect(asked).toEqual([executionId]);
    expect(yield* rows).toEqual([{ execution_id: executionId, active: 0 }]);
    expect((yield* prune).removed).toEqual([{ workflow: "Job", executionId }]);
    expect(asked).toEqual([executionId, executionId]);
    expect([...scopes]).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("a second prune waits for the one in flight and asks the host about no run twice", () =>
  Effect.gen(function* () {
    const { asked, executionId, prune, startPrune, answer } = yield* setup;
    const pruning = yield* startPrune;
    const second = yield* Effect.forkChild(prune, { startImmediately: true });
    yield* TestClock.adjust(1);
    expect(second.pollUnsafe()).toBeUndefined();
    answer();
    yield* Fiber.join(pruning);
    expect((yield* Fiber.join(second)).removed).toEqual([]);
    expect(asked).toEqual([executionId]);
  }).pipe(Effect.scoped),
);

it.effect("prune skips a restart whose host bind has landed but has not answered", () =>
  Effect.gen(function* () {
    const { scopes, binds, started, executionId, prune, answer, start, holdBind } = yield* setup;
    let releaseBind!: () => void;
    const bound = new Promise<void>((resolve) => void (releaseBind = resolve));
    yield* Effect.addFinalizer(() => Effect.sync(releaseBind));
    holdBind(bound);
    const starting = yield* Effect.forkChild(start, { startImmediately: true });
    expect(binds).toEqual([executionId]);
    expect(started).toEqual([]);
    answer();
    expect((yield* prune).removed).toEqual([]);
    releaseBind();
    yield* Fiber.join(starting);
    expect([...scopes]).toEqual([executionId]);
    expect(started).toEqual([executionId]);
  }).pipe(Effect.scoped),
);

it.effect(
  "an interrupted start can leave while its outstanding host bind still excludes prune",
  () =>
    Effect.gen(function* () {
      const { scopes, binds, started, executionId, prune, answer, start, holdBind, bindCompleted } =
        yield* setup;
      let releaseBind!: () => void;
      const bound = new Promise<void>((resolve) => void (releaseBind = resolve));
      yield* Effect.addFinalizer(() => Effect.sync(releaseBind));
      holdBind(bound);
      const starting = yield* Effect.forkChild(start, { startImmediately: true });
      expect(binds).toEqual([executionId]);
      yield* Fiber.interrupt(starting);
      answer();
      expect((yield* prune).removed).toEqual([]);
      releaseBind();
      yield* bindCompleted;
      expect((yield* prune).removed).toEqual([{ workflow: "Job", executionId }]);
      expect([...scopes]).toEqual([]);
      expect(started).toEqual([]);
    }).pipe(Effect.scoped),
);

it.effect("prune skips a rerun that is waiting for the engine to read its earlier result", () =>
  Effect.gen(function* () {
    const { recorder, scopes, binds, started, executionId, run, prune, answer, holdPoll } =
      yield* setup;
    const polled = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    holdPoll(Deferred.succeed(polled, undefined).pipe(Effect.andThen(Deferred.await(release))));
    const rerunning = yield* Effect.forkChild(recorder.rerun(run));
    yield* Deferred.await(polled);
    answer();
    expect((yield* prune).removed).toEqual([]);
    yield* Deferred.succeed(release, undefined);
    expect(yield* Fiber.join(rerunning)).toEqual({ ok: true, value: { run, action: "restarted" } });
    expect([binds, started, [...scopes]]).toEqual([[executionId], [executionId], [executionId]]);
    expect((yield* prune).removed).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("an admission completed while an ended-run selection is in flight still wins", () =>
  Effect.gen(function* () {
    const { recorder, run, start } = yield* setup;
    const selected = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const select = Effect.gen(function* () {
      yield* Deferred.succeed(selected, undefined);
      yield* Deferred.await(release);
      return [run];
    });
    const pass = recorder.prunePass(
      (yield* Clock.currentTimeMillis) + 25,
      recorder.pruning(
        1,
        () => select,
        () => Effect.succeed(true),
      ),
    );
    const pruning = yield* Effect.forkChild(pass);
    yield* Deferred.await(selected);
    yield* start;
    yield* Deferred.succeed(release, undefined);
    expect(yield* Fiber.join(pruning)).toEqual([]);
  }).pipe(Effect.scoped),
);

const intact = [{ entity_type: "Workflow/-/DurableClock" }, { entity_type: "Workflow/Job" }];

for (const reason of ["expired deadline", "unauthorized wake", "host rejection"] as const) {
  it.effect(`a refused prune preserves messages and rerun after ${reason}`, () =>
    Effect.gen(function* () {
      const {
        pruneWith,
        request,
        withoutInvocation,
        messages,
        recorder,
        run,
        rows,
        scopes,
        asked,
        prune,
      } = yield* setup;
      const refused =
        reason === "expired deadline"
          ? pruneWith(request, yield* Clock.currentTimeMillis)
          : reason === "unauthorized wake"
            ? withoutInvocation
            : pruneWith(() => Promise.reject(new Error("refused")));
      expect((yield* refused).removed).toEqual([]);
      expect(yield* messages).toEqual(intact);
      expect(yield* recorder.rerun(run)).toEqual({ ok: true, value: { run, action: "restarted" } });
      expect((yield* prune).removed).toEqual([]);
      expect(yield* messages).toEqual(intact);
      expect(yield* rows).toEqual([{ execution_id: run.executionId, active: 1 }]);
      expect([...scopes]).toEqual([run.executionId]);
      expect(asked).toEqual([]);
    }).pipe(Effect.scoped),
  );
}

it.effect("a queued prune returns at its own deadline without starting cleanup", () =>
  Effect.gen(function* () {
    const { startPrune, endOther, pruneWith, request, asked, answer, prune } = yield* setup;
    yield* TestClock.setTime(
      Snowflake.constEpochMillis + Duration.toMillis(Retention.SCHEDULED_RUN_RETENTION) + 1,
    );
    const first = yield* startPrune;
    yield* endOther;
    const second = yield* Effect.forkChild(
      pruneWith(request, (yield* Clock.currentTimeMillis) + 5),
      { startImmediately: true },
    );
    yield* TestClock.adjust(5);
    expect(second.pollUnsafe(), "the queued caller reached its deadline").toBeDefined();
    expect(yield* Fiber.join(second)).toEqual({
      scheduled: 0,
      workflows: 0,
      removed: [],
      stopped: true,
    });
    expect(first.pollUnsafe()).toBeUndefined();
    expect(asked).toEqual(["run-1"]);
    answer();
    yield* Fiber.join(first);
    expect((yield* prune).scheduled).toEqual(1);
  }).pipe(Effect.scoped),
);

it.effect("a cancellation poll cannot postpone a pending or acknowledged deletion", () =>
  Effect.gen(function* () {
    const {
      recorder,
      interruptRun,
      holdPoll,
      startPrune,
      answer,
      settled,
      prune,
      messages,
      executionId,
    } = yield* setup;
    yield* interruptRun;
    const polled = Deferred.makeUnsafe<void>();
    const resume = Deferred.makeUnsafe<void>();
    holdPoll(Deferred.succeed(polled, undefined).pipe(Effect.andThen(Deferred.await(resume))));
    const reconciling = yield* Effect.forkChild(recorder.reconcile);
    yield* Deferred.await(polled);
    const first = yield* startPrune;
    yield* TestClock.adjust(25);
    yield* Fiber.join(first);
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(reconciling);
    expect(yield* messages).toEqual(intact);
    answer();
    yield* settled;
    yield* recorder.reconcile;
    expect(recorder.take()?.runs.map((update) => update.status)).toEqual(["cancelling"]);
    expect((yield* prune).removed).toEqual([{ workflow: "Job", executionId }]);
    expect(yield* messages).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("a later host rejection preserves earlier removals and stateCleared reporting", () =>
  Effect.gen(function* () {
    const { endOther, pruneWith, recorder, rows } = yield* setup;
    yield* endOther;
    const calls: Array<string> = [];
    const step = yield* pruneWith(({ executionId }) => {
      calls.push(executionId);
      return calls.length === 1 ? Promise.resolve() : Promise.reject(new Error("refused"));
    });
    expect(calls).toHaveLength(2);
    expect(step).toMatchObject({
      workflows: 1,
      stopped: true,
      removed: [{ workflow: "Job", executionId: calls[0] }],
    });
    recorder.stateCleared(step.removed);
    expect(recorder.take()?.runs).toMatchObject([
      { run: { executionId: calls[0] }, stateCleared: true },
    ]);
    expect(yield* rows).toEqual([{ execution_id: calls[1], active: 0 }]);
  }).pipe(Effect.scoped),
);

const fillHostDeletes = () =>
  Effect.gen(function* () {
    const { sql, endOther, pruneWith, rows } = yield* setup;
    yield* TestClock.setTime(
      Snowflake.constEpochMillis + Duration.toMillis(Retention.SCHEDULED_RUN_RETENTION) + 1,
    );
    for (let i = 0; i < MAX_PENDING_HOST_DELETES; i++) {
      yield* sql`INSERT INTO ${sql(RUNS_TABLE)} (workflow, execution_id, payload, created_at, ended_at)
        VALUES ('Job', ${"extra-" + i}, '{}', 0, 0)`;
    }
    const held: Array<{
      id: string;
      answer: () => void;
      reject: () => void;
      result: Promise<void>;
    }> = [];
    yield* Effect.addFinalizer(() => Effect.sync(() => held.forEach((call) => call.answer())));
    for (let i = 0; i < MAX_PENDING_HOST_DELETES; i++) {
      const asked = Deferred.makeUnsafe<void>();
      const step = pruneWith(
        ({ executionId }) => {
          let answer!: () => void;
          let reject!: () => void;
          const result = new Promise<void>((resolve, fail) => {
            answer = resolve;
            reject = () => fail(new Error("refused"));
          });
          held.push({ id: executionId, answer, reject, result });
          Deferred.doneUnsafe(asked, Exit.void);
          return result;
        },
        (yield* Clock.currentTimeMillis) + 1,
      );
      const fiber = yield* Effect.forkChild(step);
      yield* Deferred.await(asked);
      yield* TestClock.adjust(1);
      expect((yield* Fiber.join(fiber)).removed).toEqual([]);
    }
    expect(new Set(held.map((call) => call.id)).size).toBe(MAX_PENDING_HOST_DELETES);
    return { held, endOther, pruneWith, sql, rows };
  });

it.effect("pending host deletes stay capped while scheduled and acknowledged work proceeds", () =>
  Effect.gen(function* () {
    const { held, endOther, pruneWith } = yield* fillHostDeletes();
    yield* endOther;
    const fresh: Array<string> = [];
    const next = pruneWith(({ executionId }) => {
      fresh.push(executionId);
      return Promise.reject(new Error("refused"));
    });
    expect(yield* next).toMatchObject({ scheduled: 1, workflows: 0 });
    expect(fresh).toEqual([]);
    const first = held[0]!;
    const last = held.at(-1)!;
    first.reject();
    last.answer();
    yield* Effect.promise(() => Promise.allSettled([first.result, last.result]));
    expect((yield* next).removed).toEqual([{ workflow: "Job", executionId: last.id }]);
    expect(fresh).toEqual([first.id]);
  }).pipe(Effect.scoped),
);

it.effect("a full recorder drains acknowledgements outside the SQL selection window", () =>
  Effect.gen(function* () {
    const { held, sql, rows, pruneWith } = yield* fillHostDeletes();
    const earlier = Retention.PRUNE_LIMIT + MAX_PENDING_HOST_DELETES + 1;
    for (let i = 1; i <= earlier; i++) {
      yield* sql`INSERT INTO ${sql(RUNS_TABLE)} (rowid, workflow, execution_id, payload, created_at, ended_at)
        VALUES (${-i}, 'Job', ${"earlier-" + i}, '{}', 0, 0)`;
    }
    const total = (yield* rows).length;
    const calls = held.map((call) => call.id);
    const acknowledged = new Set(calls);
    for (const call of held) call.answer();
    yield* Effect.promise(() => Promise.all(held.map((call) => call.result)));
    const prune = pruneWith(({ executionId }) => {
      calls.push(executionId);
      return Promise.resolve();
    });
    const first = yield* prune;
    expect(first.workflows).toBe(Retention.PRUNE_LIMIT);
    expect(new Set(first.removed.slice(0, held.length).map((run) => run.executionId))).toEqual(
      acknowledged,
    );
    expect((yield* rows).some((row) => acknowledged.has(row.execution_id))).toBe(false);
    expect(calls).toHaveLength(Retention.PRUNE_LIMIT);
    expect((yield* prune).workflows).toBe(total - Retention.PRUNE_LIMIT);
    expect(yield* rows).toEqual([]);
    expect(new Set(calls).size).toBe(calls.length);
  }).pipe(Effect.scoped),
);
