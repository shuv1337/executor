import { expect } from "@effect/vitest";
import { property, tests } from "@executor-js/lab";
import { HostInputInvalid } from "apps/contracts";
import { Effect, Schema } from "effect";
import { recoverHostInputProblems } from "../src/implementation/tools.ts";
import declarations from "./input-invalid-recovery.verifies.ts";

const firecrawlScrapeSchema = {
  type: "object",
  properties: {
    url: { type: "string" },
    formats: {
      type: "array",
      items: {
        anyOf: [
          { type: "string", enum: ["markdown", "html", "links"] },
          {
            type: "object",
            properties: { type: { const: "json" }, prompt: { type: "string" } },
            required: ["type", "prompt"],
          },
        ],
      },
    },
    objective: { type: "string", minLength: 1 },
  },
  required: ["url", "objective"],
} as const;

const deepSchema = (depth: number): Record<string, unknown> => {
  let node: Record<string, unknown> = { type: "string" };
  for (let i = 0; i < depth; i++) {
    node = { type: "object", properties: { child: node }, required: ["child"] };
  }
  return node;
};

const fanoutRefSchema = (levels: number): Record<string, unknown> => {
  const defs: Record<string, unknown> = {
    [`d${levels}`]: {
      type: "object",
      properties: { leaf: { type: "string" } },
      required: ["leaf"],
    },
  };
  for (let i = levels - 1; i >= 0; i--) {
    defs[`d${i}`] = { allOf: [{ $ref: `#/$defs/d${i + 1}` }, { $ref: `#/$defs/d${i + 1}` }] };
  }
  return { $defs: defs, $ref: "#/$defs/d0" };
};

const nestedInput = (depth: number): Schema.Json => {
  let value: Schema.Json = { leaf: 123 };
  for (let i = 0; i < depth; i++) value = { next: value };
  return value;
};

