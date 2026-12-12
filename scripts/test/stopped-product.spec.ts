import { expect, it } from "@effect/vitest";
import { PGlite } from "@electric-sql/pglite";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { apps, declarations, expectedJournals, hosted } from "../fork/stopped-product-journals.ts";
import { filesystem } from "../fork/stopped-product-storage.ts";

const expected = expectedJournals();
const sentinel = "PRIVATE_ROW_OR_PATH";
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

function fixture(cleanup: (fn: () => void) => void) {
  const root = mkdtempSync(join(tmpdir(), "verify-product-"));
  cleanup(() => rmSync(root, { recursive: true, force: true }));
  const scratch = join(root, "scratch");
  const product = join(root, sentinel);
  const directory = join(product, "executor-product");
  mkdirSync(directory, { recursive: true });
  mkdirSync(scratch);
  const main = join(directory, "actor.sqlite");

  function run(code: number, ...args: string[]) {
    const result = spawnSync(
      "node",
      [join(import.meta.dirname, "../fork/verify-stopped-product.ts"), ...args],
      {
        encoding: "utf8",
        env: { ...process.env, TMPDIR: scratch },
      },
    );
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toContain(sentinel);
    expect(result.status, result.stdout).toBe(code);
    expect(readdirSync(scratch)).toEqual([]);
    return JSON.parse(result.stdout);
  }

  function inspect(code: number) {
    const files = () =>
      readdirSync(directory)
        .sort()
        .map((name) => [name, digest(join(directory, name))]);
    const before = files();
    const result = run(code, "--stopped-product", product);
    expect(files()).toEqual(before);
    return result;
  }
  return { root, product, main, inspect, run };
}

it("reads the exact fork migration declarations and refuses ambiguous steps", () => {
  expect(expected[hosted]).toHaveLength(13);
  expect(expected[hosted].at(-1)).toEqual([13, "oauth_token_indexes"]);
  expect(expected[apps]).toHaveLength(29);
  expect(expected[apps].at(-1)).toEqual([30, "account_identity"]);
  expect(expected[apps].some(([id]) => id === 3)).toBe(false);
  const steps = (body: string) => `migrateProductSteps("${hosted}", { ${body} });`;
  for (const body of ['"1_a": a, "1_b": b', "...other", '"bad": a', '"1_a":']) {
    expect(() => declarations(hosted, steps(body))).toThrow();
  }
  expect(() => declarations(hosted, steps('"1_a": a').repeat(2))).toThrow();
  expect(() =>
    declarations(apps, "Migrator.make({})({ table: 'apps_host_migrations', loader: other })"),
  ).toThrow();
});

it("refuses invalid arguments and missing or corrupt stores", ({ onTestFinished }) => {
  const { main, product, inspect, run } = fixture(onTestFinished);
  expect(run(2, "--stopped-product", product, product)).toEqual({ status: "invalid-arguments" });
  expect(inspect(3)).toEqual({ status: "inconclusive" });
  writeFileSync(main, sentinel);
  expect(inspect(3)).toEqual({ status: "inconclusive" });
});

it("recovers both WALs, sees only committed pairs, and never writes to the stopped source", async ({
  onTestFinished,
}) => {
  const { root, main, inspect } = fixture(onTestFinished);
  const writer = join(root, "writer.sqlite");
  const db = new DatabaseSync(writer);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA synchronous=OFF; BEGIN");
    const pg = await PGlite.create({ fs: filesystem(db) });
    try {
      for (const table of [hosted, apps] as const) {
        await pg.exec(`CREATE TABLE ${table} (
          migration_id integer primary key, name text not null, created_at timestamptz default now()
        )`);
        for (const pair of expected[table]) {
          await pg.query(`INSERT INTO ${table} (migration_id, name) VALUES ($1, $2)`, [...pair]);
        }
      }
      await pg.exec(`UPDATE ${hosted} SET name='${sentinel}' WHERE migration_id=1;
        UPDATE ${apps} SET migration_id=3 WHERE migration_id=2`);
      await pg.exec("CHECKPOINT");
      db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
      copyFileSync(writer, main);
      const stale = inspect(1);
      expect(stale.status).toBe("mismatch");
      expect(stale.journals[hosted]).toMatchObject({ count: 13, matches: false });
      expect(stale.journals[apps]).toMatchObject({ count: 29, matches: false });

      const relation = await pg.query<{ path: string }>(
        `SELECT pg_relation_filepath('${apps}') AS path`,
      );
      const heap = () =>
        db
          .prepare(`
        SELECT data FROM executor_pg_blocks JOIN executor_pg_files USING (inode)
        WHERE path=? ORDER BY block
      `)
          .all("/" + relation.rows[0]!.path);
      const before = heap();
      expect(before.length).toBeGreaterThan(0);
      await pg.query(`UPDATE ${hosted} SET name=$1 WHERE migration_id=1`, [
        expected[hosted][0]![1],
      ]);
      await pg.exec(`UPDATE ${apps} SET migration_id=2 WHERE migration_id=3`);
      await pg.exec(`BEGIN; DELETE FROM ${hosted}; ROLLBACK`);
      await pg.exec(`BEGIN; DELETE FROM ${apps}`);
      expect(heap()).toEqual(before);
      expect(digest(writer)).toBe(digest(main));
      for (const suffix of ["-wal", "-shm"]) copyFileSync(writer + suffix, main + suffix);
      const recovered = inspect(0);
      expect(recovered.status).toBe("verified");
      expect(recovered.outerWal).toBe(true);
      for (const name of [hosted, apps] as const) {
        expect(recovered.journals[name]).toEqual({
          count: expected[name].length,
          matches: true,
          sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
        });
      }
      const wal = readFileSync(main + "-wal");
      wal[wal.length - 1] = wal[wal.length - 1]! ^ 1;
      writeFileSync(main + "-wal", wal);
      expect(inspect(3)).toEqual({ status: "inconclusive" });
      await pg.exec("ROLLBACK");
      await pg.exec("CHECKPOINT");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      rmSync(main + "-wal");
      rmSync(main + "-shm");
      copyFileSync(writer, main);
      expect(inspect(0)).toEqual({ ...recovered, outerWal: false });

      symlinkSync(main, main + "-shm");
      inspect(3);
      rmSync(main + "-shm");
      copyFileSync(main, main + ".sqlite");
      inspect(3);
      rmSync(main + ".sqlite");
      writeFileSync(main + "-wal", Buffer.alloc(32 + 24 + 4096));
      expect(inspect(3)).toEqual({ status: "inconclusive" });
      rmSync(main + "-wal");
      await pg.exec(`DELETE FROM ${hosted}; DROP TABLE ${apps}`);
    } finally {
      await pg.close();
    }
  } finally {
    db.close();
  }
  copyFileSync(writer, main);
  expect(inspect(3)).toEqual({ status: "inconclusive" });
});
