# Splaashz Status

A tiny public status page for **https://splaashz.com only** — is the store
up or down, how fast is it, and when did it last go down.

All on Firebase, free (Spark) plan. No Blaze, no paid services, no
server to babysit.

## How it works

```
GitHub Actions (every 5 min) ──curl──> splaashz.com
        │  measures HTTP code + total time
        ▼  POST { status, ms, http, key }
Cloud Function `recordCheck` (Gen 1 HTTP)
        │  checks the key against Firestore config/checker
        │  writes the check, flips meta/current, opens/closes
        │  incidents, increments the stat buckets
        ▼
Firestore (public read, no client writes)
        │  checks / incidents / meta/current / stats/*
        ▼
Static page on Firebase Hosting (status page)
        reads Firestore directly, refreshes every 60 s
```

## Files

| Path | What it is |
|---|---|
| `web/` | The status page: `index.html`, `styles.css`, `app.js`. Plain files, no build step. |
| `functions/recordCheck/` | The one Gen 1 HTTP function (`index.js` + `package.json`). Paste into the GCP console inline editor. |
| `firestore.rules` | Security rules: public read on checks/incidents/meta/stats; `config/*` fully closed; no client writes anywhere. |
| `firebase.json` | Hosting config (`public: web`). Goes at the repo root. |
| `.github/workflows/check.yml` | The 5-minute checker. Lives at the repo root under `.github/workflows/`. |
| `deploy/CHECKER_KEY.txt` | The one-time checker key. **Delete after storing it in Firestore + GitHub. Never commit it.** |
| `DEPLOY.md` | The exact browser deploy plan, step by step. |

## Data model (Firestore)

| Collection / doc | Fields | Who writes |
|---|---|---|
| `checks/{autoId}` | `ts` (Timestamp), `status` ("up"/"down"), `ms`, `http` | `recordCheck` only |
| `incidents/{autoId}` | `start`, `end` (null while open), `duration_minutes`, `cause` ("HTTP 500" / "no response"), `resolved` | `recordCheck` only |
| `meta/current` | `status`, `ms`, `http`, `checkedAt`, `incidentId` | `recordCheck` only |
| `stats/hourly/YYYY-MM-DD-HH` | `up`, `down`, `checks`, `totalMs` | `recordCheck` only |
| `stats/daily/YYYY-MM-DD` | `up`, `down`, `checks`, `totalMs` | `recordCheck` only |
| `config/checker` | `key` | A human, once, in the console. No public read. |

All timestamps and bucket ids are **UTC**. The page displays times in
**Asia/Dhaka**.

## How uptime % is computed

The page never reads every check (that would burn Firestore reads).
It reads small pre-aggregated buckets that the function increments:

- **24 h**: the last 24 hourly buckets (`stats/hourly/*`).
- **7 d**: the last 7 daily buckets (`stats/daily/*`).
- **30 d**: the last 30 daily buckets.

For each window: `uptime = 100 × up / (up + down)`, where `up`/`down`
are the summed counters. An hour/day with **no checks at all**
(missing bucket — e.g. before the project existed) is left out of
the denominator: missing data is neither "up" nor "down".

- If a window has zero checks, the page shows `—`, never `100%`.
- Percentages are rounded to two decimals (e.g. `99.72%`).
- "Avg response · 24 h" is `totalMs / checks` over the hourly buckets.

## What happens when the checker itself fails

The checker (GitHub Actions) can fail too — GitHub delays, a bad
secret, the function returning an error. The page is designed to
never lie about that:

1. **Stale feed = "Unknown", never "up".** If `meta/current.checkedAt`
   is older than **15 minutes** (three missed 5-minute checks), the
   banner turns amber and says **"Status unknown"** with the time of
   the last check. A green "Operational" is only shown with a fresh
   check behind it.
2. **No data yet = "No data yet".** Before the first check lands, the
   page says so plainly instead of guessing.
3. **A failed function call changes nothing.** If the checker cannot
   reach the function, no Firestore write happens — the page keeps
   showing the last known check and its age, then goes "Unknown"
   after 15 minutes. The last incident stays open (unresolved)
   until a real "up" check closes it.
4. **The page never writes.** It only reads public collections. Even
   if someone opens devtools, they cannot fake an "up" — writes are
   blocked by the rules and only the key-holding function can write.

## Costs (Spark plan, all free)

- Firestore: ~288 check writes/day, ~50 reads per page load.
  Free quota is 20k writes / 50k reads per day — the checker uses
  about 1.5% of it; the page can serve ~1,000 loads/day.
- Cloud Functions Gen 1: 2M invocations/month free; this uses
  ~8,640/month. No outbound non-Google calls, so Spark allows it.
- Firebase Hosting: 10 GB storage + 360 MB/day transfer free;
  the page is ~15 KB.
- GitHub Actions: scheduled runs on a public-or-private repo,
  ~8,640 short runs/month, inside the free allowance.

## Custom domain (later)

`status.splaashz.com` — see `DEPLOY.md` section 8. Not part of v1.
