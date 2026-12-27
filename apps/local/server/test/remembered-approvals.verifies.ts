import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "local-remembered-approvals",
  kind: "surface",
  surfaces: ["local-api", "mcp"],
  tests: {
    "mint-reuse-and-expiry": {
      title:
        "browser MCP approvals stay unchecked by default, never mint on decline/cancel/duplicate posts, reuse for 29m59s, and expire fail-closed at 30m00s",
      verifies: [
        "approvals.agent-approvals/remember-approval",
        "http local GET /dashboard/api/mcp/approvals/:requestId",
        "http local POST /dashboard/api/mcp/approvals/:requestId",
        "http local GET /dashboard/api/remembered-approvals",
        "http local DELETE /dashboard/api/remembered-approvals/:grantId",
      ],
    },
    "binding-matrix-and-revocation": {
      title:
        "remembered approvals fail closed across tool, app, deployment, connection, grant, and account changes and honor immediate uniform-404 revocation",
      verifies: [
        "approvals.agent-approvals/remember-approval",
        "http local GET /dashboard/api/remembered-approvals",
        "http local DELETE /dashboard/api/remembered-approvals/:grantId",
        "http local DELETE /dashboard/api/remembered-approvals",
      ],
    },
    "ineligible-flows-and-person-only-auth": {
      title:
        "human, denied, input-required, tool-runner, model-mode, bearer, cross-site, and foreign-origin flows cannot mint or use remembered approvals",
      verifies: [
        "approvals.agent-approvals/remember-approval",
        "http local GET /dashboard/api/mcp/approvals/:requestId",
        "http local POST /dashboard/api/mcp/approvals/:requestId",
        "http local GET /dashboard/api/remembered-approvals",
        "http local DELETE /dashboard/api/remembered-approvals",
      ],
    },
    "stale-browser-approval-wakes-resume": {
      title:
        "a stale browser approval POST after connection drift returns unavailable, never mints, and wakes a waiting resume immediately with changed while it waited",
      verifies: [
        "approvals.agent-approvals/browser-access-changed",
        "approvals.agent-approvals/pending-access",
        "approvals.agent-approvals/remember-approval",
        "http local GET /dashboard/api/mcp/approvals/:requestId",
        "http local POST /dashboard/api/mcp/approvals/:requestId",
        "http local GET /dashboard/api/remembered-approvals",
      ],
    },
  },
} as const satisfies TestFile;
