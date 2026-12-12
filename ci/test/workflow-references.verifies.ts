import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "ci-workflow-references",
  kind: "check",
  tests: {
    "pinned-actions": {
      title:
        "the workflow check accepts commit and digest pins, ignores input data and visits a local action once",
      check: "workflows",
    },
    "invalid-pins": {
      title:
        "the workflow check names malformed action references and unpinned images and reusable workflows",
      check: "workflows",
    },
    "local-references": {
      title:
        "the workflow check follows local workflows and nested actions and rejects references outside the repository",
      check: "workflows",
    },
  },
} as const satisfies TestFile;
