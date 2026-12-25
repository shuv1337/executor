import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "dashboard-start-batch-traceparent",
  kind: "invariant",
  tests: {
    "unsampled-stays-unsampled": {
      title:
        "dashboard batch reads, batch-host handlers, and in-process SSR fetches preserve unsampled (-00) vs sampled (-01) traceparent flags without forcing -01 on unsampled spans",
      invariant: "batch-browser-preserves-unsampled-traceparent",
    },
  },
} as const satisfies TestFile;
