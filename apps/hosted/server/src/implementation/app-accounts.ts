import {
  AccountId,
  CurrentCaller,
  type LinkedAccounts,
  AccountNotFound,
  AppLinkCreatorNotAuthorized,
  AccountRequirement,
  AppId,
  StorageError,
  StorageHost,
  invocationEntries,
  linkedRequirements,
  resolveLinkedAccounts,
  type AccountScope,
  type App,
  type AppAccounts,
  type Executor,
  VersionId,
  type WebhookSourceConfig,
  WebhookSourceFields,
} from "@executor-js/sdk/core";
import {
  permitsAccounts,
  permitsApp,
  permittedTargets,
  type AuthorizationPolicy,
} from "@executor-js/authorization";
import { appsHostAgentAccounts } from "@executor-js/apps-host/portable";
import { Effect, Option, Schema, Struct } from "effect";
import type { SqlClient } from "effect/sql";
import { CurrentUserId } from "../contracts/auth.ts";
import { CurrentPolicy } from "../contracts/authorization.ts";
import { ConnectionAccountUnlinked, RequirementMismatch } from "../contracts/app-accounts.ts";

import { CurrentOrganization, OrganizationForbidden } from "../contracts/organization.ts";
import {
  AppAccountReads,
  appLinkRows,
  checkedAppLinkJson,
  CheckedAppLink,
  creatorRefusal,
  LinkedAccount,
  linkedAccountJson,
  lockCurrentActor,
  ownedAccountIds,
  policyDatabase,
  requireAccountOwnerAs,
  requireAppAccessAs,
  reusedAppLinkPrefix,
  usableAppLinks,
  usableLinks,
  type ResourceAuthority,
} from "./resource-policy.ts";
import { userAccountIds } from "./authorization.ts";
import { recordAppLinkCreatorRefusal } from "./security-audit.ts";

const sqlFailures = {
  SqlError: () => new StorageError(),
  SchemaError: () => new StorageError(),
} as const;

export const linkedAccounts = (
  sql: SqlClient.SqlClient,
  input: { readonly subject: string; readonly apps: readonly AppId[] },
) =>
  Effect.gen(function* () {
    if (input.apps.length === 0) return [];
    const rows = yield* sql`select l.app, l.requirement, a.id, a.provider, a.label, a.description
      from ${usableLinks(sql, input)}
      order by l.app, l.created_at, a.id`;
    return yield* Schema.decodeUnknownEffect(Schema.Array(LinkedAccount))(rows);
  }).pipe(Effect.catchTags(sqlFailures));

export const appLinkedAccounts = (sql: SqlClient.SqlClient, apps: readonly AppId[]) =>
  Effect.gen(function* () {
    if (apps.length === 0) return [];
    const rows = yield* sql`select l.app, l.requirement, a.id, a.provider, a.label, a.description
      from ${usableAppLinks(sql, apps)}
      order by l.app, l.created_at, a.id`;
    return yield* Schema.decodeUnknownEffect(Schema.Array(LinkedAccount))(rows);
  }).pipe(Effect.catchTags(sqlFailures));

export const checkedAppLinkedAccounts = (sql: SqlClient.SqlClient, app: AppId) =>
  Effect.gen(function* () {
    const rows = yield* sql`select l.app, l.requirement, a.id, a.provider, a.label, a.description,
        ${creatorRefusal(sql)} as "creatorRefusal"
      from ${appLinkRows(sql, [app])}
      order by l.created_at, a.id`;
    return yield* Schema.decodeUnknownEffect(Schema.Array(CheckedAppLink))(rows);
  }).pipe(Effect.catchTags(sqlFailures));

export const refuseAppLinkCreators = (
  links: ReadonlyArray<{
    readonly app: AppId;
    readonly id: AccountId;
    readonly requirement: string;
    readonly creatorRefusal: string | null;
  }>,
) =>
  Effect.gen(function* () {
    let refusal: AppLinkCreatorNotAuthorized | undefined;
    for (const link of links) {
      if (link.creatorRefusal === null) continue;
      yield* recordAppLinkCreatorRefusal({ ...link, creatorRefusal: link.creatorRefusal });
      refusal ??= new AppLinkCreatorNotAuthorized({
        app: link.app,
        account: link.id,
        requirement: link.requirement,
      });
    }
    if (refusal !== undefined) return yield* refusal;
  });

