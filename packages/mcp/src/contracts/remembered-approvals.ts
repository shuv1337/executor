import { Context, Effect } from "effect";
import type { AppAccounts } from "@executor-js/sdk/core";
import { RememberedApprovalId } from "./browser.ts";

export interface RememberedApprovalPins {
  readonly by: string;
  readonly accounts: ReadonlyArray<string>;
}

export interface RememberedApprovalBinding {
  readonly v: 1;
  readonly owner: string;
  readonly organizationId: string | null;
  readonly userId: string;
  readonly grantId: string;
  readonly connectionId: string | null;
  readonly connectionRevision: string;
  readonly appFormat: "v1" | "v2";
  readonly appId: string;
  readonly deploymentId: string;
  readonly toolName: string;
  readonly toolRevision: string | null;
  readonly accountFingerprint: string;
}

export interface AccountFingerprintResult {
  readonly fingerprint: string;
  readonly accountIds: ReadonlyArray<string>;
}

export const CurrentRememberedApproval = Context.Reference<RememberedApprovalId | undefined>(
  "executor/mcp/CurrentRememberedApproval",
  { defaultValue: () => undefined },
);

export const mintRememberedApprovalId: Effect.Effect<RememberedApprovalId> = Effect.sync(() =>
  RememberedApprovalId.make(`rgnt_${crypto.randomUUID().replaceAll("-", "")}`),
);

const canonicalPins = (pins: RememberedApprovalPins | undefined) =>
  pins === undefined
    ? null
    : {
        by: pins.by,
        accounts: [...new Set(pins.accounts)].sort(),
      };

export const canonicalV1AccountFingerprint = (
  accounts: AppAccounts,
  generations: ReadonlyMap<string, number>,
  pins?: RememberedApprovalPins,
): AccountFingerprintResult | undefined => {
  const entries: Array<string> = [];
  const ids = new Set<string>();
  const addScope = (
    scope: "app" | "user",
    record: Record<string, ReadonlyArray<string>> | undefined,
  ) => {
    if (record === undefined) return true;
    const slots = Object.keys(record).sort();
    for (const slot of slots) {
      const slotAccounts = [...new Set(record[slot] ?? [])].sort();
      for (const accountId of slotAccounts) {
        const generation = generations.get(accountId);
        if (generation === undefined || !Number.isInteger(generation)) return false;
        ids.add(accountId);
        entries.push(`${scope}:${slot}=${accountId}@${generation}`);
      }
    }
    return true;
  };
  if (!addScope("app", accounts.app)) return undefined;
  if (!addScope("user", accounts.user)) return undefined;
  const normalizedPins = canonicalPins(pins);
  if (normalizedPins !== null) {
    for (const accountId of normalizedPins.accounts) {
      const generation = generations.get(accountId);
      if (generation === undefined || !Number.isInteger(generation)) return undefined;
      ids.add(accountId);
    }
  }
  entries.sort();
  return {
    fingerprint: JSON.stringify({
      v: 1,
      format: "v1",
      slots: entries,
      pins: normalizedPins,
    }),
    accountIds: [...ids].sort(),
  };
};

export interface V2MemberLinkStamp {
  readonly name: string;
  readonly account: string;
  readonly generation: number;
}

export const canonicalV2AccountFingerprint = (
  links: ReadonlyArray<V2MemberLinkStamp>,
  pins?: RememberedApprovalPins,
  pinnedGenerations?: ReadonlyMap<string, number>,
): AccountFingerprintResult | undefined => {
  const stamps: Array<string> = [];
  const ids = new Set<string>();
  const knownGenerations = new Map<string, number>();
  for (const link of links) {
    if (link.name.length === 0 || link.account.length === 0 || !Number.isInteger(link.generation)) {
      return undefined;
    }
    ids.add(link.account);
    knownGenerations.set(link.account, link.generation);
    stamps.push(`${link.name}=${link.account}@${link.generation}`);
  }
  const normalizedPins = canonicalPins(pins);
  const pinnedStamps: Array<string> = [];
  if (normalizedPins !== null) {
    for (const accountId of normalizedPins.accounts) {
      const generation = knownGenerations.get(accountId) ?? pinnedGenerations?.get(accountId);
      if (generation === undefined || !Number.isInteger(generation)) return undefined;
      ids.add(accountId);
      pinnedStamps.push(`${accountId}@${generation}`);
    }
  }
  stamps.sort();
  pinnedStamps.sort();
  return {
    fingerprint: JSON.stringify({
      v: 1,
      format: "v2",
      links: stamps,
      pins: normalizedPins === null ? null : { by: normalizedPins.by, accounts: pinnedStamps },
    }),
    accountIds: [...ids].sort(),
  };
};

const nonEmpty = (value: string) => value.length > 0;

export const computeRememberedApprovalBindingHash = (
  binding: RememberedApprovalBinding,
): Effect.Effect<string | undefined> => {
  if (
    binding.v !== 1 ||
    !nonEmpty(binding.owner) ||
    !nonEmpty(binding.userId) ||
    !nonEmpty(binding.grantId) ||
    !nonEmpty(binding.connectionRevision) ||
    !nonEmpty(binding.appId) ||
    !nonEmpty(binding.deploymentId) ||
    !nonEmpty(binding.toolName) ||
    !nonEmpty(binding.accountFingerprint)
  ) {
    return Effect.succeed(undefined);
  }
  if (binding.organizationId !== null && !nonEmpty(binding.organizationId)) {
    return Effect.succeed(undefined);
  }
  if (binding.connectionId !== null && !nonEmpty(binding.connectionId)) {
    return Effect.succeed(undefined);
  }
  const payload = JSON.stringify([
    binding.v,
    binding.owner,
    binding.organizationId,
    binding.userId,
    binding.grantId,
    binding.connectionId,
    binding.connectionRevision,
    binding.appFormat,
    binding.appId,
    binding.deploymentId,
    binding.toolName,
    binding.toolRevision,
    binding.accountFingerprint,
  ]);
  return Effect.promise(async () => {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    );
  });
};
