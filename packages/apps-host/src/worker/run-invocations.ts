import type {
  AccountRef,
  ContractError,
  Result,
  RunRef,
  WorkflowRunRef,
} from "../../../apps-next/src/contract.ts";
import type { CallPins } from "../contracts/host-api.ts";
import type { WorkflowAccountScope, WorkflowAccountScopes } from "./workflow-account-scopes.ts";

export const RUN_INVOCATION_TTL_MS = 30 * 60_000;

export interface HostedCall {
  readonly name: string;
  readonly rerun?: RunRef | undefined;
}

export interface StartingCall {
  readonly sharedListing: boolean;
  readonly scope: WorkflowAccountScope | undefined;
}

export interface RunAccountUse {
  readonly hostCall: string;
  readonly hostCaller: string | null;
  readonly connectionId?: string | undefined;
  readonly pins?: CallPins;
  readonly sharedListing: false;
  readonly externalOnly: true;
}

type Answer<A> = { readonly ok: true; readonly value: A } | { ok: false; error: ContractError };

interface Lease {
  readonly run: RunRef;
  readonly hostCall: string;
  readonly sliding: boolean;
  usedAt: number;
}

const refused = (message: string): { ok: false; error: ContractError } => ({
  ok: false,
  error: { reason: "Unavailable", message },
});

const sameRun = (run: RunRef, other: WorkflowRunRef | undefined) =>
  run.kind === "workflow" &&
  other !== undefined &&
  run.workflow === other.workflow &&
  run.executionId === other.executionId;

const workflowKey = (run: WorkflowRunRef) => JSON.stringify([run.workflow, run.executionId]);

const startsWorkflows = (hosted: HostedCall) =>
  ["wake", "runJob", "rerun"].includes(hosted.name) || hosted.name.startsWith("hook:");

export class RunInvocations {
  readonly #leases = new Map<string, Lease>();
  readonly #controls = new Map<string, Promise<unknown>>();
  readonly #pendingCloses = new Map<string, symbol>();

  constructor(
    private readonly scopes: () => WorkflowAccountScopes,
    private readonly now: () => number = Date.now,
  ) {}

  clear(): void {
    this.#leases.clear();
    this.#pendingCloses.clear();
  }

