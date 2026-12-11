import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "lab-patched-copy-apply",
  kind: "check",
  tests: {
    "applies-inside-another-checkout": {
      title: "scratch copy patching preserves bytes, isolates Git, and rejects unchanged paths",
      check: "patched-copy",
    },
    "respects-global-ignores": {
      title: "the source checkout's global excludes keep ignored files out of a scratch copy",
      check: "patched-copy",
    },
    "rebuilds-after-a-rejected-break": {
      title: "a rejected journey break cannot leave a modified checkout cached for the next run",
      check: "journey-break-cache",
    },
    "keeps-trailing-overlay-bytes": {
      title: "a journey baseline keeps the exact bytes in an overlay's final added line",
      check: "journey-overlay-bytes",
    },
  },
} as const satisfies TestFile;
