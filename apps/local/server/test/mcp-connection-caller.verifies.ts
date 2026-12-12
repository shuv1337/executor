import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "local-mcp-connection",
  kind: "surface",
  surfaces: ["mcp", "local-api"],
  tests: {
    "calling-connection": {
      title: "Local accepts a calling connection only on MCP with its own scoped OAuth grant",
      verifies: [
        "tools.find-and-call/local-connection-listing",
        "http local GET /mcp/whoami",
        "http local GET /v1/apps",
        "http local GET /dashboard/api/mcp/connections",
      ],
    },
    "parked-edit": {
      title:
        "a Local program sees its verified caller and stops when its connection changes while awaiting approval",
      verifies: [
        "tools.find-and-call/local-connection-listing",
        "mcp execute",
        "mcp resume",
        "http local PUT /dashboard/api/mcp/connections/:connection",
      ],
    },
  },
} as const satisfies TestFile;
