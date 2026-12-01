import { Schema } from "effect";
export class AppClientError extends Schema.TaggedError<AppClientError>()("AppClientError", {
  reason: Schema.Literals(["authentication", "forbidden"]),
}) {}

export const HostRecovery = Schema.Struct({
  action: Schema.String,
  instructions: Schema.String,
});

export class HostRequestFailed extends Schema.TaggedError<HostRequestFailed>()(
  "HostRequestFailed",
  {
    reason: Schema.Literals(["network", "status", "response"]),
    method: Schema.optional(Schema.String),
    path: Schema.optional(Schema.String),
    status: Schema.optional(Schema.Int),
    answer: Schema.optional(
      Schema.Struct({
        code: Schema.String,
        message: Schema.String,
        recovery: Schema.optional(HostRecovery),
      }),
    ),
  },
) {}

export class SourceRejected extends Schema.TaggedError<SourceRejected>()("SourceRejected", {
  reason: Schema.Literals(["files", "bytes", "binary", "invalid"]),
  detail: Schema.String,
  paths: Schema.Array(Schema.String),
}) {}

export class LoginFailed extends Schema.TaggedError<LoginFailed>()("LoginFailed", {
  reason: Schema.Literals([
    "host",
    "unsupported",
    "registration",
    "denied",
    "expired",
    "token",
    "storage",
  ]),
}) {}

<<<<<<< HEAD
/**
 * `executor apps call` refused its input before any request: both --input and --input-file were
 * given, the file could not be read, or the text is not one JSON object. Never holds the input.
 */
export class CallInputRejected extends Schema.TaggedError<CallInputRejected>()(
  "CallInputRejected",
  { detail: Schema.String },
) {}

/**
 * The host saved the call as a pending approval request instead of running it. The CLI never
 * answers it: a person approves it where the host presents approvals, and the caller collects the
 * outcome there. Holds the request's identity and page, never the call's input.
 */
export class CallApprovalPending extends Schema.TaggedError<CallApprovalPending>()(
  "CallApprovalPending",
  {
    requestId: Schema.String,
    expiresAt: Schema.Number,
    human: Schema.optional(Schema.Boolean),
    approvalUrl: Schema.optional(Schema.String),
  },
) {}

/** The tool ran and returned a result its app marked as an error; `value` is that result. */
export class CallReturnedError extends Schema.TaggedError<CallReturnedError>()(
  "CallReturnedError",
  { value: Schema.Json },
) {}

/** The record of the remembered host is not one this CLI wrote; `executor logout` clears it. */
=======
>>>>>>> 3cecd7141d0a84a485ef2ea5db8eebeabc8c4a53
export class SignInStateInvalid extends Schema.TaggedError<SignInStateInvalid>()(
  "SignInStateInvalid",
  { file: Schema.String },
) {}

export class ToolsSignInRequired extends Schema.TaggedError<ToolsSignInRequired>()(
  "ToolsSignInRequired",
  { host: Schema.optional(Schema.String) },
) {}

export class ToolCallRefused extends Schema.TaggedError<ToolCallRefused>()("ToolCallRefused", {
  tool: Schema.String,
  reason: Schema.Literals(["tool", "protocol"]),
  code: Schema.optional(Schema.Int),
  message: Schema.String,
}) {}

export class ToolInputInvalid extends Schema.TaggedError<ToolInputInvalid>()("ToolInputInvalid", {
  message: Schema.String,
}) {}

export class WhoamiUnavailable extends Schema.TaggedError<WhoamiUnavailable>()(
  "WhoamiUnavailable",
  { host: Schema.String },
) {}

export class PageNotBuiltLocally extends Schema.TaggedError<PageNotBuiltLocally>()(
  "PageNotBuiltLocally",
  {
    reason: Schema.Literals(["runner", "dependencies", "build"]),
    detail: Schema.String,
  },
) {}
