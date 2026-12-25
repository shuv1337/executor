import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "ui-browser-approval",
  kind: "invariant",
  tests: {
    "renders-terminal-reason-and-expiry": {
      title:
        "read-only terminal approval views preserve and display reason and expiresAt across all terminal states while leaving pending interactive forms intact",
      invariant: "browser-approval-renders-terminal-reason-and-expiry",
    },
  },
} as const satisfies TestFile;
