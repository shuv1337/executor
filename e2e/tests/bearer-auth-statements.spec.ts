import { expect, layer } from "@effect/vitest";
import { Effect, Layer, Redacted, Schema } from "effect";
import { Actors } from "../support/actors.ts";
import { Api, body } from "../support/api.ts";
import { Browser } from "../support/browser.ts";
import { HostedLive, withHostedCase } from "../support/case.ts";
import { type DeliveredSpan, Evidence, Telemetry } from "../support/evidence.ts";
import { McpClient } from "../support/mcp-client.ts";
import { McpOAuth } from "../support/mcp-oauth.ts";
import { scenarios } from "../test-plan.ts";

const Token = Schema.Struct({ key: Schema.RedactedFromValue(Schema.String), id: Schema.String });

const KeyList = Schema.Struct({
  apiKeys: Schema.Array(
    Schema.Struct({ id: Schema.String, lastRequest: Schema.NullOr(Schema.String) }),
  ),
});

const authStatements = (spans: ReadonlyArray<DeliveredSpan>) => {
  const byId = new Map(spans.map((span) => [span.spanId, span]));
  const roots = new Map(
    spans
      .filter((span) => span.operationName === "auth.authenticate")
      .map((span) => [
        span.spanId,
        {
          organization: span.tags["executor.organization.id"],
          grantStatements: 0,
          bookkeepingStatements: 0,
        },
      ]),
  );
  for (const span of spans) {
    if (span.operationName !== "sql.execute") continue;
    // Ordinary nested work still counts against the grant. Only the named
    // bookkeeping subtree belongs to the separate last-use write budget.
    let bookkeeping = false;
    let parent = span.parentSpanId;
    const visited = new Set<string>();
    while (parent !== null && !visited.has(parent)) {
      visited.add(parent);
      const root = roots.get(parent);
      if (root !== undefined) {
        if (bookkeeping) root.bookkeepingStatements++;
        else root.grantStatements++;
        break;
      }
      const ancestor = byId.get(parent);
      if (ancestor?.operationName === "auth.api_key.bookkeeping") bookkeeping = true;
      parent = ancestor?.parentSpanId ?? null;
    }
  }
  return [...roots.values()];
};

layer(HostedLive, { excludeTestServices: true })("Bearer authentication", (it) => {
  it.effect(scenarios.bearerAuthStatements.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const api = yield* Api,
          actors = yield* Actors,
          browser = yield* Browser,
          evidence = yield* Evidence,
          telemetry = yield* Telemetry,
          oauth = yield* McpOAuth,
          mcp = yield* McpClient;
        const organization = actors.organization.id;

        const lastMcpRequest = evidence.requests.pipe(
          Effect.map((requests) => requests.filter((request) => request.path === "/mcp").at(-1)),
          Effect.flatMap((request) =>
            request === undefined
              ? Effect.die(new Error("MCP request evidence missing"))
              : Effect.succeed(request),
          ),
        );
        const expectOneGrant = (label: "pat-api" | "pat-mcp" | "oauth-mcp", traceId: string) =>
          Effect.gen(function* () {
            const spans = yield* telemetry.settled(traceId, (delivered) => {
              const complete = delivered.some(
                (span) =>
                  span.operationName.startsWith("http.server ") &&
                  span.tags["http.response.status_code"] === "200",
              );
              if (!complete) return false;
              const roots = authStatements(delivered);
              // The fresh PAT's background write can arrive after the response.
              // Wait for connected spans, then assert exact counts outside the wait.
              return (
                roots.length > 0 &&
                roots.every((root) => root.grantStatements > 0) &&
                (label !== "pat-api" || roots.some((root) => root.bookkeepingStatements > 0))
              );
            });
            const roots = authStatements(spans);
            yield* evidence.json(`${label}-auth-statements.json`, { traceId, roots });
            expect(
              roots.map((root) => root.grantStatements),
              `${label} reads each grant with one SQL statement`,
            ).toEqual(roots.map(() => 1));
            const writes = roots.map((root) => root.bookkeepingStatements);
            if (label === "pat-api") {
              const total = writes.reduce((sum, count) => sum + count, 0);
              expect(total, "Fresh PAT use is recorded once").toBe(1);
            } else if (label === "oauth-mcp") {
              expect(writes, "OAuth does no PAT bookkeeping").toEqual(roots.map(() => 0));
            } else {
              // A reused PAT records its last use only when due.
              for (const count of writes) expect(count).toBeLessThanOrEqual(1);
            }
            expect(
              roots.map((root) => root.organization),
              `${label} records the organization it authenticated for`,
            ).toEqual(roots.map(() => organization));
          });

        const created = yield* api.request(actors.owner, "POST", "/api/auth/api-key/create", {
          name: "Bearer statements",
        });
        expect(created.status).toBe(200);
        const key = yield* body(Token, created);
        yield* Effect.addFinalizer(() =>
          api
            .request(actors.owner, "POST", "/api/auth/api-key/delete", { keyId: key.id })
            .pipe(Effect.orDie),
        );

        yield* evidence.step(
          "The API reads the fresh PAT in one statement and records its use separately",
          Effect.gen(function* () {
            const anonymous = yield* api.session();
            const context = yield* api.request(anonymous, "GET", "/api/context", undefined, {
              authorization: `Bearer ${Redacted.value(key.key)}`,
              "x-executor-organization": organization,
            });
            expect(context.status).toBe(200);
            const request = (yield* evidence.requests).at(-1);
            if (request === undefined)
              return yield* Effect.die(new Error("Request evidence missing"));
            yield* expectOneGrant("pat-api", request.traceId);
            // Bookkeeping catches write failures. Verify persistence before MCP uses the key.
            const keys = yield* body(
              KeyList,
              yield* api.request(actors.owner, "GET", "/api/auth/api-key/list?offset=0"),
            );
            const recorded = keys.apiKeys.find((item) => item.id === key.id)?.lastRequest;
            expect(recorded, "The fresh PAT shows its first use").toBeTypeOf("string");
          }),
        );

        yield* evidence.step(
          "MCP reads the PAT grant in one statement",
          Effect.gen(function* () {
            const client = yield* mcp.connect(key.key, "pat", { organization });
            yield* client.use("List tools with the PAT", (client) => client.listTools());
            yield* expectOneGrant("pat-mcp", (yield* lastMcpRequest).traceId);
          }),
        );

        yield* browser.login(actors.owner);
        const grant = yield* evidence.step(
          "Authorize an MCP grant in the browser",
          oauth.authorize,
        );
        yield* evidence.step(
          "MCP reads the OAuth grant in one statement",
          Effect.gen(function* () {
            const client = yield* mcp.connect(
              Redacted.make(Redacted.value(grant.tokens).access_token),
              "oauth",
            );
            yield* client.use("List tools with the OAuth grant", (client) => client.listTools());
            yield* expectOneGrant("oauth-mcp", (yield* lastMcpRequest).traceId);
          }),
        );
      }).pipe(Effect.provide(Layer.mergeAll(McpOAuth.layer, McpClient.layer))),
    ),
  );
});
