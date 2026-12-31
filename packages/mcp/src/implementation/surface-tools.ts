import { Cause, Context, Effect, ErrorReporter, Result, Schema } from "effect";
import { McpSchema, McpServer } from "effect/ai";
import type { HttpServerRequest } from "effect/http";
import { ElicitationResponseInvalid } from "../contracts/interactions.ts";
import { CurrentCallerSession, type McpBackend } from "../contracts/backend.ts";
import { BrowserExecutionResult } from "../contracts/browser-tools.ts";
import { NativeElicitationFailed } from "../contracts/elicitation.ts";
import {
  CatalogUnavailable,
  ExecutionRejected,
  McpExecutionResult,
  SearchToolResult,
} from "../contracts/execute.ts";
import { executionResultContent } from "../contracts/media.ts";
import { clientFamilyOfName, type ToolMode } from "../contracts/tool-mode.ts";
import {
  appDetails,
  builtinToolNames,
  decodeDirectCursor,
  directPage,
  directTool,
  exposes,
  indexDescription,
  instructionsFor,
  layoutOf,
  resolveDirect,
  resolveRouter,
  routerTool,
  surfaceLimits,
  type CatalogRead,
  type Layout,
  surfaceApps,
  type Resolved,
  type SurfaceApp,
} from "./tool-surface.ts";

export interface SurfaceRequest {
  readonly toolMode: ToolMode;
  readonly apps: Effect.Effect<ReadonlyArray<SurfaceApp>, Error>;
  readonly read: CatalogRead;
}

export const CurrentSurfaceRequest = Context.Reference<SurfaceRequest | undefined>(
  "@executor-js/mcp/CurrentSurfaceRequest",
  { defaultValue: () => undefined },
);

interface Surface {
  readonly toolMode: ToolMode;
  readonly read: CatalogRead;
  readonly layout: Exclude<Layout, { readonly kind: "legacy" }>;
  readonly apps: ReadonlyArray<SurfaceApp>;
}

const surfaceOf = (
  state: SurfaceRequest | undefined,
): Effect.Effect<Surface | undefined, Error, McpSchema.McpRequestContext> =>
  Effect.gen(function* () {
    if (state === undefined || state.toolMode === "legacy") return undefined;
    const { clientInfo } = yield* McpSchema.McpRequestContext;
    const family = clientFamilyOfName(clientInfo?.name ?? "");
    if (layoutOf(state.toolMode, family, 1).kind === "legacy") return undefined;
    const apps = yield* state.apps;
    const layout = layoutOf(state.toolMode, family, apps.length);
    return layout.kind === "legacy"
      ? undefined
      : { toolMode: state.toolMode, read: state.read, layout, apps };
  });

const currentSurface = Effect.flatMap(CurrentSurfaceRequest, surfaceOf);

export const SurfaceInput = Schema.Record(Schema.String, Schema.Json);
export const SurfaceResult = Schema.Union([
  BrowserExecutionResult,
  McpExecutionResult,
  SearchToolResult,
]);
export const SurfaceFailure = Schema.Union([
  ExecutionRejected,
  CatalogUnavailable,
  NativeElicitationFailed,
  ElicitationResponseInvalid,
]);

export type SurfaceDispatch = (
  resolved: Resolved,
  input: typeof SurfaceInput.Type,
) => Effect.Effect<
  typeof SurfaceResult.Type,
  typeof SurfaceFailure.Type,
  HttpServerRequest.HttpServerRequest | McpSchema.McpRequestContext
>;

const decodeInput = Schema.decodeUnknownEffect(SurfaceInput);
const encodeResult = Schema.encodeEffect(Schema.toCodecJson(SurfaceResult));
const encodeFailure = Schema.encodeEffect(Schema.toCodecJson(SurfaceFailure));
const decodeCallResult = Schema.decodeUnknownEffect(McpSchema.CallToolResult);
const isSurfaceFailure = Schema.is(SurfaceFailure);
const internalMessage = "Tool execution failed due to an internal server error.";

