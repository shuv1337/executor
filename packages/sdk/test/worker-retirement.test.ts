import { expect } from "@effect/vitest";
import { makeControlledClock, property, tests } from "@executor-js/lab";
import { Clock, Effect, Exit, Schema, Tracer } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  makeAppRunner,
  type AppInvocation,
  type AppRunnerHost,
} from "../src/implementation/app-runner.ts";
import {
  makeAppWorkerResidency,
  type RetiredWorker,
} from "../src/implementation/app-worker-residency.ts";
import { invocationBuildLoader } from "../src/implementation/app-runtime.ts";
import { workerdHostHandler } from "../src/implementation/workerd-client.ts";
import type { BlobStorage } from "../src/contracts/blobs.ts";
import declarations from "./worker-retirement.verifies.ts";

const base: AppInvocation = {
  app: "app",
  build: "build",
  accounts: { app: {} },
  database: false,
  command: { operation: "call", tool: "probe", input: {} },
  headers: {},
};

const recordingTracer = () => {
  const spans: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  const identities = (name: string) =>
    spans
      .filter((span) => span.name === name)
      .map((span) => span.attributes.get("executor.worker.identity"));
  return { tracer, identities };
};

const settledTasks = () => {
  const outcomes: Array<Promise<"settled" | "rejected">> = [];
  return {
    waitUntil: (task: Promise<unknown>) => {
      outcomes.push(
        task.then(
          () => "settled" as const,
          () => "rejected" as const,
        ),
      );
    },
    all: Effect.promise(() => Promise.all(outcomes)),
  };
};

