import type { ControlPlane } from "@executor-js/apps-host/portable";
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
  type BrowserApprovalMode,
  type BrowserApprovalRemember,
} from "@executor-js/mcp/browser";
import { grantAuthorization, permitsBrowserApproval, policyPins } from "@executor-js/mcp-auth";
import { routerGrantRevision } from "@executor-js/mcp-auth/connections";
import {
  invocationAccounts,
  StorageError,
  type Executor,
  type ToolPending,
} from "@executor-js/sdk/core";
import { Clock, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { McpAccess } from "../contracts/mcp.ts";

const AppsHostPlane = Symbol.for("@executor-js/apps-host/ControlPlane");
const appsHostPlane = (executor: Executor): ControlPlane | undefined =>
  Reflect.get(executor, AppsHostPlane) as ControlPlane | undefined;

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

export const migrateRememberedApprovals = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`create table if not exists hosted_remembered_approvals (
    id text primary key,
    organization_id text not null,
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
  yield* sql`create index if not exists hosted_remembered_approvals_binding_active
    on hosted_remembered_approvals (binding_hash, expires_at desc)
    where revoked_at is null`;
  yield* sql`create index if not exists hosted_remembered_approvals_org_user_active
    on hosted_remembered_approvals (organization_id, user_id, created_at desc)
    where revoked_at is null`;
  yield* sql`create index if not exists hosted_remembered_approvals_connection_active
    on hosted_remembered_approvals (organization_id, user_id, connection_id)
    where revoked_at is null and connection_id is not null`;
  yield* sql`create index if not exists hosted_remembered_approvals_grant_active
    on hosted_remembered_approvals (organization_id, user_id, grant_id)
    where revoked_at is null`;
  yield* sql`create table if not exists hosted_remembered_approval_accounts (
    remembered_grant_id text not null references hosted_remembered_approvals(id) on delete cascade,
    account_id text not null,
    account_label text not null,
    primary key (remembered_grant_id, account_id)
  )`;
  yield* sql`create index if not exists hosted_remembered_approval_accounts_account
    on hosted_remembered_approval_accounts (account_id)`;
  yield* sql`alter table hosted_tool_calls add column if not exists remembered_grant_id text`;
});

export interface ResolvedHostedRememberedBinding {
  readonly binding: RememberedApprovalBinding;
  readonly bindingHash: string;
  readonly organizationId: string;
  readonly appName: string;
  readonly connectionName: string | null;
  readonly accounts: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly remember: BrowserApprovalRemember;
}

const readAccountMetadata = (sql: SqlClient.SqlClient, owner: string, ids: ReadonlyArray<string>) =>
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
      where owner = ${owner} and id in ${sql.in(distinct)}`;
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

const readConnectionName = (sql: SqlClient.SqlClient, connectionId: string | null) =>
  connectionId === null
    ? Effect.succeed(null)
    : sql<{
        readonly name: string;
      }>`select name from "mcpConnection" where id = ${connectionId} limit 1`.pipe(
        Effect.map((rows) => (rows[0]?.name ? String(rows[0].name) : connectionId)),
        Effect.orElseSucceed(() => connectionId),
      );

export const resolveHostedRememberedBinding = (
  sql: SqlClient.SqlClient,
  executor: Executor,
  access: McpAccess,
  pending: typeof ToolPending.Type,
  options: {
    readonly addressMode?: BrowserApprovalMode | undefined;
    readonly forbidRemember?: boolean | undefined;
  } = {},
): Effect.Effect<ResolvedHostedRememberedBinding | undefined, StorageError> =>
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

    const owner = access.access.owner;
    const organizationId = access.access.organization;
    const userId = access.userId;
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
    const pins: RememberedApprovalPins | undefined = policyPins(
      grantAuthorization(access.grant.policy),
      grantId,
      appId,
    );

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
        requesterOrg?.id !== organizationId ||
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
      const pinnedMeta = yield* readAccountMetadata(sql, owner, pinnedIds).pipe(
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
      const meta = yield* readAccountMetadata(sql, owner, referencedIds).pipe(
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
      organizationId,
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
    const connectionName = yield* readConnectionName(sql, connectionId);

    return {
      binding,
      bindingHash,
      organizationId,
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

export const mintHostedRememberedApproval = (
  sql: SqlClient.SqlClient,
  resolved: ResolvedHostedRememberedBinding,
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
          yield* sql`insert into hosted_remembered_approvals (
              id, organization_id, owner, user_id, grant_id, connection_id, connection_name,
              connection_revision, app_format, app_id, app_name, deployment_id, tool_name,
              tool_revision, account_fingerprint, binding_hash, source_approval_id,
              created_at, expires_at
            ) values (
              ${id}, ${resolved.organizationId}, ${binding.owner}, ${binding.userId},
              ${binding.grantId}, ${binding.connectionId}, ${resolved.connectionName},
              ${binding.connectionRevision}, ${binding.appFormat}, ${binding.appId},
              ${resolved.appName}, ${binding.deploymentId}, ${binding.toolName},
              ${binding.toolRevision}, ${binding.accountFingerprint}, ${resolved.bindingHash},
              ${sourceApprovalId}, ${timestamp(now)}::timestamptz, ${timestamp(expiresAt)}::timestamptz
            )`;
          for (const account of resolved.accounts) {
            yield* sql`insert into hosted_remembered_approval_accounts (
                remembered_grant_id, account_id, account_label
              ) values (${id}, ${account.id}, ${account.label})
              on conflict do nothing`;
          }
        }),
      )
      .pipe(Effect.mapError(() => new StorageError()));
    return id;
  });

