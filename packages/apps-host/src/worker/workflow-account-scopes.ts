import type { SqlStorage } from "@cloudflare/workers-types";
import type { WorkflowRunRef } from "../../../apps-next/src/contract.ts";
import type { CallPins } from "../contracts/host-api.ts";

export interface WorkflowAccountScope {
  readonly hostCaller: string | null;
  readonly connectionId?: string | undefined;
  readonly pins: CallPins;
}

export class WorkflowAccountScopes {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS workflow_account_scopes (
      workflow TEXT NOT NULL,
      execution_id TEXT NOT NULL,
      scope TEXT,
      PRIMARY KEY (workflow, execution_id)
    )`);
  }

  get(run: WorkflowRunRef): WorkflowAccountScope | null | undefined {
    const [row] = this.sql
      .exec<{ scope: string | null }>(
        "SELECT scope FROM workflow_account_scopes WHERE workflow = ? AND execution_id = ?",
        run.workflow,
        run.executionId,
      )
      .toArray();
    return row?.scope == null ? row?.scope : (JSON.parse(row.scope) as WorkflowAccountScope);
  }

  bind(run: WorkflowRunRef, scope: WorkflowAccountScope): void {
    this.sql.exec(
      "INSERT OR IGNORE INTO workflow_account_scopes (workflow, execution_id, scope) VALUES (?, ?, ?)",
      run.workflow,
      run.executionId,
      JSON.stringify(scope),
    );
  }

  revokeAfterPrune(run: WorkflowRunRef): void {
    this.sql.exec(
      "UPDATE workflow_account_scopes SET scope = NULL WHERE workflow = ? AND execution_id = ? AND scope IS NOT NULL",
      run.workflow,
      run.executionId,
    );
  }
}
