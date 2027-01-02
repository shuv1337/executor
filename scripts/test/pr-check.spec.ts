import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "@effect/vitest";
import { DateTime, Effect } from "effect";
import { parseRequested } from "../../e2e/ci-block.ts";
import {
  checkNamed,
  compareFileLimit,
  directiveProblem,
  validateRequest,
} from "../../e2e/ci-selection.ts";
import { broadChanges } from "../../e2e/narrowing.ts";
import { resolveTrunk } from "../../e2e/preflight.ts";
import { scenarios } from "../../e2e/test-plan.ts";
import {
  allPathsIgnored,
  appsCommands,
  forkCiPathsIgnore,
  recentForkCiFilter,
} from "../pr-check.ts";

const block = (text: string) => ["```e2e", text, "```"].join("\n");
const root = resolve(import.meta.dirname, "../..");

const fixture = (onTestFinished: (cleanup: () => void) => void, forkCi = "name: fork-ci\n") => {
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
  write(".github/workflows/fork-ci.yml", forkCi);
  mkdirSync(join(cwd, "e2e/tests"), { recursive: true });
  symlinkSync(join(root, "e2e/check-description.ts"), join(cwd, "e2e/check-description.ts"));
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
  "pr view "*) echo "$*" > "$HOME/pr-query"
    [ -f "$HOME/pr" ] && exec cat "$HOME/pr"
    echo "no pull requests found" >&2; exit 1 ;;
  "run list "*)
    echo "$*" > "$HOME/run-query"
    exec cat "$HOME/runs" ;;
  "stack view --json") exit 2 ;;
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
  return { cwd, write, git, commit, run };
};

const request = (body: string, above: string[] = []) => ({
  parsed: parseRequested(body),
  body,
  above,
});

for (const [body, reason] of [
  ["Missing selection", "no e2e block"],
  [block(""), "block is empty"],
  [block("none") + "\n" + block("none"), "more than one e2e block"],
  [block("all"), "without a reason"],
  [block("all product change"), "Write all:"],
  [block("skip"), "Only a lower layer"],
] as const)
  it.effect(`rejects an invalid fork description: ${reason}`, () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(validateRequest(request(body), true, ""));
      expect(failure.message).toContain(reason);
    }),
  );

it.effect("accepts skip with an open layer above", () =>
  Effect.gen(function* () {
    expect(yield* validateRequest(request(block("skip"), ["3"]), true, "")).toBe("skip");
  }),
);

it.effect("a scheduled scenario without a CI job still fails on the fork", () =>
  Effect.gen(function* () {
    const uncovered = { ...scenarios.cloudCompilerDeadline, title: "Unmatched Cloud fixture" };
    const failure = yield* Effect.flip(
      validateRequest(request(block("none")), true, "", { uncovered }),
    );
    expect(failure.message).toContain("scenarios.uncovered (cloud-compiler.spec.ts) on cloud");
    expect(failure.message).toContain("no CI job runs it");
  }),
);

it.effect("checks scenario selectors against selectable jobs and separate suites", () =>
  Effect.gen(function* () {
    const suites = new Map([
      [
        "ci-selection.spec.ts",
        {
          config: "e2e/ci-selection.config.ts",
          commands: [],
          workflows: [],
          everyPullRequest: false,
        },
      ],
    ]);
    const check = (token: string, fork?: { compared: string[] | undefined }) =>
      checkNamed([token], token, suites, new Set(), "", fork);
    expect(yield* check("e2e/tests/groups.spec.ts")).toEqual(["groups.spec.ts"]);
    expect((yield* Effect.flip(check("missing.spec.ts"))).message).toContain(
      "no spec file has this name",
    );
    const upstream = yield* Effect.flip(check("ci-selection.spec.ts"));
    expect(upstream.message).toContain("naming them here tests nothing");
    expect(upstream.message).toContain("or write none.");
    const docs = yield* Effect.flip(check("ci-selection.spec.ts", { compared: ["README.md"] }));
    expect(docs.message).toContain("or write none.");
    for (const compared of [
      ["product.ts"],
      ["product.ts", "bun.lock"],
      undefined,
      Array.from({ length: compareFileLimit }, (_, i) => `scripts/check-${i}.ts`),
    ]) {
      const failure = yield* Effect.flip(check("ci-selection.spec.ts", { compared }));
      expect(failure.message).toContain("Name the spec files");
      expect(failure.message).not.toMatch(/\bnone\b|all:/);
    }
  }),
);

