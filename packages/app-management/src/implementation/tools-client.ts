import {
  InsufficientScopeError,
  SdkError,
  SdkHttpError,
  StreamableHTTPClientTransport as RelayUpstreamTransport,
} from "@modelcontextprotocol/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  type JSONRPCErrorResponse,
  type JSONRPCMessage,
  type JSONRPCRequest,
  McpError,
  isJSONRPCErrorResponse,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
} from "@modelcontextprotocol/sdk/types.js";
import { McpWhoami, mcpWhoamiPath } from "@executor-js/mcp-auth/grants";
import { Console, Duration, Effect, Exit, Option, Redacted, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  AppClientError,
  HostRecovery,
  HostRequestFailed,
  KeyringLocked,
  keyringLockedMessage,
  ToolCallRefused,
  ToolsSignInRequired,
  WhoamiUnavailable,
} from "../client-error.ts";
import {
  cleanHostText,
  hostDiagnostic,
  readAnswer,
  structuredHostAnswer,
} from "./host-diagnostic.ts";
import type { ToolsTarget } from "./hosts.ts";
import { parseUrl } from "@executor-js/utils/url";

const toolResponseTimeoutMs = 15 * 60_000;

const clientInfo = {
  name: "executor-cli",
  version: process.env.EXECUTOR_BUILD_VERSION ?? "0.0.0-dev",
};

const boundedFailure = async (response: Response) => {
  if (response.ok || response.body === null) return response;
  const body = await readAnswer(response.body);
  return new Response(body === undefined ? null : new Blob([body]), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};

class CredentialResolutionError extends Error {
  readonly failure: unknown;

  constructor(failure: unknown) {
    super("The credential for this request could not be resolved.");
    this.failure = failure;
  }
}

const authorizedFetch =
  <E>(target: ToolsTarget<E>, recordSent: (token: string) => void): FetchLike =>
  async (input, init) => {
    const send = async () => {
      const token = await Effect.runPromiseExit(target.token);
      if (Exit.isFailure(token))
        throw new CredentialResolutionError(Option.getOrUndefined(Exit.findErrorOption(token)));
      const headers = new Headers(init?.headers);
      for (const [name, value] of Object.entries(target.headers(input))) headers.set(name, value);
      const sent = Redacted.value(token.value);
      headers.set("authorization", `Bearer ${sent}`);
      if (target.organization !== undefined)
        headers.set("x-executor-organization", target.organization);
      recordSent(sent);
      return boundedFailure(await fetch(input, { ...init, headers, redirect: "error" }));
    };
    const refresh = target.refresh;
    if (refresh === undefined) return send();
    const replayable =
      init?.body === undefined || init.body === null || typeof init.body === "string";
    let first: Response;
    try {
      first = await send();
    } catch (error) {
      await Effect.runPromise(refresh);
      if (replayable && connectionRefused(error)) return send();
      throw error;
    }
    if (first.status !== 401) return first;
    await Effect.runPromise(refresh);
    if (!replayable) return first;
    await first.body?.cancel();
    return send();
  };

const refusedCode = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ECONNREFUSED";
const connectionRefused = (error: unknown) =>
  refusedCode(error) || (error instanceof Error && refusedCode(error.cause));

const httpStatus = (error: unknown) => {
  if (error instanceof StreamableHTTPError) return error.code;
  if (error instanceof SdkHttpError) return error.status;
  if (error instanceof InsufficientScopeError) return 403;
  return undefined;
};

const postFailed = "Error POSTing to endpoint: ";

const callAnswer = (error: unknown) => {
  if (error instanceof StreamableHTTPError && error.message.includes(postFailed))
    return error.message.slice(error.message.indexOf(postFailed) + postFailed.length);
  return undefined;
};

const McpRefusal = Schema.fromJsonString(
  Schema.Struct({
    error: Schema.Struct({
      data: Schema.Struct({
        code: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
        message: Schema.NonEmptyString.check(Schema.isMaxLength(4096)),
        recovery: Schema.optional(HostRecovery),
      }),
    }),
  }),
);

const organizationHint =
  "If this is a full-account access token, pass --organization <organization> to name the organization it works in.";

const forbidden = <E>(
  target: ToolsTarget<E>,
  request: { readonly method: string; readonly path: string },
  answer: { readonly text: string; readonly secrets: ReadonlyArray<string> } | undefined,
) => {
  const decoded =
    answer === undefined ? Option.none() : Schema.decodeUnknownOption(McpRefusal)(answer.text);
  const said = Option.flatMap(decoded, ({ error: { data } }) => {
    const clean = (text: string) => cleanHostText(text, answer?.secrets ?? [], 4096);
    const code = clean(data.code);
    const message = clean(data.message);
    const action = data.recovery === undefined ? undefined : clean(data.recovery.action);
    const instructions =
      data.recovery === undefined ? undefined : clean(data.recovery.instructions);
    if (code === undefined || message === undefined) return Option.none();
    const hinted = code === "McpForbidden" && target.organization === undefined && !target.local;
    return Option.some({
      code,
      message: hinted ? `${message} ${organizationHint}` : message,
      ...(action === undefined || instructions === undefined
        ? {}
        : { recovery: { action, instructions } }),
    });
  });
  return Option.match(said, {
    onNone: () => new AppClientError({ reason: "forbidden" }),
    onSome: (said) =>
      new HostRequestFailed({ reason: "status", ...request, status: 403, answer: said }),
  });
};

const toolFailure =
  <E>(
    target: ToolsTarget<E>,
    tool: string,
    answerOf: (
      error: unknown,
    ) => { readonly text: string; readonly secrets: ReadonlyArray<string> } | undefined,
  ) =>
  (error: unknown) => {
    if (error instanceof CredentialResolutionError && error.failure !== undefined)
      return error.failure;
    const path = parseUrl(target.url)?.pathname ?? "/mcp";
    const status = httpStatus(error);
    if (status !== undefined && status > 0) {
      if (status === 401)
        return new ToolsSignInRequired({ host: target.host, profile: target.profile });
      const answer = answerOf(error);
      if (status === 403) return forbidden(target, { method: "POST", path }, answer);
      const tagged =
        answer === undefined
          ? ({ _tag: "none" } as const)
          : structuredHostAnswer(answer.text, answer.secrets);
      if (tagged._tag === "answer")
        return new HostRequestFailed({
          reason: "status",
          method: "POST",
          path,
          status,
          answer: tagged.answer,
        });
      if (tagged._tag === "withheld")
        return new HostRequestFailed({ reason: "status", method: "POST", path, status });
      const diagnostic =
        answer === undefined ? undefined : hostDiagnostic(answer.text, { secrets: answer.secrets });
      return new HostRequestFailed({
        reason: "status",
        method: "POST",
        path,
        status,
        ...(diagnostic === undefined ? {} : { diagnostic }),
      });
    }
    if (error instanceof StreamableHTTPError || error instanceof SdkError)
      return new HostRequestFailed({ reason: "response", method: "POST", path });
    if (error instanceof McpError)
      return new ToolCallRefused({
        tool,
        reason: "protocol",
        code: error.code,
        message: error.message.replace(/^MCP error -?\d+: /u, ""),
      });
    return new HostRequestFailed({ reason: "network", method: "POST", path });
  };

const TextBlock = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });
const decodeText = Schema.decodeUnknownOption(TextBlock);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

