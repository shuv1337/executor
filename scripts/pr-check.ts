import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Clock, Console, DateTime, Effect, FileSystem, Option, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { parse as parseYaml } from "yaml";
import { checkSteps } from "../ci/src/contracts/checks.ts";
import { forkWorkflows, trunkFor } from "../e2e/preflight.ts";

class PrCheckFailed extends Schema.TaggedError<PrCheckFailed>()("PrCheckFailed", {
  message: Schema.String,
}) {}

const usage =
  "Usage: bun run pr:check [--description <file>] [--base <branch>] [--only static|description|apps-version|release-notes]";

export const notChecked = [
  "the skip check of a layer whose block says skip (that the layer above's CI run was computed on this layer, scripts/ci/worker-baseline.ts above)",
  "site: the site build, its links, and the Cloud Workers' upload and start-up size budgets",
  "apps-package: the packed apps package and its scenarios",
  "tooling, tooling-release and tooling-cloud: the tooling suites and their scenarios",
  "self-host-native, collector-native and collector: native tests and the collector build",
  "every E2E scenario and release lane the selection names (local, self-host, scale, Cloud, Docker, CLI, desktop)",
  "line coverage, and the aggregate check and e2e jobs that judge every job's result",
];

const offline = (what: string, detail: string) =>
  new PrCheckFailed({
    message: `pr:check could not ${what}. It needs the network, and cannot check offline: it fetches the trunk and the base from origin (an HTTPS remote needs git credentials), and reads the pull request, its stack and their descriptions with gh, signed in. ${detail.trim()}`,
  });

