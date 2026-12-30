import {
  authRequestTooLarge,
  isBodyTooLarge,
  requestBodyLimits,
  toWebWithin,
} from "@executor-js/utils/request-body";
import {
  selfHostAuthOptions,
  selfHostAuthSettings,
  selfHostSsoDiscovery,
} from "./implementation/auth-options.ts";
import { selfHostRegistration, selfHostUserHooks } from "./implementation/registration.ts";
import {
  SelfHostMemberDeparted,
  selfHostMemberDeparture,
} from "./implementation/member-departure.ts";
import { betterAuth } from "better-auth";
import { HostedAppSessions, hostedAppSessions } from "@executor-js/hosted-server/app-ui";
import {
  McpAuthentication,
  McpOAuthServer,
  mcpBrowserGrantError,
  mcpConnectionStore,
  provisionHostedOAuthResources,
  BearerAuthentication,
  apiBearerAccess,
  callerSpanAttributes,
  describeMcpAccess,
  mcpBearerAccess,
  SessionAuthentication,
  AuthenticationUnavailable,
  McpUnauthorized,
  sessionPrincipal,
  lookupMembership,
  lookupOrganizationSlug,
  lookupOrganization,
  deleteOrganizationRecords,
  deleteUserRecords,
  grantExpiry,
  authEndpointTemplates,
  revokeHostedRememberedApprovalsForGrantId,
  withExactCookies,
} from "@executor-js/hosted-server";
import { routeTemplates } from "@executor-js/telemetry";
import { ByteSize, Clock, Config, Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { AuthDatabase } from "./contracts/database.ts";
import { HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";

const registrationMetadata = Schema.fromJsonString(
  Schema.Struct({
    client_name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
    redirect_uris: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isMaxLength(2048))).check(Schema.isMaxLength(32)),
    ),
  }),
);

const pruneRegistrations = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const cutoff = new Date((yield* Clock.currentTimeMillis) - 30 * 86_400_000);
    yield* sql`delete from "oauthClient" where id in (
      select id from (
        select c.id, c."createdAt", row_number() over (order by c."createdAt" desc, c.id) as position
        from "oauthClient" c
        where c."userId" is null and c."referenceId" is null and c."clientDiscoveryId" is null
          and c."createdAt" is not null
          and not exists (select from "mcpGrant" g where g."clientId" = c."clientId")
          and not exists (select from "oauthConsent" x where x."clientId" = c."clientId")
          and not exists (select from "oauthAccessToken" a where a."clientId" = c."clientId")
          and not exists (select from "oauthRefreshToken" r where r."clientId" = c."clientId")
      ) unused
      where "createdAt" < ${cutoff} or position > 10000
      order by "createdAt", id limit 128
    )`;
  }).pipe(
    Effect.catchCause(() =>
      Effect.logWarning("Could not prune unused OAuth client registrations."),
    ),
  );

const rateLimitBody = Schema.fromJsonString(
  Schema.Struct({
    message: Schema.String,
    error: Schema.optional(Schema.Unknown),
  }),
);
const oauthRateLimitPaths = new Set([
  "/api/auth/oauth2/register",
  "/api/auth/oauth2/authorize",
  "/api/auth/oauth2/token",
]);

