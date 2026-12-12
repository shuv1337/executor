import { expect } from "@effect/vitest";
import { inProcessMcp, property, routerBackend, tests } from "@executor-js/lab";
import { Effect, Schema, Struct } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { HostedExecutor } from "../src/contracts/executor.ts";
import { GroupDatabase } from "../src/contracts/groups.ts";
import {
  McpAccess,
  McpAuthentication,
  McpBackendExtension,
  McpUnauthorized,
} from "../src/contracts/mcp.ts";
import { dispatchHostedMcp, requestBackend } from "../src/implementation/mcp-http.ts";
import declarations from "./mcp-start-authority.verifies.ts";

const origin = "https://host.test";
const access = (revision?: string, scoped = true) =>
  Schema.decodeUnknownSync(McpAccess)({
    userId: "member",
    clientId: "client",
    access: { organization: "org_lab", owner: "owner", role: "member" },
    grant: {
      id: "grant",
      target: { kind: "mcp", mode: "model", ...(scoped ? { connection: "bound" } : {}) },
      policy: { kind: "tools", apps: [], approval: "client" },
    },
    ...(revision === undefined ? {} : { connectionRevision: revision }),
  });

tests(declarations, {
  "verified-access": property(
    { suffix: Schema.String },
    ({ suffix }) =>
      Effect.gen(function* () {
        const r1 = "initial-" + suffix;
        const r2 = "edited-" + suffix;
        let live: McpAccess | undefined = access(r2);
        let reads = 0;
        const unused = () => Effect.die("Unexpected hosted operation");
        const auth: McpAuthentication["Service"] = {
          origin,
          issuer: origin,
          resourceOrigins: { mcp: [origin], api: [origin] },
          authenticate: () =>
            Effect.suspend(() => {
              reads += 1;
              return live === undefined ? Effect.fail(new McpUnauthorized()) : Effect.succeed(live);
            }),
          openGrant: unused,
          sealGrant: unused,
          browserGrant: unused,
          describe: unused,
        };
        const backend = requestBackend(false);
        const start = backend.startDiscovery!();
        const authority = backend.discoveryAuthority!();
        const unauthorized = { _tag: "Failure", failure: { _tag: "McpUnauthorized" } };
        expect(yield* Effect.result(start)).toMatchObject(unauthorized);
        expect(yield* Effect.result(authority)).toMatchObject(unauthorized);
        const listed: unknown[] = [];
        const dispatch = <E>(
          initial: McpAccess,
          handler: Effect.Effect<void, E>,
          extension?: Effect.Success<typeof McpBackendExtension>,
        ) =>
          dispatchHostedMcp(
            initial,
            { mode: "model" },
            handler.pipe(Effect.as(HttpServerResponse.empty())),
            false,
          ).pipe(
            Effect.provideService(McpAuthentication, auth),
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(new Request(origin + "/mcp")),
            ),
            Effect.provideService(HostedExecutor, unused()),
            Effect.provideService(GroupDatabase, unused()),
            Effect.provideService(
              McpBackendExtension,
              extension ??
                ((inner, request) => ({
                  ...inner,
                  listApps: (input) =>
                    request.caller.pipe(
                      Effect.orDie,
                      Effect.map((caller) => {
                        listed.push({ revision: caller.connection?.revision, ids: input?.ids });
                        return [];
                      }),
                    ),
                })),
            ),
            Effect.tap((response) => Effect.sync(() => expect(response.status).toBe(204))),
          );
        yield* dispatch(
          access(r1),
          Effect.gen(function* () {
            const initial = yield* start;
            expect(initial.authority).toBe(r1);
            expect(initial.discovery.resolvesCallAccounts).toBeUndefined();
            yield* initial.discovery.listApps();
            expect(reads).toBe(0);
            const next = yield* start;
            expect(next.authority).toBe(r2);
            yield* next.discovery.listApps();
            expect(reads).toBe(1);
            expect(listed).toEqual([
              { revision: r1, ids: [] },
              { revision: r2, ids: [] },
            ]);
          }),
        );
        yield* dispatch(
          access(r1),
          Effect.gen(function* () {
            expect(yield* authority).toBe(r2);
            expect(reads).toBe(2);
            expect((yield* start).authority).toBe(r2);
            expect(reads).toBe(3);
          }),
        );
        live = undefined;
        yield* dispatch(
          access(r1),
          Effect.gen(function* () {
            expect((yield* Effect.flip(authority))._tag).toBe("McpUnauthorized");
            expect((yield* Effect.flip(start))._tag).toBe("McpUnauthorized");
          }),
        );
        for (const revision of [undefined, ""]) {
          live = access(revision);
          yield* dispatch(
            live,
            Effect.gen(function* () {
              expect((yield* Effect.flip(start))._tag).toBe("AuthenticationUnavailable");
              expect((yield* Effect.flip(authority))._tag).toBe("AuthenticationUnavailable");
            }),
          );
        }
        live = access(undefined, false);
        yield* dispatch(
          live,
          Effect.gen(function* () {
            expect((yield* start).authority).toBeUndefined();
            expect(yield* authority).toBeUndefined();
          }),
        );
        const narrow = live;
        const wide: McpAccess = { ...narrow, grant: { ...narrow.grant, policy: { kind: "all" } } };
        const app = yield* routerBackend(["mail"], () => "Team inbox");
        const toolMode = Effect.succeed("optimized" as const);
        const original = yield* inProcessMcp({
          backend: Struct.omit(backend, ["startDiscovery"]),
          toolMode,
        });
        const shared = yield* inProcessMcp({ backend, toolMode });
        const generic = yield* (yield* inProcessMcp({ backend: app })).listTools;
        let expected = generic;
        for (const [client, afterSearch] of [
          [original, wide],
          [shared, wide],
          [shared, narrow],
          [shared, undefined],
        ] as const) {
          live = wide;
          const inventories = new Set<object>();
          const searches = new Set<object>();
          yield* dispatch(
            wide,
            Effect.gen(function* () {
              const result = yield* client.listTools;
              expect(inventories.size).toBe(client === original ? 2 : 1);
              expect(searches.size).toBeGreaterThan(0);
              for (const search of searches) expect(inventories.has(search)).toBe(false);
              if (client === original) {
                expect(result.tools[0]).toMatchObject({
                  name: "mail",
                  description: expect.stringContaining("Team inbox"),
                });
                expected = result;
              } else expect(result).toEqual(afterSearch === wide ? expected : generic);
            }),
            (inner) => ({
              ...inner,
              listApps: (input) => {
                inventories.add(inner);
                return app.listApps(input);
              },
              listAccounts: (input) => {
                inventories.add(inner);
                return app.listAccounts(input);
              },
              searchableTools: (input, options) => {
                searches.add(inner);
                return app.searchableTools(input, options);
              },
              searchTools: (input) => {
                searches.add(inner);
                return app.searchTools(input).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      live = afterSearch;
                    }),
                  ),
                );
              },
            }),
          );
        }
      }),
    { runs: 8 },
  ),
});
