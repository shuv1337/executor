import {
  AccountId,
  AppId,
  AppNotFound,
  OAuthClientId,
  ProviderId,
  StorageError,
  type Account,
  type App,
} from "@executor-js/sdk/core";
import type { OAuthClientAccess } from "../contracts/oauth-clients.ts";
import { permittedAppIds, permittedTargets, permitsAction } from "@executor-js/authorization";
import { CurrentPolicy } from "../contracts/authorization.ts";
import { Effect, Schema } from "effect";
import type { SqlClient } from "effect/sql";
import { GroupDatabase, GroupId } from "../contracts/groups.ts";
import { CurrentUserId, Principal } from "../contracts/auth.ts";
import {
  CurrentOrganization,
  OrganizationForbidden,
  OrganizationId,
  OrganizationMemberId,
  OrganizationRole,
  organizationOwner,
} from "../contracts/organization.ts";
import { AccessRevision, AppAccess, type AppAudience } from "../contracts/resource-access.ts";
import { organizationPresent } from "./organization-removals.ts";

export const policyDatabase = Effect.flatten(GroupDatabase).pipe(
  Effect.mapError(() => new StorageError()),
);
const Membership = Schema.Struct({ id: OrganizationMemberId, role: OrganizationRole });
const membership = (organization: OrganizationId, user: string | undefined, lock: boolean) =>
  Effect.gen(function* () {
    if (user === undefined) return yield* new OrganizationForbidden();
    const sql = yield* policyDatabase;
    const rows = yield* sql`select id, role from member
      where "organizationId" = ${organization} and "userId" = ${user}
        and ${organizationPresent(sql, organization)}${lock ? sql` for share` : sql``}`;
    const members = yield* Schema.decodeUnknownEffect(Schema.Array(Membership))(rows);
    const member = members[0];
    if (members.length !== 1 || member === undefined) return yield* new OrganizationForbidden();
    return { organization, user, member: member.id, role: member.role };
  }).pipe(
    Effect.catchTags({ SqlError: () => new StorageError(), SchemaError: () => new StorageError() }),
  );
export const resourceAuthority = (organization: OrganizationId, user: string | undefined) =>
  membership(organization, user, false);
export const currentResourceAuthority = Effect.gen(function* () {
  const organization = yield* CurrentOrganization;
  if (organization.memberId === undefined)
    return yield* resourceAuthority(organization.organization, yield* CurrentUserId);
  const user = yield* CurrentUserId;
  if (user === undefined) return yield* new OrganizationForbidden();
  return {
    organization: organization.organization,
    user,
    member: organization.memberId,
    role: organization.role,
  };
});
export type ResourceAuthority = Effect.Success<ReturnType<typeof resourceAuthority>>;
export const lockCurrentActor = Effect.gen(function* () {
  return yield* membership((yield* CurrentOrganization).organization, yield* CurrentUserId, true);
});

const AppPolicy = Schema.Struct({
  app: AppId,
  creator: Schema.NullOr(Principal.fields.userId),
  audience: Schema.Literals(["private", "groups", "everyone"]),
  revision: AccessRevision,
  groups: Schema.Array(GroupId),
  granted: Schema.Boolean,
});
const appAccessOf = (found: typeof AppPolicy.Type, actor: ResourceAuthority) => {
  const audience: typeof AppAudience.Type =
    found.audience === "groups"
      ? { kind: "groups", groups: found.groups }
      : { kind: found.audience };
  return {
    app: found.app,
    creator: found.creator,
    audience,
    revision: found.revision,
    canManage: actor.role !== "member" || found.creator === actor.user,

    canUse:
      found.audience === "private"
        ? found.creator === actor.user
        : found.audience === "everyone" ||
          found.granted ||
          found.creator === actor.user ||
          actor.role === "owner",
  } satisfies typeof AppAccess.Type;
};
export const applicationAccesses = (apps: readonly AppId[], actor: ResourceAuthority) =>
  Effect.gen(function* () {
    if (apps.length === 0) return [];
    const sql = yield* policyDatabase;
    const rows = yield* sql`select p.id as app, p.creator_id as creator, p.audience, p.revision,
    array(select g.group_id from hosted_app_groups g where g.app_id = p.id order by g.group_id) as groups,
    exists(select 1 from hosted_app_groups g join hosted_group_members m on m.group_id = g.group_id
      where g.app_id = p.id and m.member_id = ${actor.member}) as granted
    from hosted_app_access p
    where ${sql.in("p.id", apps)} and p.organization_id = ${actor.organization}`;
    const policies = yield* Schema.decodeUnknownEffect(Schema.Array(AppPolicy))(rows);
    return policies.map((found) => appAccessOf(found, actor));
  }).pipe(
    Effect.catchTags({ SqlError: () => new StorageError(), SchemaError: () => new StorageError() }),
  );

