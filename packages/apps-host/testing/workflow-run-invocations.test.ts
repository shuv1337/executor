import type { SqlStorage } from "@cloudflare/workers-types";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { AccountRef, RunRef, WorkflowRunRef } from "../../apps-next/src/contract.ts";
import {
  type HostedCall,
  RUN_INVOCATION_TTL_MS,
  RunInvocations,
} from "../src/worker/run-invocations.ts";
import { WorkflowAccountScopes } from "../src/worker/workflow-account-scopes.ts";

type Binding = string | number | null;

const storage = (database: DatabaseSync): SqlStorage =>
  ({
    exec: (query: string, ...bindings: Array<Binding>) => {
      const statement = database.prepare(query);
      const rows = /^\s*select\b/iu.test(query)
        ? statement.all(...bindings)
        : (statement.run(...bindings), []);
      return { toArray: () => rows };
    },
  }) as unknown as SqlStorage;

const run = (executionId: string): WorkflowRunRef => ({
  kind: "workflow",
  workflow: "Probe",
  executionId,
});

const scope = {
  hostCaller: "user-a",
  connectionId: "connection-a",
  pins: { by: "grant-a", accounts: ["account-a"] },
};

it("a bound run is open until its last attempt ends, a rerun opens it again, and pruning forgets it", () => {
  const scopes = new WorkflowAccountScopes(storage(new DatabaseSync(":memory:")));
  const first = run("first");
  expect(scopes.runState(first)).toBe("absent");
  scopes.recordRun(first);
  expect(scopes.runState(first)).toBe("open");
  scopes.markEnded(first);
  expect(scopes.runState(first)).toBe("ended");
  scopes.recordRun(first);
  expect(scopes.runState(first), "binding the same key again does not reopen an ended run").toBe(
    "ended",
  );
  scopes.reopenRun(first);
  expect(scopes.runState(first)).toBe("open");
  scopes.bind(first, scope);
  scopes.delete(first);
  expect(scopes.runState(first)).toBe("absent");
  expect(scopes.get(first)).toBeUndefined();
  const second = run("second");
  scopes.reopenRun(second);
  expect(scopes.runState(second), "a rerun of a run bound before runs were recorded opens it").toBe(
    "open",
  );
  scopes.markEnded(run("never-bound"));
  expect(scopes.runState(run("never-bound"))).toBe("absent");
});

it("a scope written before runs were recorded is still read, and recording a run leaves it as it was", () => {
  const database = new DatabaseSync(":memory:");
  database.exec(`CREATE TABLE workflow_account_scopes (
    workflow TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    PRIMARY KEY (workflow, execution_id)
  )`);
  database
    .prepare("INSERT INTO workflow_account_scopes VALUES (?, ?, ?)")
    .run("Probe", "earlier", JSON.stringify(scope));
  const scopes = new WorkflowAccountScopes(storage(database));
  const earlier = run("earlier");
  expect(scopes.get(earlier)).toEqual(scope);
  expect(scopes.runState(earlier)).toBe("absent");
  scopes.recordRun(earlier);
  scopes.markEnded(earlier);
  expect(scopes.get(earlier)).toEqual(scope);
  expect(
    database
      .prepare("SELECT scope FROM workflow_account_scopes WHERE execution_id = ?")
      .all("earlier"),
  ).toEqual([{ scope: JSON.stringify(scope) }]);
  scopes.delete(earlier);
  expect(scopes.get(earlier)).toBeUndefined();
  expect(scopes.runState(earlier)).toBe("absent");
});

const scheduled: RunRef = { kind: "scheduled", job: "digest", slot: "2026-12-07T00:00:00.000Z" };
const member = (userId: string): AccountRef => ({
  name: "external",
  owner: { kind: "user", userId },
});

