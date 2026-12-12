import { expect } from "@effect/vitest";
import { property, tests } from "@executor-js/lab";
import { Clock, Effect, Schema } from "effect";
import { CacheAcquired, cacheLimits } from "@executor-js/app-cache/contracts";
import { invocationCache } from "@executor-js/app-data/cloudflare";
import {
  appWorker,
  makeAppRunner,
  type AppInvocation,
  type AppRunnerHost,
} from "../src/implementation/app-runner.ts";
import declarations from "./connection-cache.verifies.ts";

const base: AppInvocation = {
  app: "app",
  build: "build",
  accounts: { app: {} },
  database: false,
  command: { operation: "call", tool: "probe", input: {} },
  headers: {},
};
const key = "1".repeat(64);
const other = "2".repeat(64);

tests(declarations, {
  scope: property(
    { database: Schema.Boolean, shared: Schema.Boolean, revision: Schema.NonEmptyString },
    ({ database, shared, revision }) =>
      Effect.gen(function* () {
        const input = {
          ...base,
          database,
          ...(shared ? { sharedRuntime: true as const } : {}),
          hostApi: { revision: "host", documents: [] },
        };
        const unscoped = yield* appWorker(input);
        expect(unscoped.kind).toBe("unscoped");
        expect(unscoped.namespace).toBe("build:host");
        expect(unscoped.name).toBe(`app:${unscoped.identity}`);
        expect(yield* appWorker({ ...input, callerConnectionRevision: revision })).toEqual(
          unscoped,
        );
        const scoped = { ...input, callerConnection: "connection" };
        const bound = yield* appWorker({ ...scoped, callerConnectionRevision: revision });
        expect(bound).toMatchObject({
          kind: "revision-bound",
          mode: database ? "facet" : "worker",
          identity: `${unscoped.identity}:connection:${revision}`,
          name: `${unscoped.name}:connection:${revision}`,
          namespace: `build:host:connection:connection:${revision}`,
        });
        for (const revisionless of [scoped, { ...scoped, callerConnectionRevision: "" }])
          expect(yield* appWorker(revisionless)).toMatchObject({
            kind: "revisionless",
            name: null,
            identity: null,
            namespace: undefined,
          });
      }),
  ),
  commands: property(
    { value: Schema.String },
    ({ value }) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const entry = { value, version: "1", freshUntil: now + 1000, staleUntil: now + 2000 };
        const local = yield* Effect.acquireRelease(invocationCache, (cache) => cache.close);
        const send = local.transport;
        const read = { operation: "read", keys: [key, other] } as const;
        yield* send({ operation: "write", entries: [{ key: other, entry }] });
        const acquire = { operation: "acquire", key, refresh: false, reads: [other] } as const;
        const acquired = yield* send(acquire).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(CacheAcquired)),
        );
        expect(acquired).toEqual({ entry: null, lease: expect.any(String), reads: [entry] });
        const lease = acquired.lease!;
        expect(yield* send(acquire)).toMatchObject({ lease: null });
        expect(yield* send({ operation: "renew", key, lease })).toBe(true);
        expect(yield* send({ operation: "publish", key, lease: "wrong", entry })).toBe(false);
        expect(yield* send({ operation: "publish", key, lease, entry })).toBe(true);
        expect(yield* send(read)).toEqual([entry, entry]);
        expect(yield* send(acquire)).toEqual({ entry, lease: null, reads: [entry] });
        expect(yield* send({ ...acquire, refresh: true, version: "old" })).toMatchObject({
          lease: null,
        });
        const claimed = yield* send({ operation: "claim", key, version: entry.version }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.String)),
        );
        yield* send({ operation: "release", key, lease: claimed });
        expect(yield* send({ operation: "renew", key, lease: claimed })).toBe(false);
        expect(yield* send({ ...acquire, refresh: true })).toMatchObject({
          lease: expect.any(String),
        });
        yield* send({ operation: "invalidate", key });
        expect(yield* send(read)).toEqual([null, entry]);
        const batch = Array.from({ length: cacheLimits.batchEntries + 1 }, () => ({ key, entry }));
        expect(yield* Effect.flip(send({ operation: "write", entries: batch }))).toMatchObject({
          limit: "batchEntries",
        });
        const next = yield* Effect.acquireRelease(invocationCache, (cache) => cache.close);
        expect(yield* next.transport(read)).toEqual([null, null]);
        yield* local.close;
        expect(yield* Effect.flip(send(read))).toMatchObject({ reason: "unavailable" });
      }),
    { runs: 8 },
  ),
  prefetch: property(
    {},
    () =>
      Effect.gen(function* () {
        const durable: string[] = [];
        const hints: unknown[] = [];
        const pending: Promise<unknown>[] = [];
        const start = (
          _body: string,
          _headers: unknown,
          _elicit: unknown,
          _workflow: unknown,
          _controls: unknown,
          cache: (command: unknown) => Promise<unknown>,
        ) =>
          Promise.resolve({
            result: async () => ({
              first: await cache({ operation: "read", keys: [key] }),
              second: await cache({ operation: "read", keys: [other] }),
            }),
            cancel: async () => {},
            [Symbol.dispose]() {},
          });
        const runner = makeAppRunner({
          loader: { get: () => ({ getEntrypoint: () => ({ start }) }) },
          data: () => ({
            cache: (namespace: string) =>
              Effect.sync(() => {
                durable.push(namespace);
                return { ok: true, value: [null] };
              }),
          }),
          outbound: () => null,
          waitUntil: (task: Promise<unknown>) => pending.push(task),
        } as unknown as AppRunnerHost);
        const entry = {
          value: "prefetched",
          version: "v",
          freshUntil: Number.MAX_SAFE_INTEGER,
          staleUntil: Number.MAX_SAFE_INTEGER,
        };
        const probe = (input: AppInvocation, namespace: string) =>
          runner.invoke(input, {
            load: async () => ({ protocol: 14, mainModule: "index.js", modules: {} }),
            elicit: null,
            controls: null,
            prefetch: { app: base.app, namespace, keys: [key], entries: [entry] },
            onCacheAcquireHint: (hint) => hints.push(hint),
          });
        const scoped = { ...base, callerConnection: "c" };
        const bound = "build:connection:c:r";
        const miss = { ok: true, value: [null] };
        expect(yield* probe(scoped, "build:connection:c:")).toMatchObject({
          first: miss,
          second: miss,
        });
        expect(durable).toEqual([]);
        expect(yield* probe({ ...scoped, callerConnectionRevision: "r" }, bound)).toMatchObject({
          first: miss,
          second: miss,
        });
        expect(durable).toEqual([bound, bound]);
        expect(hints).toEqual([]);
        expect(yield* probe(base, base.build)).toMatchObject({
          first: { ok: true, value: [entry] },
          second: miss,
        });
        expect(hints).toEqual([{ keys: [key, other] }]);
        yield* Effect.promise(() => Promise.all(pending));
      }),
    { runs: 1 },
  ),
});
