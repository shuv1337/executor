import { expect } from "@effect/vitest";
import {
  approvalBackend,
  inProcessMcp,
  makeControlledClock,
  routerBackend,
  tests,
} from "@executor-js/lab";
import { Clock, Deferred, Effect, Fiber, Queue, Schema, Stream } from "effect";
import declarations from "./call-heartbeat.verifies.ts";

const protocolVersion = "2025-11-25";
const Json = Schema.fromJsonString(Schema.Unknown);

const decodeSseData = (chunk: string) => {
  const dataLines = chunk
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trimStart());
  expect(dataLines.length).toBeGreaterThan(0);
  return Schema.decodeUnknownEffect(Json)(dataLines.at(-1)!);
};

interface StreamHeaders {
  readonly status: number;
  readonly contentType: string | null;
  readonly protocolVersion: string | null;
  readonly cacheControl: string | null;
}

const openStream = (
  client: Effect.Success<ReturnType<typeof inProcessMcp>>,
  body: object,
  headers: Readonly<Record<string, string>>,
) =>
  Effect.gen(function* () {
    const meta = yield* Deferred.make<StreamHeaders>();
    const chunks = yield* Queue.unbounded<string | "eof">();
    const cancel = yield* Deferred.make<void>();
    const fiber = yield* client
      .exchange(body, headers, (web) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(meta, {
            status: web.status,
            contentType: web.headers.get("content-type"),
            protocolVersion: web.headers.get("mcp-protocol-version"),
            cacheControl: web.headers.get("cache-control"),
          });
          if (web.body === null) {
            yield* Queue.offer(chunks, "eof");
            return;
          }
          yield* Stream.fromReadableStream({
            evaluate: () => web.body!,
            onError: (error) => error,
          }).pipe(
            Stream.decodeText,
            Stream.filter((chunk) => chunk.length > 0),
            Stream.interruptWhen(Deferred.await(cancel)),
            Stream.runForEach((chunk) => Queue.offer(chunks, chunk)),
            Effect.orDie,
            Effect.ensuring(Queue.offer(chunks, "eof")),
          );
        }),
      )
      .pipe(Effect.forkScoped);
    return {
      headers: Deferred.await(meta),
      next: Queue.take(chunks),
      disconnect: Deferred.succeed(cancel, undefined),
      done: Fiber.join(fiber),
    };
  });

const readJsonReply = (
  client: Effect.Success<ReturnType<typeof inProcessMcp>>,
  body: object,
  headers: Readonly<Record<string, string>>,
) =>
  client.exchange(body, headers, (web) =>
    Effect.map(
      Effect.promise(() => web.text()),
      (text) => ({
        status: web.status,
        contentType: web.headers.get("content-type"),
        protocolVersion: web.headers.get("mcp-protocol-version"),
        sessionId: web.headers.get("mcp-session-id"),
        text,
      }),
    ),
  );

const openSession = (client: Effect.Success<ReturnType<typeof inProcessMcp>>) =>
  Effect.gen(function* () {
    const opened = yield* readJsonReply(
      client,
      {
        id: 1,
        method: "initialize",
        params: {
          protocolVersion,
          capabilities: {},
          clientInfo: { name: "heartbeat-test", version: "1" },
        },
      },
      {},
    );
    expect(opened.status).toBe(200);
    expect(opened.contentType).toContain("application/json");
    const sessionId = opened.sessionId!;
    expect(sessionId).toBeTruthy();

    const sessionHeaders = {
      "mcp-session-id": sessionId,
      "mcp-protocol-version": protocolVersion,
    };
    const initialized = yield* client.exchange(
      { method: "notifications/initialized" },
      sessionHeaders,
      (web) => Effect.succeed({ status: web.status }),
    );
    expect(initialized.status).toBe(202);
    return sessionHeaders;
  });

class AccessUnavailable extends Schema.TaggedError<AccessUnavailable>()("AccessUnavailable", {
  message: Schema.String,
}) {}

