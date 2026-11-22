import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@libsql/client';

/** Parent-before-child table dependency order for consistent backup/restore. */
export const TABLE_DEPENDENCY_ORDER = [
  'zones',
  'users',
  'orders',
  'notifications',
  'notification_reads',
  'order_events',
  'offers',
  'locations',
  'flags',
  'settlements',
  'settlements_legacy_syp',
  'points_ledger',
  'settings',
  'audit',
  'schema_migrations',
];

export function loadEnvFile(envPath = path.resolve(process.cwd(), '.env')) {
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (key in process.env) continue;
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

export function resolveDbTarget({ url, authToken } = {}) {
  loadEnvFile();
  const envDbFile = (process.env.DB_FILE || '').trim();
  const envTurso = !envDbFile && process.env.TURSO_DATABASE_URL ? process.env.TURSO_DATABASE_URL.trim() : '';
  const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
  const localFile = envDbFile
    ? path.resolve(process.cwd(), envDbFile)
    : path.resolve(dataDir, 'mashwar.db');
  const targetUrl = url || envTurso || `file:${localFile}`;
  const targetToken = authToken ?? (targetUrl.startsWith('file:') ? undefined : (process.env.TURSO_AUTH_TOKEN || '').trim() || undefined);
  return { targetUrl, targetToken, isRemote: !targetUrl.startsWith('file:') };
}

export function orderTableNames(names) {
  const rank = new Map(TABLE_DEPENDENCY_ORDER.map((t, i) => [t, i]));
  return [...names].sort((a, b) => {
    const ra = rank.has(a) ? rank.get(a) : Number.MAX_SAFE_INTEGER;
    const rb = rank.has(b) ? rank.get(b) : Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;
    return a.localeCompare(b);
  });
}

function defaultOutPath() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.resolve(process.cwd(), 'data', 'backups', `backup-${stamp}.json`);
}

function parseOutArg(argv) {
  const idx = argv.indexOf('--out');
  if (idx !== -1 && argv[idx + 1]) return path.resolve(process.cwd(), argv[idx + 1]);
  return defaultOutPath();
}

const ident = (name) => `"${String(name).replace(/"/g, '""')}"`;

/** Read-only snapshot export of all tables, schema, and sqlite_sequence inside one read transaction. */
export async function backupDatabase({ url, authToken, outPath } = {}) {
  const { targetUrl, targetToken, isRemote } = resolveDbTarget({ url, authToken });
  const destination = outPath || defaultOutPath();

  const client = createClient({
    url: targetUrl,
    ...(targetToken ? { authToken: targetToken } : {}),
  });

  try {
    const trx = await client.transaction('read');
    let schema = [];
    const tables = {};
    const counts = {};
    let sqliteSequence = [];

    try {
      const metaRes = await trx.execute(
        "SELECT name, type, sql FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'libsql_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name ASC"
      );
      const rawSchema = metaRes.rows.map((r) => ({
        name: String(r.name),
        type: String(r.type),
        sql: r.sql ? String(r.sql) : null,
      }));

      const tableRank = new Map(TABLE_DEPENDENCY_ORDER.map((t, i) => [t, i]));
      schema = [...rawSchema].sort((a, b) => {
        if (a.type !== b.type) return a.type === 'table' ? -1 : 1;
        if (a.type === 'table') {
          const ra = tableRank.has(a.name) ? tableRank.get(a.name) : Number.MAX_SAFE_INTEGER;
          const rb = tableRank.has(b.name) ? tableRank.get(b.name) : Number.MAX_SAFE_INTEGER;
          if (ra !== rb) return ra - rb;
        }
        return a.name.localeCompare(b.name);
      });

      const orderedTables = orderTableNames(schema.filter((s) => s.type === 'table').map((s) => s.name));
      for (const tableName of orderedTables) {
        const res = await trx.execute(`SELECT * FROM ${ident(tableName)}`);
        const rows = res.rows.map((r) => ({ ...r }));
        tables[tableName] = {
          columns: res.columns ?? [],
          rowCount: rows.length,
          rows,
        };
        counts[tableName] = rows.length;
      }

      const seqCheck = await trx.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'"
      );
      if (seqCheck.rows.length > 0) {
        const seqRes = await trx.execute('SELECT name, seq FROM sqlite_sequence ORDER BY name ASC');
        sqliteSequence = seqRes.rows.map((r) => ({ name: String(r.name), seq: Number(r.seq) }));
        tables.sqlite_sequence = {
          columns: seqRes.columns ?? ['name', 'seq'],
          rowCount: sqliteSequence.length,
          rows: sqliteSequence,
        };
        counts.sqlite_sequence = sqliteSequence.length;
      }
    } finally {
      try { trx.close(); } catch {}
    }

    const payload = {
      created_at: new Date().toISOString(),
      source: isRemote ? 'turso' : 'sqlite',
      schema,
      sqlite_sequence: sqliteSequence,
      tables,
    };

    const json = JSON.stringify(payload, (_, v) => (typeof v === 'bigint' ? Number(v) : v), 2);
    const dir = path.dirname(destination);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = path.join(dir, `.${path.basename(destination)}.tmp-${process.pid}-${Date.now()}`);
    try {
      fs.writeFileSync(tmpPath, json, 'utf8');
      fs.renameSync(tmpPath, destination);
    } catch (err) {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
      throw err;
    }

    const stat = fs.statSync(destination);
    if (!stat.isFile() || stat.size === 0) {
      throw new Error(`Backup verification failed: file missing or empty at ${destination}`);
    }

    return {
      outPath: destination,
      resolvedPath: fs.realpathSync(destination),
      size: stat.size,
      counts,
      source: payload.source,
      tableOrder: Object.keys(tables),
    };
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
  const outPath = parseOutArg(process.argv.slice(2));
  backupDatabase({ outPath })
    .then((res) => {
      const resolvedPath = res?.outPath ? fs.realpathSync(res.outPath) : null;
      const size = resolvedPath ? fs.statSync(resolvedPath).size : 0;
      if (!resolvedPath || size <= 0) {
        console.error('Backup failed: no non-empty backup file was written');
        process.exit(1);
      }
      console.log(`Backup written to: ${resolvedPath} (${size} bytes, ${res.source})`);
      for (const [table, count] of Object.entries(res.counts)) {
        console.log(`  - ${table}: ${count} rows`);
      }
    })
    .catch((err) => {
      console.error('Backup failed:', err?.message || err);
      process.exit(1);
    });
}