export const checkRequirementAppLinks = (
  app: AppId,
  requirements: RequiredAccounts["accounts"],
  links: ReadonlyArray<typeof CheckedAppLink.Type>,
  source?: AccountId,
) =>
  refuseAppLinkCreators(
    Object.entries(requirements).flatMap(([slot, required]) => {
      if (required.scope !== "app") return [];
      const candidates = links.filter((link) => link.app === app && link.requirement === slot);
      if (required.cardinality === "many") return candidates;
      const selected = candidates.find((link) => link.id === source) ?? candidates.at(-1);
      return selected === undefined ? [] : [selected];
    }),
  );

const AccountReadsRow = Schema.Struct({
  user: Schema.fromJsonString(AppAccountReads.fields.user),
  app: Schema.fromJsonString(AppAccountReads.fields.app),
});
export const appAccountReads = (
  sql: SqlClient.SqlClient,
  input: { readonly subject: string; readonly app: AppId },
) =>
  Effect.gen(function* () {
    const json = sql.literal(linkedAccountJson);
    const rows = yield* sql`select
      (select coalesce(json_agg(${json} order by l.created_at, a.id), '[]'::json)::text
        from ${usableLinks(sql, { subject: input.subject, apps: [input.app] })}) as "user",
      (select coalesce(json_agg(${checkedAppLinkJson(sql)} order by l.created_at, a.id),
        '[]'::json)::text from ${appLinkRows(sql, [input.app])}) as app`;
    const read = (yield* Schema.decodeUnknownEffect(Schema.Array(AccountReadsRow))(rows))[0];
    if (read === undefined) return yield* new StorageError();
    return read;
  }).pipe(Effect.catchTags(sqlFailures));

export const permittedLinks = (linked: ReadonlyArray<LinkedAccount>) =>
  Effect.map(CurrentPolicy, (policy) =>
    linked.filter((account) => {
      const targets = permittedTargets(policy.tools, account.app);
      return targets === undefined || targets.accounts.has(account.id);
    }),
  );

export const callerLinkedAccounts = (apps: readonly AppId[]) =>
  Effect.gen(function* () {
    const subject = yield* CurrentUserId;
    if (subject === undefined) return yield* new OrganizationForbidden();
    return yield* permittedLinks(yield* linkedAccounts(yield* policyDatabase, { subject, apps }));
  });

export const newFormatLinks = (executor: Executor, visible: readonly App[], account?: AccountId) =>
  Effect.gen(function* () {
    const host = appsHostAgentAccounts(executor);
    const served = visible
      .filter((app) => app.accounts !== undefined || app.hostDeployment !== undefined)
      .map((app) => app.id);
    if (host === undefined || served.length === 0) return [];
    const caller = yield* CurrentUserId;
    if (caller === undefined) return yield* new OrganizationForbidden();
    const policy = yield* CurrentPolicy;
    return (yield* host.linkedAmong({ among: served, forMember: caller, account })).filter(
      (link) => {
        const pinned =
          link.owner.kind === "app" ? undefined : permittedTargets(policy.tools, link.app);
        return pinned === undefined || pinned.accounts.has(link.account);
      },
    );
  });

const RequiredAccount = AccountRequirement.mapFields(
  Struct.pick(["scope", "provider", "cardinality"]),
);
const RequiredAccountsRow = Schema.Struct({
  id: VersionId,
  accounts: Schema.fromJsonString(Schema.Record(Schema.NonEmptyString, RequiredAccount)),
});
export type RequiredAccounts = Pick<typeof RequiredAccountsRow.Type, "accounts">;
export const requiredAccounts = (versions: ReadonlyArray<VersionId>) =>
  Effect.gen(function* () {
    const found = new Map<VersionId, RequiredAccounts>();
    if (versions.length === 0) return found;
    const sql = yield* policyDatabase;
    // external: Postgres raises on a NUL or half a surrogate pair in JSON it takes apart, which fails every row.
    const rows = yield* sql`with d as materialized (
        select id, case when pg_input_is_valid(requirements::text, 'jsonb')
          then requirements -> 'accounts' end as accounts
        from executor_deployments where ${sql.in("id", versions)}
      )
      select d.id, case json_typeof(d.accounts) when 'object' then (
        select coalesce(json_object_agg(slot.key, json_build_object(
          'scope', coalesce(slot.value -> 'scope', '"user"'),
          'provider', slot.value -> 'provider',
          'cardinality', slot.value -> 'cardinality')), '{}'::json)
        from json_each(d.accounts) slot
      )::text end as accounts
      from d`;
    for (const row of rows) {
      const read = Schema.decodeUnknownOption(RequiredAccountsRow)(row);
      if (Option.isSome(read)) found.set(read.value.id, { accounts: read.value.accounts });
    }
    return found;
  }).pipe(
    Effect.catchTag("SqlError", () => new StorageError()),
    Effect.withSpan("sdk.apps.requirements"),
  );

