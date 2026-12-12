import { expect } from "@effect/vitest";
import { property, tests } from "@executor-js/lab";
import { Array as Arr, Clock, Deferred, Effect, Fiber, Schema } from "effect";
import { CacheAcquired, cacheLimits } from "@executor-js/app-cache/contracts";
import { invocationCache } from "@executor-js/app-data/cloudflare";
import {
  appWorker,
  makeAppRunner,
  type AppInvocation,
  type AppRunnerHost,
} from "../src/implementation/app-runner.ts";
import { declarationScope } from "../src/implementation/declarations.ts";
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
  declarations: property(
    { revision: Schema.NonEmptyString, account: Schema.Boolean },
    ({ revision, account }) =>
      Effect.sync(() => {
        const state = {
          caller: {
            kind: "agent" as const,
            subject: "member",
            channel: "api" as const,
            email: null,
            issuer: null,
            organizationId: null,
            provenance: { trusted: false as const, connectionId: "selected" },
          },
          selections: [{ accounts: account ? [{}] : [] }],
          connectionRevision: revision,
        };
        for (const command of ["tools.list", "workflows", "webhooks", "skills"] as const) {
          const scoped = account || command === "skills";
          const scope = declarationScope(command, state);
          expect(scope.live).toBe(false);
          expect(scope.binding).toEqual(
            scoped ? { callerConnection: "selected", callerConnectionRevision: revision } : {},
          );
          expect(scope.partition).toEqual(
            command === "skills"
              ? ["selected", revision]
              : account
                ? ["connection", "selected", revision]
                : [],
          );
          for (const connectionRevision of [undefined, ""]) {
            const fresh = declarationScope(command, { ...state, connectionRevision });
            expect(fresh.live).toBe(scoped);
            expect(fresh.binding).toEqual(scoped ? { callerConnection: "selected" } : {});
          }
          const full = declarationScope(command, {
            ...state,
            caller: undefined,
            connectionRevision: undefined,
          });
          expect(full.binding).toEqual({});
          expect(full.live).toBe(false);
          expect(full.partition).toEqual(command === "skills" ? [null, null] : []);
        }
      }),
  ),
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
        const catalog = Array.from({ length: 3000 }, (_, index) => ({
          key: index.toString(16).padStart(64, "0"),
          entry: { ...entry, value: { name: `tool-${index}` } },
        }));
        for (const entries of Arr.chunksOf(catalog, cacheLimits.batchEntries))
          yield* send({ operation: "write", entries });
        const first = catalog[0]!;
        const last = catalog.at(-1)!;
        expect(yield* send({ operation: "read", keys: [first.key, last.key] })).toEqual([
          first.entry,
          last.entry,
        ]);
        expect(yield* send(acquire)).toMatchObject({ lease: expect.any(String) });
        const large = { ...entry, value: "x".repeat(1_900_000) };
        for (const { key } of catalog.slice(0, 8))
          yield* send({ operation: "write", entries: [{ key, entry: large }] });
        const full = yield* Effect.flip(
          send({ operation: "write", entries: [{ key: last.key, entry: large }] }),
        );
        expect(full.reason).toBe("capacity");
        expect(full.limit).toBeUndefined();
        expect(yield* send({ operation: "read", keys: [last.key] })).toEqual([last.entry]);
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
        const names: (string | null)[] = [];
        type CacheCallback = (command: unknown) => Promise<unknown>;
        const acquired = yield* Deferred.make<{ cache: CacheCallback; reply: unknown }>();
        let finish: (() => void) | undefined;
        const start = (
          _body: string,
          headers: Readonly<Record<string, string>>,
          _elicit: unknown,
          _workflow: unknown,
          _controls: unknown,
          cache: CacheCallback,
        ) =>
          Promise.resolve({
            result: async () => {
              if (headers["hold"]) {
                const reply = await cache({ operation: "acquire", key, refresh: false });
                return new Promise<void>((resolve) => {
                  finish = resolve;
                  Deferred.doneUnsafe(acquired, Effect.succeed({ cache, reply }));
                });
              }
              return {
                first: await cache({ operation: "read", keys: [key] }),
                second: await cache({ operation: "read", keys: [other] }),
              };
            },
            cancel: async () => finish?.(),
            [Symbol.dispose]() {},
          });
        // external: The WorkerLoader stub supplies only the entrypoint and cache RPCs used by this non-database invocation.
        const runner = makeAppRunner({
          loader: {
            get: (name: string | null) => {
              names.push(name);
              return { getEntrypoint: () => ({ start }) };
            },
          },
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
        const unscoped = yield* appWorker(base);
        expect(names).toEqual([null, `${unscoped.name}:c:r`, unscoped.name]);
        yield* Effect.promise(() => Promise.all(pending));
        const running = yield* probe({ ...scoped, headers: { hold: "yes" } }, bound).pipe(
          Effect.forkChild,
        );
        const { cache, reply } = yield* Deferred.await(acquired);
        expect(reply).toMatchObject({ ok: true, value: { lease: expect.any(String) } });
        yield* Fiber.interrupt(running);
        expect(
          yield* Effect.promise(() => cache({ operation: "read", keys: [key] })),
        ).toMatchObject({
          ok: false,
          error: { reason: "unavailable" },
        });
      }),
    { runs: 1 },
  ),
});
