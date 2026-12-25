import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "hosted-bearer-auth-failure-reason",
  kind: "invariant",
  tests: {
    "distinguishes-grant-refusal": {
      title:
        "apiBearerAccess records grant_refused on the request span for grantRefusal refusals and wrong_resource for audience mismatches",
      invariant: "hosted-bearer-grant-refusal-telemetry",
    },
  },
} as const satisfies TestFile;
