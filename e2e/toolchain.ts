import { Effect, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

class ToolchainError extends Schema.TaggedError<ToolchainError>()("ToolchainError", {
  message: Schema.String,
}) {}

const bunError = (reason: string) =>
  new ToolchainError({
    message: `${reason} Use Bun 1.4.x (fork CI uses 1.4.4) and check bun --version on PATH.`,
  });

export const checkToolchain = Effect.gen(function* () {
  if (!process.version.startsWith("v24."))
    return yield* new ToolchainError({
      message: `E2E found Node ${process.version}. Switch to Node 24.x and check node --version on PATH.`,
    });

  const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* processes.spawn(
    ChildProcess.make("bun", ["--version"], { stderr: "ignore" }),
  );
  const [stdout, code] = yield* Effect.all(
    [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
    { concurrency: "unbounded" },
  );
  if (code !== 0) return yield* bunError(`bun --version exited ${code}.`);
  const bun = stdout.trim();
  if (!/^1\.4\.\d+$/u.test(bun)) return yield* bunError(`E2E found Bun ${bun || "(unknown)"}.`);
  return bun;
}).pipe(
  Effect.scoped,
  Effect.catchTag("PlatformError", () => Effect.fail(bunError("Cannot run bun --version."))),
);
