import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "lab-patched-copy-apply",
  kind: "check",
  tests: {
    "applies-inside-another-checkout": {
      title: "scratch copy patching preserves bytes, isolates Git, and rejects unchanged paths",
      check: "patched-copy",
    },
  },
} as const satisfies TestFile;