export type CallerLinks = Effect.Effect<AppAccountReads, StorageError>;

export interface AppVersion {
  readonly app: AppId;
  readonly version: VersionId | null;
  readonly requirements: RequiredAccounts;
}
export type SelectableApp = Pick<App, "id" | "activeVersion"> & Pick<AppVersion, "requirements">;
export const activeVersion = (app: SelectableApp): AppVersion => ({
  app: app.id,
  version: app.activeVersion,
  requirements: app.requirements,
});
const callerRequirements = (version: AppVersion, links?: CallerLinks) =>
  Effect.gen(function* () {
    if (Object.keys(version.requirements.accounts).length === 0)
      return { appLinks: {}, userLinks: {} };
    const read =
      links ??
      Effect.gen(function* () {
        const subject = yield* CurrentUserId;
        if (subject === undefined) return yield* new OrganizationForbidden();
        return yield* appAccountReads(yield* policyDatabase, { subject, app: version.app });
      });
    const reads = yield* read;
    yield* checkRequirementAppLinks(version.app, version.requirements.accounts, reads.app);
    const own = (links: ReadonlyArray<LinkedAccount>) =>
      links
        .filter((link) => link.app === version.app)
        .map((link) => ({ requirement: link.requirement, account: link }));
    return {
      appLinks: linkedRequirements(
        version.requirements.accounts,
        "app",
        own(reads.app.filter((link) => link.creatorRefusal === null)),
      ),
      userLinks: linkedRequirements(
        version.requirements.accounts,
        "user",
        own(yield* permittedLinks(reads.user)),
      ),
    };
  });

export const requireConnectionAccounts = (app: AppId, linked: LinkedAccounts) =>
  Effect.gen(function* () {
    const policy = yield* CurrentPolicy;
    const caller = yield* CurrentCaller;
    if (caller?.provenance?.connectionId === undefined || !permitsApp(policy, app)) return;
    const targets = permittedTargets(policy.tools, app);
    if (targets === undefined || targets.app || Object.keys(linked).length === 0) return;
    const accounts = [...targets.accounts];
    const first = accounts[0];
    if (
      first !== undefined &&
      !Object.values(linked).some((requirement) =>
        requirement.accounts.some((account) => targets.accounts.has(account.id)),
      )
    )
      return yield* new ConnectionAccountUnlinked({ app, accounts: [first, ...accounts.slice(1)] });
  });

export const versionAccounts = (version: AppVersion, links?: CallerLinks) =>
  Effect.gen(function* () {
    const requirements = yield* callerRequirements(version, links);
    yield* requireConnectionAccounts(version.app, requirements.userLinks);
    const resolved = yield* resolveLinkedAccounts({
      app: version.app,
      version: version.version,
      ...requirements,
    });
    const policy = yield* CurrentPolicy;
    if (!permitsAccounts(policy, version.app, userAccountIds(resolved)))
      return yield* new OrganizationForbidden();
    return resolved;
  });
export const stillLinked = (used: AppAccounts, current: AppAccounts) => {
  const now = new Map(invocationEntries(current));
  return invocationEntries(used).every(([slot, ids]) =>
    ids.every((id) => now.get(slot)?.includes(id)),
  );
};
export const hostSelectedAccounts = (policy: AuthorizationPolicy, app: AppId): AppAccounts => {
  const targets = permittedTargets(policy.tools, app);
  return targets === undefined ? { app: {} } : { app: {}, user: { pinned: [...targets.accounts] } };
};
export const callerAccounts = (
  app: SelectableApp & Pick<App, "hostDeployment">,
  links?: CallerLinks,
) =>
  app.hostDeployment === undefined
    ? versionAccounts(activeVersion(app), links)
    : Effect.flatMap(CurrentPolicy, (policy) =>
        permitsApp(policy, app.id)
          ? Effect.succeed(hostSelectedAccounts(policy, app.id))
          : Effect.fail(new OrganizationForbidden()),
      );

export type WebhookSources = Pick<Executor["webhooks"], "link" | "unlink">;

