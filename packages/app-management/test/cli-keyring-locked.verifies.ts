import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "app-management-cli-keyring-locked",
  kind: "surface",
  surfaces: ["cli"],
  tests: {
    "keyring-deadline-stops-whoami": {
      title:
        "on Linux, whoami waits 10 seconds on a keyring that does not answer, then stops with the unlock guidance rather than NotSignedIn, and works again once the keyring answers",
      verifies: ["sign-in.cli-sign-in/keyring-locked", "cli executor whoami"],
    },
    "stuck-keyring-call-does-not-hold-exit": {
      title:
        "on Linux, a keyring call still running when whoami gives up does not keep the CLI from exiting with its code, and Node's own exit never runs with it",
      verifies: ["sign-in.cli-sign-in/keyring-locked", "cli executor whoami"],
    },
    "relay-answers-keyring-locked": {
      title:
        "on Linux, executor mcp answers a request whose keyring read is overdue with the unlock guidance, answers the next request the same way without another keyring call, and reaches the host once the keyring answers",
      verifies: ["sign-in.cli-sign-in/keyring-locked", "cli executor mcp"],
    },
  },
} as const satisfies TestFile;
