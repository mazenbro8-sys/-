import { db, tx, addEvent, orderCostPoints, walletEnforcement, applyPointsEntry } from './db.js';
import { config, dayOf } from './config.js';
import { sendTo, sendToAdmins, isConnected } from './realtime.js';

export const ACTIVE = ['accepted', 'picked_up', 'arrived'];
export const CLOSED = ['delivered', 'cancelled', 'failed', 'expired'];

// Lightweight in-memory captain heartbeat timestamps (updated on /captain/state, /captain/online, /captain/location)
const captainLastSeen = new Map();
export const touchCaptainSeen = (captainId, now = Date.now()) => {
  if (captainId != null) captainLastSeen.set(Number(captainId), now);
};
export const clearCaptainSeen = (captainId) => {
  if (captainId != null) captainLastSeen.delete(Number(captainId));
};
export const getCaptainLastSeen = (captainId) => captainLastSeen.get(Number(captainId)) ?? null;

/**
 * True when a captain has a live WebSocket or a recent location / heartbeat signal within `config.captainReachableMs` (5m).
 */
export function isCaptainReachable(captainRow, now = Date.now()) {
  if (!captainRow || captainRow.id == null) return false;
  const cid = Number(captainRow.id);
  if (isConnected(cid)) return true;
  const cutoff = now - config.captainReachableMs;
  const locAt = captainRow.last_loc_at != null ? Number(captainRow.last_loc_at) : 0;
  if (Number.isFinite(locAt) && locAt >= cutoff) return true;
  const seenAt = captainLastSeen.get(cid) ?? 0;
  return seenAt >= cutoff;
}

