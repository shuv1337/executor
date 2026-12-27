import { expect } from "@effect/vitest";
import { tests } from "@executor-js/lab";
import { HostInputInvalid } from "apps/contracts";
import { Effect } from "effect";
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

tests(declarations, {
  "recovers-paths-from-advertised-schema": () =>
    Effect.gen(function* () {
      const bare = new HostInputInvalid();
      const recovered = yield* recoverHostInputProblems(
        bare,
        { url: "https://secret-site.example/doc", formats: ["markdown", "links"] },
        Effect.succeed(firecrawlScrapeSchema),
      );
      expect(recovered.problems).toEqual(["input.objective: Missing key. Expected string"]);
      expect(JSON.stringify(recovered.problems)).not.toContain("secret-site.example");

      const emptyProblems = new HostInputInvalid({ problems: [] });
      const recoveredNested = yield* recoverHostInputProblems(
        emptyProblems,
        { url: "https://example.com", objective: "Extract", formats: [{ type: "json" }] },
        Effect.succeed(firecrawlScrapeSchema),
      );
      expect(recoveredNested.problems).toContain(
        "input.formats[0].prompt: Missing key. Expected string",
      );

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
        { url: "https://example.com" },
        Effect.fail("lookup unavailable") as unknown as Effect.Effect<unknown>,
      );
      expect(lookupFailed).toBe(bare);

      const validAgainstSchema = yield* recoverHostInputProblems(
        bare,
        { url: "https://example.com", objective: "Read page" },
        Effect.succeed(firecrawlScrapeSchema),
      );
      expect(validAgainstSchema).toBe(bare);
    }),
});
