import { appsHostPlane } from "@executor-js/apps-host";
import {
  canonicalV1AccountFingerprint,
  canonicalV2AccountFingerprint,
  computeRememberedApprovalBindingHash,
  mintRememberedApprovalId,
  type RememberedApprovalBinding,
  type RememberedApprovalPins,
} from "@executor-js/mcp";
import {
  REMEMBERED_APPROVAL_TTL_MS,
  RememberedApprovalId,
  RememberedApprovalNotFound,
  RememberedApprovalSummary,
  type BrowserApprovalMode,
  type BrowserApprovalRemember,
} from "@executor-js/mcp/browser";
import { grantPins, permitsBrowserApproval } from "@executor-js/mcp-auth";
import { Connection, routerGrantRevision } from "@executor-js/mcp-auth/connections";
import {
  invocationAccounts,
  StorageError,
  type Executor,
  type ToolPending,
} from "@executor-js/sdk/core";
import { Clock, Effect, Schema } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { SqlClient } from "effect/sql";
import type { ServerConfig } from "../contracts/config.ts";
import { DashboardApi, DashboardForbidden, DashboardUnauthorized } from "../contracts/dashboard.ts";
import { localOperator } from "./apps-host.ts";
import { localRequest, requestOrigin, sessionCookie, type LocalAuth } from "./auth.ts";
import type { LocalMcpAccess } from "./mcp.ts";
import type { LocalMcpOAuth } from "./mcp-oauth.ts";
import { localOwner } from "./owners.ts";

const timestamp = (millis: number) => new Date(millis).toISOString();

const objectOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const pinsKey = (pins: unknown) => {
  const read = objectOf(pins);
  const accounts = Array.isArray(read?.["accounts"])
    ? read["accounts"].filter((account): account is string => typeof account === "string")
    : [];
  return read === undefined
    ? ""
    : JSON.stringify([String(read?.["by"] ?? ""), [...new Set(accounts)].sort()]);
};

export const migrateLocalRememberedApprovals = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`create table if not exists local_remembered_approvals (
    id text primary key,
    owner text not null,
    user_id text not null,
    grant_id text not null,
    connection_id text,
    connection_name text,
    connection_revision text not null,
    app_format text not null check (app_format in ('v1', 'v2')),
    app_id text not null,
    app_name text not null,
    deployment_id text not null,
    tool_name text not null,
    tool_revision text,
    account_fingerprint text not null,
    binding_hash text not null,
    source_approval_id text not null,
    created_at timestamptz not null,
    expires_at timestamptz not null,
    last_used_at timestamptz,
    use_count integer not null default 0,
    revoked_at timestamptz,
    revoked_reason text
  )`;
  yield* sql`create index if not exists local_remembered_approvals_binding_active
    on local_remembered_approvals (binding_hash, expires_at desc)
    where revoked_at is null`;
  yield* sql`create index if not exists local_remembered_approvals_active
    on local_remembered_approvals (created_at desc)
    where revoked_at is null`;
  yield* sql`create index if not exists local_remembered_approvals_connection_active
    on local_remembered_approvals (connection_id)
    where revoked_at is null and connection_id is not null`;
  yield* sql`create index if not exists local_remembered_approvals_grant_active
    on local_remembered_approvals (grant_id)
    where revoked_at is null`;
  yield* sql`create table if not exists local_remembered_approval_accounts (
    remembered_grant_id text not null references local_remembered_approvals(id) on delete cascade,
    account_id text not null,
    account_label text not null,
    primary key (remembered_grant_id, account_id)
  )`;
  yield* sql`create index if not exists local_remembered_approval_accounts_account
    on local_remembered_approval_accounts (account_id)`;
  yield* sql`alter table local_tool_calls add column if not exists remembered_grant_id text`;
});

export interface ResolvedLocalRememberedBinding {
  readonly binding: RememberedApprovalBinding;
  readonly bindingHash: string;
  readonly appName: string;
  readonly connectionName: string | null;
  readonly accounts: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly remember: BrowserApprovalRemember;
}

