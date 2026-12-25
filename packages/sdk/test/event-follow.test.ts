import { expect } from "@effect/vitest";
import { PgliteClient } from "@effect/sql-pglite";
import { SqlClient } from "effect/sql";
import { makeControlledClock, property, tests } from "@executor-js/lab";
import {
  Array as Arr,
  Clock,
  Effect,
  Exit,
  Fiber,
  Layer,
  Redacted,
  Result,
  Schema,
  Stream,
  Tracer,
} from "effect";
import { AppSlug } from "../src/contracts/app-slug.ts";
import {
  AccountId,
  AppCodeId,
  AppId,
  BuildId,
  EventAccessRevoked,
  EventNotVisible,
  OwnerId,
  StoredEventId,
  VersionId,
  type EventDeliveryAuthority,
  type EventDeliveryScope,
  type EventOptions,
  type EventSubscriber,
  type FollowedEvent,
} from "../src/contracts/index.ts";
import { aesGcmCredentials } from "../src/implementation/credentials.ts";
import { database } from "../src/implementation/database.ts";
import { makeEvents } from "../src/implementation/events.ts";
import { makeExecutorStorage } from "../src/implementation/storage.ts";
import declarations from "./event-follow.verifies.ts";

const OWNER = OwnerId.make("org_owner");
const OTHER_OWNER = OwnerId.make("org_other");
const APP_ID = AppId.make("app_widgets");
const APP_SLUG = AppSlug.make("widgets");
const EVENT_NAME = "issue.opened";
const FULL_NAME = `${APP_SLUG}.${EVENT_NAME}`;
const TEST_KEY = Redacted.make("11".repeat(32));
const START_MS = 1_700_000_000_000;

const DECLARED_EVENTS = {
  [EVENT_NAME]: {
    description: "An issue opened",
    filters: {
      type: "object",
      properties: {
        repo: { type: "string" },
        priority: { type: "number" },
      },
      additionalProperties: false,
    },
    payload: { type: "object" },
  },
};

const makeHarness = (overrides?: {
  readonly authorize?: EventOptions["authorize"];
  readonly standing?: EventOptions["standing"];
  readonly onSend?: (body: string) => void;
}) =>
  Effect.gen(function* () {
    const sqlLayer = yield* Layer.build(
      PgliteClient.layer({ parsers: { 1082: (value) => value, 1114: (value) => value } }),
    ).pipe(Effect.orDie);
    const sql = yield* SqlClient.SqlClient.pipe(Effect.provideContext(sqlLayer));
    const storage = yield* makeExecutorStorage({ provider: "postgresql" }).pipe(
      Effect.provideContext(sqlLayer),
      Effect.orDie,
    );
    yield* storage.migrate.pipe(Effect.orDie);
    const db = database(storage);
    const credentials = yield* aesGcmCredentials(TEST_KEY, globalThis.crypto).pipe(Effect.orDie);
    const now = new Date(yield* Clock.currentTimeMillis);
    yield* db.create("deployments", {
      id: VersionId.make("dpl_widgets"),
      code: AppCodeId.make("code_widgets"),
      owner: OWNER,
      build: BuildId.make("bld_widgets"),
      requirements: { events: DECLARED_EVENTS },
      sourceCommit: null,
      fileCount: 1,
      createdAt: now,
    });
    yield* db.create("apps", {
      id: APP_ID,
      code: AppCodeId.make("code_widgets"),
      repository: null,
      owner: OWNER,
      slug: APP_SLUG,
      name: "Widgets",
      activeDeployment: VersionId.make("dpl_widgets"),
      copiedFrom: null,
      createdAt: now,
    });
    const events = makeEvents({
      db,
      credentials,
      background: undefined,
      options: {
        sender: {
          send: (request) =>
            Effect.sync(() => {
              overrides?.onSend?.(request.body);
              const parsed = JSON.parse(request.body) as {
                type?: string;
                challenge?: string;
              };
              return parsed.type === "verification"
                ? { status: 200, body: JSON.stringify({ challenge: parsed.challenge }) }
                : { status: 200, body: "" };
            }),
        },
        authorize:
          overrides?.authorize ??
          ((_target: EventDeliveryAuthority): Effect.Effect<EventDeliveryScope | void> =>
            Effect.void),
        standing: overrides?.standing ?? ((_sub: EventSubscriber) => Effect.void),
        allowInsecureCallbacks: true,
      },
    });
    return { db, sql, credentials, events };
  });

const insertRawEvent = (
  db: ReturnType<typeof database>,
  credentials: Effect.Success<ReturnType<typeof aesGcmCredentials>>,
  input: {
    readonly id?: string;
    readonly eventId: string;
    readonly createdAt: number;
    readonly occurredAt?: number;
    readonly body: Record<string, unknown>;
    readonly accounts?: readonly string[];
  },
) =>
  Effect.gen(function* () {
    const id = StoredEventId.make(input.id ?? `evr_${input.eventId}`);
    const encrypted = yield* credentials
      .encrypt(id, Redacted.make(input.body as Record<string, Schema.Json>))
      .pipe(Effect.orDie);
    yield* db.create("events", {
      id,
      app: APP_ID,
      name: EVENT_NAME,
      eventId: input.eventId,
      account: null,
      accounts: [...(input.accounts ?? [])],
      occurredAt: new Date(input.occurredAt ?? input.createdAt),
      encrypted,
      createdAt: new Date(input.createdAt),
    });
    return id;
  });

