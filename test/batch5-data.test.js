import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';
import { spawnTestServer } from './helpers/spawn-server.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'panther-batch5-'));
const dbPath = path.join(tmpDir, 'primary.db');
const backupPath = path.join(tmpDir, 'backup.json');
const restoreDbPath = path.join(tmpDir, 'restored.db');
const cliRestoreDbPath = path.join(tmpDir, 'cli-restored.db');
const tickDbPath = path.join(tmpDir, 'tick.db');

// Isolate in-process db.js singleton to temp SQLite DB before importing src/db.js
process.env.DB_FILE = dbPath;
process.env.DATA_DIR = tmpDir;
process.env.JWT_SECRET = 'panther-batch5-test-secret-32chars!!';
process.env.ADMIN_PHONE = '0911111190';
process.env.ADMIN_PASSWORD = 'Admin12345';
process.env.DATA_RETENTION_STARTUP_DELAY_MS = '999999999';
process.env.DATA_RETENTION_CLEANUP_INTERVAL_MS = '999999999';
process.env.NOTIFICATION_CLEANUP_INTERVAL_MS = '999999999';
process.env.TURSO_DATABASE_URL = '';
process.env.TURSO_AUTH_TOKEN = '';

const {
  client,
  db,
  tx,
  runMigration,
  cleanupExpiredData,
  applyPointsEntry,
  audit,
} = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { backupDatabase } = await import('../scripts/backup-turso.js');
const { restoreDatabase } = await import('../scripts/restore-turso.js');

const EXPECTED_INDEXES = [
  'idx_orders_offered_captain',
  'idx_orders_offer_expires',
  'idx_orders_merchant_status_id_desc',
  'idx_orders_zone_status_id_desc',
  'idx_locations_captain_id_desc',
  'idx_notifications_zone_id_desc',
  'idx_audit_at',
  'idx_audit_actor_at',
];

let merchantId;
let captainId;
let adminId;
let notifId;
let openOrderId;
let closedOrderId;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

