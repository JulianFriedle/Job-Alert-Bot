# Job Alert System

Automatically scrapes job boards, uses Claude AI to check relevance against your profile, sends matching jobs to Telegram, and tracks your applications.

**Multi-tenant ready.** The same codebase runs as a single-user tool *and* as a multi-client SaaS — the difference is configuration only, never a fork. Private use is simply one default client ("Privat"); an operator can create many **clients (Klienten)**, each with its own CV, sources, filters, prompts and Telegram chat id, sharing one Anthropic key and one Telegram bot. See [DEPLOY.md](DEPLOY.md) for the SaaS deployment (Docker + NGINX/Authelia).

## Screenshots

The web GUI (`npm run gui`) — browse matches, track applications, edit sources/profile/prompts, and trigger runs from the browser. *(Screenshots use throwaway sample data, not a real profile.)*

| Jobs — scored matches with live filters | Statistics — activity heatmap & charts |
|---|---|
| [![Jobs tab](docs/screenshots/jobs.png)](docs/screenshots/jobs.png) | [![Statistics tab](docs/screenshots/stats.png)](docs/screenshots/stats.png) |

| Run — live pipeline log & run history | Clients — multi-tenant management (`CLIENTS_ENABLED`) |
|---|---|
| [![Run tab](docs/screenshots/run.png)](docs/screenshots/run.png) | [![Clients tab](docs/screenshots/clients.png)](docs/screenshots/clients.png) |

| Profile — CV, preferences & platform accounts | Sources — career pages and job-board searches |
|---|---|
| [![Profile tab](docs/screenshots/profile.png)](docs/screenshots/profile.png) | [![Sources tab](docs/screenshots/sources.png)](docs/screenshots/sources.png) |

| Prompts — editable AI instructions per client | Settings — every option from a form |
|---|---|
| [![Prompts tab](docs/screenshots/prompts.png)](docs/screenshots/prompts.png) | [![Settings tab](docs/screenshots/settings.png)](docs/screenshots/settings.png) |

## Architecture

```
index.js                  ← --once [--client <id>] or hourly scheduler
└── src/scheduler.js      ← runAll(): loops enabled clients, runs the pipeline per client
    ├── src/scraper.js    ← Playwright scraper (DOM + API interception, 3 pagination strategies)
    │   ├── src/link-filter.js ← Drops navigation/UI links (pagination, Impressum, "merken") before they count as jobs
    │   ├── src/title-cleanup.js ← Strips dates, "Neu" badges and location/portal metadata glued to job titles
    │   └── src/scrapers/ ← Job-board scrapers (linkedin, stepstone, indeed) + shared browser setup
    ├── src/host-limiter.js ← Per-host request spacing shared by all scraping stages
    ├── src/database.js   ← SQLite — clients table + per-client jobs (client_id), dedup, tracking
    ├── src/client-config.js ← resolves a client's profile/sources/filters/prompts (DB, legacy fallback)
    ├── src/analyzer.js   ← Claude AI relevance scoring
    ├── src/prompts.js    ← Built-in prompt defaults + the editable prompt fields
    ├── src/notifier.js   ← Telegram notifications (one bot token, per-client chat id)
    ├── src/run-control.js ← Cooperative abort flag behind "Lauf stoppen" / SIGTERM
    └── src/exporter.js   ← Excel export (data/relevant_jobs[_<client>].xlsx)
    └── src/csv-export.js ← CSV export of the Jobs tab (GUI download)

src/apply-worker.js       ← Auto-apply queue: prepare → approve → submit (scheduler process only)
└── src/appliers/         ← Per-platform apply flows (linkedin, stepstone, indeed) + shared helpers
src/platform-login.js     ← Platform logins & persisted browser sessions for auto-apply
src/credentials.js        ← AES-256-GCM encryption of stored platform logins (CREDENTIALS_KEY)
src/questions.js          ← Answer library for the apply forms' screening questions
src/telegram-bot.js       ← Interactive Telegram bot (status reactions, apply approval, answers)
src/apply.js              ← CLI for tracking applications (npm run apply)
src/cover-letter.js       ← Plain-text cover letter via Claude (auto-apply fallback, npm run cover-letter)
src/job-description.js    ← Posting text and location: extraction from the page (without cookie banners), length limits, truncation check
src/application-docs.js   ← Tailored CV + cover letter: fact base + template + posting → Claude → humanize pass
src/markdown-doc.js       ← Markdown → HTML for the documents, style lint, file names, plain text
src/pdf.js                ← HTML → PDF via Playwright's Chromium
templates/                ← Document CSS (A4), anonymous example templates, default humanize prompt
src/server.js             ← Web GUI server (npm run gui) — built-in http, operator login + client CRUD
src/setup.js              ← Guided setup wizard (steps, validation, debug sandbox)
src/mcp-server.js         ← MCP server (stdio) for Claude Desktop / Claude Code (npm run mcp)
├── src/mcp-protocol.js   ← Hand-rolled JSON-RPC/MCP message handler (no SDK dependency)
├── src/mcp-tools.js      ← Tools + prompts; talks to the running GUI over HTTP
└── src/mcp-policy.js     ← Which routes are gated / forbidden for the assistant (shared with server.js)
src/backup.js             ← Database backups (daily/manual/upload snapshots, retention)
src/paths.js              ← Where state lives: next to the code, or APP_DATA_DIR (desktop app)
src/env.js                ← Loads .env (imported first by every entry point)
desktop/                  ← Desktop app (Electron): main.js starts server + scheduler, updater.js self-updates
electron-builder.yml      ← Installer config (npm run dist)
.github/workflows/release.yml ← Tag → Docker image on ghcr.io + installers on a GitHub release
public/                   ← Dashboard frontend (index.html, app.js, i18n.js, setup.js, tour.js, style.css)
scripts/migrate-to-multitenant.js ← One-time migration to the clients model (npm run migrate)
scripts/hash-password.js  ← Generate OPERATOR_PASSWORD_HASH for SaaS login (npm run hash-password)
scripts/generate-credentials-key.js ← Generate CREDENTIALS_KEY (npm run generate-credentials-key)
scripts/operator-sandbox.js ← Throwaway operator GUI on :3001 (npm run gui:operator)
scripts/refetch-descriptions.js  ← Re-fetch & re-analyze jobs saved with empty or too-short descriptions
scripts/import-lebenslauf.js ← One-off import of a Markdown CV repo (npm run import-lebenslauf)
config/*.json             ← Default-client fallback (profile/jobs/filters/prompts); per-client config lives in the DB
logs/                     ← Timestamped log file from each run (gitignored)
data/jobs.db              ← SQLite database — clients, jobs, runs (gitignored)
data/backups/             ← Database backup snapshots (gitignored)
data/sessions/            ← Persisted platform browser sessions for auto-apply (gitignored)
data/apply-artifacts/     ← Dry-run screenshots of filled apply forms (gitignored)
data/relevant_jobs.xlsx   ← Latest export (gitignored)
```

## Installation

Three ways to run it — pick one:

| | For | Updates |
|---|---|---|
| **Desktop app** (macOS, Windows, Linux) | Private use, no terminal needed | **Aktualisieren** button in the app |
| **Docker image** (`ghcr.io/julianfriedle/job-alert-bot`) | Servers, Unraid, the SaaS setup ([DEPLOY.md](DEPLOY.md)) | `docker compose pull && docker compose up -d` |
| **From source** (`git clone`) | Development | **Einstellungen → Updates** (`git pull`) |

### Desktop app

