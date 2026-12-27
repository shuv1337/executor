import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "apps-host-version-changed",
  kind: "surface",
  surfaces: ["self-host-api", "mcp"],
  tests: {
    "first-call-after-deploy": {
      title: "the first call to the same gateway after deployment reaches the new build",
      verifies: ["tools.find-and-call/call-after-deploy"],
    },
    "new-host-refuses-stale-build-once": {
      title: "a VersionChanged host stop is reported as HTTP 409 without resending",
      verifies: ["tools.find-and-call/call-version-changed"],
    },
    "old-host-refuses-stale-build-once": {
      title:
        "an older host's HTTP 409 NotStarted is understood as VersionChanged without resending",
      verifies: ["tools.find-and-call/call-version-changed"],
    },
    "approval-resume-context-changed": {
      title: "an approved call refused at dispatch reports that its context changed",
      verifies: ["tools.find-and-call/call-version-changed"],
    },
    "later-step-may-have-written": {
      title:
        "a write that asked a question and is then refused at its next step, by a version change or a host reset, fails as unknown_outcome instead of a safe retry",
      verifies: ["tools.find-and-call/call-version-changed"],
    },
    "mcp-conflict-is-retryable": {
      title: "the MCP call diagnostic tells the caller that a fresh call is safe",
      verifies: ["tools.find-and-call/call-version-changed"],
    },
    "mcp-retry-reads-current-build": {
      title: "an explicit retry inside the same MCP program reads the new active build",
      verifies: ["tools.find-and-call/call-version-changed"],
    },
  },
} as const satisfies TestFile;
