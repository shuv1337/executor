import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "sdk-event-follow",
  kind: "invariant",
  tests: {
    "member-audience": {
      title: "member-scoped events reach only their named member on replay and live tail",
      invariant: "event-follow-member-audience",
    },
    "unmarked-pre-rollout": {
      title: "pre-rollout rows without audience are withheld and signal truncation",
      invariant: "event-follow-unmarked-pre-rollout",
    },
    "cursor-replay-bounds": {
      title: "cursor replay enforces 1h, maxAgeMs, newest-1000 cap, and scope-tag checks",
      invariant: "event-follow-cursor-replay-bounds",
    },
    "late-commit-overlap": {
      title: "late-committed rows within the 10-second overlap window are still delivered",
      invariant: "event-follow-late-commit-overlap",
    },
    "idle-standing-revocation": {
      title: "revoking an idle grant terminates the stream on the next poll tick",
      invariant: "event-follow-idle-standing-revocation",
    },
    "store-fault": {
      title: "a poll the store cannot answer reports a fault and the next one misses nothing",
      invariant: "event-follow-store-fault",
    },
  },
} as const satisfies TestFile;
