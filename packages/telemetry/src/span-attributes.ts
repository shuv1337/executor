import { Effect, Exit, Layer, Option, Schema, Tracer } from "effect";
import { HttpClient, HttpMiddleware } from "effect/http";
import { declaredOwner, ownerAttribute } from "./ownership.ts";
import { recordedCause } from "./recorded-failure.ts";
import type { TraceSampler } from "./sampling.ts";

class LogicalOperationFailed extends Schema.TaggedError<LogicalOperationFailed>()(
  "LogicalOperationFailed",
  {},
) {}

const httpNamespaces = ["http.", "url.", "server.", "client.", "user_agent."];

export const httpSpanAttributeAllowlist: ReadonlySet<string> = new Set([
  "http.request.method",
  "http.response.status_code",
  "server.address",
  "url.scheme",
  "url.path",
  "http.route",
  "http.request.header.content-type",
  "http.request.header.content-length",
  "http.request.header.user-agent",
  "http.response.header.content-type",
  "http.response.header.content-length",
  "user_agent.original",
  "client.address",
]);

export const spanAttributeAllowed = (key: string): boolean => {
  const name = key.toLowerCase();
  return (
    !httpNamespaces.some((namespace) => name.startsWith(namespace)) ||
    httpSpanAttributeAllowlist.has(name)
  );
};

const allowedEntries = (attributes: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(attributes).filter(([key]) => spanAttributeAllowed(key)));

export const recordRoute = (template: `/${string}`) =>
  Effect.annotateCurrentSpan("http.route", template);

export const routeTemplates = (templates: Iterable<`/${string}`>) => {
  const known = [...new Set(templates)]
    .map((template) => ({ template, segments: template.split("/") }))
    .sort(
      (a, b) =>
        a.segments.filter((segment) => segment.startsWith(":")).length -
        b.segments.filter((segment) => segment.startsWith(":")).length,
    );
  const match = (path: string) => {
    const segments = path.split("/");
    return known.find(
      (route) =>
        route.segments.length === segments.length &&
        route.segments.every((segment, index) =>
          segment.startsWith(":") ? segments[index] !== "" : segment === segments[index],
        ),
    )?.template;
  };
  return {
    match,
    record: (path: string) => {
      const template = match(path);
      return template === undefined ? Effect.void : recordRoute(template);
    },
  };
};

<<<<<<< HEAD
/**
 * Delegate to the real span and drop disallowed attributes before they are set.
 * The exporter still sees one span; the values simply never arrive.
 *
 * Once the router records a server span's route, its `url.path` is that route's template. A
 * route's parameters are chosen by apps and callers: a skill or tool name, an organization's slug
 * where its ID would also do. The same parameter name can hold an opaque ID on one route and a
 * chosen name on another, so no value is kept, such as `/v1/apps/:app/skills/:name`. A wildcard
 * keeps no part of the rest of the path either: an SSO provider's ID, a site page or a scanner's
 * probe all record `/api/auth/*`, `/docs/*` or `/api/*`. A handler that serves a fixed set of
 * endpoints under its wildcard names the request's endpoint with `routeTemplates`.
 */
const allowlistedSpan = (
  span: Tracer.Span,
  propagatesSampled: boolean,
  ended: () => void,
): Tracer.Span => {
=======
const allowlistedSpan = (span: Tracer.Span, ended: () => void): Tracer.Span => {
>>>>>>> 3cecd7141d0a84a485ef2ea5db8eebeabc8c4a53
  let path = false;
  let route: string | undefined;
  return {
    _tag: "Span",
    get name() {
      return span.name;
    },
    get spanId() {
      return span.spanId;
    },
    get traceId() {
      return span.traceId;
    },
    get parent() {
      return span.parent;
    },
    get annotations() {
      return span.annotations;
    },
    get status() {
      return span.status;
    },
    get attributes() {
      return span.attributes;
    },
    get links() {
      return span.links;
    },
    // Propagation reads this flag; the exporter reads the recorded span's own.
    get sampled() {
      return propagatesSampled && span.sampled;
    },
    get kind() {
      return span.kind;
    },
    end: (endTime: bigint, exit: Exit.Exit<unknown, unknown>) => {
      span.end(
        endTime,
        Exit.isSuccess(exit)
          ? span.attributes.get("executor.outcome") === "failed"
            ? Exit.fail(new LogicalOperationFailed())
            : exit
          : Exit.failCause(recordedCause(exit.cause)),
      );
      ended();
    },
    attribute: (key: string, value: unknown) => {
      if (!spanAttributeAllowed(key)) return;
      if (key === "url.path" && typeof value === "string") {
        path = true;
        span.attribute(key, route ?? value);
        return;
      }
      if (key === "http.route" && typeof value === "string") {
        route = value;
        if (path) span.attribute("url.path", value);
      }
      span.attribute(key, value);
    },
    event: (name: string, startTime: bigint, attributes?: Record<string, unknown>) =>
      span.event(
        name,
        startTime,
        attributes === undefined ? undefined : allowedEntries(attributes),
      ),
    addLinks: (links: ReadonlyArray<Tracer.SpanLink>) => span.addLinks(links),
  };
};

const httpSpanNames = Layer.mergeAll(
  Layer.succeed(HttpMiddleware.SpanNameGenerator, (request) => `http.server ${request.method}`),
  Layer.succeed(HttpClient.SpanNameGenerator, (request) => `http.client ${request.method}`),
);

/**
 * Wrap whichever tracer is already in scope; provide this above the exporter. `recordAll` records
 * every span whatever its parent's sampled flag; a `sampler` decides instead which traces reach the
 * exporter (see `sampling.ts`). With `propagation: "unsampled"`, spans are recorded as before but
 * tell the services they call that they were not sampled.
 * `ended` runs after each span has ended, once the exporter holds it.
 */
export const spanAttributes = (
  clock?: "system" | "cloudflare-io",
  recordAll = false,
  sampler?: TraceSampler,
  propagation: "sampled" | "unsampled" = "sampled",
  ended: () => void = () => {},
): Layer.Layer<never> =>
  Layer.merge(httpSpanNames, tracerWithAllowlist(clock, recordAll, sampler, propagation, ended));

const tracerWithAllowlist = (
  clock: "system" | "cloudflare-io" | undefined,
  recordAll: boolean,
  sampler: TraceSampler | undefined,
  propagation: "sampled" | "unsampled",
  ended: () => void,
): Layer.Layer<never> =>
  Layer.effect(Tracer.Tracer)(
    Tracer.Tracer.pipe(
      Effect.map((tracer) => ({
        ...tracer,
        span: (options) => {
          const span = allowlistedSpan(
            sampler !== undefined
              ? sampler.span(tracer, options)
              : tracer.span(recordAll ? { ...options, sampled: true } : options),
            propagation === "sampled",
            ended,
          );
          if (
            recordAll &&
            Option.isSome(options.parent) &&
            options.parent.value._tag === "ExternalSpan"
          )
            span.attribute("executor.trace.parent_sampled", options.parent.value.sampled);
          if (clock !== undefined) span.attribute("executor.clock.type", clock);
          const owner = declaredOwner(options.annotations);
          if (owner !== undefined) span.attribute(ownerAttribute, owner);
          return span;
        },
      })),
    ),
  );

export const allowlistedSpans = spanAttributes();
