import { beforeEach, expect, it } from "@effect/vitest";
import * as Testing from "apps/testing";
import { Effect, Fiber } from "effect";
import { app, openGate, probed, resetProbes, type Probe } from "./detached.ts";

const tokens = { "service:u1": "member-1", "service:u2": "member-2", shared: "app-owned" };

const allowed: Probe = {
  member: { token: "ok", rejection: "ok" },
  shared: { token: "ok", rejection: "ok" },
};

const refusal = {
  token: "AccountUnavailable: Account token requires an active verified invocation",
  rejection: "AccountUnavailable: Credential rejection requires an active verified invocation",
};

const make = Testing.make(app, { tokens });

beforeEach(resetProbes);

it.effect(
  "a detached workflow a tool started reaches the member's and the app's accounts after the call answered",
  () =>
    Effect.gen(function* () {
      const test = yield* make;
      const started = yield* test.callTool(
        "start",
        { name: "tool", member: "u1", wait: false },
        { as: "u1" },
      );
      expect(started.isError, started.errors.join("\n")).toBe(false);
      openGate("tool");
      expect(yield* Effect.promise(() => probed("tool"))).toEqual(allowed);
      yield* test.settle;
    }).pipe(Effect.scoped),
);

it.effect(
  "a detached workflow a request started reaches the member's and the app's accounts after the response",
  () =>
    Effect.gen(function* () {
      const test = yield* make;
      const response = yield* test.fetch("/start?name=route&member=u2", {
        as: "u2",
        init: { method: "POST" },
      });
      expect(yield* Effect.promise(() => response.text())).toBe("started");
      openGate("route");
      expect(yield* Effect.promise(() => probed("route"))).toEqual(allowed);
      yield* test.settle;
    }).pipe(Effect.scoped),
);

it.effect("a workflow the tool waits for reaches the accounts and answers what it saw", () =>
  Effect.gen(function* () {
    const test = yield* make;
    openGate("awaited");
    const call = yield* Effect.forkChild(
      test.callTool("start", { name: "awaited", member: "u1", wait: true }, { as: "u1" }),
    );
    expect(yield* Effect.promise(() => probed("awaited"))).toEqual(allowed);
    yield* test.advance("1 minute");
    const answered = yield* Fiber.join(call);
    expect(answered.structured).toEqual(allowed);
  }).pipe(Effect.scoped),
);

it.effect(
  "a link hook's workflow and the child it starts reach the accounts after the hook ended",
  () =>
    Effect.gen(function* () {
      const test = yield* make;
      yield* test.link("service:u1");
      openGate("linked/u1/child");
      expect(yield* Effect.promise(() => probed("linked/u1/child"))).toEqual(allowed);
      yield* test.settle;
    }).pipe(Effect.scoped),
);

it.effect(
  "work the app forks off on its own reaches no account once the call that forked it answered",
  () =>
    Effect.gen(function* () {
      const test = yield* make;
      const forked = yield* test.callTool("fork", { name: "forked", member: "u1" }, { as: "u1" });
      expect(forked.structured).toBe("forked");
      openGate("forked");
      expect(yield* Effect.promise(() => probed("forked"))).toEqual({
        member: refusal,
        shared: refusal,
      });
    }).pipe(Effect.scoped),
);