const SourceRow = Schema.Struct({
  actor: WebhookSourceFields.fields.actor,
  status: WebhookSourceFields.fields.status,
});
export const accountSource = (
  sql: SqlClient.SqlClient,
  input: { readonly app: AppId; readonly account: AccountId },
) =>
  Effect.gen(function* () {
    const rows = yield* sql`select actor, status from executor_webhook_sources
      where app = ${input.app} and account = ${input.account}`;
    return (yield* Schema.decodeUnknownEffect(Schema.Array(SourceRow))(rows))[0];
  }).pipe(Effect.catchTags(sqlFailures));
const storage = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError(() => new StorageError()));

const lockLinks = (sql: SqlClient.SqlClient, app: AppId) =>
  sql`select id from executor_apps where id = ${app} for no key update`.pipe(Effect.asVoid);

export const lockAppLinks = (sql: SqlClient.SqlClient, app: AppId) =>
  lockLinks(sql, app).pipe(Effect.catchTag("SqlError", () => new StorageError()));

export const lockAppLinkReuse = (sql: SqlClient.SqlClient, organization: string) =>
  sql`select pg_advisory_xact_lock(hashtextextended(${`executor-app-link-reuse:${organization}`}, 0))`.pipe(
    Effect.asVoid,
    Effect.catchTag("SqlError", () => new StorageError()),
  );

export const lockedChange = <A, E, R>(
  executor: Executor,
  input: {
    readonly app: AppId;
    readonly access: "manage" | "use" | "unlink";
    readonly account?: AccountId | undefined;

    readonly reuse?: boolean | undefined;
  },
  change: (sql: SqlClient.SqlClient, actor: ResourceAuthority) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const sql = yield* policyDatabase;
    return yield* executor[StorageHost].transaction(
      Effect.gen(function* () {
        if (input.reuse === true)
          yield* lockAppLinkReuse(sql, (yield* CurrentOrganization).organization);
        yield* lockAppLinks(sql, input.app);
        const actor = yield* lockCurrentActor;
        if (input.access === "unlink") {
          if (input.account === undefined || !(yield* ownsAccountAs(actor, input.account)))
            yield* requireAppAccessAs(actor, input.app, "manage");
          return yield* change(sql, actor);
        }
        yield* requireAppAccessAs(actor, input.app, input.access);
        if (input.account !== undefined) yield* requireAccountOwnerAs(actor, input.account);
        return yield* change(sql, actor);
      }),
    );
  });

const ownsAccountAs = (actor: ResourceAuthority, account: AccountId) =>
  Effect.map(ownedAccountIds([account], actor), (owned) => owned.has(account));

export interface LinkKey {
  readonly app: AppId;
  readonly requirement: string;
  readonly account: AccountId;
  readonly subject: string | null;
}
const scopeOf = (subject: string | null): AccountScope => (subject === null ? "app" : "user");
const sameSubject = (sql: SqlClient.SqlClient, subject: string | null) =>
  subject === null ? sql`subject is null` : sql`subject = ${subject}`;

const SubjectRow = Schema.Struct({ subject: Schema.NullOr(Schema.String) });
const syncSource = (
  sql: SqlClient.SqlClient,
  webhooks: WebhookSources,
  input: {
    readonly app: AppId;
    readonly account: AccountId;
    readonly actor?: string | undefined;
    readonly config?: typeof WebhookSourceConfig.Type | undefined;
    readonly changed: string | null;
  },
) =>
  Effect.gen(function* () {
    const subjects = (yield* Schema.decodeUnknownEffect(Schema.Array(SubjectRow))(
      yield* sql`select subject from hosted_app_account_links
        where app = ${input.app} and account = ${input.account}
        group by subject order by min(created_at), subject`,
    )).map((row) => row.subject);
    const source = yield* accountSource(sql, input);
    const config = input.config === undefined ? {} : { config: input.config };
    if (subjects.includes(null)) {
      if (
        source === undefined ||
        source.actor !== null ||
        source.status === "removing" ||
        input.changed === null
      )
        yield* storage(webhooks.link({ app: input.app, account: input.account, ...config }));
      return;
    }
    const members = subjects.filter((subject) => subject !== null);
    const live = source !== undefined && source.status !== "removing";
    if (live && source.actor !== null && members.includes(source.actor)) {
      if (input.changed === source.actor)
        yield* storage(
          webhooks.link({ app: input.app, account: input.account, actor: source.actor }),
        );
      return;
    }
    if (input.actor !== undefined && members.includes(input.actor) && !live)
      return yield* storage(
        webhooks.link({ app: input.app, account: input.account, actor: input.actor, ...config }),
      );
    for (const subject of members) {
      const usable = yield* linkedAccounts(sql, { subject, apps: [input.app] });
      if (usable.some((account) => account.id === input.account))
        return yield* storage(
          webhooks.link({ app: input.app, account: input.account, actor: subject }),
        );
    }
    if (source !== undefined && source.status !== "removing")
      yield* webhooks.unlink({ app: input.app, account: input.account }).pipe(
        Effect.catchTag("WebhookNotFound", () => Effect.void),
        storage,
      );
  }).pipe(Effect.catchTags(sqlFailures));

