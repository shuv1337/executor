import { expect } from "@effect/vitest";
import { fixedAnswer, openTestCli, startFixedServer, tests } from "@executor-js/lab";
import { Effect, Fiber, Redacted, Schema } from "effect";
import declarations from "./cli-mcp-sign-in-lapse.verifies.ts";

const savedToken = "lab-saved-sign-in-credential";
const pastedToken = "lab-pasted-access-credential";
const rotatedToken = "lab-rotated-sign-in-credential";
const echoed = "private host response";
const rejected = (token: string) => fixedAnswer(401, { message: `${echoed}: ${token}` });
const args = (host: string) => ["mcp", "--host", host];
const login = (host: string) => `executor login --host ${host}`;
const shownHost = "http://<loopback>";
const initialized = {
  jsonrpc: "2.0",
  id: 0,
  result: {
    protocolVersion: "2025-11-25",
    serverInfo: { name: "lab", version: "1" },
    capabilities: { tools: {} },
  },
};

const toolResult = (id: number) => ({
  jsonrpc: "2.0",
  id,
  result: { content: [{ type: "text", text: "pong" }], structuredContent: { ok: true } },
});
const rpcMethod = (method: string) => Schema.is(Schema.Struct({ method: Schema.Literal(method) }));

const fixture = Effect.gen(function* () {
  const host = yield* startFixedServer({
    "/mcp": initialized,
    "/mcp/whoami": { organization: null, access: { kind: "all" }, mode: "browser" },
  });
  const cli = yield* openTestCli({ host: host.url });
  return { host, cli };
});

const signedIn = Effect.gen(function* () {
  const { host, cli } = yield* fixture;
  yield* cli.saveToolsSession(host.url, Redacted.make(savedToken));
  return { host, cli };
});

const oauthMetadata = (host: Effect.Success<typeof fixture>["host"]) =>
  Effect.gen(function* () {
    yield* host.answer("/.well-known/oauth-protected-resource/mcp", {
      resource: `${host.url}/mcp`,
      authorization_servers: [host.url],
    });
    yield* host.answer("/.well-known/oauth-authorization-server", {
      issuer: host.url,
      token_endpoint: `${host.url}/token`,
      registration_endpoint: `${host.url}/register`,
    });
  });

const startupRefused = (result: {
  readonly exitCode: number;
  readonly rawStdout: string;
  readonly stderr: string;
}) => {
  expect(result.exitCode).toBe(1);
  expect(result.rawStdout).toBe("");
  expect(result.stderr.trim().split("\n")).toHaveLength(1);
  expect(result.stderr).toContain("NotSignedIn, HTTP 401");
  expect(result.stderr).toContain(login(shownHost));
};

const noSecrets = (text: string) => {
  for (const secret of [savedToken, pastedToken, rotatedToken, echoed])
    expect(text).not.toContain(secret);
};

