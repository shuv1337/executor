import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "mcp-stale-router-tool",
  kind: "surface",
  surfaces: ["mcp"],
  tests: {
    "remembered-router-tool": {
      title:
        "an app router tool advertised earlier in an MCP session still dispatches after the routed surface shifts it out while the app stays visible and authorized",
      verifies: ["tools.find-and-call/router-tool-after-surface-shift"],
    },
    "refused-router-tool": {
      title:
        "an app router tool that was never advertised or belongs to an app outside the current grant is still refused as not found",
      verifies: ["tools.find-and-call/router-tool-out-of-scope"],
    },
  },
} as const satisfies TestFile;