export function haversineKm(a, b, c, d) {
  const R = 6371, rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(c - a), dLng = rad(d - b);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a)) * Math.cos(rad(c)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/**
 * Resolve effective point cost & source for a captain accepting/assigned an order at `now`.
 * Precedence: active temporary exemption -> permanent override (0) -> custom positive override -> global default.
 */
export function resolveOrderCost(captain, defaultCost = config.defaultOrderCostPoints, now = Date.now()) {
  const baseDefault = Number.isInteger(Number(defaultCost)) && Number(defaultCost) >= 0 ? Number(defaultCost) : config.defaultOrderCostPoints;
  const hasFrom = captain?.exempt_from != null;
  const hasUntil = captain?.exempt_until != null;
  if (hasFrom || hasUntil) {
    const fromOk = !hasFrom || now >= Number(captain.exempt_from);
    const untilOk = !hasUntil || now <= Number(captain.exempt_until);
    if (fromOk && untilOk) {
      return { cost_points: 0, cost_source: 'exempt_temporary' };
    }
  }
  if (captain?.cost_override === 0) {
    return { cost_points: 0, cost_source: 'exempt_permanent' };
  }
  if (captain?.cost_override != null && Number.isInteger(Number(captain.cost_override)) && Number(captain.cost_override) > 0) {
    return { cost_points: Number(captain.cost_override), cost_source: 'override' };
  }
  return { cost_points: baseDefault, cost_source: 'default' };
}

/** Available spendable points for a captain after subtracting reserved open-order costs. */
export const captainAvailablePoints = (captain) =>
  Number(captain?.balance_points ?? 0) - Number(captain?.reserved_cost ?? 0);

function isWalletEligible(captain, defaultCost, enforced, now = Date.now()) {
  if (!enforced) return true;
  const { cost_points } = resolveOrderCost(captain, defaultCost, now);
  if (cost_points === 0) return true;
  return captainAvailablePoints(captain) >= cost_points;
}

/**
 * Format an order row synchronously using an in-memory `userById` lookup map.
 * Preserves the exact view shape returned by `viewOrder`.
 */
export function formatOrderView(o, role, userById) {
  if (!o) return null;
  const m = (o.merchant_id != null ? userById.get(o.merchant_id) : null) || {};
  const cap = o.captain_id != null ? userById.get(o.captain_id) || null : null;
  const offCap = o.offered_captain_id != null ? userById.get(o.offered_captain_id) || null : null;

  const v = {
    id: o.id, serial_no: String(o.id).padStart(4, '0'),
    status: o.status, zone_id: o.zone_id, created_at: o.created_at,
    customer_address: o.customer_address, customer_lat: o.customer_lat, customer_lng: o.customer_lng,
    product_amount: o.product_amount, delivery_fee: o.delivery_fee, notes: o.notes,
    merchant: { name: m.business_name || m.name, address: m.address, lat: m.lat, lng: m.lng, phone: role === 'captain' && !o.captain_id ? undefined : m.phone },
    offer_expires_at: o.offer_expires_at, delay_until: o.delay_until ?? null, commission: o.commission, liability: o.liability,
    liability_reason: o.liability_reason, close_reason: o.close_reason, closed_at: o.closed_at,
  };
  const showCustomer = role !== 'captain' || (o.captain_id && ACTIVE.concat(['delivered', 'failed']).includes(o.status));
  if (showCustomer) {
    Object.assign(v, { customer_name: o.customer_name, customer_phone: o.customer_phone });
  }
  if (role !== 'captain' && cap) {
    const capLat = 'last_lat' in cap ? cap.last_lat : cap.lat;
    const capLng = 'last_lng' in cap ? cap.last_lng : cap.lng;
    const capAt = 'last_loc_at' in cap ? cap.last_loc_at : cap.at;
    if (ACTIVE.includes(o.status)) {
      const target = o.status === 'accepted' ? m : { lat: o.customer_lat, lng: o.customer_lng };
      let eta = null;
      if (capLat != null && target.lat != null) {
        eta = Math.max(1, Math.round((haversineKm(capLat, capLng, target.lat, target.lng) / config.etaSpeedKmh) * 60));
      }
      v.captain = { id: cap.id, name: cap.name, phone: cap.phone, lat: capLat, lng: capLng, at: capAt, last_loc_at: capAt, last_loc_vis: cap.last_loc_vis ?? null };
      v.eta_minutes = eta;
    } else {
      v.captain = { id: cap.id, name: cap.name, phone: cap.phone, at: capAt, last_loc_at: capAt, last_loc_vis: cap.last_loc_vis ?? null };
    }
  }
  if (role !== 'merchant') {
    v.cost_points = o.cost_points ?? null;
    v.cost_source = o.cost_source ?? null;
  }
  if (role === 'admin') {
    v.merchant_id = o.merchant_id;
    v.captain_id = o.captain_id;
    v.offered_captain_id = o.offered_captain_id;
    if (cap) v.captain_name = cap.name;
    if (offCap) {
      v.offered_captain = { id: offCap.id, name: offCap.name, phone: offCap.phone };
    }
  }
  return v;
}

/**
 * Format an array of order rows in memory from a given perspective ('admin' | 'merchant' | 'captain'),
 * loading all referenced merchants, captains, and offered captains in a single batched `IN (...)` query.
 * Output shape matches `viewOrder(o, perspective)` identically.
 */
export async function viewOrdersBatch(rows, perspective, baseUserMap = null) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const userById = new Map(baseUserMap ? baseUserMap.entries() : []);
  const missingIds = new Set();
  const needOffered = perspective === 'admin';
  for (const o of rows) {
    if (o.merchant_id != null && !userById.has(o.merchant_id)) missingIds.add(o.merchant_id);
    if (o.captain_id != null && !userById.has(o.captain_id)) missingIds.add(o.captain_id);
    if (needOffered && o.offered_captain_id != null && !userById.has(o.offered_captain_id)) {
      missingIds.add(o.offered_captain_id);
    }
  }
  if (missingIds.size > 0) {
    const ids = [...missingIds];
    const userRows = await db.all(
      `SELECT id,name,business_name,address,lat,lng,phone,last_lat,last_lng,last_loc_at,last_loc_vis FROM users WHERE id IN (${ids.map(() => '?').join(',')})`,
      ...ids
    );
    for (const r of userRows) userById.set(r.id, r);
  }
  return rows.map((o) => formatOrderView(o, perspective, userById));
}

/**
 * Hydrate an array of orders for admin views using an optional preloaded `baseUserMap`.
 */
export const hydrateAdminOrders = (orderRows, baseUserMap = null) =>
  viewOrdersBatch(orderRows, 'admin', baseUserMap);

