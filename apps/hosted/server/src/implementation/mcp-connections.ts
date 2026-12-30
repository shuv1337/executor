import { isToolSelectionSubset } from "@executor-js/authorization";
import {
  ConnectionAccessInvalid,
  ConnectionId,
  ConnectionNotFound,
  connectionPermissions,
  type Connection,
  type ConnectionApp,
  type ConnectionPolicy,
} from "@executor-js/mcp-auth/connections";
import { mcpResource } from "@executor-js/mcp-auth";
import { appsHostAgentAccounts, type AgentAccounts } from "@executor-js/apps-host/portable";
import {
  callerConnectionHeader,
  CurrentCaller,
  NewFormatAppAccounts,
  accountNeeds,
  hasDeclaredAccounts,
  StorageHost,
  type AccountId,
  type AppId,
  type Executor,
} from "@executor-js/sdk/core";
import { Effect, Option, Schema } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { HttpServerRequest } from "effect/http";
import { HostedApi } from "../contracts/api.ts";
import { AuthenticationUnavailable, CurrentPrincipal, CurrentUserId } from "../contracts/auth.ts";
import { HostedExecutor } from "../contracts/executor.ts";
import { McpAuthentication, McpOAuthServer, type McpConnectionStore } from "../contracts/mcp.ts";
import { CurrentOrganization, OrganizationForbidden } from "../contracts/organization.ts";
import { ScheduleWakeup } from "../contracts/schedules.ts";
import { checkAccounts, currentOwner, usableApp } from "./access.ts";
import { addLink, linkedAccounts, lockAppLinks } from "./app-accounts.ts";
import {
  lockCurrentActor,
  policyDatabase,
  requireAccountOwner,
  requireAccountOwnerAs,
  requireAppAccessAs,
} from "./resource-policy.ts";

import { audited } from "./security-audit.ts";
import {
  revokeHostedRememberedApprovalsForConnection,
  revokeHostedRememberedApprovalsForGrant,
} from "./remembered-approvals.ts";

const owner = Effect.gen(function* () {
  const organization = yield* CurrentOrganization;
  const userId = yield* CurrentUserId;
  if (userId === undefined) return yield* new OrganizationForbidden();
  return { userId, resource: organization.organization };
});

const manager = (
  action: "list" | "create" | "update" | "revoke" | "mint-key" | "list-keys" | "revoke-key",
  connection?: string,
) =>
  Effect.gen(function* () {
    const current = yield* owner;
    const person = yield* Effect.serviceOption(CurrentPrincipal);

    if (
      Option.isNone(person) &&
      (action === "create" || action === "update" || action === "revoke")
    )
      yield* Effect.logInfo("MCP connection changed with an API credential").pipe(
        Effect.annotateLogs({
          "executor.audit": "mcp-connection",
          "executor.audit.action": action,
          "executor.user.id": current.userId,
          "executor.organization.id": current.resource,
          ...(connection === undefined ? {} : { "executor.mcp.connection": connection }),
          ...(yield* callerAudit),
        }),
      );
    return current;
  });

const callingConnection = (auth: { readonly connections: McpConnectionStore }) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const header = new Headers(request.headers).get(callerConnectionHeader);
    if (header === null) return undefined;
    const id = yield* Schema.decodeUnknownEffect(ConnectionId)(header).pipe(
      Effect.mapError(() => new OrganizationForbidden()),
    );
    const current = yield* owner;
    const found = (yield* auth.connections.list(current)).find(
      (connection) => connection.id === id,
    );
    if (found === undefined) return yield* new OrganizationForbidden();
    return found;
  });

const connectionMayManage = (policy: ConnectionPolicy) =>
  policy.apps.length > 0 &&
  policy.apps.every(
    (app) => app.tools.kind === "all" && (app.events === undefined || app.events.kind === "all"),
  );

const withinCallingConnection = (caller: ConnectionPolicy, next: ConnectionPolicy) =>
  isToolSelectionSubset(
    { kind: "tools", apps: connectionPermissions(caller) },
    { kind: "tools", apps: connectionPermissions(next) },
  );

const requireCallingScope = (caller: Connection | undefined, next?: ConnectionPolicy) =>
  Effect.gen(function* () {
    if (caller === undefined) return;
    if (!connectionMayManage(caller.policy)) return yield* new OrganizationForbidden();
    if (next !== undefined && !withinCallingConnection(caller.policy, next))
      return yield* new OrganizationForbidden();
  });

const callerAudit = Effect.gen(function* () {
  const caller = Option.getOrUndefined(yield* Effect.serviceOption(CurrentCaller));
  const request = yield* HttpServerRequest.HttpServerRequest;
  const connection = new Headers(request.headers).get(callerConnectionHeader);
  return {
    ...(caller === undefined ? {} : { "executor.caller.kind": caller.kind }),
    ...(connection === null || connection === ""
      ? {}
      : { "executor.mcp.caller_connection": connection }),
  };
});

