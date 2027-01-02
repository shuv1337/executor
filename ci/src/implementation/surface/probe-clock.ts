import { Clock, Context, Duration, Effect, Exit, Fiber, Option, Tracer } from "effect";
import { HttpServerRequest } from "effect/http";

type Sleeper = { readonly millis: number; readonly seq: number; readonly wake: () => void };

interface ActiveProbe {
  readonly longPolls: ReadonlySet<number>;
  readonly sleepers: Set<Sleeper>;
  readonly notify: () => void;
}

const hangAfter = Duration.seconds(60);
export const bootHangAfter = Duration.seconds(120);

const ambientSpans = new Set(["Workerd.serve"]);

const insideAmbientSpan = (span: Tracer.AnySpan | undefined): boolean => {
  let current = span;
  while (current !== undefined && current._tag === "Span") {
    if (ambientSpans.has(current.name)) return true;
    current = Option.getOrUndefined(current.parent);
  }
  return false;
};

export interface SurfaceClock {
  readonly clock: Clock.Clock;
  readonly bound: <A, E, R>(
    work: Effect.Effect<A, E, R>,
    label: string,
    limit?: Duration.Duration,
  ) => Effect.Effect<A, E, R>;
  readonly release: () => void;
  readonly run: <A, E>(
    work: Effect.Effect<A, E>,
    label: string,
    longPolls: ReadonlySet<number>,
  ) => Effect.Effect<{ readonly value: A; readonly waitedMillis: number }, E>;
}

export const makeSurfaceClock = (ambient: Clock.Clock): SurfaceClock => {
  let active: ActiveProbe | undefined;
  let closing = false;
  const counters = { seq: 0 };
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => ambient.currentTimeMillisUnsafe(),
    currentTimeMillis: ambient.currentTimeMillis,
    currentTimeNanosUnsafe: () => ambient.currentTimeNanosUnsafe(),
    currentTimeNanos: ambient.currentTimeNanos,
    monotonicTimeNanosUnsafe: () => ambient.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: ambient.monotonicTimeNanos,
    sleep: (duration) =>
      Effect.withFiber((fiber) => {
        const millis = Duration.toMillis(duration);
        if (!(millis > 0)) return Effect.void;
        if (closing) return ambient.sleep(duration);
        const span = Option.getOrUndefined(Context.getOption(fiber.context, Tracer.ParentSpan));
        if (insideAmbientSpan(span)) return ambient.sleep(duration);
        const probe = active;
        if (
          probe === undefined ||
          !probe.longPolls.has(millis) ||
          Option.isNone(Context.getOption(fiber.context, HttpServerRequest.HttpServerRequest))
        )
          return Effect.never;
        return Effect.callback<void>((resume) => {
          counters.seq += 1;
          const sleeper: Sleeper = {
            millis,
            seq: counters.seq,
            wake: () => resume(Effect.void),
          };
          probe.sleepers.add(sleeper);
          probe.notify();
          return Effect.sync(() => {
            probe.sleepers.delete(sleeper);
          });
        });
      }),
  };
  const bound: SurfaceClock["bound"] = (work, label, limit = hangAfter) =>
    Effect.gen(function* () {
      const current = yield* Effect.clockWith(Effect.succeed);
      const done = yield* Effect.provideService(work, Clock.Clock, current).pipe(
        Effect.timeoutOption(limit),
        Effect.provideService(Clock.Clock, ambient),
      );
      if (Option.isSome(done)) return done.value;
      return yield* Effect.die(
        `${label} did not finish within ${Duration.format(limit)} on the ambient clock.`,
      );
    });
  const run: SurfaceClock["run"] = (work, label, longPolls) =>
    Effect.gen(function* () {
      const sleepers = new Set<Sleeper>();
      const listeners = new Set<() => void>();
      const notify = () => {
        for (const listener of listeners) listener();
      };
      const parked = Effect.callback<void>((resume) => {
        if (sleepers.size > 0) return resume(Effect.void);
        const check = () => {
          if (sleepers.size === 0) return;
          listeners.delete(check);
          resume(Effect.void);
        };
        listeners.add(check);
        return Effect.sync(() => {
          listeners.delete(check);
        });
      });
      const wakeEarliest = () => {
        const [next] = [...sleepers].sort((a, b) => a.millis - b.millis || a.seq - b.seq);
        if (next === undefined) return 0;
        sleepers.delete(next);
        next.wake();
        return next.millis;
      };
      const probe: ActiveProbe = { longPolls, sleepers, notify };
      const previous = active;
      active = probe;
      return yield* Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(Effect.provideService(work, Clock.Clock, clock));
        const waited = { millis: 0 };
        while (true) {
          const next = yield* Effect.raceFirst(
            Fiber.await(fiber).pipe(Effect.map((exit) => ({ exit }))),
            parked.pipe(Effect.as({ exit: undefined })),
          );
          if (next.exit !== undefined) {
            const value = yield* Exit.match(next.exit, {
              onSuccess: (value) => Effect.succeed(value),
              onFailure: (cause) => Effect.failCause(cause),
            });
            return { value, waitedMillis: waited.millis };
          }
          waited.millis += wakeEarliest();
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (active === probe) active = previous;
          }),
        ),
      );
    }).pipe(
      Effect.timeoutOption(hangAfter),
      Effect.provideService(Clock.Clock, ambient),
      Effect.flatMap(
        Option.match({
          onSome: Effect.succeed,
          onNone: () =>
            Effect.die(
              `${label} did not finish within ${Duration.format(hangAfter)}. The probe never fires a sleep unless its duration is a declared long-poll wait; if this route waits by design, pass its wait to describeServedHost as a long poll.`,
            ),
        }),
      ),
    );
  const release = () => {
    closing = true;
  };
  return { clock, bound, release, run };
};
