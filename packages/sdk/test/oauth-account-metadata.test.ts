import { expect } from "@effect/vitest";
import { property, tests } from "@executor-js/lab";
import { Effect, Redacted, Schema } from "effect";
import { maskOAuthClientId } from "../src/contracts/account.ts";
import {
  FirstPartyOAuthClient,
  FirstPartyOAuthClientId,
  OAuthClientId,
  OAuthGrant,
} from "../src/contracts/oauth.ts";
import { HttpUrl } from "../src/contracts/shared.ts";
import { deriveAccountOAuthMetadata } from "../src/implementation/oauth-metadata.ts";
import declarations from "./oauth-account-metadata.verifies.ts";

const seed = 20261226;

const firstPartyGoogle = Schema.decodeUnknownSync(Schema.toType(FirstPartyOAuthClient))({
  id: FirstPartyOAuthClientId.make("google"),
  label: "Executor for Google",
  server: {
    authorizationUrl: HttpUrl.make("https://accounts.google.com/o/oauth2/v2/auth"),
    tokenUrl: HttpUrl.make("https://oauth2.googleapis.com/token"),
  },
  clientId: "123456789012-google.apps.googleusercontent.com",
  clientSecret: Redacted.make("GOCSPX-first-party-secret"),
  tokenEndpointAuthMethod: "client_secret_post",
  defaultScopes: ["openid"],
  placement: { hosts: ["*.googleapis.com"] },
});

const firstPartyClients = new Map([[firstPartyGoogle.id, firstPartyGoogle]]);

