import { ConnectionAccountUnlinked } from "./app-accounts.ts";

import { Context, Effect, Schema } from "effect";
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
  type ScheduleAuthority,
} from "@executor-js/sdk/contracts";
import {
  BrowserApprovalView,
  BrowserApprovalAcknowledgement,
  BrowserApprovalAnswer,
} from "@executor-js/mcp/browser";
import {
  OrganizationReference,
  OrganizationForbidden,
  RequireOrganization,
} from "./organization.ts";
import { BrowserSessionOnly, Forbidden } from "./auth.ts";

export class ScheduledAuthority extends Context.Service<
  ScheduledAuthority,
  (target: ScheduleAuthority) => Effect.Effect<void, Error>
>()("hosted/ScheduledAuthority") {}
export class ScheduleWakeup extends Context.Service<ScheduleWakeup, Effect.Effect<void>>()(
  "hosted/ScheduleWakeup",
) {}
const organization = { organization: OrganizationReference };
const app = { ...organization, app: AppId };
const schedule = { ...app, name: ScheduleName };
const copy = { ...schedule, copy: ScheduleId };
const prefix = "/api/organizations/:organization";
const errors = [
  ...ScheduleErrors,
  ConnectionAccountUnlinked,
  OrganizationForbidden,
  Forbidden,
] as const;

const scopeRule =
  "scope \"app\" is the app declaration's one schedule, which runs without a caller with the app's linked accounts; scope \"user\" is the caller's own copy of a user declaration. Without scope, the schedule saved under the name decides; with none saved, the app's declaration; otherwise user. When both the app schedule and the caller's copy are saved under the name, the call fails with ScheduleScopeRequired: retry with scope.";

export const HostedSchedules = HttpApiGroup.make("schedules")
  .add(
    HttpApiEndpoint.get("list", `${prefix}/apps/:app/schedules`, {
      params: app,
      success: Schema.Array(ScheduleSettings),
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.get("definitions", `${prefix}/apps/:app/schedules/definitions`, {
      params: app,
      success: Schema.Array(AppSchedule),
      error: errors,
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
      error: errors,
    }).annotate(
      OpenApi.Description,
      `Enable or pause a schedule by name, or set its approval mode. ${scopeRule} Only the app's managers configure an app schedule.`,
    ),
  )
  .add(
    HttpApiEndpoint.post("runNow", `${prefix}/apps/:app/schedules/:name/run`, {
      params: schedule,
      query: { scope: Schema.optional(AccountScope) },
      success: ScheduleSettings,
      error: errors,
    }).annotate(
      OpenApi.Description,
      `Start an enabled schedule's run now, by name. ${scopeRule} Only the app's managers run an app schedule.`,
    ),
  )
  .add(
    HttpApiEndpoint.patch("update", `${prefix}/apps/:app/schedules/:name/copies/:copy`, {
      params: copy,
      payload: Schema.Struct({
        enabled: Schema.Boolean,
        approvalMode: Schema.optional(ScheduleApprovalMode),
      }),
      success: ScheduleSettings,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.post("runCopy", `${prefix}/apps/:app/schedules/:name/copies/:copy/run`, {
      params: copy,
      success: ScheduleSettings,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("remove", `${prefix}/apps/:app/schedules/:name/copies/:copy`, {
      params: copy,
      success: ScheduleSettings,
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.get("runs", `${prefix}/scheduled-runs`, {
      params: organization,
      query: ScheduledRunsQuery.fields,
      success: Schema.Array(ListedScheduledRun),
      error: errors,
    }).annotate(OpenApi.Description, scheduledRunsDescription),
  )
  .add(
    HttpApiEndpoint.get("approval", `${prefix}/scheduled-runs/:run/approval`, {
      params: { ...organization, run: ScheduledRunId },
      success: BrowserApprovalView,
      error: errors,
    }).annotate(BrowserSessionOnly, true),
  )
  .add(
    HttpApiEndpoint.post("answer", `${prefix}/scheduled-runs/:run/approval`, {
      params: { ...organization, run: ScheduledRunId },
      payload: BrowserApprovalAnswer,
      success: BrowserApprovalAcknowledgement,
      error: errors,
    }).annotate(BrowserSessionOnly, true),
  )
  .middleware(RequireOrganization);
