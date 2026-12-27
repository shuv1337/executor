import { expect, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { HttpClient, HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import {
  StorageError,
  OAuthReconnectRequired,
  makeExecutorStorage,
  type AccountHealth,
  type AccountId,
  type App,
  type AppId,
  type BrokeredAccounts,
  type BrokeredCredential,
  type OwnerId,
  type ProviderDefinition,
  type ProviderId,
  type ResourceLifecycle,
} from "@executor-js/sdk/core";
import { brokerCredentialKey } from "@executor-js/sdk/workerd/broker-credentials";
import { defaultUrlPolicy } from "@executor-js/utils/url-policy";
import { pgliteLayer } from "../../fumadb-effect/src/implementation/pglite.ts";
import { aesGcmCredentials } from "../../sdk/src/implementation/credentials.ts";
import { hostCrypto } from "../../sdk/src/implementation/host-crypto.ts";
import { makeOAuth } from "../../sdk/src/implementation/oauth.ts";
import { makeHostAccountHealth, withLinkedCheckable } from "../src/node/account-health.ts";
import {
  beginUnlink,
  departedCredentialWithheld,
  type EventStart,
  makeAccountEvents,
  recordEvent,
} from "../src/node/account-events.ts";
import { subrequestBudgetReason } from "../src/contracts/limits.ts";
import { makeBroker, onePersonHost } from "../src/node/accounts.ts";
import { migrateAppsHost } from "../src/node/storage-migrations.ts";
import { sha256Hex } from "../src/node/settings-cipher.ts";

const app = "app_1" as AppId;
const account = "acc_1" as AccountId;
const owner = "organization:one" as OwnerId;
const providerId = "prv_1" as ProviderId;
const definition = (scopes: ReadonlyArray<string>): ProviderDefinition => ({
  name: "Mailbox",
  auth: { oauth: { type: "oauth2", discover: "https://mail.test", scopes, response: {} } },
  hosts: ["mail.test"],
});
const provider = definition(["read"]);
const credential = (generation: number, token = "synthetic-access"): BrokeredCredential => ({
  account,
  provider: providerId,
  confinement: { provider },
  method: "oauth",
  fields: Redacted.make({ access_token: token, scope: "read" }),
  expiresAt: undefined,
  generation,
});
const ref = { name: "key", owner: { kind: "user", userId: "user_1" } } as const;
const use = { caller: null, sharedListing: false, hostOrigins: [] };
const unchecked: AccountHealth = {
  account,
  info: null,
  infoCheckedAt: null,
  apps: [{ app, checkable: false, check: null }],
};
const refused = { status: "failed", kind: "unauthorized", message: "refused" } as const;

const noCredential = () => Effect.fail(new StorageError());
const retireDeployment = (sql: SqlClient.SqlClient) =>
  sql`update apps_host_active set deployment = 'dep_2' where app = ${app}`;

const setupLinkedAccount = (oauth?: {
  readonly client: HttpClient.HttpClient;
  readonly raw: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const declared = oauth?.raw ? { name: provider.name, auth: provider.auth } : provider;
    let brokered: BrokeredAccounts | undefined;
    if (oauth === undefined) {
      yield* sql`create table executor_apps (id text primary key, owner text, active_deployment text)`;
      yield* sql`create table executor_accounts (
      id text primary key, label text, provider text, credential_generation integer not null default 0)`;
      yield* sql`create table executor_providers (id text primary key, definition jsonb)`;
      yield* sql`insert into executor_apps (id, owner) values (${app}, ${owner})`;
      yield* sql`insert into executor_accounts (id, label, provider) values (${account}, 'Key', ${providerId})`;
      yield* sql`insert into executor_providers values (${providerId}, ${JSON.stringify(declared)}::jsonb)`;
    } else {
      const storage = yield* makeExecutorStorage({ provider: "postgresql" });
      yield* storage.migrate;
      const crypto = yield* hostCrypto;
      const credentials = yield* aesGcmCredentials(
        Redacted.make("0".repeat(64)),
        globalThis.crypto,
      );
      const fields = credential(0).fields;
      const encrypted = yield* credentials.encrypt(account, fields);
      const grant = yield* credentials.encrypt(
        account,
        Redacted.make({
          server: {
            issuer: "https://mail.test",
            authorization_endpoint: "https://mail.test/authorize",
            token_endpoint: "https://mail.test/token",
          },
          client: { client_id: "fixture", token_endpoint_auth_method: "none" },
          response: {},
          fields: Redacted.value(fields),
          generation: 0,
          refreshToken: "synthetic-refresh",
        }),
      );
      yield* sql`insert into executor_apps (id, owner, code, name, slug, created_at)
      values (${app}, ${owner}, 'code_fixture', 'Fixture', 'fixture', now())`;
      yield* sql`insert into executor_providers values (${providerId}, ${JSON.stringify(declared)}::jsonb)`;
      yield* sql`insert into executor_accounts (id, owner, label, provider, method, encrypted_credentials, created_at)
      values (${account}, ${owner}, 'Key', ${providerId}, 'oauth', ${encrypted}, now())`;
      yield* sql`insert into executor_oauth_grants (id, encrypted, status, updated_at)
      values (${account}, ${grant}, 'ready_fixture', now())`;
      const required = {
        provider: providerId,
        definition: declared,
        scope: "user",
        cardinality: "one",
      } as const;
      brokered = makeOAuth(
        storage.orm("4.0.17"),
        credentials,
        crypto,
        { httpClient: oauth.client, urlPolicy: defaultUrlPolicy, clientName: "fixture" },
        {
          newFormatAccounts: {
            linked: () => Effect.succeed(true),
            requirement: () => Effect.succeed(required),
          },
        } as unknown as ResourceLifecycle,
      ).brokeredAccounts;
    }
    yield* migrateAppsHost;
    const description = (declared: ProviderDefinition) =>
      JSON.stringify({ accounts: [{ name: ref.name, owner: "user", provider: declared }] });
    yield* sql`insert into apps_host_deployments (id, app, owner, build, description, tools, skills)
    values ('dep_1', ${app}, ${owner}, 'build', ${description(oauth === undefined ? definition(["read", "write"]) : declared)}::jsonb, '[]'::jsonb, '[]'::jsonb),
           ('dep_2', ${app}, ${owner}, 'build', ${description(declared)}::jsonb, '[]'::jsonb, '[]'::jsonb)`;
    yield* sql`insert into apps_host_active (app, deployment) values (${app}, 'dep_1')`;
    yield* sql`insert into apps_host_account_links (app, name, owner_kind, user_id, account)
    values (${app}, 'key', 'user', 'user_1', ${account})`;
    const make = (overrides: Partial<BrokeredAccounts> = {}) =>
      makeBroker({
        key: brokerCredentialKey("synthetic-account-health-test"),
        sql,
        executor: {
          brokeredAccounts: {
            resolve: noCredential,
            resolveForLink: noCredential,
            renewRejected: noCredential,
            ...brokered,
            ...overrides,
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
    const redeploy = retireDeployment(sql);
    return { sql, broker: make(), make, health, reported, replaceCredential, redeploy };
  }).pipe(Effect.provide([Digest.layerWebCrypto, SecureRandom.layerWebCrypto]));

const linkedAccount = setupLinkedAccount();

const issuedToken = (broker: ReturnType<typeof makeBroker>) =>
  Effect.flatMap(broker.token(app, ref, use), (result) =>
    result.ok ? Effect.succeed(result.value.token) : Effect.die(result.error),
  );

it.effect(
  "external-only callers cannot report a managed credential rejected even with a raw token",
  () =>
    Effect.gen(function* () {
      const { make, redeploy } = yield* linkedAccount;
      const broker = make({
        resolve: () =>
          Effect.succeed({
            ...credential(0),
            confinement: { provider, managed: true },
          }),
        renewRejected: () =>
          Effect.die("an external-only invocation cannot renew a managed credential"),
      });
      const oldHandle = yield* issuedToken(broker);
      yield* redeploy;
      for (const token of ["unsealed-fixture", oldHandle])
        expect(
          yield* broker.rejected(app, ref, token, { ...use, externalOnly: true }),
        ).toMatchObject({
          ok: false,
          error: { reason: "NotLinked" },
        });
    }).pipe(Effect.provide(pgliteLayer())),
);

it.effect("a raw token refusal still renews its current OAuth grant", () =>
  Effect.gen(function* () {
    const client = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({
            access_token: "synthetic-renewed",
            scope: "read",
          }),
        ),
      ),
    );
    const { broker } = yield* setupLinkedAccount({ client, raw: true });
    const token = yield* issuedToken(broker);
    expect(token).toBe("synthetic-access");
    expect(yield* broker.rejected(app, ref, token, use)).toEqual({
      ok: true,
      value: { renewed: true },
    });
    expect(yield* issuedToken(broker)).toBe("synthetic-renewed");
  }).pipe(Effect.provide(pgliteLayer())),
);

it.effect("a provider refusal during redeploy does not mark the OAuth grant reconnect", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    let refreshes = 0;
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        refreshes++;
        yield* retireDeployment(sql).pipe(Effect.orDie);
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ error: "invalid_grant" }, { status: 400 }),
        );
      }),
    );
    const { broker } = yield* setupLinkedAccount({ client, raw: false });
    const token = yield* issuedToken(broker);
    const refusal = yield* broker.rejected(app, ref, token, use);
    expect(refreshes).toBe(1);
    expect((yield* broker.token(app, ref, use)).ok).toBe(true);
    expect(refusal).toEqual({ ok: true, value: { renewed: true } });
  }).pipe(Effect.provide(pgliteLayer())),
);

