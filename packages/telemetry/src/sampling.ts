import { Cause, Context, Exit, Option, type Tracer } from "effect";
import type { TraceSampling } from "./config.ts";

const heldLimit = 4096;

const keptMemory = 1024;

type Reason = "error" | "slow";

interface Trace {
  decision: "pending" | "keep" | "drop";

  readonly start: bigint;

  open: number;

  readonly roots: Array<Tracer.Span>;
  held: Array<() => void>;
}

export interface TraceSampler {
  readonly span: (
    tracer: Tracer.Tracer,
    options: Parameters<Tracer.Tracer["span"]>[0],
  ) => Tracer.Span;

  readonly whenRecorded: (span: Tracer.AnySpan, record: () => void) => void;
}

export const CurrentTraceSampler = Context.Reference<TraceSampler | undefined>(
  "executor/TraceSampler",
  { defaultValue: () => undefined },
);

export const traceIdSampled = (traceId: string, rate: number): boolean =>
  rate >= 1 || (rate > 0 && Number.parseInt(traceId.slice(-13), 16) / 2 ** 52 < rate);

const failed = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause);

const serverError = (span: Tracer.Span) => {
  if (span.kind !== "server") return false;
  const status = span.attributes.get("http.response.status_code");
  return typeof status === "number" && status >= 500;
};

export const makeTraceSampler = (sampling: TraceSampling): TraceSampler => {
  const slow = BigInt(sampling.slowMs) * 1_000_000n;
  const traces = new Map<string, Trace>();
  const kept = new Set<string>();
  const remember = (traceId: string) => {
    kept.add(traceId);
    if (kept.size > keptMemory) kept.delete(kept.values().next().value!);
  };
  const keep = (traceId: string, trace: Trace, reason: Reason) => {
    trace.decision = "keep";
    remember(traceId);

    for (const root of trace.roots) root.attribute("executor.trace.sampled_by", reason);
    const held = trace.held;
    trace.held = [];
    for (const record of held) record();
  };
  const settle = (traceId: string, trace: Trace) => {
    if (trace.open > 0) return;
    if (traces.get(traceId) === trace) traces.delete(traceId);
    if (trace.decision !== "pending") return;
    trace.decision = "drop";
    trace.held = [];
  };

  const span: TraceSampler["span"] = (tracer, options) => {
    const parent = Option.getOrUndefined(options.parent);

    const inner = tracer.span({ ...options, sampled: true });
    const traceId = inner.traceId;
    const root = parent === undefined || parent._tag === "ExternalSpan";

    const sampled = root
      ? parent?.sampled === true || traceIdSampled(traceId, sampling.rate)
      : parent.sampled;
    let trace: Trace | undefined;
    if (!sampled) {
      trace = traces.get(traceId);
      if (root) {
        if (trace === undefined) {
          trace = { decision: "pending", start: options.startTime, open: 0, roots: [], held: [] };
          traces.set(traceId, trace);
        }
        trace.open += 1;
        trace.roots.push(inner);
      }
    }
    let status: Tracer.SpanStatus = { _tag: "Started", startTime: options.startTime };
    return {
      _tag: "Span",
      get name() {
        return inner.name;
      },
      get spanId() {
        return inner.spanId;
      },
      get traceId() {
        return traceId;
      },
      get parent() {
        return inner.parent;
      },
      get annotations() {
        return inner.annotations;
      },
      get status() {
        return status;
      },
      get attributes() {
        return inner.attributes;
      },
      get links() {
        return inner.links;
      },
      get sampled() {
        return sampled;
      },
      get kind() {
        return inner.kind;
      },
      end: (endTime, exit) => {
        if (status._tag === "Ended") return;
        status = { _tag: "Ended", startTime: status.startTime, endTime, exit };
        if (sampled) return inner.end(endTime, exit);

        const record = () => inner.end(endTime, Exit.isSuccess(exit) ? Exit.void : exit);
        if (trace === undefined) {
          if (kept.has(traceId)) record();
          return;
        }
        if (trace.decision === "keep") record();
        else if (trace.decision === "pending") {
          if (trace.held.length < heldLimit) trace.held.push(record);
          if (failed(exit) || serverError(inner)) keep(traceId, trace, "error");
          else if (trace.start > 0n && endTime - trace.start >= slow) keep(traceId, trace, "slow");
        }
        if (root) {
          trace.open -= 1;
          settle(traceId, trace);
        }
      },
      attribute: (key, value) => inner.attribute(key, value),
      event: (name, startTime, attributes) => inner.event(name, startTime, attributes),
      addLinks: (links) => inner.addLinks(links),
    };
  };

  return {
    span,
    whenRecorded: (current, record) => {
      if (current.sampled) return record();
      const trace = traces.get(current.traceId);
      if (trace === undefined) {
        if (kept.has(current.traceId)) record();
        return;
      }
      if (trace.decision === "keep") record();
      else if (trace.decision === "pending" && trace.held.length < heldLimit)
        trace.held.push(record);
    },
  };
};
