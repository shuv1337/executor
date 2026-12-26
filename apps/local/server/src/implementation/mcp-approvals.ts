import type { SqlClient } from "effect/sql";
import { GrantId, grantRefusal, permitsBrowserApproval } from "@executor-js/mcp-auth";
import { localMcpBackend, verifiedLocalAccess, type LocalMcpAccess } from "./mcp.ts";
import type { LocalMcpOAuth } from "./mcp-oauth.ts";
import { CurrentCaller, invocationAccounts, type Executor } from "@executor-js/sdk/core";
import {
  BrowserApprovalAddress,
  BrowserApprovalAnswer,
  BrowserApprovalMode,
  BrowserSessionId,
  type BrowserApprovals,
} from "@executor-js/mcp/browser";
import { Effect, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { localRequest, requestOrigin, sessionCookie, type LocalAuth } from "./auth.ts";
import type { ServerConfig } from "../contracts/config.ts";
import {
  mintLocalRememberedApproval,
  resolveLocalRememberedBinding,
} from "./remembered-approvals.ts";

const ApprovalQuery = Schema.Struct({
  sessionId: BrowserSessionId,
  grantId: GrantId,
  mode: Schema.optionalKey(BrowserApprovalMode),
});

export const localMcpApproval = (
  approvals: BrowserApprovals,
  auth: LocalAuth,
  config: ServerConfig,
  sql: SqlClient.SqlClient,
  executor: Executor,
  oauth: LocalMcpOAuth,
) =>
  Effect.gen(function* () {
    const request = yield* localRequest(config.port, config.browserOrigin);
    if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "POST")
      return HttpServerResponse.empty({ status: 405 });
    if (
      request.headers.authorization !== undefined ||
      request.headers["sec-fetch-site"] === "cross-site" ||
      (request.method === "POST" && request.headers.origin !== requestOrigin(config, request))
    )
      return HttpServerResponse.empty({ status: 403 });
    if (!(yield* auth.valid(request.cookies[sessionCookie(config)])))
      return HttpServerResponse.empty({ status: 401 });
    const url = new URL(request.url, "http://localhost");
    const query = yield* Schema.decodeUnknownEffect(ApprovalQuery)(
      HttpServerRequest.searchParamsFromURL(url),
    );
    const address = yield* Schema.decodeUnknownEffect(BrowserApprovalAddress)({
      requestId: url.pathname.split("/").at(-1),
      sessionId: query.sessionId,
      ...(query.mode === undefined ? {} : { mode: query.mode }),
    });
    const headers = new Headers(request.headers);
    headers.set("origin", oauth.origin);
    const current =
      query.grantId === "local-administrator"
        ? Effect.succeed<LocalMcpAccess>({
            grant: {
              id: query.grantId,
              policy: { kind: "all" as const },
              target: { kind: "mcp" as const, mode: address.mode ?? ("browser" as const) },
            },
          })
        : oauth.browserGrant(headers, query.grantId).pipe(Effect.flatMap(verifiedLocalAccess));
    const access = yield* current;
    const { grant } = access;

    const permitted =
      address.mode === undefined
        ? permitsBrowserApproval(grant)
        : grant.target.kind === "mcp" &&
          grant.target.mode === address.mode &&
          address.sessionId === address.mode &&
          grantRefusal(grant) === undefined;
    if (!permitted) return HttpServerResponse.empty({ status: 403 });
    const view = yield* approvals.get(grant.id, address);
    if (view.status === "pending") {
      if (address.mode !== undefined && view.request.human !== true)
        return HttpServerResponse.empty({ status: 403 });
      const tool =
        view.request.status === "approval-required"
          ? {
              app: view.request.invocation.app,
              tool: view.request.invocation.tool,
              accounts: invocationAccounts(view.request.invocation),
            }
          : view.request.tool;
      yield* localMcpBackend(sql, executor, access, current).authorizeElicitation(tool);
    }
    if (request.method !== "POST") {
      if (view.status !== "pending") return HttpServerResponse.jsonUnsafe(view);
      const app = yield* executor.apps.get({
        app:
          view.request.status === "approval-required"
            ? view.request.invocation.app
            : view.request.tool.app,
      });
      const forbidRemember = yield* (
        approvals.isRememberForbidden?.(grant.id, address) ?? Effect.succeed(false)
      );
      const authorityMatches = yield* (
        approvals.authorityMatches?.(grant.id, address, access.connectionRevision) ??
          Effect.succeed(true)
      );
      const resolved =
        view.request.status === "approval-required"
          ? yield* resolveLocalRememberedBinding(sql, executor, access, view.request, {
              addressMode: address.mode,
              forbidRemember: forbidRemember || !authorityMatches,
              oauth,
            })
          : undefined;
      return HttpServerResponse.jsonUnsafe({
        ...view,
        appName: app.name,
        ...(resolved === undefined ? {} : { remember: resolved.remember }),
      });
    }
    const answer = yield* HttpServerRequest.schemaBodyJson(BrowserApprovalAnswer);
    const shouldMint =
      answer.remember === true &&
      answer.response.action === "accept" &&
      address.mode === undefined &&
      view.status === "pending" &&
      view.request.status === "approval-required" &&
      view.request.human !== true;
    if (shouldMint) {
      const caller = yield* CurrentCaller;
      const rememberApprover =
        caller?.kind === "human" ? { ...caller, method: "browser" as const } : undefined;
      return HttpServerResponse.jsonUnsafe(
        yield* approvals.answer(grant.id, address, answer.response, rememberApprover, {
          authority: access.connectionRevision,
          onAccepted: (pendingRequest) =>
            Effect.gen(function* () {
              if (pendingRequest.status !== "approval-required" || pendingRequest.human === true)
                return;
              const forbidRemember = yield* (
                approvals.isRememberForbidden?.(grant.id, address) ?? Effect.succeed(false)
              );
              if (forbidRemember) return;
              const resolved = yield* resolveLocalRememberedBinding(
                sql,
                executor,
                access,
                pendingRequest,
                { addressMode: address.mode, forbidRemember, oauth },
              );
              if (resolved === undefined) return;
              yield* mintLocalRememberedApproval(sql, resolved, pendingRequest.requestId);
            }),
        }),
      );
    }
    const human = yield* CurrentCaller;
    const approver = human?.kind === "human" ? { ...human, method: "browser" as const } : undefined;
    return HttpServerResponse.jsonUnsafe(
      yield* approvals.answer(grant.id, address, answer.response, approver, {
        authority: access.connectionRevision,
      }),
    );
  }).pipe(
    Effect.catchTags({
      ElicitationFailed: (error) =>
        Effect.succeed(
          HttpServerResponse.empty({ status: error.reason === "forbidden" ? 403 : 503 }),
        ),
      LocalMcpUnauthorized: () => Effect.succeed(HttpServerResponse.empty({ status: 403 })),
      LocalMcpAuthUnavailable: () => Effect.succeed(HttpServerResponse.empty({ status: 503 })),
      AppNotFound: () => Effect.succeed(HttpServerResponse.jsonUnsafe({ status: "unavailable" })),
      StorageError: () => Effect.succeed(HttpServerResponse.empty({ status: 503 })),
      AuthForbidden: () => Effect.succeed(HttpServerResponse.empty({ status: 403 })),
      AuthStorageError: () => Effect.succeed(HttpServerResponse.empty({ status: 503 })),
      SchemaError: () => Effect.succeed(HttpServerResponse.empty({ status: 400 })),
      HttpServerError: () => Effect.succeed(HttpServerResponse.empty({ status: 400 })),
      ElicitationResponseInvalid: () =>
        Effect.succeed(
          HttpServerResponse.jsonUnsafe(
            { error: "The answer does not match this form." },
            { status: 400 },
          ),
        ),
    }),
    Effect.map((response) =>
      response.pipe(
        HttpServerResponse.setHeader("cache-control", "no-store"),
        HttpServerResponse.setHeader("referrer-policy", "no-referrer"),
      ),
    ),
  );
