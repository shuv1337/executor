import { LocalTime, timeOfDay } from "../components/local-time.tsx";
import { EmptyState } from "./empty-state.tsx";
import { PageFrame, PageHeader } from "./page.tsx";
import { approvalsDescription, approvalsTitle } from "./loading.tsx";
import type { ComponentType, ReactNode } from "react";
import type { FailureProps, Query } from "../../contracts/dashboard.ts";
import type { ApprovalListItem } from "../../contracts/schedules.ts";
import { QueryView } from "./context.tsx";
import { Button } from "../components/button.tsx";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { RememberedApprovalId, RememberedApprovalSummary } from "@executor-js/mcp/browser";
import type { Atom } from "effect/reactivity";
import { AsyncResult } from "effect/reactivity";
import { useSettled } from "../hooks/settle.ts";

export interface RememberedApprovalsControls<E> {
  readonly query: Query<readonly RememberedApprovalSummary[], E>;
  readonly revoke: Atom.AtomResultFn<RememberedApprovalId, void, unknown>;
  readonly revokeAll: Atom.AtomResultFn<void, { readonly revoked: number }, unknown>;
}

function RememberedApprovalsSection<E>({
  controls,
}: {
  readonly controls: RememberedApprovalsControls<E>;
}) {
  const result = useAtomValue(controls.query);
  const revoke = useSettled(useAtomSet(controls.revoke, { mode: "promiseExit" }));
  const revokeAll = useSettled(useAtomSet(controls.revokeAll, { mode: "promiseExit" }));
  const revoking = useAtomValue(controls.revoke).waiting;
  const revokingAll = useAtomValue(controls.revokeAll).waiting;
  const busy = revoking || revokingAll;
  if (!AsyncResult.isSuccess(result) || result.value.length === 0) return null;
  const items = result.value;
  return (
    <section aria-labelledby="remembered-approvals-heading" className="mt-8 space-y-3">
      <div className="flex items-center justify-between gap-4">
        <h2 id="remembered-approvals-heading" className="text-base font-semibold tracking-tight">
          Remembered approvals (30 min)
        </h2>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          loading={revokingAll}
          onClick={() => void revokeAll(undefined)}
        >
          Revoke all
        </Button>
      </div>
      <div className="divide-y rounded-lg border">
        {items.map((item) => (
          <div key={item.id} className="flex items-center justify-between gap-4 p-4">
            <div className="min-w-0">
              <p className="text-sm font-medium break-words">
                {item.appName} · {item.toolName}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {item.connectionName !== null && `${item.connectionName} · `}
                {item.accounts.length > 0 && `${item.accounts.join(", ")} · `}
                Expires <LocalTime value={item.expiresAt} options={timeOfDay} />
                {item.useCount > 0 && ` · Used ${item.useCount}×`}
              </p>
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void revoke(item.id)}
            >
              Revoke
            </Button>
          </div>
        ))}
      </div>
    </section>
  );
}

export function ApprovalsPage<E, RE = E>({
  query,
  Failure,
  review,
  remembered,
}: {
  readonly query: Query<readonly ApprovalListItem[], E>;
  readonly Failure: ComponentType<FailureProps<NoInfer<E>>>;
  readonly review: (item: ApprovalListItem) => ReactNode;
  readonly remembered?: RememberedApprovalsControls<RE> | undefined;
}) {
  return (
    <PageFrame>
      <PageHeader title={approvalsTitle} description={approvalsDescription} />
      <QueryView query={query} Failure={Failure}>
        {(items) =>
          items.length === 0 ? (
            <EmptyState title="No approvals waiting">
              Scheduled runs that need your review will appear here. Requests from your agents are
              answered where the agent is working, or on the approval page it links to.
            </EmptyState>
          ) : (
            <div className="divide-y rounded-lg border">
              {items.map((item) => (
                <div key={item.run.id} className="flex items-center justify-between gap-4 p-4">
                  <div className="min-w-0">
                    <p className="text-sm font-medium break-words">{item.app.name}</p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {item.run.name}
                      {item.run.expiresAt && (
                        <>
                          {" · Expires "}
                          <LocalTime value={item.run.expiresAt} options={timeOfDay} />
                        </>
                      )}
                    </p>
                  </div>
                  <Button size="sm" variant="outline" asChild>
                    {review(item)}
                  </Button>
                </div>
              ))}
            </div>
          )
        }
      </QueryView>
      {remembered !== undefined && <RememberedApprovalsSection controls={remembered} />}
    </PageFrame>
  );
}
