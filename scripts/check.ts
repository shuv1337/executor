import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Clock, Console, Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { checkSteps, type CheckStep } from "../ci/src/contracts/checks.ts";

const forkChecks: ReadonlyArray<CheckStep> = [
  {
    id: "fork-pr-check",
    name: "fork PR preflight",
    command:
      "bunx vitest run --root scripts/test pr-check.spec.ts --maxWorkers=2 --testTimeout=120000",
    needsAppsBuild: false,
  },
  {
    id: "fork-macos-codesign",
    name: "fork macOS CLI signing",
    command: "bunx vitest run --root scripts/test macos-codesign.spec.ts --maxWorkers=2",
    needsAppsBuild: false,
  },
  {
    id: "from-source",
    name: "from-source scenarios",
    command: "node scripts/check-from-source.ts",
    needsAppsBuild: false,
  },
  {
    id: "plan-claims",
    name: "plan reasons name only scenarios that run",
    command: "node scripts/check-plan-claims.ts",
    needsAppsBuild: false,
  },
];

const concurrencyOverride = process.env.EXECUTOR_CHECK_CONCURRENCY;
if (concurrencyOverride !== undefined && !/^[1-9][0-9]*$/.test(concurrencyOverride)) {
  console.error("EXECUTOR_CHECK_CONCURRENCY must be a positive integer.");
  process.exit(1);
}
const concurrency = concurrencyOverride === undefined ? "unbounded" : Number(concurrencyOverride);

const runStep = ({ name, command }: { readonly name: string; readonly command: string }) =>
  Effect.gen(function* () {
    const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
    const start = yield* Clock.currentTimeMillis;
    const child = yield* processes.spawn(
      ChildProcess.make("sh", ["-c", command], { stdin: "ignore", extendEnv: true }),
    );
    const [output, exitCode] = yield* Effect.all(
      [child.all.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
      { concurrency: 2 },
    );
    const seconds = ((yield* Clock.currentTimeMillis) - start) / 1000;
    const passed = Number(exitCode) === 0;
    yield* Console.log(
      `\n=== ${passed ? "pass" : "FAIL"}  ${name} (${seconds.toFixed(1)} s): ${command}\n${output.trimEnd()}`,
    );
    return { name, passed, seconds };
  }).pipe(Effect.scoped);

NodeRuntime.runMain(
  Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis;
    const root = fileURLToPath(new URL("../", import.meta.url));
    const hasExportPolicy = existsSync(join(root, "scripts/export-public.exclude"));
    const applicable = checkSteps.filter(
      (step) => hasExportPolicy || (step.id !== "exported-words" && step.id !== "public-export"),
    );
    for (const step of checkSteps) {
      if (!applicable.includes(step))
        yield* Console.log(
          `skipping private-export check "${step.id}": scripts/export-public.exclude is absent in public/fork checkouts`,
        );
    }
    const appsBuild = yield* Effect.cached(
      runStep({ name: "apps build", command: "bun run apps:build" }),
    );
    const appsNextInstall = yield* Effect.cached(
      runStep({
        name: "apps 2 install",
        command: "bun install --cwd packages/apps-next --frozen-lockfile",
      }),
    );
    const results = yield* Effect.forEach(
      [...applicable, ...forkChecks],
      (step) =>
        Effect.all([
          step.needsAppsBuild ? appsBuild : Effect.succeed({ passed: true }),
          step.needsAppsNextInstall === true ? appsNextInstall : Effect.succeed({ passed: true }),
        ]).pipe(
          Effect.flatMap((prepared) =>
            prepared.every((before) => before.passed)
              ? runStep(step)
              : Effect.succeed({ name: step.name, passed: false, seconds: 0 }),
          ),
        ),
      { concurrency },
    );
    const seconds = ((yield* Clock.currentTimeMillis) - start) / 1000;
    const failed = results.filter((result) => !result.passed);
    yield* Console.log(
      `\n${results.length - failed.length} of ${results.length} checks passed in ${seconds.toFixed(1)} s; slowest: ${results
        .toSorted((a, b) => b.seconds - a.seconds)
        .slice(0, 3)
        .map((result) => `${result.name} ${result.seconds.toFixed(1)} s`)
        .join(", ")}.`,
    );
    if (failed.length > 0) {
      yield* Console.log(`Failed: ${failed.map((result) => result.name).join(", ")}.`);
      process.exitCode = 1;
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);