export const selfHostAuth = Effect.gen(function* () {
  const settings = yield* selfHostAuthSettings;
  const database = yield* AuthDatabase;
  const sql = yield* SqlClient.SqlClient;
  const clock = yield* Clock.Clock;
  const discovery = yield* selfHostSsoDiscovery(settings);
  const base = selfHostAuthOptions(settings, ["x-executor-client-ip"], discovery, {
    onGrantRevoked: (grantId) =>
      Effect.runPromise(
        revokeHostedRememberedApprovalsForGrantId(sql, grantId, "grant_revoked").pipe(
          Effect.provideService(Clock.Clock, clock),
        ),
      ),
  });
  const departed = yield* SelfHostMemberDeparted;
  const options = {
    ...base,
    plugins: [
      ...base.plugins,
      selfHostRegistration(settings, yield* Config.Redacted("EXECUTOR_SETUP_TOKEN")),
      ...(departed === undefined ? [] : [selfHostMemberDeparture(departed)]),
    ],
    databaseHooks: selfHostUserHooks(settings),
    database,
    secret: Redacted.value(settings.secret),
  };
  const auth = betterAuth(options);
  const context = yield* Effect.tryPromise({
    try: () => auth.$context,
    catch: () => new AuthenticationUnavailable(),
  });
  const origins = {
    origin: settings.url,
    resourceOrigins: settings.resourceOrigins,
    issuer: settings.issuer,
  };
  yield* provisionHostedOAuthResources(origins, context).pipe(
    Effect.mapError(() => new AuthenticationUnavailable()),
  );
  const identity = Layer.succeed(SessionAuthentication, {
    ...origins,
    oauthRedirectUri: Option.getOrUndefined(settings.oauthRedirectUri),
    current: (headers) =>
      Effect.tryPromise({
        try: () =>
          auth.api.getSession({
            headers: withExactCookies(headers),
            query: { disableRefresh: true, disableCookieCache: true },
          }),
        catch: () => new AuthenticationUnavailable(),
      })
        .pipe(Effect.flatMap((session) => sessionPrincipal(session, headers)))
        .pipe(Effect.withSpan("auth.current")),
    organization: (reference) => lookupOrganization(context.adapter, reference),
    organizationSlug: (headers, organizationId) =>
      lookupOrganizationSlug(() =>
        auth.api.getOrganization({ headers: withExactCookies(headers), query: { organizationId } }),
      ).pipe(Effect.withSpan("auth.organizationSlug")),
    membership: (principal, organizationId) =>
      lookupMembership(context.adapter, principal, organizationId).pipe(
        Effect.withSpan("auth.membership"),
      ),
    removeOrganization: (organizationId) =>
      deleteOrganizationRecords(context.adapter, organizationId).pipe(
        Effect.withSpan("auth.removeOrganization"),
      ),
    removeUser: (user) =>
      deleteUserRecords(context.adapter, user).pipe(Effect.withSpan("auth.removeUser")),
  });
  const mcpAuthentication = Layer.succeed(McpAuthentication, {
    ...origins,
    authenticate: (headers, named, organization, connection) =>
      mcpBearerAccess(origins, { headers, ...named, organization, connection }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.tap(({ access, userId }) =>
          Effect.annotateCurrentSpan(callerSpanAttributes(access.organization, userId)),
        ),
        Effect.withSpan("auth.authenticate"),
      ),
    sealGrant: (id) =>
      Effect.tryPromise({
        try: () => auth.api.sealMcpGrantRef({ body: { id } }),
        catch: () => new AuthenticationUnavailable(),
      }).pipe(Effect.map(({ ref }) => ref)),
    openGrant: (ref) =>
      Effect.tryPromise({
        try: () => auth.api.openMcpGrantRef({ body: { ref } }),
        catch: mcpBrowserGrantError,
      }).pipe(
        Effect.map(({ id }) => id),
        Effect.catchTag("McpApprovalForbidden", () => Effect.fail(new McpUnauthorized())),
      ),
    browserGrant: (headers, id) =>
      Effect.tryPromise({
        try: () =>
          auth.api.getMcpBrowserAccess({ headers: withExactCookies(headers), body: { id } }),
        catch: mcpBrowserGrantError,
      }),
    describe: (access) =>
      describeMcpAccess(access).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
  });
  const mcpOAuthServer = Layer.succeed(McpOAuthServer, {
    metadata: Effect.tryPromise({
      try: () => auth.api.getOAuthServerConfig(),
      catch: () => new AuthenticationUnavailable(),
    }),
    connections: mcpConnectionStore((run) =>
      Effect.tryPromise({ try: () => run(auth.api), catch: (cause) => cause }),
    ),
  });
  const mcpIdentity = Layer.merge(mcpAuthentication, mcpOAuthServer);
  const apiIdentity = Layer.succeed(BearerAuthentication, {
    ...origins,
    authenticate: (headers, organization, options) =>
      apiBearerAccess(origins, {
        headers,
        organization,
        desktop: options?.desktop,
        tools: options?.tools,
      }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.tap(({ access, userId }) =>
          Effect.annotateCurrentSpan(callerSpanAttributes(access.organization, userId)),
        ),
        Effect.withSpan("auth.authenticate"),
      ),
  });
  const routes = routeTemplates(authEndpointTemplates(auth.api));
  const handler = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const incoming = yield* HttpServerRequest.toWeb(request);
    const path = new URL(incoming.url).pathname;
    yield* routes.record(path);
    const registering =
      incoming.method === "POST" && path.replace(/\/$/, "") === "/api/auth/oauth2/register";
    let web: Request;
    if (registering) {
      const payload = yield* request.text.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(64)),
        Effect.result,
      );
      if (
        payload._tag === "Failure" ||
        Option.isNone(Schema.decodeUnknownOption(registrationMetadata)(payload.success))
      )
        return HttpServerResponse.jsonUnsafe(
          {
            error: "invalid_client_metadata",
            error_description:
              "Use at most 64 KiB, 256 characters for client_name and 32 redirect URIs of at most 2048 characters each.",
          },
          { status: payload._tag === "Failure" ? 413 : 400 },
        );
      web = new Request(incoming.url, {
        method: incoming.method,
        headers: withExactCookies(new Headers(incoming.headers)),
        body: payload.success,
      });
    } else {
      web = new Request(yield* toWebWithin(requestBodyLimits.auth), {
        headers: withExactCookies(new Headers(incoming.headers)),
      });
    }
    web.headers.delete("x-executor-client-ip");
    if (Option.isSome(request.remoteAddress))
      web.headers.set("x-executor-client-ip", request.remoteAddress.value);
    const response = yield* Effect.tryPromise({
      try: () => auth.handler(web),
      catch: () => new AuthenticationUnavailable(),
    });
    if (registering && response.status === 201) yield* pruneRegistrations(sql);

    if (response.status === 429 && oauthRateLimitPaths.has(new URL(web.url).pathname)) {
      const parsed = yield* Effect.tryPromise({
        try: () => response.clone().text(),
        catch: () => new AuthenticationUnavailable(),
      }).pipe(Effect.map(Schema.decodeUnknownOption(rateLimitBody)));
      if (
        Option.isSome(parsed) &&
        parsed.value.error === undefined &&
        parsed.value.message === "Too many requests. Please try again later."
      ) {
        const headers = new Headers(response.headers);
        const cooldown = headers.get("retry-after") ?? headers.get("x-retry-after");
        if (cooldown !== null) headers.set("retry-after", cooldown);
        headers.delete("content-length");
        headers.set("content-type", "application/json");
        return HttpServerResponse.fromWeb(
          new Response(
            JSON.stringify({
              error: "temporarily_unavailable",
              error_description: parsed.value.message,
            }),
            { status: 429, headers },
          ),
        ).pipe(HttpServerResponse.setHeader("cache-control", "no-store"));
      }
    }
    return HttpServerResponse.fromWeb(response).pipe(
      HttpServerResponse.setHeader("cache-control", "no-store"),
    );
  }).pipe(
    Effect.catchTag("AuthenticationUnavailable", () =>
      Effect.succeed(HttpServerResponse.empty({ status: 503 })),
    ),
    Effect.catchIf(isBodyTooLarge, () => Effect.succeed(authRequestTooLarge())),
  );
  const appSessions = Layer.succeed(
    HostedAppSessions,
    hostedAppSessions(context, globalThis.crypto),
  );
  return {
    identity,
    mcpIdentity,
    apiIdentity,
    appSessions,
    agentGrants: grantExpiry((run) =>
      Effect.tryPromise({ try: () => run(auth.api), catch: (cause) => cause }),
    ),
    origin: settings.url,
    handler,
  };
});

export class SelfHostAuth extends Context.Service<
  SelfHostAuth,
  Effect.Success<typeof selfHostAuth>
>()("self-host/Auth") {}