it.effect("a retired deployment's token does not trigger renewal on the active deployment", () =>
  Effect.gen(function* () {
    const { make, redeploy } = yield* linkedAccount;
    const broker = make({
      resolve: () => Effect.succeed(credential(0)),
      renewRejected: () => Effect.die("the retired deployment did not issue this credential again"),
    });
    const token = yield* issuedToken(broker);
    yield* redeploy;
    expect(yield* broker.rejected(app, ref, token, use)).toEqual({
      ok: true,
      value: { renewed: true },
    });
    expect((yield* broker.token(app, ref, use)).ok).toBe(true);
  }).pipe(Effect.provide(pgliteLayer())),
);

for (const replaced of [false, true]) {
  const timing = replaced ? "after replacement" : "without replacement";
  it.effect(`a just-renewed token's refusal ${timing}`, () =>
    Effect.gen(function* () {
      const { sql, make, replaceCredential } = yield* linkedAccount;
      let resolving = Effect.void as Effect.Effect<void, unknown>;
      const broker = make({
        resolve: () => resolving.pipe(Effect.orDie, Effect.as(credential(0))),
        renewRejected: () => Effect.die("a just-renewed token must not renew again"),
      });
      const token = yield* issuedToken(broker);
      const hash = yield* sha256Hex("synthetic-access");
      yield* sql`insert into apps_host_account_checks (app, account, generation, status, renewed_hash)
        values (${app}, ${account}, 0, 'ok', ${hash})`;
      if (replaced) resolving = Effect.asVoid(replaceCredential);
      expect(yield* broker.rejected(app, ref, token, use)).toEqual({
        ok: true,
        value: { renewed: false },
      });
      expect(yield* marksPresentCredentialRejected(sql)).toBe(!replaced);
    }).pipe(Effect.provide(pgliteLayer())),
  );

  it.effect(`a renewal's reconnect refusal ${timing}`, () =>
    Effect.gen(function* () {
      const { sql, make, replaceCredential } = yield* linkedAccount;
      const broker = make({
        resolve: () => Effect.succeed(credential(0)),
        renewRejected: ({ generation }) =>
          Effect.gen(function* () {
            expect(generation).toBe(0);
            if (replaced) yield* replaceCredential.pipe(Effect.orDie);
            return yield* new OAuthReconnectRequired({ account });
          }),
      });
      const token = yield* issuedToken(broker);
      expect(yield* broker.rejected(app, ref, token, use)).toEqual({
        ok: true,
        value: { renewed: false },
      });
      expect(yield* marksPresentCredentialRejected(sql)).toBe(!replaced);
    }).pipe(Effect.provide(pgliteLayer())),
  );

  it.effect(`a successful renewal records only its own credential ${timing}`, () =>
    Effect.gen(function* () {
      const { sql, make, replaceCredential, broker: checks } = yield* linkedAccount;
      const broker = make({
        resolve: () => Effect.succeed(credential(0)),
        renewRejected: () =>
          Effect.gen(function* () {
            if (replaced) {
              yield* replaceCredential;
              yield* checks.recordProfile(
                app,
                account,
                refused,
                yield* checks.checkRun(app, account),
              );
            }
            return { outcome: "renewed", credential: credential(0, "synthetic-renewed") } as const;
          }).pipe(Effect.orDie),
      });
      const token = yield* issuedToken(broker);
      expect(yield* broker.rejected(app, ref, token, use)).toEqual({
        ok: true,
        value: { renewed: true },
      });
      const rows = yield* sql`select status, renewed_hash from apps_host_account_checks`;
      expect(rows).toEqual([
        replaced
          ? { status: "rejected", renewed_hash: null }
          : { status: "ok", renewed_hash: yield* sha256Hex("synthetic-renewed") },
      ]);
    }).pipe(Effect.provide(pgliteLayer())),
  );
}

