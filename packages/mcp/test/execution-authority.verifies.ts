import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "mcp-execution-authority",
  kind: "surface",
  surfaces: ["mcp"],
  tests: {
    "paired-start": {
      title: "initial discovery and its revision stay paired while tool calls use live access",
      verifies: ["tools.execute/verified-discovery"],
    },
    "write-failure": {
      title: "execute and call keep the write warning when an app reports a missing tool",
      verifies: ["tools.execute/write-failure"],
    },
    "unverified-start": {
      title: "execute and call reject unverified access before starting work",
      verifies: ["tools.execute/unverified-start"],
    },
    "pending-summaries": {
      title: "resume lists only siblings under the caller's current verified access",
      verifies: ["approvals.agent-approvals/pending-access"],
    },
    "browser-fallback": {
      title: "a browser poll rechecks access before returning a request or a link",
      verifies: [
        "approvals.agent-approvals/browser-access-changed",
        "approvals.agent-approvals/pending-access",
      ],
    },
  },
} as const satisfies TestFile;
