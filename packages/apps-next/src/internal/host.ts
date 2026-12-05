import { Context, Effect, Option } from "effect";
import { HttpServerRequest } from "effect/http";
import { CALL_HEADER, type HostCapabilities } from "../contract.ts";

/**
 * The loaded app's link to its host. A `Context.Reference`, so author code
 * that reads it (the app's address, accounts) carries no extra requirement.
 * Outside Executor (a plain test), `capabilities` is undefined.
 */
export interface HostContext {
  readonly capabilities: HostCapabilities | undefined;
  readonly appId: string;
  readonly appUrl: string;
}

/** The host's id for the call the app is running in when the host itself made it (a hook, a check). */
export const HostInvocation = Context.Reference<string | null>("apps/internal/HostInvocation", {
  defaultValue: () => null,
});

export const accountInvocation = Effect.gen(function* () {
  const hosted = yield* HostInvocation;
  if (hosted !== null) return hosted;
  const request = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest);
  if (Option.isNone(request)) return null;
  const header = request.value.headers[CALL_HEADER];
  if (header === undefined) return null;
  try {
    const parsed = JSON.parse(header) as { readonly invocation?: unknown };
    return typeof parsed.invocation === "string" ? parsed.invocation : null;
  } catch {
    return null;
  }
});

export const Host = Context.Reference<HostContext>("apps/internal/Host", {
  defaultValue: () => ({ capabilities: undefined, appId: "local", appUrl: "http://localhost" }),
});
