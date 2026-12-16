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
    discovery: {
      title:
        "A Local program sees the request's Apps v1 listing and dispatches only listed tools with their kind",
      verifies: [
        "tools.find-and-call/local-connection-listing",
        "mcp describe",
        "mcp execute",
        "http local GET /dashboard/api/tool-calls",
      ],
    },
    "scoped-workflow": {
      title:
        "Local refuses a scoped tool's workflow start without saving a run and allows the administrator to start it",
      verifies: [
        "automation.workflows/scoped-start",
        "mcp execute",
        "http local GET /v1/apps/:app/workflow-runs",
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
    "router-grant-edit": {
      title:
        "a Local router listing withholds the routers when its OAuth grant narrows while the listing is held after its router inventory read, and an unchanged grant keeps its account label",
      verifies: [
        "tools.find-and-call/local-router-grant-edit",
        "http local POST /v1/account-connections/submit",
      ],
    },
  },
} as const satisfies TestFile;
