import { expect } from "@effect/vitest";
import { makeControlledClock, property, tests } from "@executor-js/lab";
import { Batch, dashboardBatchPath } from "@executor-js/dashboard-start/batch";
import { Clock, Effect, Exit, Fiber, Layer, Option, Schema, Tracer } from "effect";
import {
  Headers,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpTraceContext,
} from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { batchReads } from "../src/implementation/batch-browser.ts";
import { layerWithBatches } from "../src/implementation/batch-host.ts";
import { HostPipeline, inProcessApi } from "../src/implementation/in-process.ts";
import declarations from "./batch-traceparent.verifies.ts";

const seed = 20261225;

const TestApi = HttpApi.make("TestBatchTraceApi").add(
  HttpApiGroup.make("items")
    .add(HttpApiEndpoint.get("first", "/api/items/first", { success: Schema.String }))
    .add(HttpApiEndpoint.get("second", "/api/items/second", { success: Schema.String })),
);

const withWindowOrigin = (origin: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
      Object.defineProperty(globalThis, "window", {
        value: { location: { origin } },
        configurable: true,
        writable: true,
      });
      return previous;
    }),
    (previous) =>
      Effect.sync(() => {
        if (previous === undefined) Reflect.deleteProperty(globalThis, "window");
        else Object.defineProperty(globalThis, "window", previous);
      }),
  );

const decodeBatch = Schema.decodeUnknownSync(Schema.fromJsonString(Batch));

const unsampledTracerLayer = Layer.effect(Tracer.Tracer)(
  Effect.map(Tracer.Tracer, (tracer) =>
    Tracer.make({
      span: (options) => {
        const inner = tracer.span({ ...options, sampled: false });
        return {
          _tag: "Span",
          get name() {
            return inner.name;
          },
          get spanId() {
            return inner.spanId;
          },
          get traceId() {
            return inner.traceId;
          },
          get parent() {
            return inner.parent;
          },
          get annotations() {
            return inner.annotations;
          },
          get status() {
            return inner.status;
          },
          get attributes() {
            return inner.attributes;
          },
          get links() {
            return inner.links;
          },
          get sampled() {
            return false;
          },
          get kind() {
            return inner.kind;
          },
          end: (endTime: bigint, exit: Exit.Exit<unknown, unknown>) => inner.end(endTime, exit),
          attribute: (key: string, value: unknown) => inner.attribute(key, value),
          event: (name: string, startTime: bigint, attributes?: Record<string, unknown>) =>
            inner.event(name, startTime, attributes),
          addLinks: (links: ReadonlyArray<Tracer.SpanLink>) => inner.addLinks(links),
        };
      },
    }),
  ),
);

const runBatchedPair = (
  origin: string,
  mockResponse: (request: HttpClientRequest.HttpClientRequest) => void,
  run: (client: HttpClient.HttpClient) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const clock = yield* makeControlledClock(0);
    const mockClient = HttpClient.make((request) => {
      mockResponse(request);
      const ndjson =
        `${JSON.stringify({ id: 0, status: 200, contentType: "application/json", text: '"one"' })}\n` +
        `${JSON.stringify({ id: 1, status: 200, contentType: "application/json", text: '"two"' })}\n`;
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(ndjson, {
            status: 200,
            headers: { "content-type": "application/x-ndjson" },
          }),
        ),
      );
    }).pipe(
      HttpClient.mapRequest((request) =>
        request.url.startsWith("/") ? HttpClientRequest.prependUrl(request, origin) : request,
      ),
    );
    const batchedClient = batchReads(TestApi)(mockClient);
    const fiber = yield* clock.fork(
      Effect.gen(function* () {
        const tracked = yield* clock.track("batch-window");
        yield* tracked.done;
        yield* run(batchedClient);
      }).pipe(Effect.provideService(Clock.Clock, clock.clock)),
    );
    yield* clock.sleeping("4 millis");
    yield* clock.advance("5 millis");
    yield* Fiber.join(fiber);
  });

