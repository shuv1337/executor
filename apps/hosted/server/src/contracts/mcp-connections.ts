import {
  AccountNotFound,
  AccountSelectionInvalid,
  AppNotFound,
  NewFormatAppAccounts,
  StorageError,
} from "@executor-js/sdk/core";
import {
  ConnectionAccessInvalid,
  ConnectionId,
  ConnectionIdTaken,
  ConnectionInput,
  ConnectionName,
  ConnectionNotFound,
  ConnectionView,
} from "@executor-js/mcp-auth/connections";
import { ConnectedAgent, ConnectedAgentNotFound } from "@executor-js/mcp-auth/agents";
import { GrantId } from "@executor-js/mcp-auth";
import { ApiError } from "@executor-js/utils/api-error";
import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { AuthenticationUnavailable, RequireBrowserSession } from "./auth.ts";
import { RequiredAction } from "./authorization.ts";
import {
  OrganizationForbidden,
  OrganizationReference,
  RequireOrganization,
} from "./organization.ts";

const path = "/api/organizations/:organization/mcp-connections";
const organization = { organization: OrganizationReference };
const connection = { ...organization, connection: ConnectionId };
const agentsPath = "/api/organizations/:organization/mcp-agents";
const errors = [AuthenticationUnavailable, OrganizationForbidden] as const;
const saveErrors = [
  ...errors,
  ConnectionAccessInvalid,
  StorageError,
  AppNotFound,
  AccountNotFound,
  AccountSelectionInvalid,
  NewFormatAppAccounts,
] as const;

export const connectionKeyMaxSeconds = 90 * 24 * 60 * 60;

export const ConnectionKeyInput = Schema.Struct({
  name: Schema.optional(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80), Schema.isPattern(/\S/u)),
  ),
  expiresInSeconds: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(5),
    Schema.isLessThanOrEqualTo(connectionKeyMaxSeconds),
  ),
});

export const ConnectionKey = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  connection: ConnectionId,
  url: Schema.String,
  expiresAt: Schema.String,
});

export const ConnectionKeySummary = Schema.Struct({
  id: Schema.String,
  name: Schema.NullOr(Schema.String),
  start: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  expiresAt: Schema.NullOr(Schema.String),

  lastRequest: Schema.NullOr(Schema.String),
});
export type ConnectionKeySummary = typeof ConnectionKeySummary.Type;

export const ConnectionKeyNotFound = ApiError.define({
  tag: "ConnectionKeyNotFound",
  status: 404,
  fields: { key: Schema.String },
  message: "This connection key was revoked or does not belong to this connection.",
});
export type ConnectionKeyNotFound = typeof ConnectionKeyNotFound.Type;

export const HostedMcpConnections = HttpApiGroup.make("mcpConnections")
  .add(
    HttpApiEndpoint.get("list", path, {
      params: organization,
      success: Schema.Array(ConnectionView),
      error: errors,
    }).annotate(RequiredAction, "manage"),
  )
  .add(
    HttpApiEndpoint.post("create", path, {
      params: organization,
      payload: ConnectionInput,
      success: ConnectionView,
      error: [...saveErrors, ConnectionIdTaken],
    }).annotate(RequiredAction, "manage"),
  )
  .add(
    HttpApiEndpoint.put("update", `${path}/:connection`, {
      params: connection,
      payload: Schema.Struct({
        name: ConnectionName,
        apps: ConnectionInput.fields.apps,
        toolMode: ConnectionInput.fields.toolMode,
      }),
      success: ConnectionView,
      error: [...saveErrors, ConnectionNotFound],
    }).annotate(RequiredAction, "manage"),
  )
  .add(
    HttpApiEndpoint.post("revoke", `${path}/:connection/revoke`, {
      params: connection,
      success: Schema.Void,
      error: [...errors, ConnectionNotFound],
    }).annotate(RequiredAction, "manage"),
  )
  .add(
    HttpApiEndpoint.post("mintKey", `${path}/:connection/keys`, {
      params: connection,
      payload: ConnectionKeyInput,
      success: ConnectionKey,
      error: [...errors, ConnectionNotFound],
    }).annotate(RequiredAction, "manage"),
  )
  .add(
    HttpApiEndpoint.get("listKeys", `${path}/:connection/keys`, {
      params: connection,
      success: Schema.Array(ConnectionKeySummary),
      error: [...errors, ConnectionNotFound],
    }).annotate(RequiredAction, "manage"),
  )
  .add(
    HttpApiEndpoint.post("revokeKey", `${path}/:connection/keys/:key/revoke`, {
      params: { ...connection, key: Schema.NonEmptyString },
      success: Schema.Void,
      error: [...errors, ConnectionNotFound, ConnectionKeyNotFound],
    }).annotate(RequiredAction, "manage"),
  )
  .add(
    HttpApiEndpoint.get("agents", agentsPath, {
      params: organization,
      success: Schema.Array(ConnectedAgent),
      error: errors,
    })
      .annotate(RequiredAction, "manage")
      .middleware(RequireBrowserSession),
  )
  .add(
    HttpApiEndpoint.post("revokeAgent", `${agentsPath}/:agent/revoke`, {
      params: { ...organization, agent: GrantId },
      success: Schema.Void,
      error: [...errors, ConnectedAgentNotFound],
    })
      .annotate(RequiredAction, "manage")
      .middleware(RequireBrowserSession),
  )
  .middleware(RequireOrganization);
