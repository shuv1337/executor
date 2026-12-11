import { expect } from "@effect/vitest";
import { tests } from "@executor-js/lab";
import { runCheck, type CheckId } from "@executor-js/test-policy";
import { Effect } from "effect";
import declarations from "./patched-copy-apply.verifies.ts";

const proves = (check: CheckId, message: string) => () =>
  Effect.gen(function* () {
    const run = yield* runCheck(check, { links: ["lab"] });
    expect(run.exitCode, run.output).toBe(0);
    expect(run.output).toContain(message);
  });

tests(declarations, {
  "applies-inside-another-checkout": proves("patched-copy", "Verified scratch copy patches."),
  "respects-global-ignores": proves("patched-copy", "Verified scratch copy patches."),
  "rebuilds-after-a-rejected-break": proves(
    "journey-break-cache",
    "Rebuilt a clean journey checkout.",
  ),
  "keeps-trailing-overlay-bytes": proves(
    "journey-overlay-bytes",
    "Verified journey overlay bytes.",
  ),
});
