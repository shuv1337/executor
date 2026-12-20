import { expect } from "@effect/vitest";
import { property, tests } from "@executor-js/lab";
import { Effect, Exit, Schema, Tracer } from "effect";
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
                { app: `app-${index}`, kind: "worker" },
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
  identity: property(
    { connection: Schema.NonEmptyString, revision: Schema.NonEmptyString },
    (generated) =>
      Effect.gen(function* () {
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
        // external: The WorkerLoader stub supplies only the entrypoint and retire RPCs this non-database invocation and its unload use.
        const runner = makeAppRunner({
          loader: {
            get: () => ({ getEntrypoint: () => ({ start, retire: async () => true }) }),
          },
          data: () => ({}),
          outbound: () => null,
          waitUntil: tasks.waitUntil,
          residency: makeAppWorkerResidency({
            limit: 1,
            idleSeconds: 0,
            report: async () => undefined,
          }),
        } as unknown as AppRunnerHost);
        const probe = (input: AppInvocation) =>
          runner
            .invoke(input, {
              load: async () => ({ protocol: 14, mainModule: "index.js", modules: {} }),
              elicit: null,
              controls: null,
            })
            .pipe(Effect.provideService(Tracer.Tracer, tracer));
        const scoped = (suffix: string) => ({
          ...base,
          callerConnection: `${connection}${suffix}`,
          callerConnectionRevision: revision,
        });
        yield* probe(scoped("-first"));
        yield* probe(scoped("-second"));
        yield* probe({ ...base, callerConnection: connection });
        yield* tasks.all;

        const invoked = identities("runtime.app.invoke");
        expect(invoked).toHaveLength(3);
        const [first, second, revisionless] = invoked;
        for (const identity of [first, second]) {
          expect(identity).toMatch(/^app:[0-9a-f]{16}$/);
          expect(identity).not.toContain(connection);
          expect(identity).not.toContain(revision);
        }
        expect(first).not.toBe(second);
        expect(revisionless).toBe("anonymous");
        expect(
          identities("runtime.app.worker.unload"),
          "an unload names the invoked worker",
        ).toEqual([first]);
      }),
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
