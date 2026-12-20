import { RuntimeProtocolFailed } from "../contracts/runtime.ts";
import { retiredReportLimit } from "../contracts/workerd-host.ts";
import type { WorkerLoader } from "@cloudflare/workers-types";
import { Clock, Config, type Context, Effect, Option, Schema } from "effect";
import { replaceWorker, unloadWorker } from "@executor-js/app-data/cloudflare";
import { workerTraceIdentity } from "./worker-trace-identity.ts";

export const defaultAppWorkerLimit = 64;
export const appWorkerLimit = Config.schema(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  "EXECUTOR_APP_WORKERS",
).pipe(Config.option);
export const defaultAppWorkerIdleSeconds = 300;
export const appWorkerIdleSeconds = Config.schema(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  "EXECUTOR_APP_WORKER_IDLE_SECONDS",
).pipe(Config.option);
const unloadLimit = "10 seconds";
const waitLimit = 15_000;

export interface WorkerLabel {
  readonly app: string;
  readonly kind: "worker" | "facet";
}

export interface HeldWorker extends WorkerLabel {
  readonly worker: string;
}

export interface RetiredWorker extends WorkerLabel {
  readonly idleSeconds: number;
}

interface Resident {
  active: number;
  lastUsed: number;
  unloading: Promise<void> | undefined;
  readonly unload: Unload;
  readonly label: HeldWorker;
}

export interface Unload {
  readonly run: Effect.Effect<boolean>;
  readonly abandon: () => void;
}

export const namedWorker = (loader: Pick<WorkerLoader, "get">, name: string): Unload => ({
  run: Effect.promise(() => unloadWorker(loader, name)),
  abandon: () => replaceWorker(name),
});

type WaitUntil = (task: Promise<unknown>) => void;
type RetirementReason = "idle" | "capacity";

export interface AppWorkerResidency {
  readonly hold: (
    name: string,
    unload: Unload,
    waitUntil: WaitUntil,
    label: HeldWorker,
  ) => Effect.Effect<Effect.Effect<void>, RuntimeProtocolFailed>;
}

export interface AppWorkerResidencyOptions {
  readonly limit: number;
  readonly idleSeconds: number;
  readonly report: (
    reason: RetirementReason,
    attempts: number,
    retired: ReadonlyArray<RetiredWorker>,
  ) => Promise<void>;
}

