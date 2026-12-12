import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "hosted-rest-connection",
  kind: "surface",
  surfaces: ["cloud-api", "self-host-api"],
  tests: {
    data: {
      title: "app data shares cached values only within the calling connection revision",
      verifies: ["apps.app-ui/scoped-data"],
    },
    workflow: {
      title: "a scoped workflow start cannot enqueue a run without its connection",
      verifies: ["automation.workflows/scoped-start"],
    },
  },
} as const satisfies TestFile;
