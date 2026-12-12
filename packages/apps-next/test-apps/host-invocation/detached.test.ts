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

const unlinked = {
  token: "NotLinked: service:u1 is not linked",
  rejection: "AccountUnavailable: service:u1 is not linked",
};

const release = (name: string) =>
  Effect.promise(() => {
    openGate(name);
    return probed(name);
  });

it.effect("overlapping calls retain their own caller and pins until their bodies retire", () =>
  Effect.gen(function* () {
    const test = yield* make;
    const options = { as: "u1", pins: { by: "grant", accounts: ["test:service:u2"] } };
    const pinned = yield* test.fetch("/body?name=pinned", options);
    options.pins.accounts[0] = "test:service:u1";
    options.as = "u2";
    const other = yield* test.fetch("/body?name=other", { as: "u2" });
    expect(yield* release("pinned")).toEqual({ member: unlinked, shared: allowed.shared });
    expect(
      (yield* release("other")).member,
      "a refused rejection leaves the account usable",
    ).toEqual(allowed.member);
    yield* Effect.promise(() => pinned.text());
    yield* Effect.promise(() => other.text());
  }).pipe(Effect.scoped),
);

it.effect(
  "a member pin selects exactly one of the caller's linked accounts for both operations",
  () =>
    Effect.gen(function* () {
      const test = yield* Testing.make(app, {
        tokens: { "mail:u1#home": "a", "mail:u1#work": "b" },
      });
      const response = yield* test.fetch("/mail", {
        as: "u1",
        pins: { by: "grant", accounts: ["work"] },
      });
      expect(yield* Effect.promise(() => response.json())).toEqual([
        {
          id: "home",
          token: "NotLinked: mail:u1 is not linked",
          rejection: "AccountUnavailable: mail:u1 is not linked",
        },
        { id: "work", ...allowed.member },
      ]);
    }).pipe(Effect.scoped),
);

it.effect.each([
  { member: "u1", pin: "test:service:u1", expected: allowed.member },
  { member: "u1", pin: "test:service:u2", expected: unlinked },
  { member: "u2", pin: "test:service:u2", expected: refusal },
])(
  "a detached child checks $member against the initiating caller and $pin",
  ({ member, pin, expected }) =>
    Effect.gen(function* () {
      const test = yield* make;
      const options = {
        as: "u1",
        pins: { by: "grant", accounts: [pin] },
        init: { method: "POST" },
      };
      const response = yield* test.fetch(`/start?child&name=parent&member=${member}`, options);
      expect(yield* Effect.promise(() => response.text())).toBe("started");
      options.as = "u2";
      options.pins.accounts.length = 0;
      expect(yield* release("parent/child")).toEqual({ member: expected, shared: allowed.shared });
      yield* test.settle;
    }).pipe(Effect.scoped),
);

it.effect(
  "an ended workflow denies its background lease but leaves a live foreground call usable",
  () =>
    Effect.gen(function* () {
      const test = yield* make;
      const response = yield* test.fetch("/ended", { as: "u1" });
      expect(yield* Effect.promise(() => response.json())).toEqual({
        background: refusal,
        foreground: allowed.member,
      });
      openGate("background");
      yield* test.unlink("service:u2");
      const hook = yield* Effect.promise(() => probed("background"));
      expect(hook, "a live hook referencing the ended run").toEqual({
        member: refusal,
        shared: refusal,
      });
    }).pipe(Effect.scoped),
);

const bind = (test: Testing.TestApp, options: Testing.CallOptions) =>
  Effect.flatMap(test.fetch("/bind", { ...options, init: { method: "POST" } }), (response) =>
    Effect.promise(() => response.json()),
  );

const pinned = {
  as: "u1",
  connection: "connection",
  pins: { by: "grant", accounts: ["work", "home"] },
};
const conflict = {
  ok: false,
  error: {
    reason: "Unavailable",
    message: "This workflow run already has a different account scope.",
  },
};

it.effect.each(["open", "ended"])(
  "an %s workflow key only accepts its original account scope",
  (state) =>
    Effect.gen(function* () {
      const test = yield* make;
      const ok = { ok: true, value: null };
      expect(yield* bind(test, pinned)).toEqual(ok);
      if (state === "ended") {
        const response = yield* test.fetch("/ended", pinned);
        expect(yield* Effect.promise(() => response.json())).toEqual({
          background: refusal,
          foreground: unlinked,
        });
      }
      for (const change of [
        { as: "u2" },
        { connection: "other" },
        { pins: undefined },
        { pins: { ...pinned.pins, by: "other" } },
        { pins: { ...pinned.pins, accounts: ["work", "other"] } },
        { pins: { ...pinned.pins, accounts: ["work", "home", "other"] } },
      ]) {
        expect(yield* bind(test, { ...pinned, ...change }), JSON.stringify(change)).toEqual(
          conflict,
        );
      }
      expect(yield* bind(test, pinned)).toEqual(ok);
      expect(
        yield* bind(test, { ...pinned, pins: { ...pinned.pins, accounts: ["home", "work"] } }),
      ).toEqual(ok);
      if (state === "ended") {
        const response = yield* test.fetch("/ended", pinned);
        expect(yield* Effect.promise(() => response.text())).toBe(
          "Workflow run has no active host binding.",
        );
      }
    }).pipe(Effect.scoped),
);

it.effect("an unpinned workflow refuses a later pinned binding", () =>
  Effect.gen(function* () {
    const test = yield* make;
    expect(yield* bind(test, { as: "u1" })).toEqual({ ok: true, value: null });
    expect(yield* bind(test, pinned)).toEqual(conflict);
  }).pipe(Effect.scoped),
);

it.effect.each(["completion", "cancellation", "error", "empty"])(
  "fetch retires the request on body %s",
  (exit) =>
    Effect.gen(function* () {
      const test = yield* make;
      const response = yield* test.fetch(`/body?${exit}`, { as: "u1" });
      if (exit === "empty") expect(response.body).toBeNull();
      else if (exit === "cancellation") yield* Effect.promise(() => response.body!.cancel());
      else if (exit === "error") {
        openGate("error");
        yield* Effect.promise(() => expect(response.text()).rejects.toThrow("body failed"));
      } else expect(yield* Effect.promise(() => response.text())).toBe("body");
      expect(yield* release("body")).toEqual({ member: refusal, shared: refusal });
    }).pipe(Effect.scoped),
);
