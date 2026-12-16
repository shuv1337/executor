import { Deferred, Effect } from "effect";
import { ClockHang } from "../contracts/clock.ts";
import { liveHang } from "./clients.ts";

export interface HoldGate {
  readonly hold: Effect.Effect<void>;
  readonly held: Effect.Effect<void>;
  readonly release: Effect.Effect<void>;
}

export const holdGate = (what: string) =>
  Effect.gen(function* () {
    const arrived = yield* Deferred.make<void>();
    const released = yield* Deferred.make<void>();
    yield* Effect.addFinalizer(() => Deferred.succeed(released, undefined));
    const gate: HoldGate = {
      hold: Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(released))),
      held: liveHang(
        Deferred.await(arrived),
        () => new ClockHang({ waitingFor: what, detail: [] }),
      ),
      release: Deferred.succeed(released, undefined).pipe(Effect.asVoid),
    };
    return gate;
  });
