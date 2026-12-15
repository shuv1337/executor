import { expect } from "@effect/vitest";
import { hostedTestHostWithApps, tests } from "@executor-js/lab";
import { HostedApi } from "@executor-js/hosted-server/contracts";
import { Effect } from "effect";
import { HttpClientRequest } from "effect/http";
import declarations from "./rest-connection.verifies.ts";

const source = `import { defineApp, mutation, object, query, router, string, workflow } from "apps";
const first = async (ctx, { value }) => ctx.cache.get({
  key: "first", schema: string(), freshFor: "1 hour", load: async () => value,
});
const input = object({ value: string() });
const read = query({ input }, first);
const write = mutation({ input }, first);
const sample = workflow({ input: object({}) }, async () => "done");
export default defineApp({}, { tools: router({ read, write }), workflows: { sample } });`;

const fixture = Effect.gen(function* () {
  const host = yield* hostedTestHostWithApps;
  const api = yield* host.api(HostedApi);
  const http = yield* host.http();
  const organization = host.organization.id;
  const release = yield* api.framework.release({ params: { organization } });
  const files = [
    { path: "index.ts", content: source },
    { path: "package.json", content: JSON.stringify({ dependencies: { apps: release.version } }) },
  ] as const;
  const app = yield* api.appManagement.create({
    params: { organization },
    payload: { name: "Connection scope", files },
  });
  const params = { organization, app: app.id };
  yield* api.appManagement.deploy({ params, payload: { files } });
  const root = `/api/organizations/${organization}`;
  const post = (path: string, payload: unknown, connection?: string) =>
    http.execute(
      HttpClientRequest.post(root + path, {
        headers: connection === undefined ? {} : { "x-executor-caller-connection": connection },
      }).pipe(HttpClientRequest.bodyJsonUnsafe(payload)),
    );
  const connect = (name: string) => {
    const id = `${app.id}-${name}`;
    return post("/mcp-connections", {
      id,
      name,
      apps: [{ app: app.id, runsAs: [{ kind: "app" }], tools: { kind: "all" } }],
    }).pipe(
      Effect.tap((response) => Effect.sync(() => expect(response.status).toBe(200))),
      Effect.as(id),
    );
  };
  const first = yield* connect("first");
  return { http, root, connect, first, post, path: `/apps/${app.id}` };
});

tests(declarations, {
  data: () =>
    Effect.gen(function* () {
      const { connect, first, post, path } = yield* fixture;
      const second = yield* connect("second");
      const probe = (connection: string, kind: "query" | "mutate", value: string) =>
        Effect.gen(function* () {
          const response = yield* post(
            `${path}/data/${kind}`,
            {
              name: kind === "query" ? "read" : "write",
              input: { value },
            },
            connection,
          );
          expect(response.status).toBe(200);
          return yield* response.json;
        });
      expect(yield* probe(first, "query", "one")).toBe("one");
      expect(yield* probe(second, "mutate", "two")).toBe("two");
      expect(yield* probe(first, "mutate", "three")).toBe("one");
      expect(yield* probe(second, "query", "four")).toBe("two");
    }),
  workflow: () =>
    Effect.gen(function* () {
      const { http, root, first, post, path } = yield* fixture;
      const key = "scoped-launch";
      const response = yield* post(
        `${path}/workflow-runs`,
        { workflow: "sample", input: {}, key },
        first,
      );
      expect(yield* response.json).toMatchObject({
        _tag: "WorkflowFailure",
        reason: "unavailable",
        retryable: false,
      });
      const runs = yield* http.get(`${root}${path}/workflow-runs?key=${key}`);
      expect(runs.status).toBe(200);
      expect(yield* runs.json).toMatchObject({ items: [] });
    }),
});