const extraScope = [{ name: ref.name, definition: definition(["read", "write"]) }];

for (const change of ["none", "credential", "deployment"] as const) {
  it.effect(`outgrown only refuses the grant inspected by the active deployment (${change})`, () =>
    Effect.gen(function* () {
      const { make, replaceCredential, redeploy } = yield* linkedAccount;
      let resolving =
        change === "credential"
          ? replaceCredential
          : change === "deployment"
            ? redeploy
            : undefined;
      const broker = make({
        resolve: () =>
          Effect.gen(function* () {
            const change = resolving;
            resolving = undefined;
            if (change !== undefined) yield* change.pipe(Effect.orDie);
            return credential(0);
          }),
      });
      expect(yield* broker.outgrown(app, owner, "dep_1", extraScope)).toEqual(
        new Set(change === "none" ? ["key"] : []),
      );
      if (change === "deployment")
        expect(
          yield* broker.outgrown(app, owner, "dep_2", [{ name: ref.name, definition: provider }]),
        ).toEqual(new Set());
      expect((yield* broker.token(app, ref, use)).ok).toBe(change !== "none");
    }).pipe(Effect.provide(pgliteLayer())),
  );
}

it.effect("outgrown reports lookup failures without making the account need reconnection", () =>
  Effect.gen(function* () {
    const { sql, broker } = yield* linkedAccount;
    const result = yield* Effect.result(broker.outgrown(app, owner, "dep_1", extraScope));
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "StorageError" } });
    expect(yield* marksPresentCredentialRejected(sql)).toBe(false);
  }).pipe(Effect.provide(pgliteLayer())),
);