const readAccountMetadata = (sql: SqlClient.SqlClient, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const distinct = [...new Set(ids)];
    if (distinct.length === 0) {
      return {
        generations: new Map<string, number>(),
        labels: new Map<string, string>(),
      };
    }
    const rows = yield* sql<{
      readonly id: string;
      readonly label: string | null;
      readonly credential_generation: number | string;
    }>`select id, label, credential_generation
      from executor_accounts
      where owner = ${localOwner} and id in ${sql.in(distinct)}`;
    const generations = new Map<string, number>();
    const labels = new Map<string, string>();
    for (const row of rows) {
      const generation = Number(row.credential_generation);
      if (Number.isInteger(generation)) generations.set(String(row.id), generation);
      labels.set(
        String(row.id),
        row.label && row.label.length > 0 ? String(row.label) : String(row.id),
      );
    }
    return { generations, labels };
  });

const readConnectionName = (oauth: LocalMcpOAuth | undefined, connectionId: string | null) =>
  connectionId === null
    ? Effect.succeed(null)
    : oauth === undefined
      ? Effect.succeed(connectionId)
      : oauth.connections.list.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Connection))),
          Effect.map(
            (items) => items.find((item) => item.id === connectionId)?.name ?? connectionId,
          ),
          Effect.orElseSucceed(() => connectionId),
        );

export const resolveLocalRememberedBinding = (
  sql: SqlClient.SqlClient,
  executor: Executor,
  access: LocalMcpAccess,
  pending: typeof ToolPending.Type,
  options: {
    readonly addressMode?: BrowserApprovalMode | undefined;
    readonly forbidRemember?: boolean | undefined;
    readonly oauth?: LocalMcpOAuth | undefined;
  } = {},
): Effect.Effect<ResolvedLocalRememberedBinding | undefined, StorageError> =>
  Effect.gen(function* () {
    if (
      options.addressMode !== undefined ||
      options.forbidRemember === true ||
      pending.status !== "approval-required" ||
      pending.human === true ||
      !permitsBrowserApproval(access.grant)
    ) {
      return undefined;
    }

    const owner = localOwner;
    const userId = localOperator.user.id;
    const grantId = access.grant.id;
    const connectionId =
      access.grant.target.kind === "mcp" ? (access.grant.target.connection ?? null) : null;
    const connectionRevision =
      connectionId !== null
        ? access.connectionRevision
        : yield* routerGrantRevision(access.grant).pipe(Effect.orElseSucceed(() => undefined));
    if (!connectionRevision) return undefined;

    const appId = pending.invocation.app;
    const deploymentId = pending.invocation.version;
    const toolName = pending.invocation.tool;
    const pins: RememberedApprovalPins | undefined = grantPins(access.grant, appId);

    const plane = appsHostPlane(executor);
    const v2Stored =
      plane === undefined
        ? undefined
        : yield* plane.approvals
            .read(pending.requestId)
            .pipe(Effect.mapError(() => new StorageError()));

    let appFormat: "v1" | "v2";
    let toolRevision: string | null;
    let accountFingerprint: string;
    let accounts: ReadonlyArray<{ readonly id: string; readonly label: string }>;

    if (v2Stored !== undefined) {
      if (
        v2Stored.expired ||
        v2Stored.human ||
        v2Stored.app !== appId ||
        v2Stored.deployment !== deploymentId ||
        v2Stored.tool !== toolName
      ) {
        return undefined;
      }
      const requester = objectOf(v2Stored.caller);
      const requesterUser = objectOf(requester?.user);
      const requesterOrg = objectOf(requester?.organization);
      const requesterConnection = objectOf(requester?.connection);
      if (
        requesterUser?.id !== userId ||
        requesterOrg?.id !== localOperator.organization.id ||
        (requesterConnection?.id ?? null) !== connectionId ||
        (connectionId !== null && requesterConnection?.revision !== connectionRevision) ||
        pinsKey(requester?.pins) !== pinsKey(pins)
      ) {
        return undefined;
      }
      appFormat = "v2";
      toolRevision = v2Stored.revision ?? null;

      const linkRows = yield* sql<{
        readonly name: string;
        readonly account: string;
        readonly credential_generation: number | string;
        readonly label: string | null;
      }>`select l.name, l.account, a.credential_generation, a.label
        from apps_host_account_links l
        join executor_accounts a on a.id = l.account and a.owner = ${owner}
        where l.app = ${appId} and l.state = 'linked'
          and (l.owner_kind = 'app' or l.user_id = ${userId})
        order by l.name, l.owner_kind, l.account`.pipe(Effect.mapError(() => new StorageError()));

      const labels = new Map<string, string>();
      const links = linkRows.map((row) => {
        const account = String(row.account);
        labels.set(account, row.label && row.label.length > 0 ? String(row.label) : account);
        return {
          name: String(row.name),
          account,
          generation: Number(row.credential_generation),
        };
      });
      const pinnedIds = (pins?.accounts ?? []).filter((id) => !labels.has(id));
      const pinnedMeta = yield* readAccountMetadata(sql, pinnedIds).pipe(
        Effect.mapError(() => new StorageError()),
      );
      for (const [id, label] of pinnedMeta.labels) labels.set(id, label);

      const fp = canonicalV2AccountFingerprint(links, pins, pinnedMeta.generations);
      if (fp === undefined) return undefined;
      accountFingerprint = fp.fingerprint;
      accounts = fp.accountIds.map((id) => ({ id, label: labels.get(id) ?? id }));
    } else {
      const v1Stored = yield* executor.tools.approval({ requestId: pending.requestId, owner }).pipe(
        Effect.catchTag("ToolApprovalNotFound", () => Effect.succeed(undefined)),
        Effect.mapError(() => new StorageError()),
      );
      if (
        v1Stored === undefined ||
        v1Stored.human === true ||
        v1Stored.invocation.app !== appId ||
        v1Stored.invocation.version !== deploymentId ||
        v1Stored.invocation.tool !== toolName
      ) {
        return undefined;
      }
      appFormat = "v1";
      toolRevision = null;
      const resolvedAccounts = invocationAccounts(v1Stored.invocation);
      const referencedIds = [
        ...Object.values(resolvedAccounts.app).flat(),
        ...Object.values(resolvedAccounts.user ?? {}).flat(),
        ...(pins?.accounts ?? []),
      ];
      const meta = yield* readAccountMetadata(sql, referencedIds).pipe(
        Effect.mapError(() => new StorageError()),
      );
      const fp = canonicalV1AccountFingerprint(resolvedAccounts, meta.generations, pins);
      if (fp === undefined) return undefined;
      accountFingerprint = fp.fingerprint;
      accounts = fp.accountIds.map((id) => ({ id, label: meta.labels.get(id) ?? id }));
    }

    const binding: RememberedApprovalBinding = {
      v: 1,
      owner,
      organizationId: null,
      userId,
      grantId,
      connectionId,
      connectionRevision,
      appFormat,
      appId,
      deploymentId,
      toolName,
      toolRevision,
      accountFingerprint,
    };
    const bindingHash = yield* computeRememberedApprovalBindingHash(binding);
    if (bindingHash === undefined) return undefined;

    const app = yield* executor.apps.get({ app: appId, owner }).pipe(
      Effect.catchTag("AppNotFound", () => Effect.succeed(undefined)),
      Effect.mapError(() => new StorageError()),
    );
    if (app === undefined) return undefined;
    const connectionName = yield* readConnectionName(options.oauth, connectionId);

    return {
      binding,
      bindingHash,
      appName: app.name,
      connectionName,
      accounts,
      remember: {
        ttlMs: REMEMBERED_APPROVAL_TTL_MS,
        app: app.slug,
        tool: toolName,
        ...(connectionName === null ? {} : { connection: connectionName }),
        accounts: accounts.map((account) => account.label),
      },
    };
  });

