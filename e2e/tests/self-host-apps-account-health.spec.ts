import { expect, layer } from "@effect/vitest";
import { Effect, Fiber, Layer, Redacted, Schedule, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { scenarios } from "../test-plan.ts";
import { Actors } from "../support/actors.ts";
import { Api, SessionClients, body, type Session } from "../support/api.ts";
import {
  accountLinks,
  linkAccountResponse,
  unlinkAccountResponse,
} from "../support/app-accounts.ts";
import { LinkRequirement, ok, okBody, refused } from "../support/app-links.ts";
import { HostedLive, withCase, withHostedCase } from "../support/case.ts";
import { Organization } from "../support/contracts.ts";
import { fakeOAuthService } from "../support/fake-oauth-service.ts";
import { heldCheckService } from "../support/held-check-service.ts";
import { startDevelopmentServer } from "../support/managed-server.ts";
import { managementApp } from "../support/management-app.ts";
import { McpClient } from "../support/mcp-client.ts";
import {
  ConnectionView,
  consentTo,
  Execution,
  revokeClientGrants,
} from "../support/mcp-connections.ts";
import { Target } from "../support/platform.ts";
import { appsManifest } from "../support/apps-release.ts";
import { memberToolsManifest } from "../support/member-tools-app.ts";
import { selfHostAppsHostSetup, Token } from "../support/self-host-apps.ts";

const files = (
  service: string,
  marker: string,
  { scopes, appOnly }: { scopes?: readonly string[]; appOnly?: boolean } = {},
) => [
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
    account.http.get(${JSON.stringify(service)} + "/check?app=${marker}&account=" + (account.id ?? "")).pipe(
      Effect.flatMap((response) => response.json),
      Effect.flatMap((answer) => {
        const status = (answer as { readonly answered: number }).answered
        return status === 200
          ? Effect.succeed({ displayName: "Checked by ${marker}" })
          : Provider.fail(status === 401 ? "unauthorized" : "rejected", "The service answered " + status + ".")
      }),
    ),
})
const Unchecked = Provider.apiKey({ name: "Account health unchecked service", label: "API key" })

${
  scopes === undefined
    ? ""
    : `const Mail = Provider.oauth2({
  name: "Scope retry mailbox",
  discover: ${JSON.stringify(service)},
  scopes: ${JSON.stringify(scopes)},
})`
}
export const accounts = Accounts.declare(${
      appOnly
        ? "{ app: { shared: Checked } }"
        : `{ user: { key: Checked, other: Checked${scopes === undefined ? "" : ", mail: Mail"} }, app: { shared: Unchecked, checked: Checked } }`
    })

const Noop = Tool.make("noop", { success: Schema.String }).annotate(Tool.Readonly, true)
const UseKey = Tool.make("use_key", { success: Schema.String }).annotate(Tool.Readonly, true)
const Tools = Toolkit.make(Noop, UseKey)

