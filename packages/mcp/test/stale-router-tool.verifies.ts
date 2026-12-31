import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "mcp-stale-router-tool",
  kind: "surface",
  surfaces: ["mcp"],
  tests: {
    "remembered-router-tool": {
      title:
        "an authorized app router tool dispatches its operation through the shared call pipeline for each app in the caller's current surface",
      verifies: ["tools.find-and-call/router-tool-visible-dispatch"],
    },
    "refused-router-tool": {
      title:
        "calling a router tool for an app outside the current grant, a foreign app router, or an unknown router name returns the exact Tool not found error and runs no tool",
      verifies: ["tools.find-and-call/router-tool-out-of-scope"],
    },
  },
} as const satisfies TestFile;
