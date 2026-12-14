import { expect } from "@effect/vitest";
import { tests } from "@executor-js/lab";
import { runCheck, type CheckInput } from "@executor-js/test-policy";
import { Effect } from "effect";
import declarations from "./cli-bundle-inputs.verifies.ts";

const workspace: CheckInput = {
  links: ["ci", "apps", "packages", "node_modules", "package.json", "tsconfig.json"],
};

tests(declarations, {
  "only-installer-chunk": () =>
    Effect.gen(function* () {
      const run = yield* runCheck("cli-bundle-inputs", workspace);
      expect(run.output).toContain(
        "the standalone bundle takes only @cloudflare/worker-bundler's installer chunk",
      );
      expect(run.output).toContain(
        "the node runtime bundle takes only @cloudflare/worker-bundler's installer chunk",
      );
      expect(run.exitCode).toBe(0);
    }),
  "unhandled-wasm-refused": () =>
    Effect.gen(function* () {
      const run = yield* runCheck("cli-bundle-inputs", workspace);
      expect(run.output).toContain("the standalone bundle refuses an unhandled .wasm import");
      expect(run.output).toContain("the node runtime bundle refuses an unhandled .wasm import");
      expect(run.exitCode).toBe(0);
    }),
});
