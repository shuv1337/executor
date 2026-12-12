/**
 * Retention of ended runs in the app's own database, through Effect's own
 * `MessageStorage`. Without it every scheduled run and every workflow
 * execution stays in `cluster_messages` and `cluster_replies` for good.
 *
 * - A scheduled run (`ClusterCron`) completed longer ago than
 *   {@link SCHEDULED_RUN_RETENTION}: `MessageStorage.deleteProcessed`.
 * - A workflow run that ended longer ago than {@link WORKFLOW_RUN_RETENTION}:
 *   `MessageStorage.clearAddress` for the workflow and its clock. A run that
 *   is asleep, waiting or retrying has not ended and is never touched.
 *
 * When a workflow run ended is the `ended_at` of its row in `apps_runs`, which
 * the records recorder keeps with the run's payload. Once Effect's rows for a
 * run are cleared its `apps_runs` row goes too, so "run again" is offered for
 * exactly as long as it can work. Pruning is a bounded step inside `wake()`,
 * never a timer.
 *
 * Removing a run awaits the host's `workflowPruned` before clearing its messages and durable row.
 * A run restarted under the same key meanwhile would lose its new rows and account scope, so
 * the pass skips runs already being started, and `execute` and `rerun` of every reserved run are
 * refused during removal. A timed-out or interrupted wait leaves that key reserved. The next
 * pass skips pending deletes and finishes acknowledged ones without asking the host again.
 */
import { Clock, Duration, Effect } from "effect";
import { EntityAddress, EntityId, EntityType, MessageStorage, ShardId } from "effect/cluster";
import { SqlClient } from "effect/sql";
import type { WorkflowRunRef } from "../contract.ts";
import { type Recorder, RUNS_TABLE } from "./records.ts";

/** How long a completed scheduled run is kept. */
export const SCHEDULED_RUN_RETENTION = Duration.days(1);
/** How long a workflow run is kept after it ended. */
export const WORKFLOW_RUN_RETENTION = Duration.days(30);
/** At most this many of each kind are pruned per wake. */
export const PRUNE_LIMIT = 100;

const HOST_WAIT_MS = 5_000;
const CLOCK_ENTITY = "Workflow/-/DurableClock";

export interface Periods {
  readonly scheduledMs: number;
  readonly workflowMs: number;
}

export const defaultPeriods: Periods = {
  scheduledMs: Duration.toMillis(SCHEDULED_RUN_RETENTION),
  workflowMs: Duration.toMillis(WORKFLOW_RUN_RETENTION),
};

const pass = (
  periods: Periods,
  workflowPruned: ((run: WorkflowRunRef) => Promise<void>) | undefined,
  guard: Pick<Recorder, "pruning" | "awaitHostDelete">,
  until: number,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const storage = yield* MessageStorage.MessageStorage;
    const now = yield* Clock.currentTimeMillis;
    let scheduled = 0;
    const jobs = yield* sql<{ entity_type: string }>`
      SELECT DISTINCT entity_type FROM cluster_messages WHERE entity_type LIKE 'ClusterCron/%'`;
    for (const { entity_type } of jobs) {
      scheduled += yield* storage.deleteProcessed({
        entityType: entity_type,
        completedBefore: now - periods.scheduledMs,
        limit: PRUNE_LIMIT,
      });
    }
    const tables = yield* sql<{ n: number }>`
      SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ${RUNS_TABLE}`;
    const select = (limit: number) =>
      tables[0]!.n === 0
        ? Effect.succeed([])
        : sql<{ workflow: string; execution_id: string }>`
       SELECT workflow, execution_id FROM ${sql(RUNS_TABLE)}
       WHERE ended_at IS NOT NULL AND ended_at < ${now - periods.workflowMs} LIMIT ${limit}`.pipe(
            Effect.map((ended) =>
              ended.map(({ workflow, execution_id }): WorkflowRunRef => ({
                kind: "workflow",
                workflow,
                executionId: execution_id,
              })),
            ),
          );
    let stopped = false;
    const remove = (run: WorkflowRunRef) =>
      Effect.gen(function* () {
        if (!(yield* guard.awaitHostDelete(run, workflowPruned, until))) {
          stopped = true;
          return false;
        }
        const { workflow, executionId } = run;
        const entityId = EntityId.make(executionId);
        for (const type of [`Workflow/${workflow}`, CLOCK_ENTITY]) {
          const shards = yield* sql<{ shard_id: string }>`
          SELECT DISTINCT shard_id FROM cluster_messages WHERE entity_type = ${type} AND entity_id = ${executionId}`;
          for (const { shard_id } of shards)
            yield* storage.clearAddress(
              EntityAddress.make({
                entityType: EntityType.make(type),
                entityId,
                shardId: ShardId.fromString(shard_id),
              }),
            );
        }
        yield* sql`DELETE FROM ${sql(RUNS_TABLE)} WHERE workflow = ${workflow} AND execution_id = ${executionId}`;
        return true;
      });
    const removed = yield* guard.pruning(PRUNE_LIMIT, select, remove);
    return {
      scheduled,
      stopped,
      workflows: removed.length,
      removed: removed.map(({ workflow, executionId }) => ({ workflow, executionId })),
    };
  });

/** One bounded pruning step. Returns how many runs of each kind it removed, and which workflow runs. */
export const prune = (
  periods: Periods,
  workflowPruned: ((run: WorkflowRunRef) => Promise<void>) | undefined,
  guard: Pick<Recorder, "prunePass" | "pruning" | "awaitHostDelete">,
  deadline?: number,
) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const until = Math.min(deadline ?? Infinity, now + HOST_WAIT_MS);
    const result = yield* guard.prunePass(until, pass(periods, workflowPruned, guard, until));
    return result ?? { scheduled: 0, workflows: 0, removed: [], stopped: true };
  });
