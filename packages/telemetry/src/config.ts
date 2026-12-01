import { Config, Context, Effect, Option, Schema } from "effect";

export const telemetryRequestTimeout = "5 seconds" as const;

const Endpoint = Schema.String.check(
  Schema.makeFilter(
    (value) => {
      const url = URL.parse(value);
      return (
        url !== null &&
        ["http:", "https:"].includes(url.protocol) &&
        url.username === "" &&
        url.password === ""
      );
    },
    { message: "Expected an HTTP telemetry endpoint without URL credentials" },
  ),
);

export const TelemetryTarget = Schema.Struct({
  url: Endpoint,
  headers: Schema.optional(Schema.RedactedFromValue(Schema.Record(Schema.String, Schema.String))),
});
export type TelemetryTarget = typeof TelemetryTarget.Type;

<<<<<<< HEAD
/**
 * Which traces a process exporter records. A trace is kept when its head decision samples it (the
 * caller's sampled `traceparent`, or the trace ID's ratio under `rate`), when any of its spans fails
 * or answers with a server error, or when it runs for `slowMs` or longer. A rate of 1 records every
 * trace. Logs and metrics are never sampled.
 */
export const TraceSampling = Schema.Struct({
  rate: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  slowMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
/** Parsed trace sampling policy. */
export type TraceSampling = typeof TraceSampling.Type;

/** The fraction of ordinary traces self-hosted and local servers keep when the operator sets none. */
export const defaultTraceSampleRate = 0.1;
/** Root duration from which a trace is kept whatever its head decision. */
export const defaultTraceSlowMs = 1000;

/** Shared identity and independently selectable OTLP signals. */
=======
>>>>>>> 3cecd7141d0a84a485ef2ea5db8eebeabc8c4a53
export const TelemetryConfig = Schema.Struct({
  service: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
  environment: Schema.NonEmptyString,
  clock: Schema.optional(Schema.Literals(["system", "cloudflare-io"])),
  traces: Schema.optional(TelemetryTarget),
  logs: Schema.optional(TelemetryTarget),
  metrics: Schema.optional(TelemetryTarget),
  metricsProtocol: Schema.optional(Schema.Literals(["http/json", "http/protobuf"])),
  /** Absent: record every trace. Only process exporters (`telemetryLayer`) apply it. */
  sampling: Schema.optional(TraceSampling),
  /**
   * The sampled flag this process's spans send to the services they call. Absent or `sampled`: the
   * flag says the span was recorded. `unsampled`: spans are still recorded here, but callees apply
   * their own sampling policy. Browser pages use it so a page cannot make the server keep every
   * trace it starts.
   */
  propagation: Schema.optional(Schema.Literals(["sampled", "unsampled"])),
});
export type TelemetryConfig = typeof TelemetryConfig.Type;

export const CurrentTelemetryConfig = Context.Reference<TelemetryConfig | undefined>(
  "executor/TelemetryConfig",
  { defaultValue: () => undefined },
);

export const telemetryConfig = (service: string) =>
  Effect.gen(function* () {
    const base = yield* Config.URL("OTEL_EXPORTER_OTLP_ENDPOINT").pipe(Config.option);
    const version = yield* Config.String("EXECUTOR_BUILD_VERSION").pipe(
      Config.withDefault("development"),
    );
    const environment = yield* Config.String("EXECUTOR_ENVIRONMENT").pipe(
      Config.withDefault("development"),
    );
    const metricsProtocol = yield* Config.String("OTEL_EXPORTER_OTLP_METRICS_PROTOCOL").pipe(
      Config.withDefault("http/protobuf"),
    );
    // Cloud reads these too but exports through `isolateTelemetry`, which records every trace.
    const rate = yield* Config.Number("EXECUTOR_TRACE_SAMPLE_RATE").pipe(
      Config.withDefault(defaultTraceSampleRate),
    );
    const slowMs = yield* Config.Number("EXECUTOR_TRACE_SLOW_MS").pipe(
      Config.withDefault(defaultTraceSlowMs),
    );
    const target = (signal: "TRACES" | "LOGS" | "METRICS") =>
      Effect.gen(function* () {
        const endpoint = yield* Config.URL(`OTEL_EXPORTER_OTLP_${signal}_ENDPOINT`).pipe(
          Config.option,
        );
        let url = Option.getOrUndefined(endpoint)?.href;
        if (url === undefined && Option.isSome(base)) {
          const target = new URL(base.value.href);
          target.pathname = `${target.pathname.replace(/\/+$/, "")}/v1/${signal.toLowerCase()}`;
          url = target.href;
        }
        if (url === undefined) return undefined;
        const headers = yield* Config.Record(
          Schema.String,
          Schema.StringFromUriComponent,
          `OTEL_EXPORTER_OTLP_${signal}_HEADERS`,
        ).pipe(
          Config.orElse(() =>
            Config.Record(
              Schema.String,
              Schema.StringFromUriComponent,
              "OTEL_EXPORTER_OTLP_HEADERS",
            ),
          ),
          Config.option,
        );
        return { url, ...(Option.isNone(headers) ? {} : { headers: headers.value }) };
      });
    return yield* Schema.decodeUnknownEffect(TelemetryConfig)({
      service,
      version,
      environment,
      clock: "system",
      metricsProtocol,
      traces: yield* target("TRACES"),
      logs: yield* target("LOGS"),
      metrics: yield* target("METRICS"),
      sampling: { rate, slowMs },
    });
  });