export const applicationAccess = (app: AppId, actor: ResourceAuthority) =>
  applicationAccesses([app], actor).pipe(
    Effect.flatMap((policies) => {
      const access = policies[0];
      return access === undefined
        ? Effect.fail(new OrganizationForbidden())
        : Effect.succeed(access);
    }),
  );

const MemberAppPolicy = Schema.Struct({
  ...Membership.fields,
  app: Schema.NullOr(AppId),
  creator: Schema.NullOr(Principal.fields.userId),
  audience: Schema.NullOr(AppPolicy.fields.audience),
  revision: Schema.NullOr(AccessRevision),
  groups: Schema.NullOr(Schema.Array(GroupId)),
  granted: Schema.Boolean,
});
export const resourceAuthorityForApps = (
  organization: OrganizationId,
  user: string | undefined,
  apps: readonly AppId[],
) =>
  Effect.gen(function* () {
    if (user === undefined) return yield* new OrganizationForbidden();
    const sql = yield* policyDatabase;
    const rows = yield* sql`select m.id, m.role, p.id as app, p.creator_id as creator, p.audience,
    p.revision,
    case when p.id is null then null else
      array(select g.group_id from hosted_app_groups g where g.app_id = p.id order by g.group_id)
    end as groups,
    exists(select 1 from hosted_app_groups g join hosted_group_members gm on gm.group_id = g.group_id
      where g.app_id = p.id and gm.member_id = m.id) as granted
    from member m
    left join hosted_app_access p on ${sql.in("p.id", apps)} and p.organization_id = m."organizationId"
    where m."organizationId" = ${organization} and m."userId" = ${user}
      and ${organizationPresent(sql, organization)}`;
    const found = yield* Schema.decodeUnknownEffect(Schema.Array(MemberAppPolicy))(rows);
    const row = found[0];
    if (row === undefined || found.some((other) => other.id !== row.id))
      return yield* new OrganizationForbidden();
    const actor = { organization, user, member: row.id, role: row.role };
    const access = found.flatMap((policy) =>
      policy.app === null ||
      policy.audience === null ||
      policy.revision === null ||
      policy.groups === null
        ? []
        : [
            appAccessOf(
              {
                app: policy.app,
                creator: policy.creator,
                audience: policy.audience,
                revision: policy.revision,
                groups: policy.groups,
                granted: policy.granted,
              },
              actor,
            ),
          ],
    );
    return { actor, access };
  }).pipe(
    Effect.catchTags({ SqlError: () => new StorageError(), SchemaError: () => new StorageError() }),
  );
export const resourceAuthorityForApp = (
  organization: OrganizationId,
  user: string | undefined,
  app: AppId,
) =>
  Effect.gen(function* () {
    const { actor, access } = yield* resourceAuthorityForApps(organization, user, [app]);
    const [policy] = access;
    if (policy === undefined) return yield* new AppNotFound({ app });
    return { actor, access: policy };
  });

export type LinkScope = { readonly apps: readonly AppId[] } | { readonly account: AccountId };
const linkScope = (sql: SqlClient.SqlClient, scope: LinkScope) =>
  "apps" in scope ? sql.in("l.app", scope.apps) : sql`l.account = ${scope.account}`;

export const usableLinks = (
  sql: SqlClient.SqlClient,
  input: { readonly subject: string } & LinkScope,
) => sql`(select l.app, l.requirement, l.account, l.subject, l.created_at, app.owner
        from hosted_app_account_links l
        join executor_apps app on app.id = l.app
        where l.subject = ${input.subject} and ${linkScope(sql, input)}
        offset 0) l
      join executor_accounts a on a.id = l.account and a.owner = l.owner
      join hosted_account_access p on p.account_id = a.id
        and a.owner = 'organization:' || p.organization_id
      join member m on m."organizationId" = p.organization_id and m."userId" = l.subject
      where p.personal_user_id = m."userId"`;

