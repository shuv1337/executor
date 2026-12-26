import {
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Match,
  Option,
  Predicate,
  Schema,
  Scope,
  Stream,
  Tracer,
} from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import { HttpBody, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import type { ElicitationMode } from "../contracts/elicitation.ts";
import { defaultToolMode } from "../contracts/tool-mode.ts";
import {
  McpToolkit,
  NativeMcpToolkit,
  BrowserMcpToolkit,
  type McpOptions,
} from "../contracts/tools.ts";
import type { BrowserExecutionResult } from "../contracts/browser-tools.ts";
import type {
  BrowserApprovalAddress,
  BrowserApprovals,
  BrowserDelivery,
} from "../contracts/browser.ts";
import { ElicitationResponseInvalid, InteractionId } from "../contracts/interactions.ts";
import {
  ExecutionRejected,
  type CallInput,
  type McpExecutionResult,
} from "../contracts/execute.ts";
import { makeExecutions, signalToolCallStarted, ToolCallStarted } from "./executions.ts";
import { executeNative } from "./native-elicitation.ts";
import { callTools, describeCatalog, executeProgram, searchCatalog } from "./execute.ts";
import { decodeSkillsInput, skills } from "./skills.ts";
import { makeSkillLoads, runningSkillLoads, skillCatalog } from "./skill-catalog.ts";
import { eventsHandler } from "./events.ts";
import { discoverEventStreams, makeEventStreams, opensEventStream } from "./event-stream.ts";
import { withOperationSpan } from "./telemetry.ts";
import { makeNativeApps } from "./native-apps.ts";
import { type CatalogListing, CurrentCatalogListing, makeNativeCatalog } from "./native-catalog.ts";
import { rewriteResponse, type JsonRpcId, type ResultRewriter } from "./surface-response.ts";
import {
  CurrentSurfaceRequest,
  internalSurfaceTool,
  resolveSurfaceCall,
  surfaceInstructions,
  surfaceLayer,
  surfaceListing,
  surfaceProbe,
  type SurfaceDispatch,
  type SurfaceRequest,
} from "./surface-tools.ts";
import {
  decodeDirectCursor,
  operationPath,
  routerListing,
  routerNext,
  surfaceLimits,
  type DirectCursor,
} from "./tool-surface.ts";

interface RequestEntry {
  readonly id?: JsonRpcId | undefined;
  readonly method: string;
  readonly params?: Readonly<Record<string, unknown>> | undefined;
}

const registersNative = (
  body: string,
  entries: ReadonlyArray<RequestEntry> | undefined,
  known: { readonly tool: (name: string) => boolean; readonly page: (uri: string) => boolean },
) => {
  if (entries === undefined)
    return /"method"\s*:\s*"(?:tools\/list|tools\/call|resources\/read)"/u.test(body);
  return entries.some(({ method, params }) => {
    if (method === "tools/list") return true;
    if (method === "tools/call")
      return (
        typeof params?.["name"] !== "string" ||
        (params["name"].includes(".") && !known.tool(params["name"]))
      );
    if (method === "resources/read")
      return typeof params?.["uri"] !== "string" || !known.page(params["uri"]);
    return false;
  });
};

const JsonRpcEntry = Schema.Struct({
  id: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  method: Schema.String,
  params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeEntry = Schema.decodeUnknownOption(JsonRpcEntry);

const parseRequestBody = (body: string) => {
  const decoded = decodeJson(body);
  if (Option.isNone(decoded)) return undefined;
  const raw = decoded.value;
  if (Array.isArray(raw)) {
    const entries = raw.flatMap((item) => {
      const parsed = decodeEntry(item);
      return Option.isSome(parsed) ? [parsed.value] : [];
    });
    return { raw, batch: true as const, entries };
  }
  const parsed = decodeEntry(raw);
  return Option.isNone(parsed)
    ? undefined
    : { raw, batch: false as const, entries: [parsed.value] };
};

const ClientNamed = Schema.Struct({
  clientInfo: Schema.optional(Schema.Struct({ name: Schema.String })),
  _meta: Schema.optional(
    Schema.Struct({
      "io.modelcontextprotocol/clientInfo": Schema.optional(Schema.Struct({ name: Schema.String })),
    }),
  ),
});
const decodeClientNamed = Schema.decodeUnknownOption(ClientNamed);
const clientNameOf = (params: unknown) => {
  const named = decodeClientNamed(params);
  return Option.isNone(named)
    ? undefined
    : (named.value._meta?.["io.modelcontextprotocol/clientInfo"]?.name ??
        named.value.clientInfo?.name);
};

const withJsonBody = (
  request: HttpServerRequest.HttpServerRequest,
  body: string,
  rewriteCallHeaders: boolean,
) => {
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.toLowerCase() === "content-length" || value === undefined) continue;
    if (rewriteCallHeaders && key.toLowerCase().startsWith("mcp-param-")) continue;
    headers.set(key, value);
  }
  if (rewriteCallHeaders) headers.set("mcp-name", internalSurfaceTool);
  const url = request.originalUrl.startsWith("http")
    ? request.originalUrl
    : new URL(request.url, "http://mcp.internal").toString();
  return HttpServerRequest.fromWeb(
    new Request(url, { method: request.method, headers, body }),
  ).modify({
    url: request.url,
    remoteAddress: request.remoteAddress,
    peerAddress: request.peerAddress,
    ...(request.protocol === undefined ? {} : { protocol: request.protocol }),
  });
};

const observeExecution =
  (name: "mcp.execute" | "mcp.call" | "mcp.resume") =>
  <A extends McpExecutionResult, E, R>(work: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis;
      yield* Effect.annotateCurrentSpan("executor.attempt.id", crypto.randomUUID());
      return yield* work.pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            yield* Effect.annotateCurrentSpan(
              "executor.duration_ms",
              Math.max(0, (yield* Clock.currentTimeMillis) - started),
            );
            if (Exit.isFailure(exit)) {
              yield* Effect.annotateCurrentSpan(
                "executor.outcome",
                Cause.hasInterruptsOnly(exit.cause) ? "cancelled" : "failed",
              );
              return;
            }
            const result: McpExecutionResult = exit.value;
            yield* Match.value(result).pipe(
              Match.when({ status: "completed" }, ({ execution }) =>
                Effect.annotateCurrentSpan({
                  "executor.outcome": execution.ok ? "completed" : "failed",
                  "executor.tool_call.count": execution.toolCalls.length,
                  "executor.tool_call.succeeded": execution.toolCalls.filter(
                    ({ outcome }) => outcome === "success",
                  ).length,
                  ...(execution.ok ? {} : { "error.type": execution.error.kind }),
                }),
              ),
              Match.when({ status: "approval-required" }, () =>
                Effect.annotateCurrentSpan("executor.outcome", "pending"),
              ),
              Match.when({ status: "input-required" }, () =>
                Effect.annotateCurrentSpan("executor.outcome", "pending"),
              ),
              Match.when({ status: "capacity-exceeded" }, () =>
                Effect.annotateCurrentSpan({
                  "executor.outcome": "failed",
                  "error.type": "CapacityExceeded",
                }),
              ),
              Match.when({ status: "unavailable" }, ({ reason }) =>
                Effect.annotateCurrentSpan({
                  "executor.outcome": "failed",
                  "error.type": "ContinuationUnavailable",
                  "executor.resume.unavailable_reason": reason,
                }),
              ),
              Match.when({ status: "busy" }, () =>
                Effect.annotateCurrentSpan("executor.outcome", "busy"),
              ),
              Match.exhaustive,
            );
          }),
        ),
      );
    }).pipe(withOperationSpan(name));

