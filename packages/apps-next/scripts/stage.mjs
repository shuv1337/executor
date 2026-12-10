import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const target = process.argv[2];
const out = target === undefined ? join(root, "dist") : resolve(target);
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const fork = process.env.APPS_NEXT_FORK_VERSION;
const prefix = `${manifest.version}.shuv.`;
if (fork && !(fork.startsWith(prefix) && /^(0|[1-9]\d*)$/u.test(fork.slice(prefix.length)))) {
  throw new Error(
    `APPS_NEXT_FORK_VERSION must be ${manifest.version}.shuv.M, this checkout's version plus a fork suffix.`,
  );
}
const registry = process.env.EXECUTOR_NPM_REGISTRY;
if (
  fork &&
  (!registry || /(^|\.)(npmjs\.(org|com)|yarnpkg\.com)\.?$/u.test(new URL(registry).hostname))
) {
  throw new Error("A fork build is staged only for EXECUTOR_NPM_REGISTRY, a private registry.");
}
const version = fork || manifest.version;

if (target === undefined) await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: target === undefined });
// external: hosts load this package as its TypeScript sources (apps-host's appsPackage ships src/**/*.ts and *.css), so the published package is the same files, unbuilt.
await cp(join(root, "src"), join(out, "src"), {
  recursive: true,
  filter: (source) => !/\.(test|spec)\.ts$/u.test(source),
});
await writeFile(
  join(out, "package.json"),
  JSON.stringify(
    {
      name: manifest.name,
      version,
      description: "Author Executor apps with Effect: tools, pages, workflows, jobs and accounts.",
      license: "MIT",
      type: "module",
      exports: { ...manifest.exports, "./package.json": "./package.json" },
      files: ["src", "check-publish.mjs", "README.md"],
      dependencies: manifest.dependencies,
      executor: manifest.executor,
      peerDependencies: manifest.peerDependencies,
      peerDependenciesMeta: manifest.peerDependenciesMeta,
      publishConfig: { access: "public", tag: "next", ...(fork ? { registry } : {}) },
      scripts: { prepublishOnly: "node check-publish.mjs" },
    },
    null,
    2,
  ) + "\n",
);
await cp(join(root, "scripts/check-publish.mjs"), join(out, "check-publish.mjs"));
await cp(join(root, "scripts/README.md"), join(out, "README.md"));
console.log(`Staged ${manifest.name}@${version} in ${out}`);
