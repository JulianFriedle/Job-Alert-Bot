// Auto-apply worker — runs ONLY in the scheduler process, strictly one
// Playwright job at a time. Each tick it advances the application queue:
//
//   prepare: queued → preparing → (awaiting_answers | ready_for_review)
//   submit:  approved → submitting → (submitted | failed)
//   dry-run: approved → submitting → ready_for_review (form filled, NOT sent;
//            dry_run_at records the rehearsal and approved_at is cleared —
//            the approval was used up. GUI and Telegram show "Probelauf
//            erfolgreich" and offer another rehearsal, or the real send once
//            APPLY_DRY_RUN=false. Every send still needs a fresh approval.)
//
// Every state change goes through claimApplication (atomic compare-and-set),
// so the GUI or Telegram acting on the same row at the same moment can never
// race the worker. Nothing is EVER submitted from any state but `approved`,
// and even then the kill switch, daily cap and cooldown are checked first.
import { reloadEnv } from './env.js';
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';

import {
  getApplicationsByState, getCredentialRow, getApplicationById, claimApplication,
  updateApplication, logApplicationEvent, getJobById, getClient, setJobEasyApply,
  setApplicationStatus, countSubmittedToday, getLastSubmittedAt, getLibraryAnswers,
  upsertLibraryAnswer,
} from './database.js';
import { generateCoverLetter } from './cover-letter.js';
import { getLatestDocument, getClientAssets } from './database.js';
import { renderDocumentHtml, toPlainText, documentFileName } from './markdown-doc.js';
import { documentCss } from './application-docs.js';
import { renderPdf } from './pdf.js';
import { getAuthenticatedContext, LoginChallengeError, MissingCredentialsError, InvalidCredentialsError } from './platform-login.js';
import { launchPlatformBrowser, isTruthy, isApplyDryRun, jitter } from './scrapers/browser.js';
import { parseQuestions, prefillFromLibrary, unansweredRequired, libraryRowsFromQuestions } from './questions.js';
import { sendNextQuestion, sendReviewSummary, sendInfoToClient } from './telegram-bot.js';
import * as stepstoneApplier from './appliers/stepstone.js';
import * as linkedinApplier from './appliers/linkedin.js';
import * as indeedApplier from './appliers/indeed.js';
import { DATA_DIR } from './paths.js';

const ARTIFACTS_DIR = path.join(DATA_DIR, 'apply-artifacts');
const CV_DIR = path.join(DATA_DIR, 'cv');

const APPLIERS = { stepstone: stepstoneApplier, linkedin: linkedinApplier, indeed: indeedApplier };

// Hard per-platform caps — the env/client cap can only lower these. LinkedIn
// and Indeed suspend accounts over automation far quicker than StepStone.
const PLATFORM_HARD_CAP = { linkedin: 5, indeed: 5, stepstone: 10 };

const TICK_MS = 45_000;
const MAX_ATTEMPTS = 3;

function log(msg) {
  console.log(`[${new Date().toISOString()}] [apply-worker] ${msg}`);
}

// The switches the worker obeys. They are changed in the GUI — another process —
// so each tick re-reads them from the .env instead of trusting what this
// long-lived process loaded at startup: turning the dry run back on, or
// auto-apply off, has to hold for the very next application.
export const LIVE_SETTINGS = [
  'AUTO_APPLY_ENABLED', 'APPLY_DRY_RUN', 'APPLY_DAILY_CAP', 'APPLY_COOLDOWN_MINUTES', 'APPLY_HEADFUL',
];

// ── Login challenges ─────────────────────────────────────────────────────────
// A challenge (2FA, CAPTCHA, checkpoint, a login the platform turned down) is
// never solved here, and trying again a tick later only types the password
// into the same wall — which is what gets an account locked. So a challenged
// (client, platform) pauses: its applications are skipped until the user logs
// in successfully or saves new credentials (both move login_state off
// 'challenge'), or until the pause has run out. The user is told once per pause.
export const CHALLENGE_PAUSE_MS = 6 * 60 * 60 * 1000;
const challenged = new Map(); // `${clientId}\u0000${platform}` → time of the challenge (ms)
const challengeKey = (clientId, platform) => `${clientId}\u0000${platform}`;

