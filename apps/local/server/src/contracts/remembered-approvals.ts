import {
  RememberedApprovalId,
  RememberedApprovalNotFound,
  RememberedApprovalSummary,
} from "@executor-js/mcp/browser";
import { StorageError } from "@executor-js/sdk/core";
import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

const path = "/dashboard/api/remembered-approvals";
const errors = [StorageError] as const;

export const DashboardRememberedApprovals = HttpApiGroup.make("rememberedApprovals")
  .add(
    HttpApiEndpoint.get("list", path, {
      success: Schema.Array(RememberedApprovalSummary),
      error: errors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("revoke", `${path}/:grantId`, {
      params: { grantId: RememberedApprovalId },
      success: Schema.Void,
      error: [...errors, RememberedApprovalNotFound],
    }),
  )
  .add(
    HttpApiEndpoint.delete("revokeAll", path, {
      success: Schema.Struct({ revoked: Schema.Int }),
      error: errors,
    }),
  );