interface LegacyLink {
  readonly app: AppId;
  readonly requirement: string;
  readonly account: AccountId;
}

type NewFormatLink = Parameters<AgentAccounts["check"]>[0] & { readonly alreadyLinked: boolean };

interface LinkPlan {
  readonly legacy: readonly LegacyLink[];
  readonly newFormat: readonly NewFormatLink[];
}

const invalid = (app: AppId, reason: ConnectionAccessInvalid["reason"]) =>
  new ConnectionAccessInvalid({ app, reason });

const isLinked = (links: AgentAccounts, input: Parameters<AgentAccounts["check"]>[0]) =>
  links
    .links({
      app: input.app.id,
      owner: { kind: "user", userId: input.subject },
      requirement: input.requirement,
    })
    .pipe(Effect.map((current) => current.some((link) => link.account === input.account)));

const validatePolicy = (executor: Executor, userId: string, apps: readonly ConnectionApp[]) =>
  Effect.gen(function* () {
    const organizationOwner = yield* currentOwner;
    const legacy: LegacyLink[] = [];
    const newFormat: NewFormatLink[] = [];
    const platform = appsHostAgentAccounts(executor);
    for (const input of apps) {
      const app = yield* usableApp(executor, organizationOwner, input.app).pipe(
        Effect.catchTags({
          AppNotFound: () => invalid(input.app, "app"),
          OrganizationForbidden: () => invalid(input.app, "app"),
        }),
      );
      const needs = accountNeeds(app).filter((need) => need.scope === "user");
      const declared = hasDeclaredAccounts(app);
      const links = declared ? platform : undefined;
      if (declared && needs.length > 0 && input.runsAs.some((target) => target.kind === "app"))
        return yield* invalid(app.id, "target");
      const many =
        links !== undefined && input.runsAs.length > 1
          ? yield* links.manyRequirements(app.id)
          : undefined;
      const planned = new Map<string, AccountId>();
      const invalidAccount = () => invalid(app.id, "account");
      for (const target of input.runsAs) {
        if (target.kind === "app") {
          if (needs.some((need) => need.cardinality === "one"))
            return yield* invalid(app.id, "target");
          continue;
        }
        if (declared && links === undefined)
          return yield* new NewFormatAppAccounts({ app: app.id });
        const account = yield* executor.accounts
          .get({ owner: organizationOwner, account: target.id })
          .pipe(Effect.catchTag("AccountNotFound", invalidAccount));
        const matching = needs.filter((need) => need.provider === account.provider);
        if (matching.length === 0) return yield* invalidAccount();
        yield* checkAccounts(organizationOwner, { account: account.id }).pipe(
          Effect.catchTags({
            OrganizationForbidden: invalidAccount,
            AccountNotFound: invalidAccount,
          }),
        );
        yield* requireAccountOwner(account.id).pipe(
          Effect.catchTag("OrganizationForbidden", invalidAccount),
        );
        for (const need of matching) {
          if (links === undefined) {
            legacy.push({ app: app.id, requirement: need.name, account: account.id });
            continue;
          }
          const link = {
            app: { id: app.id, owner: app.owner },
            requirement: need.name,
            account: account.id,
            subject: userId,
          };
          const previous = planned.get(need.name);
          const alreadyLinked =
            previous === undefined ? yield* isLinked(links, link) : previous === account.id;
          if (!many?.has(need.name)) planned.set(need.name, account.id);
          newFormat.push({ ...link, alreadyLinked });
        }
      }
    }
    if (platform !== undefined) {
      for (const entry of newFormat) {
        if (entry.alreadyLinked) continue;
        yield* platform
          .check(entry)
          .pipe(Effect.catchTag("AccountCheckRefused", () => invalid(entry.app.id, "account")));
      }
    }
    return { policy: { apps }, plan: { legacy, newFormat } };
  });

