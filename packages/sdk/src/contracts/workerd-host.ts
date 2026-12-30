/** Private host capabilities and parsed app requests for the embedded workerd runtime. */
import { Schema } from "effect";
import {
  CallerSession,
  HostRequest,
  InvocationDeadline,
  HostAccounts,
  TrustedToolApproval,
  ApprovedBy,
  Caller,
  WorkflowReplay,
  WorkflowRunId,
  WorkflowRunFailure,
  WorkflowValue,
} from "apps/contracts";
import { WorkflowSeed } from "./workflow-runtime.ts";
import { HostApiCheck } from "./host-api.ts";
import { RetainedWorkerBuild, WorkerBundle, WorkerFramework } from "./worker-build.ts";
import { CodeFiles } from "./source.ts";
import {
  RuntimeAppsDependencyMissing,
  RuntimeBuildFailed,
  RuntimeProtocolUnsupported,
} from "./runtime.ts";
import type { RpcTarget } from "capnweb";

/**
 * The serving product authorizes and binds these values before invoking app code. Code is not
 * part of an invocation: the runner asks the invocation's callbacks for it on a cold start.
 */
export const WorkerInvocation = Schema.Struct({
  app: Schema.NonEmptyString,
  build: Schema.NonEmptyString,
  /** The host API revision the app's cache belongs to, for an app that reads it; see `HostApiCheck`. */
  hostApi: Schema.optionalKey(HostApiCheck),
  database: Schema.Boolean,
  /** Sent only for builds that declare `sharedRuntime`; see `appWorker`. */
  sharedRuntime: Schema.optionalKey(Schema.Literal(true)),
  command: HostRequest,
  accounts: HostAccounts,
  approval: Schema.optionalKey(TrustedToolApproval),
  /** Present only for builds that declare callerIdentity; see `callerContext`. */
  caller: Schema.optionalKey(Caller),
  /** The MCP connection the call arrived on. The runner seals it; the app bundle never sees it. */
  callerConnection: Schema.optionalKey(Schema.String),
  /** The caller's live scope for app cache isolation; internal runner RPC only. */
  callerConnectionRevision: Schema.optionalKey(Schema.String),
  approvedBy: Schema.optionalKey(ApprovedBy),
  replay: Schema.optionalKey(WorkflowReplay),
  deadline: Schema.optionalKey(InvocationDeadline),
  /** The client session the call comes from; see `CallerSession`. */
  callerSession: Schema.optionalKey(CallerSession),
  /** The scheduled run the invocation serves, for telemetry; see `InvocationRun`. */
  run: Schema.optionalKey(Schema.String),
  headers: Schema.Record(Schema.String, Schema.String),
  /** The incoming request the call's outgoing requests count against; see `AppInvocation.outboundGroup`. */
  outboundGroup: Schema.optionalKey(Schema.NonEmptyString),
  /** Whether the invocation may ask for input or manage workflows through its callbacks. */
  elicitation: Schema.Boolean,
  workflowControls: Schema.Boolean,
});
export type WorkerInvocation = typeof WorkerInvocation.Type;
/** Bound each RPC string and the UTF-8 file contents held by one invocation. */
export const skillReplyLimits = { chunkChars: 1_000_000, totalBytes: 32 * 1024 * 1024 } as const;

