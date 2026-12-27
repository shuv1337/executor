import { Effect, Fiber, Layer, Scope } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import type { McpOptions } from "../../../packages/mcp/src/index.ts";
import { routerBackend } from "./in-process-mcp.ts";

export interface ListingRouterOptions {
  readonly slugs: ReadonlyArray<string>;
  readonly rowsAt: number | undefined;
  readonly evaluate: (app: string) => Effect.Effect<"partial" | undefined>;
  readonly fullListings?: true;
}

interface Rows {
  readonly at: number;
  readonly superseded: null;
  readonly routers: ReadonlyArray<unknown>;
}

export const listingRouterBackend = (options: ListingRouterOptions) =>
  Effect.gen(function* () {
    const { createExecutor, makeDeclarationCache, processDeclarationLimits, runtimeAdapter } =
      yield* Effect.promise(() => import("../../../packages/sdk/src/core.ts"));
    const scope = yield* Scope.Scope;
    const base = yield* routerBackend(options.slugs, () => "Main account");
    const builds = new Map<string, number>();
    const rows = new Map<string, Rows>();
    const started: Array<Fiber.Fiber<unknown, unknown>> = [];
    const row = (id: string) => {
      const slug = id.slice(4);
      const at = new Date(0);
      const common = { owner: "org", code: `code_${slug}`, createdAt: at };
      return {
        ...common,
        id,
        slug,
        name: slug,
        repository: null,
        copiedFrom: null,
        activeDeployment: "dpl_router",
        deploySequence: 1,
        activatedSequence: 1,
        deployment: {
          ...common,
          id: "dpl_router",
          sourceCommit: null,
          build: `bld_${slug}_${builds.get(id) ?? 0}`,
          fileCount: 1,
          requirements: { accounts: {} },
        },
      };
    };
    const kept = (listing: string): Rows | undefined =>
      rows.get(listing) ??
      (options.rowsAt === undefined
        ? undefined
        : { at: options.rowsAt, superseded: null, routers: [] });
    const settings = {
      credentials: {},
      git: {},
      blobs: {},
      markdown: {},
      database: {
        orm: () => ({
          findFirst: (
            _table: string,
            query: { readonly where: (build: (...args: Array<string>) => string) => string },
          ) => Effect.succeed(row(query.where((_column, _operator, id) => id ?? ""))),
        }),
        reactivity: { inTransaction: Effect.succeed(false) },
        toolSearch: {
          listing: (listing: string) => Effect.succeed(kept(listing)),
          listings: (wanted: ReadonlyArray<{ readonly listing: string }>) =>
            Effect.succeed(wanted.map(({ listing }) => kept(listing))),
          revive: () => Effect.succeed(true),
          write: (head: { readonly listing: string; readonly at: number }) =>
            Effect.sync(() => {
              rows.set(head.listing, { at: head.at, superseded: null, routers: [] });
            }),
        },
      },
      runtime: runtimeAdapter({
        inspect: ({ app }: { readonly app: string }) =>
          options.evaluate(app).pipe(
            Effect.map((result) => ({
              tools: [],
              routers:
                result === "partial"
                  ? [{ path: "", error: { _tag: "HostEvaluationFailed", message: "Partial" } }]
                  : [],
            })),
          ),
      } as unknown as Parameters<typeof runtimeAdapter>[0]),
      background: (work: Effect.Effect<void>) =>
        Effect.forkIn(work, scope).pipe(
          Effect.map((fiber) => {
            started.push(fiber);
            return true;
          }),
        ),
      cache: { memory: makeDeclarationCache(processDeclarationLimits) },
    } as unknown as Parameters<typeof createExecutor>[0];
    const services = Layer.mergeAll(Digest.layerWebCrypto, SecureRandom.layerWebCrypto);
    const executor = yield* createExecutor(settings).pipe(Effect.provide(services));
    const backend: McpOptions["backend"] = {
      ...base,
      searchableTools: (input, listOptions) =>
        executor.tools
          .searchable({ app: input.app, accounts: { app: {}, user: {} } }, listOptions)
          .pipe(Effect.provide(services)),
      ...(options.fullListings === true
        ? {
            listTools: (input, listOptions) =>
              executor.tools
                .list({ app: input.app, accounts: { app: {}, user: {} } }, listOptions)
                .pipe(Effect.provide(services)),
          }
        : {}),
    };
    const settle: Effect.Effect<void> = Effect.gen(function* () {
      for (let index = 0; index < started.length; index++) {
        const fiber = started[index];
        if (fiber !== undefined) yield* Fiber.await(fiber);
      }
    });
    return {
      backend,
      settle,
      deploy: (slug: string) => {
        const id = `app_${slug}`;
        builds.set(id, (builds.get(id) ?? 0) + 1);
      },
    };
  });
