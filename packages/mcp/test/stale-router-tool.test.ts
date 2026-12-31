import { expect } from "@effect/vitest";
import { inProcessMcp, routerBackend, tests } from "@executor-js/lab";
import { Effect, Exit, Option, Schema } from "effect";
import declarations from "./stale-router-tool.verifies.ts";

const surface = Effect.gen(function* () {
  const base = yield* routerBackend(["quickbooks-online-api", "dc1-canvas"], () => "Work");
  const apps = yield* base.listApps();
  const version = apps[0]?.activeVersion;
  if (version === undefined || version === null) return yield* Effect.die("No app was listed");
  let allowed: ReadonlyArray<string> = ["quickbooks-online-api", "dc1-canvas"];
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

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const refusalOf = (
  client: Effect.Success<typeof surface>["client"],
  id: number,
  name: string,
  args: object,
) =>
  Effect.gen(function* () {
    const text = yield* client.request({
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const decoded = decodeJson(text);
    expect(Option.isSome(decoded)).toBe(true);
    if (Option.isNone(decoded)) return;
    const value = decoded.value;
    expect(value).toEqual({
      jsonrpc: "2.0",
      id,
      error: { code: -32602, message: `Tool '${name}' not found` },
    });
  });

tests(declarations, {
  "remembered-router-tool": () =>
    Effect.gen(function* () {
      const { client, calls } = yield* surface;
      const listed = yield* client.listTools;
      expect(listed.tools.map((tool) => tool["name"])).toEqual(
        expect.arrayContaining(["quickbooks_online_api", "dc1_canvas"]),
      );
      for (const name of ["quickbooks_online_api", "dc1_canvas"]) {
        const called = yield* Effect.exit(
          client.call(name, { operation: "read", input: { query: "q" } }),
        );
        expect(Exit.isSuccess(called)).toBe(true);
        if (Exit.isSuccess(called)) expect(called.value.isError).not.toBe(true);
      }
      expect(calls).toEqual([
        { app: "app_quickbooks-online-api", tool: "read", input: { query: "q" } },
        { app: "app_dc1-canvas", tool: "read", input: { query: "q" } },
      ]);
    }),
  "refused-router-tool": () =>
    Effect.gen(function* () {
      const { client, calls, allow } = yield* surface;
      const listed = yield* client.listTools;
      expect(listed.tools.map((tool) => tool["name"])).toEqual(
        expect.arrayContaining(["quickbooks_online_api", "dc1_canvas"]),
      );
      yield* allow(["quickbooks-online-api"]);
      yield* refusalOf(client, 2, "dc1_canvas", { operation: "read", input: {} });
      yield* refusalOf(client, 3, "quickbooks_online_api_extra", {
        operation: "read",
        input: {},
      });
      yield* refusalOf(client, 4, "missing_app", {});
      expect(calls).toEqual([]);
    }),
});
