import { expect, it } from "@effect/vitest";
import { McpServer } from "apps";
import * as Testing from "apps/testing";
import { Effect, Layer, Schema } from "effect";
import { McpProtocol, Tool, Toolkit } from "effect/ai";
import { ClusterSchema } from "effect/cluster";
import { SqlClient } from "effect/sql";
import { Activity, Workflow, WorkflowEngine } from "effect/workflow";

const Transaction = Schema.Literals(["cluster", "explicit"]);
const Announced = McpServer.event("workflow.announced", {
  description: "The workflow announced its transaction mode.",
  payload: Schema.Struct({ transaction: Transaction, afterSnowflake: Schema.Boolean }),
});
const Announce = Workflow.make("Announce", {
  payload: { transaction: Transaction },
  idempotencyKey: ({ transaction }) => transaction,
});
const AnnounceLive = Announce.toLayer(({ transaction }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const emit = Effect.gen(function* () {
      const [row] = yield* sql<{
        readonly id: string;
      }>`SELECT CAST(last_insert_rowid() AS TEXT) AS id`;
      yield* Announced.emit(
        { transaction, afterSnowflake: BigInt(row!.id) > BigInt(Number.MAX_SAFE_INTEGER) },
        { id: transaction },
      );
    }).pipe(Effect.orDie);
    const activity = Activity.make({
      name: "emit",
      execute: transaction === "explicit" ? sql.withTransaction(emit).pipe(Effect.orDie) : emit,
    });
    return yield* transaction === "cluster"
      ? activity.annotate(ClusterSchema.WithTransaction, true)
      : activity;
  }),
);

const Tools = Toolkit.make(
  Tool.make("announce", {
    parameters: Schema.Struct({ transaction: Transaction }),
    success: Schema.String,
    dependencies: [WorkflowEngine.WorkflowEngine],
  }),
);
const app = Layer.mergeAll(
  AnnounceLive,
  Layer.mergeAll(McpServer.toolkit(Tools), McpServer.events(Announced)).pipe(
    Layer.provide(
      Tools.toLayer({ announce: (payload) => Announce.execute(payload, { discard: true }) }),
    ),
    Layer.provide(
      McpServer.layerHttpRequestScoped({
        name: "workflow-events",
        version: "1.0.0",
        path: "/mcp",
        protocols: [McpProtocol.v2026_07_28],
      }),
    ),
  ),
);

for (const transaction of Transaction.literals) {
  it.effect(
    `an event commits in a workflow activity using the ${transaction} transaction mode after a Snowflake write`,
    () =>
      Effect.gen(function* () {
        const test = yield* Testing.make(app, { now: Date.UTC(2026, 0, 1) });
        const call = yield* test.callTool("announce", { transaction }, { as: "u1" });
        expect(call.isError, call.errors.join("\n")).toBe(false);
        yield* test.settle;
        expect((yield* test.events).map(({ name, id, data }) => ({ name, id, data }))).toEqual([
          {
            name: "workflow.announced",
            id: transaction,
            data: { transaction, afterSnowflake: true },
          },
        ]);
      }).pipe(Effect.scoped),
  );
}
