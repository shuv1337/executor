import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "ci-cli-bundle-inputs",
  kind: "check",
  tests: {
    "release-bundles-pass": {
      title:
        "the release's standalone and node runtime CLI bundles pass: each takes worker-bundler's installer chunk and nothing else from it, and refuses an unhandled .wasm import",
      check: "cli-bundle-inputs",
    },
    "non-installer-entry-refused": {
      title:
        "a CLI bundle that reads a worker-bundler file other than its installer chunk fails the step, naming the file",
      check: "cli-bundle-inputs",
    },
    "blanket-wasm-loader-refused": {
      title:
        "CLI bundle options that load every .wasm import as empty fail the step, because they build worker-bundler's root barrel",
      check: "cli-bundle-inputs",
    },
  },
} as const satisfies TestFile;