export const McpSession = Schema.Struct({ id: Schema.String, protocolVersion: Schema.String });
export type McpSession = typeof McpSession.Type;

export const callTool = <E>(
  target: ToolsTarget<E>,
  tool: string,
  input: Record<string, unknown>,
  session?: McpSession,
) =>
  Effect.gen(function* () {
    const sent = new Set<string>();
    const failed = toolFailure(target, tool, (error) => {
      const text = callAnswer(error);
      return text === undefined ? undefined : { text, secrets: [...sent] };
    });
    const transport = new StreamableHTTPClientTransport(new URL(target.url), {
      fetch: authorizedFetch(target, (token) => sent.add(token)),
      ...(session === undefined ? {} : { sessionId: session.id }),
    });
    if (session !== undefined) transport.setProtocolVersion(session.protocolVersion);
    const client = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => {
          const client = new Client(clientInfo);
          const connected: Omit<StreamableHTTPClientTransport, "sessionId"> = transport;
          await client.connect(connected);
          return client;
        },
        catch: failed,
      }),
      (client) => Effect.promise(() => client.close()),
    );
    const result = yield* Effect.tryPromise({
      try: () =>
        client.callTool({ name: tool, arguments: input }, undefined, {
          timeout: toolResponseTimeoutMs,
        }),
      catch: failed,
    });
    const used =
      transport.sessionId === undefined || transport.protocolVersion === undefined
        ? Option.none<McpSession>()
        : Option.some({ id: transport.sessionId, protocolVersion: transport.protocolVersion });
    const texts = (Array.isArray(result.content) ? result.content : []).flatMap((block) =>
      Option.toArray(decodeText(block)).map(({ text }) => text),
    );
    if (result.isError === true)
      return yield* new ToolCallRefused({ tool, reason: "tool", message: texts.join("\n") });
    const content: ReadonlyArray<unknown> = Array.isArray(result.content) ? result.content : [];
    if (result.structuredContent !== undefined)
      return { value: result.structuredContent, content, session: used };
    const first = texts[0];
    const json = first === undefined ? Option.none() : decodeJson(first);
    if (Option.isNone(json))
      return yield* new HostRequestFailed({
        reason: "response",
        method: "POST",
        path: parseUrl(target.url)?.pathname ?? "/mcp",
      });
    return { value: json.value, content, session: used };
  }).pipe(Effect.scoped);

