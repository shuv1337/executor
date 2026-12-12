import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { offlineEnvironment } from "../../lab/src/contracts/offline.ts";
import { e2eBreaks, hostBreaks, patchPath, targets } from "./break-targets.ts";

const root = resolve(import.meta.dirname, "../..");
const entries = Object.entries(targets);

function check() {
  const files = new Set(
    [hostBreaks, e2eBreaks].flatMap((dir) =>
      readdirSync(join(root, dir))
        .filter((file) => file.endsWith(".patch") || (dir === hostBreaks && file.endsWith(".json")))
        .map((file) => join(dir, file)),
    ),
  );
  for (const [name, target] of entries) {
    const patch = patchPath(name, target);
    if (!files.delete(patch)) throw new Error(`Missing ${patch}`);
    if (target.kind === "host") {
      const note = `${hostBreaks}/${name}.json`;
      if (!files.delete(note)) throw new Error(`Missing ${note}`);
      const { fails, why } = JSON.parse(readFileSync(join(root, note), "utf8"));
      if (fails !== "assertion" || typeof why !== "string" || !why.trim())
        throw new Error(`Invalid assertion sidecar: ${note}`);
    }
    execFileSync("git", ["--git-dir=/dev/null", "apply", "--check", patch], { cwd: root });
  }
  if (files.size) throw new Error(`Unmapped break files: ${[...files].join(", ")}`);
  console.log(`Checked ${entries.length} fork breaks. All mapped patches apply.`);
}

function prove(name: string) {
  const cache = join(homedir(), ".cache/agent-ws");
  mkdirSync(cache, { recursive: true });
  const base = realpathSync(cache);
  if (base === root || base.startsWith(root + sep))
    throw new Error("Scratch must be outside the checkout.");
  const scratch = mkdtempSync(join(base, "fork-break-"));
  try {
    const { HOME, PATH, EXECUTOR_WORKERD_ARCHIVES, LAB_NETWORK_RECORD } = process.env;
    const run = spawnSync(
      process.execPath,
      [
        "scripts/no-network.ts",
        "--suite",
        `fork:breaks ${name}`,
        "--results",
        scratch,
        "--",
        process.execPath,
        "scripts/fork/prove-break.ts",
        name,
      ],
      {
        cwd: root,
        stdio: "inherit",
        env: {
          HOME,
          PATH,
          LAB_NETWORK_RECORD,
          TMPDIR: scratch,
          CI: "true",
          ...offlineEnvironment,
          GOPROXY: "off",
          GOTOOLCHAIN: "local",
          GOMAXPROCS: "4",
          ...(EXECUTOR_WORKERD_ARCHIVES
            ? { EXECUTOR_WORKERD_ARCHIVES: resolve(EXECUTOR_WORKERD_ARCHIVES) }
            : {}),
        },
      },
    );
    if (run.error) throw run.error;
    process.exitCode = run.status ?? 1;
    if (run.status === 0) console.log(`Proven ${name}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const [name, ...extra] = process.argv.slice(2);
if (
  !name ||
  extra.length ||
  (!Object.hasOwn(targets, name) && name !== "--list" && name !== "--check")
) {
  console.error("Usage: bun run fork:breaks <name> | --list | --check");
  process.exitCode = 2;
} else if (name === "--check") check();
else if (name === "--list") {
  for (const [id, target] of entries)
    console.log(
      [
        id,
        target.kind,
        "scenario" in target ? target.scenario : target.title,
        target.assertion,
      ].join("\t"),
    );
} else prove(name);
