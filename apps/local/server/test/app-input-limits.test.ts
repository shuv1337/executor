import { expect } from "@effect/vitest";
import { gitClient, localHostWith, startFixedServer, tests } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import declarations from "./app-input-limits.verifies.ts";

const setupWith = (gitPushBytes: number) =>
  Effect.gen(function* () {
    const registry = yield* startFixedServer({});
    const host = yield* localHostWith({ gitPushBytes, npmRegistry: registry.url });
    const client = yield* host.http();
    const send = (request: HttpClientRequest.HttpClientRequest) =>
      client.execute(request).pipe(
        Effect.flatMap((response) =>
          Effect.map(response.json, (body) => ({ status: response.status, body })),
        ),
        Effect.scoped,
      );
    const release = yield* send(HttpClientRequest.get("/api/framework/release"));
    const { version } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ version: Schema.String }),
    )(release.body);
    const deploy = (dependencies: Record<string, string>) =>
      send(
        HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post("/v1/apps/deploy"), {
          owner: "local",
          name: "Input limits",
          files: [
            {
              path: "index.ts",
              content: `${dependencies.example === undefined ? "" : 'import "example";'} import { defineApp } from "apps"; export default defineApp({}, {});`,
            },
            {
              path: "package.json",
              content: JSON.stringify({
                type: "module",
                dependencies: { apps: version, ...dependencies },
              }),
            },
          ],
        }),
      );
    return { host, deploy, registry };
  });

const setup = setupWith(4096);
tests(declarations, {
  dependencies: () =>
    Effect.gen(function* () {
      const { deploy, registry } = yield* setup;
      const refused = (dependencies: Record<string, string>, reason: string) =>
        Effect.gen(function* () {
          const result = yield* deploy(dependencies);
          expect(result).toMatchObject({
            status: 422,
            body: {
              _tag: "VersionBuildFailed",
              stage: "dependencies",
              message: expect.stringContaining(reason),
            },
          });
        });
      for (const name of ["@scope/not/a/package", "node_modules", "bad name"])
        yield* refused({ [name]: "1.0.0" }, "valid npm package name");
      for (const version of [
        "https://registry.npmjs.org/example/-/example.tgz",
        "git+https://example.invalid/pkg",
        "file:./pkg",
        "link:pkg",
        "npm:example@1",
        "workspace:*",
        "owner/pkg",
        "^1.0.0\r\n",
        ">=1\t<2",
      ])
        yield* refused({ example: version }, "registry version range or dist-tag");
      yield* refused(
        Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`package-${i}`, "^1.0.0"])),
        "at most 1000 dependencies",
      );
      expect(yield* registry.requested).toEqual([]);
      yield* registry.answer("/example", {
        "dist-tags": { next: "1.0.0-beta.1.shuv.1" },
        versions: {
          "1.0.0-beta.1.shuv.1": {
            dist: { tarball: `${registry.url}/example.tgz` },
            dependencies: Object.fromEntries(
              Array.from({ length: 1001 }, (_, i) => [`dep-${i}`, "1"]),
            ),
          },
        },
      });
      yield* refused({ example: "next" }, "more than 1000 packages");
      expect(yield* registry.requested).toEqual(["GET /example"]);
    }),
  clone: () =>
    Effect.gen(function* () {
      const { host, deploy } = yield* setupWith(1024 * 1024);
      const { app } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ app: Schema.Struct({ slug: Schema.String }) }),
      )((yield* deploy({})).body);
      const git = yield* gitClient({
        user: "lab",
        password: host.administratorCredential,
        author: { name: "Lab", email: "lab@example.test" },
      });
      const url = `${host.baseUrl}/git/local/${app.slug}.git`;
      yield* git.run(".", ["clone", "--quiet", url, "source"]);
      const tags = Array.from({ length: 36 }, (_, index) => `release-${index}`);
      for (const tag of tags) yield* git.run("source", ["tag", "-a", tag, "-m", tag]);
      yield* git.run("source", ["push", "--tags", "origin"]);
      const result = yield* git
        .run(".", ["clone", "--quiet", url, "fresh"])
        .pipe(Effect.catchTag("GitFailed", (error) => Effect.succeed(error.output)));
      expect(result).toBe("");
      expect((yield* git.run("fresh", ["tag"])).trim().split("\n").sort()).toEqual(tags.sort());
    }),
  encoding: () =>
    Effect.gen(function* () {
      const { host, deploy } = yield* setup;
      const { app } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ app: Schema.Struct({ slug: Schema.String }) }),
      )((yield* deploy({})).body);
      const client = yield* host.http();
      const request = HttpClientRequest.post(`/git/local/${app.slug}.git/git-upload-pack`).pipe(
        HttpClientRequest.bodyText("0000", "application/x-git-upload-pack-request"),
        HttpClientRequest.setHeader("content-encoding", "br"),
      );
      const response = yield* client.execute(request);
      expect(response.status).toBe(403);
      expect(yield* response.text).toContain("protected");
      const gzip = yield* Effect.promise(() =>
        new Response(
          new Blob([new Uint8Array(16 * 1024 ** 2 + 1)])
            .stream()
            .pipeThrough(new CompressionStream("gzip")),
        ).arrayBuffer(),
      );
      const oversized = yield* client.execute(
        request.pipe(
          HttpClientRequest.bodyUint8Array(
            new Uint8Array(gzip),
            "application/x-git-upload-pack-request",
          ),
          HttpClientRequest.setHeader("content-encoding", "gzip"),
        ),
      );
      expect(oversized.status).toBe(413);
    }),
  push: () =>
    Effect.gen(function* () {
      const { host, deploy } = yield* setup;
      const result = yield* deploy({});
      expect(result.status).toBe(200);
      const { app } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ app: Schema.Struct({ slug: Schema.String }) }),
      )(result.body);
      const client = yield* gitClient({
        user: "lab",
        password: host.administratorCredential,
        author: { name: "Lab", email: "lab@example.test" },
      });
      yield* client.run(".", [
        "clone",
        "--quiet",
        `${host.baseUrl}/git/local/${app.slug}.git`,
        "clone",
      ]);
      const commit = (content: string) =>
        Effect.gen(function* () {
          yield* client.write("clone/index.ts", content);
          yield* client.run("clone", ["commit", "--quiet", "--all", "-m", "Update source"]);
        });
      const push = client.run("clone", ["-c", "core.compression=0", "push", "origin", "HEAD:main"]);
      const remote = client.run("clone", ["ls-remote", "origin", "refs/heads/main"]);
      yield* commit("export default 'small';");
      yield* push;
      const before = yield* remote;
      yield* commit("x".repeat(8192));
      const refusal = yield* push.pipe(
        Effect.catchTag("GitFailed", (error) => Effect.succeed(error.output)),
      );
      expect(refusal).toContain("pack exceeds maximum allowed size");
      expect(yield* remote).toBe(before);
    }),
});
