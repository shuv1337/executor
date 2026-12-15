import { expect } from "@effect/vitest";
import { tests } from "@executor-js/lab";
import { runCheck, type CheckInput } from "@executor-js/test-policy";
import { Effect } from "effect";
import declarations from "./cli-bundle-inputs.verifies.ts";

const shared = ["apps", "packages", "node_modules", "package.json", "tsconfig.json"];
const runtime = "ci/src/implementation/recipes/runtime.ts";
const edited = (edit: (text: string) => string): CheckInput => ({
  links: [...shared, "ci/package.json", "ci/node_modules"],
  copies: ["ci/src", "ci/scripts"],
  edits: { [runtime]: edit },
});

tests(declarations, {
  "release-bundles-pass": () =>
    Effect.gen(function* () {
      const run = yield* runCheck("cli-bundle-inputs", { links: ["ci", ...shared] });
      for (const bundle of ["standalone", "node runtime"]) {
        expect(run.output).toContain(
          `the ${bundle} bundle takes only @cloudflare/worker-bundler's installer chunk`,
        );
        expect(run.output).toContain(`the ${bundle} bundle refuses an unhandled .wasm import`);
      }
      expect(run.exitCode).toBe(0);
    }),
  "non-installer-entry-refused": () =>
    Effect.gen(function* () {
      const run = yield* runCheck(
        "cli-bundle-inputs",
        edited((text) =>
          text.replace(
            'contents:\n              \'import { Effect } from "effect";',
            'contents:\n              \'export * as typescript from "@cloudflare/worker-bundler/typescript";\\nimport { Effect } from "effect";',
          ),
        ),
      );
      for (const bundle of ["standalone", "node runtime"])
        expect(run.output).toMatch(
          new RegExp(
            `the ${bundle} bundle reads \\S+/worker-bundler/dist/typescript\\.js, beyond worker-bundler's installer chunk`,
            "u",
          ),
        );
      expect(run.exitCode).not.toBe(0);
    }),
  "blanket-wasm-loader-refused": () =>
    Effect.gen(function* () {
      const run = yield* runCheck(
        "cli-bundle-inputs",
        edited((text) =>
          text.replaceAll(
            '      external: ["bun", "bun:*"',
            '      loader: { ".wasm": "empty" },\n      external: ["bun", "bun:*"',
          ),
        ),
      );
      for (const bundle of ["standalone", "node runtime"])
        expect(run.output).toContain(
          `the ${bundle} bundle built worker-bundler's root barrel with its esbuild.wasm import`,
        );
      expect(run.exitCode).not.toBe(0);
    }),
});
