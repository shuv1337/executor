import type { Feature } from "../../contracts/feature.ts";
import { cli, hosted, http, orgApi, reach, route, tool } from "../../implementation/build.ts";

export const feature: Feature = {
  id: "approvals.agent-approvals",
  title: "Review request",
  summary:
    "Approve or decline a tool call an agent wants to make, in the browser, in the MCP client, or through the agent, and let the agent continue.",
  reaches: [
    reach(
      "local-web",
      ["Open the approval link the agent shows", "Review request"],
      [
        route("/mcp/approve/$requestId"),
        http("GET", "/dashboard/api/mcp/approvals/:requestId"),
        http("POST", "/dashboard/api/mcp/approvals/:requestId"),
        http("GET", "/dashboard/api/remembered-approvals"),
        http("DELETE", "/dashboard/api/remembered-approvals/:grantId"),
        http("DELETE", "/dashboard/api/remembered-approvals"),
      ],
    ),
    ...hosted(
      ["Open the approval link the agent shows", "Review request"],
      [
        route("/mcp/approve/$requestId"),
        http("GET", "/api/mcp/approvals/:requestId"),
        http("POST", "/api/mcp/approvals/:requestId"),
        orgApi("GET", "/remembered-approvals"),
        orgApi("DELETE", "/remembered-approvals/:grantId"),
        orgApi("DELETE", "/remembered-approvals"),
      ],
    ),
    reach(
      "mcp",
      ["A call or execute returns approval-required", "Use resume with the requestId"],
      [tool("call"), tool("execute"), tool("resume")],
    ),
    reach(
      "cli",
      ["A command prints approval-required", "Run executor resume with the requestId and --action"],
      [cli("executor resume")],
    ),
    reach(
      "local-api",
      ["Call the local HTTP API with the server's API key"],
      [http("POST", "/v1/tools/resume"), http("POST", "/v1/tools/approvals/prune")],
    ),
  ],
  behaviors: [
    {
      id: "approve-in-browser",
      outcome: "works",
      observed:
        "On the approval page, Just this once approves the call, and the agent's resume continues it.",
      proof: "The tool call completes and appears in the activity log as approved.",
      surfaces: ["local-web", "cloud-web", "self-host-web", "mcp", "cli"],
    },
    {
      id: "remember-approval",
      outcome: "works",
      observed:
        "Checking the 30-minute remember option on a browser MCP approval approves the call and allows matching calls on the same tool, connection, and account for 30 minutes until revoked.",
      proof:
        "Matching calls run without asking for 30 minutes, expire at 30 minutes, fail closed when tool, app, deployment, connection, grant, user, or account changes, and stop immediately after revocation.",
      surfaces: ["local-web", "cloud-web", "self-host-web", "mcp", "cli"],
    },
    {
      id: "decline",
      outcome: "works",
      observed: "Decline refuses the call, and the agent is told it was declined.",
      proof: "The service is unchanged and the call is recorded as denied.",
      surfaces: ["local-web", "cloud-web", "self-host-web", "mcp", "cli"],
    },
    {
      id: "answer-through-agent",
      outcome: "works",
      observed:
        "With approvals through the agent, resume with accept or decline answers the request.",
      proof: "The paused call or program continues, or stops, accordingly.",
      surfaces: ["mcp", "cli"],
    },
    {
      id: "client-confirms",
      outcome: "works",
      observed:
        "With approvals in the client, the MCP client's own prompt confirms each call and no Executor approval is asked.",
      proof: "The call completes after the client's confirmation without a resume.",
      surfaces: ["mcp"],
    },
    {
      id: "client-approvals-keep-events",
      outcome: "works",
      observed:
        "With approvals in the client, the client can still list the events its apps emit, subscribe to them and unsubscribe.",
      proof: "Each request is answered instead of refusing the protocol version.",
      surfaces: ["mcp"],
    },
    {
      id: "resume-unavailable",
      outcome: "refuses",
      observed:
        "resume on a request that was answered, expired, ended or not found says why and lists only open requests the caller can still see.",
      proof: "No tool call is repeated.",
      surfaces: ["mcp", "cli"],
    },
    {
      id: "pending-access",
      outcome: "refuses",
      observed:
        "An unavailable resume lists only the caller's pending requests under the same verified access.",
      proof:
        "After a connection edit only new requests appear, and if access cannot be verified the list is empty.",
      surfaces: ["mcp"],
    },
    {
      id: "browser-access-changed",
      outcome: "refuses",
      observed:
        "A browser resume stops the program if its connection changed or access cannot be verified while waiting.",
      proof: "The agent receives an ended result without an approval link or pending requests.",
      surfaces: ["mcp"],
    },
    {
      id: "question-authorization",
      outcome: "fails",
      observed:
        "When an agent answers a new-format app's question, a temporary tool lookup failure is reported as unavailable and a tool the connection cannot use is reported as forbidden.",
      proof: "Resuming a paused call reports the matching reason and the answer is not delivered.",
      surfaces: ["mcp"],
    },
    {
      id: "question-cancelled",
      outcome: "works",
      observed:
        "When cancelling a new-format app's question stops the handler, Executor completes the request and reports the call as failed with the cancellation message.",
      proof:
        "Resuming with cancel returns a ToolFailure without running the decline branch. If the handler continues after a cancelled question and then interrupts independently, the app returns JSON-RPC -32603 even on the same fiber.",
      surfaces: ["mcp"],
    },
    {
      id: "cannot-open",
      outcome: "refuses",
      observed:
        "An approval link for someone else's request, or one that no longer exists, says it cannot open this request.",
      proof: "No decision is recorded.",
      surfaces: ["local-web", "cloud-web", "self-host-web"],
    },
    {
      id: "api-resume",
      outcome: "works",
      observed:
        "After an approval is answered, resuming the call through the API returns its result.",
      proof: "A declined call resumes with a refusal instead of a result.",
      surfaces: ["local-api"],
    },
  ],
};