export const printJson = (value: unknown) => Console.log(JSON.stringify(value, null, 2));

export const describeAccess = (access: McpWhoami["access"]) => {
  const apps = (count: number) => `${count} ${count === 1 ? "app" : "apps"}`;
  switch (access.kind) {
    case "all":
      return "every app";
    case "connection":
      return `connection ${access.name} (${apps(access.apps)})`;
    case "tools":
      return `selected tools of ${apps(access.apps)}`;
  }
};

export const whoami = <E>(target: ToolsTarget<E>) =>
  Effect.gen(function* () {
    const url = new URL(mcpWhoamiPath, target.url);
    const token = yield* target.token;
    const response = yield* HttpClient.execute(
      HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeaders(target.headers(url)),
        HttpClientRequest.bearerToken(token),
        target.organization === undefined
          ? (request) => request
          : HttpClientRequest.setHeader("x-executor-organization", target.organization),
      ),
    ).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provide(FetchHttpClient.layer),
      Effect.mapError(
        () => new HostRequestFailed({ reason: "network", method: "GET", path: url.pathname }),
      ),
    );
    if (response.status === 404) return yield* new WhoamiUnavailable({ host: target.host });
    if (response.status === 401)
      return yield* new ToolsSignInRequired({ host: target.host, profile: target.profile });
    if (response.status === 403) {
      const body = yield* Effect.promise(() =>
        readAnswer(Option.getOrNull(HttpClientResponse.toWeb(response))?.body ?? null),
      );
      return yield* forbidden(
        target,
        { method: "GET", path: url.pathname },
        body === undefined
          ? undefined
          : { text: new TextDecoder().decode(body), secrets: [Redacted.value(token)] },
      );
    }
    if (response.status !== 200)
      return yield* new HostRequestFailed({
        reason: "status",
        method: "GET",
        path: url.pathname,
        status: response.status,
      });
    return yield* response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(McpWhoami)),
      Effect.mapError(
        () => new HostRequestFailed({ reason: "response", method: "GET", path: url.pathname }),
      ),
    );
  });

type SignInProbe = "skipped" | "verified" | "unavailable" | "deferred";

export const probeRelaySignIn = <E>(
  target: ToolsTarget<E>,
): Effect.Effect<SignInProbe, ToolsSignInRequired> => {
  if (target.local || (target.authKind !== "sign-in" && target.authKind !== "access-token"))
    return Effect.succeed("skipped");
  const initial = target.initialToken;
  return whoami(
    initial === undefined ? target : { ...target, token: Effect.succeed(initial) },
  ).pipe(
    Effect.matchEffect({
      onSuccess: () => Effect.succeed<SignInProbe>("verified"),
      onFailure: (error) =>
        Schema.is(ToolsSignInRequired)(error)
          ? Effect.fail(new ToolsSignInRequired({ host: target.host }))
          : Effect.succeed<SignInProbe>(
              Schema.is(WhoamiUnavailable)(error) ? "unavailable" : "deferred",
            ),
    }),
    Effect.timeoutOrElse({
      duration: Duration.seconds(5),
      orElse: () => Effect.succeed<SignInProbe>("deferred"),
    }),
  );
};

export const relayInstructions =
  "The `executor` CLI is available in this shell and reaches these same tools: `executor search`, `describe`, `call`, `execute`, `resume` and `skills`. For a large result, prefer `executor call` or `executor execute` with its output redirected to a file, for example `executor execute --file program.js > result.json`, then read only the parts you need.";

