import { expect, it } from "@effect/vitest";
import * as Testing from "apps/testing";
import { Effect } from "effect";
import { app } from "./cancelled.ts";

const make = Testing.make(app);

const client = Effect.map(make, (test) => ({
  test,
  text: (path: string, method: "GET" | "POST") =>
    Effect.flatMap(test.fetch(path, { as: "u1", init: { method } }), (response) =>
      Effect.promise(() => response.text()),
    ),
}));

it.effect(
  "cancelling a run that does not exist yet leaves the run started later with that id bound while it suspends",
  () =>
    Effect.gen(function* () {
      const { test, text } = yield* client;
      expect(yield* text("/cancel?name=ghost", "POST")).toBe("cancelled");
      expect(yield* text("/start?name=ghost", "POST")).toBe("started");
      yield* test.settle;
      expect(yield* text("/lease?name=ghost", "GET")).toBe("ok");
    }).pipe(Effect.scoped),
);

it.effect(
  "a cancel whose lookup of the run fails leaves the run started later with that id bound while it suspends",
  () =>
    Effect.gen(function* () {
      const { test, text } = yield* client;
      expect(yield* text("/start?name=first", "POST")).toBe("started");
      yield* test.settle;
      yield* test.sql.unsafe("ALTER TABLE apps_runs RENAME TO apps_runs_away");
      expect(yield* text("/cancel?name=ghost", "POST")).toBe("cancelled");
      yield* test.sql.unsafe("ALTER TABLE apps_runs_away RENAME TO apps_runs");
      expect(yield* text("/start?name=ghost", "POST")).toBe("started");
      yield* test.settle;
      expect(yield* text("/lease?name=ghost", "GET")).toBe("ok");
    }).pipe(Effect.scoped),
);

it.effect(
  "a workflow the app cancels ends its host binding at once, and one that only suspends keeps it",
  () =>
    Effect.gen(function* () {
      const { test, text } = yield* client;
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

it.effect("a workflow with a persisted request still cancels without an apps_runs row", () =>
  Effect.gen(function* () {
    const { test, text } = yield* client;
    yield* text("/start?name=legacy", "POST");
    yield* test.settle;
    yield* test.sql.unsafe("DELETE FROM apps_runs");
    expect(yield* text("/lease?name=legacy", "GET")).toBe("ok");
    expect(yield* text("/cancel?name=legacy", "POST")).toBe("cancelled");
    expect(
      yield* test.sql`SELECT cancel_requested_at IS NOT NULL AS marked FROM apps_runs`,
    ).toEqual([{ marked: 1 }]);
    yield* test.settle;
    expect(yield* text("/lease?name=legacy", "GET")).toBe(
      "Workflow run has no active host binding.",
    );
  }).pipe(Effect.scoped),
);
