import {
  RememberedApprovalId,
  RememberedApprovalNotFound,
  RememberedApprovalSummary,
} from "@executor-js/mcp/browser";
import { StorageError } from "@executor-js/sdk/core";
import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import {
  AuthenticationUnavailable,
  BrowserSessionOnly,
  Forbidden,
  RequireBrowserSession,
  Unauthorized,
} from "./auth.ts";
import {
  OrganizationForbidden,
  OrganizationReference,
  RequireOrganization,
} from "./organization.ts";

const path = "/api/organizations/:organization/remembered-approvals";
const organization = { organization: OrganizationReference };
const errors = [
  AuthenticationUnavailable,
  Unauthorized,
  Forbidden,
  OrganizationForbidden,
  StorageError,
] as const;

export const HostedRememberedApprovals = HttpApiGroup.make("rememberedApprovals")
  .add(
    HttpApiEndpoint.get("list", path, {
      params: organization,
      success: Schema.Array(RememberedApprovalSummary),
      error: errors,
    })
      .annotate(BrowserSessionOnly, true)
      .middleware(RequireBrowserSession),
  )
  .add(
    HttpApiEndpoint.delete("revoke", `${path}/:grantId`, {
      params: { ...organization, grantId: RememberedApprovalId },
      success: Schema.Void,
      error: [...errors, RememberedApprovalNotFound],
    })
      .annotate(BrowserSessionOnly, true)
      .middleware(RequireBrowserSession),
  )
  .add(
    HttpApiEndpoint.delete("revokeAll", path, {
      params: organization,
      success: Schema.Struct({ revoked: Schema.Int }),
      error: errors,
    })
      .annotate(BrowserSessionOnly, true)
      .middleware(RequireBrowserSession),
  )
  .middleware(RequireOrganization);