class Rejected extends Schema.TaggedError<Rejected>()("ExecutionRejected", {
  message: Schema.String,
}) {}

type BeforeExecute = NonNullable<Parameters<typeof inProcessMcp>[0]["beforeExecute"]>;

tests(declarations, {
  "streaming-heartbeat": () =>
    Effect.gen(function* () {
      const clock = yield* makeControlledClock(1_800_000_000_000);
      yield* Effect.gen(function* () {
        let onCall: () => Effect.Effect<{
          readonly status: "completed";
          readonly value: Schema.Json;
        }> = () => Effect.succeed({ status: "completed", value: "fast" });
        let beforeExecuteGate: BeforeExecute = Effect.void;
        let failDiscovery = false;
        const baseBackend = {
          ...(yield* routerBackend(["mail"], () => "Work")),
          resolvesCallAccounts: () => Effect.succeed(true),
        };
        const client = yield* inProcessMcp({
          toolMode: Effect.succeed("legacy"),
          beforeExecute: Effect.suspend(() => beforeExecuteGate),
          backend: {
            ...baseBackend,
            startDiscovery: () =>
              failDiscovery
                ? Effect.fail(new AccessUnavailable({ message: "access check unavailable" }))
                : Effect.succeed({ authority: "rev-1", discovery: baseBackend }),
            discoveryAuthority: () => Effect.succeed("rev-1"),
            callTool: () => onCall(),
          },
        });

        const sessionHeaders = yield* openSession(client);

        const listed = yield* readJsonReply(
          client,
          { id: 2, method: "tools/list", params: {} },
          sessionHeaders,
        );
        expect(listed.status).toBe(200);
        expect(listed.contentType).toContain("application/json");
        expect(listed.text).toContain(
          "If a write call fails with a transport error or timeout, check state before retrying; the change may already have been applied.",
        );

        const missingSession = yield* readJsonReply(
          client,
          {
            id: 3,
            method: "tools/call",
            params: { name: "call", arguments: { calls: { path: "tools.mail.read", input: {} } } },
          },
          { "mcp-session-id": "unknown-session", "mcp-protocol-version": protocolVersion },
        );
        expect(missingSession.status).toBe(404);
        expect(missingSession.contentType).toContain("application/json");

        const jsonOnly = yield* readJsonReply(
          client,
          {
            id: 4,
            method: "tools/call",
            params: { name: "call", arguments: { calls: { path: "tools.mail.read", input: {} } } },
          },
          { ...sessionHeaders, accept: "application/json" },
        );
        expect(jsonOnly.status).toBe(406);
        expect(jsonOnly.contentType).toContain("application/json");

        failDiscovery = true;
        const unverifiedStart = yield* readJsonReply(
          client,
          {
            id: 10,
            method: "tools/call",
            params: { name: "call", arguments: { calls: { path: "tools.mail.read", input: {} } } },
          },
          sessionHeaders,
        );
        expect(unverifiedStart.status).toBe(200);
        expect(unverifiedStart.contentType).toContain("application/json");
        expect(unverifiedStart.protocolVersion).toBe(protocolVersion);
        expect(unverifiedStart.text).not.toContain(": keep-alive");
        expect(yield* Schema.decodeUnknownEffect(Json)(unverifiedStart.text)).toMatchObject({
          jsonrpc: "2.0",
          id: 10,
          result: { isError: true },
        });
        failDiscovery = false;

        beforeExecuteGate = Effect.fail(new Rejected({ message: "quota exceeded" }) as never);
        const rejectedBeforeExecute = yield* readJsonReply(
          client,
          {
            id: 11,
            method: "tools/call",
            params: {
              name: "execute",
              arguments: { code: "return await tools.mail.read({})" },
            },
          },
          sessionHeaders,
        );
        expect(rejectedBeforeExecute.status).toBe(200);
        expect(rejectedBeforeExecute.contentType).toContain("application/json");
        expect(rejectedBeforeExecute.protocolVersion).toBe(protocolVersion);
        expect(rejectedBeforeExecute.text).not.toContain(": keep-alive");
        expect(yield* Schema.decodeUnknownEffect(Json)(rejectedBeforeExecute.text)).toMatchObject({
          jsonrpc: "2.0",
          id: 11,
          result: { isError: true },
        });
        beforeExecuteGate = Effect.void;

        const invalidResume = yield* readJsonReply(
          client,
          {
            id: 12,
            method: "tools/call",
            params: {
              name: "resume",
              arguments: { requestId: "not-a-valid-request-id", response: { action: "accept" } },
            },
          },
          sessionHeaders,
        );
        expect(invalidResume.status).toBe(200);
        expect(invalidResume.contentType).toContain("application/json");
        expect(invalidResume.protocolVersion).toBe(protocolVersion);
        expect(invalidResume.text).not.toContain(": keep-alive");
        expect(yield* Schema.decodeUnknownEffect(Json)(invalidResume.text)).toMatchObject({
          jsonrpc: "2.0",
          id: 12,
          result: { isError: true },
        });

        const fast = yield* openStream(
          client,
          {
            id: 5,
            method: "tools/call",
            params: { name: "call", arguments: { calls: { path: "tools.mail.read", input: {} } } },
          },
          sessionHeaders,
        );
        expect(yield* fast.headers).toEqual({
          status: 200,
          contentType: "text/event-stream",
          protocolVersion,
          cacheControl: "no-store",
        });
        expect(yield* fast.next).toBe(": keep-alive\n\n");
        const fastPayload = yield* fast.next;
        expect(fastPayload).not.toBe("eof");
        expect(yield* decodeSseData(fastPayload)).toMatchObject({
          jsonrpc: "2.0",
          id: 5,
          result: {
            structuredContent: {
              status: "completed",
              execution: { ok: true, value: { ok: true, value: "fast" } },
            },
          },
        });
        expect(yield* fast.next).toBe("eof");
        yield* fast.done;

        const callEntered = yield* Deferred.make<void>();
        const releaseCall = yield* Deferred.make<void>();
        onCall = () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(callEntered, undefined);
            yield* Deferred.await(releaseCall);
            return { status: "completed" as const, value: "slow-call" };
          });
        const slowCall = yield* openStream(
          client,
          {
            id: 6,
            method: "tools/call",
            params: { name: "call", arguments: { calls: { path: "tools.mail.read", input: {} } } },
          },
          sessionHeaders,
        );
        yield* Deferred.await(callEntered);
        expect(yield* slowCall.headers).toEqual({
          status: 200,
          contentType: "text/event-stream",
          protocolVersion,
          cacheControl: "no-store",
        });
        expect(yield* slowCall.next).toBe(": keep-alive\n\n");
        yield* clock.sleeping("5 seconds");
        yield* clock.advance("5 seconds");
        expect(yield* slowCall.next).toBe(": keep-alive\n\n");
        yield* clock.advance("5 seconds");
        expect(yield* slowCall.next).toBe(": keep-alive\n\n");
        yield* Deferred.succeed(releaseCall, undefined);
        const slowCallPayload = yield* slowCall.next;
        expect(slowCallPayload).not.toBe("eof");
        expect(yield* decodeSseData(slowCallPayload)).toMatchObject({
          jsonrpc: "2.0",
          id: 6,
          result: {
            structuredContent: {
              status: "completed",
              execution: { ok: true, value: { ok: true, value: "slow-call" } },
            },
          },
        });
        expect(yield* slowCall.next).toBe("eof");
        yield* slowCall.done;

        const executeEntered = yield* Deferred.make<void>();
        const releaseExecute = yield* Deferred.make<void>();
        onCall = () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(executeEntered, undefined);
            yield* Deferred.await(releaseExecute);
            return { status: "completed" as const, value: "slow-execute" };
          });
        const slowExecute = yield* openStream(
          client,
          {
            id: 7,
            method: "tools/call",
            params: {
              name: "execute",
              arguments: { code: "return await tools.mail.read({})" },
            },
          },
          sessionHeaders,
        );
        yield* Deferred.await(executeEntered);
        expect(yield* slowExecute.headers).toEqual({
          status: 200,
          contentType: "text/event-stream",
          protocolVersion,
          cacheControl: "no-store",
        });
        expect(yield* slowExecute.next).toBe(": keep-alive\n\n");
        yield* clock.sleeping("5 seconds");
        yield* clock.advance("5 seconds");
        expect(yield* slowExecute.next).toBe(": keep-alive\n\n");
        yield* Deferred.succeed(releaseExecute, undefined);
        const slowExecutePayload = yield* slowExecute.next;
        expect(slowExecutePayload).not.toBe("eof");
        expect(yield* decodeSseData(slowExecutePayload)).toMatchObject({
          jsonrpc: "2.0",
          id: 7,
          result: {
            structuredContent: {
              status: "completed",
              execution: { ok: true, value: "slow-execute" },
            },
          },
        });
        expect(yield* slowExecute.next).toBe("eof");
        yield* slowExecute.done;

        const disconnectEntered = yield* Deferred.make<void>();
        const interrupted = yield* Deferred.make<void>();
        onCall = () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(disconnectEntered, undefined);
            return yield* Effect.never;
          }).pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)));
        const disconnected = yield* openStream(
          client,
          {
            id: 8,
            method: "tools/call",
            params: { name: "call", arguments: { calls: { path: "tools.mail.read", input: {} } } },
          },
          sessionHeaders,
        );
        yield* Deferred.await(disconnectEntered);
        expect((yield* disconnected.headers).contentType).toBe("text/event-stream");
        expect(yield* disconnected.next).toBe(": keep-alive\n\n");
        yield* disconnected.disconnect;
        yield* Deferred.await(interrupted);
        expect(yield* disconnected.next).toBe("eof");
        yield* disconnected.done;

        const surfaceEntered = yield* Deferred.make<void>();
        const releaseSurface = yield* Deferred.make<void>();
        const optimizedClient = yield* inProcessMcp({
          toolMode: Effect.succeed("optimized"),
          backend: {
            ...(yield* routerBackend(["mail"], () => "Work")),
            resolvesCallAccounts: () => Effect.succeed(true),
            callTool: () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(surfaceEntered, undefined);
                yield* Deferred.await(releaseSurface);
                return { status: "completed" as const, value: "slow-surface" };
              }),
          },
        });
        const optimizedHeaders = yield* openSession(optimizedClient);
        const slowSurface = yield* openStream(
          optimizedClient,
          {
            id: 9,
            method: "tools/call",
            params: { name: "mail", arguments: { operation: "read", input: {} } },
          },
          optimizedHeaders,
        );
        yield* Deferred.await(surfaceEntered);
        expect(yield* slowSurface.headers).toEqual({
          status: 200,
          contentType: "text/event-stream",
          protocolVersion,
          cacheControl: "no-store",
        });
        expect(yield* slowSurface.next).toBe(": keep-alive\n\n");
        yield* clock.sleeping("5 seconds");
        yield* clock.advance("5 seconds");
        expect(yield* slowSurface.next).toBe(": keep-alive\n\n");
        yield* Deferred.succeed(releaseSurface, undefined);
        const slowSurfacePayload = yield* slowSurface.next;
        expect(slowSurfacePayload).not.toBe("eof");
        expect(yield* decodeSseData(slowSurfacePayload)).toMatchObject({
          jsonrpc: "2.0",
          id: 9,
          result: {
            structuredContent: {
              status: "completed",
              execution: { ok: true, value: { ok: true, value: "slow-surface" } },
            },
          },
        });
        expect(yield* slowSurface.next).toBe("eof");
        yield* slowSurface.done;

        const PendingApproval = Schema.Struct({
          result: Schema.Struct({
            structuredContent: Schema.Struct({
              status: Schema.Literal("approval-required"),
              requestId: Schema.String,
            }),
          }),
        });
        let browserAuthority = "rev-1";
        const baseApproval = yield* approvalBackend;
        const browserClient = yield* inProcessMcp(
          {
            browser: { pollMs: 25_000, url: () => Effect.succeed("https://example.test/approve") },
            backend: {
              ...baseApproval,
              startDiscovery: () =>
                Effect.succeed({ authority: browserAuthority, discovery: baseApproval }),
              discoveryAuthority: () => Effect.succeed(browserAuthority),
            },
          },
          "browser",
        );
        const browserHeaders = yield* openSession(browserClient);

        const parkApproval = (id: number) =>
          Effect.gen(function* () {
            const parked = yield* openStream(
              browserClient,
              {
                id,
                method: "tools/call",
                params: {
                  name: "call",
                  arguments: { calls: { path: "tools.lab.review", input: {} } },
                },
              },
              browserHeaders,
            );
            expect(yield* parked.next).toBe(": keep-alive\n\n");
            const payload = yield* parked.next;
            expect(payload).not.toBe("eof");
            const decoded = yield* decodeSseData(payload).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(PendingApproval)),
            );
            expect(yield* parked.next).toBe("eof");
            yield* parked.done;
            return decoded.result.structuredContent.requestId;
          });

        const unchangedId = yield* parkApproval(20);
        const waitingResume = yield* openStream(
          browserClient,
          {
            id: 21,
            method: "tools/call",
            params: { name: "resume", arguments: { requestId: unchangedId } },
          },
          browserHeaders,
        );
        expect(yield* waitingResume.headers).toEqual({
          status: 200,
          contentType: "text/event-stream",
          protocolVersion,
          cacheControl: "no-store",
        });
        expect(yield* waitingResume.next).toBe(": keep-alive\n\n");
        yield* clock.sleeping("5 seconds");
        yield* clock.advance("5 seconds");
        expect(yield* waitingResume.next).toBe(": keep-alive\n\n");
        yield* clock.advance("20 seconds");
        const waitChunks: string[] = [];
        const collectUntilEof: Effect.Effect<void> = Effect.flatMap(waitingResume.next, (chunk) =>
          chunk === "eof"
            ? Effect.void
            : Effect.suspend(() => {
                waitChunks.push(chunk);
                return collectUntilEof;
              }),
        );
        yield* collectUntilEof;
        yield* waitingResume.done;
        expect(yield* decodeSseData(waitChunks.join(""))).toMatchObject({
          jsonrpc: "2.0",
          id: 21,
          result: { structuredContent: { status: "approval-required", requestId: unchangedId } },
        });

        browserAuthority = "rev-2";
        const changedResume = yield* readJsonReply(
          browserClient,
          {
            id: 22,
            method: "tools/call",
            params: { name: "resume", arguments: { requestId: unchangedId } },
          },
          browserHeaders,
        );
        expect(changedResume.status).toBe(200);
        expect(changedResume.contentType).toContain("application/json");
        expect(changedResume.protocolVersion).toBe(protocolVersion);
        expect(changedResume.text).not.toContain(": keep-alive");
        expect(changedResume.text).not.toContain("notifications/progress");
        expect(yield* Schema.decodeUnknownEffect(Json)(changedResume.text)).toMatchObject({
          jsonrpc: "2.0",
          id: 22,
          result: { structuredContent: { status: "unavailable", reason: "ended" } },
        });
        expect(browserClient.programs()).toBe(0);
      }).pipe(Effect.provideService(Clock.Clock, clock.clock));
    }),
});
