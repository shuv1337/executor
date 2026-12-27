import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "devtools-untraced-requests",
  kind: "invariant",
  tests: {
    "no-trace-headers": {
      title:
        "the dev tools widget's status read and its operator and pairing actions send no traceparent, b3 or tracestate header, so a page that propagates unsampled never asks the server to sample them",
      invariant: "devtools-requests-carry-no-trace-context",
    },
  },
} as const satisfies TestFile;
