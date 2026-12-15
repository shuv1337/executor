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
    "router-grant": {
      title:
        "router grant revisions ignore policy key order and distinguish the grant and its policy",
      invariant: "mcp-router-grant-revision",
    },
  },
} as const satisfies TestFile;