const run = (
  command: string,
  args: ReadonlyArray<string>,
  stdoutOnlyOnSuccess = command === "gh" && args.includes("--json"),
) =>
  Effect.gen(function* () {
    const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* processes.spawn(
      ChildProcess.make(command, args, { stdin: "ignore", extendEnv: true }),
    );
    if (stdoutOnlyOnSuccess) {
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          child.stderr.pipe(Stream.decodeText(), Stream.mkString),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      const status = Number(exitCode);
      return { output: status === 0 ? stdout : `${stdout}${stderr}`, exitCode: status };
    }
    const [output, exitCode] = yield* Effect.all(
      [child.all.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
      { concurrency: "unbounded" },
    );
    return { output, exitCode: Number(exitCode) };
  }).pipe(Effect.scoped);

const read = (command: string, args: ReadonlyArray<string>) =>
  run(command, args).pipe(
    Effect.flatMap(({ output, exitCode }) =>
      exitCode === 0
        ? Effect.succeed(output.trim())
        : Effect.fail(
            new PrCheckFailed({
              message: `${command} ${args.join(" ")} exited ${exitCode}: ${output.trim()}`,
            }),
          ),
    ),
  );

const PullRequest = Schema.fromJsonString(
  Schema.Struct({
    number: Schema.Number,
    title: Schema.String,
    body: Schema.String,
    baseRefName: Schema.String,
    state: Schema.optional(Schema.String),
    headRefOid: Schema.optional(Schema.String),
  }),
);

const ForkRuns = Schema.fromJsonString(Schema.Array(Schema.Struct({ headSha: Schema.String })));

const ForkWorkflow = Schema.Struct({
  on: Schema.optional(
    Schema.Struct({
      pull_request: Schema.optional(
        Schema.Struct({
          "paths-ignore": Schema.optional(Schema.Array(Schema.String)),
        }),
      ),
    }),
  ),
});

export const forkCiPathsIgnore = (workflowYaml: string): ReadonlyArray<string> => {
  let document: unknown;
  try {
    document = parseYaml(workflowYaml);
  } catch {
    return [];
  }
  const decoded = Schema.decodeUnknownOption(ForkWorkflow)(document);
  return Option.isSome(decoded) ? (decoded.value.on?.pull_request?.["paths-ignore"] ?? []) : [];
};

// external: GitHub Actions filter patterns treat ?, +, [...], and embedded ** differently from standard globs and only evaluate paths-ignore up to 300 changed files.
const unsupportedWorkflowGlob = /[?+[\]]/u;
const githubPathsIgnoreFileLimit = 300;
const hasEmbeddedGlobstar = (glob: string) =>
  glob.split("/").some((segment) => segment.includes("**") && segment !== "**");

const workflowGlobPattern = (pattern: string) => {
  let regex = "^";
  for (let index = 0; index < pattern.length;) {
    if (pattern.startsWith("**/", index)) {
      regex += "(?:.*/)?";
      index += 3;
    } else if (pattern.startsWith("**", index)) {
      regex += ".*";
      index += 2;
    } else if (pattern[index] === "*") {
      regex += "[^/]*";
      index += 1;
    } else {
      regex += pattern[index]!.replace(/[.+^$()|[\]\\{}?]/u, "\\$&");
      index += 1;
    }
  }
  return new RegExp(`${regex}$`, "u");
};

export const allPathsIgnored = (files: ReadonlyArray<string>, patterns: ReadonlyArray<string>) => {
  if (files.length === 0 || files.length > githubPathsIgnoreFileLimit || patterns.length === 0)
    return false;
  const rules: Array<{ readonly negated: boolean; readonly match: RegExp }> = [];
  for (const pattern of patterns) {
    const negated = pattern.startsWith("!");
    const glob = negated ? pattern.slice(1) : pattern;
    if (unsupportedWorkflowGlob.test(glob) || hasEmbeddedGlobstar(glob)) return false;
    rules.push({ negated, match: workflowGlobPattern(glob) });
  }
  return files.every((file) => {
    let ignored = false;
    for (const rule of rules) {
      if (rule.match.test(file)) ignored = !rule.negated;
    }
    return ignored;
  });
};

const forkCiPathsIgnoredForHead = (baseSha: string | undefined, head: string) =>
  Effect.gen(function* () {
    const workflow = yield* run(
      "git",
      ["cat-file", "-p", `${head}:.github/workflows/fork-ci.yml`],
      true,
    ).pipe(Effect.orElseSucceed(() => ({ output: "", exitCode: 1 })));
    if (workflow.exitCode !== 0) return false;
    const patterns = forkCiPathsIgnore(workflow.output);
    if (patterns.length === 0) return false;
    let resolvedBase = baseSha;
    if (resolvedBase === undefined) {
      const fetched = yield* run("git", [
        "fetch",
        "--quiet",
        "--no-tags",
        "--refmap=",
        "origin",
        "refs/heads/v2",
      ]).pipe(Effect.orElseSucceed(() => ({ output: "", exitCode: 1 })));
      if (fetched.exitCode !== 0) return false;
      const fetchedHead = yield* run(
        "git",
        ["rev-parse", "--verify", "FETCH_HEAD^{commit}"],
        true,
      ).pipe(Effect.orElseSucceed(() => ({ output: "", exitCode: 1 })));
      if (fetchedHead.exitCode !== 0) return false;
      resolvedBase = fetchedHead.output.trim();
      if (resolvedBase === "") return false;
    }
    const diff = yield* run(
      "git",
      ["diff", "--no-renames", "--name-only", "-z", `${resolvedBase}...${head}`, "--"],
      true,
    ).pipe(Effect.orElseSucceed(() => ({ output: "", exitCode: 1 })));
    if (diff.exitCode !== 0) return false;
    const files = diff.output.split("\0").filter((file) => file.length > 0);
    return allPathsIgnored(files, patterns);
  });

const forkCiWarning = (head: string | undefined, runs: typeof ForkRuns.Type | undefined) => {
  if (runs === undefined)
    return "Unable to query fork-ci. Check the fork's Actions page before merging.";
  if (runs.some((run) => head === undefined || run.headSha === head)) return undefined;
  const missing =
    head === undefined
      ? "No fork-ci runs on shuv1337/executor in the last 7 days."
      : `fork-ci checks have not started for PR head ${head}.`;
  return `WARNING: ${missing} Only local targeted checks and breaks provide verification. Check https://github.com/shuv1337/executor/actions and re-enable Actions on the fork if needed.`;
};

export const recentForkCiFilter = (now: DateTime.Utc) => [
  "--created",
  `>=${DateTime.formatIso(DateTime.subtract(now, { days: 7 }))}`,
];

const checkForkCi = (
  pullRequest: typeof PullRequest.Type | undefined,
  baseSha: string | undefined,
) =>
  Effect.gen(function* () {
    const openHead =
      pullRequest?.state === "OPEN" && pullRequest.baseRefName === "v2"
        ? pullRequest.headRefOid
        : undefined;
    const head =
      openHead !== undefined && (yield* forkCiPathsIgnoredForHead(baseSha, openHead))
        ? undefined
        : openHead;
    const filter =
      head === undefined ? recentForkCiFilter(yield* DateTime.now) : ["--commit", head];
    const runs = yield* read("gh", [
      "run",
      "list",
      "--repo",
      "shuv1337/executor",
      "--workflow",
      "fork-ci.yml",
      "--all",
      "--limit",
      "1",
      "--json",
      "headSha",
      ...filter,
    ]).pipe(
      Effect.timeout(10_000),
      Effect.flatMap(Schema.decodeUnknownEffect(ForkRuns)),
      Effect.orElseSucceed(() => undefined),
    );
    const warning = forkCiWarning(head, runs);
    if (warning !== undefined) yield* Console.warn(warning);
  });

const Stack = Schema.fromJsonString(
  Schema.Struct({
    trunk: Schema.String,
    branches: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        head: Schema.String,
        pr: Schema.optional(Schema.Struct({ number: Schema.Number, state: Schema.String })),
      }),
    ),
  }),
);

