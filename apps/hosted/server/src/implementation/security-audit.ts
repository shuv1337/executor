import { currentRequestSpan } from "@executor-js/telemetry/http";
import type { AccountId, AppId } from "@executor-js/sdk/core";
import { Cause, Context, Effect, Exit, Option } from "effect";
import { HttpServerRequest } from "effect/http";
import { CurrentUserId } from "../contracts/auth.ts";
import { CurrentOrganization } from "../contracts/organization.ts";
import type { SecurityAuditAction, SecurityAuditEvent } from "../contracts/security-audit.ts";

const copied = [
  "auth.failure.reason",
  "geo.country.iso_code",
  "cloudflare.asn",
  "cloudflare.as_organization",
  "auth.credential.kind",
  "auth.credential.id",
  "auth.impersonated_by",
] as const;

export const recordSecurityAudit = (event: SecurityAuditEvent) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<never>();
    const request = Context.getOption(context, HttpServerRequest.HttpServerRequest);
    const organization =
      event.organization ??
      Option.getOrUndefined(
        Option.map(
          Context.getOption(context, CurrentOrganization),
          (current) => current.organization,
        ),
      );
    const user = event.user ?? Context.get(context, CurrentUserId);
    const span = yield* currentRequestSpan;
    const annotations: Record<string, string | number> = {
      "audit.action": event.action,
      "audit.outcome": event.outcome,
    };
    if (event.target !== undefined) {
      annotations["audit.target.kind"] = event.target.kind;
      if (event.target.id !== undefined) annotations["audit.target.id"] = event.target.id;
    }
    if (event.failure !== undefined) annotations["audit.failure"] = event.failure;
    for (const [key, value] of Object.entries(event.detail ?? {}))
      annotations[`audit.${key}`] = value;
    if (user !== undefined) annotations["executor.user.id"] = user;
    if (organization !== undefined) annotations["executor.organization.id"] = organization;
    const address = Option.flatMap(request, (request) => request.remoteAddress);
    if (Option.isSome(address)) annotations["client.address"] = address.value;
    if (Option.isSome(span))
      for (const key of copied) {
        const value = span.value.attributes.get(key);
        if (typeof value === "string" || typeof value === "number") annotations[key] = value;
      }
    yield* Effect.logInfo("security.audit").pipe(Effect.annotateLogs(annotations));
  });

const reportedAppLinkRefusals = new Map<string, string>();
export const recordAppLinkCreatorRefusal = (link: {
  readonly app: AppId;
  readonly id: AccountId;
  readonly requirement: string;
  readonly creatorRefusal: string;
}) =>
  Effect.suspend(() => {
    const key = JSON.stringify([link.app, link.requirement, link.id]);
    const previous = reportedAppLinkRefusals.get(key);
    reportedAppLinkRefusals.delete(key);
    reportedAppLinkRefusals.set(key, link.creatorRefusal);
    if (previous === link.creatorRefusal) return Effect.void;
    if (reportedAppLinkRefusals.size > 4096) {
      const oldest = reportedAppLinkRefusals.keys().next().value;
      if (oldest !== undefined) reportedAppLinkRefusals.delete(oldest);
    }
    return recordSecurityAudit({
      action: "app_account.use_refused",
      outcome: "failure",
      target: { kind: "account", id: link.id },
      detail: {
        app: link.app,
        requirement: link.requirement,
        reason: "creator_not_admin_or_owner",
      },
    });
  });

export const audited =
  <A>(
    action: SecurityAuditAction,
    target: { readonly kind: string; readonly id: (value: A) => string | undefined },
    detail?: Readonly<Record<string, string>> | (() => Readonly<Record<string, string>>),
    succeeded?: (value: A) => Readonly<Record<string, string>>,
  ) =>
  <E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.onExit(effect, (exit) => {
      const ended = typeof detail === "function" ? detail() : detail;
      return recordSecurityAudit({
        action,
        outcome: Exit.isSuccess(exit)
          ? "success"
          : Cause.hasInterruptsOnly(exit.cause)
            ? "interrupted"
            : "failure",
        target: { kind: target.kind, id: Exit.isSuccess(exit) ? target.id(exit.value) : undefined },
        detail:
          Exit.isSuccess(exit) && succeeded !== undefined
            ? { ...ended, ...succeeded(exit.value) }
            : ended,
      });
    });

export class CommittedAudits extends Context.Service<
  CommittedAudits,
  { readonly pending: SecurityAuditEvent[] }
>()("hosted/CommittedAudits") {}

export const recordSecurityAuditOnCommit = (event: SecurityAuditEvent) =>
  Effect.flatMap(
    Effect.serviceOption(CommittedAudits),
    Option.match({
      onNone: () => recordSecurityAudit(event),
      onSome: (audits) =>
        Effect.sync(() => {
          audits.pending.push(event);
        }),
    }),
  );

export const withCommittedAudits = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const audits = { pending: [] as SecurityAuditEvent[] };
    return effect.pipe(
      Effect.provideService(CommittedAudits, audits),
      Effect.tap(() => Effect.forEach(audits.pending, recordSecurityAudit, { discard: true })),
    );
  });
