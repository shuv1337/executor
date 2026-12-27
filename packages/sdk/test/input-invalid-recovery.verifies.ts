import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "sdk-input-invalid-recovery",
  kind: "invariant",
  tests: {
    "recovers-paths-from-advertised-schema": {
      title:
        "when HostInputInvalid arrives without problems, recoverHostInputProblems derives path-qualified problems from the advertised JSON Schema without echoing supplied values",
      invariant: "sdk-recovers-missing-host-input-problems",
    },
  },
} as const satisfies TestFile;
