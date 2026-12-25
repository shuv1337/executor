import { Effect, Schema } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { StorageError, RequestInvalid, type Executor } from "@executor-js/sdk/core";
import { ApprovalResponse, approvalElicitation } from "apps/contracts";
import { BrowserApprovalView } from "@executor-js/mcp/browser";
import { DashboardApi } from "../contracts/dashboard.ts";
import type { ServerConfig } from "../contracts/config.ts";
import type { LocalAuth } from "./auth.ts";
import { browserOnly } from "./dashboard.ts";
import type { SqlClient } from "effect/sql";
import { callerAccounts, localActor } from "./app-accounts.ts";

export const localScheduleHandlers = (
  executor: Executor,
  sql: SqlClient.SqlClient,
  config: ServerConfig,
  auth: LocalAuth,
) =>
  HttpApiBuilder.group(DashboardApi, "schedules", (handlers) =>
    handlers
      .handle("list", ({ params }) => executor.schedules.list(params))
      .handle("definitions", ({ params }) =>
        executor.apps.get(params).pipe(
          Effect.flatMap((app) => callerAccounts(sql, executor, app)),
          Effect.flatMap((accounts) =>
            executor.schedules.definitions({ ...params, accounts, actor: localActor }),
          ),
        ),
      )

      .handle("configure", ({ params, payload: { scope, ...settings } }) =>
        Effect.gen(function* () {
          const resolved =
            scope ?? (yield* executor.schedules.scope({ ...params, actor: localActor }));
          return yield* executor.schedules.configure({
            ...params,
            ...settings,
            ...(resolved === "app" ? {} : { actor: localActor }),
          });
        }),
      )
      .handle("runNow", ({ params, query }) =>
        Effect.gen(function* () {
          const scope =
            query.scope ?? (yield* executor.schedules.scope({ ...params, actor: localActor }));
          const copy = yield* executor.schedules.copy({
            ...params,
            ...(scope === "app" ? {} : { actor: localActor }),
          });
          return yield* executor.schedules.runNow({ ...params, copy: copy.id });
        }),
      )
      .handle("update", ({ params, payload }) =>
        executor.schedules.update({ ...params, ...payload }),
      )
      .handle("runCopy", ({ params }) => executor.schedules.runNow(params))
      .handle("remove", ({ params }) => executor.schedules.remove(params))
      .handle("runs", ({ query }) => executor.schedules.runs(query))
      .handle("approval", ({ params }) =>
        Effect.gen(function* () {
          yield* browserOnly(config, auth);
          const review = yield* executor.schedules.review(params);
          if (review.status === "terminal")
            return {
              status: "unavailable" as const,
              reason: review.reason,
              ...(review.expiresAt === undefined ? {} : { expiresAt: review.expiresAt }),
            };
          const app = yield* executor.apps.get({ app: review.run.app });
          return yield* Schema.decodeUnknownEffect(BrowserApprovalView)({
            status: "pending",
            appName: app.name,
            request: {
              status: "approval-required",
              requestId: review.run.requestId,
              invocation: review.invocation,
              elicitation: approvalElicitation(review.invocation.tool, review.invocation.input),
              expiresAt: review.expiresAt,
            },
          }).pipe(Effect.mapError(() => new StorageError()));
        }).pipe(
          Effect.catchTag("ScheduleNotFound", () =>
            Effect.succeed({ status: "unavailable" as const }),
          ),
        ),
      )
      .handle("answer", ({ params, payload }) =>
        Effect.gen(function* () {
          yield* browserOnly(config, auth);
          const response = yield* Schema.decodeUnknownEffect(ApprovalResponse)(
            payload.response,
          ).pipe(Effect.mapError(() => new RequestInvalid()));
          yield* executor.schedules.answer({
            ...params,
            action: response.action === "accept" ? "accept" : "decline",
          });
          return { status: "answered" as const };
        }).pipe(
          Effect.catchTag("ScheduleNotFound", () =>
            Effect.succeed({ status: "unavailable" as const }),
          ),
        ),
      ),
  );