for (const path of [
  "journeys/README.md",
  "apps/docs/content/run/cli.mdx",
  "e2e/README.md",
  "notes/design.txt",
  ".agents/skills/example/data.json",
])
  it(`allows none for ${path} independently of suite narrowing`, () => {
    expect(directiveProblem("none", [path])).toBeUndefined();
    expect(directiveProblem("all: docs", [path])).toContain("only for harness");
  });

for (const path of [
  "bunfig.toml",
  "package.json",
  "packages/example/package.json",
  "bun.lock",
  "apps/example/bun.lock",
  "patches/example.patch",
  "policy/rules.ts",
  ".oxlintrc.jsonc",
  ".oxfmtrc.json",
  "tsconfig.base.json",
  "vitest.hosted.config.ts",
  "e2e/ci-selection.ts",
  "scripts/check.ts",
  "ci/check.ts",
  "lab/run.ts",
  ".github/workflows/checks.yml",
  ".github/actions/setup/action.yml",
])
  it(`allows all for ${path}`, () => {
    expect(directiveProblem("all: tooling", [path, "README.md"])).toBeUndefined();
    expect(directiveProblem("none", [path])).toContain("only for documentation");
  });

it("requires selectors for product changes unless GitHub truncated the comparison", () => {
  expect(broadChanges(["journeys/README.md"])).toEqual(["journeys/README.md"]);
  expect(directiveProblem("none", ["product.ts"])).toContain("only for documentation");
  expect(directiveProblem("all: product", ["product.ts", "bun.lock"])).toContain(
    "only for harness",
  );
  const large = Array.from({ length: compareFileLimit }, (_, i) => `product-${i}.ts`);
  expect(directiveProblem("all: large change", large)).toBeUndefined();
  expect(directiveProblem("none", large)).toContain("only for documentation");
});

it.effect("trunk detection distinguishes missing refs from unrelated history", () =>
  Effect.gen(function* () {
    const detect = (refs: Record<string, number>, base?: string, fork = true) =>
      resolveTrunk(base, (ref) => Effect.succeed(refs[ref] ?? 128), Effect.succeed(fork));
    expect(yield* detect({}, "v2", false)).toBe("v2");
    expect(yield* detect({}, "main")).toBe("main");
    expect(yield* detect({ "refs/remotes/origin/main": 0, "refs/remotes/origin/v2": 0 })).toBe(
      "main",
    );
    expect(yield* detect({ "refs/heads/v2": 0 }, "lower", false)).toBe("v2");
    expect(yield* detect({ "refs/heads/main": 0 })).toBe("main");
    expect(yield* detect({ "refs/remotes/origin/v2": 1, "refs/heads/v2": 0 })).toBe("main");
    expect(yield* detect({})).toBe("v2");
    expect(yield* detect({}, undefined, false)).toBe("main");
  }),
);

it.effect("the standalone apps checks follow CI", () =>
  Effect.gen(function* () {
    expect(yield* appsCommands).toEqual([
      "bun run lockfile:check",
      "bun run apps:protocols",
      "node scripts/check-apps-pins.ts",
      "bun run apps:build",
      "node scripts/offline.ts node scripts/releases/apps-recorded.ts",
    ]);
  }),
);

it("checks the draft against v2 with unrelated main and only fork-ci.yml", ({ onTestFinished }) => {
  const { cwd, write, commit, run } = fixture(onTestFinished);
  commit("README.md", "Document the change");
  write("body", block("none"));
  write("runs", "[]");
  const log = run("scripts/pr-check.ts", ["--only", "description", "--description", "body"], 0);
  expect(log).toContain("against v2");
  expect(log).toContain("Upstream jobs are unavailable");
  expect(readFileSync(join(cwd, "run-query"), "utf8")).toContain("--created >=");
  expect(log).toContain("WARNING: No fork-ci runs on shuv1337/executor in the last 7 days.");
});

