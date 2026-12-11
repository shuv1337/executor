import { createAuthEndpoint } from "@better-auth/core/api";
import { AuthenticationUnavailable } from "@executor-js/hosted-server";
import { createCookieGetter } from "better-auth/cookies";
import { Effect, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { cloudSessionCookiePrefix } from "../contracts/browser.ts";

export const v1BrowserSessionUser = (origin: string, secret: Redacted.Redacted<string>) => {
  const cookie = createCookieGetter({
    baseURL: origin,
    advanced: { cookiePrefix: cloudSessionCookiePrefix(origin) },
  })("session_token");
  const signedSession = createAuthEndpoint.serverOnly(
    { method: "GET", requireHeaders: true },
    (context) => context.getSignedCookie(cookie.name, Redacted.value(secret)),
  );
  return (headers: Headers) =>
    Effect.gen(function* () {
      const token = yield* Effect.tryPromise(() => signedSession({ headers }));
      if (typeof token !== "string") return undefined;
      const sql = yield* SqlClient.SqlClient;
      const [session] = yield* sql<{ readonly userId: string }>`
        select s."userId"
        from session s join "user" u on u.id = s."userId"
        where s.token = ${token} and s."expiresAt" > current_timestamp`;
      return session?.userId;
    }).pipe(Effect.mapError(() => new AuthenticationUnavailable()));
};
