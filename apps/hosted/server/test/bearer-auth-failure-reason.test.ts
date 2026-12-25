import { expect } from "@effect/vitest";
import { makeControlledClock, property, tests } from "@executor-js/lab";
import {
  mcpResource,
  singleResourceOrigin,
  type ApprovalMode,
  type GrantPolicy,
} from "@executor-js/mcp-auth";
import { Arbitrary, Clock, Effect, type Result, Schema, Tracer } from "effect";
import { HttpServerRequest } from "effect/http";
import { SqlClient } from "effect/sql";
import { apiBearerAccess } from "../src/implementation/bearer-access.ts";
import declarations from "./bearer-auth-failure-reason.verifies.ts";

const origin = "https://host.test";
const origins = { origin, issuer: origin, resourceOrigins: singleResourceOrigin(origin) };
const now = 1_700_000_000_000;

const slugChar = Arbitrary.schema(Schema.Literals(["a", "b", "c", "d", "0", "1", "2", "3", "9"]));
const slug = Arbitrary.array(slugChar, { minLength: 3, maxLength: 10 }).pipe(
  Arbitrary.map((chars) => chars.join("")),
);
const disallowedMode = Schema.Literals(["model", "native", "automatic"]);

interface StoredGrant {
  readonly token: string;
  readonly userId: string;
  readonly clientId: string;
  readonly organizationId: string;
  readonly organizationSlug: string;
  readonly memberId: string;
  readonly grantId: string;
  readonly resource: string;
  readonly consentResource?: string;
  readonly mode: ApprovalMode;
  readonly policy: GrantPolicy;
}

const storedRow = (grant: StoredGrant) => ({
  expiresAt: now + 3_600_000,
  revoked: false,
  clientActive: true,
  session: null,
  sessionExpiresAt: null,
  bound: false,
  subject: grant.userId,
  userEmail: `${grant.userId}@example.test`,
  tokenClient: grant.clientId,
  grantReference: grant.grantId,
  scopes: JSON.stringify(["mcp"]),
  resources: JSON.stringify([grant.resource]),
  resourceRows: JSON.stringify([{ identifier: grant.resource, claims: null }]),
  grantId: grant.grantId,
  grantUser: grant.userId,
  grantClient: grant.clientId,
  grantResource: grant.organizationId,
  grantPolicy: JSON.stringify(grant.policy),
  grantRevoked: false,
  grantConnection: null,
  grantMode: grant.mode,
  grantToolMode: null,
  consentResources: JSON.stringify([grant.consentResource ?? grant.resource]),
  role: "member",
  organizationSlug: grant.organizationSlug,
  organizationActive: true,
  memberId: grant.memberId,
  userName: "Lab Member",
  connectionId: null,
  connectionUser: null,
  connectionResource: null,
  connectionPolicy: null,
  connectionRevoked: null,
  connectionToolMode: null,
  connectionCreatedAt: null,
  connectionUpdatedAt: null,
  urlOrganizations: "[]",
  headerOrganizations: "[]",
});

const probe = (grant: StoredGrant, options: { readonly tools?: boolean } = { tools: true }) =>
  Effect.gen(function* () {
    const spans: Array<Tracer.NativeSpan> = [];
    const seenHashes: Array<unknown> = [];
    const tracer = Tracer.make({
      span: (spanOptions) => {
        const span = new Tracer.NativeSpan(spanOptions);
        spans.push(span);
        return span;
      },
    });
    const row = storedRow(grant);
    const sql = ((strings: TemplateStringsArray, ...values: ReadonlyArray<unknown>) => {
      if (strings.some((part) => part.includes('from "oauthAccessToken"'))) {
        seenHashes.push(values.at(-1));
        return Effect.succeed([row]);
      }
      return { _tag: "Fragment" };
    }) as unknown as SqlClient.SqlClient;
    const clock = yield* makeControlledClock(now);
    const headers = new Headers({ authorization: `Bearer ${grant.token}` });
    const result = yield* apiBearerAccess(origins, {
      headers,
      ...(options.tools === undefined ? {} : { tools: options.tools }),
    }).pipe(
      Effect.result,
      Effect.withSpan("auth.authenticate"),
      Effect.withSpan("http.server GET", { kind: "server" }),
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request(`${origin}/api/context`, { headers })),
      ),
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(Tracer.Tracer, tracer),
      Effect.provideService(Clock.Clock, clock.clock),
    );
    const requestSpan = spans.find((span) => span.name === "http.server GET");
    expect(requestSpan).toBeDefined();
    expect(seenHashes).toHaveLength(1);
    expect(seenHashes[0]).not.toBe(grant.token);
    for (const span of spans) {
      for (const value of span.attributes.values())
        expect(String(value)).not.toContain(grant.token);
    }
    return {
      result,
      attributes: Object.fromEntries(requestSpan!.attributes.entries()),
    };
  });