it("requests the last seven days of fork-ci runs across a month boundary", () => {
  expect(recentForkCiFilter(DateTime.makeUnsafe("2026-03-03T15:30:00Z"))).toEqual([
    "--created",
    ">=2026-02-24T15:30:00.000Z",
  ]);
});

for (const [scenario, pr] of [
  ["before opening a PR", undefined],
  ["for a merged PR", { state: "MERGED", baseRefName: "v2" }],
  ["for a stacked PR", { state: "OPEN", baseRefName: "feature-base" }],
] as const)
  it(`accepts recent fork-ci activity ${scenario}`, ({ onTestFinished }) => {
    const { cwd, write, commit, git, run } = fixture(onTestFinished);
    symlinkSync(join(root, "scripts"), join(cwd, "scripts"));
    git("branch", "feature-base");
    write("runs", JSON.stringify([{ headSha: git("rev-parse", "HEAD") }]));
    commit("README.md", "Document the change");
    write("body", block("none"));
    if (pr !== undefined)
      write(
        "pr",
        JSON.stringify({
          number: 3,
          title: "Docs",
          body: block("none"),
          headRefOid: git("rev-parse", "HEAD"),
          ...pr,
        }),
      );
    const log = run("scripts/pr-check.ts", ["--only", "release-notes", "--description", "body"], 0);
    const query = readFileSync(join(cwd, "run-query"), "utf8");
    expect(query).toContain("--created >=");
    expect(query).not.toContain("--commit");
    expect(log).not.toMatch(/WARNING|Unable to query/);
  });

it("does not query fork-ci with upstream workflows", ({ onTestFinished }) => {
  const { cwd, write, commit, run } = fixture(onTestFinished);
  write(".github/workflows/checks.yml", "name: checks\n");
  commit("README.md", "Document the change");
  write(
    "pr",
    JSON.stringify({ number: 7, title: "A change", body: block("none"), baseRefName: "v2" }),
  );
  symlinkSync(join(root, "scripts"), join(cwd, "scripts"));
  const log = run("scripts/pr-check.ts", ["--only", "release-notes"], 0);
  expect(readFileSync(join(cwd, "pr-query"), "utf8").trim()).toBe(
    "pr view --json number,title,body,baseRefName",
  );
  expect(existsSync(join(cwd, "run-query"))).toBe(false);
  expect(log).not.toMatch(/WARNING|Unable to query/);
});

const toolingDescription = ({ cwd, write, commit, run }: ReturnType<typeof fixture>) => {
  mkdirSync(join(cwd, "scripts/releases"), { recursive: true });
  commit("scripts/releases/apps-package.ts", "Update the package check");
  commit("e2e/tests/apps-published.spec.ts", "Cover the package check");
  return (body: string, status: number) => {
    write("body", body);
    return run(
      "scripts/pr-check.ts",
      ["--base", "v2", "--description", "body", "--only", "description"],
      status,
    );
  };
};

it("suggests a valid tooling block when fork CI runs the named suite separately", ({
  onTestFinished,
}) => {
  const check = toolingDescription(fixture(onTestFinished));
  const log = check(block("e2e/tests/apps-published.spec.ts"), 1);
  expect(log).toContain("apps-published.spec.ts runs with e2e/apps-published.config.ts in fork-ci");
  expect(log).not.toContain("write none");
  const suggested = log.match(/^```e2e\nall: [^\n]+\n```$/m)?.[0];
  expect(suggested, log).toBeDefined();
  expect(check(suggested!, 0)).toContain("pass  description");
});

it("rejects none for tooling even when fork CI runs the suite separately", ({ onTestFinished }) => {
  const check = toolingDescription(fixture(onTestFinished));
  expect(check(block("none"), 1)).toContain("only for documentation");
});

