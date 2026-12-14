import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "ci-cli-bundle-inputs",
  kind: "check",
  tests: {
    "only-installer-chunk": {
      title:
        "the standalone and node runtime CLI bundles take only worker-bundler's installer chunk, never its root barrel or esbuild-wasm",
      check: "cli-bundle-inputs",
    },
    "unhandled-wasm-refused": {
      title:
        "the standalone and node runtime CLI bundles fail on a .wasm import they do not handle, such as worker-bundler's root barrel",
      check: "cli-bundle-inputs",
    },
  },
} as const satisfies TestFile;
