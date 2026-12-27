import { httpsOnlyUrlPolicy, parseDestination } from "@executor-js/utils/url-policy";
import { type AccountOAuthClient, maskOAuthClientId } from "../contracts/account.ts";
import {
  type FirstPartyOAuthClient,
  type FirstPartyOAuthClientId,
  type OAuthClientSource,
  type OAuthGrant,
  type OAuthRegistration,
  isFirstPartyGrant,
} from "../contracts/oauth.ts";

const isConfiguredCimdClient = (
  client: OAuthRegistration,
  clientMetadataUrl: string | undefined,
): boolean => {
  if (client.token_endpoint_auth_method !== "none" || clientMetadataUrl === undefined) return false;
  const configured = parseDestination(clientMetadataUrl, httpsOnlyUrlPolicy);
  return configured !== undefined && client.client_id === configured.href;
};

export const deriveAccountOAuthMetadata = (
  grant: OAuthGrant,
  context: {
    readonly firstPartyClients: ReadonlyMap<FirstPartyOAuthClientId, FirstPartyOAuthClient>;
    readonly storedClientSource?: OAuthClientSource | null | undefined;
    readonly clientMetadataUrl?: string | undefined;
    readonly clientName?: string | undefined;
  },
): {
  readonly oauthClient: AccountOAuthClient;
  readonly lastAuthorizedAt?: Date;
} => {
  const lastAuthorizedAt =
    grant.authorizedAt === undefined ? undefined : new Date(grant.authorizedAt);
  let oauthClient: AccountOAuthClient;
  if (isFirstPartyGrant(grant)) {
    const configured = context.firstPartyClients.get(grant.firstParty);
    oauthClient = {
      name: configured?.label ?? grant.firstParty,
      ...(configured === undefined
        ? {}
        : { maskedClientId: maskOAuthClientId(configured.clientId) }),
      clientSource: "default",
    };
  } else if (grant.grant === "client_credentials") {
    oauthClient = {
      maskedClientId: maskOAuthClientId(grant.client.client_id),
      clientSource: "custom",
    };
  } else {
    const clientSource: AccountOAuthClient["clientSource"] =
      grant.oauthClient !== undefined
        ? context.storedClientSource === "metadata"
          ? "cimd"
          : "registered"
        : grant.connectionClient !== undefined
          ? "registered"
          : isConfiguredCimdClient(grant.client, context.clientMetadataUrl)
            ? "cimd"
            : "custom";
    const clientName =
      clientSource === "cimd" && context.clientName !== undefined ? context.clientName.trim() : "";
    oauthClient = {
      ...(clientName === "" ? {} : { name: clientName }),
      maskedClientId: maskOAuthClientId(grant.client.client_id),
      clientSource,
    };
  }
  return {
    oauthClient,
    ...(lastAuthorizedAt === undefined ? {} : { lastAuthorizedAt }),
  };
};
