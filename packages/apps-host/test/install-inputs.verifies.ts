import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "apps-host-install-inputs",
  kind: "invariant",
  tests: {
    pnpm: {
      title: "pnpm workspaces cannot introduce a second dependency source",
      invariant: "page-pnpm-workspaces",
    },
    migration: {
      title: "Bun builds from the manifest without migrating escaped pnpm or Yarn sources",
      invariant: "page-foreign-locks",
    },
    bytes: {
      title: "successive installs include tar headers and padding in the same byte limit",
      invariant: "install-tar-bytes",
    },
    entries: {
      title: "successive installs spend the same entry budget",
      invariant: "install-tar-entries",
    },
    home: {
      title: "Bun resolves scoped dependencies only at the host registry and uses an isolated home",
      invariant: "page-builder-home",
    },
    workspaces: {
      title: "workspace manifests cannot add an alternate package source",
      invariant: "page-builder-workspaces",
    },
    locks: {
      title: "the builder checks decoded lockfile addresses before starting Bun",
      invariant: "page-builder-locks",
    },
  },
} as const satisfies TestFile;
