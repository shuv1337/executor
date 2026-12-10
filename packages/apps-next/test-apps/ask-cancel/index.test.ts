/**
 * A cancelled `Ask.ask` / `Ask.human` question reaches the handler as `ElicitationDeclined`, as a
 * decline does, so the call answers with the handler's own result instead of a JSON-RPC error; and
 * `Session.current` carries the connection a call arrived on.
 */
import { describe, expect, it } from "@effect/vitest";
import * as Testing from "apps/testing";
import { Effect } from "effect";
import { app } from "./index.ts";

interface Reply {
  readonly result?: {
    readonly resultType?: string;
    readonly requestState?: string;
    readonly isError?: boolean;
    readonly structuredContent?: unknown;
  };
  readonly error?: { readonly code: number; readonly message: string };
}

/** One `tools/call` on the app's MCP server, as a client sends it. */
const rawCall = (test: Testing.TestApp, name: string, resumed: Record<string, unknown> = {}) =>
  Effect.gen(function* () {
    const response = yield* test.fetch("/mcp", {
      as: "u1",
      init: {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": name,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name,
            arguments: {},
            ...resumed,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
            },
          },
        }),
      },
    });
    return {
      status: response.status,
      reply: (yield* Effect.promise(() => response.json())) as Reply,
    };
  });

describe("a cancelled Ask question", () => {
  it.effect.each(["clear", "clear_human"])(
    "%s: a cancel completes the call with the handler's result, as a decline does",
    (name) =>
      Effect.gen(function* () {
        const test = yield* Testing.make(app, { print: "none" });
        const asked = yield* rawCall(test, name);
        expect(asked.reply.result?.resultType).toBe("input_required");
        const requestState = asked.reply.result?.requestState;

        const cancelled = yield* rawCall(test, name, {
          requestState,
          inputResponses: { q0: { action: "cancel" } },
        });
        expect(cancelled).toEqual({
          status: 200,
          reply: {
            jsonrpc: "2.0",
            id: 1,
            result: expect.objectContaining({
              resultType: "complete",
              isError: false,
              structuredContent: "kept: cancelled",
            }),
          },
        });

        const declined = yield* rawCall(test, name, {
          requestState,
          inputResponses: { q0: { action: "decline" } },
        });
        expect(declined.reply.error).toBeUndefined();
        expect(declined.reply.result).toMatchObject({
          resultType: "complete",
          isError: false,
          structuredContent: "kept: declined",
        });

        const accepted = yield* test.callTool(
          name,
          {},
          {
            as: "u1",
            requestState,
            answers: { q0: { action: "accept", content: { confirm: true } } },
          },
        );
        expect(accepted.errors).toEqual([]);
        expect(accepted.structured).toBe("cleared");
      }).pipe(Effect.scoped),
  );
});

describe("the caller's connection", () => {
  it.effect("Session.current carries the connection a call arrived on, and none otherwise", () =>
    Effect.gen(function* () {
      const test = yield* Testing.make(app, { print: "none" });
      const scoped = yield* test.callTool("arrived_on", {}, { as: "u1", connection: "conn_1" });
      expect(scoped.structured).toBe("conn_1");
      const direct = yield* test.callTool("arrived_on", {}, { as: "u1" });
      expect(direct.structured).toBe("none");
    }).pipe(Effect.scoped),
  );
});
