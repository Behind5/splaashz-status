'use strict';
/*
 * Server Load updater for the Splaashz status page.
 *
 * Reads hourly traffic analytics for splaashz.com from Cloudflare
 * and converts it into a server-load percentage series for the
 * status page graph. Only the percentage series is written to
 * Firestore (meta/load, public-read); raw analytics numbers are
 * never stored publicly and never logged.
 *
 * Requires env CF_API_TOKEN (Cloudflare API token with
 * Zone Analytics Read + Zone Read, scoped to splaashz.com).
 * Optional env CF_ZONE_ID to skip the zone lookup.
 * Always exits 0 — a load failure must never fail the uptime check.
 */
const admin = require('firebase-admin');

const ZONE_NAME = 'splaashz.com';
const BASELINE = 12; // idle baseline, load never reads zero
const SPAN = 78; // traffic-driven portion of the scale
const CAP_FLOOR = 20; // keep the graph calm when traffic is tiny

async function cfFetch(token, url, options) {
  const res = await fetch(url, Object.assign({}, options, {
    headers: Object.assign({
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    }, (options && options.headers) || {}),
  }));
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || (body.errors && body.errors.length)) {
    const msg = body && body.errors && body.errors[0] && body.errors[0].message;
    throw new Error('cloudflare api error' + (msg ? ': ' + String(msg).slice(0, 100) : ' http ' + res.status));
  }
  return body;
}

async function lookupZoneId(token) {
  const body = await cfFetch(token,
    'https://api.cloudflare.com/client/v4/zones?name=' + encodeURIComponent(ZONE_NAME));
  const zone = body.result && body.result[0];
  if (!zone || !zone.id) throw new Error('zone not found');
  return zone.id;
}

async function hourlyUniques(token, zoneId, since, until) {
  const query = 'query($zone:String!,$since:Time!,$until:Time!){' +
    'viewer{zones(filter:{zoneTag:$zone}){' +
    'httpRequests1hGroups(limit:200,filter:{datetime_geq:$since,datetime_lt:$until},orderBy:[datetime_ASC])' +
    '{dimensions{datetime} uniq{uniques}}}}}';
  const body = await cfFetch(token, 'https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    body: JSON.stringify({
      query,
      variables: { zone: zoneId, since: since.toISOString(), until: until.toISOString() },
    }),
  });
  const zones = body.data && body.data.viewer && body.data.viewer.zones;
  const groups = zones && zones[0] && zones[0].httpRequests1hGroups;
  if (!Array.isArray(groups)) throw new Error('no analytics groups');
  return groups.map((g) => ({
    t: Date.parse(g.dimensions.datetime),
    uniques: (g.uniq && g.uniq.uniques) || 0,
  })).filter((r) => Number.isFinite(r.t));
}

async function main() {
  const token = process.env.CF_API_TOKEN;
  if (!token) {
    console.log('CF_API_TOKEN not set, skipping load update');
    return;
  }
  const zoneId = process.env.CF_ZONE_ID || (await lookupZoneId(token));

  // Last complete hour boundary (UTC). The current partial hour is
  // excluded so the graph never dips just because the hour is young.
  const until = new Date();
  until.setUTCMinutes(0, 0, 0);

  // Widest window first (for a stable cap); free-plan analytics
  // retention may reject long windows, so fall back to shorter ones.
  let rows = null;
  for (const days of [8, 3, 2]) {
    try {
      rows = await hourlyUniques(token, zoneId, new Date(until.getTime() - days * 864e5), until);
      if (rows.length) break;
      rows = null;
    } catch (e) {
      rows = null;
    }
  }
  if (!rows) {
    console.log('load update skipped: no analytics rows');
    return;
  }

  const byHour = new Map(rows.map((r) => [r.t, r.uniques]));
  const peak = Math.max.apply(null, rows.map((r) => r.uniques).concat([0]));
  const cap = Math.max(CAP_FLOOR, peak * 1.25);

  const points = [];
  for (let i = 23; i >= 0; i--) {
    const t = until.getTime() - (i + 1) * 3600e3;
    const uniques = byHour.get(t) || 0;
    const pct = Math.round(BASELINE + SPAN * Math.min(1, uniques / cap));
    points.push({ t, pct });
  }

  admin.initializeApp();
  const db = admin.firestore();
  await db.doc('meta/load').set({
    points,
    current: points[points.length - 1].pct,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  console.log('load updated current=' + points[points.length - 1].pct + '% points=' + points.length);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.log('load update skipped: ' + String((err && err.message) || 'error').slice(0, 140));
    process.exit(0);
  });
