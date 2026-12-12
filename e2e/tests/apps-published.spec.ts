import { expect, layer } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Effect, FileSystem, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const staged = "packages/apps/dist";
const Manifest = Schema.Struct({ version: Schema.String });

const integrityOf = (bytes: Uint8Array) =>
  `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

type Flag = "" | "--allow-unpublished" | "--await" | "--publish";

type Archive = { readonly status: number; readonly bytes?: Uint8Array };

const pack = (directory: string, destination: string, version: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
    yield* fs.makeDirectory(destination, { recursive: true });
    const code = yield* processes.exitCode(
      ChildProcess.make(
        "npm",
        ["pack", directory, "--silent", "--ignore-scripts", "--pack-destination", destination],
        { stdout: "ignore", stderr: "inherit" },
      ),
    );
    expect(code).toBe(0);
    return yield* fs.readFile(path.join(destination, `apps-${version}.tgz`));
  });

const archives = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "executor-apps-published-" });
  const { version } = yield* fs
    .readFileString(path.join(staged, "package.json"))
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))));
  const local = yield* pack(staged, path.join(directory, "local"), version);
  const other = path.join(directory, "other");
  yield* fs.copy(staged, other);
  yield* fs.writeFileString(
    path.join(other, "README.md"),
    `${yield* fs.readFileString(path.join(other, "README.md"))}\nChanged.\n`,
  );
  return {
    version,
    local,
    different: yield* pack(other, path.join(directory, "packed-other"), version),
  };
});

const registry = (
  version: string,
  integrity: string,
  archive:
    | ReadonlyArray<Archive>
    | { readonly stored: { readonly afterMs: number; readonly bytes: Uint8Array } },
  options: {
    readonly cachedMs?: number;
    readonly ownMissing?: number;
    readonly ownBytes?: Uint8Array;

    readonly tarball?: string;

    readonly redirect?: string;

    readonly redirectStatus?: number;
  } = {},
) => {
  let requests = 0;
  let originRequests = 0;
  let probes = 0;
  let ownRequests = 0;
  let own404 = 0;
  let firstArchiveRequest: number | undefined;
  let cachedUntil = 0;
  const tarball = `/apps/-/apps-${version}.tgz`;

  const moved = `/apps/-/moved/apps-${version}.tgz`;
  const origin = (): Archive => {
    if (Array.isArray(archive)) return archive[Math.min(originRequests, archive.length - 1)]!;
    const { stored } = archive as { readonly stored: { afterMs: number; bytes: Uint8Array } };
    return Date.now() - (firstArchiveRequest ?? Date.now()) >= stored.afterMs
      ? { status: 200, bytes: stored.bytes }
      : { status: 404 };
  };
  const server = createServer((request, response) => {
    requests += 1;
    const { port } = server.address() as AddressInfo;
    const url = new URL(request.url ?? "/", "http://registry.invalid");
    if (url.pathname === `/apps/${version}` && url.search === "") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          version,
          dist: {
            tarball: options.tarball ?? `http://127.0.0.1:${port}${tarball}`,
            integrity,
          },
        }),
      );
      return;
    }
    if (url.pathname === tarball) {
      if (options.redirect !== undefined) {
        response.writeHead(options.redirectStatus ?? 302, { location: options.redirect });
        response.end();
        return;
      }
      firstArchiveRequest ??= Date.now();
      const own = url.search === "";
      if (own) ownRequests += 1;
      else probes += 1;
      const cached = own && (Date.now() < cachedUntil || ownRequests <= (options.ownMissing ?? 0));
      const fromOrigin = cached ? { status: 404 } : origin();
      if (!cached) originRequests += 1;
      const answer: Archive =
        own && !cached && fromOrigin.status === 200 && options.ownBytes !== undefined
          ? { status: 200, bytes: options.ownBytes }
          : fromOrigin;
      if (own && answer.status === 404) {
        own404 += 1;
        if (options.cachedMs !== undefined && Date.now() >= cachedUntil)
          cachedUntil = Date.now() + options.cachedMs;
      }
      response.writeHead(answer.status, { "content-type": "application/octet-stream" });
      response.end(answer.bytes ?? "");
      return;
    }
    if (url.pathname === moved) {
      const answer = origin();
      response.writeHead(answer.status, { "content-type": "application/octet-stream" });
      response.end(answer.bytes ?? "");
      return;
    }
    response.writeHead(404);
    response.end();
  });
  return Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(0, "127.0.0.1", () => resume(Effect.void));
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
      }),
  ).pipe(
    Effect.as({
      url: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      requests: () => requests,
      probes: () => probes,
      ownRequests: () => ownRequests,
      own404: () => own404,
    }),
  );
};

