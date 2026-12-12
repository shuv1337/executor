import { expect } from "@effect/vitest";
import { property, startFixedServer, tests } from "@executor-js/lab";
import { Effect } from "effect";
import { InMemoryFileSystem } from "@cloudflare/worker-bundler";
import { defaultInstallLimits } from "@executor-js/apps-host/contracts/limits";
import { installForBuild } from "../src/worker/install.ts";
import { pageFixture, publish } from "../testing/registry-fixtures.ts";
import declarations from "./install-inputs.verifies.ts";

const cumulative = (limits: { entries?: number; unpackedBytes?: number }, reason: string) =>
  property(
    {},
    () =>
      Effect.gen(function* () {
        const registry = yield* startFixedServer({});
        const install = installForBuild({ ...defaultInstallLimits, ...limits });
        const files = new InMemoryFileSystem({});
        for (const name of ["first", "second", "third"]) {
          yield* publish(registry, name);
          files.write("package.json", JSON.stringify({ dependencies: { [name]: "1.0.0" } }));
          const result = yield* Effect.promise(() => install(files, { registry: registry.url }));
          if (name === "third") expect(result.warnings.join(" ")).toContain(reason);
          else expect(result.warnings).toEqual([]);
        }
      }),
    { runs: 1 },
  );

tests(declarations, {
  pnpm: property(
    {},
    () =>
      Effect.gen(function* () {
        const { registry, build } = yield* pageFixture;
        const other = yield* startFixedServer({});
        for (const path of ["pnpm-workspace.yaml", "PNPM-Workspace.YAML"]) {
          const result = yield* build(
            {},
            {
              [path]: "packages:\n  - 'packages/*'\n",
              "packages/child/package.json": JSON.stringify({
                name: "child",
                dependencies: { other: `${other.url}/other.tgz` },
              }),
            },
          );
          expect(result).toContain(
            "source: The page is built only from the package registry: pnpm workspaces",
          );
        }
        expect(yield* registry.requested).toEqual([]);
        expect(yield* other.requested).toEqual([]);
      }),
    { runs: 1 },
  ),
  migration: property(
    {},
    () =>
      Effect.gen(function* () {
        const { registry, build } = yield* pageFixture;
        const other = yield* startFixedServer({});
        yield* publish(registry, "vite", {
          "bin/vite.js": `import { readdirSync, mkdirSync, writeFileSync } from "node:fs";
        import { resolve } from "node:path";
        if (readdirSync("..").some(f => ["pnpm-lock.yaml", "yarn.lock"].includes(f.toLowerCase()))) throw Error("foreign lock staged");
        const out = process.argv[process.argv.indexOf("--outDir") + 1];
        mkdirSync(out, { recursive: true });
        writeFileSync(resolve(out, "index.html"), "<main>Built</main>");`,
        });
        for (const address of [
          other.url.replace("http", "\\u0068ttp"),
          other.url.replace("http", "\\x68ttp"),
          "\\u0066ile:../outside",
        ]) {
          const pnpm = `lockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies:\n      vite:\n        specifier: 1.0.0\n        version: 1.0.0\npackages:\n  vite@1.0.0:\n    resolution: {tarball: "${address}/vite.tgz"}\nsnapshots:\n  vite@1.0.0: {}\n`;
          const yarn = `# yarn lockfile v1\n\nvite@1.0.0:\n  version "1.0.0"\n  resolved "${address}/vite.tgz"\n`;
          for (const files of [
            { "pnpm-lock.yaml": pnpm },
            { "yarn.lock": yarn },
            { "PNPM-LOCK.YAML": pnpm, "YARN.LOCK": yarn },
          ])
            expect(yield* build({}, files)).toBe("built");
        }
        expect(yield* registry.requested).toContain("GET /vite.tgz");
        expect(yield* other.requested).toEqual([]);
      }),
    { runs: 1 },
  ),
  bytes: cumulative({ unpackedBytes: 4096 }, "unpacks more than 4096 bytes"),
  entries: cumulative({ entries: 2 }, "more than 2 entries"),
  home: property(
    {},
    () =>
      Effect.gen(function* () {
        const { registry, build } = yield* pageFixture;
        const other = yield* startFixedServer({});
        yield* publish(registry, "@lab/library");
        yield* publish(registry, "vite", {
          "bin/vite.js": `import { existsSync, mkdirSync, writeFileSync } from "node:fs";
        import { resolve } from "node:path";
        if (process.env.HOME.startsWith(resolve("..") + "/") ||
            existsSync("../.home/.bunfig.toml") || existsSync("../.BUNFIG.TOML")) throw Error("app registry settings visible");
        const out = process.argv[process.argv.indexOf("--outDir") + 1];
        mkdirSync(out, { recursive: true });
        writeFileSync(resolve(out, "index.html"), "<main>Built</main>");`,
        });
        const result = yield* build(
          { dependencies: { "@lab/library": "1.0.0" } },
          {
            ".home/.bunfig.toml": `[install.scopes]\n"@lab" = "${other.url}"\n`,
            ".BUNFIG.TOML": `[install]\nregistry = "${other.url}"\n`,
          },
        );
        expect(yield* other.requested).toEqual([]);
        expect(result).toBe("built");
        expect(yield* registry.requested).toContain("GET /@lab/library.tgz");
      }),
    { runs: 1 },
  ),
  workspaces: property(
    {},
    () =>
      Effect.gen(function* () {
        const { registry, build } = yield* pageFixture;
        for (const version of ["file:../other", "npm:other@1"]) {
          const result = yield* build(
            { workspaces: ["packages/*"] },
            {
              "packages/child/package.json": JSON.stringify({
                name: "child",
                dependencies: { other: version },
              }),
            },
          );
          expect(result).toContain("source: The page is built only from the package registry");
        }
        expect(yield* registry.requested).toEqual([]);
      }),
    { runs: 1 },
  ),
  locks: property(
    {},
    () =>
      Effect.gen(function* () {
        const { registry, build } = yield* pageFixture;
        const other = yield* startFixedServer({});
        const escaped = other.url.replace("http", "\\u0068ttp");
        const lock = `{"lockfileVersion":1,"packages":{"vite":["vite@1.0.0","${escaped}/vite.tgz",{}, "sha512-x"]},}`;
        for (const files of [
          { "bun.lock": lock },
          { "bun.lockb": "binary" },
          ...[
            "file:",
            "link:",
            "portal:",
            "patch:",
            "ssh://",
            "npm:",
            "git+ssh:",
            "github:",
            "gitlab:",
            "bitbucket:",
          ].map((prefix) => ({
            "package-lock.json": JSON.stringify({
              packages: { vite: { resolved: `${prefix}other` } },
            }),
          })),
        ])
          expect(yield* build({}, files)).toContain(
            "source: The page is built only from the package registry",
          );
        expect(yield* registry.requested).toEqual([]);
        expect(yield* other.requested).toEqual([]);
      }),
    { runs: 1 },
  ),
});
