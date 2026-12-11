import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "hosted-package-registry",
  kind: "surface",
  surfaces: ["cloud-api", "self-host-api"],
  tests: {
    "no-package-registry": {
      title: "Cloud and self-host both refuse signed package registry and publisher requests",
      verifies: [
        "publishing.signed-packages/no-package-registry",
        "http cloud GET /api/organizations/:organization/app-packages",
        "http cloud GET /api/organizations/:organization/app-packages/publisher",
        "http self-host GET /api/organizations/:organization/app-packages",
        "http self-host GET /api/organizations/:organization/app-packages/publisher",
      ],
    },
  },
} as const satisfies TestFile;
