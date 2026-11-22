import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@libsql/client';
import { resolveDbTarget, orderTableNames } from './backup-turso.js';

const ident = (name) => `"${String(name).replace(/"/g, '""')}"`;

function parseRestoreArgs(argv) {
  let filePath = null;
  let confirm = false;
  let forceWipe = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--file' && argv[i + 1]) {
      filePath = path.resolve(process.cwd(), argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--file=')) {
      const raw = arg.slice('--file='.length);
      if (raw) filePath = path.resolve(process.cwd(), raw);
    } else if (arg === '--confirm') {
      confirm = true;
    } else if (arg === '--force-wipe') {
      forceWipe = true;
    }
  }
  return { filePath, confirm, forceWipe };
}

async function inspectTarget(client) {
  const meta = await client.execute(
    "SELECT name, type FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'libsql_%'"
  );
  const existingTables = meta.rows.filter((r) => r.type === 'table').map((r) => String(r.name));
  const existingIndexes = meta.rows.filter((r) => r.type === 'index').map((r) => String(r.name));
  const targetCounts = {};
  let totalRows = 0;
  for (const t of orderTableNames(existingTables)) {
    const res = await client.execute(`SELECT COUNT(*) AS c FROM ${ident(t)}`);
    const c = Number(res.rows[0]?.c ?? 0);
    targetCounts[t] = c;
    totalRows += c;
  }
  return { existingTables, existingIndexes, targetCounts, totalRows };
}

/**
 * Restore a JSON backup created by scripts/backup-turso.js into the env-configured DB.
 * Defaults to DRY RUN unless confirm=true; refuses non-empty targets unless forceWipe=true.
 */
