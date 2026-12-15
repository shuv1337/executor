import { Effect, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { drainOutput } from "./bounded-output.ts";

class ToolchainError extends Schema.TaggedError<ToolchainError>()("ToolchainError", {
  message: Schema.String,
}) {}

const node24 = /^v24\.\d+\.\d+/u;
const hints = {
  node: "Use Node 24.x (see .node-version) and check node --version on PATH.",
  bun: "Use Bun 1.4.x (fork CI uses 1.4.4) and check bun --version on PATH.",
};

const probe = (tool: keyof typeof hints) => {
  const failure = (reason: string) => new ToolchainError({ message: `${reason} ${hints[tool]}` });
  return Effect.gen(function* () {
    const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* processes.spawn(
      ChildProcess.make(tool, ["--version"], { stderr: "ignore" }),
    );
    const [stdout, code] = yield* Effect.all([drainOutput(child.stdout, 128), child.exitCode], {
      concurrency: "unbounded",
    });
    if (code !== 0) return yield* failure(`${tool} --version exited ${code}.`);
    if (stdout.truncated)
      return yield* failure(`${tool} --version output exceeded 128 characters.`);
    return stdout.text.trim();
  }).pipe(
    Effect.scoped,
    Effect.catchTag("PlatformError", () =>
      Effect.fail(failure(`Cannot run ${tool} --version on PATH.`)),
    ),
  );
};

export const checkToolchain = Effect.gen(function* () {
  const node = yield* probe("node");
  if (!node24.test(node))
    return yield* new ToolchainError({
      message: `E2E found Node ${node || "(unknown)"} on PATH. ${hints.node}`,
    });
  if (!("bun" in process.versions) && !node24.test(process.version))
    return yield* new ToolchainError({
      message: `E2E is running under Node ${process.version} but PATH has Node ${node}. Launch E2E with Node 24.x.`,
    });
  const bun = yield* probe("bun");
  if (!/^1\.4\.\d+$/u.test(bun))
    return yield* new ToolchainError({
      message: `E2E found Bun ${bun || "(unknown)"}. ${hints.bun}`,
    });
  return { node, bun };
});
