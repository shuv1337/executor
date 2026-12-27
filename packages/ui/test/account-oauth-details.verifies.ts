import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "ui-account-oauth-details",
  kind: "invariant",
  tests: {
    "renders-non-secret-oauth-metadata": {
      title:
        "AccountOAuthDetails renders client name, masked client ID, source label, and last authorized time for OAuth accounts and renders nothing for non-OAuth accounts",
      invariant: "account-oauth-details-ui-renders-non-secret-metadata",
    },
  },
} as const satisfies TestFile;
