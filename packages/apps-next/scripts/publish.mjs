import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packApps } from "./pack.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const mode = process.argv[2];
if (mode !== "--dry-run" && mode !== "--publish" && mode !== "--check") {
  throw new Error(
    "Usage: node scripts/publish.mjs --dry-run | --publish | --check <staged directory>",
  );
}

/**
 * Run the publish policy against the staged directory with the destination and tag `npm publish`
 * will use, without relying on npm running `prepublishOnly`. Returns the publish arguments.
 */
const preflight = async (staged) => {
  const manifest = JSON.parse(await readFile(join(staged, "package.json"), "utf8"));
  const fork = manifest.version.includes(".shuv.");
  const privateRegistry = process.env.EXECUTOR_NPM_REGISTRY;
  if (fork && !privateRegistry) {
    throw new Error("A fork build publishes only to EXECUTOR_NPM_REGISTRY, the private registry.");
  }
  const registry = fork ? ["--registry", privateRegistry] : [];
  const config = JSON.parse(
    execFileSync("npm", ["config", "list", "--json", ...registry], {
      cwd: staged,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }),
  );
  if (fork && (config.scope || Object.keys(config).some((key) => /^@[^:]+:registry$/u.test(key)))) {
    throw new Error("A fork build refuses an npm scope or scoped registry setting.");
  }
  execFileSync("node", [join(staged, "check-publish.mjs")], {
    stdio: "inherit",
    env: {
      ...process.env,
      npm_config_registry: config.registry,
      npm_config_tag: "next",
      npm_config_scope: config.scope ?? "",
    },
  });
  console.log(`Policy allows ${manifest.name}@${manifest.version} to ${config.registry} as next`);
  return ["publish", staged, "--tag", "next", ...registry];
};

if (mode === "--check") {
  const staged = process.argv[3];
  if (staged === undefined) throw new Error("Usage: node scripts/publish.mjs --check <staged>");
  await preflight(resolve(staged));
} else {
  if (process.env.APPS_NEXT_FORK_VERSION && !process.env.EXECUTOR_NPM_REGISTRY) {
    throw new Error("A fork build publishes only to EXECUTOR_NPM_REGISTRY, the private registry.");
  }
  const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
  if (dirty.trim() !== "") throw new Error("Publish from a clean checkout of main.");
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();

  const packs = await mkdtemp(join(tmpdir(), "apps-pack-"));
  try {
    const pack = packApps(packs);
    const staged = pack.staged;
    const args = await preflight(staged);
    console.log(`Commit ${commit}`);
    console.log(`Packed ${pack.filename}: ${pack.entryCount} files, ${pack.size} bytes`);
    console.log(`integrity ${pack.integrity}`);
    console.log(`shasum ${pack.shasum}`);
    for (const file of pack.files) console.log(`  ${file.path}`);
    execFileSync("node", [join(root, "scripts/fresh-check.mjs"), pack.path], {
      stdio: "inherit",
    });
    execFileSync("npm", [...args, ...(mode === "--dry-run" ? ["--dry-run"] : [])], {
      cwd: staged,
      stdio: "inherit",
    });
  } finally {
    await rm(packs, { recursive: true, force: true });
  }
}
