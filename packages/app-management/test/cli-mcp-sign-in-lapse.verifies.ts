import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "app-management-cli-mcp-sign-in-lapse",
  kind: "surface",
  surfaces: ["cli"],
  tests: {
    "startup-refuses-stale-sign-in": {
      title:
        "executor mcp rejects a stale CLI sign-in or pasted access token before the stdio handshake and gives recovery on stderr without echoing the credential",
      verifies: ["connections.stdio/stale-sign-in-on-startup"],
    },
    "startup-refuses-missing-sign-in-without-stdout": {
      title:
        "executor mcp exits with host-specific guidance and empty stdout when no session is saved or its refresh is refused",
      verifies: ["connections.stdio/stale-sign-in-on-startup"],
    },
    "startup-ignores-transient-and-unavailable-whoami": {
      title:
        "executor mcp initializes when whoami is unavailable, forbidden, unreadable, temporarily failing or slow",
      verifies: ["connections.stdio/stale-sign-in-on-startup", "connections.stdio/serve-host"],
    },
    "startup-keyring-locked-stays-stderr-only": {
      title:
        "on Linux a locked keyring stops executor mcp with unlock guidance on stderr and nothing on stdout",
      verifies: [
        "connections.stdio/stale-sign-in-on-startup",
        "sign-in.cli-sign-in/keyring-locked",
      ],
    },
    "mid-session-lapse-alerts-once-and-recovers": {
      title:
        "an initialized relay returns host-specific errors and emits one alert for a rejected or deleted sign-in, then reports recovery",
      verifies: ["connections.stdio/sign-in-lapsed-mid-session"],
    },
    "pre-lapse-response-does-not-restore-sign-in": {
      title:
        "a successful response to a request sent before a lapse does not report recovery or reset the alert",
      verifies: ["connections.stdio/sign-in-lapsed-mid-session"],
    },
    "mid-session-non-auth-errors-do-not-alert-lapse": {
      title: "HTTP 403 and 502 do not report a lapsed sign-in to the client or stderr",
      verifies: [
        "connections.stdio/sign-in-lapsed-mid-session",
        "connections.stdio/host-error-detail",
      ],
    },
  },
} as const satisfies TestFile;
