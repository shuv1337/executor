import { expect, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { scenarios } from "../test-plan.ts";
import { body, type Session } from "../support/api.ts";
import { HostedLive, withHostedCase } from "../support/case.ts";
import { McpClient } from "../support/mcp-client.ts";
import { selfHostAppsHostSetup } from "../support/self-host-apps.ts";

const files = (name: string) => [
  {
    path: "package.json",
    content: JSON.stringify({
      name,
      private: true,
      type: "module",
      dependencies: { apps: "2.0.0-next.4", effect: "4.1.6" },
    }),
  },
  {
    path: "index.ts",
    content: `import { Accounts, Provider } from "apps"
import { Effect, Layer, Schema } from "effect"
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai"

const Checked = Provider.apiKey({
  name: "Account health checked service",
  label: "API key",
  hosts: ["api.example.com"],
  check: () => Effect.succeed({ displayName: "Checked member" }),
})
const Unchecked = Provider.apiKey({ name: "Account health unchecked service", label: "API key" })

export const accounts = Accounts.declare({ user: { key: Checked }, app: { shared: Unchecked } })

const Noop = Tool.make("noop", { success: Schema.String }).annotate(Tool.Readonly, true)
const Tools = Toolkit.make(Noop)

export const app = McpServer.toolkit(Tools).pipe(
  Layer.provide(Tools.toLayer({ noop: () => Effect.succeed("ok") })),
  Layer.provide(McpServer.layerHttpRequestScoped({
    name: ${JSON.stringify(name)},
    version: "1.0.0",
    path: "/mcp",
    protocols: [McpProtocol.v2026_07_28]
  }))
)
`,
  },
];

const Health = Schema.Struct({
  apps: Schema.Array(
    Schema.Struct({
      app: Schema.String,
      checkable: Schema.Boolean,
      check: Schema.NullOr(Schema.Struct({ status: Schema.String, current: Schema.Boolean })),
    }),
  ),
});
const Detail = Schema.Struct({
  apps: Schema.Array(Schema.Struct({ id: Schema.String })),
  health: Health,
});
const AccountsPage = Schema.Struct({
  accounts: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      links: Schema.Array(Schema.Struct({ account: Schema.String, state: Schema.String })),
    }),
  ),
});

layer(HostedLive, { excludeTestServices: true })(
  "Self-host account health of new-format apps",
  (it) => {
    it.effect(scenarios.selfHostAppsAccountHealth.title, (context) =>
      withHostedCase(
        context,
        Effect.gen(function* () {
          const { api, actors, prefix, deploy, linkKey, setAudience } =
            yield* selfHostAppsHostSetup;
          const { owner, member } = actors;
          const run = randomUUID().slice(0, 8);
          const open = yield* deploy(owner, `Account health open ${run}`, files("account-health"));
          const closed = yield* deploy(
            owner,
            `Account health closed ${run}`,
            files("account-health"),
          );
          yield* setAudience(open.id, { kind: "everyone" });
          yield* setAudience(closed.id, { kind: "everyone" });
          const named = (app: string) =>
            app === open.id ? "open" : app === closed.id ? "closed" : "another app";

          const account = yield* linkKey(member, open.id, "key", `health-${randomUUID()}`);
          const linked = yield* api.request(
            member,
            "PUT",
            `${prefix}/apps/${closed.id}/accounts/user/key/${account}`,
          );
          expect(linked.status, JSON.stringify(linked.body)).toBe(200);
          const team = yield* linkKey(owner, open.id, "shared", `health-team-${randomUUID()}`);

          const shown = (health: typeof Health.Type) =>
            health.apps
              .map((entry) => ({ ...entry, app: named(entry.app) }))
              .sort((a, b) => a.app.localeCompare(b.app));
          const detail = (actor: Session, id: string) =>
            Effect.gen(function* () {
              const response = yield* api.request(actor, "GET", `${prefix}/accounts/${id}`);
              expect(response.status, JSON.stringify(response.body)).toBe(200);
              const read = yield* body(Detail, response);
              return {
                apps: read.apps.map((app) => named(app.id)).sort(),
                health: shown(read.health),
              };
            });
          const check = (actor: Session, id: string) =>
            Effect.gen(function* () {
              const response = yield* api.request(actor, "POST", `${prefix}/accounts/${id}/health`);
              expect(response.status, JSON.stringify(response.body)).toBe(200);
              return shown(yield* body(Health, response));
            });

          const before = yield* detail(member, account);
          expect(
            {
              apps: before.apps,
              checkable: before.health.map((entry) => [entry.app, entry.checkable]),
            },
            "an account linked only to new-format apps lists them, each with its declared check",
          ).toEqual({
            apps: ["closed", "open"],
            checkable: [
              ["closed", true],
              ["open", true],
            ],
          });

          const healthy = { status: "healthy", current: true };
          expect(yield* check(member, account), "checking runs each app's own check").toEqual([
            { app: "closed", checkable: true, check: healthy },
            { app: "open", checkable: true, check: healthy },
          ]);
          expect(
            (yield* detail(member, account)).health,
            "the account reads back the checks the apps recorded",
          ).toEqual([
            { app: "closed", checkable: true, check: healthy },
            { app: "open", checkable: true, check: healthy },
          ]);

          expect(
            yield* detail(owner, team),
            "an app-owned link whose provider declares no check lists its app as not checkable",
          ).toEqual({ apps: ["open"], health: [{ app: "open", checkable: false, check: null }] });

          yield* setAudience(closed.id, { kind: "private" });
          const hidden = yield* api.request(
            member,
            "GET",
            `${prefix}/apps/${closed.id}/accounts/user`,
          );
          expect(hidden.status, "the member can no longer see the private app").toBe(403);
          const kept = yield* body(
            AccountsPage,
            yield* api.request(owner, "GET", `/dashboard/api/apps-host/apps/${closed.id}/accounts`),
          );
          expect(
            kept.accounts
              .filter((slot) => slot.name === "key")
              .flatMap((slot) => slot.links)
              .filter((link) => link.account === account)
              .map((link) => link.state),
            "the member's link to the private app is still stored",
          ).toEqual(["linked"]);

          expect(
            yield* detail(member, account),
            "the account no longer names the app its owner cannot see",
          ).toEqual({
            apps: ["open"],
            health: [{ app: "open", checkable: true, check: healthy }],
          });
          expect(
            yield* check(member, account),
            "checking reports only the app the member can see",
          ).toEqual([{ app: "open", checkable: true, check: healthy }]);
        }).pipe(Effect.provide(McpClient.layer)),
      ),
    );
  },
);