tests(declarations, {
  "startup-refuses-stale-sign-in": () =>
    Effect.gen(function* () {
      const { host, cli } = yield* signedIn;
      yield* host.answer("/mcp/whoami", rejected(savedToken));
      const running = yield* cli.start(args(host.url));
      const advice = yield* running.stderrUntil(/`executor login --host ([^`]+)`/u);
      expect(advice?.[1] === host.url).toBe(true);
      const result = yield* running.result;
      startupRefused(result);
      expect(result.stderr).toContain(`Sign-in for ${shownHost} is missing or has lapsed`);
      noSecrets(result.stderr);

      const client = yield* cli.mcp(args(host.url));
      const closed = yield* client.close;
      expect(closed).toMatchObject({ connected: false, exitCode: 1 });
      expect(closed.stderr).toContain(login(shownHost));
      noSecrets(closed.stderr);
      expect(yield* host.requested).toEqual(["GET /mcp/whoami", "GET /mcp/whoami"]);

      yield* oauthMetadata(host);
      yield* host.answer("/mcp/whoami", rejected(pastedToken));
      const pasted = yield* cli.run(args(host.url), {
        environment: { EXECUTOR_ACCESS_TOKEN: pastedToken },
      });
      startupRefused(pasted);
      expect(pasted.stderr).toContain(`EXECUTOR_ACCESS_TOKEN for ${shownHost} was rejected`);
      expect(pasted.stderr).toContain("Update EXECUTOR_ACCESS_TOKEN");
      noSecrets(pasted.stderr);

      const accepted = yield* cli.mcp(args(host.url), {
        environment: { EXECUTOR_API_KEY: "lab-loopback-api-key" },
      });
      expect(accepted.connected).toBe(true);
      yield* accepted.close;
      expect(
        (yield* host.requested).filter((request) => request === "GET /mcp/whoami"),
      ).toHaveLength(3);
    }),
  "startup-refuses-missing-sign-in-without-stdout": () =>
    Effect.gen(function* () {
      const { host, cli } = yield* fixture;
      startupRefused(yield* cli.run(args(host.url)));
      expect(yield* host.requested).toEqual([]);

      yield* oauthMetadata(host);
      yield* cli.saveToolsSession(host.url, Redacted.make(savedToken), { expiresAt: 0 });
      yield* host.answer("/token", fixedAnswer(400, { error: "invalid_grant" }));
      startupRefused(yield* cli.run(args(host.url)));
      expect(yield* host.requested).toEqual([
        "GET /.well-known/oauth-protected-resource/mcp",
        "GET /.well-known/oauth-authorization-server",
        "POST /token",
      ]);

      yield* host.answer("/token", fixedAnswer(503, { error: "temporarily_unavailable" }));
      const unavailable = yield* cli.run(args(host.url));
      expect(unavailable).toMatchObject({ exitCode: 1, rawStdout: "" });
      expect(unavailable.stderr).toContain("HTTP 503");
      expect(unavailable.stderr).not.toContain("NotSignedIn");
    }),
  "startup-ignores-transient-and-unavailable-whoami": () =>
    Effect.gen(function* () {
      const { host, cli } = yield* signedIn;
      for (const status of [404, 503, 403, 200]) {
        yield* host.answer("/mcp/whoami", fixedAnswer(status, { message: "identity unavailable" }));
        const client = yield* cli.mcp(args(host.url));
        expect(client.connected).toBe(true);
        const closed = yield* client.close;
        expect(closed.stderr).not.toContain("NotSignedIn");
      }

      const { arrived } = yield* host.hold("/mcp/whoami");
      const starting = yield* cli.startMcp(args(host.url), { control: { keyring: "answers" } });
      const connecting = yield* starting.ready.pipe(Effect.forkChild);
      const reached = yield* Effect.raceFirst(
        arrived.pipe(Effect.as(true)),
        Fiber.join(connecting).pipe(Effect.as(false)),
      );
      expect(reached).toBe(true);
      expect((yield* starting.control.clock.advance(5_000)).woke).toEqual([5_000]);
      const client = yield* Fiber.join(connecting);
      expect(client.connected).toBe(true);
      const closed = yield* client.close;
      expect(closed.stderr).not.toContain("NotSignedIn");
    }),
  "startup-keyring-locked-stays-stderr-only": () =>
    Effect.gen(function* () {
      const { host, cli } = yield* signedIn;
      const running = yield* cli.start(args(host.url), { control: { keyring: "held" } });
      const { clock, keyring } = running.control;
      const held = yield* keyring.pending;
      const linux = process.platform === "linux";
      expect((yield* clock.advance(10_000)).woke).toEqual(linux ? [10_000] : []);
      if (!linux) {
        yield* keyring.release(held.id);
        yield* keyring.answers;
      }
      const result = yield* running.result;
      expect(result.rawStdout).toBe("");
      expect(result.stderr).not.toContain("NotSignedIn");
      expect(result.exitCode).toBe(linux ? 1 : 0);
      if (linux) {
        expect(result.stderr).toContain("Unlock your login keyring");
        expect(yield* host.requested).toEqual([]);
      }
    }),
  "mid-session-lapse-alerts-once-and-recovers": () =>
    Effect.gen(function* () {
      const { host, cli } = yield* signedIn;
      const client = yield* cli.mcp(args(host.url));
      expect(client.connected).toBe(true);
      yield* host.answer("/mcp", rejected(savedToken));
      const call = client.call("ping", {}).pipe(Effect.flip);
      const rejectedByHost = yield* call;
      const logout = yield* cli.run(["logout", "--host", host.url]);
      expect(logout.exitCode).toBe(0);
      const missingFromStore = yield* call;
      for (const failure of [rejectedByHost, missingFromStore]) {
        expect(failure.detail).toContain("MCP error -32603:");
        expect(failure.detail).toContain(
          `Sign-in for ${host.url} has lapsed (NotSignedIn, HTTP 401)`,
        );
        expect(failure.detail).toContain(login(host.url));
        noSecrets(failure.detail);
      }
      const alerts = yield* client.notifications;
      expect(alerts).toEqual([
        {
          level: "error",
          logger: "executor-mcp",
          data: {
            code: "NotSignedIn",
            status: 401,
            host: host.url,
            message: `Sign-in for ${host.url} has lapsed (NotSignedIn, HTTP 401).`,
            action: `Run \`${login(host.url)}\` in a terminal, then retry the request.`,
          },
        },
      ]);

      yield* cli.saveToolsSession(host.url, Redacted.make(rotatedToken));
      yield* host.answer("/mcp", toolResult(3));
      expect((yield* client.call("ping", {})).raw).toEqual({ ok: true });
      const restoring = yield* client.notifications;
      const restored = `Sign-in for ${host.url} restored.`;
      expect(restoring).toEqual([
        ...alerts,
        {
          level: "info",
          logger: "executor-mcp",
          data: { code: "SignInRestored", host: host.url, message: restored },
        },
      ]);
      const closed = yield* client.close;
      expect(closed.exitCode).toBe(0);
      expect(closed.stderr.match(/ALERT \[NotSignedIn\]/gu)).toHaveLength(1);
      expect(closed.stderr.split("\n")).toContain(
        `executor mcp: Sign-in for ${shownHost} restored.`,
      );
      noSecrets(closed.stderr + JSON.stringify(restoring));
    }),
  "pre-lapse-response-does-not-restore-sign-in": () =>
    Effect.gen(function* () {
      const { host, cli } = yield* signedIn;
      const initializedAtHost = yield* host.hold("/mcp", rpcMethod("notifications/initialized"));
      const client = yield* cli.mcp(args(host.url));
      expect(client.connected).toBe(true);
      yield* initializedAtHost.arrived;
      yield* initializedAtHost.release;

      yield* host.answer("/mcp", toolResult(1));
      const held = yield* host.hold("/mcp", rpcMethod("tools/call"));
      const older = yield* client.call("ping", {}).pipe(Effect.forkChild);
      yield* held.arrived;

      yield* host.answer("/mcp", rejected(savedToken));
      const call = client.call("ping", {}).pipe(Effect.flip);
      expect((yield* call).detail).toContain("NotSignedIn");
      expect(yield* client.notifications).toMatchObject([{ data: { code: "NotSignedIn" } }]);

      yield* held.release;
      expect((yield* Fiber.join(older)).raw).toEqual({ ok: true });
      expect((yield* call).detail).toContain("NotSignedIn");
      expect(yield* client.notifications).toMatchObject([{ data: { code: "NotSignedIn" } }]);

      yield* cli.saveToolsSession(host.url, Redacted.make(rotatedToken));
      yield* host.answer("/mcp", toolResult(4));
      expect((yield* client.call("ping", {})).raw).toEqual({ ok: true });
      expect(yield* client.notifications).toMatchObject([
        { data: { code: "NotSignedIn" } },
        { data: { code: "SignInRestored" } },
      ]);
      const closed = yield* client.close;
      expect(closed.stderr.match(/ALERT \[NotSignedIn\]/gu)).toHaveLength(1);
      expect(closed.stderr.match(/ restored\./gu)).toHaveLength(1);
    }),
  "mid-session-non-auth-errors-do-not-alert-lapse": () =>
    Effect.gen(function* () {
      const { host, cli } = yield* signedIn;
      const client = yield* cli.mcp(args(host.url));
      expect(client.connected).toBe(true);
      for (const status of [502, 403]) {
        yield* host.answer("/mcp", fixedAnswer(status, { message: "request refused" }));
        const refused = yield* client.call("ping", {}).pipe(Effect.flip);
        expect(refused.detail).toContain(`HTTP ${status}`);
        expect(refused.detail).not.toContain("NotSignedIn");
      }
      expect(yield* client.notifications).toEqual([]);
      const closed = yield* client.close;
      expect(closed.stderr).not.toContain("ALERT [NotSignedIn]");
    }),
});
