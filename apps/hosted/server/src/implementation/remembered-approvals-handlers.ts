import {
  RememberedApprovalId,
  RememberedApprovalNotFound,
  type RememberedApprovalSummary,
} from "@executor-js/mcp/browser";
import { StorageError } from "@executor-js/sdk/core";
import { Clock, Effect, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { HostedApi } from "../contracts/api.ts";
import { CurrentPrincipal, Forbidden } from "../contracts/auth.ts";
import { CurrentOrganization } from "../contracts/organization.ts";
import { policyDatabase } from "./resource-policy.ts";

const timestamp = (millis: number) => new Date(millis).toISOString();

const rejectCrossSite = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers["sec-fetch-site"] === "cross-site") return yield* new Forbidden();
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

export const hostedRememberedApprovalHandlers = HttpApiBuilder.group(
  HostedApi,
  "rememberedApprovals",
  (handlers) =>
    handlers
      .handle("list", () =>
        Effect.gen(function* () {
          yield* rejectCrossSite;
          const principal = yield* CurrentPrincipal;
          const organization = yield* CurrentOrganization;
          const sql = yield* policyDatabase;
          const nowIso = timestamp(yield* Clock.currentTimeMillis);
          const rows = yield* sql`select
              id, app_id, app_name, tool_name, connection_id, connection_name,
              (extract(epoch from created_at) * 1000)::float8 as created_ms,
              (extract(epoch from expires_at) * 1000)::float8 as expires_ms,
              case when last_used_at is null then null
                else (extract(epoch from last_used_at) * 1000)::float8 end as last_used_ms,
              use_count::int as use_count
            from hosted_remembered_approvals
            where organization_id = ${organization.organization}
              and user_id = ${principal.userId}
              and revoked_at is null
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
            from hosted_remembered_approval_accounts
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
          yield* rejectCrossSite;
          const principal = yield* CurrentPrincipal;
          const organization = yield* CurrentOrganization;
          const sql = yield* policyDatabase;
          const nowIso = timestamp(yield* Clock.currentTimeMillis);
          const updated = yield* sql<{ readonly id: string }>`update hosted_remembered_approvals
            set revoked_at = ${nowIso}::timestamptz,
                revoked_reason = 'user_revoked'
            where id = ${params.grantId}
              and organization_id = ${organization.organization}
              and user_id = ${principal.userId}
              and revoked_at is null
              and expires_at > ${nowIso}::timestamptz
            returning id`.pipe(Effect.mapError(() => new StorageError()));
          if (updated.length === 0) return yield* new RememberedApprovalNotFound();
        }),
      )
      .handle("revokeAll", () =>
        Effect.gen(function* () {
          yield* rejectCrossSite;
          const principal = yield* CurrentPrincipal;
          const organization = yield* CurrentOrganization;
          const sql = yield* policyDatabase;
          const nowIso = timestamp(yield* Clock.currentTimeMillis);
          const updated = yield* sql<{ readonly id: string }>`update hosted_remembered_approvals
            set revoked_at = ${nowIso}::timestamptz,
                revoked_reason = 'user_revoked_all'
            where organization_id = ${organization.organization}
              and user_id = ${principal.userId}
              and revoked_at is null
              and expires_at > ${nowIso}::timestamptz
            returning id`.pipe(Effect.mapError(() => new StorageError()));
          return { revoked: updated.length };
        }),
      ),
);
