import { Effect, FileSystem } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export const trunkFor = (base: string | undefined) =>
  Effect.gen(function* () {
    if (base === "main" || base === "v2") return base;
    const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
    const related = (branch: string) =>
      processes
        .exitCode(
          ChildProcess.make("git", ["merge-base", "HEAD", `refs/remotes/origin/${branch}`], {
            stdout: "ignore",
            stderr: "ignore",
          }),
        )
        .pipe(Effect.map((code) => Number(code) === 0));
    return (yield* related("v2")) && !(yield* related("main")) ? "v2" : "main";
  });

export const forkWorkflows = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return (
    (yield* fs.exists(".github/workflows/fork-ci.yml")) &&
    !(yield* fs.exists(".github/workflows/checks.yml"))
  );
});
