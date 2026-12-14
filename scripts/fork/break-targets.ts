import type { scenarios } from "../../e2e/test-plan.ts";

export const hostBreaks = "packages/apps-host/testing/breaks";
export const e2eBreaks = "e2e/breaks";
export const native = "apps/hosted/self-host/native";

export type Target =
  | { kind: "host"; file: string; title: string; assertion: string | number }
  | {
      kind: "local" | "self-host" | "native";
      scenario: keyof typeof scenarios;
      assertion: string | number;
    }
  | { kind: "go"; title: string; assertion: string };

const host = (file: string, title: string, assertion: string | number): Target => ({
  kind: "host",
  file: `packages/apps-host/testing/${file}.test.ts`,
  title,
  assertion,
});
const run = (title: string, assertion: string | number) =>
  host("workflow-run-invocations", title, assertion);
const health = (title: string, assertion: string | number) =>
  host("account-health", title, assertion);
const hook = (assertion: string | number) =>
  health("link and deploy hooks bind identity and refusals to their own run", assertion);
const unlink = (generation: "matching" | "replaced") =>
  health(`an unlink hook stores a safe error with a ${generation} credential generation`, 672);
const profile = (run: "missing" | "stale") =>
  health(
    `a manual check with a ${run} run discards provider text and leaves the replacement usable`,
    453,
  );
const selfHost = (scenario: keyof typeof scenarios, assertion: string | number): Target => ({
  kind: "self-host",
  scenario,
  assertion,
});
const account = (assertion: string | number) => selfHost("selfHostAppsAccountHealth", assertion);
const limits = (assertion: number): Target => ({
  kind: "native",
  scenario: "selfHostNativeAppLimits",
  assertion,
});

export const targets: Readonly<Record<string, Target>> = {
  "cancel-after-rerun": run("host dispatch serializes a rerun with the other run control", 223),
  "cancel-wiring": host(
    "workflow-cancel-wiring",
    "records closes only an accepted workflow cancellation and rerun reopens that binding",
    "accepted cancel closes the binding",
  ),
  "ended-parent-pins": run("a wake-started child is refused if its parent has ended", 275),
  "expired-terminal-release": run(
    "beginning another run does not discard an expired workflow's terminal release",
    461,
  ),
  "late-cancel-reused-key": run(
    "a late successful cancel does not close a binding made after pruning",
    260,
  ),
  "scheduled-lease-refresh": run(
    "a scheduled lease from wake expires just after its fixed thirty-minute deadline",
    "use cannot extend the scheduled deadline",
  ),
  "hook-deployment": hook("a retired deployment cannot clear a new refusal"),
  "hook-error-bound": health(
    "failed link and deploy hooks redact complete credentials before bounding the stored error",
    565,
  ),
  "hook-error-rotation": unlink("replaced"),
  "hook-error-unavailable": health(
    "failed hooks discard their text if the held credential is unavailable or replaced",
    600,
  ),
  "hook-error-unknown": health(
    "failed hooks without a verified generation discard the message without reading credentials",
    640,
  ),
  "hook-error-unlink-generation": unlink("matching"),
  "hook-error-unlink": health(
    "unlink errors redact credentials before adding the withheld explanation",
    699,
  ),
  "hook-refusal": hook("a blocked hook preserves the provider's refusal"),
  "hook-run": hook("the link hook is current"),
  "identity-credentials": hook(780),
  "identity-deployment": hook(819),
  "profile-rotation": profile("stale"),
  "profile-unknown": profile("missing"),

  selfHostAdmission: selfHost("selfHostAdmission", 64),
  selfHostSsoDomainChange: selfHost("selfHostSsoDomainChange", 216),
  selfHostRegistrationRetention: selfHost("selfHostRegistrationRetention", 144),
  selfHostDeviceRegistration: selfHost("selfHostRegistrationRetention", 96),
  selfHostAccountPins: account("only the pinned app can supply checks and identity"),
  selfHostAccountLinkPins: account("the unpinned link cannot call the provider"),
  selfHostAppAccountLinkPins: account("an unpinned app link cannot call the provider through MCP"),
  selfHostHookPass: account(
    "a hook returning ok after token denial cannot clear the refusal or change identity",
  ),
  selfHostShortSecret: account(
    "a link hook hides the short secret and keeps the declared plain identity",
  ),
  selfHostPlainIdentity: account(
    "a link hook hides the short secret and keeps the declared plain identity",
  ),
  selfHostPlainPreflight: account(
    "both link preflights preserve the plain tenant and redact the short key",
  ),
  patCliOrganization: selfHost(
    "patCliOrganization",
    "the CLI reaches the organization --organization names",
  ),
  workerRetirementApp: selfHost(
    "appWorkerBudget",
    "capacity retirement names a worker by its app id",
  ),
  localAccountHealth: { kind: "local", scenario: "localAppsAccountCheckFailures", assertion: 117 },
  selfHostNativeAppLimits: limits(538),
  workerAuthorization: limits(464),
  workerCredentials: {
    kind: "go",
    title: "TestWorkerCredentials",
    assertion: "two bindings share a bearer",
  },
  listenerBounds: {
    kind: "go",
    title: "TestPublicListenerBounds",
    assertion: "public listener must bound reads and idle connections but allow streaming replies",
  },
  stalledGitPack: {
    kind: "go",
    title: "TestStalledGitPackTimesOut",
    assertion: "stalled Git read ended after 30m0s with read pipe: i/o timeout",
  },
};

export const patchPath = (name: string, target: Target) =>
  `${target.kind === "host" ? hostBreaks : e2eBreaks}/${name}.patch`;
