import { Deferred, Effect, Fiber, Ref, Schema, Stream } from "effect";
import type { ChildProcessSpawner } from "effect/process";

export class CloudStartFailed extends Schema.TaggedError<CloudStartFailed>()("CloudStartFailed", {
  operation: Schema.String,
}) {
  get message() {
    return `Cloud test environment failed: ${this.operation}`;
  }
}

export const outputLines = (child: ChildProcessSpawner.ChildProcessHandle) =>
  Stream.merge(
    child.stdout.pipe(Stream.decodeText(), Stream.splitLines),
    child.stderr.pipe(Stream.decodeText(), Stream.splitLines),
  );

const alchemyDevFailures = [
  "alchemy dev: apply failed;",
  "alchemy dev: apply was interrupted internally",
  "alchemy dev: run failed;",
  "alchemy dev: run was interrupted internally",
];

export const alchemyResourceFailure = (line: string) => {
  const match =
    /^\[[^\]]+\] \w+ \(#\d+\): \[([^\]]+)\] fail\b[^—]*—\s*(.*?)(?: \(\d+(?:\.\d+)?m?s\))?$/.exec(
      line,
    );
  return match === null ? undefined : { resource: match[1] ?? "", reason: match[2] ?? "" };
};

// external: These messages come from Workerd.ts in Alchemy 2.0.0-beta.80.
const workerdStartupResourceReasons = new Set([
  "SystemError: Failed to spawn the Workers runtime (workerd) process.",
  "SystemError: Failed to start the Workers runtime (workerd) process.",
  "SystemError: Failed to write to the workerd process stdin.",
  "SystemError: The workerd process did not have a stdin.",
  "SystemError: The workerd process did not have a control fd.",
]);

export const isAlchemyDevFailure = (line: string) => {
  if (alchemyDevFailures.some((prefix) => line.startsWith(prefix))) return true;
  const resourceFailure = alchemyResourceFailure(line);
  return resourceFailure !== undefined && workerdStartupResourceReasons.has(resourceFailure.reason);
};

export const unboundPort = (reason: string) => {
  const match = /^Could not bind to port (\d+) /.exec(reason);
  return match === null ? undefined : Number(match[1]);
};

const reportLines = 40;

export const followAlchemyDev = (
  child: ChildProcessSpawner.ChildProcessHandle,
  onLine: (line: string) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const failed = yield* Deferred.make<void>();
    const report = yield* Ref.make<ReadonlyArray<string>>([]);
    const reading = yield* outputLines(child).pipe(
      Stream.runForEach((line) =>
        onLine(line).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              if (yield* Deferred.isDone(failed)) {
                yield* Ref.update(report, (lines) =>
                  lines.length < reportLines ? [...lines, line] : lines,
                );
              } else if (isAlchemyDevFailure(line)) {
                yield* Ref.set(report, [line]);
                yield* Deferred.succeed(failed, undefined);
              }
            }),
          ),
        ),
      ),
      Effect.forkScoped,
    );
    return {
      failed: Deferred.await(failed),
      report: child.kill({ forceKillAfter: "15 seconds" }).pipe(
        Effect.ignore,
        Effect.andThen(Fiber.join(reading)),
        Effect.ignore,
        Effect.andThen(Ref.get(report)),
        Effect.map((lines) => lines.join("\n")),
      ),
    };
  });

export const awaitCloudDevReady = <E, R>(
  ready: Effect.Effect<void, E, R>,
  server: ChildProcessSpawner.ChildProcessHandle,
  dev: Effect.Success<ReturnType<typeof followAlchemyDev>>,
  describeResourceFailures: Effect.Effect<string>,
) =>
  Effect.gen(function* () {
    const outcome = yield* Effect.raceAllFirst([
      ready.pipe(Effect.as("ready" as const)),
      server.exitCode.pipe(Effect.ignore, Effect.as("exited" as const)),
      dev.failed.pipe(Effect.as("alchemy-failed" as const)),
    ]);
    if (outcome === "ready") return;
    if (outcome === "exited")
      return yield* new CloudStartFailed({
        operation: "Cloud stopped before readiness; see cloud.log",
      });

    const failures = yield* describeResourceFailures;
    const report = yield* dev.report;
    return yield* new CloudStartFailed({
      operation: `Alchemy could not start every Cloud resource${failures === "" ? "" : ` (${failures})`}; see cloud.log. Alchemy reported:\n${report}`,
    });
  });
