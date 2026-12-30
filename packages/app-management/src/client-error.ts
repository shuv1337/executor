import { Schema } from "effect";
export class AppClientError extends Schema.TaggedError<AppClientError>()("AppClientError", {
  reason: Schema.Literals(["authentication", "forbidden"]),
  host: Schema.optional(Schema.String),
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
        details: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
      }),
    ),
    diagnostic: Schema.optional(Schema.String),
  },
) {}

export class SourceOutputNotEmpty extends Schema.TaggedError<SourceOutputNotEmpty>()(
  "SourceOutputNotEmpty",
  { directory: Schema.String },
) {}

export class SourceRejected extends Schema.TaggedError<SourceRejected>()("SourceRejected", {
  reason: Schema.Literals(["files", "bytes", "binary", "invalid"]),
  detail: Schema.String,
  paths: Schema.Array(Schema.String),
}) {}

export class DomainClaimRefused extends Schema.TaggedError<DomainClaimRefused>()(
  "DomainClaimRefused",
  {
    domain: Schema.String,
    reason: Schema.String,
    message: Schema.String,
    expectedDid: Schema.optional(Schema.String),
    actualDid: Schema.optional(Schema.String),
  },
) {}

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

export class CallInputRejected extends Schema.TaggedError<CallInputRejected>()(
  "CallInputRejected",
  { detail: Schema.String },
) {}

export class CallApprovalPending extends Schema.TaggedError<CallApprovalPending>()(
  "CallApprovalPending",
  {
    requestId: Schema.String,
    expiresAt: Schema.Number,
    human: Schema.optional(Schema.Boolean),
    approvalUrl: Schema.optional(Schema.String),
  },
) {}

export class CallReturnedError extends Schema.TaggedError<CallReturnedError>()(
  "CallReturnedError",
  { value: Schema.Json },
) {}

export class SignInStateInvalid extends Schema.TaggedError<SignInStateInvalid>()(
  "SignInStateInvalid",
  { file: Schema.String },
) {}

export class SignOutUnconfirmed extends Schema.TaggedError<SignOutUnconfirmed>()(
  "SignOutUnconfirmed",
  { host: Schema.String, profile: Schema.optional(Schema.String) },
) {}

export class KeyringLocked extends Schema.TaggedError<KeyringLocked>()("KeyringLocked", {}) {}
export const keyringLockedMessage =
  "The system keyring is locked or did not answer within 10 seconds, so the CLI could not read or update your sign-in, and it used no other store instead. Unlock your login keyring (Default), for example by answering its unlock prompt or with gnome-keyring-daemon --unlock, then run the command again. If it then says you are not signed in, run executor login.";

export class HeaderVariableUnset extends Schema.TaggedError<HeaderVariableUnset>()(
  "HeaderVariableUnset",
  { host: Schema.String, header: Schema.String, variable: Schema.String },
) {}

export class ToolsSignInRequired extends Schema.TaggedError<ToolsSignInRequired>()(
  "ToolsSignInRequired",
  { host: Schema.optional(Schema.String), profile: Schema.optional(Schema.String) },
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
