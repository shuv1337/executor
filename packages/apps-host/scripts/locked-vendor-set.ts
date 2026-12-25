import { Buffer } from "node:buffer";
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryFileSystem } from "@cloudflare/worker-bundler";
import { compiledEsbuild, type PublishedVendorSet } from "../src/node/vendor-sets.ts";
import { VENDORED, vendorKeyFor, vendorSetFor } from "../src/worker/vendor.ts";

const directory = process.argv[2];
if (directory === undefined) {
  console.error(
    "usage: node --import=./packages/apps-host/scripts/esbuild-in-node.mjs packages/apps-host/scripts/locked-vendor-set.ts <output directory>",
  );
  process.exit(2);
}

type Manifest = {
  readonly version: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
};
const appsNext = fileURLToPath(new URL("../../apps-next", import.meta.url));
const manifestOf = async (path: string) =>
  JSON.parse(await readFile(join(appsNext, path, "package.json"), "utf8")) as Manifest;

const apps = await manifestOf(".");
const versions: Record<string, string> = {};
const files = new InMemoryFileSystem({});
const load = async (path: string): Promise<void> => {
  for (const entry of await readdir(join(appsNext, path), { withFileTypes: true })) {
    const inside = `${path}/${entry.name}`;
    if (entry.isDirectory()) await load(inside);
    else files.write(inside, await readFile(join(appsNext, inside), "utf8"));
  }
};
for (const name of VENDORED) {
  const pinned = apps.dependencies?.[name] ?? apps.peerDependencies?.[name];
  const installed = await manifestOf(`node_modules/${name}`);
  if (installed.version !== pinned)
    throw new Error(
      `packages/apps-next pins ${name} ${String(pinned)}, but ${installed.version} is installed there. Run bun install --cwd packages/apps-next --frozen-lockfile.`,
    );
  versions[name] = installed.version;
  await load(`node_modules/${name}`);
}

const { key, packages, entries } = await vendorKeyFor(files);
const unpinned = packages.filter((name) => versions[name] === undefined);
if (unpinned.length > 0)
  throw new Error(`The vendored packages need ${unpinned.join(", ")}, which this set does not pin`);

const vendor = resolve(directory, "vendor");
const setFile = join(vendor, `${key}.json`);
const listed = JSON.stringify([
  {
    apps: apps.version,
    effect: versions.effect ?? "",
    key,
    subpaths: [],
    versions,
    entries,
  } satisfies Omit<PublishedVendorSet, "bytes">,
]);
const shown = `${relative(process.cwd(), vendor)}: apps ${apps.version} with ${Object.entries(
  versions,
)
  .map(([name, version]) => `${name} ${version}`)
  .join(" and ")}`;
const kept = await readdir(vendor).catch((): Array<string> => []);
const supported = join(vendor, "supported.json");
if (
  kept.includes(`${key}.json`) &&
  (await readFile(supported, "utf8").catch(() => "")) === listed
) {
  console.log(`${shown}, already built`);
  process.exit(0);
}

if (!("self" in globalThis)) Object.assign(globalThis, { self: globalThis });
const { modules } = await vendorSetFor(files, await compiledEsbuild());
const body = JSON.stringify(modules);
await mkdir(vendor, { recursive: true });
for (const [file, content] of [
  [setFile, body],
  [supported, listed],
] as const) {
  const partial = `${file}.${process.pid}.partial`;
  await writeFile(partial, content);
  await rename(partial, file);
}
for (const name of kept)
  if (/^[0-9a-f]{64}\.json$/u.test(name) && name !== `${key}.json`)
    await unlink(join(vendor, name));
console.log(`${shown}, ${Buffer.byteLength(body)} bytes`);