const host = () => {
  let now = 0;
  const scopes = new WorkflowAccountScopes(storage(new DatabaseSync(":memory:")));
  const runs = new RunInvocations(
    () => scopes,
    () => now,
  );
  const lease = (ref: RunRef, hosted?: HostedCall) => {
    const begun = runs.begin(ref, hosted);
    if (!begun.ok) throw new Error(begun.error.message);
    return begun.value.invocation;
  };
  return { scopes, runs, lease, advance: (ms: number) => (now += ms) };
};

const message = (result: {
  readonly ok: boolean;
  readonly error?: { readonly message: string };
}) => (result.ok ? "ok" : result.error?.message);

it("a rerun reopens only the run it reruns, and a child started during it inherits its parent's pins", () => {
  const { scopes, runs } = host();
  const target = run("target");
  const unrelated = run("unrelated");
  const pinned = run("pinned");
  expect(runs.bind(target, "call", undefined, { call: { sharedListing: false, scope } })).toEqual({
    ok: true,
    value: null,
  });
  scopes.markEnded(target);
  scopes.recordRun(unrelated);
  scopes.markEnded(unrelated);
  scopes.bind(pinned, scope);
  const rerun = { hosted: { name: "rerun", rerun: target } };
  expect(message(runs.bind(target, "rerun", undefined, rerun))).toBe("ok");
  expect(scopes.runState(target)).toBe("open");
  expect(message(runs.bind(unrelated, "rerun", undefined, rerun))).toBe("ok");
  expect(scopes.runState(unrelated), "another ended run stays ended").toBe("ended");
  expect(message(runs.bind(pinned, "rerun", undefined, rerun))).toBe(
    "This workflow run already has a different account scope.",
  );
  const child = run("child");
  expect(message(runs.bind(child, "rerun", target, rerun))).toBe("ok");
  expect(scopes.get(child)).toEqual(scope);
  expect(scopes.runState(child)).toBe("open");
});

it("a workflow with no verified invocation starts only as the child of a run the host knows", () => {
  const { scopes, runs } = host();
  const known = run("known");
  scopes.bind(known, scope);
  const refusal = "Starting a workflow requires an active verified invocation.";
  expect(message(runs.bind(run("orphan"), null, undefined, {}))).toBe(refusal);
  expect(message(runs.bind(run("forged"), null, run("never-bound"), {}))).toBe(refusal);
  expect(message(runs.bind(run("legacy-child"), null, known, {}))).toBe("ok");
  expect(scopes.get(run("legacy-child"))).toEqual(scope);
  const ended = run("ended");
  runs.bind(ended, "call", undefined, { call: { sharedListing: false, scope } });
  expect(message(runs.bind(run("open-child"), null, ended, {}))).toBe("ok");
  scopes.markEnded(ended);
  expect(
    message(runs.bind(run("late-child"), null, ended, {})),
    "a pinned parent that has ended",
  ).toBe(refusal);
});

it("cancelling a run ends it at once: its leases, a wake and a child with no invocation reach nothing", () => {
  const { scopes, runs, lease } = host();
  const cancelled = run("cancelled");
  runs.bind(cancelled, "call", undefined, { call: { sharedListing: false, scope } });
  const attempt = lease(cancelled);
  runs.close(cancelled);
  expect(scopes.runState(cancelled)).toBe("ended");
  expect(runs.use(attempt, member("user-a"), cancelled)).toBeUndefined();
  expect(message(runs.begin(cancelled, undefined))).toBe(
    "Workflow run has no active host binding.",
  );
  expect(message(runs.begin(cancelled, { name: "wake" }))).toBe(
    "Workflow run has no active host binding.",
  );
  expect(runs.background("wake", member("user-a"), cancelled)).toBeNull();
  expect(message(runs.bind(run("child"), null, cancelled, {}))).toBe(
    "Starting a workflow requires an active verified invocation.",
  );
});

it("a refused host cancel leaves the run open", async () => {
  const { scopes, runs, lease } = host();
  const target = run("target");
  scopes.recordRun(target);
  const current = lease(target);
  const refused = { ok: false, error: { reason: "RunEnded", message: "Already ended." } } as const;
  expect(await runs.control(target, "cancel", async () => refused)).toEqual(refused);
  expect(runs.use(current, member("user-a"), target)).toMatchObject({ hostCall: "workflow" });
});

