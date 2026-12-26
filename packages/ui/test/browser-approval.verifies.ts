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
    "renders-explicit-remember-checkbox": {
      title:
        "pending approval form renders an unchecked 30-minute remember checkbox only when server-attested remember metadata is present on a non-human approval-required request and ignores legacy _meta.persist",
      invariant: "browser-approval-renders-explicit-remember-checkbox",
    },
  },
} as const satisfies TestFile;
