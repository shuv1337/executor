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
      }),
  ),
});
