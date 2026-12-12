import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import type { DatabaseSync } from "node:sqlite";

function sourceFiles(directory: string) {
  const files: string[] = [];
  function visit(path: string) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) visit(file);
      else {
        assert(entry.isFile());
        files.push(file);
      }
    }
  }
  visit(directory);
  const namespace = join(directory, "executor-product");
  const metadata = join(namespace, "metadata.sqlite");
  const candidates = files.filter((path) => path.endsWith(".sqlite") && path !== metadata);
  const [main] = candidates;
  assert(candidates.length === 1 && main && dirname(main) === namespace);
  assert(/^[0-9a-f]{64}\.sqlite$/u.test(basename(main)) && statSync(main).size > 0);
  const databases = files.includes(metadata) ? [main, metadata] : [main];
  for (const path of files) {
    if (/\.sqlite-/u.test(basename(path)))
      assert(databases.some((db) => path === db + "-wal" || path === db + "-shm"));
  }
  return { main, wal: files.includes(main + "-wal") };
}

function checkSQLite(db: DatabaseSync, walBytes: number) {
  db.exec("PRAGMA temp_store=MEMORY");
  const checks = db.prepare("PRAGMA integrity_check").all();
  assert(checks.length === 1 && checks[0]?.integrity_check === "ok");
  const pageSize = db.prepare("PRAGMA page_size").get()?.page_size;
  if (walBytes > 0) {
    const checkpoint = db.prepare("PRAGMA wal_checkpoint(FULL)").get();
    assert(checkpoint && checkpoint.busy === 0 && checkpoint.log === checkpoint.checkpointed);
    const frames = checkpoint.log;
    assert(typeof pageSize === "number" && typeof frames === "number" && frames > 0);
    // external: SQLite can discard a bad WAL tail and still pass integrity_check on older pages.
    assert.equal(walBytes, 32 + frames * (24 + pageSize));
  }
  const version = db
    .prepare(`
    SELECT substr(b.data, 1, f.size) AS version
    FROM executor_pg_files f JOIN executor_pg_blocks b USING (inode)
    WHERE f.path = '/PG_VERSION' AND b.block = 0 AND f.size BETWEEN 2 AND 4
  `)
    .get()?.version;
  assert(version instanceof Uint8Array && Buffer.from(version).toString().trim() === "18");
  assert(
    db
      .prepare("SELECT 1 FROM executor_pg_files WHERE path='/global/pg_control' AND size=8192")
      .get(),
  );
}

async function recover(file: string) {
  const { DatabaseSync } = await import("node:sqlite");
  const { apps, hosted, expectedJournals } = await import("./stopped-product-journals.ts");
  const expected = expectedJournals();
  const entry = import.meta.resolve("@electric-sql/pglite");
  const manifest = JSON.parse(readFileSync(new URL("../package.json", entry), "utf8"));
  assert(manifest.name === "@electric-sql/pglite" && manifest.version === "0.5.8");
  const { PGlite } = await import("@electric-sql/pglite");
  const { filesystem } = await import("./stopped-product-storage.ts");
  const walBytes = statSync(file + "-wal", { throwIfNoEntry: false })?.size ?? 0;
  const db = new DatabaseSync(file);
  try {
    checkSQLite(db, walBytes);
    const pg = await PGlite.create({ fs: filesystem(db) });
    try {
      return await pg.transaction(async (tx) => {
        await tx.exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const version = await tx.query<{ server_version_num: string }>("SHOW server_version_num");
        assert.equal(Math.floor(Number(version.rows[0]?.server_version_num) / 10000), 18);
        async function journal(table: typeof hosted | typeof apps) {
          const { rows } = await tx.query<{
            migration_id: number;
            name: string;
            created: string;
            xid: string;
          }>(
            `SELECT migration_id, name, extract(epoch from created_at)::text AS created, xmin::text AS xid
             FROM public.${table} ORDER BY migration_id`,
          );
          const pairs = rows.map(({ migration_id, name, created, xid }) => {
            assert(Number.isSafeInteger(migration_id) && typeof name === "string");
            assert(typeof created === "string" && created.length > 0);
            assert(typeof xid === "string" && xid.length > 0);
            return [migration_id, name];
          });
          return {
            count: rows.length,
            matches: JSON.stringify(pairs) === JSON.stringify(expected[table]),
            sha256: createHash("sha256").update(JSON.stringify(rows)).digest("hex"),
          };
        }
        const journals = { [hosted]: await journal(hosted), [apps]: await journal(apps) };
        const verified = journals[hosted].matches && journals[apps].matches;
        return { status: verified ? "verified" : "mismatch", outerWal: walBytes > 0, journals };
      });
    } finally {
      await pg.close();
    }
  } finally {
    db.close();
  }
}

type Receipt = Awaited<ReturnType<typeof recover>>;

function isolatedRecovery(file: string) {
  return new Promise<Receipt>((accept, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: file,
      stdout: true,
      stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.resume();
    let receipt: Receipt | undefined;
    worker.once("message", (result: Receipt) => {
      receipt = result;
    });
    worker.once("error", () => {});
    worker.once("exit", (code) => {
      if (code === 0 && receipt) accept(receipt);
      else reject(new Error("recovery"));
    });
  });
}

async function verify(directory: string) {
  const source = resolve(directory);
  assert(!directory.split(sep).includes("..") && realpathSync.native(directory) === source);
  const parent = realpathSync.native(process.env.TMPDIR || homedir());
  assert(source !== sep && parent !== source && !parent.startsWith(source + sep));
  const { main, wal } = sourceFiles(source);
  const scratch = mkdtempSync(join(parent, ".executor-verify-"));
  try {
    const file = join(scratch, "product.sqlite");
    for (const suffix of wal ? ["", "-wal"] : [""]) {
      copyFileSync(main + suffix, file + suffix);
      chmodSync(file + suffix, 0o600);
    }
    return await isolatedRecovery(file);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (!isMainThread) {
  parentPort!.postMessage(await recover(workerData));
} else {
  const [option, directory] = process.argv.slice(2);
  if (
    process.argv.length !== 4 ||
    option !== "--stopped-product" ||
    !directory ||
    directory.startsWith("-")
  ) {
    process.exitCode = 2;
    console.log(JSON.stringify({ status: "invalid-arguments" }));
  } else {
    try {
      const receipt = await verify(directory);
      process.exitCode = receipt.status === "verified" ? 0 : 1;
      console.log(JSON.stringify(receipt));
    } catch {
      process.exitCode = 3;
      console.log(JSON.stringify({ status: "inconclusive" }));
    }
  }
}
