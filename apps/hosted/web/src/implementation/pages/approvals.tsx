import { usePageUrl } from "@executor-js/dashboard-start/page";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { Option } from "effect";
import { sessionAtom } from "../../contracts/auth.ts";
import { AccountPicker } from "../components/saved-accounts.tsx";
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
  const { organization, slug: organizationSlug, id } = useOrganizationRoute();
  const session = Option.getOrUndefined(AsyncResult.value(useAtomValue(sessionAtom)));
  const { searchParams } = usePageUrl();
  const expectedUser = searchParams.get("expectedUserId");
  const expectedTeam = searchParams.get("expectedOrganization");
  if (
    (expectedUser !== null || expectedTeam !== null) &&
    (expectedUser !== session?.user.id || expectedTeam !== id)
  ) {
    return (
      <ScheduledApprovalFrame organizationSlug={organizationSlug}>
        <div className="space-y-3">
          <p role="alert">
            Open this approval with the account and team you selected on your phone.
          </p>
          <AccountPicker />
        </div>
      </ScheduledApprovalFrame>
    );
  }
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
