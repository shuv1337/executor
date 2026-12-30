import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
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

function fixture(root: string) {
  const scratch = join(root, "scratch");
  const product = join(root, sentinel);
  const directory = join(product, "executor-product");
  mkdirSync(directory, { recursive: true });
  mkdirSync(scratch);
  const main = join(directory, "a".repeat(64) + ".sqlite");
  const metadata = join(directory, "metadata.sqlite");
  const preload = join(root, "observe.mjs");
  const observer = `
    import { appendFileSync } from "node:fs";
    export class DatabaseSync extends process.getBuiltinModule("node:sqlite").DatabaseSync {
      constructor(file, ...args) {
        appendFileSync(process.env.OBSERVED, file + "\\n");
        super(file, ...args);
      }
    }
  `;
  writeFileSync(
    preload,
    `
    import { registerHooks } from "node:module";
    registerHooks({
      load(url, context, next) {
        return url === "node:sqlite"
          ? { format: "module", source: ${JSON.stringify(observer)}, shortCircuit: true }
          : next(url, context);
      },
    });
  `,
  );

  function run(code: number, args: string[], temp = scratch) {
    const observed = join(root, "opened");
    writeFileSync(observed, "");
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        preload,
        join(import.meta.dirname, "../fork/verify-stopped-product.ts"),
        ...args,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, TMPDIR: temp, OBSERVED: observed },
      },
    );
    assert.equal(result.stderr, "");
    assert(!result.stdout.includes(sentinel));
    assert.equal(result.status, code, result.stdout);
    assert.deepEqual(readdirSync(scratch), []);
    const opened = readFileSync(observed, "utf8").split("\n").filter(Boolean);
    if (code < 2) assert.equal(opened.length, 1);
    for (const path of opened) {
      assert(path.startsWith(scratch + "/.executor-verify-") && path.endsWith("/product.sqlite"));
    }
    return JSON.parse(result.stdout);
  }

  function inspect(code: number) {
    const files = () =>
      readdirSync(directory)
        .sort()
        .map((name) => [name, digest(join(directory, name))]);
    const before = files();
    const result = run(code, ["--stopped-product", product]);
    assert.deepEqual(files(), before);
    return result;
  }
  return { product, directory, metadata, main, inspect, run };
}

function checkDeclarations() {
  assert.equal(expected[hosted].length, 16);
  assert.deepEqual(expected[hosted].at(-1), [17, "tool_call_app_index"]);
  assert(!expected[hosted].some(([id]) => id === 14));
  assert.equal(expected[apps].length, 29);
  assert.deepEqual(expected[apps].at(-1), [30, "account_identity"]);
  assert(!expected[apps].some(([id]) => id === 3));
  const steps = (body: string) => `migrateProductSteps("${hosted}", { ${body} });`;
  for (const body of ['"1_a": a, "1_b": b', "...other", '"bad": a', '"1_a":']) {
    assert.throws(() => declarations(hosted, steps(body)));
  }
  assert.throws(() => declarations(hosted, steps('"1_a": a').repeat(2)));
  assert.throws(() =>
    declarations(apps, "Migrator.make({})({ table: 'apps_host_migrations', loader: other })"),
  );
}

function invalid(root: string) {
  const { main, product, inspect, run } = fixture(root);
  assert.deepEqual(run(2, ["--stopped-product", product, product]), {
    status: "invalid-arguments",
  });
  assert.deepEqual(inspect(3), { status: "inconclusive" });
  writeFileSync(main, sentinel);
  assert.deepEqual(inspect(3), { status: "inconclusive" });
}