tests(declarations, {
  "unsampled-stays-unsampled": property(
    {
      firstSampled: Schema.Boolean,
      secondSampled: Schema.Boolean,
      inProcessSampled: Schema.Boolean,
    },
    ({ firstSampled, secondSampled, inProcessSampled }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const origin = "http://localhost:3000";
          yield* withWindowOrigin(origin);
          const seenBatches: Array<Batch> = [];

          yield* runBatchedPair(
            origin,
            (request) => {
              if (request.body._tag === "Uint8Array") {
                seenBatches.push(decodeBatch(new TextDecoder().decode(request.body.body)));
              }
            },
            (batchedClient) =>
              Effect.all(
                [
                  batchedClient
                    .get(`${origin}/api/items/first`)
                    .pipe(Effect.withSpan("read.first", { sampled: firstSampled }), Effect.orDie),
                  batchedClient
                    .get(`${origin}/api/items/second`)
                    .pipe(Effect.withSpan("read.second", { sampled: secondSampled }), Effect.orDie),
                ],
                { concurrency: "unbounded" },
              ).pipe(Effect.asVoid),
          );

          expect(seenBatches).toHaveLength(1);
          const batch = seenBatches[0]!;
          const firstRead = batch.reads.find((read) => read.endpoint === "first")!;
          const secondRead = batch.reads.find((read) => read.endpoint === "second")!;
          expect(firstRead.traceparent).toMatch(
            new RegExp(`^00-[0-9a-f]{32}-[0-9a-f]{16}-${firstSampled ? "01" : "00"}$`),
          );
          expect(secondRead.traceparent).toMatch(
            new RegExp(`^00-[0-9a-f]{32}-[0-9a-f]{16}-${secondSampled ? "01" : "00"}$`),
          );

          const browserBatches: Array<Batch> = [];
          yield* runBatchedPair(
            origin,
            (request) => {
              if (request.body._tag === "Uint8Array") {
                browserBatches.push(decodeBatch(new TextDecoder().decode(request.body.body)));
              }
            },
            (browserClient) =>
              Effect.all(
                [
                  browserClient
                    .get(`${origin}/api/items/first`)
                    .pipe(Effect.withSpan("ui.api.first"), Effect.orDie),
                  browserClient
                    .get(`${origin}/api/items/second`)
                    .pipe(Effect.withSpan("ui.api.second"), Effect.orDie),
                ],
                { concurrency: "unbounded" },
              ).pipe(Effect.provide(unsampledTracerLayer), Effect.asVoid),
          );
          expect(browserBatches[0]!.reads.every((read) => read.traceparent?.endsWith("-00"))).toBe(
            true,
          );

          const observedHost: Array<{
            readonly route: string;
            readonly spanSampled: boolean;
            readonly parentSampled: boolean | undefined;
            readonly headerTraceparent: string | undefined;
            readonly leakedHeaders: ReadonlyArray<string>;
          }> = [];
          const strippedHeaders = [
            "b3",
            "tracestate",
            "x-b3-traceid",
            "x-b3-spanid",
            "x-b3-sampled",
            "x-b3-flags",
          ] as const;
          const recordEndpoint = (route: string) =>
            Effect.gen(function* () {
              const span = yield* Effect.option(Effect.currentSpan);
              const req = yield* HttpServerRequest.HttpServerRequest;
              const parent = Option.flatMap(span, (s) => s.parent);
              observedHost.push({
                route,
                spanSampled: Option.isSome(span) && span.value.sampled,
                parentSampled: Option.isSome(parent) ? parent.value.sampled : undefined,
                headerTraceparent: req.headers.traceparent,
                leakedHeaders: strippedHeaders.filter((name) => req.headers[name] !== undefined),
              });
              return route;
            });
          const apiImpl = HttpApiBuilder.group(TestApi, "items", (handlers) =>
            handlers
              .handle("first", () => recordEndpoint("first"))
              .handle("second", () => recordEndpoint("second")),
          );
          const appLayer = layerWithBatches(TestApi).pipe(
            Layer.provide(apiImpl),
            Layer.provideMerge(HttpRouter.layer),
            Layer.provide(HttpServer.layerServices),
          );
          const webApp = HttpRouter.toWebHandler(appLayer, { disableLogger: true });
          const envelopeTraceId = "0123456789abcdef0123456789abcdef";
          const envelopeSpanId = "0123456789abcdef";
          try {
            const response = yield* Effect.promise(() =>
              webApp.handler(
                new Request(`${origin}${dashboardBatchPath}`, {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    origin,
                    "sec-fetch-site": "same-origin",
                    traceparent: `00-${envelopeTraceId}-${envelopeSpanId}-01`,
                    tracestate: "vendor=sampled",
                    b3: `${envelopeTraceId}-${envelopeSpanId}-1`,
                    "x-b3-traceid": envelopeTraceId,
                    "x-b3-spanid": envelopeSpanId,
                    "x-b3-sampled": "1",
                    "x-b3-flags": "1",
                  },
                  body: JSON.stringify(batch),
                }),
              ),
            );
            expect(response.status).toBe(200);
            yield* Effect.promise(() => response.text());
          } finally {
            yield* Effect.promise(() => webApp.dispose());
          }

          const firstHost = observedHost.find((entry) => entry.route === "first")!;
          const secondHost = observedHost.find((entry) => entry.route === "second")!;
          expect(firstHost.spanSampled).toBe(firstSampled);
          expect(firstHost.parentSampled).toBe(firstSampled);
          expect(firstHost.headerTraceparent).toBe(firstRead.traceparent);
          expect(firstHost.leakedHeaders).toEqual([]);
          expect(secondHost.spanSampled).toBe(secondSampled);
          expect(secondHost.parentSampled).toBe(secondSampled);
          expect(secondHost.headerTraceparent).toBe(secondRead.traceparent);
          expect(secondHost.leakedHeaders).toEqual([]);

          const forwardedHeaders: Array<{
            readonly traceparent: string | null;
            readonly b3Flags: string | null;
          }> = [];
          const docRequest = HttpServerRequest.fromWeb(
            new Request(`${origin}/org/demo`, {
              method: "GET",
              headers: { host: new URL(origin).host, "x-b3-flags": "1" },
            }),
          );
          const inProcessResult = yield* Effect.gen(function* () {
            const api = yield* inProcessApi;
            return yield* Effect.promise(() => api.document.apiFetch("/api/items/first"));
          }).pipe(
            Effect.withSpan("dashboard.document", { sampled: inProcessSampled }),
            Effect.provideService(HttpServerRequest.HttpServerRequest, docRequest),
            Effect.provideService(HostPipeline, async (req) => {
              forwardedHeaders.push({
                traceparent: req.headers.get("traceparent"),
                b3Flags: req.headers.get("x-b3-flags"),
              });
              return new Response("ok", { status: 200 });
            }),
          );
          expect(inProcessResult.status).toBe(200);
          expect(forwardedHeaders[0]?.b3Flags).toBeNull();
          expect(forwardedHeaders[0]?.traceparent).toMatch(
            new RegExp(`^00-[0-9a-f]{32}-[0-9a-f]{16}-${inProcessSampled ? "01" : "00"}$`),
          );
          expect(
            HttpTraceContext.fromHeaders(
              Headers.fromInput({ traceparent: forwardedHeaders[0]!.traceparent! }),
            ),
          ).toBeDefined();
        }),
      ),
    { seed, runs: 8 },
  ),
});
