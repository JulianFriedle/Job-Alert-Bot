import './env.js';
import http from 'http';
import { readFile, writeFile, stat } from 'fs/promises';
import { createReadStream, createWriteStream, readFileSync, existsSync, mkdirSync, rmSync, renameSync } from 'fs';
import { spawn, execFile } from 'child_process';
import cron from 'node-cron';
import crypto from 'crypto';
import path from 'path';

import {
  getRelevantJobs, getRelevantJobsDetailed, getJobById, setApplicationStatus,
  clearApplicationStatus, markIrrelevant,
  getCombinedRunOverview, getAllTimeBySource, getApplicationActivity,
  getAppliedByCompany, getStatusBreakdown, getRunHistory, getRecentRuns, getTotals,
  getRunSourceReport,
  getClients, getClient, createClient, updateClient, deleteClient,
  DEFAULT_CLIENT_ID,
} from './database.js';
import {
  createBackup, listBackups, resolveBackupPath, ingestUpload,
  maybeRunDailyBackup, isDailyEnabled, retentionDays, BACKUP_DIR,
} from './backup.js';
import { restoreFromBackup, getRecentJobsForFilterPreview, getRunLock } from './database.js';
import { generateCoverLetter } from './cover-letter.js';
import { versionOf, isStale, CONFLICT_ERROR } from './config-version.js';
import { previewFilters } from './filters.js';
import { DEFAULT_ANALYZER_MODEL, DEFAULT_WRITER_MODEL, listAvailableModels } from './models.js';
import { buildJobsCsv, filterJobs, csvFileName } from './csv-export.js';
import { sendTelegramTest } from './notifier.js';
import { handleSetupApi, STEPS as SETUP_STEPS } from './setup.js';
import {
  MCP_HEADER, ACTIONS_REFUSAL, FORBIDDEN_REFUSAL, COST_SETTING_REFUSAL,
  isMcpActionRoute, isMcpForbiddenRoute, mcpActionsEnabled, settingsRefusal, costFieldsInStepBody,
  pinGuardedStepFields,
  secretFieldsInStepBody, redactSetupSecrets,
} from './mcp-policy.js';
import { mcpLaunchCommand } from './mcp-tools.js';
import { isCrossSiteWrite, isAllowedHost, hostOf } from './request-guard.js';
import { DEFAULT_PROMPTS, PROMPT_FIELDS, minimizePromptOverrides } from './prompts.js';
import {
  getProfile, getSources, getFilters, getPrompts, adoptEnvTelegramChat, syncDefaultClientTelegram,
} from './client-config.js';
import { PLATFORM_TYPES } from './scrapers/index.js';
import { buildSourceReport, buildIssueUrl, issueRepo } from './source-report.js';
import {
  PLATFORMS, isCredentialsKeySet, listCredentialStatus,
  setPlatformCredentials, deletePlatformCredentials,
} from './credentials.js';
import { sessionPath, getAuthenticatedContext } from './platform-login.js';
import { APP_ROOT, DATA_HOME, DATA_DIR, ENV_FILE, IS_DESKTOP } from './paths.js';
import { launchPlatformBrowser, isApplyDryRun } from './scrapers/browser.js';
import { parseQuestions, applyAnswer, unansweredRequired } from './questions.js';
import {
  createApplication, getApplications, getApplicationById, getApplicationEvents,
  updateApplication, claimApplication, closeTelegramPromptsForApplication,
  createManualJob, getDocumentKindsByJob, getDocumentsForJob, getDocument, updateDocument,
  deleteDocument, getClientAssets, getClientAsset, listClientAssets, setClientAsset, deleteClientAsset,
} from './database.js';
import {
  startGeneration, getGenerationStatus, rehumanizeDocument, humanizeEnabled,
  getTemplate, documentCss, TEMPLATE_COLUMN,
} from './application-docs.js';
import {
  renderDocumentHtml, lintDocument, documentFileName, toPlainText, ASSET_NAMES, ASSET_MIME, DOC_KINDS,
} from './markdown-doc.js';
import { renderPdf } from './pdf.js';

// ROOT = the code (read-only when installed); writable state lives under the
// paths from paths.js. ENV_FILE honours ENV_FILE_PATH, so a sandbox instance
// (scripts/operator-sandbox.js) never writes the operator's real .env.
const ROOT = APP_ROOT;
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = process.env.GUI_PORT || 3000;
// Empty = all interfaces (as before). The desktop app binds to 127.0.0.1 so the
// GUI is never reachable from the local network.
const HOST = (process.env.GUI_HOST || '').trim() || undefined;

// App version shown in the GUI footer — read once from package.json (maintained
// manually). Falls back to an empty string if it can't be read.
const APP_VERSION = (() => {
  try { return JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf-8')).version || ''; }
  catch { return ''; }
})();

// ── Operator authentication ─────────────────────────────────────────────────
// Disabled by default (private/localhost). On the SaaS deployment set
// AUTH_ENABLED=true; the operator logs in with OPERATOR_USER + password. A signed,
// stateless cookie carries the session. This sits *behind* NGINX/Authelia as a
// second layer — the app never trusts the network alone.
const AUTH_ENABLED = ['true', '1', 'on', 'yes'].includes(
  String(process.env.AUTH_ENABLED || '').trim().toLowerCase()
);
const OPERATOR_USER = process.env.OPERATOR_USER || 'admin';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12h

// Multi-tenant clients UI. Off by default → a private/single-user install sees no
// client management at all (the app still operates on the default client behind
// the scenes). Read at request time so the Einstellungen toggle takes effect on
// the next page load, without restarting the service.
function clientsEnabled() {
  return ['true', '1', 'on', 'yes'].includes(
    String(process.env.CLIENTS_ENABLED || '').trim().toLowerCase()
  );
}
// Stable across restarts when SESSION_SECRET is set; otherwise random (sessions
// drop on restart, which is acceptable for a single operator).
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

function b64url(buf) { return Buffer.from(buf).toString('base64url'); }

function signSession(payload) {
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifySession(token) {
  if (!token || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf-8'));
    if (!payload.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch { return null; }
}

// Verify a password against OPERATOR_PASSWORD_HASH (scrypt$salt$hash) or, as a
// convenience for self-host, plaintext OPERATOR_PASSWORD.
function verifyPassword(password) {
  const hash = process.env.OPERATOR_PASSWORD_HASH;
  if (hash && hash.startsWith('scrypt$')) {
    const [, saltHex, keyHex] = hash.split('$');
    try {
      const derived = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 32);
      const expected = Buffer.from(keyHex, 'hex');
      return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
    } catch { return false; }
  }
  const plain = process.env.OPERATOR_PASSWORD;
  if (plain) return password === plain;
  return false;
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    // decodeURIComponent throws on malformed input (e.g. "junk=%") — a broken
    // cookie must not turn every request into a 500.
    try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); }
    catch { /* skip malformed cookie */ }
  }
  return out;
}

// ── Requests from other websites ─────────────────────────────────────────────
// Without a login (the default) the browser is the only thing between any web
// page the user has open and this API: a page could simply POST to
// http://localhost:3000/api/run and start a paid run. Two checks close that:
//
// 1. A state-changing request must come from this GUI's own pages. Browsers
//    say where a request comes from (Sec-Fetch-Site, Origin) and a page cannot
//    forge either. Requests without both — curl, the MCP server, the desktop
//    shell — are not browsers and pass.
// 2. Without a login, the Host header must be a name this install can really
//    have. That stops DNS rebinding, where a foreign domain is pointed at
//    127.0.0.1 and thereby becomes "same origin". With AUTH_ENABLED the session
//    cookie does that job: it is bound to the real host name.
// Both checks are pure and live in request-guard.js.