const marksPresentCredentialRejected = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql`select c.status, (c.generation = a.credential_generation) as blocks_use
      from apps_host_account_checks c join executor_accounts a on a.id = c.account`,
    ([stored]) => stored?.["status"] === "rejected" && stored["blocks_use"] === true,
  );

it.effect("a refusal an earlier server writes over a recorded one is not reported current", () =>
  Effect.gen(function* () {
    const { sql, broker, health, reported, replaceCredential } = yield* linkedAccount;
    yield* broker.recordProfile(app, account, refused, yield* broker.checkRun(app, account));
    expect(yield* reported, "a refusal recorded on the active deployment is current").toEqual({
      status: "credentials_rejected",
      current: true,
    });
    yield* replaceCredential;
    yield* sql`insert into apps_host_account_checks
          (app, account, generation, status, message, checked_at)
        select ${app}, a.id, a.credential_generation, 'rejected', 'Authorization: Bearer old-secret at 10.1.2.3', now()
        from executor_accounts a where a.id = ${account}
        on conflict (app, account) do update set generation = excluded.generation,
          status = 'rejected', message = excluded.message, checked_at = now()`;
    expect(
      yield* reported,
      "the earlier server's refusal names no deployment of its own, so it is not current",
    ).toEqual({ status: "credentials_rejected", current: false });
    expect((yield* health.health({ account, apps: [app] })).apps[0]?.check?.message).toBe(
      "The check failed.",
    );
  }).pipe(Effect.provide(pgliteLayer())),
);

