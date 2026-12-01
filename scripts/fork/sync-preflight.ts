import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, extname, join, matchesGlob, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import ts from "typescript-5";
import { parseDocument } from "yaml";
import invariants from "../../notes/fork-invariants.json";

const upstream = "https://github.com/UsefulSoftwareCo/executor.git";
const excludedPath = "packages/apps/protocols/*.json";
const excludedPathspec = `:(exclude,glob)${excludedPath}`;
const playwrightPin = "1.64.1";
const bunPin = "1.4.4";
const workflow = ".github/workflows/fork-ci.yml";
const usage = `Usage:
  bun run fork:sync-preflight [--ref <ref> | --theirs <sha>] [--out <dir>]
  bun run fork:sync-preflight --apply-comment-only`;

function gitBytes(args: string[], accepted = [0], cwd?: string) {
  const result = spawnSync("git", args, {
    cwd,
    env: { ...process.env, LC_ALL: "C" },
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status === null || !accepted.includes(result.status)) {
    throw new Error(
      `git ${args.join(" ")} failed: ${result.stderr.toString("utf8").trim() || result.stdout.toString("utf8").trim()}`,
    );
  }
  return { status: result.status, output: result.stdout };
}

function git(args: string[], accepted?: number[], cwd?: string) {
  const { status, output } = gitBytes(args, accepted, cwd);
  return { status, output: output.toString("utf8") };
}

function conflictText(bytes: Buffer) {
  const text = bytes.toString("utf8");
  return !text.includes("\0") && bytes.equals(Buffer.from(text)) ? text : undefined;
}

const nulList = (output: string) => output.split("\0").filter(Boolean);
const commit = (rev: string) =>
  git(["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`]).output.trim();
const blob = (tree: string, path: string) => git(["cat-file", "blob", `${tree}:${path}`]).output;

function checkRemotes() {
  const names = git(["remote"]).output.trimEnd().split("\n");
  const githubRepo =
    /^(?:(?:https?|ssh|git):\/\/(?:[^/\s]+@)?github\.com(?::\d+)?\/|(?:[^:/\s]+@)?github\.com:\/?)([^/]+)\/executor(?:\.git)?\/?$/iu;
  for (const name of names.filter(Boolean)) {
    const options = ["remote", "get-url", "--all"];
    const urls = [
      ...git([...options, "--", name])
        .output.trimEnd()
        .split("\n"),
      ...git([...options, "--push", "--", name])
        .output.trimEnd()
        .split("\n"),
    ];
    const owners = urls.map((url) => githubRepo.exec(url)?.[1]?.toLowerCase());
    if (name === "upstream" || owners.includes("usefulsoftwareco")) {
      throw new Error(`Remote '${name}' is forbidden. Fetch upstream by URL only.`);
    }
    if (name === "origin" && owners.some((owner) => owner !== "shuv1337")) {
      throw new Error(
        "Every origin fetch and push URL must point to github.com/shuv1337/executor.",
      );
    }
  }
  if (!names.includes("origin")) {
    throw new Error("The origin remote must point to github.com/shuv1337/executor.");
  }
}

const sourceParser = (path: string) => {
  const extension = extname(path);
  if (/^\.(?:[cm]?[jt]s|[jt]sx)$/u.test(extension)) return "script";
  if (/^\.ya?ml$/u.test(extension)) return "yaml";
  return undefined;
};

type SourceParser = NonNullable<ReturnType<typeof sourceParser>>;

// Preserve compiler, linter, bundler and coverage annotations even when the
// parsed program would compare equal with its comments removed.
const directive =
  /^(?:[@#]|(?:eslint|oxlint|biome|prettier|istanbul|c8|v8|vite|webpack|rollup|deno-lint|yaml-language-server|sourceMappingURL|sourceURL)\b)/iu;

function substantive(lines: string[], parser: SourceParser, inBlock: boolean) {
  const code: string[] = [];
  for (const line of lines) {
    const text = line.trim();
    if (parser === "script" && (inBlock || text.startsWith("/*"))) {
      const body = inBlock ? text : text.slice(2);
      const closing = body.indexOf("*/");
      inBlock = closing === -1;
      // A comment ending before code is not a full-line comment.
      if (
        (!inBlock && body.slice(closing + 2).trim()) ||
        directive.test(body.replace(/^\s*\**\s*/u, ""))
      )
        code.push(line);
      continue;
    }
    if (!text) continue;
    const prefix = parser === "script" ? "//" : "#";
    if (
      !text.startsWith(prefix) ||
      text.startsWith("///") ||
      text.startsWith("#!") ||
      directive.test(text.slice(prefix.length).trimStart())
    )
      code.push(line);
  }
  return { code: code.join(""), inBlock };
}

function conflictHunks(text: string, path: string, width: number, withBase = false) {
  const lines = text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const marker = new RegExp(
    `^(?:(<{${width}}|\\|{${width}}|>{${width}})(?: .*)?|={${width}})\\r?\\n?$`,
    "u",
  );
  const hunks: {
    start: number;
    end: number;
    ours: string;
    theirs: string;
    commentOnly: boolean;
  }[] = [];
  const parser = sourceParser(path);
  let inBlock = false;
  let ambiguousBlock = false;
  let cursor = 0;
  let start = -1;
  let base = -1;
  let separator = -1;
  for (const [index, line] of lines.entries()) {
    if (!marker.test(line)) continue;
    if (!withBase && line.startsWith("|")) {
      // A bare run of pipes is source in merge style. A labeled base marker
      // means the merge used a different style from the current configuration.
      if (line[width] === " ") return { lines, hunks: [], malformed: true };
      continue;
    }
    if (line.startsWith("<") && start === -1) {
      if (parser) inBlock = substantive(lines.slice(cursor, index), parser, inBlock).inBlock;
      start = index;
    } else if (line.startsWith("|") && start !== -1 && base === -1 && separator === -1) {
      base = index;
    } else if (
      line.startsWith("=") &&
      start !== -1 &&
      separator === -1 &&
      (!withBase || base !== -1)
    ) {
      separator = index;
    } else if (line.startsWith(">") && separator !== -1) {
      const ours = lines.slice(start + 1, base === -1 ? separator : base);
      const theirs = lines.slice(separator + 1, index);
      const left = parser && substantive(ours, parser, inBlock);
      const right = parser && substantive(theirs, parser, inBlock);
      hunks.push({
        start,
        end: index + 1,
        ours: ours.join(""),
        theirs: theirs.join(""),
        commentOnly: Boolean(
          left && right && left.inBlock === right.inBlock && left.code === right.code,
        ),
      });
      if (left && right) {
        ambiguousBlock ||= left.inBlock !== right.inBlock;
        inBlock = left.inBlock;
      }
      cursor = index + 1;
      start = base = separator = -1;
    } else {
      // Marker-like source or a partially hand-edited conflict. Leave it alone.
      return { lines, hunks: [], malformed: true };
    }
  }
  const parsed = { lines, hunks, malformed: start !== -1 };
  if (parser && hunks.some((hunk) => hunk.commentOnly)) {
    const ours = replaceHunks(parsed, (hunk) => hunk.ours);
    const theirs = replaceHunks(parsed, (hunk) => hunk.theirs);
    const oursWithTheirComments = replaceHunks(parsed, (hunk) =>
      hunk.commentOnly ? hunk.theirs : hunk.ours,
    );
    const theirsWithOurComments = replaceHunks(parsed, (hunk) =>
      hunk.commentOnly ? hunk.ours : hunk.theirs,
    );
    // Other conflicts can change whether a candidate hunk is inside a literal.
    // Check both contexts, including the source produced by taking our comments.
    if (
      parsed.malformed ||
      ambiguousBlock ||
      !sameParsedContent(path, ours, oursWithTheirComments, parser) ||
      !sameParsedContent(path, theirs, theirsWithOurComments, parser)
    ) {
      for (const hunk of hunks) hunk.commentOnly = false;
    }
  }
  return parsed;
}

type ParsedConflict = ReturnType<typeof conflictHunks>;

function replaceHunks(
  { lines, hunks }: ParsedConflict,
  replacement: (hunk: ParsedConflict["hunks"][number]) => string,
) {
  const parts: string[] = [];
  let cursor = 0;
  for (const hunk of hunks) {
    parts.push(lines.slice(cursor, hunk.start).join(""), replacement(hunk));
    cursor = hunk.end;
  }
  return parts.join("") + lines.slice(cursor).join("");
}

function sameParsedContent(path: string, ours: string, alternative: string, parser: SourceParser) {
  if (parser === "script") {
    const printer = ts.createPrinter({ removeComments: true });
    const printed = (text: string) => {
      const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
      // TypeScript exposes syntax diagnostics on SourceFile at runtime, but does not type them.
      if (
        "parseDiagnostics" in source &&
        Array.isArray(source.parseDiagnostics) &&
        !source.parseDiagnostics.length
      )
        return printer.printFile(source);
      return undefined;
    };
    const original = printed(ours);
    return original !== undefined && original === printed(alternative);
  }
  const left = parseDocument(ours);
  const right = parseDocument(alternative);
  if (left.errors.length || right.errors.length) return false;
  try {
    return isDeepStrictEqual(left.toJS(), right.toJS());
  } catch {
    // For example, YAML with an unresolved alias cannot be compared safely.
    return false;
  }
}

function markerWidths(paths: string[], tree?: string) {
  if (!paths.length) return new Map<string, number>();
  const { output } = git([
    "check-attr",
    "-z",
    ...(tree ? [`--source=${tree}`] : []),
    "conflict-marker-size",
    "--",
    ...paths,
  ]);
  const fields = nulList(output);
  const widths = new Map<string, number>();
  for (let index = 0; index < fields.length; index += 3) {
    const width = Number(fields[index + 2]);
    widths.set(fields[index]!, Number.isInteger(width) && width > 0 ? width : 7);
  }
  return widths;
}

function applyCommentOnly() {
  const merge = git(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], [0, 1]);
  if (merge.status !== 0)
    throw new Error("--apply-comment-only requires an in-progress git merge.");
  const paths = nulList(
    git(["diff", "--name-only", "--diff-filter=U", "-z", "--", excludedPathspec]).output,
  ).filter(sourceParser);
  const style = git(["config", "--get", "merge.conflictStyle"], [0, 1]).output.trim();
  const withBase = style === "diff3" || style === "zdiff3";
  const widths = markerWidths(paths);
  let resolved = 0;
  let staged = 0;
  for (const path of paths) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    const original = conflictText(readFileSync(path));
    if (original === undefined) continue;
    const width = widths.get(path)!;
    const parsed = conflictHunks(original, path, width, withBase);
    if (parsed.malformed) continue;
    const count = parsed.hunks.filter((hunk) => hunk.commentOnly).length;
    if (!count) continue;
    const updated = replaceHunks(parsed, (hunk) =>
      hunk.commentOnly ? hunk.ours : parsed.lines.slice(hunk.start, hunk.end).join(""),
    );
    writeFileSync(path, updated);
    const remaining = conflictHunks(updated, path, width, withBase);
    const clean = !remaining.malformed && remaining.hunks.length === 0;
    if (clean) {
      git(["--literal-pathspecs", "add", "--", path]);
      staged++;
    }
    resolved += count;
    console.log(`${path}: resolved ${count} comment-only hunk(s)${clean ? "; staged" : ""}`);
  }
  console.log(`Resolved ${resolved} comment-only hunk(s); staged ${staged} file(s).`);
}

// PR #92. These are already-issued fork keys, even though the upstream base
// itself has the old numbering. Extend this mapping only with an approved sync.
const cloudRenumbering = new Map([
  ["14_v1_import_into_integrations", "15_v1_import_into_integrations"],
  ["15_v1_legacy_urls", "16_v1_legacy_urls"],
  ["16_v1_captured_api_keys", "17_v1_captured_api_keys"],
]);

function migrationKeys(tree: string, path: string, journal: string) {
  const source = ts.createSourceFile(path, blob(tree, path), ts.ScriptTarget.Latest, true);
  let keys: string[] | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === "migrateProductSteps") {
      const [name, steps] = node.arguments;
      if (
        name &&
        ts.isStringLiteral(name) &&
        name.text === journal &&
        steps &&
        ts.isObjectLiteralExpression(steps)
      ) {
        keys = steps.properties.map((property) => {
          if (
            !property.name ||
            !ts.isStringLiteral(property.name) ||
            !/^[1-9]\d*_\w+$/u.test(property.name.text)
          ) {
            throw new Error(`Unrecognized step in ${tree}:${path} (${journal}).`);
          }
          return property.name.text;
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!keys?.length) throw new Error(`Could not read ${journal} in ${tree}:${path}.`);
  return keys;
}

const stepId = (key: string) => key.split("_", 1)[0]!;

function migrations(base: string, ours: string, theirs: string) {
  return (["cloud", "server"] as const).map((product) => {
    const path = `apps/hosted/${product}/src/implementation/migrations.ts`;
    const journal = product === "cloud" ? "private_cloud_migrations" : "private_hosted_migrations";
    const keys = {
      base: migrationKeys(base, path, journal),
      ours: migrationKeys(ours, path, journal),
      theirs: migrationKeys(theirs, path, journal),
    };
    const blockers: string[] = [];
    const notes: string[] = [];
    for (const [side, steps] of Object.entries(keys)) {
      const seen = new Set<string>();
      for (const key of steps) {
        const id = stepId(key);
        if (seen.has(id)) blockers.push(`${side} reuses ID ${id}: ${key}`);
        seen.add(id);
      }
    }
    const forkKey = (key: string) =>
      product === "cloud" ? (cloudRenumbering.get(key) ?? key) : key;
    const expected = keys.base.map(forkKey);
    if (product === "cloud" && keys.base.includes("14_v1_import_into_integrations")) {
      expected.push("14_v1_import_failed_keeps_id");
    }
    for (const key of expected) {
      if (!keys.ours.includes(key)) blockers.push(`Fork step ${key} is missing or renamed.`);
    }
    const added = keys.theirs.filter((key) => !keys.base.includes(key));
    const removed = keys.base.filter((key) => !keys.theirs.includes(key));
    for (const key of removed)
      blockers.push(`Upstream removed or renamed ${key}; verify the deployed journal.`);
    for (const key of keys.theirs) {
      const issued = keys.ours.find((step) => stepId(step) === stepId(key));
      const mapped = forkKey(key);
      if (mapped !== key && keys.ours.includes(mapped)) {
        notes.push(`Keep the documented fork mapping ${key} → ${mapped}.`);
      } else if (issued && issued !== key) {
        blockers.push(`Upstream ${key} would reuse the fork ID for ${issued}.`);
      }
    }
    return {
      path,
      journal,
      keys,
      added,
      removed,
      blockers,
      notes,
      highestForkId: Math.max(...keys.ours.map((key) => Number(stepId(key)))),
    };
  });
}

const envPaths = [
  "apps/hosted/self-host/native/main.go",
  "apps/hosted/self-host/Dockerfile",
  "apps/hosted/self-host/compose*.yaml",
  "apps/hosted/self-host/src/contracts/config.ts",
];

function envSources(tree: string) {
  return nulList(
    git(["ls-tree", "-rz", "--name-only", tree, "--", "apps/hosted/self-host/"]).output,
  )
    .filter((path) => envPaths.some((pattern) => matchesGlob(path, pattern)))
    .map((path) => ({ path, text: blob(tree, path) }));
}

function newEnvironment(base: string, theirs: string) {
  const envName = /\bEXECUTOR_[A-Z][A-Z0-9_]*\b/gu;
  const existing = new Map(
    envSources(base).map(({ path, text }) => [path, new Set(text.match(envName) ?? [])]),
  );
  const sources = envSources(theirs);
  const added = [
    ...new Set(
      sources.flatMap(({ path, text }) =>
        (text.match(envName) ?? []).filter((name) => !existing.get(path)?.has(name)),
      ),
    ),
  ].sort();
  return added.map((name) => {
    const uses = new RegExp(`\\b${name}\\b`, "u");
    const files = sources.filter(
      ({ path, text }) => !existing.get(path)?.has(name) && uses.test(text),
    );
    const text = files.map((file) => file.text).join("\n");
    const alias = new RegExp(`\\bconst (\\w+)\\s*=\\s*"${name}"`, "u").exec(text)?.[1];
    const lookup = `(?:values\\["${name}"\\]${alias ? `|values\\[${alias}\\]` : ""})`;
    let note = "Requirement unclear; review the listed source.";
    if (new RegExp(`\\$\\{${name}:?\\?`, "u").test(text)) note = "Required by Compose.";
    else if (name.startsWith("EXECUTOR_TEST_")) note = "Test-only setting; review before using.";
    else if (new RegExp(`${lookup}\\s*==\\s*"true"`, "u").test(text))
      note = 'Opt-in; enabled by "true".';
    else if (new RegExp(`${lookup}\\s*;[^\\n]*!=\\s*""|\\$\\{${name}:?-`, "u").test(text))
      note = "Opt-in or optional; has an unset/default path.";
    return {
      name,
      paths: files.map((file) => file.path),
      alreadyReferenced: [...existing.values()].some((names) => names.has(name)),
      note,
    };
  });
}

function packageChecks(
  base: string,
  ours: string,
  theirs: string,
  tree: string,
  conflicts: string[],
) {
  const playwright = (ref: string): string =>
    JSON.parse(blob(ref, "package.json")).devDependencies.playwright;
  const bun = (ref: string): string[] => {
    if (!git(["ls-tree", ref, "--", workflow]).output) return [];
    return Array.from(
      blob(ref, workflow).matchAll(/^[ \t]*bun-version:[ \t]*['"]?([^'"\s#]+)['"]?/gmu),
      (match) => match[1]!,
    );
  };
  const version = (ref: string): string =>
    JSON.parse(blob(ref, "packages/apps/package.json")).version;
  const pins = {
    playwright: {
      required: playwrightPin,
      base: playwright(base),
      ours: playwright(ours),
      theirs: playwright(theirs),
      merged: conflicts.includes("package.json") ? null : playwright(tree),
    },
    bun: {
      required: bunPin,
      ours: bun(ours),
      merged: conflicts.includes(workflow) ? null : bun(tree),
    },
  };
  const apps = { base: version(base), ours: version(ours), theirs: version(theirs) };
  // Fork publication adds a private suffix; a suffix alone is not an upstream bump.
  const sdkPublishNeeded = apps.ours.replace(/\.shuv\.\d+$/u, "") !== apps.theirs;
  const patches = nulList(
    git([
      "diff",
      "--name-status",
      "--no-renames",
      "-z",
      base,
      theirs,
      "--",
      "patches/",
      excludedPathspec,
    ]).output,
  );
  const upstreamPatches = patches
    .filter((_, index) => index % 2 === 0)
    .map((status, index) => ({ status, path: patches[index * 2 + 1]! }));
  return {
    pins,
    apps,
    sdkPublishNeeded,
    upstreamPatches,
    environment: newEnvironment(base, theirs),
  };
}

function writePatch(out: string, scratch: string, path: string, parsed: ParsedConflict) {
  const before = join(scratch, "a", path);
  const after = join(scratch, "b", path);
  mkdirSync(dirname(before), { recursive: true });
  mkdirSync(dirname(after), { recursive: true });
  writeFileSync(
    before,
    replaceHunks(parsed, (hunk) => hunk.ours),
  );
  writeFileSync(
    after,
    replaceHunks(parsed, (hunk) => (hunk.commentOnly ? hunk.ours : hunk.theirs)),
  );
  const diff = git(
    [
      "diff",
      "--no-index",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-prefix",
      "--",
      `a/${path}`,
      `b/${path}`,
    ],
    [1],
    scratch,
  );
  const patch = `patches/${path}.patch`;
  mkdirSync(dirname(join(out, patch)), { recursive: true });
  writeFileSync(join(out, patch), diff.output);
  return patch;
}

function dryRun(ref: string, theirsArg: string | undefined, out: string) {
  const ours = commit("refs/remotes/origin/v2");
  if (!theirsArg) {
    git(["check-ref-format", "--allow-onelevel", ref]);
    git(["fetch", "--no-tags", upstream, ref]);
  }
  const theirs = commit(theirsArg ?? "FETCH_HEAD");
  const base = git(["merge-base", ours, theirs]).output.trim();
  const [ahead, behind] = git(["rev-list", "--left-right", "--count", `${ours}...${theirs}`])
    .output.trim()
    .split(/\s+/u)
    .map(Number);
  const merge = git(
    [
      "-c",
      "merge.conflictStyle=merge",
      "merge-tree",
      "--write-tree",
      "--name-only",
      "-z",
      ours,
      theirs,
    ],
    [0, 1],
  );
  // With -z, an empty field ends the conflict list; messages follow it.
  const [tree, ...fields] = merge.output.split("\0");
  const conflicts = fields.slice(0, fields.indexOf("")).sort();
  // Keep the names in the report, but never read or classify these files.
  const protocolConflicts = conflicts.filter((path) => matchesGlob(path, excludedPath));
  const inspectable = conflicts.filter((path) => !protocolConflicts.includes(path));
  const widths = markerWidths(inspectable, ours);
  const migrationChecks = migrations(base, ours, theirs);
  const toolchain = packageChecks(base, ours, theirs, tree!, conflicts);
  const scratch = mkdtempSync(join(tmpdir(), "executor-sync-preflight-"));
  const files = [];
  try {
    for (const path of inspectable) {
      const entry = git(["ls-tree", tree!, "--", `:(literal)${path}`]).output;
      const text = /^100[67]\d\d blob /u.test(entry)
        ? conflictText(gitBytes(["cat-file", "blob", `${tree}:${path}`]).output)
        : undefined;
      const parsed = text === undefined ? undefined : conflictHunks(text, path, widths.get(path)!);
      const count = parsed?.hunks.length ?? 0;
      const commentOnly = parsed?.hunks.filter((hunk) => hunk.commentOnly).length ?? 0;
      const tags = invariants.filter((invariant) =>
        invariant.paths.some((glob) => matchesGlob(path, glob)),
      );
      files.push({
        path,
        hunks: count,
        commentOnly,
        substantive: count - commentOnly,
        security: tags.some((tag) => tag.security),
        invariants: tags.map((tag) => tag.id),
        structural: !count || Boolean(parsed?.malformed),
        patch:
          parsed && !parsed.malformed && count > commentOnly
            ? writePatch(out, scratch, path, parsed)
            : null,
      });
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const totals = {
    files: conflicts.length,
    hunks: files.reduce((total, file) => total + file.hunks, 0),
    commentOnly: files.reduce((total, file) => total + file.commentOnly, 0),
    substantive: files.reduce((total, file) => total + file.substantive, 0),
    securityFiles: files.filter((file) => file.security).length + protocolConflicts.length,
    structuralFiles: files.filter((file) => file.structural).length + protocolConflicts.length,
  };
  const manualDecisions =
    totals.substantive +
    files.filter((file) => file.structural && !file.substantive).length +
    protocolConflicts.length;
  const tier = manualDecisions < 40 && !totals.securityFiles ? "light" : "heavy";
  const ids = new Set(files.flatMap((file) => file.invariants));
  const specTitles = [
    ...new Set(invariants.filter((tag) => ids.has(tag.id)).flatMap((tag) => tag.specTitles)),
  ].sort();
  const blockers = migrationChecks.flatMap((check) =>
    check.blockers.map((message) => `${check.journal}: ${message}`),
  );
  const { pins, apps, sdkPublishNeeded, upstreamPatches, environment } = toolchain;
  if (pins.playwright.ours !== playwrightPin || pins.playwright.merged !== playwrightPin)
    blockers.push(`Keep Playwright pinned to ${playwrightPin}.`);
  if (
    !pins.bun.ours.length ||
    !pins.bun.merged?.length ||
    [...pins.bun.ours, ...pins.bun.merged].some((version) => version !== bunPin)
  )
    blockers.push(`Keep every fork CI Bun pin at ${bunPin}.`);
  const report = {
    tier,
    base,
    ours,
    theirs,
    ahead,
    behind,
    totals,
    manualDecisions,
    files,
    protocolConflicts,
    specTitles,
    migrations: migrationChecks,
    toolchain,
    blockers,
  };
  const bullets = (items: string[]) =>
    items.length ? items.map((item) => `- ${item}`) : ["- None"];
  const summary = [
    "# Executor upstream sync preflight",
    "",
    `**${tier}** — ${totals.files} conflicted files / ${totals.hunks} hunks / ${totals.commentOnly} comment-only / ${totals.substantive} substantive.`,
    `Structural conflicts: ${totals.structuralFiles}; security-tagged paths: ${totals.securityFiles}; manual decisions: at least ${manualDecisions}.`,
    "",
    `- Base: \`${base}\``,
    `- Ours (origin/v2): \`${ours}\` (${ahead} ahead, ${behind} behind)`,
    `- Theirs: \`${theirs}\``,
    `- Playwright: fork ${pins.playwright.ours}, upstream ${pins.playwright.theirs}, merged ${pins.playwright.merged ?? "conflicted"} (required ${playwrightPin}).`,
    `- Bun in fork CI: ${pins.bun.merged?.join(", ") || "missing or conflicted"} (required ${bunPin}).`,
    `- apps SDK: ${apps.ours} → upstream ${apps.theirs}. **SDK publish needed: ${sdkPublishNeeded ? "yes" : "no"}.**`,
    "",
    "## Blockers",
    ...bullets(blockers),
    "",
    "## Migration journals",
    ...migrationChecks.flatMap(({ journal, keys, added, removed, highestForkId, notes }) => [
      `- \`${journal}\`: ${keys.base.length} base / ${keys.ours.length} fork / ${keys.theirs.length} upstream steps; highest fork ID ${highestForkId}.`,
      `  - Upstream added: ${added.join(", ") || "none"}; removed: ${removed.join(", ") || "none"}.`,
      ...notes.map((note) => `  - ${note}`),
    ]),
    "",
    "## Upstream patch changes",
    ...bullets(upstreamPatches.map(({ status, path }) => `${status} \`${path}\``)),
    "Patch validation is deferred. Run `bun run patches:check` after installing dependencies in the resolved merge.",
    "",
    "## New upstream environment names",
    ...bullets(
      environment.map(
        ({ name, paths, note, alreadyReferenced }) =>
          `\`${name}\` — ${note} (${paths.join(", ")}${alreadyReferenced ? "; already named elsewhere in base" : ""})`,
      ),
    ),
  ].join("\n");
  const markdown = [
    summary,
    "",
    "## Scenarios selected by conflicted paths",
    ...bullets(specTitles),
    "",
    "## Conflicted paths",
    ...bullets(
      files
        .map(
          (file) =>
            `\`${file.path}\` — ${file.hunks} hunk(s), ${file.commentOnly} comment-only${file.structural ? "; inspect structural conflict" : ""}${file.security ? "; security" : ""}${file.invariants.length ? `; ${file.invariants.join(", ")}` : ""}${file.patch ? `; [patch](<${file.patch}>)` : ""}`,
        )
        .concat(
          protocolConflicts.map(
            (path) =>
              `\`${path}\` — generated protocol conflict; inspect via \`bun run apps:protocols\`.`,
          ),
        ),
    ),
    "",
  ].join("\n");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(out, "report.md"), markdown);
  console.log(`${summary}\n\nFull report: ${join(out, "report.md")}`);
  if (blockers.length) process.exitCode = 1;
}

try {
  const { values } = parseArgs({
    options: {
      ref: { type: "string" },
      theirs: { type: "string" },
      out: { type: "string" },
      "apply-comment-only": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(usage);
  } else {
    const { ref, theirs, out, "apply-comment-only": apply } = values;
    if (
      (apply && (ref !== undefined || theirs !== undefined || out !== undefined)) ||
      (ref !== undefined && (theirs !== undefined || ref.startsWith("-"))) ||
      (theirs !== undefined && !/^[a-f0-9]{4,64}$/iu.test(theirs)) ||
      out === ""
    )
      throw new Error(usage);
    const output = resolve(
      out ??
        join(
          homedir(),
          ".cache",
          "agent-ws",
          "upstream-sync-plans",
          `executor-${new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", dateStyle: "short" }).format(new Date()).replaceAll("-", "")}`,
        ),
    );
    process.chdir(git(["rev-parse", "--show-toplevel"]).output.trimEnd());
    checkRemotes();
    if (apply) applyCommentOnly();
    else dryRun(ref ?? "refs/heads/v2", theirs, output);
  }
} catch (error) {
  console.error(`sync-preflight: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
