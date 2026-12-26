import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "remembered-approvals-migration",
  kind: "invariant",
  tests: {
    "online-migration-and-v2-binding": {
      title:
        "Hosted 15_remembered_approvals and Local 4_remembered_approvals support fresh setup, retained data, repeat runs, and rollback compatibility, and 12-field binding hash fails closed on missing or changed Apps v2 memberLinks",
      invariant: "remembered-approvals-online-migration-and-binding",
    },
  },
} as const satisfies TestFile;