it.effect("advises all for tooling and distinguishes fork suites from manual-only ones", () =>
  Effect.gen(function* () {
    const suites = new Map([
      [
        "stopped-product.spec.ts",
        {
          config: "e2e/pglite.config.ts",
          commands: ["bun run e2e:pglite"],
          workflows: ["fork-ci (.github/workflows/fork-ci.yml)"],
          everyPullRequest: true,
          pullRequestWorkflow: "fork-ci (check)",
        },
      ],
      [
        "billing.spec.ts",
        {
          config: "e2e/billing.config.ts",
          commands: ["bun run e2e:billing"],
          workflows: [],
          everyPullRequest: false,
        },
      ],
    ]);
    const fork = { compared: ["scripts/check.ts"] };
    const separate = yield* Effect.flip(
      checkNamed(
        ["stopped-product.spec.ts"],
        "stopped-product.spec.ts",
        suites,
        new Set(),
        "",
        fork,
      ),
    );
    expect(separate.message).toContain(
      "stopped-product.spec.ts runs with e2e/pglite.config.ts in fork-ci (check) on every pull request anyway",
    );
    expect(separate.message).not.toContain("runs only by hand");
    expect(separate.message).toContain("all: changes repository tooling");
    expect(separate.message).toContain(
      "stopped-product.spec.ts runs separately in fork-ci (check) on every pull request",
    );
    const manual = yield* Effect.flip(
      checkNamed(["billing.spec.ts"], "billing.spec.ts", suites, new Set(), "", fork),
    );
    expect(manual.message).toContain(
      "billing.spec.ts runs only by hand, with e2e/billing.config.ts (bun run e2e:billing); no workflow runs it",
    );
    expect(manual.message).toContain("all: changes repository tooling");
    expect(manual.message).toContain("No workflow runs billing.spec.ts: it runs only by hand.");
    expect(manual.message).not.toContain("fork-ci");
    const deployed = yield* Effect.flip(
      checkNamed(["request-timing.spec.ts"], "request-timing.spec.ts", suites, new Set(), "", fork),
    );
    expect(deployed.message).toContain("only the deployed stage runs request-timing.spec.ts");
    expect(deployed.message).not.toContain("No workflow runs");
    expect(deployed.message).not.toContain("runs only by hand");
  }),
);

it("recognizes fork-ci loop suites and still reports manual-only suites", ({ onTestFinished }) => {
  const check = toolingDescription(fixture(onTestFinished));
  const looped = check(block("e2e/tests/stopped-product.spec.ts"), 1);
  expect(looped).toContain(
    "stopped-product.spec.ts runs with e2e/pglite.config.ts in fork-ci (check) on every pull request anyway",
  );
  expect(looped).not.toContain("runs only by hand");
  expect(looped).toContain(
    "stopped-product.spec.ts runs separately in fork-ci (check) on every pull request",
  );
  expect(looped).toContain("all: changes repository tooling");
  const suggested = looped.match(/^```e2e\nall: [^\n]+\n```$/m)?.[0];
  expect(suggested, looped).toBeDefined();
  expect(check(suggested!, 0)).toContain("pass  description");
  const manual = check(block("e2e/tests/billing.spec.ts"), 1);
  expect(manual).toContain(
    "billing.spec.ts runs only by hand, with e2e/billing.config.ts (bun run e2e:billing); no workflow runs it",
  );
  expect(manual).toContain("No workflow runs billing.spec.ts: it runs only by hand.");
  expect(manual).not.toContain("fork-ci (check)");
});

it("does not count filtered fork-ci invocations as whole-suite coverage", ({ onTestFinished }) => {
  const check = toolingDescription(fixture(onTestFinished));
  const uploads = check(block("e2e/tests/apps-next-uploads.spec.ts"), 1);
  expect(uploads).toContain(
    "apps-next-uploads.spec.ts runs only by hand, with e2e/apps-next.config.ts (bun run e2e:apps-next); no workflow runs it",
  );
  expect(uploads).not.toContain("on every pull request");
  const runtime = check(block("e2e/tests/apps-next-runtime.spec.ts"), 1);
  expect(runtime).not.toContain("on every pull request anyway");
  expect(runtime).toContain(
    "apps-next-runtime.spec.ts runs with e2e/apps-next.config.ts in fork-ci (.github/workflows/fork-ci.yml), not in these jobs",
  );
  const published = check(block("e2e/tests/apps-published.spec.ts"), 1);
  expect(published).toContain(
    "apps-published.spec.ts runs with e2e/apps-published.config.ts in fork-ci",
  );
  expect(published).not.toContain("runs only by hand");
});

