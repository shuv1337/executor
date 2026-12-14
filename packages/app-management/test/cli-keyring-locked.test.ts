import { expect } from "@effect/vitest";
import { fixedAnswer, openTestCli, startFixedServer, tests } from "@executor-js/lab";
import { Effect, Fiber, Redacted, Schema } from "effect";
import declarations from "./cli-keyring-locked.verifies.ts";

const linux = process.platform === "linux";
const signInReadsBeforeFirstCall = 3;
const unlock = "Unlock your login keyring";
const plainText = { raw: true, contentType: "text/plain" };

const Printed = Schema.fromJsonString(
  Schema.Struct({ error: Schema.Struct({ code: Schema.String, message: Schema.String }) }),
);

const signedIn = Effect.gen(function* () {
  const host = yield* startFixedServer(
    {
      "/mcp/whoami": { organization: null, access: { kind: "all" }, mode: "browser" },
      "/mcp": {
        jsonrpc: "2.0",
        id: 0,
        result: {
          protocolVersion: "2025-11-25",
          serverInfo: { name: "lab", version: "1" },
          capabilities: { tools: {} },
        },
      },
    },
    { recordBodies: true },
  );
  const cli = yield* openTestCli({ host: host.url });
  yield* cli.saveToolsSession(host.url, Redacted.make("lab-keyring-token"));
  return { host, cli };
});

const heldWhoami = Effect.gen(function* () {
  const { host, cli } = yield* signedIn;
  const running = yield* cli.start(["whoami"], { control: { keyring: "held" } });
  const { keyring, clock } = running.control;
  expect(yield* keyring.pending).toMatchObject({ method: "getPassword" });
  expect((yield* clock.advance(9_999)).woke).toEqual([]);
  expect((yield* clock.advance(1)).woke).toEqual(linux ? [10_000] : []);
  if (!linux) yield* keyring.release("1");
  return { host, cli, running };
});

tests(declarations, {
  "keyring-deadline-stops-whoami": () =>
    Effect.gen(function* () {
      const { host, cli, running } = yield* heldWhoami;
      const stopped = yield* running.result;
      if (linux) {
        expect(stopped.exitCode).toBe(1);
        const { error } = yield* Schema.decodeUnknownEffect(Printed)(stopped.rawStdout);
        expect(error.code).toBe("KeyringLocked");
        expect(error.message).toContain(unlock);
        expect(stopped.stderr).toContain(unlock);
        expect(`${stopped.rawStdout}${stopped.stderr}`).not.toContain("NotSignedIn");
        expect(yield* host.requested).toEqual([]);
      } else expect(stopped.exitCode).toBe(0);

      const again = yield* cli.run(["whoami"], { control: { keyring: "answers" } });
      expect(again.exitCode).toBe(0);
      expect(yield* host.requested).toEqual(
        linux ? ["GET /mcp/whoami"] : ["GET /mcp/whoami", "GET /mcp/whoami"],
      );
    }),
  "stuck-keyring-call-does-not-hold-exit": () =>
    Effect.gen(function* () {
      const { running } = yield* heldWhoami;
      const { nodeExitRan } = yield* running.control.keyring.ended;
      expect((yield* running.result).exitCode).toBe(linux ? 1 : 0);
      expect(nodeExitRan).toBe(false);
    }),
  "relay-answers-keyring-locked": () =>
    Effect.gen(function* () {
      const { host, cli } = yield* signedIn;
      const client = yield* cli.mcp(["mcp"], { control: { keyring: "answers" } });
      expect(client.connected).toBe(true);
      const { keyring, clock } = client.control;
      yield* keyring.answered(signInReadsBeforeFirstCall);
      const toolCalls = host.exchanges.pipe(
        Effect.map(
          (all) =>
            all.filter((exchange) =>
              JSON.stringify(exchange.requestBody ?? {}).includes('"tools/call"'),
            ).length,
        ),
      );
      yield* keyring.hold;
      const first = yield* client.call("ping", {}).pipe(Effect.flip, Effect.forkChild);
      const held = yield* keyring.pending;
      expect((yield* clock.advance(10_000)).woke).toEqual(linux ? [10_000] : []);
      if (linux) {
        expect((yield* Fiber.join(first)).detail).toContain(unlock);
        const second = yield* client.call("ping", {}).pipe(Effect.flip);
        expect(second.detail).toContain(unlock);
        expect(yield* keyring.calls).toHaveLength(1);
        expect(yield* toolCalls).toBe(0);
      }
      yield* host.answer("/mcp", fixedAnswer(502, "lab host reached", plainText));
      yield* keyring.release(held.id);
      yield* keyring.answers;
      const reached = linux
        ? yield* client.call("ping", {}).pipe(Effect.flip)
        : yield* Fiber.join(first);
      expect(reached.detail).toBe(
        "MCP error -32603: Executor answered HTTP 502. The host said: lab host reached",
      );
      expect(yield* toolCalls).toBe(1);
      yield* client.close;
    }),
});