tests(declarations, {
  "mask-and-derive-non-secret-metadata": property(
    { rawClientId: Schema.String.check(Schema.isMaxLength(80)) },
    ({ rawClientId }) =>
      Effect.sync(() => {
        const trimmed = rawClientId.trim();
        const masked = maskOAuthClientId(rawClientId);
        expect(masked).not.toBe(trimmed);
        expect(masked).not.toBe(rawClientId);
        if (trimmed.length >= 12) {
          expect(masked).toBe(`${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`);
        } else if (trimmed.length >= 6) {
          const candidate = `***${trimmed.slice(-4)}`;
          expect(masked).toBe(candidate === trimmed ? "***" : candidate);
        } else {
          expect(masked).toBe(trimmed === "***" ? "****" : "***");
        }
        expect(maskOAuthClientId("***")).toBe("****");
        expect(maskOAuthClientId("***abcd")).toBe("***");
        expect(maskOAuthClientId("****")).toBe("***");

        const authorizedAt = 1_700_000_000_000;
        const firstPartyGrant = Schema.decodeUnknownSync(OAuthGrant)({
          grant: "authorization_code",
          firstParty: "google",
          response: { type: "object" },
          fields: { access_token: "ya29.secret-first-party" },
          refreshToken: "1//secret-refresh",
          authorizedAt,
          generation: 1,
        });
        const firstPartyMeta = deriveAccountOAuthMetadata(firstPartyGrant, {
          firstPartyClients,
        });
        expect(firstPartyMeta).toEqual({
          oauthClient: {
            name: "Executor for Google",
            maskedClientId: "1234....com",
            clientSource: "default",
          },
          lastAuthorizedAt: new Date(authorizedAt),
        });
        const firstPartyJson = JSON.stringify(firstPartyMeta);
        expect(firstPartyJson).not.toContain("GOCSPX-first-party-secret");
        expect(firstPartyJson).not.toContain("ya29.secret-first-party");
        expect(firstPartyJson).not.toContain("1//secret-refresh");
        expect(firstPartyJson).not.toContain(firstPartyGoogle.clientId);

        const cimdUrl = "https://executor.example/oauth/client.json";
        const cimdGrant = Schema.decodeUnknownSync(OAuthGrant)({
          grant: "authorization_code",
          server: {
            issuer: "https://auth.example",
            authorization_endpoint: "https://auth.example/authorize",
            token_endpoint: "https://auth.example/token",
          },
          client: {
            client_id: cimdUrl,
            token_endpoint_auth_method: "none",
          },
          response: { type: "object" },
          fields: { access_token: "cimd-access-secret" },
          authorizedAt,
        });
        const cimdMeta = deriveAccountOAuthMetadata(cimdGrant, {
          firstPartyClients,
          clientMetadataUrl: cimdUrl,
          clientName: "Executor",
        });
        expect(cimdMeta).toEqual({
          oauthClient: {
            name: "Executor",
            maskedClientId: "http...json",
            clientSource: "cimd",
          },
          lastAuthorizedAt: new Date(authorizedAt),
        });
        expect(JSON.stringify(cimdMeta)).not.toContain("cimd-access-secret");
        expect(JSON.stringify(cimdMeta)).not.toContain(cimdUrl);

        const unrelatedUrl = "https://other.example/oauth/client.json";
        const unrelatedUrlGrant = Schema.decodeUnknownSync(OAuthGrant)({
          grant: "authorization_code",
          server: {
            issuer: "https://auth.example",
            authorization_endpoint: "https://auth.example/authorize",
            token_endpoint: "https://auth.example/token",
          },
          client: {
            client_id: unrelatedUrl,
            token_endpoint_auth_method: "none",
          },
          response: { type: "object" },
          fields: { access_token: "other-url-access-secret" },
          authorizedAt,
        });
        for (const clientMetadataUrl of [cimdUrl, undefined]) {
          const unrelatedMeta = deriveAccountOAuthMetadata(unrelatedUrlGrant, {
            firstPartyClients,
            clientMetadataUrl,
            clientName: "Executor",
          });
          expect(unrelatedMeta).toEqual({
            oauthClient: {
              maskedClientId: "http...json",
              clientSource: "custom",
            },
            lastAuthorizedAt: new Date(authorizedAt),
          });
          expect(unrelatedMeta.oauthClient).not.toHaveProperty("name");
          expect(JSON.stringify(unrelatedMeta)).not.toContain("other-url-access-secret");
          expect(JSON.stringify(unrelatedMeta)).not.toContain(unrelatedUrl);
        }

        const registeredGrant = Schema.decodeUnknownSync(OAuthGrant)({
          grant: "authorization_code",
          server: {
            issuer: "https://auth.example",
            authorization_endpoint: "https://auth.example/authorize",
            token_endpoint: "https://auth.example/token",
          },
          client: {
            client_id: "cf_client_0123456789abcdef",
            client_secret: "cf-secret-value",
            token_endpoint_auth_method: "client_secret_post",
          },
          oauthClient: OAuthClientId.make("oac_test_1"),
          response: { type: "object" },
          fields: { access_token: "cf-access-secret" },
        });
        const legacyMeta = deriveAccountOAuthMetadata(registeredGrant, {
          firstPartyClients,
          storedClientSource: "manual",
        });
        expect(legacyMeta).toEqual({
          oauthClient: {
            maskedClientId: "cf_c...cdef",
            clientSource: "registered",
          },
        });
        expect(legacyMeta).not.toHaveProperty("lastAuthorizedAt");
        expect(JSON.stringify(legacyMeta)).not.toContain("cf-secret-value");
        expect(JSON.stringify(legacyMeta)).not.toContain("cf-access-secret");
        expect(JSON.stringify(legacyMeta)).not.toContain("cf_client_0123456789abcdef");

        const machineGrant = Schema.decodeUnknownSync(OAuthGrant)({
          grant: "client_credentials",
          server: {
            issuer: "https://auth.example",
            token_endpoint: "https://auth.example/token",
          },
          client: {
            client_id: "qb_client_999988887777",
            client_secret: "qb-secret-value",
            token_endpoint_auth_method: "client_secret_basic",
          },
          scopes: ["read"],
          response: { type: "object" },
          fields: { access_token: "qb-access-secret" },
          authorizedAt,
        });
        const machineMeta = deriveAccountOAuthMetadata(machineGrant, {
          firstPartyClients,
        });
        expect(machineMeta).toEqual({
          oauthClient: {
            maskedClientId: "qb_c...7777",
            clientSource: "custom",
          },
          lastAuthorizedAt: new Date(authorizedAt),
        });
        expect(JSON.stringify(machineMeta)).not.toContain("qb-secret-value");
        expect(JSON.stringify(machineMeta)).not.toContain("qb-access-secret");
      }),
    { seed },
  ),
});
