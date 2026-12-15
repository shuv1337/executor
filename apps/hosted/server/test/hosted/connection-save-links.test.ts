import { expect } from "@effect/vitest";
import { HostedApi } from "@executor-js/hosted-server/contracts";
import { OrganizationId } from "@executor-js/hosted-server/organization";
import { hostedTestHostWithApps, tests } from "@executor-js/lab";
import { Effect, Redacted, Schema } from "effect";
import { HttpClientRequest } from "effect/http";
import declarations from "./connection-save-links.verifies.ts";

const source = `import { defineApp, defineProvider, object, query, router, secrets, string } from "apps";
const service = defineProvider({
  name: "Connection test service",
  auth: { key: secrets({ label: "Key", fields: object({ token: string() }) }) },
});
export default defineApp({ user: { accounts: { service, second: service } } }, async ctx => ({
  tools: router({
    who: query({ input: object({}), description: "Report the accounts in use" },
      async () => [ctx.user.accounts.service.id, ctx.user.accounts.second.id]),
  }),
}));`;

tests(declarations, {
  "keeps-links-on-refusal": () =>
    Effect.gen(function* () {
      const host = yield* hostedTestHostWithApps;
      const api = yield* host.api(HostedApi);
      const organization = yield* Schema.decodeUnknownEffect(OrganizationId)(host.organization.id);
      const release = yield* api.framework.release({ params: { organization } });
      const app = yield* api.apps.deploy({
        params: { organization },
        payload: {
          name: "Connection accounts",
          files: [
            { path: "index.ts", content: source },
            {
              path: "package.json",
              content: JSON.stringify({ type: "module", dependencies: { apps: release.version } }),
            },
          ],
        },
      });
      const params = { organization, app: app.id };
      const connect = (label: string) =>
        Effect.gen(function* () {
          const connection = yield* api.appAccounts.userConnect({
            params: { ...params, requirement: "service" },
            payload: {},
          });
          return yield* api.accounts.submit({
            params: { organization, connection: connection.id },
            payload: { method: "key", label, fields: Redacted.make({ token: "fixture-" + label }) },
          });
        });
      const b = yield* connect("B");
      const c = yield* connect("C");
      const a = yield* connect("A");
      const http = yield* host.http();
      const agent = yield* host.http({ credential: "none" });
      const prefix = `/api/organizations/${organization}`;
      const path = `${prefix}/mcp-connections`;
      const id = app.id;
      const name = "Pinned account";
      const runsAs = (...accounts: (typeof a)[]) => ({
        app: app.id,
        runsAs: accounts.map((account) => ({ kind: "account", id: account.id })),
        tools: { kind: "all" },
      });
      const create = (payload: unknown) =>
        http.execute(HttpClientRequest.post(path).pipe(HttpClientRequest.bodyJsonUnsafe(payload)));
      const update = (apps: readonly unknown[]) =>
        http.execute(
          HttpClientRequest.put(`${path}/${id}`).pipe(
            HttpClientRequest.bodyJsonUnsafe({ name, apps }),
          ),
        );
      const linked = api.appAccounts
        .userList({ params })
        .pipe(
          Effect.map((links) => links.map((link) => [link.requirement, link.account.label]).sort()),
        );
      const checkConnection = (account: typeof a) =>
        Effect.gen(function* () {
          expect(yield* linked).toEqual([
            ["second", account.label],
            ["service", account.label],
          ]);
          const result = yield* agent.execute(
            HttpClientRequest.post(`${prefix}/apps/${app.id}/tools/call`).pipe(
              HttpClientRequest.bearerToken(Redacted.value(host.administratorCredential)),
              HttpClientRequest.setHeader("x-executor-caller-connection", id),
              HttpClientRequest.bodyJsonUnsafe({ tool: "who", input: {} }),
            ),
          );
          expect(result.status).toBe(200);
          expect(host.normaliser.value(yield* result.json)).toEqual(
            host.normaliser.value([account.id, account.id]),
          );
        });

      expect(yield* linked).toEqual([["service", "A"]]);
      const original = { id, name, apps: [runsAs(a)] };
      expect((yield* create(original)).status).toBe(200);
      const conflict = yield* create({ ...original, apps: [runsAs(b)] });
      expect(conflict.status).toBe(409);
      expect(yield* conflict.json).toMatchObject({ _tag: "ConnectionIdTaken" });
      yield* checkConnection(a);

      const missing = { app: "app_unavailable", runsAs: [{ kind: "app" }], tools: { kind: "all" } };
      const invalid = [runsAs(b, c), missing];
      for (const save of [update(invalid), create({ id: `new-${id}`, name, apps: invalid })]) {
        const refused = yield* save;
        expect(refused.status).toBe(400);
        expect(yield* refused.json).toMatchObject({
          _tag: "ConnectionAccessInvalid",
          app: missing.app,
          reason: "app",
        });
        yield* checkConnection(a);
      }

      const mode = yield* create({ ...original, toolMode: "per-app" });
      expect(mode.status).toBe(409);
      expect(yield* mode.json).toMatchObject({ _tag: "ConnectionIdTaken" });
      expect((yield* create(original)).status).toBe(200);
      expect((yield* create({ ...original, toolMode: "optimized" })).status).toBe(200);
      expect((yield* update([runsAs(b)])).status).toBe(200);
      yield* checkConnection(b);

      const reusable = { id: `revive-${id}`, name, apps: [runsAs(b)] };
      expect((yield* create({ ...reusable, toolMode: "per-app" })).status).toBe(200);
      for (const input of [reusable, { ...reusable, toolMode: "all-tools" }]) {
        const revoked = yield* http.execute(
          HttpClientRequest.post(`${path}/${reusable.id}/revoke`),
        );
        expect(revoked.status).toBe(200);
        const revived = yield* create(input);
        expect(revived.status).toBe(200);
        expect(yield* revived.json).toMatchObject({
          toolMode: "toolMode" in input ? input.toolMode : "optimized",
        });
        expect((yield* create(input)).status).toBe(200);
      }
    }),
});
