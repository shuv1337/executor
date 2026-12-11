import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "sdk-compile-startup",
  kind: "invariant",
  tests: {
    cancel: {
      title: "the compile deadline stops a declaration waiting for module initialization",
      invariant: "declaration-startup-cancellation",
    },
  },
} as const satisfies TestFile;
