import type { BrowserApprovalTerminalReason } from "@executor-js/mcp/browser";
import { createElement, Fragment, type ReactNode } from "react";
import { formatMoment, useDisplayFormat } from "../hooks/display-format.ts";

export type ApprovalResultStatus = "answered" | "unavailable" | "reply-unreadable";

const shortMoment: Intl.DateTimeFormatOptions = {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
};

export const unreadableApprovalReply =
  "Executor received your answer, but this page could not read its reply. If you approved, the tool may have run and made changes. Reload the page, and check before running it again.";

export const terminalUnavailableCopy = (
  reason: BrowserApprovalTerminalReason | undefined,
): { readonly title: string; readonly description: string } => {
  switch (reason) {
    case "approved":
      return {
        title: "Request already approved",
        description: "This request was approved and is no longer waiting for a decision.",
      };
    case "declined":
      return {
        title: "Request declined",
        description: "This request was declined and will not run.",
      };
    case "canceled":
      return {
        title: "Request canceled",
        description: "This request was canceled and will not run.",
      };
    case "expired":
      return {
        title: "Request expired",
        description: "This request expired before it was answered.",
      };
    case "ended":
      return {
        title: "Request ended",
        description: "The execution ended before this request was answered.",
      };
    case "answered":
      return {
        title: "Request already answered",
        description: "This request was already answered and is no longer waiting for a decision.",
      };
    case undefined:
      return {
        title: "Request no longer available",
        description: "This request has expired, was handled, or is no longer running.",
      };
  }
};

export const terminalAnsweredDescription = (
  reason: BrowserApprovalTerminalReason | undefined,
  completion: ReactNode | undefined,
): ReactNode => {
  if (completion !== undefined) return completion;
  switch (reason) {
    case "approved":
      return "Approved. You can return to your agent.";
    case "declined":
      return "Declined. You can return to your agent.";
    case "canceled":
      return "Canceled. You can return to your agent.";
    default:
      return "You can return to your agent.";
  }
};

export function ApprovalResultView({
  status,
  reason,
  expiresAt,
  completion,
}: {
  readonly status: ApprovalResultStatus;
  readonly reason?: BrowserApprovalTerminalReason | undefined;
  readonly expiresAt?: number | undefined;
  readonly completion?: ReactNode;
}) {
  const format = useDisplayFormat();
  const unavailable = terminalUnavailableCopy(reason);
  const heading =
    status === "answered"
      ? "Response saved"
      : status === "unavailable"
        ? unavailable.title
        : "Answer sent";
  const body =
    status === "answered"
      ? terminalAnsweredDescription(reason, completion)
      : status === "unavailable"
        ? unavailable.description
        : unreadableApprovalReply;
  const expiryMoment = expiresAt === undefined ? undefined : new Date(expiresAt);

  return createElement(
    Fragment,
    null,
    createElement(
      "h1",
      { className: "text-[22px] font-semibold tracking-[-0.035em] leading-[1.35]" },
      heading,
    ),
    createElement("p", { className: "mt-3 text-sm text-muted-foreground" }, body),
    expiryMoment === undefined
      ? null
      : createElement(
          "p",
          { className: "mt-3 text-xs text-muted-foreground" },
          reason === "expired" ? "Expired " : "Approval deadline ",
          createElement(
            "time",
            { dateTime: expiryMoment.toISOString(), suppressHydrationWarning: true },
            formatMoment(expiryMoment, format, shortMoment),
          ),
          ".",
        ),
  );
}