const otherOrigin = (bytes: Uint8Array) => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.writeHead(200, { "content-type": "application/octet-stream" });
    response.end(bytes);
  });
  return Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(0, "127.0.0.1", () => resume(Effect.void));
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
      }),
  ).pipe(
    Effect.as({
      url: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      requests: () => requests,
    }),
  );
};

const check = (
  url: string,
  flag: Flag,
  env: Readonly<Record<string, string>> = {},
  selfHost = false,
  packageDirectory?: string,
) =>
  Effect.gen(function* () {
    const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* processes.spawn(
      ChildProcess.make(
        "node",
        [
          selfHost ? "scripts/releases/apps-self-host.ts" : "scripts/releases/apps-published.ts",
          ...(flag ? [flag] : []),
          ...(packageDirectory ? ["--package", packageDirectory] : []),
        ],
        {
          env: { APPS_REGISTRY: url, EXECUTOR_NPM_REGISTRY: url, ...env },
          extendEnv: true,
        },
      ),
    );
    const [log, exitCode] = yield* Effect.all(
      [child.all.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
      { concurrency: "unbounded" },
    );
    return { exitCode, log };
  }).pipe(Effect.scoped);

layer(NodeServices.layer)("apps release check", (it) => {
  it.effect("self-host gate requires exactly one matching npm 11 or npm 12 pack result", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const { version, local } = yield* archives;
      const entry = {
        id: `apps@${version}`,
        name: "apps",
        version,
        filename: `apps-${version}.tgz`,
      };
      const npm = path.join(directory, "npm");
      yield* fs.writeFile(path.join(directory, entry.filename), local);
      yield* fs.writeFileString(
        npm,
        `#!/bin/sh
set -eu
while [ "$1" != "--pack-destination" ]; do shift; done
cp "$PACK_ARCHIVE" "$2/"
echo "$PACK_JSON"
exit "$PACK_EXIT"
`,
      );
      yield* fs.chmod(npm, 0o755);
      for (const [output, code, error] of [
        [[entry], 0, undefined],
        [{ apps: entry }, 0, undefined],
        [[entry, entry], 0, "exactly one archive"],
        [{ apps: entry, other: entry }, 0, "exactly one archive"],
        [{ other: entry }, 0, "exactly one archive"],
        [{ apps: { ...entry, filename: "" } }, 0, "exactly one archive"],
        [[{ ...entry, version: "0.0.0" }], 0, "exactly one archive"],
        [[entry], 17, "npm pack exited with code 17"],
      ] as const) {
        const server = yield* registry(version, integrityOf(local), [
          { status: 200, bytes: local },
        ]);
        const run = yield* check(
          server.url(),
          "",
          {
            PATH: `${directory}:${process.env.PATH ?? ""}`,
            PACK_ARCHIVE: path.join(directory, entry.filename),
            PACK_JSON: JSON.stringify(output),
            PACK_EXIT: String(code),
          },
          true,
        );
        expect(run.exitCode, run.log).toBe(error === undefined ? 0 : 1);
        expect(run.log).toContain(error ?? `Builder registry serves matching apps@${version}`);
        if (error !== undefined) expect(server.requests()).toBe(0);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("self-host gate requires the builder registry's exact SDK content", () =>
    Effect.gen(function* () {
      const { version, local, different } = yield* archives;
      for (const [bytes, succeeds] of [
        [local, true],
        [different, false],
      ] as const) {
        const npm = yield* registry(version, integrityOf(bytes), [{ status: 200, bytes }]);
        const run = yield* check(npm.url(), "", {}, true);
        expect(run.exitCode, run.log).toBe(succeeds ? 0 : 1);
        expect(run.log).toContain(
          succeeds
            ? `Builder registry serves matching apps@${version}`
            : "Builder SDK content differs",
        );
        if (!succeeds) expect(run.log).toContain("README.md");
      }
    }).pipe(Effect.scoped),
  );

  it.effect("self-host gate refuses an SDK tarball or redirect on another origin", () =>
    Effect.gen(function* () {
      const { version, local } = yield* archives;
      const integrity = integrityOf(local);
      const outside = yield* otherOrigin(local);
      for (const options of [
        { tarball: `${outside.url()}/apps-${version}.tgz` },
        { redirect: `${outside.url()}/apps-${version}.tgz` },
      ] as const) {
        const npm = yield* registry(version, integrity, [{ status: 200, bytes: local }], options);
        const run = yield* check(npm.url(), "", {}, true);
        expect(run.exitCode, run.log).toBe(1);
        expect(run.log).toContain("outside the builder registry's origin");
        expect(run.log).toContain(npm.url());
        expect(run.log).toContain(outside.url());
      }

      expect(outside.requests()).toBe(0);
      const same = yield* registry(version, integrity, [{ status: 200, bytes: local }]);
      const pass = yield* check(same.url(), "", {}, true);
      expect(pass.exitCode, pass.log).toBe(0);
      expect(pass.log).toContain(`Builder registry serves matching apps@${version}`);
    }).pipe(Effect.scoped),
  );

  it.effect("self-host gate follows only the redirects the builder follows", () =>
    Effect.gen(function* () {
      const { version, local } = yield* archives;
      const integrity = integrityOf(local);

      for (const [redirectStatus, succeeds] of [
        [300, false],
        [304, false],
        [302, true],
        [308, true],
      ] as const) {
        const npm = yield* registry(version, integrity, [{ status: 200, bytes: local }], {
          redirect: `/apps/-/moved/apps-${version}.tgz`,
          redirectStatus,
        });
        const run = yield* check(npm.url(), "", {}, true);
        expect(run.exitCode, `${redirectStatus}: ${run.log}`).toBe(succeeds ? 0 : 1);
        expect(run.log).toContain(
          succeeds
            ? `Builder registry serves matching apps@${version}`
            : `Builder SDK tarball is unavailable (status ${redirectStatus})`,
        );
      }
    }).pipe(Effect.scoped),
  );

  it.effect("self-host gate refuses missing archives and corrupt registry integrity", () =>
    Effect.gen(function* () {
      const { version, local, different } = yield* archives;
      for (const [status, bytes, message] of [
        [404, local, "Builder SDK tarball is unavailable"],
        [200, different, "Builder SDK tarball integrity differs"],
      ] as const) {
        const npm = yield* registry(version, integrityOf(local), [{ status, bytes }]);
        const run = yield* check(npm.url(), "", {}, true);
        expect(run.exitCode, run.log).toBe(1);
        expect(run.log).toContain(message);
      }
      const missing = createServer((_request, response) => {
        response.writeHead(404);
        response.end();
      });
      yield* Effect.acquireRelease(
        Effect.callback<void>((resume) => {
          missing.listen(0, "127.0.0.1", () => resume(Effect.void));
        }),
        () =>
          Effect.callback<void>((resume) => {
            missing.close(() => resume(Effect.void));
          }),
      );
      const run = yield* check(
        `http://127.0.0.1:${(missing.address() as AddressInfo).port}`,
        "",
        {},
        true,
      );
      expect(run.exitCode, run.log).toBe(1);
      expect(run.log).toContain("Deployment refused");
    }).pipe(Effect.scoped),
  );

  it.effect("self-host private publication preserves a historical SDK and never republishes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const historical = path.join(directory, "historical");
      yield* fs.copy(staged, historical);
      yield* fs.writeFileString(
        path.join(historical, "check-publish.mjs"),
        'throw new Error("Historical directory publication refused");\n',
      );
      const { version } = yield* fs
        .readFileString(path.join(historical, "package.json"))
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))));
      let puts = 0;
      let bytes: Uint8Array | undefined;
      let integrity = "";
      const server = createServer((request, response) => {
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        if (request.method === "PUT" && request.url === "/apps") {
          puts += 1;
          const chunks: Buffer[] = [];
          request.on("data", (chunk: Buffer) => chunks.push(chunk));
          request.on("end", () => {
            const body = Buffer.concat(chunks);
            const metadata = JSON.parse(body.toString());
            const attachment = Object.values(metadata._attachments)[0] as { data: string };
            bytes = Buffer.from(attachment.data, "base64");
            integrity = integrityOf(bytes);
            response.writeHead(201, { "content-type": "application/json" });
            response.end("{}");
          });
        } else if (request.url === `/apps/${version}` && bytes) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({ version, dist: { tarball: `${url}/archive.tgz`, integrity } }),
          );
        } else if (request.url === "/archive.tgz" && bytes) {
          response.writeHead(200);
          response.end(bytes);
        } else {
          response.writeHead(404);
          response.end("{}");
        }
      });
      yield* Effect.acquireRelease(
        Effect.callback<void>((resume) => {
          server.listen(0, "127.0.0.1", () => resume(Effect.void));
        }),
        () =>
          Effect.callback<void>((resume) => {
            server.close(() => resume(Effect.void));
          }),
      );
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const npmrc = path.join(directory, "npmrc");
      yield* fs.writeFileString(
        npmrc,
        `//127.0.0.1:${(server.address() as AddressInfo).port}/:_authToken=synthetic-e2e-token\n`,
      );
      const env = { NPM_CONFIG_USERCONFIG: npmrc };
      const before = yield* check(url, "", env, true, historical);
      expect(before.exitCode).toBe(1);
      expect(before.log).toContain("Deployment refused");
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const run = yield* check(url, "--publish", env, true, historical);
        expect(run.exitCode, run.log).toBe(0);
        expect(run.log).toContain(`Builder registry serves matching apps@${version}`);
      }
      expect(puts).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("private fork publish policy runs through npm and refuses public destinations", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = yield* fs.makeTempDirectoryScoped();
      const hook = yield* fs.readFileString("packages/apps/scripts/check-publish.mjs");
      yield* fs.writeFileString(path.join(directory, "check-publish.mjs"), hook);
      for (const [version, registry, configured, tag, succeeds] of [
        ["0.0.1-beta.138.shuv.1", "http://127.0.0.1:4873", "http://127.0.0.1:4873/", "beta", true],
        [
          "0.0.1-beta.138.shuv.1",
          "https://registry.npmjs.org",
          "https://registry.npmjs.org",
          "beta",
          false,
        ],
        [
          "0.0.1-beta.138.shuv.1",
          "https://registry.npmjs.org",
          "http://127.0.0.1:4873",
          "beta",
          false,
        ],
        ["0.0.1-beta.138.shuv.1", "http://127.0.0.1:4873", "", "beta", false],
        ["0.0.1-beta.138.shuv.1", "http://127.0.0.1:4873", "http://127.0.0.1:4874", "beta", false],
        ["0.0.1-beta.138", "https://registry.npmjs.org", "", "beta", true],
        ["0.0.1", "http://127.0.0.1:4873", "http://127.0.0.1:4873", "beta", false],
        ["0.0.1-beta.138.other.1", "http://127.0.0.1:4873", "http://127.0.0.1:4873", "beta", false],
      ] as const) {
        yield* fs.writeFileString(
          path.join(directory, "package.json"),
          JSON.stringify({
            name: "apps",
            version,
            files: ["check-publish.mjs"],
            scripts: { prepublishOnly: "node check-publish.mjs" },
            publishConfig: { tag: "beta" },
          }),
        );
        const child = yield* processes.spawn(
          ChildProcess.make(
            "npm",
            ["publish", directory, "--dry-run", "--offline", "--registry", registry, "--tag", tag],
            { env: { EXECUTOR_NPM_REGISTRY: configured }, extendEnv: true },
          ),
        );
        const [log, exitCode] = yield* Effect.all(
          [child.all.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
          { concurrency: "unbounded" },
        );
        expect(log).toContain("node check-publish.mjs");
        expect(exitCode, `${version} ${registry} ${configured} ${tag}\n${log}`).toBe(
          succeeds ? 0 : 1,
        );
      }
    }).pipe(Effect.scoped),
  );

  it.effect(
    "apps 2 private fork publish stages a .shuv version and sends it only to the private registry under next",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
        const directory = yield* fs.makeTempDirectoryScoped();
        const npmrc = (name: string, contents: string) =>
          Effect.gen(function* () {
            const file = path.join(directory, name);
            yield* fs.writeFileString(file, contents);
            return file;
          });
        const emptyUser = yield* npmrc("user.npmrc", "");
        const emptyGlobal = yield* npmrc("global.npmrc", "");
        const scopedRegistry = yield* npmrc(
          "scoped-registry.npmrc",
          "@other:registry=https://registry.npmjs.org/\n",
        );
        const scope = yield* npmrc("scope.npmrc", "scope=@other\n");
        const readVersion = (file: string) =>
          fs
            .readFileString(file)
            .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))));
        const { version } = yield* readVersion("packages/apps-next/package.json");
        const run = (
          command: string,
          args: ReadonlyArray<string>,
          env: Record<string, string>,
          userconfig = emptyUser,
        ) =>
          Effect.gen(function* () {
            const child = yield* processes.spawn(
              ChildProcess.make(command, args, {
                env: {
                  PATH: process.env.PATH ?? "",
                  HOME: directory,
                  NPM_CONFIG_USERCONFIG: userconfig,
                  NPM_CONFIG_GLOBALCONFIG: emptyGlobal,
                  npm_config_cache: path.join(directory, "npm-cache"),
                  ...env,
                },
                extendEnv: false,
              }),
            );
            const [log, exitCode] = yield* Effect.all(
              [child.all.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
              { concurrency: "unbounded" },
            );
            return { log, exitCode: Number(exitCode) };
          }).pipe(Effect.scoped);
        const privateRegistry = "http://127.0.0.1:4873";
        const stage = (name: string, fork: string, registry = privateRegistry) =>
          run("node", ["packages/apps-next/scripts/stage.mjs", path.join(directory, name)], {
            APPS_NEXT_FORK_VERSION: fork,
            EXECUTOR_NPM_REGISTRY: registry,
          });

        const later = version.replace(/\d+$/u, (n) => String(Number(n) + 1));
        for (const [index, [refused, registry, message]] of (
          [
            [
              `${version}.shuv`,
              privateRegistry,
              `APPS_NEXT_FORK_VERSION must be ${version}.shuv.M`,
            ],
            [`${version}.shuv.x`, privateRegistry, `APPS_NEXT_FORK_VERSION must be`],
            [`${version}.shuv.01`, privateRegistry, `APPS_NEXT_FORK_VERSION must be`],
            [`${version}.shuv.1.shuv.2`, privateRegistry, `APPS_NEXT_FORK_VERSION must be`],
            [`1${version}.shuv.1`, privateRegistry, `APPS_NEXT_FORK_VERSION must be`],
            [`${version}.other.1`, privateRegistry, `APPS_NEXT_FORK_VERSION must be`],
            [`${later}.shuv.1`, privateRegistry, `APPS_NEXT_FORK_VERSION must be`],
            [`${version}.shuv.1`, "", "staged only for EXECUTOR_NPM_REGISTRY"],
            [`${version}.shuv.1`, "https://registry.npmjs.org", "need a private http(s) registry"],
            [`${version}.shuv.1`, "https://registry.yarnpkg.com", "need a private http(s)"],
            [`${version}.shuv.1`, "http://user:secret@127.0.0.1:4873", "need a private http(s)"],
            [`${version}.shuv.1`, "http://127.0.0.1:4873/?token=secret", "need a private http(s)"],
            [
              `${version}.shuv.1`,
              "https://user:dummy@example.invalid:badport/",
              "need a private http(s)",
            ],
          ] as const
        ).entries()) {
          const result = yield* stage(`refused-${index}`, refused, registry);
          expect(result.exitCode, `${refused} ${registry}\n${result.log}`).toBe(1);
          expect(result.log).toContain(message);
          for (const credential of ["secret", "dummy", "user"])
            expect(result.log).not.toContain(credential);
          expect(yield* fs.exists(path.join(directory, `refused-${index}`))).toBe(false);
        }

        const forkVersion = `${version}.shuv.1`;
        const forked = yield* stage("fork", forkVersion);
        expect(forked.exitCode, forked.log).toBe(0);
        const upstream = yield* stage("upstream", "");
        expect(upstream.exitCode, upstream.log).toBe(0);
        const forkManifest = JSON.parse(
          yield* fs.readFileString(path.join(directory, "fork/package.json")),
        );
        const upstreamManifest = JSON.parse(
          yield* fs.readFileString(path.join(directory, "upstream/package.json")),
        );
        expect(forkManifest.version).toBe(forkVersion);
        expect(forkManifest.publishConfig).toEqual({
          access: "public",
          tag: "next",
          registry: privateRegistry,
        });
        expect(upstreamManifest.version).toBe(version);
        expect({
          ...forkManifest,
          version,
          publishConfig: upstreamManifest.publishConfig,
        }).toEqual(upstreamManifest);
        expect((yield* readVersion("packages/apps-next/package.json")).version).toBe(version);

        const publicRegistry = "https://registry.npmjs.org";
        for (const [staged, registry, configured, flags, refusal] of [
          ["fork", privateRegistry, `${privateRegistry}/`, ["--tag", "next"], undefined],
          ["fork", publicRegistry, publicRegistry, ["--tag", "next"], "registry"],
          ["fork", publicRegistry, privateRegistry, ["--tag", "next"], "registry"],
          ["fork", privateRegistry, "", ["--tag", "next"], "registry"],
          ["fork", privateRegistry, "http://127.0.0.1:4874", ["--tag", "next"], "registry"],
          ["fork", privateRegistry, privateRegistry, ["--tag", "next", "--scope=@other"], "scope"],
          ["fork", privateRegistry, privateRegistry, ["--tag", "latest"], "tag"],
          ["fork", privateRegistry, privateRegistry, ["--tag", "beta"], "tag"],
          ["fork", privateRegistry, privateRegistry, [], "tag"],
          ["upstream", publicRegistry, "", ["--tag", "next"], undefined],
          ["upstream", publicRegistry, "", ["--tag", "latest"], "tag"],
          ["upstream", publicRegistry, "", ["--tag", "beta"], "tag"],
          ["upstream", publicRegistry, "", [], "tag"],
        ] as const) {
          const result = yield* run(
            "npm",
            [
              "publish",
              path.join(directory, staged),
              "--dry-run",
              "--offline",
              "--registry",
              registry,
              ...flags,
            ],
            { EXECUTOR_NPM_REGISTRY: configured },
          );
          const label = `${staged} ${registry} [${configured}] ${flags.join(" ")}\n${result.log}`;
          expect(result.log, label).toContain("node check-publish.mjs");
          expect(result.exitCode, label).toBe(refusal === undefined ? 0 : 1);
          if (refusal === undefined)
            expect(result.log, label).toContain(`Publishing to ${registry}/ with tag next`);
          else expect(result.log, label).not.toContain("Publishing to");
          if (refusal === "tag") expect(result.log, label).toContain("with --tag next only");
          if (refusal === "registry") expect(result.log, label).toContain("Fork apps 2 releases");
          if (refusal === "scope") expect(result.log, label).toContain("refuse an npm scope");
        }

        for (const [scopedKey, refused] of [
          [undefined, false],
          ["npm_config_@other:registry", true],
        ] as const) {
          const result = yield* run("node", [path.join(directory, "fork/check-publish.mjs")], {
            EXECUTOR_NPM_REGISTRY: privateRegistry,
            npm_config_registry: privateRegistry,
            npm_config_tag: "next",
            ...(scopedKey === undefined ? {} : { [scopedKey]: publicRegistry }),
          });
          expect(result.exitCode, `${scopedKey}\n${result.log}`).toBe(refused ? 1 : 0);
          if (refused) expect(result.log).toContain("refuse an npm scope");
        }

        for (const [staged, configured, userconfig, refusal] of [
          ["fork", privateRegistry, emptyUser, undefined],
          ["fork", privateRegistry, scopedRegistry, "refuses an npm scope"],
          ["fork", privateRegistry, scope, "refuses an npm scope"],
          ["fork", "", emptyUser, "publishes only to EXECUTOR_NPM_REGISTRY"],
          ["fork", "http://127.0.0.1:4874", emptyUser, "the same private registry"],
          ["upstream", "", emptyUser, undefined],
        ] as const) {
          const result = yield* run(
            "node",
            ["packages/apps-next/scripts/publish.mjs", "--check", path.join(directory, staged)],
            { EXECUTOR_NPM_REGISTRY: configured },
            userconfig,
          );
          const label = `${staged} [${configured}] ${userconfig}\n${result.log}`;
          expect(result.exitCode, label).toBe(refusal === undefined ? 0 : 1);
          if (refusal === undefined) {
            const destination = staged === "fork" ? privateRegistry : publicRegistry;
            expect(result.log, label).toMatch(
              new RegExp(`Policy allows apps@[^ ]+ to ${destination}/? as next`, "u"),
            );
          } else expect(result.log, label).toContain(refusal);
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "the release and pull request checks wait while npm lists a release before serving its archive",
    () =>
      Effect.gen(function* () {
        const { version, local } = yield* archives;
        const answers = [{ status: 404 }, { status: 404 }, { status: 200, bytes: local }];
        const runs = yield* Effect.forEach(
          ["", "--allow-unpublished"] as const,
          (flag) =>
            Effect.gen(function* () {
              const npm = yield* registry(version, integrityOf(local), answers);
              return {
                flag,
                run: yield* check(npm.url(), flag),
                probes: npm.probes(),
                own: npm.ownRequests(),
              };
            }),
          { concurrency: "unbounded" },
        );
        for (const { flag, run, probes, own } of runs) {
          expect(run.log, flag).toContain(
            `Waiting for npm to serve the archive of apps@${version}`,
          );
          expect(run.log, flag).toContain(`apps@${version} is published on npm and matches`);
          expect(run.exitCode, flag).toBe(0);
          expect(probes, flag).toBe(3);
          expect(own, flag).toBe(1);
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "a 404 npm's CDN caches for the archive's own URL never holds the check or app builds",
    () =>
      Effect.gen(function* () {
        const { version, local } = yield* archives;
        const npm = yield* registry(
          version,
          integrityOf(local),
          { stored: { afterMs: 2_000, bytes: local } },
          { cachedMs: 60_000 },
        );
        const started = Date.now();
        const run = yield* check(npm.url(), "");
        const seconds = (Date.now() - started) / 1000;
        expect(run.exitCode, run.log).toBe(0);
        expect(run.log).toContain(`apps@${version} is published on npm and matches`);
        expect(npm.own404()).toBe(0);
        expect(npm.ownRequests()).toBe(1);
        expect(seconds).toBeLessThan(30);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "an archive npm serves under a fresh URL but not its own is retried, and fails if it stays so",
    () =>
      Effect.gen(function* () {
        const { version, local } = yield* archives;
        const missing = yield* registry(
          version,
          integrityOf(local),
          [{ status: 200, bytes: local }],
          { ownMissing: Number.POSITIVE_INFINITY },
        );
        const run = yield* check(missing.url(), "", { APPS_ARCHIVE_ATTEMPTS: "2" });
        expect(run.exitCode, run.log).toBe(1);
        expect(run.log).toContain(
          `npm lists apps@${version} but still answers 404 for its archive`,
        );
        expect(missing.probes()).toBe(3);
        expect(missing.ownRequests()).toBe(3);
        expect(missing.own404()).toBe(3);

        const late = yield* registry(version, integrityOf(local), [{ status: 200, bytes: local }], {
          ownMissing: 1,
        });
        const passed = yield* check(late.url(), "");
        expect(passed.exitCode, passed.log).toBe(0);
        expect(passed.log).toContain(`Waiting for npm to serve the archive of apps@${version}`);
        expect(late.ownRequests()).toBe(2);
      }).pipe(Effect.scoped),
  );

  it.effect("the check compares the archive's own URL, never what a fresh URL served", () =>
    Effect.gen(function* () {
      const { version, local, different } = yield* archives;
      const npm = yield* registry(version, integrityOf(local), [{ status: 200, bytes: local }], {
        ownBytes: different,
      });
      const run = yield* check(npm.url(), "");
      expect(run.exitCode).toBe(1);
      expect(run.log).toContain(
        `The npm archive of apps@${version} has integrity ${integrityOf(different)}, not its registry integrity ${integrityOf(local)}.`,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("an archive whose integrity differs from the registry's fails without waiting", () =>
    Effect.gen(function* () {
      const { version, local, different } = yield* archives;
      const npm = yield* registry(version, integrityOf(local), [{ status: 200, bytes: different }]);
      const run = yield* check(npm.url(), "");
      expect(run.exitCode).toBe(1);
      expect(run.log).toContain(
        `The npm archive of apps@${version} has integrity ${integrityOf(different)}, not its registry integrity ${integrityOf(local)}.`,
      );
      expect(run.log).not.toContain("Waiting for npm to serve the archive");
      expect(npm.probes()).toBe(1);
      expect(npm.ownRequests()).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("a release npm consistently serves with other content fails", () =>
    Effect.gen(function* () {
      const { version, different } = yield* archives;
      const runs = yield* Effect.forEach(
        ["", "--allow-unpublished"] as const,
        (flag) =>
          Effect.gen(function* () {
            const npm = yield* registry(version, integrityOf(different), [
              { status: 404 },
              { status: 200, bytes: different },
            ]);
            return { flag, run: yield* check(npm.url(), flag) };
          }),
        { concurrency: "unbounded" },
      );
      for (const { flag, run } of runs) {
        expect(run.exitCode, flag).toBe(1);
        expect(run.log, flag).toContain(
          `packages/apps changed since apps@${version} was published; bump the version`,
        );
        expect(run.log, flag).toContain("README.md");
      }
    }).pipe(Effect.scoped),
  );

  it.effect("an archive answer other than 404 fails without waiting", () =>
    Effect.gen(function* () {
      const { version, local } = yield* archives;
      const npm = yield* registry(version, integrityOf(local), [{ status: 500 }]);
      const run = yield* check(npm.url(), "");
      expect(run.exitCode).toBe(1);
      expect(run.log).toContain(`for apps@${version} with status 500.`);
      expect(npm.probes()).toBe(1);
      expect(npm.ownRequests()).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("the production deploy refuses another registry before any request", () =>
    Effect.gen(function* () {
      const { version, local } = yield* archives;
      const runs = yield* Effect.forEach(
        ["--publish", "--await"] as const,
        (flag) =>
          Effect.gen(function* () {
            const npm = yield* registry(version, integrityOf(local), [
              { status: 200, bytes: local },
            ]);
            const run = yield* check(npm.url(), flag);
            return { flag, url: npm.url(), run, requests: npm.requests() };
          }),
        { concurrency: "unbounded" },
      );
      for (const { flag, url, run, requests } of runs) {
        expect(run.exitCode, flag).toBe(1);
        expect(run.log, flag).toContain(
          `--publish and --await check only https://registry.npmjs.org, not APPS_REGISTRY ${url}.`,
        );
        expect(requests, flag).toBe(0);
      }
    }).pipe(Effect.scoped),
  );
});