// The MCP server (src/mcp-server.js) authenticates with a static bearer token
// (MCP_API_TOKEN) instead of a login cookie. Read at request time so a token
// saved in Einstellungen applies immediately.
function hasValidBearer(req) {
  const token = process.env.MCP_API_TOKEN;
  const header = String(req.headers.authorization || '');
  if (!token || !header.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice(7).trim());
  const want = Buffer.from(token);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

function isAuthenticated(req) {
  if (!AUTH_ENABLED) return true;
  return Boolean(verifySession(parseCookies(req).session)) || hasValidBearer(req);
}

// Whether the session cookie should carry the `Secure` flag (browser only sends
// it over HTTPS). Explicit override via SESSION_COOKIE_SECURE; otherwise auto:
// on when reached over HTTPS (X-Forwarded-Proto from the TLS proxy) or via a real
// hostname, off for localhost so the local sandbox keeps working over plain HTTP.
function cookieIsSecure(req) {
  const override = String(process.env.SESSION_COOKIE_SECURE || '').trim().toLowerCase();
  if (['true', '1', 'on', 'yes'].includes(override)) return true;
  if (['false', '0', 'off', 'no'].includes(override)) return false;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  if (proto) return proto === 'https';
  return !/^(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(String(req.headers.host || ''));
}

// Build a session Set-Cookie header with consistent, hardened flags.
function sessionCookie(value, maxAgeSec, req) {
  const flags = ['HttpOnly'];
  if (cookieIsSecure(req)) flags.push('Secure');
  flags.push('SameSite=Lax', 'Path=/', `Max-Age=${maxAgeSec}`);
  return `session=${value}; ${flags.join('; ')}`;
}

// ── Settings schema ─────────────────────────────────────────────────────────
// Single source of truth for every variable shown in the GUI "Einstellungen" tab.
// type: 'secret' (never sent to the browser), 'text', or 'int'.
const SETTINGS_SCHEMA = [
  { key: 'ANTHROPIC_API_KEY', group: 'Schlüssel & Telegram', label: 'Anthropic API Key', type: 'secret', required: true,
    help: 'API-Schlüssel von console.anthropic.com' },
  { key: 'TELEGRAM_BOT_TOKEN', group: 'Schlüssel & Telegram', label: 'Telegram Bot Token', type: 'secret',
    help: 'Bot-Token von @BotFather (optional – leer lassen, wenn Telegram nicht genutzt wird)' },
  { key: 'TELEGRAM_CHAT_ID', group: 'Schlüssel & Telegram', label: 'Telegram Chat ID', type: 'secret',
    help: 'Deine Chat-ID für Benachrichtigungen (optional)' },
  { key: 'TELEGRAM_NOTIFICATIONS', group: 'Schlüssel & Telegram', label: 'Telegram aktiv', type: 'text', default: 'on',
    help: "Auf 'off' setzen, um Telegram-Benachrichtigungen abzuschalten – relevante Jobs bleiben in der GUI sichtbar" },
  { key: 'EXPIRY_NOTIFICATIONS', group: 'Schlüssel & Telegram', label: 'Ablauf-Benachrichtigungen', type: 'text', default: 'on',
    help: "Auf 'off' setzen, um keine Telegram-Nachrichten für ausgelaufene Jobs zu senden – neue Jobs werden weiterhin gemeldet" },

  { key: 'ANALYZER_MODEL', group: 'KI-Modelle', label: 'Analyse-Modell', type: 'text', default: DEFAULT_ANALYZER_MODEL, models: true,
    help: 'Claude-Modell zur Relevanz-Bewertung (günstig/schnell empfohlen)' },
  { key: 'COVER_LETTER_MODEL', group: 'KI-Modelle', label: 'Anschreiben-Modell', type: 'text', default: DEFAULT_WRITER_MODEL, models: true,
    help: 'Claude-Modell für Anschreiben und angepasste Lebensläufe (stärkeres Modell empfohlen)' },
  { key: 'DOCS_HUMANIZE', group: 'KI-Modelle', label: 'Humanize-Durchgang', type: 'bool', default: 'true',
    help: 'An = Lebenslauf und Anschreiben laufen nach dem Erstellen durch einen zweiten KI-Durchgang, der KI-Floskeln entfernt. Natürlicher, kostet aber einen zusätzlichen Aufruf pro Dokument.' },

  { key: 'MIN_RELEVANCE_SCORE', group: 'Analyse & Filter', label: 'Min. Relevanz-Score', type: 'int', default: '4', min: 1, max: 10,
    help: 'Mindest-Score (1–10), ab dem ein Job als relevant gilt' },
  { key: 'MIN_DESCRIPTION_CHARS', group: 'Analyse & Filter', label: 'Min. Beschreibungslänge', type: 'int', default: '300', min: 0, max: 4000,
    help: 'Stellen mit kürzerer Beschreibung (Cookie-Banner, Fehlerseite) gehen nicht an die KI, sondern werden in den nächsten Läufen bis zu zweimal neu abgerufen und danach als „Beschreibung fehlt“ abgelegt. 0 = aus' },
  { key: 'EXPIRY_THRESHOLD_HOURS', group: 'Analyse & Filter', label: 'Ablauf-Schwelle (Std.)', type: 'int', default: '72', min: 1, max: 8760,
    help: 'Stunden ohne erneute Sichtung, bis ein gemeldeter Job als abgelaufen markiert wird' },

  { key: 'ANALYSIS_CONCURRENCY', group: 'Performance', label: 'Analyse-Parallelität', type: 'int', default: '2', min: 1, max: 20,
    help: 'Parallele Claude-Analysen (vorsichtig erhöhen – Rate-Limits)' },
  { key: 'SCRAPE_CONCURRENCY', group: 'Performance', label: 'Scraper-Parallelität', type: 'int', default: '4', min: 1, max: 20,
    help: 'Parallele Browser-Worker beim Scrapen (je ein eigener Browser)' },
  { key: 'DESC_CONCURRENCY', group: 'Performance', label: 'Beschreibungs-Parallelität', type: 'int', default: '8', min: 1, max: 40,
    help: 'Parallele Tabs beim Laden der Stellenbeschreibungen. Die Anfragen werden über die Websites verteilt – egal wie hoch der Wert, jede einzelne Website bekommt immer nur eine Anfrage zur Zeit.' },
  { key: 'DESC_HOST_GAP_MS', group: 'Performance', label: 'Pause pro Website (ms)', type: 'int', default: '1500', min: 0, max: 60000,
    help: 'Mindestabstand zwischen zwei Anfragen an dieselbe Website (plus Zufallsanteil). Dieser Wert schützt vor Bot-Erkennung – bei Blockaden diesen erhöhen, nicht die Parallelität senken.' },

  { key: 'CRON_SCHEDULE', group: 'Server', label: 'Zeitplan (Cron)', type: 'text', default: '0 * * * *',
    help: 'node-cron Ausdruck. Standard: stündlich zur vollen Stunde' },
  { key: 'GUI_PORT', group: 'Server', label: 'GUI-Port', type: 'int', default: '3000', min: 1, max: 65535,
    help: 'Port der Weboberfläche (Neustart der GUI nötig)' },
  { key: 'GUI_ALLOWED_HOSTS', group: 'Server', label: 'Erlaubte Hostnamen', type: 'text',
    help: 'Nur nötig, wenn die GUI ohne Login über einen eigenen Domainnamen aufgerufen wird (z. B. jobs.example.com): kommagetrennte Liste der Namen. localhost, IP-Adressen, Namen ohne Punkt und .local/.lan/.internal sind immer erlaubt. Schützt davor, dass fremde Webseiten die GUI ansprechen.' },
  { key: 'ISSUE_REPO', group: 'Server', label: 'GitHub-Repo für Problemmeldungen', type: 'text', default: 'JulianFriedle/Job-Alert-Bot',
    help: 'Ziel der Schaltfläche „Problem melden“ bei fehlerhaften Quellen im Lauf-Tab (Format: owner/repo). Nur bei einem eigenen Fork ändern.' },

  { key: 'BACKUP_ENABLED', group: 'Datensicherung', label: 'Tägliches Backup', type: 'bool', default: 'true',
    help: 'Erstellt einmal pro Tag automatisch eine Sicherung der Datenbank (auch ohne aktiven Lauf). Manuelle Sicherung, Import, Download und Upload bleiben unabhängig davon verfügbar.' },
  { key: 'BACKUP_RETENTION_DAYS', group: 'Datensicherung', label: 'Aufbewahrung (Tage)', type: 'int', default: '30', min: 1, max: 3650,
    help: 'So viele tägliche Sicherungen werden behalten, ältere werden automatisch gelöscht. Manuelle, hochgeladene und Vor-Import-Sicherungen bleiben immer erhalten.' },

  { key: 'CLIENTS_ENABLED', group: 'Klienten (Mehrbenutzer)', label: 'Klienten-Verwaltung anzeigen', type: 'bool', default: 'false',
    help: 'Blendet die Mehrbenutzer-Verwaltung ein (Klienten-Tab und Klienten-Auswahl oben rechts). Für die private Nutzung aus lassen. Seite neu laden, damit die Änderung greift.' },

  { key: 'AUTO_APPLY_ENABLED', group: 'Auto-Bewerbung', label: 'Auto-Bewerbung aktiv', type: 'bool', default: 'false',
    help: 'Globaler Schalter für das automatische Bewerben (Einfach bewerben / Easy Apply). Aus = es wird nie etwas versendet.' },
  { key: 'CREDENTIALS_KEY', group: 'Auto-Bewerbung', label: 'Verschlüsselungs-Schlüssel', type: 'secret',
    help: 'Schlüssel (64 Hex-Zeichen) zum Verschlüsseln der Plattform-Zugangsdaten. Erzeugen mit: npm run generate-credentials-key. Achtung: bei Änderung müssen alle Zugangsdaten neu eingegeben werden.' },
  { key: 'APPLY_DRY_RUN', group: 'Auto-Bewerbung', label: 'Probelauf (Dry-Run)', type: 'bool', default: 'true',
    help: 'An = Bewerbungen werden vollständig vorbereitet und ausgefüllt, aber NICHT abgesendet (Screenshot statt Klick). Zum Testen anlassen.' },
  { key: 'APPLY_DAILY_CAP', group: 'Auto-Bewerbung', label: 'Max. Bewerbungen/Tag', type: 'int', default: '10', min: 0, max: 100,
    help: 'Obergrenze versendeter Bewerbungen pro Klient, Plattform und Tag (LinkedIn/Indeed intern zusätzlich auf 5 begrenzt).' },
  { key: 'APPLY_COOLDOWN_MINUTES', group: 'Auto-Bewerbung', label: 'Pause zwischen Bewerbungen (Min.)', type: 'int', default: '15', min: 1, max: 720,
    help: 'Mindestabstand zwischen zwei versendeten Bewerbungen auf derselben Plattform.' },
  { key: 'APPLY_HEADFUL', group: 'Auto-Bewerbung', label: 'Browser sichtbar', type: 'bool', default: 'false',
    help: 'An = der Bewerbungs-Browser öffnet sichtbar (für den ersten Login / 2FA nötig). Nur auf einem Rechner mit Bildschirm sinnvoll.' },

  { key: 'AUTH_ENABLED', group: 'Sicherheit (SaaS)', label: 'Login aktiv', type: 'text', default: 'false',
    help: "Auf 'true' setzen, um das Betreiber-Login zu aktivieren (SaaS). Privat/localhost: 'false'. Neustart nötig." },
  { key: 'OPERATOR_USER', group: 'Sicherheit (SaaS)', label: 'Betreiber-Benutzer', type: 'text', default: 'admin',
    help: 'Benutzername für das GUI-Login (nur bei aktiviertem Login)' },
  { key: 'OPERATOR_PASSWORD_HASH', group: 'Sicherheit (SaaS)', label: 'Passwort-Hash', type: 'secret',
    help: 'scrypt-Hash des Betreiber-Passworts. Erzeugen mit: npm run hash-password -- "<passwort>"' },
  { key: 'SESSION_SECRET', group: 'Sicherheit (SaaS)', label: 'Session-Secret', type: 'secret',
    help: 'Zufälliger String zum Signieren der Login-Sitzungen (sonst bei jedem Neustart neu → Logout). Neustart nötig.' },

  { key: 'MCP_ALLOW_ACTIONS', group: 'MCP-Server (KI-Assistent)', label: 'Kostenpflichtige KI-Aktionen', type: 'danger', default: 'false',
    help: 'Gesperrt: Der KI-Assistent (Claude Desktop / Claude Code über MCP) kann Jobs, Läufe, Profil und Einstellungen lesen und pflegen, aber nichts auslösen, das Geld kostet oder nach außen wirkt. Freigeschaltet darf er Läufe starten (Anthropic-Kosten pro Job), Unterlagen und Anschreiben erstellen, Telegram-Nachrichten senden, Bewerbungen vorbereiten sowie Modelle, Zeitplan, Relevanz-Schwellen und Telegram-Benachrichtigungen ändern. Abgesendet wird nie ohne deine Freigabe.' },
  { key: 'MCP_API_TOKEN', group: 'MCP-Server (KI-Assistent)', label: 'MCP-Zugangstoken', type: 'secret',
    help: 'Nur nötig, wenn das Login aktiv ist (AUTH_ENABLED): Der MCP-Server meldet sich damit an der GUI an. Beliebiger langer Zufallsstring; derselbe Wert muss in der MCP-Konfiguration als MCP_API_TOKEN stehen.' },
];
const SCHEMA_BY_KEY = Object.fromEntries(SETTINGS_SCHEMA.map(s => [s.key, s]));

// Parse a .env file into { KEY: value }, ignoring comments and blank lines.
function parseEnvFile(raw) {
  const out = {};
  for (const line of raw.split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let val = m[2].trim();
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"'))
      val = val.slice(1, -1).replace(/\\"/g, '"');   // undo envQuote's \" escaping
    else if (val.length >= 2 && val.startsWith("'") && val.endsWith("'"))
      val = val.slice(1, -1);
    out[m[1]] = val;
  }
  return out;
}

async function readEnvMap() {
  try { return parseEnvFile(await readFile(ENV_FILE, 'utf-8')); }
  catch { return {}; }
}

function envQuote(v) {
  return /[\s#"'=]/.test(v) ? `"${String(v).replace(/"/g, '\\"')}"` : v;
}

// Rebuild a tidy, grouped, commented .env from a { KEY: value } map.
// Unknown keys (added by hand) are preserved in a trailing section.
function buildEnvFile(values) {
  const groups = [...new Set(SETTINGS_SCHEMA.map(s => s.group))];
  let out = '# Verwaltet über den Einstellungen-Tab der Job-Alert-GUI.\n# Kann auch von Hand bearbeitet werden.\n\n';
  for (const g of groups) {
    out += `# ── ${g} ${'─'.repeat(Math.max(2, 56 - g.length))}\n`;
    for (const s of SETTINGS_SCHEMA.filter(x => x.group === g)) {
      out += `# ${s.help}\n`;
      const v = values[s.key];
      if (v == null || v === '') out += `# ${s.key}=${s.default ?? ''}\n`;
      else out += `${s.key}=${envQuote(v)}\n`;
    }
    out += '\n';
  }
  const known = new Set(SETTINGS_SCHEMA.map(s => s.key));
  const extras = Object.entries(values).filter(([k, v]) => !known.has(k) && v != null && v !== '');
  if (extras.length) {
    out += '# ── Weitere ──────────────────────────────────────────────\n';
    for (const [k, v] of extras) out += `${k}=${envQuote(v)}\n`;
    out += '\n';
  }
  return out;
}

function log(msg) {
  console.log(`[${new Date().toISOString()}] [server] ${msg}`);
}

const VALID_STATUSES = ['applied', 'interview', 'offer', 'rejected'];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'text/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
};

// ── In-memory state for the "run" feature ──────────────────────────────────
// A single child `node index.js --once` process at a time. Its stdout/stderr is
// buffered (capped) and broadcast to any connected Server-Sent-Events clients.
const run = {
  active: false,
  startedAt: null,
  logs: [],            // capped ring buffer of log lines
  clients: new Set(),  // SSE response objects
  child: null,         // the spawned `node index.js --once` process
  stopping: false,     // SIGTERM sent, waiting for the graceful wind-down
  killTimer: null,     // SIGKILL fallback
};
const LOG_CAP = 800;

// How long a stopped run may take to wind down before we kill its process group.
// The pipeline checks for the abort between sources/pages, and the slowest single
// step is a page load with a 30s Playwright timeout.
const STOP_GRACE_MS = Number(process.env.RUN_STOP_GRACE_MS) || 45_000;

function pushLog(line) {
  run.logs.push(line);
  if (run.logs.length > LOG_CAP) run.logs.shift();
  broadcast('log', line);
}

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of run.clients) res.write(payload);
}

function startRun(clientId) {
  if (run.active) return false;
  run.active = true;
  run.stopping = false;
  run.startedAt = new Date().toISOString();
  run.logs = [];
  broadcast('status', { active: true, startedAt: run.startedAt, stopping: false });

  // Scope the run to one client when given, otherwise run all enabled clients.
  const args = ['index.js', '--once'];
  if (clientId) args.push('--client', clientId);
  // detached → the child leads its own process group, so a hard stop can signal
  // the whole tree (`-pid`) and take Playwright's chromium children with it.
  // process.execPath rather than 'node': the desktop app has no node on PATH and
  // runs us on its own bundled runtime (ELECTRON_RUN_AS_NODE, inherited by env).
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: process.env,
    detached: true,
    windowsHide: true,
    // The IPC channel carries the stop request on Windows (see stopRun).
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  run.child = child;

  const onData = (buf) => {
    for (const line of buf.toString().split('\n')) {
      if (line.trim().length) pushLog(line);
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);

  child.on('close', (code, signal) => {
    const wasStopping = run.stopping;
    clearRunProcess();
    pushLog(wasStopping
      ? `— Lauf abgebrochen (${signal || `exit code ${code}`}) —`
      : `— Lauf beendet (exit code ${code}) —`);
    broadcast('status', { active: false, stopping: false, exitCode: code, aborted: wasStopping });
  });
  child.on('error', (err) => {
    clearRunProcess();
    pushLog(`FEHLER beim Starten: ${err.message}`);
    broadcast('status', { active: false, stopping: false, error: err.message });
  });

  return true;
}

function clearRunProcess() {
  clearTimeout(run.killTimer);
  run.killTimer = null;
  run.active = false;
  run.stopping = false;
  run.child = null;
}

// Signal the whole process group when possible so chromium children go too.
// Falls back to the single process if the group is already gone.
function signalRun(signal) {
  const child = run.child;
  if (!child || child.exitCode !== null || child.signalCode !== null) return false;
  // Windows has no process groups to signal: take the tree down with taskkill,
  // or Playwright's chromium children would be left behind.
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
    return true;
  }
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch {
    try { return child.kill(signal); } catch { return false; }
  }
}

// Ask the run to wind down. POSIX: SIGTERM, which the child handles. Windows
// has no signals — child.kill('SIGTERM') would end the process on the spot,
// skipping the save and the WAL checkpoint — so the request goes over the IPC
// channel instead (run-control.js listens for it).
function requestRunStop(child) {
  if (process.platform === 'win32' && child.connected) {
    try { child.send({ type: 'abort' }); return; } catch { /* channel gone — fall through */ }
  }
  try { child.kill('SIGTERM'); } catch { /* already gone */ }
}

// Ask a running pipeline to stop. SIGTERM first: the child flips its abort flag
// and unwinds at the next loop boundary, closing browsers and checkpointing the
// DB on the way out. If it hasn't exited within the grace window, SIGKILL the
// group so nothing is left behind.
function stopRun() {
  if (!run.active || !run.child) return { stopped: false, reason: 'idle' };
  if (run.stopping) return { stopped: true, already: true };

  run.stopping = true;
  pushLog('— Abbruch angefordert — laufende Schritte werden sauber beendet… —');
  broadcast('status', { active: true, startedAt: run.startedAt, stopping: true });

  // SIGTERM only the child itself: it has a handler that winds the pipeline down
  // gracefully, and its chromium children exit with their browser.close().
  requestRunStop(run.child);

  run.killTimer = setTimeout(() => {
    if (!run.active || !run.child) return;
    pushLog(`— Lauf reagiert nicht nach ${Math.round(STOP_GRACE_MS / 1000)}s — erzwinge Abbruch (SIGKILL) —`);
    signalRun('SIGKILL');
  }, STOP_GRACE_MS);
  run.killTimer.unref?.();

  return { stopped: true };
}

// ── Helpers ────────────────────────────────────────────────────────────────
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

// Raw request body as a Buffer (image uploads). Rejects past maxBytes.
function readBuffer(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) { reject(new Error('Datei zu groß.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Document previews contain HTML the model wrote. They are served with a CSP
// that allows no scripts and no network (inline CSS + data: images only) and are
// shown in a sandboxed iframe, so nothing in them can act on the GUI's origin.
const PREVIEW_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

// API shape of a stored document: parsed missing-facts list + lint findings.
function documentDto(doc) {
  let missing = [];
  try { missing = JSON.parse(doc.missing_json || '[]'); } catch { /* keep empty */ }
  return {
    id: doc.id, job_id: doc.job_id, kind: doc.kind, markdown: doc.markdown, notes: doc.notes,
    humanized: !!doc.humanized, edited: !!doc.edited, created_at: doc.created_at, updated_at: doc.updated_at,
    missing, lint: lintDocument(doc.markdown), text: toPlainText(doc.markdown),
  };
}

function docTitle(job, kind) {
  return `${kind === 'cv' ? 'Lebenslauf' : 'Anschreiben'}${job?.company ? ' – ' + job.company : ''}`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 5_000_000) reject(new Error('Body too large'));
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

// Stream a raw request body straight to a file (for binary backup uploads — the DB
// can be tens of MB, far past readBody's string/5 MB limit). Aborts and cleans up
// if the upload exceeds maxBytes.
function streamToFile(req, destPath, maxBytes = 200_000_000) {
  return new Promise((resolve, reject) => {
    const out = createWriteStream(destPath);
    let size = 0;
    let aborted = false;
    const fail = (err) => {
      if (aborted) return;
      aborted = true;
      out.destroy();
      import('fs').then(({ rmSync }) => { try { rmSync(destPath, { force: true }); } catch { /* ignore */ } });
      reject(err);
    };
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) { fail(new Error('Upload zu groß.')); req.destroy(); }
    });
    req.on('error', fail);
    out.on('error', fail);
    out.on('finish', () => { if (!aborted) resolve(size); });
    req.pipe(out);
  });
}

// Resolve the active client from a request's ?clientId= (defaulting to the
// single-user default client). Returns null when the id is unknown.
function resolveClientId(url) {
  const id = url.searchParams.get('clientId') || DEFAULT_CLIENT_ID;
  return getClient(id) ? id : null;
}

// Run a git command in the project root and capture its output. Resolves with
// { code, out } where `out` is combined stdout+stderr (never rejects on a
// non-zero exit — callers inspect `code`).
function git(args) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn('git', args, { cwd: ROOT });
    } catch (err) {
      return resolve({ code: -1, out: `git konnte nicht gestartet werden: ${err.message}` });
    }
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', (err) => resolve({ code: -1, out: `git konnte nicht gestartet werden: ${err.message}` }));
    child.on('close', (code) => resolve({ code: code ?? -1, out: out.trim() }));
  });
}

