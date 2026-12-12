import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

for (const [scenario, behavior] of [
  ["declarations", "reads the fork declarations and rejects ambiguous steps"],
  ["invalid", "refuses invalid arguments, missing stores and corrupt SQLite"],
  ["recovery", "recovers committed SQLite and PostgreSQL WAL on disposable copies only"],
] as const) {
  it.live(`Stopped product verifier ${behavior}`, () =>
    Effect.gen(function* () {
      const processes = yield* ChildProcessSpawner.ChildProcessSpawner;
      const code = yield* processes.exitCode(
        ChildProcess.make("node", ["scripts/test/stopped-product.ts", scenario], {
          stdout: "ignore",
          stderr: "inherit",
        }),
      );
      expect(code).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
}
