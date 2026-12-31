import { expect } from "@effect/vitest";
import { inProcessMcp, routerBackend, tests } from "@executor-js/lab";
import { Effect, Exit } from "effect";
import declarations from "./stale-router-tool.verifies.ts";

const surface = Effect.gen(function* () {
  const base = yield* routerBackend(["call", "call-app"], () => "Work");
  const apps = yield* base.listApps();
  const version = apps[0]?.activeVersion;
  if (version === undefined || version === null) return yield* Effect.die("No app was listed");
  let allowed: ReadonlyArray<string> = ["call", "call-app"];
  const calls: Array<{
    readonly app: string;
    readonly tool: string;
    readonly input: unknown;
  }> = [];
  const client = yield* inProcessMcp({
    toolMode: Effect.succeed("per-app"),
    backend: {
      ...base,
      listApps: () => Effect.succeed(apps.filter((app) => allowed.includes(app.slug))),
      listTools: ({ app, accounts }) =>
        Effect.succeed({
          version,
          accounts: accounts ?? { app: {} },
          routers: [],
          items: [
            {
              app,
              version,
              name: "read" as never,
              description: "Read",
              inputSchema: { type: "object", properties: { query: { type: "string" } } },
              readOnly: true,
            },
          ],
        }),
      callTool: ({ app, tool, input }) =>
        Effect.sync(() => {
          calls.push({ app: String(app), tool: String(tool), input });
          return {
            status: "completed" as const,
            value: { app: String(app), tool: String(tool) },
          };
        }),
    },
  });
  return {
    client,
    calls,
    allow: (slugs: ReadonlyArray<string>) =>
      Effect.sync(() => {
        allowed = slugs;
      }),
  };
});

tests(declarations, {
  "remembered-router-tool": () =>
    Effect.gen(function* () {
      const { client, calls, allow } = yield* surface;
      const before = yield* client.listTools;
      expect(before.tools.map((tool) => tool["name"])).toEqual(
        expect.arrayContaining(["call_app", "call_app_app"]),
      );
      yield* allow(["call-app"]);
      const shifted = yield* client.listTools;
      expect(shifted.tools.map((tool) => tool["name"])).toContain("call_app");
      expect(shifted.tools.map((tool) => tool["name"])).not.toContain("call_app_app");
      const called = yield* Effect.exit(
        client.call("call_app_app", { operation: "read", input: { query: "q" } }),
      );
      expect(Exit.isSuccess(called)).toBe(true);
      if (Exit.isSuccess(called)) expect(called.value.isError).not.toBe(true);
      expect(calls).toEqual([{ app: "app_call-app", tool: "read", input: { query: "q" } }]);
    }),
  "refused-router-tool": () =>
    Effect.gen(function* () {
      const { client, calls, allow } = yield* surface;
      const before = yield* client.listTools;
      expect(before.tools.map((tool) => tool["name"])).toContain("call_app_app");
      yield* allow(["call"]);
      const revoked = yield* Effect.exit(
        client.call("call_app_app", { operation: "read", input: {} }),
      );
      expect(Exit.isFailure(revoked)).toBe(true);
      const foreign = yield* Effect.exit(
        client.call("quickbooks_online_api", { operation: "read", input: {} }),
      );
      expect(Exit.isFailure(foreign)).toBe(true);
      const missing = yield* Effect.exit(client.call("dc1_canvas", {}));
      expect(Exit.isFailure(missing)).toBe(true);
      expect(calls).toEqual([]);
    }),
});
