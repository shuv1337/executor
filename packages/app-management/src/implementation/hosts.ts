import { Config, Effect, FileSystem, Option, Path, Redacted, Schema } from "effect";
import { Flag } from "effect/cli";
import { hostedExecutorOrigin } from "@executor-js/sdk/core";
import {
  HostRequestFailed,
  KeyringLocked,
  LoginFailed,
  ToolInputInvalid,
  ToolsSignInRequired,
} from "../client-error.ts";
import {
  RegistryOrigin,
  forgetSession,
  mcpResource,
  rememberedHost,
  toolsSession,
} from "./node-auth.ts";

export interface LocalServer {
  readonly url: string;
  readonly token: Redacted.Redacted<string>;
}

export const hostFlag = Flag.String("host").pipe(
  Flag.withDescription(
    `Executor origin, such as ${hostedExecutorOrigin}. Defaults to EXECUTOR_HOST, then the host you signed in to last, then the local background Executor, which starts if needed`,
  ),
  Flag.withFallbackConfig(Config.String("EXECUTOR_HOST")),
  Flag.optional,
);

export const organizationFlag = Flag.String("organization").pipe(
  Flag.withDescription(
    "Hosted organization ID or slug, sent with each request. Required with a full-account EXECUTOR_ACCESS_TOKEN; after executor login the sign-in's own organization is used",
  ),
  Flag.optional,
);

const organizationRefused = () =>
  new ToolInputInvalid({
    message:
      "--organization works only with EXECUTOR_ACCESS_TOKEN or a sign-in to a hosted Executor, not with the local server or EXECUTOR_API_KEY.",
  });

export const namedHost = (flag: Option.Option<string>) =>
  Option.isSome(flag) ? Effect.succeed(flag) : rememberedHost;

const loopback = (origin: string) =>
  ["127.0.0.1", "localhost", "[::1]"].includes(new URL(origin).hostname);

export interface ToolsTarget<E = never> {
  readonly host: string;
  readonly url: string;
  readonly token: Effect.Effect<Redacted.Redacted<string>, E>;
  readonly local: boolean;
  readonly authKind?: "local" | "sign-in" | "access-token" | "api-key";
  readonly initialToken?: Redacted.Redacted<string>;
  readonly organization?: string;
  readonly refresh?: Effect.Effect<void>;
}

const localServers = new Map<string, LocalServer>();
const localServerKey = "local";

const cachedLocalServer = <E, R>(localServer: Effect.Effect<LocalServer, E, R>) => {
  const cached = localServers.get(localServerKey);
  return cached === undefined
    ? localServer.pipe(
        Effect.tap((server) =>
          Effect.sync(() => {
            localServers.set(localServerKey, server);
          }),
        ),
      )
    : Effect.succeed(cached);
};

export const toolsTarget = <E, R>(
  flag: Option.Option<string>,
  localServer: Effect.Effect<LocalServer, E, R> | undefined,
  options: { readonly fresh: boolean; readonly organization?: Option.Option<string> },
) =>
  Effect.gen(function* () {
    const target = (
      resolved: ToolsTarget<E | ToolsSignInRequired | HostRequestFailed | KeyringLocked>,
    ) => resolved;
    const organization = options.organization ?? Option.none();
    const named = Option.match(organization, {
      onNone: () => ({}),
      onSome: (organization) => ({ organization }),
    });
    const host = yield* namedHost(flag);
    if (Option.isNone(host)) {
      if (localServer === undefined) return yield* new ToolsSignInRequired({});
      if (Option.isSome(organization)) return yield* organizationRefused();
      const local = yield* cachedLocalServer(localServer);
      const services = yield* Effect.context<R>();
      return target({
        host: local.url,
        url: `${local.url}/mcp`,
        token: options.fresh
          ? localServer.pipe(
              Effect.map(({ token }) => token),
              Effect.provideContext(services),
            )
          : Effect.succeed(local.token),
        local: true,
        authKind: "local",
        ...(options.fresh
          ? {
              refresh: Effect.sync(() => {
                localServers.delete(localServerKey);
              }),
            }
          : {}),
      });
    }
    const origin = host.value;
    if (!Schema.is(RegistryOrigin)(origin)) return yield* new LoginFailed({ reason: "host" });
    const pasted = yield* Config.Redacted("EXECUTOR_ACCESS_TOKEN").pipe(Config.option);
    if (Option.isSome(pasted))
      return target({
        host: origin,
        url: yield* mcpResource(origin).pipe(
          Effect.mapError(() => new LoginFailed({ reason: "host" })),
        ),
        token: Effect.succeed(pasted.value),
        local: false,
        authKind: "access-token",
        initialToken: pasted.value,
        ...named,
      });
    const key = yield* Config.Redacted("EXECUTOR_API_KEY").pipe(Config.option);
    if (Option.isSome(key) && loopback(origin)) {
      if (Option.isSome(organization)) return yield* organizationRefused();
      return target({
        host: origin,
        url: `${origin}/mcp`,
        token: Effect.succeed(key.value),
        local: false,
        authKind: "api-key",
      });
    }
    const signedIn = (error: Effect.Error<ReturnType<typeof toolsSession>>) =>
      Schema.is(HostRequestFailed)(error) || Schema.is(KeyringLocked)(error)
        ? error
        : new ToolsSignInRequired({ host: origin });
    const session = yield* toolsSession(origin, options).pipe(Effect.mapError(signedIn));
    const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    return target({
      host: origin,
      url: Redacted.value(session).resource,
      token: toolsSession(origin, options).pipe(
        Effect.map((fresh) => Redacted.make(Redacted.value(fresh).accessToken)),
        Effect.mapError(signedIn),
        Effect.provideContext(services),
      ),
      local: false,
      authKind: "sign-in",
      initialToken: Redacted.make(Redacted.value(session).accessToken),
      ...named,
      refresh: forgetSession(origin),
    });
  });