export async function restoreDatabase({
  filePath,
  confirm = false,
  forceWipe = false,
  url,
  authToken,
} = {}) {
  if (!filePath || !String(filePath).trim()) {
    throw new Error('Missing required --file <backup.json> argument');
  }
  const resolvedFile = path.resolve(process.cwd(), filePath);
  if (!fs.existsSync(resolvedFile)) {
    throw new Error(`Backup file not found: ${resolvedFile}`);
  }

  const payload = JSON.parse(fs.readFileSync(resolvedFile, 'utf8'));
  if (!payload || !Array.isArray(payload.schema) || !payload.tables || typeof payload.tables !== 'object') {
    throw new Error('Invalid backup format: expected schema array and tables object');
  }

  const backupTableNames = orderTableNames(
    Object.keys(payload.tables).filter((t) => t !== 'sqlite_sequence')
  );
  const backupCounts = {};
  for (const t of backupTableNames) {
    backupCounts[t] = Number(payload.tables[t]?.rowCount ?? payload.tables[t]?.rows?.length ?? 0);
  }
  const indexItems = payload.schema.filter((s) => s.type === 'index' && s.sql);
  const seqRows = Array.isArray(payload.sqlite_sequence)
    ? payload.sqlite_sequence
    : (payload.tables.sqlite_sequence?.rows || []);

  const { targetUrl, targetToken, isRemote } = resolveDbTarget({ url, authToken });
  const client = createClient({
    url: targetUrl,
    ...(targetToken ? { authToken: targetToken } : {}),
  });

  try {
    const targetInfo = await inspectTarget(client);
    const nonEmptyTarget = targetInfo.existingTables.length > 0 || targetInfo.totalRows > 0;

    if (!confirm) {
      return {
        dryRun: true,
        applied: false,
        source: isRemote ? 'turso' : 'sqlite',
        filePath: resolvedFile,
        backupCounts,
        targetCounts: targetInfo.targetCounts,
        nonEmptyTarget,
        indexCount: indexItems.length,
        sqliteSequenceCount: seqRows.length,
      };
    }

    if (nonEmptyTarget && !forceWipe) {
      throw new Error(
        `Refusing to restore into non-empty target database (${targetInfo.existingTables.length} tables, ${targetInfo.totalRows} rows). Re-run with --force-wipe to overwrite.`
      );
    }

    const schemaTablesByName = new Map(
      payload.schema
        .filter((s) => s.type === 'table' && s.name !== 'sqlite_sequence' && s.sql)
        .map((s) => [s.name, s])
    );
    const orderedSchemaTables = orderTableNames([...schemaTablesByName.keys()]).map((name) => schemaTablesByName.get(name));

    const trx = await client.transaction('write');
    try {
      if (nonEmptyTarget && forceWipe) {
        for (const idxName of targetInfo.existingIndexes) {
          await trx.execute(`DROP INDEX IF EXISTS ${ident(idxName)}`);
        }
        const dropOrder = orderTableNames(targetInfo.existingTables).reverse();
        for (const tblName of dropOrder) {
          await trx.execute(`DROP TABLE IF EXISTS ${ident(tblName)}`);
        }
      }

      for (const tbl of orderedSchemaTables) {
        await trx.execute(tbl.sql);
      }

      for (const tableName of backupTableNames) {
        const tblData = payload.tables[tableName];
        const rows = Array.isArray(tblData?.rows) ? tblData.rows : [];
        if (!rows.length) continue;
        const cols = Array.isArray(tblData.columns) && tblData.columns.length
          ? tblData.columns
          : Object.keys(rows[0]);
        if (!cols.length) continue;

        const colList = cols.map(ident).join(',');
        const singleRowPlaceholder = `(${cols.map(() => '?').join(',')})`;
        const maxRowsPerBatch = Math.max(1, Math.min(50, Math.floor(900 / cols.length)));

        for (let i = 0; i < rows.length; i += maxRowsPerBatch) {
          const slice = rows.slice(i, i + maxRowsPerBatch);
          const placeholders = slice.map(() => singleRowPlaceholder).join(',');
          const args = [];
          for (const row of slice) {
            for (const c of cols) {
              args.push(row[c] === undefined ? null : row[c]);
            }
          }
          await trx.execute({
            sql: `INSERT INTO ${ident(tableName)} (${colList}) VALUES ${placeholders}`,
            args,
          });
        }
      }

      if (seqRows.length > 0) {
        const seqExists = await trx.execute(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'"
        );
        if (seqExists.rows.length > 0) {
          await trx.execute('DELETE FROM sqlite_sequence');
          for (const entry of seqRows) {
            await trx.execute({
              sql: 'INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)',
              args: [String(entry.name), Number(entry.seq)],
            });
          }
        }
      }

      for (const idx of indexItems) {
        await trx.execute(idx.sql);
      }

      // Verify restored row counts inside the transaction before committing
      const verifiedCounts = {};
      for (const tableName of backupTableNames) {
        const r = await trx.execute(`SELECT COUNT(*) AS c FROM ${ident(tableName)}`);
        const actual = Number(r.rows[0]?.c ?? 0);
        const expected = backupCounts[tableName];
        if (actual !== expected) {
          throw new Error(`Row count mismatch on ${tableName}: expected ${expected}, got ${actual}`);
        }
        verifiedCounts[tableName] = actual;
      }

      // Verify points_ledger balance consistency against users.balance_points & running balance_after
      let ledgerCheck = { checked: false, captains: 0, entries: 0 };
      if (backupTableNames.includes('users') && backupTableNames.includes('points_ledger')) {
        const capRes = await trx.execute(
          `SELECT u.id, u.balance_points,
             COALESCE((SELECT SUM(pl.amount) FROM points_ledger pl WHERE pl.captain_id = u.id), 0) AS ledger_sum
           FROM users u
           WHERE u.role = 'captain'`
        );
        for (const row of capRes.rows) {
          const userBal = Number(row.balance_points ?? 0);
          const sumBal = Number(row.ledger_sum ?? 0);
          if (userBal !== sumBal) {
            throw new Error(
              `points_ledger sum mismatch for captain ${row.id}: users.balance_points=${userBal}, sum(amount)=${sumBal}`
            );
          }
        }
        const entriesRes = await trx.execute(
          'SELECT id, captain_id, amount, balance_after FROM points_ledger ORDER BY captain_id ASC, id ASC'
        );
        let curCap = null;
        let running = 0;
        for (const e of entriesRes.rows) {
          const cid = Number(e.captain_id);
          if (cid !== curCap) {
            curCap = cid;
            running = 0;
          }
          running += Number(e.amount);
          if (running !== Number(e.balance_after)) {
            throw new Error(
              `points_ledger balance_after mismatch at id=${e.id} (captain ${cid}): expected ${running}, got ${e.balance_after}`
            );
          }
        }
        ledgerCheck = {
          checked: true,
          captains: capRes.rows.length,
          entries: entriesRes.rows.length,
        };
      }

      await trx.commit();

      return {
        dryRun: false,
        applied: true,
        source: isRemote ? 'turso' : 'sqlite',
        filePath: resolvedFile,
        restoredCounts: verifiedCounts,
        indexesRecreated: indexItems.length,
        sqliteSequenceRestored: seqRows.length,
        ledgerCheck,
      };
    } catch (e) {
      try { await trx.rollback(); } catch {}
      throw e;
    } finally {
      try { trx.close(); } catch {}
    }
  } finally {
    client.close();
  }
}

let isMain = false;
if (process.argv[1]) {
  try {
    isMain = fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    isMain = false;
  }
}

if (isMain) {
  const args = parseRestoreArgs(process.argv.slice(2));
  restoreDatabase(args)
    .then((res) => {
      if (res.dryRun) {
        console.log(`[DRY RUN] Backup file: ${res.filePath} -> Target: ${res.source}`);
        for (const [table, bCount] of Object.entries(res.backupCounts)) {
          const tCount = res.targetCounts[table] ?? 0;
          console.log(`  - ${table}: backup=${bCount} rows, target=${tCount} rows`);
        }
        console.log(`  - indexes in backup schema: ${res.indexCount}`);
        console.log(`  - sqlite_sequence entries: ${res.sqliteSequenceCount}`);
        console.log('Dry run complete (no writes performed). Pass --confirm (and --force-wipe if target is non-empty) to restore.');
        return;
      }
      console.log(`Restore complete from ${res.filePath} into ${res.source}:`);
      for (const [table, count] of Object.entries(res.restoredCounts)) {
        console.log(`  - ${table}: ${count} rows verified`);
      }
      console.log(`  - indexes recreated: ${res.indexesRecreated}`);
      console.log(`  - sqlite_sequence entries: ${res.sqliteSequenceRestored}`);
      if (res.ledgerCheck.checked) {
        console.log(`  - points_ledger verified: ${res.ledgerCheck.captains} captains, ${res.ledgerCheck.entries} entries consistent`);
      }
    })
    .catch((err) => {
      console.error('Restore failed:', err?.message || err);
      process.exit(1);
    });
}
