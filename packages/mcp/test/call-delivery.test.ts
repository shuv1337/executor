import { expect } from "@effect/vitest";
import {
  inProcessMcp,
  listingRouterBackend,
  makeControlledClock,
  mcpUpstreamBackend,
  startMcpUpstream,
  tests,
} from "@executor-js/lab";
import { Clock, Deferred, Effect, Fiber, Schema } from "effect";
import declarations from "./call-delivery.verifies.ts";

const lookup = { calls: { path: "tools.upstream.lookup", input: {} } };

const Failure = Schema.Struct({
  code: Schema.String,
  status: Schema.Number,
  message: Schema.String,
  delivery: Schema.optional(Schema.String),
  discovery: Schema.optional(
    Schema.Struct({
      listing: Schema.String,
      stage: Schema.String,
      cache: Schema.optional(Schema.String),
      queuedMs: Schema.optional(Schema.Number),
    }),
  ),
  phase: Schema.optional(Schema.String),
});
const Unavailable = Schema.Struct({
  unavailableApps: Schema.Array(
    Schema.Struct({ app: Schema.String, reason: Schema.fromJsonString(Failure) }),
  ),
});
const Called = Schema.Struct({
  execution: Schema.Struct({
    value: Schema.Struct({ error: Schema.Struct({ response: Failure }) }),
  }),
});
const Executed = Schema.Struct({
  execution: Schema.Struct({ error: Schema.Struct({ response: Failure }) }),
});

type Reply = { readonly structuredContent?: unknown };
const stated = ({ message: _message, ...failure }: typeof Failure.Type) => failure;
const unavailable = (reply: Reply) =>
  Schema.decodeUnknownEffect(Unavailable)(reply.structuredContent).pipe(
    Effect.map(({ unavailableApps }) => unavailableApps.map(({ reason }) => reason)),
  );
const callFailure = (reply: Reply) =>
  Schema.decodeUnknownEffect(Called)(reply.structuredContent).pipe(
    Effect.map(({ execution }) => execution.value.error.response),
  );

tests(declarations, {
  "refused-not-sent": () =>
    Effect.gen(function* () {
      const upstream = yield* startMcpUpstream("refuses");
      const cold = yield* inProcessMcp({
        backend: yield* mcpUpstreamBackend({ url: upstream.url, kind: "query", listing: "live" }),
      });
      expect((yield* unavailable(yield* cold.call("call", lookup))).map(stated)).toEqual([
        { code: "AppEvaluationFailed", status: 502, delivery: "not_sent", phase: "discover" },
      ]);

      const listed = yield* inProcessMcp({
        backend: yield* mcpUpstreamBackend({ url: upstream.url, kind: "query" }),
      });
      expect(stated(yield* callFailure(yield* listed.call("call", lookup)))).toEqual({
        code: "AppEvaluationFailed",
        status: 502,
        delivery: "not_sent",
        phase: "call",
      });
      expect(upstream.received()).toEqual([]);
    }),
  "dropped-unknown-outcome": () =>
    Effect.gen(function* () {
      for (const kind of ["mutation", "query"] as const) {
        const upstream = yield* startMcpUpstream("drops-call");
        const client = yield* inProcessMcp({
          backend: yield* mcpUpstreamBackend({ url: upstream.url, kind }),
        });
        expect(stated(yield* callFailure(yield* client.call("call", lookup)))).toEqual({
          code: "ToolCallFailed",
          status: 502,
          delivery: "unknown_outcome",
          phase: "call",
        });
        expect(upstream.received()).toEqual([
          "initialize",
          "notifications/initialized",
          "tools/call",
        ]);
      }

      const rejecting = yield* startMcpUpstream("rejects-call");
      const answered = yield* inProcessMcp({
        backend: yield* mcpUpstreamBackend({ url: rejecting.url, kind: "query" }),
      });
      const rejected = yield* callFailure(yield* answered.call("call", lookup));
      expect(rejected.code).toBe("ToolCallFailed");
      expect(rejected.delivery).toBeUndefined();
      expect(rejecting.received()).toContain("tools/call");
    }),
  "write-refused-unknown-outcome": () =>
    Effect.gen(function* () {
      const upstream = yield* startMcpUpstream("refuses");
      const client = yield* inProcessMcp({
        backend: yield* mcpUpstreamBackend({ url: upstream.url, kind: "mutation" }),
      });
      expect(stated(yield* callFailure(yield* client.call("call", lookup)))).toEqual({
        code: "AppEvaluationFailed",
        status: 502,
        delivery: "unknown_outcome",
        phase: "call",
      });
    }),
  "discovery-timeout-stage": () =>
    Effect.gen(function* () {
      const clock = yield* makeControlledClock(1_800_000_000_000);
      yield* Effect.gen(function* () {
        const held = (name: string, args: object) =>
          Effect.gen(function* () {
            const evaluating = yield* Deferred.make<void>();
            const lab = yield* listingRouterBackend({
              slugs: ["alpha"],
              rowsAt: undefined,
              evaluate: () => Effect.andThen(Deferred.succeed(evaluating, undefined), Effect.never),
              fullListings: true,
            });
            const client = yield* inProcessMcp({ backend: lab.backend });
            const calling = yield* client.call(name, args).pipe(Effect.forkScoped);
            yield* Deferred.await(evaluating);
            yield* clock.sleeping("10 seconds");
            yield* clock.advance("10 seconds");
            return yield* Fiber.join(calling);
          });
        const timedOut = {
          code: "AppDiscoveryTimedOut",
          status: 504,
          delivery: "not_sent",
          phase: "discover",
        };

        const searched = yield* unavailable(
          yield* held("search", { query: "read", namespace: "alpha" }),
        );
        expect(searched.map(stated)).toEqual([
          {
            ...timedOut,
            discovery: { listing: "search", stage: "evaluate", cache: "miss", queuedMs: 0 },
          },
        ]);
        expect(searched[0]?.message).toContain(
          "It stopped after a cache miss while the app's definition was being evaluated for the app's search summary. No tool call was sent.",
        );

        const executed = yield* Schema.decodeUnknownEffect(Executed)(
          (yield* held("execute", { code: "return await tools.alpha.read({})" })).structuredContent,
        );
        expect(stated(executed.execution.error.response)).toEqual({
          ...timedOut,
          discovery: { listing: "full", stage: "evaluate", cache: "miss", queuedMs: 0 },
        });
      }).pipe(Effect.provideService(Clock.Clock, clock.clock));
    }),
  "negotiation-budget": () =>
    Effect.gen(function* () {
      const clock = yield* makeControlledClock(1_800_000_000_000);
      yield* Effect.gen(function* () {
        const upstream = yield* startMcpUpstream("silent-session");
        const client = yield* inProcessMcp({
          backend: yield* mcpUpstreamBackend({
            url: upstream.url,
            kind: "query",
            listing: "live",
            connectTimeoutMs: 2_000,
          }),
        });
        const calling = yield* client.call("call", lookup).pipe(Effect.forkScoped);
        yield* upstream.arrived("initialize");
        yield* clock.sleeping("10 seconds");
        yield* clock.advance("10 seconds");
        const failed = yield* unavailable(yield* Fiber.join(calling));
        expect(failed.map(stated)).toEqual([
          { code: "AppEvaluationFailed", status: 502, delivery: "not_sent", phase: "discover" },
        ]);
        expect(failed[0]?.message).toBe(
          "The app’s MCP server did not respond in time while connecting.",
        );
        expect(upstream.received()).toEqual(["initialize"]);
      }).pipe(Effect.provideService(Clock.Clock, clock.clock));
    }),
});