const InitializeResult = Schema.Struct({
  protocolVersion: Schema.String,
  instructions: Schema.optional(Schema.String),
});
const DiscoverResult = Schema.Struct({ instructions: Schema.optional(Schema.String) });

const withRelayInstructions = (instructions: string | undefined, profile: string | undefined) =>
  [
    instructions,
    relayInstructions,
    ...(profile === undefined
      ? []
      : [`Pass --profile ${profile} to these CLI commands to use this MCP server's sign-in.`]),
  ]
    .filter(Boolean)
    .join("\n\n");

const Stateless = Schema.Struct({
  params: Schema.Struct({
    _meta: Schema.Struct({ "io.modelcontextprotocol/protocolVersion": Schema.String }),
  }),
});
const Cancellation = Schema.Struct({
  method: Schema.Literal("notifications/cancelled"),
  params: Schema.Struct({ requestId: Schema.Union([Schema.String, Schema.Number]) }),
});
const decodeJsonBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const relayAnswer = (error: unknown) => {
  const text = error instanceof SdkHttpError ? error.data["text"] : undefined;
  return typeof text === "string" ? text : undefined;
};

const hostAnswer = (error: unknown, id: string | number) => {
  if (!(error instanceof SdkHttpError) || error.status === 401 || error.status === 403)
    return Option.none();
  const text = relayAnswer(error);
  return (text === undefined ? Option.none() : decodeJsonBody(text)).pipe(
    Option.filter(
      (body): body is JSONRPCErrorResponse => isJSONRPCErrorResponse(body) && body.id === id,
    ),
  );
};

type RelayIdentity = Pick<ToolsTarget, "host" | "authKind">;

const signInRefusal = (
  host: string | undefined,
  authKind: RelayIdentity["authKind"],
  lapsed: boolean,
  profile?: string,
) => {
  const where = host === undefined ? "" : ` for ${host}`;
  const login = `executor login${host === undefined ? "" : ` --host ${host}`}${profile === undefined ? "" : ` --profile ${profile}`}`;
  if (authKind === "access-token")
    return {
      message: `EXECUTOR_ACCESS_TOKEN${where} was rejected (NotSignedIn, HTTP 401).`,
      action: `Update EXECUTOR_ACCESS_TOKEN, or unset it and run \`${login}\`, then restart this MCP server.`,
    };
  if (authKind === "api-key" || authKind === "local")
    return {
      message: `The local credential${where} was rejected (NotSignedIn, HTTP 401).`,
      action:
        authKind === "api-key"
          ? "Set EXECUTOR_API_KEY to this host's API key, then restart this MCP server."
          : "Check that the local Executor is running, then restart this MCP server.",
    };
  return {
    message: `Sign-in${where} ${lapsed ? "has lapsed" : "is missing or has lapsed"} (NotSignedIn, HTTP 401).`,
    action: `Run \`${login}\` in a terminal, then ${lapsed ? "retry the request" : "restart this MCP server"}.`,
  };
};

export const relayRefusal = (
  failure: unknown,
  target?: RelayIdentity,
  { lapsed = false } = {},
): string | undefined => {
  if (Schema.is(ToolsSignInRequired)(failure)) {
    const { message, action } = signInRefusal(
      target?.host ?? failure.host,
      target?.authKind,
      lapsed,
      failure.profile,
    );
    return `${message} ${action}`;
  }
  if (Schema.is(KeyringLocked)(failure)) return keyringLockedMessage;
  if (Schema.is(AppClientError)(failure)) return "Executor refused this request (HTTP 403).";
  if (Schema.is(HostRequestFailed)(failure) && failure.answer !== undefined)
    return `Executor refused this request (HTTP ${failure.status ?? 403}, ${failure.answer.code}): ${failure.answer.message}${failure.answer.recovery === undefined ? "" : ` Next step: ${failure.answer.recovery.action}`}`;
  if (Schema.is(HostRequestFailed)(failure))
    return failure.reason === "network"
      ? "Executor did not answer. Check that it is running and reachable, then retry."
      : failure.reason === "response"
        ? "Executor's answer could not be read; this CLI and Executor may be different releases."
        : `Executor answered HTTP ${failure.status ?? "error"}.${failure.diagnostic === undefined ? "" : ` The host said: ${failure.diagnostic}`}`;
  return undefined;
};

const sessionForgotten = (error: unknown) => error instanceof SdkHttpError && error.status === 404;

const reinitializeTimeoutMs = 60_000;

class ReinitializeFailed extends Error {}

