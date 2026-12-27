import { expect } from "@effect/vitest";
import { catalogBackend, inProcessMcp, tests } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import declarations from "./unknown-tool.verifies.ts";

const apps = [
  { slug: "gmail", tools: ["sendMessage", "listMessages", "getThread", "createDraft"] },
  { slug: "git-hub", tools: ["listIssues", "createIssue"] },
  { slug: "slack", tools: ["postMessage"] },
];

const Execution = Schema.Struct({
  execution: Schema.Struct({
    ok: Schema.Boolean,
    value: Schema.optional(Schema.Unknown),
    error: Schema.optional(
      Schema.Struct({
        kind: Schema.String,
        message: Schema.String,
        suggestions: Schema.optional(Schema.Array(Schema.String)),
      }),
    ),
    toolCalls: Schema.Array(Schema.Struct({ name: Schema.String, outcome: Schema.String })),
  }),
});
const Searched = Schema.Struct({
  items: Schema.Array(Schema.Struct({ path: Schema.String })),
  notice: Schema.optional(Schema.String),
});

const connect = Effect.flatMap(catalogBackend(apps), (backend) => inProcessMcp({ backend }));
type Client = Effect.Success<typeof connect>;

const execute = (client: Client, code: string) =>
  client.call("execute", { code }).pipe(
    Effect.flatMap((reply) => Schema.decodeUnknownEffect(Execution)(reply.structuredContent)),
    Effect.map(({ execution }) => execution),
  );

const loaded = (slug: string) =>
  `This execute loaded '${slug}' from version dpl_catalog when it first reached the app. If the app was deployed after that, call its new tools in a new execute. If the tool was added to the service behind the app, Executor is checking the app for new tools now; they appear within a few minutes, so call it again in a new execute. Otherwise use search to find the app's tools.`;
const listing = (slug: string) =>
  `tools.search({ namespace: ${JSON.stringify(slug)} }) lists every tool of '${slug}' with its input type, and tools.search.describe({ paths: [...] }) returns a tool's whole description and output type.`;
const absent = (slug: string) =>
  `No app '${slug}' existed when this execute started. If it was created or deployed during this execute, call it in a new execute. Otherwise use search to find available tools.`;
const everyApp = `Object.keys(tools) lists every app this execute can call, and tools.search({ query: "<words>" }) finds tools across them.`;
const unavailable = (slug: string) =>
  `No app '${slug}' is available to you. Executor keeps no record of removed apps, so it cannot tell whether this app was removed, renamed or is no longer shared with you. Search without a namespace to find the apps you can use; if you need this one back, ask whoever manages your organization's apps whether it still exists and is shared with you.`;

tests(declarations, {
  "closest-tools": () =>
    Effect.gen(function* () {
      const client = yield* connect;
      for (const { call, message, slug, closest } of [
        {
          call: `tools.gmail.sendMesage({})`,
          message: "Unknown tool 'gmail.sendMesage'.",
          slug: "gmail",
          closest: ["tools.gmail.sendMessage", "tools.gmail.listMessages", "tools.gmail.getThread"],
        },
        {
          call: `tools["git-hub"].listIssue({})`,
          message: "Unknown tool 'git-hub.listIssue'.",
          slug: "git-hub",
          closest: [`tools["git-hub"].listIssues`, `tools["git-hub"].createIssue`],
        },
      ]) {
        const failed = yield* execute(client, `return await ${call};`);
        expect(failed).toEqual({
          ok: false,
          error: {
            kind: "UnknownTool",
            message,
            suggestions: [
              `${loaded(slug)} Closest tools in '${slug}': ${closest.join(", ")}. ${listing(slug)}`,
            ],
          },
          toolCalls: [],
        });
        const followed = yield* execute(
          client,
          `return {
            called: await ${closest[0]}({}),
            listed: (await tools.search({ namespace: ${JSON.stringify(slug)} })).items.map((item) => item.path),
          };`,
        );
        const tools = apps.find((app) => app.slug === slug)?.tools ?? [];
        expect(followed.error).toBeUndefined();
        expect(followed.value).toEqual({
          called: tools.find((tool) => closest[0]?.endsWith(`.${tool}`)),
          listed: expect.arrayContaining(closest),
        });
        expect(followed.value).toMatchObject({ listed: { length: tools.length } });
      }
    }),
  "closest-apps": () =>
    Effect.gen(function* () {
      const client = yield* connect;
      for (const { call, message, slug, closest } of [
        {
          call: `tools.gmial.sendMessage({})`,
          message: "Unknown tool 'gmial.sendMessage'.",
          slug: "gmial",
          closest: ["tools.gmail"],
        },
        {
          call: `tools.github.listIssues({})`,
          message: "Unknown tool 'github.listIssues'.",
          slug: "github",
          closest: [`tools["git-hub"]`],
        },
        {
          call: `Object.keys(tools.slak)`,
          message: "Unknown tool namespace 'slak'.",
          slug: "slak",
          closest: ["tools.slack"],
        },
        {
          call: `tools.calendar.events.list({})`,
          message: "Unknown tool 'calendar.events.list'.",
          slug: "calendar",
          closest: [],
        },
      ]) {
        const failed = yield* execute(client, `return await ${call};`);
        expect(failed).toEqual({
          ok: false,
          error: {
            kind: "UnknownTool",
            message,
            suggestions: [
              closest.length === 0
                ? `${absent(slug)} ${everyApp}`
                : `${absent(slug)} Closest app names: ${closest.join(", ")}. ${everyApp}`,
            ],
          },
          toolCalls: [],
        });
        const reached = yield* execute(
          client,
          `return { apps: Object.keys(tools), keys: [${closest.map((app) => `Object.keys(${app}).length`).join(", ")}] };`,
        );
        expect(reached.error).toBeUndefined();
        expect(reached.value).toEqual({
          apps: expect.arrayContaining(apps.map((app) => app.slug)),
          keys: closest.map(
            (app) => apps.find(({ slug }) => app.includes(slug))?.tools.length ?? -1,
          ),
        });
      }
    }),
  "search-notice-closest-apps": () =>
    Effect.gen(function* () {
      const client = yield* connect;
      const decode = Schema.decodeUnknownEffect(Searched);
      for (const { namespace, closest } of [
        { namespace: "gmial", closest: ["gmail"] },
        { namespace: "github", closest: ["git-hub"] },
        { namespace: "calendar", closest: [] },
      ]) {
        const notice =
          closest.length === 0
            ? unavailable(namespace)
            : `${unavailable(namespace)} Closest app names: ${closest.join(", ")}.`;
        const direct = yield* decode(
          (yield* client.call("search", { namespace })).structuredContent,
        );
        expect(direct).toEqual({ items: [], notice });
        const inProgram = yield* execute(
          client,
          `return await tools.search({ namespace: ${JSON.stringify(namespace)} });`,
        );
        expect(yield* decode(inProgram.value)).toEqual({ items: [], notice });
      }
      const known = yield* decode(
        (yield* client.call("search", { namespace: "gmail" })).structuredContent,
      );
      expect(known.notice).toBeUndefined();
      expect(known.items).toHaveLength(4);
    }),
});
