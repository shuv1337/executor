import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  applyCopyPatch,
  inCopy,
  patchedCopy,
  runCommand,
  scratchGit,
} from "@executor-js/lab/patched-copy";
import { Console, Effect, FileSystem } from "effect";
import { exactly } from "../../e2e/scenario-parts.ts";
import { scenarios } from "../../e2e/test-plan.ts";
import { verifyGo, verifyScenario, verifyVitest } from "./break-evidence.ts";
import { native, patchPath, targets, type Target } from "./break-targets.ts";

const root = process.cwd();
const scratchRoot = tmpdir();
const collector = "packages/telemetry/dist/collector/executor-collector";
const runtime = "apps/hosted/self-host/dist/workerd";

function expectFailure(name: string, code: number) {
  assert.notEqual(
    code,
    0,
    `${name}: the patched check passed. Verify that the patch reaches the selected assertion.`,
  );
  assert.equal(
    code,
    1,
    `${name}: the test command exited with code ${code}. Check the unmodified baseline and offline inputs.`,
  );
}

const goCopy = Effect.fnUntraced(function* (patchFile: string) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ directory: scratchRoot, prefix: "go-" });
  yield* fs.makeDirectory(join(directory, native), { recursive: true });
  for (const file of yield* fs.readDirectory(native)) {
    if (file.endsWith(".go") || file === "go.mod" || file === "go.sum")
      yield* fs.copyFile(join(native, file), join(directory, native, file));
  }
  yield* applyCopyPatch({ directory, patch: yield* fs.readFile(patchFile), label: patchFile });
  return directory;
});

const prepare = Effect.fnUntraced(function* (
  directory: string,
  kind: "local" | "self-host" | "native",
) {
  const fs = yield* FileSystem.FileSystem;
  const stage = (file: string) => fs.copy(join(root, file), join(directory, file));
  for (const file of [
    ".local/test-runtime/npm",
    ".local/test-runtime/apps.tgz",
    ".local/test-runtime/apps-next.tgz",
    "packages/apps/dist",
    collector,
    kind === "local" ? "apps/local/web/dist" : "apps/hosted/self-host/web/dist",
  ])
    yield* stage(file);
  if (kind === "native") {
    yield* inCopy(directory, "checking collector", "node", [
      "packages/telemetry/scripts/build-collector.ts",
      "check",
    ]);
    yield* inCopy(directory, "packaging patched runtime", "bun", [
      "run",
      "--cwd",
      "apps/hosted/self-host",
      "package:runtime",
    ]);
    yield* fs.copyFile(join(directory, collector), join(directory, runtime, "executor-collector"));
    yield* fs.makeDirectory(join(directory, ".local/native-auth"), { recursive: true });
    yield* inCopy(directory, "building native host", "go", [
      "build",
      "-C",
      native,
      "-o",
      join(directory, ".local/native-auth/executor-host"),
      ".",
    ]);
    return;
  }
  yield* inCopy(directory, "building patched workerd host", "node", [
    "scripts/build-test-runtime.ts",
  ]);
  yield* stage(".local/test-runtime/apps-host/vendor");
  yield* stage("packages/telemetry/dist/viewer");
  yield* scratchGit(directory, "reading local history", [
    "clone",
    "--quiet",
    "--local",
    "--shared",
    "--bare",
    root,
    ".git",
  ]);
  yield* scratchGit(directory, "setting scratch worktree", ["config", "core.bare", "false"]);
});

const prove = Effect.fnUntraced(function* (name: string, target: Target) {
  const fs = yield* FileSystem.FileSystem;
  const patchFile = join(root, patchPath(name, target));
  if (target.kind === "go") {
    const directory = yield* goCopy(patchFile);
    const run = yield* runCommand(
      "go",
      ["test", "-C", native, "-json", "-count=1", "-run", exactly([target.title]), "."],
      { cwd: directory },
    );
    expectFailure(name, run.exitCode);
    verifyGo(run.stdout, target.title, target.assertion);
    return;
  }
  if (target.kind === "native" && !process.env.EXECUTOR_WORKERD_ARCHIVES)
    return yield* Effect.die(
      "Set EXECUTOR_WORKERD_ARCHIVES to the prepared workerd archive directory.",
    );
  const { directory } = yield* patchedCopy({ root, scratchRoot, patchFile, label: name });
  if (target.kind !== "host") yield* prepare(directory, target.kind);
  const scenario = target.kind === "host" ? target : scenarios[target.scenario];
  const file = target.kind === "host" ? target.file : `e2e/tests/${scenario.file}`;
  const expected = {
    title: scenario.title,
    file: join(directory, file),
    assertion: target.assertion,
  };
  const pattern = exactly([expected.title]);
  const managed = target.kind === "local" || target.kind === "self-host";
  let report = join(scratchRoot, "vitest.json");
  const args = managed
    ? ["e2e/run.ts", "--target", target.kind, "--test-name", pattern, "--workers", "1"]
    : [
        "node_modules/vitest/vitest.mjs",
        "run",
        ...(target.kind === "host"
          ? ["--root", "packages/apps-host"]
          : ["--config", "e2e/self-host-native.config.ts"]),
        "--maxWorkers",
        "1",
        "--testNamePattern",
        pattern,
        "--reporter=json",
        "--outputFile",
        report,
        expected.file,
      ];
  yield* Console.log(`Expecting ${target.kind} · ${expected.title} · ${target.assertion}`);
  const run = yield* runCommand("node", args, { cwd: directory });
  expectFailure(name, run.exitCode);
  if (managed) {
    const runs = join(directory, ".local/e2e");
    const names = yield* fs.readDirectory(runs);
    assert.equal(names.length, 1, "Expected a single E2E run");
    const evidence = join(runs, names[0]!);
    verifyScenario(
      yield* fs.readFileString(join(evidence, "evidence.json")),
      target.kind,
      expected,
    );
    report = join(evidence, target.kind, "report/diagnostics/results.json");
  }
  verifyVitest(yield* fs.readFileString(report), expected);
});

const name = process.argv[2];
assert.ok(
  name && Object.hasOwn(targets, name) && process.env.LAB_NETWORK === "isolated",
  "Use bun run fork:breaks <name>",
);
NodeRuntime.runMain(
  prove(name, targets[name]!).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