/** Order as seen by each role. Customer details are hidden from captains until they accept. */
export async function viewOrder(o, role) {
  if (!o) return null;
  const userById = new Map();
  const [m, cap, offCap] = await Promise.all([
    db.get('SELECT id,name,business_name,address,lat,lng,phone FROM users WHERE id=?', o.merchant_id),
    o.captain_id ? db.get('SELECT id,name,phone,last_lat,last_lng,last_loc_at,last_loc_vis FROM users WHERE id=?', o.captain_id) : null,
    role === 'admin' && o.offered_captain_id ? db.get('SELECT id,name,phone FROM users WHERE id=?', o.offered_captain_id) : null,
  ]);
  if (m) userById.set(m.id, m);
  if (cap) userById.set(cap.id, cap);
  if (offCap) userById.set(offCap.id, offCap);
  return formatOrderView(o, role, userById);
}

export async function computeShortage(zoneId = null, preloaded = null) {
  const hasZ = zoneId != null;
  const now = Date.now();
  const [defaultCost, enforced] = preloaded?.defaultCost != null && preloaded?.enforced != null
    ? [preloaded.defaultCost, preloaded.enforced]
    : await Promise.all([orderCostPoints(), walletEnforcement()]);

  const waitingRows = preloaded?.liveRows
    ? preloaded.liveRows
        .filter((o) => (o.status === 'searching' || o.status === 'offered') && (o.delay_until == null || Number(o.delay_until) <= now) && (!hasZ || o.zone_id === zoneId))
        .sort((a, b) => a.id - b.id)
    : await (hasZ
        ? db.all("SELECT * FROM orders WHERE status IN ('searching','offered') AND (delay_until IS NULL OR delay_until <= ?) AND zone_id=? ORDER BY id ASC", now, zoneId)
        : db.all("SELECT * FROM orders WHERE status IN ('searching','offered') AND (delay_until IS NULL OR delay_until <= ?) ORDER BY id ASC", now));

  const onlineRows = preloaded?.capRows && preloaded?.activeOrdersByCaptain
    ? preloaded.capRows
        .filter((c) => c.status === 'active' && Boolean(c.online) && (!hasZ || c.zone_id === zoneId))
        .map((c) => {
          const acts = preloaded.activeOrdersByCaptain.get(c.id) || [];
          const reserved_cost = acts.reduce((sum, ord) => sum + (Number(ord.cost_points) > 0 ? Number(ord.cost_points) : 0), 0);
          return {
            id: c.id,
            zone_id: c.zone_id,
            balance_points: c.balance_points,
            cost_override: c.cost_override,
            exempt_from: c.exempt_from,
            exempt_until: c.exempt_until,
            last_loc_at: c.last_loc_at ?? null,
            reserved_cost,
            is_busy: acts.length > 0 ? 1 : 0,
          };
        })
    : await db.all(
        `SELECT u.id, u.zone_id, u.balance_points, u.cost_override, u.exempt_from, u.exempt_until, u.last_loc_at,
           COALESCE(SUM(CASE WHEN o.id IS NOT NULL AND o.cost_points > 0 THEN o.cost_points ELSE 0 END), 0) AS reserved_cost,
           CASE WHEN COUNT(o.id) > 0 THEN 1 ELSE 0 END AS is_busy
         FROM users u
         LEFT JOIN orders o ON o.captain_id = u.id AND o.status IN ('accepted','picked_up','arrived')
         WHERE u.role='captain' AND u.status='active' AND u.online=1 ${hasZ ? 'AND u.zone_id=?' : ''}
         GROUP BY u.id`,
        ...(hasZ ? [zoneId] : [])
      );

  const searchingIds = [];
  for (const o of waitingRows) {
    const effectiveStart = o.delay_until && o.delay_until > o.created_at ? o.delay_until : o.created_at;
    if (now - effectiveStart < config.shortageTimeoutMs && o.status === 'searching') {
      searchingIds.push(o.id);
    }
  }

  const triedByOrder = new Map();
  if (searchingIds.length > 0) {
    const offerRows = await db.all(
      `SELECT order_id, captain_id FROM offers WHERE order_id IN (${searchingIds.map(() => '?').join(',')})`,
      ...searchingIds
    );
    for (const r of offerRows) {
      let set = triedByOrder.get(r.order_id);
      if (!set) {
        set = new Set();
        triedByOrder.set(r.order_id, set);
      }
      set.add(r.captain_id);
    }
  }

  const escalatedRaw = [];
  for (const o of waitingRows) {
    const effectiveStart = o.delay_until && o.delay_until > o.created_at ? o.delay_until : o.created_at;
    const isTimedOut = now - effectiveStart >= config.shortageTimeoutMs;
    if (isTimedOut) {
      escalatedRaw.push(o);
      continue;
    }
    if (o.status !== 'searching') continue;
    const tried = triedByOrder.get(o.id);
    const hasEligible = onlineRows.some(
      (c) => c.zone_id === o.zone_id && !(tried && tried.has(c.id)) && isWalletEligible(c, defaultCost, enforced, now)
    );
    if (!hasEligible) escalatedRaw.push(o);
  }

  const escalatedOrders = await hydrateAdminOrders(escalatedRaw, preloaded?.userById);
  const eligibleRows = onlineRows.filter((r) => isWalletEligible(r, defaultCost, enforced, now));
  const freeOnlineCaptains = eligibleRows.filter((r) => !r.is_busy).length;
  const onlineCaptains = eligibleRows.length;
  const alert = escalatedOrders.length > 0;
  return {
    alert,
    searchingCount: escalatedOrders.length,
    unassignedCount: escalatedOrders.length,
    freeOnlineCaptains,
    onlineCaptains,
    orders: escalatedOrders,
    shortageTimeoutMs: config.shortageTimeoutMs,
  };
}

