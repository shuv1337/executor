import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { Validator } from "@cfworker/json-schema";
import { parse } from "yaml";

const schema = JSON.parse(
  readFileSync(new URL("./workflow-schema/github-workflow.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

const listed = spawnSync(
  "git",
  [
    "ls-files",
    "-z",
    "--",
    ".github/workflows/*.yml",
    ".github/workflows/*.yaml",
    ".github/actions/*/action.yml",
    ".github/actions/*/action.yaml",
  ],
  { encoding: "utf8" },
);
if (listed.status !== 0) {
  console.error(`git ls-files failed: ${listed.error?.message ?? listed.stderr}`);
  process.exit(2);
}

type Kind = "workflow" | "action";
const fileQueue: Array<{ file: string; kind: Kind; checkouts?: ReadonlyArray<string> }> = [];
const trackedActions: Array<string> = [];
for (const file of listed.stdout.split("\0")) {
  if (file.startsWith(".github/actions/")) trackedActions.push(file);
  else if (file !== "") fileQueue.push({ file, kind: "workflow" });
}
const visited = new Set<string>();
const visitedActions = new Set<string>();
const canonicalPath = (file: string) => relative(process.cwd(), realpathSync(file));

function* filesToCheck() {
  yield* fileQueue;
  fileQueue.length = 0;
  for (const file of trackedActions) {
    if (existsSync(file) && visitedActions.has(canonicalPath(file))) continue;
    fileQueue.push({ file, kind: "action" });
  }
  yield* fileQueue;
}

const problems: Array<string> = [];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const commitPin =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\/(?!\.{1,2}(?:\/|@))[a-z0-9_.-]+(?:\/(?!\.{1,2}(?:\/|@))[^\s@/\\]+)*@[0-9a-f]{40}$/iu;
const digestPin = /^docker:\/\/[^\s@/]+(?:\/[^\s@/]+)*(?<!:)@sha256:[0-9a-f]{64}$/u;

const checkUses = (
  file: string,
  uses: string,
  kind: Kind,
  checkouts: ReadonlyArray<string> = [],
) => {
  if (kind === "action" && uses.startsWith("docker://")) {
    if (!digestPin.test(uses)) problems.push(`${file}: pin ${uses} to a full SHA-256 image digest`);
    return;
  }
  if (!uses.startsWith("./")) {
    if (!commitPin.test(uses))
      problems.push(`${file}: pin ${uses} to a full 40-character commit SHA`);
    return;
  }

  const local = uses.slice(2);
  const inCheckout = checkouts.find((path) => local === path || local.startsWith(`${path}/`));
  const target = inCheckout === undefined ? local : local.slice(inCheckout.length + 1);
  if (isAbsolute(target) || uses.includes("\\") || uses.split("/").includes("..")) {
    problems.push(`${file}: uses ${uses}, which must stay inside the repository`);
    return;
  }
  const candidates =
    kind === "workflow" ? [target] : [join(target, "action.yml"), join(target, "action.yaml")];
  const manifest = candidates.find(existsSync);
  if (manifest === undefined)
    problems.push(`${file}: uses ${uses}, which is not in the repository`);
  else fileQueue.push({ file: manifest, kind, checkouts });
};

const checkSteps = (
  file: string,
  body: Record<string, unknown>,
  inherited: ReadonlyArray<string> = [],
) => {
  if (!Array.isArray(body.steps)) return;
  const steps = body.steps.filter(isRecord);
  const paths = new Set(inherited);
  for (const step of steps) {
    if (
      typeof step.uses === "string" &&
      step.uses.startsWith("actions/checkout@") &&
      isRecord(step.with) &&
      typeof step.with.path === "string"
    ) {
      const path = posix.normalize(step.with.path).replace(/\/$/u, "");
      if (path !== "" && path !== ".") paths.add(path);
    }
  }
  const checkouts = [...paths].sort().reverse();
  for (const step of steps) {
    if (typeof step.uses === "string") checkUses(file, step.uses, "action", checkouts);
  }
};

const artifactSteps = (jobs: Record<string, unknown>, action: string) =>
  Object.entries(jobs).flatMap(([job, body]) =>
    isRecord(body) && Array.isArray(body.steps)
      ? body.steps.flatMap((step: unknown) =>
          isRecord(step) &&
          typeof step.uses === "string" &&
          step.uses.startsWith(`actions/${action}@`) &&
          isRecord(step.with)
            ? [
                {
                  job,
                  spec: String(step.with.name ?? step.with.pattern ?? ""),
                },
              ]
            : [],
        )
      : [],
  );

const expressions = /\$\{\{[^}]*\}\}/gu;

const globPart = (text: string) =>
  text
    .split("*")
    .map((part) => part.replace(/[.+?^$()|[\]\\{}]/gu, "\\$&"))
    .join(".*");

const matchesUpload = (pattern: string, name: string) =>
  new RegExp(`^${pattern.split(expressions).map(globPart).join(".*")}$`, "u").test(
    name.replace(expressions, "x"),
  );

const checkArtifactAttempts = (file: string, jobs: Record<string, unknown>) => {
  const uploads = artifactSteps(jobs, "upload-artifact");
  for (const download of artifactSteps(jobs, "download-artifact")) {
    if (download.spec.includes("github.run_attempt")) continue;
    const upload = uploads.find((candidate) => matchesUpload(download.spec, candidate.spec));
    if (upload !== undefined)
      problems.push(
        `${file}: job ${download.job} downloads ${download.spec}, which job ${upload.job} uploads as ${upload.spec} in every attempt of a run, without naming github.run_attempt; a re-run then reads whichever attempt's copy GitHub numbered highest, so name the artifact -attempt-\${{ github.run_attempt }} in both`,
      );
  }
};

for (const { file, kind, checkouts = [] } of filesToCheck()) {
  let document: unknown;
  try {
    const path = canonicalPath(file);
    if (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) {
      problems.push(`${file}: must stay inside the repository`);
      continue;
    }
    const key = JSON.stringify([kind, path, checkouts]);
    if (visited.has(key)) continue;
    visited.add(key);
    if (kind === "action") visitedActions.add(path);
    document = parse(readFileSync(file, "utf8"));
  } catch (error) {
    problems.push(
      `${file}: is not valid YAML: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
    );
    continue;
  }
  if (kind === "action") {
    if (isRecord(document) && isRecord(document.runs)) checkSteps(file, document.runs, checkouts);
    continue;
  }
  const result = new Validator(schema, "7", false).validate(document);
  if (!result.valid) {
    const locations = result.errors.map((error) => error.instanceLocation);
    const deepest = result.errors.filter(
      (error) =>
        !locations.some(
          (other) =>
            other !== error.instanceLocation && other.startsWith(`${error.instanceLocation}/`),
        ),
    );
    const named = [
      ...new Set(deepest.map((error) => error.instanceLocation.replace(/^#/u, "") || "/")),
    ];
    problems.push(
      `${file}: does not match GitHub's workflow syntax at ${named.slice(0, 5).join(", ")}`,
    );
  }
  const jobs = isRecord(document) && isRecord(document.jobs) ? document.jobs : {};
  checkArtifactAttempts(file, jobs);
  for (const [name, job] of Object.entries(jobs)) {
    if (!isRecord(job)) continue;
    if (typeof job.uses === "string") checkUses(file, job.uses, "workflow");
    checkSteps(file, job);
    const needs = job.needs;
    for (const needed of typeof needs === "string" ? [needs] : Array.isArray(needs) ? needs : [])
      if (typeof needed === "string" && !Object.hasOwn(jobs, needed))
        problems.push(`${file}: job ${name} needs ${needed}, which is not a job of this workflow`);
  }
}

if (problems.length > 0) {
  console.error("GitHub Actions workflow and action checks failed:");
  for (const problem of problems) console.error(`  ${problem}`);
  console.error(
    "The schema is scripts/workflow-schema/github-workflow.json; scripts/workflow-schema/README.md says where it comes from.",
  );
  process.exit(1);
}
console.log(`${visited.size} workflow and action files passed syntax, reference and pin checks.`);
