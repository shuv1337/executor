import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { expect, it } from "@effect/vitest";
import { Context, Effect, Layer, Schema } from "effect";
import { MessageStorage, Sharding } from "effect/cluster";
import { Workflow, WorkflowEngine } from "effect/workflow";
import { makeRecorder } from "../../src/internal/records.ts";

const payload = { key: "k" };
const Job = Workflow.make("Job", {
  payload: { key: Schema.String },
  idempotencyKey: ({ key }) => key,
});
const JobLive = Job.toLayer(() => Effect.interrupt);

const setup = Effect.gen(function* () {
  const executionId = yield* Job.executionId(payload);
  const sql = Layer.succeedContext(
    yield* Layer.build(SqliteClient.layer({ filename: ":memory:" })).pipe(Effect.orDie),
  );
  const memory = Context.get(
    yield* Layer.build(WorkflowEngine.layerMemory),
    WorkflowEngine.WorkflowEngine,
  );
  const releases: Array<boolean> = [];
  const runner = (replay: "registration" | "interrupt" | "held") => {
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
      execute: () => Effect.succeed(executionId) as never,
      interrupt: () => Effect.suspend(() => (replay === "interrupt" ? attempt : Effect.void)),
    });
    const below = Layer.mergeAll(
      sql,
      Layer.succeed(WorkflowEngine.WorkflowEngine, engine),
      Layer.succeed(MessageStorage.MessageStorage, {} as MessageStorage.MessageStorage["Service"]),
      Layer.succeed(Sharding.Sharding, {} as Sharding.Sharding["Service"]),
    );
    return JobLive.pipe(Layer.provideMerge(recorder.layer.pipe(Layer.provide(below))));
  };
  return { executionId, releases, runner };
});

it.effect("a cold runner ends the bound run when it replays a persisted cancellation", () =>
  Effect.gen(function* () {
    const { executionId, releases, runner } = yield* setup;
    yield* Effect.gen(function* () {
      yield* Job.execute(payload, { discard: true });
      yield* Job.interrupt(executionId);
    }).pipe(Effect.provide(runner("held")));
    expect(releases).toEqual([]);
    yield* Layer.build(runner("registration"));
    expect(releases).toEqual([true]);
  }).pipe(Effect.scoped),
);

it.effect("an attempt interrupted before the engine answers cancel releases its binding", () =>
  Effect.gen(function* () {
    const { executionId, releases, runner } = yield* setup;
    yield* Effect.gen(function* () {
      yield* Job.execute(payload, { discard: true });
      yield* Job.interrupt(executionId);
    }).pipe(Effect.provide(runner("interrupt")));
    expect(releases).toEqual([true]);
  }).pipe(Effect.scoped),
);
