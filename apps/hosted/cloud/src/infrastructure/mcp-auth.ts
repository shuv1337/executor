import {
  AuthenticationUnavailable,
  McpAuthentication,
  McpUnauthorized,
  recordCaller,
  type HostedOAuthOrigins,
  type UnknownApiKeys,
  describeMcpAccess,
  mcpBearerAccess,
} from "@executor-js/hosted-server";
import { GrantId } from "@executor-js/mcp-auth";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { Effect, Layer, type Option, Redacted, Schema } from "effect";
import type { SqlClient } from "effect/sql";
import {
  isV1Forward,
  isV1ForwardGrant,
  v1ForwardAccess,
  v1ForwardBrowserAccess,
} from "../implementation/v1-mcp-forward.ts";
import { legacyToolkitAccess } from "../implementation/v1-legacy-mcp.ts";
import { invocationSql } from "./invocation-database.ts";
import { v1BrowserSessionUser } from "./mcp-v1-browser-session.ts";
import { cloudSecrets, v1McpForwardSecret } from "./secrets.ts";
import { cloudHosts } from "./stage.ts";
import { remoteMcpBrowserGrant, type McpBrowserGrant } from "./mcp-browser-grant.ts";

export type { McpBrowserGrant };

export const mcpAuthentication = (
  origins: HostedOAuthOrigins,
  browserGrant: McpBrowserGrant,
  withSql: <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.Effect<A, E>,
  v1Forward: Option.Option<Redacted.Redacted<string>>,
  secret: Effect.Effect<Redacted.Redacted<string>>,
  unknownKeys?: UnknownApiKeys,
) =>
  Layer.succeed(
    McpAuthentication,
    McpAuthentication.of({
      ...origins,
      authenticate: (headers, named, organization, connection) =>
        withSql(
          (isV1Forward(headers)
            ? v1ForwardAccess(v1Forward, { headers, mode: named?.mode, organization })
            : mcpBearerAccess(origins, { headers, ...named, organization, connection }, unknownKeys)
          ).pipe(Effect.flatMap((access) => legacyToolkitAccess(headers, access))),
        ).pipe(
          Effect.tap(({ access, userId }) => recordCaller(access.organization, userId)),
          Effect.withSpan("auth.authenticate"),
        ),
      sealGrant: (id) =>
        Effect.flatMap(secret, (key) =>
          Effect.tryPromise({
            try: () => symmetricEncrypt({ key: Redacted.value(key), data: id }),
            catch: () => new AuthenticationUnavailable(),
          }),
        ),
      openGrant: (ref) =>
        Effect.flatMap(secret, (key) =>
          Effect.tryPromise({
            try: () => symmetricDecrypt({ key: Redacted.value(key), data: ref }),
            catch: () => new McpUnauthorized(),
          }).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(GrantId)),
            Effect.mapError(() => new McpUnauthorized()),
          ),
        ),
      browserGrant,
      describe: (access) => withSql(describeMcpAccess(access)),
    }),
  );

export const cloudMcpIdentity = Effect.gen(function* () {
  const hosts = yield* cloudHosts.pipe(Effect.orDie);
  const secrets = yield* cloudSecrets.pipe(Effect.orDie);
  const withSql = yield* invocationSql;
  const origins = {
    origin: hosts.browser,
    resourceOrigins: hosts.resourceOrigins,
    issuer: hosts.issuer,
  };
  const remote = yield* remoteMcpBrowserGrant;
  const sessionUser = secrets.authSecret.pipe(
    Effect.map((secret) => v1BrowserSessionUser(origins.origin, secret)),
  );
  const browserGrant: McpBrowserGrant = (headers, id) =>
    isV1ForwardGrant(id)
      ? withSql(
          sessionUser.pipe(
            Effect.flatMap((read) => read(headers)),
            Effect.flatMap((user) => v1ForwardBrowserAccess(id, user)),
          ),
        )
      : remote(headers, id);
  return mcpAuthentication(
    origins,
    browserGrant,
    withSql,
    yield* v1McpForwardSecret,
    secrets.authSecret,
  );
});
