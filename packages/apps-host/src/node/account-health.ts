import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import {
  StorageError,
  type AccountAppHealth,
  type AccountCheckStatus,
  type AccountHealth,
  type Executor,
} from "@executor-js/sdk/core";

type Row = Readonly<Record<string, unknown>>;
type HostAccountHealth = Pick<Executor["accounts"], "health" | "listHealth" | "check">;

const date = (value: unknown) => (value instanceof Date ? value : new Date(String(value)));
const yes = (value: unknown) => value === true || value === "t";
const said = (value: unknown) =>
  typeof value === "string" && value !== "" ? { message: value } : {};

const failed = (kind: unknown): AccountCheckStatus =>
  kind === "unauthorized"
    ? "credentials_rejected"
    : kind === "forbidden"
      ? "forbidden"
      : kind === "rate_limited" || kind === "unavailable"
        ? "upstream_unavailable"
        : "check_failed";

const refusedCurrentCredential = (row: Row): AccountAppHealth["check"] =>
  row["status"] === "rejected" && yes(row["same_credential"])
    ? {
        status: "credentials_rejected",
        checkedAt: date(row["checked_at"]),
        current: row["rejected_deployment"] === row["deployment"],
        ...said(row["message"]),
      }
    : null;

const lastProfileCheck = (row: Row): AccountAppHealth["check"] => {
  const health = row["health"];
  const completedAt = row["health_recorded_at"] ?? row["health_checked_at"];
  if ((health !== "ok" && health !== "failed") || completedAt === null) return null;
  return {
    status: health === "ok" ? "healthy" : failed(row["health_kind"]),
    checkedAt: date(completedAt),
    current: yes(row["ran_with_credential"]) && row["health_deployment"] === row["deployment"],
    ...(health === "ok" ? {} : said(row["health_message"])),
  };
};

const pair = (app: string, account: string) => `${app}\u0000${account}`;

export const makeHostAccountHealth = (options: {
  readonly sql: SqlClient.SqlClient;
  readonly accounts: HostAccountHealth;
}): HostAccountHealth => {
  const { sql } = options;

  const reported = (healths: ReadonlyArray<AccountHealth>) =>
    Effect.gen(function* () {
      const apps = [...new Set(healths.flatMap((health) => health.apps.map((entry) => entry.app)))];
      if (apps.length === 0) return healths;
      const rows = yield* sql`select l.app, l.account, v.deployment,
          exists (select 1 from jsonb_array_elements(d.description -> 'accounts') declared
            where declared ->> 'name' = l.name
            and declared -> 'provider' ->> 'checked' = 'true') as checkable,
          c.status, c.message, c.checked_at, c.rejected_deployment,
          c.health, c.health_kind, c.health_message, c.health_checked_at,
          c.health_recorded_at, c.health_deployment,
          (c.generation = a.credential_generation) as same_credential,
          (c.health_generation = a.credential_generation
            and c.health_recorded_at >= c.health_checked_at) as ran_with_credential
        from apps_host_account_links l
        join apps_host_active v on v.app = l.app
        join apps_host_deployments d on d.id = v.deployment
        join executor_apps e on e.id = l.app and e.active_deployment is null
        join executor_accounts a on a.id = l.account
        left join apps_host_account_checks c on c.app = l.app and c.account = l.account
        where l.state = 'linked' and ${sql.in("l.app", apps)}
          and ${sql.in(
            "l.account",
            healths.map((health) => health.account),
          )}`.pipe(Effect.mapError(() => new StorageError()));
      const linked = new Map<string, AccountAppHealth>();
      for (const row of rows) {
        const app = String(row["app"]) as AccountAppHealth["app"];
        const key = pair(app, String(row["account"]));
        linked.set(key, {
          app,
          checkable: yes(row["checkable"]) || linked.get(key)?.checkable === true,
          check: refusedCurrentCredential(row) ?? lastProfileCheck(row),
        });
      }
      return healths.map((health): AccountHealth => ({
        ...health,
        apps: health.apps.map((entry) => linked.get(pair(entry.app, health.account)) ?? entry),
      }));
    });

  return {
    health: (input) =>
      Effect.flatMap(options.accounts.health(input), (health) =>
        Effect.map(reported([health]), ([shown]) => shown ?? health),
      ),
    listHealth: (input) => Effect.flatMap(options.accounts.listHealth(input), reported),
    check: (input) =>
      Effect.flatMap(options.accounts.check(input), (health) =>
        Effect.map(reported([health]), ([shown]) => shown ?? health),
      ),
  };
};
