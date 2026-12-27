import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "account-diagnostics",
  kind: "surface",
  surfaces: ["local-api"],
  tests: {
    "safe-failures": {
      title:
        "health checks retain only fixed egress and HTTP diagnostics even when the app replaces the error",
      verifies: [
        "accounts.manage-account/check-diagnostics",
        "http local POST /v1/apps/:app/credential-checks",
        "http local POST /v1/accounts/:account/health",
        "http local GET /v1/accounts/:account/health",
      ],
    },
  },
} as const satisfies TestFile;