const RequiredRow = Schema.Struct({
  scope: Schema.NullOr(Schema.String),
  provider: Schema.NullOr(Schema.String),
  cardinality: Schema.NullOr(Schema.String),
  accountProvider: Schema.NullOr(Schema.String),
});
const AccountRow = Schema.Struct({ account: AccountId });

export const removeLink = (sql: SqlClient.SqlClient, webhooks: WebhookSources, input: LinkKey) =>
  Effect.gen(function* () {
    yield* lockLinks(sql, input.app);
    const deleted = yield* sql`delete from hosted_app_account_links
      where app = ${input.app} and requirement = ${input.requirement}
        and account = ${input.account} and ${sameSubject(sql, input.subject)}
      returning account`;
    if (deleted.length === 0) return false;
    yield* syncSource(sql, webhooks, {
      app: input.app,
      account: input.account,
      changed: input.subject,
    });
    return true;
  }).pipe(Effect.catchTag("SqlError", () => new StorageError()));

export const addLink = (
  sql: SqlClient.SqlClient,
  webhooks: WebhookSources,
  input: LinkKey & {
    readonly linkedBy: string;
    readonly reused?: boolean;
    readonly config?: typeof WebhookSourceConfig.Type | undefined;
  },
) =>
  Effect.gen(function* () {
    yield* lockLinks(sql, input.app);
    const scope = scopeOf(input.subject);
    const rows = yield* sql`select
        d.requirements::jsonb -> 'accounts' -> ${input.requirement} ->> 'scope' as scope,
        d.requirements::jsonb -> 'accounts' -> ${input.requirement} ->> 'provider' as provider,
        d.requirements::jsonb -> 'accounts' -> ${input.requirement} ->> 'cardinality' as cardinality,
        a.provider as "accountProvider"
      from executor_apps app
      left join executor_deployments d on d.id = app.active_deployment
      left join executor_accounts a on a.id = ${input.account} and a.owner = app.owner
      where app.id = ${input.app}`;
    const required = (yield* Schema.decodeUnknownEffect(Schema.Array(RequiredRow))(rows))[0];
    const refuse = (reason: RequirementMismatch["reason"]) =>
      new RequirementMismatch({ app: input.app, requirement: input.requirement, scope, reason });
    if (required === undefined) return yield* new StorageError();
    if (required.accountProvider === null)
      return yield* new AccountNotFound({ account: input.account });
    if (required.provider === null || (required.scope ?? "user") !== scope)
      return yield* refuse("requirement");
    if (required.provider !== required.accountProvider) return yield* refuse("provider");
    const replaced =
      required.cardinality === "many"
        ? []
        : yield* Schema.decodeUnknownEffect(Schema.Array(AccountRow))(
            yield* sql`select account from hosted_app_account_links
              where app = ${input.app} and requirement = ${input.requirement}
                and ${sameSubject(sql, input.subject)} and account <> ${input.account}
              order by created_at, account`,
          );
    for (const { account } of replaced) yield* removeLink(sql, webhooks, { ...input, account });

    const inserted = yield* sql`insert into hosted_app_account_links
        (app, requirement, subject, account, linked_by, created_at)
      values (${input.app}, ${input.requirement}, ${input.subject}, ${input.account},
        ${input.reused === true ? `${reusedAppLinkPrefix}${input.linkedBy}` : input.linkedBy},
        clock_timestamp())
      ${
        input.subject === null && input.reused !== true
          ? sql`on conflict (app, requirement, account) where subject is null
            do update set linked_by = excluded.linked_by, created_at = excluded.created_at
            where starts_with(hosted_app_account_links.linked_by, ${reusedAppLinkPrefix})
              and exists(select 1 from hosted_account_access p
                where p.account_id = excluded.account and p.personal_user_id = excluded.linked_by)`
          : sql`on conflict do nothing`
      } returning account`;
    if (inserted.length === 0) return replaced.length > 0;
    yield* syncSource(sql, webhooks, {
      app: input.app,
      account: input.account,
      actor: input.subject ?? undefined,
      config: input.config,
      changed: input.subject,
    });
    return true;
  }).pipe(Effect.catchTags(sqlFailures));