export const mintLocalRememberedApproval = (
  sql: SqlClient.SqlClient,
  resolved: ResolvedLocalRememberedBinding,
  sourceApprovalId: string,
): Effect.Effect<RememberedApprovalId, StorageError> =>
  Effect.gen(function* () {
    const id = yield* mintRememberedApprovalId;
    const now = yield* Clock.currentTimeMillis;
    const expiresAt = now + REMEMBERED_APPROVAL_TTL_MS;
    const { binding } = resolved;
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`insert into local_remembered_approvals (
              id, owner, user_id, grant_id, connection_id, connection_name,
              connection_revision, app_format, app_id, app_name, deployment_id, tool_name,
              tool_revision, account_fingerprint, binding_hash, source_approval_id,
              created_at, expires_at
            ) values (
              ${id}, ${binding.owner}, ${binding.userId}, ${binding.grantId},
              ${binding.connectionId}, ${resolved.connectionName},
              ${binding.connectionRevision}, ${binding.appFormat}, ${binding.appId},
              ${resolved.appName}, ${binding.deploymentId}, ${binding.toolName},
              ${binding.toolRevision}, ${binding.accountFingerprint}, ${resolved.bindingHash},
              ${sourceApprovalId}, ${timestamp(now)}::timestamptz, ${timestamp(expiresAt)}::timestamptz
            )`;
          for (const account of resolved.accounts) {
            yield* sql`insert into local_remembered_approval_accounts (
                remembered_grant_id, account_id, account_label
              ) values (${id}, ${account.id}, ${account.label})
              on conflict do nothing`;
          }
        }),
      )
      .pipe(Effect.mapError(() => new StorageError()));
    return id;
  });

