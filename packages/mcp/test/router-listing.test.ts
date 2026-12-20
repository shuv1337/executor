import { expect } from "@effect/vitest";
import { catalogBackend, inProcessMcp, property, tests } from "@executor-js/lab";
import { Effect, Predicate, Schema } from "effect";
import declarations from "./router-listing.verifies.ts";

type Message = Readonly<Record<string, unknown>>;
type Client = Effect.Success<ReturnType<typeof inProcessMcp>>;

const record = (value: unknown): Message => (Predicate.isReadonlyObject(value) ? value : {});
const list = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);
const opsOf = (count: number) =>
  Array.from({ length: count }, (_, index) => `op_${String(index).padStart(3, "0")}`);

const connect = (apps: ReadonlyArray<{ readonly slug: string; readonly tools: number }>) =>
  Effect.flatMap(catalogBackend(apps), (backend) =>
    inProcessMcp({ backend, toolMode: Effect.succeed("per-app") }),
  );

const page = (client: Client, tool: string) => (input: Message) =>
  Effect.map(client.call(tool, input), (result) => record(result.structuredContent));

interface Followed {
  readonly paths: ReadonlyArray<string>;
  readonly pages: ReadonlyArray<Message>;
}

const follow = (
  read: (input: Message) => Effect.Effect<Message, unknown>,
  input: Message,
  collected: Followed = { paths: [], pages: [] },
): Effect.Effect<Followed, unknown> =>
  Effect.flatMap(read(input), (listed) => {
    const items = list(listed["items"]);
    const next = listed["next"];
    expect(next === null || Predicate.isReadonlyObject(next)).toBe(true);
    const done = {
      paths: [...collected.paths, ...items.map((item) => String(record(item)["path"]))],
      pages: [...collected.pages, listed],
    };
    if (!Predicate.isReadonlyObject(next)) return Effect.succeed(done);
    expect(items.length).toBeGreaterThan(0);
    expect(done.pages.length).toBeLessThan(200);
    return follow(read, next, done);
  });

const pathsIn = (slug: string, count: number) => opsOf(count).map((op) => `tools.${slug}.${op}`);

tests(declarations, {
  "router-pages": property(
    {
      tools: Schema.Int.check(Schema.isBetween({ minimum: 11, maximum: 130 })),
      limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
    },
    ({ tools, limit }) =>
      Effect.gen(function* () {
        const client = yield* connect([
          { slug: "pm", tools },
          { slug: "other", tools: 12 },
        ]);
        const listed = yield* client.listTools;
        const router = listed.tools.find((tool) => tool["name"] === "pm");
        const properties = record(record(router?.["inputSchema"])["properties"]);
        expect(record(properties["offset"])["type"]).toBe("integer");
        expect(record(properties["limit"])["type"]).toBe("integer");
        const read = page(client, "pm");
        const first = yield* read({});
        expect(list(first["items"])).toHaveLength(Math.min(tools, 100));
        expect(first["next"]).toEqual(tools > 100 ? { offset: 100 } : null);
        const whole = yield* follow(read, {});
        expect(whole.paths.toSorted()).toEqual(pathsIn("pm", tools));
        const limited = yield* follow(read, { limit });
        expect(limited.paths.toSorted()).toEqual(pathsIn("pm", tools));
        for (const listedPage of limited.pages) {
          expect(list(listedPage["items"]).length).toBeLessThanOrEqual(limit);
          const next = listedPage["next"];
          if (next !== null)
            expect(Object.keys(record(next)).toSorted()).toEqual(["limit", "offset"]);
          if (next !== null) expect(record(next)["limit"]).toBe(limit);
        }
        for (const refused of [
          { offset: -1 },
          { limit: 0 },
          { offset: 1.5 },
          { offset: "3" },
          { offset: null },
          { limit: null },
        ])
          expect((yield* client.call("pm", refused)).isError).toBe(true);
      }),
    { runs: 15 },
  ),
  "namespace-search-pages": property(
    { tools: Schema.Int.check(Schema.isBetween({ minimum: 11, maximum: 60 })) },
    ({ tools }) =>
      Effect.gen(function* () {
        const client = yield* connect([
          { slug: "pm", tools },
          { slug: "other", tools: 12 },
        ]);
        const searched = yield* follow(page(client, "search"), { namespace: "pm" });
        expect(searched.paths.toSorted()).toEqual(pathsIn("pm", tools));
        const program = `
          const pages = async (read, request, merge, paths = []) => {
            const page = await read(request);
            paths.push(...page.items.map((item) => item.path));
            return page.next === null ? paths : pages(read, merge(request, page.next), merge, paths);
          };
          return {
            tools: await pages((request) => tools.search(request), { namespace: "pm" }, (_, next) => next),
            global: await pages((request) => search(request), { namespace: "pm" }, (request, next) => ({ ...request, ...next })),
          };
        `;
        const ran = record((yield* client.call("execute", { code: program })).structuredContent);
        const execution = record(ran["execution"]);
        expect(execution["ok"]).toBe(true);
        const value = record(execution["value"]);
        expect(list(value["tools"]).toSorted()).toEqual(pathsIn("pm", tools));
        expect(list(value["global"]).toSorted()).toEqual(pathsIn("pm", tools));
      }),
    { runs: 10 },
  ),
  "tools-app-namespace": () =>
    Effect.gen(function* () {
      const client = yield* connect([
        { slug: "tools", tools: 3 },
        { slug: "pm", tools: 5 },
      ]);
      const own = pathsIn("tools", 3);
      const router = page(client, "tools");
      expect((yield* follow(router, {})).paths.toSorted()).toEqual(own);
      expect((yield* follow(router, { limit: 1 })).paths.toSorted()).toEqual(own);
      const search = page(client, "search");
      expect((yield* follow(search, { namespace: "tools" })).paths.toSorted()).toEqual(own);
      expect((yield* follow(search, { namespace: "tools.tools" })).paths.toSorted()).toEqual(own);
      expect((yield* follow(search, { namespace: "tools.pm" })).paths.toSorted()).toEqual(
        pathsIn("pm", 5),
      );
    }),
});