const protocols = [
  McpProtocol.v2026_07_28,
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
] as const;
const nativeProtocols = [McpProtocol.v2025_11_25, McpProtocol.v2025_06_18] as const;

const callerIdentity = (product: string, mode: Exclude<ElicitationMode, "browser">) =>
  JSON.stringify([product, mode]);
const browserSessionSuffix = (session: string) => `,"browser",${JSON.stringify(session)}]`;
const browserIdentity = (product: string, session: string) =>
  JSON.stringify([product, "browser", session]);

const sseEncoder = new TextEncoder();
const keepAliveComment = sseEncoder.encode(": keep-alive\n\n");

const mediaTypes = (header: string | undefined) =>
  (header ?? "").split(",").flatMap((part) => {
    const [type, ...parameters] = part.split(";").map((piece) => piece.trim().toLowerCase());
    const quality = parameters.find((parameter) => parameter.startsWith("q="));
    const value = quality === undefined ? 1 : Number(quality.slice(2));
    return type === undefined || !Number.isFinite(value) || value <= 0 || value > 1 ? [] : [type];
  });

const acceptsEventStream = (request: HttpServerRequest.HttpServerRequest) =>
  mediaTypes(request.headers["accept"]).includes("text/event-stream");

const frameSseLines = (text: string): ReadonlyArray<Uint8Array> => {
  const lines = text.split("\n").filter((line) => line.length > 0);
  return lines.length === 0
    ? []
    : [sseEncoder.encode(lines.map((line) => `data: ${line}\n\n`).join(""))];
};

