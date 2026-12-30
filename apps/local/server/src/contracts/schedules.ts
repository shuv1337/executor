import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import {
  AccountScope,
  AppId,
  AppSchedule,
  ScheduleSettings,
  ScheduleApprovalMode,
  ListedScheduledRun,
  ScheduledRunId,
  ScheduledRunsQuery,
  scheduledRunsDescription,
  ScheduleErrors,
  ScheduleId,
  ScheduleName,
} from "@executor-js/sdk/core";
import {
  BrowserApprovalView,
  BrowserApprovalAcknowledgement,
  BrowserApprovalAnswer,
} from "@executor-js/mcp/browser";

const app = { app: AppId };
const schedule = { ...app, name: ScheduleName };
const copy = { ...schedule, copy: ScheduleId };
const prefix = "/dashboard/api";

const scopeRule =
  'scope "app" is the app declaration\'s one schedule, which runs without a caller with the app\'s linked accounts; scope "user" is your own copy of a user declaration. Without scope, the schedule saved under the name decides; with none saved, the app\'s declaration; otherwise user. When both the app schedule and your copy are saved under the name, the call fails with ScheduleScopeRequired: retry with scope.';

export const DashboardSchedules = HttpApiGroup.make("schedules")
  .add(
    HttpApiEndpoint.get("list", `${prefix}/apps/:app/schedules`, {
      params: app,
      success: Schema.Array(ScheduleSettings),
      error: ScheduleErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("definitions", `${prefix}/apps/:app/schedules/definitions`, {
      params: app,
      success: Schema.Array(AppSchedule),
      error: ScheduleErrors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("configure", `${prefix}/apps/:app/schedules/:name`, {
      params: schedule,
      payload: Schema.Struct({
        enabled: Schema.Boolean,
        approvalMode: Schema.optional(ScheduleApprovalMode),

        scope: Schema.optional(AccountScope),
      }),
      success: ScheduleSettings,
      error: ScheduleErrors,
    }).annotate(
      OpenApi.Description,
      `Enable or pause a schedule by name, or set its approval mode. ${scopeRule}`,
    ),
  )
  .add(
    HttpApiEndpoint.post("runNow", `${prefix}/apps/:app/schedules/:name/run`, {
      params: schedule,
      query: { scope: Schema.optional(AccountScope) },
      success: ScheduleSettings,
      error: ScheduleErrors,
    }).annotate(OpenApi.Description, `Start an enabled schedule's run now, by name. ${scopeRule}`),
  )
  .add(
    HttpApiEndpoint.patch("update", `${prefix}/apps/:app/schedules/:name/copies/:copy`, {
      params: copy,
      payload: Schema.Struct({
        enabled: Schema.Boolean,
        approvalMode: Schema.optional(ScheduleApprovalMode),
      }),
      success: ScheduleSettings,
      error: ScheduleErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("runCopy", `${prefix}/apps/:app/schedules/:name/copies/:copy/run`, {
      params: copy,
      success: ScheduleSettings,
      error: ScheduleErrors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("remove", `${prefix}/apps/:app/schedules/:name/copies/:copy`, {
      params: copy,
      success: ScheduleSettings,
      error: ScheduleErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("runs", `${prefix}/scheduled-runs`, {
      query: ScheduledRunsQuery.fields,
      success: Schema.Array(ListedScheduledRun),
      error: ScheduleErrors,
    }).annotate(OpenApi.Description, scheduledRunsDescription),
  )
  .add(
    HttpApiEndpoint.get("approval", `${prefix}/scheduled-runs/:run/approval`, {
      params: { run: ScheduledRunId },
      success: BrowserApprovalView,
      error: ScheduleErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("answer", `${prefix}/scheduled-runs/:run/approval`, {
      params: { run: ScheduledRunId },
      payload: BrowserApprovalAnswer,
      success: BrowserApprovalAcknowledgement,
      error: ScheduleErrors,
    }),
  );
