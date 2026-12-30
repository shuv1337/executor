import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { derivePurposeKey, symmetricDecrypt } from "better-auth/crypto";
import { redirectTarget } from "@executor-js/utils/redirect-target";

const completionPaths = new Set(["/callback/:id/oauth-proxy", "/oauth-proxy-callback"]);

const redirectFields = ["callbackURL", "errorURL", "newUserURL"] as const;

const badState = (message: string) => new APIError("BAD_REQUEST", { message });

export const isProxyStatePackage = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  "isOAuthProxy" in value &&
  Boolean(value.isOAuthProxy) &&
  "state" in value &&
  Boolean(value.state) &&
  "stateCookie" in value &&
  Boolean(value.stateCookie);

const usableTarget = (value: unknown, base: string, field: string): URL => {
  const target = redirectTarget(value, base);
  if (target === null) throw badState(`OAuth proxy ${field} is not a usable redirect.`);
  return target;
};

export const proxyRedirectOrigins = (stateData: unknown, own: string): ReadonlyArray<string> => {
  if (typeof stateData !== "object" || stateData === null)
    throw badState("OAuth proxy state is missing its redirect.");
  const state = stateData as Record<string, unknown>;
  const callback = usableTarget(state["callbackURL"], own, "callbackURL");
  const origins = new Set<string>();
  for (const field of redirectFields) {
    const value = state[field];
    if (value === undefined || value === null) continue;
    origins.add(usableTarget(value, own, field).origin);
  }
  const nested = callback.searchParams.get("callbackURL");
  if (nested !== null && nested.length > 0)
    origins.add(usableTarget(nested, callback.origin, "nested callbackURL").origin);
  return [...origins];
};

const regularSignInState = /^[A-Za-z0-9_-]{32}$/u;

const decryptJson = async (key: string, data: string): Promise<unknown> =>
  JSON.parse(await symmetricDecrypt({ key, data }));

const proxiedRedirectOrigins = async (
  secret: string,
  state: unknown,
  own: string,
): Promise<ReadonlyArray<string> | undefined> => {
  if (typeof state !== "string" || regularSignInState.test(state)) return undefined;
  let statePackage: unknown;
  try {
    statePackage = await decryptJson(derivePurposeKey(secret, "oauth-proxy-package"), state);
  } catch {
    throw badState("OAuth proxy state cannot be read.");
  }
  if (!isProxyStatePackage(statePackage)) throw badState("OAuth proxy state cannot be read.");
  const stateCookie = (statePackage as { stateCookie: unknown }).stateCookie;
  if (typeof stateCookie !== "string") throw badState("OAuth proxy state cannot be read.");
  let stateData: unknown;
  try {
    stateData = await decryptJson(derivePurposeKey(secret, "oauth-proxy-state"), stateCookie);
  } catch {
    throw badState("OAuth proxy state cannot be read.");
  }
  return proxyRedirectOrigins(stateData, own);
};

export const oauthProxyProductionGuard = (secret: string) =>
  ({
    id: "executor-oauth-proxy-production-guard",
    hooks: {
      before: [
        {
          matcher: (context) => context.path !== undefined && completionPaths.has(context.path),
          handler: createAuthMiddleware(async () => {
            throw new APIError("NOT_FOUND");
          }),
        },
        {
          matcher: (context) => context.path === "/callback/:id",
          handler: createAuthMiddleware(async (context) => {
            const own = new URL(context.context.baseURL).origin;
            const origins = await proxiedRedirectOrigins(
              secret,
              context.query?.state ?? context.body?.state,
              own,
            );
            if (origins === undefined) return;
            for (const origin of origins)
              if (origin !== own && !context.context.isTrustedOrigin(origin))
                throw new APIError("FORBIDDEN", {
                  message: "OAuth proxy redirect target is not a trusted origin.",
                });
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;

export const oauthProxyLocationGuard = () =>
  ({
    id: "executor-oauth-proxy-location-guard",
    hooks: {
      after: [
        {
          matcher: (context) =>
            context.path === "/callback/:id" ||
            (context.path !== undefined && completionPaths.has(context.path)),
          handler: createAuthMiddleware(async (context) => {
            const location = context.context.responseHeaders?.get("location");
            if (location === null || location === undefined) return;
            const own = new URL(context.context.baseURL).origin;
            const target = redirectTarget(location, own);
            if (
              target !== null &&
              (target.origin === own || context.context.isTrustedOrigin(target.origin))
            )
              return;
            context.setHeader("location", "/");
            throw new APIError("FORBIDDEN", {
              message: "OAuth redirect target is not a trusted origin.",
            });
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;