export const usableAppLinks = (sql: SqlClient.SqlClient, apps: readonly AppId[]) =>
  sql`${appLinkRows(sql, apps)} and ${creatorMayUseAppLink(sql)}`;

export const reusedAppLinkPrefix = "reuse:";

const creatorMayUseAppLink = (sql: SqlClient.SqlClient) =>
  sql`(not starts_with(l.linked_by, ${reusedAppLinkPrefix})
    or (target.creator_id is not null and target.creator_id = p.personal_user_id)
    or coalesce(creator_member.role in ('owner', 'admin'), false))`;

export const appLinkRows = (sql: SqlClient.SqlClient, apps: readonly AppId[]) =>
  sql`(select l.app, l.requirement, l.account, l.created_at, l.linked_by, app.owner
        from hosted_app_account_links l
        join executor_apps app on app.id = l.app
        where l.subject is null and ${linkScope(sql, { apps })}
        offset 0) l
      join executor_accounts a on a.id = l.account and a.owner = l.owner
      join hosted_account_access p on p.account_id = a.id
        and a.owner = 'organization:' || p.organization_id
      join hosted_app_access target on target.id = l.app
        and target.organization_id = p.organization_id
      left join member creator_member on creator_member."organizationId" = target.organization_id
        and creator_member."userId" = target.creator_id
      where exists(select 1 from member owner_member
          where owner_member."organizationId" = p.organization_id
            and owner_member."userId" = p.personal_user_id)`;
export const linkedAccountJson = `json_build_object('app', l.app, 'requirement', l.requirement,
  'id', a.id, 'provider', a.provider, 'label', a.label, 'description', a.description)`;

export const creatorRefusal = (sql: SqlClient.SqlClient) =>
  sql`case when ${creatorMayUseAppLink(sql)} then null else
    json_build_array(l.created_at, creator_member.id, creator_member.xmin::text)::text end`;

export const checkedAppLinkJson = (sql: SqlClient.SqlClient) =>
  sql`(${sql.literal(linkedAccountJson)}::jsonb ||
    jsonb_build_object('creatorRefusal', ${creatorRefusal(sql)}))`;

export const LinkedAccount = Schema.Struct({
  app: AppId,
  requirement: Schema.String,
  id: AccountId,
  provider: ProviderId,
  label: Schema.String,
  description: Schema.NullOr(Schema.String),
});
export type LinkedAccount = typeof LinkedAccount.Type;
export const CheckedAppLink = Schema.Struct({
  ...LinkedAccount.fields,
  creatorRefusal: Schema.NullOr(Schema.String),
});

export const AppAccountReads = Schema.Struct({
  user: Schema.Array(LinkedAccount),
  app: Schema.Array(CheckedAppLink),
});
export type AppAccountReads = typeof AppAccountReads.Type;

const MemberLinksPolicy = Schema.Struct({
  ...MemberAppPolicy.fields,
  userLinks: Schema.String,
  appLinks: Schema.String,
});
export const resourceAuthorityForLinks = (
  organization: OrganizationId,
  user: string | undefined,
  app: AppId,
) =>
  Effect.gen(function* () {
    if (user === undefined) return yield* new OrganizationForbidden();
    const sql = yield* policyDatabase;
    const rows = yield* sql`select m.id, m.role, p.id as app, p.creator_id as creator, p.audience,
    p.revision,
    case when p.id is null then null else
      array(select g.group_id from hosted_app_groups g where g.app_id = p.id order by g.group_id)
    end as groups,
    exists(select 1 from hosted_app_groups g join hosted_group_members gm on gm.group_id = g.group_id
      where g.app_id = p.id and gm.member_id = m.id) as granted,
    (select coalesce(json_agg(${sql.literal(linkedAccountJson)} order by l.created_at, a.id),
      '[]'::json)::text from ${usableLinks(sql, { subject: user, apps: [app] })}) as "userLinks",
    (select coalesce(json_agg(${checkedAppLinkJson(sql)} order by l.created_at, a.id),
      '[]'::json)::text from ${appLinkRows(sql, [app])}) as "appLinks"
    from member m
    left join hosted_app_access p on p.id = ${app} and p.organization_id = m."organizationId"
    where m."organizationId" = ${organization} and m."userId" = ${user}
      and ${organizationPresent(sql, organization)}`;
    const found = yield* Schema.decodeUnknownEffect(Schema.Array(MemberLinksPolicy))(rows);
    const row = found[0];
    if (found.length !== 1 || row === undefined) return yield* new OrganizationForbidden();
    const actor = { organization, user, member: row.id, role: row.role };
    if (row.app === null || row.audience === null || row.revision === null || row.groups === null)
      return yield* new AppNotFound({ app });
    return {
      actor,
      access: appAccessOf(
        {
          app: row.app,
          creator: row.creator,
          audience: row.audience,
          revision: row.revision,
          groups: row.groups,
          granted: row.granted,
        },
        actor,
      ),
      accounts: Effect.all({
        user: Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(LinkedAccount)))(
          row.userLinks,
        ),
        app: Schema.decodeUnknownEffect(Schema.fromJsonString(AppAccountReads.fields.app))(
          row.appLinks,
        ),
      }).pipe(Effect.mapError(() => new StorageError())),
    };
  }).pipe(
    Effect.catchTags({ SqlError: () => new StorageError(), SchemaError: () => new StorageError() }),
  );

