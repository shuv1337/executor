import { expect } from "@effect/vitest";
import {
  inProcessMcp,
  listingRouterBackend,
  makeControlledClock,
  routerBackend,
  tests,
} from "@executor-js/lab";
import { Clock, Deferred, Effect, Schema } from "effect";
import declarations from "./router-inventory.verifies.ts";

class Unavailable extends Schema.TaggedError<Unavailable>()("Unavailable", {}) {}
const unavailable = () => Effect.fail(new Unavailable());
type Backend = Effect.Success<ReturnType<typeof routerBackend>>;
const toolMode = Effect.succeed("optimized" as const);
const slugs = [
  "alpha",
  "beta",
  "chat",
  "drive",
  "files",
  "gmail",
  "hub",
  "issues",
  "jira",
  "kb",
  "linear",
  "mail",
];
const onDemand = "(Main account): operations listed on demand.";
type Listed = { readonly tools: ReadonlyArray<Readonly<Record<string, unknown>>> };
const routers = (listed: Listed) => listed.tools.slice(0, slugs.length);
const shown = (listed: Listed) =>
  routers(listed)
    .filter((tool) => !String(tool["description"]).includes(onDemand))
    .map((tool) => String(tool["name"]))
    .toSorted();
const slugOf = (app: string) => app.replace(/^app_/u, "");
const coldApps = (bad: "partial" | "failed") =>
  Effect.gen(function* () {
    const arrived: Array<string> = [];
    const broken = new Set<string>();
    const lab = yield* listingRouterBackend({
      slugs,
      rowsAt: undefined,
      evaluate: (app) =>
        Effect.suspend(() => {
          if (arrived.push(app) <= 2) broken.add(app);
          if (!broken.has(app)) return Effect.succeed(undefined);
          return bad === "partial"
            ? Effect.succeed("partial" as const)
            : Effect.fail({ _tag: "HostEvaluationFailed", message: "Broken" } as never);
        }),
    });
    return {
      lab,
      arrived,
      broken,
      client: yield* inProcessMcp({ backend: lab.backend, toolMode }),
    };
  });
const pausesBrokenApps = (bad: "partial" | "failed") =>
  Effect.gen(function* () {
    const clock = yield* makeControlledClock(1_800_000_000_000);
    yield* Effect.gen(function* () {
      const { lab, arrived, broken, client } = yield* coldApps(bad);
      expect(shown(yield* client.listTools)).toEqual([]);
      yield* lab.settle;
      expect(broken.size).toBe(2);
      expect(shown(yield* client.listTools)).toEqual([]);
      yield* lab.settle;
      expect(arrived).toHaveLength(4);
      expect(arrived.slice(2).filter((app) => broken.has(app))).toEqual([]);
      expect(shown(yield* client.listTools)).toEqual(arrived.slice(2).map(slugOf).toSorted());
      yield* lab.settle;
      expect(arrived.filter((app) => broken.has(app))).toHaveLength(2);
      yield* clock.advance("10 minutes");
      yield* client.listTools;
      yield* lab.settle;
      expect(arrived.slice(6).toSorted()).toEqual([...broken].toSorted());
    }).pipe(Effect.provideService(Clock.Clock, clock.clock));
  });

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
          expect(options).toEqual({
            refreshStale: false,
            fill: "background",
            backgroundBudget: { take: expect.any(Function) },
          });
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
  "listing-no-wait": () =>
    Effect.gen(function* () {
      const now = 1_800_000_000_000;
      const clock = yield* makeControlledClock(now);
      yield* Effect.gen(function* () {
        const arrived: Array<string> = [];
        const release = yield* Deferred.make<void>();
        let hold = false;
        const missing = yield* listingRouterBackend({
          slugs,
          rowsAt: undefined,
          evaluate: (app) =>
            Effect.suspend(() => {
              arrived.push(app);
              return (hold ? Deferred.await(release) : Effect.void).pipe(Effect.as(undefined));
            }),
        });
        const client = yield* inProcessMcp({ backend: missing.backend, toolMode });
        const first = yield* client.listTools;
        expect(routers(first).map((tool) => tool["name"])).toEqual(slugs);
        for (const tool of routers(first)) {
          expect(tool["description"]).toContain(onDemand);
          expect(tool).not.toHaveProperty(["inputSchema", "properties", "operation", "enum"]);
        }
        yield* missing.settle;
        expect(arrived).toHaveLength(2);
        const filled = arrived.map(slugOf).toSorted();

        const second = yield* client.listTools;
        expect(shown(second)).toEqual(filled);
        yield* missing.settle;
        expect(new Set(arrived).size).toBe(4);
        expect(arrived).toHaveLength(4);

        hold = true;
        const saved = arrived.map(slugOf).toSorted();
        const third = yield* client.listTools;
        expect(shown(third)).toEqual(saved);
        yield* Deferred.succeed(release, undefined);
        yield* missing.settle;
        expect(new Set(arrived).size).toBe(6);
        expect(arrived).toHaveLength(6);

        const [deployed] = filled;
        if (deployed === undefined) return yield* Effect.die("No app was filled");
        missing.deploy(deployed);
        const current = arrived
          .map(slugOf)
          .filter((slug) => slug !== deployed)
          .toSorted();
        const fourth = yield* client.listTools;
        expect(shown(fourth)).toEqual(current);
        yield* missing.settle;
        expect(arrived).toHaveLength(8);
      }).pipe(Effect.provideService(Clock.Clock, clock.clock));
    }),
  "listing-pauses-partial": () => pausesBrokenApps("partial"),
  "listing-pauses-failed": () => pausesBrokenApps("failed"),
  "listing-concurrent-dedup": () =>
    Effect.gen(function* () {
      const clock = yield* makeControlledClock(1_800_000_000_000);
      yield* Effect.gen(function* () {
        const { lab, arrived, client } = yield* coldApps("partial");
        const other = yield* inProcessMcp({ backend: lab.backend, toolMode });
        yield* Effect.all([client.listTools, other.listTools], { concurrency: 2 });
        yield* lab.settle;
        expect(arrived).toHaveLength(4);
        expect(new Set(arrived).size).toBe(4);
      }).pipe(Effect.provideService(Clock.Clock, clock.clock));
    }),
  "listing-renewal-budget": () =>
    Effect.gen(function* () {
      const now = 1_800_000_000_000;
      const clock = yield* makeControlledClock(now);
      yield* Effect.gen(function* () {
        const renewed: Array<string> = [];
        const aged = yield* listingRouterBackend({
          slugs,
          rowsAt: now - 25 * 60 * 60_000,
          evaluate: (app) =>
            Effect.sync(() => {
              renewed.push(app);
              return undefined;
            }),
        });
        const agedClient = yield* inProcessMcp({ backend: aged.backend, toolMode });
        expect(shown(yield* agedClient.listTools)).toEqual(slugs);
        yield* aged.settle;
        expect(renewed).toHaveLength(2);
        expect(shown(yield* agedClient.listTools)).toEqual(slugs);
        yield* aged.settle;
        expect(new Set(renewed).size).toBe(4);
        expect(renewed).toHaveLength(4);
      }).pipe(Effect.provideService(Clock.Clock, clock.clock));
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
