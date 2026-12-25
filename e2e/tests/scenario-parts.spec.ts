import { layer } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Path, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe, expect, it } from "vitest";
import { filePattern } from "../scenario-files.ts";
import { scenarios } from "../test-plan.ts";
import times from "../scenario-times.json" with { type: "json" };
import { split } from "../scenario-parts.ts";

const targets = ["local", "self-host", "cloud"] as const;
const recorded = (times as { readonly seconds: Readonly<Record<string, Record<string, number>>> })
  .seconds;
const scheduled = (target: (typeof targets)[number]) =>
  Object.values(scenarios)
    .filter((scenario) => scenario.targets[target].status === "scheduled")
    .map((scenario) => scenario.title);
const fileOf = new Map(Object.values(scenarios).map((scenario) => [scenario.title, scenario.file]));

const expectPartition = (titles: ReadonlyArray<string>, parts: ReadonlyArray<Array<string>>) => {
  expect(parts.flat().toSorted()).toEqual([...titles].toSorted());
  const partOf = new Map<string, number>();
  parts.forEach((part, index) => {
    for (const title of part) {
      const file = fileOf.get(title)!;
      expect(partOf.get(file) ?? index, file).toBe(index);
      partOf.set(file, index);
    }
  });
};

describe("Splitting scenarios into parts by measured time", () => {
  for (const target of targets)
    for (const count of [1, 3, 12])
      it(`every ${target} scenario runs exactly once over ${count} parts, each file in one part`, () => {
        const titles = scheduled(target);
        const parts = split(titles, count, target);
        expect(parts).toHaveLength(Math.min(count, new Set(titles.map((t) => fileOf.get(t))).size));
        expectPartition(titles, parts);
      });

  it("a selection, in any order, splits the same way every time", () => {
    const titles = scheduled("self-host").filter((_, index) => index % 3 === 0);
    const first = split(titles, 5, "self-host");
    expect(split([...titles].reverse(), 5, "self-host")).toEqual(first);
    expect(split(titles, 5, "self-host")).toEqual(first);
    expectPartition(titles, first);
  });

  it("no part outweighs the lightest by more than the heaviest file", () => {
    const own = recorded["self-host"]!;
    const values = Object.values(own).toSorted((a, b) => a - b);
    const median = values[Math.floor(values.length / 2)]!;
    const weigh = (part: ReadonlyArray<string>) =>
      part.reduce((sum, title) => sum + (own[title] ?? median), 0) +
      2 * new Set(part.map((title) => fileOf.get(title))).size;
    const titles = scheduled("self-host");
    const parts = split(titles, 12, "self-host");
    const byFile = new Map<string, Array<string>>();
    for (const title of titles)
      byFile.set(fileOf.get(title)!, [...(byFile.get(fileOf.get(title)!) ?? []), title]);
    const heaviest = Math.max(...[...byFile.values()].map(weigh));
    const weights = parts.map(weigh);
    expect(Math.max(...weights) - Math.min(...weights)).toBeLessThanOrEqual(heaviest);
  });

  it("a slow file with few scenarios gets a part of its own, where counting would not give it one", () => {
    const own = recorded["self-host"]!;
    const byFile = new Map<string, Array<string>>();
    for (const title of scheduled("self-host"))
      if (own[title] !== undefined)
        byFile.set(fileOf.get(title)!, [...(byFile.get(fileOf.get(title)!) ?? []), title]);
    const seconds = (titles: ReadonlyArray<string>) =>
      titles.reduce((sum, title) => sum + own[title]!, 0);
    const [slow, slowTitles] = [...byFile].toSorted(([, a], [, b]) => seconds(b) - seconds(a))[0]!;
    const quick: Array<string> = [];
    for (const [file, titles] of [...byFile].toSorted(([, a], [, b]) => seconds(a) - seconds(b))) {
      if (file === slow) continue;
      if (seconds([...quick, ...titles]) >= seconds(slowTitles) / 2) break;
      quick.push(...titles);
    }
    expect(quick.length).toBeGreaterThan(slowTitles.length + 1);
    const parts = split([...slowTitles, ...quick], 2, "self-host");
    expect(parts.map((part) => part.toSorted())).toEqual([slowTitles.toSorted(), quick.toSorted()]);
  });

  it("a target with no recorded times still runs every scenario once", () => {
    const titles = scheduled("local");
    const parts = split(titles, 3, "no-such-target");
    expect(parts).toHaveLength(3);
    expectPartition(titles, parts);
  });
});

const checkout = process.cwd();
const selfHostRun = {
  targets: ["self-host"],
  suite: "all",
  cloudMode: "managed",
  name: "",
} as const;
const selectedBy = (pattern: string) =>
  Object.values(scenarios).filter((scenario) => new RegExp(pattern).test(scenario.title));
const scheduledIn = (file: string) =>
  scheduled("self-host")
    .filter((title) => fileOf.get(title) === file)
    .toSorted();