after(() => {
  try { if (!client.closed) client.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
});

test('F-09: migration 2026_11_hot_path_indexes is registered, idempotent, and creates all 8 indexes', async () => {
  const migRows = await db.all('SELECT id FROM schema_migrations WHERE id=?', '2026_11_hot_path_indexes');
  assert.equal(migRows.length, 1, '2026_11_hot_path_indexes migration must be recorded');

  // Re-running runMigration with the same ID must be a clean no-op
  let ranSecondTime = false;
  await runMigration('2026_11_hot_path_indexes', async () => {
    ranSecondTime = true;
  });
  assert.equal(ranSecondTime, false, 'runMigration must be idempotent when already applied');

  const idxRows = await db.all(
    "SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%'"
  );
  const idxNames = new Set(idxRows.map((r) => String(r.name)));
  for (const name of EXPECTED_INDEXES) {
    assert.ok(idxNames.has(name), `expected index ${name} in sqlite_master`);
  }
});

test('F-09: seed realistic domain rows and verify EXPLAIN QUERY PLAN uses the new indexes', async () => {
  const now = Date.now();
  const admRow = await db.get("SELECT id FROM users WHERE role='admin' LIMIT 1");
  adminId = admRow.id;

  const merchRes = await db.run(
    "INSERT INTO users(role,phone,name,pass_hash,zone_id,status,business_name,address,lat,lng,created_at) VALUES('merchant','0928000001','تاجر فهرس','hash',1,'active','متجر الاختبار','المزة',33.51,36.26,?)",
    now
  );
  merchantId = Number(merchRes.lastInsertRowid);

  const capRes = await db.run(
    "INSERT INTO users(role,phone,name,pass_hash,zone_id,status,online,tag,lat,lng,last_lat,last_lng,last_loc_at,created_at) VALUES('captain','0938000001','كابتن فهرس','hash',1,'active',1,'9001',33.50,36.25,33.505,36.255,?,?)",
    now,
    now
  );
  captainId = Number(capRes.lastInsertRowid);

  await tx(async () => {
    await applyPointsEntry({
      captainId,
      kind: 'topup',
      amount: 500,
      actorId: adminId,
      note: 'شحن اختباري',
    });
    await applyPointsEntry({
      captainId,
      kind: 'adjustment',
      amount: -50,
      actorId: adminId,
      note: 'خصم اختباري',
    });
  });

  const ordOpenRes = await db.run(
    "INSERT INTO orders(merchant_id,zone_id,customer_name,customer_phone,customer_address,product_amount,delivery_fee,status,captain_id,accepted_at,created_at) VALUES(?,1,'زبون مفتوح','0991000001','دمشق',1000,200,'accepted',?,?,?)",
    merchantId,
    captainId,
    now,
    now
  );
  openOrderId = Number(ordOpenRes.lastInsertRowid);

  const ordClosedRes = await db.run(
    "INSERT INTO orders(merchant_id,zone_id,customer_name,customer_phone,customer_address,product_amount,delivery_fee,status,captain_id,accepted_at,closed_at,day,created_at) VALUES(?,1,'زبون منتهي','0991000002','دمشق',1000,200,'delivered',?,?,?,'2026-11-22',?)",
    merchantId,
    captainId,
    now - 10_000,
    now - 5_000,
    now - 20_000
  );
  closedOrderId = Number(ordClosedRes.lastInsertRowid);

  await db.run(
    "INSERT INTO orders(merchant_id,zone_id,customer_name,customer_phone,customer_address,product_amount,delivery_fee,status,offered_captain_id,offer_expires_at,created_at) VALUES(?,1,'زبون معروض','0991000003','دمشق',1000,200,'offered',?,?,?)",
    merchantId,
    captainId,
    now + 30_000,
    now
  );

  const notifRes = await db.run(
    "INSERT INTO notifications(sender_id,zone_id,target_type,target_role,title,body,requires_ack,created_at) VALUES(?,1,'zone','captain','تنبيه','نص',0,?)",
    adminId,
    now
  );
  notifId = Number(notifRes.lastInsertRowid);
  await db.run(
    'INSERT INTO notification_reads(notification_id,user_id,read_at) VALUES(?,?,?)',
    notifId,
    captainId,
    now
  );
  await audit(adminId, 'test_seed', { openOrderId });

  const eqp = async (sql, ...args) => {
    const rows = await db.all(`EXPLAIN QUERY PLAN ${sql}`, ...args);
    return rows.map((r) => String(r.detail || '')).join(' | ');
  };

  const plans = {
    pendingOffer: await eqp(
      "SELECT id FROM orders WHERE offered_captain_id=? AND status='offered' LIMIT 1",
      captainId
    ),
    offerExpires: await eqp(
      "SELECT id FROM orders WHERE status='offered' AND offer_expires_at <= ?",
      now + 60_000
    ),
    captainTrack: await eqp(
      'SELECT lat, lng, at FROM locations WHERE captain_id=? ORDER BY id DESC LIMIT 120',
      captainId
    ),
    merchantOrdersCount: await eqp(
      "SELECT COUNT(*) c FROM orders WHERE merchant_id=? AND status='accepted'",
      merchantId
    ),
    merchantOrdersStatusSorted: await eqp(
      "SELECT id, customer_name FROM orders WHERE merchant_id=? AND status='accepted' ORDER BY id DESC LIMIT 50",
      merchantId
    ),
    merchantOrdersInStatuses: await eqp(
      "SELECT COUNT(*) c FROM orders WHERE merchant_id=? AND status IN ('searching','offered','accepted','picked_up','arrived')",
      merchantId
    ),
    adminOrdersZoneStatus: await eqp(
      "SELECT id FROM orders WHERE zone_id=? AND status='accepted' ORDER BY id DESC LIMIT 100",
      1
    ),
    adminNotificationsZone: await eqp(
      'SELECT id FROM notifications WHERE zone_id=? ORDER BY id DESC LIMIT 50',
      1
    ),
    auditRetention: await eqp(
      'SELECT id FROM audit WHERE at < ? LIMIT 2000',
      now
    ),
    auditActorAt: await eqp(
      'SELECT id FROM audit WHERE actor_id=? AND at > ?',
      adminId,
      now - 10_000
    ),
  };

  assert.match(plans.pendingOffer, /idx_orders_offered_captain/);
  assert.match(plans.offerExpires, /idx_orders_offer_expires/);
  assert.match(plans.captainTrack, /idx_locations_captain_id_desc/);
  assert.match(plans.merchantOrdersCount, /idx_orders_merchant_status_id_desc/);
  assert.match(plans.merchantOrdersStatusSorted, /idx_orders_merchant_status_id_desc/);
  assert.doesNotMatch(plans.merchantOrdersStatusSorted, /TEMP B-TREE/);
  assert.match(plans.merchantOrdersInStatuses, /idx_orders_merchant_status_id_desc/);
  assert.match(plans.adminOrdersZoneStatus, /idx_orders_zone_status_id_desc/);
  assert.match(plans.adminNotificationsZone, /idx_notifications_zone_id_desc/);
  assert.match(plans.auditRetention, /idx_audit_at/);
  assert.match(plans.auditActorAt, /idx_audit_actor_at/);
});

test('F-10: cleanupExpiredData deletes old locations & audit in batches, preserves active orders & users.last_lat/lng', async () => {
  assert.equal(config.locationsRetentionDays, 14);
  assert.equal(config.auditRetentionDays, 90);

  const now = Date.now();
  const DAY = 24 * 60 * 60 * 1000;
  const oldLocAt = now - 20 * DAY;
  const freshLocAt = now - 3 * DAY;
  const oldAuditAt = now - 100 * DAY;
  const freshAuditAt = now - 10 * DAY;

  // 5 old locations (NULL or closed order) -> MUST be deleted across multiple batches when batchSize=2
  for (let i = 0; i < 3; i++) {
    await db.run(
      'INSERT INTO locations(captain_id,order_id,lat,lng,at) VALUES(?,NULL,33.50,36.26,?)',
      captainId,
      oldLocAt - i * 1000
    );
  }
  for (let i = 0; i < 2; i++) {
    await db.run(
      'INSERT INTO locations(captain_id,order_id,lat,lng,at) VALUES(?,?,33.50,36.26,?)',
      captainId,
      closedOrderId,
      oldLocAt - i * 1000
    );
  }
  // 1 old location linked to an open/active order -> MUST be preserved
  await db.run(
    'INSERT INTO locations(captain_id,order_id,lat,lng,at) VALUES(?,?,33.51,36.27,?)',
    captainId,
    openOrderId,
    oldLocAt
  );
  // 2 recent locations (< 14d) -> MUST be preserved
  for (let i = 0; i < 2; i++) {
    await db.run(
      'INSERT INTO locations(captain_id,order_id,lat,lng,at) VALUES(?,NULL,33.52,36.28,?)',
      captainId,
      freshLocAt + i * 1000
    );
  }

  // 5 old audit entries (> 90d) -> MUST be deleted across multiple batches when batchSize=2
  for (let i = 0; i < 5; i++) {
    await db.run(
      "INSERT INTO audit(actor_id,action,data,at) VALUES(?,'old_action','{}',?)",
      adminId,
      oldAuditAt - i * 1000
    );
  }
  // 1 recent audit entry (< 90d) already seeded (`test_seed`) + add one explicit fresh entry
  await db.run(
    "INSERT INTO audit(actor_id,action,data,at) VALUES(?,'fresh_action','{}',?)",
    adminId,
    freshAuditAt
  );

  const auditBefore = Number((await db.get('SELECT COUNT(*) c FROM audit')).c);
  const res = await cleanupExpiredData(now, { batchSize: 2 });
  assert.ok(res && typeof res === 'object');

  // Remaining locations: 1 active-order old + 2 recent = 3
  const locRows = await db.all('SELECT id, order_id, at FROM locations ORDER BY id');
  assert.equal(locRows.length, 3, 'exactly active-order old + recent locations remain');
  assert.ok(locRows.some((r) => r.order_id === openOrderId && r.at === oldLocAt), 'old location on active order preserved');
  assert.equal(locRows.filter((r) => r.at === freshLocAt || r.at === freshLocAt + 1000).length, 2);

  // Remaining audit: only recent rows (auditBefore - 5)
  const auditAfter = Number((await db.get('SELECT COUNT(*) c FROM audit')).c);
  assert.equal(auditAfter, auditBefore - 5, '5 expired audit rows deleted across batches');
  const staleAudit = await db.all("SELECT id FROM audit WHERE action='old_action'");
  assert.equal(staleAudit.length, 0);

  // users.last_lat and users.last_lng MUST NOT be wiped by location retention
  const u = await db.get('SELECT last_lat, last_lng, last_loc_at FROM users WHERE id=?', captainId);
  assert.equal(u.last_lat, 33.505);
  assert.equal(u.last_lng, 36.255);
});

test('F-10: backupDatabase + restoreDatabase round-trip, dry-run, force-wipe guard, CLI execution, and integrity checks', async () => {
  const bkp = await backupDatabase({ outPath: backupPath, dbFile: dbPath });
  assert.ok(bkp.size > 0, 'backup file must be non-empty');
  assert.ok(fs.existsSync(backupPath));

  // Verify dependency order places parent tables before child tables
  const idxZones = bkp.tableOrder.indexOf('zones');
  const idxUsers = bkp.tableOrder.indexOf('users');
  const idxOrders = bkp.tableOrder.indexOf('orders');
  const idxLedger = bkp.tableOrder.indexOf('points_ledger');
  assert.ok(idxZones < idxUsers && idxUsers < idxOrders && idxOrders < idxLedger);

  const restoreUrl = pathToFileURL(restoreDbPath).href;

  // 1. Default DRY RUN on empty target writes nothing
  const dry = await restoreDatabase({ filePath: backupPath, confirm: false, url: restoreUrl });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.applied, false);
  assert.equal(dry.nonEmptyTarget, false);

  const checkEmptyClient = createClient({ url: restoreUrl });
  try {
    const t = await checkEmptyClient.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
    assert.equal(t.rows.length, 0, 'dry-run must leave empty target untouched');
  } finally {
    checkEmptyClient.close();
  }

  // 2. Real restore into empty target
  const applied = await restoreDatabase({ filePath: backupPath, confirm: true, url: restoreUrl });
  assert.equal(applied.dryRun, false);
  assert.equal(applied.applied, true);
  assert.equal(applied.ledgerCheck.checked, true);
  assert.equal(applied.ledgerCheck.entries, 2);

  // Verify exact row counts across every backed up table, indexes, sqlite_sequence, and points_ledger
  const origClient = createClient({ url: pathToFileURL(dbPath).href });
  const restClient = createClient({ url: restoreUrl });
  try {
    for (const [tbl, expectedCount] of Object.entries(bkp.counts)) {
      if (tbl === 'sqlite_sequence') continue;
      assert.equal(applied.restoredCounts[tbl], expectedCount, `restoredCounts[${tbl}] matches backup`);
      const oCount = Number((await origClient.execute(`SELECT COUNT(*) c FROM "${tbl}"`)).rows[0].c);
      const rCount = Number((await restClient.execute(`SELECT COUNT(*) c FROM "${tbl}"`)).rows[0].c);
      assert.equal(rCount, oCount, `target DB table ${tbl} row count matches primary`);
    }

    const idxRes = await restClient.execute("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%'");
    const restIdxNames = new Set(idxRes.rows.map((r) => String(r.name)));
    for (const name of EXPECTED_INDEXES) {
      assert.ok(restIdxNames.has(name), `restored DB has index ${name}`);
    }

    const seqOrig = await origClient.execute('SELECT name, seq FROM sqlite_sequence ORDER BY name');
    const seqRest = await restClient.execute('SELECT name, seq FROM sqlite_sequence ORDER BY name');
    assert.deepEqual(seqRest.rows, seqOrig.rows, 'sqlite_sequence matches primary DB');
  } finally {
    origClient.close();
    restClient.close();
  }

  // 3. Refuses non-empty target without --force-wipe (and does dry-run safely)
  const dryNonEmpty = await restoreDatabase({ filePath: backupPath, confirm: false, url: restoreUrl });
  assert.equal(dryNonEmpty.dryRun, true);
  assert.equal(dryNonEmpty.nonEmptyTarget, true);

  await assert.rejects(
    () => restoreDatabase({ filePath: backupPath, confirm: true, url: restoreUrl }),
    /force-wipe/i
  );

  // 4. --force-wipe overwrites non-empty target cleanly
  const wiped = await restoreDatabase({ filePath: backupPath, confirm: true, forceWipe: true, url: restoreUrl });
  assert.equal(wiped.applied, true);
  assert.deepEqual(wiped.restoredCounts, applied.restoredCounts);

  // 5. CLI dry-run + CLI --confirm against fresh SQLite target
  const cliEnv = {
    ...process.env,
    DB_FILE: cliRestoreDbPath,
    TURSO_DATABASE_URL: '',
    TURSO_AUTH_TOKEN: '',
  };
  const dryOut = execFileSync(process.execPath, ['scripts/restore-turso.js', '--file', backupPath], {
    cwd: process.cwd(),
    env: cliEnv,
    encoding: 'utf8',
  });
  assert.match(dryOut, /\[DRY RUN\]/);
  assert.match(dryOut, /no writes performed/i);
  assert.equal(fs.existsSync(cliRestoreDbPath) ? fs.statSync(cliRestoreDbPath).size : 0, 0, 'CLI dry run writes no rows');

  const confirmOut = execFileSync(process.execPath, ['scripts/restore-turso.js', '--file', backupPath, '--confirm'], {
    cwd: process.cwd(),
    env: cliEnv,
    encoding: 'utf8',
  });
  assert.match(confirmOut, /Restore complete/);
  assert.match(confirmOut, /points_ledger verified/);
});

