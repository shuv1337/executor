import { expect, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { scenarios } from "../test-plan.ts";
import { Actors } from "../support/actors.ts";
import { Api, body } from "../support/api.ts";
import { HostedLive, withHostedCase } from "../support/case.ts";
import { App, Resource } from "../support/contracts.ts";
import { Evidence } from "../support/evidence.ts";
import { appsManifest } from "../support/apps-release.ts";
import { connectionsPath, linkAccount, linkedAccountIds } from "../support/app-accounts.ts";
import { ConnectionView } from "../support/mcp-connections.ts";

const appSource = `import { defineApp, defineProvider, secrets, object, string, query, router } from "apps";
const service = defineProvider({ name: "Save link fixture", auth: { key: secrets({ label: "Key", fields: object({ token: string() }) }) } });
export default defineApp({ user: { accounts: { service } } }, async ctx => ({ tools: router({ who: query({ input: object({}), description: "Report the linked account" }, async () => [ctx.user.accounts.service.id]) }) }));`;

layer(HostedLive, { excludeTestServices: true })("Connection save account links", (it) => {
  it.effect(scenarios.connectionSaveLinksRevert.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const api = yield* Api,
          actors = yield* Actors,
          evidence = yield* Evidence;
        const prefix = `/api/organizations/${actors.organization.id}`;
        const accounts: string[] = [];
        const deploy = (name: string) =>
          Effect.gen(function* () {
            const deployed = yield* api.request(actors.owner, "POST", `${prefix}/apps/deploy`, {
              name: `${name} ${randomUUID().slice(0, 8)}`,
              files: [appsManifest, { path: "index.ts", content: appSource }],
            });
            expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
            const app = yield* body(App, deployed);
            yield* Effect.addFinalizer(() =>
              api.request(actors.owner, "DELETE", `${prefix}/apps/${app.id}`).pipe(Effect.orDie),
            );
            return app;
          });
        const app = yield* deploy("Save links");
        const hidden = yield* deploy("Save links private");
        const path = `${prefix}/apps/${app.id}`;
        yield* Effect.addFinalizer(() =>
          Effect.forEach(accounts, (account) =>
            api.request(actors.member, "DELETE", `${prefix}/accounts/${account}`),
          ).pipe(Effect.orDie),
        );
        const access = yield* body(
          Schema.Struct({ revision: Schema.String }),
          yield* api.request(actors.owner, "GET", `${path}/access`),
        );
        const shared = yield* api.request(actors.owner, "PATCH", `${path}/access`, {
          revision: access.revision,
          audience: { kind: "everyone" },
        });
        expect(shared.status, JSON.stringify(shared.body)).toBe(200);
        const connect = (label: string) =>
          Effect.gen(function* () {
            const started = yield* api.request(
              actors.member,
              "POST",
              connectionsPath(path, "user", "service"),
              { destination: { kind: "personal" } },
            );
            expect(started.status, JSON.stringify(started.body)).toBe(200);
            const saved = yield* api.request(
              actors.member,
              "POST",
              `${prefix}/connections/${(yield* body(Resource, started)).id}/submit`,
              { method: "key", label, fields: { token: "synthetic-only" } },
            );
            expect(saved.status, JSON.stringify(saved.body)).toBe(200);
            const account = (yield* body(Resource, saved)).id;
            accounts.push(account);
            return account;
          });
        const pinned = yield* connect("Pinned account");
        const other = yield* connect("Other account");
        yield* linkAccount(actors.member, path, "service", pinned);
        expect(yield* linkedAccountIds(actors.member, path)).toEqual([pinned]);

        const id = randomUUID();
        const runsAs = (account: string) => ({
          app: app.id,
          runsAs: [{ kind: "account", id: account }],
          tools: { kind: "all" },
        });
        const created = yield* api.request(actors.member, "POST", `${prefix}/mcp-connections`, {
          id,
          name: "Pinned connection",
          apps: [runsAs(pinned)],
        });
        expect(created.status, JSON.stringify(created.body)).toBe(200);
        const connection = yield* body(ConnectionView, created);
        yield* Effect.addFinalizer(() =>
          api
            .request(actors.member, "POST", `${prefix}/mcp-connections/${connection.id}/revoke`)
            .pipe(Effect.orDie),
        );

        const taken = yield* api.request(actors.member, "POST", `${prefix}/mcp-connections`, {
          id,
          name: "Same ID, another account",
          apps: [runsAs(other)],
        });
        yield* evidence.json("create-with-taken-id.json", taken);
        expect(taken.status, JSON.stringify(taken.body)).toBe(409);
        expect(taken.body).toMatchObject({ _tag: "ConnectionIdTaken" });
        expect(yield* linkedAccountIds(actors.member, path)).toEqual([pinned]);

        const refused = yield* api.request(
          actors.member,
          "PUT",
          `${prefix}/mcp-connections/${connection.id}`,
          {
            name: connection.name,
            apps: [
              runsAs(other),
              { app: hidden.id, runsAs: [{ kind: "app" }], tools: { kind: "all" } },
            ],
          },
        );
        yield* evidence.json("update-refused-after-linking.json", refused);
        expect(refused.status, JSON.stringify(refused.body)).toBe(400);
        expect(refused.body).toMatchObject({ _tag: "ConnectionAccessInvalid", app: hidden.id });
        expect(yield* linkedAccountIds(actors.member, path)).toEqual([pinned]);

        const kept = yield* api.request(actors.member, "GET", `${prefix}/mcp-connections`);
        expect(
          (yield* body(Schema.Array(ConnectionView), kept)).find((item) => item.id === id)?.policy
            .apps,
        ).toMatchObject([{ app: app.id, runsAs: [{ kind: "account", id: pinned }] }]);

        const moved = yield* api.request(
          actors.member,
          "PUT",
          `${prefix}/mcp-connections/${connection.id}`,
          { name: connection.name, apps: [runsAs(other)] },
        );
        expect(moved.status, JSON.stringify(moved.body)).toBe(200);
        expect(yield* linkedAccountIds(actors.member, path)).toEqual([other]);
      }),
    ),
  );
});
