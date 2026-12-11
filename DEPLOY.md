# Splaashz Status — deploy plan (browser steps)

Build once, deploy by hand in the browser. Nothing here deploys
itself. Work in this order — several steps depend on the one before.

Accounts used: Google account **ruftufx2004@gmail.com** (Firebase),
GitHub org **Behind5** (repo `splaashz-status`). The checker key is in
`deploy/CHECKER_KEY.txt` in the workspace (delete it at step 7).

---

## 0. Before you start

- [ ] You are signed in to the browser as ruftufx2004@gmail.com
      (Firebase console) and as Behind5 (GitHub).
- [ ] The checker key is at hand: open
      `files/splaashz-status/deploy/CHECKER_KEY.txt` and keep the
      32-hex value ready. You will type it twice (step 2 and step 4)
      and then delete the file.

## 1. Create the Firebase project

1. Go to https://console.firebase.google.com/ → **Add project**.
2. Project name: `splaashz-status`. (Project ID will become
   `splaashz-status` — if it is taken, the console will suggest a
   suffix; note the real ID, it goes into `app.js` later.)
3. Google Analytics: **off** (not needed for a status page).
4. Click **Create project**, wait for it to finish, click Continue.

## 2. Create Firestore + rules + checker key

1. In the new project: **Build → Firestore Database → Create database**.
2. Location: **`asia-southeast1` (Singapore)** — closest to Dhaka
   users. This cannot be changed later, so pick it carefully.
3. Security rules: start in **production mode**.
4. Open the **Rules** tab, delete everything, paste the full contents
   of `files/splaashz-status/firestore.rules`, click **Publish**.
   (The console validates the rules on publish — fix any error it
   shows; do not proceed with broken rules.)
5. Open the **Data** tab. Create the checker-key document:
   - Click **+ Start collection**, collection ID: `config`
   - Click **+ Add document**, document ID: `checker`
   - Add one field: `key` (string) = the 32-hex value from
     `deploy/CHECKER_KEY.txt`.
   - Click **Save**.
   - Sanity check: the rules give nobody public read access to
     `config/*`, so this document is invisible to the page and to
     everyone except the Cloud Function (Admin SDK).
6. Also create the meta document shell (so the page has something to
   read before the first check — optional but tidy):
   - Collection `meta`, document `current`, fields:
     `status` (string) = `unknown`, `ms` (number) = `0`,
     `http` (number) = `0`, `checkedAt` (timestamp) = now,
     `incidentId` (string) = leave empty / delete this field.
   - (If you skip this, the page shows "No data yet" until the
     first check — also fine.)

## 3. Create the `recordCheck` function (GCP console)

1. Go to https://console.cloud.google.com/functions — make sure the
   **splaashz-status** project is selected (top bar).
2. Click **Create function**. On the form:
   - Environment: **1st gen** (important — Gen 2 needs Blaze).
   - Function name: `recordCheck`
   - Region: **`asia-southeast1`**
   - Trigger type: **HTTP**
   - Authentication: **Allow unauthenticated invocations** (the
     function validates its own key; without this, GitHub Actions
     cannot call it at all).
   - Runtime: **Node.js 20**
   - Entry point: `recordCheck`
3. Click **Next**. In the inline editor you will see `index.js` and
   `package.json` tabs:
   - Replace the whole `index.js` with the contents of
     `files/splaashz-status/functions/recordCheck/index.js`.
   - Replace the whole `package.json` with the contents of
     `files/splaashz-status/functions/recordCheck/package.json`.
   - (No other files are needed. Do NOT paste any key or secret
   into the code — the function reads the key from Firestore.)
4. Click **Deploy** and wait for the green tick (first deploy takes
   a few minutes).
5. Open the function → **Trigger** tab → copy the **trigger URL**.
   It looks like:
   `https://asia-southeast1-splaashz-status.cloudfunctions.net/recordCheck`
   (the exact host depends on the real project ID).
   Save this URL — it is the `FUNCTION_URL` for step 4.
6. Quick smoke test (optional, proves the key check works):
   - In a terminal: `curl -X POST <TRIGGER_URL> -H 'Content-Type: application/json' -d '{"status":"up","ms":123,"http":200,"key":"wrong"}'`
   - Expected: `{"error":"bad key"}` with HTTP 401. (Do NOT test
     with the real key from a terminal — the real key only ever
     goes into the Firestore doc and the GitHub secret.)

## 4. Create the GitHub repo + secrets

1. GitHub → Behind5 org → **New repository**: name
   `splaashz-status`, **Private**, no README (we upload our own).
