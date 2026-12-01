import { Clock, Duration, Effect, Result, Stream } from "effect";

export const liveRefreshSpacing = Duration.seconds(1);

export const refreshAtMostEvery = <N, A, E, R, E2, R2>(
  notifications: Stream.Stream<N, E, R>,
  options: {
    readonly combine: (pending: N, next: N) => N;
    readonly skip?: (notification: N) => boolean;
    readonly run: (notification: N) => Effect.Effect<A, E2, R2>;
    readonly spacing?: Duration.Input;
  },
): Stream.Stream<A, E | E2, R | R2> =>
  Stream.unwrap(
    Effect.sync(() => {
      const spacing = Duration.toMillis(options.spacing ?? liveRefreshSpacing);

      let pending: { readonly notification: N } | undefined;
      let lastStarted: number | undefined;
      return notifications.pipe(
        Stream.map((notification) => {
          pending = {
            notification:
              pending === undefined
                ? notification
                : options.combine(pending.notification, notification),
          };
        }),
        Stream.buffer({ capacity: 1, strategy: "sliding" }),
        Stream.filterMapEffect(() =>
          Effect.gen(function* () {
            if (lastStarted !== undefined) {
              const wait = lastStarted + spacing - (yield* Clock.currentTimeMillis);
              if (wait > 0) yield* Effect.sleep(Duration.millis(wait));
            }
            const due = pending;
            pending = undefined;
            if (due === undefined || options.skip?.(due.notification) === true)
              return Result.fail(undefined);
            lastStarted = yield* Clock.currentTimeMillis;
            return Result.succeed(yield* options.run(due.notification));
          }),
        ),
      );
    }),
  );