async function serveStatic(req, res, urlPath) {
  // Map "/" → index.html; prevent path traversal
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error('not a file');
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    createReadStream(filePath).pipe(res);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }
}

// ── MCP (AI assistant) ──────────────────────────────────────────────────────
// Requests from src/mcp-server.js carry the MCP header (or the MCP bearer token).
// They are subject to the rules in mcp-policy.js: action routes need the red
// button (MCP_ALLOW_ACTIONS, read at request time), some routes are never
// reachable, and protected settings cannot be written.
let mcpEndpointUrl = '';

function mcpActionLabel(pathname) {
  if (pathname === '/api/run') return 'Lauf gestartet';
  if (pathname === '/api/run/stop') return 'Lauf-Stopp angefordert';
  if (/\/documents$/.test(pathname)) return 'Unterlagen-Erstellung gestartet';
  if (/\/cover-letter$/.test(pathname)) return 'Anschreiben erzeugt';
  if (/telegram-test$/.test(pathname)) return 'Telegram-Testnachricht gesendet';
  if (pathname === '/api/applications') return 'Bewerbung vorbereitet';
  return 'Aktion ausgeführt';
}

function shellQuote(v) {
  if (/^[A-Za-z0-9_@%+=:,./\\-]+$/.test(v)) return v;
  // cmd.exe / PowerShell don't know single quotes ("C:\Program Files\…").
  if (process.platform === 'win32') return `"${String(v).replace(/"/g, '\\"')}"`;
  return `'${String(v).replace(/'/g, `'\\''`)}'`;
}

// Ready-to-paste connection snippets for Claude Desktop and Claude Code.
function mcpLaunchInfo() {
  const scriptPath = path.join(ROOT, 'src', 'mcp-server.js');
  // APP_DATA_DIR makes src/env.js read the right .env (and paths.js the right
  // data folder) no matter which working directory the client starts us in.
  const env = {};
  if (IS_DESKTOP) env.ELECTRON_RUN_AS_NODE = '1';
  env.APP_DATA_DIR = DATA_HOME;
  if (process.env.ENV_FILE_PATH) env.ENV_FILE_PATH = process.env.ENV_FILE_PATH;
  const { command, args } = mcpLaunchCommand({ execPath: process.execPath, scriptPath });
  const entry = { command, args, env };
  const envFlags = Object.entries(env).map(([k, v]) => `-e ${k}=${shellQuote(v)}`).join(' ');
  return {
    desktopConfig: { mcpServers: { 'job-alert': entry } },
    claudeCodeCommand: `claude mcp add job-alert ${envFlags} -- ${[command, ...args].map(shellQuote).join(' ')}`,
  };
}

// ── Router ───────────────────────────────────────────────────────────────--
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const { pathname } = url;
  const method = req.method;

  try {
    // ---- API ----
    if (pathname.startsWith('/api/')) {

      // ---- Only this GUI's own pages may talk to the API (see above) ----
      if (!AUTH_ENABLED && !isAllowedHost(req.headers.host)) {
        log(`Anfrage abgelehnt – unbekannter Hostname "${req.headers.host}" (GUI_ALLOWED_HOSTS).`);
        return sendJson(res, 403, { error: `Hostname "${hostOf(req.headers.host)}" ist nicht freigegeben. Unter Einstellungen → Server → „Erlaubte Hostnamen“ (GUI_ALLOWED_HOSTS) eintragen.` });
      }
      if (isCrossSiteWrite(method, req.headers)) {
        log(`Anfrage abgelehnt – ${method} ${pathname} kam von einer anderen Website (${req.headers.origin || 'unbekannt'}).`);
        return sendJson(res, 403, { error: 'Anfrage von einer anderen Website abgelehnt.' });
      }

      // ---- Auth (always reachable) ----
      // GET /api/auth/status — lets the SPA decide whether to show the login screen
      if (method === 'GET' && pathname === '/api/auth/status') {
        return sendJson(res, 200, {
          authEnabled: AUTH_ENABLED,
          authenticated: isAuthenticated(req),
          clientsEnabled: clientsEnabled(),
          version: APP_VERSION,
        });
      }
      // POST /api/login { user, password }
      if (method === 'POST' && pathname === '/api/login') {
        const body = JSON.parse(await readBody(req) || '{}');
        const okUser = String(body.user || '') === OPERATOR_USER;
        if (okUser && verifyPassword(String(body.password || ''))) {
          const token = signSession({ u: OPERATOR_USER, exp: Date.now() + SESSION_TTL_MS });
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Set-Cookie': sessionCookie(token, SESSION_TTL_MS / 1000, req),
          });
          return res.end(JSON.stringify({ ok: true }));
        }
        return sendJson(res, 401, { error: 'Benutzername oder Passwort falsch' });
      }
      // POST /api/logout
      if (method === 'POST' && pathname === '/api/logout') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Set-Cookie': sessionCookie('', 0, req),
        });
        return res.end(JSON.stringify({ ok: true }));
      }

      // ---- Auth gate: everything below requires a session when AUTH_ENABLED ----
      if (!isAuthenticated(req)) {
        return sendJson(res, 401, { error: 'Nicht angemeldet' });
      }

      // ---- MCP gate: rules for requests from the AI assistant ----
      const fromMcp = req.headers[MCP_HEADER] !== undefined || hasValidBearer(req);
      if (fromMcp) {
        if (isMcpForbiddenRoute(method, pathname)) {
          log(`MCP: Zugriff gesperrt – ${method} ${pathname}`);
          return sendJson(res, 403, { error: FORBIDDEN_REFUSAL });
        }
        if (isMcpActionRoute(method, pathname)) {
          if (!mcpActionsEnabled()) {
            log(`MCP: Aktion gesperrt (nicht freigeschaltet) – ${method} ${pathname}`);
            return sendJson(res, 403, { error: ACTIONS_REFUSAL, locked: true });
          }
          log(`MCP: ${mcpActionLabel(pathname)} (Klient ${url.searchParams.get('clientId') || DEFAULT_CLIENT_ID})`);
        }
      }

      // GET /api/mcp/info — state of the AI-assistant (MCP) integration + connection snippets
      if (method === 'GET' && pathname === '/api/mcp/info') {
        return sendJson(res, 200, {
          actionsEnabled: mcpActionsEnabled(),
          tokenSet: Boolean(process.env.MCP_API_TOKEN),
          endpoint: mcpEndpointUrl || `http://127.0.0.1:${PORT}`,
          launch: mcpLaunchInfo(),
        });
      }

      // ---- Clients (tenant management) ----
      // GET /api/clients — list (secrets included; operator owns them)
      if (method === 'GET' && pathname === '/api/clients') {
        // The assistant gets ids and names only — no chat ids or settings.
        const clients = fromMcp
          ? getClients().map(c => ({ id: c.id, name: c.name, enabled: c.enabled }))
          : getClients();
        return sendJson(res, 200, { clients, defaultClientId: DEFAULT_CLIENT_ID });
      }
      // POST /api/clients — create
      if (method === 'POST' && pathname === '/api/clients') {
        const body = JSON.parse(await readBody(req) || '{}');
        if (!body.name || !String(body.name).trim())
          return sendJson(res, 400, { error: 'Name ist erforderlich' });
        const created = createClient({
          name: String(body.name).trim(),
          enabled: body.enabled,
          telegram_chat_id: body.telegram_chat_id || null,
          telegram_notifications: body.telegram_notifications || 'on',
          expiry_notifications: body.expiry_notifications || 'on',
          min_relevance_score: body.min_relevance_score ?? null,
        });
        return sendJson(res, 201, { client: created });
      }
      // PUT /api/clients/:id — update meta (name, telegram, toggles)
      let cm = pathname.match(/^\/api\/clients\/([^/]+)$/);
      if (method === 'PUT' && cm) {
        const id = decodeURIComponent(cm[1]);
        if (!getClient(id)) return sendJson(res, 404, { error: 'Klient nicht gefunden' });
        const body = JSON.parse(await readBody(req) || '{}');
        const patch = {};
        for (const f of ['name', 'enabled', 'telegram_chat_id', 'telegram_notifications', 'expiry_notifications', 'min_relevance_score', 'auto_apply', 'max_applies_per_day']) {
          if (Object.prototype.hasOwnProperty.call(body, f)) patch[f] = body[f];
        }
        // Numeric fields: coerce, and reject garbage instead of storing it (the
        // frontend interpolates these back into markup).
        for (const f of ['min_relevance_score', 'max_applies_per_day']) {
          if (patch[f] != null && patch[f] !== '') {
            const n = Number(patch[f]);
            if (!Number.isFinite(n)) return sendJson(res, 400, { error: `${f}: Zahl erwartet` });
            patch[f] = Math.round(n);
          } else if (Object.prototype.hasOwnProperty.call(patch, f)) {
            patch[f] = null;
          }
        }
        return sendJson(res, 200, { client: updateClient(id, patch) });
      }
      // POST /api/clients/:id/telegram-test — send a test message to a chat id
      let ctm = pathname.match(/^\/api\/clients\/([^/]+)\/telegram-test$/);
      if (method === 'POST' && ctm) {
        const id = decodeURIComponent(ctm[1]);
        const client = getClient(id);
        if (!client) return sendJson(res, 404, { error: 'Klient nicht gefunden' });
        let chatId = client.telegram_chat_id;
        // The assistant may only test the stored chat, never name another one.
        if (!fromMcp) {
          try { chatId = (JSON.parse(await readBody(req) || '{}').telegram_chat_id || chatId); } catch { /* use stored */ }
        }
        try {
          await sendTelegramTest(chatId);
          return sendJson(res, 200, { ok: true });
        } catch (err) {
          return sendJson(res, 502, { error: err.message });
        }
      }

      // DELETE /api/clients/:id
      if (method === 'DELETE' && cm) {
        const id = decodeURIComponent(cm[1]);
        if (id === DEFAULT_CLIENT_ID) return sendJson(res, 400, { error: 'Der Standard-Klient kann nicht gelöscht werden.' });
        if (!getClient(id)) return sendJson(res, 404, { error: 'Klient nicht gefunden' });
        deleteClient(id);
        return sendJson(res, 200, { ok: true });
      }

      // ---- Setup wizard (delegated to setup.js) ----
      if (pathname.startsWith('/api/setup')) {
        const ctx = { sendJson, readBody };
        if (fromMcp) {
          // The assistant never sees secret values and never writes secret fields.
          ctx.sendJson = (r, status, obj) => sendJson(r, status, redactSetupSecrets(obj, SCHEMA_BY_KEY));
          if (method === 'PUT' && pathname === '/api/setup/step') {
            const raw = await readBody(req);
            let body = {};
            try { body = JSON.parse(raw || '{}'); } catch { /* handleSetupApi reports the bad JSON */ }
            const secrets = secretFieldsInStepBody(body, SETUP_STEPS, SCHEMA_BY_KEY);
            if (secrets.length) {
              log(`MCP: Einrichtungsschritt abgelehnt (${secrets.join(', ')})`);
              return sendJson(res, 400, { error: `${secrets.join(', ')}: geheime oder geschützte Felder trägt der Nutzer selbst in der GUI ein, nicht der KI-Assistent.` });
            }
            // Stored values: the .env file (it may have been edited by hand),
            // else the process environment (Docker env vars).
            const envMap = await readEnvMap();
            const current = (k) => envMap[k] ?? process.env[k] ?? '';
            const defaultOf = (k) => SCHEMA_BY_KEY[k]?.default ?? '';
            const cost = costFieldsInStepBody(body, SETUP_STEPS, current, mcpActionsEnabled(), defaultOf);
            if (cost.length) {
              log(`MCP: Einrichtungsschritt abgelehnt, kostenrelevant (${cost.join(', ')})`);
              return sendJson(res, 400, { error: `${COST_SETTING_REFUSAL} (${cost.join(', ')})` });
            }
            const pinned = pinGuardedStepFields(body, SETUP_STEPS, SCHEMA_BY_KEY, current);
            ctx.readBody = async () => (pinned === body ? raw : JSON.stringify(pinned));
          }
          // The Telegram test goes to the stored chat only, never to one the
          // assistant names.
          if (method === 'POST' && pathname === '/api/setup/test-telegram') ctx.readBody = async () => '{}';
        }
        const handled = await handleSetupApi(req, res, url, ctx);
        if (handled) return;
      }

      // From here on, data endpoints operate on the active client (?clientId=…).
      const clientId = resolveClientId(url);
      if (!clientId) return sendJson(res, 404, { error: 'Unbekannter Klient' });

      // GET /api/jobs — all relevant jobs (the dashboard list)
      if (method === 'GET' && pathname === '/api/jobs') {
        // documents: which tailored documents exist per job (job-list badge)
        const docKinds = getDocumentKindsByJob(clientId);
        return sendJson(res, 200, getRelevantJobs(clientId).map(j => ({ ...j, documents: docKinds[j.id] || [] })));
      }

      // POST /api/jobs/manual { title, company, url?, location?, description } —
      // add a posting by hand (e.g. found elsewhere) to tailor documents for it.
      if (method === 'POST' && pathname === '/api/jobs/manual') {
        let body;
        try { body = JSON.parse(await readBody(req) || '{}'); }
        catch (e) { return sendJson(res, 400, { error: `kein gültiges JSON: ${e.message}` }); }
        const field = (k, max) => String(body[k] ?? '').trim().slice(0, max);
        const job = {
          title: field('title', 300), company: field('company', 300), url: field('url', 2000),
          location: field('location', 300), description: field('description', 100_000),
        };
        if (!job.title) return sendJson(res, 400, { error: 'Stellenbezeichnung ist erforderlich' });
        if (job.url && !/^https?:\/\//i.test(job.url)) return sendJson(res, 400, { error: 'URL muss mit http(s):// beginnen' });
        const created = createManualJob(clientId, job);
        log(`Manuelle Stelle angelegt: "${created.title}" (${created.company || '–'})`);
        return sendJson(res, 200, { job: { ...created, documents: [] } });
      }

      // GET /api/jobs/export.csv — the Jobs tab as a CSV download.
      // Must stay ABOVE the /api/jobs/:id route, which would otherwise swallow it.
      // The filter/sort query params mirror the toolbar, so the file contains
      // exactly the rows the operator currently sees.
      if (method === 'GET' && pathname === '/api/jobs/export.csv') {
        const jobs = filterJobs(getRelevantJobsDetailed(clientId), {
          q:        url.searchParams.get('q') || '',
          source:   url.searchParams.get('source') || '',
          status:   url.searchParams.get('status') || '',
          minScore: url.searchParams.get('minScore') || 0,
          sort:     url.searchParams.get('sort') || 'default',
        });
        const csv = buildJobsCsv(jobs, { lang: url.searchParams.get('lang') || 'de' });
        const fileName = csvFileName(clientId, DEFAULT_CLIENT_ID);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${fileName}"`,
          'Content-Length': Buffer.byteLength(csv),
        });
        log(`CSV export: ${jobs.length} job(s) → ${fileName}`);
        return res.end(csv);
      }

      // GET /api/jobs/:id — single job with full description
      let m = pathname.match(/^\/api\/jobs\/([^/]+)$/);
      if (method === 'GET' && m) {
        const job = getJobById(clientId, decodeURIComponent(m[1]));
        return job ? sendJson(res, 200, job) : sendJson(res, 404, { error: 'not found' });
      }

      // POST /api/jobs/:id/status  { status }   (status null/"" clears it)
      m = pathname.match(/^\/api\/jobs\/([^/]+)\/status$/);
      if (method === 'POST' && m) {
        const id = decodeURIComponent(m[1]);
        if (!getJobById(clientId, id)) return sendJson(res, 404, { error: 'not found' });
        const { status } = JSON.parse(await readBody(req) || '{}');
        if (!status) clearApplicationStatus(clientId, id);
        else if (VALID_STATUSES.includes(status)) setApplicationStatus(clientId, id, status);
        else return sendJson(res, 400, { error: `invalid status; allowed: ${VALID_STATUSES.join(', ')}` });
        return sendJson(res, 200, getJobById(clientId, id));
      }

      // POST /api/jobs/:id/ignore — mark not relevant
      m = pathname.match(/^\/api\/jobs\/([^/]+)\/ignore$/);
      if (method === 'POST' && m) {
        const id = decodeURIComponent(m[1]);
        if (!getJobById(clientId, id)) return sendJson(res, 404, { error: 'not found' });
        markIrrelevant(clientId, id);
        return sendJson(res, 200, { ok: true });
      }

      // POST /api/jobs/:id/cover-letter — generate a tailored cover letter via Claude
      m = pathname.match(/^\/api\/jobs\/([^/]+)\/cover-letter$/);
      if (method === 'POST' && m) {
        const job = getJobById(clientId, decodeURIComponent(m[1]));
        if (!job) return sendJson(res, 404, { error: 'not found' });
        let notes = '';
        try { notes = (JSON.parse(await readBody(req) || '{}').notes || '').toString().trim(); }
        catch { /* no/invalid body — generate without extra notes */ }
        try {
          const text = await generateCoverLetter(job, notes);
          return sendJson(res, 200, { text });
        } catch (err) {
          log(`Cover-letter error for "${job.title}": ${err.message}`);
          return sendJson(res, 502, { error: `Anschreiben konnte nicht erstellt werden: ${err.message}` });
        }
      }

      // ---- Application documents (tailored CV + cover letter) ----

      // GET /api/jobs/:id/documents — all versions + generation status
      m = pathname.match(/^\/api\/jobs\/([^/]+)\/documents$/);
      if (method === 'GET' && m) {
        const jobId = decodeURIComponent(m[1]);
        if (!getJobById(clientId, jobId)) return sendJson(res, 404, { error: 'not found' });
        return sendJson(res, 200, {
          documents: getDocumentsForJob(clientId, jobId).map(documentDto),
          status: getGenerationStatus(clientId, jobId),
          humanize: humanizeEnabled(),
        });
      }
      // POST /api/jobs/:id/documents { kinds: ['cv','cover'], notes } — start a
      // generation in the background (calls the Anthropic API, costs money).
      if (method === 'POST' && m) {
        const jobId = decodeURIComponent(m[1]);
        let body = {};
        try { body = JSON.parse(await readBody(req) || '{}'); } catch { /* defaults */ }
        const kinds = Array.isArray(body.kinds) ? body.kinds.filter(k => DOC_KINDS.includes(k)) : DOC_KINDS;
        try {
          const status = startGeneration(clientId, jobId, { kinds, notes: String(body.notes || '').trim().slice(0, 5000) });
          return sendJson(res, 202, { status });
        } catch (err) {
          return sendJson(res, err.status || 500, { error: err.message });
        }
      }

      // /api/documents/:id[/preview|/pdf|/humanize]
      m = pathname.match(/^\/api\/documents\/([^/]+)(?:\/(preview|pdf|humanize))?$/);
      if (m) {
        const doc = getDocument(clientId, decodeURIComponent(m[1]));
        if (!doc) return sendJson(res, 404, { error: 'not found' });
        const action = m[2] || '';
        const job = getJobById(clientId, doc.job_id);

        if (method === 'GET' && (action === 'preview' || action === 'pdf')) {
          const html = renderDocumentHtml(doc.markdown, {
            css: documentCss(doc.kind), assets: getClientAssets(clientId), title: docTitle(job, doc.kind),
            screen: action === 'preview',
          });
          if (action === 'preview') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': PREVIEW_CSP });
            return res.end(html);
          }
          try {
            const pdf = await renderPdf(html);
            const fileName = documentFileName({ date: doc.created_at, company: job?.company || job?.title, kind: doc.kind });
            res.writeHead(200, {
              'Content-Type': 'application/pdf',
              'Content-Disposition': `${url.searchParams.get('download') ? 'attachment' : 'inline'}; filename="${fileName}"`,
              'Content-Length': pdf.length,
            });
            return res.end(pdf);
          } catch (err) {
            log(`PDF-Erzeugung fehlgeschlagen: ${err.message}`);
            return sendJson(res, 500, { error: `PDF konnte nicht erstellt werden: ${err.message}` });
          }
        }
        // PUT /api/documents/:id { markdown } — manual edit, no AI call
        if (method === 'PUT' && !action) {
          let body;
          try { body = JSON.parse(await readBody(req) || '{}'); }
          catch (e) { return sendJson(res, 400, { error: `kein gültiges JSON: ${e.message}` }); }
          if (typeof body.markdown !== 'string' || !body.markdown.trim())
            return sendJson(res, 400, { error: 'Erwarte { markdown: "…" }' });
          return sendJson(res, 200, { document: documentDto(updateDocument(clientId, doc.id, { markdown: body.markdown, edited: true })) });
        }
        // POST /api/documents/:id/humanize — one more humanize pass (one API call)
        if (method === 'POST' && action === 'humanize') {
          try {
            return sendJson(res, 200, { document: documentDto(await rehumanizeDocument(clientId, doc)) });
          } catch (err) {
            log(`Humanize fehlgeschlagen: ${err.message}`);
            return sendJson(res, 502, { error: `Überarbeitung fehlgeschlagen: ${err.message}` });
          }
        }
        if (method === 'DELETE' && !action) {
          deleteDocument(clientId, doc.id);
          return sendJson(res, 200, { ok: true });
        }
      }

      // GET /api/doc-setup — fact base, base templates and images of this client
      if (method === 'GET' && pathname === '/api/doc-setup') {
        const client = getClient(clientId);
        return sendJson(res, 200, {
          factbase: client.factbase_md || '',
          templates: Object.fromEntries(DOC_KINDS.map(k => [k, getTemplate(client, k)])),
          assets: listClientAssets(clientId),
          humanize: humanizeEnabled(),
        });
      }
      // PUT /api/factbase { factbase }
      if (method === 'PUT' && pathname === '/api/factbase') {
        let body;
        try { body = JSON.parse(await readBody(req) || '{}'); }
        catch (e) { return sendJson(res, 400, { error: `kein gültiges JSON: ${e.message}` }); }
        if (typeof body.factbase !== 'string') return sendJson(res, 400, { error: 'Erwarte { factbase: "…" }' });
        updateClient(clientId, { factbase_md: body.factbase.trim() ? body.factbase : null });
        return sendJson(res, 200, { ok: true });
      }
      // GET /api/doc-templates/:kind/preview — the saved base template, rendered
      m = pathname.match(/^\/api\/doc-templates\/(cv|cover)(\/preview)?$/);
      if (method === 'GET' && m && m[2]) {
        const html = renderDocumentHtml(getTemplate(clientId, m[1]).markdown, {
          css: documentCss(m[1]), assets: getClientAssets(clientId), title: docTitle(null, m[1]), screen: true,
        });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': PREVIEW_CSP });
        return res.end(html);
      }
      // PUT /api/doc-templates/:kind { markdown } — empty resets to the example
      if (method === 'PUT' && m && !m[2]) {
        let body;
        try { body = JSON.parse(await readBody(req) || '{}'); }
        catch (e) { return sendJson(res, 400, { error: `kein gültiges JSON: ${e.message}` }); }
        if (typeof body.markdown !== 'string') return sendJson(res, 400, { error: 'Erwarte { markdown: "…" }' });
        updateClient(clientId, { [TEMPLATE_COLUMN[m[1]]]: body.markdown.trim() ? body.markdown : null });
        return sendJson(res, 200, { template: getTemplate(clientId, m[1]) });
      }
      // GET/POST/DELETE /api/doc-assets/:name — photo / signature (raw image body)
      m = pathname.match(/^\/api\/doc-assets\/([a-z]+)$/);
      if (m) {
        const name = m[1];
        if (!ASSET_NAMES.includes(name)) return sendJson(res, 404, { error: 'Unbekanntes Bild' });
        if (method === 'GET') {
          const a = getClientAsset(clientId, name);
          if (!a) return sendJson(res, 404, { error: 'not found' });
          res.writeHead(200, { 'Content-Type': a.mime, 'Content-Length': a.data.length, 'Cache-Control': 'no-store' });
          return res.end(a.data);
        }
        if (method === 'POST') {
          const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
          if (!ASSET_MIME.includes(mime)) return sendJson(res, 400, { error: 'Nur PNG, JPEG oder WebP' });
          try {
            const data = await readBuffer(req, 5_000_000);
            if (!data.length) return sendJson(res, 400, { error: 'Leere Datei' });
            setClientAsset(clientId, name, mime, data);
            return sendJson(res, 200, { ok: true, assets: listClientAssets(clientId) });
          } catch (err) {
            return sendJson(res, 400, { error: `Upload fehlgeschlagen: ${err.message}` });
          }
        }
        if (method === 'DELETE') {
          deleteClientAsset(clientId, name);
          return sendJson(res, 200, { ok: true, assets: listClientAssets(clientId) });
        }
      }

      // ---- Auto-apply: platform credentials ----

      // GET /api/credentials — status per platform (email + isSet, never the password)
      if (method === 'GET' && pathname === '/api/credentials') {
        const keySet = isCredentialsKeySet();
        return sendJson(res, 200, {
          keySet,
          credentials: keySet ? listCredentialStatus(clientId) : PLATFORMS.map(p => ({
            platform: p, email: '', isSet: false, loginState: 'unknown', lastLoginAt: null,
          })),
        });
      }

      // PUT /api/credentials/:platform { email, password } — empty password keeps the stored one
      m = pathname.match(/^\/api\/credentials\/([a-z]+)$/);
      if (method === 'PUT' && m) {
        const platform = m[1];
        if (!PLATFORMS.includes(platform)) return sendJson(res, 404, { error: 'Unbekannte Plattform' });
        if (!isCredentialsKeySet())
          return sendJson(res, 400, { error: 'CREDENTIALS_KEY ist nicht gesetzt (Einstellungen → Auto-Bewerbung).' });
        const body = JSON.parse(await readBody(req) || '{}');
        const email = String(body.email || '').trim();
        const password = String(body.password || '');
        if (!email) return sendJson(res, 400, { error: 'E-Mail ist erforderlich' });
        setPlatformCredentials(clientId, platform, email, password || null);
        return sendJson(res, 200, { ok: true, credentials: listCredentialStatus(clientId) });
      }

      // DELETE /api/credentials/:platform — removes credentials AND the saved session
      if (method === 'DELETE' && m) {
        const platform = m[1];
        if (!PLATFORMS.includes(platform)) return sendJson(res, 404, { error: 'Unbekannte Plattform' });
        deletePlatformCredentials(clientId, platform);
        try { rmSync(sessionPath(clientId, platform), { force: true }); } catch { /* best effort */ }
        return sendJson(res, 200, { ok: true });
      }

      // POST /api/credentials/:platform/test-login — attempt a real login now and
      // report the result (also persists the session on success). Runs Playwright
      // in the GUI process; set APPLY_HEADFUL=true locally to complete 2FA.
      m = pathname.match(/^\/api\/credentials\/([a-z]+)\/test-login$/);
      if (method === 'POST' && m) {
        const platform = m[1];
        if (!PLATFORMS.includes(platform)) return sendJson(res, 404, { error: 'Unbekannte Plattform' });
        if (!isCredentialsKeySet())
          return sendJson(res, 400, { error: 'CREDENTIALS_KEY ist nicht gesetzt (Einstellungen → Auto-Bewerbung).' });
        let browser;
        try {
          browser = await launchPlatformBrowser();
          const context = await getAuthenticatedContext(browser, clientId, platform);
          await context.close();
          return sendJson(res, 200, { ok: true, loginState: 'ok' });
        } catch (err) {
          const loginState = err.code === 'login_challenge' ? 'challenge'
            : err.code === 'missing_credentials' ? 'unknown' : 'invalid';
          return sendJson(res, 200, { ok: false, loginState, error: err.message });
        } finally {
          if (browser) await browser.close().catch(() => {});
        }
      }

      // ---- Auto-apply: per-client CV file (PDF) ----
      const cvPath = path.join(DATA_DIR, 'cv', `${clientId}.pdf`);

      // GET /api/cv — does a CV exist?
      if (method === 'GET' && pathname === '/api/cv') {
        return sendJson(res, 200, { exists: existsSync(cvPath) });
      }
      // POST /api/cv — upload (raw PDF body, max 10 MB). Streams to a temp file
      // first: writing onto cvPath directly would truncate the stored CV, and a
      // failed/oversized upload would delete it.
      if (method === 'POST' && pathname === '/api/cv') {
        mkdirSync(path.dirname(cvPath), { recursive: true });
        const tmpPath = `${cvPath}.upload-${Date.now()}.tmp`;
        try {
          await streamToFile(req, tmpPath, 10_000_000);
          renameSync(tmpPath, cvPath);
          return sendJson(res, 200, { ok: true });
        } catch (err) {
          try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
          return sendJson(res, 400, { error: `Upload fehlgeschlagen: ${err.message}` });
        }
      }
      // DELETE /api/cv
      if (method === 'DELETE' && pathname === '/api/cv') {
        try { rmSync(cvPath, { force: true }); } catch { /* best effort */ }
        return sendJson(res, 200, { ok: true });
      }

      // ---- Auto-apply: application queue ----

      // GET /api/applications?state=… — this client's applications (joined with job info)
      if (method === 'GET' && pathname === '/api/applications') {
        const state = url.searchParams.get('state') || undefined;
        return sendJson(res, 200, { applications: getApplications(clientId, { state }) });
      }

      // POST /api/applications { jobId } — enqueue a prepared application
      if (method === 'POST' && pathname === '/api/applications') {
        const body = JSON.parse(await readBody(req) || '{}');
        const job = getJobById(clientId, String(body.jobId || ''));
        if (!job) return sendJson(res, 404, { error: 'Job nicht gefunden' });
        if (!job.platform) return sendJson(res, 400, { error: 'Nur Plattform-Jobs (LinkedIn/StepStone/Indeed) können automatisch beworben werden.' });
        if (job.easy_apply === 0) return sendJson(res, 400, { error: 'Diese Stelle hat kein "Einfach bewerben" — bitte manuell bewerben.' });
        // createApplication is INSERT OR IGNORE on UNIQUE(client_id, job_id):
        // it returns the EXISTING row when one exists. Answer honestly instead
        // of claiming "queued" while a terminal row silently blocked the insert.
        const app = createApplication(clientId, job.id, job.platform);
        // Discarding is the user's decision (approve/discard/retry are closed to
        // the assistant), so the assistant must not undo it by re-enqueuing.
        if (app.state === 'discarded' && fromMcp) {
          return sendJson(res, 409, { error: 'Diese Bewerbung hat der Nutzer verworfen. Wieder aufnehmen kann er sie nur selbst in der GUI.', application: app });
        }
        if (app.state === 'discarded') {
          claimApplication(app.id, 'discarded', 'queued');
          updateApplication(app.id, { error: null });
          return sendJson(res, 201, { application: getApplicationById(app.id) });
        }
        if (app.state === 'submitted') {
          return sendJson(res, 409, { error: 'Für diesen Job wurde bereits eine Bewerbung gesendet.', application: app });
        }
        if (app.state === 'failed') {
          return sendJson(res, 409, { error: 'Für diesen Job existiert eine fehlgeschlagene Bewerbung — bitte "Wiederholen" nutzen.', application: app });
        }
        return sendJson(res, 201, { application: app });
      }

      // GET /api/applications/:id — full detail incl. events
      m = pathname.match(/^\/api\/applications\/([^/]+)$/);
      if (method === 'GET' && m) {
        const app = getApplicationById(decodeURIComponent(m[1]));
        if (!app || app.client_id !== clientId) return sendJson(res, 404, { error: 'not found' });
        return sendJson(res, 200, { application: app, events: getApplicationEvents(app.id), job: getJobById(clientId, app.job_id), dryRun: isApplyDryRun() });
      }

      // PUT /api/applications/:id { cover_letter?, answers? } — edit before approval
      if (method === 'PUT' && m) {
        const app = getApplicationById(decodeURIComponent(m[1]));
        if (!app || app.client_id !== clientId) return sendJson(res, 404, { error: 'not found' });
        if (!['queued', 'awaiting_answers', 'ready_for_review', 'failed'].includes(app.state))
          return sendJson(res, 409, { error: `Im Status "${app.state}" nicht mehr änderbar.` });
        const body = JSON.parse(await readBody(req) || '{}');
        const patch = {};
        if (typeof body.cover_letter === 'string') patch.cover_letter = body.cover_letter;
        if (body.answers && typeof body.answers === 'object') {
          const questions = parseQuestions(app.questions_json);
          for (const [qid, value] of Object.entries(body.answers)) {
            applyAnswer(questions, qid, value, 'gui');
          }
          patch.questions_json = JSON.stringify(questions);
          // All required questions answered → application is ready for review;
          // stale Telegram prompts are cancelled so late replies are ignored.
          if (app.state === 'awaiting_answers' && unansweredRequired(questions).length === 0) {
            closeTelegramPromptsForApplication(app.id);
            claimApplication(app.id, 'awaiting_answers', 'ready_for_review');
          }
        }
        return sendJson(res, 200, { application: updateApplication(app.id, patch) });
      }

      // POST /api/applications/:id/approve — the explicit human go-ahead
      m = pathname.match(/^\/api\/applications\/([^/]+)\/approve$/);
      if (method === 'POST' && m) {
        const app = getApplicationById(decodeURIComponent(m[1]));
        if (!app || app.client_id !== clientId) return sendJson(res, 404, { error: 'not found' });
        if (!claimApplication(app.id, 'ready_for_review', 'approved'))
          return sendJson(res, 409, { error: `Nicht freigebbar (Status: ${getApplicationById(app.id).state}).` });
        updateApplication(app.id, { approved_at: new Date().toISOString() });
        return sendJson(res, 200, { application: getApplicationById(app.id) });
      }

      // POST /api/applications/:id/discard — reachable from every pre-submit state
      m = pathname.match(/^\/api\/applications\/([^/]+)\/discard$/);
      if (method === 'POST' && m) {
        const app = getApplicationById(decodeURIComponent(m[1]));
        if (!app || app.client_id !== clientId) return sendJson(res, 404, { error: 'not found' });
        const from = ['queued', 'preparing', 'awaiting_answers', 'ready_for_review', 'approved', 'failed'];
        const ok = from.some(s => claimApplication(app.id, s, 'discarded'));
        if (!ok) return sendJson(res, 409, { error: `Nicht verwerfbar (Status: ${getApplicationById(app.id).state}).` });
        closeTelegramPromptsForApplication(app.id);
        return sendJson(res, 200, { application: getApplicationById(app.id) });
      }

      // POST /api/applications/:id/retry — failed → queued (max 3 attempts)
      m = pathname.match(/^\/api\/applications\/([^/]+)\/retry$/);
      if (method === 'POST' && m) {
        const app = getApplicationById(decodeURIComponent(m[1]));
        if (!app || app.client_id !== clientId) return sendJson(res, 404, { error: 'not found' });
        if ((app.attempts || 0) >= 3) return sendJson(res, 400, { error: 'Maximale Versuche erreicht (3).' });
        if (!claimApplication(app.id, 'failed', 'queued'))
          return sendJson(res, 409, { error: `Nur fehlgeschlagene Bewerbungen können wiederholt werden (Status: ${getApplicationById(app.id).state}).` });
        updateApplication(app.id, { error: null });
        return sendJson(res, 200, { application: getApplicationById(app.id) });
      }

      // GET /api/stats — everything the stats page needs in one payload
      if (method === 'GET' && pathname === '/api/stats') {
        return sendJson(res, 200, {
          totals:       getTotals(clientId),
          overview:     getCombinedRunOverview(clientId), // all runs combined; null if none yet
          allTime:      getAllTimeBySource(clientId),
          activity:     getApplicationActivity(clientId),
          appliedByCompany: getAppliedByCompany(clientId),
          statusBreak:  getStatusBreakdown(clientId),
          runHistory:   getRunHistory(clientId, 30),
        });
      }

      // GET /api/runs?limit=N — last N runs with per-source breakdown (Run tab)
      if (method === 'GET' && pathname === '/api/runs') {
        const raw = parseInt(url.searchParams.get('limit'), 10);
        const limit = Number.isFinite(raw) ? Math.min(Math.max(raw, 1), 100) : 10;
        return sendJson(res, 200, { runs: getRecentRuns(clientId, limit) });
      }

      // GET /api/runs/report?run=ID&source=NAME — pre-filled GitHub problem report
      // for a source that failed or found nothing in that run. The browser opens
      // the returned issue form; the server itself never talks to GitHub.
      if (method === 'GET' && pathname === '/api/runs/report') {
        const runId = parseInt(url.searchParams.get('run'), 10);
        const source = url.searchParams.get('source') || '';
        if (!Number.isFinite(runId) || !source)
          return sendJson(res, 400, { error: 'run und source sind erforderlich' });
        const data = getRunSourceReport(clientId, runId, source);
        if (!data) return sendJson(res, 404, { error: 'Lauf oder Quelle nicht gefunden' });
        const sourceCfg = getSources(clientId).find(s => s && s.name === source);
        const report = buildSourceReport({ source: sourceCfg, ...data, version: APP_VERSION });
        const repo = issueRepo();
        return sendJson(res, 200, { repo, ...report, url: buildIssueUrl(repo, report) });
      }

      // GET /api/sources — this client's job sources
      if (method === 'GET' && pathname === '/api/sources') {
        const sources = getSources(clientId);
        return sendJson(res, 200, { sources, version: versionOf(sources) });
      }

      // PUT /api/sources — overwrite this client's sources (validated)
      if (method === 'PUT' && pathname === '/api/sources') {
        const body = await readBody(req);
        let parsed;
        try { parsed = JSON.parse(body); }
        catch (e) { return sendJson(res, 400, { error: `kein gültiges JSON: ${e.message}` }); }
        if (!parsed || !Array.isArray(parsed.sources))
          return sendJson(res, 400, { error: 'Erwarte { "sources": [...] }' });
        {
          const current = versionOf(getSources(clientId));
          if (isStale(parsed.baseVersion, current)) return sendJson(res, 409, { error: CONFLICT_ERROR, conflict: true, version: current });
        }
        for (const s of parsed.sources) {
          if (!s || typeof s.name !== 'string')
            return sendJson(res, 400, { error: 'Jede Quelle braucht einen Namen' });
          // Platform sources (linkedin/stepstone/indeed) use a search object
          // instead of a fixed URL; career pages need the URL.
          if (PLATFORM_TYPES.includes(s.type)) {
            if (!s.search || typeof s.search.keywords !== 'string' || !s.search.keywords.trim())
              return sendJson(res, 400, { error: `Quelle "${s.name}": Plattform-Quellen brauchen search.keywords` });
          } else if (typeof s.url !== 'string') {
            return sendJson(res, 400, { error: 'Jede Quelle braucht name und url' });
          }
        }
        updateClient(clientId, { sources_json: JSON.stringify({ sources: parsed.sources }) });
        return sendJson(res, 200, { ok: true, count: parsed.sources.length, version: versionOf(getSources(clientId)) });
      }

      // GET /api/profile — this client's CV/preferences JSON
      if (method === 'GET' && pathname === '/api/profile') {
        const profile = getProfile(clientId);
        return sendJson(res, 200, { profile, version: versionOf(profile) });
      }

      // PUT /api/profile — overwrite this client's profile object
      if (method === 'PUT' && pathname === '/api/profile') {
        let body;
        try { body = JSON.parse(await readBody(req) || '{}'); }
        catch (e) { return sendJson(res, 400, { error: `kein gültiges JSON: ${e.message}` }); }
        const profile = body && body.profile;
        if (!profile || typeof profile !== 'object' || Array.isArray(profile))
          return sendJson(res, 400, { error: 'Erwarte { profile: { … } }' });
        {
          const current = versionOf(getProfile(clientId));
          if (isStale(body.baseVersion, current)) return sendJson(res, 409, { error: CONFLICT_ERROR, conflict: true, version: current });
        }
        updateClient(clientId, { profile_json: JSON.stringify(profile) });
        return sendJson(res, 200, { ok: true, version: versionOf(getProfile(clientId)) });
      }

      // GET /api/filters — this client's title blocklist, priority keywords + allowlist
      if (method === 'GET' && pathname === '/api/filters') {
        const filters = getFilters(clientId);
        return sendJson(res, 200, { filters, version: versionOf(filters) });
      }

      // PUT /api/filters — overwrite this client's filters
      if (method === 'PUT' && pathname === '/api/filters') {
        let body;
        try { body = JSON.parse(await readBody(req) || '{}'); }
        catch (e) { return sendJson(res, 400, { error: `kein gültiges JSON: ${e.message}` }); }
        const f = body && body.filters;
        if (!f || typeof f !== 'object')
          return sendJson(res, 400, { error: 'Erwarte { filters: { titleBlocklist, priorityKeywords, titleAllowlist, locationAllowlist } }' });
        {
          const current = versionOf(getFilters(clientId));
          if (isStale(body.baseVersion, current)) return sendJson(res, 409, { error: CONFLICT_ERROR, conflict: true, version: current });
        }
        // Only non-blank strings; anything else would become "null" or
        // "[object Object]" and turn into a keyword.
        const cleanList = (l) => l.filter(x => typeof x === 'string' && x.trim() !== '').slice(0, 5000);
        const clean = {
          titleBlocklist:  Array.isArray(f.titleBlocklist)  ? cleanList(f.titleBlocklist)  : [],
          priorityKeywords: Array.isArray(f.priorityKeywords) ? cleanList(f.priorityKeywords) : [],
          // Omitted = keep the stored one, so an older client can't wipe it.
          titleAllowlist:  Array.isArray(f.titleAllowlist)  ? cleanList(f.titleAllowlist)
            : getFilters(clientId).titleAllowlist,
          locationAllowlist: Array.isArray(f.locationAllowlist) ? cleanList(f.locationAllowlist)
            : getFilters(clientId).locationAllowlist,
        };
        updateClient(clientId, { filters_json: JSON.stringify(clean) });
        return sendJson(res, 200, { ok: true, version: versionOf(getFilters(clientId)) });
      }

      // POST /api/filters/preview — what a filter draft would drop from this
      // client's most recent jobs (nothing is saved, no API call).
      if (method === 'POST' && pathname === '/api/filters/preview') {
        let body;
        try { body = JSON.parse(await readBody(req) || '{}'); }
        catch (e) { return sendJson(res, 400, { error: `kein gültiges JSON: ${e.message}` }); }
        const f = body && body.filters;
        if (!f || typeof f !== 'object') return sendJson(res, 400, { error: 'Erwarte { filters: { … } }' });
        const list = (l) => (Array.isArray(l) ? l.filter(x => typeof x === 'string' && x.trim() !== '').slice(0, 5000) : []);
        const draft = {
          titleBlocklist: list(f.titleBlocklist), priorityKeywords: list(f.priorityKeywords),
          titleAllowlist: list(f.titleAllowlist), locationAllowlist: list(f.locationAllowlist),
        };
        return sendJson(res, 200, previewFilters(draft, getRecentJobsForFilterPreview(clientId, 1000)));
      }

      // GET /api/prompts — editable prompt fields + this client's current/default values
      if (method === 'GET' && pathname === '/api/prompts') {
        const prompts = getPrompts(clientId);
        return sendJson(res, 200, {
          fields: PROMPT_FIELDS,
          prompts,
          defaults: DEFAULT_PROMPTS,
          version: versionOf(prompts),
        });
      }

      // PUT /api/prompts — persist this client's prompt overrides (minimal diff vs defaults)
      if (method === 'PUT' && pathname === '/api/prompts') {
        let body;
        try { body = JSON.parse(await readBody(req) || '{}'); }
        catch (e) { return sendJson(res, 400, { error: `kein gültiges JSON: ${e.message}` }); }
        const incoming = body && body.prompts;
        if (!incoming || typeof incoming !== 'object')
          return sendJson(res, 400, { error: 'Erwarte { prompts: { KEY: text } }' });
        {
          const current = versionOf(getPrompts(clientId));
          if (isStale(body.baseVersion, current)) return sendJson(res, 409, { error: CONFLICT_ERROR, conflict: true, version: current });
        }
        const overrides = minimizePromptOverrides(incoming);
        updateClient(clientId, { prompts_json: Object.keys(overrides).length ? JSON.stringify(overrides) : null });
        return sendJson(res, 200, { ok: true, version: versionOf(getPrompts(clientId)) });
      }

      // GET /api/models — the models the configured key can use, for the
      // settings dropdown (cached, no tokens). An error still answers 200 with
      // an empty list: the fields then simply stay free text.
      if (method === 'GET' && pathname === '/api/models') {
        try {
          return sendJson(res, 200, { models: await listAvailableModels() });
        } catch (err) {
          return sendJson(res, 200, { models: [], error: String(err?.message || err).split('\n')[0].slice(0, 200) });
        }
      }

      // GET /api/settings — schema + current values.
      // Secrets: on a localhost self-host (no auth) the operator owns these keys
      // and wants to view/copy them, so they're returned (behind the UI's reveal
      // toggle). In the internet-facing AUTH_ENABLED mode they are NOT returned —
      // a hijacked session must not yield SESSION_SECRET or the API keys; the
      // UI's "empty = leave unchanged" save semantics keep editing intact.
      if (method === 'GET' && pathname === '/api/settings') {
        const current = await readEnvMap();
        const settings = SETTINGS_SCHEMA.map(s => {
          const raw = current[s.key];
          const hasValue = raw != null && raw !== '';
          const out = {
            key: s.key, group: s.group, label: s.label, type: s.type,
            default: s.default ?? '', required: !!s.required, help: s.help,
            min: s.min, max: s.max, models: !!s.models,
          };
          if (s.type === 'secret') { out.isSet = hasValue; out.value = (hasValue && !AUTH_ENABLED && !fromMcp) ? raw : ''; }
          else out.value = hasValue ? raw : (s.default ?? '');   // prefill effective value
          return out;
        });
        return sendJson(res, 200, { settings });
      }

      // PUT /api/settings — validate and persist to .env
      if (method === 'PUT' && pathname === '/api/settings') {
        let incoming;
        try { incoming = JSON.parse(await readBody(req) || '{}'); }
        catch (e) { return sendJson(res, 400, { error: `kein gültiges JSON: ${e.message}` }); }
        const updates = incoming && incoming.settings;
        if (!updates || typeof updates !== 'object')
          return sendJson(res, 400, { error: 'Erwarte { settings: { KEY: value } }' });

        if (fromMcp) {
          const refusal = settingsRefusal(Object.keys(updates), SCHEMA_BY_KEY, mcpActionsEnabled());
          if (refusal) {
            log(`MCP: Änderung geschützter Einstellungen abgelehnt (${refusal.keys.join(', ')})`);
            return sendJson(res, 400, { error: refusal.error });
          }
        }

        const final = { ...(await readEnvMap()) };   // keep any unknown/extra keys
        const errors = [];
        for (const [key, rawVal] of Object.entries(updates)) {
          const s = SCHEMA_BY_KEY[key];
          if (!s) continue;   // ignore unknown keys from the client
          const val = rawVal == null ? '' : String(rawVal).trim();
          // Interior newlines would break out of their .env line on the next
          // read (parseEnvFile is line-based), injecting/overwriting other keys.
          if (/[\r\n]/.test(val)) { errors.push(`${s.label}: darf keine Zeilenumbrüche enthalten`); continue; }

          if (s.type === 'secret') {
            if (val !== '') final[key] = val;   // empty = leave unchanged
            continue;
          }
          if (val === '') { delete final[key]; continue; }   // unset → code default applies
          if (s.type === 'danger') {
            // Boolean switch behind a confirm dialog (the red button) — normalize.
            final[key] = ['true', '1', 'on', 'yes'].includes(val.toLowerCase()) ? 'true' : 'false';
          } else if (s.type === 'int') {
            if (!/^-?\d+$/.test(val)) { errors.push(`${s.label}: muss eine ganze Zahl sein`); continue; }
            const n = Number(val);
            if (s.min != null && n < s.min) { errors.push(`${s.label}: mindestens ${s.min}`); continue; }
            if (s.max != null && n > s.max) { errors.push(`${s.label}: höchstens ${s.max}`); continue; }
            final[key] = String(n);
          } else if (key === 'CRON_SCHEDULE') {
            if (!cron.validate(val)) { errors.push('Zeitplan (Cron): kein gültiger Ausdruck – 5 Felder erwartet, z. B. 0 * * * *'); continue; }
            final[key] = val;
          } else {
            final[key] = val;
          }
        }
        if (errors.length) return sendJson(res, 400, { error: errors.join(' · ') });

        await writeFile(ENV_FILE, buildEnvFile(final), 'utf-8');
        // Reflect into the live process so freshly spawned runs (and in-process
        // helpers that read process.env at call time) pick changes up immediately.
        // Only keys this request actually touched: values supplied via the real
        // environment (e.g. Docker secrets that never live in .env) must survive
        // a save of unrelated settings.
        for (const key of Object.keys(updates)) {
          const s = SCHEMA_BY_KEY[key];
          if (!s) continue;
          const submitted = updates[key] == null ? '' : String(updates[key]).trim();
          if (s.type === 'secret' && submitted === '') continue; // empty = leave unchanged
          if (final[key] != null && final[key] !== '') process.env[key] = final[key];
          else delete process.env[key];
        }
        // The chat id typed in here is the default client's (the pipeline reads
        // it from the database, see client-config.js).
        if (Object.prototype.hasOwnProperty.call(updates, 'TELEGRAM_CHAT_ID')) {
          syncDefaultClientTelegram({ TELEGRAM_CHAT_ID: updates.TELEGRAM_CHAT_ID });
        }
        return sendJson(res, 200, { ok: true });
      }

      // POST /api/run — start a pipeline run for the active client, or all clients
      // when ?all=1 is set.
      if (method === 'POST' && pathname === '/api/run') {
        const runAllClients = ['1', 'true', 'yes'].includes((url.searchParams.get('all') || '').toLowerCase());
        const started = startRun(runAllClients ? undefined : clientId);
        return started
          ? sendJson(res, 202, { started: true })
          : sendJson(res, 409, { started: false, error: 'Lauf läuft bereits' });
      }

      // POST /api/run/stop — abort the running pipeline (graceful, SIGKILL fallback)
      if (method === 'POST' && pathname === '/api/run/stop') {
        const result = stopRun();
        return result.stopped
          ? sendJson(res, 202, { stopping: true, already: Boolean(result.already) })
          : sendJson(res, 409, { stopping: false, error: 'Kein Lauf aktiv' });
      }

      // GET /api/run/status
      if (method === 'GET' && pathname === '/api/run/status') {
        return sendJson(res, 200, { active: run.active, startedAt: run.startedAt, stopping: run.stopping });
      }

      // GET /api/run/logs?tail=N — last N lines of the in-memory run log (default 100, max 800)
      if (method === 'GET' && pathname === '/api/run/logs') {
        const raw = parseInt(url.searchParams.get('tail'), 10);
        const tail = Number.isFinite(raw) ? Math.min(Math.max(raw, 1), LOG_CAP) : 100;
        return sendJson(res, 200, { active: run.active, total: run.logs.length, lines: run.logs.slice(-tail) });
      }

      // GET /api/run/stream — Server-Sent Events of live logs
      if (method === 'GET' && pathname === '/api/run/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
        });
        res.write(`event: status\ndata: ${JSON.stringify({ active: run.active, startedAt: run.startedAt, stopping: run.stopping })}\n\n`);
        for (const line of run.logs) res.write(`event: log\ndata: ${JSON.stringify(line)}\n\n`);
        run.clients.add(res);
        req.on('close', () => run.clients.delete(res));
        return;
      }

      // POST /api/update — pull the latest version from GitHub (git pull --ff-only)
      if (method === 'POST' && pathname === '/api/update') {
        if (run.active) return sendJson(res, 409, { error: 'Ein Lauf ist aktiv – bitte zuerst beenden.' });
        // The desktop app updates itself from GitHub Releases (desktop/updater.js);
        // its install directory is no git checkout.
        if (IS_DESKTOP) {
          return sendJson(res, 200, { ok: false, output: 'Die Desktop-App aktualisiert sich über „Aktualisieren“ in den Einstellungen, nicht per git pull.' });
        }

        const inside = await git(['rev-parse', '--is-inside-work-tree']);
        if (inside.code !== 0 || inside.out.trim() !== 'true') {
          return sendJson(res, 200, { ok: false, output: 'Kein Git-Repository – Update nur möglich, wenn das Projekt per "git clone" installiert wurde.' });
        }

        const before = (await git(['rev-parse', 'HEAD'])).out.trim();
        log('Update angefordert – git pull …');
        const pull = await git(['pull', '--ff-only']);
        const after = (await git(['rev-parse', 'HEAD'])).out.trim();
        const updated = before !== '' && after !== '' && before !== after;

        let depsChanged = false;
        if (updated) {
          const diff = await git(['diff', '--name-only', before, after]);
          depsChanged = /(^|\n)(package\.json|package-lock\.json)(\n|$)/.test(diff.out);
        }

        if (pull.code !== 0) {
          log('Update fehlgeschlagen.');
          return sendJson(res, 200, { ok: false, output: pull.out });
        }
        log(updated ? 'Update angewendet.' : 'Bereits aktuell.');
        return sendJson(res, 200, { ok: true, updated, depsChanged, needsRestart: updated, output: pull.out });
      }

      // ---- Backups (operator-wide: cover the whole DB, all clients) ----

      // GET /api/backups — list existing backups + current settings
      if (method === 'GET' && pathname === '/api/backups') {
        return sendJson(res, 200, {
          backups: listBackups(),
          enabled: isDailyEnabled(),
          retentionDays: retentionDays(),
        });
      }

      // POST /api/backups — create a manual snapshot now
      if (method === 'POST' && pathname === '/api/backups') {
        try {
          const backup = await createBackup('manual');
          return sendJson(res, 200, { ok: true, backup });
        } catch (err) {
          log(`Backup failed: ${err.message}`);
          return sendJson(res, 500, { error: `Sicherung fehlgeschlagen: ${err.message}` });
        }
      }

      // GET /api/backups/download?file=… — download a backup file
      if (method === 'GET' && pathname === '/api/backups/download') {
        let full;
        try { full = resolveBackupPath(url.searchParams.get('file')); }
        catch (err) { return sendJson(res, 404, { error: err.message }); }
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${path.basename(full)}"`,
        });
        return createReadStream(full).pipe(res);
      }

      // POST /api/backups/upload — accept an externally stored backup file (raw body)
      if (method === 'POST' && pathname === '/api/backups/upload') {
        const tmp = path.join(BACKUP_DIR, `.upload-${Date.now()}.tmp`);
        try {
          await streamToFile(req, tmp);
          const backup = ingestUpload(tmp);   // validates; throws (and cleans up) if invalid
          return sendJson(res, 200, { ok: true, backup });
        } catch (err) {
          log(`Upload rejected: ${err.message}`);
          return sendJson(res, 400, { error: `Upload abgelehnt: ${err.message}` });
        }
      }

      // POST /api/backups/restore { file } — restore a backup. Always takes a fresh
      // pre-import safety backup FIRST, so the current state is never lost.
      if (method === 'POST' && pathname === '/api/backups/restore') {
        // run.active only knows the run this GUI started; the lock also covers
        // the scheduler's own run in its separate process.
        if (run.active || getRunLock()) return sendJson(res, 409, { error: 'Ein Lauf ist aktiv – bitte zuerst beenden bzw. abwarten.' });
        let full;
        try { full = resolveBackupPath(JSON.parse(await readBody(req) || '{}').file); }
        catch (err) { return sendJson(res, 400, { error: err.message }); }
        try {
          const safetyBackup = await createBackup('preimport');   // safety net before any change
          restoreFromBackup(full);                                // atomic; rolls back on error
          log(`Restored from ${path.basename(full)} (safety: ${safetyBackup.file}).`);
          return sendJson(res, 200, { ok: true, safetyBackup });
        } catch (err) {
          log(`Restore failed: ${err.message}`);
          return sendJson(res, 500, { error: `Wiederherstellung fehlgeschlagen: ${err.message}` });
        }
      }

      // POST /api/restart — restart the GUI server itself
      if (method === 'POST' && pathname === '/api/restart') {
        if (run.active) return sendJson(res, 409, { error: 'Ein Lauf ist aktiv – bitte zuerst beenden.' });
        sendJson(res, 200, { ok: true });
        log('Neustart angefordert …');
        // Under pm2/systemd or the desktop app, exiting is enough — the manager
        // restarts us. Otherwise re-exec a detached copy of this process. The new
        // instance retries binding the port (see server 'error' handler) until this
        // one has released it.
        const managed = process.env.pm_id !== undefined || IS_DESKTOP;
        setTimeout(() => {
          if (!managed) {
            const child = spawn(process.argv[0], process.argv.slice(1), {
              cwd: ROOT, env: process.env, detached: true, stdio: 'inherit',
            });
            child.unref();
          }
          process.exit(0);
        }, 300);
        return;
      }

      return sendJson(res, 404, { error: 'unknown endpoint' });
    }

    // ---- Static files ----
    if (method === 'GET') return serveStatic(req, res, pathname);

    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method not allowed');
  } catch (err) {
    log(`ERROR ${method} ${pathname}: ${err.message}`);
    sendJson(res, 500, { error: err.message });
  }
});

