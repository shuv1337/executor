import { expect } from "@effect/vitest";
import { inProcessMcp, routerBackend, tests } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import declarations from "./stateless-call.verifies.ts";

const revision = "2026-07-28";
const input = { query: "unread" };
const read = { operation: "read", input };
const completed = {
  status: "completed",
  execution: { ok: true, value: { ok: true, value: "inbox" } },
};

const connect = Effect.fnUntraced(function* (mode: "per-app" | "all-tools") {
  const calls: unknown[] = [];
  const client = yield* inProcessMcp({
    toolMode: Effect.succeed(mode),
    backend: {
      ...(yield* routerBackend(["mail"], () => "Work")),
      resolvesCallAccounts: () => Effect.succeed(true),
      callTool: ({ tool, input }) =>
        Effect.sync(() => {
          calls.push({ tool, input });
          return { status: "completed" as const, value: "inbox" };
        }),
    },
  });
  const call = Effect.fnUntraced(function* (
    name: string,
    args: object,
    headers: Readonly<Record<string, string>>,
  ) {
    const { status, text } = yield* client.send(
      {
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": revision,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      },
      { "mcp-protocol-version": revision, "mcp-method": "tools/call", ...headers },
    );
    const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(text);
    return { status, body };
  });
  return { call, calls, stateful: client.call };
});

tests(declarations, {
  "public-name": () =>
    Effect.gen(function* () {
      const router = yield* connect("per-app");
      const success = { status: 200, body: { result: { structuredContent: completed } } };
      const invocation = { tool: "read", input };
      expect(yield* router.call("mail", read, { "mcp-name": "mail" })).toMatchObject(success);
      expect(router.calls).toEqual([invocation]);
      expect(
        yield* router.call("mail", read, {
          "Mcp-Name": "=?base64?bWFpbA==?=",
          "Mcp-Param-Operation": "read",
        }),
      ).toMatchObject(success);
      expect(router.calls).toEqual([invocation, invocation]);
      expect(
        yield* router.call("search", { namespace: "mail" }, { "mcp-name": "search" }),
      ).toMatchObject({
        status: 200,
        body: {
          result: {
            structuredContent: {
              items: expect.arrayContaining([expect.objectContaining({ path: "tools.mail.read" })]),
            },
          },
        },
      });
      expect((yield* router.stateful("mail", read)).structuredContent).toMatchObject(completed);
      expect(router.calls).toEqual([invocation, invocation, invocation]);
      const direct = yield* connect("all-tools");
      expect(yield* direct.call("mail_read", input, { "mcp-name": "mail_read" })).toMatchObject(
        success,
      );
      expect(direct.calls).toEqual([invocation]);
    }),
  "invalid-name": () =>
    Effect.gen(function* () {
      const router = yield* connect("per-app");
      for (const headers of [
        {},
        { "mcp-name": "calendar" },
        { "mcp-name": "__executor_surface_call" },
        { "mcp-name": "=?base64?!!!?=" },
        { "mcp-name": "mail", "mcp-method": "tools/list" },
        { "mcp-name": "mail", "mcp-protocol-version": "2025-06-18" },
      ]) {
        expect(yield* router.call("mail", read, headers)).toMatchObject({
          status: 400,
          body: { error: { code: -32020 } },
        });
        expect(router.calls).toEqual([]);
      }
    }),
});
