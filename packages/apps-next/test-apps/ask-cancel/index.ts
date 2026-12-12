/**
 * An app that asks with `Ask.ask` and `Ask.human`, records each decline in its own storage, and
 * reads the connection a call arrived on.
 */
import { Ask, McpServer, Session } from "apps";
import { Effect, Exit, Fiber, Layer, Schema } from "effect";
import { McpProtocol, Tool, Toolkit } from "effect/ai";
import { KeyValueStore } from "effect/persistence";

const Confirm = Schema.Struct({ confirm: Schema.Boolean });
const asking = ["clear", "clear_human"] as const;

const Tools = Toolkit.make(
  Tool.make("clear", { description: "Asks before clearing", success: Schema.String }),
  Tool.make("clear_human", {
    description: "Asks a person before clearing",
    success: Schema.String,
  }),
  Tool.make("interrupt_after_child", {
    description: "Interrupts independently after a child question stops",
    success: Schema.String,
  }),
  Tool.make("interrupt_after_ask", {
    description: "Interrupts again on the same fiber after a question stops",
    success: Schema.String,
  }),
  Tool.make("declined", {
    description: "The tools whose question was declined",
    success: Schema.Array(Schema.String),
  }).annotate(Tool.Readonly, true),
  Tool.make("arrived_on", {
    description: "The connection the call arrived on",
    success: Schema.String,
    failure: Session.NoSession,
  }).annotate(Tool.Readonly, true),
);

const ToolsLive = Tools.toLayer(
  Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore;
    const answered = (tool: (typeof asking)[number], question: typeof Ask.ask<typeof Confirm>) =>
      question({ message: "Clear everything?", schema: Confirm }).pipe(
        Effect.map(({ confirm }) => (confirm ? "cleared" : "kept")),
        Effect.catchTag("ElicitationDeclined", () =>
          Effect.as(Effect.orDie(store.set(`declined:${tool}`, "yes")), "kept: declined"),
        ),
      );
    const question = Ask.ask({ message: "Continue?", schema: Confirm });
    return {
      clear: () => answered("clear", Ask.ask),
      clear_human: () => answered("clear_human", Ask.human),
      interrupt_after_child: () =>
        Effect.gen(function* () {
          const child = yield* Effect.forkChild(question);
          const exit = yield* Fiber.await(child);
          if (!Exit.hasInterrupts(exit)) return "answered";
          return yield* Effect.interrupt;
        }),
      interrupt_after_ask: () =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(question);
          if (!Exit.hasInterrupts(exit)) return "answered";
          return yield* Effect.interrupt;
        }),
      declined: () =>
        Effect.forEach(asking, (tool) => Effect.orDie(store.get(`declined:${tool}`))).pipe(
          Effect.map((found) => asking.filter((_, index) => found[index] !== undefined)),
        ),
      arrived_on: () => Effect.map(Session.current, (session) => session.connection?.id ?? "none"),
    };
  }),
);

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
