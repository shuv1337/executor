import { expect } from "@effect/vitest";
import { tests } from "@executor-js/lab";
import { runCheck } from "@executor-js/test-policy";
import { Effect } from "effect";
import declarations from "./patched-copy-apply.verifies.ts";

tests(declarations, {
  "applies-inside-another-checkout": () =>
    Effect.gen(function* () {
      const run = yield* runCheck("patched-copy", { links: ["lab"] });
      expect(run.exitCode, run.output).toBe(0);
      expect(run.output).toContain("Verified scratch copy patches.");
    }),
});
