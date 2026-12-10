/**
 * An author's app that asks with `Ask.ask` and `Ask.human` and reads the caller's `connection`,
 * written as an author writes it: no casts and no guards on whether the functions exist.
 */
import { Ask, McpServer, Session } from "apps";
import { Effect, Layer, Schema } from "effect";
import { McpProtocol, Tool, Toolkit } from "effect/ai";

const Confirm = Schema.Struct({ confirm: Schema.Boolean });

const Tools = Toolkit.make(
  Tool.make("clear", { description: "Asks before clearing", success: Schema.String }),
  Tool.make("clear_human", {
    description: "Asks a person before clearing",
    success: Schema.String,
  }),
  Tool.make("arrived_on", {
    description: "The connection the call arrived on",
    success: Schema.String,
    failure: Session.NoSession,
  }).annotate(Tool.Readonly, true),
);

const kept = (error: { readonly cause?: unknown }) =>
  Effect.succeed(error.cause === "cancel" ? "kept: cancelled" : "kept: declined");

const ToolsLive = Tools.toLayer({
  clear: () =>
    Ask.ask({ message: "Clear everything?", schema: Confirm }).pipe(
      Effect.map(({ confirm }) => (confirm ? "cleared" : "kept")),
      Effect.catchTag("ElicitationDeclined", kept),
    ),
  clear_human: () =>
    Ask.human({ message: "Clear everything?", schema: Confirm }).pipe(
      Effect.map(({ confirm }) => (confirm ? "cleared" : "kept")),
      Effect.catchTag("ElicitationDeclined", kept),
    ),
  arrived_on: () => Effect.map(Session.current, (session) => session.connection?.id ?? "none"),
});

export const app = Layer.mergeAll(
  McpServer.toolkit(Tools).pipe(Layer.provide(ToolsLive)),
  Ask.layer,
).pipe(
  Layer.provide(
    McpServer.layerHttpRequestScoped({
      name: "ask-cancel-probe",
      version: "1.0.0",
      path: "/mcp",
      protocols: [McpProtocol.v2026_07_28],
    }),
  ),
);
