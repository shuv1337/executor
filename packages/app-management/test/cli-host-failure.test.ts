import { expect } from "@effect/vitest";
import { fixedAnswer, openTestCli, startFixedServer, tests } from "@executor-js/lab";
import { Effect, Fiber, Redacted, Schema } from "effect";
import declarations from "./cli-host-failure.verifies.ts";

const apiKey = "lab-key-5f0c2d9e7a41";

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

const failingHost = (
  answer: ReturnType<typeof fixedAnswer>,
  args: ReadonlyArray<string>,
  key = apiKey,
) =>
  Effect.gen(function* () {
    const host = yield* startFixedServer({}, { otherwise: answer });
    const cli = yield* openTestCli({ host: host.url, apiKey: Redacted.make(key) });
    const result = yield* cli.run(args);
    const printed = yield* Schema.decodeUnknownEffect(Printed)(result.rawStdout);
    return { result, failure: printed.error };
  });

const appsCall = ["apps", "call", "--app", "app_lab", "--tool", "lab_tool"];
const toolsCall = ["call", "tools.lab.ping"];
const plainText = { raw: true, contentType: "text/plain" };
const initialized = {
  jsonrpc: "2.0",
  id: 0,
  result: {
    protocolVersion: "2025-11-25",
    serverInfo: { name: "lab", version: "1" },
    capabilities: { tools: {} },
  },
};

const unexpected = (path: string, diagnostic: string) => ({
  code: "UnexpectedStatus",
  status: 502,
  message: `The host answered POST ${path} with HTTP 502, which this command does not expect. The host said: ${diagnostic}`,
  details: { diagnostic },
});

