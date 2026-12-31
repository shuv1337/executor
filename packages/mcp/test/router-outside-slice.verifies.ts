import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "mcp-router-outside-slice",
  kind: "invariant",
  tests: {
    "dispatchable-past-routed-slice": {
      title:
        "a router-mode MCP call resolves an authorized app router tool even when the layout's routed slice excludes it, while direct tools still require a direct layout and unknown names resolve to nothing",
      invariant: "mcp-router-dispatch-past-routed-slice",
    },
  },
} as const satisfies TestFile;