export const matchLocalRememberedApproval = (
  sql: SqlClient.SqlClient,
  executor: Executor,
  access: LocalMcpAccess,
  pending: typeof ToolPending.Type,
): Effect.Effect<{ readonly grantId: RememberedApprovalId } | undefined> =>
  Effect.gen(function* () {
    const resolved = yield* resolveLocalRememberedBinding(sql, executor, access, pending);
    if (resolved === undefined) return undefined;
    const now = yield* Clock.currentTimeMillis;
    const nowIso = timestamp(now);
    const rows = yield* sql<{ readonly id: string }>`with candidate as (
        select id
        from local_remembered_approvals
        where binding_hash = ${resolved.bindingHash}
          and revoked_at is null
          and expires_at > ${nowIso}::timestamptz
        order by created_at desc, id desc
        limit 1
      )
      update local_remembered_approvals
      set last_used_at = ${nowIso}::timestamptz,
          use_count = use_count + 1
      where id in (select id from candidate)
        and revoked_at is null
        and expires_at > ${nowIso}::timestamptz
      returning id`;
    const matched = rows[0]?.id;
    if (typeof matched !== "string" || !Schema.is(RememberedApprovalId)(matched)) return undefined;
    return { grantId: matched };
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));

export const revokeLocalRememberedApprovalsForConnection = (
  sql: SqlClient.SqlClient,
  connectionId: string,
  reason: string,
) =>
  Effect.gen(function* () {
    const now = timestamp(yield* Clock.currentTimeMillis);
    yield* sql`update local_remembered_approvals
      set revoked_at = ${now}::timestamptz, revoked_reason = ${reason}
      where connection_id = ${connectionId} and revoked_at is null`;
  }).pipe(
    Effect.asVoid,
    Effect.mapError(() => new StorageError()),
  );

export const revokeLocalRememberedApprovalsForGrant = (
  sql: SqlClient.SqlClient,
  grantId: string,
  reason: string,
) =>
  Effect.gen(function* () {
    const now = timestamp(yield* Clock.currentTimeMillis);
    yield* sql`update local_remembered_approvals
      set revoked_at = ${now}::timestamptz, revoked_reason = ${reason}
      where grant_id = ${grantId} and revoked_at is null`;
  }).pipe(
    Effect.asVoid,
    Effect.mapError(() => new StorageError()),
  );

export const revokeLocalRememberedApprovalsForAccount = (
  sql: SqlClient.SqlClient,
  accountId: string,
  reason: string,
) =>
  Effect.gen(function* () {
    const now = timestamp(yield* Clock.currentTimeMillis);
    yield* sql`update local_remembered_approvals
      set revoked_at = ${now}::timestamptz, revoked_reason = ${reason}
      where revoked_at is null
        and id in (
          select remembered_grant_id from local_remembered_approval_accounts
          where account_id = ${accountId}
        )`;
  }).pipe(
    Effect.asVoid,
    Effect.mapError(() => new StorageError()),
  );

export const revokeLocalRememberedApprovalsForAppAccount = (
  sql: SqlClient.SqlClient,
  appId: string,
  accountId: string,
  reason: string,
) =>
  Effect.gen(function* () {
    const now = timestamp(yield* Clock.currentTimeMillis);
    yield* sql`update local_remembered_approvals
      set revoked_at = ${now}::timestamptz, revoked_reason = ${reason}
      where app_id = ${appId}
        and revoked_at is null
        and id in (
          select remembered_grant_id from local_remembered_approval_accounts
          where account_id = ${accountId}
        )`;
  }).pipe(
    Effect.asVoid,
    Effect.mapError(() => new StorageError()),
  );

const requireLocalBrowserSession = (config: ServerConfig, auth: LocalAuth) =>
  Effect.gen(function* () {
    const request = yield* localRequest(config.port, config.browserOrigin).pipe(
      Effect.mapError(() => new DashboardForbidden()),
    );
    if (
      request.headers.authorization !== undefined ||
      request.headers["sec-fetch-site"] === "cross-site" ||
      (request.method !== "GET" &&
        request.method !== "HEAD" &&
        request.headers.origin !== requestOrigin(config, request))
    ) {
      return yield* new DashboardForbidden();
    }
    const valid = yield* auth
      .valid(request.cookies[sessionCookie(config)])
      .pipe(Effect.mapError(() => new StorageError()));
    if (!valid) return yield* new DashboardUnauthorized();
  });