const MemberPoliciesLinks = Schema.Struct({
  ...Membership.fields,
  policies: Schema.fromJsonString(Schema.Array(AppPolicy)),
  userLinks: Schema.fromJsonString(Schema.Array(LinkedAccount)),
  appLinks: Schema.fromJsonString(AppAccountReads.fields.app),
});
export const resourceAuthorityForAppsWithLinks = (
  organization: OrganizationId,
  user: string | undefined,
  apps: readonly [AppId, ...AppId[]],
) =>
  Effect.gen(function* () {
    if (user === undefined) return yield* new OrganizationForbidden();
    const sql = yield* policyDatabase;
    const json = sql.literal(linkedAccountJson);
    const rows = yield* sql`select m.id, m.role,
    (select coalesce(json_agg(json_build_object('app', p.id, 'creator', p.creator_id,
        'audience', p.audience, 'revision', p.revision,
        'groups', array(select g.group_id from hosted_app_groups g where g.app_id = p.id
          order by g.group_id),
        'granted', exists(select 1 from hosted_app_groups g
          join hosted_group_members gm on gm.group_id = g.group_id
          where g.app_id = p.id and gm.member_id = m.id))), '[]'::json)::text
      from hosted_app_access p
      where ${sql.in("p.id", apps)} and p.organization_id = m."organizationId") as policies,
    (select coalesce(json_agg(${json} order by l.created_at, a.id), '[]'::json)::text
      from ${usableLinks(sql, { subject: user, apps })}) as "userLinks",
    (select coalesce(json_agg(${checkedAppLinkJson(sql)} order by l.created_at, a.id),
      '[]'::json)::text from ${appLinkRows(sql, apps)}) as "appLinks"
    from member m
    where m."organizationId" = ${organization} and m."userId" = ${user}
      and ${organizationPresent(sql, organization)}`;
    const found = yield* Schema.decodeUnknownEffect(Schema.Array(MemberPoliciesLinks))(rows);
    const row = found[0];
    if (found.length !== 1 || row === undefined) return yield* new OrganizationForbidden();
    const actor = { organization, user, member: row.id, role: row.role };
    return {
      actor,
      access: row.policies.map((policy) => appAccessOf(policy, actor)),
      links: { user: row.userLinks, app: row.appLinks } satisfies AppAccountReads,
    };
  }).pipe(
    Effect.catchTags({ SqlError: () => new StorageError(), SchemaError: () => new StorageError() }),
  );