const applyLegacyLinks = (executor: Executor, userId: string, entries: readonly LegacyLink[]) =>
  Effect.gen(function* () {
    const first = entries[0];
    if (first === undefined) return;
    const sql = yield* policyDatabase;
    const changed = yield* executor[StorageHost].transaction(
      Effect.gen(function* () {
        const apps = [...new Set(entries.map((entry) => entry.app))].sort();
        for (const app of apps) yield* lockAppLinks(sql, app);
        const actor = yield* lockCurrentActor.pipe(
          Effect.catchTag("OrganizationForbidden", () => invalid(first.app, "app")),
        );
        for (const app of apps)
          yield* requireAppAccessAs(actor, app, "use").pipe(
            Effect.catchTag("OrganizationForbidden", () => invalid(app, "app")),
          );
        let changed = false;
        for (const entry of entries) {
          const invalidAccount = () => invalid(entry.app, "account");
          yield* requireAccountOwnerAs(actor, entry.account).pipe(
            Effect.catchTag("OrganizationForbidden", invalidAccount),
          );
          const current = yield* linkedAccounts(sql, { subject: userId, apps: [entry.app] });
          if (
            current.some(
              (link) => link.requirement === entry.requirement && link.id === entry.account,
            )
          )
            continue;
          const added = yield* addLink(sql, executor.webhooks, {
            ...entry,
            subject: userId,
            linkedBy: userId,
          }).pipe(
            Effect.catchTags({
              RequirementMismatch: invalidAccount,
              AccountNotFound: invalidAccount,
            }),
          );
          if (added) changed = true;
        }
        return changed;
      }),
    );
    if (changed) yield* Effect.flatten(ScheduleWakeup);
  });

const applyLinks = (executor: Executor, userId: string, plan: LinkPlan) =>
  Effect.gen(function* () {
    yield* applyLegacyLinks(executor, userId, plan.legacy);
    const links = appsHostAgentAccounts(executor);
    for (const entry of plan.newFormat.toSorted((a, b) =>
      a.app.id < b.app.id ? -1 : a.app.id > b.app.id ? 1 : 0,
    )) {
      if (links === undefined) return yield* new NewFormatAppAccounts({ app: entry.app.id });
      if (yield* isLinked(links, entry)) continue;
      const invalidAccount = () => invalid(entry.app.id, "account");
      if (entry.alreadyLinked) {
        yield* links.link(entry).pipe(
          Effect.catchTags({
            AccountCheckRefused: invalidAccount,
            AccountConnectionRefused: invalidAccount,
          }),
        );
      } else {
        yield* links
          .linkChecked(entry)
          .pipe(Effect.catchTag("AccountConnectionRefused", invalidAccount));
      }
    }
  });

