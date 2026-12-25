import type { EventFollow, FollowedEvent } from "@executor-js/sdk/core";
import { Clock, Effect, Option, Predicate, Schema, Stream, type Scope } from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import { HttpServerResponse, type HttpServerRequest } from "effect/http";
import type { McpEventSelector } from "../contracts/backend.ts";
import type { McpOptions } from "../contracts/tools.ts";
import { carriesPush, decodeSelector, resolveTarget } from "./events.ts";
import type { JsonRpcId } from "./surface-response.ts";
import { withOperationSpan } from "./telemetry.ts";

export const eventsExtension = "io.modelcontextprotocol/events";

const protocolVersion = McpProtocol.v2026_07_28.protocolVersion;
const versionKey = "io.modelcontextprotocol/protocolVersion";
const capabilitiesKey = "io.modelcontextprotocol/clientCapabilities";
const subscriptionKey = "io.modelcontextprotocol/subscriptionId";

const streamErrorCode = {
  notFound: -32023,
  forbidden: -32024,
  resourceExhausted: -32025,
  unsupported: -32026,
} as const;

const heartbeat = { minMs: 5_000, defaultMs: 15_000, maxMs: 25_000 } as const;

const maxStreamsPerCaller = 32;

const StreamParams = Schema.Struct({
  name: Schema.NonEmptyString,
  arguments: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  cursor: Schema.optional(Schema.NullOr(Schema.String)),
  maxAgeMs: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  heartbeatMs: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
});

type Entry = {
  readonly id?: JsonRpcId | undefined;
  readonly method: string;
  readonly params?: Readonly<Record<string, unknown>> | undefined;
};

type StreamError = {
  readonly code: number;
  readonly message: string;
  readonly data?: Schema.Json | undefined;
};

const metadataOf = (params: Entry["params"]) => {
  const metadata = params?.["_meta"];
  return Predicate.isReadonlyObject(metadata) ? metadata : undefined;
};

export const opensEventStream = (
  request: HttpServerRequest.HttpServerRequest,
  raw: unknown,
  entry: Entry | undefined,
): entry is Entry & { readonly id: JsonRpcId } =>
  entry?.method === "events/stream" &&
  entry.id !== undefined &&
  Predicate.isReadonlyObject(raw) &&
  raw["jsonrpc"] === "2.0" &&
  (request.headers["mcp-protocol-version"] === protocolVersion ||
    metadataOf(entry.params)?.[versionKey] === protocolVersion);

const refusal = (id: JsonRpcId | null, error: StreamError, status = 200) =>
  HttpServerResponse.jsonUnsafe(
    { jsonrpc: "2.0", id, error },
    { status, headers: { "cache-control": "no-store" } },
  );

const mediaTypes = (header: string | undefined) =>
  (header ?? "").split(",").flatMap((part) => {
    const [type, ...parameters] = part.split(";").map((piece) => piece.trim().toLowerCase());
    const quality = parameters.find((parameter) => parameter.startsWith("q="));
    const value = quality === undefined ? 1 : Number(quality.slice(2));
    return type === undefined || !Number.isFinite(value) || value <= 0 || value > 1 ? [] : [type];
  });

const transportRefusal = (
  request: HttpServerRequest.HttpServerRequest,
  entry: Entry & { readonly id: JsonRpcId },
): HttpServerResponse.HttpServerResponse | undefined => {
  const { headers } = request;
  const invalid = McpSchema.INVALID_REQUEST_ERROR_CODE;
  if (headers["origin"] !== undefined)
    return refusal(
      null,
      {
        code: invalid,
        message: `Forbidden: Origin '${headers["origin"]}' may not call this MCP endpoint`,
      },
      403,
    );
  if (mediaTypes(headers["content-type"])[0] !== "application/json")
    return refusal(
      null,
      {
        code: invalid,
        message:
          "Unsupported Media Type: send JSON-RPC messages with Content-Type: application/json",
      },
      415,
    );
  const accepted = mediaTypes(headers["accept"]);
  if (!accepted.includes("application/json") || !accepted.includes("text/event-stream"))
    return refusal(
      null,
      {
        code: invalid,
        message:
          "Not Acceptable: the Accept header must list both application/json and text/event-stream",
      },
      406,
    );
  const badRequest = (code: number, message: string) => refusal(entry.id, { code, message }, 400);
  const mismatch = (message: string) => badRequest(McpSchema.HEADER_MISMATCH_ERROR_CODE, message);
  const metadata = metadataOf(entry.params);
  if (headers["mcp-protocol-version"] === undefined)
    return mismatch("MCP-Protocol-Version header is required");
  if (typeof metadata?.[versionKey] !== "string")
    return badRequest(
      McpSchema.INVALID_PARAMS_ERROR_CODE,
      `${versionKey} request metadata is required`,
    );
  if (metadata[versionKey] !== headers["mcp-protocol-version"])
    return mismatch("MCP-Protocol-Version header does not match request metadata");
  if (!Predicate.isReadonlyObject(metadata[capabilitiesKey]))
    return badRequest(
      McpSchema.INVALID_PARAMS_ERROR_CODE,
      `${capabilitiesKey} request metadata is required`,
    );
  if (headers["mcp-method"] !== entry.method)
    return mismatch("Mcp-Method header does not match request method");
  const name = headers["mcp-name"];
  if (name === undefined) return mismatch("Mcp-Name header is required");
  const requested = entry.params?.["name"];
  if (typeof requested !== "string" || McpServer.decodeNameHeader(name) !== requested)
    return mismatch("Mcp-Name header does not match request parameters");
  if (headers["mcp-session-id"] !== undefined)
    return badRequest(invalid, "events/stream has no session; send it without Mcp-Session-Id");
  return undefined;
};

