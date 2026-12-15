import { homedir } from "node:os";
import { parseArgs } from "node:util";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { inCopy, patchedCopy, patchedFiles, runCommand } from "@executor-js/lab/patched-copy";
import { Clock, Console, Effect, FileSystem, Option, Path } from "effect";
import { breakBase, testPathOf } from "../src/implementation/check.ts";
import { loadPolicy } from "../src/implementation/load.ts";
import type { BreakFailure, BreakNote } from "../src/contracts/test.ts";

type HostedProject = "cloud" | "self-host";

const parseSelection = (): {
  all: boolean;
  wanted: string[];
  project: HostedProject | undefined;
} => {
  const { values, positionals } = parseArgs({
    options: { all: { type: "boolean" }, project: { type: "string", multiple: true } },
    allowPositionals: true,
  });
  const projects = values.project ?? [];
  if (projects.length > 1) throw new Error("Pass --project at most once.");
  const [project] = projects;
  if (project === undefined || project === "cloud" || project === "self-host")
    return { all: values.all ?? false, wanted: positionals, project };
  throw new Error("--project must be cloud or self-host.");
};

const isHosted = (testFile: string) => testFile.includes("/test/hosted/");

const ownerGone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
};

// external: SIGKILL prevents the scoped copy's finalizer from running.
const pruneCopies = Effect.fnUntraced(function* (cache: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const root = yield* fs.lstat(cache);
  if (
    root.type !== "Directory" ||
    Option.getOrUndefined(root.uid) !== uid ||
    (yield* fs.realPath(cache)) !== cache
  )
    return;
  const cutoff = (yield* Clock.currentTimeMillis) - 24 * 60 * 60 * 1000;
  let remaining = 3;
  for (const name of yield* fs.readDirectory(cache)) {
    const match = /^break-(?:pid-(\d+)-)?[a-z0-9-]+\.[a-z0-9-]+-[a-zA-Z0-9]{6}$/u.exec(name);
    if (match === null) continue;
    const directory = path.join(cache, name);
    const info = yield* fs.lstat(directory).pipe(Effect.orElseSucceed(() => undefined));
    if (
      info?.type !== "Directory" ||
      Option.getOrUndefined(info.uid) !== uid ||
      Option.isNone(info.mtime) ||
      info.mtime.value.getTime() >= cutoff
    )
      continue;
    if (match[1] !== undefined && !ownerGone(Number(match[1]))) continue;
    yield* fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore);
    if (--remaining === 0) break;
  }
});

type JsonReport = {
  readonly testResults: ReadonlyArray<{
    readonly assertionResults: ReadonlyArray<{
      readonly fullName: string;
      readonly status: string;
      readonly failureMessages: ReadonlyArray<string>;
    }>;
  }>;
};

type Outcome =
  | {
      readonly kind: "failed";
      readonly by: BreakFailure | "error" | "hang";
      readonly message: string;
    }
  | { readonly kind: "passed" }
  | { readonly kind: "not-run"; readonly message: string };

const classify = (message: string): BreakFailure | "error" | "hang" =>
  /Test timed out|ClockHang/u.test(message)
    ? "hang"
    : /Snapshot .* mismatched|toMatch(?:Inline|File)?Snapshot/u.test(message)
      ? "snapshot"
      : /^AssertionError|AssertionError:/mu.test(message)
        ? "assertion"
        : "error";

const prove = (
  root: string,
  scratchRoot: string,
  test: { readonly id: string; readonly path: string },
  project: HostedProject | undefined,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const testFile = testPathOf(test.path);
      const base = breakBase(testFile, test.id);
      const patchFile = path.join(root, `${base}.patch`);
      const note = JSON.parse(
        yield* fs.readFileString(path.join(root, `${base}.json`)),
      ) as BreakNote;
      const touched = patchedFiles(yield* fs.readFileString(patchFile));
      const started = yield* Clock.currentTimeMillis;
      const copy = yield* patchedCopy({
        root,
        patchFile,
        label: `pid-${process.pid}-${test.id}`,
        scratchRoot,
      });
      const copied = yield* Clock.currentTimeMillis;
      if (touched.some((file) => file.startsWith("packages/apps/")))
        yield* inCopy(copy.directory, "apps build", "bun", ["run", "apps:build"]);
      else
        yield* inCopy(copy.directory, "copying the apps build", "cp", [
          "-R",
          path.join(root, "packages/apps/dist"),
          path.join(copy.directory, "packages/apps/dist"),
        ]);
      const testSource = yield* fs.readFileString(path.join(root, testFile));
      const imported = yield* Effect.forEach(
        [...testSource.matchAll(/from "(\.{1,2}\/[^"]+)"/gu)].map((match) =>
          path.join(path.dirname(path.join(root, testFile)), match[1] ?? ""),
        ),
        (file) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => "")),
      );
      const buildsAppsNext = [testSource, ...imported].some((source) =>
        source.includes("apps-next/"),
      );
      if (buildsAppsNext || touched.some((file) => file.startsWith("packages/apps-next/")))
        yield* inCopy(copy.directory, "apps 2 install", "bun", [
          "install",
          "--cwd",
          "packages/apps-next",
          "--frozen-lockfile",
          "--ignore-scripts",
        ]);
      const built = yield* Clock.currentTimeMillis;
      const report = path.join(copy.directory, ".lab/break-report.json");
      const run = yield* runCommand(
        "node",
        [
          "node_modules/vitest/vitest.mjs",
          "run",
          "--config",
          isHosted(testFile) ? "vitest.hosted.config.ts" : "vitest.config.ts",
          ...(project === undefined ? [] : ["--project", project]),
          "--reporter=default",
          "--reporter=./lab/src/vitest/reporter.ts",
          "--reporter=json",
          `--outputFile.json=${report}`,
          testFile,
        ],
        {
          cwd: copy.directory,
          env: { CI: "true", LAB_BREAK_TEST: test.id, LAB_RESULTS_DIR: ".lab/results" },
        },
      );
      const finished = yield* Clock.currentTimeMillis;
      const parsed = (yield* fs.exists(report))
        ? (JSON.parse(yield* fs.readFileString(report)) as JsonReport)
        : undefined;
      const results = (parsed?.testResults ?? []).flatMap((file) => file.assertionResults);
      const mine = results.filter((result) => result.fullName.includes(`${test.id}: `));
      const outcome: Outcome =
        mine.length === 0
          ? { kind: "not-run", message: run.output.split("\n").slice(-30).join("\n") }
          : mine.every((result) => result.status === "passed")
            ? { kind: "passed" }
            : (() => {
                const message = mine.flatMap((result) => result.failureMessages).join("\n");
                return { kind: "failed", by: classify(message), message };
              })();
      return {
        id: test.id,
        note,
        outcome,
        others: results.length - mine.length,
        seconds: {
          copy: (copied - started) / 1000,
          build: (built - copied) / 1000,
          run: (finished - built) / 1000,
        },
      };
    }),
  );

