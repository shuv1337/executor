import { Duration, Effect, Layer, Logger, Metric, Redacted } from "effect";
import { telemetryHttpClient } from "./transport.ts";
import { spanAttributes } from "./span-attributes.ts";
import { CurrentTraceSampler, makeTraceSampler } from "./sampling.ts";
import { OtlpLogger, OtlpMetrics, OtlpSerialization, OtlpTracer } from "effect/observability";
import {
  CurrentTelemetryConfig,
  telemetryConfig,
  type TelemetryConfig,
  type TelemetryTarget,
} from "./config.ts";

export type ShutdownTimeouts = Partial<Record<"traces" | "logs" | "metrics", Duration.Input>>;

export const telemetryLayer = (
  config: TelemetryConfig,
  lifetime: "process" | "event" = "process",
  logger: Logger.Logger<unknown, void> = Logger.withConsoleError(Logger.formatJson),
  shutdownTimeouts: ShutdownTimeouts = {},
) => {
  const resource = {
    serviceName: config.service,
    serviceVersion: config.version,
    attributes: { "deployment.environment.name": config.environment },
  };
  const signal = (target: TelemetryTarget, name: keyof ShutdownTimeouts) => ({
    url: target.url,
    resource,
    ...(target.headers === undefined ? {} : { headers: Redacted.value(target.headers) }),
    exportInterval: lifetime === "event" ? Duration.infinity : ("1 second" as const),
    shutdownTimeout: shutdownTimeouts[name] ?? ("3 seconds" as const),
  });
  const console = Logger.layer([logger]);
  // A rate of 1 records every trace exactly as without a policy, without holding any span.
  const sampler =
    config.traces === undefined || config.sampling === undefined || config.sampling.rate >= 1
      ? undefined
      : makeTraceSampler(config.sampling);
  return Layer.mergeAll(
    Layer.succeed(CurrentTelemetryConfig, config),
    Layer.succeed(CurrentTraceSampler, sampler),
    config.traces === undefined
      ? Layer.empty
<<<<<<< HEAD
      : // Credentials travel in provider headers and query strings this product does
        // not choose, so every exported span records only allowlisted HTTP attributes.
        // Without a sampling policy, record every operation. A caller's unsampled flag
        // never suppresses server diagnostics: with a policy, failed and slow traces are
        // kept whatever the head decision, and a caller's sampled flag is honoured.
        spanAttributes(config.clock, true, sampler, config.propagation).pipe(
=======
      : spanAttributes(config.clock, true).pipe(
>>>>>>> 3cecd7141d0a84a485ef2ea5db8eebeabc8c4a53
          Layer.provideMerge(
            OtlpTracer.layer(signal(config.traces, "traces")).pipe(
              Layer.provide(OtlpSerialization.layerJson),
            ),
          ),
        ),
    config.logs === undefined
      ? console
      : OtlpLogger.layer({
          ...signal(config.logs, "logs"),
          mergeWithExisting: true,
        }).pipe(Layer.provide(OtlpSerialization.layerJson), Layer.provideMerge(console)),
    config.metrics === undefined
      ? Layer.empty
      : OtlpMetrics.layer({
          ...signal(config.metrics, "metrics"),
          exportInterval: "30 seconds",
          temporality: "delta",
        }).pipe(
          Layer.provide(
            config.metricsProtocol === "http/json"
              ? OtlpSerialization.layerJson
              : OtlpSerialization.layerProtobuf,
          ),
        ),
  ).pipe(
    Layer.provide(telemetryHttpClient),
    Layer.provide(console),
    Layer.provideMerge(Layer.sync(Metric.MetricRegistry, () => new Map())),
  );
};

export const telemetryFromConfig = (service: string) =>
  Layer.unwrap(telemetryConfig(service).pipe(Effect.map((config) => telemetryLayer(config))));