// On restart the freshly spawned process may briefly race the old one for the
// port; retry binding until it is released instead of crashing.
let bindRetries = 0;
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE' && bindRetries < 30) {
    if (bindRetries++ === 0) log(`Port ${PORT} noch belegt – warte auf Freigabe …`);
    setTimeout(() => server.listen(PORT, HOST), 300);
  } else {
    log(`FATAL: ${err.message}`);
    process.exit(1);
  }
});
server.listen(PORT, HOST, () => {
  log(`GUI ready → http://localhost:${PORT}`);
  const port = server.address()?.port || PORT;
  mcpEndpointUrl = `http://127.0.0.1:${port}`;
  // Tell the MCP server where we listen: the desktop app picks its port
  // dynamically. Desktop only — a dev/test instance or the operator sandbox
  // shares data/ with the real GUI and would otherwise point the assistant at
  // the wrong database. Best effort — a failure must never take the GUI down.
  if (IS_DESKTOP) try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFile(path.join(DATA_DIR, 'mcp-endpoint.json'),
      JSON.stringify({ url: mcpEndpointUrl, pid: process.pid, startedAt: new Date().toISOString() }), 'utf-8')
      .catch(err => log(`MCP-Endpunktdatei nicht geschrieben: ${err.message}`));
  } catch (err) { log(`MCP-Endpunktdatei nicht geschrieben: ${err.message}`); }
});

// Daily DB backup: check on startup, then every 6h so a long-running server still
// creates one after crossing midnight. Idempotent — skips if today's already exists.
// Skip while a run is active: the spawned `--once` child is writing, and a snapshot
// taken mid-run can capture a stale state. The next 6h tick (or the scheduler, which
// backs up before its own run) catches up once the run finishes.
function safeDailyBackup() {
  if (run.active || getRunLock()) {
    log('Daily backup deferred — a run is active.');
    return;
  }
  maybeRunDailyBackup().catch(err => log(`Daily backup check failed: ${err.message}`));
}
// Installs set up before the chat id was stored per client.
try { adoptEnvTelegramChat(); } catch (err) { log(`Telegram-Chat-ID nicht übernommen: ${err.message}`); }
safeDailyBackup();
setInterval(safeDailyBackup, 6 * 60 * 60 * 1000).unref();