interface Outcome {
  readonly name: string;
  readonly passed: boolean;
  readonly seconds: number;
  readonly output: string;
}

const step = <R>(
  name: string,
  body: Effect.Effect<{ passed: boolean; output: string }, unknown, R>,
) =>
  Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis;
    const result = yield* body.pipe(
      Effect.catch((error) =>
        Effect.succeed({
          passed: false,
          output: error instanceof PrCheckFailed ? error.message : String(error),
        }),
      ),
    );
    const seconds = ((yield* Clock.currentTimeMillis) - start) / 1000;
    yield* Console.log(`${result.passed ? "pass" : "FAIL"}  ${name} (${seconds.toFixed(1)} s)`);
    return { name, seconds, ...result } satisfies Outcome;
  });

const command = (name: string, args: ReadonlyArray<string>) =>
  run(name, args).pipe(Effect.map(({ output, exitCode }) => ({ passed: exitCode === 0, output })));

const checkout = (directory: string, commit: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    if (yield* fs.exists(directory))
      yield* read("git", ["-C", directory, "checkout", "--quiet", "--detach", commit]);
    else yield* read("git", ["worktree", "add", "--quiet", "--detach", directory, commit]);
  });

export const appsCommands = Effect.gen(function* () {
  const commands: string[] = [];
  for (const id of ["lockfile", "host-protocols", "apps-next-pins", "apps-version"]) {
    const check = checkSteps.find((step) => step.id === id);
    if (check === undefined)
      return yield* new PrCheckFailed({ message: `Unknown CI check: ${id}` });
    if (check.needsAppsBuild) commands.push("bun run apps:build");
    commands.push(check.command);
  }
  return commands;
});

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const args = process.argv.slice(2);
  const option = (name: string) => {
    const index = args.indexOf(name);
    return index === -1 ? undefined : args[index + 1];
  };
  const descriptionFile = option("--description");
  const explicitBase = option("--base");
  const only = option("--only");
  const known = ["static", "description", "apps-version", "release-notes"];
  if (
    args.length !==
      [descriptionFile, explicitBase, only].filter((given) => given !== undefined).length * 2 ||
    explicitBase === "" ||
    descriptionFile === "" ||
    (only !== undefined && !known.includes(only))
  )
    return yield* new PrCheckFailed({ message: usage });

  const branch = yield* read("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  const fork = yield* forkWorkflows;
  const fields = "number,title,body,baseRefName";
  const viewed =
    branch === "HEAD"
      ? undefined
      : yield* run("gh", [
          "pr",
          "view",
          "--json",
          fork ? `${fields},state,headRefOid` : fields,
        ]).pipe(
          Effect.mapError((error) =>
            offline(`read ${branch}'s pull request with gh`, error.message),
          ),
        );
  if (
    viewed !== undefined &&
    viewed.exitCode !== 0 &&
    !/no pull requests found/i.test(viewed.output)
  )
    return yield* offline(`read ${branch}'s pull request with gh`, viewed.output);
  const pullRequest =
    viewed !== undefined && viewed.exitCode === 0
      ? yield* Schema.decodeUnknownEffect(PullRequest)(viewed.output)
      : undefined;
  if (pullRequest === undefined && descriptionFile === undefined)
    return yield* new PrCheckFailed({
      message: `${branch === "HEAD" ? "HEAD is detached" : `No open pull request for ${branch}`}, so there is no description to check. Write it to a file and run: bun run pr:check --description <file>`,
    });
  const base = explicitBase ?? pullRequest?.baseRefName;
  const trunk = yield* trunkFor(base);
  const baseBranch = base ?? trunk;
  yield* read("git", [
    "fetch",
    "--quiet",
    "--refmap=",
    "origin",
    `+refs/heads/${trunk}:refs/pr-check/trunk`,
    `+refs/heads/${baseBranch}:refs/pr-check/base`,
  ]).pipe(
    Effect.catchTag("PrCheckFailed", (error) =>
      Effect.fail(offline(`fetch ${trunk} and ${baseBranch} from origin`, error.message)),
    ),
  );
  const tip = yield* read("git", ["rev-parse", "refs/pr-check/trunk"]);
  const baseSha = yield* read("git", ["rev-parse", "refs/pr-check/base"]);
  yield* read("git", ["merge-base", "HEAD", tip]);
  const layerBase = yield* read("git", ["merge-base", "HEAD", baseSha]);

  const work = path.resolve(".local", "pr-check");
  yield* fs.makeDirectory(work, { recursive: true });
  const description = path.join(work, "description.md");
  const body =
    descriptionFile === undefined ? pullRequest!.body : yield* fs.readFileString(descriptionFile);
  yield* fs.writeFileString(description, body);
  yield* Console.log(
    `Checking ${branch} at ${(yield* read("git", ["rev-parse", "--short", "HEAD"])).trim()} against ${trunk} at ${tip.slice(0, 9)} (base ${baseBranch})${descriptionFile !== undefined ? `, with the description in ${descriptionFile}` : `, with #${pullRequest!.number}'s description`}.`,
  );

  const otherLayers = Effect.gen(function* () {
    if (branch === "HEAD") return { passed: true, output: "" };
    const stack = yield* run("gh", ["stack", "view", "--json"]);
    if (stack.exitCode === 2) return { passed: true, output: "" };
    if (stack.exitCode !== 0)
      return {
        passed: false,
        output: `Could not read this branch's stack with gh stack view (exit ${stack.exitCode}), so its other layers are not checked: ${stack.output.trim()}`,
      };
    const { trunk, branches } = yield* Schema.decodeUnknownEffect(Stack)(stack.output);
    let passed = true;
    let output = "";
    for (const [index, layer] of branches.entries()) {
      if (layer.pr?.state !== "OPEN" || layer.name === branch) continue;
      const number = layer.pr.number;
      const tip = (entry: { readonly name: string; readonly head: string }) =>
        run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${entry.name}^{commit}`]).pipe(
          Effect.map(({ output, exitCode }) => (exitCode === 0 ? output.trim() : entry.head)),
        );
      const head = yield* tip(layer);
      const below = index === 0 ? undefined : yield* tip(branches[index - 1]!);
      const directory = path.join(work, "layers", String(number));
      yield* checkout(directory, head);
      const body = path.join(work, `layer-${number}.md`);
      const viewedBody = yield* run("gh", [
        "pr",
        "view",
        String(number),
        "--json",
        "body",
        "--jq",
        ".body",
      ]);
      if (viewedBody.exitCode !== 0)
        return yield* offline(`read #${number}'s description with gh`, viewedBody.output);
      yield* fs.writeFileString(body, viewedBody.output);
      const checked = yield* run("sh", [
        "-c",
        'cd "$1" && shift && exec node e2e/check-description.ts "$@"',
        "sh",
        directory,
        "--file",
        body,
        "--pull",
        String(number),
        "--head-ref",
        layer.name,
        ...(below === undefined ? ["--base", trunk] : ["--base-commit", below]),
      ]);
      passed &&= checked.exitCode === 0;
      yield* Console.log(
        `      description: #${number} (${layer.name}) at ${head.slice(0, 9)}, another layer of the stack, ${checked.exitCode === 0 ? "passed" : "FAILED"}`,
      );
      output += `\n--- #${number} (${layer.name}) ${checked.exitCode === 0 ? "passed" : "FAILED"}\n${checked.output}`;
    }
    return { passed, output };
  });

  const releaseNotes = Effect.gen(function* () {
    const checked = yield* run("node", [
      "scripts/releases/release-notes.ts",
      "--check",
      layerBase,
      "--title",
      pullRequest?.title ?? "Pull request title",
    ]);
    const inDescription = /^Release-note:[ \t]*(?!none\s*$)\S/imu.test(body);
    const inCommits = /^Release-note accepted:/mu.test(checked.output);
    const lost =
      inDescription && !inCommits
        ? "\nThe description has a Release-note: line that no commit message on the branch has. The squashed commit's body is the commits' messages, not the description, so the release would not list it: put the line in a commit message too (AGENTS.md, Release notes)."
        : "";
    return { passed: checked.exitCode === 0 && lost === "", output: `${checked.output}${lost}` };
  });

  const apps = Effect.gen(function* () {
    let output = "";
    for (const command of yield* appsCommands) {
      const result = yield* run("sh", ["-c", command]);
      output += `--- ${command}\n${result.output}`;
      if (result.exitCode !== 0) return { passed: false, output };
    }
    return { passed: true, output };
  });

  const outcomes = yield* Effect.all(
    (
      [
        [
          "static",
          step("static (bun run check, including apps-version)", command("bun", ["run", "check"])),
        ],
        [
          "description",
          step(
            "description",
            Effect.gen(function* () {
              const own = yield* run("node", [
                "e2e/check-description.ts",
                "--file",
                description,
                "--base",
                baseBranch,
                "--main",
                tip,
                "--base-commit",
                layerBase,
                ...(pullRequest === undefined ? [] : ["--pull", String(pullRequest.number)]),
              ]);
              const others = yield* otherLayers;
              return {
                passed: own.exitCode === 0 && others.passed,
                output: `${own.output}${others.output === "" ? "" : `\nThe stack's other layers:${others.output}`}`,
              };
            }),
          ),
        ],
        ["apps-version", step("apps-version (lockfile, protocols, pins, recorded package)", apps)],
        ["release-notes", step("release-notes", releaseNotes)],
      ] as const
    )
      .filter(([name]) => (only === undefined ? name !== "apps-version" : name === only))
      .map(([, check]) => check),
    { concurrency: "unbounded" },
  );
  const failed = outcomes.filter((outcome) => !outcome.passed);
  for (const outcome of failed)
    yield* Console.log(`\n=== ${outcome.name} failed:\n${outcome.output.trimEnd()}`);
  const notes = outcomes.find(
    (outcome) => outcome.name === "release-notes" && outcome.passed && outcome.output !== "",
  );
  if (notes !== undefined)
    yield* Console.log(
      `\n=== release-notes: check each note's kind and who it will be shown to:\n${notes.output.trimEnd()}`,
    );
  yield* Console.log(
    `\n${fork ? "Upstream jobs are unavailable without checks.yml. See fork-ci.yml for fork checks. Left out here:" : "Not checked here; CI runs these after the push:"}\n${[
      ...(only === undefined
        ? []
        : known
            .filter((name) => name !== only && !(only === "static" && name === "apps-version"))
            .map((name) => `${name} (left out by --only)`)),
      ...(fork ? ["fork-ci native and E2E jobs"] : notChecked),
    ]
      .map((gate) => `- ${gate}`)
      .join("\n")}`,
  );
  if (fork) {
    const forkBaseSha = baseBranch === "v2" ? baseSha : trunk === "v2" ? tip : undefined;
    yield* checkForkCi(pullRequest, forkBaseSha);
  }
  if (failed.length > 0) {
    yield* Console.log(`\n${failed.length} of ${outcomes.length} checks failed.`);
    process.exitCode = 1;
  } else
    yield* Console.log(
      `\nAll ${outcomes.length} checks here passed; the gates above are not checked here.`,
    );
});

if (import.meta.main)
  NodeRuntime.runMain(
    program.pipe(
      Effect.catchTag("PrCheckFailed", (error) =>
        Console.error(error.message).pipe(
          Effect.andThen(Effect.sync(() => (process.exitCode = 2))),
        ),
      ),
      Effect.provide(NodeServices.layer),
    ),
  );
