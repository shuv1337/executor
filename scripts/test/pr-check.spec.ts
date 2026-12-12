import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";

const block = (text: string) => ["```e2e", text, "```"].join("\n");
const root = resolve(import.meta.dirname, "../..");

const fixture = (onTestFinished: (cleanup: () => void) => void) => {
  const cwd = mkdtempSync(join(tmpdir(), "executor-preflight-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    PATH: `${cwd}:${process.env.PATH}`,
    HOME: cwd,
    GIT_CONFIG_NOSYSTEM: "1",
    GITHUB_REPOSITORY: "owner/repository",
  };
  const write = (file: string, text: string) =>
    writeFileSync(join(cwd, file), text, { mode: 0o755 });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8", input: "" }).trim();
  git("init", "-q", "-b", "v2");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.com");
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
  write(".github/workflows/fork-ci.yml", "name: fork-ci\n");
  symlinkSync(join(root, "e2e"), join(cwd, "e2e"));
  git("add", ".github", "e2e");
  git("commit", "-qm", "Fork baseline");
  git("branch", "main", git("commit-tree", "HEAD^{tree}", "-m", "Unrelated main"));
  git("remote", "add", "origin", ".");
  git("fetch", "-q", "origin");
  git("switch", "-qc", "topic");
  write(
    "gh",
    `#!/bin/sh
case "$*" in
  "pr view "*) [ -f "$HOME/pr" ] && exec cat "$HOME/pr"
    echo "no pull requests found" >&2; exit 1 ;;
  "stack view --json") exit 2 ;;
  "pr list "*) [ ! -f "$HOME/above" ] || cat "$HOME/above" ;;
  *) exit 3 ;;
esac
`,
  );
  const commit = (file: string, message: string) => {
    write(file, message);
    git("add", file);
    git("commit", "-qm", message);
  };
  const run = (script: string, args: string[], status: number) => {
    const result = spawnSync(process.execPath, [join(root, script), ...args], {
      cwd,
      env,
      encoding: "utf8",
    });
    const log = result.stdout + result.stderr;
    expect(result.status, log).toBe(status);
    return log;
  };
  const check = (body: string, status = 0) => {
    write("body", body);
    return run("scripts/pr-check.ts", ["--only", "description", "--description", "body"], status);
  };
  return { cwd, write, git, commit, run, check };
};

test("a fork checks a draft against v2 without requiring upstream jobs", ({ onTestFinished }) => {
  const { check, commit, run } = fixture(onTestFinished);
  commit("README.md", "Document the change");
  expect(check(block("none"))).toContain("against v2");
  expect(run("e2e/check-description.ts", ["--file", "body"], 0)).toContain(
    "within e2e/narrowing.ts",
  );
  commit("bun.lock", "Change tooling");
  expect(check(block("all: change the toolchain"))).toContain("Upstream jobs are unavailable");
  expect(check(block("e2e/tests/groups.spec.ts"))).toContain("pass  description");
  expect(run("e2e/check-description.ts", ["--file", "body"], 0)).toContain("since v2: bun.lock");
});

for (const [body, reason] of [
  ["Missing selection", "no e2e block"],
  [block(""), "block is empty"],
  [block("none") + "\n" + block("none"), "more than one e2e block"],
  [block("e2e/tests/missing.spec.ts"), "no spec file has this name"],
  [block("ci-selection.spec.ts"), "naming them here tests nothing"],
  [block("all"), "without a reason"],
  [block("all product change"), "Write all:"],
  [block("skip"), "Only a lower stack layer"],
  [block("all: product change"), "only for harness"],
  [block("none"), "only for documentation"],
] as const)
  test(`rejects an invalid fork description: ${reason}`, ({ onTestFinished }) => {
    const { check, commit } = fixture(onTestFinished);
    commit("product.ts", "Change the product");
    expect(check(body, 1)).toContain(reason);
  });

test("a stacked PR compares the combined change with v2 and checks release notes only above its base", ({
  onTestFinished,
}) => {
  const { cwd, write, commit, git, run } = fixture(onTestFinished);
  symlinkSync(join(root, "scripts"), join(cwd, "scripts"));
  commit("product.ts", "Lower layer\n\n  Release-note: malformed");
  git("branch", "lower");
  commit("README.md", "Document it");
  const pr = {
    number: 2,
    title: "Top",
    baseRefName: "lower",
    headRefName: "topic",
    headRefOid: git("rev-parse", "HEAD"),
  };
  write("pr", JSON.stringify({ ...pr, body: block("groups.spec.ts") }));
  expect(run("scripts/pr-check.ts", ["--only", "description"], 0)).toContain("(base lower)");
  expect(run("e2e/check-description.ts", ["--pr", "2"], 0)).toContain("since v2: product.ts");
  expect(run("scripts/pr-check.ts", ["--only", "release-notes"], 0)).toContain(
    "pass  release-notes",
  );
  expect(run("scripts/pr-check.ts", ["--only", "release-notes", "--base", "v2"], 1)).toContain(
    "indented",
  );
  write("pr", JSON.stringify({ ...pr, body: block("skip") }));
  expect(run("scripts/pr-check.ts", ["--only", "description"], 1)).toContain("only a lower layer");
  write("above", "3");
  expect(run("scripts/pr-check.ts", ["--only", "description"], 0)).toContain("pass  description");
});

test("an existing PR targeting v2 selects its base even without remote tracking refs", ({
  onTestFinished,
}) => {
  const { git, run, write } = fixture(onTestFinished);
  git("update-ref", "-d", "refs/remotes/origin/v2");
  write("pr", JSON.stringify({ number: 1, title: "Docs", body: block("none"), baseRefName: "v2" }));
  expect(run("scripts/pr-check.ts", ["--only", "description"], 0)).toContain("against v2");
});

test("a main-based checkout still selects main and the standalone apps checks follow CI", ({
  onTestFinished,
}) => {
  const { cwd, git, write, run } = fixture(onTestFinished);
  git("switch", "-qc", "upstream", "main");
  write("body", block("none"));
  expect(run("e2e/check-description.ts", ["--file", "body"], 0)).toContain("against main");
  write("bun", '#!/bin/sh\necho "bun $*" >> checks\n');
  mkdirSync(join(cwd, "scripts"));
  const record =
    'require("node:fs").appendFileSync("checks", "node " + process.argv.slice(1).join(" ").replace(process.cwd() + "/", "") + "\\n");';
  write("scripts/check-apps-pins.ts", record);
  write("scripts/offline.ts", record);
  run("scripts/pr-check.ts", ["--only", "apps-version", "--description", "body"], 0);
  expect(readFileSync(join(cwd, "checks"), "utf8").trim().split("\n")).toEqual([
    "bun run lockfile:check",
    "bun run apps:protocols",
    "node scripts/check-apps-pins.ts",
    "bun run apps:build",
    "node scripts/offline.ts node scripts/releases/apps-recorded.ts",
  ]);
});
