import type { SqlStorage } from "@cloudflare/workers-types";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { WorkflowRunRef } from "../../apps-next/src/contract.ts";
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
