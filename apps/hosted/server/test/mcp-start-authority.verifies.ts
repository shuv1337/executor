import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "hosted-mcp-start-authority",
  kind: "invariant",
  tests: {
    "verified-access": {
      title:
        "hosted discovery consumes one verified access and live checks always authenticate again",
      invariant: "hosted-mcp-discovery-access",
    },
  },
} as const satisfies TestFile;
