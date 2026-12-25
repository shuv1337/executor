import type { TestFile } from "@executor-js/test-policy";

export default {
  id: "mcp-event-stream",
  kind: "surface",
  surfaces: ["mcp"],
  tests: {
    discover: {
      title:
        "server/discover offers the events extension in every tool mode, events/list names push only for the events a stream can carry, and a 2025-11-25 session is told of neither",
      verifies: ["automation.event-streams/discover"],
    },
    live: {
      title:
        "a Local stream delivers matching events as they are emitted, leaves out filtered ones, and sends a heartbeat after each quiet interval",
      verifies: ["automation.event-streams/live"],
    },
    resume: {
      title:
        "a stream opened with an earlier cursor replays what was emitted since, and says when its age limit left some out",
      verifies: ["automation.event-streams/resume"],
    },
    gap: {
      title:
        "a gap in a live stream arrives as a fresh active notice, and a failed read as one error notice, without ending it",
      verifies: ["automation.event-streams/gap"],
    },
    "access-revoked": {
      title: "revoking a connection ends its idle stream with -32024 and a final result",
      verifies: ["automation.event-streams/access-revoked"],
    },
    "event-removed": {
      title:
        "a deployment that drops a filter or the event ends the streams that used it with -32026 or -32023",
      verifies: ["automation.event-streams/event-removed"],
    },
    refused: {
      title:
        "events/stream answers unknown, forbidden and webhook-only events, invalid arguments and mismatched headers with their own codes and opens nothing",
      verifies: ["automation.event-streams/refused"],
    },
    limit: {
      title: "a connection's 33rd stream is refused with -32025 until one of the others closes",
      verifies: ["automation.event-streams/limit"],
    },
    "webhook-only-server": {
      title:
        "without event streams the server offers no extension, lists webhook alone and refuses events/stream with -32026",
      verifies: ["automation.event-streams/webhook-only-server"],
    },
  },
} as const satisfies TestFile;