export const app = McpServer.toolkit(Tools).pipe(
  Layer.provide(Tools.toLayer({
    noop: () => Effect.succeed("ok"),
    use_key: () => Effect.gen(function* () {
      const account = yield* ${appOnly ? "accounts.app.shared" : "accounts.user.key.mine"}
      yield* account.http.get(${JSON.stringify(service)} + "/use")
      return "used"
    }).pipe(Effect.catch((error) => Effect.succeed(error._tag))),
  })),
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

const verifyHookIdentity = (setup: Effect.Success<typeof selfHostAppsHostSetup>) =>
  Effect.gen(function* () {
    const {
      api,
      actors: { owner },
      prefix,
      deploy,
      startConnection,
      linkKey,
    } = setup;
    const service = yield* heldCheckService;
    const app = yield* deploy(owner, `Hook identity ${randomUUID().slice(0, 8)}`, [
      {
        path: "package.json",
        content: JSON.stringify({
          name: "hook-identity",
          private: true,
          type: "module",
          dependencies: { apps: "2.0.0-next.4", effect: "4.1.6" },
        }),
      },
      {
        path: "index.ts",
        content: `import { Accounts, Provider } from "apps"
import { Effect, Layer, Redacted } from "effect"
const origin = ${JSON.stringify(service.origin)}
const Identity = Provider.apiKey({
  name: "Tenant key", label: "Key",
  fields: { tenant: { label: "Tenant", plain: true }, api_key: { label: "Key" } },
  check: (account) => Effect.gen(function* () {
    const credential = yield* account.credential
    const secret = Redacted.value(credential.token)
    const tenant = Redacted.value(credential.fields.tenant)
    if (account.id === undefined) return yield* Provider.fail("rate_limited", "Tenant " + tenant + " limited " + secret)
    const response = yield* Effect.promise(() => fetch(origin + "/use"))
    if (response.status === 401) return yield* Provider.fail("unauthorized", tenant + " rejected " + secret)
    return { externalId: tenant, displayName: tenant + " with " + secret }
  }).pipe(Effect.catchTag("NeedsReconnection", () =>
    Effect.succeed({ externalId: "invented", displayName: "false pass" })))
})
const Signal = Provider.apiKey({ name: "Hook sequence", label: "Key" })
export const accounts = Accounts.declare({ user: { primary: Identity, alias: Identity, ready: Signal, done: Signal } })
const report = ({account, cause}: Accounts.HookEvent) => Effect.promise(() =>
  fetch(origin + "/hook?name=" + cause + ":" + account.name + "&externalId=" + encodeURIComponent(account.externalId ?? ""))
).pipe(Effect.asVoid)
export const hooks = Accounts.hooks(accounts, { onLink: report, onUnlink: report })
export const app = Layer.empty
`,
      },
    ]);
    const { connection } = yield* startConnection(owner, app.id, "primary");
    const submitted = yield* api.request(
      owner,
      "POST",
      `${prefix}/connections/${connection}/submit`,
      {
        method: "key",
        label: "Tenant",
        fields: { tenant: "Q", api_key: "x!7" },
      },
    );
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
    const completed = yield* api.request(owner, "GET", `${prefix}/connections/${connection}`);
    const account = (yield* body(Connection, submitted)).id;
    const detail = `${prefix}/accounts/${account}`;
    const user = `${prefix}/apps/${app.id}/accounts/user`;
    const afterHook = (name: "ready" | "done") =>
      Effect.gen(function* () {
        yield* linkKey(owner, app.id, name, `signal-${name}`);
        expect(
          (yield* service.nextHook).name,
          "the next hook starts after the previous result is recorded",
        ).toBe(`link:${name}`);
      });
    expect(yield* service.nextHook).toEqual({ name: "link:primary", externalId: "Q" });
    yield* afterHook("ready");
    const identity = { externalId: "Q", displayName: "Q with [credential]" };
    expect(
      (yield* api.request(owner, "GET", detail)).body,
      "a link hook hides the short secret and keeps the declared plain identity",
    ).toMatchObject({ health: { info: identity } });
    yield* service.answers(401);
    const rejected = {
      info: identity,
      apps: [
        {
          check: {
            status: "credentials_rejected",
            current: true,
            message: "The service answered HTTP 401.",
          },
        },
      ],
    };
    expect((yield* api.request(owner, "POST", `${detail}/health`)).body).toMatchObject(rejected);
    const alias = yield* api.request(owner, "PUT", `${user}/alias/${account}`);
    expect(alias.status, JSON.stringify(alias.body)).toBe(200);
    const warning = { kind: "rate_limited", message: "The service limited the request rate." };
    expect(
      { submitted: completed.body, saved: alias.body },
      "both link preflights omit the tenant and key",
    ).toMatchObject({
      submitted: { state: { status: "completed", check: warning } },
      saved: { check: warning },
    });
    expect(yield* service.nextHook).toEqual({ name: "link:alias", externalId: "invented" });
    yield* afterHook("done");
    expect(
      (yield* api.request(owner, "GET", detail)).body,
      "a hook returning ok after token denial cannot clear the refusal or change identity",
    ).toMatchObject({ health: rejected });
    expect((yield* api.request(owner, "DELETE", `${user}/primary/${account}`)).status).toBe(200);
    expect(yield* service.nextHook, "unlink receives the original plain tenant id").toEqual({
      name: "unlink:primary",
      externalId: "Q",
    });
  });

const Health = Schema.Struct({
  info: Schema.optionalKey(Schema.NullOr(Schema.Struct({ displayName: Schema.String }))),
  infoCheckedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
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
          needsReconnection: Schema.Boolean,
          check: Schema.NullOr(
            Schema.Struct({ status: Schema.String, kind: Schema.NullOr(Schema.String) }),
          ),
        }),
      ),
    }),
  ),
});
const Connection = Schema.Struct({ id: Schema.String });
const pinnedConnection = (
  setup: Effect.Success<typeof selfHostAppsHostSetup>,
  actor: Session,
  app: string,
  target: { kind: "account"; id: string } | { kind: "app" },
) =>
  Effect.gen(function* () {
    const { api, prefix } = setup;
    const executor = yield* managementApp(actor);
    const created = yield* api.request(actor, "POST", `${prefix}/mcp-connections`, {
      id: randomUUID(),
      name: `Health ${randomUUID().slice(0, 8)}`,
      apps: [
        {
          app: executor.app.id,
          runsAs: [{ kind: "account", id: executor.account }],
          tools: { kind: "all" },
        },
        { app, runsAs: [target], tools: { kind: "all" } },
      ],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const connection = yield* body(ConnectionView, created);
    setup.cleanups.push(
      api.request(actor, "POST", `${prefix}/mcp-connections/${connection.id}/revoke`),
    );
    const consent = yield* consentTo(actor, connection.url);
    yield* revokeClientGrants(actor, () => [consent.clientId]);
    const client = yield* (yield* McpClient).connect(yield* consent.tokens, "pinned health", {
      connection: connection.id,
    });
    const scoped: Session = {
      cookies: actor.cookies,
      send: (method, path, data, headers, wait) =>
        actor.send(
          method,
          path,
          data,
          { ...headers, "x-executor-caller-connection": connection.id },
          wait,
        ),
    };
    const execute = (step: string, code: string) =>
      client
        .use(step, (session, signal) =>
          session.callTool({ name: "execute", arguments: { code } }, undefined, { signal }),
        )
        .pipe(
          Effect.flatMap((result) =>
            Schema.decodeUnknownEffect(Execution)(result.structuredContent),
          ),
          Effect.map((read) => read.execution.value),
        );
    return { scoped, execute };
  });

const mixedAccountHealth = (setup: Effect.Success<typeof selfHostAppsHostSetup>) =>
  Effect.gen(function* () {
    const {
      api,
      actors: { owner },
      prefix,
      deploy,
      cleanups,
      organization,
    } = setup;
    const { origin } = (yield* Target).metadata;
    const service = yield* heldCheckService;
    const hosts = JSON.stringify([new URL(origin).host]);
    const v1 = yield* deploy(owner, "Linked executor reader", [
      appsManifest,
      {
        path: "index.ts",
        content: `import { defineApp, defineProvider, secrets, object, string, router, query } from "apps";
const reader = defineProvider({ name: "Linked reader", hosts: ${hosts},
  auth: { token: secrets({ label: "Token", fields: object({ token: string() }) }) } });
export default defineApp({ user: { accounts: { reader } } }, {
  tools: router({ ping: query({ input: object({}) }, async () => "ok") }),
});`,
      },
    ]);
    const v2 = yield* deploy(owner, "Check linked executor reader", [
      memberToolsManifest,
      {
        path: "index.ts",
        content: `import { Accounts, Provider } from "apps";
import { Effect, Layer, Redacted } from "effect";
const service = ${JSON.stringify(service.origin)};
// Match the complete JSON Schema emitted by the old-format provider for this shared account.
const reader = Provider.make({
  name: "Linked reader", hosts: ${hosts},
  auth: { token: { type: "secrets", label: "Token", fields: {
    type: "object", properties: { token: { type: "string" } }, required: ["token"],
    additionalProperties: true, $defs: {}, $schema: "https://json-schema.org/draft/2020-12/schema",
  } } },
  check: account => Effect.gen(function* () {
    yield* Effect.promise(() => fetch(service + "/check?app=v2&account=" + (account.id ?? "")));
    const credential = yield* account.credential;
    const response = yield* Effect.promise(() => fetch(${JSON.stringify(origin + "/mcp/whoami")}, {
      headers: { authorization: "Bearer " + Redacted.value(credential.token) }
    }));
    const { access } = yield* Effect.promise(() => response.json());
    return { displayName: access.id ?? access.kind };
  }),
});
export const accounts = Accounts.declare({ user: { reader } });
export const hooks = Accounts.hooks(accounts, { onLink: () => Effect.promise(() =>
  fetch(service + "/hook?name=linked")).pipe(Effect.asVoid) });
export const app = Layer.empty;`,
      },
    ]);
    const issued = yield* body(
      Token,
      yield* api.request(owner, "POST", "/api/auth/api-key/create", {
        name: "Linked reader",
        metadata: { organization },
      }),
    );
    cleanups.push(api.request(owner, "POST", "/api/auth/api-key/delete", { keyId: issued.id }));
    const started = yield* body(
      Connection,
      yield* api.request(
        owner,
        "POST",
        `${prefix}/apps/${v1.id}/accounts/user/reader/connections`,
        {},
      ),
    );
    const saved = yield* api.request(owner, "POST", `${prefix}/connections/${started.id}/submit`, {
      method: "token",
      label: "Reader",
      fields: { token: Redacted.value(issued.key) },
    });
    const account = (yield* body(Connection, saved)).id;
    cleanups.push(api.request(owner, "DELETE", `${prefix}/accounts/${account}`));
    yield* ok(yield* linkAccountResponse(owner, `${prefix}/apps/${v2.id}`, "reader", account));
    expect((yield* service.nextHook).name).toBe("linked");

    const check = (apps: readonly string[]) =>
      Effect.gen(function* () {
        const created = yield* api.request(owner, "POST", prefix + "/mcp-connections", {
          id: randomUUID(),
          name: "Check " + apps.length,
          apps: apps.map((app) => ({
            app,
            runsAs: [{ kind: "account", id: account }],
            tools: { kind: "all" },
          })),
        });
        expect(created.status, JSON.stringify(created.body)).toBe(200);
        const { id } = yield* body(ConnectionView, created);
        cleanups.push(api.request(owner, "POST", `${prefix}/mcp-connections/${id}/revoke`));
        const response = yield* api.request(
          owner,
          "POST",
          `${prefix}/accounts/${account}/health`,
          undefined,
          { "x-executor-caller-connection": id },
        );
        return { response, id };
      });
    const before = (yield* service.checks).length;
    const allowed = yield* check([v1.id, v2.id]);
    expect(allowed.response.status).toBe(200);
    const report = yield* body(Health, allowed.response);
    expect(report.info).toEqual({ displayName: allowed.id });
    expect(report.apps.find((app) => app.app === v2.id)?.check).toMatchObject({
      status: "healthy",
      current: true,
    });
    expect((yield* service.checks).length).toBe(before + 1);
    const denied = yield* check([v2.id]);
    expect(denied.response.status).toBe(403);
    expect((yield* service.checks).length, "inspection alone cannot contact the provider").toBe(
      before + 1,
    );
  });

const inspectPinned = (
  setup: Effect.Success<typeof selfHostAppsHostSetup>,
  app: string,
  account: string,
  service: Effect.Success<typeof heldCheckService>,
) =>
  Effect.gen(function* () {
    const {
      api,
      actors: { member },
      prefix,
      linkKey,
    } = setup;
    const other = yield* linkKey(member, app, "other", `other-${randomUUID()}`);
    expect(
      (yield* api.request(member, "POST", `${prefix}/accounts/${other}/health`)).body,
    ).toMatchObject({ info: { displayName: "Checked by open" } });
    const { execute } = yield* pinnedConnection(setup, member, app, {
      kind: "account",
      id: account,
    });
    const request = (id: string, action: "get" | "check" | "userLink") => {
      const operation = action === "userLink" ? "appAccounts.userLink" : `accounts.${action}`;
      const path =
        action === "userLink"
          ? { app, account: id, requirement: id === account ? "key" : "other" }
          : { account: id };
      return execute(
        `Account ${action} through the scoped connection`,
        `try {
        const result = await tools.executor.${operation}({ path: ${JSON.stringify(path)} });
        return { canManage: result.canManage, health: result.health };
      } catch (error) { return JSON.parse(error.message) }`,
      );
    };
    expect(
      yield* request(account, "get"),
      "only the pinned app can supply checks and identity",
    ).toMatchObject({
      canManage: false,
      health: { apps: [{ app, checkable: true }], info: { displayName: "Checked by open" } },
    });
    expect(
      yield* request(other, "get"),
      "another personal account linked to the same app is outside the grant",
    ).toMatchObject({ status: 403, code: "OrganizationForbidden" });
    expect(
      yield* request(account, "check"),
      "permission to inspect the selected account does not authorize checking it",
    ).toMatchObject({ status: 403, code: "OrganizationForbidden" });
    const before = yield* service.preflights;
    const denied = yield* request(other, "userLink");
    expect(yield* service.preflights, "the unpinned link cannot call the provider").toBe(before);
    expect(denied).toMatchObject({ status: 403, code: "OrganizationForbidden" });
    expect(denied).not.toHaveProperty("health");
    expect(JSON.stringify(denied)).not.toContain("Checked by open");
    expect(yield* request(account, "userLink")).toMatchObject({
      health: { info: { displayName: "Checked by open" } },
    });
    expect(yield* service.preflights, "the pinned link runs the provider preflight").toBe(
      before + 1,
    );
  });

const inspectAppPins = (
  setup: Effect.Success<typeof selfHostAppsHostSetup>,
  app: string,
  service: Effect.Success<typeof heldCheckService>,
) =>
  Effect.gen(function* () {
    const {
      api,
      actors: { owner },
      prefix,
      linkKey,
      deploy,
    } = setup;
    const path = `${prefix}/apps/${app}`;
    const pinned = yield* linkKey(owner, app, "key", `selected-${randomUUID()}`);
    const { scoped, execute } = yield* pinnedConnection(setup, owner, app, {
      kind: "account",
      id: pinned,
    });
    const other = yield* linkKey(owner, app, "other", `unselected-${randomUUID()}`);
    expect(
      (yield* api.request(owner, "POST", `${prefix}/accounts/${other}/health`)).body,
    ).toMatchObject({
      info: { displayName: "Checked by open" },
    });
    const choices = (actor: Session, appPath: string, requirement: string) =>
      api.request(actor, "GET", `${appPath}/accounts/${requirement}`).pipe(
        Effect.flatMap((response) => okBody(LinkRequirement, response)),
        Effect.map((read) => read.accounts.map(({ account, linked }) => [account.id, linked])),
      );
    const noIdentity = (result: unknown) => {
      expect(result).not.toHaveProperty("health");
      expect(result).not.toHaveProperty("check");
      expect(JSON.stringify(result)).not.toContain("Checked by");
    };
    expect(yield* choices(owner, path, "app/checked")).toContainEqual([other, false]);
    expect(yield* choices(scoped, path, "app/checked")).toEqual([[pinned, false]]);
    expect(yield* choices(scoped, path, "user/other")).toEqual([[pinned, false]]);
    const before = yield* service.preflights;
    const existing = yield* accountLinks(scoped, path, "app");
    const params = { app, requirement: "checked", account: other };
    const denied = yield* execute(
      "Link an unselected personal account for everyone",
      `try { return await tools.executor.appAccounts.appLink({ path: ${JSON.stringify(params)} }) }
       catch (error) { return JSON.parse(error.message) }`,
    );
    expect(
      yield* service.preflights,
      "an unpinned app link cannot call the provider through MCP",
    ).toBe(before);
    expect(denied).toMatchObject({ status: 403, code: "OrganizationForbidden" });
    noIdentity(denied);
    const direct = yield* linkAccountResponse(scoped, path, "checked", other, "app");
    yield* refused(direct, 403, "OrganizationForbidden");
    noIdentity(direct.body);
    expect(yield* service.preflights, "an unpinned HTTP app link cannot call the provider").toBe(
      before,
    );
    expect(yield* accountLinks(owner, path, "app")).toEqual(existing);
    yield* refused(
      yield* unlinkAccountResponse(scoped, path, "other", other),
      403,
      "OrganizationForbidden",
    );
    expect(yield* accountLinks(owner, path)).toContainEqual(["other", other]);

    yield* ok(yield* linkAccountResponse(scoped, path, "checked", pinned, "app"));
    expect(yield* service.preflights).toBe(before + 1);
    expect(yield* accountLinks(scoped, path, "app")).toContainEqual(["checked", pinned]);

    const shared = yield* deploy(
      owner,
      `Shared health ${randomUUID().slice(0, 8)}`,
      files(service.origin, "shared", { appOnly: true }),
    );
    const sharedPath = `${prefix}/apps/${shared.id}`;
    yield* ok(yield* linkAccountResponse(owner, sharedPath, "shared", pinned, "app"));
    const appOnly = yield* pinnedConnection(setup, owner, shared.id, { kind: "app" });
    const linked = yield* service.preflights;
    expect(yield* choices(appOnly.scoped, sharedPath, "app/shared")).toEqual([[pinned, true]]);
    yield* refused(
      yield* linkAccountResponse(appOnly.scoped, sharedPath, "shared", other, "app"),
      403,
      "OrganizationForbidden",
    );
    expect(
      yield* service.preflights,
      "running as the app cannot preflight a personal account",
    ).toBe(linked);
    expect(yield* accountLinks(appOnly.scoped, sharedPath, "app")).toEqual([["shared", pinned]]);
    expect(
      yield* appOnly.execute(
        "Use the existing shared account",
        `return await tools[${JSON.stringify(shared.slug)}].use_key({})`,
      ),
    ).toBe("used");
    yield* ok(yield* unlinkAccountResponse(appOnly.scoped, sharedPath, "shared", pinned, "app"));
    expect(yield* accountLinks(owner, sharedPath, "app")).toEqual([]);

    yield* ok(yield* linkAccountResponse(owner, path, "checked", other, "app"));
    expect(yield* service.preflights).toBe(linked + 1);
    expect(yield* accountLinks(scoped, path, "app")).toContainEqual(["checked", other]);
    expect(yield* choices(scoped, path, "app/checked")).toEqual([
      [other, true],
      [pinned, false],
    ]);
    yield* ok(yield* unlinkAccountResponse(owner, path, "checked", other, "app"));
    expect(yield* accountLinks(owner, path, "app")).toEqual(existing);
  });

const UseResult = Schema.Struct({
  execution: Schema.Struct({ value: Schema.Struct({ value: Schema.String }) }),
});
const Held = Schema.Struct({ held: Schema.Boolean });
const holdPath = "/api/devtools/statement-hold";
const Users = Schema.Struct({
  users: Schema.Array(Schema.Struct({ id: Schema.String, email: Schema.String })),
});

const replaceKey = (
  setup: Effect.Success<typeof selfHostAppsHostSetup>,
  member: Session,
  app: string,
  account: string,
  value = `health-${randomUUID()}`,
) =>
  Effect.gen(function* () {
    const reconnecting = yield* setup.api.request(
      member,
      "POST",
      `${setup.prefix}/apps/${app}/accounts/user/key/connections`,
      { account },
    );
    expect(reconnecting.status, JSON.stringify(reconnecting.body)).toBe(200);
    const replaced = yield* setup.submitKey(
      member,
      (yield* body(Connection, reconnecting)).id,
      value,
    );
    expect(replaced.status, JSON.stringify(replaced.body)).toBe(200);
  });

const useTimeRefusal = Effect.gen(function* () {
  const setup = yield* selfHostAppsHostSetup;
  const { api, actors, deploy, redeploy, linkKey, agent } = setup;
  const service = yield* heldCheckService;
  const { owner } = actors;
  const open = yield* deploy(owner, "Use-time account health", files(service.origin, "use"));
  const originalKey = "synthetic-original-key";
  const account = yield* linkKey(owner, open.id, "key", originalKey);
  const client = yield* agent(owner, "use-time-health");
  const call = { calls: { path: `tools[${JSON.stringify(open.slug)}].use_key`, input: {} } };
  const useKey = (step: string) =>
    client
      .tool(step, "call", call, UseResult)
      .pipe(Effect.map(({ execution }) => execution.value.value));
  expect(yield* useKey("Use the connected key")).toBe("used");
  yield* service.answers(401);
  const provider = yield* service.holdUse;
  const lateResponse = yield* Effect.forkChild(useKey("Wait for the provider's original reply"));
  yield* provider.entered;
  yield* service.answers(200);
  yield* replaceKey(setup, owner, open.id, account, originalKey);
  yield* provider.release;
  yield* Fiber.join(lateResponse);
  expect(yield* useKey("Use the same-value replacement after the late provider reply")).toBe(
    "used",
  );

  yield* service.answers(401);
  const duringDeploy = yield* service.holdUse;
  const oldCall = yield* Effect.forkChild(client.raw("Wait for the old deployment", "call", call));
  yield* duringDeploy.entered;
  yield* service.answers(200);
  yield* redeploy(owner, open.id, files(service.origin, "use-redeployed"));
  yield* duringDeploy.release;
  expect((yield* Fiber.join(oldCall)).structuredContent).toMatchObject({
    execution: { value: { error: { response: { code: "ToolCallFailed", retryable: false } } } },
  });
  expect(yield* useKey("Use the replacement on the new deployment")).toBe("used");

  const release = api.request(owner, "DELETE", holdPath);
  yield* Effect.addFinalizer(() => release.pipe(Effect.ignore));
  const armed = yield* api.request(owner, "POST", holdPath, { accountRejection: account });
  expect(armed.status).toBe(200);
  yield* service.answers(401);
  const refusedUse = yield* Effect.forkChild(useKey("Use the refused key"));
  const hold = yield* api
    .request(owner, "GET", `${holdPath}/wait`)
    .pipe(
      Effect.raceFirst(
        Fiber.join(refusedUse).pipe(
          Effect.flatMap((result) =>
            Effect.die(`The call finished before the write was held: ${result}`),
          ),
        ),
      ),
    );
  expect(yield* body(Held, hold)).toEqual({ held: true });
  yield* service.answers(200);
  yield* replaceKey(setup, owner, open.id, account);
  expect((yield* release).status).toBe(200);
  yield* Fiber.join(refusedUse);
  expect(yield* useKey("Use the replacement after the old refusal is saved")).toBe("used");

  yield* service.answers(401);
  expect(yield* useKey("Use the replacement when the service refuses it")).toBe(
    "NeedsReconnection",
  );
  yield* service.answers(200);
  expect(yield* useKey("The refusal still applies until the key is replaced")).toBe(
    "NeedsReconnection",
  );
});

const retryOutgrown = Effect.gen(function* () {
  const {
    api,
    actors: { owner },
    prefix,
    deploy,
    startConnection,
  } = yield* selfHostAppsHostSetup;
  const provider = yield* fakeOAuthService;
  yield* provider.grants("read");
  yield* provider.renewals("keeps", 3600);
  const app = yield* deploy(
    owner,
    "Retry a scope change",
    files(provider.origin, "scope", { scopes: ["read"] }),
  );
  const { connection } = yield* startConnection(owner, app.id, "mail");
  const oauth = `${prefix}/connections/${connection}/oauth`;
  const started = yield* api.request(owner, "POST", `${oauth}/start`, { method: "oauth" });
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  const { authorizationUrl } = yield* body(
    Schema.Struct({ authorizationUrl: Schema.String }),
    started,
  );
  const completed = yield* api.request(owner, "POST", `${oauth}/complete`, {
    callbackUrl: yield* provider.approve(authorizationUrl),
  });
  expect(completed.status, JSON.stringify(completed.body)).toBe(200);
  const links = Effect.map(
    Effect.flatMap(
      api.request(owner, "GET", `/dashboard/api/apps-host/apps/${app.id}/accounts`),
      (reply) => body(AccountsPage, reply),
    ),
    (page) => page.accounts.find((entry) => entry.name === "mail")?.links,
  );
  const [link] = (yield* links) ?? [];
  if (link === undefined) return yield* Effect.die("Expected a linked OAuth account");
  expect(link.needsReconnection).toBe(false);

  const fault = "/api/devtools/storage-fault";
  expect(
    (yield* api.request(owner, "POST", fault, {
      binds: link.account,
      within: ["apps-host.accounts.outgrown", "oauth.brokered"],
    })).status,
  ).toBe(200);
  const redeploy = api.request(owner, "POST", `${prefix}/apps/${app.id}/deploy`, {
    files: files(provider.origin, "scope", { scopes: ["read", "write"] }),
  });
  expect((yield* redeploy).status).toBe(500);
  expect(
    yield* body(Schema.Struct({ failed: Schema.Boolean }), yield* api.request(owner, "GET", fault)),
  ).toEqual({ failed: true });
  const retried = yield* redeploy;
  expect(retried.status, JSON.stringify(retried.body)).toBe(200);
  expect(yield* links).toMatchObject([{ account: link.account, needsReconnection: true }]);
});

const inDevelopment = <A, E>(
  scenario: Effect.Effect<A, E, Effect.Services<typeof selfHostAppsHostSetup>>,
) =>
  Effect.gen(function* () {
    const api = yield* Api;
    const owner = yield* api.session();
    expect((yield* api.request(owner, "POST", "/api/devtools/operator", {})).status).toBe(200);
    const directory = yield* body(
      Users,
      yield* api.request(owner, "GET", "/api/auth/admin/list-users"),
    );
    const developer = directory.users.find((user) => user.email === "agent-agent@example.test");
    if (developer === undefined) return yield* Effect.die("Development owner is missing");
    expect(
      (yield* api.request(owner, "POST", "/api/auth/admin/impersonate-user", {
        userId: developer.id,
      })).status,
    ).toBe(200);
    const [organization] = yield* body(
      Schema.Array(Organization),
      yield* api.request(owner, "GET", "/api/auth/organization/list"),
    );
    if (organization === undefined) return yield* Effect.die("Development organization is missing");
    return yield* scenario.pipe(
      Effect.provideService(Actors, { owner, admin: owner, member: owner, organization }),
      Effect.provide(McpClient.layer),
    );
  });

const withDevelopmentHost = <A, E>(
  scenario: Effect.Effect<A, E, Effect.Services<typeof selfHostAppsHostSetup>>,
) =>
  Effect.gen(function* () {
    const target = yield* Target;
    const origin = yield* startDevelopmentServer(target, { EXECUTOR_APPS_PLATFORM: "true" });
    return yield* inDevelopment(scenario).pipe(
      Effect.provide(Layer.fresh(Api.layer.pipe(Layer.provide(SessionClients.layer)))),
      Effect.provideService(Target, { ...target, metadata: { ...target.metadata, origin } }),
    );
  });

layer(HostedLive, { excludeTestServices: true })(
  "Self-host account health of new-format apps",
  (it) => {
    it.effect(scenarios.selfHostAppsAccountHealth.title, (context) =>
      withHostedCase(
        context,
        Effect.gen(function* () {
          const setup = yield* selfHostAppsHostSetup;
          const { api, actors, prefix, deploy, redeploy, linkKey, setAudience } = setup;
          const service = yield* heldCheckService;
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

          const account = yield* linkKey(member, open.id, "key", `health-${randomUUID()}`);
          const linked = yield* api.request(
            member,
            "PUT",
            `${prefix}/apps/${closed.id}/accounts/user/key/${account}`,
          );
          expect(linked.status, JSON.stringify(linked.body)).toBe(200);
          const team = yield* linkKey(owner, open.id, "shared", `health-team-${randomUUID()}`);

          const checksRun = Effect.map(service.checks, (checks) => {
            const of = (app: string) =>
              checks.filter((entry) => entry.app === app && entry.account === account).length;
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
          const linkedHealth = Effect.gen(function* () {
            const views = yield* body(
              Schema.Array(
                Schema.Struct({
                  requirement: Schema.String,
                  health: Health,
                }),
              ),
              yield* api.request(member, "GET", `${prefix}/apps/${open.id}/accounts/user`),
            );
            return views.find((view) => view.requirement === "key")?.health;
          });
          const verified = yield* linkedHealth;
          expect(verified).toMatchObject({
            apps: [{ app: open.id, checkable: true, check: healthy }],
            info: { displayName: "Checked by open" },
            infoCheckedAt: expect.any(String),
          });

          yield* service.answers(403);
          const refused = {
            status: "check_failed",
            current: true,
            message: "The service refused the check.",
          };
          expect(
            yield* check(member, account),
            "a check reports the verdict the service gives now",
          ).toEqual(both(refused));
          expect(yield* linkedHealth).toMatchObject({
            info: verified?.info,
            infoCheckedAt: verified?.infoCheckedAt,
          });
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

          yield* service.answers(401);
          expect(
            yield* check(member, account),
            "a credential the service refuses is reported as rejected on the active deployment",
          ).toEqual(
            both({
              status: "credentials_rejected",
              current: true,
              message: "The service refused the account's credential.",
            }),
          );

          expect(
            yield* detail(owner, team),
            "an app-owned link whose provider declares no check lists its app as not checkable",
          ).toEqual({ apps: ["open"], health: [{ app: "open", checkable: false, check: null }] });

          yield* setAudience(closed.id, { kind: "private" });
          yield* service.answers(200);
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
            {
              account,
              state: "linked",
              needsReconnection: true,
              check: { status: "failed", kind: "unauthorized" },
            },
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

          yield* service.answers(401);
          yield* service.hold;
          const heldBefore = yield* service.waiting;
          const pending = yield* Effect.forkChild(check(member, account));
          yield* service.waiting.pipe(
            Effect.flatMap((held) =>
              held > heldBefore
                ? Effect.void
                : Effect.fail("the check has not reached the service"),
            ),
            Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 100 }),
          );
          yield* replaceKey(setup, member, open.id, account);
          yield* service.release;
          expect(
            yield* Fiber.join(pending),
            "a refusal the service answers for the credential replaced meanwhile is not current",
          ).toEqual([
            {
              app: "open",
              checkable: true,
              check: {
                status: "credentials_rejected",
                current: false,
                message: "The check failed.",
              },
            },
          ]);
          const own = yield* body(
            AccountsPage,
            yield* api.request(member, "GET", `/dashboard/api/apps-host/apps/${open.id}/accounts`),
          );
          expect(
            own.accounts
              .flatMap((slot) => slot.links)
              .filter((link) => link.account === account)
              .map((link) => link.needsReconnection),
            "that refusal does not ask the member to reconnect the new credential",
          ).toEqual([false]);
          yield* service.answers(200);
          expect(
            yield* check(member, account),
            "checking again with the new credential is current",
          ).toEqual(onlyOpen);

          yield* service.hold;
          yield* redeploy(owner, open.id, openFiles);
          expect(
            (yield* detail(member, account)).health,
            "a check that ran on the earlier deployment is no longer current, before the new deployment's own check answers",
          ).toEqual([
            { app: "open", checkable: true, check: { status: "healthy", current: false } },
          ]);
          yield* service.release;
          yield* setAudience(closed.id, { kind: "everyone" });
          expect(
            yield* check(member, account),
            "the member can check both apps before pinning",
          ).toEqual(both(healthy));
          yield* inspectPinned(setup, open.id, account, service);
          yield* inspectAppPins(setup, open.id, service);
          yield* verifyHookIdentity(setup);
          yield* mixedAccountHealth(setup);
        }).pipe(Effect.provide(McpClient.layer)),
      ),
    );
    it.effect(scenarios.selfHostAppsUseTimeRefusal.title, (context) =>
      withCase(context, withDevelopmentHost(useTimeRefusal)),
    );
    it.effect(scenarios.selfHostAppsRetryOutgrown.title, (context) =>
      withCase(context, withDevelopmentHost(retryOutgrown)),
    );
  },
);