const recordingTracer = () => {
  const spans: Array<string> = [];
  const tracer = Tracer.make({
    span: (options) => {
      spans.push(options.name);
      return new Tracer.NativeSpan(options);
    },
  });
  return { tracer, spans };
};

tests(declarations, {
  "member-audience": property(
    {},
    () =>
      Effect.gen(function* () {
        const clock = yield* makeControlledClock(START_MS);
        yield* Effect.gen(function* () {
          const webhookBodies: Array<string> = [];
          const allowedAccount = AccountId.make("acc_allowed");
          const foreignAccount = AccountId.make("acc_foreign");
          const { db, credentials, events } = yield* makeHarness({
            authorize: ({ subscription, accounts }) => {
              if (accounts.includes(foreignAccount) && subscription.subject === "member-a")
                return Effect.fail(new EventNotVisible());
              if (subscription.subject === "member-b")
                return Effect.succeed({ accounts: [allowedAccount] });
              return Effect.void;
            },
            onSend: (body) => webhookBodies.push(body),
          });

          const secret = Redacted.make(`whsec_${Buffer.from("a".repeat(32)).toString("base64")}`);
          yield* events.subscribe({
            key: {
              principal: "grant-a",
              callbackUrl: "http://127.0.0.1:9999/hook",
              name: FULL_NAME,
              arguments: { repo: "acme/widgets" },
            },
            target: { app: APP_ID, event: EVENT_NAME },
            subject: "member-a",
            secret,
          });

          const startLiveA = yield* events.follow({
            owner: OWNER,
            principal: "grant-a",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: { repo: "acme/widgets" },
            cursor: null,
          });
          const startLiveB = yield* events.follow({
            owner: OWNER,
            principal: "grant-b",
            subject: "member-b",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: { repo: "acme/widgets" },
            cursor: null,
          });

          const liveA: Array<FollowedEvent> = [];
          const liveB: Array<FollowedEvent> = [];
          const fiberA = yield* Stream.runForEach(startLiveA.events, (item) =>
            Effect.sync(() => {
              liveA.push(item);
            }),
          ).pipe(Effect.forkChild);
          const fiberB = yield* Stream.runForEach(startLiveB.events, (item) =>
            Effect.sync(() => {
              liveB.push(item);
            }),
          ).pipe(Effect.forkChild);
          yield* clock.sleeping("1 second");

          yield* clock.advance("100 millis");
          const t1 = yield* Clock.currentTimeMillis;
          yield* events.record({
            app: APP_ID,
            accounts: [allowedAccount],
            events: [
              {
                name: EVENT_NAME,
                id: "ev_anyone",
                occurredAt: t1,
                data: { msg: "public" },
                filters: { repo: "acme/widgets" },
                account: null,
              },
              {
                name: EVENT_NAME,
                id: "ev_wrong_repo",
                occurredAt: t1,
                data: { msg: "other-repo" },
                filters: { repo: "acme/other" },
                account: null,
              },
            ],
          });
          yield* clock.advance("1 millis");
          yield* events.record({
            app: APP_ID,
            accounts: [allowedAccount],
            member: "member-a",
            events: [
              {
                name: EVENT_NAME,
                id: "ev_only_a",
                occurredAt: t1 + 1,
                data: { msg: "for-a" },
                filters: { repo: "acme/widgets" },
                account: null,
              },
            ],
          });
          yield* clock.advance("1 millis");
          yield* events.record({
            app: APP_ID,
            accounts: [allowedAccount],
            member: "member-b",
            events: [
              {
                name: EVENT_NAME,
                id: "ev_only_b",
                occurredAt: t1 + 2,
                data: { msg: "for-b" },
                filters: { repo: "acme/widgets" },
                account: null,
              },
            ],
          });
          yield* clock.advance("1 millis");
          yield* events.record({
            app: APP_ID,
            accounts: [foreignAccount],
            events: [
              {
                name: EVENT_NAME,
                id: "ev_foreign_acct",
                occurredAt: t1 + 3,
                data: { msg: "foreign" },
                filters: { repo: "acme/widgets" },
                account: null,
              },
            ],
          });
          yield* insertRawEvent(db, credentials, {
            eventId: "relay_1234",
            createdAt: t1 + 4,
            body: {
              data: { msg: "relayed" },
              filters: { repo: "acme/widgets" },
              relayedEventId: "upstream_evt_1",
            },
          });

          yield* clock.advance("1 second");
          yield* Fiber.interrupt(fiberA);
          yield* Fiber.interrupt(fiberB);

          const liveIdsA = liveA.filter((e) => e.kind === "event").map((e) => e.eventId);
          const liveIdsB = liveB.filter((e) => e.kind === "event").map((e) => e.eventId);
          expect(liveIdsA).toEqual(["ev_anyone", "ev_only_a"]);
          expect(liveIdsB).toEqual(["ev_anyone", "ev_only_b"]);
          expect(liveA.some((e) => e.kind === "heartbeat" && e.truncated)).toBe(false);
          expect(liveB.some((e) => e.kind === "heartbeat" && e.truncated)).toBe(false);

          const replayA = yield* events.follow({
            owner: OWNER,
            principal: "grant-a",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: { repo: "acme/widgets" },
            cursor: startLiveA.cursor,
          });
          const replayB = yield* events.follow({
            owner: OWNER,
            principal: "grant-b",
            subject: "member-b",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: { repo: "acme/widgets" },
            cursor: startLiveB.cursor,
          });
          expect(replayA.truncated).toBe(false);
          expect(replayB.truncated).toBe(false);
          const replayedA = yield* Stream.runCollect(Stream.take(replayA.events, 2));
          const replayedB = yield* Stream.runCollect(Stream.take(replayB.events, 2));
          expect(replayedA.map((e) => (e.kind === "event" ? e.eventId : null))).toEqual([
            "ev_anyone",
            "ev_only_a",
          ]);
          expect(replayedB.map((e) => (e.kind === "event" ? e.eventId : null))).toEqual([
            "ev_anyone",
            "ev_only_b",
          ]);

          yield* events.deliver({ maxDeliveries: 16 });
          const deliveredEvents = webhookBodies
            .map((raw) => JSON.parse(raw) as { type?: string; eventId?: string })
            .filter((msg) => msg.type !== "verification")
            .map((msg) => msg.eventId);
          expect(deliveredEvents).toContain("ev_anyone");
          expect(deliveredEvents).toContain("ev_only_a");
          expect(deliveredEvents).not.toContain("ev_only_b");
        }).pipe(Effect.provideService(Clock.Clock, clock.clock));
      }),
    { runs: 1 },
  ),

  "unmarked-pre-rollout": property(
    {},
    () =>
      Effect.gen(function* () {
        const clock = yield* makeControlledClock(START_MS);
        yield* Effect.gen(function* () {
          const { db, credentials, events } = yield* makeHarness();

          const initial = yield* events.follow({
            owner: OWNER,
            principal: "grant-a",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: {},
            cursor: null,
          });
          expect(initial.truncated).toBe(false);

          yield* clock.advance("500 millis");
          const t1 = yield* Clock.currentTimeMillis;
          yield* insertRawEvent(db, credentials, {
            eventId: "ev_pre_rollout_1",
            createdAt: t1,
            body: {
              data: { secret: "unknown-owner" },
              filters: { repo: "acme/widgets" },
            },
          });
          yield* events.record({
            app: APP_ID,
            accounts: [],
            events: [
              {
                name: EVENT_NAME,
                id: "ev_post_rollout",
                occurredAt: t1 + 1,
                data: { msg: "stamped" },
                filters: { repo: "acme/widgets" },
                account: null,
              },
            ],
          });

          const replayed = yield* events.follow({
            owner: OWNER,
            principal: "grant-a",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: {},
            cursor: initial.cursor,
          });
          expect(replayed.truncated).toBe(true);
          const got = yield* Stream.runCollect(Stream.take(replayed.events, 1));
          expect(got.map((e) => (e.kind === "event" ? e.eventId : null))).toEqual([
            "ev_post_rollout",
          ]);

          yield* clock.advance("1 millis");
          const live = yield* events.follow({
            owner: OWNER,
            principal: "grant-a",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: {},
            cursor: null,
          });
          const liveItems: Array<FollowedEvent> = [];
          const fiber = yield* Stream.runForEach(live.events, (item) =>
            Effect.sync(() => {
              liveItems.push(item);
            }),
          ).pipe(Effect.forkChild);
          yield* clock.sleeping("1 second");
          yield* clock.advance("200 millis");
          yield* insertRawEvent(db, credentials, {
            eventId: "ev_pre_rollout_live",
            createdAt: yield* Clock.currentTimeMillis,
            body: { data: { secret: "old-writer" }, filters: {} },
          });
          yield* clock.advance("1 second");
          yield* Fiber.interrupt(fiber);
          expect(liveItems.filter((item) => item.kind === "event")).toEqual([]);
          expect(liveItems.some((item) => item.kind === "heartbeat" && item.truncated)).toBe(true);
        }).pipe(Effect.provideService(Clock.Clock, clock.clock));
      }),
    { runs: 1 },
  ),

  "cursor-replay-bounds": property(
    {},
    () =>
      Effect.gen(function* () {
        const clock = yield* makeControlledClock(START_MS);
        yield* Effect.gen(function* () {
          const { sql, credentials, events } = yield* makeHarness();

          yield* events.record({
            app: APP_ID,
            accounts: [],
            events: [
              {
                name: EVENT_NAME,
                id: "ev_before_start",
                occurredAt: START_MS - 1_000,
                data: { n: 0 },
                filters: { repo: "acme/widgets", priority: 1 },
                account: null,
              },
            ],
          });
          yield* clock.advance("1 millis");
          const liveStartAt = yield* Clock.currentTimeMillis;
          const live = yield* events.follow({
            owner: OWNER,
            principal: "grant-1",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: { repo: "acme/widgets", priority: 1 },
            cursor: null,
          });
          expect(live.truncated).toBe(false);
          expect(live.cursor).toMatch(/^v1\.\d+\.[0-9a-f]{16}$/u);

          const { tracer, spans } = recordingTracer();
          const idleItems: Array<FollowedEvent> = [];
          const idleFiber = yield* Stream.runForEach(live.events, (item) =>
            Effect.sync(() => {
              idleItems.push(item);
            }),
          ).pipe(Effect.provideService(Tracer.Tracer, tracer), Effect.forkChild);
          yield* clock.sleeping("1 second");
          yield* clock.advance("2 seconds");
          yield* Fiber.interrupt(idleFiber);
          expect(idleItems.every((item) => item.kind === "heartbeat")).toBe(true);
          expect(spans).toEqual([]);

          yield* events.record({
            app: APP_ID,
            accounts: [],
            events: [
              {
                name: EVENT_NAME,
                id: "ev_at_start_now",
                occurredAt: yield* Clock.currentTimeMillis,
                data: { boundary: true },
                filters: { repo: "acme/boundary" },
                account: null,
              },
            ],
          });
          const boundaryLive = yield* events.follow({
            owner: OWNER,
            principal: "grant-boundary",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: { repo: "acme/boundary" },
            cursor: null,
          });
          const boundaryItems: Array<FollowedEvent> = [];
          const boundaryFiber = yield* Stream.runForEach(boundaryLive.events, (item) =>
            Effect.sync(() => {
              boundaryItems.push(item);
            }),
          ).pipe(Effect.forkChild);
          yield* clock.sleeping("1 second");
          yield* clock.advance("1 second");
          yield* Fiber.interrupt(boundaryFiber);
          expect(
            boundaryItems.filter((item) => item.kind === "event").map((item) => item.eventId),
          ).toEqual(["ev_at_start_now"]);
          expect(liveStartAt).toBe(START_MS + 1);

          const sameScopeCanonical = yield* events.follow({
            owner: OWNER,
            principal: "grant-1",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: { priority: 1, repo: "acme/widgets" },
            cursor: live.cursor,
          });
          expect(sameScopeCanonical.truncated).toBe(false);

          const unfilteredCursor = (yield* events.follow({
            owner: OWNER,
            principal: "grant-1",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: {},
            cursor: null,
          })).cursor;

          for (const bad of [
            {
              owner: OTHER_OWNER,
              principal: "grant-1",
              subject: "member-a",
              name: FULL_NAME,
              target: { app: null, event: null } as const,
              arguments: {},
              cursor: live.cursor,
            },
            {
              owner: OWNER,
              principal: "grant-other",
              subject: "member-a",
              name: FULL_NAME,
              target: { app: APP_ID, event: EVENT_NAME } as const,
              arguments: { repo: "acme/widgets", priority: 1 },
              cursor: live.cursor,
            },
            {
              owner: OWNER,
              principal: "grant-1",
              subject: "member-b",
              name: FULL_NAME,
              target: { app: APP_ID, event: EVENT_NAME } as const,
              arguments: { repo: "acme/widgets", priority: 1 },
              cursor: live.cursor,
            },
            {
              owner: OWNER,
              principal: "grant-1",
              subject: "member-a",
              name: FULL_NAME,
              target: { app: APP_ID, event: null } as const,
              arguments: {},
              cursor: unfilteredCursor,
            },
            {
              owner: OWNER,
              principal: "grant-1",
              subject: "member-a",
              name: "other.event",
              target: { app: APP_ID, event: EVENT_NAME } as const,
              arguments: { repo: "acme/widgets", priority: 1 },
              cursor: live.cursor,
            },
            {
              owner: OWNER,
              principal: "grant-1",
              subject: "member-a",
              name: FULL_NAME,
              target: { app: APP_ID, event: EVENT_NAME } as const,
              arguments: { repo: "acme/other", priority: 1 },
              cursor: live.cursor,
            },
            {
              owner: OWNER,
              principal: "grant-1",
              subject: "member-a",
              name: FULL_NAME,
              target: { app: APP_ID, event: EVENT_NAME } as const,
              arguments: { repo: "acme/widgets", priority: 1 },
              cursor: "v2.1234.0123456789abcdef",
            },
          ]) {
            const rejected = yield* Effect.result(
              events.follow({
                owner: bad.owner,
                principal: bad.principal,
                subject: bad.subject,
                name: bad.name,
                target: bad.target,
                arguments: bad.arguments,
                cursor: bad.cursor,
              }),
            );
            expect(Result.isFailure(rejected)).toBe(true);
            if (Result.isFailure(rejected)) {
              expect(rejected.failure._tag).toBe("EventSubscriptionInvalid");
              if (rejected.failure._tag === "EventSubscriptionInvalid")
                expect(rejected.failure.field).toBe("cursor");
            }
          }

          const selStart = yield* events.follow({
            owner: OWNER,
            principal: "grant-sel",
            subject: "member-a",
            name: "executor.app_event",
            target: { app: null, event: null },
            arguments: {},
            selection: {},
            cursor: null,
          });
          yield* clock.advance("500 millis");
          yield* events.record({
            app: APP_ID,
            accounts: [],
            events: [
              {
                name: EVENT_NAME,
                id: "ev_sel_1",
                occurredAt: yield* Clock.currentTimeMillis,
                data: { ok: true },
                filters: { repo: "acme/widgets", priority: 1 },
                account: null,
              },
            ],
          });
          const selReplay = yield* events.follow({
            owner: OWNER,
            principal: "grant-sel",
            subject: "member-a",
            name: "executor.app_event",
            target: { app: null, event: null },
            arguments: {},
            selection: {},
            cursor: selStart.cursor,
          });
          expect(selReplay.truncated).toBe(false);
          const selFirst = yield* Stream.runCollect(Stream.take(selReplay.events, 1));
          expect(selFirst[0]).toMatchObject({
            kind: "event",
            eventId: "ev_sel_1",
            name: "executor.app_event",
            data: { app: APP_SLUG, event: EVENT_NAME, data: { ok: true } },
          });

          yield* clock.advance("1 millis");
          const tenMinBase = yield* events.follow({
            owner: OWNER,
            principal: "grant-1",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: { repo: "acme/widgets", priority: 1 },
            cursor: null,
          });
          yield* clock.advance("1 minute");
          yield* events.record({
            app: APP_ID,
            accounts: [],
            events: [
              {
                name: EVENT_NAME,
                id: "ev_old_maxage",
                occurredAt: yield* Clock.currentTimeMillis,
                data: { age: "old" },
                filters: { repo: "acme/widgets", priority: 1 },
                account: null,
              },
            ],
          });
          yield* clock.advance("510 seconds");
          yield* events.record({
            app: APP_ID,
            accounts: [],
            events: [
              {
                name: EVENT_NAME,
                id: "ev_recent_maxage",
                occurredAt: yield* Clock.currentTimeMillis,
                data: { age: "recent" },
                filters: { repo: "acme/widgets", priority: 1 },
                account: null,
              },
            ],
          });
          yield* clock.advance("30 seconds");
          const maxAgeReplay = yield* events.follow({
            owner: OWNER,
            principal: "grant-1",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: { repo: "acme/widgets", priority: 1 },
            cursor: tenMinBase.cursor,
            maxAgeMs: 60_000,
          });
          expect(maxAgeReplay.truncated).toBe(true);
          const maxAgeGot = yield* Stream.runCollect(Stream.take(maxAgeReplay.events, 1));
          expect(maxAgeGot.map((e) => (e.kind === "event" ? e.eventId : null))).toEqual([
            "ev_recent_maxage",
          ]);
          const shortAge = yield* events.follow({
            owner: OWNER,
            principal: "grant-1",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: { repo: "acme/widgets", priority: 1 },
            cursor: null,
            maxAgeMs: 1_000,
          });
          const shortAgeLive = yield* Stream.runCollect(Stream.take(shortAge.events, 3)).pipe(
            Effect.forkChild,
          );
          yield* clock.sleeping("1 second");
          yield* clock.advance("3 seconds");
          expect(yield* Fiber.join(shortAgeLive)).toMatchObject(
            Array.from({ length: 3 }, () => ({ kind: "heartbeat", truncated: false })),
          );

          yield* clock.advance("55 minutes");
          yield* events.record({
            app: APP_ID,
            accounts: [],
            events: [
              {
                name: EVENT_NAME,
                id: "ev_within_1h",
                occurredAt: yield* Clock.currentTimeMillis,
                data: { window: "1h" },
                filters: { repo: "acme/widgets", priority: 1 },
                account: null,
              },
            ],
          });
          const oneHourReplay = yield* events.follow({
            owner: OWNER,
            principal: "grant-1",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: { repo: "acme/widgets", priority: 1 },
            cursor: tenMinBase.cursor,
          });
          expect(oneHourReplay.truncated).toBe(true);
          const oneHourGot = yield* Stream.runCollect(Stream.take(oneHourReplay.events, 2));
          expect(oneHourGot.map((e) => (e.kind === "event" ? e.eventId : null))).toEqual([
            "ev_recent_maxage",
            "ev_within_1h",
          ]);

          yield* clock.advance("1 millis");
          const capBase = yield* events.follow({
            owner: OWNER,
            principal: "grant-cap",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: { repo: "acme/cap" },
            cursor: null,
          });
          yield* clock.advance("1 second");
          const capStart = yield* Clock.currentTimeMillis;
          const capRows = yield* Effect.forEach(
            Array.from({ length: 1_005 }, (_, index) => index),
            (index) =>
              Effect.gen(function* () {
                const id = StoredEventId.make(`evr_cap_${String(index).padStart(4, "0")}`);
                const encrypted = yield* credentials
                  .encrypt(
                    id,
                    Redacted.make({
                      data: { index },
                      filters: { repo: "acme/cap" },
                      audience: "anyone",
                    }),
                  )
                  .pipe(Effect.orDie);
                const timestamp = new Date(capStart + index);
                return {
                  id,
                  app: APP_ID,
                  name: EVENT_NAME,
                  event_id: `cap_${index}`,
                  account: null,
                  accounts: "[]",
                  occurred_at: timestamp,
                  encrypted,
                  created_at: timestamp,
                };
              }),
            { concurrency: 16 },
          );
          yield* Effect.forEach(
            Arr.chunksOf(capRows, 200),
            (chunk) =>
              sql`insert into executor_events ${sql.insert([...chunk])}`.pipe(Effect.orDie),
            { discard: true },
          );
          yield* clock.advance("2 seconds");
          const capped = yield* events.follow({
            owner: OWNER,
            principal: "grant-cap",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: { repo: "acme/cap" },
            cursor: capBase.cursor,
          });
          expect(capped.truncated).toBe(true);
          const capCollected: Array<FollowedEvent> = [];
          const capFiber = yield* Stream.runForEach(capped.events, (item) =>
            Effect.sync(() => {
              capCollected.push(item);
            }),
          ).pipe(Effect.forkChild);
          yield* clock.sleeping("1 second");
          yield* clock.advance("1 second");
          yield* Fiber.interrupt(capFiber);
          const capEvents = capCollected.filter((item) => item.kind === "event");
          expect(capEvents).toHaveLength(1_000);
          expect(capEvents[0]!.eventId).toBe("cap_5");
          expect(capEvents.at(-1)!.eventId).toBe("cap_1004");

          yield* clock.advance("1 second");
          const liveCapStream = yield* events.follow({
            owner: OWNER,
            principal: "grant-live-cap",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: { repo: "acme/live-cap" },
            cursor: null,
          });
          const liveCapCollected: Array<FollowedEvent> = [];
          const liveCapFiber = yield* Stream.runForEach(liveCapStream.events, (item) =>
            Effect.sync(() => {
              liveCapCollected.push(item);
            }),
          ).pipe(Effect.forkChild);
          yield* clock.sleeping("1 second");
          const liveCapStart = yield* Clock.currentTimeMillis;
          const liveCapRows = yield* Effect.forEach(
            Array.from({ length: 1_005 }, (_, index) => index),
            (index) =>
              Effect.gen(function* () {
                const id = StoredEventId.make(`evr_live_cap_${String(index).padStart(4, "0")}`);
                const encrypted = yield* credentials
                  .encrypt(
                    id,
                    Redacted.make({
                      data: { index },
                      filters: { repo: "acme/live-cap" },
                      audience: "anyone",
                    }),
                  )
                  .pipe(Effect.orDie);
                const timestamp = new Date(liveCapStart + index);
                return {
                  id,
                  app: APP_ID,
                  name: EVENT_NAME,
                  event_id: `live_cap_${index}`,
                  account: null,
                  accounts: "[]",
                  occurred_at: timestamp,
                  encrypted,
                  created_at: timestamp,
                };
              }),
            { concurrency: 16 },
          );
          yield* Effect.forEach(
            Arr.chunksOf(liveCapRows, 200),
            (chunk) =>
              sql`insert into executor_events ${sql.insert([...chunk])}`.pipe(Effect.orDie),
            { discard: true },
          );
          yield* clock.advance("2 seconds");
          yield* Fiber.interrupt(liveCapFiber);
          const liveCapEvents = liveCapCollected.filter((item) => item.kind === "event");
          expect(liveCapEvents).toHaveLength(1_000);
          expect(liveCapEvents[0]!.eventId).toBe("live_cap_5");
          expect(liveCapEvents.at(-1)!.eventId).toBe("live_cap_1004");
          expect(liveCapCollected.some((item) => item.kind === "heartbeat" && item.truncated)).toBe(
            true,
          );
        }).pipe(Effect.provideService(Clock.Clock, clock.clock));
      }),
    { runs: 1 },
  ),

  "store-fault": property(
    {},
    () =>
      Effect.gen(function* () {
        const clock = yield* makeControlledClock(START_MS);
        yield* Effect.gen(function* () {
          const { sql, events } = yield* makeHarness();
          const live = yield* events.follow({
            owner: OWNER,
            principal: "grant-1",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: {},
            cursor: null,
          });
          const received: Array<FollowedEvent> = [];
          const fiber = yield* Stream.runForEach(live.events, (item) =>
            Effect.sync(() => {
              received.push(item);
            }),
          ).pipe(Effect.forkChild);
          yield* clock.sleeping("1 second");
          yield* events.record({
            app: APP_ID,
            accounts: [],
            events: [
              {
                name: EVENT_NAME,
                id: "ev_during_outage",
                occurredAt: START_MS,
                data: { ok: true },
                filters: {},
                account: null,
              },
            ],
          });
          yield* sql`alter table executor_events rename to executor_events_away`.pipe(Effect.orDie);
          yield* clock.advance("12 seconds");
          expect(received.map(({ kind }) => kind)).toEqual(
            Array.from({ length: 12 }, () => "fault"),
          );
          expect(new Set(received.map(({ cursor }) => cursor))).toEqual(new Set([live.cursor]));
          yield* sql`alter table executor_events_away rename to executor_events`.pipe(Effect.orDie);
          yield* clock.advance("1 second");
          yield* Fiber.interrupt(fiber);
          expect(received.slice(12)).toMatchObject([
            { kind: "event", eventId: "ev_during_outage", data: { ok: true } },
          ]);
        }).pipe(Effect.provideService(Clock.Clock, clock.clock));
      }),
    { runs: 1 },
  ),

  "late-commit-overlap": property(
    {},
    () =>
      Effect.gen(function* () {
        const clock = yield* makeControlledClock(START_MS);
        yield* Effect.gen(function* () {
          const { db, credentials, events } = yield* makeHarness();

          const live = yield* events.follow({
            owner: OWNER,
            principal: "grant-1",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: {},
            cursor: null,
          });
          const received: Array<FollowedEvent> = [];
          const fiber = yield* Stream.runForEach(live.events, (item) =>
            Effect.sync(() => {
              received.push(item);
            }),
          ).pipe(Effect.forkChild);
          yield* clock.sleeping("1 second");

          yield* clock.advance("5 seconds");
          const heartbeatsAt5 = received.filter((item) => item.kind === "heartbeat");
          expect(heartbeatsAt5.length).toBe(5);
          expect(heartbeatsAt5.at(-1)!.cursor.split(".")[1]).toBe(String(START_MS));

          yield* insertRawEvent(db, credentials, {
            eventId: "ev_late_commit",
            createdAt: START_MS + 2_000,
            body: {
              data: { late: true },
              filters: {},
              audience: "anyone",
            },
          });

          yield* clock.advance("2 seconds");
          const delivered = received.filter((item) => item.kind === "event");
          expect(delivered.map((item) => item.eventId)).toEqual(["ev_late_commit"]);

          yield* clock.advance("8 seconds");
          yield* Fiber.interrupt(fiber);
          const lastCursor = received.at(-1)!.cursor;
          expect(lastCursor.split(".")[1]).toBe(String(START_MS + 5_000));

          yield* clock.advance("1 second");
          yield* insertRawEvent(db, credentials, {
            eventId: "ev_late_reconnect",
            createdAt: START_MS + 8_000,
            body: {
              data: { reconnect: true },
              filters: {},
              audience: "anyone",
            },
          });
          const reconnected = yield* events.follow({
            owner: OWNER,
            principal: "grant-1",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: {},
            cursor: lastCursor,
          });
          expect(reconnected.truncated).toBe(false);
          const replayed = yield* Stream.runCollect(Stream.take(reconnected.events, 1));
          expect(replayed.map((item) => (item.kind === "event" ? item.eventId : null))).toEqual([
            "ev_late_reconnect",
          ]);

          yield* clock.advance("1 second");
          const pausedStream = yield* events.follow({
            owner: OWNER,
            principal: "grant-paused",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: { repo: "acme/paused" },
            cursor: null,
          });
          const pull = yield* Stream.toPull(pausedStream.events);
          const pullAfterTick = Effect.gen(function* () {
            const f = yield* pull.pipe(Effect.forkChild);
            yield* clock.sleeping("1 second");
            yield* clock.advance("1 second");
            return yield* Fiber.join(f);
          });

          const firstChunk = yield* pullAfterTick;
          expect(firstChunk.every((item) => item.kind === "heartbeat" && !item.truncated)).toBe(
            true,
          );

          yield* clock.advance("15 seconds");
          yield* events.record({
            app: APP_ID,
            accounts: [],
            events: [
              {
                name: EVENT_NAME,
                id: "ev_during_short_pause",
                occurredAt: yield* Clock.currentTimeMillis,
                data: { paused: "short" },
                filters: { repo: "acme/paused" },
                account: null,
              },
            ],
          });
          yield* clock.advance("20 seconds");
          const shortChunk = yield* pullAfterTick;
          expect(
            shortChunk.filter((item) => item.kind === "event").map((item) => item.eventId),
          ).toEqual(["ev_during_short_pause"]);
          expect(shortChunk.some((item) => item.kind === "heartbeat" && item.truncated)).toBe(
            false,
          );

          yield* clock.advance("1 minute");
          yield* events.record({
            app: APP_ID,
            accounts: [],
            events: [
              {
                name: EVENT_NAME,
                id: "ev_missed_long_pause",
                occurredAt: yield* Clock.currentTimeMillis,
                data: { paused: "missed" },
                filters: { repo: "acme/paused" },
                account: null,
              },
            ],
          });
          yield* clock.advance("65 minutes");
          yield* events.record({
            app: APP_ID,
            accounts: [],
            events: [
              {
                name: EVENT_NAME,
                id: "ev_within_long_pause",
                occurredAt: yield* Clock.currentTimeMillis,
                data: { paused: "recovered" },
                filters: { repo: "acme/paused" },
                account: null,
              },
            ],
          });
          const longChunk = yield* pullAfterTick;
          expect(
            longChunk.filter((item) => item.kind === "event").map((item) => item.eventId),
          ).toEqual(["ev_within_long_pause"]);
          expect(longChunk.some((item) => item.kind === "heartbeat" && item.truncated)).toBe(true);

          yield* clock.advance("1 second");
          const clampBase = yield* Clock.currentTimeMillis;
          const clampStream = yield* events.follow({
            owner: OWNER,
            principal: "grant-clamp",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: { repo: "acme/clamp" },
            cursor: null,
          });
          const clampPull = yield* Stream.toPull(clampStream.events);
          const pullClampTick = Effect.gen(function* () {
            const f = yield* clampPull.pipe(Effect.forkChild);
            yield* clock.sleeping("1 second");
            yield* clock.advance("1 second");
            return yield* Fiber.join(f);
          });
          yield* clock.advance("99 seconds");
          const at100s = yield* pullClampTick;
          expect(at100s.every((item) => item.kind === "heartbeat" && !item.truncated)).toBe(true);
          yield* clock.advance("3594 seconds");
          yield* insertRawEvent(db, credentials, {
            eventId: "ev_clamped_overlap_92s",
            createdAt: clampBase + 92_000,
            body: {
              data: { late: "clamped" },
              filters: { repo: "acme/clamp" },
              audience: "anyone",
            },
          });
          const at3695s = yield* pullClampTick;
          expect(at3695s.filter((item) => item.kind === "event")).toEqual([]);
          expect(at3695s.some((item) => item.kind === "heartbeat" && item.truncated)).toBe(true);
        }).pipe(Effect.provideService(Clock.Clock, clock.clock));
      }),
    { runs: 1 },
  ),

  "idle-standing-revocation": property(
    {},
    () =>
      Effect.gen(function* () {
        const clock = yield* makeControlledClock(START_MS);
        yield* Effect.gen(function* () {
          let revoked = false;
          const { events } = yield* makeHarness({
            standing: () => (revoked ? Effect.fail(new EventAccessRevoked()) : Effect.void),
          });

          const live = yield* events.follow({
            owner: OWNER,
            principal: "grant-idle",
            subject: "member-a",
            name: FULL_NAME,
            target: { app: APP_ID, event: EVENT_NAME },
            arguments: {},
            cursor: null,
          });
          const received: Array<FollowedEvent> = [];
          const fiber = yield* Stream.runForEach(live.events, (item) =>
            Effect.sync(() => {
              received.push(item);
            }),
          ).pipe(Effect.forkChild);
          yield* clock.sleeping("1 second");

          yield* clock.advance("2 seconds");
          expect(received.filter((item) => item.kind === "heartbeat")).toHaveLength(2);

          revoked = true;
          yield* clock.advance("1 second");
          const exit = fiber.pollUnsafe();
          yield* Fiber.interrupt(fiber);
          expect(
            exit,
            "revoking an idle grant terminates the stream on the next poll tick",
          ).toBeDefined();
          expect(exit !== undefined && Exit.isFailure(exit)).toBe(true);
          if (exit !== undefined && Exit.isFailure(exit)) {
            const error = yield* Effect.flip(exit);
            expect(error._tag).toBe("EventAccessRevoked");
          }

          const startup = yield* Effect.result(
            events.follow({
              owner: OWNER,
              principal: "grant-idle",
              subject: "member-a",
              name: FULL_NAME,
              target: { app: APP_ID, event: EVENT_NAME },
              arguments: {},
              cursor: null,
            }),
          );
          expect(Result.isFailure(startup)).toBe(true);
          if (Result.isFailure(startup)) expect(startup.failure._tag).toBe("EventAccessRevoked");

          const probe = yield* Effect.result(
            events.follow({
              owner: OWNER,
              principal: "grant-idle",
              subject: "member-a",
              name: "widgets.nonexistent",
              target: { app: APP_ID, event: "nonexistent" },
              arguments: { invalidFilter: "probe" },
              cursor: null,
            }),
          );
          expect(Result.isFailure(probe)).toBe(true);
          if (Result.isFailure(probe)) expect(probe.failure._tag).toBe("EventAccessRevoked");
        }).pipe(Effect.provideService(Clock.Clock, clock.clock));
      }),
    { runs: 1 },
  ),
});