it("--pr keeps the stacked base when --main supplies the comparison trunk", ({
  onTestFinished,
}) => {
  const { write, commit, git, run } = fixture(onTestFinished);
  commit("product.ts", "Lower layer");
  git("branch", "lower");
  commit("README.md", "Document it");
  write(
    "pr",
    JSON.stringify({
      baseRefName: "lower",
      headRefName: "topic",
      headRefOid: git("rev-parse", "HEAD"),
      body: block("groups.spec.ts"),
    }),
  );
  const log = run("e2e/check-description.ts", ["--pr", "2", "--main", "origin/v2"], 0);
  expect(log).toContain("the base lower at");
  expect(log).toContain("since v2: product.ts");
});

it("checks release notes only above the stacked PR base", ({ onTestFinished }) => {
  const { cwd, write, commit, git, run } = fixture(onTestFinished);
  symlinkSync(join(root, "scripts"), join(cwd, "scripts"));
  commit("product.ts", "Lower layer\n\n  Release-note: malformed");
  git("branch", "lower");
  commit("README.md", "Document it");
  write(
    "pr",
    JSON.stringify({
      number: 2,
      title: "Top",
      state: "OPEN",
      headRefOid: git("rev-parse", "HEAD"),
      baseRefName: "lower",
      body: block("groups.spec.ts"),
    }),
  );
  const log = run("scripts/pr-check.ts", ["--only", "release-notes"], 0);
  expect(log).toContain("pass  release-notes");
  expect(log).toContain("Unable to query fork-ci");
  expect(log).not.toContain("checks have not started");
});

it("warns only for missing fork-ci runs on the published PR head", ({ onTestFinished }) => {
  const { cwd, write, commit, git, run } = fixture(onTestFinished);
  symlinkSync(join(root, "scripts"), join(cwd, "scripts"));
  commit("README.md", "Published change");
  const head = git("rev-parse", "HEAD");
  write(
    "pr",
    JSON.stringify({
      number: 3,
      title: "Docs",
      baseRefName: "v2",
      state: "OPEN",
      headRefOid: head,
      body: block("none"),
    }),
  );
  commit("README.md", "Unpushed change");
  const check = (runs: string) => {
    write("runs", runs);
    return run("scripts/pr-check.ts", ["--only", "release-notes"], 0);
  };

  const missing = check("[]");
  expect(readFileSync(join(cwd, "pr-query"), "utf8")).toContain(",state,headRefOid");
  const query = readFileSync(join(cwd, "run-query"), "utf8");
  expect(query).toContain("--repo shuv1337/executor --workflow fork-ci.yml");
  expect(query).toContain(`--commit ${head}`);
  expect(missing).toContain(`WARNING: fork-ci checks have not started for PR head ${head}`);
  expect(missing).toContain("local targeted checks and breaks");
  expect(missing).toContain("re-enable Actions");
  expect(check(JSON.stringify([{ headSha: git("rev-parse", "HEAD") }]))).toContain(
    `WARNING: fork-ci checks have not started for PR head ${head}`,
  );
  expect(check(JSON.stringify([{ headSha: head }]))).not.toMatch(/WARNING|Unable to query/);
  const invalid = check("invalid JSON");
  expect(invalid).toContain("Unable to query fork-ci");
  expect(invalid).not.toContain("checks have not started");
});

const forkCiWithPathsIgnore = `name: fork-ci
on:
  pull_request:
    branches: [v2]
    paths-ignore:
      - "notes/**"
      - "plans/**"
      - ".agents/**"
      - "README.md"
      - "AGENTS.md"
`;