  #live(invocation: string): Lease | undefined {
    const lease = this.#leases.get(invocation);
    return lease !== undefined && this.now() - lease.usedAt <= RUN_INVOCATION_TTL_MS
      ? lease
      : undefined;
  }

  bind(
    run: WorkflowRunRef,
    invocation: string | null,
    parent: WorkflowRunRef | undefined,
    from: { readonly call?: StartingCall | undefined; readonly hosted?: HostedCall | undefined },
  ): Answer<null> {
    const scopes = this.scopes();
    if (invocation === null) {
      const state = parent === undefined ? undefined : scopes.runState(parent);
      const known =
        parent !== undefined &&
        (state === "open" || (state === "absent" && scopes.get(parent) !== undefined));
      if (!known) return refused("Starting a workflow requires an active verified invocation.");
      return this.#pin(run, scopes.get(parent), false);
    }
    const lease = this.#live(invocation);
    const { call, hosted } = from;
    if (call === undefined && lease === undefined && hosted === undefined)
      return refused("The invocation starting this workflow has ended.");
    if (hosted !== undefined && !startsWorkflows(hosted))
      return refused(`${hosted.name} cannot start a workflow.`);
    if (call?.sharedListing === true)
      return refused("A shared tool listing cannot start a workflow.");
    if (
      hosted?.name === "rerun" &&
      parent === undefined &&
      hosted.rerun !== undefined &&
      sameRun(hosted.rerun, run)
    ) {
      scopes.reopenRun(run);
      this.revoke(run);
      return { ok: true, value: null };
    }
    if (call !== undefined) return this.#pin(run, call.scope, true);
    if (lease !== undefined) {
      if (lease.run.kind === "scheduled") return this.#pin(run, undefined, true);
      if (!sameRun(lease.run, parent))
        return refused("The invocation starting this workflow has ended.");
      return this.#pin(run, scopes.get(lease.run), true);
    }
    if (parent !== undefined && scopes.runState(parent) === "ended")
      return refused("Starting a workflow requires an active verified invocation.");
    return this.#pin(run, parent === undefined ? undefined : scopes.get(parent), true);
  }

  #pin(run: WorkflowRunRef, scope: WorkflowAccountScope | undefined, record: boolean) {
    const scopes = this.scopes();
    const existing = scopes.get(run);
    const conflict =
      existing !== undefined
        ? scope === undefined ||
          existing.hostCaller !== scope.hostCaller ||
          existing.connectionId !== scope.connectionId ||
          existing.pins.by !== scope.pins.by ||
          existing.pins.accounts.length !== scope.pins.accounts.length ||
          !existing.pins.accounts.every((id) => scope.pins.accounts.includes(id))
        : scope !== undefined && scopes.runState(run) !== "absent";
    if (conflict) return refused("This workflow run already has a different account scope.");
    if (scope !== undefined) scopes.bind(run, scope);
    if (record) scopes.recordRun(run);
    this.#pendingCloses.delete(workflowKey(run));
    return { ok: true, value: null } as const;
  }

  begin(run: RunRef, hosted: HostedCall | undefined): Answer<{ readonly invocation: string }> {
    const now = this.now();
    for (const [id, lease] of this.#leases)
      if (lease.run.kind === "scheduled" && now - lease.usedAt > RUN_INVOCATION_TTL_MS)
        this.#leases.delete(id);
    let hostCall: string;
    let sliding = false;
    if (run.kind === "workflow") {
      const state = this.scopes().runState(run);
      const background = hosted?.name === "wake" || hosted?.name === "rerun";
      sliding = state === "open";
      if (state === "open") hostCall = background ? hosted.name : "workflow";
      else if (state === "absent" && background) hostCall = hosted.name;
      else return refused("Workflow run has no active host binding.");
    } else {
      if (
        hosted?.name !== "wake" &&
        hosted?.name !== "runJob" &&
        !(hosted?.name === "rerun" && hosted.rerun?.kind === "scheduled")
      )
        return refused("Scheduled job requires an active wake, runJob or rerun invocation.");
      hostCall = hosted.name;
    }
    const id = crypto.randomUUID();
    this.#leases.set(id, { run, hostCall, sliding, usedAt: now });
    return { ok: true, value: { invocation: id } };
  }

  end(invocation: string, terminal: boolean): void {
    const lease = this.#leases.get(invocation);
    if (lease === undefined) return;
    this.#leases.delete(invocation);
    if (!terminal || lease.run.kind !== "workflow") return;
    this.close(lease.run);
  }

  close(run: WorkflowRunRef): void {
    const scopes = this.scopes();
    if (scopes.runState(run) !== "absent" || scopes.get(run) !== undefined) scopes.closeRun(run);
    this.revoke(run);
  }

  async control<A>(
    run: WorkflowRunRef,
    operation: "cancel" | "rerun",
    dispatch: () => Promise<Result<A>> | undefined,
  ): Promise<Result<A> | undefined> {
    const key = workflowKey(run);
    const apply = async () => {
      if (operation === "rerun") return dispatch();
      const pending = Symbol();
      this.#pendingCloses.set(key, pending);
      try {
        const answer = await dispatch();
        if (answer?.ok && this.#pendingCloses.get(key) === pending) this.close(run);
        return answer;
      } finally {
        if (this.#pendingCloses.get(key) === pending) this.#pendingCloses.delete(key);
      }
    };
    const previous = this.#controls.get(key) ?? Promise.resolve();
    const result = previous.then(apply, apply);
    this.#controls.set(key, result);
    try {
      return await result;
    } finally {
      if (this.#controls.get(key) === result) this.#controls.delete(key);
    }
  }

  revoke(run: WorkflowRunRef): void {
    for (const [id, lease] of this.#leases) if (sameRun(lease.run, run)) this.#leases.delete(id);
    this.#pendingCloses.delete(workflowKey(run));
  }

  use(
    invocation: string,
    account: AccountRef,
    workflow: WorkflowRunRef | undefined,
  ): RunAccountUse | null | undefined {
    const lease = this.#leases.get(invocation);
    if (lease === undefined) return undefined;
    const now = this.now();
    if (now - lease.usedAt > RUN_INVOCATION_TTL_MS) return null;
    const use =
      lease.run.kind === "scheduled"
        ? workflow === undefined
          ? this.background(lease.hostCall, account, undefined)
          : null
        : sameRun(lease.run, workflow)
          ? this.background(lease.hostCall, account, workflow)
          : null;
    if (use !== null && lease.sliding) lease.usedAt = now;
    return use;
  }

  background(
    hostCall: string,
    account: AccountRef,
    workflow: WorkflowRunRef | undefined,
  ): RunAccountUse | null {
    const scopes = this.scopes();
    if (workflow !== undefined && scopes.runState(workflow) === "ended") return null;
    const scope = workflow === undefined ? undefined : scopes.get(workflow);
    if (
      scope !== undefined &&
      account.owner.kind === "user" &&
      account.owner.userId !== scope.hostCaller
    )
      return null;
    return { hostCall, hostCaller: null, ...scope, sharedListing: false, externalOnly: true };
  }
}
