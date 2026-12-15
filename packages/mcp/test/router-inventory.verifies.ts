import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "mcp-router-inventory",
  kind: "surface",
  surfaces: ["mcp"],
  tests: {
    "shared-reads": {
      title:
        "one inventory serves each router listing while account dispatch stays per app and operation searches stay live",
      verifies: ["tools.find-and-call/router-inventory"],
    },
    "live-check": {
      title: "a router listing drops the entire enrichment on a failed or changed authority check",
      verifies: ["tools.find-and-call/router-access-changed"],
    },
    "blank-authority": {
      title:
        "a router listing whose discovery starts with a blank authority withholds the enrichment without reading the inventory",
      verifies: ["tools.find-and-call/router-access-changed"],
    },
    "unrevisioned-live": {
      title:
        "a router listing whose discovery starts without an authority reads apps and accounts live and never uses the snapshot",
      verifies: ["tools.find-and-call/router-live-without-revision"],
    },
  },
} as const satisfies TestFile;
