# Strength Coach

A self-hosted, single-user **strength-training companion**. Snap a photo of the workout sheet your trainer gave you and it becomes a structured workout; run it in a set-by-set **workout player** with rest timers and "last time" weights; plan your week with an AI assist; and chat with a coach that knows your training and (optionally) your Oura recovery.

- **No containers, no build step, no required npm packages.** A plain Node.js app (`node app.js`), Node 18+.
- **Your data stays on your server.** Everything personal lives in environment variables and a `data/` folder that is never committed.
- **Not medical advice.** See [Safety and privacy](#safety-and-privacy).

> **Hosting note:** this is a Node.js server, so it **cannot run on GitHub Pages** (static files only). You need somewhere that runs Node — a small VPS, a Raspberry Pi, a home server, or a Node-friendly platform such as Render, Railway or Fly.io. See [Hosting](#hosting-without-containers).

## What you get

| Area | What it does |
|---|---|
| **Today** | A morning note from your coach, readiness from your ring (optional), today's plan, a 🌿 "gentle day" button that softens everything, daily-care checklist. |
| **Workouts** | Scan printed/handwritten sheets (several photos or a PDF → one workout, exercises keep the trainer's form cues), build your own, or start from built-in gentle sessions. |
| **Workout player** | Adjust today's session on the fly (change reps, drop or add moves), big rest countdowns, weight/reps logging, "last time" loads, an optional voice narrator. |
| **Plan** | Weekly template, a per-day AI suggestion with refine, a weekly planning conversation, and a 9 AM "should today change?" check against recovery. |
| **Progress** | Strength curves per exercise, a Sunday week-in-review, a private journal, an optional milestones photo album (never sent to the AI). |
| **Coach chat** | Form questions, "should I push today?", and real actions: it can add workouts to your plan, log things you already did, or set reminders. |
| **Reminders** | Daily-care items (stretching, mobility…) with an optional push at a set time. |

Everything works without AI or Oura; those just add scanning, coaching and recovery data.

## Quick start (local)

```bash
git clone <your fork of this repo> strength-coach && cd strength-coach     # if you cloned the combined repository, cd into this folder
cp .env.example .env                    # then edit it — at minimum SC_PASSWORD
node sec.js hash '<your passphrase>'    # optional: paste the printed scrypt$... into SC_PASSWORD (in a `.env` or env file wrap it in single quotes; in a hosting dashboard’s variable field paste it without quotes)
node sec.js key                         # optional: paste into SC_STORE_KEY to encrypt data at rest
SC_COOKIE_INSECURE=1 npm run start:env  # needs Node 20.6+ (on 18, export the variables and run `node app.js`); open http://localhost:8081/strength-coach
```

`SC_COOKIE_INSECURE=1` is only for plain-`http` testing on localhost; leave it unset when you serve over HTTPS (the session cookie is then `Secure`). The app **refuses to start** without `SC_PASSWORD` — there are no built-in default credentials.

Run the tests with `npm test` (boots the app against a throw-away folder with dummy credentials; no network).

## Configuration

All settings are environment variables; [`.env.example`](.env.example) documents every one.

| Variable | Purpose |
|---|---|
| `SC_PASSWORD` | Login password (plain or a `node sec.js hash` string). **Required.** |
| `SC_STORE_KEY` | Encrypts `data/store.json` and uploaded photos at rest (`node sec.js key`). Strongly recommended. Set it before first use: turning it on later leaves earlier photos unencrypted, and you should delete the old plaintext `data/*.prev` copies. |
| `SC_ORIGIN` | Public `https://` origin of your deployment (for the Oura callback URL). |
| `SC_BASE` | URL path the app lives under (default `/strength-coach`). |
| `SC_TZ` | Your IANA time zone, e.g. `America/New_York`. Decides what "today" means and when reminders fire. |
| `SC_DATA` | Folder for the store, sessions and photos. Must be a persistent disk. |
| `SC_APP_NAME`, `SC_ATHLETE_NAME` | What the app calls itself / greets you with. Nothing personal is built in. |

### AI coach and sheet scanning (optional)

Set `CLAUDE_API_KEY` to an [Anthropic API](https://console.anthropic.com) key. Haiku handles frequent coaching (notes, chat, plan assist); Opus reads workout sheets (vision). Per-day call caps protect your bill. **Without a key the AI features are off** — you can still build workouts by hand, run the player and plan your week. With a key set, this is sent to the Anthropic API (some of it by scheduled morning, mid-morning and weekly runs, without you tapping anything): your plan and session logs including notes and where something hurt, recovery data, energy check-ins, your chat with the coach, your reminder names, `SC_ATHLETE_NAME` and `SC_APP_NAME`, and the workout sheets you scan. Your progress photos are never sent. Journal entries are not sent unless you set `SC_AI_READS_JOURNAL=1`. Read Anthropic’s data-use terms.

### Oura (optional)

1. Create an app at <https://cloud.ouraring.com/oauth/applications> and set the redirect URI to `<SC_ORIGIN><SC_BASE>/api/oura/callback`.
2. Put the client ID/secret in `OURA_CLIENT_ID` / `OURA_CLIENT_SECRET`, restart, and connect from Settings.

It reads daily readiness, HRV, resting HR, sleep and ring-detected workouts (Today offers to add one you did not log). Tokens are stored in `data/store.json` (encrypted when `SC_STORE_KEY` is set).

### Content filter (optional)

Every word the AI writes passes through a deterministic filter before it is stored or shown. By default it blocks nothing. Set `SC_AVOID_TOPICS` to a comma-separated list of words or word-stems the coach must never write (each term blocks any word *starting with* it, case-insensitively), e.g. `SC_AVOID_TOPICS=politics,gossip`. The terms are also injected into every prompt as an absolute rule; if a reply still contains one, it is regenerated once and then replaced with a neutral canned reply. The filter self-tests at boot and the app refuses to start if a term cannot be compiled. Over-blocking is accepted by design (a term like `pol` also blocks "police" and "policy").

### Home strength program (optional)

Set `SC_HOME_FROM=YYYY-MM-DD` (or `SC_HOME_PROGRAM=1` to start with the week the app first boots) to turn on a five-week home strength + power program (`homeworkouts.js`): Tuesday = A (upper + power), Thursday = B (lower + power), 60- and 30-minute versions, with a main dose and a lighter low-impact dose. The four sessions are added to your library once, placed on Tue/Thu without removing anything already planned, and refreshed in place to the current week's version as the weeks roll over (they are ordinary workouts — edit or delete them freely). Each exercise can show a two-frame form loop from pictures you supply (see below). Set `SC_HOME_DOSE=light` for the lower-impact version of each move. Write your own program by editing `WEEKS` in `homeworkouts.js`; scanned or hand-built workouts can also show form images (the exercise name is matched against the moves you have pictures for).

No exercise photos are included. To show a two-frame form loop for a move, add your own pictures as `data/ex/<id>/0.jpg` and `1.jpg`, where `<id>` is its `img` or `lightImg` value in `homeworkouts.js`. They are shown only after login; the store key does not encrypt them.

### Web push (optional)

`npm install web-push`, set `SC_VAPID_CONTACT` to your own `mailto:` address, and enable notifications in Settings. VAPID keys are generated on first run and stored in `data/store.json`. Push needs HTTPS.

## Hosting without containers

The app is one Node process plus a data folder.

**A small VPS or home server (recommended)**

1. Install Node 18+ and clone the repo.
2. Put your settings in `/etc/strength-coach.env` (same `KEY=value` format as `.env.example`, readable only by the service user).
3. Run it under systemd, e.g. `/etc/systemd/system/strength-coach.service`. The service user must be able to write the `data/` folder:

   ```ini
   [Unit]
   Description=Strength Coach
   After=network.target

   [Service]
   User=coach
   WorkingDirectory=/opt/strength-coach
   EnvironmentFile=/etc/strength-coach.env
   ExecStart=/usr/bin/node app.js
   Restart=on-failure

   [Install]
   WantedBy=multi-user.target
   ```
4. Put HTTPS in front with a reverse proxy (nginx works too; a complete Caddyfile is below).

   ```
   coach.example.com {
       reverse_proxy localhost:8081
   }
   ```

   **Do not expose the plain-http port to the internet.** The app listens on `127.0.0.1` by default (`SC_HOST`), so only a reverse proxy on the same machine can reach it; if your proxy is on another host, set `SC_HOST` to a private interface and firewall the port. Set `TRUST_PROXY_HEADER=x-forwarded-for` (only if your proxy sets/overwrites that header) so login lockout is per visitor instead of shared by everyone behind the proxy.

**Render / Railway / Fly.io / similar:** create a Node web service from your fork, set the environment variables in the dashboard, set the start command to `node app.js`, and **attach a persistent disk mounted at the path in `SC_DATA`** (without it, `data/` is wiped on every deploy). They provide HTTPS for you. These platforms send traffic to your app's public interface, so also set `SC_HOST=0.0.0.0` and `SC_PORT` to the port the platform assigns (the app binds `127.0.0.1` by default).

On a shared device, clear the site's data after use — the offline cache keeps the last view of your plan.

**Raspberry Pi / home server:** same as the VPS recipe; use a reverse proxy or a tunnelling service for HTTPS if you want phone access away from home.

**Backups:** copy `data/` regularly (it is your whole history, including photos). If you set `SC_STORE_KEY`, keep the key somewhere separate — without it the backup cannot be read.

## Safety and privacy

- **No secrets in the repo.** `.gitignore` excludes `.env`, `data/` and key files. `npm run check` (also run in CI) scans for API keys, private IPs, personal hostnames, key files and non-placeholder emails. Put your own name/domain/street patterns in `scripts/blocklist.local.txt` (gitignored) to have them scanned for too — see the header of `scripts/security-check.js`.
- **Auth:** scrypt-hashed password option, rate-limited login with lockout, session cookies (`HttpOnly`, `SameSite`, `Secure` over HTTPS), optional encryption of the data file and photos at rest.
- **Single-user by design.** One password, one athlete. Do not share the instance.
- **Private by default:** the journal (unless `SC_AI_READS_JOURNAL=1`) and the photo album never enter the AI's context.
- **Coaching stance:** the coach never guilt-trips a missed session and is told never to diagnose — pain that persists or chest pain/fainting means stop and see a clinician.
- **Not medical advice.** If you have an injury or a medical condition, follow your clinician's guidance over anything the app says. Check any exercise against your own situation before doing it.

## Project layout

```
app.js            server, AI prompts, planner, client page + player
sec.js            auth, sessions, lockout, encryption-at-rest helpers
homeworkouts.js   optional five-week home strength program
data/ex/          your own optional form images, served at /ex/<id>/<0|1>.jpg
test/smoke.js     end-to-end smoke test
scripts/          security-check.js
```

## License

MIT — see `LICENSE`. Replace "The contributors" with your own name or organisation if you publish a fork.
