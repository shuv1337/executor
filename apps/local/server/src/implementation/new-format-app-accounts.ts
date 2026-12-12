import {
  appsHostAgentAccounts,
  appsHostAppView,
  withLinkedCheckable,
  type AgentLink,
} from "@executor-js/apps-host/portable";
import {
  AccountNotFound,
  StorageError,
  accountNeeds,
  type AccountHealth,
  type AccountId,
  type AccountScope,
  type App,
  type AppId,
  type Executor,
} from "@executor-js/sdk/core";
import { Effect } from "effect";
import type { AppAccountLink, AppAccountRequirement } from "../contracts/dashboard.ts";
import { RequirementMismatch } from "../contracts/requirement-mismatch.ts";
import { localOperator } from "./apps-host.ts";

const ownerOf = (scope: AccountScope) =>
  scope === "app"
    ? ({ kind: "app" } as const)
    : ({ kind: "user", userId: localOperator.user.id } as const);

export const localHostLinks = (executor: Executor, apps: readonly App[], account?: AccountId) =>
  appsHostAgentAccounts(executor)?.linkedAmong({
    among: apps
      .filter((app) => app.accounts !== undefined || app.hostDeployment !== undefined)
      .map((app) => app.id),
    forMember: localOperator.user.id,
    account,
  }) ?? Effect.succeed([]);

export const localApiAccounts = (executor: Executor): Executor["accounts"] => {
  const host = appsHostAgentAccounts(executor);
  const { accounts } = executor;
  if (host === undefined) return accounts;
  const single = (input: Parameters<typeof accounts.health>[0], run: boolean) =>
    Effect.gen(function* () {
      const account = yield* accounts.get({ account: input.account, owner: input.owner });
      const apps = yield* executor.apps.list({ owner: account.owner, ids: input.apps });
      const refs = yield* localHostLinks(executor, apps, account.id);
      if (run && refs.length > 0) yield* host.checkLinked(refs);
      const health: AccountHealth = yield* run ? accounts.check(input) : accounts.health(input);
      return withLinkedCheckable(apps, refs, [health])[0] ?? health;
    });
  return {
    ...accounts,
    health: (input) => single(input, false),
    check: (input) => single(input, true),
    listHealth: (input) =>
      Effect.gen(function* () {
        const ids = [...new Set(input.links.map((link) => link.app))];
        const apps = yield* executor.apps.list({ owner: input.owner, ids });
        const refs = yield* localHostLinks(executor, apps);
        return withLinkedCheckable(apps, refs, yield* accounts.listHealth(input));
      }),
  };
};

const served = (executor: Executor, app: AppId) =>
  Effect.gen(function* () {
    const read = yield* appsHostAppView(executor).apps.get({ app });
    const links = appsHostAgentAccounts(executor);
    if (links === undefined) return yield* new StorageError();
    return { app: read, links };
  });

const needOf = (app: App, scope: AccountScope, requirement: string) => {
  const need = accountNeeds(app).find(
    (entry) => entry.name === requirement && entry.scope === scope,
  );
  return need === undefined
    ? Effect.fail(
        new RequirementMismatch({ app: app.id, requirement, scope, reason: "requirement" }),
      )
    : Effect.succeed(need);
};

const views = (executor: Executor, app: App, links: ReadonlyArray<AgentLink>) =>
  Effect.gen(function* () {
    if (links.length === 0) return [];
    const accounts = new Map(
      (yield* executor.accounts.list({ owner: app.owner })).map((account) => [
        account.id as string,
        account,
      ]),
    );
    const refs = links.flatMap((link) => {
      const account = accounts.get(link.account);
      return account === undefined
        ? []
        : [{ app: app.id, account: account.id, requirement: link.requirement }];
    });
    const health = new Map(
      withLinkedCheckable(
        [app],
        refs,
        yield* executor.accounts.listHealth({ owner: app.owner, links: refs }),
      ).map((entry) => [entry.account, entry]),
    );
    return links.flatMap((link): AppAccountLink[] => {
      const account = accounts.get(link.account);
      const checks = account === undefined ? undefined : health.get(account.id);
      return account === undefined
        ? []
        : [
            {
              requirement: link.requirement,
              account,
              createdAt: link.createdAt,
              ...(checks === undefined ? {} : { health: checks }),
              ...(link.check === undefined ? {} : { check: link.check }),
            },
          ];
    });
  });