export const resourceAuthorityForLinksOfApps = (
  organization: OrganizationId,
  user: string | undefined,
  apps: readonly AppId[],
) =>
  Effect.gen(function* () {
    if (user === undefined) return yield* new OrganizationForbidden();
    const sql = yield* policyDatabase;

    const rows = yield* sql`select m.id, m.role, ap.id as app, ap.creator_id as creator,
    ap.audience, ap.revision,
    case when ap.id is null then null else
      array(select g.group_id from hosted_app_groups g where g.app_id = ap.id order by g.group_id)
    end as groups,
    exists(select 1 from hosted_app_groups g join hosted_group_members gm on gm.group_id = g.group_id
      where g.app_id = ap.id and gm.member_id = m.id) as granted,
    (select coalesce(json_agg(${sql.literal(linkedAccountJson)} order by l.created_at, a.id),
      '[]'::json)::text from ${usableLinks(sql, { subject: user, apps })}
      and l.app = ap.id) as "userLinks",
    (select coalesce(json_agg(${checkedAppLinkJson(sql)} order by l.created_at, a.id),
      '[]'::json)::text from ${appLinkRows(sql, apps)} and l.app = ap.id) as "appLinks"
    from member m
    left join hosted_app_access ap on ${sql.in("ap.id", apps)}
      and ap.organization_id = m."organizationId"
    where m."organizationId" = ${organization} and m."userId" = ${user}`;
    const found = yield* Schema.decodeUnknownEffect(Schema.Array(MemberLinksPolicy))(rows);
    const first = found[0];

    if (first === undefined || found.some((other) => other.id !== first.id))
      return yield* new OrganizationForbidden();
    const actor = { organization, user, member: first.id, role: first.role };
    const links = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(LinkedAccount)));
    return new Map(
      found.flatMap((row) =>
        row.app === null || row.audience === null || row.revision === null || row.groups === null
          ? []
          : [
              [
                row.app,
                {
                  access: appAccessOf(
                    {
                      app: row.app,
                      creator: row.creator,
                      audience: row.audience,
                      revision: row.revision,
                      groups: row.groups,
                      granted: row.granted,
                    },
                    actor,
                  ),
                  accounts: Effect.all({
                    user: links(row.userLinks),
                    app: Schema.decodeUnknownEffect(
                      Schema.fromJsonString(AppAccountReads.fields.app),
                    )(row.appLinks),
                  }).pipe(Effect.mapError(() => new StorageError())),
                },
              ] as const,
            ],
      ),
    );
  }).pipe(
    Effect.catchTags({ SqlError: () => new StorageError(), SchemaError: () => new StorageError() }),
  );

export const ownedAccountIds = (accounts: readonly AccountId[], actor: ResourceAuthority) =>
  Effect.gen(function* () {
    if (accounts.length === 0) return new Set<AccountId>();
    const sql = yield* policyDatabase;
    const rows = yield* sql`select p.account_id as account
    from hosted_account_access p
    where ${sql.in("p.account_id", accounts)} and p.organization_id = ${actor.organization}
      and p.personal_user_id = ${actor.user}`;
    const owned = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ account: AccountId })),
    )(rows);
    return new Set(owned.map((found) => found.account));
  }).pipe(
    Effect.catchTags({ SqlError: () => new StorageError(), SchemaError: () => new StorageError() }),
  );

const OAuthClientPolicy = Schema.Struct({
  client: OAuthClientId,
  creator: Schema.NullOr(Principal.fields.userId),
  audience: Schema.Literals(["private", "groups", "everyone"]),
  revision: AccessRevision,
  groups: Schema.Array(GroupId),
  granted: Schema.Boolean,
});
export const oauthClientAccesses = (clients: readonly OAuthClientId[], actor: ResourceAuthority) =>
  Effect.gen(function* () {
    if (clients.length === 0) return [];
    const sql = yield* policyDatabase;
    const rows =
      yield* sql`select p.client_id as client, p.creator_id as creator, p.audience, p.revision,
    array(select g.group_id from hosted_oauth_client_groups g where g.client_id = p.client_id order by g.group_id) as groups,
    exists(select 1 from hosted_oauth_client_groups g join hosted_group_members m on m.group_id = g.group_id
      where g.client_id = p.client_id and m.member_id = ${actor.member}) as granted
    from hosted_oauth_client_access p
    where ${sql.in("p.client_id", clients)} and p.organization_id = ${actor.organization}`;
    const policies = yield* Schema.decodeUnknownEffect(Schema.Array(OAuthClientPolicy))(rows);
    return policies.map((found) => {
      const audience: typeof AppAudience.Type =
        found.audience === "groups"
          ? { kind: "groups", groups: found.groups }
          : { kind: found.audience };
      return {
        client: found.client,
        creator: found.creator,
        audience,
        revision: found.revision,
        canManage: actor.role !== "member",
        canUse:
          found.audience === "private"
            ? found.creator === actor.user
            : found.audience === "everyone" || found.granted,
      } satisfies OAuthClientAccess;
    });
  }).pipe(
    Effect.catchTags({ SqlError: () => new StorageError(), SchemaError: () => new StorageError() }),
  );

export const requireOAuthClientAccessAs = (
  actor: ResourceAuthority,
  client: OAuthClientId,
  action: "manage" | "use",
) =>
  Effect.gen(function* () {
    const access = (yield* oauthClientAccesses([client], actor))[0];
    if (access === undefined || !(action === "use" ? access.canUse : access.canManage))
      return yield* new OrganizationForbidden();
    return access;
  });