NodeRuntime.runMain(
  Effect.gen(function* () {
    let selection: ReturnType<typeof parseSelection>;
    try {
      selection = parseSelection();
    } catch (error) {
      yield* Console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 2;
      return;
    }
    const { all, wanted, project } = selection;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = path.join(import.meta.dirname, "..", "..");
    const { tests } = yield* loadPolicy(root);
    const unknown = wanted.filter((id) => !tests.some((test) => test.id === id));
    if (unknown.length > 0 || (!all && wanted.length === 0)) {
      yield* Console.error(
        unknown.length > 0
          ? `No test declares ${unknown.join(", ")}.`
          : "Name the tests whose breaks to prove, or pass --all.",
      );
      process.exitCode = 2;
      return;
    }
    const chosen = all ? tests : tests.filter((test) => wanted.includes(test.id));
    if (project !== undefined) {
      const incompatible = chosen.find((test) => !isHosted(testPathOf(test.path)));
      if (incompatible !== undefined) {
        yield* Console.error(
          `--project only applies to hosted tests, but ${incompatible.id} is not hosted.`,
        );
        process.exitCode = 2;
        return;
      }
    }
    const cache = path.join(homedir(), ".cache", "executor-test-breaks");
    const scratchRoot = path.resolve(process.env.TMPDIR || cache);
    yield* fs.makeDirectory(scratchRoot, { recursive: true });
    if (scratchRoot === cache) yield* pruneCopies(cache).pipe(Effect.ignore);
    const status = yield* runCommand("git", ["status", "--porcelain"], { cwd: root });
    if (status.output.trim() !== "")
      yield* Console.log("The checkout has uncommitted changes; the copies include them.");
    let failures = 0;
    for (const test of chosen) {
      const result = yield* prove(root, scratchRoot, test, project).pipe(
        Effect.catchTag("PatchedCopyFailed", (error) =>
          Effect.succeed({
            id: test.id,
            note: undefined,
            outcome: { kind: "not-run", message: error.message } as Outcome,
            others: 0,
            seconds: { copy: 0, build: 0, run: 0 },
          }),
        ),
      );
      const timing = `copy ${result.seconds.copy.toFixed(1)} s, build ${result.seconds.build.toFixed(1)} s, run ${result.seconds.run.toFixed(1)} s`;
      const expected = result.note?.fails;
      const proven =
        result.outcome.kind === "failed" &&
        result.others === 0 &&
        (result.outcome.by === expected ||
          (expected === "assertion" && result.outcome.by === "snapshot"));
      if (proven) {
        yield* Console.log(
          `proven  ${result.id}: fails by ${result.outcome.kind === "failed" ? result.outcome.by : ""} (${timing})`,
        );
        continue;
      }
      failures++;
      const detail =
        result.outcome.kind === "passed"
          ? "still passes under its break, so it does not test what it claims"
          : result.outcome.kind === "not-run"
            ? `did not run:\n${result.outcome.message}`
            : result.others > 0
              ? `the break run also ran ${result.others} other tests`
              : `fails by ${result.outcome.by}, but its break says it fails by ${String(expected)}:\n${result.outcome.message.slice(0, 2000)}`;
      yield* Console.error(`FAILED  ${result.id}: ${detail} (${timing})`);
    }
    yield* Console.log(`${chosen.length - failures} of ${chosen.length} breaks proven.`);
    if (failures > 0) process.exitCode = 1;
  }).pipe(Effect.provide(NodeServices.layer)),
);
