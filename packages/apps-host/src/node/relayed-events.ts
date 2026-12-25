import { Clock, Effect, Option, Redacted, Schema } from "effect";
import { McpSchema } from "effect/ai";
import type { AppEventType, McpBackend } from "@executor-js/mcp";
import {
  EventCallbackFailed,
  EventNotFound,
  EventSubscriptionInvalid,
  type AppId,
  type Executor,
} from "@executor-js/sdk/core";
import type { CallerIdentity } from "../../../apps-next/src/contract.ts";
import type { CallPins } from "../contracts/host-api.ts";
import type { ControlPlane } from "./control-plane.ts";
import { declaredEventTypesByApp } from "./events-sink.ts";

const EventName = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/u;

const Answer = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.optional(Schema.Unknown),
    error: Schema.optional(
      Schema.Struct({
        code: Schema.Number,
        message: Schema.String,
        data: Schema.optional(Schema.Unknown),
      }),
    ),
  }),
);

const Listed = Schema.Struct({
  events: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      description: Schema.optional(Schema.String),
      delivery: Schema.Array(Schema.String),
      inputSchema: Schema.Record(Schema.String, Schema.Unknown),
      payloadSchema: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
});

const Granted = Schema.Struct({ refreshBefore: Schema.NullOr(Schema.String) });

class AppEventsAnswer extends Schema.TaggedError<AppEventsAnswer>()("AppEventsAnswer", {
  message: Schema.String,
}) {}

type Backend = McpBackend<Error>;

const refusalOf = (
  error: { readonly code: number; readonly message: string } | undefined,
): EventNotFound | EventSubscriptionInvalid | EventCallbackFailed | AppEventsAnswer =>
  error === undefined
    ? new EventNotFound({ kind: "event" })
    : error.code === McpSchema.NOT_FOUND_ERROR_CODE
      ? new EventNotFound({ kind: "event" })
      : error.code === McpSchema.INVALID_PARAMS_ERROR_CODE
        ? new EventSubscriptionInvalid({ field: "arguments", message: error.message })
        : error.code === McpSchema.CALLBACK_ENDPOINT_ERROR_CODE
          ? new EventCallbackFailed({ reason: "challenge_failed" })
          : new AppEventsAnswer({ message: error.message });