export async function notifyOrder(orderId) {
  const o = await db.get('SELECT * FROM orders WHERE id=?', orderId);
  if (!o) return;
  const [mOrder, aOrder, shortage, zoneShortage, cOrder] = await Promise.all([
    viewOrder(o, 'merchant'),
    viewOrder(o, 'admin'),
    computeShortage(),
    o.zone_id != null ? computeShortage(o.zone_id) : null,
    o.captain_id ? viewOrder(o, 'captain') : null,
  ]);
  sendTo(o.merchant_id, { type: 'order', order: mOrder });
  sendToAdmins({ type: 'order', order: aOrder, shortage, zoneShortage }, o.zone_id);
  if (o.captain_id) sendTo(o.captain_id, { type: 'order', order: cOrder });
}

/**
 * Round-robin dispatch in 2 passes before escalating to Admin:
 * Pass 1: Free online captains in the zone who haven't been offered this order.
 * Pass 2: Busy online captains in the zone (with an active order, but no current pending offer) who haven't been offered this order.
 * If neither Pass 1 nor Pass 2 finds a captain, returns null → order remains in 'searching' and escalates to Admin.
 */
async function pickCaptain(order) {
  const [defaultCost, enforced] = await Promise.all([orderCostPoints(), walletEnforcement()]);
  const now = Date.now();
  const freeAll = await db.all(
    `SELECT u.id, u.balance_points, u.cost_override, u.exempt_from, u.exempt_until, u.last_loc_at,
       COALESCE((SELECT SUM(o2.cost_points) FROM orders o2 WHERE o2.captain_id=u.id AND o2.status IN ('accepted','picked_up','arrived') AND o2.cost_points > 0), 0) reserved_cost
     FROM users u
     WHERE u.role='captain' AND u.status='active' AND u.online=1 AND u.zone_id=?
       AND NOT EXISTS (SELECT 1 FROM orders o WHERE (o.captain_id=u.id AND o.status IN ('accepted','picked_up','arrived')) OR (o.offered_captain_id=u.id AND o.status='offered'))
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id=? AND f.captain_id=u.id)
     ORDER BY u.last_assigned_at ASC, u.id ASC`,
    order.zone_id,
    order.id
  );
  const freeRows = freeAll.filter((r) => isWalletEligible(r, defaultCost, enforced, now));
  const freeReachable = freeRows.find((r) => isCaptainReachable(r, now));
  if (freeReachable) return freeReachable;
  if (freeRows.length) return freeRows[0];

  const busyAll = await db.all(
    `SELECT u.id, u.balance_points, u.cost_override, u.exempt_from, u.exempt_until, u.last_loc_at,
       COALESCE((SELECT SUM(o2.cost_points) FROM orders o2 WHERE o2.captain_id=u.id AND o2.status IN ('accepted','picked_up','arrived') AND o2.cost_points > 0), 0) reserved_cost
     FROM users u
     WHERE u.role='captain' AND u.status='active' AND u.online=1 AND u.zone_id=?
       AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.offered_captain_id=u.id AND o.status='offered')
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id=? AND f.captain_id=u.id)
     ORDER BY u.last_assigned_at ASC, u.id ASC`,
    order.zone_id,
    order.id
  );
  const busyRows = busyAll.filter((r) => isWalletEligible(r, defaultCost, enforced, now));
  const busyReachable = busyRows.find((r) => isCaptainReachable(r, now));
  return busyReachable ?? busyRows[0] ?? null;
}

