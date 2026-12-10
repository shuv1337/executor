import type { SqlStorage } from "@cloudflare/workers-types";
import type { WorkflowRunRef } from "../../../apps-next/src/contract.ts";
import type { CallPins } from "../contracts/host-api.ts";

export interface WorkflowAccountScope {
  readonly hostCaller: string | null;
  readonly connectionId?: string | undefined;
  readonly pins: CallPins;
}

export type WorkflowRunState = "absent" | "open" | "ended";

export class WorkflowAccountScopes {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS workflow_account_scopes (
      workflow TEXT NOT NULL,
      execution_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      PRIMARY KEY (workflow, execution_id)
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS workflow_bound_runs (
      workflow TEXT NOT NULL,
      execution_id TEXT NOT NULL,
      ended INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (workflow, execution_id)
    )`);
  }

  runState(run: WorkflowRunRef): WorkflowRunState {
    const [row] = this.sql
      .exec<{ ended: number }>(
        "SELECT ended FROM workflow_bound_runs WHERE workflow = ? AND execution_id = ?",
        run.workflow,
        run.executionId,
      )
      .toArray();
    return row === undefined ? "absent" : row.ended === 0 ? "open" : "ended";
  }

  recordRun(run: WorkflowRunRef): void {
    this.sql.exec(
      "INSERT INTO workflow_bound_runs (workflow, execution_id, ended) VALUES (?, ?, 0) ON CONFLICT (workflow, execution_id) DO NOTHING",
      run.workflow,
      run.executionId,
    );
  }

  reopenRun(run: WorkflowRunRef): void {
    this.sql.exec(
      "INSERT INTO workflow_bound_runs (workflow, execution_id, ended) VALUES (?, ?, 0) ON CONFLICT (workflow, execution_id) DO UPDATE SET ended = 0",
      run.workflow,
      run.executionId,
    );
  }

  markEnded(run: WorkflowRunRef): void {
    this.sql.exec(
      "UPDATE workflow_bound_runs SET ended = 1 WHERE workflow = ? AND execution_id = ?",
      run.workflow,
      run.executionId,
    );
  }

  closeRun(run: WorkflowRunRef): void {
    this.sql.exec(
      "INSERT INTO workflow_bound_runs (workflow, execution_id, ended) VALUES (?, ?, 1) ON CONFLICT (workflow, execution_id) DO UPDATE SET ended = 1",
      run.workflow,
      run.executionId,
    );
  }

  get(run: WorkflowRunRef): WorkflowAccountScope | undefined {
    const [row] = this.sql
      .exec<{ scope: string | null }>(
        "SELECT scope FROM workflow_account_scopes WHERE workflow = ? AND execution_id = ?",
        run.workflow,
        run.executionId,
      )
      .toArray();
    return row?.scope == null ? undefined : (JSON.parse(row.scope) as WorkflowAccountScope);
  }

  bind(run: WorkflowRunRef, scope: WorkflowAccountScope): void {
    this.sql.exec(
      "INSERT OR IGNORE INTO workflow_account_scopes (workflow, execution_id, scope) VALUES (?, ?, ?)",
      run.workflow,
      run.executionId,
      JSON.stringify(scope),
    );
  }

  delete(run: WorkflowRunRef): void {
    this.sql.exec(
      "DELETE FROM workflow_account_scopes WHERE workflow = ? AND execution_id = ?",
      run.workflow,
      run.executionId,
    );
    this.sql.exec(
      "DELETE FROM workflow_bound_runs WHERE workflow = ? AND execution_id = ?",
      run.workflow,
      run.executionId,
    );
  }
}
