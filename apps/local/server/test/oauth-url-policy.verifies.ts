import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "local-oauth-url-policy",
  kind: "surface",
  surfaces: ["local-api"],
  tests: {
    "http-redirect-uri-explains-url-policy": {
      title:
        "oauth/setup refuses a non-loopback HTTP redirectUri and names the origin and EXECUTOR_URL_ALLOW_HTTP_ORIGINS while keeping malformed redirects distinct",
      verifies: [
        "accounts.connect-oauth/url-policy-refusal",
        "http local POST /v1/account-connections/oauth/setup",
      ],
    },
    "http-discovery-url-explains-url-policy": {
      title:
        "oauth/setup refuses an HTTP discovery URL under the host URL policy and names EXECUTOR_URL_ALLOW_HTTP_ORIGINS in discovery_blocked recovery",
      verifies: [
        "accounts.connect-oauth/url-policy-refusal",
        "http local POST /v1/account-connections/oauth/setup",
      ],
    },
  },
} as const satisfies TestFile;
