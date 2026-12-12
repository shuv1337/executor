import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "connection-save-links",
  kind: "surface",
  surfaces: ["cloud-api", "self-host-api"],
  tests: {
    "keeps-links-on-refusal": {
      title: "keeps the original account usable until a connection edit succeeds",
      verifies: ["connections.manage-connections/failed-save-keeps-links"],
    },
  },
} as const satisfies TestFile;