it("parses fork-ci paths-ignore patterns and matches changed paths", () => {
  const realPatterns = forkCiPathsIgnore(
    readFileSync(join(root, ".github/workflows/fork-ci.yml"), "utf8"),
  );
  expect(realPatterns).toContain("notes/**");
  expect(realPatterns).toContain(".agents/**");
  expect(realPatterns).toContain("README.md");

  expect(forkCiPathsIgnore("name: fork-ci\n")).toEqual([]);
  expect(forkCiPathsIgnore("on:\n  pull_request:\n")).toEqual([]);
  expect(forkCiPathsIgnore("on: [push, pull_request]\n")).toEqual([]);
  expect(forkCiPathsIgnore('on:\n  pull_request:\n    paths-ignore: "README.md"\n')).toEqual([]);
  expect(
    forkCiPathsIgnore(
      'on:\n  pull_request:\n    paths-ignore:\n      - "README.md"\n      - 123\n',
    ),
  ).toEqual([]);
  expect(forkCiPathsIgnore(":::\n\t[\n")).toEqual([]);

  expect(
    allPathsIgnored(
      ["README.md", "notes/foo.md", "notes/nested/.hidden.md", ".agents/skills/x/SKILL.md"],
      realPatterns,
    ),
  ).toBe(true);
  expect(allPathsIgnored([], realPatterns)).toBe(false);
  expect(allPathsIgnored(["README.md"], [])).toBe(false);
  expect(
    allPathsIgnored(["packages/app-templates/executor/skills/executor/SKILL.md"], realPatterns),
  ).toBe(false);
  expect(allPathsIgnored(["README.md", "scripts/pr-check.ts"], realPatterns)).toBe(false);
  expect(allPathsIgnored(["docs/README.md"], realPatterns)).toBe(false);
  expect(allPathsIgnored(["notes-extra/foo.md"], realPatterns)).toBe(false);
  expect(allPathsIgnored(["notes/foo.md"], ["notes/**", "!notes/foo.md"])).toBe(false);
  expect(allPathsIgnored(["notes/bar.md"], ["notes/**", "!notes/foo.md"])).toBe(true);
  expect(allPathsIgnored(["notes/foo.md"], ["notes/**", "!**/foo.md"])).toBe(false);
  expect(allPathsIgnored(["foobar.md"], ["foo**/bar.md"])).toBe(false);
  expect(allPathsIgnored(["foo/bar.md"], ["foo**/bar.md"])).toBe(false);
  expect(allPathsIgnored(["ab"], ["a**b"])).toBe(false);
  for (const unsupported of [
    ["README.m?"],
    ["README.md?"],
    ["README.m+d"],
    ["README.[m]d"],
    ["README.md", "notes/[a-z].md"],
  ])
    expect(allPathsIgnored(["README.md"], unsupported)).toBe(false);
  expect(
    allPathsIgnored(
      Array.from({ length: 300 }, (_, index) => `notes/file-${index}.md`),
      realPatterns,
    ),
  ).toBe(true);
  expect(
    allPathsIgnored(
      Array.from({ length: 301 }, (_, index) => `notes/file-${index}.md`),
      realPatterns,
    ),
  ).toBe(false);
});

it("does not warn for missing fork-ci head runs when all published PR files match paths-ignore", ({
  onTestFinished,
}) => {
  const { cwd, write, commit, git, run } = fixture(onTestFinished, forkCiWithPathsIgnore);
  symlinkSync(join(root, "scripts"), join(cwd, "scripts"));
  const baseSha = git("rev-parse", "v2");
  mkdirSync(join(cwd, "notes"), { recursive: true });
  commit("README.md", "Update readme");
  commit("notes/foo.md", "Add note");
  const head = git("rev-parse", "HEAD");
  write(
    "pr",
    JSON.stringify({
      number: 4,
      title: "Docs only",
      baseRefName: "v2",
      state: "OPEN",
      headRefOid: head,
      body: block("none"),
    }),
  );
  commit("product.ts", "Unpushed code change");

  write("runs", JSON.stringify([{ headSha: baseSha }]));
  const withRecent = run("scripts/pr-check.ts", ["--only", "release-notes"], 0);
  const query = readFileSync(join(cwd, "run-query"), "utf8");
  expect(query).toContain("--created >=");
  expect(query).not.toContain("--commit");
  expect(withRecent).not.toMatch(/WARNING|Unable to query/);

  write("runs", "[]");
  const withoutRecent = run("scripts/pr-check.ts", ["--only", "release-notes"], 0);
  expect(withoutRecent).not.toContain(
    `WARNING: fork-ci checks have not started for PR head ${head}`,
  );
  expect(withoutRecent).toContain(
    "WARNING: No fork-ci runs on shuv1337/executor in the last 7 days.",
  );
});

