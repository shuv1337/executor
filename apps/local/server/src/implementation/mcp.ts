import {
  GrantId,
  GrantForbidden,
  McpWhoami,
  grantAuthorization,
  grantEventAccess,
  grantRefusal,
  restrictMcpBackend,
  requestedMcpAddress,
  targetsAccount,
  namedToolMode,
  grantToolMode,
  unrecordedRefusal,
  untargetedLinkRefusal,
  type ApprovalMode,
  type Grant,
  type McpAddress,
  type ToolMode,
} from "@executor-js/mcp-auth";
import { Connection, ConnectionId, routerGrantRevision } from "@executor-js/mcp-auth/connections";
import { permitsApp } from "@executor-js/authorization";
import { localBearer, localMcpRequest } from "./auth.ts";
import type { ServerConfig } from "../contracts/config.ts";
import { LocalMcpAuthUnavailable, LocalMcpUnauthorized, type LocalMcpOAuth } from "./mcp-oauth.ts";
import {
  CurrentMcpExecution,
  makeMcp,
  refusedMcpRequest,
  type McpBackend,
  type McpDiscoveryBackend,
  type McpLimits,
} from "@executor-js/mcp";
import { recordCallDetails, type ToolCallCaller } from "@executor-js/sdk/tool-call-log";
import type { LocalToolCallLog } from "./tool-call-log.ts";