export const newFormatLinks = (executor: Executor, app: AppId, scope: AccountScope) =>
  Effect.gen(function* () {
    const { app: read, links } = yield* served(executor, app);
    return yield* views(executor, read, yield* links.links({ app, owner: ownerOf(scope) }));
  });

export const newFormatRequirement = (
  executor: Executor,
  input: { readonly app: AppId; readonly scope: AccountScope; readonly requirement: string },
) =>
  Effect.gen(function* () {
    const { app, links } = yield* served(executor, input.app);
    const need = yield* needOf(app, input.scope, input.requirement);
    const linked = new Set(
      (yield* links.links({
        app: input.app,
        owner: ownerOf(input.scope),
        requirement: input.requirement,
      })).map((link) => link.account),
    );
    const all = yield* executor.accounts.list({ owner: app.owner, provider: need.provider });
    return {
      requirement: input.requirement,
      scope: input.scope,
      provider: need.provider,
      cardinality: need.cardinality,
      accounts: [
        ...all
          .filter((account) => linked.has(account.id))
          .map((account) => ({ account, linked: true })),
        ...all
          .filter((account) => !linked.has(account.id))
          .map((account) => ({ account, linked: false })),
      ],
    } satisfies AppAccountRequirement;
  });

export const newFormatRequireRequirement = (
  executor: Executor,
  input: { readonly app: AppId; readonly scope: AccountScope; readonly requirement: string },
) =>
  Effect.flatMap(served(executor, input.app), ({ app }) =>
    needOf(app, input.scope, input.requirement),
  );

export const newFormatLink = (
  executor: Executor,
  input: {
    readonly app: AppId;
    readonly scope: AccountScope;
    readonly requirement: string;
    readonly account: AccountId;
  },
) =>
  Effect.gen(function* () {
    const { app, links } = yield* served(executor, input.app);
    const need = yield* needOf(app, input.scope, input.requirement);
    const account = yield* executor.accounts.get({ owner: app.owner, account: input.account });
    if (account.provider !== need.provider)
      return yield* new RequirementMismatch({
        app: app.id,
        requirement: input.requirement,
        scope: input.scope,
        reason: "provider",
      });
    const warning = yield* links
      .link({
        app: { id: app.id, owner: app.owner },
        requirement: input.requirement,
        account: input.account,
        subject: localOperator.user.id,
      })
      .pipe(
        Effect.catchTag("AccountConnectionRefused", () =>
          Effect.fail(new AccountNotFound({ account: input.account })),
        ),
      );
    const [view] = yield* views(
      executor,
      app,
      (yield* links.links({
        app: input.app,
        owner: ownerOf(input.scope),
        requirement: input.requirement,
      })).filter((link) => link.account === input.account),
    );
    if (view === undefined) return yield* new AccountNotFound({ account: input.account });
    return warning === undefined ? view : { ...view, check: warning };
  });

export const newFormatUnlink = (
  executor: Executor,
  input: {
    readonly app: AppId;
    readonly scope: AccountScope;
    readonly requirement: string;
    readonly account: AccountId;
  },
) =>
  Effect.gen(function* () {
    const { links } = yield* served(executor, input.app);
    const removed = yield* links.unlink({
      app: input.app,
      owner: ownerOf(input.scope),
      requirement: input.requirement,
      account: input.account,
    });
    if (!removed) return yield* new AccountNotFound({ account: input.account });
    return { requirement: input.requirement, account: input.account };
  });