it("reads fork-ci paths-ignore from the published PR head rather than the working tree", ({
  onTestFinished,
}) => {
  const { cwd, write, commit, git, run } = fixture(onTestFinished);
  symlinkSync(join(root, "scripts"), join(cwd, "scripts"));
  commit("README.md", "Published docs change");
  const head = git("rev-parse", "HEAD");
  write(
    "pr",
    JSON.stringify({
      number: 7,
      title: "Docs without paths-ignore on PR head",
      baseRefName: "v2",
      state: "OPEN",
      headRefOid: head,
      body: block("none"),
    }),
  );
  write(".github/workflows/fork-ci.yml", forkCiWithPathsIgnore);
  write("runs", "[]");

  const log = run("scripts/pr-check.ts", ["--only", "release-notes"], 0);
  const query = readFileSync(join(cwd, "run-query"), "utf8");
  expect(query).toContain(`--commit ${head}`);
  expect(log).toContain(`WARNING: fork-ci checks have not started for PR head ${head}`);
});

for (const [label, files] of [
  ["a product skill file", ["packages/app-templates/executor/skills/executor/SKILL.md"]],
  ["a mix of ignored docs and code", ["README.md", "src/feature.ts"]],
] as const)
  it(`still warns for missing fork-ci head runs when the PR touches ${label}`, ({
    onTestFinished,
  }) => {
    const { cwd, write, commit, git, run } = fixture(onTestFinished, forkCiWithPathsIgnore);
    symlinkSync(join(root, "scripts"), join(cwd, "scripts"));
    for (const file of files) {
      mkdirSync(join(cwd, file, ".."), { recursive: true });
      commit(file, `Touch ${file}`);
    }
    const head = git("rev-parse", "HEAD");
    write(
      "pr",
      JSON.stringify({
        number: 5,
        title: "Non-ignored change",
        baseRefName: "v2",
        state: "OPEN",
        headRefOid: head,
        body: block("all: tests"),
      }),
    );
    write("runs", "[]");

    const log = run("scripts/pr-check.ts", ["--only", "release-notes"], 0);
    const query = readFileSync(join(cwd, "run-query"), "utf8");
    expect(query).toContain(`--commit ${head}`);
    expect(log).toContain(`WARNING: fork-ci checks have not started for PR head ${head}`);
  });

it("preserves missing-head warning when the published PR head commit is not local", ({
  onTestFinished,
}) => {
  const { cwd, write, commit, run } = fixture(onTestFinished, forkCiWithPathsIgnore);
  symlinkSync(join(root, "scripts"), join(cwd, "scripts"));
  commit("README.md", "Local docs change");
  const missingHead = "0123456789abcdef0123456789abcdef01234567";
  write(
    "pr",
    JSON.stringify({
      number: 6,
      title: "Unfetched head",
      baseRefName: "v2",
      state: "OPEN",
      headRefOid: missingHead,
      body: block("none"),
    }),
  );
  write("runs", "[]");

  const log = run("scripts/pr-check.ts", ["--only", "release-notes"], 0);
  const query = readFileSync(join(cwd, "run-query"), "utf8");
  expect(query).toContain(`--commit ${missingHead}`);
  expect(log).toContain(`WARNING: fork-ci checks have not started for PR head ${missingHead}`);
});
