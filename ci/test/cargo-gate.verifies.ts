import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "ci-cargo-gate",
  kind: "invariant",
  tests: {
    "wraps-when-on-path": {
      title:
        "collector cargo commands wrap with shuvdev-cargo-gate when present on PATH and forward gate settings",
      invariant: "collector-cargo-gate-wraps-when-on-path",
    },
    "skips-when-absent-disabled-or-nested": {
      title:
        "collector cargo commands stay unwrapped when shuvdev-cargo-gate is absent, disabled, or already active, and honor an explicit wrapper override",
      invariant: "collector-cargo-gate-skips-or-overrides",
    },
  },
} as const satisfies TestFile;