export async function dispatchOrder(orderId) {
  const preNow = Date.now();
  const preOrder = await db.get(
    "SELECT * FROM orders WHERE id=? AND status='searching' AND (delay_until IS NULL OR delay_until <= ?)",
    orderId,
    preNow
  );
  if (!preOrder) return false;
  const preCap = await pickCaptain(preOrder);
  if (!preCap) return false;

  let offered = null;
  await tx(async () => {
    const now = Date.now();
    const o = await db.get("SELECT * FROM orders WHERE id=? AND status='searching' AND (delay_until IS NULL OR delay_until <= ?)", orderId, now);
    if (!o) return;
    const c = await pickCaptain(o);
    if (!c) return;
    const exp = now + config.offerTimeoutMs;
    const upd = await db.run(
      "UPDATE orders SET status='offered', offered_captain_id=?, offer_expires_at=? WHERE id=? AND status='searching'",
      c.id, exp, o.id
    );
    if (!upd.changes) return;
    await db.run("INSERT INTO offers(order_id,captain_id,outcome,at) VALUES(?,?, 'pending', ?)", o.id, c.id, now);
    await addEvent(o.id, 'offered', c.id, { expires_at: exp });
    offered = { captain: c.id };
  });
  if (offered) {
    const o = await db.get('SELECT * FROM orders WHERE id=?', orderId);
    sendTo(offered.captain, { type: 'offer', order: await viewOrder(o, 'captain'), server_now: Date.now() });
    await notifyOrder(orderId);
  }
  return !!offered;
}

/** Offer → back to the pool (rejected / timed out). Silently redispatches to next available captain. */
export async function releaseOffer(orderId, outcome) {
  let prevCaptainId = null;
  let merchantId = null;
  let released = false;
  await tx(async () => {
    const o = await db.get("SELECT * FROM orders WHERE id=? AND status='offered'", orderId);
    if (!o) return;
    prevCaptainId = o.offered_captain_id;
    merchantId = o.merchant_id;
    await db.run("UPDATE offers SET outcome=? WHERE order_id=? AND captain_id=? AND outcome='pending'", outcome, o.id, o.offered_captain_id);
    const upd = await db.run("UPDATE orders SET status='searching', offered_captain_id=NULL, offer_expires_at=NULL WHERE id=? AND status='offered'", o.id);
    if (!upd.changes) return;
    await addEvent(o.id, outcome, o.offered_captain_id);
    released = true;
  });
  if (!released) return false;
  if (prevCaptainId) sendTo(prevCaptainId, { type: 'offer_end', order_id: orderId, reason: outcome });
  const reoffered = await dispatchOrder(orderId);
  if (reoffered) {
    if (merchantId) {
      sendTo(merchantId, {
        type: 'order_update',
        order_id: orderId,
        status: 'offered',
        status_text: 'جاري البحث عن كابتن آخر...',
        message: 'جاري البحث عن كابتن بديل...',
      });
    }
  } else {
    await notifyOrder(orderId);
  }
  return true;
}

