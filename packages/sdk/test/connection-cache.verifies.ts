import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "sdk-connection-cache",
  kind: "invariant",
  tests: {
    scope: {
      title: "only a verified connection revision names reusable worker and cache state",
      invariant: "connection-execution-scope",
    },
    commands: {
      title: "invocation-local cache commands respect versions, leases, limits and disposal",
      invariant: "invocation-cache-commands",
    },
    prefetch: {
      title: "scoped calls ignore supplied cache snapshots and emit no acquire hints",
      invariant: "connection-cache-prefetch",
    },
  },
} as const satisfies TestFile;
