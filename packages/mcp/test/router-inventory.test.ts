import { expect } from "@effect/vitest";
import { inProcessMcp, routerBackend, tests } from "@executor-js/lab";
import { Effect, Schema } from "effect";
import declarations from "./router-inventory.verifies.ts";

class Unavailable extends Schema.TaggedError<Unavailable>()("Unavailable", {}) {}
const unavailable = () => Effect.fail(new Unavailable());
type Backend = Effect.Success<ReturnType<typeof routerBackend>>;
const toolMode = Effect.succeed("optimized" as const);

tests(declarations, {
  "shared-reads": () =>
    Effect.gen(function* () {
      let label = "First account";
      const base = yield* routerBackend(
        [
          "zeta",
          "alpha",
          "beta",
          "call",
          "chat",
          "drive",
          "mail",
          "notes",
          "offline",
          "unlinked",
          "duplicate",
          "duplicate",
          "executor",
        ],
        () => label,
      );
      const counts = () => ({
        inventories: 0,
        accounts: 0,
        searchable: 0,
        searches: 0,
        starts: 0,
        checks: 0,
      });
      let work = counts();
      const read = Effect.suspend(() => {
        work.inventories++;
        return base.listApps({ toolsOnly: true });
      });
      const inventory = (apps: typeof read): Pick<Backend, "listApps" | "listAccounts"> => ({
        listApps: (input) => (input?.toolsOnly ? apps : Effect.succeed([])),
        listAccounts: (input) =>
          Effect.gen(function* () {
            work.accounts++;
            const app = (yield* apps).find((item) => item.id === input.app);
            if (app === undefined || app.slug === "offline") return yield* new Unavailable();
            if (app.slug === "unlinked")
              return { main: { cardinality: "one" as const, accounts: [] } };
            return yield* base.listAccounts(input);
          }),
      });
      const live: Backend = {
        ...base,
        ...inventory(read),
        searchableTools: (input, options) => {
          work.searchable++;
          expect(options).toEqual({ refreshStale: false });
          expect(input.accounts?.user?.["main"]).toHaveLength(1);
          return base.searchableTools(input, options);
        },
        searchTools: (input) => {
          work.searches++;
          return base.searchTools(input);
        },
      };
      const paired: Backend = {
        ...live,
        startDiscovery: () =>
          Effect.gen(function* () {
            work.starts++;
            const apps = yield* Effect.cached(read);
            return { authority: "current", discovery: { ...base, ...inventory(apps) } };
          }),
        discoveryAuthority: () =>
          Effect.sync(() => {
            work.checks++;
            return "current";
          }),
      };
      const original = yield* inProcessMcp({ backend: live, toolMode });
      const shared = yield* inProcessMcp({ backend: paired, toolMode });
      const cli = yield* inProcessMcp({
        backend: paired,
        toolMode: Effect.succeed("per-app"),
        clientName: "Executor CLI",
      });
      const optimizedCli = yield* inProcessMcp({
        backend: paired,
        toolMode,
        clientName: "Executor CLI",
      });
      expect(work.starts).toBe(0);
      const list = (client: typeof original) =>
        Effect.gen(function* () {
          work = counts();
          return yield* client.listTools;
        });
      const expected = yield* list(original);
      expect(work).toEqual({
        inventories: 11,
        accounts: 10,
        searchable: 8,
        searches: 8,
        starts: 0,
        checks: 0,
      });
      const actual = yield* list(shared);
      expect(actual).toEqual(expected);
      const once = {
        inventories: 1,
        accounts: 10,
        searchable: 8,
        searches: 8,
        starts: 1,
        checks: 1,
      };
      expect(work).toEqual(once);
      expect(actual.tools.slice(0, 10).map((tool) => tool["name"])).toEqual([
        "alpha",
        "beta",
        "call_app",
        "chat",
        "drive",
        "mail",
        "notes",
        "offline",
        "unlinked",
        "zeta",
      ]);
      expect(actual.tools[0]).toMatchObject({
        description: expect.stringContaining("First account): read(query?)"),
        inputSchema: { properties: { operation: { enum: ["read"] } } },
      });
      expect(actual.tools[7]?.["description"]).toContain("operations listed on demand");
      expect(actual.tools[8]?.["description"]).toContain("link an account");
      expect(yield* list(cli)).toEqual(expected);
      expect(work).toEqual(once);
      const legacy = yield* list(optimizedCli);
      expect(legacy.tools.map((tool) => tool["name"])).toEqual([
        "skills",
        "search",
        "describe",
        "call",
        "execute",
        "resume",
      ]);
      expect(work.starts).toBe(0);
      expect(work.checks).toBe(0);
      label = "Changed account";
      const next = yield* list(shared);
      expect(work).toEqual(once);
      expect(next.tools[0]?.["description"]).toContain(label);
      expect(next).toEqual(yield* list(original));
      const unpaired = yield* inProcessMcp({
        backend: { ...live, startDiscovery: unavailable },
        toolMode,
      });
      expect(yield* list(unpaired)).toEqual(next);
      expect(work.inventories).toBe(11);
    }),
  "live-check": () =>
    Effect.gen(function* () {
      const base = yield* routerBackend(["accounts"], () => "First account");
      const generic = yield* inProcessMcp({ backend: base });
      const plain = yield* generic.listTools;
      for (const failure of ["start", "revoked", "edited", "missing"] as const) {
        const events: string[] = [];
        const client = yield* inProcessMcp({
          clientName: "Executor CLI",
          toolMode: Effect.succeed("per-app"),
          backend: {
            ...base,
            startDiscovery: () => {
              events.push("start");
              return failure === "start"
                ? unavailable()
                : Effect.succeed({ authority: "initial", discovery: base });
            },
            searchTools: (input) => {
              events.push("search");
              return base.searchTools(input);
            },
            discoveryAuthority: () => {
              events.push("check");
              return failure === "revoked"
                ? unavailable()
                : Effect.succeed(failure === "edited" ? "changed" : undefined);
            },
          },
        });
        expect(yield* client.listTools).toEqual(plain);
        expect(events).toEqual(failure === "start" ? ["start"] : ["start", "search", "check"]);
      }
    }),
  "blank-authority": () =>
    Effect.gen(function* () {
      const base = yield* routerBackend(["accounts"], () => "First account");
      const plain = yield* (yield* inProcessMcp({ backend: base })).listTools;
      const events: string[] = [];
      const seen = (event: string) => Effect.sync(() => void events.push(event));
      const client = yield* inProcessMcp({
        toolMode,
        backend: {
          ...base,
          listApps: (input) => Effect.andThen(seen("live apps"), base.listApps(input)),
          listAccounts: (input) => Effect.andThen(seen("live accounts"), base.listAccounts(input)),
          startDiscovery: (purpose) =>
            Effect.as(seen(`start ${purpose}`), {
              authority: "",
              discovery: {
                ...base,
                listApps: (input) => Effect.andThen(seen("snapshot apps"), base.listApps(input)),
                listAccounts: (input) =>
                  Effect.andThen(seen("snapshot accounts"), base.listAccounts(input)),
              },
            }),
          discoveryAuthority: (purpose) => Effect.as(seen(`check ${purpose}`), ""),
        },
      });
      events.length = 0;
      expect(yield* client.listTools).toEqual(plain);
      expect(events).toEqual(["start routers"]);
    }),
  "unrevisioned-live": () =>
    Effect.gen(function* () {
      const base = yield* routerBackend(["accounts"], () => "Live account");
      const stale = yield* routerBackend(["accounts", "stale"], () => "Snapshot account");
      const expected = yield* (yield* inProcessMcp({ backend: base, toolMode })).listTools;
      expect(expected.tools[0]).toMatchObject({
        name: "accounts",
        description: expect.stringContaining("Live account): read(query?)"),
      });
      const events: string[] = [];
      const seen = (event: string) => Effect.sync(() => void events.push(event));
      const client = yield* inProcessMcp({
        toolMode,
        backend: {
          ...base,
          listApps: (input) => Effect.andThen(seen("live apps"), base.listApps(input)),
          listAccounts: (input) => Effect.andThen(seen("live accounts"), base.listAccounts(input)),
          startDiscovery: (purpose) =>
            Effect.as(seen(`start ${purpose}`), {
              authority: undefined,
              discovery: {
                ...stale,
                listApps: (input) => Effect.andThen(seen("snapshot apps"), stale.listApps(input)),
                listAccounts: (input) =>
                  Effect.andThen(seen("snapshot accounts"), stale.listAccounts(input)),
              },
            }),
          discoveryAuthority: (purpose) => Effect.as(seen(`check ${purpose}`), undefined),
        },
      });
      events.length = 0;
      expect(yield* client.listTools).toEqual(expected);
      expect(events).toEqual(["start routers", "live apps", "live accounts"]);
    }),
});
