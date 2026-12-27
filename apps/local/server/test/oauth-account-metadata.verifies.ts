import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "local-oauth-account-metadata",
  kind: "surface",
  surfaces: ["local-api"],
  tests: {
    "registered-oauth-client-and-reauthorization": {
      title:
        "exposes non-secret masked OAuth client identity and lastAuthorizedAt on accounts.get and dashboard account detail, preserves lastAuthorizedAt across silent renewal, updates both on re-authorization, and never leaks secrets or tokens",
      verifies: [
        "accounts.browse-accounts/oauth-client-metadata",
        "http local GET /v1/accounts/:account",
        "http local GET /dashboard/api/accounts/:account",
        "http local POST /v1/oauth-clients",
        "http local POST /v1/account-connections/oauth/complete",
      ],
    },
    "short-custom-clients-and-non-oauth-omission": {
      title:
        "strictly masks short and custom OAuth client IDs without exposing raw client_id, omits OAuth metadata on non-OAuth accounts, and preserves owner lookup isolation",
      verifies: [
        "accounts.browse-accounts/oauth-client-metadata",
        "http local GET /v1/accounts/:account",
        "http local GET /dashboard/api/accounts/:account",
        "http local POST /v1/account-connections/submit",
      ],
    },
  },
} as const satisfies TestFile;