const errorResult = (
  content: McpSchema.CallToolResult["content"],
  info: McpSchema.ToolErrorInfo,
): McpSchema.CallToolResult =>
  new McpSchema.CallToolResult({
    isError: true,
    content,
    _meta: { [McpSchema.TOOL_ERROR_META_KEY]: info },
  });

const failureResult = (failure: typeof SurfaceFailure.Type) => {
  const info: McpSchema.ToolErrorInfo = { kind: "failure", tag: failure._tag };
  return failure.message !== ""
    ? Effect.succeed(errorResult([{ type: "text", text: failure.message }], info))
    : Effect.map(encodeFailure(failure), (encoded) =>
        errorResult([{ type: "text", text: JSON.stringify(encoded) }], info),
      );
};

const internalResult = (cause: Cause.Cause<unknown>) =>
  Effect.logError(cause).pipe(
    Effect.andThen(ErrorReporter.report(cause)),
    Effect.as(errorResult([{ type: "text", text: internalMessage }], { kind: "internal" })),
  );

const toolResult = <R>(
  work: Effect.Effect<typeof SurfaceResult.Type, typeof SurfaceFailure.Type, R>,
): Effect.Effect<McpSchema.CallToolResult, never, R> =>
  work.pipe(
    Effect.flatMap(encodeResult),
    Effect.flatMap((encoded) => decodeCallResult(executionResultContent(encoded))),
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
      const failure = Cause.findFail(cause);
      return Result.isSuccess(failure) && isSurfaceFailure(failure.success.error)
        ? Effect.catchCause(failureResult(failure.success.error), internalResult)
        : internalResult(cause);
    }),
  ) as Effect.Effect<McpSchema.CallToolResult, never, R>;

const ownsName = (name: string) => !name.includes(".") && !builtinToolNames.includes(name);

const rememberedSurfaceAliases = () => {
  const sessions = new Map<string, Map<string, SurfaceApp>>();
  const forSession = (session: string) => {
    const existing = sessions.get(session);
    if (existing !== undefined) {
      sessions.delete(session);
      sessions.set(session, existing);
      return existing;
    }
    const made = new Map<string, SurfaceApp>();
    sessions.set(session, made);
    if (sessions.size > surfaceLimits.rememberedSessions)
      sessions.delete(sessions.keys().next().value!);
    return made;
  };
  return {
    remember: (session: string, apps: ReadonlyArray<SurfaceApp>) => {
      if (apps.length === 0) return;
      const aliases = forSession(session);
      for (const app of apps) {
        aliases.delete(app.router);
        aliases.set(app.router, app);
      }
      while (aliases.size > surfaceLimits.rememberedAliases)
        aliases.delete(aliases.keys().next().value!);
    },
    lookup: (session: string, name: string) => sessions.get(session)?.get(name),
  };
};

const resolveExposed = <E extends Error>(
  backend: McpBackend<E>,
  name: string,
  remembered: (name: string) => SurfaceApp | undefined,
) =>
  Effect.gen(function* () {
    const state = yield* CurrentSurfaceRequest;
    const surface = yield* surfaceOf(state);
    if (surface === undefined) return undefined;
    if (surface.toolMode === "all-tools") {
      const resolved = yield* resolveDirect(backend, surface.read, surface.apps, name);
      return resolved !== undefined && exposes(surface.layout, resolved) ? resolved : undefined;
    }
    if (surface.layout.kind !== "routers") return undefined;
    const current = resolveRouter(surface.apps, name);
    if (current !== undefined) return current;
    const alias = remembered(name);
    if (alias === undefined) return undefined;
    const index = surface.apps.findIndex((app) => app.id === alias.id);
    const app = surface.apps[index];
    return app === undefined
      ? undefined
      : { kind: "router" as const, name: app.router, app, index, count: surface.apps.length };
  }).pipe(Effect.orElseSucceed(() => undefined));

const currentSession = Effect.map(CurrentCallerSession, (session) => session ?? "");

