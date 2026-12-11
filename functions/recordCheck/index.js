'use strict';
const functions = require('firebase-functions');
const admin = require('firebase-admin');
const crypto = require('crypto');

admin.initializeApp();
const db = admin.firestore();

function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest();
}

async function loadCheckerKey() {
  const snap = await db.doc('config/checker').get();
  if (!snap.exists) return null;
  const data = snap.data() || {};
  return typeof data.key === 'string' && data.key.length > 0 ? data.key : null;
}

function hourId(d) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + '-' + p(d.getUTCHours());
}

function dayId(d) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
}

async function handleCheck(body) {
  const { status, ms, http, key } = body || {};
  if (typeof key !== 'string' || key.length === 0) {
    return { httpStatus: 401, payload: { error: 'missing key' } };
  }
  const stored = await loadCheckerKey();
  if (!stored) {
    return { httpStatus: 500, payload: { error: 'checker not configured' } };
  }
  if (!crypto.timingSafeEqual(sha256(key), sha256(stored))) {
    return { httpStatus: 401, payload: { error: 'bad key' } };
  }
  if (status !== 'up' && status !== 'down') {
    return { httpStatus: 400, payload: { error: 'bad status' } };
  }
  const msNum = Number(ms);
  if (!Number.isFinite(msNum) || msNum < 0) {
    return { httpStatus: 400, payload: { error: 'bad ms' } };
  }
  const httpNum = Number.isInteger(http) ? http : 0;
  const msRounded = Math.round(msNum);
  const now = admin.firestore.Timestamp.now();
  const nowDate = now.toDate();
  await db.collection('checks').add({
    ts: now,
    status: status,
    ms: msRounded,
    http: httpNum,
  });
  let incidentId = null;
  let opened = false;
  let closed = false;
  await db.runTransaction(async (tx) => {
    const metaRef = db.doc('meta/current');
    const metaSnap = await tx.get(metaRef);
    const prev = metaSnap.exists ? metaSnap.data() : null;
    const prevStatus = prev && typeof prev.status === 'string' ? prev.status : 'unknown';
    const prevIncidentId = prev && typeof prev.incidentId === 'string' ? prev.incidentId : null;
    const openIncident = () => {
      const incRef = db.collection('incidents').doc();
      tx.set(incRef, {
        start: now,
        end: null,
        duration_minutes: null,
        cause: httpNum ? 'HTTP ' + httpNum : 'no response',
        resolved: false,
      });
      return incRef.id;
    };
    if (status === 'down' && prevStatus !== 'down') {
      incidentId = openIncident();
      opened = true;
    } else if (status === 'down' && prevStatus === 'down') {
      incidentId = prevIncidentId;
      if (!incidentId) {
        incidentId = openIncident();
        opened = true;
      }
    } else if (status === 'up' && prevStatus === 'down' && prevIncidentId) {
      const incRef = db.collection('incidents').doc(prevIncidentId);
      const incSnap = await tx.get(incRef);
      if (incSnap.exists) {
        const start = incSnap.data().start;
        const startMs = start && typeof start.toMillis === 'function'
          ? start.toMillis()
          : now.toMillis();
        const minutes = Math.round(((now.toMillis() - startMs) / 60000) * 10) / 10;
        tx.update(incRef, { end: now, duration_minutes: minutes, resolved: true });
        closed = true;
      }
      incidentId = null;
    } else {
      incidentId = null;
    }
    tx.set(metaRef, {
      status: status,
      ms: msRounded,
      http: httpNum,
      checkedAt: now,
      incidentId: incidentId,
    }, { merge: true });
  });
  const upInc = admin.firestore.FieldValue.increment(status === 'up' ? 1 : 0);
  const downInc = admin.firestore.FieldValue.increment(status === 'down' ? 1 : 0);
  const one = admin.firestore.FieldValue.increment(1);
  const msAdd = admin.firestore.FieldValue.increment(msRounded);
  const batch = db.batch();
  batch.set(db.doc('stats/hourly-' + hourId(nowDate)),
    { up: upInc, down: downInc, checks: one, totalMs: msAdd }, { merge: true });
  batch.set(db.doc('stats/daily-' + dayId(nowDate)),
    { up: upInc, down: downInc, checks: one, totalMs: msAdd }, { merge: true });
  await batch.commit();

  // --- 5. Refresh the precomputed summary (best-effort) -----------------
  // The status page reads ONE doc (meta/summary) instead of 114 bucket
  // docs every minute. If this fails (e.g. quota), the check above has
  // already been recorded, so never let a summary failure fail the run.
  try {
    await updateSummary(nowDate);
  } catch (e) {
    console.error('summary update failed (check already recorded):', e && e.message ? e.message : e);
  }

  return {
    httpStatus: 200,
    payload: { ok: true, status: status, incident: incidentId, opened: opened, closed: closed },
  };
}

