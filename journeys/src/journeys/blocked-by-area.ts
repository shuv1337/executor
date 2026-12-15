import type { BehaviorId, Blocked, JourneySurface } from "../contracts/journey.ts";

const expiry =
  "a connection link expires on the Local process's wall clock, which no journey controls; needs a clock seam for the Local process, or a lab option to start Local with a short link lifetime";
const unremembered =
  "map and product disagree: the approval page offers Remember this approval only when the request carries _meta.persist, and no Executor approval sets it, so an agent's call to an app's tool can be approved only once (packages/ui/src/implementation/dashboard/browser-approval.tsx; the page shows Approve, Decline and Cancel only)";
const builtInApp =
  "every Local installs the managed Executor app and its Local Executor account, which cannot be removed; needs a lab option to start Local without the built-in app";
const unavailableLabel =
  "map and product disagree: an account whose access was revoked at the service is shown as Credentials not working (the app's Accounts tab, after a check) and Credentials refused (its Tools tab), never Unavailable; the dashboard says Unavailable only when the account's provider or sign-in method is gone from the store or its saved grant cannot be read (packages/sdk/src/implementation/accounts.ts signIn), which no person's path reaches: a redeploy that changes the provider makes it a new provider and asks for a new account. Its tools do refuse to run: the revoked token's call answers the service's 401, with no other account";
const desktop = "no desktop driver; the sign-in must start from the desktop app";
const serverDown =
  "map and product disagree: the Connect dialog always says Executor keeps running until stopped and to run executor or executor service start after a restart (apps/local/web/src/implementation/pages/connections.tsx); when the server is not running, the dashboard it serves shows Server unavailable instead, so no page states that the server is down and gives these steps";
const telemetry =
  "feedback is accepted only with product analytics on, which sends to the network; needs a stand-in analytics endpoint";
const silentStart =
  "product defect: when the background Executor is slow to start, executor mcp prints Starting background Executor..., never answers the client's initialize and exits 0 with no message, 69-121 s in (gate admission, milder starved cell of 2 CPUs and 4 busy loops at time scale 4: cell 1 failed 8 of 10 and then 6 of 10 runs, cell 3 passed 10 of 10); the journey comes back when executor mcp answers with an error and a non-zero exit whenever the background start does not finish in time, as the feature map says it does";

const at = (
  surface: JourneySurface,
  seam: string,
  behaviors: ReadonlyArray<BehaviorId>,
): ReadonlyArray<Blocked> => behaviors.map((behavior) => ({ behavior, surface, seam }));

const cliUnremembered =
  "map and product disagree, the same question already recorded for the web surfaces and MCP: a call the CLI makes with approvals in the browser opens the same approval page, which offers Approve, Decline and Cancel and no Remember this approval (cli-sign-in.browser-approve-cloud reads the page's choices), because the page offers it only when the request carries _meta.persist and no Executor approval sets it (packages/ui/src/implementation/dashboard/browser-approval.tsx)";
const lateLinkStatus =
  "product defect: after linking another account to an app's requirement, the account it replaced can keep the check status it had while linked (Working, with a time) on a settled page; a reload never shows it. The row takes that account's status from the live overview (apps/local/web/src/contracts/api.ts, overviewAtom; accounts={overview.accounts} on the Accounts tab), and the link refreshes only the link lists and choices (apps/local/web/src/contracts/app-accounts.ts, linkChanged). The server marks the overview stale when the link is written, but computes and pushes the new snapshot only after the link has answered (packages/reactivity/src/implementation/store.ts, subscribe), so until that push arrives the page shows the old snapshot, and nothing on the page counts the push as pending. In the gate's journey admission under the adopted cell, 27 of 60 runs read it: idle 2, 3 and 3 of 10 at 1, 4 and 9 workers, CPU-starved 6, 5 and 8 of 10";

const webhookStaysListed =
  "map and product disagree: after Remove webhook and Confirm removal (the page says Removal confirmed), the Webhooks tab still lists the subscription, as pushes stopped, instead of no longer listing it: the subscriptions list returns stopped rows (packages/sdk/src/implementation/webhooks.ts, list) and the tab draws every row with its status (packages/ui/src/implementation/dashboard/webhooks.tsx), seen on Local and Cloud";

const hookFailureText =
  "The Lab does not run Apps v2. The fork's account health tests exercise the stored error and the overdue events read, including when the credential is unavailable.";

