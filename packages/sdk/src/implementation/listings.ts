import {
  Cause,
  Clock,
  Effect,
  Exit,
  Fiber,
  Option,
  Result,
  Schema,
  Scope,
  Semaphore,
} from "effect";
import {
  defaultToolListingPolicy,
  durableHeadStartMillis,
  largeListingCallWaitMillis,
  listingRetry,
  type BackgroundWork,
  type DeclarationCache,
  type LargeListingTurn,
  type PendingLoad,
  type ToolListingPolicy,
} from "../contracts/declarations.ts";
import {
  refusedHostApi,
  type Tool,
  ToolListingBusy,
  ToolListingTimedOut,
  ToolSearchListing,
  ToolSearchUnavailable,
  type AppEvaluationFailed,
  type AppProviderFailed,
  type BackgroundBudget,
  type ToolListOptions,
  type ToolRouter,
} from "../contracts/tools.ts";
import { ListingStages, type ListingStage } from "../contracts/runtime.ts";
import type { AppAccounts } from "../contracts/apps.ts";
import { OAuthReconnectRequired } from "../contracts/oauth.ts";
import type { OwnerId, VersionId } from "../contracts/shared.ts";
import { declarationScope, type Declarations } from "./declarations.ts";
import { makeHandoff } from "./handoff.ts";
import { decodeListing, shareListing } from "./listing-json.ts";
import { listingReaches, makeLargeLoad } from "./large-turns.ts";
import type { makeOAuth } from "./oauth.ts";
import { listingConnection, reconnectReported, resolve, type InvocationSnapshot } from "./tools.ts";
import type { ToolSearch } from "./tool-search.ts";

export interface ToolListing {
  readonly catalog: {
    readonly version: VersionId;
    readonly accounts: AppAccounts;
  };
  readonly items: ReadonlyArray<Tool>;
  readonly routers: ReadonlyArray<ToolRouter>;
  readonly itemChars?: ReadonlyArray<number>;
}

export type ListingFailure = AppEvaluationFailed | AppProviderFailed | ToolListingTimedOut;

const reached = (stage: ListingStage) => Effect.map(ListingStages, (observe) => observe?.(stage));
type ResolveError = Effect.Error<ReturnType<typeof resolve>>;

interface Served {
  readonly listing: ToolListing;
  readonly at: number;
}

type Evaluate = (
  context: Effect.Success<ReturnType<typeof resolve>>,
) => Effect.Effect<ToolListing, AppEvaluationFailed | AppProviderFailed | ResolveError>;

export interface SearchableAhead {
  readonly running: PendingLoad | undefined;
  readonly kept: Effect.Success<ReturnType<ToolSearch["listing"]>> | undefined;
  readonly access: Result.Result<void, Effect.Error<ReturnType<Declarations["authorize"]>>>;
}

interface ListingRead extends ToolListOptions {
  readonly resolved?: Effect.Success<ReturnType<typeof resolve>>;
  readonly authorized?: boolean;
  readonly retain?: boolean;
  readonly hosted?: boolean;
  readonly followChanges?: boolean;
  readonly newerThan?: number;
  readonly turnWaitMillis?: number;
}

class Listed {
  readonly listing: ToolListing;
  constructor(listing: ToolListing) {
    this.listing = listing;
  }
}
class Evaluated {
  readonly listed: Listed;
  readonly bytes: number;
  readonly sizes: ReturnType<typeof shareListing>["sizes"];
  readonly json: ReturnType<typeof shareListing>["json"];
  constructor(shared: ReturnType<typeof shareListing>) {
    this.listed = new Listed({ ...shared.listing, itemChars: shared.itemChars });
    this.bytes = shared.bytes;
    this.sizes = shared.sizes;
    this.json = shared.json;
  }
}
class Failed {
  readonly error: ListingFailure;
  readonly at: number;
  readonly quickInARow: number;
  readonly retryAt: number;
  constructor(error: ListingFailure, at: number, quickInARow = 0) {
    this.error = error;
    this.at = at;
    this.quickInARow = quickInARow;
    this.retryAt =
      quickInARow === 0
        ? at
        : at + Math.min(listingRetry.firstMillis * 2 ** (quickInARow - 1), listingRetry.mostMillis);
  }
}
class Renewal {
  readonly failure: AppEvaluationFailed | AppProviderFailed | undefined;
  readonly partial: boolean;
  constructor(failure?: AppEvaluationFailed | AppProviderFailed, partial = false) {
    this.failure = failure;
    this.partial = partial;
  }
}
class Unkept {
  readonly error: ResolveError | ToolListingBusy;
  constructor(error: ResolveError | ToolListingBusy) {
    this.error = error;
  }
}
class Stopped {
  readonly elapsedMs: number;
  constructor(elapsedMs: number) {
    this.elapsedMs = elapsedMs;
  }
}
type Outcome = Evaluated | Failed | Unkept | Stopped;

const partial = (routers: ReadonlyArray<ToolRouter>) =>
  routers.some((router) => router.path === "" && router.error !== undefined);

const connectionWithoutRevision = (state: InvocationSnapshot) =>
  declarationScope("tools.list", state).live;

