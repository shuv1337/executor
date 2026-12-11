import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { applyCopyPatch, patchedCopy, scratchGit } from "@executor-js/lab/patched-copy";
import { Console, Effect, FileSystem, Path } from "effect";

const edit = (name: string, from: string, to: string) =>
  `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;

NodeRuntime.runMain(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixture = yield* fs.makeTempDirectoryScoped({ prefix: "patch-in-checkout-" });
    const root = path.join(fixture, "source");
    const enclosing = path.join(fixture, "enclosing");
    const scratchRoot = path.join(enclosing, "scratch");
    for (const directory of [root, scratchRoot])
      yield* fs.makeDirectory(directory, { recursive: true });
    yield* scratchGit(enclosing, "creating the enclosing fixture", ["init", "-q"]);
    yield* fs.writeFileString(path.join(enclosing, "target.txt"), "outer\n");
    yield* scratchGit(enclosing, "tracking the enclosing fixture", ["add", "-f", "target.txt"]);
    const index = path.join(enclosing, ".git", "index");
    const savedIndex = yield* fs.readFile(index);
    process.env.GIT_INDEX_FILE = index;
    process.env.GIT_WORK_TREE = enclosing;
    const ignores = path.join(fixture, "global-ignores");
    yield* fs.writeFileString(ignores, "ignored.txt\n");
    const config = path.join(fixture, "global.gitconfig");
    yield* fs.writeFileString(config, `[core]\n\texcludesFile = ${JSON.stringify(ignores)}\n`);
    process.env.GIT_CONFIG_GLOBAL = config;

    yield* scratchGit(root, "creating the source fixture", ["init", "-q"]);
    const sourceFiles = {
      "package.json": '{"name":"patch-fixture"}\n',
      "target.txt": "original\n",
      "same.txt": "unchanged\n",
      "rename old.txt": "rename me\n",
      "delete.txt": "delete me\n",
    };
    for (const [name, text] of Object.entries(sourceFiles))
      yield* fs.writeFileString(path.join(root, name), text);
    yield* fs.writeFileString(
      path.join(root, "ignored.txt"),
      "ignored by the caller's Git config\n",
    );
    yield* scratchGit(root, "tracking the source fixture", [
      "add",
      "-f",
      "--",
      ...Object.keys(sourceFiles),
    ]);

    const patchFile = path.join(fixture, "change.patch");
    const copyWith = (patch: string) =>
      Effect.gen(function* () {
        yield* fs.writeFile(patchFile, Buffer.from(patch, "latin1"));
        return yield* patchedCopy({ root, patchFile, scratchRoot, label: "fixture" });
      });
    const copy = yield* copyWith(
      edit("target.txt", "original", "\xe9") +
        "diff --git a/rename old.txt b/rename new.txt\nsimilarity index 100%\nrename from rename old.txt\nrename to rename new.txt\n" +
        "diff --git a/same.txt b/copy.txt\nsimilarity index 100%\ncopy from same.txt\ncopy to copy.txt\n" +
        "diff --git a/delete.txt b/delete.txt\ndeleted file mode 100644\n--- a/delete.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-delete me\n" +
        "diff --git a/create.txt b/create.txt\nnew file mode 100644\n--- /dev/null\n+++ b/create.txt\n@@ -0,0 +1 @@\n+created\n",
    );
    assert.equal(yield* fs.exists(path.join(copy.directory, "ignored.txt")), false);
    assert.deepEqual(
      [...(yield* fs.readFile(path.join(copy.directory, "target.txt")))],
      [0xe9, 0x0a],
    );
    assert.equal(yield* fs.exists(path.join(copy.directory, "rename old.txt")), false);
    assert.equal(
      yield* fs.readFileString(path.join(copy.directory, "rename new.txt")),
      "rename me\n",
    );
    assert.equal(yield* fs.readFileString(path.join(copy.directory, "copy.txt")), "unchanged\n");
    assert.equal(yield* fs.exists(path.join(copy.directory, "delete.txt")), false);
    assert.equal(yield* fs.readFileString(path.join(copy.directory, "create.txt")), "created\n");
    assert.equal(yield* fs.readFileString(path.join(root, "target.txt")), "original\n");
    assert.equal(yield* fs.readFileString(path.join(enclosing, "target.txt")), "outer\n");
    assert.deepEqual(yield* fs.readFile(index), savedIndex);

    yield* scratchGit(copy.directory, "creating a Git directory in the copy", ["init", "-q"]);
    yield* fs.writeFileString(path.join(copy.directory, ".git", "config"), "[invalid\n");
    yield* applyCopyPatch({
      directory: copy.directory,
      patch: Buffer.from(edit("create.txt", "created", "still isolated"), "latin1"),
      label: "patch with a local Git directory",
    });
    assert.equal(
      yield* fs.readFileString(path.join(copy.directory, "create.txt")),
      "still isolated\n",
    );

    const badPatch = yield* Effect.flip(
      copyWith(edit("target.txt", "missing preimage", "mutated")),
    );
    assert.match(badPatch.message, /target\.txt: patch does not apply/u);
    const partial = yield* Effect.flip(
      copyWith(
        edit("target.txt", "original", "mutated") + edit("same.txt", "unchanged", "unchanged"),
      ),
    );
    assert.match(partial.message, /The patch did not change same\.txt in the copy/u);
    yield* Console.log("Verified scratch copy patches.");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
