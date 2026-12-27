import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "mcp-call-delivery",
  kind: "surface",
  surfaces: ["mcp"],
  tests: {
    "refused-not-sent": {
      title:
        "an MCP server that refuses connections fails the app's listing and a read as not_sent and never receives tools/call",
      verifies: ["tools.find-and-call/call-delivery-state"],
    },
    "dropped-unknown-outcome": {
      title:
        "an MCP server that drops the connection after receiving tools/call fails the call as unknown_outcome",
      verifies: ["tools.find-and-call/call-delivery-state"],
    },
    "write-refused-unknown-outcome": {
      title:
        "a write whose app reports a refused MCP session stays unknown_outcome, because only the app says how far it got",
      verifies: ["tools.find-and-call/call-delivery-state"],
    },
    "discovery-timeout-stage": {
      title:
        "a listing that outlasts the discovery wait times out naming its listing, stage and cache result, and that nothing was sent",
      verifies: ["tools.find-and-call/discovery-timeout-stage"],
    },
    "negotiation-budget": {
      title:
        "a session that is never answered fails the listing at connectTimeoutMs, before the tool timeout",
      verifies: ["tools.find-and-call/mcp-negotiation-budget"],
    },
  },
} as const satisfies TestFile;
