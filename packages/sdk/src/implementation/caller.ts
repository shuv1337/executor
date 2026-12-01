import type { Caller, CallerChannel } from "apps/contracts";

export const fallbackCaller = (
  actor: string | undefined,
  channel: CallerChannel = actor === undefined ? "workflow" : "api",
): Caller => ({
  kind: actor === undefined ? "system" : "human",
  subject: actor ?? null,
  issuer: null,
  email: null,
  organizationId: null,
  channel,
});

export const systemCaller = (
  channel: Extract<CallerChannel, "schedule" | "workflow" | "webhook">,
  actor: string | null | undefined,
  organizationId: string | null = null,
): Caller => ({
  kind: "system",
  subject: actor ?? null,
  issuer: null,
  email: null,
  organizationId,
  channel,
});