export const hostedMcpConnectionHandlers = HttpApiBuilder.group(
  HostedApi,
  "mcpConnections",
  (handlers) =>
    Effect.gen(function* () {
      const { connections } = yield* McpOAuthServer;
      const auth = { ...(yield* McpAuthentication), connections };
      const view = (connection: Connection) => ({
        ...connection,
        url: mcpResource(auth.resourceOrigins.mcp[0], { mode: "model", connection: connection.id }),
      });
      return handlers
        .handle("list", () =>
          Effect.gen(function* () {
            yield* requireCallingScope(yield* callingConnection(auth));
            return (yield* auth.connections.list(yield* manager("list"))).map(view);
          }),
        )
        .handle("create", ({ payload }) =>
          Effect.gen(function* () {
            yield* requireCallingScope(yield* callingConnection(auth), { apps: payload.apps });
            const current = yield* manager("create", payload.id);
            const executor = yield* Effect.flatten(HostedExecutor);
            const validated = yield* validatePolicy(executor, current.userId, payload.apps);
            const saved = yield* auth.connections.create(current, {
              id: payload.id,
              name: payload.name,
              policy: validated.policy,
              ...(payload.toolMode === undefined ? {} : { toolMode: payload.toolMode }),
            });
            yield* applyLinks(executor, current.userId, validated.plan);
            return view(saved);
          }),
        )
        .handle("update", ({ params, payload }) =>
          Effect.gen(function* () {
            const caller = yield* callingConnection(auth);
            yield* requireCallingScope(caller);
            const current = yield* owner;
            const found = (yield* auth.connections.list(current)).find(
              (connection) => connection.id === params.connection,
            );
            if (found === undefined)
              return yield* new ConnectionNotFound({ connection: params.connection });
            yield* requireCallingScope(caller, found.policy);
            yield* requireCallingScope(caller, { apps: payload.apps });
            const actor = yield* manager("update", params.connection);
            const executor = yield* Effect.flatten(HostedExecutor);
            const validated = yield* validatePolicy(executor, actor.userId, payload.apps);
            const saved = yield* auth.connections.update(actor, {
              id: params.connection,
              name: payload.name,
              policy: validated.policy,
              ...(payload.toolMode === undefined ? {} : { toolMode: payload.toolMode }),
            });
            yield* applyLinks(executor, actor.userId, validated.plan);
            const sql = yield* policyDatabase;
            yield* revokeHostedRememberedApprovalsForConnection(
              sql,
              actor.resource,
              actor.userId,
              params.connection,
              "connection_updated",
            );
            return view(saved);
          }),
        )
        .handle("revoke", ({ params }) =>
          Effect.gen(function* () {
            const caller = yield* callingConnection(auth);
            yield* requireCallingScope(caller);
            if (caller !== undefined) {
              const found = (yield* auth.connections.list(yield* owner)).find(
                (connection) => connection.id === params.connection,
              );
              if (found !== undefined) yield* requireCallingScope(caller, found.policy);
            }
            const actor = yield* manager("revoke", params.connection);
            const revoked = yield* auth.connections.revoke(actor, params.connection);
            const sql = yield* policyDatabase.pipe(
              Effect.mapError(() => new AuthenticationUnavailable()),
            );
            yield* revokeHostedRememberedApprovalsForConnection(
              sql,
              actor.resource,
              actor.userId,
              params.connection,
              "connection_revoked",
            ).pipe(Effect.mapError(() => new AuthenticationUnavailable()));
            return revoked;
          }).pipe(
            audited("mcp_connection.revoke", { kind: "mcp_connection", id: (revoked) => revoked }),
            Effect.asVoid,
          ),
        )
        .handle("mintKey", ({ params, payload }) =>
          Effect.gen(function* () {
            const caller = yield* callingConnection(auth);
            yield* requireCallingScope(caller);
            if (caller !== undefined) {
              const found = (yield* auth.connections.list(yield* owner)).find(
                (connection) => connection.id === params.connection,
              );
              if (found !== undefined) yield* requireCallingScope(caller, found.policy);
            }
            const current = yield* manager("mint-key", params.connection);
            const minted = yield* auth.connections.mintKey(current, {
              id: params.connection,
              name: payload.name ?? `Connection key: ${params.connection}`,
              expiresIn: payload.expiresInSeconds,
            });
            const person = yield* Effect.serviceOption(CurrentPrincipal);
            yield* Effect.logInfo("MCP connection key minted").pipe(
              Effect.annotateLogs({
                "executor.audit": "mcp-connection-key",
                "executor.audit.action": "mint",
                "executor.audit.via": Option.isSome(person) ? "browser" : "api-credential",
                "executor.user.id": current.userId,
                "executor.organization.id": current.resource,
                "executor.mcp.connection": params.connection,
                "executor.api_key.id": minted.id,
                "executor.api_key.expires_at": minted.expiresAt,
                ...(yield* callerAudit),
              }),
            );
            return {
              id: minted.id,
              key: minted.key,
              connection: params.connection,
              url: mcpResource(auth.resourceOrigins.mcp[0], {
                mode: "model",
                connection: params.connection,
              }),
              expiresAt: minted.expiresAt,
            };
          }),
        )
        .handle("listKeys", ({ params }) =>
          Effect.gen(function* () {
            const caller = yield* callingConnection(auth);
            yield* requireCallingScope(caller);
            if (caller !== undefined) {
              const found = (yield* auth.connections.list(yield* owner)).find(
                (connection) => connection.id === params.connection,
              );
              if (found !== undefined) yield* requireCallingScope(caller, found.policy);
            }
            return yield* auth.connections.keys(
              yield* manager("list-keys", params.connection),
              params.connection,
            );
          }),
        )
        .handle("revokeKey", ({ params }) =>
          Effect.gen(function* () {
            const caller = yield* callingConnection(auth);
            yield* requireCallingScope(caller);
            if (caller !== undefined) {
              const found = (yield* auth.connections.list(yield* owner)).find(
                (connection) => connection.id === params.connection,
              );
              if (found !== undefined) yield* requireCallingScope(caller, found.policy);
            }
            const current = yield* manager("revoke-key", params.connection);
            yield* auth.connections.revokeKey(current, {
              id: params.connection,
              key: params.key,
            });
            const person = yield* Effect.serviceOption(CurrentPrincipal);
            yield* Effect.logInfo("MCP connection key revoked").pipe(
              Effect.annotateLogs({
                "executor.audit": "mcp-connection-key",
                "executor.audit.action": "revoke",
                "executor.audit.via": Option.isSome(person) ? "browser" : "api-credential",
                "executor.user.id": current.userId,
                "executor.organization.id": current.resource,
                "executor.mcp.connection": params.connection,
                "executor.api_key.id": params.key,
                ...(yield* callerAudit),
              }),
            );
          }),
        )
        .handle("agents", () =>
          Effect.flatMap(owner, (current) => auth.connections.agents(current)),
        )
        .handle("revokeAgent", ({ params }) =>
          Effect.gen(function* () {
            const current = yield* owner;
            const revoked = yield* connections.revokeAgent(current, params.agent);
            const sql = yield* policyDatabase.pipe(
              Effect.mapError(() => new AuthenticationUnavailable()),
            );
            yield* revokeHostedRememberedApprovalsForGrant(
              sql,
              current.resource,
              current.userId,
              params.agent,
              "agent_revoked",
            ).pipe(Effect.mapError(() => new AuthenticationUnavailable()));
            return revoked;
          }).pipe(
            audited("mcp_agent.revoke", { kind: "mcp_agent", id: (revoked) => revoked }),
            Effect.asVoid,
          ),
        );
    }),
);
