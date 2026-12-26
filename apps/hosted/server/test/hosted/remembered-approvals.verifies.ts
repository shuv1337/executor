import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "hosted-remembered-approvals",
  kind: "surface",
  surfaces: ["cloud-api", "self-host-api", "mcp"],
  tests: {
    "mint-reuse-and-revoke": {
      title:
        "hosted browser MCP approvals mint 30-minute remembered grants only on explicit browser opt-in, enforce person-only endpoints, reject human/decline/cross-site/bearer, and revoke immediately",
      verifies: [
        "approvals.agent-approvals/remember-approval",
        "http cloud GET /api/mcp/approvals/:requestId",
        "http cloud POST /api/mcp/approvals/:requestId",
        "http cloud GET /api/organizations/:organization/remembered-approvals",
        "http cloud DELETE /api/organizations/:organization/remembered-approvals/:grantId",
        "http cloud DELETE /api/organizations/:organization/remembered-approvals",
        "http self-host GET /api/mcp/approvals/:requestId",
        "http self-host POST /api/mcp/approvals/:requestId",
        "http self-host GET /api/organizations/:organization/remembered-approvals",
        "http self-host DELETE /api/organizations/:organization/remembered-approvals/:grantId",
        "http self-host DELETE /api/organizations/:organization/remembered-approvals",
      ],
    },
  },
} as const satisfies TestFile;