const pushUnsupported = (message: string): StreamError => ({
  code: streamErrorCode.unsupported,
  message,
  data: { feature: "deliveryMode", value: "push" },
});

const notFound: StreamError = {
  code: streamErrorCode.notFound,
  message: "No event with this name",
  data: { kind: "event" },
};

const notAnObject: StreamError = {
  code: streamErrorCode.unsupported,
  message: "This event's data is no longer an object; list events and subscribe again",
  data: { feature: "payloadSchema", reason: "schema_changed" },
};

class PayloadChanged extends Schema.TaggedError<PayloadChanged>()("PayloadChanged", {}) {}

const tagged = <Tag extends string>(error: unknown, ...tags: ReadonlyArray<Tag>) =>
  tags.some((tag) => Predicate.isTagged(error, tag));

const streamError = (error: unknown): StreamError => {
  if (Schema.is(McpSchema.McpErrorBase)(error))
    return {
      code: error.code,
      message: error.message,
      ...(error.data === undefined ? {} : { data: error.data as Schema.Json }),
    };
  if (tagged(error, "EventNotFound")) return notFound;
  if (tagged(error, "PayloadChanged")) return notAnObject;
  if (tagged(error, "EventDefinitionChanged"))
    return {
      code: streamErrorCode.unsupported,
      message: "This event's arguments changed; list events and subscribe again",
      data: { feature: "inputSchema", reason: "schema_changed" },
    };
  if (tagged(error, "EventAccessRevoked"))
    return {
      code: streamErrorCode.forbidden,
      message: "This connection may no longer receive this event",
      data: { reason: "Access revoked" },
    };
  if (tagged(error, "GrantForbidden", "Forbidden"))
    return {
      code: streamErrorCode.forbidden,
      message: "This connection may not use this event",
    };
  if (tagged(error, "EventsUnavailable"))
    return pushUnsupported("This server cannot stream events");
  return error instanceof Error &&
    Predicate.isTagged(error, "EventSubscriptionInvalid") &&
    "field" in error &&
    typeof error.field === "string"
    ? {
        code: McpSchema.INVALID_PARAMS_ERROR_CODE,
        message: error.message,
        data: { field: error.field },
      }
    : { code: McpSchema.INTERNAL_ERROR_CODE, message: "The event stream failed" };
};

export const discoverEventStreams = (
  result: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> => {
  const capabilities = result["capabilities"];
  if (!Predicate.isReadonlyObject(capabilities)) return result;
  const extensions = capabilities["extensions"];
  return {
    ...result,
    capabilities: {
      ...capabilities,
      events: capabilities["events"] ?? {},
      extensions: {
        ...(Predicate.isReadonlyObject(extensions) ? extensions : {}),
        [eventsExtension]: {},
      },
    },
  };
};

const encoder = new TextEncoder();

const streamFrames = (id: JsonRpcId, heartbeatMs: number, followed: EventFollow) => {
  const _meta = { [subscriptionKey]: id };
  const frame = (message: Schema.Json) =>
    encoder.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", ...(message as object) })}\n\n`);
  const notify = (kind: string, params: Readonly<Record<string, unknown>>) =>
    frame({
      method: `notifications/events/${kind}`,
      params: { ...params, _meta },
    } as Schema.Json);
  const active = (cursor: string, truncated: boolean) =>
    notify("active", { cursor, truncated, heartbeatMs });

  return Stream.unwrap(
    Effect.map(Clock.currentTimeMillis, (openedAt) => {
      let sentAt = openedAt;
      let faulted = false;
      const framesOf = (
        item: FollowedEvent,
        now: number,
      ): Effect.Effect<ReadonlyArray<Uint8Array>, PayloadChanged> => {
        const wasFaulted = faulted;
        faulted = item.kind === "fault";
        if (item.kind === "event") {
          if (!Predicate.isReadonlyObject(item.data)) return Effect.fail(new PayloadChanged());
          const { kind: _, ...occurrence } = item;
          return Effect.succeed([notify("event", occurrence)]);
        }
        if (item.kind === "fault" && !wasFaulted)
          return Effect.succeed([
            notify("error", {
              error: {
                code: McpSchema.INTERNAL_ERROR_CODE,
                message: "Events could not be read; retrying",
              },
            }),
          ]);
        if (item.kind === "heartbeat" && item.truncated)
          return Effect.succeed([active(item.cursor, true)]);
        return Effect.succeed(
          now - sentAt >= heartbeatMs ? [notify("heartbeat", { cursor: item.cursor })] : [],
        );
      };
      return Stream.succeed(active(followed.cursor, followed.truncated)).pipe(
        Stream.concat(
          followed.events.pipe(
            Stream.mapEffect((item) =>
              Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis;
                const frames = yield* framesOf(item, now);
                if (frames.length > 0) sentAt = now;
                return frames;
              }),
            ),
            Stream.flattenIterable,
            Stream.catch((error) =>
              Stream.succeed(notify("terminated", { error: streamError(error) })),
            ),
          ),
        ),
        Stream.concat(Stream.succeed(frame({ id, result: { resultType: "complete", _meta } }))),
      );
    }),
  );
};

