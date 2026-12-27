import { expect } from "@effect/vitest";
import { catalogBackend, inProcessMcp, tests } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import declarations from "./unknown-tool.verifies.ts";

const apps = [
  { slug: "gmail", tools: ["sendMessage", "listMessages", "getThread", "createDraft"] },
  { slug: "git-hub", tools: ["listIssues", "createIssue"] },
  { slug: "slack", tools: ["postMessage"] },
  { slug: "x", tools: ["run"] },
  {
    slug: "notion",
    tools: [
      "getPage",
      "listPages",
      "createPage",
      "updatePage",
      "deletePage",
      "getBlock",
      "listBlocks",
      "appendBlock",
      "getUser",
      "listUsers",
      "getDatabase",
      "queryDatabase",
    ],
  },
];
const mostCompared = 500;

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

const connectTo = (served: Parameters<typeof catalogBackend>[0]) =>
  Effect.flatMap(catalogBackend(served), (backend) => inProcessMcp({ backend }));
const connect = connectTo(apps);
type Client = Effect.Success<typeof connect>;

const execute = (client: Client, code: string) =>
  client.call("execute", { code }).pipe(
    Effect.flatMap((reply) => Schema.decodeUnknownEffect(Execution)(reply.structuredContent)),
    Effect.map(({ execution }) => execution),
  );

const loaded = (slug: string) =>
  `This execute loaded '${slug}' from version dpl_catalog when it first reached the app. If the app was deployed after that, call its new tools in a new execute. If the tool was added to the service behind the app, Executor is checking the app for new tools now; they appear within a few minutes, so call it again in a new execute. Otherwise use search to find the app's tools.`;
const listing = (slug: string) =>
  `tools.search({ namespace: ${JSON.stringify(slug)} }) lists the tools of '${slug}' with their input types a page at a time: call tools.search(next) with each result's next until next is null. tools.search.describe({ paths: [...] }) returns a tool's whole description and output type.`;
const paged = (slug: string) => `
  const pages = [];
  for (let page = await tools.search({ namespace: ${JSON.stringify(slug)} }); ; page = await tools.search(page.next)) {
    pages.push(page.items.map((item) => item.path));
    if (page.next === null) break;
  }`;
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
        {
          call: `tools.notion.getPge({})`,
          message: "Unknown tool 'notion.getPge'.",
          slug: "notion",
          closest: ["tools.notion.getPage", "tools.notion.getUser", "tools.notion.listPages"],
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
          `${paged(slug)}
          return { called: await ${closest[0]}({}), sizes: pages.map((page) => page.length), listed: pages.flat() };`,
        );
        const tools = apps.find((app) => app.slug === slug)?.tools ?? [];
        expect(followed.error).toBeUndefined();
        expect(followed.value).toEqual({
          called: tools.find((tool) => closest[0]?.endsWith(`.${tool}`)),
          sizes: tools.length > 10 ? [10, tools.length - 10] : [tools.length],
          listed: expect.arrayContaining(closest),
        });
      }
      const tooLong = yield* execute(client, `return await tools.gmail.${"x".repeat(300)}({});`);
      expect(tooLong.error?.suggestions).toEqual([`${loaded("gmail")} ${listing("gmail")}`]);
      const wide = yield* connectTo([{ slug: "wide", tools: ["getItem", "g".repeat(300)] }]);
      const narrow = yield* execute(wide, `return await tools.wide.getItm({});`);
      expect(narrow.error?.suggestions).toEqual([
        `${loaded("wide")} Closest tools in 'wide': tools.wide.getItem. ${listing("wide")}`,
      ]);

      const large = yield* connectTo([
        { slug: "few", tools: mostCompared },
        { slug: "many", tools: mostCompared + 1 },
      ]);
      const few = yield* execute(large, `return await tools.few.op_00({});`);
      expect(few.error?.suggestions).toEqual([
        `${loaded("few")} Closest tools in 'few': tools.few.op_000, tools.few.op_001, tools.few.op_002. ${listing("few")}`,
      ]);
      const many = yield* execute(large, `return await tools.many.op_00({});`);
      expect(many.error).toEqual({
        kind: "UnknownTool",
        message: "Unknown tool 'many.op_00'.",
        suggestions: [`${loaded("many")} ${listing("many")}`],
      });
      const listed = yield* execute(
        large,
        `${paged("many")}
        return pages.flat().length;`,
      );
      expect(listed.error).toBeUndefined();
      expect(listed.value).toBe(mostCompared + 1);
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
        {
          call: `tools["---"].run({})`,
          message: "Unknown tool '---.run'.",
          slug: "---",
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
      const crowded = yield* connectTo([
        { slug: "gmail", tools: ["sendMessage"] },
        ...Array.from({ length: mostCompared }, (_, index) => ({
          slug: `app-${String(index).padStart(3, "0")}`,
          tools: 1,
        })),
      ]);
      const unmatched = yield* execute(crowded, `return await tools.gmial.sendMessage({});`);
      expect(unmatched.error?.suggestions).toEqual([`${absent("gmial")} ${everyApp}`]);
    }),
  "search-notice-closest-apps": () =>
    Effect.gen(function* () {
      const client = yield* connect;
      const decode = Schema.decodeUnknownEffect(Searched);
      for (const { namespace, notice } of [
        { namespace: "gmial", notice: `${unavailable("gmial")} Closest app names: gmail.` },
        { namespace: "github", notice: `${unavailable("github")} Closest app names: git-hub.` },
        { namespace: "calendar", notice: unavailable("calendar") },
        {
          namespace: "Gmail",
          notice: "No app 'Gmail' is available to you. Closest app names: gmail.",
        },
        {
          namespace: "git_hub",
          notice: "No app 'git_hub' is available to you. Closest app names: git-hub.",
        },
        { namespace: "Calendar", notice: undefined },
        { namespace: "---", notice: undefined },
      ]) {
        const found = notice === undefined ? { items: [] } : { items: [], notice };
        const direct = yield* decode(
          (yield* client.call("search", { namespace })).structuredContent,
        );
        expect(direct).toEqual(found);
        const inProgram = yield* execute(
          client,
          `return await tools.search({ namespace: ${JSON.stringify(namespace)} });`,
        );
        expect(yield* decode(inProgram.value)).toEqual(found);
      }
      const known = yield* decode(
        (yield* client.call("search", { namespace: "gmail" })).structuredContent,
      );
      expect(known.notice).toBeUndefined();
      expect(known.items).toHaveLength(4);
    }),
});
