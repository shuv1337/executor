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
      id: "host-unreachable",
      outcome: "fails",
      observed:
        "When the host cannot be reached, the command fails with a message instead of serving no tools.",
      proof: "The client reports the server failed to start.",
    },
  ],
};