type NativeAppsOf = NonNullable<McpBackend<Error>["nativeApps"]>;
import { annotateSkillRead, executorIntro } from "@executor-js/app-templates/executor";
import {
  CurrentCaller,
  CurrentCallerConnectionRevision,
  ElicitationFailed,
  callerConnectionHeader,
  eventRelayUrl,
  resolveLinkedAccounts,
  AppId,
  type ApprovalRequestId,
  type VersionId,
  type Executor,
  type ToolCallResult,
  type ToolInvocationOptions,
  type ToolKind,
  type ToolName,
  type ToolResumeResult,
} from "@executor-js/sdk/core";
import type { Caller } from "apps/contracts";
import { appVersion, localActor, versionRequirementAccounts } from "./app-accounts.ts";
import { localOwner } from "./owners.ts";
import {
  appListOf,
  appsHostBackend,
  appsHostPlane,
  declaredEventTypes,
} from "@executor-js/apps-host";
import { withRequestLookups } from "@executor-js/apps-host/portable";
import { localAppsHostCalls } from "./apps-host.ts";
import { matchLocalRememberedApproval } from "./remembered-approvals.ts";
import { SqlClient } from "effect/sql";
import { Context, Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";

const LoggedMcpCall = Context.Reference<boolean>("local/LoggedMcpCall", {
  defaultValue: () => false,
});

const linkedAccountsOf = (
  sql: SqlClient.SqlClient,
  executor: Executor,
  input: { readonly app: AppId; readonly version?: VersionId | undefined },
) =>
  executor.apps.get({ app: input.app }).pipe(
    Effect.flatMap((app) => appVersion(executor, app, input.version)),
    Effect.flatMap((version) => versionRequirementAccounts(sql, executor, version)),
    Effect.map((accounts) => accounts.userLinks),
  );

const grantedBackend = (sql: SqlClient.SqlClient, executor: Executor, principal: string) =>
  ({
    findEventSubscription: (key) => executor.events.find({ ...key, principal }),
    subscribeEvent: ({ key, target, ...input }) =>
      executor.events.subscribe({
        ...input,
        target:
          target.app === null
            ? { owner: localOwner, app: null, event: null }
            : { app: target.app, event: target.event },
        key: { ...key, principal },
        subject: localActor,
      }),
    followEvent: ({ key, ...input }) =>
      executor.events.follow({
        ...input,
        ...key,
        owner: localOwner,
        principal,
        subject: localActor,
      }),
    unsubscribeEvent: ({ key }) => executor.events.unsubscribe({ ...key, principal }),
    eventDefinitions: () =>
      Effect.flatMap(appListOf(executor)({}), (apps) => declaredEventTypes(executor, apps)),
    listSkills: (input, options) => executor.skills.list(input, options),
    bundleSkills: (input, options) => executor.skills.bundle(input, options),
    readSkill: (input) => executor.skills.read(input),
    authorizeElicitation: () => Effect.void,
    listApps: (input = {}) => appListOf(executor)(input),
    listAccounts: (input) => linkedAccountsOf(sql, executor, input),
    listAccountsEach: (input) =>
      Effect.forEach(input.apps, (app) => Effect.result(linkedAccountsOf(sql, executor, { app }))),
    listTools: (input, options) => executor.tools.list(input, options),
    searchableTools: (input, options) => executor.tools.searchable(input, options),
    searchableKept: (inputs) => Effect.succeed(inputs.map(() => undefined)),
    searchTools: (input) => executor.tools.search(input),
    callTool: (input, options?: ToolInvocationOptions) => executor.tools.call(input, options),
    resumeInvocation: (request, response, options?: ToolInvocationOptions) =>
      executor.tools.resume({ requestId: request.requestId, response }, options),
  }) satisfies McpBackend<Error>;

export interface LocalMcpAccess {
  readonly grant: Grant;
  readonly clientId?: string;
  readonly connectionRevision?: string;
}

export const verifiedLocalAccess = (access: LocalMcpAccess) =>
  access.grant.target.kind === "mcp" &&
  access.grant.target.connection !== undefined &&
  (!access.connectionRevision || access.clientId === undefined)
    ? Effect.fail(new LocalMcpAuthUnavailable())
    : Effect.succeed(access);

const localMcpCaller = ({ grant, clientId }: LocalMcpAccess): Caller => {
  const connectionId = grant.target.kind === "mcp" ? grant.target.connection : undefined;
  return {
    kind: "agent",
    subject: localActor,
    issuer: null,
    email: null,
    organizationId: null,
    channel: "mcp",
    ...(clientId === undefined
      ? {}
      : {
          provenance: {
            trusted: false,
            clientId,
            ...(connectionId === undefined ? {} : { connectionId }),
          },
        }),
  };
};

const withAccess =
  (access: LocalMcpAccess) =>
  <A, E, R>(work: Effect.Effect<A, E, R>) =>
    work.pipe(
      Effect.provideService(CurrentCaller, localMcpCaller(access)),
      Effect.provideService(CurrentCallerConnectionRevision, access.connectionRevision),
    );

const scopedBackend = (
  sql: SqlClient.SqlClient,
  executor: Executor,
  grant: Grant,
): McpBackend<Error> => {
  const restricted = restrictMcpBackend<Error, never>(
    grantedBackend(sql, executor, grant.id),
    Effect.succeed(grant),
  );
  const accounts = (version: Effect.Success<ReturnType<typeof appVersion>>) =>
    Effect.gen(function* () {
      const authority = grantAuthorization(grant.policy);
      const {
        appLinks,
        userLinks: linked,
        permittedUserLinks,
      } = yield* versionRequirementAccounts(
        sql,
        executor,
        version,
        targetsAccount(authority, version.app.id),
      );
      const refusal = untargetedLinkRefusal(authority, version.app.id, linked);
      if (refusal !== undefined) return yield* new GrantForbidden({ refusal });
      return yield* resolveLinkedAccounts({
        app: version.app.id,
        version: version.version,
        appLinks,
        userLinks: permittedUserLinks,
      });
    });
  const resolved = <I extends { readonly app: AppId; readonly version?: VersionId | undefined }>(
    input: I,
    pinned: boolean,
  ) =>
    executor.apps.get({ app: input.app }).pipe(
      Effect.flatMap((app) => appVersion(executor, app, pinned ? input.version : undefined)),
      Effect.flatMap((version) =>
        accounts(version).pipe(
          Effect.tap((accounts) =>
            recordCallDetails({ version: version.version ?? undefined, accounts }),
          ),
        ),
      ),
      Effect.map((accounts) => ({ ...input, accounts })),
    );
  return {
    ...restricted,
    listSkills: (input, options) =>
      resolved(input, true).pipe(Effect.flatMap((input) => restricted.listSkills(input, options))),
    bundleSkills: (input, options) =>
      resolved(input, true).pipe(
        Effect.flatMap((input) => restricted.bundleSkills(input, options)),
      ),
    readSkill: (input) =>
      resolved(input, true).pipe(Effect.flatMap((input) => restricted.readSkill(input))),
    listTools: (input, options) =>
      resolved(input, false).pipe(Effect.flatMap((input) => restricted.listTools(input, options))),
    searchableTools: (input, options) =>
      resolved(input, false).pipe(
        Effect.flatMap((input) => restricted.searchableTools(input, options)),
      ),
    callTool: (input, options) =>
      resolved(input, false).pipe(Effect.flatMap((input) => restricted.callTool(input, options))),
  };
};

const composeBackend = <G extends Error>(
  sql: SqlClient.SqlClient,
  executor: Executor,
  initial: LocalMcpAccess,
  current: Effect.Effect<LocalMcpAccess, G>,
  origin?: string,
  log?: LocalToolCallLog,
): McpBackend<Error> => {
  const scoped = <A, E>(operation: (backend: McpBackend<Error>) => Effect.Effect<A, E>) =>
    Effect.flatMap(current, (access) =>
      operation(scopedBackend(sql, executor, access.grant)).pipe(withAccess(access)),
    );
  const local: McpBackend<Error> = {
    listSkills: (input, options) => scoped((b) => b.listSkills(input, options)),
    bundleSkills: (input, options) => scoped((b) => b.bundleSkills(input, options)),
    readSkill: (input) => scoped((b) => b.readSkill(input)),
    listApps: (input) => scoped((b) => b.listApps(input)),
    listAccounts: (input) => scoped((b) => b.listAccounts(input)),
    listAccountsEach: (input) => scoped((b) => b.listAccountsEach(input)),
    listTools: (input, options) => scoped((b) => b.listTools(input, options)),
    searchableTools: (input, options) => scoped((b) => b.searchableTools(input, options)),
    searchableKept: (inputs) => scoped((b) => b.searchableKept(inputs)),
    searchTools: (input) => scoped((b) => b.searchTools(input)),
    callTool: (input, options) => scoped((b) => b.callTool(input, options)),
    matchRememberedApproval: (pending) =>
      Effect.flatMap(current, (access) =>
        matchLocalRememberedApproval(sql, executor, access, pending),
      ),
    resumeInvocation: (request, response, options) =>
      scoped((b) => b.resumeInvocation(request, response, options)),
    authorizeElicitation: (input) =>
      current.pipe(
        Effect.mapError(
          (error) =>
            new ElicitationFailed({
              reason: Schema.is(LocalMcpAuthUnavailable)(error) ? "transport" : "forbidden",
            }),
        ),
        Effect.flatMap((access) =>
          scopedBackend(sql, executor, access.grant)
            .authorizeElicitation(input)
            .pipe(withAccess(access)),
        ),
      ),
    eventDefinitions: () => scoped((b) => b.eventDefinitions?.() ?? Effect.succeed([])),
    findEventSubscription: (key) => scoped((b) => b.findEventSubscription(key)),
    subscribeEvent: (input) => scoped((b) => b.subscribeEvent(input)),
    followEvent: (input) => scoped((b) => b.followEvent(input)),
    unsubscribeEvent: (input) => scoped((b) => b.unsubscribeEvent(input)),
  };
  const caller = Effect.map(CurrentMcpExecution, (execution): ToolCallCaller => ({
    source: "agent",
    sourceId: initial.grant.id,
    ...(execution === undefined ? {} : { execution }),
  }));
  const recordCall = <E, R>(
    input: { readonly app: AppId; readonly tool: ToolName; readonly kind?: ToolKind | undefined },
    work: Effect.Effect<ToolCallResult, E, R>,
  ) =>
    Effect.gen(function* () {
      if (log === undefined || (yield* LoggedMcpCall)) return yield* work;
      const logged = yield* log.call(
        yield* caller,
        input,
        work.pipe(Effect.provideService(LoggedMcpCall, true)),
      );
      return yield* logged.exit;
    });
  const recordResume = <E, R>(
    requestId: ApprovalRequestId,
    work: Effect.Effect<ToolResumeResult, E, R>,
  ) =>
    Effect.gen(function* () {
      if (log === undefined || (yield* LoggedMcpCall)) return yield* work;
      const logged = yield* log.resume(
        requestId,
        work.pipe(Effect.provideService(LoggedMcpCall, true)),
      );
      return yield* logged.exit;
    });
  const logged = (backend: McpBackend<Error>) =>
    log === undefined
      ? backend
      : {
          ...backend,
          callTool: (
            input: Parameters<typeof backend.callTool>[0],
            options?: ToolInvocationOptions,
          ) => recordCall(input, backend.callTool(input, options)),
          resumeInvocation: (
            request: Parameters<typeof backend.resumeInvocation>[0],
            response: Parameters<typeof backend.resumeInvocation>[1],
            options?: ToolInvocationOptions,
          ) =>
            recordResume(request.requestId, backend.resumeInvocation(request, response, options)),
        };
  if (appsHostPlane(executor) === undefined) return logged(local);
  const currentGrant = Effect.map(current, ({ grant }) => grant);
  const admit = (id: string) =>
    Effect.gen(function* () {
      const app = AppId.make(id);
      const grant = yield* currentGrant;
      const refusal = grantRefusal(grant);
      if (refusal !== undefined) return yield* new GrantForbidden({ refusal });
      if (!permitsApp(grantAuthorization(grant.policy), app))
        return yield* new GrantForbidden({ refusal: { reason: "app", app } });
    });
  const extended = appsHostBackend(executor, local, {
    ...localAppsHostCalls(current),
    recordCall,
    recordResume,
    ...(origin === undefined
      ? {}
      : {
          eventRelay: {
            url: (subscription: string) => eventRelayUrl(origin, subscription),
            admit,
            permitsEvent: (app, event) =>
              Effect.map(
                currentGrant,
                (grant) =>
                  grantRefusal(grant) === undefined &&
                  grantEventAccess(grant.policy, app, event) !== undefined,
              ),
          },
        }),
    admit,
  });
  const guarded = restrictMcpBackend(extended, currentGrant);
  return logged({
    ...extended,
    ...(guarded.nativeApps === undefined ? {} : { nativeApps: guarded.nativeApps }),
    ...(guarded.eventDefinitions === undefined
      ? {}
      : { eventDefinitions: guarded.eventDefinitions }),
    ...(guarded.resumeLostQuestion === undefined
      ? {}
      : { resumeLostQuestion: guarded.resumeLostQuestion }),
  });
};

export const localDiscoveryBackend = (
  source: Effect.Effect<McpBackend<Error>>,
  appsPlatform: boolean,
): McpDiscoveryBackend<Error> => ({
  listApps: (input) => Effect.flatMap(source, (b) => b.listApps(input)),
  listAccounts: (input) => Effect.flatMap(source, (b) => b.listAccounts(input)),
  listAccountsEach: (input) => Effect.flatMap(source, (b) => b.listAccountsEach(input)),
  listTools: (input, options) => Effect.flatMap(source, (b) => b.listTools(input, options)),
  searchableTools: (input, options) =>
    Effect.flatMap(source, (b) => b.searchableTools(input, options)),
  searchableKept: (inputs) => Effect.flatMap(source, (b) => b.searchableKept(inputs)),
  searchTools: (input) => Effect.flatMap(source, (b) => b.searchTools(input)),
  ...(appsPlatform
    ? {
        describeTool: (input: Parameters<NonNullable<McpBackend<Error>["describeTool"]>>[0]) =>
          Effect.flatMap(source, (b) => b.describeTool?.(input) ?? Effect.succeed(undefined)),
        acceptsUnlistedTools: (
          app: Parameters<NonNullable<McpBackend<Error>["acceptsUnlistedTools"]>>[0],
        ) => Effect.flatMap(source, (b) => b.acceptsUnlistedTools?.(app) ?? Effect.succeed(false)),
      }
    : {}),
});

type LocalBackend = McpBackend<Error> &
  Required<Pick<McpBackend<Error>, "startDiscovery" | "discoveryAuthority">>;

export const localMcpBackend = <G extends Error>(
  sql: SqlClient.SqlClient,
  executor: Executor,
  initial: LocalMcpAccess,
  current: Effect.Effect<LocalMcpAccess, G>,
  request?: {
    readonly origin: string;
    readonly log: LocalToolCallLog;
    readonly appsPlatform: boolean;
  },
): LocalBackend => {
  const backend = (access: LocalMcpAccess, source: Effect.Effect<LocalMcpAccess, G>) =>
    composeBackend(sql, executor, access, source, request?.origin, request?.log);
  const authorityOf = (access: LocalMcpAccess, purpose?: "routers") => {
    if (purpose !== "routers") return Effect.succeed(access.connectionRevision);
    if (access.grant.target.kind === "mcp" && access.grant.target.connection !== undefined)
      return Effect.map(verifiedLocalAccess(access), (verified) => verified.connectionRevision);
    return routerGrantRevision(access.grant).pipe(
      Effect.mapError(() => new LocalMcpAuthUnavailable()),
    );
  };
  return {
    ...backend(initial, current),
    startDiscovery: (purpose) =>
      Effect.gen(function* () {
        const access = yield* current;
        const authority = yield* authorityOf(access, purpose);
        return {
          authority,
          discovery: localDiscoveryBackend(
            Effect.succeed(backend(access, Effect.succeed(access))),
            request?.appsPlatform ?? false,
          ),
        };
      }),
    discoveryAuthority: (purpose) =>
      Effect.flatMap(current, (access) => authorityOf(access, purpose)),
  };
};

export const localMcp = (
  sql: SqlClient.SqlClient,
  executor: Executor,
  limits: McpLimits,
  config: ServerConfig,
  oauth: LocalMcpOAuth,
  appsPlatform: boolean,
  logFor: (grant: string) => Effect.Effect<LocalToolCallLog>,
  afterRouterInventory?: Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const RequestBackend = Context.Reference<LocalBackend>("local/McpBackend", {
      defaultValue: () => ({
        startDiscovery: () => Effect.fail(new LocalMcpUnauthorized()),
        discoveryAuthority: () => Effect.fail(new LocalMcpUnauthorized()),
        listSkills: () => Effect.fail(new LocalMcpUnauthorized()),
        bundleSkills: () => Effect.fail(new LocalMcpUnauthorized()),
        readSkill: () => Effect.fail(new LocalMcpUnauthorized()),
        listApps: () => Effect.fail(new LocalMcpUnauthorized()),
        listAccounts: () => Effect.fail(new LocalMcpUnauthorized()),
        listAccountsEach: () => Effect.fail(new LocalMcpUnauthorized()),
        listTools: () => Effect.fail(new LocalMcpUnauthorized()),
        searchableTools: () => Effect.fail(new LocalMcpUnauthorized()),
        searchableKept: () => Effect.fail(new LocalMcpUnauthorized()),
        searchTools: () => Effect.fail(new LocalMcpUnauthorized()),
        callTool: () => Effect.fail(new LocalMcpUnauthorized()),
        resumeInvocation: () => Effect.fail(new LocalMcpUnauthorized()),
        authorizeElicitation: () => Effect.fail(new ElicitationFailed({ reason: "forbidden" })),
        findEventSubscription: () => Effect.fail(new LocalMcpUnauthorized()),
        subscribeEvent: () => Effect.fail(new LocalMcpUnauthorized()),
        followEvent: () => Effect.fail(new LocalMcpUnauthorized()),
        unsubscribeEvent: () => Effect.fail(new LocalMcpUnauthorized()),
      }),
    });
    const Caller = Context.Reference<string | undefined>("local/McpCaller", {
      defaultValue: () => undefined,
    });
    const caller = Effect.flatMap(Caller, (grant) =>
      grant === undefined
        ? Effect.die("MCP request has no authenticated grant")
        : Effect.succeed(grant),
    );
    const Mode = Context.Reference<ApprovalMode | undefined>("local/McpMode", {
      defaultValue: () => undefined,
    });
    const mode = Effect.flatMap(Mode, (mode) =>
      mode === undefined
        ? Effect.die("MCP request has no authenticated approval mode")
        : Effect.succeed(mode),
    );
    const RequestToolMode = Context.Reference<ToolMode | undefined>("local/McpToolMode", {
      defaultValue: () => undefined,
    });
    const toolMode = Effect.flatMap(RequestToolMode, (mode) =>
      mode === undefined
        ? Effect.die("MCP request has no authenticated tool mode")
        : Effect.succeed(mode),
    );
    const host = yield* makeMcp({
      eventStreams: true,
      browser: {
        url: (address) =>
          Effect.map(caller, (caller) => {
            const url = new URL(`/mcp/approve/${address.requestId}`, oauth.origin);
            url.searchParams.set("sessionId", address.sessionId);
            url.searchParams.set("grantId", caller);
            if (address.mode !== undefined) url.searchParams.set("mode", address.mode);
            return url.toString();
          }),
      },
      backend: {
        startDiscovery: (purpose) =>
          Effect.flatMap(RequestBackend, (b) => b.startDiscovery(purpose)),
        discoveryAuthority: (purpose) =>
          Effect.flatMap(RequestBackend, (b) => b.discoveryAuthority(purpose)),
        listSkills: (input, options) =>
          Effect.flatMap(RequestBackend, (b) => b.listSkills(input, options)),
        bundleSkills: (input, options) =>
          Effect.flatMap(RequestBackend, (b) => b.bundleSkills(input, options)),
        readSkill: (input) => Effect.flatMap(RequestBackend, (b) => b.readSkill(input)),
        ...localDiscoveryBackend(RequestBackend, appsPlatform),
        eventDefinitions: () =>
          Effect.flatMap(RequestBackend, (b) => b.eventDefinitions?.() ?? Effect.succeed([])),
        ...(appsPlatform
          ? {
              nativeApps: {
                declared: Effect.flatMap(
                  RequestBackend,
                  (b) => b.nativeApps?.declared ?? Effect.succeed([]),
                ),
                visible: Effect.flatMap(
                  RequestBackend,
                  (b) => b.nativeApps?.visible ?? Effect.succeed(new Set<string>()),
                ),
                readPage: (input: { readonly slug: string; readonly uri: string }) =>
                  Effect.flatMap(
                    RequestBackend,
                    (b) => b.nativeApps?.readPage(input) ?? Effect.succeed(undefined),
                  ),
                served: Effect.flatMap(
                  RequestBackend,
                  (b) => b.nativeApps?.served ?? Effect.succeed([]),
                ),
                resources: Effect.flatMap(
                  RequestBackend,
                  (b) => b.nativeApps?.resources ?? Effect.succeed([]),
                ),
                resourceTemplates: Effect.flatMap(
                  RequestBackend,
                  (b) => b.nativeApps?.resourceTemplates ?? Effect.succeed([]),
                ),
                prompts: Effect.flatMap(
                  RequestBackend,
                  (b) => b.nativeApps?.prompts ?? Effect.succeed([]),
                ),
                readResource: (input: Parameters<NativeAppsOf["readResource"]>[0]) =>
                  Effect.flatMap(
                    RequestBackend,
                    (b) => b.nativeApps?.readResource(input) ?? Effect.succeed(undefined),
                  ),
                getPrompt: (input: Parameters<NativeAppsOf["getPrompt"]>[0]) =>
                  Effect.flatMap(
                    RequestBackend,
                    (b) => b.nativeApps?.getPrompt(input) ?? Effect.succeed(undefined),
                  ),
                complete: (input: Parameters<NativeAppsOf["complete"]>[0]) =>
                  Effect.flatMap(
                    RequestBackend,
                    (b) => b.nativeApps?.complete(input) ?? Effect.succeed(undefined),
                  ),
              },
            }
          : {}),
        resumeLostQuestion: (caller, requestId) =>
          Effect.flatMap(
            RequestBackend,
            (b) => b.resumeLostQuestion?.(caller, requestId) ?? Effect.succeed(undefined),
          ),
        callTool: (input, options) =>
          Effect.flatMap(RequestBackend, (b) => b.callTool(input, options)),
        matchRememberedApproval: (pending) =>
          Effect.flatMap(
            RequestBackend,
            (b) => b.matchRememberedApproval?.(pending) ?? Effect.succeed(undefined),
          ),
        resumeInvocation: (request, response, options) =>
          Effect.flatMap(RequestBackend, (b) => b.resumeInvocation(request, response, options)),
        authorizeElicitation: (input) =>
          Effect.flatMap(RequestBackend, (b) => b.authorizeElicitation(input)),
        findEventSubscription: (key) =>
          Effect.flatMap(RequestBackend, (b) => b.findEventSubscription(key)),
        subscribeEvent: (input) => Effect.flatMap(RequestBackend, (b) => b.subscribeEvent(input)),
        followEvent: (input) => Effect.flatMap(RequestBackend, (b) => b.followEvent(input)),
        unsubscribeEvent: (input) =>
          Effect.flatMap(RequestBackend, (b) => b.unsubscribeEvent(input)),
        ...(afterRouterInventory === undefined ? {} : { afterRouterInventory }),
      },
      caller,
      mode,
      toolMode,
      instructions: executorIntro,
      limits,
      annotateSkillRead,
    });
    const authorized = (
      authorization: string | undefined,
      headers: Headers,
      address: McpAddress,
      named: ToolMode | undefined,
    ) =>
      Effect.gen(function* () {
        const calling = headers.get(callerConnectionHeader);
        if (
          calling !== null &&
          (!Schema.is(ConnectionId)(calling) ||
            (address.connection !== undefined && calling !== address.connection))
        )
          return yield* new GrantForbidden({ refusal: { reason: "calling_connection" } });
        if (localBearer(config, authorization)) {
          if (calling !== null)
            return yield* new GrantForbidden({ refusal: { reason: "calling_connection" } });
          const refusal = unrecordedRefusal(address);
          if (refusal !== undefined) return yield* new GrantForbidden({ refusal });
          return {
            grant: {
              id: GrantId.make("local-administrator"),
              policy: { kind: "all" as const },
              target: {
                kind: "mcp" as const,
                mode: address.mode,
                ...(named === undefined ? {} : { toolMode: named }),
              },
            },
          } satisfies LocalMcpAccess;
        }
        const access = yield* oauth.authenticate(headers).pipe(Effect.flatMap(verifiedLocalAccess));
        const { grant } = access;
        if (
          calling !== null &&
          (grant.target.kind !== "mcp" || grant.target.connection !== calling)
        )
          return yield* new GrantForbidden({ refusal: { reason: "calling_connection" } });
        const refusal = grantRefusal(grant);
        if (refusal !== undefined) return yield* new GrantForbidden({ refusal });
        return access;
      });
    const refusals = {
      AuthForbidden: refusedMcpRequest,
      GrantForbidden: refusedMcpRequest,
      LocalMcpUnauthorized: () => oauth.challenge,
      LocalMcpAuthUnavailable: refusedMcpRequest,
    } as const;
    const http = Effect.gen(function* () {
      const request = yield* localMcpRequest(config.port, config.browserOrigin);
      const url = new URL(request.url, oauth.origin);
      const address = requestedMcpAddress(url);
      if (address === undefined) return oauth.invalidAddress;
      const current = authorized(
        request.headers.authorization,
        new Headers(request.headers),
        address,
        namedToolMode(url),
      );
      const access = yield* current;
      const { grant } = access;
      const backend = localMcpBackend(sql, executor, access, current, {
        origin: oauth.origin,
        log: yield* logFor(grant.id),
        appsPlatform,
      });
      return yield* host.http.pipe(
        withAccess(access),
        appsPlatform ? withRequestLookups : (effect) => effect,
        Effect.provideService(RequestBackend, backend),
        Effect.provideService(Caller, grant.id),
        Effect.provideService(Mode, grant.target.kind === "mcp" ? grant.target.mode : undefined),
        Effect.provideService(
          RequestToolMode,
          grant.target.kind === "mcp" ? grantToolMode(grant.target) : undefined,
        ),
      );
    }).pipe(Effect.catchTags(refusals));
    const whoami = Effect.gen(function* () {
      const request = yield* localMcpRequest(config.port, config.browserOrigin);
      const url = new URL(request.url, oauth.origin);
      const address = requestedMcpAddress(url);
      if (address === undefined) return oauth.invalidAddress;
      const { grant } = yield* authorized(
        request.headers.authorization,
        new Headers(request.headers),
        address,
        namedToolMode(url),
      );
      if (grant.target.kind !== "mcp") return yield* new LocalMcpUnauthorized();
      const target = grant.target;
      const apps = grant.policy.kind === "tools" ? grant.policy.apps.length : 0;
      const connection =
        target.connection === undefined
          ? undefined
          : (yield* oauth.connections.list.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Connection))),
              Effect.mapError(() => new LocalMcpAuthUnavailable()),
            )).find((item) => item.id === target.connection);
      if (target.connection !== undefined && connection === undefined)
        return yield* new LocalMcpUnauthorized();
      return HttpServerResponse.jsonUnsafe(
        Schema.encodeSync(McpWhoami)({
          organization: null,
          access:
            connection !== undefined
              ? { kind: "connection", id: connection.id, name: connection.name, apps }
              : grant.policy.kind === "tools"
                ? { kind: "tools", apps }
                : { kind: "all" },
          mode: target.mode,
          toolMode: grantToolMode(target),
        }),
        { headers: { "cache-control": "no-store" } },
      );
    }).pipe(Effect.catchTags(refusals));
    return {
      http,
      whoami,
      approvals: host.approvals,
    };
  });
