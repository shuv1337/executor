import { expect } from "@effect/vitest";
import { makeControlledClock, property, tests } from "@executor-js/lab";
import { Clock, Deferred, Effect, Fiber } from "effect";
import { makeAppRunner, type AppRunnerHost } from "../src/implementation/app-runner.ts";
import { compileDeadline } from "../src/implementation/worker-build.ts";
import declarations from "./compile-startup.verifies.ts";

tests(declarations, {
  cancel: property(
    {},
    () =>
      Effect.gen(function* () {
        const clock = yield* makeControlledClock(0);
        const loading = yield* Deferred.make<void>();
        const module = yield* Deferred.make<void, DOMException>();
        const events: string[] = [];
        const start = () => {
          Deferred.doneUnsafe(loading, Effect.void);
          // oxlint-disable-next-line executor/no-manual-effect-runtime-in-tests -- WorkerEntrypoint.start returns a disposable RPC promise.
          const startup = Effect.runPromise(Deferred.await(module)).then(() =>
            events.push("initialized"),
          );
          return Object.assign(startup, {
            [Symbol.dispose]() {
              events.push("cancelled");
              Deferred.doneUnsafe(
                module,
                Effect.fail(new DOMException("Startup cancelled", "AbortError")),
              );
            },
          });
        };
        const runner = makeAppRunner({
          loader: { get: () => ({ getEntrypoint: () => ({ start }) }) },
        } as unknown as AppRunnerHost);
        const deadline = compileDeadline();
        deadline.report("declaration");
        const build = yield* runner
          .declare({ protocol: 14, mainModule: "index.js", modules: {} }, {})
          .pipe(
            deadline.limit,
            Effect.provideService(Clock.Clock, clock.clock),
            Effect.flip,
            Effect.forkChild,
          );
        yield* Deferred.await(loading);
        yield* clock.sleeping("4 minutes");
        yield* clock.advance("4 minutes");
        expect(yield* Fiber.join(build)).toMatchObject({
          _tag: "RuntimeBuildFailed",
          stage: "declaration",
        });
        expect(yield* Deferred.succeed(module, undefined)).toBe(false);
        expect(events).toEqual(["cancelled"]);
      }),
    { runs: 1 },
  ),
});
