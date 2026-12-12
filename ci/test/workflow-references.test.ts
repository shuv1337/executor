import { expect } from "@effect/vitest";
import { tests } from "@executor-js/lab";
import { runCheck } from "@executor-js/test-policy";
import { Effect } from "effect";
import declarations from "./workflow-references.verifies.ts";

const sha = "a".repeat(40);
const digest = "b".repeat(64);
const workflow = ".github/workflows/build.yml";

tests(declarations, {
  "pinned-actions": () =>
    Effect.gen(function* () {
      const run = yield* runCheck("workflows", {
        files: {
          [workflow]: `on: push
env: { USES: data }
jobs:
  call:
    uses: org/repo/.github/workflows/test.yml@${sha}
    with: { uses: data }
  build:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@${sha}
        with: { path: 'src/.' }
      - uses: ./src/.github/actions/demo
        with: { uses: data }
      - uses: ./src
  again:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@${sha}
        with: { path: './src/' }
      - uses: ./src/.github/actions/demo
`,
          ".github/actions/demo/action.yaml": `runs:
  using: composite
  steps:
    - uses: docker://ghcr.io/org/image@sha256:${digest}
      with: { uses: data }
    - uses: org/repo/path/build+test@${sha}
    - uses: ./src/tools/nested
`,
          "tools/nested/action.yml":
            "runs: { using: composite, steps: [{ uses: ./src/.github/actions/demo }] }",
          "action.yaml": `runs:
  using: composite
  steps:
    - uses: ./src/.github/actions/demo
`,
        },
      });
      expect(run.exitCode, run.output).toBe(0);
      expect(run.output).toContain("4 workflow and action files passed");
    }),
  "invalid-pins": () =>
    Effect.gen(function* () {
      const actions = [
        `/repo@${sha}`,
        `owner/@${sha}`,
        `owner/bad repo@${sha}`,
        `owner/bad+repo@${sha}`,
        `owner/repo//step@${sha}`,
      ];
      const images = [
        "docker://image",
        "docker://image:tag",
        `docker://image@sha256:${sha}`,
        `docker://image@sha256:${digest.toUpperCase()}`,
        `docker://image:@sha256:${digest}`,
      ];
      const reusable = "org/repo/.github/workflows/test.yml@main";
      const run = yield* runCheck("workflows", {
        files: {
          [workflow]: `on: push
jobs:
  call:
    uses: ${reusable}
  build:
    runs-on: ubuntu-24.04
    steps:
${[...actions, ...images].map((ref) => `      - uses: '${ref}'`).join("\n")}
`,
        },
      });
      expect(run.exitCode).toBe(1);
      for (const ref of [reusable, ...actions])
        expect(run.output).toContain(`${workflow}: pin ${ref} to a full 40-character commit SHA`);
      for (const ref of images)
        expect(run.output).toContain(`${workflow}: pin ${ref} to a full SHA-256 image digest`);
    }),
  "local-references": () =>
    Effect.gen(function* () {
      const run = yield* runCheck("workflows", {
        files: {
          [workflow]: "on: push\njobs:\n  call:\n    uses: ./tools/test.yaml\n",
          ".github/actions/orphan/action.yml":
            "runs: { using: composite, steps: [{ uses: org/orphan@main }] }",
          "tools/test.yaml": `on: workflow_call
jobs:
  test:
    runs-on: ubuntu-24.04
    steps:
      - uses: ./tools/demo
  alternate:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@${sha}
        with: { path: tools }
      - uses: ./tools/tools/demo
`,
          "tools/demo/action.yml": `runs:
  using: composite
  steps:
    - uses: ./tools/nested
      with: { uses: actions/checkout@v4, with: { path: tools } }
`,
          "tools/nested/action.yaml": `runs:
  using: composite
  steps:
    - uses: ./tools/demo
    - uses: org/repo@main
    - uses: ./../outside
    - uses: ./missing
`,
        },
      });
      expect(run.exitCode).toBe(1);
      expect(run.output.split("\n").filter((line) => line.startsWith("  "))).toEqual([
        "  tools/demo/action.yml: uses ./tools/nested, which is not in the repository",
        "  tools/nested/action.yaml: pin org/repo@main to a full 40-character commit SHA",
        "  tools/nested/action.yaml: uses ./../outside, which must stay inside the repository",
        "  tools/nested/action.yaml: uses ./missing, which is not in the repository",
        "  .github/actions/orphan/action.yml: pin org/orphan@main to a full 40-character commit SHA",
      ]);
    }),
});