const ListRow = Schema.Struct({
  id: RememberedApprovalId,
  app_id: Schema.String,
  app_name: Schema.String,
  tool_name: Schema.String,
  connection_id: Schema.NullOr(Schema.String),
  connection_name: Schema.NullOr(Schema.String),
  created_ms: Schema.Number,
  expires_ms: Schema.Number,
  last_used_ms: Schema.NullOr(Schema.Number),
  use_count: Schema.Int,
});

export const localRememberedApprovalHandlers = (
  sql: SqlClient.SqlClient,
  config: ServerConfig,
  auth: LocalAuth,
) =>
  HttpApiBuilder.group(DashboardApi, "rememberedApprovals", (handlers) =>
    handlers
      .handle("list", () =>
        Effect.gen(function* () {
          yield* requireLocalBrowserSession(config, auth);
          const nowIso = timestamp(yield* Clock.currentTimeMillis);
          const rows = yield* sql`select
              id, app_id, app_name, tool_name, connection_id, connection_name,
              (extract(epoch from created_at) * 1000)::float8 as created_ms,
              (extract(epoch from expires_at) * 1000)::float8 as expires_ms,
              case when last_used_at is null then null
                else (extract(epoch from last_used_at) * 1000)::float8 end as last_used_ms,
              use_count::int as use_count
            from local_remembered_approvals
            where revoked_at is null
              and expires_at > ${nowIso}::timestamptz
            order by created_at desc, id desc
            limit 200`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(ListRow))),
            Effect.mapError(() => new StorageError()),
          );
          if (rows.length === 0) return [];
          const ids = rows.map((row) => row.id);
          const accountRows = yield* sql<{
            readonly remembered_grant_id: string;
            readonly account_label: string;
          }>`select remembered_grant_id, account_label
            from local_remembered_approval_accounts
            where remembered_grant_id in ${sql.in(ids)}
            order by account_label, account_id`.pipe(Effect.mapError(() => new StorageError()));
          const accountsByGrant = new Map<string, Array<string>>();
          for (const row of accountRows) {
            const list = accountsByGrant.get(row.remembered_grant_id) ?? [];
            list.push(String(row.account_label));
            accountsByGrant.set(row.remembered_grant_id, list);
          }
          return rows.map((row): RememberedApprovalSummary => ({
            id: row.id,
            appId: row.app_id,
            appName: row.app_name,
            toolName: row.tool_name,
            connectionId: row.connection_id,
            connectionName: row.connection_name,
            accounts: accountsByGrant.get(row.id) ?? [],
            createdAt: Math.trunc(row.created_ms),
            expiresAt: Math.trunc(row.expires_ms),
            lastUsedAt: row.last_used_ms === null ? null : Math.trunc(row.last_used_ms),
            useCount: row.use_count,
          }));
        }),
      )
      .handle("revoke", ({ params }) =>
        Effect.gen(function* () {
          yield* requireLocalBrowserSession(config, auth);
          const nowIso = timestamp(yield* Clock.currentTimeMillis);
          const updated = yield* sql<{ readonly id: string }>`update local_remembered_approvals
            set revoked_at = ${nowIso}::timestamptz,
                revoked_reason = 'user_revoked'
            where id = ${params.grantId}
              and revoked_at is null
              and expires_at > ${nowIso}::timestamptz
            returning id`.pipe(Effect.mapError(() => new StorageError()));
          if (updated.length === 0) return yield* new RememberedApprovalNotFound();
        }),
      )
      .handle("revokeAll", () =>
        Effect.gen(function* () {
          yield* requireLocalBrowserSession(config, auth);
          const nowIso = timestamp(yield* Clock.currentTimeMillis);
          const updated = yield* sql<{ readonly id: string }>`update local_remembered_approvals
            set revoked_at = ${nowIso}::timestamptz,
                revoked_reason = 'user_revoked_all'
            where revoked_at is null
              and expires_at > ${nowIso}::timestamptz
            returning id`.pipe(Effect.mapError(() => new StorageError()));
          return { revoked: updated.length };
        }),
      ),
  );
