import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "mcp-stateless-call",
  kind: "surface",
  surfaces: ["mcp"],
  tests: {
    "public-name": {
      title:
        "MCP 2026-07-28 accepts public router and direct tool names and keeps search and stateful calls working",
      verifies: ["tools.find-and-call/stateless-tool-name"],
    },
    "invalid-name": {
      title: "missing, malformed or mismatched routing headers fail before the app runs",
      verifies: ["tools.find-and-call/stateless-tool-name-invalid"],
    },
  },
} as const satisfies TestFile;