2. Upload the repo contents (web UI upload, same ZIP pattern as
   the other Splaashz deploys — or push from the local folder):
   - `web/index.html`, `web/styles.css`, `web/app.js`
   - `firebase.json` (repo root)
   - `.github/workflows/check.yml`
   - `functions/recordCheck/index.js` + `package.json` (kept in
     the repo as the function's source of truth)
   - `firestore.rules`, `README.md`, `DEPLOY.md`
   - **NEVER upload `deploy/CHECKER_KEY.txt`.**
3. **BEFORE the first Hosting deploy, fill in the Firebase config:**
   - Firebase console → Project settings → **Your apps** → create
     a **Web app** (name it `status-page`).
   - Copy the `firebaseConfig` object it shows.
   - In the repo, edit `web/app.js`: replace the placeholder
     `FIREBASE_CONFIG` values with the real ones.
   - Commit. (Until this is done, the page shows labelled demo
     data — by design.)
4. Repo **Settings → Secrets and variables → Actions → New secret**:
   - Name: `CHECKER_KEY`, value: the 32-hex key.
5. Repo **Settings → Secrets and variables → Actions → Variables →
   New variable**:
   - Name: `FUNCTION_URL`, value: the trigger URL from step 3.5.
6. Go to **Actions → "Check splaashz.com" → Run workflow**
   (workflow_dispatch). Wait for the run to finish (~30 s).
   - Green = the checker called the function. (If it is red, open
     the log: the two usual causes are a missing `FUNCTION_URL`
     variable or a wrong `CHECKER_KEY` secret.)

## 5. Connect Firebase Hosting

1. Firebase console → **Build → Hosting → Get started**.
2. Choose **Connect a GitHub repository** (the console's GitHub
   flow) and pick `Behind5/splaashz-status`, branch `main`.
   - If the console offers the CLI instead, use it — either way,
     Hosting serves the `web/` folder per `firebase.json`.
3. The first deploy runs automatically. When it finishes, open the
   Hosting URL (something like
   `https://splaashz-status.web.app`).
4. The page must show the **live** status (not the demo note). If
   it still shows "Demo data", the `FIREBASE_CONFIG` in `app.js`
   was not filled in — fix step 4.3 and push again.

## 6. Verify end to end

1. **A check landed:** Firestore console → Data → `checks` — a
   document from the last few minutes with `status: "up"`,
   `ms`, `http: 200`. And `meta/current` shows `status: "up"` with
   a fresh `checkedAt`.
2. **Uptime math works:** `stats/hourly/` has a bucket for the
   current UTC hour; `stats/daily/` has today's bucket.
3. **The page shows live data:** open the Hosting URL — banner
   green "Operational", response time shown, uptime cards filled
   (24 h may show a small sample at first — that is correct, it
   only counts checks that actually ran).
4. **The incident path works (optional test, safe):** temporarily
   stop the checker? No — do NOT fake an outage. Instead, confirm
   the function rejects bad input: the step 3.6 smoke test already
   proved the key check. A real incident will be recorded the
   first time splaashz.com actually goes down; that is the honest
   test.
5. **Wait one hour**, then re-open the page: 24 h uptime should
   show ~12 checks' worth of data and the "last checked" time
   should stay fresh (never older than ~6 minutes).

## 7. Cleanup

1. **Delete `deploy/CHECKER_KEY.txt`** from the workspace now that
   the key lives in exactly two places: the Firestore
   `config/checker` doc and the GitHub secret `CHECKER_KEY`.
   (The local file must never be committed to any repo.)
2. Confirm the repo has no key anywhere: search the repo for the
   key value (the 32 hex chars from `deploy/CHECKER_KEY.txt`) —
   zero hits expected. The key must never appear in any committed
   file, including docs.
3. Delete the local `deploy/` folder's key file — done in step 1 —
   and keep `DEPLOY.md`/`README.md` in the repo for the next time.

## 8. Custom domain (LATER — not part of v1)

When the page is verified live:

1. Firebase console → Hosting → **Add custom domain** →
   `status.splaashz.com`. The console shows the DNS records it
   needs (an A record to Firebase's IPs, or a CNAME — follow
   exactly what the console shows).
2. Cloudflare → `splaashz.com` zone → add that DNS record for
   `status` (DNS-only / grey cloud while setting up, then Proxied
   is fine for a static page — follow the console's wording).
3. Wait for Firebase to verify and provision SSL (up to 24 h;
   usually minutes). The console shows "Connected" when done.
4. Verify: open https://status.splaashz.com — same page, green
   banner. Keep the `*.web.app` URL working as a fallback.
