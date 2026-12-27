import { expect } from "@effect/vitest";
import { localHost, startMcpCatalogServer, tests, type McpCatalogTool } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import declarations from "./mcp-input-problems.verifies.ts";

const scrapeTools: ReadonlyArray<McpCatalogTool> = [
  {
    name: "firecrawl_scrape",
    description: "Scrape one URL and return structured content.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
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
                properties: {
                  type: { const: "json" },
                  prompt: { type: "string" },
                },
                required: ["type", "prompt"],
              },
            ],
          },
        },
        tags: {
          type: "array",
          contains: { const: "primary" },
        },
        parseOptions: {
          type: "object",
          properties: { rules: { type: "object" } },
          required: ["rules"],
        },
        objective: { type: "string", minLength: 1, maxLength: 1000 },
      },
      required: ["url", "objective"],
      dependentRequired: { parseOptions: ["formats"] },
      unevaluatedProperties: false,
    },
  },
  {
    name: "draft07_scrape",
    description: "Scrape one URL using a draft-07 schema with dependencies.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      $schema: "https://json-schema.org/draft-07/schema#",
      type: "object",
      properties: {
        mode: { type: "string" },
        target: { type: "string" },
      },
      dependencies: { mode: ["target"] },
    },
  },
  {
    name: "composed_closed_scrape",
    description: "Scrape one URL using allOf with unevaluatedProperties: false.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      allOf: [
        {
          properties: { url: { type: "string" } },
          required: ["url"],
        },
      ],
      unevaluatedProperties: false,
    },
  },
];

const InputInvalidResponse = Schema.fromJsonString(
  Schema.Struct({
    _tag: Schema.Literal("InputInvalid"),
    problems: Schema.Array(Schema.String),
  }),
);

const setup = Effect.gen(function* () {
  const upstream = yield* startMcpCatalogServer(scrapeTools);
  const host = yield* localHost;
  const client = yield* host.http();
  const send = (request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(
      Effect.flatMap((response) =>
        Effect.map(response.text, (text) => ({ status: response.status, text })),
      ),
      Effect.scoped,
    );
  const post = (path: string, body: unknown) =>
    HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post(path), body);
  const release = yield* send(HttpClientRequest.get("/api/framework/release"));
  const { version } = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
  )(release.text);
  const appSource = `import { defineApp } from "apps";
import { mcpRouter } from "apps/mcp";
export default defineApp({}, async ({ cache, signal }) => ({
  tools: await mcpRouter({ url: ${JSON.stringify(upstream.url)}, cache, ...(signal === undefined ? {} : { signal }) }),
}));`;
  const deployed = yield* send(
    post("/v1/apps/deploy", {
      owner: "local",
      name: "Firecrawl MCP",
      files: [
        { path: "index.ts", content: appSource },
        {
          path: "package.json",
          content: JSON.stringify({ type: "module", dependencies: { apps: version } }),
        },
      ],
    }),
  );
  expect(deployed.status, deployed.text).toBe(200);
  const { app } = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Struct({ app: Schema.Struct({ id: Schema.String }) })),
  )(deployed.text);
  const call = (tool: string, input: unknown) =>
    send(post("/v1/tools/call", { app: app.id, tool, input }));
  return { call, upstream };
});

tests(declarations, {
  "valid-and-missing-required": () =>
    Effect.gen(function* () {
      const { call, upstream } = yield* setup;
      const missing = yield* call("firecrawl_scrape", {
        url: "https://secret-missing.example/page",
        formats: ["markdown", "links"],
      });
      expect(missing.status, missing.text).toBe(422);
      const parsed = yield* Schema.decodeUnknownEffect(InputInvalidResponse)(missing.text);
      expect(parsed.problems).toEqual(["input.objective: Missing key. Expected string"]);
      expect(missing.text).not.toContain("secret-missing.example");
      expect(upstream.calls()).toEqual([]);

      const ok = yield* call("firecrawl_scrape", {
        url: "https://example.com/public",
        formats: ["markdown", "links"],
        objective: "Read the article",
      });
      expect(ok.status, ok.text).toBe(200);
      expect(upstream.calls()).toEqual([
        {
          name: "firecrawl_scrape",
          arguments: {
            url: "https://example.com/public",
            formats: ["markdown", "links"],
            objective: "Read the article",
          },
        },
      ]);
    }),
  "contains-dependent-and-closed-paths": () =>
    Effect.gen(function* () {
      const { call, upstream } = yield* setup;
      const invalid = yield* call("firecrawl_scrape", {
        url: "https://secret-url.example/private",
        objective: "secret-objective-value",
        tags: ["secret-tag-value"],
        parseOptions: { rules: {} },
      });
      expect(invalid.status, invalid.text).toBe(422);
      const parsed = yield* Schema.decodeUnknownEffect(InputInvalidResponse)(invalid.text);
      expect(parsed.problems).toEqual([
        "input.formats: Missing key. Expected array",
        "input.tags: Expected an array containing at least one matching item",
      ]);
      expect(invalid.text).not.toContain("secret-url.example");
      expect(invalid.text).not.toContain("secret-objective-value");
      expect(invalid.text).not.toContain("secret-tag-value");

      const closed = yield* call("firecrawl_scrape", {
        url: "https://example.com/public",
        objective: "Read page",
        extraKey: "secret-extra-value",
      });
      expect(closed.status, closed.text).toBe(422);
      const parsedClosed = yield* Schema.decodeUnknownEffect(InputInvalidResponse)(closed.text);
      expect(parsedClosed.problems).toEqual([
        'input: Unexpected key "extraKey". Expected object {url, formats?, tags?, parseOptions?, objective}',
      ]);
      expect(closed.text).not.toContain("secret-extra-value");

      const composedClosed = yield* call("composed_closed_scrape", {
        url: "https://example.com/public",
        extraKey: "secret-composed-extra",
      });
      expect(composedClosed.status, composedClosed.text).toBe(422);
      const parsedComposed = yield* Schema.decodeUnknownEffect(InputInvalidResponse)(
        composedClosed.text,
      );
      expect(parsedComposed.problems).toEqual([
        'input: Unexpected key "extraKey". Expected object {url}',
      ]);
      expect(composedClosed.text).not.toContain("secret-composed-extra");

      const unionMissing = yield* call("firecrawl_scrape", {
        url: "https://example.com/public",
        objective: "Extract JSON",
        formats: [{ type: "json" }],
      });
      expect(unionMissing.status, unionMissing.text).toBe(422);
      const parsedUnion = yield* Schema.decodeUnknownEffect(InputInvalidResponse)(
        unionMissing.text,
      );
      expect(parsedUnion.problems).toContain(
        "input.formats[0].prompt: Missing key. Expected string",
      );
      expect(upstream.calls()).toEqual([]);
    }),
  "draft07-dependencies-path": () =>
    Effect.gen(function* () {
      const { call, upstream } = yield* setup;
      const invalid = yield* call("draft07_scrape", { mode: "secret-mode-value" });
      expect(invalid.status, invalid.text).toBe(422);
      const parsed = yield* Schema.decodeUnknownEffect(InputInvalidResponse)(invalid.text);
      expect(parsed.problems).toEqual(["input.target: Missing key. Expected string"]);
      expect(invalid.text).not.toContain("secret-mode-value");
      expect(upstream.calls()).toEqual([]);
    }),
});
