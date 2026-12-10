// #region ask
import { Ask, Session } from "apps";
import { Effect, Schema } from "effect";
import { Tool, Toolkit } from "effect/ai";
import { SqlClient } from "effect/sql";

export const ClearItems = Tool.make("clear_items", {
  description: "Delete all of the caller's items, after asking",
  success: Schema.String,
  failure: Session.NoSession,
});

export const ClearTools = Toolkit.make(ClearItems).toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return {
      clear_items: () =>
        Effect.gen(function* () {
          const { user } = yield* Session.current;
          // Everything before the question runs again when the answer arrives: ask first.
          const { confirm } = yield* Ask.ask({
            message: "Delete all your items?",
            schema: Schema.Struct({ confirm: Schema.Boolean }),
          });
          if (!confirm) return "Kept your items";
          yield* sql`DELETE FROM items WHERE user_id = ${user.id}`.pipe(Effect.orDie);
          return "Deleted your items";
        }).pipe(Effect.catchTag("ElicitationDeclined", () => Effect.succeed("Kept your items"))),
    };
  }),
);
// Mount Ask.layer beside McpServer.toolkit(...) on the same MCP server.
// #endregion ask

// #region human
export const PurgeItems = Tool.make("purge_items", {
  description: "Delete every member's items, after a person confirms",
  success: Schema.String,
});

export const PurgeTools = Toolkit.make(PurgeItems).toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return {
      purge_items: () =>
        Effect.gen(function* () {
          // Ask.human asks a person: an agent cannot accept this for them.
          yield* Ask.human({ message: "Delete everyone's items?", schema: Schema.Struct({}) });
          yield* sql`DELETE FROM items`.pipe(Effect.orDie);
          return "Deleted everyone's items";
        }).pipe(
          // A decline and a cancel both arrive here. A cancel's error has cause "cancel".
          Effect.catchTag("ElicitationDeclined", (error) =>
            Effect.succeed(error.cause === "cancel" ? "Nothing was decided" : "Kept the items"),
          ),
        ),
    };
  }),
);
// #endregion human
