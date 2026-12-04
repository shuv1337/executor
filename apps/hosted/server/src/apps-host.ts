import { Effect, Option, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import {
  AccountId,
  AppId,
  CurrentActor,
  CurrentCaller,
  CurrentCallerConnectionRevision,
} from "@executor-js/sdk/core";
import {
  allowsAllToolsForApp,
  permitsAction,
  permitsApp,
  permitsTool,
  type ToolIdentity,
} from "@executor-js/authorization";
import { policyPins, restrictBackendByPolicy } from "@executor-js/mcp-auth";
import type { McpBackend } from "@executor-js/mcp";
import { CurrentPolicy } from "./contracts/authorization.ts";
import { GroupDatabase } from "./contracts/groups.ts";
import { authorizeApp } from "./implementation/authorization.ts";
import { RecordsAccessDenied } from "@executor-js/apps-host/contracts/records-api";
import { CurrentOrganization, OrganizationForbidden } from "./contracts/organization.ts";
import {
  AuthenticationUnavailable,
  BearerAuthentication,
  CurrentUserId,
  Forbidden,
  SessionAuthentication,
  Unauthorized,
} from "./contracts/auth.ts";
import { OrganizationTombstones } from "./contracts/organization-removal.ts";
import { McpAuthentication } from "./contracts/mcp.ts";
import { connectionAuthority, withOrganizationRequest } from "./implementation/organization.ts";
import {
  requireCurrentAppAccess,
  resourceAuthorityForApps,
} from "./implementation/resource-policy.ts";

export { HostedAppsHostApi } from "./contracts/apps-host.ts";

const pinsFor = (app: string) =>
  Effect.gen(function* () {
    const caller = yield* CurrentCaller;
    const owner = caller?.provenance?.connectionId ?? caller?.subject;
    if (owner == null) return yield* new OrganizationForbidden();
    return policyPins(yield* CurrentPolicy, owner, AppId.make(app));
  });

export const hostedAppsHostPolicy = <Caller extends { readonly user: { readonly id: string } }>(
  member: Effect.Effect<Caller, Error>,
) => ({
  caller: Effect.gen(function* () {
    const caller = yield* member;
    const id = (yield* CurrentCaller)?.provenance?.connectionId;
    return id === undefined
      ? caller
      : { ...caller, connection: { id, revision: yield* CurrentCallerConnectionRevision } };
  }),
  restrict: (backend: McpBackend<Error>) =>
    restrictBackendByPolicy(backend, CurrentPolicy, () => new OrganizationForbidden()),
  admit: (app: string) =>
    Effect.gen(function* () {
      const id = AppId.make(app);
      yield* authorizeApp(id);
      const organization = yield* Effect.serviceOption(CurrentOrganization);
      const database = yield* Effect.serviceOption(GroupDatabase);
      if (Option.isNone(organization) || Option.isNone(database))
        return yield* new OrganizationForbidden();
      yield* requireCurrentAppAccess(id, "use").pipe(
        Effect.provideService(CurrentOrganization, organization.value),
        Effect.provideService(GroupDatabase, database.value),
      );
    }),
  authorizeCall: (app: string, tool: ToolIdentity) =>
    Effect.gen(function* () {
      const pins = yield* pinsFor(app);
      if (
        !permitsTool(yield* CurrentPolicy, {
          app: AppId.make(app),
          tool,
          accounts: pins?.accounts.map((id) => AccountId.make(id)) ?? [],
        })
      )
        return yield* new OrganizationForbidden();
    }),
  pins: pinsFor,
  withRequesterConnection: <A>(
    connection: { readonly id: string; readonly revision: string | undefined },
    work: Effect.Effect<A, Error>,
  ) =>
    Effect.gen(function* () {
      const caller = yield* CurrentCaller;
      const current = caller?.provenance?.connectionId;
      const user = yield* CurrentUserId;
      const auth = yield* Effect.serviceOption(McpAuthentication);
      const organization = yield* Effect.serviceOption(CurrentOrganization);
      if (
        caller?.kind !== "human" ||
        user === undefined ||
        (current !== undefined && current !== connection.id) ||
        Option.isNone(auth) ||
        Option.isNone(organization)
      )
        return yield* new OrganizationForbidden();
      const scoped = yield* connectionAuthority(
        user,
        organization.value.organization,
        yield* CurrentPolicy,
        connection.id,
      ).pipe(Effect.provideService(McpAuthentication, auth.value));
      if (scoped.connectionRevision !== connection.revision)
        return yield* new OrganizationForbidden();
      return yield* work.pipe(
        Effect.provideService(CurrentPolicy, scoped.policy),
        Effect.provideService(CurrentCallerConnectionRevision, scoped.connectionRevision),
        Effect.provideService(CurrentCaller, {
          ...caller,
          provenance: { ...caller.provenance, trusted: false, connectionId: scoped.connectionId },
        }),
      );
    }),
});

const denied = () =>
  new RecordsAccessDenied({ message: "Your membership does not give you this app." });

const authority = (apps: ReadonlyArray<AppId>) =>
  Effect.gen(function* () {
    const organization = yield* CurrentOrganization;
    const user = yield* CurrentActor;
    return yield* resourceAuthorityForApps(organization.organization, user, apps);
  }).pipe(
    Effect.catchTags({
      OrganizationForbidden: () => Effect.fail(denied()),
      StorageError: () => Effect.fail(denied()),
    }),
  );

const readerScope = Effect.gen(function* () {
  const policy = yield* CurrentPolicy;
  const caller = yield* CurrentCaller;
  return {
    policy,
    narrowed: policy.tools.kind !== "all" || caller?.provenance?.connectionId !== undefined,
  };
});

const visible = (apps: ReadonlyArray<AppId>) =>
  Effect.gen(function* () {
    const { policy, narrowed } = yield* readerScope;
    const permitted = apps.filter((app) => permitsApp(policy, app));
    if (permitted.length === 0) return new Set<AppId>();
    const { access } = yield* authority(permitted);
    return new Set(
      access.filter((app) => app.canUse || (!narrowed && app.canManage)).map((app) => app.app),
    );
  });

export const hostedAppHostAccess = {
  readable: (app: AppId) =>
    Effect.flatMap(visible([app]), (found) =>
      found.has(app) ? Effect.void : Effect.fail(denied()),
    ),
  visible,
};

export const hostedRecordsReaders = {
  reader: (app: string) =>
    Effect.gen(function* () {
      const id = yield* Schema.decodeUnknownEffect(AppId)(app).pipe(
        Effect.mapError(() => denied()),
      );
      const { policy, narrowed } = yield* readerScope;
      if (
        !permitsApp(policy, id) ||
        !permitsAction(policy, "read") ||
        (narrowed && !allowsAllToolsForApp(policy, id))
      )
        return yield* denied();
      const { access } = yield* requireCurrentAppAccess(id, "read");
      if (narrowed && !access.canUse) return yield* denied();
      return {
        user: (yield* CurrentUserId) ?? null,
        manage: access.canManage && !narrowed && permitsAction(policy, "manage"),
      };
    }).pipe(
      Effect.catchTags({
        OrganizationForbidden: () => Effect.fail(denied()),
        StorageError: () => Effect.fail(denied()),
      }),
    ),
};

export const hostedOrganizationRequests = HttpRouter.middleware<{
  provides: CurrentOrganization;
}>()(
  Effect.gen(function* () {
    const auth = yield* SessionAuthentication;
    const api = yield* BearerAuthentication;
    const tombstones = yield* OrganizationTombstones;
    const mcp = yield* McpAuthentication;
    return (httpEffect) =>
      withOrganizationRequest(() => httpEffect).pipe(
        Effect.catchIf(
          (
            error,
          ): error is
            | Unauthorized
            | Forbidden
            | OrganizationForbidden
            | AuthenticationUnavailable =>
            Schema.is(Unauthorized)(error) ||
            Schema.is(Forbidden)(error) ||
            Schema.is(OrganizationForbidden)(error) ||
            Schema.is(AuthenticationUnavailable)(error),
          (error) =>
            Effect.succeed(
              HttpServerResponse.empty({
                status:
                  error._tag === "Unauthorized"
                    ? 401
                    : error._tag === "AuthenticationUnavailable"
                      ? 503
                      : 403,
              }),
            ),
        ),
        Effect.provideService(SessionAuthentication, auth),
        Effect.provideService(BearerAuthentication, api),
        Effect.provideService(OrganizationTombstones, tombstones),
        Effect.provideService(McpAuthentication, mcp),
      );
  }),
);
