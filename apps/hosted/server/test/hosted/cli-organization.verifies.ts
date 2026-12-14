import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "hosted-cli-organization",
  kind: "surface",
  surfaces: ["cli"],
  tests: {
    "access-token-names-organization": {
      title:
        "a full-account access token reaches an organization through whoami, search, describe, skills and mcp when --organization names it by ID or slug, and a pinned token needs no flag",
      verifies: [
        "tools.find-and-call/access-token-organization",
        "cli executor whoami",
        "cli executor search",
        "cli executor describe",
        "cli executor skills",
        "cli executor mcp",
      ],
    },
    "access-token-without-organization": {
      title:
        "without --organization, or with an organization the account is not in, a full-account access token is refused with the host's reason and no token in the output; the local API key refuses the flag",
      verifies: [
        "tools.find-and-call/access-token-organization-required",
        "cli executor whoami",
        "cli executor describe",
      ],
    },
  },
} as const satisfies TestFile;
