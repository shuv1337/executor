import type { Feature } from "../../contracts/feature.ts";
import { cli, hostedApi, http, orgApi, reach, tool } from "../../implementation/build.ts";

export const feature: Feature = {
  id: "tools.find-and-call",
  title: "Find and call tools",
  summary:
    "An agent, or a person in a terminal, finds app tools by words, reads their exact signatures, and calls them. A connection without a listing revision searches live. Cold calls use the member's current tool metadata, including person-only approval. When an app calls Executor on a member's behalf, the nested call uses the member's calling connection.",
  reaches: [
    reach("cli", ["Run executor apps call"], [cli("executor apps call")]),
    reach(
      "mcp",
      ["Use the search tool", "Use describe on the paths found", "Use call with a path and input"],
      [tool("search"), tool("describe"), tool("call")],
    ),
    reach(
      "cli",
      ["Run executor search, executor describe, then executor call"],
      [cli("executor search"), cli("executor describe"), cli("executor call")],
    ),
    reach(
      "local-api",
      ["Call the local HTTP API with the server's API key"],
      [
        http("GET", "/v1/tools/index"),
        http("GET", "/v1/tools/get"),
        http("POST", "/v1/tools/call"),
      ],
    ),
    ...hostedApi(
      ["Call the organization's HTTP API with a token"],
      [orgApi("POST", "/apps/:app/tools/call")],
    ),
  ],
  behaviors: [
    {
      id: "stateless-tool-name",
      outcome: "works",
      observed:
        "An MCP 2026-07-28 client can call an app router or direct tool using its public name in the request and Mcp-Name header.",
      proof:
        "Plain and encoded names reach the requested operation once, with or without a mirrored operation header.",
      surfaces: ["mcp"],
    },
    {
      id: "stateless-tool-name-invalid",
      outcome: "refuses",
      observed:
        "Executor rejects a missing, malformed or mismatched Mcp-Name header on a stateless app tool call.",
      proof: "The client receives HTTP 400 with error code -32020 and the app receives no calls.",
      surfaces: ["mcp"],
    },
    {
      id: "router-inventory",
      outcome: "works",
      observed:
        "An MCP agent gets its app routers, linked account labels and live operation hints from one verified inventory per listing.",
      proof:
        "The same apps and operations appear in order with one inventory read, and a later listing reflects changed accounts.",
      surfaces: ["mcp"],
    },
    {
      id: "router-listing-pages",
      outcome: "works",
      observed:
        "An MCP agent that calls an app router without an operation gets up to 100 of the app's tools per page, and passing the returned next back to the same router reads the rest. An offset or limit that is not a whole number in range is refused.",
      proof:
        "Paging a router with and without a limit reaches every tool of the app exactly once, every next is the router's own input, and out-of-range or null offsets and limits are refused.",
      surfaces: ["mcp"],
    },
    {
      id: "namespace-search-lists",
      outcome: "works",
      observed:
        "Search with a namespace and no query lists that app's tools, through the search tool and through tools.search and search() inside execute, and next stays in the namespace. An app named tools is its own namespace.",
      proof:
        "Following next reaches every tool of the app exactly once and none of another app, and an app named tools lists only its own tools through its router and search.",
      surfaces: ["mcp"],
    },
    {
      id: "search-unknown-app-closest",
      outcome: "refuses",
      observed:
        "Search with a namespace that names no app returns no tools and a notice naming the apps whose names are close to it, through the search tool and through tools.search inside execute. A namespace that cannot be an app name, such as one with a capital letter or an underscore, gets the notice when an app name is close to it.",
      proof:
        "The notice names the app one typing mistake away, Gmail and git_hub name gmail and git-hub, and a namespace unlike any app name names none.",
      surfaces: ["mcp"],
    },
    {
      id: "router-listing-no-wait",
      outcome: "works",
      observed:
        "An MCP agent's app routers never wait for Executor to evaluate an app. A router whose app has no saved operations yet, or whose last evaluation was partial, lists its accounts and says its operations are listed on demand until a background evaluation saves them. Direct (all-tools) listings and search still wait.",
      proof:
        "A listing returns while app evaluations are held, starts at most two of them, and a later listing shows the apps they filled. Partial or failing apps are left for 10 minutes so healthy apps fill first, concurrent listings never evaluate one app twice, a deploy hides earlier operations, and aged operations are still shown while at most two renew.",
      surfaces: ["mcp"],
    },
    {
      id: "router-access-changed",
      outcome: "refuses",
      observed:
        "Executor withholds app routers and their index when access changes or cannot be verified during a listing.",
      proof:
        "The generic tools contain no previous app names, account labels or operation hints after a grant narrows, a connection changes or verification fails.",
      surfaces: ["mcp"],
    },
    {
      id: "router-tool-visible-dispatch",
      outcome: "works",
      observed:
        "An MCP agent can call a visible connected app's router tool with an operation, and the operation runs through the same call pipeline as the generic call tool.",
      proof:
        "Calling an authorized app router operation returns its tool result and records the app call.",
      surfaces: ["mcp"],
    },
    {
      id: "router-tool-out-of-scope",
      outcome: "refuses",
      observed:
        "An MCP app router tool is refused as not found when its name resolves to no app currently visible and authorized to the caller, such as after the app is revoked or unmapped, for an out-of-scope app, or for an unknown name. A name that another visible authorized app legitimately owns still reaches that app.",
      proof:
        "Calling a revoked app's router, a foreign app router, or an unknown router name returns Tool not found and runs no tool.",
      surfaces: ["mcp"],
    },
    {
      id: "router-live-without-revision",
      outcome: "works",
      observed:
        "An MCP agent whose access has no listing revision still gets app routers, account labels and operation hints, read live from its current access.",
      proof:
        "The listing matches one built without a discovery snapshot. The snapshot is never read and no final access check runs.",
      surfaces: ["mcp"],
    },
    {
      id: "local-router-grant-edit",
      outcome: "refuses",
      observed:
        "When a Local OAuth grant is edited while an MCP router listing is built, Local withholds the app routers, account labels and index. A grant that stays the same keeps its account labels.",
      proof:
        "A tools/list held after its router inventory read while its grant is narrowed returns only the generic tools, and a later listing for an unchanged grant lists the app with its account label.",
      surfaces: ["mcp"],
    },
    {
      id: "worker-restart",
      outcome: "works",
      observed: "After a self-host restart, app calls work with fresh internal credentials.",
      proof:
        "A call succeeds after restart, and the worker refuses the previous host's credential.",
      surfaces: ["self-host-api"],
    },
    {
      id: "local-stdio",
      outcome: "works",
      observed: "A local app can list and call the tools of a command it starts over MCP stdio.",
      proof:
        "The app lists a prefixed tool and returns the child process's answer to a call, while a host without process access refuses to start it.",
      surfaces: ["mcp"],
    },
    {
      id: "search-by-words",
      outcome: "works",
      observed:
        "search returns matching tools with exact paths, one-line descriptions and input types, listing each app and its linked accounts once. Router namespaces include the title and first line of the description when provided.",
      proof: "A tool listed on an app's Tools tab is found by a word from its description.",
      surfaces: ["mcp", "cli"],
    },
    {
      id: "search-pages",
      outcome: "works",
      observed:
        "When there are more matches than fit, search returns a next value that reads the following page.",
      proof: "The last page returns no next value, and no tool repeats across pages.",
      surfaces: ["mcp", "cli"],
    },
    {
      id: "describe",
      outcome: "works",
      observed:
        "describe returns the whole description and TypeScript signature of tools at exact paths. It shows the type encoded by JSON string inputs and the same router summaries as search.",
      proof:
        "The signature matches the Tools tab and preserves nested choices. Optional and defaulted strings can be omitted and accept a string when supplied.",
      surfaces: ["mcp", "cli"],
    },
    {
      id: "app-tool-inputs",
      outcome: "works",
      observed:
        "When a connection gives each app its own tool, that tool names its operations' fields. For an app that takes an account on each call, it says where the account goes and lists the linked accounts.",
      proof: "A call built only from the listed tool runs without a refused attempt first.",
      surfaces: ["mcp"],
    },
    {
      id: "describe-unknown-path",
      outcome: "refuses",
      observed: "describe lists unknown paths as missing, with the closest paths.",
      proof: "No signature is returned for a missing path.",
      surfaces: ["mcp", "cli"],
    },
    {
      id: "call",
      outcome: "works",
      observed:
        "call runs one tool, or several independent ones concurrently, returning each result in order with ok and its value or error.",
      proof: "The calls appear in the activity log with the same results.",
      surfaces: ["mcp", "cli"],
    },
    {
      id: "local-connection-listing",
      outcome: "works",
      observed:
        "Local MCP lists, searches and approves tools as the signed-in connection. A program waiting for approval stops if the connection changes.",
      proof:
        "Only a matching OAuth grant accepts the calling connection. Programs see the same listing as the request and a typo on an Apps v1 tool creates no call record. A program parked before a connection edit cannot resume under the new access.",
      surfaces: ["mcp"],
    },
    {
      id: "local-connection-revision-unavailable",
      outcome: "fails",
      observed:
        "Local MCP returns HTTP 503 when a scoped grant lacks its connection revision or the revision cannot be computed.",
      proof:
        "Both failures stop the request before discovery and return HTTP 503 without a sign-in challenge.",
      surfaces: ["mcp"],
    },
    {
      id: "connection-cache-scope",
      outcome: "works",
      observed:
        "An app sees current access after a connection policy edit. A dashboard approval without a verified revision can reuse cached data only within that invocation.",
      proof:
        "Ordinary and SQL-backed tools reuse cached values and worker state for one revision, refresh both after an edit and keep approval writes out of later calls while retaining database rows.",
      surfaces: ["mcp", "self-host-api"],
    },
    {
      id: "resumed-workflow-pins",
      outcome: "works",
      observed:
        "A new-format app workflow started from a connection with pinned accounts keeps that account scope when it resumes or is run again.",
      proof:
        "After a durable sleep, the workflow can use its pinned external account and is refused another linked account of the same member.",
      surfaces: ["mcp"],
    },
    {
      id: "workflow-binding-lifecycle",
      outcome: "works",
      observed:
        "Cancelling a new-format app workflow ends its credential binding. An earlier attempt cannot end a rerun’s binding. Retention protects in-progress restarts and keeps cleaning other runs while one host deletion is pending.",
      proof:
        "A cancelled run cannot obtain credentials. Reruns and admitted restarts keep their bindings. A delayed deletion blocks only its own key while another workflow and a scheduled run are pruned. The app recognizes the refusal with the SDK’s WorkflowRunPruning class and restarts after cleanup.",
      surfaces: ["mcp"],
    },
    {
      id: "late-account-refusal",
      outcome: "works",
      observed:
        "An Apps v2 tool can use a replacement credential even if the service refused the previous credential just before the replacement.",
      proof:
        "After releasing the old refusal, the next tool call uses the replacement without asking the account owner to reconnect.",
      surfaces: ["mcp"],
    },
    {
      id: "call-host-error-detail",
      outcome: "fails",
      observed:
        "The CLI distinguishes a missing sign-in from HTTP 401 on a direct REST tool call made with a credential. For unrecognised host errors such as HTTP 502 it reports the status and a short, cleaned excerpt when safe.",
      proof:
        "A refused credential yields HTTP 401 and guidance on possible expiry or a grant mismatch without quoting the response or retrying. Other excerpts are bounded and free of terminal escapes and control characters. If a sent credential is still recoverable or the encoding is ambiguous, only the status is shown.",
      surfaces: ["cli"],
    },
    {
      id: "call-delivery-state",
      outcome: "fails",
      observed:
        "A failed tool call says in a delivery field whether the request was sent. not_sent means Executor knows nothing reached the tool: its app could not be listed, or a read stopped before the MCP server's session started. unknown_outcome means the request may have reached the service and no answer came back, or a failed write may already have changed data, so a write is checked before it is retried. A server error (HTTP 5xx) on the tool's own request is unknown_outcome too, because a gateway may have passed the request on. Any other failure the tool or service answered a read with carries no delivery.",
      proof:
        "An MCP server that refuses connections fails a listing and a read as not_sent and receives no tools/call. One that drops the connection after receiving tools/call fails the call as unknown_outcome. A write that reports the same refused session stays unknown_outcome, because only the app says how far it got. An HTTP 502 answer to tools/call fails a read and a write as unknown_outcome, and one to opening the session fails a read as not_sent. A write that fails with an error its API declared states unknown_outcome on MCP as in its JSON. The CLI prints the delivery the host stated and keeps it in its JSON.",
      surfaces: ["mcp", "cli"],
    },
    {
      id: "discovery-timeout-stage",
      outcome: "fails",
      observed:
        "When an app's tools are not listed within an execution's discovery wait, AppDiscoveryTimedOut names the listing that was being read (accounts, search or full), the stage it had reached (queued for a discovery slot, reading, waiting on another evaluation, evaluating the app, or writing the search index), whether a saved copy was found, and that no tool call was sent.",
      proof:
        "A full listing held in its read and a search listing held evaluating a cold app each time out with their own listing and stage, a cache miss where one was reported, and delivery not_sent.",
      surfaces: ["mcp"],
    },
    {
      id: "mcp-negotiation-budget",
      outcome: "fails",
      observed:
        "An app's mcpRouter can bound how long its MCP server has to start a session (connectTimeoutMs) and to list its tools (discoveryTimeoutMs) separately from how long a tool may run (timeoutMs). Both default to timeoutMs, so a longer listing budget alone does not lengthen the wait for a session.",
      proof:
        "A server that accepts the session's first request and never answers it fails the app's listing exactly at connectTimeoutMs, long before timeoutMs, as not_sent, and at timeoutMs when only discoveryTimeoutMs is longer.",
      surfaces: ["mcp"],
    },
    {
      id: "access-token-organization",
      outcome: "works",
      observed:
        "A person with a full-account access token names an organization with --organization, and executor whoami, search, describe, call, execute, resume, skills and mcp work in that organization.",
      proof:
        "whoami reports the organization named by ID or slug, search, describe and skills answer from it instead of refusing, executor mcp lists its tools, and an organization-pinned token still works without the flag.",
      surfaces: ["cli"],
    },
    {
      id: "call-rejected-input",
      outcome: "refuses",
      observed:
        "A call rejected by the tool’s input schema explains how to correct the input, including when the tool can write.",
      proof:
        "A rejected query and mutation both identify the missing field. A mutation with invalid output still warns against repeating the change.",
      surfaces: ["mcp"],
    },
    {
      id: "call-failed-read",
      outcome: "fails",
      observed:
        "When a query fails, the error gives the advice for a read. It does not say the call may have changed data, even when the call names only the app and tool.",
      proof: "A failed query is not told to avoid repeating it, while a failed mutation still is.",
      surfaces: ["local-api"],
    },
    {
      id: "call-service-refusal",
      outcome: "fails",
      observed:
        "When a service refuses a call with a 403, or another 4xx its OpenAPI document does not describe, the error quotes the message the service stated in its JSON body. This holds for imported OpenAPI tools and for apps that read the answer with decodeJson.",
      proof:
        "An undeclared 400 and a 403 show the service's own message, and nothing else from the body.",
      surfaces: ["mcp"],
    },
    {
      id: "call-result-undefined",
      outcome: "works",
      observed:
        "Tool results omit undefined properties and return null for undefined or missing array elements.",
      proof:
        "A mutation that returns an undefined property completes and records exactly one write.",
      surfaces: ["local-api"],
    },
    {
      id: "call-needs-approval",
      outcome: "works",
      observed: "A call that needs approval returns approval-required instead of running.",
      proof: "The service is unchanged until the approval is answered.",
      surfaces: ["mcp", "cli"],
    },
    {
      id: "unavailable-app",
      outcome: "fails",
      observed:
        "search reports apps that cannot list tools right now, such as one whose account needs reconnecting.",
      proof:
        "The app's tools are absent, and a failed OpenAPI download identifies the source origin and HTTP status when available.",
      surfaces: ["mcp"],
    },
    {
      id: "request-too-large",
      outcome: "refuses",
      observed:
        "A request larger than one MCP request may carry, such as a call with very large input, is refused with a message giving the limit, saying nothing was done and to send less in one call.",
      proof: "The refusal comes before any tool runs, and a call within the limit still answers.",
      surfaces: ["mcp"],
    },
    {
      id: "outbound-websocket",
      outcome: "works",
      observed: "A tool running on Cloud can exchange WebSocket messages with an upstream service.",
      proof:
        "The tool returns the service’s replies through a WebSocket constructor, a fetch upgrade, and an upgrade authenticated with a linked account.",
      surfaces: ["cloud-api"],
    },
    {
      id: "api-call",
      outcome: "works",
      observed: "Calling a tool through the API returns its result, or the approval it waits on.",
      proof: "The call is recorded like a call made over MCP.",
      surfaces: ["local-api", "cloud-api", "self-host-api"],
    },
    {
      id: "openapi-untagged-error",
      outcome: "fails",
      observed:
        "A call to an imported OpenAPI operation that answers with an error its document declares without a literal _tag fails with the generic failure, which names the operation, status, media type and length. When the app opts in to that exact status with untaggedErrors, a body that matches the declared schema instead returns the error's code, status and message, followed by the selected fields the schema declares.",
      proof:
        "The opted-in failure carries the message and selected declared fields and nothing else of the body, with the calling account's credentials replaced however short. Without the opt-in, with a body that does not match the schema declared for the response's own media type, or with another status, the failure carries none of the body's text.",
      surfaces: ["local-api"],
    },
    {
      id: "mcp-input-invalid-paths",
      outcome: "refuses",
      observed:
        "Calling an MCP tool with input that matches its advertised JSON Schema succeeds and forwards the arguments to the MCP server. Invalid input returns HTTP 422 InputInvalid naming failing field paths and expected shapes without echoing supplied values, including missing required fields, nested union items, contains and dependentRequired constraints, unevaluatedProperties, and draft-07 dependencies.",
      proof:
        "Valid advertised inputs reach the MCP server and return HTTP 200; invalid inputs fail with HTTP 422 InputInvalid naming each failing path (input.objective, input.formats[0], input.tags, input.formats, input.target, input) without contacting tools/call or echoing any supplied secret values.",
      surfaces: ["local-api"],
    },
    {
      id: "call-after-deploy",
      outcome: "works",
      observed: "The first tool call after an app deploy uses the new active build.",
      proof:
        "Two requests to the same gateway, with a deploy between them, each reach their active build once and succeed.",
      surfaces: ["self-host-api"],
    },
    {
      id: "call-version-changed",
      outcome: "refuses",
      observed:
        "If the active build changes after Executor checks a call, the caller gets a retryable ToolCallVersionChanged (HTTP 409). An approval resumed at that moment reports that its context changed. A write that already ran a step and asked a question is not offered that retry: when its next step is refused by a version change or a host reset, it fails as ToolCallFailed with delivery unknown_outcome.",
      proof:
        "Both wire versions refuse the stale build without resending. MCP and the CLI explain that a fresh call is safe, an explicit retry within the same MCP program uses the new build, and the approval cannot run against it. A resumed write whose step after its question is refused reports that it may have written, and is not sent as a first call again.",
      surfaces: ["self-host-api", "mcp", "cli"],
    },
    {
      id: "access-token-organization-required",
      outcome: "refuses",
      observed:
        "Without --organization, a full-account access token is refused with Executor's reason and a hint to pass --organization. An organization the account is not in, or --organization with the local server's API key, is refused too.",
      proof:
        "The command exits 1 with McpForbidden (HTTP 403), the host's message and recovery and the hint, and the token never appears in the output.",
      surfaces: ["cli"],
    },
  ],
};