const invalidCursor = Effect.fail(new McpSchema.InvalidParams({ message: "Invalid cursor" }));

const listPage = <E extends Error>(
  backend: McpBackend<E>,
  cursor: string | undefined,
  aliases: ReturnType<typeof rememberedSurfaceAliases>,
) =>
  Effect.gen(function* () {
    const state = yield* CurrentSurfaceRequest;
    const decoded = cursor === undefined ? undefined : decodeDirectCursor(cursor);
    if (cursor !== undefined && (decoded === undefined || state?.toolMode !== "all-tools"))
      return yield* invalidCursor;
    const surface = yield* Effect.orElseSucceed(surfaceOf(state), () => undefined);
    if (surface === undefined) return { tools: [] };
    if (surface.layout.kind === "routers") {
      const snapshot =
        backend.startDiscovery !== undefined && backend.discoveryAuthority !== undefined
          ? { ...(yield* backend.startDiscovery("routers")), verify: backend.discoveryAuthority }
          : undefined;
      if (snapshot?.authority === "") return { tools: [] };
      const inventory =
        snapshot?.authority === undefined ? backend : { ...backend, ...snapshot.discovery };
      const apps = inventory === backend ? surface.apps : yield* surfaceApps(inventory);
      const routed = apps.slice(0, surface.layout.routed);
      const details = yield* appDetails(
        inventory,
        surface.read,
        routed,
        surfaceLimits.enumOperations,
      );
      if (snapshot !== undefined) yield* backend.afterRouterInventory ?? Effect.void;
      if (
        snapshot?.authority !== undefined &&
        (yield* snapshot.verify("routers")) !== snapshot.authority
      )
        return { tools: [] };
      aliases.remember(yield* currentSession, routed);
      return { tools: routed.map((app) => routerTool(app, details.get(app.id))) };
    }
    const page = yield* directPage(backend, surface.read, surface.apps, decoded);
    return { tools: page.shown.map(directTool), nextCursor: page.next };
  });

export const internalSurfaceTool = "__executor_surface_call";

export const surfaceSource = <E extends Error>(
  backend: McpBackend<E>,
  dispatch: SurfaceDispatch,
) => {
  const aliases = rememberedSurfaceAliases();
  return McpServer.toolSource({
    owns: ownsName,
    listFirst: true,
    listPage: (cursor) =>
      listPage(backend, cursor, aliases).pipe(
        Effect.mapError((error) =>
          error instanceof McpSchema.InvalidParams
            ? error
            : new McpSchema.InternalError({ message: "Could not list the available app tools." }),
        ),
      ),
    call: (name, payload) =>
      Effect.gen(function* () {
        const session = yield* currentSession;
        const resolved = yield* resolveExposed(backend, name, (alias) =>
          aliases.lookup(session, alias),
        );
        if (resolved === undefined) return yield* new Cause.NoSuchElementError();
        const input = yield* decodeInput(payload).pipe(
          Effect.mapError((error) => new McpSchema.InvalidParams({ message: error.message })),
        );
        return yield* toolResult(dispatch(resolved, input));
      }),
  });
};

export const describeIndexed = (tool: McpSchema.Tool) =>
  Effect.map(
    Effect.orElseSucceed(currentSurface, () => undefined),
    (surface) =>
      surface === undefined || tool.description === undefined
        ? tool
        : new McpSchema.Tool({
            ...tool,
            description: indexDescription(tool.description, surface.layout, surface.apps),
          }),
  );

export const surfaceInstructions = <E extends Error>(
  backend: McpBackend<E>,
): Effect.Effect<string | undefined, never, McpSchema.McpRequestContext> =>
  Effect.gen(function* () {
    const surface = yield* currentSurface;
    if (surface === undefined) return undefined;
    const details = yield* appDetails(
      backend,
      surface.read,
      surface.apps.slice(0, surfaceLimits.instructionDetails),
      0,
    );
    return instructionsFor(surface.layout, surface.apps, details);
  }).pipe(Effect.orElseSucceed(() => undefined));
