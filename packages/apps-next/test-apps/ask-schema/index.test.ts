/**
 * Regression coverage for `Ask.ask` / `Ask.human` elicitation schema normalization and validation.
 */
import { describe, expect, it } from "@effect/vitest";
import { Ask, McpServer } from "apps";
import * as Testing from "apps/testing";
import { Effect, Layer, Schema } from "effect";
import { McpProtocol, Tool, Toolkit } from "effect/ai";

const Label = Schema.String.annotate({ identifier: "Label", title: "Label" });
const IdentifiedForm = Schema.Struct({
  from: Label,
  to: Label,
  note: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "RouteConfirmation" });
const IdentifiedEmpty = Schema.Struct({}).annotate({ identifier: "EmptyConfirmation" });

const AskSchemaTools = Toolkit.make(
  Tool.make("empty_struct", {
    description: "Asks with Schema.Struct({})",
    success: Schema.String,
  }),
  Tool.make("empty_struct_human", {
    description: "Asks a human with Schema.Struct({})",
    success: Schema.String,
  }),
  Tool.make("identified_empty", {
    description: "Asks with an annotated empty struct",
    success: Schema.String,
  }),
  Tool.make("empty_params", {
    description: "Asks with Tool.EmptyParams",
    success: Schema.String,
  }),
  Tool.make("all_optional", {
    description: "Asks with an all-optional flat struct",
    success: Schema.String,
  }),
  Tool.make("identified_struct", {
    description: "Asks with an identified struct and shared identified primitive fields",
    success: Schema.String,
  }),
  Tool.make("non_object_root", {
    description: "Passes a non-object schema to Ask.ask",
    success: Schema.String,
  }),
  Tool.make("human_non_object_root", {
    description: "Passes a non-object schema to Ask.human",
    success: Schema.String,
  }),
  Tool.make("nested_object_field", {
    description: "Passes a nested object property to Ask.ask",
    success: Schema.String,
  }),
  Tool.make("optional_nullable_field", {
    description: "Passes Schema.optional (instead of Schema.optionalKey) to Ask.ask",
    success: Schema.String,
  }),
  Tool.make("dynamic_record", {
    description: "Passes a dynamic Schema.Record to Ask.ask",
    success: Schema.String,
  }),
);

const AskSchemaToolsLive = AskSchemaTools.toLayer({
  empty_struct: () =>
    Ask.ask({
      message: "Proceed with empty struct?",
      schema: Schema.Struct({}),
    }).pipe(
      Effect.map(() => "accepted"),
      Effect.catchTag("ElicitationDeclined", () => Effect.succeed("declined")),
    ),
  empty_struct_human: () =>
    Ask.human({
      message: "Approve as human?",
      schema: Schema.Struct({}),
    }).pipe(
      Effect.map(() => "approved"),
      Effect.catchTag("ElicitationDeclined", () => Effect.succeed("declined")),
    ),
  identified_empty: () =>
    Ask.ask({
      message: "Proceed with identified empty struct?",
      schema: IdentifiedEmpty,
    }).pipe(
      Effect.map(() => "accepted-identified-empty"),
      Effect.catchTag("ElicitationDeclined", () => Effect.succeed("declined")),
    ),
  empty_params: () =>
    Ask.ask({
      message: "Proceed with EmptyParams?",
      schema: Tool.EmptyParams,
    }).pipe(
      Effect.map(() => "accepted-empty-params"),
      Effect.catchTag("ElicitationDeclined", () => Effect.succeed("declined")),
    ),
  all_optional: () =>
    Ask.ask({
      message: "Optional note?",
      schema: Schema.Struct({ note: Schema.optionalKey(Schema.String) }),
    }).pipe(
      Effect.map(({ note }) => note ?? "none"),
      Effect.catchTag("ElicitationDeclined", () => Effect.succeed("declined")),
    ),
  identified_struct: () =>
    Ask.ask({
      message: "Confirm route?",
      schema: IdentifiedForm,
    }).pipe(
      Effect.map(({ from, to, note }) => `${from}->${to}${note ? `:${note}` : ""}`),
      Effect.catchTag("ElicitationDeclined", () => Effect.succeed("declined")),
    ),
  non_object_root: () =>
    Ask.ask({
      message: "Bad root",
      schema: Schema.String as unknown as Schema.Codec<
        Record<string, unknown>,
        Record<string, unknown>
      >,
    }).pipe(
      Effect.map(() => "unreachable"),
      Effect.catchTag("ElicitationDeclined", () => Effect.succeed("declined")),
    ),
  human_non_object_root: () =>
    Ask.human({
      message: "Bad human root",
      schema: Schema.String as unknown as Schema.Codec<
        Record<string, unknown>,
        Record<string, unknown>
      >,
    }).pipe(
      Effect.map(() => "unreachable"),
      Effect.catchTag("ElicitationDeclined", () => Effect.succeed("declined")),
    ),
  nested_object_field: () =>
    Ask.ask({
      message: "Nested field",
      schema: Schema.Struct({ nested: Schema.Struct({ a: Schema.String }) }),
    }).pipe(
      Effect.map(() => "unreachable"),
      Effect.catchTag("ElicitationDeclined", () => Effect.succeed("declined")),
    ),
  optional_nullable_field: () =>
    Ask.ask({
      message: "Optional field",
      schema: Schema.Struct({ note: Schema.optional(Schema.String) }),
    }).pipe(
      Effect.map(() => "unreachable"),
      Effect.catchTag("ElicitationDeclined", () => Effect.succeed("declined")),
    ),
  dynamic_record: () =>
    Ask.ask({
      message: "Dynamic record",
      schema: Schema.Record(Schema.String, Schema.String),
    }).pipe(
      Effect.map(() => "unreachable"),
      Effect.catchTag("ElicitationDeclined", () => Effect.succeed("declined")),
    ),
});