const echoedRefusal = { ...refused, message: "Provider refused synthetic-access" };
const echoedIdentity = {
  status: "ok",
  info: { displayName: "Member synthetic-access", externalId: "id-synthetic-access" },
} as const;

const storedIdentity = (sql: SqlClient.SqlClient) =>
  sql`select c.info, c.identity_info, l.external_id from apps_host_account_checks c
    join apps_host_account_links l using (app, account)
    where c.app = ${app} and c.account = ${account}`;

for (const run of ["stale", "missing"] as const) {
  it.effect(
    `a manual check with a ${run} run discards provider text and leaves the replacement usable`,
    () =>
      Effect.gen(function* () {
        const { sql, make, health, replaceCredential } = yield* linkedAccount;
        let held = credential(0);
        const broker = make({ resolve: () => Effect.succeed(held) });
        const ran = run === "stale" ? yield* broker.checkRun(app, account) : undefined;
        yield* replaceCredential;
        held = credential(1, "synthetic-replacement");
        expect(yield* broker.recordProfile(app, account, echoedRefusal, ran)).toEqual({
          status: "failed",
          kind: "unauthorized",
          message: "The check failed.",
          info: null,
        });
        const saved = yield* health.health({ account, apps: [app] });
        expect(saved.apps[0]?.check).toMatchObject({
          status: "credentials_rejected",
          current: false,
          message: "The check failed.",
        });
        expect(yield* marksPresentCredentialRejected(sql)).toBe(false);
        expect((yield* broker.token(app, ref, use)).ok).toBe(true);
        expect(yield* broker.recordProfile(app, account, echoedIdentity, ran)).toEqual({
          status: "ok",
          kind: null,
          message: null,
          info: null,
        });
        expect(yield* storedIdentity(sql)).toEqual([
          { info: null, identity_info: null, external_id: null },
        ]);
      }).pipe(Effect.provide(pgliteLayer())),
  );
}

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

const hookEvents = (
  sql: SqlClient.SqlClient,
  broker: ReturnType<typeof makeBroker>,
  retryAfterMs?: readonly number[],
) =>
  makeAccountEvents({
    sql,
    retryAfterMs,
    redactHookError: broker.redactHookError,
    recordProfile: broker.recordProfile,
  });

const failedHook = (
  sql: SqlClient.SqlClient,
  events: ReturnType<typeof makeAccountEvents>,
  id: string,
  message: string,
  reason = "HookFailed",
  claim?: EventStart,
) =>
  Effect.gen(function* () {
    const started = claim ?? (yield* events.start(app, id, "build"));
    if (!started.deliver) return yield* Effect.die("The hook was not claimed");
    yield* events.result(
      app,
      id,
      { ok: false, error: { reason, message } },
      started.claim,
      started.ran,
      started.unlinkGeneration,
    );
    const [stored] =
      yield* sql`select state, last_error from apps_host_account_events where id = ${id}`;
    const listed = (yield* events.failures(app)).find((row) => row["id"] === id);
    expect(listed?.["last_error"], "the overdue-events read returns the stored message").toBe(
      stored?.["last_error"],
    );
    return stored;
  });