export const toolsAccountsBlocked: ReadonlyArray<Blocked> = [
  {
    behavior: "tools.find-and-call/local-connection-revision-unavailable",
    surface: "mcp",
    seam: "Local OAuth computes the revision before returning a scoped grant. The lab cannot supply a scoped grant without a revision to verifiedLocalAccess or make crypto.subtle.digest fail inside connectionRevision. It needs control of those two results to check the HTTP 503 responses to a scoped MCP request.",
  },
  ...at("local-web", hookFailureText, ["accounts.app-accounts/hook-failure-text"]),
  ...at("cloud-web", hookFailureText, ["accounts.app-accounts/hook-failure-text"]),
  ...at("self-host-web", hookFailureText, ["accounts.app-accounts/hook-failure-text"]),
  {
    behavior: "accounts.app-accounts/connection-account-pins",
    surface: "self-host-api",
    seam: "The Lab does not run Apps v2. The fork's self-host account health scenario counts provider checks for scoped HTTP links, and the app link reuse scenario covers legacy choices.",
  },
  {
    behavior: "accounts.app-accounts/connection-account-pins",
    surface: "cloud-api",
    seam: "The Lab does not run Apps v2. The fork exercises the shared Hosted account link handlers on self-host.",
  },
  {
    behavior: "accounts.app-accounts/connection-account-pins",
    surface: "mcp",
    seam: "The Lab does not run Apps v2. The fork's self-host account health scenario calls the Executor app through a scoped MCP connection and counts provider checks.",
  },
  {
    behavior: "tools.execute/role-change-write",
    surface: "mcp",
    seam: "The generic MCP journeys do not run the Cloud session's access hint path. The fork's managed Cloud PAT role-change E2E keeps the same session open across the role change and counts the resulting writes.",
  },
  {
    behavior: "tools.find-and-call/worker-restart",
    surface: "self-host-api",
    seam: "The native fixture can call an app and check worker refusals, but cannot replay a previous boot's authenticated request after restarting the host on the same volume. The worker bearer is private and no public response identifies its generation.",
  },
  {
    behavior: "accounts.manage-account/linked-app-health",
    surface: "local-api",
    seam: "The Lab does not run Apps v2. The fork's local account check scenario reads and rechecks a linked account through the SDK HTTP API.",
  },
  {
    behavior: "accounts.manage-account/linked-app-health",
    surface: "local-web",
    seam: "The Lab does not run Apps v2. The fork's local account check scenario reads the dashboard and linked account over HTTP.",
  },
  {
    behavior: "accounts.manage-account/linked-app-health",
    surface: "self-host-api",
    seam: "The Lab does not run Apps v2. The fork's self-host account health scenario exercises the app host and holds a provider reply across credential replacement.",
  },
  {
    behavior: "accounts.manage-account/linked-app-health",
    surface: "cloud-api",
    seam: "The Lab does not run Apps v2. The fork exercises these shared hosted handlers on self-host.",
  },
  {
    behavior: "tools.find-and-call/late-account-refusal",
    surface: "mcp",
    seam: "The Lab does not run new-format apps; the fork's self-host account health scenario holds the refusal write while replacing the credential.",
  },
  {
    behavior: "apps.app-ui/scoped-subscription",
    surface: "self-host-api",
    seam: "The Lab has no signal for an app data stream's next outbound call. The fork's self-host connection scenario observes live updates and the stream closing on a policy edit.",
  },
  {
    behavior: "automation.workflows/scoped-definitions",
    surface: "self-host-api",
    seam: "The Lab has no loopback provider for connection-dependent automation discovery. The fork's self-host connection scenario observes the app's own nested access during setup.",
  },
  {
    behavior: "accounts.manage-account/scoped-health",
    surface: "self-host-api",
    seam: "The Lab does not run new-format apps. The fork's self-host account health and scoped connection scenarios exercise both app formats.",
  },
  {
    behavior: "tools.find-and-call/local-router-grant-edit",
    surface: "mcp",
    seam: "A Local router listing no longer evaluates any app inside tools/list: an app without saved operations is evaluated in the background (tools.find-and-call/router-listing-no-wait), so no app code runs between Local's discovery start and its final router check, and nothing else gives a test a signal to narrow the grant through /api/auth/mcp/grants/narrow inside that window. Needs a Lab seam that holds a Local tools/list after its router inventory read. mcp-router-inventory and hosted-mcp-start-authority cover the shared recheck and Hosted forwarding, and local-mcp-connection.parked-edit covers a Local edit across requests.",
  },
  {
    behavior: "tools.find-and-call/connection-cache-scope",
    surface: "mcp",
    seam: "The Lab cannot hold a particular workerd isolate across a policy edit. The fork's Local and self-host MCP connection scenarios compare warm worker state and app cache values with live whoami results.",
  },
  {
    behavior: "tools.find-and-call/connection-cache-scope",
    surface: "self-host-api",
    seam: "The Lab cannot resume a dashboard approval under a different ambient connection. The fork's self-host approval scenario checks both resumptions and the original revision's state.",
  },
  {
    behavior: "tools.find-and-call/resumed-workflow-pins",
    surface: "mcp",
    seam: "The Lab clock does not reach new-format workflow sleeps inside workerd; the fork's self-host workflow account pins scenario exercises the live host.",
  },
  {
    behavior: "tools.find-and-call/workflow-binding-lifecycle",
    surface: "mcp",
    seam: "The deployed fixture cannot observe the host binding state or hold a host prune between selection and deletion. Deterministic tests exercise these boundaries in packages/apps-host/testing/workflow-run-invocations.test.ts, packages/apps-next/test-apps/host-invocation/cancel-replay.test.ts, and packages/apps-next/test-apps/prune-restart/index.test.ts.",
  },
  {
    behavior: "approvals.agent-approvals/question-authorization",
    surface: "mcp",
    seam: "The Lab MCP client cannot hold and reauthorize an active input request; the fork's self-host question reauthorization scenario uses an MCP model-mode client.",
  },
  {
    behavior: "approvals.agent-approvals/question-cancelled",
    surface: "mcp",
    seam: "The Lab does not run new-format apps. The fork's self-host scenario in e2e/tests/apps-question-answered.spec.ts checks the cancellation failure through Executor. packages/apps-next/test-apps/ask-cancel/index.test.ts distinguishes cancellation, decline and later independent interrupts on the app's MCP server.",
  },
  ...at("cli", silentStart, ["connections.stdio/local-by-default"]),
  ...at("local-web", webhookStaysListed, ["automation.webhook-setup/remove"]),
  ...at("local-web", lateLinkStatus, [
    "accounts.app-accounts/replace-link",
    "accounts.app-accounts/link-existing",
  ]),
  ...at("mcp", telemetry, ["tools.executor-app/send-feedback"]),
  ...at("local-web", unremembered, ["approvals.agent-approvals/remember-approval"]),
  ...at("mcp", unremembered, ["approvals.agent-approvals/remember-approval"]),
  ...at("cli", cliUnremembered, ["approvals.agent-approvals/remember-approval"]),
  ...at("local-web", builtInApp, ["accounts.browse-accounts/empty"]),
  ...at("local-web", unavailableLabel, ["accounts.app-accounts/unavailable-account"]),
  ...at("local-web", desktop, ["accounts.connect-oauth/desktop-return"]),
  ...at("local-web", serverDown, ["connections.connect-assistant/server-not-running"]),
  {
    behavior: "accounts.manage-account/disconnect",
    surface: "local-web",
    seam: "product defect: after Disconnect account, the app's Accounts tab still lists the deleted account as linked on a settled page, while the accounts API already returns none; a reload clears it (2 of 3 probe runs, 3 of 9 journey runs)",
  },
  {
    behavior: "connections.manage-connections/approval-permissions",
    surface: "local-web",
    seam: "map and product disagree: Local's New connection and connection pages have no approval setting; the approval mode is chosen per client on the consent page",
  },
  ...at("local-web", expiry, ["accounts.connect-from-link/expired-link"]),
  {
    behavior: "sign-in.cli-sign-in/macos-keychain-across-fork-rebuilds",
    surface: "cli",
    seam: "Needs two signed stock Bun builds from a macOS host with a Developer ID Application certificate and an isolated Keychain with an Always Allow grant. The fork signing tests use a stand-in for Apple's signing commands.",
  },
  {
    behavior: "sign-in.cli-sign-in/keyring-locked-concurrent",
    surface: "cli",
    seam: "needs deterministic session-lock contention: several controlled CLI processes can run at once, but a waiter behind the lock holder retries on proper-lockfile's wall-clock retry timers and judges the holder's marker by Date.now() against its mtimeMs in node-auth.ts, which no test clock reaches. Proved by hand against a fake locked Secret Service on a private D-Bus session (see the pull requests for issues #264 and #267).",
  },
];
