import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "app-management-cli-host-failure",
  kind: "surface",
  surfaces: ["cli"],
  tests: {
    "apps-call-credential-rejected": {
      title:
        "a saved sign-in can list apps and reach MCP while a direct REST tool call returns 401 without a retry or an excerpt",
      verifies: [
        "tools.find-and-call/call-host-error-detail",
        "cli executor apps call",
        "cli executor apps list",
        "cli executor whoami",
      ],
    },
    "apps-call-sign-in-boundaries": {
      title:
        "a missing sign-in, a failed app lookup and a forbidden call keep their own diagnostics",
      verifies: ["tools.find-and-call/call-host-error-detail", "cli executor apps call"],
    },
    "apps-call-version-changed": {
      title: "executor apps call makes one request and reports the HTTP 409 conflict and recovery",
      verifies: ["tools.find-and-call/call-version-changed", "cli executor apps call"],
    },
    "apps-call-states-json-rpc-error": {
      title:
        "executor apps call answered HTTP 502 with a JSON-RPC error reports the status and the error's cleaned message, on stderr and as JSON",
      verifies: ["tools.find-and-call/call-host-error-detail", "cli executor apps call"],
    },
    "apps-call-quotes-bounded-text": {
      title:
        "executor apps call answered HTTP 502 with plain text quotes a bounded excerpt without terminal escapes, control characters or the CLI's credential",
      verifies: ["tools.find-and-call/call-host-error-detail", "cli executor apps call"],
    },
    "apps-call-cleans-tagged-error": {
      title:
        "executor apps call answered HTTP 502 with an Executor error cleans its message and replaces the CLI's credential even when a control character splits it",
      verifies: ["tools.find-and-call/call-host-error-detail", "cli executor apps call"],
    },
    "apps-call-redacts-at-the-limit": {
      title:
        "a credential that straddles the excerpt's length limit is replaced before the excerpt is cut, so no part of it shows",
      verifies: ["tools.find-and-call/call-host-error-detail", "cli executor apps call"],
    },
    "apps-call-redacts-sent-keys-and-cookies": {
      title:
        "a short CLI key, cookies, OAuth tokens, client secrets and other credentials in the host's answer are replaced, whatever their line or field",
      verifies: ["tools.find-and-call/call-host-error-detail", "cli executor apps call"],
    },
    "apps-call-fails-closed-on-recoverable-credential": {
      title:
        "when a sent credential can still be read in the host's answer after whitespace, control characters, percent-encoding or HTML character references are undone, nothing of the answer is shown",
      verifies: ["tools.find-and-call/call-host-error-detail", "cli executor apps call"],
    },
    "apps-call-fails-closed-on-encoded-separators": {
      title:
        "a sent key split by a UTF-8 percent-encoded or named-character-reference separator still fails the excerpt closed",
      verifies: ["tools.find-and-call/call-host-error-detail", "cli executor apps call"],
    },
    "calls-withhold-ambiguous-encodings": {
      title:
        "both call commands keep the HTTP status but withhold ambiguous encodings and Base64 echoes of the sent key, while ordinary HTML titles remain useful",
      verifies: [
        "tools.find-and-call/call-host-error-detail",
        "cli executor apps call",
        "cli executor call",
      ],
    },
    "apps-call-classifies-json-before-masking": {
      title:
        "a JSON answer is classified before the CLI's key is masked, so an unrecognised JSON value shows nothing even when masking would break its syntax",
      verifies: ["tools.find-and-call/call-host-error-detail", "cli executor apps call"],
    },
    "apps-call-redacts-header-lines-and-quoted-fields": {
      title:
        "a credential header line is replaced to its end even after an earlier replacement, and a quoted password is replaced through its closing quote",
      verifies: ["tools.find-and-call/call-host-error-detail", "cli executor apps call"],
    },
    "call-states-problem-details": {
      title:
        "executor call whose MCP request is answered HTTP 502 with problem details reports the status with their title and detail, and an answer without a body keeps its status",
      verifies: ["tools.find-and-call/call-host-error-detail", "cli executor call"],
    },
    "call-discards-oversized-chunked-answer": {
      title:
        "a chunked host error at 64 KiB can be quoted, but even one extra byte leaves only the status",
      verifies: [
        "tools.find-and-call/call-host-error-detail",
        "cli executor call",
        "cli executor apps call",
      ],
    },
    "mcp-states-host-error-detail": {
      title:
        "the stdio MCP client sees the HTTP status and a cleaned host excerpt, or just the status if the credential can still be recovered",
      verifies: ["connections.stdio/host-error-detail", "cli executor mcp"],
    },
    "access-token-refusal-redacts": {
      title:
        "a host refusal that quotes the CLI's access token in its message and recovery shows McpForbidden with the token replaced, for describe, call, execute and resume",
      verifies: [
        "tools.find-and-call/access-token-organization-required",
        "cli executor describe",
        "cli executor call",
        "cli executor execute",
        "cli executor resume",
      ],
    },
    "local-server-refuses-organization": {
      title:
        "with no host named, describe, call, execute and resume refuse --organization before reaching the local server",
      verifies: [
        "tools.find-and-call/access-token-organization-required",
        "cli executor describe",
        "cli executor call",
        "cli executor execute",
        "cli executor resume",
      ],
    },
    "mcp-withholds-excerpts-after-rotation": {
      title:
        "a running stdio relay shows only the status after rotating to a different sign-in token",
      verifies: ["connections.stdio/host-error-detail", "cli executor mcp"],
    },
    "mcp-withholds-excerpts-after-startup-rotation": {
      title:
        "a relay that rotates between the identity probe and initialization withholds upstream excerpts that could quote the earlier token",
      verifies: ["connections.stdio/host-error-detail", "cli executor mcp"],
    },
    "apps-call-preserves-tool-call-failed-details": {
      title:
        "executor apps call and executor call preserve structured ToolCallFailed error bodies (code, status, message, recovery, and structured details) while redacting and failing closed on echoed credentials",
      verifies: [
        "tools.find-and-call/call-host-error-detail",
        "cli executor apps call",
        "cli executor call",
      ],
    },
    "call-states-delivery": {
      title:
        "executor apps call and executor call print the delivery state a failed tool call's host error states, in JSON and on stderr, and print none for an error the app answered with or a value they do not know",
      verifies: [
        "tools.find-and-call/call-delivery-state",
        "cli executor apps call",
        "cli executor call",
      ],
    },
    "not-signed-in-preserves-explicit-host": {
      title:
        "CLI NotSignedIn recovery instructions preserve a validated --host while rejecting invalid hosts without echoing secrets or raw input",
      verifies: [
        "sign-in.cli-sign-in/apps-without-sign-in",
        "cli executor apps list",
        "cli executor apps call",
        "cli executor call",
      ],
    },
  },
} as const satisfies TestFile;