tests(declarations, {
  "apps-call-credential-rejected": () =>
    Effect.gen(function* () {
      const path = "/api/organizations/lab/apps/app_lab/tools/call";
      const host = yield* startFixedServer({
        "/api/context": { organization: "lab" },
        "/api/organizations/lab/apps": [],
        "/mcp/whoami": { organization: null, access: { kind: "all" }, mode: "browser" },
        [path]: fixedAnswer(401, {
          _tag: "PrivateHostError",
          message: `private response for ${apiKey}`,
          recovery: { action: "private action", instructions: "private instructions" },
        }),
      });
      const cli = yield* openTestCli({ host: host.url });
      yield* cli.saveToolsSession(host.url, Redacted.make(apiKey));
      expect((yield* cli.run(["apps", "list"])).exitCode).toBe(0);
      expect((yield* cli.run(["whoami"])).exitCode).toBe(0);

      const result = yield* cli.run(appsCall);
      expect(result.exitCode).toBe(1);
      const { error } = yield* Schema.decodeUnknownEffect(Printed)(result.rawStdout);
      expect(error.code).toBe("CallCredentialRejected");
      expect(error.status).toBe(401);
      expect(error.details).toBeUndefined();
      expect(error.message).toContain("direct REST tool call");
      expect(error.message).toContain("invalid or expired");
      expect(error.message).toContain("OAuth grant may");
      expect(result.stderr).toContain(error.message);
      expect(result.stderr).toContain("Code: CallCredentialRejected (HTTP 401)");
      for (const output of [result.rawStdout, result.stderr]) {
        expect(output).toContain("executor mcp");
        expect(output).not.toContain(apiKey);
        expect(output).not.toMatch(/private|NotSignedIn/i);
      }
      expect(yield* host.requested).toEqual([
        "GET /api/context",
        "GET /api/organizations/lab/apps",
        "GET /mcp/whoami",
        `POST ${path}`,
      ]);

      yield* host.answer(path, "probe-ok");
      const success = yield* cli.run(appsCall);
      expect(success.exitCode).toBe(0);
      expect(success.rawStdout.trim()).toBe('"probe-ok"');
    }),
  "apps-call-sign-in-boundaries": () =>
    Effect.gen(function* () {
      const host = yield* startFixedServer({
        "/api/apps": fixedAnswer(401, "lookup refused", plainText),
        "/v1/tools/call": fixedAnswer(403, "call forbidden", plainText),
      });
      const cli = yield* openTestCli({ host: host.url });
      const missing = yield* cli.run(appsCall);
      expect(missing.exitCode).toBe(1);
      const { error } = yield* Schema.decodeUnknownEffect(Printed)(missing.rawStdout);
      expect(error).toMatchObject({ code: "NotSignedIn", status: 401 });
      expect(error.message).toContain("executor login");
      expect(missing.stderr).toContain("Code: NotSignedIn (HTTP 401)");
      expect(yield* host.requested).toEqual([]);

      const local = { environment: { EXECUTOR_API_KEY: apiKey } };
      const lookup = yield* cli.run(["apps", "call", "--app", "lab", "--tool", "lab_tool"], local);
      expect(lookup.exitCode).toBe(1);
      expect(lookup.stderr).toContain("Code: NotSignedIn (HTTP 401)");
      const forbidden = yield* cli.run(appsCall, local);
      expect(forbidden.exitCode).toBe(1);
      expect(forbidden.stderr).toContain("Code: Forbidden (HTTP 403)");
      expect(yield* host.requested).toEqual(["GET /api/apps", "POST /v1/tools/call"]);
    }),
  "apps-call-version-changed": () =>
    Effect.gen(function* () {
      const path = "/api/organizations/lab/apps/app_lab/tools/call";
      const host = yield* startFixedServer({
        [path]: fixedAnswer(409, {
          _tag: "ToolCallVersionChanged",
          app: "app_lab",
          version: "dpl_lab",
          tool: "lab_tool",
          message: "This release's active build changed before dispatch.",
          recovery: {
            action: "Send a new tool request.",
            instructions: "Check the active build first.",
          },
        }),
      });
      const cli = yield* openTestCli({ host: host.url });
      const result = yield* cli.run([...appsCall, "--organization", "lab"], {
        environment: { EXECUTOR_ACCESS_TOKEN: apiKey },
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Code: ToolCallVersionChanged (HTTP 409)");
      expect(result.stderr).toContain("Nothing ran, so repeating the call is safe.");
      expect(JSON.parse(result.rawStdout)).toMatchObject({
        error: {
          code: "ToolCallVersionChanged",
          status: 409,
          recovery: {
            action: "Try the call again.",
            instructions: expect.stringContaining("Nothing ran"),
          },
        },
      });
      expect(yield* host.requested).toEqual([`POST ${path}`]);
    }),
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
      expect(failure).toEqual(unexpected("/v1/tools/call", diagnostic));
      expect(result.stderr).toContain("Code: UnexpectedStatus (HTTP 502)");
      expect(result.stderr).toContain(`The host said: ${diagnostic}`);
    }),
  "apps-call-quotes-bounded-text": () =>
    Effect.gen(function* () {
      const body = `\u001b[1;31mBad gateway\u001b[0m\r\n\tapp said:\u0000 retry with Bearer ${apiKey}\u0007 or ${apiKey}\u202e ${"x".repeat(2_000)}`;
      const { result, failure } = yield* failingHost(
        fixedAnswer(502, body, { raw: true, contentType: "text/plain; charset=utf-8" }),
        appsCall,
      );
      const diagnostic = failure.details?.diagnostic ?? "";
      expect(result.exitCode).toBe(1);
      expect(failure.code).toBe("UnexpectedStatus");
      expect(failure.status).toBe(502);
      expect(
        diagnostic.startsWith(
          "Bad gateway app said: retry with Bearer <redacted> or <redacted> xxx",
        ),
      ).toBe(true);
      expect(diagnostic.endsWith("x…")).toBe(true);
      expect(Array.from(diagnostic)).toHaveLength(500);
      expect(diagnostic).not.toMatch(/[\p{Cc}\p{Cf}]/u);
      expect(result.rawStdout).not.toContain(apiKey);
      expect(result.stderr).not.toContain(apiKey);
      const gateway = yield* failingHost(
        fixedAnswer(502, "[GATEWAY] upstream connect error", plainText),
        appsCall,
      );
      expect(gateway.failure).toEqual(
        unexpected("/v1/tools/call", "[GATEWAY] upstream connect error"),
      );
    }),
  "apps-call-cleans-tagged-error": () =>
    Effect.gen(function* () {
      const { result, failure } = yield* failingHost(
        fixedAnswer(502, {
          _tag: "ToolCallFailed",
          message: `the app echoed ${apiKey.slice(0, 14)}\u0000${apiKey.slice(14)} and \u001b[31mfailed\u001b[0m`,
          recovery: { action: "Retry.", instructions: "Check the app." },
        }),
        appsCall,
      );
      expect(result.exitCode).toBe(1);
      expect(failure).toEqual({
        code: "ToolCallFailed",
        status: 502,
        message: "the app echoed <redacted> and failed",
      });
      expect(result.rawStdout).not.toContain(apiKey.slice(0, 14));
      expect(result.stderr).not.toContain(apiKey.slice(0, 14));
    }),
  "apps-call-redacts-at-the-limit": () =>
    Effect.gen(function* () {
      const { result, failure } = yield* failingHost(
        fixedAnswer(502, {
          jsonrpc: "2.0",
          id: 1,
          error: {
            code: -32603,
            message: `${"y".repeat(470)} ${apiKey.slice(0, 14)}\u0000${apiKey.slice(14)} tail`,
          },
        }),
        appsCall,
      );
      const diagnostic = failure.details?.diagnostic ?? "";
      expect(result.exitCode).toBe(1);
      expect(diagnostic).toBe(`JSON-RPC error -32603: ${"y".repeat(470)} <reda…`);
      expect(result.rawStdout).not.toContain("lab-k");
      expect(result.stderr).not.toContain("lab-k");
    }),
  "apps-call-redacts-sent-keys-and-cookies": () =>
    Effect.gen(function* () {
      const shortKey = "k\t7";
      const synthetic = [
        "c00k1e-v4lue",
        "s3t-c00k1e",
        "r3fresh-t0ken",
        "cl1ent-s3cret",
        "acc3ss-t0ken",
        "pr0xy-cr3d",
        "x4pi-k3y",
      ];
      const { result, failure } = yield* failingHost(
        fixedAnswer(502, {
          message: [
            `denied for ${shortKey}; Cookie: session=c00k1e-v4lue; theme=dark`,
            "Set-Cookie: sid=s3t-c00k1e",
            "refresh_token=r3fresh-t0ken&client_secret=cl1ent-s3cret access_token: acc3ss-t0ken",
            "Proxy-Authorization: Digest pr0xy-cr3d",
            "x-api-key: x4pi-k3y",
          ].join("\n"),
        }),
        appsCall,
        shortKey,
      );
      expect(result.exitCode).toBe(1);
      expect(failure).toEqual(
        unexpected("/v1/tools/call", "denied for <redacted>; Cookie: <redacted>"),
      );
      for (const value of synthetic) {
        expect(result.rawStdout).not.toContain(value);
        expect(result.stderr).not.toContain(value);
      }
    }),
  "apps-call-fails-closed-on-recoverable-credential": () =>
    Effect.gen(function* () {
      const answers = [
        fixedAnswer(502, {
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32603, message: `echoed ${apiKey.slice(0, 12)}\n${apiKey.slice(12)}` },
        }),
        fixedAnswer(502, `echoed ${apiKey.slice(0, 12)}\t${apiKey.slice(12)}`, plainText),
        fixedAnswer(502, `echoed ${apiKey.replaceAll("-", "%2D")}`, plainText),
        fixedAnswer(
          502,
          `echoed ${apiKey.replace("-", "&#45;").replace("-", "&#x2D;")}`,
          plainText,
        ),
      ];
      for (const answer of answers) {
        const { result, failure } = yield* failingHost(answer, appsCall);
        expect(failure).toEqual({
          code: "UnexpectedStatus",
          status: 502,
          message:
            "The host answered POST /v1/tools/call with HTTP 502, which this command does not expect.",
        });
        expect(result.stderr).not.toContain(apiKey.slice(12));
      }
    }),
  "apps-call-fails-closed-on-encoded-separators": () =>
    Effect.gen(function* () {
      for (const separator of [
        "%E2%80%8B",
        "%C2%A0",
        "&Tab;",
        "&NewLine;",
        "&nbsp;",
        "&constructor;",
        "&toString;",
        "&#99999999;",
      ]) {
        const { result, failure } = yield* failingHost(
          fixedAnswer(
            502,
            `echoed ${apiKey.slice(0, 12)}${separator}${apiKey.slice(12)}`,
            plainText,
          ),
          appsCall,
        );
        expect(failure).toEqual({
          code: "UnexpectedStatus",
          status: 502,
          message:
            "The host answered POST /v1/tools/call with HTTP 502, which this command does not expect.",
        });
        expect(result.stderr).not.toContain(apiKey.slice(12));
      }
    }),
  "calls-withhold-ambiguous-encodings": () =>
    Effect.gen(function* () {
      const key = `${apiKey}?x`;
      for (const [args, path] of [
        [appsCall, "/v1/tools/call"],
        [toolsCall, "/mcp"],
      ] as const) {
        for (const echo of [
          key.replace("?", "&quest;"),
          key.replace("-", "\\u002D"),
          key.replace("-", "%252D"),
          "bGFiLWtleS01ZjBjMmQ5ZTdhNDE/eA==",
          "bGFiLWtleS01ZjBjMmQ5ZTdhNDE_eA",
        ]) {
          const { result, failure } = yield* failingHost(
            fixedAnswer(502, `upstream echoed ${echo}`, plainText),
            args,
            key,
          );
          expect(result.exitCode).toBe(1);
          expect(failure).toEqual({
            code: "UnexpectedStatus",
            status: 502,
            message: `The host answered POST ${path} with HTTP 502, which this command does not expect.`,
          });
          expect(result.rawStdout).not.toContain(echo);
          expect(result.stderr).toContain("HTTP 502");
          expect(result.stderr).not.toContain(echo);
          expect(result.stderr).not.toContain("The host said:");
        }
        const title = "R&D &amp; 75% busy! &lt;retry&gt; &quot;now&quot; &apos;ok&apos; %20 YWJj";
        const { failure } = yield* failingHost(
          fixedAnswer(502, `<html><title>${title}</title></html>`, {
            raw: true,
            contentType: "text/html",
          }),
          args,
          key,
        );
        expect(failure).toEqual(unexpected(path, title));
      }
    }),
  "apps-call-classifies-json-before-masking": () =>
    Effect.gen(function* () {
      const { failure } = yield* failingHost(
        fixedAnswer(502, { attempt: 1, busy: true }),
        appsCall,
        "true}",
      );
      expect(failure).toEqual({
        code: "UnexpectedStatus",
        status: 502,
        message:
          "The host answered POST /v1/tools/call with HTTP 502, which this command does not expect.",
      });
    }),
  "apps-call-redacts-header-lines-and-quoted-fields": () =>
    Effect.gen(function* () {
      const cookie = yield* failingHost(
        fixedAnswer(
          502,
          "upstream said Cookie: <redacted>session=s3cr3t-x\nstill failing",
          plainText,
        ),
        appsCall,
      );
      expect(cookie.failure).toEqual(
        unexpected("/v1/tools/call", "upstream said Cookie: <redacted>"),
      );
      expect(cookie.result.stderr).not.toContain("s3cr3t-x");
      const password = yield* failingHost(
        fixedAnswer(502, {
          message:
            'login failed for {"user": "lab", "password": "correct horse battery staple"} retry',
        }),
        appsCall,
      );
      expect(password.failure).toEqual(
        unexpected("/v1/tools/call", 'login failed for {"user": "lab", "password": <redacted>'),
      );
      for (const word of ["correct", "horse", "battery", "staple"]) {
        expect(password.result.rawStdout).not.toContain(word);
        expect(password.result.stderr).not.toContain(word);
      }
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
          { raw: true, contentType: "application/problem+json" },
        ),
        toolsCall,
      );
      expect(result.exitCode).toBe(1);
      expect(failure).toEqual(
        unexpected("/mcp", "Bad Gateway: The app's MCP server did not answer."),
      );
      const notModified = yield* failingHost(fixedAnswer(304, ""), toolsCall);
      expect(notModified.failure).toEqual({
        code: "UnexpectedStatus",
        status: 304,
        message: "The host answered POST /mcp with HTTP 304, which this command does not expect.",
      });
    }),
  "call-discards-oversized-chunked-answer": () =>
    Effect.gen(function* () {
      // external: Node uses chunked transfer when writeHead sends HTTP/1.1 headers before the body.
      const bodyAtLimit = "the upstream failed".padEnd(65_536);
      for (const [args, path] of [
        [appsCall, "/v1/tools/call"],
        [toolsCall, "/mcp"],
      ] as const) {
        const within = yield* failingHost(fixedAnswer(502, bodyAtLimit, plainText), args);
        expect(within.failure).toEqual(unexpected(path, "the upstream failed"));
        const oversized = yield* failingHost(fixedAnswer(502, `${bodyAtLimit}.`, plainText), args);
        expect(oversized.result.exitCode).toBe(1);
        expect(oversized.failure).toEqual({
          code: "UnexpectedStatus",
          status: 502,
          message: `The host answered POST ${path} with HTTP 502, which this command does not expect.`,
        });
      }
    }),
  "mcp-states-host-error-detail": () =>
    Effect.gen(function* () {
      const host = yield* startFixedServer({ "/mcp": initialized });
      const cli = yield* openTestCli({ host: host.url, apiKey: Redacted.make(apiKey) });
      const client = yield* cli.mcp(["mcp"]);
      expect(client.connected).toBe(true);
      yield* host.answer(
        "/mcp",
        fixedAnswer(502, `\u001b[31mUpstream failed\u001b[0m. Key was ${apiKey}.`, plainText),
      );
      const quoted = yield* client.call("ping", {}).pipe(Effect.flip);
      expect(quoted.detail).toBe(
        "MCP error -32603: Executor answered HTTP 502. The host said: Upstream failed. Key was <redacted>.",
      );
      for (const escape of ["%2D", "%252D"]) {
        yield* host.answer(
          "/mcp",
          fixedAnswer(
            502,
            `Upstream failed. Key was ${apiKey.replaceAll("-", escape)}.`,
            plainText,
          ),
        );
        const withheld = yield* client.call("ping", {}).pipe(Effect.flip);
        expect(withheld.detail).toBe("MCP error -32603: Executor answered HTTP 502.");
      }
      yield* client.close;
    }),
  "access-token-refusal-redacts": () =>
    Effect.gen(function* () {
      const token = "lab-access-token-3e9a71c40b5d";
      const host = yield* startFixedServer({});
      yield* host.answer("/.well-known/oauth-protected-resource/mcp", {
        resource: `${host.url}/mcp`,
        authorization_servers: [host.url],
      });
      yield* host.answer("/.well-known/oauth-authorization-server", {
        issuer: host.url,
        token_endpoint: `${host.url}/token`,
        registration_endpoint: `${host.url}/register`,
      });
      yield* host.answer(
        "/mcp",
        fixedAnswer(403, {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32001,
            message: "Forbidden",
            data: {
              code: "McpForbidden",
              message: `The credential ${token} does not name an organization.`,
              recovery: {
                action: `Send X-Executor-Organization with Bearer ${token}.`,
                instructions: `Retry without ${token}.`,
              },
            },
          },
        }),
      );
      const cli = yield* openTestCli({ host: host.url });
      const environment = { EXECUTOR_ACCESS_TOKEN: token };
      const Refused = Schema.fromJsonString(
        Schema.Struct({
          error: Schema.Struct({
            code: Schema.String,
            status: Schema.Number,
            message: Schema.String,
            recovery: Schema.Struct({ action: Schema.String, instructions: Schema.String }),
          }),
        }),
      );
      for (const args of [
        ["describe", "tools.lab.ping"],
        ["call", "tools.lab.ping", "--organization", "lab"],
        ["execute", "--code", "return 1", "--organization", "lab"],
        ["resume", "apr_lab", "--action", "accept", "--organization", "lab"],
      ]) {
        const result = yield* cli.run(args, { environment });
        const shown = result.rawStdout + result.stderr;
        expect(shown.includes(token)).toBe(false);
        expect(result.exitCode).toBe(1);
        const { error } = yield* Schema.decodeUnknownEffect(Refused)(result.rawStdout);
        expect(error.code).toBe("McpForbidden");
        expect(error.status).toBe(403);
        expect(error.message.startsWith("The credential <redacted> does not name")).toBe(true);
        expect(error.recovery.action).toBe("Send X-Executor-Organization with Bearer <redacted>.");
        expect(error.recovery.instructions).toBe("Retry without <redacted>.");
        expect(result.stderr.includes(`Error: ${error.message}`)).toBe(true);
      }
    }),
  "local-server-refuses-organization": () =>
    Effect.gen(function* () {
      const cli = yield* openTestCli({});
      for (const args of [
        ["describe", "tools.lab.ping"],
        ["call", "tools.lab.ping"],
        ["execute", "--code", "return 1"],
        ["resume", "apr_lab", "--action", "accept"],
      ]) {
        const result = yield* cli.run([...args, "--organization", "lab"]);
        expect(result.exitCode).toBe(1);
        expect(yield* Schema.decodeUnknownEffect(Printed)(result.rawStdout)).toEqual({
          error: {
            code: "InputInvalid",
            message:
              "--organization works only with EXECUTOR_ACCESS_TOKEN or a sign-in to a hosted Executor, not with the local server or EXECUTOR_API_KEY.",
          },
        });
      }
    }),
  "mcp-withholds-excerpts-after-rotation": () =>
    Effect.gen(function* () {
      const host = yield* startFixedServer({ "/mcp": initialized });
      const cli = yield* openTestCli({ host: host.url });
      yield* cli.saveToolsSession(host.url, Redacted.make(apiKey));
      const client = yield* cli.mcp(["mcp"]);
      expect(client.connected).toBe(true);
      yield* host.answer("/mcp", fixedAnswer(502, "Upstream failed.", plainText));
      const before = yield* client.call("ping", {}).pipe(Effect.flip);
      expect(before.detail).toBe(
        "MCP error -32603: Executor answered HTTP 502. The host said: Upstream failed.",
      );
      yield* cli.saveToolsSession(host.url, Redacted.make("lab-replacement-key"));
      yield* host.answer(
        "/mcp",
        fixedAnswer(502, `Upstream failed. Key was ${apiKey}.`, plainText),
      );
      const after = yield* client.call("ping", {}).pipe(Effect.flip);
      expect(after.detail).toBe("MCP error -32603: Executor answered HTTP 502.");
      yield* client.close;
    }),
  "mcp-withholds-excerpts-after-startup-rotation": () =>
    Effect.gen(function* () {
      for (const probe of [
        { organization: null, access: { kind: "all" }, mode: "browser" },
        fixedAnswer(404, {}),
        fixedAnswer(503, {}),
      ]) {
        const host = yield* startFixedServer({ "/mcp": initialized, "/mcp/whoami": probe });
        const cli = yield* openTestCli({ host: host.url });
        yield* cli.saveToolsSession(host.url, Redacted.make(apiKey));
        const held = yield* host.hold("/mcp/whoami");
        const connecting = yield* cli.mcp(["mcp"]).pipe(Effect.forkChild);
        const reached = yield* Effect.raceFirst(
          held.arrived.pipe(Effect.as(true)),
          Fiber.join(connecting).pipe(Effect.as(false)),
        );
        expect(reached).toBe(true);
        yield* cli.saveToolsSession(host.url, Redacted.make("lab-replacement-key"));
        yield* held.release;
        const client = yield* Fiber.join(connecting);
        expect(client.connected).toBe(true);
        yield* host.answer(
          "/mcp",
          fixedAnswer(502, `Upstream failed. Key was ${apiKey}.`, plainText),
        );
        const refused = yield* client.call("ping", {}).pipe(Effect.flip);
        expect(refused.detail).toBe("MCP error -32603: Executor answered HTTP 502.");
        const closed = yield* client.close;
        expect(closed.stderr).not.toContain(apiKey);
      }
    }),
  "apps-call-preserves-tool-call-failed-details": () =>
    Effect.gen(function* () {
      const structuredBody = {
        _tag: "ToolCallFailed",
        app: "app_lab",
        version: "dpl_lab",
        tool: "lab_tool",
        reason: "The app threw Error: rate limit exceeded",
        failure: {
          source: "app",
          errorName: "Error",
          message: "rate limit exceeded",
        },
        message: "The app threw Error: rate limit exceeded",
        recovery: {
          action: "Check the error.",
          instructions: "Inspect the app failure.",
        },
      };
      const host = yield* startFixedServer({}, { otherwise: fixedAnswer(502, structuredBody) });
      const cli = yield* openTestCli({ host: host.url, apiKey: Redacted.make(apiKey) });

      const appsResult = yield* cli.run(appsCall);
      expect(appsResult.exitCode).toBe(1);
      expect(JSON.parse(appsResult.rawStdout)).toMatchObject({
        error: {
          code: "ToolCallFailed",
          status: 502,
          message: "The app threw Error: rate limit exceeded",
          recovery: {
            action: expect.stringContaining("Read the error"),
            instructions: expect.stringContaining("app’s tool"),
          },
          details: {
            app: "app_lab",
            version: "dpl_lab",
            tool: "lab_tool",
            reason: "The app threw Error: rate limit exceeded",
            failure: {
              source: "app",
              errorName: "Error",
              message: "rate limit exceeded",
            },
          },
        },
      });
      expect(appsResult.stderr).toContain("Code: ToolCallFailed (HTTP 502)");
      expect(appsResult.stderr).toContain("rate limit exceeded");

      const callResult = yield* cli.run(toolsCall);
      expect(callResult.exitCode).toBe(1);
      expect(JSON.parse(callResult.rawStdout)).toMatchObject({
        error: {
          code: "ToolCallFailed",
          status: 502,
          message: "The app threw Error: rate limit exceeded",
          recovery: {
            action: "Check the error.",
            instructions: "Inspect the app failure.",
          },
          details: {
            app: "app_lab",
            version: "dpl_lab",
            tool: "lab_tool",
            reason: "The app threw Error: rate limit exceeded",
            failure: {
              source: "app",
              errorName: "Error",
              message: "rate limit exceeded",
            },
          },
        },
      });
      expect(callResult.stderr).toContain("Code: ToolCallFailed (HTTP 502)");
      expect(callResult.stderr).toContain("Next step: Check the error.");

      const echoedAppsHost = yield* startFixedServer(
        {},
        {
          otherwise: fixedAnswer(502, {
            ...structuredBody,
            reason: `The app threw Error: echoed ${apiKey}`,
            failure: {
              source: "app",
              errorName: "Error",
              message: `echoed ${apiKey}`,
            },
            message: `The app threw Error: echoed ${apiKey}`,
          }),
        },
      );
      const echoedAppsCli = yield* openTestCli({
        host: echoedAppsHost.url,
        apiKey: Redacted.make(apiKey),
      });
      const redactedApps = yield* echoedAppsCli.run(appsCall);
      expect(redactedApps.exitCode).toBe(1);
      expect(JSON.parse(redactedApps.rawStdout)).toMatchObject({
        error: {
          code: "ToolCallFailed",
          status: 502,
          message: "The app threw Error: echoed <redacted>",
          details: {
            reason: "The app threw Error: echoed <redacted>",
            failure: { message: "echoed <redacted>" },
          },
        },
      });
      expect(redactedApps.rawStdout + redactedApps.stderr).not.toContain(apiKey);

      const recoverableAppsHost = yield* startFixedServer(
        {},
        {
          otherwise: fixedAnswer(502, {
            ...structuredBody,
            reason: "The app threw Error: failed",
            failure: {
              source: "app",
              errorName: "Error",
              message: `echoed ${apiKey.replaceAll("-", "%2D")}`,
            },
            message: "The app threw Error: failed",
          }),
        },
      );
      const recoverableAppsCli = yield* openTestCli({
        host: recoverableAppsHost.url,
        apiKey: Redacted.make(apiKey),
      });
      const closedApps = yield* recoverableAppsCli.run(appsCall);
      expect(closedApps.exitCode).toBe(1);
      expect(JSON.parse(closedApps.rawStdout)).toEqual({
        error: {
          code: "UnexpectedStatus",
          status: 502,
          message:
            "The host answered POST /v1/tools/call with HTTP 502, which this command does not expect.",
          recovery: {
            action: "Retry. If it persists, report the command and this status.",
            instructions: expect.stringContaining("read the app's state"),
          },
        },
      });
      expect(closedApps.rawStdout + closedApps.stderr).not.toContain(apiKey.slice(12));

      const leakedHost = yield* startFixedServer(
        {},
        {
          otherwise: fixedAnswer(502, {
            ...structuredBody,
            failure: {
              source: "app",
              errorName: "Error",
              message: `echoed ${apiKey.replaceAll("-", "%2D")}`,
            },
          }),
        },
      );
      const leakedCli = yield* openTestCli({ host: leakedHost.url, apiKey: Redacted.make(apiKey) });
      const leaked = yield* leakedCli.run(toolsCall);
      expect(leaked.exitCode).toBe(1);
      expect(JSON.parse(leaked.rawStdout)).toEqual({
        error: {
          code: "UnexpectedStatus",
          status: 502,
          message: "The host answered POST /mcp with HTTP 502, which this command does not expect.",
          recovery: {
            action: "Retry. If it persists, report the command and this status.",
            instructions: expect.stringContaining("read the app's state"),
          },
        },
      });
      expect(leaked.rawStdout + leaked.stderr).not.toContain(apiKey.slice(12));
    }),
  "not-signed-in-preserves-explicit-host": () =>
    Effect.gen(function* () {
      const host = yield* startFixedServer({
        "/api/apps": fixedAnswer(403, {
          _tag: "AppAccessDenied",
          reason: "authentication",
          message: "This request is not authenticated for app management.",
        }),
      });
      const cli = yield* openTestCli({});
      const expectedLogin = `executor login --host ${host.url}`;
      for (const [args, expectLegacyCopy] of [
        [["apps", "list", "--host", host.url], true],
        [[...appsCall, "--host", host.url], true],
        [[...toolsCall, "--host", host.url], false],
      ] as const) {
        const result = yield* cli.run(args);
        expect(result.exitCode).toBe(1);
        expect(JSON.parse(result.rawStdout)).toMatchObject({
          error: {
            code: "NotSignedIn",
            status: 401,
            message: expect.stringContaining(
              expectLegacyCopy ? "Run executor login," : expectedLogin,
            ),
            recovery: {
              action: expect.stringContaining(expectedLogin),
              instructions: expect.stringContaining(expectedLogin),
            },
          },
        });
        expect(result.stderr).toContain("Code: NotSignedIn (HTTP 401)");
        expect(result.stderr).toContain("Next step: Run executor login --host http://<loopback>.");
      }

      const denied = yield* cli.run(["apps", "list", "--host", host.url], {
        environment: { EXECUTOR_API_KEY: apiKey },
      });
      expect(denied.exitCode).toBe(1);
      expect(JSON.parse(denied.rawStdout)).toMatchObject({
        error: {
          code: "NotSignedIn",
          status: 403,
          message: expect.stringContaining("Run executor login,"),
          recovery: {
            action: expect.stringContaining(expectedLogin),
            instructions: expect.stringContaining(expectedLogin),
          },
        },
      });

      for (const [invalidHost, forbiddenFragment] of [
        ["http://127.0.0.1:9/", "http://127.0.0.1:9/"],
        ["https://bob:hunter2@executor.example.com", "hunter2"],
        ["https://executor.example.com; touch /tmp/pwn", "/tmp/pwn"],
        ["https://a$(id)", "$(id)"],
        ["https://a.com;id", ";id"],
      ] as const) {
        const rejected = yield* cli.run(["apps", "list", "--host", invalidHost]);
        expect(rejected.exitCode).toBe(1);
        expect(JSON.parse(rejected.rawStdout)).toMatchObject({
          error: {
            code: "LoginFailed",
            details: { reason: "host" },
          },
        });
        expect(rejected.rawStdout + rejected.stderr).not.toContain(forbiddenFragment);
        expect(rejected.rawStdout + rejected.stderr).not.toContain(invalidHost);
      }
    }),
  "call-states-delivery": () =>
    Effect.gen(function* () {
      const Stated = Schema.fromJsonString(
        Schema.Struct({
          error: Schema.Struct({ code: Schema.String, delivery: Schema.optional(Schema.String) }),
        }),
      );
      const failed = {
        _tag: "ToolCallFailed",
        app: "app_lab",
        version: "dpl_lab",
        tool: "lab_tool",
        reason: "The tool call failed",
        message: "The tool call failed",
        recovery: { action: "Check the error.", instructions: "Inspect the failure." },
      };
      const run = (body: object, args: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const host = yield* startFixedServer({}, { otherwise: fixedAnswer(502, body) });
          const cli = yield* openTestCli({ host: host.url, apiKey: Redacted.make(apiKey) });
          const result = yield* cli.run(args);
          expect(result.exitCode).toBe(1);
          const { error } = yield* Schema.decodeUnknownEffect(Stated)(result.rawStdout);
          return { error, stderr: result.stderr };
        });
      const notSentLine =
        "Delivery: not_sent (no tool call was sent, so there is nothing to check before a retry)";
      const unknownLine =
        "Delivery: unknown_outcome (the call may have reached the tool; check its current state before repeating a write)";

      for (const args of [appsCall, toolsCall]) {
        const notSent = yield* run({ ...failed, notSent: true, delivery: "not_sent" }, args);
        expect(notSent.error).toEqual({ code: "ToolCallFailed", delivery: "not_sent" });
        expect(notSent.stderr).toContain(notSentLine);

        const unknown = yield* run(
          { ...failed, mayHaveWritten: true, delivery: "unknown_outcome" },
          args,
        );
        expect(unknown.error).toEqual({ code: "ToolCallFailed", delivery: "unknown_outcome" });
        expect(unknown.stderr).toContain(unknownLine);

        const answered = yield* run(
          {
            ...failed,
            reason: "The app threw Error: rate limit exceeded",
            failure: { source: "app", errorName: "Error", message: "rate limit exceeded" },
          },
          args,
        );
        expect(answered.error).toEqual({ code: "ToolCallFailed" });
        expect(answered.stderr).not.toContain("Delivery:");
      }

      const unknownValue = yield* run(
        {
          ...failed,
          failure: { source: "app", errorName: "Error", message: "rate limit exceeded" },
          delivery: "delivered",
        },
        toolsCall,
      );
      expect(unknownValue.error).toEqual({ code: "ToolCallFailed" });
      expect(unknownValue.stderr).not.toContain("Delivery:");
    }),
});
