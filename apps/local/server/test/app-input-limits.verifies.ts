import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "local-app-input-limits",
  kind: "surface",
  surfaces: ["local-api"],
  tests: {
    dependencies: {
      title:
        "deploy refuses invalid npm dependencies and over-budget manifests and transitive trees",
      verifies: ["apps.deploy/registry-dependency-limits", "http local POST /v1/apps/deploy"],
    },
    encoding: {
      title: "Git refuses encoded upload-pack requests before passing them to Git",
      verifies: ["apps.source/encoded-upload", "http local POST /git/:owner/:repo/git-upload-pack"],
    },
    push: {
      title: "Git accepts a small push but refuses an oversized pack before changing main",
      verifies: [
        "apps.source/push-size-limit",
        "http local POST /git/:owner/:repo/git-receive-pack",
      ],
    },
  },
} as const satisfies TestFile;