Download the installer for your system from the
[latest release](https://github.com/JulianFriedle/Job-Alert-Bot/releases/latest):

| System | File |
|---|---|
| macOS (Apple Silicon / Intel) | `Job-Alert-Bot-<version>-mac-arm64.dmg` / `…-mac-x64.dmg` |
| Windows | `Job-Alert-Bot-<version>-windows-setup.exe` |
| Linux | `Job-Alert-Bot-<version>-linux-x86_64.AppImage` or `…-linux-amd64.deb` |

On first start the app downloads its browser component (Chromium, ~150 MB) in the
background and opens the [setup wizard](#guided-setup-wizard). Once the wizard is done,
the hourly job search starts by itself — like `npm start`, the first search runs
right away.

- **Closing the window keeps the app running** in the tray/menu bar, so the hourly
  search and Telegram alerts continue. Quit via the tray icon → **Beenden**. If a job
  search is running, the app asks first and then stops it cleanly (everything found
  so far stays saved).
- **Your data** (`.env`, `config/`, `data/`, `logs/`) lives in the per-user app-data
  folder, not in the install directory: `~/Library/Application Support/Job Alert Bot`
  (macOS), `%APPDATA%\Job Alert Bot` (Windows), `~/.config/Job Alert Bot` (Linux).
  **Einstellungen → Updates → Datenordner öffnen** opens it. Uninstalling the app
  leaves it in place.
- The GUI only listens on `127.0.0.1` (port 3456, or a free one if taken) — it is not
  reachable from your network.
- **Updates:** when a new release exists, a banner with an **Aktualisieren** button
  appears on the dashboard; the same button is always in **Einstellungen → Updates**.
  It downloads the new version, stops a running search cleanly (asking first),
  installs it and restarts the app.
- Use one Telegram bot token per running instance: the desktop app polls Telegram like
  the scheduler does, so running it *and* a server install with the same token causes
  409 conflicts.

> **The installers are not code-signed yet.** macOS: the first time, right-click the
> app → **Öffnen** (if macOS says the app is “damaged”, run
> `xattr -dr com.apple.quarantine "/Applications/Job Alert Bot.app"`). Windows:
> SmartScreen → **Weitere Informationen → Trotzdem ausführen**. On **macOS** the
> update button opens the download page instead of installing in place — macOS only
> allows in-place updates of signed apps. Windows, AppImage and `.deb` update in place.

### Docker image

Every release is published as a multi-arch image (amd64 + arm64):

```bash
docker pull ghcr.io/julianfriedle/job-alert-bot:latest
```

Tags: `latest`, the exact version (`2.2.0`) and the minor line (`2.2`). To use it with
the bundled `docker-compose.yml`, replace `build: .` / `image: job-alert-bot` in both
services with `image: ghcr.io/julianfriedle/job-alert-bot:latest`. See [DEPLOY.md](DEPLOY.md).

## Setup

The steps below are for running **from source**. The desktop app and the Docker
image already contain everything from step 1.

> **The easy way — guided setup wizard.** After installing dependencies (step 1),
> just start the GUI with `npm run gui` and open <http://localhost:3000>. On a fresh
> install a **setup wizard** pops up automatically and walks you through every step
> in small, non-technical sub-pages: API key → Telegram (with a *“send test message”*
> button) → your profile → the career pages to watch. Nothing to edit by hand.
> The manual steps below are the equivalent if you'd rather configure the files yourself.
>
> See [Guided setup wizard](#guided-setup-wizard) for details (including a risk-free
> **debug mode** for testing the wizard without touching your real data).

### 1. Install dependencies

Requires **Node.js 22** or newer.

```bash
npm install
npx playwright install --with-deps chromium
```

`npm install` also fetches Electron and electron-builder (~200 MB), which only the
desktop app needs. To skip them: `npm install --omit=dev`.

> If you're using the wizard, you can stop here and run `npm run gui` — the wizard
> covers steps 2–6. Read on only for the manual route.

### 2. Create a Telegram Bot

1. Open Telegram and search for **[@BotFather](https://t.me/BotFather)**
2. Send `/newbot` and follow the prompts
3. Copy the **API token** — this is your `TELEGRAM_BOT_TOKEN`

### 3. Get your Telegram Chat ID

1. Start a conversation with your bot (send it any message)
2. Open in a browser (replace `<TOKEN>`):
   ```
   https://api.telegram.org/bot<TOKEN>/getUpdates
   ```
3. Find `"chat":{"id":...}` — that number is your `TELEGRAM_CHAT_ID`

### 4. Configure environment variables

```bash
cp .env.example .env
```

Edit `.env`. The Anthropic API key is the only hard requirement; Telegram is optional:

```env
ANTHROPIC_API_KEY=sk-ant-...

# Optional — only needed if you want Telegram push notifications.
# Leave blank (or set TELEGRAM_NOTIFICATIONS=off) to rely solely on the web GUI.
TELEGRAM_BOT_TOKEN=123456:ABC-DEF...
TELEGRAM_CHAT_ID=987654321
```

> **Don't want Telegram?** Skip steps 2–3, leave the two Telegram values blank (or set
> `TELEGRAM_NOTIFICATIONS=off`), and browse matches in the [web GUI](#web-gui) instead.
> The setup wizard has a one-click toggle for exactly this.

All other variables are optional — see [Configuration](#configuration) below.

### 5. Fill in your profile

Copy the template and edit it with your CV and preferences:

```bash
cp config/profile.example.json config/profile.json
```

`config/profile.json` is gitignored (it's personal). The AI reads it to score how well each job matches you:

- **cv**: Name, current role, years of experience, skills, education, languages, summary
- **preferences.desiredRoles**: Job titles you're targeting
- **preferences.locations**: Acceptable locations (include "Remote" / "Hybrid" if desired)
- **preferences.salaryMin**: Minimum annual salary
- **preferences.dealbreakers**: Terms that automatically disqualify a job

### 6. Add job board URLs (`config/jobs.json`)

```json
{
  "sources": [
    {
      "name": "Company Name",
      "url": "https://company.com/careers",
      "type": "careers-page"
    }
  ]
}
```

**Optional source fields:**

| Field | Description |
|---|---|
| `allowExternalLinks` | Follow links to external ATS platforms (e.g. Personio) |
| `extraWait` | Extra ms to wait after page load (for slow SPAs) |
| `jobUrlPattern` | Regex for sites with non-standard job URL patterns |
| `apiOnly` | Skip DOM extraction, trust only API-intercepted jobs (e.g. Bosch) |
| `apiUrl` | JSON endpoint to fetch directly, for listings that render only their first page and expose no pagination control. Requested from inside the page, so it inherits origin and cookies. Useful when the site's own XHR asks for a small slice but the endpoint accepts a larger limit. |
| `paginationParam` | Query param name for URL-based pagination (e.g. `"pageNumber"`) |
| `paginationMode` | `"index"` = param counts pages (1, 2, 3…); default = row offset |
| `paginationStep` | Items per page (used with `paginationParam`) |
| `maxPages` | Most pages to read from this source. Unset = only the built-in caps (50 config-driven pages, 100 load-more/next clicks; numbered pages as far as the site links them) |
| `gotoTimeout` | Ms one page load may take before it counts as failed (default `30000`); lower it for a slow site that otherwise stalls the run |
| `personioFeed` | `true` = read a Personio career site (`<firma>.jobs.personio.de`) from its public XML feed instead of the page — one request, full descriptions included. Without it the feed is still used when the page fails or shows no jobs. Not the default for a page that works: the feed's job links can differ from the scraped ones, so switching would report every job as new once. A job the feed brings back that the page saved earlier (same source and exactly the same title) counts as that job — not new, no second alert; a title that reads differently still counts as new once. Only for `*.jobs.personio.de/.com` URLs (not a Personio site on its own domain); a `?language=` on the source URL is passed to the feed |

Pagination also stops on its own after **3 pages in a row without any jobs** (past the end of the
list — a page that only repeats jobs already seen doesn't count), after **3 failed pages in a row**
(e.g. timeouts), or once the host **refuses connections twice** (`ERR_CONNECTION_RESET` and the
like — usually bot blocking). When failures end the pagination, pages are known to be unread: the
log and the run overview say why, the source's result counts as incomplete, and the expiry check
is skipped for that run, so jobs that simply weren't reached aren't reported as gone. A single
failed page the walk recovers from doesn't do that, and a failing load-more or next-page click no
longer discards the jobs already found on that source.

## Configuration

Behavior is controlled by environment variables (all optional — defaults shown) plus one filter file. Set variables in `.env`.

| Variable | Default | What it does |
|---|---|---|
| `ANTHROPIC_API_KEY` | — | **Required.** Anthropic API key |
| `TELEGRAM_BOT_TOKEN` | — | Telegram bot token from @BotFather (optional — see below) |
| `TELEGRAM_CHAT_ID` | — | Your Telegram chat ID (optional) |
| `TELEGRAM_NOTIFICATIONS` | `on` | Set to `off` to disable Telegram push notifications entirely |
| `EXPIRY_NOTIFICATIONS` | `on` | Set to `off` to silence Telegram alerts for expired jobs (new-job alerts still fire) |
| `ANALYZER_MODEL` | `claude-haiku-5-5` | Model that scores job relevance. An ID Anthropic doesn't know is reported once in the run log, and jobs stay unrated (retried next run) until it's fixed |
| `COVER_LETTER_MODEL` | `claude-opus-5-5` | Model that writes cover letters and tailored CVs. In **Einstellungen → KI-Modelle** a picker next to each field lists the models your API key can use (newest first, fetched from Anthropic's Models API — no tokens, cached for an hour) and fills the field; any model ID can still be typed. If the list can't be fetched (no key yet, offline), the reason is shown under the field |
| `DOCS_HUMANIZE` | `true` | Run tailored CVs / cover letters through a second "humanize" pass that removes AI phrasing (one extra API call per document) |
| `CHROME_PATH` | — | Chrome/Chromium binary for the document PDFs, only needed when Playwright's bundled browser is missing (not in the settings form) |
| `MIN_RELEVANCE_SCORE` | `4` | Min AI score (1–10) for a job to count as relevant |
| `MIN_DESCRIPTION_CHARS` | `300` | Jobs with a shorter description are not sent to Claude (see [Pre-filters](#pre-filters-configfiltersjson)). `0` = off |
| `CRON_SCHEDULE` | `0 * * * *` | Scheduler cadence (node-cron syntax). The GUI rejects an invalid expression; one typed into `.env` by hand makes the scheduler log an error and run on the default |
| `EXPIRY_THRESHOLD_HOURS` | `72` | Hours unseen before a notified job is marked expired |
| `ANALYSIS_CONCURRENCY` | `2` | Parallel Claude analysis requests |
| `SCRAPE_CONCURRENCY` | `4` | Parallel browser workers when scraping sources (one browser each) |
| `DESC_CONCURRENCY` | `8` | Parallel tabs when fetching descriptions. Requests are spread across hosts, so no site sees more than one at a time no matter how high this goes |
| `DESC_HOST_GAP_MS` | `1500` | Minimum pause between two requests to the *same* host. Raise this — not the concurrency — if a site starts blocking |
| `SOURCE_HOST_GAP_MS` | `2000` | Same, between two source scrapes that share a host |
| `PLATFORM_DESC_HOST_GAP_MS` | `2500` | Same, for the job boards (LinkedIn/StepStone/Indeed) |
| `GUI_PORT` | `3000` | Port for the web GUI |
| `GUI_ALLOWED_HOSTS` | — | Host names the GUI answers to **without a login**, comma-separated. `localhost`, IP addresses, names without a dot and `.local` / `.lan` / `.internal` always work; any other name you open the GUI under (own domain, Tailscale name) must be listed, otherwise the API answers 403. Not needed with `AUTH_ENABLED=true` |
| `GUI_HOST` | *(all interfaces)* | Address the GUI binds to, e.g. `127.0.0.1` to keep it off the network. Not in the settings form. The desktop app sets it to `127.0.0.1` |
| `APP_DATA_DIR` | *(project folder)* | Moves all writable state (`.env`, `config/`, `data/`, `logs/`) into this folder. Must be set in the real environment, not in `.env` (it decides where `.env` is read from). The desktop app sets it to the per-user app-data folder |
| `ISSUE_REPO` | `JulianFriedle/Job-Alert-Bot` | GitHub repo (`owner/repo`) the **Problem melden** button opens a pre-filled issue in. Only change it for your own fork |
| `RUN_STOP_GRACE_MS` | `45000` | How long **Lauf stoppen** waits for the run to wind down before force-killing it |
| `JOBS_DB_PATH` | `data/jobs.db` | SQLite DB path (set to a mounted volume in Docker) |
| `CLIENTS_ENABLED` | `false` | Show the multi-client UI (**Klienten** tab + client selector). Off = private single-user view |
| `AUTH_ENABLED` | `false` | **SaaS:** `true` requires operator login for the GUI. Private/localhost: `false` |
| `OPERATOR_USER` | `admin` | Login username when `AUTH_ENABLED=true` |
| `OPERATOR_PASSWORD_HASH` | — | scrypt hash of the operator password — generate with `npm run hash-password -- "<pw>"` |
| `SESSION_SECRET` | random | Signs login sessions; set a stable value or logins drop on every restart |
| `SESSION_COOKIE_SECURE` | auto | Force the `Secure` flag on the login cookie (`true`/`false`). Auto: on over HTTPS / a real hostname, off for localhost |
| `BACKUP_ENABLED` | `true` | Set to `false` to disable the automatic daily database backup |
| `BACKUP_RETENTION_DAYS` | `30` | How many daily backups to keep before the oldest are pruned |
| `AUTO_APPLY_ENABLED` | `false` | Global switch for auto-apply — off means nothing is ever prepared or submitted |
| `CREDENTIALS_KEY` | — | 64-hex-char key encrypting platform logins at rest (`npm run generate-credentials-key`) |
| `APPLY_DRY_RUN` | `true` | Fill apply forms but never click the final submit (screenshot instead). Only an explicit `false` / `0` / `off` / `no` switches it off — empty or misspelled values count as dry run |
| `APPLY_DAILY_CAP` | `10` | Max submitted applications per client+platform+day (LinkedIn/Indeed hard-capped at 5) |
| `APPLY_COOLDOWN_MINUTES` | `15` | Minimum minutes between two submissions on the same platform |
| `APPLY_HEADFUL` | `false` | Show the apply browser window (for first logins with 2FA) |
| `MCP_ALLOW_ACTIONS` | `false` | The red button in **Einstellungen → MCP-Server**: `true` lets the AI assistant trigger paid / outward-facing actions (see [AI assistant (MCP)](#ai-assistant-mcp)) |
| `MCP_API_TOKEN` | — | Token the MCP server logs in with when `AUTH_ENABLED=true` (otherwise not needed) |
| `JOB_ALERT_URL` | *(auto)* | Read by the MCP process only: GUI address override. Default: `mcp-endpoint.json` (written by the desktop app on start), else `http://127.0.0.1:$GUI_PORT`. Not in the settings form |
| `MCP_CLIENT_ID` | *(default client)* | Read by the MCP process only: client the assistant works on when a tool gets no `clientId`. Not in the settings form |

> **Per-client vs global.** `ANTHROPIC_API_KEY`, `TELEGRAM_BOT_TOKEN`, models and the auth/server
> vars above are **global** (operator-wide). A client's **CV, sources, filters, prompts, Telegram
> chat id, min-score and on/off toggles** are stored per client in the database and edited in the
> GUI — not in `.env`. The one exception is `TELEGRAM_CHAT_ID`: the chat id entered in the setup wizard or in
> **Einstellungen** is also stored on the default client ("Privat"), and a default client without a
> chat id of its own adopts the `.env` value on the next start or run — so a private install never
> needs the Klienten tab. `TELEGRAM_NOTIFICATIONS=off` switches Telegram off for all clients.

### Pre-filters (`config/filters.json`)

Cheap pre-filters applied **before** any Claude call:

- **`titleAllowlist`** — if not empty, **only** jobs whose title contains at least one of these substrings go to Claude; all others are dropped as irrelevant (log: `Positivliste: X neue Stelle(n) behalten, Y aussortiert`). Made for a narrow target role on broad career pages — a handful of terms like `assistenz`, `office manager` instead of hundreds of blocklist entries. A title that matches a `priorityKeywords` entry counts as allowed. Empty (the default) = no restriction.
- **`titleBlocklist`** — jobs whose title contains any of these substrings are dropped as irrelevant. Wins over the allowlist.
- **`priorityKeywords`** — jobs whose title contains any of these get their score boosted to ≥ 7.
- **`locationAllowlist`** — if not empty, a **career-page** job only goes to Claude when its location contains one of these terms (log: `Ortsfilter: X … aussortiert`). Matching ignores case, accents and umlaut spelling (*München* = *Muenchen* = *Munchen*); English city names (*Munich*, *Cologne*) must be listed separately. List the towns you'd commute to, or a **country** such as `Deutschland`: a country term keeps every job that names no *other* country — *„Berlin“* passes, *„São Paulo, Brazil“* or *„Budapest, Hungary“* don't (a foreign city without its country, e.g. plain *„Paris“*, still passes). Deliberately lenient: a job without a location, a vague one (*remote*, *Homeoffice*, *hybrid*, *Mehrere Standorte* …) and every job-board result (LinkedIn/StepStone/Indeed searches have their own location and radius) always pass. Like the allowlist, a location drop is undone automatically once a changed list lets the job through.

The three title lists match case-insensitively as substrings, after gender forms are folded on both sides
(*(m/w/d)* removed, *Referent:in* → *referentin*) — so prefer distinctive terms: a short one like
`it` also matches inside *Qualität*. A keyword with a space before and after it (`" hr "`, as in
the shipped blocklist) only matches the whole word; the editor and the wizard keep those spaces. Both lists also apply **retroactively** to jobs that are
saved but not yet analyzed. A **blocklist** drop is final. An **allowlist** drop is stored with the
summary *„Titel nicht in der Positivliste – nicht bewertet“* and is undone automatically: once a
changed allowlist lets the title through (a typo fixed, a term added), the next runs put the job
back into the analysis queue — only postings still seen on their source within
`EXPIRY_THRESHOLD_HOURS`, and at most 100 per run, since each one costs a detail-page fetch and a
Claude call (and may trigger a notification). Clearing the allowlist completely does *not* do
that — it could release thousands of jobs at once; new jobs are then analyzed again as usual.
Edit them in **Profil → Vorfilter** (with a **Testen** button that shows what a draft would drop
from your most recent jobs, without saving anything or calling the AI), in the wizard's
*Titel-Filter* step, or in this file, to tune what gets filtered. If the file is
missing, built-in defaults are used.

A third check needs no configuration file: a job whose description is shorter than
**`MIN_DESCRIPTION_CHARS`** (default 300 — typically a cookie banner, an error page or a
JavaScript shell instead of the posting) is **not sent to Claude**. Scored from the title
alone the result would be unreliable and the call wasted. The job stays unanalyzed and its
detail page is fetched again on up to two later runs; if it is still too short after that, it
is stored as not relevant with the summary *„Beschreibung fehlt – nicht bewertet“*. Each run
logs how many jobs were held back, per source, and the run overview shows the count.
If one source shows up there on every run, its postings may simply be short (or its
description area isn't recognized): lower `MIN_DESCRIPTION_CHARS` or set it to `0`, otherwise
its jobs are never reported. `npm run refetch-descriptions` uses the same threshold for jobs
that are empty, still unanalyzed or given up — jobs that were actually scored keep their score.

### AI prompts (`config/prompts.json`)

The prompts sent to Claude (relevance-scoring system prompt + scoring guidance, the rules and
instructions for tailored CVs and cover letters including the humanize pass, and the plain-text
auto-apply cover letter) are editable in the **Prompts** tab of the GUI. Overrides
are stored in `config/prompts.json` (gitignored); anything not overridden falls back to the
built-in defaults in `src/prompts.js`. The analyzer's strict JSON output format is fixed and
not editable, so customizing prompts can't break parsing — the same goes for the answer format
of the document prompts.

### 🌍 Locale note

This project is tuned for the **German job market** out of the box:

- `config/filters.json` and the example `config/jobs.json` use German job titles and German company career pages.
- Cover letters and tailored CVs are generated in **German** (DIN 5008 style) — see the prompts in [`src/prompts.js`](src/prompts.js) and the humanize catalogue in [`templates/humanize.md`](templates/humanize.md).
- The relevance prompt in [`src/analyzer.js`](src/analyzer.js) references German hiring terms (e.g. *Initiativbewerbung*, *Doktorand*).
- Console/log output and Telegram labels are partly German.

To adapt it to another country/language, edit `config/filters.json`, the prompts in those two files, and supply your own `config/jobs.json` sources.

## Job boards (LinkedIn / StepStone / Indeed) & Auto-Apply

Besides company career pages, three job boards can be scraped. They are configured as
sources with a `search` object instead of a `url` (Sources tab or `sources_json`):

```json
{ "name": "LinkedIn Suche",  "type": "linkedin",
  "search": { "keywords": "Entwicklungsingenieur", "location": "Stuttgart",
              "radiusKm": 40, "postedWithinDays": 7, "maxResults": 100 } }
{ "name": "StepStone Suche", "type": "stepstone",
  "search": { "keywords": "Entwicklungsingenieur", "location": "Stuttgart", "radiusKm": 30, "maxPages": 5 } }
{ "name": "Indeed Suche",    "type": "indeed",
  "search": { "keywords": "Entwicklungsingenieur", "location": "Stuttgart", "radiusKm": 25, "maxPages": 5 } }
```

Scraping is read-only and needs **no login** (LinkedIn uses the public guest search).
StepStone/Indeed results carry an ⚡ *Einfach bewerben* flag; LinkedIn's is verified later.

### Auto-Apply (approval required — nothing is sent on its own)

For platform jobs with one-click application the bot can prepare the application:
cover letter (Claude), the apply form's screening questions (dry-run, never submitted),
answers pre-filled from an **answer library** of your previous answers. The prepared
application must then be **explicitly approved** — either in the job popup in the GUI
(*Bewerben* button) or via Telegram (review summary with ✅ Bewerben / ✏️ Ändern /
❌ Verwerfen buttons). Unknown required questions are asked via Telegram one by one.
Required checkboxes in the form (consent, *„Ich bestätige …“*) become *Ja/Nein* questions and
are asked like any other required question instead of failing at submit; a *Ja* from the answer
library pre-fills them like other answers (you still approve before anything is sent). Optional
checkboxes are left as they are.
After submission the job status flips to *Beworben* automatically.
If you created tailored documents for the job in the GUI (see
[Tailored CV & Cover Letter](#tailored-cv--cover-letter)), the worker uploads that CV as PDF and
uses the plain text of that cover letter instead of generating a new one.

Setup:
1. `npm run generate-credentials-key` → put the key into `.env` as `CREDENTIALS_KEY` (or GUI → Einstellungen → Auto-Bewerbung).
2. GUI → Profil → **Plattform-Zugänge**: enter the platform e-mail/password per client (stored AES-256-GCM-encrypted), optionally upload a CV (PDF), and enable *Auto-Bewerbung* for the client.
3. Set `AUTO_APPLY_ENABLED=true`. Keep `APPLY_DRY_RUN=true` for the first runs — forms are filled and screenshotted (`data/apply-artifacts/`) but never submitted. A finished dry run is recorded on the application: it returns to *Bereit zur Freigabe* marked *„🧪 Probelauf erfolgreich am …“*, and the button (GUI and Telegram) reads *Erneut proben* while dry-run is on, *Bewerben* once `APPLY_DRY_RUN=false`. Each rehearsal and each real send needs its own approval.
4. First login per platform may require 2FA — run once with `APPLY_HEADFUL=true` and complete it in the window; the session (`data/sessions/`) is then reused for weeks.

The worker re-reads `AUTO_APPLY_ENABLED`, `APPLY_DRY_RUN`, the caps and `APPLY_HEADFUL` from `.env`
on every tick (45 s), so a change in **Einstellungen** applies to the next application without
restarting the scheduler. Under Docker these come from the compose environment instead (host
`.env`) — set them there for both services, not in the Einstellungen tab.

When a platform answers a login with a challenge (2FA, CAPTCHA, checkpoint, rejected login), the
bot tells you once and **pauses that platform** for the client: its applications wait — others
carry on — until *Login testen* in the GUI succeeds or new credentials are saved, and it tries
again by itself after 6 hours at the latest. It never retries a challenged login every tick.

**Telegram commands while an application is being prepared:**

| Command | Effect |
|---|---|
| `/skip` | Closes the open question prompts. The question stays unanswered and can be filled in in the GUI; your next message is no longer read as an answer |
| `/abbrechen` | Discards the application the open prompts belong to |

**Status per Telegram:** react to a job notification with 👍 (beworben), 👎 (Absage),
🤝 (Interview) or 🎉 (Angebot), or reply to it with one of those words — the status is
updated like in the GUI.

> ⚠️ **Honest warning:** automated applying violates the terms of service of
> LinkedIn/Indeed (and likely StepStone). Accounts can be restricted or suspended.
> The bot mitigates (rate caps, cooldowns, human-paced input, persisted sessions,
> mandatory human approval, no CAPTCHA solving) but cannot eliminate that risk.
> Cloudflare challenges on Indeed and LinkedIn login checkpoints are detected and
> reported — never bypassed.

## Running

```bash
# One-time: migrate an existing single-user DB to the multi-tenant clients model
# (imports your current profile/sources/filters/prompts + Telegram chat id into the
#  default "Privat" client). Safe and idempotent; fresh installs don't need it.
npm run migrate

# Run the full pipeline once and exit (all enabled clients; --client <id> for one)
npm run run-once

# Start with hourly cron (runs immediately, then every hour at :00)
npm start

# Test just the scraper (prints found jobs as JSON, no DB writes)
npm run test-scraper

# Test Telegram notifications (sends a sample message)
npm run test-notify

# One-off: import a Markdown CV repo (profil.md, templates, photo, signature, application
# log) into a client — see "Tailored CV & Cover Letter". No API calls.
npm run import-lebenslauf -- ../Lebenslauf

# Re-fetch descriptions of jobs whose description is empty or shorter than
# MIN_DESCRIPTION_CHARS and that are unanalyzed or were given up ("Beschreibung fehlt"),
# then re-analyze them. Jobs that were already scored are left alone. Calls Claude once
# per job whose description is now long enough.
npm run refetch-descriptions

# Run the test suite (node:test, offline — no network, no real DB, no API calls)
npm test

# Start the desktop app from source (data in "Job Alert Bot (Dev)", not the installed app's folder)
npm run desktop

# Build the desktop installers for the current OS into dist/ (unsigned)
npm run dist
```

### Stopping a run

`Ctrl+C`, `docker stop` and a systemd restart all send a termination signal, and
what it does depends on whether a run is in flight:

- **Idle** (scheduler waiting for the next cron tick) — the process quits at once,
  exactly as it always did.
- **Mid-run** — the run is *aborted, not killed*: it winds down at its next
  source/page/job boundary, the jobs already scraped and scored stay in the DB,
  browsers close and the WAL is checkpointed. Only then does the process exit.
  Give it a few seconds; a second signal stops waiting and exits immediately.
  A worker sitting out a per-host pause (`DESC_HOST_GAP_MS` and friends) does not
  wait it out first — the stop is noticed while it waits, so the gaps can be
  raised for politeness without making **Lauf stoppen** feel sluggish.

The same mechanism sits behind the GUI's **Lauf stoppen** button, which sends the
signal to the `--once` child it spawned (on Windows, which has no signals, the
request goes over the child's IPC channel instead — same graceful wind-down).

**One run at a time.** A run takes a lock in the database, so a run started in the
GUI and the scheduler's hourly run never overlap — not even across the two Docker
containers. The later trigger is skipped with a log line. A lock left behind by a
killed process expires after 3 minutes.

### Multi-tenant / SaaS

For a single user nothing changes — leave `AUTH_ENABLED` unset and use the app as before
(you are the one default client). To offer it to an operator who manages several clients:

1. Set `CLIENTS_ENABLED=true` so the **Klienten** tab and the client selector appear at all —
   they are hidden by default (see [Web GUI](#web-gui)).
2. Set `AUTH_ENABLED=true` and create login credentials with `npm run hash-password -- "<pw>"`
   (→ `OPERATOR_PASSWORD_HASH`), plus a stable `SESSION_SECRET`.
3. Run with Docker: `docker compose up -d --build` (a **gui** + a **scheduler** container sharing
   the `./data` SQLite volume), and put **NGINX + Authelia** in front of the GUI for SSO.
4. In the GUI's **Klienten** tab, create clients and set each one's Telegram chat id; switch the
   active client (top-right) to edit its profile/sources/filters/prompts.

> **Try the operator experience first.** `npm run gui:operator` starts a second, fully isolated
> GUI on port 3001 with login enabled and a throwaway copy of your database, so you can rehearse
> multi-client management without touching your real setup. See the header of
> [`scripts/operator-sandbox.js`](scripts/operator-sandbox.js) for options (`--fresh`, `--reset`).

Full step-by-step guide: **[DEPLOY.md](DEPLOY.md)**.

## Web GUI

A modern, minimal dashboard for browsing matches, tracking applications, editing sources, and triggering runs — all in the browser. Built on Node's built-in `http` module, so it needs **no extra dependencies and no build step**.

```bash
npm run gui          # → http://localhost:3000  (set GUI_PORT to change)
```

| Tab | What it does |
|---|---|
| **Jobs** | All relevant jobs as cards with score badge, summary, and live filters (search, source, status, min score). Sort by relevance or by **date found** (oldest / newest first). Set application status or hide a job with one click. The **✎** button (or a click on the card) opens the job window with the **tailored CV & cover letter** (see [Tailored CV & Cover Letter](#tailored-cv--cover-letter)); a 📄 badge marks jobs that already have documents. **+ Stelle** adds a posting by hand (pasted text) so documents can be tailored to jobs the bot didn't find. In the desktop app, a banner with an **Aktualisieren** button appears at the top when a new release is available. |
| **Quellen** | Edit the active client's job sources visually — add, edit, or remove career sites, then Save. Extra per-source fields (`paginationParam`, `extraWait`, …) are preserved. **Exportieren** downloads the saved sources as a `jobs.json`-compatible file with every field; **Importieren** reads such a file (or a plain list), skips invalid entries with the reason, and either adds the sources the list doesn't have yet (same URL / same portal search = same source) or replaces the list with exactly the file's entries — shown in the form first, kept with *Speichern*. |
| | **Saving from a stale window is caught** (Quellen, Profil, Prompts): if the data was changed in the meantime — another window, the wizard, another client — Save asks to reload instead of overwriting it; *Cancel* keeps your edits, and saving again then overwrites on purpose. A tab with no unsaved edits refreshes itself when reopened or when the window regains focus (in Profil only the profile form, not the Plattform-Zugänge and Bewerbungsunterlagen cards). |
| **Profil** | Edit the active client's CV & preferences in a structured form — this is what the AI matches jobs against. **Sprache der KI-Texte** sets the language of the AI's job reasoning and of cover letters (Deutsch / English; unset = as before, i.e. German cover letters). The **Bewerbungsunterlagen** card holds the Markdown **fact base**, the **base templates** for CV and cover letter (with preview) and the **photo / signature** used in the PDFs. |
| **Prompts** | Edit the prompts sent to Claude for the active client (relevance scoring, tailored documents incl. the humanize pass, auto-apply cover letter). Per-field “↺ Standard” restores the default. Changes take effect on the next run. |
| **Lauf** | Start `node index.js --once` and watch color-coded logs stream live (Server-Sent Events). Jobs auto-refresh when the run finishes. **Lauf stoppen** aborts a running pipeline: the run winds down at the next source/page boundary, keeps every job found so far, and skips the remaining stages (notifications, expiry check, statistics, export) so a partial pass can't distort them. If it hasn't exited after `RUN_STOP_GRACE_MS` (default 45 s) it is force-killed. Nothing already paid for is thrown away: each job is stored as soon as its description has been fetched, and every AI score written the moment it is scored — a stopped run leaves them in the DB, and the next run picks up where it left off instead of re-scraping. Jobs whose detail page was still loading are *not* stored (an empty description would be scored as a blank posting), so they are simply fetched again next time. **Letzte Läufe** lists recent runs per source; a source that threw an error, was blocked, or found **0 jobs** is flagged in red, with the reason underneath (e.g. *„Zugriff verweigert (Bot-Schutz, HTTP 403)“*, *„Host bricht Verbindungen ab …“*) and a **Problem melden** button. The console overview at the end of a run lists the same reasons. It opens a preview of a GitHub issue (source, URL without query string, error message, recent found-counts, version) that you can edit, then opens the pre-filled issue form on GitHub, where you submit it yourself — the bot sends nothing. Platform sources are reported by type only, never with their search terms. |
| **Klienten** | *Hidden unless `CLIENTS_ENABLED=true`.* Create/edit/delete clients (tenants): name, Telegram chat id, active toggle, Telegram & expiry toggles, optional min-score. A **Telegram-Test** button verifies the chat id. Clients receive Telegram alerts only — they have no GUI access. |
| **Statistik** | Application heatmap, top sources/companies, run history, and a per-run overview table. |
| **Einstellungen** | Edit every `.env` variable from a form (incl. the SaaS auth vars); the **MCP-Server (KI-Assistent)** group holds the red unlock button for paid AI actions plus copy-ready connection snippets for Claude Desktop / Claude Code (see [AI assistant (MCP)](#ai-assistant-mcp)); switch **theme** and **language** (see below); manage **database backups** (create / upload / download / restore — see [Backups](#backups)); update the app (**Updates** card: `git pull` for a source install, release download + install in the desktop app); restart the GUI; and re-open or test the **setup wizard**; and replay the **guided tour**. |

All tabs operate on the **active client**. Out of the box the multi-client UI is off
(`CLIENTS_ENABLED=false`): there is no **Klienten** tab and no client selector, and everything
silently operates on the single default client — which is all a private install needs. Switch
**Einstellungen → Klienten (Mehrbenutzer) → Klienten-Verwaltung anzeigen** on (or set
`CLIENTS_ENABLED=true`) to get the tab plus the client selector in the top-right of the header.

The GUI reuses the same SQLite database as the CLI — changes are reflected everywhere. When
`AUTH_ENABLED=true`, the GUI shows a login screen first (operator credentials).

### Appearance & language

Under **Einstellungen → Darstellung** you can choose:

- **Color scheme** — Light, Dark, or Automatic (follows your OS setting).
- **Color theme** — the default green, or a soft pink palette where "good score" accents turn pink.
- **Language** — Deutsch or English. The whole dashboard, the settings labels, and the setup wizard switch instantly.

All three choices are saved in your browser (`localStorage`) and applied before first paint, so there's no flash of the wrong appearance and no reload.

### Guided setup wizard

The first time you open the GUI with required configuration missing, a step-by-step
**setup wizard** opens automatically. Each step is its own small sub-page, so even a
non-technical user can get going without editing any files. The welcome screen explains
what the tool does and lets you pick the **interface language** (Deutsch / English) first;
everything that follows — and the rest of the GUI — switches accordingly. A *“Step 3 of 9”*
counter shows how far along you are, and every step says where in the GUI its answers can be
changed later.

1. *(optional)* **Language** — interface language and the **language of AI texts** (job reasoning and cover letters)
2. **Anthropic API key**
3. **Telegram** *(optional)* — bot token + chat ID, with a *“send test message”* button to verify it works, or a toggle to skip notifications and use only the GUI; plus whether to report jobs that disappear
4. **About you** — name, short profile, skills, programming, tools, education, work history, language skills
5. **What you're looking for** — desired roles, locations, industries, contract types, minimum salary, dealbreakers
6. *(optional)* **Job boards** — tick LinkedIn / StepStone / Indeed and enter one search term + location (pre-filled from your desired roles); no account needed
7. **Career pages** — company sites to watch. At least one source is required overall; a job-board search from step 6 counts. On a first run with no career page yet (the desktop app always starts that way: it keeps its data in its own folder, apart from the example list `config/jobs.json` that ships with it), the step offers those example companies to **accept or decline**, and points to *Quellen → Importieren* and *Backups → Wiederherstellen* for moving over from another installation
8. *(optional)* **Title filters** — allowlist, blocklist, priority keywords and locations
9. *(optional)* **How often & how strict** — schedule as a plain choice (hourly … once a day) and the score threshold

On a first run every step is shown once (optional ones can be skipped). After that, only the
steps you still need appear: **after an update that introduces a new required setting, only
that one new step appears** — you're never asked to redo everything. You can re-open the
wizard any time from **Einstellungen → Assistent öffnen**.

The job-board step manages one search per platform and tags it `"managedBy": "wizard"` in the
source list; searches you add by hand in the **Quellen** tab are never touched by it. Saving
the career-page step keeps every job-board search and all per-source extras
(`paginationParam`, `extraWait`, …).

The finish page offers to **start the first run right away**. That box is **unchecked by
default**: a first run has Claude rate every job currently on your sources — with many career
pages easily a thousand or more, each one an API call — so check the title filters first and
start the run yourself with **▶ Lauf starten** when you're ready.

#### Guided tour

When you finish the wizard, a short **tour** walks through the GUI: it switches to each tab,
spotlights it and explains in two or three sentences what it is for (Jobs, filters, starting a
run, Quellen, Profil, Statistik, Prompts, Klienten if enabled, Einstellungen). Arrow keys
navigate, Esc ends it. Replay it any time with the **?** button in the top bar or
**Einstellungen → Rundgang starten**.

Behind the scenes the wizard writes the same files you'd edit by hand
(`.env`, `config/profile.json`, `config/jobs.json`, `config/filters.json`) and records
which steps are done in `config/setup-state.json` (gitignored).

#### Debug mode (test the wizard safely)

**Einstellungen → 🧪 Im Debug-Modus testen** runs the entire wizard against a throwaway
sandbox under `data/setup-debug/`. Forms are pre-filled from your real config so it feels
realistic, but **every save goes to the sandbox — your real `.env` and `config/` files are
never modified or deleted**, and the full flow is always shown so you can rehearse it end to
end. Delete the `data/setup-debug/` folder to discard the sandbox.

### Updating

**Desktop app:** **Einstellungen → Updates → Aktualisieren** (or the banner on the
dashboard) — see [Desktop app](#desktop-app). The app checks for a new release at
start and every 6 hours.

**Docker:** `docker compose pull && docker compose up -d` (with the `ghcr.io` image).

**From source:** if you installed via `git clone`, **Einstellungen → Updates → Nach Updates suchen** pulls the
latest version (`git pull --ff-only`) and shows the git output. If new code was pulled, a
**Restart & apply** button appears to load it. When dependencies changed (`package.json`), it
asks you to run `npm install` in the terminal first instead of restarting. The pull is
fast-forward-only, so local commits that diverge from GitHub are refused rather than merged.

Keep the process running in the background with a process manager like `pm2`:

```bash
npm install -g pm2
pm2 start index.js --name job-alert
pm2 save         # persist across reboots
```

## AI assistant (MCP)

The app ships an [MCP](https://modelcontextprotocol.io) server (`npm run mcp`,
`src/mcp-server.js`, stdio) so you can drive the bot from **Claude Desktop** or **Claude Code**:
ask for this week's best jobs, let Claude walk you through the initial setup, or fill your
profile from a CV you drop into the chat. It needs no extra dependency and talks to the
**running GUI over HTTP** — never to the database directly — so login, client scoping and
validation stay in one place. The app (or `npm run gui`) must be running; if it isn't, the tools
answer with a clear "GUI nicht erreichbar" message.

**Connect it.** Open **Einstellungen → MCP-Server (KI-Assistent)** — it shows a ready-to-paste
snippet for each client, with a copy button:

- *Claude Desktop:* Settings → Developer → Edit config, add the block to `claude_desktop_config.json`, restart Claude.
- *Claude Code:* run the displayed `claude mcp add job-alert …` command.

By hand it looks like this (paths are examples; the desktop app additionally needs
`"ELECTRON_RUN_AS_NODE": "1"` and `APP_DATA_DIR` — the snippet in Einstellungen has them right):

```json
{
  "mcpServers": {
    "job-alert": {
      "command": "node",
      "args": ["/path/to/Job-Alert-Bot/src/mcp-server.js"],
      "env": { "APP_DATA_DIR": "/path/to/Job-Alert-Bot" }
    }
  }
}
```

The desktop app picks a free port and writes its address to `mcp-endpoint.json` in its data
folder on start, which the MCP process reads; while the desktop app is closed the tools answer
"Job-Alert-App läuft nicht" rather than guessing a port. Elsewhere the MCP process uses
`http://127.0.0.1:$GUI_PORT` from `.env`; override either with `JOB_ALERT_URL`. For the Linux
AppImage the snippet starts the `.AppImage` file itself (its mount point changes on every launch),
so it keeps working after a restart. Tools take an optional
`clientId` (default: `MCP_CLIENT_ID`, else the default client).

**Tools, by tier**

| Tier | Tools | Cost |
|---|---|---|
| **Lesen** | `list_clients`, `get_overview`, `list_jobs`, `get_job`, `list_runs`, `get_run_report`, `get_run_status`, `get_run_log`, `list_applications`, `get_document_status` | free |
| **Einrichtung & Profil** | `get_setup_status`, `save_setup_step`, `get_profile`, `get_profile_template`, `update_profile`, `get_sources`, `update_sources`, `add_source`, `get_filters`, `update_filters`, `get_prompts`, `get_settings`, `update_settings` | free, local |
| **Pflege** | `set_job_status`, `ignore_job`, `add_manual_job` | free, local |
| **Aktionen** (locked) | `start_run`, `stop_run`, `generate_documents`, `generate_cover_letter`, `send_telegram_test`, `enqueue_application` | Anthropic tokens / Telegram / queue |

Prompts (`einrichtung`, `profil_aus_lebenslauf`, `jobs_der_woche`) appear in Claude as ready-made
workflows. `update_profile` is a JSON merge-patch (arrays replace) and, like `update_sources`,
sends the version it read, so a concurrent edit is reported as a conflict instead of overwritten.

**The red button.** The **Aktionen** tools are always listed but refuse until you click
**Kostenpflichtige KI-Aktionen freischalten** (after a confirmation) in
**Einstellungen → MCP-Server**. Unlocked, the assistant may start runs (Anthropic cost per
analyzed job — a large backlog is quickly several euros), generate tailored documents and cover
letters (stronger model, up to 4 calls per click), send Telegram test messages and *prepare*
applications. The same button guards the settings that make every later run cost more or send more
messages: `ANALYZER_MODEL`, `COVER_LETTER_MODEL`, `DOCS_HUMANIZE`, `CRON_SCHEDULE`,
`MIN_DESCRIPTION_CHARS`, `MIN_RELEVANCE_SCORE`, `TELEGRAM_NOTIFICATIONS` and
`EXPIRY_NOTIFICATIONS` — while locked, the assistant can read but not change them (also not
through the wizard, where leaving such a field out counts as a change, since the wizard would reset it). **Wieder sperren** locks it
again; the switch is checked on every call, so it applies immediately. The GUI server refuses
these requests from the MCP process itself (403), not only the MCP tools.

What stays open while locked: sources, filters, profile and the other settings are setup work and
free to change — but the next **scheduled** run acts on them. A long list of new sources or a broad
job-board search means more jobs to analyze. Look over what the assistant changed (it tells you; the server logs
`MCP: …` lines for refused attempts).

**Never exposed** — not even when unlocked, because they stay with you: approving, discarding
or retrying applications (`enqueue_application` also cannot bring back one you discarded; submission always needs your explicit go-ahead in the GUI/Telegram;
`APPLY_DRY_RUN` and the daily caps are untouched), platform credentials, CV upload/delete,
backups and restore, updates, restart, creating/deleting clients, deleting or re-humanizing
documents. The assistant also cannot change `MCP_ALLOW_ACTIONS` itself, nor the auto-apply
settings, login settings (`AUTH_ENABLED`, operator password, `SESSION_SECRET`), `CREDENTIALS_KEY`,
`GUI_PORT`, where alerts go (`TELEGRAM_CHAT_ID`; a Telegram test always goes to the stored chat),
the backup settings (`BACKUP_ENABLED`, `BACKUP_RETENTION_DAYS`) or `ISSUE_REPO`. `list_clients`
gets ids and names only.

**Security notes.** API keys and tokens never go through the chat: `get_settings` /
`get_setup_status` only report *whether* a secret is set, and `update_settings` /
`save_setup_step` refuse secret fields — enter them in the GUI yourself. With `AUTH_ENABLED=true`
set `MCP_API_TOKEN` in Einstellungen (any long random string); the MCP process reads it from
the same `.env` and logs in with it as a bearer token. Every action call is logged in the GUI
server's output (`MCP: …`).

**What the lock is not.** It recognizes the assistant by the header its MCP process sends (or
the `MCP_API_TOKEN`). It reliably limits what the assistant can do *through the MCP tools* — it is
no sandbox against an agent that also has a shell or network access on the same machine: Claude
Code with terminal access could call the GUI's HTTP API directly, or read `.env`, like any other
local program (with `AUTH_ENABLED=false` the GUI trusts every local caller). Give such an agent
only the permissions you would give it anyway.

## Releases (maintainers)

A version tag builds everything — `.github/workflows/release.yml`:

```bash
npm version minor          # bumps package.json, commits, tags v2.3.0
git push --follow-tags
```

Without pushing a tag: bump `version` in `package.json` on `main`, then
**Actions → Release → Run workflow**. That releases the `package.json` version and
creates the tag `v<version>` itself (refused if that version is already released).

1. runs the tests (and fails if the tag doesn't match `package.json`),
2. builds the Docker image for amd64 + arm64 and pushes it to `ghcr.io`,
3. builds the installers on macOS, Windows and Linux runners (`electron-builder`),
4. creates the GitHub release with the installers and the `latest*.yml` files the
   desktop app's updater reads.

The installers are unsigned (macOS is ad-hoc signed so it runs on Apple Silicon).
To sign them later: an Apple Developer ID (+ notarization) and a Windows code-signing
certificate, passed to the `desktop` job as `CSC_LINK` / `CSC_KEY_PASSWORD` secrets;
then drop `identity: "-"` from `electron-builder.yml` and enable in-place updates on
macOS (`NATIVE_INSTALL` in `desktop/updater.js`).

## Backups

The GUI keeps full, self-contained snapshots of the SQLite database (all clients, jobs, and
run history) under `data/backups/` (gitignored). Manage them in **Einstellungen →
Datensicherung**:

- **Automatic daily** — one snapshot per day, created on the first run / GUI start of the day
  (never while a run is in progress — it then follows on the next trigger).
  Controlled by `BACKUP_ENABLED` (default on) and pruned to the newest `BACKUP_RETENTION_DAYS`
  (default 30) dailies.
- **Pre-import safety** — before every restore or database import, the current state is
  snapshotted first, so the operation is always reversible.
- **Manual** — create a snapshot on demand, **download** any snapshot to keep it off-site, or
  **upload** a `.db` file to bring one in.
- **Restore** — replace the live database with a chosen snapshot. It's validated as an intact
  SQLite DB first, and the current state is auto-backed-up beforehand. Refused while a run is
  active (GUI or scheduler). Auto-apply applications come back needing a **fresh approval**:
  a restored *approved* one returns to *Bereit zur Freigabe*, and one caught mid-send is marked
  failed with a note to check the platform — a restore never re-sends an application.

Snapshots are stored read-only and named by type — `jobs-daily-…`, `jobs-manual-…`,
`jobs-preimport-…`, `jobs-upload-…` — and retention only ever prunes old *daily* snapshots.

## Tracking Applications

Each Telegram notification includes a job ID at the bottom. Use it to track where you are in the application process:

```bash
# Mark a job as applied
npm run apply -- abc123def456 applied

# Update when you get an interview
npm run apply -- abc123def456 interview

# Further stages
npm run apply -- abc123def456 offer
npm run apply -- abc123def456 rejected

# Mark a job as not relevant (removes it from Excel, no more notifications)
npm run apply -- ignore abc123def456

# See all tracked applications
npm run apply -- list

# Show help
npm run apply -- help
```

Applied jobs appear at the **top of the Excel file highlighted in blue**, with the application date and current status. The status is stored in the database, so it survives every Excel regeneration. Ignored jobs are removed from the Excel immediately on the next run.

## Tailored CV & Cover Letter

For each job, Claude writes a CV and a cover letter tailored to that posting, rendered as PDF
in your own layout. Everything is per client and lives in the database (backups include it).

### Setup (Profil tab → Bewerbungsunterlagen)

| Part | What it is |
|---|---|
| **Fact base** | Everything about you as Markdown: positions with several phrasing/achievement building blocks each, education, skills, notes for the AI (e.g. the story your career tells). It is the **only source of facts**: the AI picks and rephrases, it never invents numbers, titles, employers, dates or skills. Whatever it would have needed but couldn't find is listed under *Bitte prüfen* next to the document. |
| **Base templates** | The CV and the cover letter as Markdown with a little HTML (header with photo, signature block). The AI keeps this structure, order and length and tailors the content. Your own template counts as checked by you, so its facts may be used like the fact base. Until you save your own, an anonymous example from `templates/` is used. **Vorschau** renders the saved template. |
| **Images** | Photo and signature (PNG/JPEG/WebP). They replace `foto.png` / `unterschrift.png` in the templates. |

Layout comes from `templates/lebenslauf.css` and `templates/anschreiben.css` (A4, print CSS).

The CV layout is tabular: a narrow left column for dates and labels, the content on the right.
Three conventions in the CV template drive it (see `templates/lebenslauf.example.md`):

| Markdown | Renders as |
|---|---|
| `### <span class="zeit">03/2025 – 09/2026</span> Title, Company` + next line `Organisation, Ort` | Date in the left column, bold title, italic organisation line, then the bullets |
| `<div class="tabelle">` around a list of `- **Label** text` (blank lines inside the div) | Label in the left column, text on the right; a nested list under a label gets bullets |
| `<h2 class="neue-seite">…</h2>` | Section starts on a new page |

A template without `<span class="zeit">` keeps the single-column layout.

### In the job window

1. Optional notes for this application (motivation, what to emphasise, salary expectation).
2. Tick **Lebenslauf** and/or **Anschreiben** and click **Unterlagen erstellen**. This runs in
   the background: CV first, then the cover letter (which sees the tailored CV and points to it),
   each followed by the **humanize pass** that strips AI phrasing (`DOCS_HUMANIZE`). The number
   of API calls is shown next to the button — 4 for both documents with humanize.
3. Review the A4 preview. Style notes flag a dash in running text or a leftover `[placeholder]`;
   **Bitte prüfen** above the preview lists missing facts and warns when the PDF is longer than
   two pages (CV) or one page (cover letter).
4. **✎ Bearbeiten** edits the Markdown directly (no AI call), **↻ Humanize** runs one more pass,
   **📋 Text** copies the plain text (for application forms), **⬇ PDF** downloads
   `YYYY-MM-DD_firmenslug_Lebenslauf.pdf`. Every generation is kept as a version.

The AI gets the **full posting** (up to 20,000 characters, cookie banners removed), including the
contact person and application notes at its end. Postings saved by version 2.4.0 or earlier were cut
to 4,000 characters: they are loaded once more from the job's page when you create documents for them.
Career-page postings saved without a location are completed the same way.
If that fails, the AI is told that the text is incomplete. The relevance analysis still sees the first
4,000 characters, so its cost per job does not change.

The **✓ Als beworben markieren** button in the top-right sets the job's status to *applied*
without leaving the window — together with the stored documents that is your application log.

### Importing a Markdown CV repo

If you kept your CV workflow in a separate repo (`profil.md`, `bewerbung/lebenslauf.md`,
`bewerbung/anschreiben.md`, `bewerbung/foto.png`, `bewerbung/unterschrift.png`, `log/index.md`
with Markdown snapshots), import it once:

```bash
npm run import-lebenslauf -- ../Lebenslauf             # into the default client
npm run import-lebenslauf -- ../Lebenslauf --client <id> --force
```

Fact base, templates and images are taken over (existing ones only with `--force`). Each row
of `log/index.md` becomes a manual job with its date and status (*beworben* → applied,
*Gespräch* → interview, *Zusage* → offer, *Absage* → rejected) and its CV / cover-letter
snapshots as documents. Re-running skips what was already imported.

### Plain-text cover letter (CLI)

`src/cover-letter.js` still writes a plain-text letter from the structured profile. Auto-apply
uses it when a job has no tailored cover letter; you can also call it directly with the job ID
from a Telegram notification:

```bash
npm run cover-letter -- abc123def456 > anschreiben.txt
```

## How It Works

1. **Scraper** visits each URL in `config/jobs.json` with a headless Chromium browser. It handles three pagination strategies automatically: href-based page links, "Load more" buttons, and next-button SPAs. For React/SPA sites (Bosch, Zeiss, SAP SuccessFactors, etc.) it intercepts XHR/fetch responses and extracts jobs directly from the API. When a posting reaches it twice under different URLs — the page links its own detail page, the intercepted API the ATS apply link (Rolls-Royce: Workday) — the shared posting ID in both URLs (e.g. `JR6162978`) identifies it as one job (`src/job-identity.js`), so it is fetched and scored once. A bot-protection page on the first load (Akamai *„Access Denied“*, a Cloudflare challenge, HTTP 401/403/429 with no jobs on it) is reported as **blockiert** with the reason instead of *0 Stellen* — and never bypassed. When no selector matches anything on the first page, the scraper looks for links titled like postings (*„… (m/w/d)“*); two of them with the same URL shape (`/stuttgart/<slug>-261113-279979`) become the source's job-URL pattern for that run (`src/job-url-pattern.js`) — the automatic stand-in for a missing `jobUrlPattern`. Links whose whole text is navigation or page chrome — *„Gehe zu Seite 2“*, *„Impressum“*, *„Stellenanzeige merken“*, *„Arbeiten bei …“*, or just the company name — are dropped right there (`src/link-filter.js`), so they never cost a detail-page fetch or a Claude call; the log lists what was dropped per source. Titles are cleaned on the way in (`src/title-cleanup.js`): a leading date (*„30. September 2026Betreuer …“*), a *Neu* badge, a trailing *„Location … Posted on …“* and labelled metadata (*„Einsatzorte: … Unternehmen: …“*) are removed, and a location found there fills the job's location field. A heading inside a job link is preferred over the whole card text. Only patterns that can't be part of a real title are stripped; titles already in the database stay as they are.
2. **Deduplication** — jobs are hashed by URL and skipped if already in the database; a new posting reachable from two configured sources is processed once (a job-board copy first, then the source listed first). Indeed's search snippet stands in as the description only when the detail page fails or comes back too short. A title blocklist (internship, Ausbildung, sales, etc.) filters irrelevant postings before they reach Claude.
3. **Analyzer** sends each new job to Claude with your profile and receives a relevance score (1–10), reasons, concerns, and a one-sentence summary.
4. **Notifier** sends a formatted Telegram message for every relevant job, including the job ID for application tracking. Relevant jobs that were scored earlier but never announced (Telegram was off, the run was stopped) are announced from the stored score and summary — no second Claude call — as long as the posting was still seen within the expiry window, at most 40 alerts per run.
5. **Expiry detection** — jobs that were notified but haven't appeared in any scrape for 72 hours trigger an expiry notification. A source that found **0 jobs** in the run (flagged in the Run tab) is left out: its jobs keep their state until the source lists postings again, so a redesigned career page can't report a whole company's jobs as gone.
6. **Exporter** regenerates `data/relevant_jobs.xlsx` after each run with all relevant jobs, application status, and score-based color coding.
7. **Logging** — each run writes a timestamped log file to `logs/` and prints the elapsed time.

## Excel Export

The spreadsheet (`data/relevant_jobs.xlsx`) is regenerated after every run:

| Column | Content |
|---|---|
| Firma | Company name |
| Ort | Location |
| Jobbezeichnung | Job title |
| Score | Claude relevance score (1–10) |
| Zusammenfassung | One-sentence Claude summary |
| Quelle | Source name from config |
| Gefunden am | Date first scraped |
| URL | Clickable hyperlink |
| ID | Job ID for `npm run apply` |
| Beworben am | Date you marked as applied |
| Status | Beworben / Interview / Angebot / Abgelehnt |

Row colors: 🟦 blue = applied, 🟩 green = score ≥ 8, 🟨 yellow = score ≥ 6, white = score < 6.

## CSV Export

The **Jobs** tab has a **⬇ CSV** button in the toolbar. It downloads exactly the jobs currently
listed — the search box, source/status/score filters and the sort order are all applied to the
file, so what you see is what you get. The download covers the active client only.

Unlike the Excel export (a fixed snapshot regenerated after each run), the CSV carries **every**
field stored for a job, including the full job description:

| Column | Content |
|---|---|
| Jobbezeichnung | Job title |
| Firma | Company name |
| Ort | Location |
| Score | Claude relevance score (1–10) |
| Status | Beworben / Interview / Angebot / Abgelehnt |
| Beworben | Ja / Nein |
| Beworben am | Date + time you marked as applied |
| Quelle | Source name from config |
| Plattform | linkedin / stepstone / indeed (auto-apply platforms) |
| Einfach bewerben | Easy-apply available (Ja / Nein) |
| Auto-Bewerbung | State of the auto-application queue |
| Gefunden am | When first scraped |
| Analysiert am | When Claude scored it |
| Zuletzt gesehen | Last scrape that still listed the posting |
| Abgelaufen | Posting no longer online (Ja / Nein) |
| Zusammenfassung | One-sentence Claude summary |
| URL | Link to the posting |
| ID | Job ID for `npm run apply` |
| Beschreibung | Full job description text (up to 20,000 characters) |

Format notes: UTF-8 **with BOM** and **semicolon**-separated, so a double-click opens it in a
German/European Excel with umlauts intact. Fields containing separators, quotes or line breaks
are quoted per RFC 4180; values starting with `=`, `+`, `-` or `@` get a leading tab so Excel
treats them as text rather than a formula. Headers and labels follow the GUI language (de/en).

The endpoint behind the button is `GET /api/jobs/export.csv`, which accepts the same filters as
the toolbar: `q`, `source`, `status`, `minScore`, `sort`, plus `clientId` and `lang`.

## Database

Jobs are stored in `data/jobs.db` (SQLite). The `clients` table holds one row per tenant
(profile/sources/filters/prompts as JSON + Telegram chat id); `jobs` and `runs` carry a
`client_id`, and `jobs` is keyed by the composite `(client_id, id)` so the same posting can be
tracked independently per client. Inspect with any SQLite client:

```bash
sqlite3 data/jobs.db "SELECT title, company, score, status, scraped_at FROM jobs WHERE client_id='default' AND relevant=1 ORDER BY score DESC LIMIT 20;"
```

Key `jobs` columns: `client_id`, `id`, `title`, `company`, `url`, `location`, `source`, `relevant`, `score`, `summary`, `notified`, `expired`, `applied`, `applied_at`, `status`, `scraped_at`, `last_seen_at`.

Tailored documents live in `documents` (one row per version: `client_id`, `job_id`, `kind` = `cv`/`cover`, `markdown`, missing facts); photo and signature in `client_assets`; the fact base and base templates in the `clients` columns `factbase_md`, `cv_template_md`, `cover_template_md`. Manually added jobs have `source = 'Manuell'` and an id starting with `manual:` (`import:` for the CV-repo import).

> The schema migrates automatically on first open of the new code (adds `client_id`, rebuilds the
> `jobs` primary key, creates the default client). `npm run migrate` additionally imports your
> existing `config/*.json` into that default client.

## License

Licensed under the [GNU General Public License v3.0](LICENSE) or later. You may use, modify, and redistribute it, provided derivative works remain under the GPL.