// `loginState` is the stored login_state of that (client, platform).
export function isLoginPaused(clientId, platform, loginState, now = Date.now()) {
  const key = challengeKey(clientId, platform);
  const at = challenged.get(key);
  if (at == null) return false;
  if (loginState !== 'challenge' || now - at >= CHALLENGE_PAUSE_MS) {
    challenged.delete(key);
    return false;
  }
  return true;
}

export function noteLoginChallenge(clientId, platform, now = Date.now()) {
  challenged.set(challengeKey(clientId, platform), now);
}

// Test-only.
export function resetLoginPauses() { challenged.clear(); }

const loginPaused = (app) =>
  isLoginPaused(app.client_id, app.platform, getCredentialRow(app.client_id, app.platform)?.login_state);

async function onLoginChallenge(app, client, err) {
  noteLoginChallenge(app.client_id, app.platform);
  logApplicationEvent(app.id, 'login_challenge', err.message);
  const hours = Math.round(CHALLENGE_PAUSE_MS / 3600000);
  await sendInfoToClient(client,
    `⚠️ ${err.message} Bewerbungen auf ${app.platform} pausieren, bis der Login in der GUI (Zugangsdaten → Login testen) wieder klappt — spätestens in ${hours} Std. wird es erneut versucht.`
  ).catch(() => {});
  log(`  Login-Challenge: ${err.message} — ${app.platform} pausiert.`);
}

const autoApplyEnabled = () => isTruthy(process.env.AUTO_APPLY_ENABLED);
const dryRun = () => isApplyDryRun();
const cooldownMinutes = () => Number(process.env.APPLY_COOLDOWN_MINUTES) || 15;

function effectiveDailyCap(client, platform) {
  const envCap = Number(process.env.APPLY_DAILY_CAP);
  const caps = [
    PLATFORM_HARD_CAP[platform] ?? 10,
    Number.isFinite(envCap) ? envCap : 10,
  ];
  if (client?.max_applies_per_day != null) caps.push(Number(client.max_applies_per_day));
  return Math.min(...caps);
}