export const makeAppWorkerResidency = ({
  limit,
  idleSeconds,
  report,
}: AppWorkerResidencyOptions): AppWorkerResidency => {
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new RangeError("The app Worker limit must be a positive integer");
  if (!Number.isSafeInteger(idleSeconds) || idleSeconds < 0)
    throw new RangeError("The app Worker idle time must be a non-negative integer");
  const idleMillis = idleSeconds * 1000;
  const residents = new Map<string, Resident>();
  let sweepAt: number | undefined;

  const unload = (name: string, resident: Resident) =>
    resident.unload.run.pipe(
      Effect.timeoutOption(unloadLimit),
      Effect.tap((settled) =>
        Effect.sync(() => {
          if (Option.isNone(settled)) resident.unload.abandon();
        }),
      ),
      Effect.tap((settled) =>
        workerTraceIdentity(resident.label.app, resident.label.worker).pipe(
          Effect.flatMap((identity) =>
            Effect.annotateCurrentSpan({
              "executor.worker.identity": identity,
              "executor.worker.unloaded": Option.getOrElse(settled, () => false),
              "executor.worker.unload_timed_out": Option.isNone(settled),
            }),
          ),
        ),
      ),
      Effect.withSpan("runtime.app.worker.unload"),
      Effect.asVoid,
      Effect.catchCause(() => Effect.void),
      Effect.ensuring(
        Effect.sync(() => {
          if (residents.get(name) === resident) residents.delete(name);
        }),
      ),
    );

  // external: aborting the isolate can make workerd's retire RPC throw even on an expected unload
  const retire = (
    services: Context.Context<never>,
    batch: ReadonlyArray<readonly [string, Resident]>,
    reason: RetirementReason,
    now: number,
    waitUntil: WaitUntil,
  ) => {
    if (batch.length === 0) return Effect.void;
    const retired = batch.slice(0, retiredReportLimit).map(([, { label, lastUsed }]) => ({
      app: label.app,
      kind: label.kind,
      idleSeconds: Math.max(0, Math.floor((now - lastUsed) / 1000)),
    }));
    let send = () => {};
    const sent = new Promise<void>((resolve) => {
      send = () => {
        try {
          resolve(report(reason, batch.length, retired));
        } catch {
          resolve();
        }
      };
    }).catch(() => undefined);
    let registered = false;
    try {
      waitUntil(sent);
      registered = true;
    } catch {
      // external: a closed workerd context can refuse background logging
    }
    // external: workerd logs an isolate's termination as soon as its unload aborts it
    if (registered) send();
    const unloads = batch.map(([name, resident]) => {
      const unloading = Effect.runPromiseWith(services)(unload(name, resident));
      resident.unloading = unloading;
      return unloading;
    });
    return Effect.promise(() => Promise.all(unloads));
  };

  const trim = (now: number, waitUntil: WaitUntil) =>
    Effect.contextWith((services: Context.Context<never>) => {
      let loaded = 0;
      const idle: Array<[string, Resident]> = [];
      for (const entry of residents) {
        if (entry[1].unloading !== undefined) continue;
        loaded++;
        if (entry[1].active === 0) idle.push(entry);
      }
      idle.sort((a, b) => a[1].lastUsed - b[1].lastUsed);
      const batch: Array<[string, Resident]> = [];
      for (const entry of idle) {
        if (loaded <= limit) break;
        loaded--;
        batch.push(entry);
      }
      return retire(services, batch, "capacity", now, waitUntil);
    });

  const expire = (now: number, waitUntil: WaitUntil) =>
    Effect.contextWith((services: Context.Context<never>) => {
      const batch: Array<[string, Resident]> = [];
      for (const entry of residents) {
        const resident = entry[1];
        if (resident.unloading !== undefined || resident.active > 0) continue;
        if (now - resident.lastUsed < idleMillis) continue;
        batch.push(entry);
      }
      return retire(services, batch, "idle", now, waitUntil);
    });

  const nextExpiry = () => {
    let next: number | undefined;
    for (const resident of residents.values()) {
      if (resident.unloading !== undefined || resident.active > 0) continue;
      const expiry = resident.lastUsed + idleMillis;
      if (next === undefined || expiry < next) next = expiry;
    }
    return next;
  };

  const sweep = (at: number, waitUntil: WaitUntil): Effect.Effect<void> =>
    Effect.gen(function* () {
      sweepAt = at;
      yield* Effect.sleep(Math.max(0, at - (yield* Clock.currentTimeMillis)));
      if (sweepAt !== at) return;
      yield* expire(yield* Clock.currentTimeMillis, waitUntil);
      if (sweepAt !== at) return;
      sweepAt = undefined;
      const next = nextExpiry();
      if (next !== undefined) yield* sweep(next, waitUntil);
    });

  const arm = (now: number, waitUntil: WaitUntil) =>
    Effect.contextWith((services: Context.Context<never>) => {
      if (idleMillis === 0 || (sweepAt !== undefined && sweepAt >= now)) return Effect.void;
      const first = nextExpiry();
      if (first === undefined) return Effect.void;
      let start = () => {};
      const swept = new Promise<void>((resolve) => {
        start = () =>
          resolve(
            Effect.runPromiseWith(services)(
              sweep(first, waitUntil).pipe(
                Effect.withSpan("runtime.app.worker.idle_sweep", { root: true }),
                Effect.catchCause(() => Effect.void),
              ),
            ),
          );
      });
      try {
        waitUntil(swept);
      } catch {
        // external: a closed workerd context can refuse background work; a later release arms the sweep
        return Effect.void;
      }
      sweepAt = first;
      start();
      return Effect.void;
    });

  const hold = (name: string, unload: Unload, waitUntil: WaitUntil, label: HeldWorker) =>
    Effect.gen(function* () {
      let resident: Resident | undefined;
      while (resident === undefined) {
        const now = yield* Clock.currentTimeMillis;
        const current = residents.get(name);
        if (current?.unloading !== undefined) {
          const until = now + waitLimit;
          while (residents.get(name) === current) {
            if ((yield* Clock.currentTimeMillis) > until)
              return yield* new RuntimeProtocolFailed({ reason: "unloading" });
            yield* Effect.sleep("10 millis");
          }
          continue;
        }
        resident = current ?? {
          active: 0,
          lastUsed: now,
          unloading: undefined,
          unload,
          label,
        };
        resident.active++;
        resident.lastUsed = now;
        residents.set(name, resident);
      }
      const held = resident;
      yield* trim(held.lastUsed, waitUntil);
      let released = false;
      return Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          Effect.suspend(() => {
            if (released) return Effect.void;
            released = true;
            held.active--;
            held.lastUsed = now;
            return trim(now, waitUntil).pipe(Effect.andThen(arm(now, waitUntil)));
          }),
        ),
      );
    });

  return { hold };
};
