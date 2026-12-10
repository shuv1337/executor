import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import {
  StorageError,
  type AccountAppHealth,
  type AccountCheckStatus,
  type AccountHealth,
  type AppId,
  type Executor,
} from "@executor-js/sdk/core";

export interface ServedChecks {
  readonly deployedAt: Date;
  readonly providersWithProfileCheck: ReadonlySet<string>;
}

type Served = ReadonlyMap<string, ServedChecks>;
type Row = Readonly<Record<string, unknown>>;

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
        current: true,
        ...said(row["message"]),
      }
    : null;

const lastProfileCheck = (row: Row, deployedAt: Date): AccountAppHealth["check"] => {
  const health = row["health"];
  if ((health !== "ok" && health !== "failed") || row["health_checked_at"] === null) return null;
  const checkedAt = date(row["health_checked_at"]);
  const ranOnActiveDeployment = checkedAt.getTime() >= deployedAt.getTime();
  if (health === "ok") return { status: "healthy", checkedAt, current: ranOnActiveDeployment };
  const refusalOfReplacedCredential =
    row["health_kind"] === "unauthorized" && !yes(row["same_credential"]);
  return {
    status: failed(row["health_kind"]),
    checkedAt,
    current: ranOnActiveDeployment && !refusalOfReplacedCredential,
    ...said(row["health_message"]),
  };
};

const pair = (app: string, account: string) => `${app}\u0000${account}`;

export const makeHostAccountHealth = (options: {
  readonly sql: SqlClient.SqlClient;
  readonly accounts: Pick<Executor["accounts"], "health" | "listHealth" | "check">;
  readonly servedAmong: (apps: ReadonlyArray<AppId>) => Effect.Effect<Served>;
  readonly runProfileCheck: (app: string, account: string) => Effect.Effect<void>;
}): Pick<Executor["accounts"], "health" | "listHealth" | "check"> => {
  const { sql } = options;

  const servedOf = (healths: ReadonlyArray<AccountHealth>) => {
    const apps = [...new Set(healths.flatMap((health) => health.apps.map((entry) => entry.app)))];
    return apps.length === 0 ? Effect.succeed<Served>(new Map()) : options.servedAmong(apps);
  };

  const reported = (healths: ReadonlyArray<AccountHealth>, served: Served) =>
    Effect.gen(function* () {
      if (served.size === 0 || healths.length === 0) return healths;
      const rows = yield* sql`select a.id as account, a.provider, c.app, c.status, c.message,
          c.checked_at, c.health, c.health_kind, c.health_message, c.health_checked_at,
          (c.generation = a.credential_generation) as same_credential
        from executor_accounts a
        left join apps_host_account_checks c on c.account = a.id
          and ${sql.in("c.app", [...served.keys()])}
        where ${sql.in(
          "a.id",
          healths.map((health) => health.account),
        )}`.pipe(Effect.mapError(() => new StorageError()));
      const providers = new Map(
        rows.map((row) => [String(row["account"]), String(row["provider"])]),
      );
      const checks = new Map(
        rows.flatMap((row): Array<[string, Row]> =>
          row["app"] === null ? [] : [[pair(String(row["app"]), String(row["account"])), row]],
        ),
      );
      return healths.map((health): AccountHealth => {
        const provider = providers.get(health.account);
        return {
          ...health,
          apps: health.apps.map((entry) => {
            const app = served.get(entry.app);
            if (app === undefined) return entry;
            const row = checks.get(pair(entry.app, health.account));
            return {
              app: entry.app,
              checkable: provider !== undefined && app.providersWithProfileCheck.has(provider),
              check:
                row === undefined
                  ? null
                  : (refusedCurrentCredential(row) ?? lastProfileCheck(row, app.deployedAt)),
            };
          }),
        };
      });
    });

  return {
    health: (input) =>
      Effect.gen(function* () {
        const health = yield* options.accounts.health(input);
        return (yield* reported([health], yield* servedOf([health])))[0] ?? health;
      }),
    listHealth: (input) =>
      Effect.gen(function* () {
        const healths = yield* options.accounts.listHealth(input);
        return yield* reported(healths, yield* servedOf(healths));
      }),
    check: (input) =>
      Effect.gen(function* () {
        const health = yield* options.accounts.check(input);
        const served = yield* servedOf([health]);
        yield* Effect.forEach(served.keys(), (app) => options.runProfileCheck(app, input.account), {
          concurrency: 4,
          discard: true,
        });
        return (yield* reported([health], served))[0] ?? health;
      }).pipe(Effect.withSpan("apps-host.accounts.check")),
  };
};
