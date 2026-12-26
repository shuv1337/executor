import { Link } from "@tanstack/react-router";
import type { AppId, ApprovalRequestId } from "@executor-js/sdk";
import { toolRunApprovalAtoms } from "../../contracts/apps.ts";
import { ApprovalsPage as SharedApprovalsPage } from "@executor-js/ui/dashboard/approvals";
import { BrowserApprovalCard } from "@executor-js/ui/dashboard/browser-approval";
import {
  pendingApprovalsAtom,
  rememberedApprovalsAtom,
  revokeAllRememberedApprovalsAtom,
  revokeRememberedApprovalAtom,
  scheduledReviewAtoms,
} from "../../contracts/schedules.ts";
import { HostedFailure } from "../components/dashboard-bindings.tsx";
import { type OrganizationPageReads, useOrganizationRoute } from "../components/organization.tsx";
import { AppApprovalFrame, ScheduledApprovalFrame } from "../components/page-pending.tsx";

export const approvalsPageReads: OrganizationPageReads = (organization) => [
  pendingApprovalsAtom(organization),
  rememberedApprovalsAtom(organization),
];

export function ApprovalsPage() {
  const { organization, slug: organizationSlug } = useOrganizationRoute();
  return (
    <SharedApprovalsPage
      query={pendingApprovalsAtom(organization)}
      Failure={HostedFailure}
      remembered={{
        query: rememberedApprovalsAtom(organization),
        revoke: revokeRememberedApprovalAtom(organization),
        revokeAll: revokeAllRememberedApprovalsAtom(organization),
      }}
      review={(item) => (
        <Link
          to="/org/$organizationSlug/approvals/$runId"
          params={{ organizationSlug, runId: item.run.id }}
        >
          Review
        </Link>
      )}
    />
  );
}
export function ScheduledApprovalPage({ runId }: { readonly runId: string }) {
  const { organization, slug: organizationSlug } = useOrganizationRoute();
  return (
    <ScheduledApprovalFrame organizationSlug={organizationSlug}>
      <BrowserApprovalCard
        atoms={scheduledReviewAtoms({ organization, run: runId })}
        completion="Your response was saved. Approved runs continue in the background."
      />
    </ScheduledApprovalFrame>
  );
}

export function AppApprovalPage({
  appId,
  requestId,
}: {
  readonly appId: AppId;
  readonly requestId: ApprovalRequestId;
}) {
  const { organization, slug: organizationSlug } = useOrganizationRoute();
  return (
    <AppApprovalFrame organizationSlug={organizationSlug} appId={appId}>
      <BrowserApprovalCard
        atoms={toolRunApprovalAtoms({ organization, app: appId, requestId })}
        completion="Done. You can return to the app's page."
      />
    </AppApprovalFrame>
  );
}
