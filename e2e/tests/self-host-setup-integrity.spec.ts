import { setupToken } from "../support/setup-token.ts";
import { expect, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { Actors, password } from "../support/actors.ts";
import { Api, body, type Session } from "../support/api.ts";
import { Browser } from "../support/browser.ts";
import { HostedLive, withCase, withHostedCase } from "../support/case.ts";
import { Organization } from "../support/contracts.ts";
import { legacyStorage } from "../support/legacy-storage.ts";
import { McpOAuth } from "../support/mcp-oauth.ts";
import { serverControl } from "../support/server-control.ts";
import { scenarios } from "../test-plan.ts";

const Configuration = Schema.Struct({ setup: Schema.Boolean });

const countQueries = [
  {
    sql: `select
      (select count(*)::int from "user") as users,
      (select count(*)::int from "account") as accounts,
      (select count(*)::int from "organization") as organizations,
      (select count(*)::int from "member") as members,
      (select count(*)::int from "session") as sessions`,
  },
  { sql: `select "id", "organizationId" from "selfHostRoot"` },
] as const;

const setup = (session: Session, index: number) =>
  Effect.flatMap(Api, (api) =>
    api.request(session, "POST", "/api/auth/self-host/setup", {
      name: `Racer ${index}`,
      email: `racer-${index}@example.test`,
      password,
      setupToken,
      organizationName: `Race team ${index}`,
    }),
  );

const configuration = (session: Session) =>
  Effect.flatMap(Api, (api) =>
    api
      .request(session, "GET", "/api/auth/self-host/config")
      .pipe(Effect.flatMap((response) => body(Configuration, response))),
  );

layer(HostedLive, { excludeTestServices: true })("Self-host setup integrity", (it) => {
  it.effect(scenarios.selfHostAdmission.title, (context) =>
    withCase(
      context,
      Effect.gen(function* () {
        const api = yield* Api;
        const operator = yield* api.session();
        const form = {
          name: "Owner",
          email: "owner@example.test",
          password,
          organizationName: "Team",
        };
        for (const token of [undefined, "b".repeat(64)]) {
          const refused = yield* api.request(operator, "POST", "/api/auth/self-host/setup", {
            ...form,
            setupToken: token,
          });
          expect(refused.status).toBe(403);
          expect((yield* configuration(operator)).setup).toBe(true);
        }
        expect((yield* setup(operator, 1)).status).toBe(200);
        expect((yield* configuration(operator)).setup).toBe(false);
        const visitor = yield* api.session();
        for (const signal of ["logs", "traces"]) {
          const url = `/api/telemetry/${signal}`;
          const data = signal === "logs" ? { resourceLogs: [] } : { resourceSpans: [] };
          expect((yield* api.request(visitor, "POST", url, data)).status).toBe(401);
          expect((yield* api.request(operator, "POST", url, data)).status).toBe(202);
        }
      }),
    ),
  );

  it.effect(scenarios.selfHostRegistrationRetention.title, (context) =>
    withHostedCase(
      context,
      Effect.gen(function* () {
        const api = yield* Api;
        const { owner } = yield* Actors;
        const oauth = yield* McpOAuth;
        const browser = yield* Browser;
        const client = yield* api.session();
        const device = yield* api.request(client, "POST", "/api/auth/oauth2/register", {
          client_name: "Executor CLI",
          token_endpoint_auth_method: "none",
          grant_types: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"],
          response_types: [],
          scope: "executor offline_access",
        });
        expect(device.status).toBe(201);
        const redirect = "https://client.example.test/callback";
        const register = (metadata: Record<string, unknown>) =>
          api.request(client, "POST", "/api/auth/oauth2/register", {
            client_name: "Registration fixture",
            redirect_uris: [redirect],
            token_endpoint_auth_method: "none",
            ...metadata,
          });
        for (const metadata of [
          { client_name: "x".repeat(257) },
          { redirect_uris: Array.from({ length: 33 }, (_, i) => `${redirect}/${i}`) },
          { redirect_uris: [redirect + "x".repeat(2048)] },
        ])
          expect((yield* register(metadata)).status).toBe(400);
        expect((yield* register({ client_name: "x".repeat(65536) })).status).toBe(413);
        const create = (name: string) =>
          Effect.gen(function* () {
            const response = yield* register({ client_name: name });
            expect(response.status).toBe(201);
            return (yield* body(Schema.Struct({ client_id: Schema.String }), response)).client_id;
          });
        const read = (id: string) =>
          api.request(
            owner,
            "GET",
            `/api/auth/oauth2/public-client?client_id=${encodeURIComponent(id)}`,
          );
        const advance = (days: number) =>
          Effect.gen(function* () {
            yield* serverControl("stop");
            yield* serverControl("clock/advance", 200, { milliseconds: days * 86_400_000 });
            yield* serverControl("start");
          });
        yield* browser.login(owner);
        const granted = yield* oauth.authorizeNamed("Authorized");
        const stale = yield* create("Abandoned");
        expect((yield* read(stale)).status).toBe(200);
        yield* advance(29);
        const renewed = yield* oauth.refresh(granted);
        const recent = yield* create("Recent");
        yield* advance(2);
        const signedIn = yield* api.request(owner, "POST", "/api/auth/sign-in/email", {
          email: "owner@example.test",
          password,
        });
        expect(signedIn.status).toBe(200);
        yield* create("Next");
        expect((yield* read(stale)).status).toBe(404);
        expect((yield* read(recent)).status).toBe(200);
        expect((yield* read(granted.clientId)).status).toBe(200);
        expect(yield* oauth.refreshStatus(renewed)).toBe(200);
      }).pipe(Effect.provide(McpOAuth.layer)),
    ),
  );

  it.effect(scenarios.selfHostSetupRace.title, (context) =>
    withCase(
      context,
      Effect.gen(function* () {
        const api = yield* Api;
        const sessions = yield* Effect.forEach([0, 1, 2, 3, 4], () => api.session());
        expect((yield* configuration(sessions[0]!)).setup).toBe(true);
        const statuses = yield* Effect.forEach(
          sessions,
          (session, index) => setup(session, index).pipe(Effect.map((response) => response.status)),
          { concurrency: "unbounded" },
        );
        expect(statuses.toSorted()).toEqual([200, 403, 403, 403, 403]);
        const winner = statuses.indexOf(200);
        const organizations = yield* body(
          Schema.Array(Organization),
          yield* api.request(sessions[winner]!, "GET", "/api/auth/organization/list"),
        );
        expect(organizations).toHaveLength(1);
        expect((yield* configuration(sessions[0]!)).setup).toBe(false);

        const [[counts] = [], root = []] = yield* legacyStorage(countQueries);
        expect(counts).toEqual({
          users: 1,
          accounts: 1,
          organizations: 1,
          members: 1,
          sessions: 1,
        });
        expect(root).toEqual([{ id: "root", organizationId: organizations[0]!.id }]);
      }),
    ),
  );

  it.effect(scenarios.selfHostSetupRollback.title, (context) =>
    withCase(
      context,
      Effect.gen(function* () {
        const api = yield* Api;

        yield* legacyStorage([
          {
            sql: `create function e2e_refuse_member() returns trigger language plpgsql as $$
              begin raise exception 'synthetic setup failure'; end $$`,
          },
          {
            sql: `create trigger e2e_refuse_member before insert on "member"
              for each row execute function e2e_refuse_member()`,
          },
        ]);
        yield* serverControl("start");
        const failed = yield* api.session();
        const first = yield* setup(failed, 1);
        expect(first.status).toBeGreaterThanOrEqual(500);
        expect((yield* configuration(failed)).setup).toBe(true);
        const [[afterFailure] = [], rootAfterFailure = []] = yield* legacyStorage(countQueries);
        expect(afterFailure).toEqual({
          users: 0,
          accounts: 0,
          organizations: 0,
          members: 0,
          sessions: 0,
        });
        expect(rootAfterFailure).toEqual([]);

        yield* legacyStorage([
          { sql: `drop trigger e2e_refuse_member on "member"` },
          { sql: "drop function e2e_refuse_member()" },
        ]);
        yield* serverControl("start");
        const retried = yield* api.session();
        expect((yield* setup(retried, 2)).status).toBe(200);
        const organizations = yield* body(
          Schema.Array(Organization),
          yield* api.request(retried, "GET", "/api/auth/organization/list"),
        );
        expect(organizations).toHaveLength(1);
        const [[afterRetry] = [], rootAfterRetry = []] = yield* legacyStorage(countQueries);
        expect(afterRetry).toEqual({
          users: 1,
          accounts: 1,
          organizations: 1,
          members: 1,
          sessions: 1,
        });
        expect(rootAfterRetry).toEqual([{ id: "root", organizationId: organizations[0]!.id }]);
      }),
    ),
  );
});