function screenshotFn(appId, page) {
  const dir = path.join(ARTIFACTS_DIR, appId);
  mkdirSync(dir, { recursive: true });
  return async (name, altPage) => {
    const p = altPage || page;
    const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${name}.png`);
    await p.screenshot({ path: file }).catch(() => {});
    return file;
  };
}

function cvPathFor(clientId) {
  return path.join(CV_DIR, `${clientId}.pdf`);
}

// The CV to upload for this job: the tailored one from the GUI (rendered fresh
// to a PDF) when it exists, otherwise the uploaded general CV.
async function cvPathForJob(clientId, job) {
  const doc = getLatestDocument(clientId, job.id, 'cv');
  if (!doc) return cvPathFor(clientId);
  try {
    const html = renderDocumentHtml(doc.markdown, { css: documentCss('cv'), assets: getClientAssets(clientId) });
    const dir = path.join(CV_DIR, clientId);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, documentFileName({ company: job.company || job.title, kind: 'cv' }));
    writeFileSync(file, await renderPdf(html));
    return file;
  } catch (err) {
    log(`Angepasster Lebenslauf konnte nicht gerendert werden (nutze Standard-CV): ${err.message}`);
    return cvPathFor(clientId);
  }
}

// Plain text of the tailored cover letter from the GUI, if there is one.
function tailoredCoverLetter(clientId, jobId) {
  const doc = getLatestDocument(clientId, jobId, 'cover');
  return doc ? toPlainText(doc.markdown) : '';
}

// ── Prepare pass ─────────────────────────────────────────────────────────────

async function preparePass() {
  // Oldest first, but never one whose login is paused — and a paused platform
  // must not hold up the applications behind it.
  const app = getApplicationsByState('queued').find(a => !loginPaused(a));
  if (!app) return false;
  const job = getJobById(app.client_id, app.job_id);
  const client = getClient(app.client_id);
  if (!job || !client) {
    claimApplication(app.id, 'queued', 'failed');
    updateApplication(app.id, { error: 'Job oder Klient nicht mehr vorhanden' });
    return true;
  }
  if (!claimApplication(app.id, 'queued', 'preparing')) return false;
  log(`Prepare: "${job.title}" (${app.platform}) für ${client.name}`);
  logApplicationEvent(app.id, 'prepare_start');

  // Cover letter first — no browser needed, and reused on retries.
  // A tailored cover letter from the GUI wins over a freshly generated one.
  let coverLetter = app.cover_letter || tailoredCoverLetter(app.client_id, app.job_id);
  if (coverLetter && !app.cover_letter) updateApplication(app.id, { cover_letter: coverLetter });
  if (!coverLetter) {
    try {
      coverLetter = await generateCoverLetter(job);
      updateApplication(app.id, { cover_letter: coverLetter });
    } catch (err) {
      log(`Anschreiben fehlgeschlagen (weiter ohne): ${err.message}`);
    }
  }

  // The browser launch lives INSIDE the try: a launch failure must run the
  // same claim-based error handling below, or the row is stranded in `preparing`.
  let browser = null;
  try {
    browser = await launchPlatformBrowser();
    const context = await getAuthenticatedContext(browser, app.client_id, app.platform);
    const page = await context.newPage();
    const screenshot = screenshotFn(app.id, page);

    const result = await APPLIERS[app.platform].prepare(page, job, { cvPath: await cvPathForJob(app.client_id, job) });

    if (result.external) {
      // Turned out to be an off-site application after all.
      setJobEasyApply(app.client_id, app.job_id, 0);
      claimApplication(app.id, 'preparing', 'discarded');
      logApplicationEvent(app.id, 'external_apply', 'Kein Einfach-bewerben — externes Formular');
      log(`  → extern (kein Einfach bewerben), verworfen.`);
      return true;
    }
    if (result.unsupported) {
      await screenshot('prepare-unsupported');
      claimApplication(app.id, 'preparing', 'failed');
      updateApplication(app.id, { error: `Nicht unterstützt: ${result.unsupported}`, attempts: (app.attempts || 0) + 1 });
      logApplicationEvent(app.id, 'failed', `unsupported: ${result.unsupported}`);
      return true;
    }

    // Pre-fill from the answer library, then decide the next state.
    const questions = result.questions || [];
    const filled = prefillFromLibrary(questions, getLibraryAnswers(app.client_id));
    updateApplication(app.id, {
      questions_json: JSON.stringify(questions),
      prepared_at: new Date().toISOString(),
    });
    logApplicationEvent(app.id, 'questions_found', `${questions.length} Frage(n), ${filled} aus Bibliothek vorbefüllt`);

    if (unansweredRequired(questions).length > 0) {
      claimApplication(app.id, 'preparing', 'awaiting_answers');
      log(`  → ${unansweredRequired(questions).length} offene Pflichtfrage(n) — frage per Telegram.`);
      await sendNextQuestion(app.id).catch(err => log(`Telegram-Frage fehlgeschlagen: ${err.message}`));
    } else {
      claimApplication(app.id, 'preparing', 'ready_for_review');
      log(`  → bereit zur Freigabe.`);
      await sendReviewSummary(app.id).catch(err => log(`Telegram-Review fehlgeschlagen: ${err.message}`));
    }
    return true;
  } catch (err) {
    if (err instanceof LoginChallengeError) {
      // Not the application's fault — back to queued, picked up again once
      // the login pause is over.
      claimApplication(app.id, 'preparing', 'queued');
      await onLoginChallenge(app, client, err);
    } else if (err instanceof MissingCredentialsError || err instanceof InvalidCredentialsError) {
      // Terminal: retrying with the same missing/wrong credentials would only
      // hammer the platform's login. attempts is pinned so Retry stays blocked.
      claimApplication(app.id, 'preparing', 'failed');
      updateApplication(app.id, { error: err.message, attempts: MAX_ATTEMPTS });
      logApplicationEvent(app.id, 'failed', err.message);
      log(`  ${err.message}`);
    } else {
      claimApplication(app.id, 'preparing', 'failed');
      updateApplication(app.id, { error: err.message, attempts: (app.attempts || 0) + 1 });
      logApplicationEvent(app.id, 'failed', `prepare: ${err.message}`);
      log(`  Prepare-Fehler: ${err.message}`);
    }
    return true;
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

// ── Submit pass ──────────────────────────────────────────────────────────────

async function submitPass() {
  // Walk ALL approved rows (oldest first) and take the first whose platform is
  // neither capped nor cooling down — a blocked LinkedIn row must not
  // head-of-line-block StepStone/Indeed submissions. A skipped row stays in
  // `approved` and is reconsidered on a later tick.
  const blockedKeys = new Set(); // avoids duplicate log lines per platform
  let app = null, job = null, client = null;
  for (const cand of getApplicationsByState('approved')) {
    const candJob = getJobById(cand.client_id, cand.job_id);
    const candClient = getClient(cand.client_id);
    if (!candJob || !candClient) {
      claimApplication(cand.id, 'approved', 'failed');
      updateApplication(cand.id, { error: 'Job oder Klient nicht mehr vorhanden' });
      return true;
    }

    if (loginPaused(cand)) continue;

    // Safety rails BEFORE any browser work.
    const cap = effectiveDailyCap(candClient, cand.platform);
    if (countSubmittedToday(cand.client_id, cand.platform) >= cap) {
      if (!blockedKeys.has(`cap:${cand.client_id}:${cand.platform}`)) {
        blockedKeys.add(`cap:${cand.client_id}:${cand.platform}`);
        log(`Cap erreicht (${cap}/Tag, ${cand.platform}) — "${candJob.title}" wartet bis morgen.`);
      }
      continue;
    }
    const last = getLastSubmittedAt(cand.platform);
    if (last) {
      const ageMin = (Date.now() - Date.parse(last)) / 60000;
      const needed = cooldownMinutes() + jitter(0, 5);
      if (ageMin < needed) {
        if (!blockedKeys.has(`cooldown:${cand.platform}`)) {
          blockedKeys.add(`cooldown:${cand.platform}`);
          log(`Cooldown (${ageMin.toFixed(1)} < ${needed} Min, ${cand.platform}) — später.`);
        }
        continue;
      }
    }
    app = cand; job = candJob; client = candClient;
    break;
  }
  if (!app) return false;

  if (!claimApplication(app.id, 'approved', 'submitting')) return false;
  log(`Submit: "${job.title}" (${app.platform}) für ${client.name}${dryRun() ? ' [DRY-RUN]' : ''}`);
  logApplicationEvent(app.id, 'submit_start', dryRun() ? 'dry-run' : null);

  // Browser launch INSIDE the try — a launch failure must hit the claim-based
  // error handling below, or the row is stranded in `submitting`, the one
  // state no GUI/Telegram path can leave.
  let browser = null;
  try {
    browser = await launchPlatformBrowser();
    const context = await getAuthenticatedContext(browser, app.client_id, app.platform);
    const page = await context.newPage();
    const screenshot = screenshotFn(app.id, page);
    const questions = parseQuestions(app.questions_json);

    const result = await APPLIERS[app.platform].submit(page, app, job, {
      questions,
      coverLetter: app.cover_letter || '',
      cvPath: await cvPathForJob(app.client_id, job),
      dryRun: dryRun(),
      screenshot,
    });

    if (result.ok && result.dryRun) {
      claimApplication(app.id, 'submitting', 'ready_for_review');
      updateApplication(app.id, { dry_run_at: new Date().toISOString(), approved_at: null, error: null });
      logApplicationEvent(app.id, 'dry_run_complete', 'Formular ausgefüllt, NICHT gesendet (APPLY_DRY_RUN)');
      await sendInfoToClient(client, `🧪 Probelauf abgeschlossen für "${job.title}" — nichts wurde gesendet. Zum echten Versand APPLY_DRY_RUN=false setzen.`).catch(() => {});
      log(`  Dry-Run fertig — Screenshot unter data/apply-artifacts/${app.id}/`);
      return true;
    }
    if (result.ok) {
      claimApplication(app.id, 'submitting', 'submitted');
      updateApplication(app.id, { submitted_at: new Date().toISOString(), error: null });
      logApplicationEvent(app.id, 'submitted', result.confirmation || null);
      // Job status → applied (writes the status_history entry too), and every
      // final answer is remembered for the next application.
      setApplicationStatus(app.client_id, app.job_id, 'applied');
      for (const row of libraryRowsFromQuestions(parseQuestions(getApplicationById(app.id).questions_json))) {
        upsertLibraryAnswer(app.client_id, row);
      }
      await sendInfoToClient(client, `🚀 Bewerbung gesendet: "${job.title}" (${app.platform}). Bestätigung: ${result.confirmation || 'siehe Plattform'}`).catch(() => {});
      log(`  ✔ gesendet.`);
      return true;
    }

    claimApplication(app.id, 'submitting', 'failed');
    updateApplication(app.id, {
      error: result.error || 'Unbekannter Fehler',
      // clicked = the send button was pressed but no confirmation was found;
      // the outcome is unknown, so attempts is pinned — a blind retry could
      // submit the same application to the employer a second time.
      attempts: result.clicked ? MAX_ATTEMPTS : (app.attempts || 0) + 1,
    });
    logApplicationEvent(app.id, 'failed', `submit: ${result.error}${result.clicked ? ' (nach Klick — Ergebnis unbekannt, Retry gesperrt)' : ''}`);
    log(`  ✗ ${result.error}`);
    return true;
  } catch (err) {
    if (err instanceof LoginChallengeError) {
      claimApplication(app.id, 'submitting', 'approved'); // retry after manual login
      await onLoginChallenge(app, client, err);
    } else if (err instanceof MissingCredentialsError || err instanceof InvalidCredentialsError) {
      claimApplication(app.id, 'submitting', 'failed');
      updateApplication(app.id, { error: err.message, attempts: MAX_ATTEMPTS });
      logApplicationEvent(app.id, 'failed', err.message);
    } else {
      claimApplication(app.id, 'submitting', 'failed');
      updateApplication(app.id, { error: err.message, attempts: (app.attempts || 0) + 1 });
      logApplicationEvent(app.id, 'failed', `submit: ${err.message}`);
    }
    log(`  Submit-Fehler: ${err.message}`);
    return true;
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

// ── Loop ─────────────────────────────────────────────────────────────────────

let ticking = false;

async function tick() {
  if (ticking) return;
  reloadEnv(LIVE_SETTINGS);
  if (!autoApplyEnabled()) return;
  ticking = true;
  try {
    await preparePass();
    await submitPass();
  } catch (err) {
    log(`Tick-Fehler: ${err.message}`);
  } finally {
    ticking = false;
  }
}

// Crash recovery: `preparing`/`submitting` are transient worker states; rows
// still in them at startup were stranded by a previous process death. Prepare
// is idempotent → back to `queued`. A submit may or may not have gone through,
// so those rows become `failed` with attempts pinned — never blindly resent.
function reapStrandedApplications() {
  for (const app of getApplicationsByState('preparing')) {
    if (claimApplication(app.id, 'preparing', 'queued')) {
      logApplicationEvent(app.id, 'requeued', 'Prozessneustart während prepare');
      log(`Requeued (Neustart während prepare): App ${app.id.slice(0, 8)}`);
    }
  }
  for (const app of getApplicationsByState('submitting')) {
    if (claimApplication(app.id, 'submitting', 'failed')) {
      updateApplication(app.id, {
        error: 'Prozess wurde während des Versands beendet — Ergebnis unbekannt, bitte auf der Plattform prüfen.',
        attempts: MAX_ATTEMPTS,
      });
      logApplicationEvent(app.id, 'failed', 'Prozessneustart während submit — Ergebnis unbekannt');
      log(`Als fehlgeschlagen markiert (Neustart während submit): App ${app.id.slice(0, 8)}`);
    }
  }
}

export function startApplyWorker() {
  reapStrandedApplications();
  if (!autoApplyEnabled()) {
    log('AUTO_APPLY_ENABLED ist aus — Worker bleibt inaktiv (Schalter wird pro Tick geprüft).');
  } else {
    log(`Worker gestartet — Tick alle ${TICK_MS / 1000}s${dryRun() ? ', DRY-RUN aktiv' : ''}.`);
  }
  setInterval(tick, TICK_MS).unref();
  tick();
}
