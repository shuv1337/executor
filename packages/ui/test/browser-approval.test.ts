import { expect } from "@effect/vitest";
import { property, tests } from "@executor-js/lab";
import { RegistryContext } from "@effect/atom-react";
import {
  BrowserApprovalView,
  REMEMBERED_APPROVAL_TTL_MS,
  type BrowserApprovalTerminalReason,
} from "@executor-js/mcp/browser";
import { Effect, Schema } from "effect";
import { AtomRegistry } from "effect/reactivity";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildBrowserApprovalDecision,
  legacyPersistScopes,
  RememberApprovalCheckbox,
} from "../src/implementation/dashboard/browser-approval-remember.ts";
import { ApprovalResultView } from "../src/implementation/dashboard/browser-approval-terminal.ts";
import declarations from "./browser-approval.verifies.ts";

const seed = 20261226;

const TerminalReason = Schema.Literals([
  "approved",
  "declined",
  "canceled",
  "expired",
  "answered",
  "ended",
]);

const renderTerminal = (
  status: "answered" | "unavailable",
  reason?: BrowserApprovalTerminalReason,
  expiresAt?: number,
) => {
  const registry = AtomRegistry.make();
  try {
    return renderToStaticMarkup(
      createElement(
        RegistryContext.Provider,
        { value: registry },
        createElement(ApprovalResultView, { status, reason, expiresAt }),
      ),
    );
  } finally {
    registry.dispose();
  }
};

const renderCheckbox = (
  view: Extract<BrowserApprovalView, { status: "pending" }>,
  checked = false,
) =>
  renderToStaticMarkup(
    createElement(RememberApprovalCheckbox, {
      request: view.request,
      remember: view.remember,
      checked,
      disabled: false,
      onChange: () => {},
    }),
  );

const baseApprovalRequest = (overrides?: Record<string, unknown>) => ({
  status: "approval-required" as const,
  requestId: "apr_00000000-0000-4000-8000-000000000001",
  invocation: {
    app: "app_test",
    owner: "local",
    version: "dpl_1",
    tool: "publish",
    kind: "mutation" as const,
    input: { message: "hello" },
    accounts: { app: {}, user: {} },
  },
  elicitation: {
    mode: "form" as const,
    message: "Approve publish?",
    requestedSchema: { type: "object" as const, properties: {} },
    _meta: { persist: ["session", "always"] },
  },
  expiresAt: 1_800_000_000_000,
  ...overrides,
});

const expectedHeading: Record<BrowserApprovalTerminalReason, string> = {
  approved: "Request already approved",
  declined: "Request declined",
  canceled: "Request canceled",
  expired: "Request expired",
  answered: "Request already answered",
  ended: "Request ended",
};

