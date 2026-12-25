import type { Feature } from "../../contracts/feature.ts";
import { reach } from "../../implementation/build.ts";

export const feature: Feature = {
  id: "automation.event-streams",
  title: "App event streams",
  summary:
    "An MCP 2026-07-28 client follows app events over an open connection to a Local or self-host server with events/stream, without a callback URL. Cloud delivers the same events by webhook only.",
  reaches: [
    reach("mcp", [
      "Read the server's capabilities with server/discover",
      "List the events with events/list",
      "Open events/stream with an event's name, and keep the last cursor to reconnect with",
    ]),
  ],
  behaviors: [
    {
      id: "discover",
      outcome: "works",
      observed:
        "A client learns that the server streams events, and which of them, whatever tools its connection shows; an older session is not told of streams it cannot open.",
      proof:
        "server/discover offers the events extension in every tool mode, events/list names push for events whose data is an object, and a 2025-11-25 initialize offers no extension.",
      surfaces: ["mcp"],
    },
    {
      id: "live",
      outcome: "works",
      observed:
        "An open stream delivers each matching app event as it is emitted, and shows it is alive while nothing happens.",
      proof:
        "The stream confirms itself, sends the event with its data and a cursor, leaves out events its filters exclude, and sends a heartbeat after each quiet interval.",
      surfaces: ["mcp"],
    },
    {
      id: "resume",
      outcome: "works",
      observed:
        "A client that reconnects with its last cursor gets the events it missed, and is told when some were too old to replay.",
      proof:
        "The events emitted while it was away arrive once and in order; past the age limit the stream starts with truncated set.",
      surfaces: ["mcp"],
    },
    {
      id: "gap",
      outcome: "works",
      observed:
        "A stream that had to skip events, or could not read them for a moment, says so and stays open.",
      proof:
        "A skipped stretch arrives as a new active notice with truncated set, a failed read as one error notice, and the next event follows on the same stream.",
      surfaces: ["mcp"],
    },
    {
      id: "access-revoked",
      outcome: "fails",
      observed: "Revoking a connection ends its open streams, even when no event arrives.",
      proof:
        "The idle stream sends a terminated notice with error code -32024 and its final result.",
      surfaces: ["mcp"],
    },
    {
      id: "event-removed",
      outcome: "fails",
      observed:
        "Deploying an app without an event, or without a filter a stream uses, ends that stream and says why.",
      proof:
        "The stream sends a terminated notice, with error code -32023 for a removed event and -32026 for a removed filter, and its final result.",
      surfaces: ["mcp"],
    },
    {
      id: "refused",
      outcome: "refuses",
      observed:
        "A stream that cannot be opened is refused at once with a reason the client can act on.",
      proof:
        "Unknown events, forbidden events, events delivered only by webhook, invalid arguments and mismatched headers each answer with their own error code, and no stream opens.",
      surfaces: ["mcp"],
    },
    {
      id: "limit",
      outcome: "refuses",
      observed: "One connection may hold 32 streams; closing one makes room for another.",
      proof:
        "The 33rd stream is refused with error code -32025, and opens after another disconnects.",
      surfaces: ["mcp"],
    },
    {
      id: "webhook-only-server",
      outcome: "refuses",
      observed: "A server that does not stream events, such as Cloud, offers webhooks alone.",
      proof:
        "server/discover offers no events extension, events/list names only webhook, and events/stream answers error code -32026.",
      surfaces: ["mcp"],
    },
  ],
};
