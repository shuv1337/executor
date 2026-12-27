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
    "bad-gateway-unknown-outcome": {
      title:
        "an HTTP 502 answer to tools/call fails a read and a write as unknown_outcome, and one to opening the session fails a read as not_sent",
      verifies: ["tools.find-and-call/call-delivery-state"],
    },
    "declared-error-parity": {
      title:
        "a write that fails with an error its API declared still states unknown_outcome on MCP, as its JSON does, and a read states none",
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
        "a session that is never answered fails the listing exactly at connectTimeoutMs, or at timeoutMs when only the listing has a longer budget",
      verifies: ["tools.find-and-call/mcp-negotiation-budget"],
    },
  },
} as const satisfies TestFile;
