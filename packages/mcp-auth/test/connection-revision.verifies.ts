import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "mcp-connection-revision",
  kind: "invariant",
  tests: {
    "canonical-policy": {
      title:
        "connection revisions ignore key order and distinguish creation, update and policy changes",
      invariant: "mcp-connection-revision",
    },
  },
} as const satisfies TestFile;
