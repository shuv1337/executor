import { Schema } from "effect";
import { BrowserApprovalMode, BrowserSessionId } from "@executor-js/mcp/browser";
import { GrantId } from "@executor-js/mcp-auth";
export const HostedApprovalQuery = Schema.Struct({
  sessionId: BrowserSessionId,

  grant: Schema.optionalKey(Schema.NonEmptyString),
  grantId: Schema.optionalKey(GrantId),

  mode: Schema.optionalKey(BrowserApprovalMode),
});
