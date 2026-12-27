import { Effect, Schema } from "effect";
import type { SqlClient } from "effect/sql";
import {
  checkDiagnostic,
  StorageError,
  CurrentCaller,
  type AccountCheckRefused,
  type AccountCheckWarning,
  type AccountConnectionRefused,
  AccountId,
  AppId,
} from "@executor-js/sdk/core";
import { activeDescription, type Broker } from "./accounts.ts";
import type { CheckSaved } from "./check-saved.ts";
import type { PagesLinks } from "./pages.ts";
import type { AppsHost } from "./host-process.ts";

export const AgentLinkCheck = Schema.Struct({
  kind: Schema.String,
  message: Schema.NullOr(Schema.String),
});
export type AgentLinkCheck = typeof AgentLinkCheck.Type;

export interface AgentLink {
  readonly requirement: string;
  readonly account: string;
  readonly createdAt: Date;
  readonly check?: AgentLinkCheck;
}

export type AgentLinkOwner =
  | { readonly kind: "app" }
  | { readonly kind: "user"; readonly userId: string };

const LinkedSlot = Schema.Struct({
  app: AppId,
  account: AccountId,
  requirement: Schema.String,
  scope: Schema.Literals(["user", "app"]),
});

export interface AccountLinkRef {
  readonly app: AppId;
  readonly account: AccountId;
  readonly requirement: string;
  readonly owner: AgentLinkOwner;
}

const Row = Schema.Struct({
  requirement: Schema.String,
  account: Schema.String,
  createdAt: Schema.Date,
  health: Schema.NullOr(Schema.String),
  kind: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
});

export interface AgentAccounts {
  readonly manyRequirements: (app: AppId) => Effect.Effect<ReadonlySet<string>, StorageError>;
  readonly links: (input: {
    readonly app: AppId;
    readonly owner: AgentLinkOwner;
    readonly requirement?: string | undefined;
  }) => Effect.Effect<ReadonlyArray<AgentLink>, StorageError>;
  readonly linkedAmong: (input: {
    readonly among: ReadonlyArray<AppId>;
    readonly forMember: string;
    readonly account?: AccountId | undefined;
  }) => Effect.Effect<ReadonlyArray<AccountLinkRef>, StorageError>;
  readonly checkLinked: (links: ReadonlyArray<AccountLinkRef>) => Effect.Effect<void, StorageError>;
  readonly unlink: (input: {
    readonly app: AppId;
    readonly owner: AgentLinkOwner;
    readonly requirement: string;
    readonly account: string;
  }) => Effect.Effect<boolean, StorageError>;
  readonly check: CheckSaved;
  readonly linkChecked: (
    input: Parameters<CheckSaved>[0],
  ) => Effect.Effect<void, StorageError | AccountConnectionRefused>;
  readonly link: (
    input: Parameters<CheckSaved>[0],
  ) => Effect.Effect<
    AccountCheckWarning | undefined,
    StorageError | AccountCheckRefused | AccountConnectionRefused
  >;
}

