import { holdLeases } from "@executor-js/app-cache";
import {
  CacheError,
  cacheLimits,
  type CacheCommand,
  type CacheEntry,
  type CacheTransport,
} from "@executor-js/app-cache/contracts";
import { Clock, Effect, type Schema } from "effect";

interface Row {
  readonly entry: CacheEntry | null;
  readonly bytes: number;
  readonly lease?: { readonly id: string; readonly until: number };
}

const invocationBytes = 16 * 1024 * 1024;
const size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
const capacity = (limit: NonNullable<CacheError["limit"]>) =>
  new CacheError({ reason: "capacity", limit });

export const invocationCache = Effect.gen(function* () {
  let rows = new Map<string, Row>();
  let closed = false;
  let nextLease = 0;
  const run = (command: CacheCommand, now: number): Schema.Json => {
    if (closed) throw new CacheError({ reason: "unavailable" });
    for (const [key, row] of rows)
      if (
        (row.lease === undefined || row.lease.until <= now) &&
        (row.entry === null || row.entry.staleUntil < now)
      )
        rows.delete(key);

    const read = (keys: readonly string[]) => {
      if (keys.length > cacheLimits.batchEntries) return undefined;
      let bytes = 0;
      const values: (CacheEntry | null)[] = [];
      for (const key of keys) {
        const row = rows.get(key);
        bytes += row?.bytes ?? 0;
        if (bytes > cacheLimits.batchBytes) return undefined;
        values.push(row?.entry ?? null);
      }
      return values;
    };
    const write = (entries: readonly { readonly key: string; readonly entry: CacheEntry }[]) => {
      if (entries.length > cacheLimits.batchEntries) throw capacity("batchEntries");
      if (size(entries) > cacheLimits.batchBytes) throw capacity("batchBytes");
      const next = new Map(rows);
      for (const { key, entry } of entries) {
        if (size(entry.value) > cacheLimits.entryBytes) throw capacity("entryBytes");
        if (entry.freshUntil > entry.staleUntil) throw new CacheError({ reason: "capacity" });
        const staleUntil = Math.min(entry.staleUntil, now + cacheLimits.retentionMs);
        next.set(key, {
          entry: { ...entry, staleUntil, freshUntil: Math.min(entry.freshUntil, staleUntil) },
          bytes: size(entry),
        });
      }
      if (next.size > cacheLimits.totalEntries) throw capacity("totalEntries");
      let total = 0;
      for (const row of next.values()) total += row.bytes;
      if (total > invocationBytes) throw new CacheError({ reason: "capacity" });
      rows = next;
    };
    switch (command.operation) {
      case "read": {
        if (command.keys.length > cacheLimits.batchEntries) throw capacity("batchEntries");
        const values = read(command.keys);
        if (values === undefined) throw capacity("batchBytes");
        return values;
      }
      case "write":
        write(command.entries);
        return null;
      case "invalidate":
        rows.delete(command.key);
        return null;
    }

    const row = rows.get(command.key);
    const entry = row?.entry ?? null;
    const leased = row?.lease !== undefined && row.lease.until > now;
    switch (command.operation) {
      case "claim":
      case "acquire": {
        const wanted =
          command.operation === "claim" ||
          command.refresh ||
          entry === null ||
          now >= entry.freshUntil;
        let lease: string | null = null;
        if (
          wanted &&
          !leased &&
          (command.version === undefined || command.version === (entry?.version ?? null))
        ) {
          if (row === undefined && rows.size >= cacheLimits.totalEntries)
            throw capacity("totalEntries");
          lease = String(++nextLease);
          rows.set(command.key, {
            entry,
            bytes: row?.bytes ?? 0,
            lease: { id: lease, until: now + cacheLimits.leaseMs },
          });
        }
        if (command.operation === "claim") return lease;
        const reads = command.reads === undefined ? undefined : read(command.reads);
        return reads === undefined ? { entry, lease } : { entry, lease, reads };
      }
      case "publish":
        if (!leased || row?.lease?.id !== command.lease) return false;
        write([command]);
        return true;
      case "renew":
        if (!leased || row?.lease?.id !== command.lease) return false;
        rows.set(command.key, {
          ...row,
          lease: { id: command.lease, until: now + cacheLimits.leaseMs },
        });
        return true;
      case "release":
        if (row?.lease?.id === command.lease) rows.set(command.key, { entry, bytes: row.bytes });
        return null;
    }
  };
  const transport: CacheTransport = (command) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        Effect.try({
          try: () => run(command, now),
          catch: (error) =>
            error instanceof CacheError ? error : new CacheError({ reason: "storage" }),
        }),
      ),
    );
  const leases = yield* holdLeases(transport);
  return {
    transport: leases.transport,
    close: leases.close.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          closed = true;
          rows.clear();
        }),
      ),
    ),
  };
});