export async function closeOrder(
  orderId,
  status,
  { actor, reason, liability = 0, liabilityReason = null, expectedStatuses = null, expectedCaptainId = null } = {}
) {
  let cancelledOfferedId = null;
  let deductionRes = null;
  let orderZoneId = null;
  let closed = false;
  await tx(async () => {
    const o = await db.get('SELECT * FROM orders WHERE id=?', orderId);
    if (!o || CLOSED.includes(o.status)) return;
    if (expectedStatuses?.length && !expectedStatuses.includes(o.status)) return;
    if (expectedCaptainId != null && o.captain_id !== expectedCaptainId) return;
    orderZoneId = o.zone_id;
    const now = Date.now();
    const statusClause = expectedStatuses?.length
      ? `AND status IN (${expectedStatuses.map(() => '?').join(',')})`
      : "AND status NOT IN ('delivered','cancelled','failed','expired')";
    const capClause = expectedCaptainId != null ? ' AND captain_id=?' : '';
    const upd = await db.run(
      `UPDATE orders SET status=?, closed_at=?, day=?, close_reason=?, commission=?, liability=?, liability_reason=?, offered_captain_id=NULL, offer_expires_at=NULL WHERE id=? ${statusClause}${capClause}`,
      status,
      now,
      dayOf(now),
      reason ?? null,
      0,
      liability,
      liabilityReason,
      orderId,
      ...(expectedStatuses?.length ? expectedStatuses : []),
      ...(expectedCaptainId != null ? [expectedCaptainId] : [])
    );
    if (!upd.changes) return;
    if (o.status === 'offered') {
      await db.run("UPDATE offers SET outcome='cancelled' WHERE order_id=? AND outcome='pending'", orderId);
      cancelledOfferedId = o.offered_captain_id;
    }
    if (status === 'delivered' && o.captain_id && Number(o.cost_points) > 0) {
      deductionRes = await applyPointsEntry({
        captainId: o.captain_id,
        kind: 'deduction',
        amount: -Number(o.cost_points),
        orderId: o.id,
        actorId: actor ?? o.captain_id,
        note: `خصم توصيل طلب #${String(o.id).padStart(4, '0')}`,
      });
    }
    await addEvent(orderId, status, actor, { reason });
    closed = true;
  });
  if (!closed) return false;
  if (cancelledOfferedId) sendTo(cancelledOfferedId, { type: 'offer_end', order_id: orderId, reason: 'cancelled' });
  if (deductionRes && !deductionRes.duplicate) {
    sendTo(deductionRes.entry.captain_id, { type: 'balance', balance_points: deductionRes.balance_points, entry: deductionRes.entry });
    sendToAdmins({ type: 'balance', captain_id: deductionRes.entry.captain_id, balance_points: deductionRes.balance_points }, orderZoneId);
  }
  await notifyOrder(orderId);
  return true;
}

const defaultAlertedTimeouts = new Set();

/** Single periodic dispatcher sweep: expire timed-out offers, dispatch searching orders only when a captain exists, and alert once on shortage timeout. */
export async function runDispatcherTick(alertedTimeouts = defaultAlertedTimeouts, now = Date.now()) {
  for (const o of await db.all("SELECT id FROM orders WHERE status='offered' AND offer_expires_at<?", now)) {
    await releaseOffer(o.id, 'timeout');
  }
  const waiting = await db.all("SELECT id, status, created_at, delay_until FROM orders WHERE status IN ('searching','offered')");
  const waitingIds = new Set(waiting.map((o) => o.id));
  for (const id of alertedTimeouts) {
    if (!waitingIds.has(id)) alertedTimeouts.delete(id);
  }
  for (const o of waiting) {
    if (o.delay_until && o.delay_until > now) continue;
    const effectiveStart = o.delay_until && o.delay_until > o.created_at ? o.delay_until : o.created_at;
    const elapsed = now - effectiveStart;
    let dispatched = false;
    if (o.status === 'searching') {
      if (elapsed > config.searchMaxMs) {
        await closeOrder(o.id, 'expired', { reason: 'no_captain_available', expectedStatuses: ['searching'] });
        alertedTimeouts.delete(o.id);
        continue;
      }
      dispatched = await dispatchOrder(o.id);
    }
    if (elapsed >= config.shortageTimeoutMs && !alertedTimeouts.has(o.id)) {
      alertedTimeouts.add(o.id);
      if (!dispatched) await notifyOrder(o.id);
    }
  }
}