it.effect(
  "failed link and deploy hooks redact complete credentials before bounding the stored error",
  () =>
    Effect.gen(function* () {
      const { sql, make } = yield* linkedAccount;
      const secret = "synthetic-access-" + "x".repeat(2100);
      const broker = make({
        resolve: (input) => {
          expect(input).toEqual({ app: { id: app, owner }, account, readOnly: true });
          return Effect.succeed({
            ...credential(0),
            fields: Redacted.make({ access_token: secret, other: "Z", empty: "" }),
          });
        },
      });
      const events = hookEvents(sql, broker);
      const link = yield* recordEvent(sql, { ...ref, app, account, kind: "linked", cause: "link" });
      expect(
        yield* failedHook(sql, events, link, `Denied Z exsec_ab12_ exsec2_abcd_ ${secret} Z`),
      ).toEqual({
        state: "pending",
        last_error: "Denied [credential] [credential] [credential] [credential] [credential]",
      });
      const deploy = yield* recordEvent(sql, {
        ...ref,
        app,
        account,
        kind: "linked",
        cause: "deploy",
      });
      const prefix = ".".repeat(1988);
      expect(yield* failedHook(sql, events, deploy, `${prefix}${secret} trailing text`)).toEqual({
        state: "pending",
        last_error: prefix + "[credential]",
      });
    }).pipe(Effect.provide(pgliteLayer())),
);

it.effect("failed hooks discard their text if the held credential is unavailable or replaced", () =>
  Effect.gen(function* () {
    const { sql, make, broker } = yield* linkedAccount;
    for (const source of [
      broker,
      make({ resolve: () => Effect.succeed(credential(1, "replacement")) }),
      { ...broker, redactHookError: noCredential },
    ]) {
      const id = yield* recordEvent(sql, { ...ref, app, account, kind: "linked", cause: "deploy" });
      expect(
        yield* failedHook(
          sql,
          hookEvents(sql, source, []),
          id,
          "Denied synthetic-access exsec2_abcd_",
        ),
      ).toEqual({
        state: "failed",
        last_error: "The account hook failed.",
      });
    }
  }).pipe(Effect.provide(pgliteLayer())),
);

it.effect(
  "failed hooks without a verified generation discard the message without reading credentials",
  () =>
    Effect.gen(function* () {
      const { sql, make } = yield* linkedAccount;
      let reads = 0;
      const events = hookEvents(
        sql,
        make({
          resolve: () => {
            reads++;
            return Effect.succeed(credential(1, "replacement"));
          },
        }),
        [],
      );
      for (const build of [undefined, "retired-build", "build"]) {
        const id = yield* recordEvent(sql, { ...ref, app, account, kind: "linked", cause: "link" });
        const started = yield* events.start(app, id, build);
        if (!started.deliver) return yield* Effect.die("The hook was not claimed");
        expect(started.ran !== undefined).toBe(build === "build");
        expect(started.unlinkGeneration).toBeUndefined();
        const omittedRun = { deliver: true as const, claim: started.claim };
        expect(
          yield* failedHook(
            sql,
            events,
            id,
            "Denied synthetic-access",
            "HookFailed",
            build === "build" ? omittedRun : started,
          ),
        ).toEqual({
          state: "failed",
          last_error: "The account hook failed.",
        });
      }
      expect(reads).toBe(0);
    }).pipe(Effect.provide(pgliteLayer())),
);

for (const rotated of [false, true]) {
  it.effect(
    `an unlink hook stores a safe error with a ${rotated ? "replaced" : "matching"} credential generation`,
    () =>
      Effect.gen(function* () {
        const { sql, make, replaceCredential } = yield* linkedAccount;
        let held = credential(0);
        const events = hookEvents(sql, make({ resolve: () => Effect.succeed(held) }));
        const id = yield* beginUnlink(sql, { ...ref, app, account, cause: "unlink" });
        if (id === undefined) return yield* Effect.die("The unlink hook was not scheduled");
        const started = yield* events.start(app, id, "build");
        expect(started).toEqual({
          deliver: true,
          claim: expect.any(String),
          remainingMs: expect.any(Number),
          unlinkGeneration: 0,
        });
        if (rotated) {
          yield* replaceCredential;
          held = credential(1, "replacement");
        }
        expect(
          yield* failedHook(sql, events, id, "Denied synthetic-access", "HookFailed", started),
        ).toEqual({
          state: "failed",
          last_error: rotated ? "The account hook failed." : "Denied [credential]",
        });
      }).pipe(Effect.provide(pgliteLayer())),
  );
}

