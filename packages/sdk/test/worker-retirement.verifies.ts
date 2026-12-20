import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "sdk-worker-retirement",
  kind: "invariant",
  tests: {
    report: {
      title: "a retirement report that throws or rejects neither stops the unloads nor fails",
      invariant: "worker-retirement-report-isolated",
    },
    sweep: {
      title: "a refused idle sweep registration neither fails the release nor stops a later sweep",
      invariant: "worker-idle-sweep-registration-guarded",
    },
    identity: {
      title: "worker spans name a worker by app and digest, never its connection or revision",
      invariant: "worker-trace-identity-redacted",
    },
    command: {
      title: "a host command with a field its operation does not declare is refused",
      invariant: "workerd-host-command-strict",
    },
  },
} as const satisfies TestFile;