layer(NodeServices.layer, { excludeTestServices: true })("Selecting scenarios by file", (it) => {
  const file = "invitation-roles.spec.ts";
  const other = "password-refresh.spec.ts";

  it.effect("a file's name or its path selects exactly that file's scheduled scenarios", () =>
    Effect.gen(function* () {
      expect(scheduledIn(file).length).toBeGreaterThan(0);
      for (const given of [
        file,
        `e2e/tests/${file}`,
        `./e2e/tests/${file}`,
        `${checkout}/e2e/tests/${file}`,
      ]) {
        const { pattern, count } = yield* filePattern({ ...selfHostRun, files: [given] });
        const titles = selectedBy(pattern).map(({ title }) => title);
        expect(titles.toSorted(), given).toEqual(scheduledIn(file));
        expect(count, given).toBe(titles.length);
      }
    }),
  );

  it.effect("several files add up, and --test-name narrows what they select", () =>
    Effect.gen(function* () {
      const both = yield* filePattern({ ...selfHostRun, files: [file, other] });
      expect(
        selectedBy(both.pattern)
          .map(({ title }) => title)
          .toSorted(),
      ).toEqual([...scheduledIn(file), ...scheduledIn(other)].toSorted());
      const title = scheduledIn(file)[0]!;
      const one = yield* filePattern({
        ...selfHostRun,
        files: [file],
        name: title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      });
      expect(selectedBy(one.pattern).map((scenario) => scenario.title)).toEqual([title]);
    }),
  );

  it.effect("a file the plan does not hold is refused, wherever its path points", () =>
    Effect.gen(function* () {
      for (const given of ["no-such.spec.ts", "scenario-parts.spec.ts", `scripts/test/${file}`]) {
        const refused = yield* filePattern({ ...selfHostRun, files: [file, given] }).pipe(
          Effect.flip,
        );
        expect(refused.message).toContain(`--file ${given} names no spec file in e2e/test-plan.ts`);
        expect(refused.message).toContain("bun run e2e:<name>");
      }
    }),
  );

  it.effect("a file with nothing scheduled on a target is refused with the plan's reason", () =>
    Effect.gen(function* () {
      const files = ["cloud-rollback.spec.ts"];
      const cloud = { ...selfHostRun, files, targets: ["cloud"] } as const;
      const selfHost = yield* filePattern({ ...selfHostRun, files }).pipe(Effect.flip);
      expect(selfHost.message).toContain("has no scenario scheduled on self-host");
      expect(selfHost.message).toContain("self-host serves one origin");
      const managed = yield* filePattern(cloud).pipe(Effect.flip);
      expect(managed.message).toContain("e2e:cloud --rollback");
      const rolledBack = yield* filePattern({ ...cloud, cloudMode: "rolled-back" });
      expect(selectedBy(rolledBack.pattern).map((scenario) => scenario.file)).toEqual(files);
      const both = yield* filePattern({
        ...cloud,
        targets: ["cloud", "self-host"],
        cloudMode: "rolled-back",
      }).pipe(Effect.flip);
      expect(both.message).toContain("has no scenario scheduled on self-host");
    }),
  );

  it.effect("a --test-name none of the file's scenarios match is refused with their titles", () =>
    Effect.gen(function* () {
      const name = "^no such title$";
      const refused = yield* filePattern({ ...selfHostRun, files: [file], name }).pipe(Effect.flip);
      expect(refused.message).toContain(`--test-name ${JSON.stringify(name)} matches none`);
      for (const title of scheduledIn(file)) expect(refused.message).toContain(`- ${title}`);
      const invalid = yield* filePattern({ ...selfHostRun, files: [file], name: "(" }).pipe(
        Effect.flip,
      );
      expect(invalid.message).toBe("The test-name filter is not a valid regular expression.");
    }),
  );

  it.effect(
    "the runner refuses an unknown --file before a run starts, and splits only the named files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "executor-scenario-files-" });
        const start = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const child = yield* processes.spawn(
              ChildProcess.make(
                "node",
                [path.join(checkout, "e2e/run.ts"), "--target", "self-host", ...args],
                {
                  cwd,
                  env: { EXECUTOR_E2E_HOST_SLOTS: "off", NO_COLOR: "1" },
                  extendEnv: true,
                },
              ),
            );
            const [output, exitCode] = yield* Effect.all(
              [child.all.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
              { concurrency: "unbounded" },
            );
            return { output, exitCode: Number(exitCode) };
          }).pipe(Effect.scoped);
        const unknown = yield* start(["--file", "no-such.spec.ts"]);
        expect(unknown.exitCode, unknown.output).not.toBe(0);
        expect(unknown.output).toContain("--file no-such.spec.ts names no spec file");
        const parts = yield* start(["--file", file, "--file", other, "--part", "3/3"]);
        expect(parts.exitCode, parts.output).not.toBe(0);
        expect(parts.output).toContain("the selected scenarios split into 2 parts");
        expect(yield* fs.exists(path.join(cwd, ".local"))).toBe(false);
      }).pipe(Effect.scoped),
    60_000,
  );
});
