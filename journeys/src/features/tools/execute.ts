import type { Feature } from "../../contracts/feature.ts";
import { cli, reach, tool } from "../../implementation/build.ts";

export const feature: Feature = {
  id: "tools.execute",
  title: "Run a program over your apps",
  summary:
    "Run a JavaScript program in which app tools are async functions, so that one result can feed the next call and only what is needed comes back.",
  reaches: [
    reach("mcp", ["Use the execute tool with a program"], [tool("execute")]),
    reach("cli", ["Run executor execute with the program"], [cli("executor execute")]),
  ],
  behaviors: [
    {
      id: "verified-discovery",
      outcome: "works",
      observed:
        "A program discovers tools under the connection revision it starts with and checks current access when calling them.",
      proof: "A program that pauses after discovery cannot resume after the connection changes.",
      surfaces: ["mcp"],
    },
    {
      id: "write-failure",
      outcome: "fails",
      observed:
        "If an app reports a missing tool after a possible write, execute and call preserve the failure and warn against repeating the change.",
      proof:
        "The response identifies the failed call and includes the non-retryable write warning. A discovery miss returned as UnknownTool has no failed call.",
      surfaces: ["mcp"],
    },
    {
      id: "streaming-heartbeat",
      outcome: "works",
      observed:
        "When an MCP client accepts event streams, a call or execute request opens an event stream immediately and sends keep-alive comments while running before delivering the final JSON-RPC response.",
      proof:
        "Held call and execute requests return text/event-stream headers before the tool resolves, emit : keep-alive comments on 5-second clock intervals, interrupt the running call on client disconnect, and deliver the final JSON-RPC result on completion while keeping non-execution and rejected requests as JSON.",
      surfaces: ["mcp"],
    },
    {
      id: "unverified-start",
      outcome: "refuses",
      observed: "When Executor cannot verify access, execute and call refuse to start.",
      proof: "No program starts and the app receives no discovery or tool requests.",
      surfaces: ["mcp"],
    },
    {
      id: "chained-calls",
      outcome: "works",
      observed:
        "A program that calls several tools, passing one result into the next, returns the program's return value.",
      proof: "The returned value reflects every call, and each call appears in the activity log.",
    },
    {
      id: "role-change-write",
      outcome: "works",
      observed:
        "An existing personal access token session applies the current organization role without repeating a permitted write.",
      proof:
        "After a role change, the first permitted mutation through the same MCP session records one receipt.",
      surfaces: ["mcp"],
    },
    {
      id: "pauses-for-approval",
      outcome: "works",
      observed:
        "When a call in the program needs approval or input, execute returns approval-required or input-required.",
      proof: "After resume, the same program continues from that call instead of starting again.",
    },
    {
      id: "program-error",
      outcome: "fails",
      observed:
        "A program that throws returns the error; calls that already completed are not rolled back.",
      proof:
        "The completed calls' effects remain at the service. When an error includes a location, its line and column point into the submitted program.",
    },
    {
      id: "unknown-tool-closest",
      outcome: "refuses",
      observed:
        "A program that calls a tool an app does not have fails as UnknownTool, naming the app's closest tools and the search call that lists the app's tools a page at a time. An app with more than 500 tools, or a name longer than 256 characters, gets the search call and no closest tools.",
      proof:
        "No tool is called, each tool named can be called as written, and following the search named to its last page lists every tool of the app.",
      surfaces: ["mcp"],
    },
    {
      id: "unknown-app-closest",
      outcome: "refuses",
      observed:
        "A program that reaches an app that does not exist fails as UnknownTool, naming the apps whose names are close to it and how to list the apps it can call.",
      proof:
        "No tool is called, each app named is one the program can reach, and an app name unlike any other, a name with no letters or digits, or a caller with more than 500 apps names none.",
      surfaces: ["mcp"],
    },
    {
      id: "limits",
      outcome: "refuses",
      observed:
        "A program that runs too long or makes too many tool calls is stopped with a message saying which limit it hit.",
      proof: "No further tool calls from that program are recorded.",
    },
  ],
};
