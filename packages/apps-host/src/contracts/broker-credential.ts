import {
  credentialHostMatches,
  intersectCredentialHosts,
  sealBrokerAccount,
  type CredentialIssuance,
} from "@executor-js/sdk/workerd/broker-credentials";
import type { BrokeredCredential } from "@executor-js/sdk/core";
import { parseUrl } from "@executor-js/utils/url";
import { Effect } from "effect";
import type { AccountCredential, Result } from "../../../apps-next/src/contract.ts";

export interface BoundCredential {
  readonly account: BrokeredCredential["account"];
  readonly provider: string;
  readonly confinement: BrokeredCredential["confinement"];
  readonly credential: AccountCredential;
  readonly callerConnection: string | null;
  readonly issuance?: CredentialIssuance;
}

export const executorCredential = (
  confinement: BoundCredential["confinement"],
  hostOrigins: readonly string[],
) => {
  const { provider } = confinement;
  const origins = hostOrigins.map((origin) => new URL(origin));
  const atHost =
    provider.name === "Executor" ||
    Object.values(provider.auth).some(
      (method) =>
        method.type === "oauth2" &&
        [method.discover, method.tokenUrl, method.authorizationUrl].some(
          (url) =>
            typeof url === "string" &&
            origins.some((origin) => parseUrl(url)?.origin === origin.origin),
        ),
    ) ||
    provider.hosts?.some((pattern) =>
      origins.some((origin) => credentialHostMatches(pattern, origin)),
    );
  return { atHost, managed: atHost || confinement.managed === true };
};

export const appCredential = (
  bound: BoundCredential,
  app: string,
  hostOrigins: readonly string[],
  use: "account-check" | "invocation" | "shared-listing" | "external-only",
  key: Effect.Effect<CryptoKey>,
): Effect.Effect<Result<AccountCredential>> =>
  Effect.gen(function* () {
    const { credential, confinement } = bound;
    let provider = confinement.provider;
    const { managed, atHost } = executorCredential(confinement, hostOrigins);
    if (!managed && provider.hosts === undefined) return { ok: true, value: credential };
    if ((use === "shared-listing" || use === "external-only") && managed)
      return {
        ok: false,
        error: {
          reason: "NotLinked",
          message: "This invocation cannot authenticate to Executor with this account.",
        },
      };
    const method = provider.auth[credential.method];
    const tokenField = Object.keys(credential.fields).find(
      (field) => credential.fields[field] === credential.token,
    );
    if (method === undefined || tokenField === undefined)
      return {
        ok: false,
        error: { reason: "Unavailable", message: "No credential field for the linked method." },
      };
    if (atHost) {
      const destinations = hostOrigins.map((origin) => new URL(origin).host);
      provider = {
        ...provider,
        hosts:
          provider.hosts === undefined
            ? destinations
            : intersectCredentialHosts(provider.hosts, destinations),
        auth: {
          ...provider.auth,
          [credential.method]: {
            ...method,
            request: method.request ?? [
              { in: "header", name: "authorization", value: ["Bearer ", { field: tokenField }] },
            ],
          },
        },
      };
    }
    const sealed = yield* sealBrokerAccount(
      {
        id: bound.account,
        method: credential.method,
        provider,
        fields: { ...credential.fields },
        ...(managed ? { managed: true } : {}),
      },
      {
        app,
        key: yield* key,
        provider: bound.provider,
        callerConnection: bound.callerConnection,
        expiresAt: credential.expiresAt ?? undefined,
        ...(bound.issuance === undefined ? {} : { issuance: bound.issuance }),
      },
    );
    const fields = Object.fromEntries(
      Object.entries(sealed.fields).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
    const token = fields[tokenField];
    if (token === undefined)
      return { ok: false, error: { reason: "Unavailable", message: "No sealed credential." } };
    const scopes = fields["scope"] === credential.fields["scope"] ? credential.scopes : [];
    return { ok: true, value: { ...credential, fields, token, scopes } };
  });