async function recovery(root: string) {
  const { product, directory, metadata, main, inspect, run } = fixture(root);
  const writer = join(root, "writer.sqlite");
  const db = new DatabaseSync(writer);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA synchronous=OFF; BEGIN");
    const fs = filesystem(db);
    const pg = await PGlite.create({ fs });
    try {
      const insert = async (table: typeof hosted | typeof apps, newer: boolean) => {
        for (const pair of expected[table]) {
          if (pair[0] > (table === hosted ? 12 : 28) === newer)
            await pg.query(`INSERT INTO ${table} (migration_id, name) VALUES ($1, $2)`, [...pair]);
        }
      };
      for (const table of [hosted, apps] as const) {
        await pg.exec(`CREATE TABLE ${table} (
          migration_id integer primary key, name text not null, created_at timestamptz not null default now()
        )`);
        await insert(table, false);
      }
      await pg.exec("CHECKPOINT");
      db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
      copyFileSync(writer, main);
      const baseline = inspect(1);
      assert.equal(baseline.status, "mismatch");
      assert.equal(baseline.journals[hosted].count, 12);
      assert.equal(baseline.journals[apps].count, 27);
      await insert(hosted, true);
      await insert(apps, true);
      await pg.exec(`UPDATE ${hosted} SET name='${sentinel}' WHERE migration_id=1;
        UPDATE ${apps} SET migration_id=3 WHERE migration_id=2`);
      await pg.exec("CHECKPOINT");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      copyFileSync(writer, main);
      const stale = inspect(1);
      assert.equal(stale.status, "mismatch");
      for (const table of [hosted, apps] as const) {
        assert.equal(stale.journals[table].count, expected[table].length);
        assert.equal(stale.journals[table].matches, false);
      }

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
      assert(before.length > 0);
      await pg.query(`UPDATE ${hosted} SET name=$1 WHERE migration_id=1`, [
        expected[hosted][0]![1],
      ]);
      await pg.exec(`UPDATE ${apps} SET migration_id=2 WHERE migration_id=3`);
      await pg.exec(`BEGIN; DELETE FROM ${hosted}; ROLLBACK`);
      await pg.exec(`BEGIN; DELETE FROM ${apps}`);
      assert.deepEqual(heap(), before);
      assert.equal(digest(writer), digest(main));
      for (const suffix of ["-wal", "-shm"]) copyFileSync(writer + suffix, main + suffix);
      for (const suffix of ["", "-wal", "-shm"]) writeFileSync(metadata + suffix, sentinel);
      const sources = readdirSync(directory).map((name) => join(directory, name));
      for (const file of sources) chmodSync(file, 0o400);
      for (const dir of [directory, product]) chmodSync(dir, 0o500);
      let recovered;
      try {
        recovered = inspect(0);
      } finally {
        for (const dir of [product, directory]) chmodSync(dir, 0o700);
        for (const file of sources) chmodSync(file, 0o600);
      }
      assert.equal(recovered.status, "verified");
      assert.equal(recovered.outerWal, true);
      for (const name of [hosted, apps] as const) {
        assert.equal(recovered.journals[name].count, expected[name].length);
        assert.equal(recovered.journals[name].matches, true);
        assert.match(recovered.journals[name].sha256, /^[a-f0-9]{64}$/u);
      }
      assert.deepEqual(inspect(0), recovered);
      const wal = readFileSync(main + "-wal");
      wal[wal.length - 1] = wal[wal.length - 1]! ^ 1;
      writeFileSync(main + "-wal", wal);
      assert.deepEqual(inspect(3), { status: "inconclusive" });
      await pg.exec("CHECKPOINT");
      await fs.closeFs();
      assert.notDeepEqual(heap(), before);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      rmSync(main + "-wal");
      rmSync(main + "-shm");
      copyFileSync(writer, main);
      assert.deepEqual(inspect(0), { ...recovered, outerWal: false });
      await pg.exec("ROLLBACK");
      await pg.exec("CHECKPOINT");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      rmSync(metadata + "-wal");
      rmSync(metadata + "-shm");
      copyFileSync(writer, main);
      assert.deepEqual(inspect(0), { ...recovered, outerWal: false });

      await pg.exec(`UPDATE ${hosted} SET name=name WHERE migration_id=1`);
      await pg.exec("CHECKPOINT");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      copyFileSync(writer, main);
      const rewritten = inspect(0);
      assert.equal(rewritten.journals[hosted].matches, true);
      assert.notEqual(rewritten.journals[hosted].sha256, recovered.journals[hosted].sha256);
      assert.deepEqual(rewritten.journals[apps], recovered.journals[apps]);

      const alias = join(root, "alias");
      symlinkSync(product, alias);
      run(3, ["--stopped-product", alias]);
      run(3, ["--stopped-product", directory + "/.."]);
      run(3, ["--stopped-product", product], directory);
      const misplaced = join(product, "a".repeat(64) + ".sqlite");
      renameSync(main, misplaced);
      inspect(3);
      renameSync(misplaced, main);
      for (const extra of [
        join(directory, "b".repeat(64) + ".sqlite"),
        misplaced,
        main + "-journal",
        metadata + "-journal",
      ]) {
        writeFileSync(extra, sentinel);
        inspect(3);
        rmSync(extra);
      }
      symlinkSync(main, main + "-shm");
      inspect(3);
      rmSync(main + "-shm");
      copyFileSync(main, main + ".sqlite");
      inspect(3);
      rmSync(main + ".sqlite");
      writeFileSync(main + "-wal", Buffer.alloc(32 + 24 + 4096));
      assert.deepEqual(inspect(3), { status: "inconclusive" });
      rmSync(main + "-wal");
      await pg.exec(`DELETE FROM ${hosted}; DROP TABLE ${apps}`);
    } finally {
      await pg.close();
    }
  } finally {
    db.close();
  }
  copyFileSync(writer, main);
  assert.deepEqual(inspect(3), { status: "inconclusive" });
}

const root = mkdtempSync(join(realpathSync(tmpdir()), "verify-product-"));
try {
  switch (process.argv[2]) {
    case "declarations":
      checkDeclarations();
      break;
    case "invalid":
      invalid(root);
      break;
    case "recovery":
      await recovery(root);
      break;
    default:
      assert.fail("Unknown stopped product scenario");
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
