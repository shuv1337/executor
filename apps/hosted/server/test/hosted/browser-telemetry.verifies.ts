import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "hosted-browser-telemetry",
  kind: "surface",
  surfaces: ["cloud-api", "self-host-api"],
  tests: {
    "requires-session": {
      title: "the dashboard can report traces and logs only with a same-origin session",
      verifies: [
        "http cloud POST /api/telemetry/logs",
        "http cloud POST /api/telemetry/traces",
        "http self-host POST /api/telemetry/logs",
        "http self-host POST /api/telemetry/traces",
      ],
    },
  },
} as const satisfies TestFile;