tests(declarations, {
  "recovers-paths-from-advertised-schema": property(
    {
      secretToken: Schema.Literals(["alpha", "beta", "gamma"]),
      bareKind: Schema.Literals(["undefined", "empty"]),
    },
    ({ secretToken, bareKind }) =>
      Effect.gen(function* () {
        const bare =
          bareKind === "undefined"
            ? new HostInputInvalid()
            : new HostInputInvalid({ problems: [] });
        const secretUrl = `https://secret-${secretToken}.example/doc`;
        const recovered = yield* recoverHostInputProblems(
          bare,
          { url: secretUrl, formats: ["markdown", "links"] },
          Effect.succeed(firecrawlScrapeSchema),
        );
        expect(recovered.problems).toEqual(["input.objective: Missing key. Expected string"]);
        expect(JSON.stringify(recovered.problems)).not.toContain(secretToken);

        const recoveredNested = yield* recoverHostInputProblems(
          bare,
          { url: secretUrl, objective: `extract-${secretToken}`, formats: [{ type: "json" }] },
          Effect.succeed(firecrawlScrapeSchema),
        );
        expect(recoveredNested.problems).toContain(
          "input.formats[0].prompt: Missing key. Expected string",
        );
        expect(JSON.stringify(recoveredNested.problems)).not.toContain(secretToken);

        let lookedUp = false;
        const existing = new HostInputInvalid({ problems: ["input.url: Expected string"] });
        const preserved = yield* recoverHostInputProblems(
          existing,
          { url: 123 },
          Effect.sync(() => {
            lookedUp = true;
            return firecrawlScrapeSchema;
          }),
        );
        expect(preserved).toBe(existing);
        expect(lookedUp).toBe(false);

        const lookupFailed = yield* recoverHostInputProblems(
          bare,
          { url: secretUrl },
          Effect.fail("lookup unavailable") as unknown as Effect.Effect<unknown>,
        );
        expect(lookupFailed).toBe(bare);

        const validAgainstSchema = yield* recoverHostInputProblems(
          bare,
          { url: secretUrl, objective: "Read page" },
          Effect.succeed(firecrawlScrapeSchema),
        );
        expect(validAgainstSchema).toBe(bare);

        const malformedRequired = yield* recoverHostInputProblems(
          bare,
          {},
          Effect.succeed({
            type: "object",
            properties: { name: { type: "string" } },
            required: "name",
          }),
        );
        expect(malformedRequired).toBe(bare);

        const redosSchema = {
          type: "object",
          properties: {
            token: { type: "string", pattern: "^(a+)+$" },
            objective: { type: "string" },
          },
          required: ["token", "objective"],
        };
        const redosSafe = yield* recoverHostInputProblems(
          bare,
          { token: `${"a".repeat(40)}!` },
          Effect.succeed(redosSchema),
        );
        expect(redosSafe.problems).toEqual(["input.objective: Missing key. Expected string"]);

        const oversizedSchema = {
          type: "object",
          description: "x".repeat(70_000),
          properties: { url: { type: "string" } },
          required: ["url"],
        };
        const oversized = yield* recoverHostInputProblems(
          bare,
          {},
          Effect.succeed(oversizedSchema),
        );
        expect(oversized).toBe(bare);

        const tooDeep = yield* recoverHostInputProblems(bare, {}, Effect.succeed(deepSchema(30)));
        expect(tooDeep).toBe(bare);

        const fanout = yield* recoverHostInputProblems(
          bare,
          {},
          Effect.succeed(fanoutRefSchema(22)),
        );
        expect(fanout).toBe(bare);

        const cyclicSchema = {
          $defs: {
            node: {
              type: "object",
              properties: { next: { $ref: "#/$defs/node" } },
              required: ["next"],
            },
          },
          $ref: "#/$defs/node",
        };
        const cyclic = yield* recoverHostInputProblems(
          bare,
          nestedInput(20),
          Effect.succeed(cyclicSchema),
        );
        expect(cyclic).toBe(bare);

        const uniqueItemsSchema = {
          type: "object",
          properties: {
            items: { type: "array", items: { type: "integer" }, uniqueItems: true },
            objective: { type: "string" },
          },
          required: ["objective"],
        };
        const strippedUnique = yield* recoverHostInputProblems(
          bare,
          { items: Array.from({ length: 500 }, () => 1) },
          Effect.succeed(uniqueItemsSchema),
        );
        expect(strippedUnique.problems).toEqual(["input.objective: Missing key. Expected string"]);

        const largeUnique = yield* recoverHostInputProblems(
          bare,
          { items: Array.from({ length: 4_000 }, (_, i) => i) },
          Effect.succeed(uniqueItemsSchema),
        );
        expect(largeUnique).toBe(bare);

        const oversizedInput = yield* recoverHostInputProblems(
          bare,
          { url: "x".repeat(70_000) },
          Effect.succeed(firecrawlScrapeSchema),
        );
        expect(oversizedInput).toBe(bare);

        const utf8OversizedSchema = {
          type: "object",
          description: "\u{1F600}".repeat(17_000),
          properties: { url: { type: "string" } },
          required: ["url"],
        };
        const utf8Oversized = yield* recoverHostInputProblems(
          bare,
          {},
          Effect.succeed(utf8OversizedSchema),
        );
        expect(utf8Oversized).toBe(bare);

        const fractionalMinLength = yield* recoverHostInputProblems(
          bare,
          { url: "" },
          Effect.succeed({
            type: "object",
            properties: { url: { type: "string", minLength: 1.5 } },
            required: ["url"],
          }),
        );
        expect(fractionalMinLength).toBe(bare);

        const patternClosure = yield* recoverHostInputProblems(
          bare,
          { "x-note": "ok" },
          Effect.succeed({
            type: "object",
            properties: { url: { type: "string" } },
            patternProperties: { "^x-": { type: "string" } },
            additionalProperties: false,
            required: ["url"],
          }),
        );
        expect(patternClosure.problems).toEqual(["input.url: Missing key. Expected string"]);

        const unsanitizedRefMalformed = yield* recoverHostInputProblems(
          bare,
          { url: "" },
          Effect.succeed({
            components: {
              schemas: {
                In: { type: "object", properties: { url: { type: "string", minLength: 1.5 } } },
              },
            },
            $ref: "#/components/schemas/In",
          }),
        );
        expect(unsanitizedRefMalformed).toBe(bare);

        const unsanitizedRefPattern = yield* recoverHostInputProblems(
          bare,
          { "x-note": "ok" },
          Effect.succeed({
            components: {
              schemas: {
                In: {
                  type: "object",
                  properties: { url: { type: "string" } },
                  patternProperties: { "^x-": { type: "string" } },
                  additionalProperties: false,
                  required: ["url"],
                },
              },
            },
            $ref: "#/components/schemas/In",
          }),
        );
        expect(unsanitizedRefPattern).toBe(bare);

        const dependentSchemasDef = {
          type: "object",
          properties: { a: { type: "number" } },
          dependentSchemas: {
            a: {
              properties: { b: { type: "number" } },
              required: ["b"],
            },
          },
          unevaluatedProperties: false,
        };
        const dependentMissing = yield* recoverHostInputProblems(
          bare,
          { a: 1 },
          Effect.succeed(dependentSchemasDef),
        );
        expect(dependentMissing.problems).toEqual(["input.b: Missing key. Expected number"]);

        const dependentSatisfied = yield* recoverHostInputProblems(
          bare,
          { a: 1, b: 2 },
          Effect.succeed(dependentSchemasDef),
        );
        expect(dependentSatisfied).toBe(bare);

        const crossNodePatternSchema = {
          type: "object",
          properties: { url: { type: "string" } },
          required: ["url"],
          allOf: [{ patternProperties: { "^x-": { type: "string" } } }],
          unevaluatedProperties: false,
        };
        const crossNodePatternClosure = yield* recoverHostInputProblems(
          bare,
          { "x-trace": "abc" },
          Effect.succeed(crossNodePatternSchema),
        );
        expect(crossNodePatternClosure.problems).toEqual([
          "input.url: Missing key. Expected string",
        ]);
        const crossNodePatternAllowed = yield* recoverHostInputProblems(
          bare,
          { url: "https://example.com", "x-trace": "abc" },
          Effect.succeed(crossNodePatternSchema),
        );
        expect(crossNodePatternAllowed).toBe(bare);

        const subschemaUnevaluatedOpenSchema = {
          type: "object",
          properties: { url: { type: "string" } },
          required: ["url"],
          allOf: [{ unevaluatedProperties: true }],
          unevaluatedProperties: false,
        };
        const subschemaUnevaluatedOpen = yield* recoverHostInputProblems(
          bare,
          { url: "https://example.com", extra: 1 },
          Effect.succeed(subschemaUnevaluatedOpenSchema),
        );
        expect(subschemaUnevaluatedOpen).toBe(bare);

        const escapedOversizedInput = yield* recoverHostInputProblems(
          bare,
          { x: "\n".repeat(32_768) },
          Effect.succeed({
            type: "object",
            properties: { url: { type: "string" } },
            required: ["url"],
          }),
        );
        expect(escapedOversizedInput).toBe(bare);
      }),
  ),
});
