import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { PgliteFilesystem } from "../../apps/hosted/self-host/src/implementation/workerd/pglite-filesystem.ts";

export function filesystem(db: DatabaseSync) {
  const storage = {
    sql: {
      exec(sql: string, ...bindings: SQLInputValue[]) {
        if (bindings.length === 0 && !/^\s*select\b/iu.test(sql)) {
          db.exec(sql);
          return { toArray: () => [] };
        }
        const rows = db.prepare(sql).all(...bindings);
        return {
          toArray: () =>
            rows.map((row) =>
              Object.fromEntries(
                Object.entries(row).map(([key, value]) => [
                  key,
                  value instanceof Uint8Array ? Uint8Array.from(value).buffer : value,
                ]),
              ),
            ),
        };
      },
    },
    transactionSync<T>(fn: () => T): T {
      db.exec("SAVEPOINT product_fs");
      try {
        const result = fn();
        db.exec("RELEASE product_fs");
        return result;
      } catch (error) {
        db.exec("ROLLBACK TO product_fs; RELEASE product_fs");
        throw error;
      }
    },
    sync: async () => {},
  };
  return new PgliteFilesystem(
    storage as unknown as ConstructorParameters<typeof PgliteFilesystem>[0],
  );
}
