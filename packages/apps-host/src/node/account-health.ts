import { Effect, Option, Schema } from "effect";
import type { SqlClient } from "effect/sql";
import {
  checkDiagnostic,
  StorageError,
  accountNeeds,
  type AccountAppHealth,
  type AccountCheckStatus,
  AccountHealth,
  type App,
  type Executor,
} from "@executor-js/sdk/core";

type Row = Readonly<Record<string, unknown>>;
type HostAccountHealth = Pick<Executor["accounts"], "health" | "listHealth" | "check">;

const date = (value: unknown) => (value instanceof Date ? value : new Date(String(value)));
const yes = (value: unknown) => value === true || value === "t";
const said = (value: unknown) =>
  typeof value === "string" && value !== "" ? { message: checkDiagnostic(value) } : {};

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
        current: yes(row["refusal_recorded"]) && row["rejected_deployment"] === row["deployment"],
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
const decodeInfo = Schema.decodeUnknownOption(AccountHealth.fields.info);

export const withLinkedCheckable = <Health extends AccountHealth>(
  apps: ReadonlyArray<Pick<App, "id" | "requirements" | "accounts">>,
  links: ReadonlyArray<{
    readonly app: string;
    readonly account: string;
    readonly requirement: string;
  }>,
  healths: ReadonlyArray<Health>,
): ReadonlyArray<Health> => {
  const needs = new Map(apps.map((app) => [app.id as string, accountNeeds(app)]));
  const checkable = new Map<string, boolean>();
  for (const link of links) {
    const key = pair(link.app, link.account);
    const checked = needs
      .get(link.app)
      ?.some((need) => need.name === link.requirement && need.health);
    checkable.set(key, checked === true || checkable.get(key) === true);
  }
  return healths.map((health) => ({
    ...health,
    apps: health.apps.map((entry) => {
      const linked = checkable.get(pair(entry.app, health.account));
      return linked === undefined ? entry : { ...entry, checkable: linked };
    }),
  }));
};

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
          case when c.identity_generation = a.credential_generation
            and c.identity_deployment = v.deployment then c.identity_info end as identity_info,
          c.identity_checked_at,
          c.status, c.message, c.checked_at, c.rejected_deployment,
          (c.rejected_recorded_at >= c.checked_at) as refusal_recorded,
          c.health, c.health_kind, c.health_message, c.health_checked_at,
          c.health_recorded_at, c.health_deployment,
          (c.generation = a.credential_generation) as same_credential,
          (c.health_generation = a.credential_generation
            and c.health_recorded_at >= c.health_checked_at) as ran_with_credential
        from apps_host_account_links l
        join apps_host_active v on v.app = l.app
        join executor_apps e on e.id = l.app and e.active_deployment is null
        join executor_accounts a on a.id = l.account
        left join apps_host_account_checks c on c.app = l.app and c.account = l.account
        where l.state = 'linked' and ${sql.in("l.app", apps)}
          and ${sql.in(
            "l.account",
            healths.map((health) => health.account),
          )}`.pipe(Effect.mapError(() => new StorageError()));
      const byPair = new Map(
        rows.map((row) => [pair(String(row["app"]), String(row["account"])), row]),
      );
      return healths.map((health): AccountHealth => {
        let { info, infoCheckedAt } = health;
        const apps = health.apps.map((entry) => {
          const row = byPair.get(pair(entry.app, health.account));
          if (row === undefined) return entry;
          if (row["identity_info"] != null && row["identity_checked_at"] != null) {
            const at = date(row["identity_checked_at"]);
            const identity = Option.getOrNull(decodeInfo(row["identity_info"]));
            if (identity !== null && (infoCheckedAt === null || at > infoCheckedAt)) {
              info = identity;
              infoCheckedAt = at;
            }
          }
          return { ...entry, check: refusedCurrentCredential(row) ?? lastProfileCheck(row) };
        });
        return { ...health, apps, info, infoCheckedAt };
      });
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