it.each(["cancel", "rerun"] as const)(
  "host dispatch serializes a %s with the other run control",
  async (first) => {
    const { scopes, runs, lease } = host();
    const target = run("target");
    scopes.recordRun(target);
    const ok = { ok: true, value: null } as const;
    const called: Array<string> = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => void (release = resolve));
    const control = (operation: "cancel" | "rerun") =>
      runs.control(target, operation, async () => {
        called.push(operation);
        if (first === operation) await held;
        if (operation === "rerun") {
          const hosted = { name: "rerun", rerun: target };
          expect(message(runs.bind(target, "rerun", undefined, { hosted }))).toBe("ok");
          lease(target);
        } else {
          expect(scopes.runState(target)).toBe("open");
        }
        return ok;
      });

    const second = first === "cancel" ? "rerun" : "cancel";
    const firstAnswer = control(first);
    const secondAnswer = control(second);
    await Promise.resolve();
    try {
      expect(called).toEqual([first]);
    } finally {
      release();
      await Promise.all([firstAnswer, secondAnswer]);
    }
    expect(called).toEqual([first, second]);
    expect(scopes.runState(target)).toBe(second === "rerun" ? "open" : "ended");
  },
);

it.each(["after pruning", "without pruning"])(
  "a late successful cancel does not close a binding made %s",
  async (reuse) => {
    const { scopes, runs, lease } = host();
    const target = run("target");
    const call = { call: { sharedListing: false, scope } };
    expect(message(runs.bind(target, "original", undefined, call))).toBe("ok");

    const ok = { ok: true, value: null } as const;
    let called!: () => void;
    const dispatched = new Promise<void>((resolve) => void (called = resolve));
    let answer!: () => void;
    const held = new Promise<void>((resolve) => void (answer = resolve));
    const cancelling = runs.control(target, "cancel", async () => {
      called();
      await held;
      return ok;
    });
    await dispatched;
    if (reuse === "after pruning") {
      scopes.delete(target);
      runs.revoke(target);
    }
    expect(message(runs.bind(target, "replacement", undefined, call))).toBe("ok");
    const current = lease(target);
    answer();
    expect(await cancelling).toEqual(ok);
    expect(runs.use(current, member("user-a"), target)).toMatchObject({ hostCall: "workflow" });
    expect(scopes.runState(target)).toBe("open");
  },
);

it("a wake-started child is refused if its parent has ended", () => {
  const { scopes, runs } = host();
  const parent = run("parent");
  runs.bind(parent, "call", undefined, { call: { sharedListing: false, scope } });
  const wake = { hosted: { name: "wake" } };
  const before = run("before");
  const after = run("after");
  expect(message(runs.bind(before, "wake", parent, wake))).toBe("ok");
  expect(scopes.get(before)).toEqual(scope);
  runs.close(parent);
  expect(runs.bind(after, "wake", parent, wake)).toEqual({
    ok: false,
    error: {
      reason: "Unavailable",
      message: "Starting a workflow requires an active verified invocation.",
    },
  });
  expect(scopes.runState(after)).toBe("absent");
});

