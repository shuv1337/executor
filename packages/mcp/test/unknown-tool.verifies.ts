import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "mcp-unknown-tool",
  kind: "surface",
  surfaces: ["mcp"],
  tests: {
    "closest-tools": {
      title:
        "a program that calls a tool its app does not have is told the app's closest tools, which run as written, and the tools.search call that lists every tool of the app",
      verifies: ["tools.execute/unknown-tool-closest"],
    },
    "closest-apps": {
      title:
        "a program that reaches an app that does not exist is told the apps a typing mistake away, and none when no app name is close, with how to list the apps it can call",
      verifies: ["tools.execute/unknown-app-closest"],
    },
    "search-notice-closest-apps": {
      title:
        "search with a namespace that names no app says so with the app names a typing mistake away, through the search tool and tools.search inside execute",
      verifies: ["tools.find-and-call/search-unknown-app-closest"],
    },
  },
} as const satisfies TestFile;
