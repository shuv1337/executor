import { gzipSync } from "node:zlib";
import { Effect, FileSystem } from "effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { fixedAnswer, startFixedServer, type FixedServer } from "@executor-js/lab";
import { PageBuilder } from "@executor-js/apps-host";
import { hostPageBuilder } from "@executor-js/apps-host/development-page-builder";

const archive = (files: Record<string, string>) => {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const header = Buffer.alloc(512);
    const bytes = Buffer.from(content);
    header.write(`package/${name}`);
    header.write("0000644\0", 100);
    header.write(bytes.length.toString(8).padStart(11, "0"), 124);
    header.fill(" ", 148, 156);
    header.write("0", 156);
    header.write("ustar\0", 257);
    header.write("00", 263);
    header.write(
      `${header
        .reduce((sum, byte) => sum + byte, 0)
        .toString(8)
        .padStart(6, "0")}\0 `,
      148,
    );
    blocks.push(header, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
};

export const publish = (registry: FixedServer, name: string, files: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const manifest = { name, version: "1.0.0" };
    const path = `/${name}.tgz`;
    const metadata = {
      name,
      "dist-tags": { latest: manifest.version },
      versions: {
        [manifest.version]: { ...manifest, dist: { tarball: `${registry.url}${path}` } },
      },
    };
    yield* registry.answer(`/${name.replace("/", "%2f")}`, metadata);
    yield* registry.answer(`/${name.replace("/", "%2F")}`, metadata);
    yield* registry.answer(
      path,
      fixedAnswer(200, archive({ "package.json": JSON.stringify(manifest), ...files }), {
        contentType: "application/octet-stream",
        raw: true,
      }),
    );
  });

export const pageFixture = Effect.gen(function* () {
  const registry = yield* startFixedServer({});
  const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  const builder = yield* PageBuilder.pipe(
    Effect.provide(hostPageBuilder({ directory, registry: registry.url })),
  );
  const build = (manifest: Record<string, unknown>, files: Record<string, string>) =>
    builder
      .build({
        "package.json": JSON.stringify({
          name: "page",
          devDependencies: { vite: "1.0.0" },
          ...manifest,
        }),
        "ui/index.html": "<main>Page</main>",
        ...files,
      })
      .pipe(
        Effect.match({
          onSuccess: () => "built",
          onFailure: (error) => `${error.stage}: ${error.message}`,
        }),
      );
  return { registry, build };
}).pipe(Effect.provide(NodeServices.layer));
