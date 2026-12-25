import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "mcp-call-heartbeat",
  kind: "surface",
  surfaces: ["mcp"],
  tests: {
    "streaming-heartbeat": {
      title:
        "call and execute stream text/event-stream immediately with 5-second keep-alive comments, interrupt on disconnect, and keep rejections and non-execution calls as JSON",
      verifies: ["tools.execute/streaming-heartbeat"],
    },
  },
} as const satisfies TestFile;
