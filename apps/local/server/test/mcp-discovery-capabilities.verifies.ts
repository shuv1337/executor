import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "local-mcp-discovery-capabilities",
  kind: "invariant",
  tests: {
    capabilities: {
      title: "Local discovery keeps the request's capabilities without account or slug shortcuts",
      invariant: "local-mcp-discovery-capabilities",
    },
  },
} as const satisfies TestFile;
