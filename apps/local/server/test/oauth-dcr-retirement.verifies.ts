import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "local-oauth-dcr-retirement",
  kind: "surface",
  surfaces: ["local-api"],
  tests: {
    "shared-dcr-refresh-retires-client": {
      title:
        "retires a shared dynamically registered client on invalid_client refresh and registers a fresh client on reconnect",
      verifies: [
        "accounts.connect-oauth/retire-rejected-dcr-client",
        "http local POST /v1/tools/call",
        "http local POST /v1/account-connections/oauth/start",
        "http local GET /v1/oauth-clients",
      ],
    },
    "connection-dcr-refresh-retires-client": {
      title:
        "marks a per-connection dynamically registered client rejected on invalid_client refresh and registers a fresh client on reconnect",
      verifies: [
        "accounts.connect-oauth/retire-rejected-dcr-client",
        "http local POST /v1/tools/call",
        "http local POST /v1/account-connections/oauth/start",
      ],
    },
    "manual-client-refresh-not-retired": {
      title:
        "keeps a manually registered OAuth client when refresh fails with invalid_client and keeps DCR clients on ambiguous 401s",
      verifies: [
        "accounts.connect-oauth/retire-rejected-dcr-client",
        "http local POST /v1/oauth-clients",
        "http local GET /v1/oauth-clients",
        "http local POST /v1/tools/call",
      ],
    },
    "callback-invalid-client-retires-dcr": {
      title:
        "retires shared and per-connection dynamically registered clients when the authorization callback returns invalid_client",
      verifies: [
        "accounts.connect-oauth/retire-rejected-dcr-client",
        "http local POST /v1/account-connections/oauth/complete",
        "http local POST /v1/account-connections/oauth/start",
        "http local GET /v1/oauth-clients",
      ],
    },
  },
} as const satisfies TestFile;
