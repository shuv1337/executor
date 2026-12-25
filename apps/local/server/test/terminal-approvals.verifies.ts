import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "local-terminal-approvals",
  kind: "surface",
  surfaces: ["local-api"],
  tests: {
    "preserves-terminal-state": {
      title:
        "local approval endpoints preserve terminal reason and expiresAt for scheduled runs and dashboard tool runs while refusing unauthorized flows",
      verifies: [
        "approvals.scheduled-run-approvals/already-answered",
        "http local GET /dashboard/api/scheduled-runs/:run/approval",
        "http local GET /dashboard/api/apps/:app/tools/approvals/:requestId",
        "http local GET /dashboard/api/mcp/approvals/:requestId",
      ],
    },
  },
} as const satisfies TestFile;
