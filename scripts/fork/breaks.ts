import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { constants, homedir } from "node:os";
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
    execFileSync("git", ["--git-dir=/dev/null", "apply", "--whitespace=nowarn", "--check", patch], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        LC_ALL: "C",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
  }
  if (files.size) throw new Error(`Unmapped break files: ${[...files].join(", ")}`);
  console.log(`Checked ${entries.length} fork breaks. All mapped patches apply.`);
}

async function prove(name: string) {
  const cache = join(homedir(), ".cache/agent-ws");
  mkdirSync(cache, { recursive: true });
  const base = realpathSync(cache);
  if (base === root || base.startsWith(root + sep))
    throw new Error("Scratch must be outside the checkout.");
  const scratch = mkdtempSync(join(base, "fork-break-"));
  try {
    const { HOME, PATH, EXECUTOR_WORKERD_ARCHIVES, LAB_NETWORK_RECORD } = process.env;
    const run = spawn(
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
        detached: true,
        stdio: ["ignore", "inherit", "pipe"],
        env: {
          HOME,
          PATH,
          LAB_NETWORK_RECORD,
          GOPATH: process.env.GOPATH,
          GOMODCACHE: process.env.GOMODCACHE,
          GOCACHE: process.env.GOCACHE,
          XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
          BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR,
          PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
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
    run.stderr.pipe(process.stderr, { end: false });
    let interrupted: number | undefined;
    const forward = (signal: NodeJS.Signals) => {
      interrupted ??= 128 + constants.signals[signal];
      if (run.pid === undefined) return;
      try {
        process.kill(-run.pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    };
    process.on("SIGINT", forward);
    process.on("SIGTERM", forward);
    try {
      const [code] = await once(run, "close");
      process.exitCode = interrupted ?? code ?? 1;
      if (process.exitCode === 0) console.log(`Proven ${name}`);
    } finally {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
    }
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
} else await prove(name);
