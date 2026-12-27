import type { Account, AccountOAuthClientSource } from "@executor-js/sdk";
import { createElement, Fragment } from "react";
import { formatMoment, useDisplayFormat } from "../hooks/display-format.ts";

const shortMoment: Intl.DateTimeFormatOptions = {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
};

const sourceLabel: Record<AccountOAuthClientSource, string> = {
  default: "Default client",
  registered: "Registered client",
  custom: "Custom client",
  cimd: "Client metadata",
};

export function AccountOAuthDetails({
  account,
}: {
  readonly account: Pick<Account, "oauthClient" | "lastAuthorizedAt">;
}) {
  const format = useDisplayFormat();
  const { oauthClient, lastAuthorizedAt } = account;
  if (oauthClient === undefined && lastAuthorizedAt === undefined) return null;
  const authorizedMoment = lastAuthorizedAt === undefined ? undefined : new Date(lastAuthorizedAt);
  const hasIdentity =
    oauthClient !== undefined &&
    (oauthClient.name !== undefined || oauthClient.maskedClientId !== undefined);
  return createElement(
    "dl",
    {
      "aria-label": "OAuth details",
      className:
        "grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 rounded-md border bg-muted/40 px-3 py-2.5 text-[12px]",
    },
    oauthClient !== undefined
      ? createElement(
          Fragment,
          null,
          createElement("dt", { className: "text-muted-foreground" }, "OAuth client"),
          createElement(
            "dd",
            {
              className: "flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 wrap-anywhere",
            },
            oauthClient.name !== undefined
              ? createElement(
                  "span",
                  { className: "font-medium text-foreground" },
                  oauthClient.name,
                )
              : null,
            oauthClient.maskedClientId !== undefined
              ? createElement(
                  "code",
                  { className: "font-mono text-[11px] text-foreground" },
                  oauthClient.maskedClientId,
                )
              : null,
            createElement(
              "span",
              { className: "text-muted-foreground" },
              hasIdentity
                ? `· ${sourceLabel[oauthClient.clientSource]}`
                : sourceLabel[oauthClient.clientSource],
            ),
          ),
        )
      : null,
    authorizedMoment !== undefined
      ? createElement(
          Fragment,
          null,
          createElement("dt", { className: "text-muted-foreground" }, "Last authorized"),
          createElement(
            "dd",
            { className: "text-foreground" },
            createElement(
              "time",
              { dateTime: authorizedMoment.toISOString(), suppressHydrationWarning: true },
              formatMoment(authorizedMoment, format, shortMoment),
            ),
          ),
        )
      : null,
  );
}