tests(declarations, {
  report: property(
    {
      failure: Schema.Literals(["throws", "rejects", "settles"]),
      workers: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: 5 })),
    },
    ({ failure, workers }) =>
      Effect.gen(function* () {
        const events: Array<string> = [];
        const reported: Array<ReadonlyArray<RetiredWorker>> = [];
        const tasks = settledTasks();
        const residency = makeAppWorkerResidency({
          limit: 1,
          idleSeconds: 0,
          report: (_reason, _attempts, retired) => {
            events.push("report");
            reported.push(retired);
            if (failure === "throws") throw new Error("the report was refused");
            return failure === "rejects"
              ? Promise.reject(new Error("the report was refused"))
              : Promise.resolve();
          },
        });
        const held = yield* Effect.forEach(
          Array.from({ length: workers }, (_, index) => index),
          (index) =>
            residency
              .hold(
                `app-${index}:selection:connection:revision`,
                {
                  run: Effect.sync(() => {
                    events.push(`unload ${index}`);
                    return true;
                  }),
                  abandon: () => undefined,
                },
                tasks.waitUntil,
                { app: `app-${index}`, kind: "worker", worker: `app-${index}` },
              )
              .pipe(Effect.flatten, Effect.exit),
        );
        expect(
          held.map(Exit.isSuccess),
          "holding and releasing each worker survives the report",
        ).toEqual(held.map(() => true));
        expect(events).toEqual(
          Array.from({ length: workers - 1 }, (_, index) => ["report", `unload ${index}`]).flat(),
        );
        expect(reported).toEqual(
          Array.from({ length: workers - 1 }, (_, index) => [
            { app: `app-${index}`, kind: "worker", idleSeconds: 0 },
          ]),
        );
        expect(yield* tasks.all).toEqual(Array.from({ length: workers - 1 }, () => "settled"));
      }),
  ),
  sweep: property(
    {
      idleSeconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 })),
      refusals: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
    },
    ({ idleSeconds, refusals }) =>
      Effect.gen(function* () {
        const clock = yield* makeControlledClock(0);
        const events: Array<string> = [];
        const tasks = settledTasks();
        const residency = makeAppWorkerResidency({
          limit: 4,
          idleSeconds,
          report: async (reason, _attempts, retired) => {
            events.push(`report ${reason} ${retired.map((worker) => worker.idleSeconds).join()}`);
          },
        });
        const cycle = (waitUntil: (task: Promise<unknown>) => void) =>
          residency
            .hold(
              "app:selection:connection:revision",
              {
                run: Effect.sync(() => {
                  events.push("unload");
                  return true;
                }),
                abandon: () => undefined,
              },
              waitUntil,
              { app: "app", kind: "worker", worker: "app" },
            )
            .pipe(Effect.flatten, Effect.provideService(Clock.Clock, clock.clock), Effect.exit);
        const refused = yield* Effect.forEach(
          Array.from({ length: refusals }, (_, index) => index),
          () =>
            cycle(() => {
              events.push("refused");
              throw new Error("the request context is closed");
            }),
        );
        expect(
          refused.map(Exit.isSuccess),
          "a release whose registration is refused still succeeds",
        ).toEqual(refused.map(() => true));
        expect(yield* clock.pending, "a refused registration starts no idle sweep").toEqual([]);
        expect(Exit.isSuccess(yield* cycle(tasks.waitUntil)), "a later release succeeds").toBe(
          true,
        );
        yield* clock.sleeping(`${idleSeconds} seconds`);
        yield* clock.advance(`${idleSeconds} seconds`);
        expect(
          events,
          "the later release arms the sweep, which reports and unloads the idle worker",
        ).toEqual([
          ...Array.from({ length: refusals }, () => "refused"),
          `report idle ${idleSeconds}`,
          "unload",
        ]);
        expect(yield* tasks.all).toEqual(["settled", "settled"]);
      }),
  ),
  identity: property(
    { connection: Schema.NonEmptyString, revision: Schema.NonEmptyString },
    (generated, { setup }) =>
      Effect.gen(function* () {
        const run = ++setup.runs;
        const connection = `conn_${generated.connection}`;
        const revision = `rev_${generated.revision}`;
        const { tracer, identities } = recordingTracer();
        const tasks = settledTasks();
        const start = () =>
          Promise.resolve({
            result: async () => ({ answered: true }),
            cancel: async () => undefined,
            [Symbol.dispose]() {},
          });
        // external: The host stubs supply only the entrypoint, retire, facet and unload calls these invocations and their unloads use.
        const runner = makeAppRunner({
          loader: {
            get: () => ({ getEntrypoint: () => ({ start, retire: async () => true }) }),
          },
          data: () => ({
            invoke: (_input: unknown, load: () => Promise<unknown>) =>
              Effect.promise(async () => {
                await load();
                return { value: { answered: true }, revision: 1 };
              }),
          }),
          unloadFacet: () => Effect.succeed(true),
          outbound: () => null,
          waitUntil: tasks.waitUntil,
          residency: makeAppWorkerResidency({
            limit: 1,
            idleSeconds: 0,
            report: async () => undefined,
          }),
        } as unknown as AppRunnerHost);
        const builds = { worker: `worker-build-${run}`, facet: `facet-build-${run}` };
        const probe = (input: AppInvocation) =>
          Effect.gen(function* () {
            const loader = yield* invocationBuildLoader(
              input,
              Effect.succeed({ protocol: 14, mainModule: "index.js", modules: {} }),
            );
            return yield* runner.invoke(input, { load: loader.load, elicit: null, controls: null });
          }).pipe(Effect.scoped, Effect.provideService(Tracer.Tracer, tracer));
        const scoped = (suffix: string, database = false) => ({
          ...base,
          build: database ? builds.facet : builds.worker,
          database,
          callerConnection: `${connection}${suffix}`,
          callerConnectionRevision: revision,
        });
        yield* probe(scoped("-first"));
        yield* probe(scoped("-second"));
        yield* probe({ ...base, build: builds.worker, callerConnection: connection });
        yield* probe(scoped("-facet", true));
        yield* probe(scoped("-first"));
        yield* tasks.all;

        const invoked = identities("runtime.app.invoke");
        expect(invoked).toHaveLength(5);
        const [first, second, revisionless, facet, again] = invoked;
        for (const identity of [first, second, facet]) {
          expect(identity).toMatch(/^app:[0-9a-f]{16}$/);
          expect(identity).not.toContain(connection);
          expect(identity).not.toContain(revision);
        }
        expect(new Set([first, second, facet]).size).toBe(3);
        expect(again).toBe(first);
        expect(revisionless).toBe("anonymous");
        expect(
          identities("runtime.app.build.load"),
          "a build load names the invoked worker or facet",
        ).toEqual([first, facet]);
        expect(
          identities("runtime.app.worker.unload"),
          "an unload names the invoked worker or facet",
        ).toEqual([first, second, facet]);
      }),
    { setup: Effect.sync(() => ({ runs: 0 })) },
  ),
  command: property(
    {
      excess: Schema.Literals(["none", "command", "retired"]),
      value: Schema.String,
    },
    ({ excess, value }) =>
      Effect.gen(function* () {
        const entry = { app: "app", kind: "worker", idleSeconds: 3 };
        const command = {
          operation: "worker-retirement",
          reason: "capacity",
          attempts: 1,
          retired: [excess === "retired" ? { ...entry, worker: value } : entry],
          ...(excess === "command" ? { worker: value } : {}),
        };
        // external: A worker-retirement command reads neither the executor nor build storage.
        const handle = yield* workerdHostHandler({
          executor: Effect.die("A worker-retirement command reads no executor"),
          blobs: {} as BlobStorage,
        });
        const response = yield* handle.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("https://host.internal/workflows", {
                method: "POST",
                body: JSON.stringify(command),
              }),
            ),
          ),
        );
        const reply = yield* Effect.promise(() => HttpServerResponse.toWeb(response).json());
        expect(reply).toEqual(
          excess === "none"
            ? { ok: true, value: null }
            : { ok: false, error: expect.objectContaining({ reason: "engine" }) },
        );
      }),
  ),
});
