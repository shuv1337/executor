import { expect, it, vi } from "vitest";
import { buildApp } from "../src/worker/build.ts";

vi.mock("esbuild-wasm/esbuild.wasm", () => ({ default: null }));
vi.mock("@cloudflare/worker-bundler", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@cloudflare/worker-bundler")>()),
  createApp: () =>
    Promise.resolve({ mainModule: "entry.js", modules: { "entry.js": 'import "effect";' } }),
  installDependencies: () => Promise.reject(new Error("These builds must use the shipped set")),
}));

const upstream = "2.0.0-next.4";
const fork = `${upstream}.shuv.1`;
const effect = "4.1.6";
const key = "test-shipped-set";
const build = (host: string, requested: string, shipped: string) =>
  buildApp(
    {
      "index.ts": "export const app = null;",
      "package.json": JSON.stringify({ dependencies: { apps: requested, effect } }),
    },
    {
      registry: "http://127.0.0.1:1",
      apps: {
        "package.json": JSON.stringify({
          version: host,
          dependencies: { "@effect/sql-sqlite-do": effect },
        }),
      },
      vendor: {
        get: (requested) => Promise.resolve(requested === key),
        shipped: [
          {
            apps: shipped,
            effect,
            key,
            entries: ["effect"],
            versions: { effect, "@effect/sql-sqlite-do": effect },
          },
        ],
      },
    },
  );

it.each([
  [upstream, upstream, upstream],
  [upstream, fork, fork],
  [fork, upstream, upstream],
  [fork, fork, fork],
])("host %s accepts apps %s and uses the shipped set for %s", async (host, requested, shipped) => {
  const result = await build(host, requested, shipped);
  expect(result).toMatchObject({ ok: true, value: { vendor: key, vendorCached: true } });
});

it.each([
  [upstream, "2.0.0-next.5"],
  [upstream, `${upstream}.evil.1`],
  [upstream, "1.0.0"],
  [fork, `${fork}.shuv.1`],
  [`${fork}.shuv.1`, fork],
])("host %s refuses unrelated version %s", async (host, requested) => {
  const result = await build(host, requested, host);
  expect(result).toMatchObject({
    ok: false,
    error: {
      reason: "BuildFailed",
      message: expect.stringContaining(`The app asks for apps ${requested}`),
    },
  });
});