for (const withheld of [false, true]) {
  it.effect(
    `unlink errors redact credentials before adding the ${withheld ? "withheld" : "retry limit"} explanation`,
    () =>
      Effect.gen(function* () {
        const { sql, make } = yield* linkedAccount;
        const events = hookEvents(sql, make({ resolve: () => Effect.succeed(credential(0)) }), []);
        const id = yield* beginUnlink(sql, { ...ref, app, account, cause: "unlink" });
        if (id === undefined) return yield* Effect.die("The unlink hook was not scheduled");
        if (withheld)
          yield* sql`update apps_host_account_events set last_error = ${departedCredentialWithheld} where id = ${id}`;
        const stored = yield* failedHook(
          sql,
          events,
          id,
          "Denied synthetic-access exsec2_abcd_",
          subrequestBudgetReason,
        );
        const safe = "Denied [credential] [credential]";
        expect(stored).toEqual({
          state: "failed",
          last_error: withheld
            ? `${departedCredentialWithheld} The hook also failed: ${safe}`
            : expect.stringMatching(
                /^Denied \[credential\] \[credential\] Executor ran it 1 times and gives up/u,
              ),
        });
      }).pipe(Effect.provide(pgliteLayer())),
  );
}

it.effect(
  "hooks without a verified build discard profile content without reading credentials",
  () =>
    Effect.gen(function* () {
      const { sql, make, health, reported } = yield* linkedAccount;
      let reads = 0;
      const broker = make({
        resolve: () => {
          reads++;
          return Effect.succeed(credential(0));
        },
      });
      const events = hookEvents(sql, broker);
      for (const [cause, build, profile] of [
        ["link", undefined, echoedRefusal],
        ["deploy", "retired-build", echoedIdentity],
      ] as const) {
        const id = yield* recordEvent(sql, { ...ref, app, account, kind: "linked", cause });
        const started = yield* events.start(app, id, build);
        if (!started.deliver) return yield* Effect.die("The hook was not claimed");
        expect(started.ran).toBeUndefined();
        yield* events.result(app, id, { ok: true, profile }, started.claim, started.ran);
        if (profile.status === "failed") {
          const saved = yield* health.health({ account, apps: [app] });
          expect(saved.apps[0]?.check).toMatchObject({
            status: "credentials_rejected",
            current: false,
            message: "The check failed.",
          });
          expect(yield* marksPresentCredentialRejected(sql)).toBe(false);
        } else {
          expect(yield* reported).toEqual({ status: "healthy", current: false });
          expect(yield* storedIdentity(sql)).toEqual([
            { info: null, identity_info: null, external_id: null },
          ]);
        }
      }
      expect(reads).toBe(0);
    }).pipe(Effect.provide(pgliteLayer())),
);