tests(declarations, {
  "renders-explicit-remember-checkbox": property(
    {
      app: Schema.Literals(["notebook", "billing", "calendar"]),
      tool: Schema.Literals(["record", "publish", "send"]),
      hasConnection: Schema.Boolean,
    },
    ({ app, tool, hasConnection }) =>
      Effect.sync(() => {
        const eligibleView = Schema.decodeUnknownSync(BrowserApprovalView)({
          status: "pending",
          appName: "Notebook",
          request: baseApprovalRequest({
            invocation: {
              app: "app_test",
              owner: "local",
              version: "dpl_1",
              tool,
              kind: "mutation",
              input: { message: "hello" },
              accounts: { app: {}, user: {} },
            },
          }),
          remember: {
            ttlMs: REMEMBERED_APPROVAL_TTL_MS,
            app,
            tool,
            ...(hasConnection ? { connection: "Review" } : {}),
            accounts: ["Primary"],
          },
        });
        if (eligibleView.status !== "pending") throw new Error("Expected pending view");

        const eligibleHtml = renderCheckbox(eligibleView, false);
        expect(eligibleHtml).toContain('type="checkbox"');
        expect(eligibleHtml).not.toContain('checked=""');
        expect(eligibleHtml).toContain(
          `Remember ${app}.${tool} on this connection + account for 30 minutes`,
        );

        expect(legacyPersistScopes(eligibleView.request)).toEqual([]);

        expect(
          buildBrowserApprovalDecision({
            request: eligibleView.request,
            action: "accept",
            content: {},
            persist: "always",
            remember: eligibleView.remember,
            rememberChecked: false,
          }),
        ).toEqual({ response: { action: "accept", content: {} } });
        expect(
          buildBrowserApprovalDecision({
            request: eligibleView.request,
            action: "accept",
            content: {},
            persist: "always",
            remember: eligibleView.remember,
            rememberChecked: true,
          }),
        ).toEqual({ response: { action: "accept", content: {} }, remember: true });
        expect(
          buildBrowserApprovalDecision({
            request: eligibleView.request,
            action: "decline",
            content: {},
            persist: "always",
            remember: eligibleView.remember,
            rememberChecked: true,
          }),
        ).toEqual({ response: { action: "decline" } });

        const noRememberView = Schema.decodeUnknownSync(BrowserApprovalView)({
          status: "pending",
          appName: "Notebook",
          request: baseApprovalRequest(),
        });
        if (noRememberView.status !== "pending") throw new Error("Expected pending view");
        expect(renderCheckbox(noRememberView, false)).toBe("");
        expect(legacyPersistScopes(noRememberView.request)).toEqual([]);

        const humanView = Schema.decodeUnknownSync(BrowserApprovalView)({
          status: "pending",
          appName: "Notebook",
          request: baseApprovalRequest({ human: true }),
          remember: {
            ttlMs: REMEMBERED_APPROVAL_TTL_MS,
            app,
            tool,
            accounts: [],
          },
        });
        if (humanView.status !== "pending") throw new Error("Expected pending view");
        expect(renderCheckbox(humanView, false)).toBe("");
        expect(
          buildBrowserApprovalDecision({
            request: humanView.request,
            action: "accept",
            content: {},
            persist: "",
            remember: humanView.remember,
            rememberChecked: true,
          }),
        ).toEqual({ response: { action: "accept", content: {} } });

        const inputRequiredView = Schema.decodeUnknownSync(BrowserApprovalView)({
          status: "pending",
          appName: "Notebook",
          request: {
            status: "input-required",
            requestId: "elc_00000000-0000-4000-8000-000000000002",
            tool: { app: "app_test", tool },
            elicitation: {
              mode: "form",
              message: "Enter value",
              requestedSchema: { type: "object", properties: {} },
            },
            expiresAt: 1_800_000_000_000,
          },
          remember: {
            ttlMs: REMEMBERED_APPROVAL_TTL_MS,
            app,
            tool,
            accounts: [],
          },
        });
        if (inputRequiredView.status !== "pending") throw new Error("Expected pending view");
        expect(renderCheckbox(inputRequiredView, false)).toBe("");
      }),
    { seed, runs: 6 },
  ),
  "renders-terminal-reason-and-expiry": property(
    {
      reason: TerminalReason,
      hasExpiry: Schema.Boolean,
      expiresAt: Schema.Int.check(
        Schema.isBetween({ minimum: 1_700_000_000_000, maximum: 1_900_000_000_000 }),
      ),
    },
    ({ reason, hasExpiry, expiresAt }) =>
      Effect.sync(() => {
        const unavailableView = Schema.decodeUnknownSync(BrowserApprovalView)({
          status: "unavailable",
          reason,
          ...(hasExpiry ? { expiresAt } : {}),
        });
        if (unavailableView.status !== "unavailable") {
          throw new Error(`Expected unavailable view, got ${unavailableView.status}`);
        }
        const unavailableHtml = renderTerminal(
          "unavailable",
          unavailableView.reason,
          unavailableView.expiresAt,
        );
        expect(unavailableHtml).toContain(expectedHeading[reason]);
        expect(unavailableHtml).not.toContain(">Approve<");
        expect(unavailableHtml).not.toContain(">Decline<");
        expect(unavailableHtml).not.toContain(">Cancel<");
        if (hasExpiry) {
          const iso = new Date(expiresAt).toISOString();
          expect(unavailableHtml).toContain(`dateTime="${iso}"`);
          expect(unavailableHtml).toContain(
            reason === "expired" ? "Expired " : "Approval deadline ",
          );
        } else {
          expect(unavailableHtml).not.toContain("<time");
        }

        const answeredView = Schema.decodeUnknownSync(BrowserApprovalView)({
          status: "answered",
          reason,
          ...(hasExpiry ? { expiresAt } : {}),
        });
        if (answeredView.status !== "answered") {
          throw new Error(`Expected answered view, got ${answeredView.status}`);
        }
        const answeredHtml = renderTerminal(
          "answered",
          answeredView.reason,
          answeredView.expiresAt,
        );
        expect(answeredHtml).toContain("Response saved");
        expect(answeredHtml).not.toContain(">Approve<");
        if (hasExpiry) {
          expect(answeredHtml).toContain(`dateTime="${new Date(expiresAt).toISOString()}"`);
        }

        const fallbackHtml = renderTerminal("unavailable");
        expect(fallbackHtml).toContain("Request no longer available");
        expect(fallbackHtml).not.toContain("<time");
      }),
    { seed, runs: 12 },
  ),
});
