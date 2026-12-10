import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import {
  StorageError,
  type AccountHealth,
  type AccountId,
  type App,
  type AppId,
} from "@executor-js/sdk/core";
import { pgliteLayer } from "../../fumadb-effect/src/implementation/pglite.ts";
import { makeHostAccountHealth, withLinkedCheckable } from "../src/node/account-health.ts";
import { makeBroker, onePersonHost } from "../src/node/accounts.ts";
import { migrateAppsHost } from "../src/node/storage.ts";

const app = "app_1" as AppId;
const account = "acc_1" as AccountId;
const unchecked: AccountHealth = {
  account,
  info: null,
  infoCheckedAt: null,
  apps: [{ app, checkable: false, check: null }],
};
const refused = { status: "failed", kind: "unauthorized", message: "refused" } as const;

const noCredential = () => Effect.fail(new StorageError());

const linkedAccount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`create table executor_apps (id text primary key, owner text, active_deployment text)`;
  yield* sql`create table executor_accounts (
    id text primary key, label text, credential_generation integer not null default 0)`;
  yield* migrateAppsHost;
  yield* sql`insert into executor_apps (id, owner) values (${app}, 'organization:one')`;
  yield* sql`insert into executor_accounts (id, label) values (${account}, 'Key')`;
  yield* sql`insert into apps_host_deployments (id, app, owner, build, description, tools, skills)
    values ('dep_1', ${app}, 'organization:one', 'build', '{}'::jsonb, '[]'::jsonb, '[]'::jsonb)`;
  yield* sql`insert into apps_host_active (app, deployment) values (${app}, 'dep_1')`;
  yield* sql`insert into apps_host_account_links (app, name, owner_kind, user_id, account)
    values (${app}, 'key', 'user', 'user_1', ${account})`;
  const broker = makeBroker({
    key: Effect.die("no credential handle is minted here"),
    sql,
    executor: {
      brokeredAccounts: {
        resolve: noCredential,
        resolveForLink: noCredential,
        renewRejected: noCredential,
      },
    },
    accountsUrl: () => Effect.succeed("http://accounts.invalid"),
    members: onePersonHost,
  });
  const health = makeHostAccountHealth({
    sql,
    accounts: {
      health: () => Effect.succeed(unchecked),
      listHealth: () => Effect.succeed([unchecked]),
      check: () => Effect.succeed(unchecked),
    },
  });
  const reported = Effect.map(health.health({ account, apps: [app] }), (read) => {
    const check = read.apps[0]?.check;
    return check === null || check === undefined
      ? null
      : { status: check.status, current: check.current };
  });
  const replaceCredential = sql`update executor_accounts
    set credential_generation = credential_generation + 1 where id = ${account}`;
  return { sql, broker, reported, replaceCredential };
});

const marksPresentCredentialRejected = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql`select c.status, (c.generation = a.credential_generation) as blocks_use
      from apps_host_account_checks c join executor_accounts a on a.id = c.account`,
    ([stored]) => stored?.["status"] === "rejected" && stored["blocks_use"] === true,
  );

it.effect("a refusal an earlier server writes over a recorded one is not reported current", () =>
  Effect.gen(function* () {
    const { sql, broker, reported, replaceCredential } = yield* linkedAccount;
    yield* broker.recordProfile(app, account, refused, yield* broker.checkRun(app, account));
    expect(yield* reported, "a refusal recorded on the active deployment is current").toEqual({
      status: "credentials_rejected",
      current: true,
    });
    yield* replaceCredential;
    yield* sql`insert into apps_host_account_checks
          (app, account, generation, status, message, checked_at)
        select ${app}, a.id, a.credential_generation, 'rejected', 'refused again', now()
        from executor_accounts a where a.id = ${account}
        on conflict (app, account) do update set generation = excluded.generation,
          status = 'rejected', message = excluded.message, checked_at = now()`;
    expect(
      yield* reported,
      "the earlier server's refusal names no deployment of its own, so it is not current",
    ).toEqual({ status: "credentials_rejected", current: false });
  }).pipe(Effect.provide(pgliteLayer())),
);

it.effect(
  "a refusal answered for a credential replaced meanwhile is not held against the new one",
  () =>
    Effect.gen(function* () {
      const { sql, broker, reported, replaceCredential } = yield* linkedAccount;
      const ran = yield* broker.checkRun(app, account);
      yield* replaceCredential;
      yield* broker.recordProfile(app, account, refused, ran);
      expect(
        yield* marksPresentCredentialRejected(sql),
        "the new credential is not marked rejected",
      ).toBe(false);
      expect(yield* reported, "the refusal is reported for the earlier credential only").toEqual({
        status: "credentials_rejected",
        current: false,
      });
    }).pipe(Effect.provide(pgliteLayer())),
);

it.effect("a refusal that does not say which credential it checked marks none rejected", () =>
  Effect.gen(function* () {
    const { sql, broker, reported, replaceCredential } = yield* linkedAccount;
    yield* replaceCredential;
    yield* broker.recordProfile(app, account, refused);
    expect(
      yield* marksPresentCredentialRejected(sql),
      "a hook's late refusal leaves the replaced credential usable",
    ).toBe(false);
    expect(yield* reported, "the refusal is still recorded as a check result").toEqual({
      status: "credentials_rejected",
      current: false,
    });
  }).pipe(Effect.provide(pgliteLayer())),
);

it.effect("only a check of the refused credential clears its refusal", () =>
  Effect.gen(function* () {
    const { sql, broker, replaceCredential } = yield* linkedAccount;
    const earlier = yield* broker.checkRun(app, account);
    yield* replaceCredential;
    const present = yield* broker.checkRun(app, account);
    yield* broker.recordProfile(app, account, refused, present);
    const passed = { status: "ok", info: {} } as const;
    yield* broker.recordProfile(app, account, passed);
    expect(
      yield* marksPresentCredentialRejected(sql),
      "a hook's pass, which names no credential, does not clear the refusal",
    ).toBe(true);
    yield* broker.recordProfile(app, account, passed, earlier);
    expect(
      yield* marksPresentCredentialRejected(sql),
      "a late pass of the replaced credential does not clear it either",
    ).toBe(true);
    yield* broker.recordProfile(app, account, passed, present);
    expect(
      yield* marksPresentCredentialRejected(sql),
      "a pass of the refused credential clears it",
    ).toBe(false);
  }).pipe(Effect.provide(pgliteLayer())),
);

it("checkable comes only from the requirements the caller's links name", () => {
  const described = {
    id: app,
    requirements: { accounts: {} },
    accounts: {
      url: null,
      declared: [
        { name: "key", scope: "user", profile: true },
        { name: "shared", scope: "app", profile: false },
      ],
    },
  } as unknown as App;
  const checkable = (requirements: ReadonlyArray<string>) =>
    withLinkedCheckable(
      [described],
      requirements.map((requirement) => ({ app, account, requirement })),
      [unchecked],
    )[0]?.apps[0]?.checkable;
  expect(
    checkable(["shared"]),
    "a checked member slot the caller's filters dropped does not make the pair checkable",
  ).toBe(false);
  expect(checkable(["shared", "key"])).toBe(true);
  expect(checkable([]), "a pair with no link of the caller's is left as it was").toBe(false);
});