export const requireAppAccess = (app: AppId, action: "read" | "manage" | "use") =>
  Effect.map(requireCurrentAppAccess(app, action), ({ access }) => access);
export const requireCurrentAppAccess = (app: AppId, action: "read" | "manage" | "use") =>
  Effect.gen(function* () {
    const checked = yield* resourceAuthorityForApp(
      (yield* CurrentOrganization).organization,
      yield* CurrentUserId,
      app,
    );
    if (!permitsAppAction(checked.access, action)) return yield* new OrganizationForbidden();
    return checked;
  });
const permitsAppAction = (access: typeof AppAccess.Type, action: "read" | "manage" | "use") =>
  action === "use"
    ? access.canUse
    : action === "manage"
      ? access.canManage
      : access.canUse || access.canManage;
export const requireAppAccessAs = (
  actor: ResourceAuthority,
  app: AppId,
  action: "read" | "manage" | "use",
) =>
  Effect.gen(function* () {
    const access = yield* applicationAccess(app, actor);
    if (!permitsAppAction(access, action)) return yield* new OrganizationForbidden();
    return access;
  });

export const requireAppUse = (app: App, organization: OrganizationId, user: string) =>
  Effect.gen(function* () {
    if (app.owner !== organizationOwner(organization)) return yield* new OrganizationForbidden();
    const sql = yield* policyDatabase;
    const rows = yield* sql`select m.role from member m
      join hosted_app_access p on p.organization_id = m."organizationId"
      where m."organizationId" = ${organization} and m."userId" = ${user}
        and ${organizationPresent(sql, organization)}
        and p.id = ${app.id}
        and (p.audience = 'everyone'
          or (p.audience = 'private' and p.creator_id = ${user})
          or (p.audience = 'groups' and (p.creator_id = ${user} or m.role = 'owner' or exists (
            select 1 from hosted_app_groups g
            join hosted_group_members gm on gm.group_id = g.group_id
            where g.app_id = p.id and gm.member_id = m.id))))
      `;
    const result = yield* Schema.decodeUnknownEffect(
      Schema.Array(Schema.Struct({ role: OrganizationRole })),
    )(rows);
    const member = result[0];
    if (result.length !== 1 || member === undefined) return yield* new OrganizationForbidden();
    return {
      organization,
      owner: organizationOwner(organization),
      role: member.role,
      userId: user,
    };
  }).pipe(
    Effect.catchTags({ SqlError: () => new StorageError(), SchemaError: () => new StorageError() }),
    Effect.withSpan("app.ui.authorize.resources"),
  );
export const requireAccountOwner = (account: AccountId) =>
  Effect.flatMap(currentResourceAuthority, (actor) => requireAccountOwnerAs(actor, account));
export const requireAccountOwnerAs = (actor: ResourceAuthority, account: AccountId) =>
  Effect.gen(function* () {
    if (!(yield* ownedAccountIds([account], actor)).has(account))
      return yield* new OrganizationForbidden();
  });

export type AppLinkAuthority = "owner" | "app_link";
const ReusableLink = Schema.Struct({
  account: AccountId,
  app: AppId,
  owner: Principal.fields.userId,
});
const TargetEditors = Schema.Struct({
  creator: Schema.NullOr(Principal.fields.userId),
  role: Schema.NullOr(OrganizationRole),
});