export const sourceActorLost = (
  sql: SqlClient.SqlClient,
  webhooks: WebhookSources,
  input: { readonly app: AppId; readonly account: AccountId; readonly actor: string },
) =>
  Effect.gen(function* () {
    yield* lockLinks(sql, input.app);
    const source = yield* accountSource(sql, input);
    if (source === undefined || source.actor !== input.actor || source.status === "removing")
      return;
    const own = yield* linkedAccounts(sql, { subject: input.actor, apps: [input.app] });
    if (own.some((account) => account.id === input.account)) return;
    const subjects = (yield* Schema.decodeUnknownEffect(Schema.Array(SubjectRow))(
      yield* sql`select subject from hosted_app_account_links
        where app = ${input.app} and account = ${input.account} and subject is not null
          and subject <> ${input.actor}
        group by subject order by min(created_at), subject`,
    )).flatMap((row) => (row.subject === null ? [] : [row.subject]));
    for (const subject of subjects) {
      const usable = yield* linkedAccounts(sql, { subject, apps: [input.app] });
      if (usable.some((account) => account.id === input.account))
        return yield* storage(
          webhooks.link({ app: input.app, account: input.account, actor: subject }),
        );
    }
    yield* webhooks.unlink({ app: input.app, account: input.account }).pipe(
      Effect.catchTag("WebhookNotFound", () => Effect.void),
      storage,
    );
  }).pipe(Effect.catchTags(sqlFailures));

const AppLinkRow = Schema.Struct({ app: AppId, requirement: Schema.String });

export const removeAppLinksOf = (
  executor: Executor,
  sql: SqlClient.SqlClient,
  organization: string,
  account: AccountId,
  app?: AppId,
) =>
  executor[StorageHost].transaction(
    Effect.gen(function* () {
      yield* lockAppLinkReuse(sql, organization);
      let removed = false;
      for (let pass = 0; pass < 8; pass++) {
        const rows = yield* Schema.decodeUnknownEffect(Schema.Array(AppLinkRow))(
          yield* sql`select distinct app, requirement from hosted_app_account_links
            where account = ${account} and subject is null
              and ${app === undefined ? sql`true` : sql`app = ${app}`} order by app, requirement`,
        );
        if (rows.length === 0) return removed;
        for (const row of rows)
          if (yield* removeLink(sql, executor.webhooks, { ...row, account, subject: null }))
            removed = true;
      }
      return yield* Effect.logWarning("App links kept reappearing while removing them", {
        account,
      }).pipe(Effect.andThen(Effect.fail(new StorageError())));
    }).pipe(Effect.catchTags(sqlFailures)),
  );

const ReusedLinkRow = Schema.Struct({ app: AppId, requirement: Schema.String, account: AccountId });

export const removeReusedLinksInAppsOf = (
  executor: Executor,
  sql: SqlClient.SqlClient,
  organization: string,
  user: string,
) =>
  executor[StorageHost].transaction(
    Effect.gen(function* () {
      yield* lockAppLinkReuse(sql, organization);
      const rows = yield* Schema.decodeUnknownEffect(Schema.Array(ReusedLinkRow))(
        yield* sql`select l.app, l.requirement, l.account from hosted_app_account_links l
          join hosted_app_access target on target.id = l.app
          left join hosted_account_access p on p.account_id = l.account
          where l.subject is null and starts_with(l.linked_by, ${reusedAppLinkPrefix})
            and target.organization_id = ${organization} and target.creator_id = ${user}
            and p.personal_user_id is distinct from ${user}
          order by l.app, l.requirement, l.account`,
      );
      const removed: Array<typeof ReusedLinkRow.Type> = [];
      for (const row of rows)
        if (yield* removeLink(sql, executor.webhooks, { ...row, subject: null })) removed.push(row);
      return removed;
    }).pipe(Effect.catchTags(sqlFailures)),
  );

export const appLinkApps = (sql: SqlClient.SqlClient, account: AccountId) =>
  Effect.gen(function* () {
    const rows = yield* sql`select distinct app from hosted_app_account_links
      where account = ${account} and subject is null order by app`;
    return (yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ app: AppId })))(
      rows,
    )).map((row) => row.app);
  }).pipe(Effect.catchTags(sqlFailures));
