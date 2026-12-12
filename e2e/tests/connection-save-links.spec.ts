import { expect, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { scenarios } from "../test-plan.ts";
import { body } from "../support/api.ts";
import { accountLinks, connectionsPath } from "../support/app-accounts.ts";
import { appsManifest } from "../support/apps-release.ts";
import { HostedLive, withHostedCase } from "../support/case.ts";
import { Resource } from "../support/contracts.ts";
import { heldCheckService } from "../support/held-check-service.ts";
import { McpClient } from "../support/mcp-client.ts";
import { ConnectionView } from "../support/mcp-connections.ts";
import { selfHostAppsHostSetup } from "../support/self-host-apps.ts";

const legacyFiles = [
  appsManifest,
  {
    path: "index.ts",
    content: `import { defineApp, defineProvider, secrets, object, string, query, router } from "apps";
const service = defineProvider({ name: "Save link fixture", auth: { key: secrets({ label: "Key", fields: object({ token: string() }) }) } });
export default defineApp({ user: { accounts: { service } } }, async ctx => ({
  tools: router({ who: query({ input: object({}), description: "Report the linked account" }, async () => ctx.user.accounts.service.id) })
}));`,
  },
];

const checkedFiles = (origin: string) => [
  {
    path: "package.json",
    content: JSON.stringify({
      name: "checked-save",
      private: true,
      type: "module",
      dependencies: { apps: "2.0.0-next.4", effect: "4.1.6" },
    }),
  },
  {
    path: "index.ts",
    content: `import { Accounts, Provider } from "apps"
import { Effect, Layer } from "effect"
const origin = ${JSON.stringify(origin)}
const checked = (name: string) => Provider.apiKey({
  name, label: "Key",
  check: (account) => Effect.gen(function* () {
    if (account.id === undefined) {
      const response = yield* Effect.promise(() => fetch(origin + "/check?app=save&account=preflight"))
      const result = yield* Effect.promise(() => response.json()) as { answered: number }
      if (result.answered === 401) return yield* Provider.fail("unauthorized", "Key refused")
    }
    return { displayName: "Checked" }
  }),
})
const service = checked("Checked save service")
const multiple = Provider.many(checked("Multiple save service"))
const ready = Provider.apiKey({ name: "Save hook signal", label: "Key" })
export const accounts = Accounts.declare({ user: { service, multiple, ready } })
const report = ({ account, cause }: Accounts.HookEvent) => Effect.promise(() =>
  fetch(origin + "/hook?name=" + cause + ":" + account.name)
).pipe(Effect.asVoid)
export const hooks = Accounts.hooks(accounts, { onLink: report, onUnlink: report })
export const app = Layer.empty
`,
  },
];

layer(HostedLive, { excludeTestServices: true })("Connection save account links", (it) => {
  it.effect(scenarios.connectionSaveLinks.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const { api, actors, prefix, deploy, setAudience, linkKey, cleanups } =
          yield* selfHostAppsHostSetup;
        const { owner, member } = actors;
        const service = yield* heldCheckService;
        const run = randomUUID().slice(0, 8);
        const legacy = yield* deploy(owner, `Save links ${run}`, legacyFiles);
        const checked = yield* deploy(owner, `Checked save ${run}`, checkedFiles(service.origin));
        const hidden = yield* deploy(owner, `Private save ${run}`, legacyFiles);
        for (const app of [legacy, checked]) yield* setAudience(app.id, { kind: "everyone" });

        const connect = (label: string) =>
          Effect.gen(function* () {
            const started = yield* api.request(
              member,
              "POST",
              connectionsPath(`${prefix}/apps/${legacy.id}`, "user", "service"),
              {},
            );
            const saved = yield* api.request(
              member,
              "POST",
              `${prefix}/connections/${(yield* body(Resource, started)).id}/submit`,
              { method: "key", label, fields: { token: "fixture-" + label } },
            );
            expect(saved.status, JSON.stringify(saved.body)).toBe(200);
            const account = (yield* body(Resource, saved)).id;
            cleanups.push(api.request(member, "DELETE", `${prefix}/accounts/${account}`));
            return account;
          });
        const key = (slot: string, label: string) =>
          Effect.gen(function* () {
            const account = yield* linkKey(member, checked.id, slot, `fixture-${run}-${label}`);
            cleanups.push(api.request(member, "DELETE", `${prefix}/accounts/${account}`));
            return account;
          });
        const other = [yield* connect("B"), yield* key("service", "B")] as const;
        expect((yield* service.nextHook).name).toBe("link:service");
        const pinned = [yield* connect("A"), yield* key("service", "A")] as const;
        expect((yield* service.nextHook).name).toBe("unlink:service");
        expect((yield* service.nextHook).name).toBe("link:service");

        const links = Effect.forEach([legacy, checked], (app) =>
          accountLinks(member, `${prefix}/apps/${app.id}`).pipe(
            Effect.map((entries) =>
              entries.filter(([slot]) => slot === "service").map(([, id]) => id),
            ),
          ),
        );
        const apps = (...selections: (readonly [string, string])[]) =>
          [legacy, checked].map((app, index) => ({
            app: app.id,
            runsAs: selections.map((accounts) => ({ kind: "account", id: accounts[index] })),
            tools: { kind: "all" },
          }));
        const id = randomUUID();
        const name = "Pinned connection";
        const path = `${prefix}/mcp-connections`;
        const original = { id, name, apps: apps(pinned) };
        const unchanged = pinned.map((account) => [account]);
        const checksBefore = (yield* service.checks).length;
        expect(yield* links).toEqual(unchanged);
        const created = yield* api.request(member, "POST", path, original);
        expect(created.status, JSON.stringify(created.body)).toBe(200);
        cleanups.push(api.request(member, "POST", `${path}/${id}/revoke`));
        expect(yield* service.checks, "already linked accounts skip preflight").toHaveLength(
          checksBefore,
        );

        const taken = yield* api.request(member, "POST", path, { id, name, apps: apps(other) });
        expect(taken.status, JSON.stringify(taken.body)).toBe(409);
        expect(taken.body).toMatchObject({ _tag: "ConnectionIdTaken" });
        expect(yield* links).toEqual(unchanged);

        const beforeInvalid = yield* service.checks;
        const invalid = yield* api.request(member, "PUT", `${path}/${id}`, {
          name,
          apps: [
            ...apps(other),
            { app: hidden.id, runsAs: [{ kind: "app" }], tools: { kind: "all" } },
          ],
        });
        expect(invalid.status, JSON.stringify(invalid.body)).toBe(400);
        expect(invalid.body).toMatchObject({
          _tag: "ConnectionAccessInvalid",
          app: hidden.id,
          reason: "app",
        });
        expect(yield* service.checks, "all apps are validated before provider checks").toEqual(
          beforeInvalid,
        );
        expect(yield* links).toEqual(unchanged);

        yield* service.answers(401);
        const refusedId = randomUUID();
        const refused = yield* api.request(member, "POST", path, {
          id: refusedId,
          name,
          apps: apps(other),
        });
        expect(refused.status, JSON.stringify(refused.body)).toBe(400);
        expect(refused.body).toMatchObject({
          _tag: "ConnectionAccessInvalid",
          app: checked.id,
          reason: "account",
        });
        expect(yield* links).toEqual(unchanged);

        const roundTrip = { name, apps: apps(other, pinned) };
        const beforeRefusal = (yield* service.checks).length;
        yield* service.answerNext(200);
        const secondRefused = yield* api.request(member, "PUT", `${path}/${id}`, roundTrip);
        expect(secondRefused.status, JSON.stringify(secondRefused.body)).toBe(400);
        expect(secondRefused.body).toMatchObject({
          _tag: "ConnectionAccessInvalid",
          app: checked.id,
          reason: "account",
        });
        expect(yield* service.checks, "B succeeds and the displaced A is refused").toHaveLength(
          beforeRefusal + 2,
        );
        expect(yield* links).toEqual(unchanged);
        const saved = yield* body(
          Schema.Array(ConnectionView),
          yield* api.request(member, "GET", path),
        );
        expect(saved.some((item) => item.id === refusedId)).toBe(false);
        expect(saved.find((item) => item.id === id)?.policy.apps).toEqual(original.apps);

        yield* key("ready", "signal");
        expect((yield* service.nextHook).name, "no replacement hooks before the next link").toBe(
          "link:ready",
        );
        yield* service.answers(200);
        const beforeMove = (yield* service.checks).length;
        const moved = yield* api.request(member, "PUT", `${path}/${id}`, {
          name,
          apps: apps(other),
        });
        expect(moved.status, JSON.stringify(moved.body)).toBe(200);
        expect(yield* links).toEqual(other.map((account) => [account]));
        expect(yield* service.checks, "the link uses the successful preflight once").toHaveLength(
          beforeMove + 1,
        );
        expect((yield* service.nextHook).name).toBe("unlink:service");
        expect((yield* service.nextHook).name).toBe("link:service");

        const restored = yield* api.request(member, "PUT", `${path}/${id}`, {
          name,
          apps: original.apps,
        });
        expect(restored.status, JSON.stringify(restored.body)).toBe(200);
        expect(yield* links).toEqual(unchanged);
        const beforeRoundTrip = (yield* service.checks).length;
        const accepted = yield* api.request(member, "PUT", `${path}/${id}`, roundTrip);
        expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
        expect((yield* body(ConnectionView, accepted)).policy.apps).toEqual(roundTrip.apps);
        expect(yield* service.checks, "each displaced account is checked once").toHaveLength(
          beforeRoundTrip + 2,
        );
        expect(yield* links).toEqual(unchanged);

        const many = [yield* key("multiple", "first"), yield* key("multiple", "second")];
        const beforeMany = yield* service.checks;
        const retained = yield* api.request(member, "PUT", `${path}/${id}`, {
          name,
          apps: [
            {
              app: checked.id,
              runsAs: many.map((id) => ({ kind: "account", id })),
              tools: { kind: "all" },
            },
          ],
        });
        expect(retained.status, JSON.stringify(retained.body)).toBe(200);
        expect(yield* service.checks, "many-account slots do not displace earlier targets").toEqual(
          beforeMany,
        );
      }).pipe(Effect.provide(McpClient.layer)),
    ),
  );
});
