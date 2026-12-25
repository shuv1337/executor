import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { runCommand, scratchGit } from "@executor-js/lab/patched-copy";
import { Console, Effect, FileSystem, Path } from "effect";

const edit = (name: string, before: string, after: string) =>
  `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-${before}\n+${after}\n`;

NodeRuntime.runMain(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const project = path.resolve(import.meta.dirname, "../../..");
    const fixture = yield* fs.makeTempDirectoryScoped({ prefix: "journey-patches-" });
    const root = path.join(fixture, "source");
    const scratch = path.join(fixture, "scratch");
    const write = (relative: string, contents: string) =>
      Effect.gen(function* () {
        const file = path.join(root, relative);
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, contents);
      });
    const git = (...args: string[]) => scratchGit(root, "preparing the journey fixture", args);
    const run = (script: string, ...args: string[]) =>
      runCommand(process.execPath, [path.join(root, `journeys/scripts/${script}.ts`), ...args], {
        cwd: root,
        extendEnv: false,
        env: {
          PATH: process.env.PATH,
          TMPDIR: fixture,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      });

    yield* write(
      "package.json",
      JSON.stringify({
        name: "journey-patch-fixture",
        private: true,
        type: "module",
        scripts: {
          "apps:build": "true",
          "telemetry:build": "true",
          "web:build": "true",
          "journeys:vendor": "true",
        },
      }),
    );
    yield* write("target.txt", "clean\n");
    yield* write("same.txt", "unchanged\n");
    yield* git("init", "-q");
    yield* git("config", "user.name", "Fixture");
    yield* git("config", "user.email", "fixture@example.invalid");
    yield* git("add", "package.json", "target.txt", "same.txt");
    yield* git("commit", "-qm", "base");
    for (const name of ["@executor-js/lab", "@effect/platform-node", "effect"]) {
      const relative = path.join("node_modules", name);
      const target = path.join(root, relative);
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.symlink(path.join(project, relative), target);
    }
    yield* fs.makeDirectory(path.join(root, "journeys/scripts"), { recursive: true });

    if (process.argv[2] === "overlay") {
      const base = (yield* git("rev-parse", "HEAD")).stdout.trim();
      const expected = Buffer.from("overlay\xa0 \n", "latin1");
      yield* fs.writeFile(path.join(root, "target.txt"), expected);
      yield* git("commit", "-qam", "overlay");
      yield* git("config", "format.signature", "");
      yield* fs.copyFile(
        path.join(project, "journeys/scripts/base.ts"),
        path.join(root, "journeys/scripts/base.ts"),
      );
      const result = yield* run("base", "--base", base, "--overlay", "HEAD", "--out", scratch);
      assert.equal(result.exitCode, 0, result.output);
      assert.deepEqual(yield* fs.readFile(path.join(scratch, "checkout/target.txt")), expected);
      yield* Console.log("Verified journey overlay bytes.");
    } else {
      assert.equal(process.argv[2], "cache");
      yield* write(
        "journeys/src/journeys/index.ts",
        'export const journeys = [{ id: "fixture.break" }];\n',
      );
      yield* fs.symlink(
        path.join(project, "journeys/src/implementation"),
        path.join(root, "journeys/src/implementation"),
      );
      yield* fs.copyFile(
        path.join(project, "journeys/scripts/breaks.ts"),
        path.join(root, "journeys/scripts/breaks.ts"),
      );
      const patchFile = "journeys/breaks/fixture.break.patch";
      yield* write(
        patchFile,
        edit("target.txt", "clean", "dirty") + edit("same.txt", "unchanged", "unchanged"),
      );
      yield* write("journeys/breaks/fixture.break.json", '{"fails":"step","why":"fixture"}\n');
      yield* write("journeys/test/fixture.journey.ts", "");

      const checkoutFile = path.join(scratch, "checkout/target.txt");
      const first = yield* run("breaks", "fixture.break", "--scratch", scratch);
      assert.equal(first.exitCode, 2, first.output);
      assert.match(first.stderr, /The patch did not change same\.txt/);

      yield* fs.remove(path.join(root, patchFile));
      const second = yield* run("breaks", "fixture.break", "--scratch", scratch);
      assert.equal(second.exitCode, 1, second.output);
      assert.match(second.stdout, /preparing a scratch copy/);
      assert.equal(yield* fs.readFileString(checkoutFile), "clean\n");
      yield* Console.log("Rebuilt a clean journey checkout.");
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
