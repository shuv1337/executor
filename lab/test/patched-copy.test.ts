import { expect } from "@effect/vitest";
import { property, settled, tests } from "@executor-js/lab";
import { inCopy, offlineInstall, patchedCopy, runCommand } from "@executor-js/lab/patched-copy";
import { Effect, FileSystem, Path, Schema } from "effect";
import { NodeServices } from "@effect/platform-node";
import declarations from "./patched-copy.verifies.ts";

const postgres = `@embedded-postgres/${process.platform}-${process.arch}`;

const withoutSymlinks = (fs: FileSystem.FileSystem, path: Path.Path, from: string, to: string) =>
  Effect.gen(function* () {
    for (const entry of yield* fs.readDirectory(from, { recursive: true })) {
      const source = path.join(from, entry);
      const info = yield* fs.lstat(source);
      if (info.type !== "File") continue;
      yield* fs.makeDirectory(path.dirname(path.join(to, entry)), { recursive: true });
      yield* fs.copyFile(source, path.join(to, entry));
    }
  });

const project = (fs: FileSystem.FileSystem, path: Path.Path, directory: string) =>
  Effect.gen(function* () {
    const installed = path.dirname(path.dirname(new URL(import.meta.resolve(postgres)).pathname));
    yield* withoutSymlinks(fs, path, installed, path.join(directory, "pg"));
    const Manifest = Schema.Record(Schema.String, Schema.Unknown);
    const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(Manifest))(
      yield* fs.readFileString(path.join(installed, "package.json")),
    );
    const { devDependencies: _devDependencies, ...own } = manifest;
    yield* fs.writeFileString(path.join(directory, "pg", "package.json"), JSON.stringify(own));
    yield* fs.makeDirectory(path.join(directory, "dugite"), { recursive: true });
    yield* fs.writeFileString(
      path.join(directory, "dugite", "package.json"),
      JSON.stringify({
        name: "dugite",
        version: "0.0.0",
        scripts: { postinstall: 'node -e "process.exit(1)"' },
      }),
    );
    yield* fs.writeFileString(
      path.join(directory, "bunfig.toml"),
      '[install]\nregistry = "http://127.0.0.1:9/"\n',
    );
    yield* fs.writeFileString(
      path.join(directory, "package.json"),
      JSON.stringify({
        name: "copy",
        private: true,
        dependencies: { dugite: "file:./dugite", [postgres]: "file:./pg" },
        trustedDependencies: ["dugite", postgres],
      }),
    );
  });

tests(declarations, {
  "applies-inside-another-checkout": property(
    { text: Schema.Literals(["original", "unchanged"]) },
    ({ text }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fixture = yield* fs.makeTempDirectoryScoped({ prefix: "patch-in-checkout-" });
        const root = path.join(fixture, "source");
        const enclosing = path.join(fixture, "enclosing");
        const scratchRoot = path.join(enclosing, "scratch");
        for (const directory of [root, scratchRoot])
          yield* fs.makeDirectory(directory, { recursive: true });
        for (const directory of [root, enclosing])
          yield* inCopy(directory, "initializing the fixture checkout", "git", ["init", "-q"]);
        yield* fs.writeFileString(path.join(root, "package.json"), '{"name":"patch-fixture"}\n');
        yield* fs.writeFileString(path.join(root, "target.txt"), `${text}\n`);
        yield* fs.writeFileString(path.join(enclosing, "target.txt"), `${text}\n`);
        yield* inCopy(root, "tracking the fixture files", "git", [
          "add",
          "--force",
          "--",
          "package.json",
          "target.txt",
        ]);

        const patchFile = path.join(fixture, "change.patch");
        const copyWith = (from: string, to: string) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(
              patchFile,
              `diff --git a/target.txt b/target.txt\n--- a/target.txt\n+++ b/target.txt\n@@ -1 +1 @@\n-${from}\n+${to}\n`,
            );
            return yield* settled(patchedCopy({ root, patchFile, scratchRoot, label: "fixture" }));
          });

        const copy = yield* copyWith(text, "mutated");
        expect(copy).toHaveProperty("directory");
        if ("directory" in copy)
          expect(yield* fs.readFileString(path.join(copy.directory, "target.txt"))).toBe(
            "mutated\n",
          );
        for (const directory of [root, enclosing])
          expect(yield* fs.readFileString(path.join(directory, "target.txt"))).toBe(`${text}\n`);
        expect(yield* copyWith("missing preimage", "mutated")).toMatchObject({
          _tag: "PatchedCopyFailed",
          detail: expect.stringContaining("target.txt: patch does not apply"),
        });
        expect(yield* copyWith(text, text)).toMatchObject({
          _tag: "PatchedCopyFailed",
          detail: "The patch changed no files in the copy.",
        });
      }).pipe(Effect.provide(NodeServices.layer)),
    { runs: 2 },
  ),
  "installs-with-no-network": property(
    {
      downloaded: Schema.Literals(["bin/git", "libexec/git-core/git-remote-http", "etc/gitconfig"]),
    },
    ({ downloaded }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "patched-copy-root-" });
          const copy = yield* fs.makeTempDirectoryScoped({ prefix: "patched-copy-copy-" });
          yield* project(fs, path, root);
          yield* project(fs, path, copy);
          const installedRoot = path.join(root, "node_modules", "dugite", "git", downloaded);
          yield* fs.makeDirectory(path.dirname(installedRoot), { recursive: true });
          yield* fs.writeFileString(installedRoot, "downloaded once, by the checkout's install\n");
          const installed = yield* settled(offlineInstall({ root, directory: copy }));
          expect(installed).toBeUndefined();
          const carried = path.join(copy, "node_modules", "dugite", "git", downloaded);
          expect(yield* fs.readFileString(carried)).toBe(
            "downloaded once, by the checkout's install\n",
          );
          const initdb = yield* runCommand(
            path.join(copy, "node_modules", postgres, "native", "bin", "initdb"),
            ["--version"],
            { cwd: copy },
          );
          expect([initdb.exitCode, initdb.output.trim()]).toEqual([0, "initdb (PostgreSQL) 17.12"]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    { runs: 3 },
  ),
});
