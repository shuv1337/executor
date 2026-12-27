import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "sdk-oauth-account-metadata",
  kind: "invariant",
  tests: {
    "mask-and-derive-non-secret-metadata": {
      title:
        "maskOAuthClientId never exposes a raw client_id and deriveAccountOAuthMetadata emits only non-secret identity across default, registered, custom, and cimd grants",
      invariant: "oauth-client-masking-and-derivation",
    },
  },
} as const satisfies TestFile;