it.effect("link and deploy hooks bind identity and refusals to their own run", () =>
  Effect.gen(function* () {
    const { sql, make, health, reported, replaceCredential, redeploy } = yield* linkedAccount;
    let held = credential(0);
    const broker = make({
      resolve: ({ readOnly }) =>
        readOnly ? Effect.succeed(held) : Effect.die("redaction must not renew credentials"),
    });
    const events = hookEvents(sql, broker);
    const start = (cause: "link" | "deploy", build = "build") =>
      Effect.gen(function* () {
        const id = yield* recordEvent(sql, { ...ref, app, account, kind: "linked", cause });
        const claimed = yield* events.start(app, id, build);
        if (!claimed.deliver) return yield* Effect.die("The hook was not claimed");
        return (profile: Parameters<typeof broker.recordProfile>[2]) =>
          events.result(app, id, { ok: true, profile }, claimed.claim, claimed.ran);
      });
    const passed = {
      status: "ok",
      info: { displayName: "Member synthetic-access exsec2_abcd_", externalId: "member-id" },
    } as const;
    const read = health.health({ account, apps: [app] });
    yield* (yield* start("link"))(passed);
    expect(yield* reported, "the link hook is current").toEqual({
      status: "healthy",
      current: true,
    });
    const verified = yield* read;
    expect(verified.info).toEqual({
      displayName: "Member [credential] [credential]",
      externalId: "member-id",
    });
    expect(verified.infoCheckedAt).not.toBeNull();
    yield* (yield* start("deploy"))({ ...refused, message: "The service answered HTTP 401." });
    expect(yield* reported).toEqual({ status: "credentials_rejected", current: true });
    expect(yield* marksPresentCredentialRejected(sql)).toBe(true);
    const denied = yield* broker.token(app, ref, { ...use, hostCall: "hook:linked:key" });
    if (denied.ok) return yield* Effect.die("A hook cannot use the rejected credential");
    expect(denied.error.reason).toBe("NeedsReconnection");
    yield* (yield* start("link"))({ ...refused, message: "Wrapped: " + denied.error.message });
    expect(
      (yield* read).apps[0]?.check?.message,
      "a blocked hook preserves the provider's refusal",
    ).toBe("The service answered HTTP 401.");
    yield* (yield* start("link"))({
      status: "ok",
      info: { displayName: "Invented identity", externalId: "wrong-id" },
    });
    expect(
      yield* marksPresentCredentialRejected(sql),
      "a blocked hook returning ok cannot clear a refusal",
    ).toBe(true);
    expect(
      yield* read,
      "a blocked hook cannot replace the verified identity or its original time",
    ).toMatchObject({
      info: verified.info,
      infoCheckedAt: verified.infoCheckedAt,
    });
    yield* (yield* start("link", "retired-build"))(passed);
    expect(
      yield* marksPresentCredentialRejected(sql),
      "a mismatched build cannot clear a refusal",
    ).toBe(true);
    const latePass = yield* start("deploy");
    const oldRun = yield* broker.checkRun(app, account);
    yield* redeploy;
    expect((yield* read).info).toBeNull();
    yield* (yield* start("deploy"))({ ...refused, message: denied.error.message });
    expect(yield* reported, "a blocked hook cannot refresh the old deployment's refusal").toEqual({
      status: "credentials_rejected",
      current: false,
    });
    yield* broker.recordProfile(app, account, refused, yield* broker.checkRun(app, account));
    yield* latePass(passed);
    yield* broker.recordProfile(app, account, passed, oldRun);
    expect(
      yield* marksPresentCredentialRejected(sql),
      "a retired deployment cannot clear a new refusal",
    ).toBe(true);
    yield* (yield* start("deploy"))(passed);
    expect(yield* marksPresentCredentialRejected(sql)).toBe(true);
    yield* broker.recordProfile(app, account, passed, yield* broker.checkRun(app, account));
    expect(yield* marksPresentCredentialRejected(sql)).toBe(false);
    const lateFailure = yield* start("link");
    const lateIdentity = yield* start("deploy");
    yield* replaceCredential;
    held = credential(1, "synthetic-replacement");
    yield* lateFailure(echoedRefusal);
    expect(
      yield* marksPresentCredentialRejected(sql),
      "a late hook cannot reject a replacement",
    ).toBe(false);
    expect((yield* read).apps[0]?.check).toMatchObject({
      status: "credentials_rejected",
      current: false,
      message: "The check failed.",
    });
    yield* lateIdentity(echoedIdentity);
    expect(yield* reported).toEqual({ status: "healthy", current: false });
    expect((yield* read).info).toBeNull();
    expect(yield* storedIdentity(sql)).toEqual([
      { info: verified.info, identity_info: verified.info, external_id: "member-id" },
    ]);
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
