import { expect } from "@effect/vitest";
import { approvalBackend, inProcessMcp, missingToolBackend, tests } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import declarations from "./execution-authority.verifies.ts";

const missing = "apr_00000000-0000-4000-8000-000000000000";
const review = { calls: { path: "tools.lab.review", input: {} } };
class AccessUnavailable extends Schema.TaggedError<AccessUnavailable>()("AccessUnavailable", {
  message: Schema.String,
}) {}
const refused = () =>
  Effect.fail(new AccessUnavailable({ message: "private authentication detail" }));
const pending = Schema.Struct({
  status: Schema.Literal("approval-required"),
  requestId: Schema.String,
});
type Client = Effect.Success<ReturnType<typeof inProcessMcp>>;
const park = (client: Client) =>
  client.call("call", review).pipe(
    Effect.flatMap(({ structuredContent }) =>
      Schema.decodeUnknownEffect(pending)(structuredContent),
    ),
    Effect.map(({ requestId }) => requestId),
  );
const resume = (client: Client, requestId: string, browser = false) =>
  client
    .call("resume", browser ? { requestId } : { requestId, response: { action: "accept" } })
    .pipe(Effect.map(({ structuredContent }) => structuredContent));
const ended = { status: "unavailable", reason: "ended", pending: [] };

tests(declarations, {
  "paired-start": () =>
    Effect.gen(function* () {
      const backend = yield* approvalBackend;
      const seen: string[] = [];
      const discovery = {
        ...backend,
        listApps: () =>
          Effect.suspend(() => {
            seen.push("rev-1");
            return backend.listApps();
          }),
        callTool: () => Effect.die("The snapshot cannot authorize calls"),
      };
      const client = yield* inProcessMcp({
        backend: {
          ...backend,
          startDiscovery: () => Effect.succeed({ authority: "rev-1", discovery }),
          discoveryAuthority: () => Effect.succeed("rev-2"),
          listApps: () =>
            Effect.suspend(() => {
              seen.push("rev-2");
              return Effect.succeed([]);
            }),
          callTool: (input) =>
            Effect.suspend(() => {
              seen.push("live call");
              return backend.callTool(input);
            }),
        },
      });
      const result = yield* client.call("execute", { code: "return await tools.lab.review({})" });
      expect(seen).toEqual(["rev-1", "live call"]);
      const { requestId } = yield* Schema.decodeUnknownEffect(pending)(result.structuredContent);
      expect(yield* resume(client, requestId)).toMatchObject(ended);
      expect(client.programs()).toBe(0);
    }),
  "write-failure": () =>
    Effect.gen(function* () {
      for (const hinted of [false, true]) {
        for (const mayHaveWritten of [true, false]) {
          const client = yield* inProcessMcp({
            backend: yield* missingToolBackend(hinted, mayHaveWritten),
          });
          const error = mayHaveWritten
            ? {
                kind: "ToolFailure",
                response: {
                  code: "ToolNotFound",
                  status: 404,
                  retryable: false,
                  recovery: { action: expect.stringContaining("Do not automatically repeat") },
                },
              }
            : { kind: "UnknownTool" };
          const toolCalls = mayHaveWritten ? [{ outcome: "failure" }] : [];
          const executed = yield* client.call("execute", {
            code: "return await tools.lab.review({})",
          });
          expect(executed.structuredContent).toMatchObject({
            execution: { ok: false, error, toolCalls },
          });
          const called = yield* client.call("call", review);
          expect(called.structuredContent).toMatchObject({
            execution: { ok: true, value: { ok: false, error }, toolCalls },
          });
        }
      }
    }),
  "unverified-start": () =>
    Effect.gen(function* () {
      const backend = yield* approvalBackend;
      for (const verification of [
        { startDiscovery: refused, discoveryAuthority: () => Effect.succeed("rev-2") },
        { discoveryAuthority: refused },
      ]) {
        const activity: string[] = [];
        const client = yield* inProcessMcp({
          beforeExecute: Effect.sync(() => {
            activity.push("started");
          }),
          backend: {
            ...backend,
            ...verification,
            listApps: () =>
              Effect.suspend(() => {
                activity.push("discovery");
                return backend.listApps();
              }),
            callTool: (input) =>
              Effect.suspend(() => {
                activity.push("call");
                return backend.callTool(input);
              }),
          },
        });
        for (const [name, args] of [
          ["execute", { code: 'return await tools.search.describe({ paths: ["lab.review"] })' }],
          ["call", review],
        ] as const) {
          const failure = yield* client.call(name, args);
          expect(failure.isError).toBe(true);
          expect(JSON.stringify(failure.content)).toContain("could not verify your access");
          expect(JSON.stringify(failure)).not.toContain("private authentication detail");
          expect(activity).toEqual([]);
          expect(client.programs()).toBe(0);
        }
      }
    }),
  "pending-summaries": () =>
    Effect.gen(function* () {
      const backend = yield* approvalBackend;
      let revision: string | undefined = "rev-1";
      let verified = true;
      let allowed = true;
      const client = yield* inProcessMcp({
        backend: {
          ...backend,
          discoveryAuthority: () => (verified ? Effect.succeed(revision) : refused()),
        },
        allowPendingSummaries: Effect.sync(() => allowed),
      });
      const a = yield* park(client);
      const b = yield* park(client);
      expect(yield* resume(client, missing)).toMatchObject({
        pending: [{ requestId: a }, { requestId: b }],
      });
      revision = "rev-2";
      expect(yield* resume(client, missing)).toMatchObject({ reason: "not-found", pending: [] });
      expect(yield* resume(client, "apr_malformed")).toMatchObject({
        reason: "malformed",
        pending: [],
      });
      expect(yield* resume(client, b)).toMatchObject(ended);
      expect(yield* resume(client, b)).toMatchObject(ended);
      const c = yield* park(client);
      expect(yield* resume(client, missing)).toMatchObject({
        pending: [{ requestId: c, tool: "review" }],
      });
      verified = false;
      expect(yield* resume(client, missing)).toMatchObject({ pending: [] });
      verified = true;
      revision = undefined;
      const unscoped = yield* park(client);
      expect(yield* resume(client, missing)).toMatchObject({ pending: [{ requestId: unscoped }] });
      allowed = false;
      expect(yield* resume(client, missing)).toMatchObject({ pending: [] });
    }),
  "browser-fallback": () =>
    Effect.gen(function* () {
      const backend = yield* approvalBackend;
      let revision = "rev-1";
      let verified = true;
      const client = yield* inProcessMcp(
        {
          backend: {
            ...backend,
            discoveryAuthority: () => (verified ? Effect.succeed(revision) : refused()),
          },
        },
        "browser",
      );
      const target = yield* park(client);
      const sibling = yield* park(client);
      expect(yield* resume(client, target, true)).toMatchObject({
        requestId: target,
        approvalUrl: expect.any(String),
      });
      revision = "rev-2";
      const stopped = yield* resume(client, target, true);
      expect(stopped).toMatchObject(ended);
      expect(stopped).not.toHaveProperty("approvalUrl");
      expect(yield* resume(client, target, true)).toMatchObject(ended);
      expect(yield* resume(client, missing, true)).toMatchObject({ pending: [] });
      revision = "rev-1";
      verified = false;
      expect(yield* resume(client, sibling, true)).toMatchObject(ended);
      expect(client.programs()).toBe(0);
    }),
});