const app = Layer.mergeAll(
  McpServer.toolkit(AskSchemaTools).pipe(Layer.provide(AskSchemaToolsLive)),
  Ask.layer,
).pipe(
  Layer.provide(
    McpServer.layerHttpRequestScoped({
      name: "ask-schema-probe",
      version: "1.0.0",
      path: "/mcp",
      protocols: [McpProtocol.v2026_07_28],
    }),
  ),
);

const rawCall = (test: Testing.TestApp, name: string) =>
  Effect.gen(function* () {
    const response = yield* test.fetch("/mcp", {
      as: "u1",
      init: {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": name,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name,
            arguments: {},
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
            },
          },
        }),
      },
    });
    return (yield* Effect.promise(() => response.json())) as {
      readonly result?: {
        readonly resultType?: string;
        readonly inputRequests?: Record<
          string,
          { readonly params?: { readonly requestedSchema?: unknown; readonly _meta?: unknown } }
        >;
      };
      readonly error?: { readonly code: number; readonly message: string };
    };
  });

describe("Ask.ask schema normalization and validation", () => {
  it.effect(
    "normalizes Schema.Struct({}) to { type: 'object', properties: {} } for Ask.ask and Ask.human",
    () =>
      Effect.gen(function* () {
        const test = yield* Testing.make(app, { print: "none" });

        const wire = yield* rawCall(test, "empty_struct");
        expect(wire.error).toBeUndefined();
        expect(wire.result?.resultType).toBe("input_required");
        expect(wire.result?.inputRequests?.q0?.params?.requestedSchema).toEqual({
          type: "object",
          properties: {},
        });

        const asked = yield* test.callTool("empty_struct", {}, { as: "u1" });
        expect(asked.resultType).toBe("input_required");
        expect(asked.questions).toEqual({ q0: { message: "Proceed with empty struct?" } });

        const acceptedWithObj = yield* test.callTool(
          "empty_struct",
          {},
          {
            as: "u1",
            requestState: asked.requestState,
            answers: { q0: { action: "accept", content: {} } },
          },
        );
        expect(acceptedWithObj.errors).toEqual([]);
        expect(acceptedWithObj.structured).toBe("accepted");

        const acceptedWithoutContent = yield* test.callTool(
          "empty_struct",
          {},
          {
            as: "u1",
            requestState: asked.requestState,
            answers: { q0: { action: "accept" } },
          },
        );
        expect(acceptedWithoutContent.errors).toEqual([]);
        expect(acceptedWithoutContent.structured).toBe("accepted");

        const declined = yield* test.callTool(
          "empty_struct",
          {},
          {
            as: "u1",
            requestState: asked.requestState,
            answers: { q0: { action: "decline" } },
          },
        );
        expect(declined.structured).toBe("declined");

        const humanAsked = yield* test.callTool("empty_struct_human", {}, { as: "u1" });
        expect(humanAsked.resultType).toBe("input_required");
        expect(humanAsked.questions).toEqual({
          q0: { message: "Approve as human?", human: true },
        });
        const humanApproved = yield* test.callTool(
          "empty_struct_human",
          {},
          {
            as: "u1",
            requestState: humanAsked.requestState,
            answers: { q0: { action: "accept", content: {} } },
          },
        );
        expect(humanApproved.errors).toEqual([]);
        expect(humanApproved.structured).toBe("approved");

        const identifiedEmptyWire = yield* rawCall(test, "identified_empty");
        expect(identifiedEmptyWire.error).toBeUndefined();
        expect(identifiedEmptyWire.result?.inputRequests?.q0?.params?.requestedSchema).toEqual({
          type: "object",
          properties: {},
        });
      }).pipe(Effect.scoped),
  );

  it.effect("normalizes Tool.EmptyParams and accepts omitted content on all-optional forms", () =>
    Effect.gen(function* () {
      const test = yield* Testing.make(app, { print: "none" });
      const wire = yield* rawCall(test, "empty_params");
      expect(wire.error).toBeUndefined();
      expect(wire.result?.inputRequests?.q0?.params?.requestedSchema).toEqual({
        type: "object",
        properties: {},
      });

      const asked = yield* test.callTool("empty_params", {}, { as: "u1" });
      const accepted = yield* test.callTool(
        "empty_params",
        {},
        {
          as: "u1",
          requestState: asked.requestState,
          answers: { q0: { action: "accept", content: {} } },
        },
      );
      expect(accepted.errors).toEqual([]);
      expect(accepted.structured).toBe("accepted-empty-params");

      const optAsked = yield* test.callTool("all_optional", {}, { as: "u1" });
      expect(optAsked.resultType).toBe("input_required");
      const optAccepted = yield* test.callTool(
        "all_optional",
        {},
        {
          as: "u1",
          requestState: optAsked.requestState,
          answers: { q0: { action: "accept" } },
        },
      );
      expect(optAccepted.errors).toEqual([]);
      expect(optAccepted.structured).toBe("none");
    }).pipe(Effect.scoped),
  );

  it.effect("inlines identified structs and shared identified primitive properties", () =>
    Effect.gen(function* () {
      const test = yield* Testing.make(app, { print: "none" });
      const wire = yield* rawCall(test, "identified_struct");
      expect(wire.error).toBeUndefined();
      expect(wire.result?.inputRequests?.q0?.params?.requestedSchema).toEqual({
        type: "object",
        properties: {
          from: { type: "string", title: "Label" },
          to: { type: "string", title: "Label" },
          note: { type: "string" },
        },
        required: ["from", "to"],
      });

      const asked = yield* test.callTool("identified_struct", {}, { as: "u1" });
      const answered = yield* test.callTool(
        "identified_struct",
        {},
        {
          as: "u1",
          requestState: asked.requestState,
          answers: { q0: { action: "accept", content: { from: "a", to: "b", note: "ok" } } },
        },
      );
      expect(answered.errors).toEqual([]);
      expect(answered.structured).toBe("a->b:ok");
    }).pipe(Effect.scoped),
  );

  it.effect("fails early with actionable errors on non-object, dynamic, or non-flat schemas", () =>
    Effect.gen(function* () {
      const test = yield* Testing.make(app, { print: "none" });

      const badRoot = yield* test.callTool("non_object_root", {}, { as: "u1" });
      expect(badRoot.isError).toBe(true);
      expect(badRoot.errors.join("\n")).toContain(
        'Ask.ask: schema must encode to a JSON Schema with an object root (type: "object")',
      );

      const badHumanRoot = yield* test.callTool("human_non_object_root", {}, { as: "u1" });
      expect(badHumanRoot.isError).toBe(true);
      expect(badHumanRoot.errors.join("\n")).toContain(
        'Ask.human: schema must encode to a JSON Schema with an object root (type: "object")',
      );

      const nested = yield* test.callTool("nested_object_field", {}, { as: "u1" });
      expect(nested.isError).toBe(true);
      expect(nested.errors.join("\n")).toContain("flat MCP elicitation form");

      const optionalField = yield* test.callTool("optional_nullable_field", {}, { as: "u1" });
      expect(optionalField.isError).toBe(true);
      expect(optionalField.errors.join("\n")).toContain("Schema.optionalKey");

      const record = yield* test.callTool("dynamic_record", {}, { as: "u1" });
      expect(record.isError).toBe(true);
      expect(record.errors.join("\n")).toContain("explicit form properties");
    }).pipe(Effect.scoped),
  );
});
