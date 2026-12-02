import type { ApprovedBy, Caller } from "apps/contracts";
import type { OrganizationAccess } from "../contracts/organization.ts";
import { mcpCallerConnection, type McpAccess } from "../contracts/mcp.ts";

export const mcpCaller = (access: McpAccess, issuer: string): Caller => {
  const connectionId = mcpCallerConnection(access);
  return {
    kind: "agent",
    subject: access.userId,
    issuer,
    email: access.email ?? null,
    organizationId: access.access.organization,
    channel: "mcp",
    provenance: {
      trusted: false,
      clientId: access.clientId,
      ...(connectionId === undefined ? {} : { connectionId }),
    },
  };
};

export const apiCaller = (
  grant: {
    readonly userId: string;
    readonly email?: string | null | undefined;
    readonly access: Pick<OrganizationAccess, "organization">;
    readonly key?: { readonly id: string } | undefined;

    readonly connectionId?: string | undefined;
  },
  issuer: string,
): Caller => ({
  kind: "agent",
  subject: grant.userId,
  issuer,
  email: grant.email ?? null,
  organizationId: grant.access.organization,
  channel: "api",
  ...(grant.key === undefined && grant.connectionId === undefined
    ? {}
    : {
        provenance: {
          trusted: false,
          ...(grant.key === undefined ? {} : { clientId: `apikey:${grant.key.id}` }),
          ...(grant.connectionId === undefined ? {} : { connectionId: grant.connectionId }),
        },
      }),
});

export const personCaller = (
  person: { readonly userId: string; readonly email?: string | null | undefined },
  organization: string,
  issuer: string,
  channel: "ui" | "dashboard",
  connectionId?: string,
): Caller => ({
  kind: "human",
  subject: person.userId,
  issuer,
  email: person.email ?? null,
  organizationId: organization,
  channel,
  ...(connectionId === undefined ? {} : { provenance: { trusted: false as const, connectionId } }),
});

export const personApprover = (caller: Caller, method: "browser" | "dashboard"): ApprovedBy => ({
  ...caller,
  method,
});