export const makeAgentAccounts = (options: {
  readonly sql: SqlClient.SqlClient;
  readonly broker: Broker;
  readonly host: Effect.Effect<AppsHost, unknown>;
  readonly checkedRequirements: (
    apps: ReadonlyArray<AppId>,
  ) => Effect.Effect<ReadonlyMap<string, ReadonlySet<string>>, StorageError>;
  readonly links: PagesLinks;
  readonly checkSaved: CheckSaved;
}): AgentAccounts => {
  const { sql, checkSaved: check } = options;
  const linkChecked: AgentAccounts["linkChecked"] = (input) =>
    options.links
      .linkExisting(input)
      .pipe(
        Effect.mapError((error) =>
          typeof error === "object" &&
          error !== null &&
          (error as { readonly _tag?: unknown })._tag === "AccountConnectionRefused"
            ? (error as AccountConnectionRefused)
            : new StorageError(),
        ),
      );
  return {
    manyRequirements: (app) =>
      activeDescription(sql, app).pipe(
        Effect.map(
          (description) =>
            new Set(
              description?.accounts
                .filter((entry) => entry.many === true)
                .map((entry) => entry.name),
            ),
        ),
        Effect.mapError(() => new StorageError()),
      ),
    links: ({ app, owner, requirement }) =>
      sql`select l.name as requirement, l.account, l.created_at as "createdAt",
        c.health, c.health_kind as kind, c.health_message as message
      from apps_host_account_links l
      left join apps_host_account_checks c on c.app = l.app and c.account = l.account
      where l.app = ${app} and l.state = 'linked'
        and l.owner_kind = ${owner.kind}
        and ${owner.kind === "user" ? sql`l.user_id = ${owner.userId}` : sql`l.user_id is null`}
        and ${requirement === undefined ? sql`true` : sql`l.name = ${requirement}`}
      order by l.name, l.created_at, l.account`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Row))),
        Effect.map((rows) =>
          rows.map((row): AgentLink => ({
            requirement: row.requirement,
            account: row.account,
            createdAt: row.createdAt,
            ...(row.health === "failed" && row.kind !== null
              ? { check: { kind: row.kind, message: checkDiagnostic(row.message) } }
              : {}),
          })),
        ),
        Effect.mapError(() => new StorageError()),
      ),
    linkedAmong: ({ among, forMember, account }) =>
      among.length === 0
        ? Effect.succeed([])
        : sql`select l.app, l.account, l.name as requirement, l.owner_kind as scope
            from apps_host_account_links l
            where l.state = 'linked' and ${sql.in("l.app", among)}
              and (l.owner_kind = 'app' or l.user_id = ${forMember})
              and ${account === undefined ? sql`true` : sql`l.account = ${account}`}
            order by l.app, l.created_at, l.name, l.account`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(LinkedSlot))),
            Effect.map((rows) =>
              rows.map(({ scope, ...link }): AccountLinkRef => ({
                ...link,
                owner: scope === "app" ? { kind: "app" } : { kind: "user", userId: forMember },
              })),
            ),
            Effect.mapError(() => new StorageError()),
          ),
    checkLinked: (links) =>
      Effect.gen(function* () {
        const connectionId = (yield* CurrentCaller)?.provenance?.connectionId;
        const checked = yield* options.checkedRequirements([
          ...new Set(links.map((link) => link.app)),
        ]);
        const firstCheckedSlot = new Map<string, AccountLinkRef>();
        for (const link of links) {
          const key = `${link.app}\u0000${link.account}`;
          if (!firstCheckedSlot.has(key) && checked.get(link.app)?.has(link.requirement) === true)
            firstCheckedSlot.set(key, link);
        }
        yield* Effect.forEach(
          firstCheckedSlot.values(),
          (link) =>
            Effect.gen(function* () {
              const ran = yield* options.broker.checkRun(link.app, link.account);
              const read = yield* Effect.flatMap(options.host, (host) =>
                host.readProfile(
                  link.app,
                  {
                    name: link.requirement,
                    owner: link.owner,
                    accountId: link.account,
                  },
                  connectionId,
                ),
              );
              yield* options.broker.recordProfile(
                link.app,
                link.account,
                read.ok
                  ? read.value
                  : { status: "failed", kind: "unverified", message: read.error.message },
                ran,
              );
            }),
          { concurrency: 4, discard: true },
        );
      }).pipe(
        Effect.mapError(() => new StorageError()),
        Effect.withSpan("apps-host.accounts.checkLinked"),
      ),
    unlink: ({ app, owner, requirement, account }) =>
      Effect.gen(function* () {
        const unlinking = yield* options.broker.unlink(app, {
          name: requirement,
          owner,
          accountId: account,
        });
        if (unlinking)
          yield* Effect.flatMap(options.host, (host) => host.events(app)).pipe(
            Effect.catch((error) =>
              Effect.logWarning("The app host could not be woken for an unlink hook", {
                app,
                reason: String(error),
              }),
            ),
          );
        return unlinking;
      }).pipe(Effect.mapError(() => new StorageError())),
    check,
    linkChecked,
    link: (input) =>
      Effect.gen(function* () {
        const warning = yield* check(input);
        yield* linkChecked(input);
        return warning;
      }),
  };
};