it("cancelling a run bound before runs were recorded ends it too, so neither a wake nor a child with no invocation inherits its pins", () => {
  const database = new DatabaseSync(":memory:");
  database.exec(`CREATE TABLE workflow_account_scopes (
    workflow TEXT NOT NULL,
    execution_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    PRIMARY KEY (workflow, execution_id)
  )`);
  database
    .prepare("INSERT INTO workflow_account_scopes VALUES (?, ?, ?)")
    .run("Probe", "legacy", JSON.stringify(scope));
  const scopes = new WorkflowAccountScopes(storage(database));
  const runs = new RunInvocations(() => scopes);
  const legacy = run("legacy");
  expect(scopes.runState(legacy)).toBe("absent");
  runs.close(legacy);
  expect(scopes.runState(legacy)).toBe("ended");
  expect(message(runs.begin(legacy, undefined))).toBe("Workflow run has no active host binding.");
  expect(message(runs.begin(legacy, { name: "wake" }))).toBe(
    "Workflow run has no active host binding.",
  );
  expect(runs.background("wake", member("user-a"), legacy)).toBeNull();
  expect(message(runs.bind(run("child"), null, legacy, {}))).toBe(
    "Starting a workflow requires an active verified invocation.",
  );
  expect(scopes.get(run("child"))).toBeUndefined();
  runs.close(run("never-bound"));
  expect(scopes.runState(run("never-bound")), "a run the host never knew").toBe("absent");
});

it.each([{ name: "wake" }, { name: "runJob" }, { name: "rerun", rerun: scheduled }])(
  "a scheduled lease from $name expires just after its fixed thirty-minute deadline",
  (hosted) => {
    const { runs, lease, advance, scopes } = host();
    const job = lease(scheduled, hosted);
    const use = () => runs.use(job, member("user-a"), undefined);
    advance(30 * 60_000);
    expect(use(), "at the deadline").toMatchObject({ hostCall: hosted.name });
    expect(message(runs.bind(run("on-time"), job, undefined, {}))).toBe("ok");
    advance(1);
    expect(use(), "use cannot extend the scheduled deadline").toBeNull();
    expect(message(runs.bind(run("late"), job, undefined, {}))).toBe(
      "The invocation starting this workflow has ended.",
    );
    expect(scopes.runState(run("late"))).toBe("absent");
    const fresh = lease(scheduled, hosted);
    expect(use(), "the next begin sweeps the expired lease").toBeUndefined();
    lease(scheduled, hosted);
    expect(use()).toBeUndefined();
    expect(runs.use(fresh, member("user-a"), undefined)).toMatchObject({ hostCall: hosted.name });
  },
);

it("a lease of a run from before runs were recorded keeps its first deadline", () => {
  const { scopes, runs, lease, advance } = host();
  const earlier = run("earlier");
  scopes.bind(earlier, scope);
  const replayed = lease(earlier, { name: "wake" });
  advance(RUN_INVOCATION_TTL_MS - 1);
  expect(runs.use(replayed, member("user-a"), earlier)).toMatchObject({ hostCall: "wake" });
  advance(2);
  expect(runs.use(replayed, member("user-a"), earlier), "a lease of an unrecorded run").toBeNull();
});

it("a rerun supersedes the leases of the attempts before it, so none of them can end it", () => {
  const { scopes, runs, lease, advance } = host();
  const target = run("target");
  runs.bind(target, "call", undefined, { call: { sharedListing: false, scope } });
  const orphaned = lease(target);
  advance(RUN_INVOCATION_TTL_MS + 1);
  expect(runs.use(orphaned, member("user-a"), target)).toBeNull();
  const rerun = { hosted: { name: "rerun", rerun: target } };
  expect(message(runs.bind(target, "rerun", undefined, rerun))).toBe("ok");
  runs.end(orphaned, true);
  expect(scopes.runState(target)).toBe("open");
  expect(runs.use(orphaned, member("user-a"), target)).toBeUndefined();
});

it("a lease lapses only after its time without a verified use, and a lapsed one starts no child", () => {
  const { runs, lease, advance } = host();
  const slow = run("slow");
  runs.bind(slow, "call", undefined, { call: { sharedListing: false, scope } });
  const used = lease(slow);
  const idle = lease(slow);
  for (let step = 0; step < 3; step += 1) {
    advance(RUN_INVOCATION_TTL_MS - 1);
    expect(runs.use(used, member("user-a"), slow), `used again, check ${step}`).toMatchObject({
      hostCall: "workflow",
    });
    expect(runs.use(idle, member("user-b"), slow), "a refused use keeps nothing alive").toBeNull();
  }
  expect(runs.use(idle, member("user-a"), slow), "an expired lease").toBeNull();
  expect(message(runs.bind(run("child"), idle, slow, {}))).toBe(
    "The invocation starting this workflow has ended.",
  );
  expect(message(runs.bind(run("child"), used, slow, {}))).toBe("ok");
});

