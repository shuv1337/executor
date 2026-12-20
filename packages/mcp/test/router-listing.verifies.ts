import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "mcp-router-listing",
  kind: "surface",
  surfaces: ["mcp"],
  tests: {
    "router-pages": {
      title:
        "a router called without an operation lists up to 100 of its app's tools, pages by limit, passes back next as its own input until every tool is reached once, and refuses an offset or limit out of range or null",
      verifies: ["tools.find-and-call/router-listing-pages"],
    },
    "namespace-search-pages": {
      title:
        "search with a namespace and no query, through the search tool and tools.search and search() inside execute, reaches every tool of the app once by following next and none outside it",
      verifies: ["tools.find-and-call/namespace-search-lists"],
    },
    "tools-app-namespace": {
      title:
        "an app named tools is its own namespace: its router and search for it list only its tools, while tools.pm and tools.tools still name the pm and tools apps",
      verifies: ["tools.find-and-call/namespace-search-lists"],
    },
  },
} as const satisfies TestFile;
