import { expect } from "@effect/vitest";
import { PgliteClient } from "@effect/sql-pglite";
import { property, tests } from "@executor-js/lab";
import {
  canonicalV2AccountFingerprint,
  computeRememberedApprovalBindingHash,
  type RememberedApprovalBinding,
} from "@executor-js/mcp";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { migrateRememberedApprovals } from "../../../hosted/server/src/implementation/remembered-approvals.ts";
import { migrateToolCallLog as migrateHostedToolCallLog } from "../../../hosted/server/src/implementation/tool-call-log-migration.ts";
import { migrateLocalRememberedApprovals } from "../src/implementation/remembered-approvals.ts";
import { migrateToolCallLog as migrateLocalToolCallLog } from "../src/implementation/tool-call-log.ts";
import declarations from "./remembered-approvals-migration.verifies.ts";

const seed = 20261226;

const verifyMigrations = Effect.scoped(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`create table if not exists organization (id text primary key)`;
    yield* sql`create table if not exists "user" (id text primary key)`;
    yield* sql`insert into organization (id) values ('org_1')`;
    yield* migrateHostedToolCallLog;
    yield* sql`insert into hosted_tool_calls (
        id, organization_id, source, app_id, app_name, tool, status, started_at
      ) values (
        'call_hosted_pre', 'org_1', 'agent', 'app_1', 'App 1', 'publish',
        'succeeded', '2030-01-01T00:00:00.000Z'::timestamptz
      )`;
    yield* migrateRememberedApprovals;
    yield* migrateRememberedApprovals;
    const hostedRetained = yield* sql<{
      readonly id: string;
      readonly remembered_grant_id: string | null;
    }>`select id, remembered_grant_id from hosted_tool_calls where id = 'call_hosted_pre'`;
    expect(hostedRetained).toEqual([{ id: "call_hosted_pre", remembered_grant_id: null }]);
    yield* sql`insert into hosted_tool_calls (
        id, organization_id, source, app_id, app_name, tool, status, started_at
      ) values (
        'call_hosted_older_writer', 'org_1', 'agent', 'app_1', 'App 1', 'publish',
        'succeeded', '2030-01-01T00:01:00.000Z'::timestamptz
      )`;

    yield* migrateLocalToolCallLog;
    yield* sql`insert into local_tool_calls (
        id, source, app_id, app_name, tool, status, started_at
      ) values (
        'call_local_pre', 'agent', 'app_1', 'App 1', 'publish',
        'succeeded', '2030-01-01T00:00:00.000Z'::timestamptz
      )`;
    yield* migrateLocalRememberedApprovals;
    yield* migrateLocalRememberedApprovals;
    const localRetained = yield* sql<{
      readonly id: string;
      readonly remembered_grant_id: string | null;
    }>`select id, remembered_grant_id from local_tool_calls where id = 'call_local_pre'`;
    expect(localRetained).toEqual([{ id: "call_local_pre", remembered_grant_id: null }]);
    yield* sql`insert into local_tool_calls (
        id, source, app_id, app_name, tool, status, started_at
      ) values (
        'call_local_older_writer', 'agent', 'app_1', 'App 1', 'publish',
        'succeeded', '2030-01-01T00:01:00.000Z'::timestamptz
      )`;
    return true as const;
  }),
).pipe(Effect.provide(PgliteClient.layer({})));

tests(declarations, {
  "online-migration-and-v2-binding": property(
    {
      generation: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 500 })),
      tool: Schema.Literals(["publish", "deploy", "update"]),
    },
    ({ generation, tool }) =>
      Effect.gen(function* () {
        const fpGen0 = canonicalV2AccountFingerprint(
          [{ name: "github", account: "acc_1", generation }],
          { by: "grant_1", accounts: ["acc_1"] },
        );
        const fpGen1 = canonicalV2AccountFingerprint(
          [{ name: "github", account: "acc_1", generation: generation + 1 }],
          { by: "grant_1", accounts: ["acc_1"] },
        );
        const fpUnlinked = canonicalV2AccountFingerprint([], {
          by: "grant_1",
          accounts: ["acc_1"],
        });
        expect(fpGen0).toBeDefined();
        expect(fpGen1).toBeDefined();
        expect(fpUnlinked).toBeUndefined();
        expect(fpGen0!.fingerprint).not.toBe(fpGen1!.fingerprint);

        const base: RememberedApprovalBinding = {
          v: 1,
          owner: "org_1",
          organizationId: "org_1",
          userId: "usr_1",
          grantId: "grt_1",
          connectionId: "conn_1",
          connectionRevision: "rev_1",
          appFormat: "v2",
          appId: "app_1",
          deploymentId: "dpl_1",
          toolName: tool,
          toolRevision: "trev_1",
          accountFingerprint: fpGen0!.fingerprint,
        };
        const baseHash = yield* computeRememberedApprovalBindingHash(base);
        expect(baseHash).toMatch(/^[0-9a-f]{64}$/u);

        expect(
          yield* computeRememberedApprovalBindingHash({ ...base, connectionRevision: "" }),
        ).toBeUndefined();

        const mutations: ReadonlyArray<RememberedApprovalBinding> = [
          { ...base, owner: "org_2" },
          { ...base, organizationId: "org_2" },
          { ...base, userId: "usr_2" },
          { ...base, grantId: "grt_2" },
          { ...base, connectionId: "conn_2" },
          { ...base, connectionRevision: "rev_2" },
          { ...base, appFormat: "v1" },
          { ...base, appId: "app_2" },
          { ...base, deploymentId: "dpl_2" },
          { ...base, toolName: `${tool}_other` },
          { ...base, toolRevision: "trev_2" },
          { ...base, accountFingerprint: fpGen1!.fingerprint },
        ];
        for (const mutated of mutations) {
          expect(yield* computeRememberedApprovalBindingHash(mutated)).not.toBe(baseHash);
        }
      }),
    { seed, runs: 6, setup: verifyMigrations },
  ),
});
