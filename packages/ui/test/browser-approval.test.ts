import { expect } from "@effect/vitest";
import { property, tests } from "@executor-js/lab";
import { RegistryContext } from "@effect/atom-react";
import { BrowserApprovalView, type BrowserApprovalTerminalReason } from "@executor-js/mcp/browser";
import { Effect, Schema } from "effect";
import { AtomRegistry } from "effect/reactivity";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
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

const expectedHeading: Record<BrowserApprovalTerminalReason, string> = {
  approved: "Request already approved",
  declined: "Request declined",
  canceled: "Request canceled",
  expired: "Request expired",
  answered: "Request already answered",
  ended: "Request ended",
};

tests(declarations, {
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