/** Sum up/down/checks/totalMs over bucket docs ({up, down, checks, totalMs}). */
function sumBuckets(list) {
  var up = 0, down = 0, checks = 0, ms = 0;
  for (var i = 0; i < list.length; i++) {
    var b = list[i] || {};
    up += b.up || 0;
    down += b.down || 0;
    checks += b.checks || 0;
    ms += b.totalMs || 0;
  }
  return { up: up, down: down, checks: checks, totalMs: ms };
}

/**
 * Recompute the page's stats from the hourly/daily buckets and store them
 * in ONE doc, meta/summary, so the page reads 1 doc instead of 114
 * (24 hourly + 90 daily) every minute. Reads here cost ~114 per checker
 * run (~12–24 runs/day = well under the free 50k/day read quota).
 * The page renders renderUptime(hourly, daily) + renderBars(dayIds, daily)
 * from summary.hourly / summary.daily, same shapes as the bucket reads.
 */
async function updateSummary(nowDate, dbOverride) {
  var fdb = dbOverride || db;
  var hIds = [];
  var d = new Date(nowDate.getTime());
  d.setUTCMinutes(0, 0, 0);
  for (var i = 0; i < 24; i++) {
    hIds.push(hourId(d));
    d.setUTCHours(d.getUTCHours() - 1);
  }
  var dayIdsList = [];
  var dd = new Date(nowDate.getTime());
  dd.setUTCHours(0, 0, 0, 0);
  for (var j = 0; j < 90; j++) {
    dayIdsList.push(dayId(dd));
    dd.setUTCDate(dd.getUTCDate() - 1);
  }
  var hSnaps = await Promise.all(hIds.map(function (id) { return fdb.doc('stats/hourly-' + id).get(); }));
  var dSnaps = await Promise.all(dayIdsList.map(function (id) { return fdb.doc('stats/daily-' + id).get(); }));
  var hourly = hSnaps.filter(function (s) { return s.exists; }).map(function (s) { return s.data(); });
  var daily = dayIdsList.map(function (id, idx) {
    var s = dSnaps[idx];
    if (!s.exists) return null;
    var data = s.data() || {};
    return { _id: id, up: data.up || 0, down: data.down || 0, checks: data.checks || 0, totalMs: data.totalMs || 0 };
  }).filter(Boolean);
  await fdb.doc('meta/summary').set({
    hourly: hourly,
    daily: daily,
    computedAt: admin.firestore.Timestamp.now(),
  }, { merge: true });
  return { hourly: hourly.length, daily: daily.length };
}

exports.recordCheck = functions.https.onRequest(async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'POST only' });
  }
  try {
    const result = await handleCheck(req.body || {});
    return res.status(result.httpStatus).json(result.payload);
  } catch (err) {
    functions.logger.error('recordCheck failed', err);
    return res.status(500).json({ error: 'internal' });
  }
});

module.exports.handleCheck = handleCheck;
module.exports.updateSummary = updateSummary;
module.exports.sumBuckets = sumBuckets;
module.exports.hourId = hourId;
module.exports.dayId = dayId;
