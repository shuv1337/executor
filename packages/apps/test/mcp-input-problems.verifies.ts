import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "apps-mcp-input-problems",
  kind: "surface",
  surfaces: ["local-api"],
  tests: {
    "valid-and-missing-required": {
      title:
        "calling an MCP tool succeeds for valid advertised input and returns HTTP 422 InputInvalid with the missing required field path without echoing supplied values",
      verifies: ["tools.find-and-call/mcp-input-invalid-paths", "http local POST /v1/tools/call"],
    },
    "contains-dependent-and-closed-paths": {
      title:
        "invalid MCP inputs failing contains, dependentRequired, unevaluatedProperties, and nested union alternatives return HTTP 422 InputInvalid naming every failing path without echoing supplied values",
      verifies: ["tools.find-and-call/mcp-input-invalid-paths", "http local POST /v1/tools/call"],
    },
    "draft07-dependencies-path": {
      title:
        "invalid MCP input against a draft-07 https schema with array dependencies returns HTTP 422 InputInvalid naming the missing dependent key without echoing supplied values",
      verifies: ["tools.find-and-call/mcp-input-invalid-paths", "http local POST /v1/tools/call"],
    },
  },
} as const satisfies TestFile;