test('F-12: startDispatcher runs an initial tick shortly after boot and releases expired offers immediately', async () => {
  // Phase 1: boot once with slow startup tick & normal API to seed an expired offered order
  let srv = await spawnTestServer({
    env: {
      DATA_DIR: tmpDir,
      DB_FILE: tickDbPath,
      ADMIN_PHONE: '0911111191',
      ADMIN_PASSWORD: 'Admin12345',
      JWT_SECRET: 'panther-batch5-tick-secret-32chars!',
      DISPATCHER_STARTUP_DELAY_MS: '60000',
    },
  });
  let admTok;
  let orderId;
  try {
    const login = await fetch(`${srv.base}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '0911111191', password: 'Admin12345' }),
    });
    admTok = (await login.json()).token;

    const mkUser = async (payload) => {
      const r = await fetch(`${srv.base}/admin/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admTok}` },
        body: JSON.stringify(payload),
      });
      return r.json();
    };
    const m = await mkUser({
      role: 'merchant',
      phone: '0928000010',
      name: 'تاجر التوقيت',
      password: 'Passw0rd1',
      zone_id: 1,
      business_name: 'متجر التوقيت',
      address: 'المزة',
    });
    const c = await mkUser({
      role: 'captain',
      phone: '0938000010',
      name: 'كابتن التوقيت',
      password: 'Passw0rd1',
      zone_id: 1,
    });
    await srv.stop();

    const tc = createClient({ url: pathToFileURL(tickDbPath).href });
    try {
      const now = Date.now();
      const ins = await tc.execute({
        sql: "INSERT INTO orders(merchant_id,zone_id,customer_name,customer_phone,customer_address,product_amount,delivery_fee,status,offered_captain_id,offer_expires_at,created_at) VALUES(?,1,'زبون','0992000001','دمشق',500,100,'offered',?,?,?)",
        args: [m.id, c.id, now - 15_000, now - 60_000],
      });
      orderId = Number(ins.lastInsertRowid);
    } finally {
      tc.close();
    }
  } finally {
    await srv?.stop();
  }

  // Phase 2: boot with DISPATCHER_STARTUP_DELAY_MS=50 and confirm offer expires well before 5000ms interval
  srv = await spawnTestServer({
    env: {
      DATA_DIR: tmpDir,
      DB_FILE: tickDbPath,
      ADMIN_PHONE: '0911111191',
      ADMIN_PASSWORD: 'Admin12345',
      JWT_SECRET: 'panther-batch5-tick-secret-32chars!',
      DISPATCHER_STARTUP_DELAY_MS: '50',
    },
  });
  try {
    const login2 = await fetch(`${srv.base}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '0911111191', password: 'Admin12345' }),
    });
    const tok2 = (await login2.json()).token;

    let orderState = null;
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      const r = await fetch(`${srv.base}/admin/orders`, {
        headers: { Authorization: `Bearer ${tok2}` },
      });
      const list = await r.json();
      orderState = list.find((o) => o.id === orderId);
      if (orderState && orderState.status === 'searching' && orderState.offered_captain_id == null) {
        break;
      }
      await sleep(50);
    }
    assert.ok(orderState, 'seeded order must exist');
    assert.equal(orderState.status, 'searching', 'startup dispatcher tick must recover expired offered order immediately after boot');
    assert.equal(orderState.offered_captain_id, null);
  } finally {
    await srv?.stop();
  }
});

