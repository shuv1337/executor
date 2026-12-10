import { expect, layer } from "@effect/vitest";
import { Effect, Schedule, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { scenarios } from "../test-plan.ts";
import { body, type Session } from "../support/api.ts";
import { HostedLive, withHostedCase } from "../support/case.ts";
import { fakeOAuthService } from "../support/fake-oauth-service.ts";
import { McpClient } from "../support/mcp-client.ts";
import { selfHostAppsHostSetup } from "../support/self-host-apps.ts";

const files = (service: string, marker: string) => [
  {
    path: "package.json",
    content: JSON.stringify({
      name: "account-health",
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
  hosts: [${JSON.stringify(new URL(service).host)}],
  check: (account) =>
    account.http.get(${JSON.stringify(service)} + "/heard?hook=check&name=${marker}&cause=" + (account.id ?? "")).pipe(
      Effect.andThen(account.http.get(${JSON.stringify(service)} + "/me")),
      Effect.flatMap(Provider.checkStatus),
      Effect.as({ displayName: "Checked member" }),
    ),
})
const Unchecked = Provider.apiKey({ name: "Account health unchecked service", label: "API key" })

export const accounts = Accounts.declare({ user: { key: Checked }, app: { shared: Unchecked } })

const Noop = Tool.make("noop", { success: Schema.String }).annotate(Tool.Readonly, true)
const Tools = Toolkit.make(Noop)

export const app = McpServer.toolkit(Tools).pipe(
  Layer.provide(Tools.toLayer({ noop: () => Effect.succeed("ok") })),
  Layer.provide(McpServer.layerHttpRequestScoped({
    name: "account-health",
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
      check: Schema.NullOr(
        Schema.Struct({
          status: Schema.String,
          current: Schema.Boolean,
          message: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
});
const Detail = Schema.Struct({
  apps: Schema.Array(Schema.Struct({ id: Schema.String })),
  health: Health,
});
const Inventory = Schema.Struct({
  accounts: Schema.Array(Schema.Struct({ id: Schema.String, health: Schema.optionalKey(Health) })),
});
const Resources = Schema.Struct({
  accounts: Schema.Array(
    Schema.Struct({
      account: Schema.Struct({ id: Schema.String }),
      health: Schema.optionalKey(Health),
    }),
  ),
});
const AccountsPage = Schema.Struct({
  accounts: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      links: Schema.Array(
        Schema.Struct({
          account: Schema.String,
          state: Schema.String,
          check: Schema.NullOr(
            Schema.Struct({ status: Schema.String, kind: Schema.NullOr(Schema.String) }),
          ),
        }),
      ),
    }),
  ),
});
const Connection = Schema.Struct({ id: Schema.String });

layer(HostedLive, { excludeTestServices: true })(
  "Self-host account health of new-format apps",
  (it) => {
    it.effect(scenarios.selfHostAppsAccountHealth.title, (context) =>
      withHostedCase(
        context,
        Effect.gen(function* () {
          const { api, actors, prefix, deploy, redeploy, linkKey, submitKey, setAudience } =
            yield* selfHostAppsHostSetup;
          const service = yield* fakeOAuthService;
          const { owner, member } = actors;
          const run = randomUUID().slice(0, 8);
          const openFiles = files(service.origin, "open");
          const open = yield* deploy(owner, `Account health open ${run}`, openFiles);
          const closed = yield* deploy(
            owner,
            `Account health closed ${run}`,
            files(service.origin, "closed"),
          );
          yield* setAudience(open.id, { kind: "everyone" });
          yield* setAudience(closed.id, { kind: "everyone" });
          const named = (app: string) =>
            app === open.id ? "open" : app === closed.id ? "closed" : "another app";

          const account = yield* linkKey(member, open.id, "key", `fake-access-${randomUUID()}`);
          const linked = yield* api.request(
            member,
            "PUT",
            `${prefix}/apps/${closed.id}/accounts/user/key/${account}`,
          );
          expect(linked.status, JSON.stringify(linked.body)).toBe(200);
          const team = yield* linkKey(owner, open.id, "shared", `health-team-${randomUUID()}`);

          const checksRun = Effect.map(service.heard, (heard) => {
            const of = (app: string) =>
              heard.filter(
                (entry) => entry.hook === "check" && entry.name === app && entry.cause === account,
              ).length;
            return { open: of("open"), closed: of("closed") };
          });
          const linkChecks = yield* checksRun.pipe(
            Effect.flatMap((ran) =>
              ran.open >= 1 && ran.closed >= 1 ? Effect.succeed(ran) : Effect.fail("not yet"),
            ),
            Effect.retry({ schedule: Schedule.spaced("500 millis"), times: 60 }),
          );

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
          const listed = (actor: Session, id: string) =>
            Effect.gen(function* () {
              const inventory = yield* body(
                Inventory,
                yield* api.request(actor, "GET", `${prefix}/inventory`),
              );
              const resources = yield* body(
                Resources,
                yield* api.request(actor, "GET", `${prefix}/resources`),
              );
              const none = { apps: [] };
              return {
                inventory: shown(
                  inventory.accounts.find((entry) => entry.id === id)?.health ?? none,
                ),
                resources: shown(
                  resources.accounts.find((entry) => entry.account.id === id)?.health ?? none,
                ),
              };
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
          const both = (verdict: unknown) => [
            { app: "closed", checkable: true, check: verdict },
            { app: "open", checkable: true, check: verdict },
          ];
          expect(yield* check(member, account), "checking runs each app's own check").toEqual(
            both(healthy),
          );

          yield* service.profileAnswers(403);
          const refused = {
            status: "check_failed",
            current: true,
            message: "The service answered 403.",
          };
          expect(
            yield* check(member, account),
            "a check reports the verdict the service gives now",
          ).toEqual(both(refused));
          expect(
            yield* checksRun,
            "each check ran the slot the account is linked to, once per app",
          ).toEqual({ open: linkChecks.open + 2, closed: linkChecks.closed + 2 });
          const read = yield* detail(member, account);
          expect(read.health, "the account reads back the verdict the apps recorded").toEqual(
            both(refused),
          );
          expect(
            yield* listed(member, account),
            "the organization's account lists report the same checks as the account",
          ).toEqual({ inventory: read.health, resources: read.health });

          yield* service.profileAnswers(401);
          expect(
            yield* check(member, account),
            "a credential the service refuses is reported as rejected on the active deployment",
          ).toEqual(
            both({
              status: "credentials_rejected",
              current: true,
              message: "The service answered 401.",
            }),
          );

          expect(
            yield* detail(owner, team),
            "an app-owned link whose provider declares no check lists its app as not checkable",
          ).toEqual({ apps: ["open"], health: [{ app: "open", checkable: false, check: null }] });

          yield* setAudience(closed.id, { kind: "private" });
          yield* service.profileAnswers(200);
          const hidden = yield* api.request(
            member,
            "GET",
            `${prefix}/apps/${closed.id}/accounts/user`,
          );
          expect(hidden.status, "the member can no longer see the private app").toBe(403);
          const onlyOpen = [{ app: "open", checkable: true, check: healthy }];
          expect(
            yield* check(member, account),
            "checking reports only the app the member can see",
          ).toEqual(onlyOpen);
          expect(yield* checksRun, "the private app's check did not run").toEqual({
            open: linkChecks.open + 4,
            closed: linkChecks.closed + 3,
          });
          const kept = yield* body(
            AccountsPage,
            yield* api.request(owner, "GET", `/dashboard/api/apps-host/apps/${closed.id}/accounts`),
          );
          expect(
            kept.accounts
              .filter((slot) => slot.name === "key")
              .flatMap((slot) => slot.links)
              .filter((link) => link.account === account),
            "the member's link to the private app is still stored, with the verdict it last recorded",
          ).toEqual([
            { account, state: "linked", check: { status: "failed", kind: "unauthorized" } },
          ]);
          const visible = yield* detail(member, account);
          expect(visible, "the account no longer names the app its owner cannot see").toEqual({
            apps: ["open"],
            health: onlyOpen,
          });
          expect(
            yield* listed(member, account),
            "the organization's account lists leave the private app out too",
          ).toEqual({ inventory: onlyOpen, resources: onlyOpen });

          const outdated = [
            { app: "open", checkable: true, check: { status: "healthy", current: false } },
          ];
          const reconnecting = yield* api.request(
            member,
            "POST",
            `${prefix}/apps/${open.id}/accounts/user/key/connections`,
            { account },
          );
          expect(reconnecting.status, JSON.stringify(reconnecting.body)).toBe(200);
          const replaced = yield* submitKey(
            member,
            (yield* body(Connection, reconnecting)).id,
            `fake-access-${randomUUID()}`,
          );
          expect(replaced.status, JSON.stringify(replaced.body)).toBe(200);
          expect(
            (yield* detail(member, account)).health,
            "a check that ran with the replaced credential is no longer current",
          ).toEqual(outdated);
          expect(
            yield* check(member, account),
            "checking again with the new credential is current",
          ).toEqual(onlyOpen);

          yield* redeploy(owner, open.id, openFiles);
          expect(
            (yield* detail(member, account)).health,
            "a check that ran on the earlier deployment is no longer current",
          ).toEqual(outdated);
        }).pipe(Effect.provide(McpClient.layer)),
      ),
    );
  },
);