/**
 * Sweep idle captains stuck online=1 with no WS and no GPS/heartbeat signal for > config.captainSweepStaleMs (30m).
 * Disabled by default when `config.captainSweepEnabled` is false (enable via CAPTAIN_SWEEP_ENABLED=true).
 * Never sweeps captains with an active order or pending offer, nor newly-created captains in their first 30m.
 * Performs zero writes when disabled or no candidates qualify; otherwise executes one conditional UPDATE and broadcasts for changed rows.
 */
export async function sweepStaleCaptains(now = Date.now()) {
  if (!config.captainSweepEnabled) return [];
  const cutoff = now - config.captainSweepStaleMs;
  const candidates = await db.all(
    `SELECT id, zone_id, last_loc_at, created_at
     FROM users
     WHERE role='captain' AND status='active' AND online=1
       AND COALESCE(last_loc_at, created_at) < ?
       AND NOT EXISTS (
         SELECT 1 FROM orders o
         WHERE (o.captain_id = users.id AND o.status IN ('accepted','picked_up','arrived'))
            OR (o.offered_captain_id = users.id AND o.status = 'offered')
       )`,
    cutoff
  );
  const toSweep = candidates.filter((c) => {
    if (isConnected(c.id)) return false;
    const seenAt = captainLastSeen.get(c.id) ?? 0;
    if (seenAt >= cutoff) return false;
    return true;
  });
  if (!toSweep.length) return [];

  const ids = toSweep.map((c) => c.id);
  const placeholders = ids.map(() => '?').join(',');
  const upd = await db.run(
    `UPDATE users SET online=0
     WHERE id IN (${placeholders})
       AND online=1
       AND COALESCE(last_loc_at, created_at) < ?
       AND NOT EXISTS (
         SELECT 1 FROM orders o
         WHERE (o.captain_id = users.id AND o.status IN ('accepted','picked_up','arrived'))
            OR (o.offered_captain_id = users.id AND o.status = 'offered')
       )`,
    ...ids,
    cutoff
  );
  if (!upd.changes) return [];

  const changedRows = upd.changes === toSweep.length
    ? toSweep
    : await db.all(`SELECT id, zone_id FROM users WHERE id IN (${placeholders}) AND online=0`, ...ids);
  for (const c of changedRows) clearCaptainSeen(c.id);
  if (!changedRows.length) return [];

  const shortage = await computeShortage();
  const zoneShortageCache = new Map();
  for (const c of changedRows) {
    let zShort = null;
    if (c.zone_id != null) {
      if (!zoneShortageCache.has(c.zone_id)) {
        zoneShortageCache.set(c.zone_id, await computeShortage(c.zone_id));
      }
      zShort = zoneShortageCache.get(c.zone_id);
    }
    sendToAdmins({ type: 'captain', id: c.id, online: false, shortage, zoneShortage: zShort }, c.zone_id);
  }
  return changedRows;
}

/** Periodic tick: expire offers, (re)dispatch waiting orders, trigger shortage timeout, expire stale searches, and optionally run zombie sweep when enabled. */
export function startDispatcher() {
  let running = false;
  const runTick = async () => {
    if (running || db.client?.closed) return;
    running = true;
    try {
      await runDispatcherTick(defaultAlertedTimeouts);
    } catch (e) {
      if (e?.code === 'CLIENT_CLOSED' || /CLIENT_CLOSED/i.test(e?.message || '') || db.client?.closed) return;
      console.error('dispatcher', e);
    } finally {
      running = false;
    }
  };
  const startupDelayMs = process.env.DISPATCHER_STARTUP_DELAY_MS !== undefined && process.env.DISPATCHER_STARTUP_DELAY_MS !== ''
    ? Math.max(0, Number(process.env.DISPATCHER_STARTUP_DELAY_MS) || 0)
    : 1_000;
  setTimeout(runTick, startupDelayMs).unref?.();
  setInterval(runTick, 5_000);

  if (config.captainSweepEnabled) {
    let sweeping = false;
    const runSweep = async () => {
      if (sweeping) return;
      sweeping = true;
      try {
        await sweepStaleCaptains();
      } catch (e) { console.error('presence sweep', e); }
      finally { sweeping = false; }
    };
    setTimeout(runSweep, 10_000).unref?.();
    setInterval(runSweep, config.captainSweepIntervalMs).unref?.();
  }
}