export const matchHostedRememberedApproval = (
  sql: SqlClient.SqlClient,
  executor: Executor,
  access: McpAccess,
  pending: typeof ToolPending.Type,
): Effect.Effect<{ readonly grantId: RememberedApprovalId } | undefined> =>
  Effect.gen(function* () {
    const resolved = yield* resolveHostedRememberedBinding(sql, executor, access, pending);
    if (resolved === undefined) return undefined;
    const now = yield* Clock.currentTimeMillis;
    const nowIso = timestamp(now);
    const rows = yield* sql<{ readonly id: string }>`with candidate as (
        select id
        from hosted_remembered_approvals
        where binding_hash = ${resolved.bindingHash}
          and organization_id = ${resolved.organizationId}
          and user_id = ${access.userId}
          and revoked_at is null
          and expires_at > ${nowIso}::timestamptz
        order by created_at desc, id desc
        limit 1
      )
      update hosted_remembered_approvals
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

export const revokeHostedRememberedApprovalsForConnection = (
  sql: SqlClient.SqlClient,
  organizationId: string,
  userId: string,
  connectionId: string,
  reason: string,
) =>
  Effect.gen(function* () {
    const now = timestamp(yield* Clock.currentTimeMillis);
    yield* sql`update hosted_remembered_approvals
      set revoked_at = ${now}::timestamptz, revoked_reason = ${reason}
      where organization_id = ${organizationId}
        and user_id = ${userId}
        and connection_id = ${connectionId}
        and revoked_at is null`;
  }).pipe(
    Effect.asVoid,
    Effect.mapError(() => new StorageError()),
  );

export const revokeHostedRememberedApprovalsForGrant = (
  sql: SqlClient.SqlClient,
  organizationId: string,
  userId: string,
  grantId: string,
  reason: string,
) =>
  Effect.gen(function* () {
    const now = timestamp(yield* Clock.currentTimeMillis);
    yield* sql`update hosted_remembered_approvals
      set revoked_at = ${now}::timestamptz, revoked_reason = ${reason}
      where organization_id = ${organizationId}
        and user_id = ${userId}
        and grant_id = ${grantId}
        and revoked_at is null`;
  }).pipe(
    Effect.asVoid,
    Effect.mapError(() => new StorageError()),
  );

export const revokeHostedRememberedApprovalsForGrantId = (
  sql: SqlClient.SqlClient,
  grantId: string,
  reason: string,
) =>
  Effect.gen(function* () {
    const now = timestamp(yield* Clock.currentTimeMillis);
    yield* sql`update hosted_remembered_approvals
      set revoked_at = ${now}::timestamptz, revoked_reason = ${reason}
      where grant_id = ${grantId}
        and revoked_at is null`;
  }).pipe(
    Effect.asVoid,
    Effect.mapError(() => new StorageError()),
  );

export const revokeHostedRememberedApprovalsForAccount = (
  sql: SqlClient.SqlClient,
  accountId: string,
  reason: string,
) =>
  Effect.gen(function* () {
    const now = timestamp(yield* Clock.currentTimeMillis);
    yield* sql`update hosted_remembered_approvals
      set revoked_at = ${now}::timestamptz, revoked_reason = ${reason}
      where revoked_at is null
        and id in (
          select remembered_grant_id from hosted_remembered_approval_accounts
          where account_id = ${accountId}
        )`;
  }).pipe(
    Effect.asVoid,
    Effect.mapError(() => new StorageError()),
  );

export const revokeHostedRememberedApprovalsForAppAccount = (
  sql: SqlClient.SqlClient,
  organizationId: string,
  appId: string,
  accountId: string,
  reason: string,
) =>
  Effect.gen(function* () {
    const now = timestamp(yield* Clock.currentTimeMillis);
    yield* sql`update hosted_remembered_approvals
      set revoked_at = ${now}::timestamptz, revoked_reason = ${reason}
      where organization_id = ${organizationId}
        and app_id = ${appId}
        and revoked_at is null
        and id in (
          select remembered_grant_id from hosted_remembered_approval_accounts
          where account_id = ${accountId}
        )`;
  }).pipe(
    Effect.asVoid,
    Effect.mapError(() => new StorageError()),
  );

export const revokeHostedRememberedApprovalsForMember = (
  sql: SqlClient.SqlClient,
  organizationId: string,
  userId: string,
  reason: string,
) =>
  Effect.gen(function* () {
    const now = timestamp(yield* Clock.currentTimeMillis);
    yield* sql`update hosted_remembered_approvals
      set revoked_at = ${now}::timestamptz, revoked_reason = ${reason}
      where organization_id = ${organizationId}
        and user_id = ${userId}
        and revoked_at is null`;
  }).pipe(
    Effect.asVoid,
    Effect.mapError(() => new StorageError()),
  );

export const revokeHostedRememberedApprovalsForUser = (
  sql: SqlClient.SqlClient,
  userId: string,
  reason: string,
) =>
  Effect.gen(function* () {
    const now = timestamp(yield* Clock.currentTimeMillis);
    yield* sql`update hosted_remembered_approvals
      set revoked_at = ${now}::timestamptz, revoked_reason = ${reason}
      where user_id = ${userId}
        and revoked_at is null`;
  }).pipe(
    Effect.asVoid,
    Effect.mapError(() => new StorageError()),
  );