export const makeEventStreams = ({
  backend,
  caller,
  eventStreams,
}: Pick<McpOptions, "backend" | "caller" | "eventStreams">) => {
  const open = new Map<string, number>();
  const admit = Effect.flatMap(caller, (key) =>
    Effect.acquireRelease(
      Effect.suspend(() => {
        const held = open.get(key) ?? 0;
        if (held >= maxStreamsPerCaller)
          return Effect.fail(
            new McpSchema.McpErrorBase({
              code: streamErrorCode.resourceExhausted,
              message: "This connection already holds as many event streams as it may; close one",
              data: { limit: "subscriptions", max: maxStreamsPerCaller },
            }),
          );
        open.set(key, held + 1);
        return Effect.void;
      }),
      () =>
        Effect.sync(() => {
          const left = (open.get(key) ?? 1) - 1;
          if (left === 0) open.delete(key);
          else open.set(key, left);
        }),
    ),
  );
  const unsupported = (message: string) =>
    Effect.fail(new McpSchema.McpErrorBase(pushUnsupported(message)));
  const relayed = (selector: McpEventSelector): Effect.Effect<boolean, Error> =>
    Effect.map(backend.eventDefinitions?.() ?? Effect.succeed([]), (types) =>
      types.some(
        (type) =>
          type.relayed === true &&
          (selector.selection === undefined
            ? `${type.slug}.${type.name}` === selector.name
            : type.slug === selector.selection.app && type.name === selector.selection.event),
      ),
    );

  return (
    request: HttpServerRequest.HttpServerRequest,
    entry: Entry & { readonly id: JsonRpcId },
  ): Effect.Effect<HttpServerResponse.HttpServerResponse, never, Scope.Scope> =>
    Effect.gen(function* () {
      const refused = transportRefusal(request, entry);
      if (refused !== undefined) return refused;
      if (eventStreams !== true)
        return yield* unsupported("This server delivers events only by webhook");
      const decoded = Schema.decodeUnknownOption(StreamParams)(entry.params);
      if (Option.isNone(decoded))
        return refusal(entry.id, {
          code: McpSchema.INVALID_PARAMS_ERROR_CODE,
          message:
            "events/stream takes a name, and optionally arguments, a cursor, maxAgeMs and heartbeatMs",
        });
      const { cursor, maxAgeMs, heartbeatMs, ...params } = decoded.value;
      const selector = yield* decodeSelector(params);
      const target = yield* resolveTarget(backend, selector);
      if (target === undefined) return refusal(entry.id, notFound);
      yield* admit;
      const followed = yield* backend
        .followEvent({
          key: selector,
          target,
          ...(cursor === undefined ? {} : { cursor }),
          ...(maxAgeMs === undefined ? {} : { maxAgeMs }),
        })
        .pipe(
          Effect.catch((error) =>
            Effect.flatMap(
              Predicate.isTagged(error, "EventNotFound")
                ? relayed(selector)
                : Effect.succeed(false),
              (byWebhookOnly) =>
                byWebhookOnly
                  ? unsupported("This event is delivered only by webhook")
                  : Effect.fail<unknown>(error),
            ),
          ),
        );
      if (selector.selection === undefined && !carriesPush({ payload: followed.payload ?? {} }))
        return yield* unsupported(
          "This event's data is not an object, so it is delivered only by webhook",
        );
      const granted = Math.min(
        heartbeat.maxMs,
        Math.max(heartbeat.minMs, heartbeatMs ?? heartbeat.defaultMs),
      );
      return HttpServerResponse.stream(streamFrames(entry.id, granted, followed), {
        contentType: "text/event-stream",
        headers: { "cache-control": "no-store" },
      });
    }).pipe(
      Effect.catch((error) => Effect.succeed(refusal(entry.id, streamError(error)))),
      withOperationSpan("mcp.events.stream"),
    );
};
