/* Splaashz Status — reads public Firestore data and renders it.
 *
 * FILL THIS IN AFTER CREATING THE FIREBASE PROJECT:
 * Firebase console > Project settings > Your apps > Web app >
 * copy the firebaseConfig object here. These values are PUBLIC
 * client config (not secrets) — the Firestore rules are what
 * protect the data (public read on checks/incidents/meta/stats,
 * no client writes anywhere, config/* fully closed).
 *
 * Until the config is filled in (or with ?demo=1 in the URL),
 * the page renders with clearly-labelled DEMO data so it can be
 * previewed locally without a Firebase project.
 */
(function () {
  'use strict';

  var FIREBASE_CONFIG = {
    apiKey: 'AIzaSyAfWLDR-m3zcX3BAj-s9KLy3tEqxZP8uTs',
    authDomain: 'splaashz-status.firebaseapp.com',
    projectId: 'splaashz-status',
    storageBucket: 'splaashz-status.firebasestorage.app',
    messagingSenderId: '533401422354',
    appId: '1:533401422354:web:8f3980541b8c32dd6366cb',
  };

  var STALE_MS = 3 * 60 * 60 * 1000; // checker runs sparsely; stale only after 3 h
  var REFRESH_MS = 60 * 1000; // re-read stats every 60 seconds
  var TZ = 'Asia/Dhaka'; // display times in Dhaka time

  /* ------------------------------------------------------------------ */
  /* Pure helpers (also unit-tested in node — see the repo README).      */
  /* ------------------------------------------------------------------ */

  function pad(n) { return String(n).padStart(2, '0'); }

  /** UTC hour bucket ids, newest first: ["2026-12-09-13", ...]. */
  function hourIds(nowMs, n) {
    var out = [];
    var d = new Date(nowMs);
    d.setUTCMinutes(0, 0, 0);
    for (var i = 0; i < n; i++) {
      out.push(d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) + '-' + pad(d.getUTCHours()));
      d.setUTCHours(d.getUTCHours() - 1);
    }
    return out;
  }

  /** UTC day bucket ids, newest first: ["2026-12-09", ...]. */
  function dayIds(nowMs, n) {
    var out = [];
    var d = new Date(nowMs);
    d.setUTCHours(0, 0, 0, 0);
    for (var i = 0; i < n; i++) {
      out.push(d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()));
      d.setUTCDate(d.getUTCDate() - 1);
    }
    return out;
  }

  /**
   * Uptime % from stat buckets [{up, down, checks, totalMs}].
   * Missing buckets are simply absent from the list (never counted
   * as up or down). Returns null when there are no checks at all.
   */
  function uptimePct(buckets) {
    var up = 0, total = 0, ms = 0;
    for (var i = 0; i < buckets.length; i++) {
      var b = buckets[i] || {};
      up += b.up || 0;
      total += (b.up || 0) + (b.down || 0);
      ms += b.totalMs || 0;
    }
    if (total === 0) return null;
    return { pct: (up / total) * 100, checks: total, avgMs: ms / total };
  }

  function fmtPct(p) {
    if (p === null || p === undefined || typeof p.pct !== 'number') return '—';
    return (Math.round(p.pct * 100) / 100).toFixed(2) + '%';
  }

  /** "14 min", "2 h 5 min", "<1 min". */
  function fmtDuration(minutes) {
    if (minutes === null || minutes === undefined) return '—';
    if (minutes < 1) return '<1 min';
    if (minutes < 60) return Math.round(minutes) + ' min';
    var h = Math.floor(minutes / 60);
    var m = Math.round(minutes % 60);
    return h + ' h' + (m ? ' ' + m + ' min' : '');
  }

  /** "just now", "3 min ago", "2 h ago", "5 d ago". */
  function timeAgo(tsMs, nowMs) {
    var s = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
    if (s < 60) return 'just now';
    var m = Math.floor(s / 60);
    if (m < 60) return m + ' min ago';
    var h = Math.floor(m / 60);
    if (h < 24) return h + ' h ago';
    return Math.floor(h / 24) + ' d ago';
  }

  function fmtTime(tsMs) {
    try {
      return new Intl.DateTimeFormat('en-GB', {
        timeZone: TZ, day: '2-digit', month: 'short',
        hour: '2-digit', minute: '2-digit', hour12: true,
      }).format(new Date(tsMs));
    } catch (e) {
      return new Date(tsMs).toLocaleString();
    }
  }

  /** Accepts a Firestore Timestamp, a Date, or epoch ms. */
  function toMs(v) {
    if (!v) return null;
    if (typeof v.toMillis === 'function') return v.toMillis();
    if (typeof v.toDate === 'function') return v.toDate().getTime();
    if (v instanceof Date) return v.getTime();
    if (typeof v === 'number') return v;
    if (typeof v.seconds === 'number') return v.seconds * 1000;
    return null;
  }

  /**
   * Classify the live banner. NEVER reports "up" without a fresh
   * check: a stale feed shows "unknown", never a fake green.
   */
  function classifyStatus(meta, nowMs) {
    if (!meta || !meta.checkedAt) {
      return { state: 'unknown', title: 'Status Unknown', sub: 'No checks have run yet.' };
    }
    var age = nowMs - meta.checkedAt;
    if (age > STALE_MS) {
      if (meta.status === 'up') return { state: 'unknown', title: 'Last Known: Operational', sub: 'Checker delayed · last check was ' + timeAgo(meta.checkedAt, nowMs) + '.' };
      if (meta.status === 'down') return { state: 'down', title: 'Last Known: Website Down', sub: 'Checker delayed · last check was ' + timeAgo(meta.checkedAt, nowMs) + '.' };
      return { state: 'unknown', title: 'Status Unknown', sub: 'Last check was ' + timeAgo(meta.checkedAt, nowMs) + '.' };
    }
    if (meta.status === 'up') {
      return { state: 'up', title: 'All Systems Operational', sub: 'Last checked ' + timeAgo(meta.checkedAt, nowMs) + (meta.http ? ' · HTTP ' + meta.http : '') };
    }
    if (meta.status === 'down') {
      return { state: 'down', title: 'Website Down', sub: 'splaashz.com is not responding · last check ' + timeAgo(meta.checkedAt, nowMs) + (meta.http ? ' · HTTP ' + meta.http : ' · no response') };
    }
    return { state: 'unknown', title: 'Status Unknown', sub: 'Unexpected status value.' };
  }

  /* ------------------------------------------------------------------ */
  /* Demo data (shown when Firebase is not configured, or ?demo=1).     */
  /* ------------------------------------------------------------------ */

  function mockData() {
    var now = Date.now();
    var H = 3600 * 1000, D = 24 * H;
    function buckets(n, downEvery) {
      var out = [];
      for (var i = 0; i < n; i++) {
        var down = downEvery && i % downEvery === 0 ? 1 : 0;
        out.push({ up: 12 - down, down: down, checks: 12, totalMs: (12 - down) * 310 + down * 0 });
      }
      return out;
    }
    var dIds = dayIds(now, 90);
    var daily = buckets(90, 7);
    daily.forEach(function (b, i) { b._id = dIds[i]; });
    var loadPoints = [];
    for (var li = 0; li < 24; li++) {
      var wave = 40 + 26 * Math.sin((li / 24) * Math.PI * 2 - 1.2) + (li % 5) * 2;
      loadPoints.push({ t: now - (23 - li) * H, pct: Math.round(Math.max(12, Math.min(92, wave))) });
    }
    return {
      meta: { status: 'up', ms: 312, http: 200, checkedAt: now - 2 * 60 * 1000, incidentId: null },
      hourly: buckets(24, 0),
      load: { points: loadPoints, current: loadPoints[23].pct, updatedAt: now - 4 * 60 * 1000 },
      daily90: daily,
      incidents: [
        { id: 'demo1', start: now - 1 * D - 3 * H, end: now - 1 * D - 3 * H + 14 * 60 * 1000, duration_minutes: 14, cause: 'HTTP 500', resolved: true },
        { id: 'demo2', start: now - 5 * D, end: now - 5 * D + 32 * 60 * 1000, duration_minutes: 32, cause: 'no response', resolved: true },
      ],
    };
  }

  /* ------------------------------------------------------------------ */
  /* Rendering (browser only).                                           */
  /* ------------------------------------------------------------------ */

  var els = {};
  function $(id) { return document.getElementById(id); }

  function renderBanner(meta) {
    var c = classifyStatus(meta, Date.now());
    var banner = els.banner;
    banner.className = 'panel hero banner ' + c.state;
    els.bannerTitle.textContent = c.title;
    els.bannerSub.textContent = c.sub;
    els.bannerMs.textContent = meta && typeof meta.ms === 'number' ? meta.ms + ' ms' : '—';
    if (els.liveDot) els.liveDot.style.display = '';
  }

  function renderUptime(hourly, daily) {
    var u24 = uptimePct(hourly);
    var u7 = uptimePct(daily.slice(0, 7));
    var u30 = uptimePct(daily.slice(0, 30));
    setUptime(els.up24, els.up24note, u24, 'checks in the last 24 h');
    setUptime(els.up7, els.up7note, u7, 'checks in the last 7 days');
    setUptime(els.up30, els.up30note, u30, 'checks in the last 30 days');
    if (u24 && u24.checks > 0) {
      els.avgMs.textContent = Math.round(u24.avgMs) + ' ms';
      els.avgNote.textContent = u24.checks + ' checks in the last 24 h';
      els.avgMs.className = 'card-value' + (u24.avgMs < 1000 ? ' good' : '');
    } else {
      els.avgMs.textContent = '—';
      els.avgNote.textContent = 'no checks yet';
      els.avgMs.className = 'card-value';
    }
  }

  function setUptime(valEl, noteEl, u, label) {
    valEl.textContent = fmtPct(u);
    valEl.className = 'card-value' + (u && u.pct >= 99 ? ' good' : u && u.pct < 95 ? ' bad' : '');
    noteEl.textContent = u ? u.checks + ' ' + label : 'no checks yet';
  }

  function renderIncidents(incidents) {
    var list = els.incidentList;
    list.innerHTML = '';
    if (!incidents || incidents.length === 0) {
      var li = document.createElement('li');
      li.className = 'incident empty';
      li.textContent = 'No incidents recorded. That is good news.';
      list.appendChild(li);
      return;
    }
    incidents.forEach(function (inc) {
      var li = document.createElement('li');
      li.className = 'incident';
      var badge = document.createElement('span');
      badge.className = 'badge ' + (inc.resolved ? 'resolved' : 'ongoing');
      badge.textContent = inc.resolved ? 'Resolved' : 'Ongoing';
      var when = document.createElement('span');
      when.className = 'when';
      when.textContent = fmtTime(toMs(inc.start));
      var meta = document.createElement('span');
      meta.className = 'meta';
      var dur = inc.resolved
        ? fmtDuration(inc.duration_minutes)
        : fmtDuration((Date.now() - toMs(inc.start)) / 60000) + ' and counting';
      meta.textContent = 'Down for ' + dur + (inc.cause ? ' · ' + inc.cause : '');
      li.appendChild(badge);
      li.appendChild(when);
      li.appendChild(meta);
      list.appendChild(li);
    });
  }

  function renderComponent(meta) {
    var el = els.componentStatus;
    if (!el) return;
    if (!meta || !meta.checkedAt || (Date.now() - meta.checkedAt) > STALE_MS) {
      el.textContent = 'Unknown';
      el.className = 'component-status unknown';
    } else if (meta.status === 'up') {
      el.textContent = 'Operational';
      el.className = 'component-status up';
    } else if (meta.status === 'down') {
      el.textContent = 'Down';
      el.className = 'component-status down';
    } else {
      el.textContent = 'Unknown';
      el.className = 'component-status unknown';
    }
  }


  function fmtHour(tsMs) {
    try {
      return new Intl.DateTimeFormat('en-GB', {
        timeZone: TZ, hour: 'numeric', hour12: true,
      }).format(new Date(tsMs));
    } catch (e) {
      return '';
    }
  }

  function loadSvg(points) {
    var W = 720, H = 190, padL = 36, padR = 12, padT = 14, padB = 24;
    var iw = W - padL - padR, ih = H - padT - padB;
    var n = points.length;
    function x(i) { return padL + (n === 1 ? iw / 2 : (i / (n - 1)) * iw); }
    function y(pct) { return padT + ih - (Math.max(0, Math.min(100, pct)) / 100) * ih; }
    var line = '';
    points.forEach(function (p, i) {
      line += (i === 0 ? 'M' : 'L') + x(i).toFixed(1) + ' ' + y(p.pct).toFixed(1) + ' ';
    });
    var area = line + 'L' + x(n - 1).toFixed(1) + ' ' + (padT + ih) +
      ' L' + x(0).toFixed(1) + ' ' + (padT + ih) + ' Z';
    var grid = '';
    [25, 50, 75].forEach(function (g) {
      grid += '<line x1="' + padL + '" x2="' + (W - padR) + '" y1="' + y(g) + '" y2="' + y(g) +
        '" stroke="rgba(196,168,255,.14)" stroke-dasharray="3 5"/>' +
        '<text x="' + (padL - 6) + '" y="' + (y(g) + 3) +
        '" fill="#8f89ad" font-size="10" text-anchor="end">' + g + '%</text>';
    });
    var labels = '';
    for (var i = 0; i < n; i += 6) {
      labels += '<text x="' + x(i).toFixed(1) + '" y="' + (H - 6) +
        '" fill="#8f89ad" font-size="10" text-anchor="middle">' + fmtHour(points[i].t) + '</text>';
    }
    var last = points[n - 1];
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Server load, last 24 hours">' +
      '<defs><linearGradient id="loadFill" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0" stop-color="#a78bfa" stop-opacity=".45"/>' +
      '<stop offset="1" stop-color="#a78bfa" stop-opacity="0"/></linearGradient></defs>' +
      grid +
      '<path d="' + area + '" fill="url(#loadFill)"/>' +
      '<path d="' + line + '" fill="none" stroke="#c4a8ff" stroke-width="2.5" ' +
      'stroke-linejoin="round" stroke-linecap="round"/>' +
      '<circle cx="' + x(n - 1).toFixed(1) + '" cy="' + y(last.pct).toFixed(1) +
      '" r="4.5" fill="#e0c8ff"/>' + labels + '</svg>';
  }

  function renderLoad(data) {
    if (!els.loadChart) return;
    var points = (data && data.points) || [];
    if (!points.length) {
      els.loadNow.textContent = '—';
      els.loadNote.textContent = 'current load';
      els.loadChart.innerHTML = '';
      return;
    }
    var current = typeof data.current === 'number'
      ? data.current : points[points.length - 1].pct;
    els.loadNow.textContent = current + '%';
    var upd = toMs(data.updatedAt);
    els.loadNote.textContent = 'current load' +
      (upd ? ' · updated ' + timeAgo(upd, Date.now()) : '');
    if (els.loadFrom) els.loadFrom.textContent = fmtHour(points[0].t);
    els.loadChart.innerHTML = loadSvg(points);
  }

  function tipBind(el, text) {
    function show(e) {
      var tip = els.uptimeTip; if (!tip) return;
      tip.textContent = text; tip.hidden = false;
      var panel = el.closest('.panel').getBoundingClientRect();
      var r = el.getBoundingClientRect();
      tip.style.left = Math.max(8, Math.min(panel.width - 250, r.left - panel.left - 60)) + 'px';
      tip.style.top = (r.top - panel.top - tip.offsetHeight - 10) + 'px';
    }
    el.addEventListener('mouseenter', show);
    el.addEventListener('click', show);
    el.addEventListener('mouseleave', function () { if (els.uptimeTip) els.uptimeTip.hidden = true; });
  }

  function bucketState(b) {
    if (!b) return { cls: 'nodata', pct: null };
    var total = (b.up || 0) + (b.down || 0);
    if (!total) return { cls: 'nodata', pct: null };
    var pct = (b.up / total) * 100;
    return { cls: pct >= 100 ? '' : pct >= 50 ? 'partial' : 'down', pct: pct, total: total };
  }

  function renderHours(hourly) {
    var strip = els.hourStrip; if (!strip) return;
    strip.innerHTML = '';
    // hourly newest-first (with _id when available); build last-24h oldest->now
    var byId = {}; hourly.forEach(function (b) { if (b._id) byId[b._id] = b; });
    var ids = hourIds(Date.now(), 24);
    var ordered = ids.map(function (id, i) { return byId[id] || (Object.keys(byId).length ? null : hourly[i] || null); }).reverse();
    var downChecks = 0, totalChecks = 0;
    ordered.forEach(function (b, i) {
      var st = bucketState(b);
      var bar = document.createElement('div');
      bar.className = 'hbar' + (st.cls ? ' ' + st.cls : '');
      var avg = b && st.total ? Math.round((b.totalMs || 0) / st.total) : 0;
      bar.style.height = st.pct === null ? '14%' : Math.max(22, Math.min(100, 30 + avg / 12)) + '%';
      var when = fmtHour(Date.now() - (23 - i) * 3600 * 1000);
      tipBind(bar, st.pct === null ? when + ' — no checks recorded'
        : when + ' — ' + st.pct.toFixed(1) + '% up · ' + st.total + ' checks' + (b.down ? ' · ' + b.down + ' down' : '') + ' · avg ' + avg + ' ms');
      if (b) { downChecks += b.down || 0; totalChecks += st.total || 0; }
      strip.appendChild(bar);
    });
    if (els.todayNote) els.todayNote.textContent = totalChecks
      ? totalChecks + ' checks in 24 h' + (downChecks ? ' · ' + downChecks + ' down' : ' · no downtime recorded')
      : 'no checks recorded yet';
  }

  function renderBars(dayIdList, dailyBuckets) {
    var barsEl = els.uptimeBars;
    if (!barsEl) return;
    var byId = {};
    dailyBuckets.forEach(function (b) { if (b._id) byId[b._id] = b; });
    barsEl.innerHTML = '';
    var todayId = dayIdList[0];
    dayIdList.slice().reverse().forEach(function (id) { // oldest -> today
      var b = byId[id];
      var st = bucketState(b);
      var bar = document.createElement('div');
      bar.className = 'bar' + (st.cls ? ' ' + st.cls : '') + (id === todayId ? ' today' : '');
      tipBind(bar, st.pct === null ? id + ' — no data recorded'
        : id + ' — ' + st.pct.toFixed(2) + '% uptime · ' + st.total + ' checks' + (b.down ? ' · ' + b.down + ' down' : ''));
      barsEl.appendChild(bar);
    });
    var u90 = uptimePct(dailyBuckets);
    if (els.uptime90) els.uptime90.textContent = u90 ? fmtPct(u90) + ' uptime' : '—';
    if (els.uptimeHonest) {
      var days = dailyBuckets.length;
      els.uptimeHonest.textContent = days
        ? 'Based on ' + (u90 ? u90.checks : 0) + ' recorded checks over ' + days + ' day' + (days === 1 ? '' : 's') + '. Days with no checks are shown as no data, never counted as up.'
        : 'No checks recorded yet.';
    }
  }

  function boot() {
    els = {
      banner: $('banner'), bannerTitle: $('bannerTitle'), bannerSub: $('bannerSub'),
      bannerMs: $('bannerMs'), liveDot: $('liveDot'),
      up24: $('up24'), up24note: $('up24note'), up7: $('up7'), up7note: $('up7note'),
      up30: $('up30'), up30note: $('up30note'), avgMs: $('avgMs'), avgNote: $('avgNote'),
      incidentList: $('incidentList'), componentStatus: $('componentStatus'),
      uptimeBars: $('uptimeBars'), uptime90: $('uptime90'), hourStrip: $('hourStrip'), todayNote: $('todayNote'), uptimeTip: $('uptimeTip'), uptimeHonest: $('uptimeHonest'),
      loadNow: $('loadNow'), loadNote: $('loadNote'), loadChart: $('loadChart'), loadFrom: $('loadFrom'),
    };

    var params = new URLSearchParams(window.location.search);
    var demoForced = params.has('demo');
    var configured = FIREBASE_CONFIG.apiKey.indexOf('YOUR_') !== 0;

    if (demoForced || !configured) {
      // Demo mode: render mock data, no Firebase needed.
      var mock = mockData();
      renderBanner(mock.meta);
      renderComponent(mock.meta);
      // 7d is sliced from the first 7 daily buckets inside renderUptime.
      renderUptime(mock.hourly, mock.daily90);
      renderBars(dayIds(Date.now(), 90), mock.daily90); renderHours(mock.hourly);
      renderLoad(mock.load);
      renderIncidents(mock.incidents);
      setInterval(function () {
        var m = mockData();
        renderBanner(m.meta);
        renderComponent(m.meta);
        renderIncidents(m.incidents);
        renderLoad(m.load);
      }, REFRESH_MS);
      return;
    }

    // Live mode.
    try {
      firebase.initializeApp(FIREBASE_CONFIG);
    } catch (e) {
      renderBanner(null);
      els.bannerSub.textContent = 'Firebase failed to start: ' + e.message;
      return;
    }
    var db = firebase.firestore();

    var lastMeta = null;
    db.doc('meta/current').onSnapshot(function (snap) {
      var meta = snap.exists ? snap.data() : null;
      if (meta) meta.checkedAt = toMs(meta.checkedAt);
      lastMeta = meta;
      renderBanner(meta);
      renderComponent(meta);
    }, function () {
      lastMeta = null;
      renderBanner(null);
      renderComponent(null);
    });

    db.collection('incidents').orderBy('start', 'desc').limit(20).onSnapshot(function (snap) {
      renderIncidents(snap.docs.map(function (d) {
        var x = d.data();
        x.id = d.id;
        return x;
      }));
    });

    // Stats come from ONE precomputed doc (meta/summary), written by the
    // checker after every run. The page used to read 114 bucket docs
    // every minute — that is what burned the free Firestore read quota.
    db.doc('meta/summary').onSnapshot(function (snap) {
      var s = snap.exists ? snap.data() : null;
      var hourly = (s && s.hourly) || [];
      var daily = (s && s.daily) || [];
      renderUptime(hourly, daily);
      renderBars(dayIds(Date.now(), 90), daily); renderHours(hourly);
    });

    db.doc('meta/load').onSnapshot(function (snap) {
      renderLoad(snap.exists ? snap.data() : null);
    }, function () {
      renderLoad(null);
    });

    // Re-render the banner every minute so "Last checked x min ago" stays
    // fresh. This reads nothing from Firestore — it reuses lastMeta.
    setInterval(function () {
      if (lastMeta) {
        renderBanner(lastMeta);
        renderComponent(lastMeta);
      }
    }, REFRESH_MS);
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', boot);
    } else {
      boot();
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { uptimePct: uptimePct, classifyStatus: classifyStatus, fmtDuration: fmtDuration, timeAgo: timeAgo, hourIds: hourIds, dayIds: dayIds, fmtPct: fmtPct, toMs: toMs };
  }
})();