/** Only these capabilities cross from a live app invocation back to the product. */
export interface AppHostCallbacks extends RpcTarget {
  skillChunk(text: string): Promise<void>;
  elicit(input: string): Promise<string>;
  control(input: string): Promise<string>;
  /** The invocation's encoded build, read only when the runner cold-starts its Worker. */
  load(): Promise<string>;
}
/** Sources declare the `apps` release they use in `dependencies.apps`; the host has none. */
export const CompileWorkerApp = Schema.Struct({
  files: CodeFiles,
  /** Public file paths relative to `ui/public/`, served beside the build and never compiled. */
  public: Schema.optional(Schema.Array(Schema.String)),
});
/** Compiler output is validated before it is retained by the host, which stores the framework once. */
export const CompiledWorkerApp = Schema.Struct({
  bundle: WorkerBundle,
  framework: WorkerFramework,
  protocol: RetainedWorkerBuild.fields.protocol,
  requirements: Schema.Json,
  ui: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        path: Schema.String,
        contentType: Schema.String,
        body: Schema.Uint8ArrayFromBase64,
      }),
    ),
  ),
});
export type CompiledWorkerApp = typeof CompiledWorkerApp.Type;
/** Expected build failures cross the RPC boundary typed, so the deploy can explain them. */
export const CompileWorkerResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), value: CompiledWorkerApp }),
  Schema.Struct({
    ok: Schema.Literal(false),
    error: Schema.Union([
      RuntimeBuildFailed,
      RuntimeProtocolUnsupported,
      RuntimeAppsDependencyMissing,
    ]),
  }),
]);
/** RPC surface hosted by a trusted Worker; authored modules receive no host bindings. */
export interface WorkerdAppApi {
  cancel(): Promise<void>;
  compile(input: string): Promise<string>;
  /**
   * GET `path` on the npm registry builds install from, as builds read it: the apps Worker's
   * global `fetch`, with no header and no redirect followed. The registry's status and body, or
   * 502 when it was not reached, and 400 for a path that is not absolute.
   */
  readRegistry(path: string): Promise<{ readonly status: number; readonly body: string }>;
  invoke(input: string, callbacks: AppHostCallbacks): Promise<string>;
}
/** A retirement report names at most this many Workers; `attempts` still counts the whole batch. */
export const retiredReportLimit = 64;
/** Background runs use finite host requests; no step callback or Promise lives in Node. */
export const WorkerdHostCommand = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal("worker-retirement"),
    reason: Schema.Literals(["idle", "capacity"]),
    attempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    /** Workers of the batch by app and kind; never the Worker name, which carries account and connection ids. */
    retired: Schema.Array(
      Schema.Struct({
        app: Schema.NonEmptyString,
        kind: Schema.Literals(["worker", "facet"]),
        idleSeconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      }),
    ).check(Schema.isMaxLength(retiredReportLimit)),
  }),
  Schema.Struct({ operation: Schema.Literal("prepare"), run: WorkflowRunId }),
  /**
   * The run's body reached a durable point: a step's work began, or the body is about to sleep.
   * Its next start is then a replay, not a restart after its process stopped mid-body.
   */
  Schema.Struct({ operation: Schema.Literal("progress"), run: WorkflowRunId }),
  /** The run's build, read only when the runner cold-starts the run's Worker. */
  Schema.Struct({ operation: Schema.Literal("load"), run: WorkflowRunId }),
  Schema.Struct({ operation: Schema.Literal("context"), run: WorkflowRunId }),
  Schema.Struct({
    operation: Schema.Literal("invoke"),
    run: WorkflowRunId,
    kind: Schema.Literals(["query", "mutation"]),
    name: Schema.NonEmptyString,
    input: WorkflowValue,
    stepId: Schema.NonEmptyString,
    timeout: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  Schema.Struct({ operation: Schema.Literal("control"), run: WorkflowRunId, command: Schema.Json }),
  Schema.Struct({
    operation: Schema.Literal("finish"),
    run: WorkflowRunId,
    result: Schema.Union([
      Schema.Struct({ ok: Schema.Literal(true), output: WorkflowValue }),
      Schema.Struct({
        ok: Schema.Literal(false),
        error: Schema.NonEmptyString,
        detail: Schema.optionalKey(WorkflowRunFailure),
      }),
    ]),
  }),
]);
export type WorkerdHostCommand = typeof WorkerdHostCommand.Type;
/** A completed run can return immediately even if the engine lost its final checkpoint. */
export const PreparedWorkflow = Schema.Union([
  Schema.Struct({ state: Schema.Literal("complete"), output: WorkflowValue }),
  /**
   * The body started this many times in a row without reaching a step or a sleep: its process
   * stopped each time while the body ran, so running it again would only stop it again.
   */
  Schema.Struct({ state: Schema.Literal("stalled"), starts: Schema.Int }),
  Schema.Struct({
    state: Schema.Literal("execute"),
    seed: WorkflowSeed,
    accounts: HostAccounts,
  }),
]);
