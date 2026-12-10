import { expect, it } from "@effect/vitest";
import * as Testing from "apps/testing";
import { Effect } from "effect";
import { app } from "./cancelled.ts";

const make = Testing.make(app);

it.effect(
  "a workflow the app cancels ends its host binding at once, and one that only suspends keeps it",
  () =>
    Effect.gen(function* () {
      const test = yield* make;
      const text = (path: string, method: "GET" | "POST") =>
        Effect.flatMap(test.fetch(path, { as: "u1", init: { method } }), (response) =>
          Effect.promise(() => response.text()),
        );
      expect(yield* text("/start?name=waiter", "POST")).toBe("started");
      yield* test.settle;
      expect(yield* text("/lease?name=waiter", "GET"), "a suspended run stays bound").toBe("ok");
      expect(yield* text("/cancel?name=waiter", "POST")).toBe("cancelled");
      yield* test.settle;
      expect(yield* text("/lease?name=waiter", "GET"), "a cancelled run is not").toBe(
        "Workflow run has no active host binding.",
      );
    }).pipe(Effect.scoped),
);