test('F-18: no test file picks random/hardcoded ports or directly spawns src/server.js outside helper', () => {
  const testDir = path.join(process.cwd(), 'test');
  const files = fs.readdirSync(testDir).filter((f) => f.endsWith('.test.js'));
  const offenders = [];
  for (const f of files) {
    const content = fs.readFileSync(path.join(testDir, f), 'utf8');
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/\b(?:port|basePort)\b\s*=.*Math\.random\(/i.test(line)) {
        offenders.push(`${f}:${i + 1}: Math.random port`);
      }
      if (/PORT:\s*(?:String\((?!'0'|0\b)[^)]*\)|['"]\d{4,5}['"])/.test(line)) {
        offenders.push(`${f}:${i + 1}: non-zero PORT`);
      }
      if (/spawn\s*\(\s*(?:process\.execPath|['"]node['"])\s*,\s*\[\s*['"]src\/server\.js['"]/.test(line)) {
        offenders.push(`${f}:${i + 1}: direct server spawn`);
      }
    }
  }
  assert.deepEqual(offenders, [], `Found remaining non-ephemeral test ports: ${offenders.join(', ')}`);
});

test('F-10: cleanupExpiredData returns cleanly without throwing when client is already closed', async () => {
  if (!client.closed) client.close();
  const res = await cleanupExpiredData();
  assert.equal(typeof res, 'object');
  assert.equal(res.locationsDeleted, 0);
  assert.equal(res.auditDeleted, 0);
});