export const appLinkableAccountsAs = (
  actor: ResourceAuthority,
  app: AppId,
  accounts: readonly AccountId[],
  lock = false,
) =>
  Effect.gen(function* () {
    const linkable = new Map<AccountId, AppLinkAuthority>();
    if (accounts.length === 0) return linkable;
    const policy = yield* CurrentPolicy;
    const pinned = permittedTargets(policy.tools, app);
    const owned = yield* ownedAccountIds(accounts, actor);
    for (const account of owned)
      if (pinned === undefined || pinned.accounts.has(account)) linkable.set(account, "owner");
    const others = accounts.filter((account) => !owned.has(account));
    if (others.length === 0 || actor.role === "member") return linkable;
    if (!permitsAction(policy, "read") || !permitsAction(policy, "manage")) return linkable;
    const permitted = permittedAppIds(policy);
    const sql = yield* policyDatabase;
    const [target] = yield* Schema.decodeUnknownEffect(Schema.Array(TargetEditors))(
      yield* sql`select t.creator_id as creator, m.role
        from hosted_app_access t
        left join member m on m."organizationId" = t.organization_id and m."userId" = t.creator_id
        where t.id = ${app} and t.organization_id = ${actor.organization}${lock ? sql` for share of t` : sql``}`,
    );
    if (target === undefined) return linkable;
    const rows = yield* sql`select l.account, l.app, p.personal_user_id as owner
      from hosted_app_account_links l
      join executor_apps app on app.id = l.app
      join executor_accounts a on a.id = l.account and a.owner = app.owner
      join hosted_account_access p on p.account_id = a.id
        and a.owner = 'organization:' || p.organization_id
      join hosted_app_access target on target.id = l.app
        and target.organization_id = p.organization_id
      left join member creator_member on creator_member."organizationId" = p.organization_id
        and creator_member."userId" = target.creator_id
      where l.subject is null and ${sql.in("l.account", others)}
        and p.organization_id = ${actor.organization}
        and ${creatorMayUseAppLink(sql)}
        and exists(select 1 from member owner_member
          where owner_member."organizationId" = p.organization_id
            and owner_member."userId" = p.personal_user_id)${lock ? sql` for share of l` : sql``}`;
    const links = yield* Schema.decodeUnknownEffect(Schema.Array(ReusableLink))(rows);
    const editable = new Set(
      (yield* applicationAccesses([...new Set(links.map((link) => link.app))], actor))
        .filter(
          (access) =>
            access.canManage && (permitted === undefined || permitted.includes(access.app)),
        )
        .map((access) => access.app),
    );
    for (const link of links)
      if (
        editable.has(link.app) &&
        (target.role === "owner" || target.role === "admin" || target.creator === link.owner)
      )
        linkable.set(link.account, "app_link");
    return linkable;
  }).pipe(
    Effect.catchTags({ SqlError: () => new StorageError(), SchemaError: () => new StorageError() }),
  );

export const appLinkableAccounts = (app: AppId, accounts: readonly Account[]) =>
  Effect.gen(function* () {
    const actor = yield* currentResourceAuthority;
    const linkable = yield* appLinkableAccountsAs(
      actor,
      app,
      accounts.map((account) => account.id),
    );
    return accounts.filter((account) => linkable.has(account.id));
  });

export const requireAppLinkableAs = (
  actor: ResourceAuthority,
  app: AppId,
  account: AccountId,
  lock = false,
) =>
  Effect.gen(function* () {
    const authority = (yield* appLinkableAccountsAs(actor, app, [account], lock)).get(account);
    if (authority === undefined) return yield* new OrganizationForbidden();
    return authority;
  });

export const visibleAccounts = (accounts: readonly Account[]) =>
  Effect.flatMap(currentResourceAuthority, (actor) => visibleAccountsAs(actor, accounts));
export const visibleAccountsAs = (actor: ResourceAuthority, accounts: readonly Account[]) =>
  Effect.gen(function* () {
    const owned = yield* ownedAccountIds(
      accounts.map((account) => account.id),
      actor,
    );
    return accounts.filter((account) => owned.has(account.id));
  });

export const visibleAppAccesses = <A extends Pick<App, "id">>(apps: readonly A[]) =>
  Effect.gen(function* () {
    const organization = (yield* CurrentOrganization).organization;
    const user = yield* CurrentUserId;
    if (apps.length === 0) {
      yield* resourceAuthority(organization, user);
      return [];
    }
    const { access } = yield* resourceAuthorityForApps(
      organization,
      user,
      apps.map((app) => app.id),
    );
    const usable = new Map(
      access.filter((policy) => policy.canUse).map((policy) => [policy.app, policy]),
    );
    return apps.flatMap((app) => {
      const policy = usable.get(app.id);
      return policy === undefined ? [] : [{ app, access: policy }];
    });
  });

export const visibleApps = <A extends Pick<App, "id">>(apps: readonly A[]) =>
  Effect.map(visibleAppAccesses(apps), (visible) => visible.map(({ app }) => app));

export const visibleAppsAs = (actor: ResourceAuthority, apps: readonly App[]) =>
  Effect.gen(function* () {
    const policies = yield* applicationAccesses(
      apps.map((app) => app.id),
      actor,
    );
    const usable = new Set(policies.filter((access) => access.canUse).map((access) => access.app));
    return apps.filter((app) => usable.has(app.id));
  });