const renewalsRunning = new WeakMap<DeclarationCache, Map<string, number>>();
const passing = (error: ListingFailure, quick: boolean) => {
  switch (error._tag) {
    case "ToolListingTimedOut":
      return false;
    case "AppProviderFailed":
      return quick && ["forbidden", "rejected", "rate_limited"].includes(error.reason);
    case "AppEvaluationFailed": {
      const { mcp, skills, failure } = error;
      const status = mcp?.status ?? skills?.status ?? failure?.fields?.["status"];
      return (
        refusedHostApi(failure) ||
        (quick &&
          (status === 403 ||
            status === 429 ||
            skills?.reason === "rate_limited" ||
            failure?.source === "storage"))
      );
    }
  }
};

export const makeListings = (options: {
  readonly cache: DeclarationCache;
  readonly background: BackgroundWork | undefined;
  readonly declarations: Declarations;
  readonly resolveAccount: ReturnType<typeof makeOAuth>["resolveSelected"];
  readonly policy?: ToolListingPolicy;
  readonly search: ToolSearch;
}) => {
  const policy = options.policy ?? defaultToolListingPolicy;
  const { cache, background, search } = options;
  const searchFillLimit = 2;
  const searchFillGate = Semaphore.makeUnsafe(searchFillLimit);
  const renewalRetryMillis = Math.min(10 * 60_000, policy.renewMillis);
  const large = policy.large;
  const veryLarge = (id: string) =>
    large !== undefined && (cache.listingChars(id) ?? 0) >= large.chars;
  const readerTurn = Effect.fnUntraced(function* (
    scope: Scope.Scope,
    identity: Pick<typeof ToolListingBusy.Type, "app" | "version">,
    options: {
      readonly background: boolean;
      readonly waitMillis: number;
      readonly turnMillis?: number;
    },
  ) {
    let turn: LargeListingTurn | undefined;
    const end = Effect.suspend(() => {
      const ending = turn;
      turn = undefined;
      return ending === undefined ? Effect.void : ending.end;
    });
    yield* Scope.addFinalizer(scope, end);
    const take = (waitMillis: number) =>
      Effect.suspend(() =>
        large === undefined || turn !== undefined
          ? Effect.succeed(true)
          : cache.largeListings.take({
              waitMillis,
              turnMillis: options.turnMillis ?? large.readMillis,
              yields: () => options.background,
              taken: (next) => {
                turn = next;
              },
            }),
      );
    const wait = Effect.gen(function* () {
      const from = yield* Clock.currentTimeMillis;
      if (yield* take(options.waitMillis)) return;
      const waitedMs = (yield* Clock.currentTimeMillis) - from;
      return yield* Effect.fail(new ToolListingBusy({ ...identity, waitedMs }));
    }).pipe(Effect.withSpan("sdk.tools.listing.turn"));
    return { take, wait, end };
  });
  type ReaderTurn = Effect.Success<ReturnType<typeof readerTurn>>;
  const turnUnlessLoaded = (turn: ReaderTurn, load: PendingLoad) =>
    Effect.gen(function* () {
      const came = yield* Effect.raceFirst(
        turn.wait.pipe(
          Effect.as(true),
          Effect.catchTag("ToolListingBusy", (busy) =>
            load.done.isSettled() || load.large?.began !== undefined
              ? Effect.succeed(false)
              : Effect.fail(busy),
          ),
        ),
        load.done.await.pipe(
          Effect.as(false),
          Effect.catchDefect(() => Effect.never),
        ),
      );
      if (!came) yield* turn.end;
      return came;
    });
  const recallInTurn = <A extends { readonly json: string }, E, R>(
    id: string,
    turn: ReaderTurn,
    recall: Effect.Effect<A | undefined, E, R>,
    options: {
      readonly usable?: (recalled: A) => boolean;
      readonly found?: Effect.Effect<unknown>;
    } = {},
  ) =>
    Effect.gen(function* () {
      const usable = Effect.map(recall, (recalled) => {
        if (recalled === undefined) return undefined;
        const unusable = options.usable?.(recalled) === false;
        if (large !== undefined)
          cache.listingSized(
            id,
            unusable
              ? Math.max(cache.listingChars(id) ?? 0, recalled.json.length)
              : recalled.json.length,
          );
        return unusable ? undefined : recalled;
      });
      if (!veryLarge(id)) {
        const first = yield* Effect.flatMap(usable, (recalled) =>
          Effect.gen(function* () {
            if (!veryLarge(id)) return { recalled };
            if (recalled !== undefined) yield* options.found ?? Effect.void;
            const free = recalled === undefined || (yield* turn.take(0));
            const beside = cache.pending(id)?.large;
            if (beside !== undefined) yield* beside.found.settle(undefined);
            return free ? { recalled } : undefined;
          }),
        );
        if (first !== undefined) return first.recalled;
      }
      yield* turn.wait;
      const recalled = yield* usable;
      if (recalled === undefined) yield* turn.end;
      return recalled;
    });
  const renewalKey = (id: string) => `${id}:renewal`;
  const renewingIds = renewalsRunning.get(cache) ?? new Map<string, number>();
  renewalsRunning.set(cache, renewingIds);
  const index = (state: InvocationSnapshot, id: string, listing: ToolListing, at: number) =>
    search
      .write(state, ToolSearchListing.make(id), listing, at)
      .pipe(Effect.catchCause(() => Effect.logWarning("Tool search rows were not saved")));
  const recalledListing = (
    state: InvocationSnapshot,
    id: string,
    recalled: { readonly at: number; readonly json: string },
  ) =>
    Effect.gen(function* () {
      const known = cache.shared(id, recalled.at);
      const decoded =
        known instanceof Listed
          ? Option.some(known.listing)
          : yield* decodeListing(recalled.json).pipe(Effect.option);
      if (Option.isNone(decoded)) return undefined;
      const listed = known instanceof Listed ? known : new Listed(decoded.value);
      yield* cache.set(id, {
        kind: "value",
        app: state.app.id,
        at: recalled.at,
        value: listed,
        bytes: recalled.json.length * 2,
      });
      return listed;
    });
  const renewal = (
    id: string,
    state: InvocationSnapshot,
    started: number,
    failure?: AppEvaluationFailed | AppProviderFailed,
    partial?: boolean,
  ) =>
    cache.set(renewalKey(id), {
      kind: "value",
      app: state.app.id,
      at: started,
      value: new Renewal(failure, partial),
      bytes: 0,
    });
  const readAt = (
    state: InvocationSnapshot,
    evaluate: Evaluate,
    read: ListingRead = {},
    earlier?: PendingLoad,
  ) =>
    read.turn === undefined
      ? Effect.scopedWith((scope) => readIn(scope, state, evaluate, read, earlier))
      : Effect.flatMap(Scope.fork(read.turn), (scope) =>
          readIn(scope, state, evaluate, read, earlier).pipe(
            Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
          ),
        );
  const readIn = (
    scope: Scope.Scope,
    state: InvocationSnapshot,
    evaluate: Evaluate,
    read: ListingRead,
    earlier: PendingLoad | undefined,
  ) =>
    Effect.gen(function* () {
      const identity = { app: state.app.id, version: state.version.id };
      const evaluated = (
        read.resolved === undefined
          ? resolve(state, options.resolveAccount)
          : Effect.succeed(read.resolved)
      ).pipe(Effect.flatMap(evaluate));
      const now = yield* Clock.currentTimeMillis;
      yield* Effect.annotateCurrentSpan(
        "executor.tools.list.partitioned",
        listingConnection(state) !== undefined,
      );
      if (policy.maxStaleMillis <= 0) return { listing: yield* evaluated, at: now };
      if (connectionWithoutRevision(state)) {
        yield* Effect.annotateCurrentSpan("executor.declarations.cache", "live");
        yield* reached("evaluate");
        return { listing: yield* evaluated, at: now };
      }
      const id = yield* options.declarations.key("tools.list", state);
      const authorize =
        read.authorized === true ? Effect.void : options.declarations.authorize(state);
      const turn = yield* readerTurn(scope, identity, {
        background: read.hosted === true,
        waitMillis: read.turnWaitMillis ?? large?.waitMillis ?? 0,
      });
      const timedOut = (elapsedMs: number, running: boolean) =>
        new ToolListingTimedOut({ ...identity, elapsedMs, running });
      const pendingLoad = (started: number): PendingLoad => ({
        started,
        waiters: 0,
        overdue: false,
        unwatched: makeHandoff(),
        done: makeHandoff(),
        ...(large === undefined ? {} : { large: makeLargeLoad() }),
      });

      const quickFailures = Effect.map(cache.get(id), (known) =>
        known?.kind === "value" && known.value instanceof Failed ? known.value.quickInARow : 0,
      );
      const keep = (outcome: Outcome, load: PendingLoad) =>
        Effect.gen(function* () {
          if (outcome instanceof Evaluated) {
            yield* Effect.annotateCurrentSpan(outcome.sizes);
            if (large !== undefined) cache.listingSized(id, outcome.bytes / 2);
            if (partial(outcome.listed.listing.routers)) return;
            if (read.retain !== false)
              return yield* cache.set(id, {
                kind: "value",
                app: state.app.id,
                at: load.started,
                value: outcome.listed,
                bytes: outcome.bytes,
              });
            if ((yield* quickFailures) > 0) cache.forget(id);
            return;
          }
          if (!(outcome instanceof Failed)) return;
          const quick =
            outcome.error._tag !== "ToolListingTimedOut" &&
            outcome.at - began(load) < policy.slowFailureMillis;
          if (passing(outcome.error, quick)) return;
          const current = yield* cache.get(id);
          if (
            current?.kind === "value" &&
            current.value instanceof Listed &&
            outcome.at - current.at < policy.maxStaleMillis
          )
            return;
          yield* cache.set(id, {
            kind: "value",
            app: state.app.id,
            at: load.started,
            value: quick
              ? new Failed(outcome.error, outcome.at, (yield* quickFailures) + 1)
              : outcome,
            bytes: 0,
          });
        });
      const store = (outcome: Outcome, load: PendingLoad) =>
        outcome instanceof Evaluated && !partial(outcome.listed.listing.routers)
          ? options.declarations
              .persist(
                state.app.id,
                id,
                outcome.json.pipe(
                  Effect.map((json) => ({
                    at: load.started,
                    json,
                    until: load.started + policy.maxStaleMillis,
                  })),
                ),
              )
              .pipe(Effect.andThen(index(state, id, outcome.listed.listing, load.started)))
          : Effect.void;
      const began = (load: PendingLoad) => load.large?.began ?? load.started;
      const unwatched = (load: PendingLoad) =>
        Effect.gen(function* () {
          yield* Effect.sleep(policy.loadMillis);
          if (load.waiters > 0) yield* load.unwatched.await;
          const at = yield* Clock.currentTimeMillis;
          return new Failed(timedOut(at - began(load), false), at);
        });
      const largeEvaluation = (
        load: PendingLoad,
        loaded: Effect.Effect<ToolListing | Failed | Unkept>,
      ) => {
        const own = load.large;
        if (large === undefined || own === undefined) return undefined;
        const take = Effect.gen(function* () {
          const waited = (yield* Clock.currentTimeMillis) - load.started;
          return yield* cache.largeListings.take({
            waitMillis: Math.max(0, large.waitMillis - waited),
            turnMillis: large.buildMillis,
            yields: () => own.readers === 0,
            taken: own.taken,
          });
        });
        const busy = Effect.map(
          Clock.currentTimeMillis,
          (at) => new Unkept(new ToolListingBusy({ ...identity, waitedMs: at - load.started })),
        );
        const inTurn: Effect.Effect<ToolListing | Failed | Unkept> = Effect.gen(function* () {
          if (!(yield* take)) return yield* busy;
          const wanted = own.turn()?.wanted ?? Effect.never;
          const done = yield* Effect.raceFirst(
            loaded,
            Effect.flatMap(wanted, () =>
              own.readers > 0 ? Effect.never : Effect.succeed(undefined),
            ),
          );
          if (done !== undefined) return done;
          own.began = undefined;
          yield* own.end;
          return yield* inTurn;
        });
        return Effect.gen(function* () {
          if (veryLarge(id)) return yield* inTurn;
          const done = yield* Effect.raceFirst(loaded, Effect.asVoid(own.found.await));
          if (done === undefined) {
            own.began = undefined;
            return yield* inTurn;
          }
          if (done instanceof Failed || done instanceof Unkept) return done;
          if (!listingReaches(done.items, large.chars) || (yield* take)) return done;
          return yield* busy;
        });
      };
      const run = (load: PendingLoad, owner: "host" | "reader") => {
        const loaded: Effect.Effect<ToolListing | Failed | Unkept> = Effect.gen(function* () {
          if (load.large !== undefined) load.large.began = yield* Clock.currentTimeMillis;
          return yield* evaluated.pipe(
            Effect.catch((error) =>
              Clock.currentTimeMillis.pipe(
                Effect.map((at) =>
                  error._tag === "AppEvaluationFailed" || error._tag === "AppProviderFailed"
                    ? new Failed(error, at)
                    : new Unkept(error),
                ),
              ),
            ),
            Effect.raceFirst(unwatched(load)),
          );
        });
        const inTurn = largeEvaluation(load, loaded);
        return (inTurn ?? loaded).pipe(
          Effect.flatMap((listing) =>
            listing instanceof Failed || listing instanceof Unkept
              ? Effect.succeed<Outcome>(listing)
              : Effect.sync((): Outcome => new Evaluated(shareListing(listing))).pipe(
                  Effect.withSpan("sdk.tools.listing.share"),
                ),
          ),
          Effect.tap((outcome) => keep(outcome, load)),
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              if (Exit.isSuccess(exit)) return yield* load.done.settle(exit.value);
              const at = yield* Clock.currentTimeMillis;
              const asked = load.large === undefined || load.large.began !== undefined;
              if (
                asked &&
                ((owner === "host" && Cause.hasInterruptsOnly(exit.cause)) ||
                  at - began(load) >= policy.loadMillis)
              )
                yield* keep(new Failed(timedOut(at - began(load), false), at), load);
              cache.end(id, load);
              yield* load.done.settle(new Stopped(at - began(load)));
            }),
          ),
          Effect.flatMap((outcome) => store(outcome, load)),
          Effect.ensuring(Effect.sync(() => cache.end(id, load))),
          Effect.ensuring(load.large?.hold() ?? Effect.void),
          Effect.withSpan("sdk.tools.listing.evaluate"),
          Effect.interruptible,
        );
      };
      const refresh = Effect.uninterruptible(
        Effect.gen(function* () {
          if (background === undefined || cache.pending(id) !== undefined) return;
          const load = pendingLoad(yield* Clock.currentTimeMillis);
          cache.begin(id, load);
          if (yield* background(run(load, "host"))) return;
          cache.end(id, load);
          yield* load.done.settle(new Stopped(0));
        }),
      );
      const outcome = (value: unknown, at: number) =>
        Effect.gen(function* () {
          if (value instanceof Evaluated) return { listing: value.listed.listing, at };
          if (value instanceof Failed || value instanceof Unkept)
            return yield* Effect.fail(value.error);
          const elapsed = value instanceof Stopped ? value.elapsedMs : 0;
          return yield* Effect.fail(timedOut(elapsed, false));
        });
      const join = (load: PendingLoad) =>
        Effect.gen(function* () {
          load.waiters += 1;
          if (load.large !== undefined) {
            yield* Scope.addFinalizer(scope, load.large.hold());
            if (read.hosted !== true) load.large.readers += 1;
          }
          const bound = read.reportRunningAfterMillis;
          const done = yield* load.done.await.pipe(
            Effect.onInterrupt(() =>
              Clock.currentTimeMillis.pipe(
                Effect.map((at) => {
                  if (bound !== undefined && at - load.started >= bound / 2) load.overdue = true;
                }),
              ),
            ),
            Effect.ensuring(
              Effect.suspend(() => {
                load.waiters -= 1;
                if (load.large !== undefined && read.hosted !== true) load.large.readers -= 1;
                return load.waiters === 0
                  ? Clock.currentTimeMillis.pipe(
                      Effect.flatMap((at) =>
                        at - began(load) >= policy.loadMillis
                          ? load.unwatched.settle(undefined)
                          : Effect.void,
                      ),
                    )
                  : Effect.void;
              }),
            ),
            Effect.exit,
          );
          yield* authorize;
          if (Exit.isFailure(done)) return yield* Effect.failCause(done.cause);
          if (veryLarge(id) && load.large?.turn() === undefined) yield* turn.wait;
          return yield* outcome(done.value, load.started);
        });

      const refreshes = read.refreshStale !== false;
      const servable = (at: number) =>
        (read.newerThan === undefined || at > read.newerThan) &&
        (now - at < policy.freshMillis ||
          (now - at < policy.maxStaleMillis && (background !== undefined || !refreshes)));
      const serve = (at: number, listed: Listed, source: "memory" | "durable") =>
        Effect.gen(function* () {
          yield* authorize;
          const stale = now - at >= policy.freshMillis;
          yield* Effect.annotateCurrentSpan({
            "executor.declarations.cache": stale ? "stale" : "hit",
            "executor.declarations.source": source,
            "executor.declarations.age_ms": now - at,
          });
          yield* reached("cache-hit");
          if (stale && refreshes) yield* refresh;
          return { listing: listed.listing, at };
        });

      const keptListing = cache
        .get(id)
        .pipe(
          Effect.map((entry) =>
            entry?.kind === "value" &&
            (entry.value instanceof Listed || entry.value instanceof Failed)
              ? { at: entry.at, value: entry.value }
              : undefined,
          ),
        );
      if (read.followChanges !== false) yield* options.declarations.followChanges(state.app.id);
      const early = veryLarge(id) ? undefined : yield* keptListing;
      if (early?.value instanceof Listed && servable(early.at))
        return yield* serve(early.at, early.value, "memory");
      const before = cache.pending(id) ?? earlier;
      const savedLarge = makeHandoff<void>();
      const saved = recallInTurn(id, turn, options.declarations.recall(state.app.id, id), {
        usable: ({ at }) => servable(at) && !cache.outdated(state.app.id, at),
        found: savedLarge.settle(undefined),
      });
      const recalling = yield* Effect.forkChild(
        Effect.gen(function* () {
          if (veryLarge(id)) {
            const shared = (before?.large?.readers ?? 0) > 0 ? before : undefined;
            if (shared === undefined) yield* turn.wait;
            else if (!(yield* turnUnlessLoaded(turn, shared))) return undefined;
            const live = yield* keptListing;
            if (live?.value instanceof Listed && servable(live.at))
              return { at: live.at, listed: live.value, source: "memory" as const };
          }
          return yield* Effect.flatMap(saved, (recalled) =>
            Effect.gen(function* () {
              if (recalled === undefined) return undefined;
              const listed = yield* recalledListing(state, id, recalled);
              if (listed !== undefined)
                return { at: recalled.at, listed, source: "durable" as const };
              yield* turn.end;
              return undefined;
            }),
          );
        }),
      );
      if (large !== undefined) yield* Scope.addFinalizer(scope, Fiber.interrupt(recalling));
      const recalled = yield* Fiber.join(recalling).pipe(
        refreshes && !veryLarge(id)
          ? Effect.timeoutOption(durableHeadStartMillis)
          : Effect.map(Option.some),
      );
      if (Option.isSome(recalled) && recalled.value !== undefined)
        return yield* serve(recalled.value.at, recalled.value.listed, recalled.value.source);
      const orRecalled = <E, R>(evaluation: Effect.Effect<Served, E, R>) =>
        Option.isSome(recalled)
          ? evaluation
          : Effect.gen(function* () {
              const evaluated = yield* Effect.raceFirst(
                evaluation,
                Effect.raceFirst(
                  Effect.asVoid(savedLarge.await),
                  Effect.flatMap(Fiber.join(recalling), (found) =>
                    found === undefined ? Effect.never : Effect.void,
                  ),
                ),
              );
              if (evaluated !== undefined) return evaluated;
              const found = yield* Fiber.join(recalling);
              return found === undefined
                ? yield* evaluation
                : yield* serve(found.at, found.listed, found.source);
            });
      const kept = yield* keptListing;
      if (kept?.value instanceof Listed && servable(kept.at)) {
        if (veryLarge(id)) yield* turn.wait;
        return yield* serve(kept.at, kept.value, "memory");
      }
      if (kept?.value instanceof Failed && read.reportRunningAfterMillis !== undefined) {
        const checkedAt = yield* Clock.currentTimeMillis;
        const age = checkedAt - kept.value.at;
        if (age >= 0 && age < policy.freshMillis) {
          yield* authorize;
          yield* Effect.annotateCurrentSpan("executor.declarations.cache", "failed");
          if (checkedAt >= kept.value.retryAt) yield* refresh;
          return yield* Effect.fail(kept.value.error);
        }
      }
      const shared = (load: PendingLoad | undefined) =>
        load === undefined || (load.done.isSettled() && cache.outdated(state.app.id, load.started))
          ? undefined
          : load;
      const running = shared(cache.pending(id));
      const ended = shared(before);
      if (running === undefined && ended !== undefined) {
        yield* Effect.annotateCurrentSpan("executor.declarations.cache", "joined");
        yield* reached("cache-miss");
        yield* reached("lease");
        return yield* join(ended);
      }
      if (running !== undefined) {
        yield* reached("cache-miss");
        yield* reached("lease");
        const elapsed = now - running.started;
        const bound = read.reportRunningAfterMillis;
        if (
          bound !== undefined &&
          !running.done.isSettled() &&
          (running.overdue || elapsed >= bound)
        ) {
          yield* authorize;
          yield* Effect.annotateCurrentSpan("executor.declarations.cache", "running");
          return yield* Effect.fail(timedOut(elapsed, true));
        }
        yield* Effect.annotateCurrentSpan("executor.declarations.cache", "joined");
        return yield* orRecalled(join(running));
      }
      const load = pendingLoad(now);
      cache.begin(id, load);
      yield* Effect.annotateCurrentSpan("executor.declarations.cache", "miss");
      yield* reached("cache-miss");
      yield* reached("evaluate");
      const detached =
        background === undefined
          ? false
          : yield* Effect.uninterruptible(background(run(load, "host")));
      if (detached) return yield* orRecalled(join(load));
      load.waiters = 1;
      if (load.large !== undefined) {
        yield* Scope.addFinalizer(scope, load.large.hold());
        if (read.hosted !== true) load.large.readers = 1;
      }
      yield* run(load, read.hosted === true ? "host" : "reader");
      return yield* outcome(yield* load.done.await, load.started);
    }).pipe(
      Effect.withSpan("sdk.tools.listing", {
        attributes: { "executor.app.id": state.app.id },
      }),
    );
  const renew = (
    state: InvocationSnapshot,
    id: string,
    listing: ToolSearchListing,
    evaluate: Evaluate,
    rows: number | undefined,
    failure: AppEvaluationFailed | AppProviderFailed | undefined,
    budget: BackgroundBudget | undefined,
  ) =>
    Effect.gen(function* () {
      if (background === undefined) return "refused" as const;
      const now = yield* Clock.currentTimeMillis;
      const since = renewingIds.get(id);
      if (
        cache.pending(id) !== undefined ||
        (since !== undefined && now - since < policy.loadMillis)
      )
        return "running" as const;
      if (!cache.renewing()) return "refused" as const;
      if (budget !== undefined && !budget.take()) {
        cache.renewed();
        return "refused" as const;
      }
      renewingIds.set(id, now);
      const release = Effect.sync(() => {
        if (renewingIds.get(id) === now) renewingIds.delete(id);
        cache.renewed();
      });
      const work = Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis;
        yield* renewal(id, state, started, failure);
        yield* readAt(state, evaluate, {
          refreshStale: false,
          retain: false,
          hosted: true,
          ...(rows === undefined ? {} : { newerThan: rows }),
        }).pipe(
          Effect.timeoutOption(policy.loadMillis),
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.void,
              onSome: (found) =>
                partial(found.listing.routers)
                  ? renewal(id, state, started, undefined, true)
                  : found.at >= started
                    ? Effect.void
                    : search.write(state, listing, found.listing, found.at).pipe(Effect.ignore),
            }),
          ),
          Effect.catch((error) =>
            error._tag === "AppEvaluationFailed" || error._tag === "AppProviderFailed"
              ? renewal(id, state, started, error)
              : Effect.void,
          ),
        );
      }).pipe(
        Effect.ensuring(release),
        Effect.withSpan("sdk.tools.searchable.renewal", {
          attributes: { "executor.app.id": state.app.id },
        }),
      );
      if (yield* background(work)) return "background" as const;
      yield* release;
      return "refused" as const;
    }).pipe(Effect.uninterruptible);
  const searchablePrefetch = (owner: OwnerId, states: ReadonlyArray<InvocationSnapshot>) =>
    Effect.gen(function* () {
      if (
        policy.maxStaleMillis <= 0 ||
        states.length === 0 ||
        states.some(connectionWithoutRevision)
      )
        return states.map((): SearchableAhead | undefined => undefined);
      const reads = yield* Effect.forEach(states, (state) =>
        Effect.map(options.declarations.key("tools.list", state), (id) => ({
          state,
          listing: ToolSearchListing.make(id),
          running: cache.pending(id),
        })),
      );
      yield* Effect.forEach(
        new Set(states.map((state) => state.app.id)),
        (app) => options.declarations.followChanges(app),
        { concurrency: "unbounded", discard: true },
      );
      const [kept, access] = yield* Effect.all(
        [search.listings(reads), options.declarations.authorizeAll(owner, states)],
        { concurrency: "unbounded" },
      );
      return reads.map(({ running }, index): SearchableAhead | undefined => {
        const outcome = access[index];
        return outcome === undefined ? undefined : { running, kept: kept[index], access: outcome };
      });
    }).pipe(Effect.withSpan("sdk.tools.searchable.prefetch"));
  return {
    searchablePrefetch,
    hostApi: options.declarations.hostApi,
    read: (state: InvocationSnapshot, evaluate: Evaluate, read: ListingRead = {}) =>
      readAt(state, evaluate, read).pipe(Effect.map(({ listing }) => listing)),
    kept: (state: InvocationSnapshot) =>
      Effect.gen(function* () {
        if (policy.maxStaleMillis <= 0 || connectionWithoutRevision(state))
          return Effect.succeed<ToolListing | undefined>(undefined);
        const id = yield* options.declarations.key("tools.list", state);
        const fresh = (at: number) =>
          Clock.currentTimeMillis.pipe(
            Effect.map(
              (now) => now - at < policy.maxStaleMillis && !cache.outdated(state.app.id, at),
            ),
          );
        const memory = yield* cache.get(id);
        if (memory?.kind === "value" && memory.value instanceof Listed && (yield* fresh(memory.at)))
          return Effect.succeed<ToolListing | undefined>(memory.value.listing);
        const beyond: Effect.Effect<ToolListing | undefined> = Effect.scopedWith((scope) =>
          Effect.gen(function* () {
            const turn = yield* readerTurn(
              scope,
              { app: state.app.id, version: state.version.id },
              { background: false, waitMillis: largeListingCallWaitMillis },
            );
            const recalled = yield* recallInTurn(
              id,
              turn,
              options.declarations.recall(state.app.id, id),
            );
            if (recalled === undefined || !(yield* fresh(recalled.at))) return undefined;
            return (yield* recalledListing(state, id, recalled))?.listing;
          }),
        ).pipe(
          Effect.catchTag("ToolListingBusy", () => Effect.succeed(undefined)),
          Effect.tap((listing) =>
            Effect.annotateCurrentSpan("executor.declarations.recalled", listing !== undefined),
          ),
          Effect.withSpan("sdk.tools.listing.recall", {
            attributes: { "executor.app.id": state.app.id },
          }),
        );
        return beyond;
      }).pipe(
        Effect.withSpan("sdk.tools.listing.kept", {
          attributes: { "executor.app.id": state.app.id },
        }),
      ),
    whole: <A extends { readonly tools: ReadonlyArray<unknown> }, E, R>(
      state: InvocationSnapshot,
      evaluation: Effect.Effect<A, E, R>,
    ) =>
      Effect.gen(function* () {
        if (large === undefined) return yield* evaluation;
        const id = yield* options.declarations.key("tools.list", state);
        if (!veryLarge(id))
          return yield* Effect.tap(evaluation, ({ tools }) =>
            Effect.sync(() => {
              if (listingReaches(tools, large.chars)) cache.listingSized(id, large.chars);
            }),
          );
        return yield* Effect.scopedWith((scope) =>
          Effect.gen(function* () {
            const turn = yield* readerTurn(
              scope,
              { app: state.app.id, version: state.version.id },
              { background: false, waitMillis: large.waitMillis, turnMillis: large.buildMillis },
            );
            yield* turn.take(large.waitMillis);
            return yield* evaluation;
          }),
        );
      }),
    searchable: (
      state: InvocationSnapshot,
      evaluate: Evaluate,
      read: ListingRead = {},
      ahead?: SearchableAhead,
    ) =>
      Effect.gen(function* () {
        if (connectionWithoutRevision(state))
          return yield* new ToolSearchUnavailable({ app: state.app.id, reason: "unsaved" });
        const id = yield* options.declarations.key("tools.list", state);
        const listing = ToolSearchListing.make(id);
        const target = yield* search.partition(state);
        const now = yield* Clock.currentTimeMillis;
        const running = ahead === undefined ? cache.pending(id) : ahead.running;
        if (ahead === undefined) yield* options.declarations.followChanges(state.app.id);
        const [kept, access] =
          policy.maxStaleMillis <= 0
            ? ([undefined, undefined] as const)
            : ahead !== undefined
              ? ([ahead.kept, ahead.access] as const)
              : yield* Effect.all(
                  [
                    search.listing(state, listing),
                    Effect.result(options.declarations.authorize(state)),
                  ],
                  { concurrency: "unbounded" },
                );
        yield* Effect.annotateCurrentSpan("executor.search.read_ahead", ahead !== undefined);
        if (
          ahead !== undefined &&
          access !== undefined &&
          Result.isFailure(access) &&
          Schema.is(OAuthReconnectRequired)(access.failure)
        )
          return yield* Effect.fail(reconnectReported(state)(access.failure));
        const gated: Evaluate = (context) =>
          Effect.gen(function* () {
            const queued = yield* Clock.currentTimeMillis;
            yield* reached("lease");
            return yield* searchFillGate.withPermits(1)(
              Effect.gen(function* () {
                yield* reached("evaluate");
                yield* Effect.annotateCurrentSpan({
                  "executor.search.fill.wait_ms": (yield* Clock.currentTimeMillis) - queued,
                  "executor.search.fill.limit": searchFillLimit,
                });
                return yield* evaluate(context);
              }),
            );
          }).pipe(Effect.withSpan("sdk.tools.searchable.cold-fill"));
        const memory = yield* cache.get(id);
        const newer =
          memory?.kind === "value" &&
          memory.value instanceof Listed &&
          kept !== undefined &&
          memory.at > kept.at;
        if (
          kept !== undefined &&
          access !== undefined &&
          now - kept.at < policy.maxStaleMillis &&
          !cache.outdated(state.app.id, kept.at) &&
          !newer &&
          !partial(kept.routers)
        ) {
          yield* Effect.fromResult(access);
          if (kept.superseded === null || (yield* search.revive(listing))) {
            const aged = now - kept.at >= policy.renewMillis;
            const last = yield* cache.get(renewalKey(id));
            const renewed =
              last?.kind === "value" && last.value instanceof Renewal && last.at > kept.at
                ? { at: last.at, failure: last.value.failure }
                : undefined;
            yield* Effect.annotateCurrentSpan({
              "executor.search.rows": aged ? "aged" : "kept",
              "executor.search.rows.age_ms": now - kept.at,
            });
            yield* reached("cache-hit");
            if (aged && (renewed === undefined || now - renewed.at >= renewalRetryMillis))
              yield* renew(
                state,
                id,
                listing,
                evaluate,
                kept.at,
                renewed?.failure,
                read.backgroundBudget,
              );
            return {
              listing,
              routers: kept.routers,
              ...(target === undefined ? {} : { target }),
              ...(renewed?.failure === undefined
                ? {}
                : { stale: { listedAt: kept.at, failure: renewed.failure } }),
            };
          }
        }
        yield* Effect.annotateCurrentSpan(
          "executor.search.rows",
          kept === undefined
            ? "missing"
            : kept.superseded !== null
              ? "removed"
              : partial(kept.routers)
                ? "partial"
                : "stale",
        );
        if (kept !== undefined && kept.superseded === null)
          yield* Effect.annotateCurrentSpan(
            "executor.search.rows.stale",
            partial(kept.routers)
              ? "partial"
              : newer
                ? "newer"
                : cache.outdated(state.app.id, kept.at)
                  ? "outdated"
                  : "max-age",
          );
        if (read.fill === "background" && policy.maxStaleMillis > 0) {
          if (access === undefined) yield* options.declarations.authorize(state);
          else yield* Effect.fromResult(access);
          const last = yield* cache.get(renewalKey(id));
          const fill =
            last?.kind === "value" &&
            last.value instanceof Renewal &&
            (last.value.failure !== undefined || last.value.partial) &&
            now - last.at < renewalRetryMillis
              ? "failed"
              : yield* renew(
                  state,
                  id,
                  listing,
                  evaluate,
                  kept?.at,
                  undefined,
                  read.backgroundBudget,
                );
          yield* Effect.annotateCurrentSpan("executor.search.fill", fill);
          return yield* new ToolSearchUnavailable({ app: state.app.id, reason: "unsaved" });
        }
        const routers = yield* Effect.scopedWith((turn) =>
          Effect.gen(function* () {
            const found = yield* readAt(state, gated, { ...read, retain: false, turn }, running);
            yield* reached("index");
            yield* search
              .write(state, listing, found.listing, found.at)
              .pipe(
                Effect.mapError(
                  () => new ToolSearchUnavailable({ app: state.app.id, reason: "unsaved" }),
                ),
              );
            return found.listing.routers;
          }),
        );
        return { listing, routers, ...(target === undefined ? {} : { target }) };
      }).pipe(
        Effect.withSpan("sdk.tools.searchable", {
          attributes: { "executor.app.id": state.app.id },
        }),
      ),

    searchableKept: (
      states: ReadonlyArray<InvocationSnapshot>,
      ahead?: ReadonlyArray<SearchableAhead>,
    ) =>
      Effect.gen(function* () {
        if (
          policy.maxStaleMillis <= 0 ||
          states.length === 0 ||
          states.some(connectionWithoutRevision)
        )
          return states.map(() => undefined);
        const ids = yield* Effect.forEach(states, (state) =>
          options.declarations.key("tools.list", state),
        );
        const targets = yield* Effect.forEach(states, search.partition);
        const wanted = states.map((state, index) => ({
          state,
          listing: ToolSearchListing.make(ids[index] ?? ""),
        }));
        const kept =
          ahead === undefined ? yield* search.listings(wanted) : ahead.map((entry) => entry.kept);
        const now = yield* Clock.currentTimeMillis;
        const current: Array<{
          readonly index: number;
          readonly state: InvocationSnapshot;
          readonly routers: ReadonlyArray<ToolRouter>;
        }> = [];
        for (const [index, { state, listing }] of wanted.entries()) {
          const found = kept[index];
          if (found === undefined || found.superseded !== null) continue;
          if (now - found.at >= policy.maxStaleMillis || cache.outdated(state.app.id, found.at))
            continue;
          const memory = yield* cache.get(listing);
          if (memory?.kind === "value" && memory.value instanceof Listed && memory.at > found.at)
            continue;
          current.push({ index, state, routers: found.routers });
        }
        const owner = states[0]?.app.owner;
        const checked =
          ahead !== undefined
            ? current.map(({ index }) => ahead[index]?.access)
            : owner === undefined
              ? []
              : yield* options.declarations.authorizeAll(
                  owner,
                  current.map(({ state }) => state),
                );
        const served: Array<
          | {
              readonly listing: ToolSearchListing;
              readonly routers: ReadonlyArray<ToolRouter>;
              readonly target?: string;
            }
          | undefined
        > = states.map(() => undefined);
        for (const [position, { index, routers }] of current.entries()) {
          const outcome = checked[position];
          const listing = wanted[index]?.listing;
          if (outcome === undefined || listing === undefined || !Result.isSuccess(outcome))
            continue;
          const target = targets[index];
          served[index] = { listing, routers, ...(target === undefined ? {} : { target }) };
        }
        yield* Effect.annotateCurrentSpan({
          "executor.search.targets": states.length,
          "executor.search.kept": served.filter((entry) => entry !== undefined).length,
        });
        return served;
      }).pipe(Effect.withSpan("sdk.tools.searchable.kept")),
  };
};
export type Listings = ReturnType<typeof makeListings>;
