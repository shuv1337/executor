import { expect } from "@effect/vitest";
import { property, tests } from "@executor-js/lab";
import type { AccountOAuthClientSource } from "@executor-js/sdk";
import { Effect, Schema } from "effect";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AccountOAuthDetails } from "../src/implementation/dashboard/account-oauth-details.ts";
import declarations from "./account-oauth-details.verifies.ts";

const seed = 20261226;

const Source = Schema.Literals(["default", "registered", "custom", "cimd"]);

const expectedSourceLabel: Record<AccountOAuthClientSource, string> = {
  default: "Default client",
  registered: "Registered client",
  custom: "Custom client",
  cimd: "Client metadata",
};

tests(declarations, {
  "renders-non-secret-oauth-metadata": property(
    { source: Source },
    ({ source }) =>
      Effect.sync(() => {
        const nonOAuth = renderToStaticMarkup(createElement(AccountOAuthDetails, { account: {} }));
        expect(nonOAuth).toBe("");

        const authorizedAt = new Date("2026-12-26T16:30:00.000Z");
        const name = source === "default" ? "Executor for Google" : undefined;
        const maskedClientId = source === "custom" ? "***" : "1234....com";
        const html = renderToStaticMarkup(
          createElement(AccountOAuthDetails, {
            account: {
              oauthClient: {
                ...(name === undefined ? {} : { name }),
                maskedClientId,
                clientSource: source,
              },
              lastAuthorizedAt: authorizedAt,
            },
          }),
        );
        expect(html).toContain('aria-label="OAuth details"');
        expect(html).toContain("OAuth client");
        expect(html).toContain("Last authorized");
        expect(html).toContain(maskedClientId);
        expect(html).toContain(expectedSourceLabel[source]);
        expect(html).toContain('dateTime="2026-12-26T16:30:00.000Z"');
        if (name !== undefined) expect(html).toContain(name);
      }),
    { seed },
  ),
});
