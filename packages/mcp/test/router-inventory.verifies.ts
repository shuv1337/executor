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
    "listing-no-wait": {
      title:
        "a router listing waits on no app evaluation, starts at most two in the background, later listings show what they filled and a deploy hides earlier operations",
      verifies: ["tools.find-and-call/router-listing-no-wait"],
    },
    "listing-pauses-partial": {
      title:
        "a router listing leaves apps whose last background evaluation was partial for 10 minutes and fills healthy apps instead",
      verifies: ["tools.find-and-call/router-listing-no-wait"],
    },
    "listing-pauses-failed": {
      title:
        "a router listing leaves apps whose last background evaluation failed for 10 minutes and fills healthy apps instead",
      verifies: ["tools.find-and-call/router-listing-no-wait"],
    },
    "listing-concurrent-dedup": {
      title: "concurrent router listings never start two background evaluations of one app",
      verifies: ["tools.find-and-call/router-listing-no-wait"],
    },
    "listing-renewal-budget": {
      title:
        "a router listing still shows aged operations and starts at most two of their renewals",
      verifies: ["tools.find-and-call/router-listing-no-wait"],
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