const toSseBodyStream = (
  response: HttpServerResponse.HttpServerResponse,
): Stream.Stream<Uint8Array, unknown> => {
  const contentType =
    (response.body._tag === "Empty" ? undefined : response.body.contentType) ??
    response.headers["content-type"] ??
    "application/json";
  const isEventStream = contentType.split(";")[0]?.trim().toLowerCase() === "text/event-stream";
  if (response.body._tag === "Stream") {
    if (isEventStream) return response.body.stream;
    return response.body.stream.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter((line) => line.length > 0),
      Stream.map((line) => sseEncoder.encode(`data: ${line}\n\n`)),
    );
  }
  if (response.body._tag === "Uint8Array") {
    if (isEventStream) return Stream.succeed(response.body.body);
    const frames = frameSseLines(new TextDecoder().decode(response.body.body));
    return frames.length === 0 ? Stream.empty : Stream.fromIterable(frames);
  }
  return Stream.empty;
};

const streamToolCall = <E, R>(
  run: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R | Scope.Scope> =>
  Effect.gen(function* () {
    const parentScope = yield* Effect.scope;
    const childScope = yield* Scope.fork(parentScope);
    const started = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkIn(
      Effect.interruptible(run).pipe(
        Effect.provideService(Scope.Scope, childScope),
        Effect.provideService(ToolCallStarted, started),
      ),
      childScope,
      { startImmediately: true },
    );
    const outcome = yield* Effect.interruptible(
      Effect.raceFirst(
        Effect.as(Deferred.await(started), { _tag: "started" as const }),
        Effect.map(Fiber.await(fiber), (exit) => ({ _tag: "done" as const, exit })),
      ),
    );
    if (outcome._tag === "done") {
      if (Exit.isFailure(outcome.exit) || outcome.exit.value.body._tag !== "Stream")
        yield* Scope.close(childScope, outcome.exit);
      return yield* outcome.exit;
    }
    const body = Stream.succeed(keepAliveComment).pipe(
      Stream.concat(Stream.unwrap(Fiber.join(fiber).pipe(Effect.map(toSseBodyStream)))),
      Stream.onExit((exit) => Scope.close(childScope, exit)),
    );
    return HttpServerResponse.stream(body, {
      contentType: "text/event-stream",
      headers: { "cache-control": "no-store" },
    });
  });

const withSseHeartbeat = (response: HttpServerResponse.HttpServerResponse) => {
  const body = response.body;
  const contentType = response.headers["content-type"];
  if (
    !(body instanceof HttpBody.Stream) ||
    contentType?.split(";")[0]?.trim() !== "text/event-stream"
  )
    return response;
  const heartbeat = Stream.tick("5 seconds").pipe(
    Stream.drop(1),
    Stream.map(() => keepAliveComment),
  );
  return HttpServerResponse.setBody(
    response,
    HttpBody.stream(Stream.merge(body.stream, heartbeat, { haltStrategy: "left" }), contentType),
  );
};

const browserWaitProgress = Effect.gen(function* () {
  yield* signalToolCallStarted;
  const context = yield* Effect.serviceOption(McpSchema.McpRequestContext);
  const progressToken = Option.getOrUndefined(context)?.requestMetadata?.progressToken;
  if (!Schema.is(McpSchema.ProgressToken)(progressToken)) return;
  const server = yield* Effect.serviceOption(McpServer.McpServer);
  if (Option.isSome(server))
    yield* server.value.notifications["notifications/progress"]({
      progressToken,
      progress: 0,
      message: "Waiting for browser approval",
    }).pipe(Effect.ignore);
});

const withLink = (
  result: McpExecutionResult,
  sessionId: string,
  delivery: BrowserDelivery,
): Effect.Effect<BrowserExecutionResult> =>
  result.status === "approval-required" || result.status === "input-required"
    ? delivery
        .url({ sessionId, requestId: result.requestId })
        .pipe(Effect.map((approvalUrl) => ({ ...result, approvalUrl })))
    : Effect.succeed(result);

const interactionId = (requestId: string) =>
  Schema.decodeUnknownEffect(InteractionId)(requestId).pipe(
    Effect.mapError(() => new ElicitationResponseInvalid({ reason: "request-id" })),
  );

export const makeMcp = (options: McpOptions) =>
  Effect.gen(function* () {
    const toolModeOf = options.toolMode ?? Effect.succeed(defaultToolMode);
    const executions = yield* makeExecutions(
      options.limits,
      options.beforeExecute,
      options.interactions,
      options.allowPendingSummaries,
    );
    const skillLoads = yield* makeSkillLoads;
    const streamEvents = makeEventStreams(options);
    const handler = (mode: ElicitationMode) =>
      Effect.gen(function* () {
        const delivery = options.browser;
        if (mode === "browser" && delivery === undefined)
          return Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              { error: "Browser approval is unavailable on this host." },
              { status: 400 },
            ),
          );
        const served = mode === "native" ? nativeProtocols : protocols;
        const caller = Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const product = yield* options.caller;
          const sessionId = request.headers["mcp-session-id"] ?? "stateless";
          return {
            id:
              mode === "browser"
                ? browserIdentity(product, sessionId)
                : callerIdentity(product, mode),
            sessionId,
          };
        });
        const skill = (params: unknown) =>
          decodeSkillsInput(params).pipe(
            Effect.flatMap((input) =>
              skills(input, options.backend).pipe(
                Effect.tap((result) =>
                  "content" in result ? options.annotateSkillRead(result) : Effect.void,
                ),
                withOperationSpan("mcp.skills", {
                  attributes: {
                    "executor.skill.operation": input.name === undefined ? "list" : "read",
                  },
                }),
              ),
            ),
          );
        const approval = mode === "automatic" ? "client" : mode === "browser" ? "executor" : "ask";
        const search = (input: Parameters<typeof searchCatalog>[1]) =>
          searchCatalog(options.backend, input).pipe(withOperationSpan("mcp.search"));
        const describe = (input: Parameters<typeof describeCatalog>[1]) =>
          describeCatalog(options.backend, input).pipe(withOperationSpan("mcp.describe"));

        const approvalMode = mode === "automatic" ? "automatic" : "model";
        const personLink = (result: McpExecutionResult): Effect.Effect<McpExecutionResult> =>
          (result.status === "approval-required" || result.status === "input-required") &&
          result.human === true &&
          delivery !== undefined
            ? delivery
                .url({ sessionId: approvalMode, requestId: result.requestId, mode: approvalMode })
                .pipe(Effect.map((approvalUrl) => ({ ...result, approvalUrl })))
            : Effect.succeed(result);
        const nativeCall = (path: string, input: Schema.Json) =>
          caller.pipe(
            Effect.flatMap(({ id, sessionId }) => {
              const program = callTools({ calls: { path, input } });
              if (mode === "native")
                return executeNative(executions, id, options.backend, program, "client", "app");
              const run = executions.execute(
                id,
                options.backend,
                program,
                "result",
                approval,
                "call",
                "app",
              );
              return mode === "browser" && delivery !== undefined
                ? Effect.flatMap(run, (result) => withLink(result, sessionId, delivery))
                : Effect.flatMap(run, personLink);
            }),
            observeExecution("mcp.call"),
          );
        const callNative = (input: typeof CallInput.Type) =>
          caller.pipe(
            Effect.flatMap(({ id }) =>
              executeNative(executions, id, options.backend, callTools(input), "client"),
            ),
            observeExecution("mcp.call"),
          );
        const callPlain = (input: typeof CallInput.Type) =>
          caller.pipe(
            Effect.flatMap(({ id }) =>
              executions
                .execute(
                  id,
                  options.backend,
                  callTools(input),
                  "result",
                  approval,
                  "path" in input.calls ? "call" : "calls",
                )
                .pipe(Effect.flatMap(personLink)),
            ),
            observeExecution("mcp.call"),
          );
        const callLinked = (delivery: BrowserDelivery) => (input: typeof CallInput.Type) =>
          caller.pipe(
            Effect.flatMap(({ id, sessionId }) =>
              executions
                .execute(
                  id,
                  options.backend,
                  callTools(input),
                  "result",
                  approval,
                  "path" in input.calls ? "call" : "calls",
                )
                .pipe(Effect.flatMap((result) => withLink(result, sessionId, delivery))),
            ),
            observeExecution("mcp.call"),
          );
        const call =
          mode === "native"
            ? callNative
            : mode === "browser" && delivery !== undefined
              ? callLinked(delivery)
              : callPlain;
        const dispatch: SurfaceDispatch = (resolved, input) => {
          if (resolved.kind === "direct")
            return call({
              calls: { path: operationPath(resolved.app.slug, resolved.tool), input },
            });
          const operation = input["operation"];
          if (operation === undefined || operation === null) {
            const listing = routerListing(input);
            if (listing === undefined)
              return Effect.fail(
                new ExecutionRejected({
                  message:
                    "offset must be a whole number of at least 0 and limit one of at least 1; to read the following page, pass the listing's next object as the whole input.",
                }),
              );
            return search({
              namespace: resolved.app.slug,
              offset: listing.offset ?? 0,
              limit: listing.limit ?? surfaceLimits.listedOperations,
            }).pipe(
              Effect.map((page) => ({ ...page, next: routerNext(page.next, listing.limit) })),
            );
          }
          if (typeof operation !== "string" || operation === "")
            return Effect.fail(
              new ExecutionRejected({
                message: "operation must be one of the app's tool names, or omitted to list tools.",
              }),
            );
          return call({
            calls: {
              path: operationPath(resolved.app.slug, operation),
              input: input["input"] ?? {},
            },
          });
        };
        const native = options.backend.nativeApps;
        const nativeRegistration: {
          current: Effect.Effect<void>;
          known: {
            readonly tool: (name: string) => boolean;
            readonly page: (uri: string) => boolean;
          };
        } = { current: Effect.void, known: { tool: () => false, page: () => false } };
        const catalogPreparation: {
          current: (
            method: string,
            params: Readonly<Record<string, unknown>>,
          ) => Effect.Effect<CatalogListing | undefined>;
        } = { current: () => Effect.succeed(undefined) };
        const nativeLayer =
          native === undefined
            ? Layer.empty
            : Layer.effectDiscard(
                Effect.gen(function* () {
                  const made = yield* makeNativeApps({ native, call: nativeCall });
                  nativeRegistration.current = made.register;
                  nativeRegistration.known = made.known;
                  const catalog = yield* makeNativeCatalog(native);
                  catalogPreparation.current = catalog.prepare;
                }),
              );
        const toolkit =
          mode === "native"
            ? McpServer.toolkit(NativeMcpToolkit).pipe(
                Layer.provide(
                  NativeMcpToolkit.toLayer({
                    execute: ({ code }) =>
                      caller.pipe(
                        Effect.flatMap(({ id }) =>
                          executeNative(executions, id, options.backend, executeProgram(code)),
                        ),
                        observeExecution("mcp.execute"),
                      ),
                    call: callNative,
                    search,
                    describe,
                    skills: skill,
                  }),
                ),
              )
            : mode === "browser" && delivery !== undefined
              ? McpServer.toolkit(BrowserMcpToolkit).pipe(
                  Layer.provide(
                    BrowserMcpToolkit.toLayer({
                      execute: ({ code }) =>
                        caller.pipe(
                          Effect.flatMap(({ id, sessionId }) =>
                            executions
                              .execute(
                                id,
                                options.backend,
                                executeProgram(code),
                                "result",
                                approval,
                              )
                              .pipe(
                                Effect.flatMap((result) => withLink(result, sessionId, delivery)),
                              ),
                          ),
                          observeExecution("mcp.execute"),
                        ),
                      call: callLinked(delivery),
                      search,
                      describe,
                      resume: (input) =>
                        caller.pipe(
                          Effect.flatMap(({ id, sessionId }) =>
                            Effect.gen(function* () {
                              const requestId = yield* interactionId(input.requestId);
                              const response = yield* executions.browserAnswer(
                                id,
                                requestId,
                                delivery.pollMs ?? 25_000,
                                browserWaitProgress,
                                options.backend,
                              );
                              if (response !== undefined) {
                                const approver = yield* executions.browserApprover(requestId);
                                return yield* executions
                                  .resume(
                                    id,
                                    options.backend,
                                    { requestId, response },
                                    {
                                      method: "browser",
                                      ...(approver === undefined ? {} : { approver }),
                                    },
                                  )
                                  .pipe(
                                    Effect.flatMap((result) =>
                                      withLink(result, sessionId, delivery),
                                    ),
                                  );
                              }
                              const pending = yield* executions.pendingInteraction(
                                id,
                                requestId,
                                options.backend,
                              );
                              return yield* pending === undefined
                                ? executions.unavailable(id, requestId, options.backend)
                                : withLink(pending, sessionId, delivery);
                            }),
                          ),
                          observeExecution("mcp.resume"),
                        ),
                      skills: skill,
                    }),
                  ),
                )
              : McpServer.toolkit(McpToolkit).pipe(
                  Layer.provide(
                    McpToolkit.toLayer({
                      execute: ({ code }) =>
                        caller.pipe(
                          Effect.flatMap(({ id }) =>
                            executions
                              .execute(
                                id,
                                options.backend,
                                executeProgram(code),
                                "result",
                                approval,
                              )
                              .pipe(Effect.flatMap(personLink)),
                          ),
                          observeExecution("mcp.execute"),
                        ),
                      call: callPlain,
                      search,
                      describe,
                      resume: (input) =>
                        caller.pipe(
                          Effect.flatMap(({ id }) =>
                            Effect.gen(function* () {
                              const requestId = yield* interactionId(input.requestId);

                              const answered = yield* executions.browserAnswer(
                                id,
                                requestId,
                                0,
                                Effect.void,
                                options.backend,
                              );
                              if (answered !== undefined) {
                                const approver = yield* executions.browserApprover(requestId);
                                return yield* executions.resume(
                                  id,
                                  options.backend,
                                  { requestId, response: answered },
                                  {
                                    method: "browser",
                                    ...(approver === undefined ? {} : { approver }),
                                  },
                                );
                              }
                              return yield* executions.resume(id, options.backend, {
                                requestId,
                                response: input.response,
                              });
                            }),
                          ),
                          Effect.flatMap(personLink),
                          observeExecution("mcp.resume"),
                        ),
                      skills: skill,
                    }),
                  ),
                );
        const answer = yield* Layer.mergeAll(
          toolkit.pipe(Layer.provide(surfaceProbe.layer)),
          surfaceLayer(dispatch),
          McpServer.events(eventsHandler(options.backend, options.eventStreams)),
          McpServer.skillCatalog(skillCatalog(options.backend, skillLoads)),
          nativeLayer,
        ).pipe(
          Layer.provide(
            McpServer.layerHttp({
              name: "Executor",
              version: "0.1.0",
              instructions: options.instructions,
              path: "/mcp",
              protocols: served,
              sessions: options.sessions?.(mode),
              maxSessions: options.maxSessions,
              ...(mode === "browser" && options.maxSessions !== undefined
                ? {
                    heldSession: (session: string) => {
                      const named = browserSessionSuffix(session);
                      return executions.holds((caller) => caller.endsWith(named));
                    },
                  }
                : {}),
            }),
          ),
          HttpRouter.toHttpEffect,
          Effect.provideService(Layer.CurrentMemoMap, yield* Layer.makeMemoMap),
          Effect.orDie,
        );
        return Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
          Effect.gen(function* () {
            if (request.method !== "POST") return yield* answer;
            const body = yield* Effect.orElseSucceed(request.text, () => "");
            const parsed = parseRequestBody(body);
            const only = parsed?.batch === false ? parsed.entries[0] : undefined;
            if (mode !== "native" && opensEventStream(request, parsed?.raw, only))
              return yield* streamEvents(request, only);
            if (
              native !== undefined &&
              registersNative(body, parsed?.entries, nativeRegistration.known)
            )
              yield* nativeRegistration.current;
            const state: SurfaceRequest = {
              toolMode: yield* toolModeOf,
              clientName: parsed?.entries
                .map((entry) => clientNameOf(entry.params))
                .find((name) => name !== undefined),
              calls: new Map(),
              hiddenNames: new Map(),
            };
            const surfaced = Effect.provideService(answer, CurrentSurfaceRequest, state);
            if (parsed === undefined) return yield* surfaced;
            const single = only;
            const listing =
              single === undefined
                ? undefined
                : yield* catalogPreparation.current(single.method, single.params ?? {});
            const respondWith = (nextRequest: HttpServerRequest.HttpServerRequest | undefined) => {
              const base =
                listing === undefined
                  ? surfaced
                  : Effect.provideService(surfaced, CurrentCatalogListing, listing);
              return nextRequest === undefined
                ? base
                : Effect.provideService(base, HttpServerRequest.HttpServerRequest, nextRequest);
            };
            let rewrittenBody: unknown = parsed.raw;
            let bodyChanged = false;
            const listCursors = new Map<JsonRpcId, DirectCursor>();
            const rewriteListItem = (item: Readonly<Record<string, unknown>>) => {
              const params = item["params"];
              const id = item["id"];
              if (
                state.toolMode !== "all-tools" ||
                !Predicate.isReadonlyObject(params) ||
                (typeof id !== "string" && typeof id !== "number")
              )
                return item;
              const cursor = decodeDirectCursor(params["cursor"]);
              if (cursor === undefined) return item;
              listCursors.set(id, cursor);
              bodyChanged = true;
              const { cursor: _, ...rest } = params;
              return { ...item, params: rest };
            };
            const statelessCall =
              single?.method === "tools/call" &&
              request.headers["mcp-protocol-version"] === McpProtocol.v2026_07_28.protocolVersion;
            const rewriteItem = (item: unknown) =>
              Effect.gen(function* () {
                if (!Predicate.isReadonlyObject(item)) return item;
                if (item["method"] === "tools/list") return rewriteListItem(item);
                if (item["method"] !== "tools/call") return item;
                const params = item["params"];
                if (!Predicate.isReadonlyObject(params)) return item;
                if (statelessCall) {
                  const header = request.headers["mcp-name"];
                  if (header === undefined || McpServer.decodeNameHeader(header) !== params["name"])
                    return item;
                }
                const resolved = yield* resolveSurfaceCall(
                  options.backend,
                  params["name"],
                  state.toolMode,
                );
                if (resolved === undefined) return item;
                const key = String(state.calls.size);
                state.calls.set(key, resolved);
                const id = item["id"];
                if (typeof id === "string" || typeof id === "number")
                  state.hiddenNames.set(id, resolved.name);
                bodyChanged = true;
                return {
                  ...item,
                  params: {
                    ...params,
                    name: internalSurfaceTool,
                    arguments: {
                      call: key,
                      input: Predicate.isReadonlyObject(params["arguments"])
                        ? params["arguments"]
                        : {},
                    },
                  },
                };
              });
            if (state.toolMode !== "legacy") {
              if (parsed.batch && Array.isArray(parsed.raw))
                rewrittenBody = yield* Effect.forEach(parsed.raw, rewriteItem);
              else rewrittenBody = yield* rewriteItem(parsed.raw);
            }
            const nextRequest = bodyChanged
              ? withJsonBody(request, JSON.stringify(rewrittenBody), statelessCall)
              : undefined;
            const discoverIds =
              state.toolMode === "legacy"
                ? []
                : parsed.entries.flatMap((entry) =>
                    entry.id !== undefined &&
                    (entry.method === "initialize" || entry.method === "server/discover")
                      ? [entry.id]
                      : [],
                  );
            const listIds =
              state.toolMode === "legacy"
                ? []
                : parsed.entries.flatMap((entry) =>
                    entry.id !== undefined && entry.method === "tools/list" ? [entry.id] : [],
                  );
            const instructions =
              discoverIds.length === 0
                ? undefined
                : yield* surfaceInstructions(options.backend, state);
            const streamsToolCall =
              !parsed.batch &&
              single !== undefined &&
              single.method === "tools/call" &&
              single.id !== undefined &&
              acceptsEventStream(request);
            const response = streamsToolCall
              ? yield* streamToolCall(respondWith(nextRequest))
              : yield* respondWith(nextRequest);
            const legacy2025 = request.headers["mcp-protocol-version"] === "2025-03-26";
            const rewriters = new Map<JsonRpcId, ResultRewriter>();
            if (instructions !== undefined)
              for (const id of discoverIds)
                rewriters.set(id, (result) => ({ ...result, instructions }));
            if (options.eventStreams === true)
              for (const { id, method } of parsed.entries)
                if (id !== undefined && method === "server/discover") {
                  const prior = rewriters.get(id);
                  rewriters.set(id, (result) => discoverEventStreams(prior?.(result) ?? result));
                }
            if (response.status < 400)
              for (const id of listIds) {
                const cursor = listCursors.get(id);
                const relist = yield* surfaceListing(options.backend, state, legacy2025, cursor);
                if (relist !== undefined) rewriters.set(id, relist);
                else if (cursor !== undefined)
                  rewriters.set(id, (result) => {
                    const { nextCursor: _, ...rest } = result;
                    return { ...rest, tools: [] };
                  });
              }
            return yield* rewriteResponse(response, rewriters, state.hiddenNames).pipe(
              Effect.orElseSucceed(() => response),
            );
          }),
        );
      }).pipe(
        Effect.updateContext((context: Context.Context<Scope.Scope>) =>
          Context.omit(Tracer.ParentSpan)(context),
        ),
      );
    const context = yield* Effect.context<Effect.Services<ReturnType<typeof handler>>>();
    const onFirstUse = (mode: ElicitationMode) =>
      Effect.cached(
        handler(mode).pipe(
          Effect.updateContext<never, Effect.Services<ReturnType<typeof handler>>>(() => context),
          Effect.uninterruptible,
        ),
      ).pipe(Effect.map(Effect.flatten));
    const partitioned = new Map<string, Effect.Success<ReturnType<typeof onFirstUse>>>();
    const model = yield* onFirstUse("model"),
      native = yield* onFirstUse("native"),
      browser = yield* onFirstUse("browser"),
      automatic = yield* onFirstUse("automatic");
    const http = Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
      const url = new URL(request.url, "http://mcp.internal");
      const partition = options.partition;
      return toolModeOf.pipe(
        Effect.flatMap((mode) => Effect.annotateCurrentSpan("executor.mcp.tool_mode", mode)),
        Effect.andThen(options.mode),
        Effect.flatMap((mode) =>
          partition === undefined
            ? Match.value(mode).pipe(
                Match.when("model", () => model),
                Match.when("native", () => native),
                Match.when("browser", () => browser),
                Match.when("automatic", () => automatic),
                Match.exhaustive,
              )
            : Effect.flatMap(partition, (key) => {
                const named = JSON.stringify([mode, key]);
                const known = partitioned.get(named);
                if (known !== undefined) return known;
                return Effect.flatMap(onFirstUse(mode), (made) => {
                  const kept = partitioned.get(named) ?? made;
                  partitioned.set(named, kept);
                  return kept;
                });
              }),
        ),
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          request.modify({ url: `/mcp${url.search}` }),
        ),
      );
    }).pipe(Effect.map(withSseHeartbeat));

    const addressed = (product: string, address: BrowserApprovalAddress) =>
      address.mode === undefined
        ? browserIdentity(product, address.sessionId)
        : callerIdentity(product, address.mode);
    const approvals: BrowserApprovals = {
      get: (product, address) =>
        executions.browserView(addressed(product, address), address.requestId),
      answer: (product, address, response, approver, options) =>
        executions.answerInBrowser(
          addressed(product, address),
          address.requestId,
          response,
          approver,
          options,
        ),
      isRememberForbidden: (product, address) =>
        executions.isRememberForbidden(addressed(product, address), address.requestId),
      authorityMatches: (product, address, currentAuthority) =>
        executions.authorityMatches(
          addressed(product, address),
          address.requestId,
          currentAuthority,
        ),
    };
    return {
      http,
      approvals,
      programs: executions.live,
      skillLoads: () => runningSkillLoads(skillLoads),
    };
  });

export const mcp = (options: McpOptions) =>
  Layer.unwrap(makeMcp(options).pipe(Effect.map(({ http }) => HttpRouter.add("*", "/mcp", http))));
