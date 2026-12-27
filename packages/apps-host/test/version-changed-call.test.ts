import { expect } from "@effect/vitest";
import { inProcessAppHostCalls, tests } from "@executor-js/lab";
import { Effect } from "effect";
import declarations from "./version-changed-call.verifies.ts";

const refused = {
  status: 409,
  body: {
    _tag: "ToolCallVersionChanged",
    app: "app_lab",
    version: "dpl_1",
    tool: "read",
    reference: "call_00000000000000",
    recovery: {
      action: "Try the call again.",
      instructions: expect.stringContaining("Nothing ran"),
    },
  },
};

const sentOnce = [{ build: "bld_1", via: expect.not.stringMatching(/^resent:/u) }];

tests(declarations, {
  "first-call-after-deploy": () =>
    Effect.gen(function* () {
      const app = yield* inProcessAppHostCalls;
      expect(yield* app.call).toEqual({ status: 200, body: "bld_1" });
      yield* app.deploy;
      expect(yield* app.call).toEqual({ status: 200, body: "bld_2" });
      expect(app.sent.map(({ build }) => build)).toEqual(["bld_1", "bld_2"]);
    }),
  "new-host-refuses-stale-build-once": () =>
    Effect.gen(function* () {
      const app = yield* inProcessAppHostCalls;
      yield* app.changeBuildAtDispatch();
      expect(yield* app.call).toMatchObject(refused);
      expect(app.sent).toEqual(sentOnce);
    }),
  "old-host-refuses-stale-build-once": () =>
    Effect.gen(function* () {
      const app = yield* inProcessAppHostCalls;
      yield* app.changeBuildAtDispatch(true);
      expect(yield* app.call).toMatchObject(refused);
      expect(app.sent).toEqual(sentOnce);
    }),
  "approval-resume-context-changed": () =>
    Effect.gen(function* () {
      const app = yield* inProcessAppHostCalls;
      yield* app.changeBuildAtDispatch();
      expect(yield* app.resume).toMatchObject({
        status: 200,
        body: { status: "failed", reason: "context-changed" },
      });
      expect(app.sent).toEqual(sentOnce);
    }),
  "later-step-may-have-written": () =>
    Effect.gen(function* () {
      for (const stop of ["VersionChanged", "NotStarted"] as const) {
        const app = yield* inProcessAppHostCalls;
        yield* app.writeAsksThenStops(stop);
        expect(yield* app.resume).toMatchObject({
          status: 200,
          body: {
            status: "failed",
            reason: "execution-failed",
            error: {
              _tag: "ToolCallFailed",
              stopped: { tag: stop, retryable: false },
              mayHaveWritten: true,
              delivery: "unknown_outcome",
            },
          },
        });
        expect(app.sent.map(({ via }) => via.startsWith("resent:"))).toEqual(
          stop === "VersionChanged" ? [false, false] : [false, false, true],
        );
      }
    }),
  "mcp-conflict-is-retryable": () =>
    Effect.gen(function* () {
      const app = yield* inProcessAppHostCalls;
      yield* app.changeBuildAtDispatch();
      expect(yield* app.mcp).toMatchObject({
        status: "completed",
        execution: {
          ok: true,
          value: {
            ok: false,
            error: {
              response: {
                code: "ToolCallVersionChanged",
                status: 409,
                retryable: true,
                recovery: { action: "Try the call again." },
              },
            },
          },
        },
      });
      expect(app.sent).toEqual(sentOnce);
    }),
  "mcp-retry-reads-current-build": () =>
    Effect.gen(function* () {
      const app = yield* inProcessAppHostCalls;
      yield* app.changeBuildAtDispatch();
      const execution = yield* app.execute(`
        try {
          return await tools.lab.read({});
        } catch (error) {
          return { refusal: String(error), value: await tools.lab.read({}) };
        }
      `);
      expect(execution).toMatchObject({
        status: "completed",
        execution: {
          ok: true,
          value: { refusal: expect.stringContaining("ToolCallVersionChanged"), value: "bld_2" },
        },
      });
      expect(app.sent).toEqual([
        ...sentOnce,
        { build: "bld_2", via: expect.not.stringMatching(/^resent:/u) },
      ]);
    }),
});
