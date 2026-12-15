import type { Feature } from "../../contracts/feature.ts";
import { cli, reach } from "../../implementation/build.ts";

export const feature: Feature = {
  id: "connections.stdio",
  title: "Executor over stdio",
  summary:
    "Serve Executor's MCP endpoint over standard input and output, with the CLI's sign-in, for clients that start a command.",
  reaches: [
    reach(
      "cli",
      [
        "Add executor mcp as the command of an MCP client, such as claude mcp add executor -- executor mcp",
      ],
      [cli("executor mcp")],
    ),
  ],
  behaviors: [
    {
      id: "serve-host",
      outcome: "works",
      observed: "executor mcp serves the MCP tools of the host the CLI uses, signed in as the CLI.",
      proof: "The client lists skills, search, describe, call, execute and resume.",
    },
    {
      id: "local-by-default",
      outcome: "works",
      observed:
        "Without a hosted sign-in, executor mcp serves the local Executor, starting it if needed.",
      proof: "The client finds the local apps' tools.",
    },
    {
      id: "host-error-detail",
      outcome: "fails",
      observed:
        "When the host answers a request with an unexpected HTTP error, the MCP client sees the status and a short, cleaned excerpt when it can be shown safely.",
      proof:
        "The client sees the host's message with credentials redacted, or only the HTTP status if a sent credential can still be recovered or the encoding is ambiguous.",
    },
    {
      id: "stale-sign-in-on-startup",
      outcome: "refuses",
      observed:
        "A missing, expired or rejected sign-in stops executor mcp before the stdio handshake, with host-specific recovery on stderr and nothing on stdout. An unavailable or inconclusive identity check lets the client connect normally.",
      proof:
        "The command exits 1 for rejected credentials with no stdout, distinguishes a locked keyring, and still initializes against hosts whose identity check is unavailable or inconclusive.",
    },
    {
      id: "sign-in-lapsed-mid-session",
      outcome: "fails",
      observed:
        "A running MCP relay reports lapsed sign-in on the failed request, on stderr, and to the initialized client. It reports recovery when the host accepts a request started after the lapse.",
      proof:
        "Requests fail with host-specific sign-in guidance, the client and stderr receive one alert until recovery, and non-authentication errors do not raise a lapse alert.",
    },
    {
      id: "host-unreachable",
      outcome: "fails",
      observed:
        "When the host cannot be reached, the command fails with a message instead of serving no tools.",
      proof: "The client reports the server failed to start.",
    },
  ],
};