it("only a wake, runJob, rerun or hook starts a workflow among the host's own calls", () => {
  const { runs } = host();
  const from = (name: string) =>
    message(runs.bind(run(name), name, undefined, { hosted: { name } }));
  expect(from("check:API_KEY")).toBe("check:API_KEY cannot start a workflow.");
  expect(from("profile:external")).toBe("profile:external cannot start a workflow.");
  expect(from("cleanup")).toBe("cleanup cannot start a workflow.");
  expect(from("hook:linked:external")).toBe("ok");
  expect(from("wake")).toBe("ok");
  expect(
    message(
      runs.bind(run("listing"), "listing", undefined, {
        call: { sharedListing: true, scope: undefined },
      }),
    ),
  ).toBe("A shared tool listing cannot start a workflow.");
});

it("a scheduled job gets a lease in a wake, runJob or its own rerun, and a workflow only while bound", () => {
  const { scopes, runs, lease } = host();
  expect(runs.begin(scheduled, { name: "rerun", rerun: scheduled }).ok).toBe(true);
  expect(runs.begin(scheduled, { name: "runJob" }).ok).toBe(true);
  expect(message(runs.begin(scheduled, { name: "rerun", rerun: run("target") }))).toBe(
    "Scheduled job requires an active wake, runJob or rerun invocation.",
  );
  expect(message(runs.begin(scheduled, undefined))).toBe(
    "Scheduled job requires an active wake, runJob or rerun invocation.",
  );
  const bound = run("bound");
  expect(message(runs.begin(bound, undefined))).toBe("Workflow run has no active host binding.");
  expect(runs.begin(bound, { name: "wake" }).ok, "a run bound before runs were recorded").toBe(
    true,
  );
  scopes.recordRun(bound);
  const id = lease(bound);
  expect(runs.use(id, member("user-b"), bound)).toMatchObject({ hostCall: "workflow" });
  expect(runs.use(id, member("user-b"), run("other")), "another run's ref").toBeNull();
  expect(runs.use("not-a-lease", member("user-b"), bound)).toBeUndefined();
});

it("a lease keeps its run's pins and is revoked at terminal end or pruning", () => {
  const { scopes, runs, lease } = host();
  const bound = run("bound");
  runs.bind(bound, "call", undefined, { call: { sharedListing: false, scope } });
  const first = lease(bound);
  const second = lease(bound);
  expect(runs.use(first, member("user-a"), bound)).toEqual({
    hostCall: "workflow",
    hostCaller: "user-a",
    connectionId: "connection-a",
    pins: scope.pins,
    sharedListing: false,
    externalOnly: true,
  });
  expect(runs.use(first, member("user-b"), bound)).toBeNull();
  runs.end(first, true);
  expect(scopes.runState(bound)).toBe("ended");
  expect(runs.use(second, member("user-a"), bound), "a terminal end revokes every lease").toBe(
    undefined,
  );
  expect(runs.background("wake", member("user-a"), bound), "an ended run in a wake").toBeNull();

  const pruned = run("pruned");
  scopes.recordRun(pruned);
  const kept = lease(pruned);
  runs.revoke(pruned);
  expect(runs.use(kept, member("user-a"), pruned)).toBeUndefined();
});

it("beginning another run does not discard an expired workflow's terminal release", () => {
  const { scopes, runs, lease, advance } = host();
  const slow = run("slow");
  scopes.recordRun(slow);
  const late = lease(slow);
  advance(RUN_INVOCATION_TTL_MS + 1);
  expect(runs.use(late, member("user-a"), slow), "an expired lease").toBeNull();
  lease(scheduled, { name: "wake" });
  runs.end(late, true);
  expect(scopes.runState(slow)).toBe("ended");
});