export const relay = <E>(target: ToolsTarget<E>, options?: { readonly probe: SignInProbe }) =>
  Effect.gen(function* () {
    const services = yield* Effect.context<never>();
    const report = (message: string) => Effect.runForkWith(services)(Console.error(message));
    let diagnosticToken =
      options !== undefined && options.probe !== "skipped" && target.initialToken !== undefined
        ? Redacted.value(target.initialToken)
        : undefined;
    let sentDifferentToken = false;
    const recordSent = (token: string) => {
      if (sentDifferentToken) return;
      if (diagnosticToken !== undefined && diagnosticToken !== token) {
        diagnosticToken = undefined;
        sentDifferentToken = true;
        return;
      }
      diagnosticToken = token;
    };
    const failureOf = toolFailure(target, "relay", (error) => {
      const text = relayAnswer(error);
      return text === undefined || diagnosticToken === undefined
        ? undefined
        : { text, secrets: [diagnosticToken] };
    });
    const downstream = yield* Effect.acquireRelease(
      Effect.sync(() => new StdioServerTransport()),
      (transport) => Effect.promise(() => transport.close()),
    );
    let clientInitialized = false;
    let authState: "initial" | "healthy" | "lapsed" =
      options?.probe === "verified" ? "healthy" : "initial";
    let lapseEpoch = 0;

    const sendDownstream = (message: JSONRPCMessage) =>
      downstream.send(message).catch(() => downstream.onclose?.());
    const notify = (level: "error" | "info", data: Record<string, unknown>) => {
      if (clientInitialized)
        void sendDownstream({
          jsonrpc: "2.0",
          method: "notifications/message",
          params: { level, logger: "executor-mcp", data },
        });
    };
    const noteFailure = (failure: unknown) => {
      if (!Schema.is(ToolsSignInRequired)(failure)) return false;
      if (authState !== "lapsed") {
        authState = "lapsed";
        lapseEpoch++;
        const { message, action } = signInRefusal(target.host, target.authKind, true);
        report(`executor mcp: ALERT [NotSignedIn] ${message} ${action}`);
        notify("error", { code: "NotSignedIn", status: 401, host: target.host, message, action });
      }
      return true;
    };
    const fetchWithCredential = authorizedFetch(target, recordSent);
    const open = () =>
      new RelayUpstreamTransport(new URL(target.url), {
        fetch: async (input, init) => {
          const startedEpoch = lapseEpoch;
          const response = await fetchWithCredential(input, init);
          if (response.ok && startedEpoch === lapseEpoch) {
            if (authState === "lapsed") {
              const message = `Sign-in for ${target.host} restored.`;
              report(`executor mcp: ${message}`);
              notify("info", { code: "SignInRestored", host: target.host, message });
            }
            authState = "healthy";
          }
          return response;
        },
      });
    let upstream = open();
    yield* Effect.addFinalizer(() => Effect.promise(() => upstream.close()));

    yield* Effect.callback<void>((resume) => {
      const instructing = new Map<string | number, "initialize" | "server/discover">();
      let initialize: JSONRPCRequest | undefined;
      const reinitializing = new Map<string, (message: JSONRPCMessage) => void>();
      let reinitializations = 0;
      let reopening: Promise<void> | undefined;
      const stateless = new Map<string | number, AbortController>();
      const refusalOf = (failure: unknown) =>
        relayRefusal(failure, target, { lapsed: authState === "lapsed" }) ??
        "Executor did not answer this request.";

      const wire = (transport: RelayUpstreamTransport) => {
        transport.onmessage = (message) => {
          if (
            (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) &&
            typeof message.id === "string"
          ) {
            const answer = reinitializing.get(message.id);
            if (answer !== undefined) return answer(message);
          }
          if (isJSONRPCErrorResponse(message) && message.id !== undefined) {
            instructing.delete(message.id);
            stateless.delete(message.id);
          }
          if (isJSONRPCResultResponse(message)) stateless.delete(message.id);
          let forwarded: JSONRPCMessage = message;
          const answered = isJSONRPCResultResponse(message)
            ? instructing.get(message.id)
            : undefined;
          if (isJSONRPCResultResponse(message) && answered !== undefined) {
            instructing.delete(message.id);
            const instructions =
              answered === "initialize"
                ? Option.map(
                    Schema.decodeUnknownOption(InitializeResult)(message.result),
                    (initialized) => {
                      transport.setProtocolVersion(initialized.protocolVersion);
                      return initialized.instructions;
                    },
                  )
                : Option.map(
                    Schema.decodeUnknownOption(DiscoverResult)(message.result),
                    (discovered) => discovered.instructions,
                  );
            if (Option.isSome(instructions))
              forwarded = {
                ...message,
                result: {
                  ...message.result,
                  instructions: withRelayInstructions(instructions.value, target.profile),
                },
              };
          }
          void sendDownstream(forwarded);
          if (answered === "initialize") clientInitialized = true;
        };
        transport.onerror = (error) => {
          if (transport !== upstream || sessionForgotten(error)) return;
          const failure = failureOf(error);
          if (!noteFailure(failure)) report(`executor mcp: ${refusalOf(failure)}`);
        };
      };

      const reopen = (lost: RelayUpstreamTransport, original: JSONRPCRequest) => {
        if (upstream !== lost) return Promise.resolve();
        reopening ??= (async () => {
          const fresh = open();
          wire(fresh);
          await fresh.start();
          const id = `executor-mcp-relay-initialize-${++reinitializations}`;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const answered = new Promise<JSONRPCMessage>((resolve, reject) => {
            reinitializing.set(id, resolve);
            timer = setTimeout(
              () => reject(new ReinitializeFailed("The host did not answer initialize.")),
              reinitializeTimeoutMs,
            );
          });
          try {
            await fresh.send({ ...original, id });
            const answer = await answered;
            const initialized = isJSONRPCResultResponse(answer)
              ? Schema.decodeUnknownOption(InitializeResult)(answer.result)
              : Option.none();
            if (Option.isNone(initialized))
              throw new ReinitializeFailed("The host refused initialize.");
            fresh.setProtocolVersion(initialized.value.protocolVersion);
            await fresh.send({ jsonrpc: "2.0", method: "notifications/initialized" });
          } catch (error) {
            await fresh.close();
            throw error;
          } finally {
            clearTimeout(timer);
            reinitializing.delete(id);
          }
          upstream = fresh;
          await lost.close();
        })().finally(() => {
          reopening = undefined;
        });
        return reopening;
      };

      const forward = async (message: JSONRPCMessage, cancelled?: AbortSignal) => {
        const via = upstream;
        try {
          await via.send(
            message,
            cancelled === undefined ? undefined : { requestSignal: cancelled },
          );
        } catch (error) {
          const original = initialize;
          if (
            !sessionForgotten(error) ||
            via.sessionId === undefined ||
            original === undefined ||
            !isJSONRPCRequest(message) ||
            message.method === "initialize"
          )
            throw error;
          await reopen(via, original);
          await upstream.send(message);
        }
      };

      wire(upstream);
      downstream.onmessage = (message) => {
        if (
          isJSONRPCRequest(message) &&
          (message.method === "initialize" || message.method === "server/discover")
        )
          instructing.set(message.id, message.method);
        if (isJSONRPCRequest(message) && message.method === "initialize") initialize = message;
        if (Schema.is(Cancellation)(message)) {
          const cancelled = stateless.get(message.params.requestId);
          stateless.delete(message.params.requestId);
          cancelled?.abort();
          if (cancelled !== undefined || Schema.is(Stateless)(message)) return;
        }
        const request =
          isJSONRPCRequest(message) && Schema.is(Stateless)(message)
            ? new AbortController()
            : undefined;
        if (request !== undefined && isJSONRPCRequest(message)) stateless.set(message.id, request);
        forward(message, request?.signal).catch((error: unknown) => {
          if (request?.signal.aborted === true) return;
          const failure = failureOf(error);
          const signInRequired = noteFailure(failure);
          const refusal =
            error instanceof ReinitializeFailed
              ? `Executor no longer knows this MCP session, and opening a new one failed: ${error.message}`
              : refusalOf(failure);
          if (!isJSONRPCRequest(message)) {
            if (!signInRequired) report(`executor mcp: ${refusal}`);
            return;
          }
          stateless.delete(message.id);
          instructing.delete(message.id);
          const refused: JSONRPCErrorResponse = {
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32603, message: refusal },
          };
          return downstream.send(
            request === undefined
              ? refused
              : Option.getOrElse(hostAnswer(error, message.id), () => refused),
          );
        });
      };
      downstream.onerror = () => resume(Effect.void);
      downstream.onclose = () => resume(Effect.void);
      process.stdin.once("end", () => resume(Effect.void));
      upstream
        .start()
        .then(() => downstream.start())
        .catch(() => resume(Effect.void));
    });
  }).pipe(Effect.scoped);
