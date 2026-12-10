import { expect } from "@effect/vitest";
import { fixedAnswer, openTestCli, startFixedServer, tests } from "@executor-js/lab";
import { Effect, Redacted, Schema } from "effect";
import declarations from "./cli-host-failure.verifies.ts";

const apiKey = "lab-api-key-5f0c2d9e7a41";

const Printed = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Struct({
      code: Schema.String,
      status: Schema.optional(Schema.Number),
      message: Schema.String,
      details: Schema.optional(Schema.Struct({ diagnostic: Schema.String })),
    }),
  }),
);

const failingHost = (answer: ReturnType<typeof fixedAnswer>, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const host = yield* startFixedServer({}, { otherwise: answer });
    const cli = yield* openTestCli({ host: host.url, apiKey: Redacted.make(apiKey) });
    const result = yield* cli.run(args);
    const printed = yield* Schema.decodeUnknownEffect(Printed)(result.rawStdout);
    return { result, failure: printed.error };
  });

const appsCall = ["apps", "call", "--app", "app_lab", "--tool", "lab_tool"];

tests(declarations, {
  "apps-call-states-json-rpc-error": () =>
    Effect.gen(function* () {
      const { result, failure } = yield* failingHost(
        fixedAnswer(502, {
          jsonrpc: "2.0",
          id: 1,
          error: {
            code: -32603,
            message: "lab_tool \u001b[31mfailed\u001b[0m:\u0007 the upstream API timed out",
          },
        }),
        appsCall,
      );
      const diagnostic = "JSON-RPC error -32603: lab_tool failed: the upstream API timed out";
      expect(result.exitCode).toBe(1);
      expect(failure).toEqual({
        code: "UnexpectedStatus",
        status: 502,
        message: `The host answered POST /v1/tools/call with HTTP 502, which this command does not expect. The host said: ${diagnostic}`,
        details: { diagnostic },
      });
      expect(result.stderr).toContain("Code: UnexpectedStatus (HTTP 502)");
      expect(result.stderr).toContain(`The host said: ${diagnostic}`);
    }),
  "apps-call-quotes-bounded-text": () =>
    Effect.gen(function* () {
      const body = `\u001b[1;31mBad gateway\u001b[0m\r\n\tapp said:\u0000 Authorization: Bearer ${apiKey}\u0007 retry with ${apiKey}\u202e ${"x".repeat(2_000)}`;
      const { result, failure } = yield* failingHost(
        fixedAnswer(502, body, { contentType: "text/plain; charset=utf-8" }),
        appsCall,
      );
      const diagnostic = failure.details?.diagnostic ?? "";
      expect(result.exitCode).toBe(1);
      expect(failure.code).toBe("UnexpectedStatus");
      expect(failure.status).toBe(502);
      expect(
        diagnostic.startsWith(
          "Bad gateway app said: Authorization: Bearer <redacted> retry with <redacted> xxx",
        ),
      ).toBe(true);
      expect(diagnostic.endsWith("x…")).toBe(true);
      expect(Array.from(diagnostic)).toHaveLength(500);
      expect(diagnostic).not.toMatch(/[\p{Cc}\p{Cf}]/u);
      expect(result.rawStdout).not.toContain(apiKey);
      expect(result.stderr).not.toContain(apiKey);
    }),
  "call-states-problem-details": () =>
    Effect.gen(function* () {
      const { result, failure } = yield* failingHost(
        fixedAnswer(
          502,
          JSON.stringify({
            type: "about:blank",
            title: "Bad Gateway",
            status: 502,
            detail: "The app's MCP server did not answer.",
          }),
          { contentType: "application/problem+json" },
        ),
        ["call", "tools.lab.ping"],
      );
      const diagnostic = "Bad Gateway: The app's MCP server did not answer.";
      expect(result.exitCode).toBe(1);
      expect(failure).toEqual({
        code: "UnexpectedStatus",
        status: 502,
        message: `The host answered POST /mcp with HTTP 502, which this command does not expect. The host said: ${diagnostic}`,
        details: { diagnostic },
      });
    }),
});