export const relayedEvents = (input: {
  readonly executor: Executor;
  readonly plane: ControlPlane;
  readonly backend: Backend;
  readonly caller: Effect.Effect<CallerIdentity, Error>;
  readonly pins?: ((app: string) => Effect.Effect<CallPins | undefined, Error>) | undefined;
  readonly url: (subscription: string) => string;
  readonly admit: (app: AppId) => Effect.Effect<void, Error>;
  readonly permitsEvent: (app: AppId, event: string) => Effect.Effect<boolean, Error>;
}): Pick<Backend, "subscribeEvent" | "unsubscribeEvent"> & {
  readonly eventDefinitions: () => Effect.Effect<ReadonlyArray<AppEventType>, Error>;
} => {
  const { executor, plane, backend, caller, url: relayUrl, admit, permitsEvent } = input;
  const authorize = (app: AppId, event: string) =>
    Effect.gen(function* () {
      yield* admit(app);
      if (!(yield* permitsEvent(app, event))) return yield* new EventNotFound({ kind: "event" });
    });
  const rpc = (app: string, method: string, params: Readonly<Record<string, unknown>>) =>
    Effect.gen(function* () {
      const deployment = yield* plane.active(app);
      if (deployment === undefined || deployment.mcp_path === null) return undefined;
      const running = yield* plane.host;
      const response = yield* running.call(
        app,
        new Request(`http://app.internal${deployment.mcp_path}`, {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            "mcp-protocol-version": "2026-07-28",
            "mcp-method": method,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method,
            params: {
              ...params,
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientInfo": { name: "executor", version: "1.0.0" },
                "io.modelcontextprotocol/clientCapabilities": {},
              },
            },
          }),
        }),
        yield* caller,
        {
          via: "internal",
          from: "gateway",
          build: deployment.build,
          pins: yield* input.pins?.(app) ?? Effect.succeed(undefined),
        },
      );
      const text = yield* Effect.promise(() => response.text());
      const answer = Schema.decodeUnknownOption(Answer)(text);
      if (Option.isNone(answer))
        return yield* new AppEventsAnswer({
          message: `The app's MCP server answered ${method} with HTTP ${response.status}`,
        });
      return answer.value;
    });
  const listedBy = (app: string) =>
    Effect.gen(function* () {
      const answer = yield* rpc(app, "events/list", {});
      const none = new Map<string, (typeof Listed.Type)["events"][number]>();
      if (answer === undefined || answer.error !== undefined) return none;
      const listed = Schema.decodeUnknownOption(Listed)(answer.result);
      if (Option.isNone(listed)) return none;
      for (const event of listed.value.events)
        if (
          event.delivery.includes("webhook") &&
          event.name.length <= 64 &&
          EventName.test(event.name)
        )
          none.set(event.name, event);
      return none;
    });
  const declaredNames = (app: AppId) =>
    Effect.map(
      executor.events.definitions({ app }),
      (definitions) => new Set<string>(definitions.map((definition) => definition.name)),
    );
  const relayedEvent = (app: AppId, event: string) =>
    Effect.gen(function* () {
      if ((yield* declaredNames(app)).has(event)) return undefined;
      return (yield* listedBy(app)).get(event);
    });
  const relayedOf = (
    app: { readonly id: AppId; readonly slug: string },
    declared: ReadonlySet<string>,
  ) =>
    Effect.gen(function* () {
      const listed = yield* listedBy(app.id);
      return [...listed.values()].flatMap((event): ReadonlyArray<AppEventType> =>
        declared.has(event.name)
          ? []
          : [
              {
                slug: app.slug,
                name: event.name,
                description: event.description ?? event.name,
                filters: event.inputSchema,
                payload: event.payloadSchema ?? {},
                relayed: true,
              },
            ],
      );
    }).pipe(
      Effect.timeout("10 seconds"),
      Effect.catch((failure) =>
        Effect.as(
          Effect.logWarning("An app's relayed events could not be listed; its others stand", {
            app: app.id,
            failure: String(failure),
          }),
          [] as ReadonlyArray<AppEventType>,
        ),
      ),
    );
  const stop = (id: Parameters<Executor["events"]["stop"]>[0]["id"]) =>
    executor.events.stop({ id, reason: "unsubscribed" }).pipe(Effect.ignore);
  return {
    eventDefinitions: () =>
      Effect.gen(function* () {
        const apps = yield* backend.listApps();
        const definitions = yield* Effect.forEach(
          apps,
          (app) =>
            Effect.gen(function* () {
              if (!(yield* Effect.isSuccess(admit(app.id)))) return [];
              const declared = (yield* declaredEventTypesByApp(executor, [app]))[0]?.events ?? [];
              const relayed =
                app.activeVersion === null
                  ? yield* relayedOf(app, new Set(declared.map((event) => event.name)))
                  : [];
              return yield* Effect.filter([...declared, ...relayed], (event) =>
                permitsEvent(app.id, event.name),
              );
            }),
          { concurrency: 4 },
        );
        return definitions.flat();
      }),
    subscribeEvent: (request) =>
      Effect.gen(function* () {
        const { target } = request;
        if (target.app === null || target.event === null)
          return yield* backend.subscribeEvent(request);
        yield* authorize(target.app, target.event);
        const relayed = yield* relayedEvent(target.app, target.event);
        if (relayed === undefined) return yield* backend.subscribeEvent(request);
        const grant = yield* backend.subscribeEvent({
          ...request,
          relayed: { filters: relayed.inputSchema },
        });
        const secret = yield* executor.events.relaySecret({ id: grant.id });
        const now = yield* Clock.currentTimeMillis;
        const answer = yield* authorize(target.app, target.event).pipe(
          Effect.andThen(
            rpc(target.app, "events/subscribe", {
              name: target.event,
              arguments: request.key.arguments,
              delivery: {
                mode: "webhook",
                url: relayUrl(grant.id),
                secret: Redacted.value(secret),
              },
              ttlMs: Math.max(1, grant.refreshBefore.getTime() - now),
            }),
          ),
          Effect.tapError(() => stop(grant.id)),
        );
        if (answer === undefined || answer.error !== undefined) {
          yield* stop(grant.id);
          return yield* Effect.fail(refusalOf(answer?.error));
        }
        const upstream = Option.getOrUndefined(Schema.decodeUnknownOption(Granted)(answer.result));
        const upstreamBefore =
          upstream?.refreshBefore === null || upstream?.refreshBefore === undefined
            ? Number.NaN
            : Date.parse(upstream.refreshBefore);
        return Number.isNaN(upstreamBefore) || upstreamBefore >= grant.refreshBefore.getTime()
          ? grant
          : { id: grant.id, refreshBefore: new Date(upstreamBefore) };
      }),
    unsubscribeEvent: (request) =>
      Effect.gen(function* () {
        const existing = yield* backend.findEventSubscription(request.key);
        yield* backend.unsubscribeEvent(request);
        if (existing === null || existing.app === null || existing.event === null) return;
        const declared = yield* declaredNames(existing.app).pipe(Effect.option);
        if (Option.isSome(declared) && declared.value.has(existing.event)) return;
        const answer = yield* rpc(existing.app, "events/unsubscribe", {
          name: existing.event,
          arguments: existing.arguments,
          delivery: { mode: "webhook", url: relayUrl(existing.id) },
        }).pipe(Effect.option);
        if (Option.isNone(answer) || answer.value?.error !== undefined)
          yield* Effect.logWarning(
            "The app did not unsubscribe a relayed event; its deliveries to Executor are refused",
            { app: existing.app },
          );
      }),
  };
};
