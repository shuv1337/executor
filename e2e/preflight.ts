import { Effect, FileSystem } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export const forkWorkflows = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return (
    (yield* fs.exists(".github/workflows/fork-ci.yml")) &&
    !(yield* fs.exists(".github/workflows/checks.yml"))
  );
});

export const resolveTrunk = <E, R>(
  base: string | undefined,
  mergeBase: (ref: string) => Effect.Effect<number, E, R>,
  fork: Effect.Effect<boolean, E, R>,
) =>
  Effect.gen(function* () {
    if (base === "main" || base === "v2") return base;
    const history = (branch: string) =>
      Effect.gen(function* () {
        const remote = yield* mergeBase(`refs/remotes/origin/${branch}`);
        return remote === 128 ? yield* mergeBase(`refs/heads/${branch}`) : remote;
      });
    if ((yield* history("main")) === 0) return "main";
    const v2 = yield* history("v2");
    return v2 === 0 || (v2 === 128 && (yield* fork)) ? "v2" : "main";
  });

export const trunkFor = (base: string | undefined) =>
  Effect.gen(function* () {
    const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* resolveTrunk(
      base,
      (ref) =>
        processes
          .exitCode(
            ChildProcess.make("git", ["merge-base", "HEAD", ref], {
              stdout: "ignore",
              stderr: "ignore",
            }),
          )
          .pipe(Effect.map(Number)),
      forkWorkflows,
    );
  });
