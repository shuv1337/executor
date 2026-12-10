import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "app-management-cli-host-failure",
  kind: "surface",
  surfaces: ["cli"],
  tests: {
    "apps-call-states-json-rpc-error": {
      title:
        "executor apps call answered HTTP 502 with a JSON-RPC error reports the status and the error's cleaned message, on stderr and as JSON",
      verifies: ["tools.find-and-call/call-host-error-detail", "cli executor apps call"],
    },
    "apps-call-quotes-bounded-text": {
      title:
        "executor apps call answered HTTP 502 with plain text quotes a bounded excerpt without terminal escapes, control characters or the CLI's credential",
      verifies: ["tools.find-and-call/call-host-error-detail", "cli executor apps call"],
    },
    "call-states-problem-details": {
      title:
        "executor call whose MCP request is answered HTTP 502 with problem details reports the status with their title and detail",
      verifies: ["tools.find-and-call/call-host-error-detail", "cli executor call"],
    },
  },
} as const satisfies TestFile;