const expectUnauthorized = (
  result: Result.Result<unknown, { readonly _tag: string; readonly credential?: unknown }>,
) => {
  expect(result._tag).toBe("Failure");
  if (result._tag !== "Failure") return;
  expect(result.failure._tag).toBe("Unauthorized");
  expect(result.failure.credential).toBeUndefined();
};

tests(declarations, {
  "distinguishes-grant-refusal": property(
    {
      app: slug,
      suffix: slug,
      mode: disallowedMode,
    },
    ({ app, suffix, mode }, context) =>
      Effect.gen(function* () {
        context.reached(`disallowed approval mode ${mode}`);
        const base = {
          userId: `user_${suffix}`,
          clientId: `client_${suffix}`,
          organizationId: `org_${suffix}`,
          organizationSlug: `org-${suffix}`,
          memberId: `member_${suffix}`,
        };
        const browserPolicy: GrantPolicy = {
          kind: "tools",
          apps: [{ app: `app_${app}` as never, tools: { kind: "all" } }],
          approval: "browser",
        };
        const retired = yield* probe({
          ...base,
          token: `tok-retired-${suffix}`,
          grantId: `grant-retired-${suffix}`,
          resource: `${origin}/mcp/apps/${app}`,
          mode: "model",
          policy: { kind: "all" },
        });
        expectUnauthorized(retired.result);
        expect(retired.attributes).toMatchObject({
          "auth.credential.kind": "oauth_access_token",
          "auth.credential.id": base.clientId,
          "executor.user.id": base.userId,
          "executor.organization.id": base.organizationId,
          "auth.failure.reason": "grant_refused",
        });

        const invalidApproval = yield* probe({
          ...base,
          token: `tok-approval-${suffix}`,
          grantId: `grant-approval-${suffix}`,
          resource: mcpResource(origin, { mode }),
          mode,
          policy: browserPolicy,
        });
        expectUnauthorized(invalidApproval.result);
        expect(invalidApproval.attributes).toMatchObject({
          "auth.credential.kind": "oauth_access_token",
          "auth.credential.id": base.clientId,
          "executor.user.id": base.userId,
          "executor.organization.id": base.organizationId,
          "auth.failure.reason": "grant_refused",
        });

        const wrongRouteAudience = yield* probe(
          {
            ...base,
            token: `tok-route-${suffix}`,
            grantId: `grant-route-${suffix}`,
            resource: mcpResource(origin, { mode: "automatic" }),
            mode: "automatic",
            policy: { kind: "all" },
          },
          { tools: false },
        );
        expectUnauthorized(wrongRouteAudience.result);
        expect(wrongRouteAudience.attributes).toMatchObject({
          "auth.credential.kind": "oauth_access_token",
          "auth.credential.id": base.clientId,
          "executor.user.id": base.userId,
          "auth.failure.reason": "wrong_resource",
        });

        const mismatchedConsent = yield* probe({
          ...base,
          token: `tok-consent-${suffix}`,
          grantId: `grant-consent-${suffix}`,
          resource: mcpResource(origin, { mode: "automatic" }),
          consentResource: `${origin}/api`,
          mode: "automatic",
          policy: { kind: "all" },
        });
        expectUnauthorized(mismatchedConsent.result);
        expect(mismatchedConsent.attributes).toMatchObject({
          "auth.credential.kind": "oauth_access_token",
          "auth.credential.id": base.clientId,
          "executor.user.id": base.userId,
          "auth.failure.reason": "wrong_resource",
        });

        const validBrowser = yield* probe({
          ...base,
          token: `tok-browser-${suffix}`,
          grantId: `grant-browser-${suffix}`,
          resource: mcpResource(origin, { mode: "browser" }),
          mode: "browser",
          policy: browserPolicy,
        });
        expect(validBrowser.result._tag).toBe("Success");
        expect(validBrowser.attributes["auth.failure.reason"]).toBeUndefined();

        const validFull = yield* probe({
          ...base,
          token: `tok-full-${suffix}`,
          grantId: `grant-full-${suffix}`,
          resource: mcpResource(origin, { mode: "automatic" }),
          mode: "automatic",
          policy: { kind: "all" },
        });
        expect(validFull.result._tag).toBe("Success");
        expect(validFull.attributes["auth.failure.reason"]).toBeUndefined();
      }),
    {
      seed: 20261225,
      runs: 12,
      regressions: {
        model: { app: "retired-app", suffix: "abc123", mode: "model" },
        native: { app: "retired-app", suffix: "def456", mode: "native" },
        automatic: { app: "retired-app", suffix: "ghi789", mode: "automatic" },
      },
      mustReach: [
        "disallowed approval mode model",
        "disallowed approval mode native",
        "disallowed approval mode automatic",
      ],
    },
  ),
});
