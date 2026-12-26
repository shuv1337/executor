import type {
  BrowserApprovalRemember,
  ElicitationResponse,
  PendingInteraction,
} from "@executor-js/mcp/browser";
import { createElement } from "react";
import type { BrowserApprovalDecision } from "../../contracts/browser-approval.ts";

export const canOfferRemember = (
  request: PendingInteraction,
  remember: BrowserApprovalRemember | undefined,
): remember is BrowserApprovalRemember =>
  request.status === "approval-required" && remember !== undefined && request.human !== true;

export const legacyPersistScopes = (request: PendingInteraction): ReadonlyArray<string> => {
  if (request.status === "approval-required") return [];
  const offered = request.elicitation._meta?.persist;
  return Array.isArray(offered)
    ? offered.filter((value): value is string => typeof value === "string")
    : [];
};

export const buildBrowserApprovalDecision = ({
  request,
  action,
  content,
  persist,
  remember,
  rememberChecked,
}: {
  readonly request: PendingInteraction;
  readonly action: ElicitationResponse["action"];
  readonly content: Readonly<Record<string, string | number | boolean | readonly string[]>>;
  readonly persist: string;
  readonly remember: BrowserApprovalRemember | undefined;
  readonly rememberChecked: boolean;
}): BrowserApprovalDecision => {
  const response: ElicitationResponse =
    action === "accept"
      ? {
          action,
          content,
          ...(request.status !== "approval-required" && persist !== ""
            ? { _meta: { persist } }
            : {}),
        }
      : { action };
  return {
    response,
    ...(action === "accept" && canOfferRemember(request, remember) && rememberChecked
      ? { remember: true }
      : {}),
  };
};

export function RememberApprovalCheckbox({
  request,
  remember,
  checked,
  disabled,
  onChange,
}: {
  readonly request: PendingInteraction;
  readonly remember: BrowserApprovalRemember | undefined;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly onChange: (checked: boolean) => void;
}) {
  if (!canOfferRemember(request, remember)) return null;
  return createElement(
    "label",
    { className: "flex items-start gap-2.5 text-sm font-normal" },
    createElement("input", {
      type: "checkbox",
      className: "mt-0.5 size-4 rounded border",
      checked,
      disabled,
      onChange: (event: { readonly target: { readonly checked: boolean } }) =>
        onChange(event.target.checked),
    }),
    createElement(
      "span",
      null,
      `Remember ${remember.app}.${remember.tool} on this connection + account for 30 minutes`,
    ),
  );
}
