// Regression tests for the fixes of the full-code review (release 2.4.0):
// run lock, restore safety, request guard, live worker settings, login pause,
// notification backlog, cron fallback and the Telegram chat id of the default
// client. Offline — throwaway SQLite DB, no network, no API calls.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const TMP = mkdtempSync(path.join(tmpdir(), 'jobbot-review-'));
process.env.JOBS_DB_PATH = path.join(TMP, 'test.db');
process.env.CREDENTIALS_KEY = 'b'.repeat(64);
process.env.TELEGRAM_NOTIFICATIONS = 'on';
process.env.AUTO_APPLY_ENABLED = 'false';

import test from 'node:test';
import assert from 'node:assert/strict';

const db = await import('../src/database.js');
const guard = await import('../src/request-guard.js');
const { reloadEnv } = await import('../src/env.js');
const worker = await import('../src/apply-worker.js');
const scheduler = await import('../src/scheduler.js');
const clientConfig = await import('../src/client-config.js');
const { isTelegramEnabled } = await import('../src/notifier.js');

// ── Run lock ─────────────────────────────────────────────────────────────────

test('run lock: one holder at a time, across "processes"', () => {
  const t0 = Date.parse('2026-12-24T10:00:00Z');
  assert.equal(db.acquireRunLock('gui-child', t0), true);
  assert.equal(db.acquireRunLock('scheduler', t0 + 1000), false, 'a second run is refused');
  assert.equal(db.getRunLock(t0 + 1000).owner, 'gui-child');
  db.releaseRunLock('scheduler');                       // not the holder — no effect
  assert.equal(db.getRunLock(t0 + 1000).owner, 'gui-child');
  db.releaseRunLock('gui-child');
  assert.equal(db.getRunLock(t0 + 1000), null);
  assert.equal(db.acquireRunLock('scheduler', t0 + 2000), true);
  db.releaseRunLock('scheduler');
});

test('run lock: a holder without heartbeat goes stale and is replaced', () => {
  const t0 = Date.parse('2026-12-24T11:00:00Z');
  assert.equal(db.acquireRunLock('killed', t0), true);
  const later = t0 + db.RUN_LOCK_STALE_MS + 1000;
  assert.equal(db.getRunLock(later), null, 'stale lock reads as "no run"');
  // …but a beating one stays alive however long the run takes.
  db.touchRunLock('killed', later - 5000);
  assert.equal(db.getRunLock(later).owner, 'killed');
  assert.equal(db.acquireRunLock('next', later), false);
  assert.equal(db.acquireRunLock('next', later + db.RUN_LOCK_STALE_MS), true);
  db.releaseRunLock('next');
});

test('run_lock is not part of a restore', () => {
  assert.ok(!db.DATA_TABLES.includes('run_lock'));
});

// ── Restore must never re-send an application ────────────────────────────────

test('restore: applications on their way out need a fresh approval', () => {
  const mk = (jobId, state) => {
    const app = db.createApplication('default', jobId, 'stepstone');
    const path_ = { approved: ['preparing', 'ready_for_review', 'approved'],
      submitting: ['preparing', 'ready_for_review', 'approved', 'submitting'],
      preparing: ['preparing'], ready_for_review: ['preparing', 'ready_for_review'] }[state];
    let from = 'queued';
    for (const to of path_) { assert.ok(db.claimApplication(app.id, from, to)); from = to; }
    return app.id;
  };
  const approved = mk('r-approved', 'approved');
  db.updateApplication(approved, { approved_at: '2026-12-01T10:00:00.000Z' });
  const submitting = mk('r-submitting', 'submitting');
  const preparing = mk('r-preparing', 'preparing');
  const review = mk('r-review', 'ready_for_review');

  const counts = db.resetInFlightApplications();
  assert.deepEqual(counts, { approved: 1, submitting: 1, preparing: 1 });
  const a = db.getApplicationById(approved);
  assert.equal(a.state, 'ready_for_review');
  assert.equal(a.approved_at, null);
  const s = db.getApplicationById(submitting);
  assert.equal(s.state, 'failed');
  assert.equal(s.attempts, 3, 'retry stays blocked — the outcome is unknown');
  assert.match(s.error, /Sicherung/);
  assert.equal(db.getApplicationById(preparing).state, 'queued');
  assert.equal(db.getApplicationById(review).state, 'ready_for_review');
  assert.equal(db.getApplicationsByState('approved').length, 0);
});

// ── Request guard ────────────────────────────────────────────────────────────

test('cross-site writes are refused, own pages and non-browsers pass', () => {
  const x = guard.isCrossSiteWrite;
  // Reads are never blocked here.
  assert.equal(x('GET', { 'sec-fetch-site': 'cross-site' }), false);
  // A foreign page: fetch('http://localhost:3000/api/run', { method: 'POST', mode: 'no-cors' })
  assert.equal(x('POST', { host: 'localhost:3000', 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }), true);
  assert.equal(x('POST', { host: 'localhost:3000', 'sec-fetch-site': 'same-site' }), true);
  assert.equal(x('POST', { host: 'localhost:3000', 'sec-fetch-site': 'same-origin', origin: 'http://localhost:3000' }), false);
  // Plain http on a LAN address: no Sec-Fetch-Site, the Origin decides.
  assert.equal(x('PUT', { host: '192.168.1.20:3000', origin: 'http://192.168.1.20:3000' }), false);
  assert.equal(x('PUT', { host: '192.168.1.20:3000', origin: 'http://evil.example' }), true);
  assert.equal(x('DELETE', { host: 'localhost:3000', origin: 'null' }), true);
  // Behind a proxy that rewrites Host.
  assert.equal(x('POST', { host: 'gui:3000', 'x-forwarded-host': 'jobs.example.com', origin: 'https://jobs.example.com' }), false);
  // curl, the MCP server, the desktop shell: no browser headers at all.
  assert.equal(x('POST', { host: '127.0.0.1:3000' }), false);
});

test('host names: local ones always, others only when listed (DNS rebinding)', () => {
  const ok = (h, env = {}) => guard.isAllowedHost(h, env);
  for (const h of ['localhost:3000', '127.0.0.1:3000', '[::1]:3000', '192.168.1.20:3000', 'nas:3000', 'gui',
    'raspberrypi.local:3000', 'box.lan', 'LOCALHOST:3000']) assert.equal(ok(h), true, h);
  for (const h of ['evil.example:3000', 'rebind.attacker.net', '', undefined]) assert.equal(ok(h), false, String(h));
  assert.equal(ok('jobs.example.com', { GUI_ALLOWED_HOSTS: 'jobs.example.com, pc.tailnet.ts.net:3000' }), true);
  assert.equal(ok('pc.tailnet.ts.net:3000', { GUI_ALLOWED_HOSTS: 'jobs.example.com, pc.tailnet.ts.net:3000' }), true);
  assert.equal(ok('other.example.com', { GUI_ALLOWED_HOSTS: 'jobs.example.com' }), false);
});

// ── Live settings for the apply worker ───────────────────────────────────────

test('reloadEnv: the worker sees a switch flipped in the GUI without a restart', () => {
  const file = path.join(TMP, 'live.env');
  const env = { APPLY_DRY_RUN: 'false', AUTO_APPLY_ENABLED: 'true', APPLY_DAILY_CAP: '3', OTHER: 'keep' };
  // The user switches the dry run back on and removes the cap line.
  writeFileSync(file, 'APPLY_DRY_RUN=true\nAUTO_APPLY_ENABLED=true\n# APPLY_DAILY_CAP=10\nOTHER=changed\n');
  assert.equal(reloadEnv(worker.LIVE_SETTINGS, { file, env, pinned: new Set() }), true);
  assert.equal(env.APPLY_DRY_RUN, 'true');
  assert.equal(env.APPLY_DAILY_CAP, undefined, 'a removed key falls back to its default');
  assert.equal(env.OTHER, 'keep', 'only the named keys are touched');
});

test('reloadEnv: real environment wins, a missing file changes nothing', () => {
  const file = path.join(TMP, 'docker.env');
  writeFileSync(file, 'APPLY_DRY_RUN=false\n');
  const env = { APPLY_DRY_RUN: 'true' };
  reloadEnv(['APPLY_DRY_RUN'], { file, env, pinned: new Set(['APPLY_DRY_RUN']) });
  assert.equal(env.APPLY_DRY_RUN, 'true', 'set by Docker/shell — not overridden');
  assert.equal(reloadEnv(['APPLY_DRY_RUN'], { file: path.join(TMP, 'nope.env'), env, pinned: new Set() }), false);
  assert.equal(env.APPLY_DRY_RUN, 'true');
});

test('the worker reloads exactly the auto-apply rails', () => {
  for (const k of ['AUTO_APPLY_ENABLED', 'APPLY_DRY_RUN', 'APPLY_DAILY_CAP', 'APPLY_COOLDOWN_MINUTES'])
    assert.ok(worker.LIVE_SETTINGS.includes(k), k);
});

// ── Login challenge pause ────────────────────────────────────────────────────

test('a login challenge pauses that client+platform instead of retrying every tick', () => {
  worker.resetLoginPauses();
  const t0 = 1_000_000;
  assert.equal(worker.isLoginPaused('default', 'linkedin', 'challenge', t0), false, 'nothing noted yet');
  worker.noteLoginChallenge('default', 'linkedin', t0);
  assert.equal(worker.isLoginPaused('default', 'linkedin', 'challenge', t0 + 45_000), true, 'next tick: skipped');
  assert.equal(worker.isLoginPaused('default', 'stepstone', 'challenge', t0 + 45_000), false, 'other platform unaffected');
  assert.equal(worker.isLoginPaused('other', 'linkedin', 'challenge', t0 + 45_000), false, 'other client unaffected');
  // The pause runs out by itself…
  assert.equal(worker.isLoginPaused('default', 'linkedin', 'challenge', t0 + worker.CHALLENGE_PAUSE_MS), false);
  // …and ends at once when the user logged in (ok) or saved new credentials (unknown).
  worker.noteLoginChallenge('default', 'linkedin', t0);
  assert.equal(worker.isLoginPaused('default', 'linkedin', 'ok', t0 + 60_000), false);
  assert.equal(worker.isLoginPaused('default', 'linkedin', 'challenge', t0 + 61_000), false, 'pause is gone for good');
});

// ── Notification backlog ─────────────────────────────────────────────────────

test('backlog alerts: only live postings, fresh ones first, capped per run', () => {
  const since = '2026-12-21T00:00:00.000Z';
  const jobs = [
    { id: 'old-dead', last_seen_at: '2026-11-01T00:00:00.000Z' },
    { id: 'old-live-1', last_seen_at: '2026-12-22T00:00:00.000Z' },
    { id: 'old-live-2', last_seen_at: '2026-12-23T00:00:00.000Z' },
    { id: 'fresh', last_seen_at: '2026-12-24T00:00:00.000Z' },
    { id: 'never-seen', last_seen_at: null },
  ];
  const all = scheduler.pickJobsToNotify(jobs, new Set(['fresh']), since, 40);
  assert.deepEqual(all.picked.map(j => j.id), ['fresh', 'old-live-2', 'old-live-1']);
  assert.equal(all.waiting, 0);
  const capped = scheduler.pickJobsToNotify(jobs, new Set(['fresh']), since, 2);
  assert.deepEqual(capped.picked.map(j => j.id), ['fresh', 'old-live-2']);
  assert.equal(capped.waiting, 1);
});

test('a backlog alert is built from the stored analysis — no second Claude call', () => {
  const a = scheduler.storedAnalysis({ id: 'x', score: 8, summary: 'Passt gut.' });
  assert.deepEqual(a, { relevant: true, score: 8, summary: 'Passt gut.', reasons: [], concerns: [] });
  assert.equal(scheduler.storedAnalysis({ id: 'y' }).score, null);
});

// ── Cron ─────────────────────────────────────────────────────────────────────

test('an invalid cron expression falls back to the default instead of crashing', () => {
  assert.equal(scheduler.effectiveCronSchedule('*/30 * * * *'), '*/30 * * * *');
  assert.equal(scheduler.effectiveCronSchedule('0 25 * * *'), '0 * * * *');
  assert.equal(scheduler.effectiveCronSchedule('alle 2 stunden bitte ja'), '0 * * * *');
});

// ── Telegram chat id of the default client ───────────────────────────────────

test('the chat id from the wizard / .env reaches the default client', () => {
  process.env.TELEGRAM_BOT_TOKEN = '123:test';
  db.updateClient('default', { telegram_chat_id: null, telegram_notifications: 'on' });
  assert.equal(isTelegramEnabled(db.getClient('default')), false, 'no chat id yet');

  // Existing install: the id only ever lived in the .env.
  assert.equal(clientConfig.adoptEnvTelegramChat({ TELEGRAM_CHAT_ID: ' 987654321 ' }), true);
  assert.equal(db.getClient('default').telegram_chat_id, '987654321');
  assert.equal(isTelegramEnabled(db.getClient('default')), true);
  // A chat id set per client always wins.
  assert.equal(clientConfig.adoptEnvTelegramChat({ TELEGRAM_CHAT_ID: '111' }), false);
  assert.equal(db.getClient('default').telegram_chat_id, '987654321');
  assert.equal(clientConfig.adoptEnvTelegramChat({}), false);

  // Saving the wizard step / settings form: new id, switches follow.
  clientConfig.syncDefaultClientTelegram({ TELEGRAM_CHAT_ID: '222', TELEGRAM_NOTIFICATIONS: 'off', EXPIRY_NOTIFICATIONS: '' });
  const c = db.getClient('default');
  assert.equal(c.telegram_chat_id, '222');
  assert.equal(c.telegram_notifications, 'off');
  assert.equal(c.expiry_notifications, 'on');
  // An emptied field does not wipe a stored id.
  clientConfig.syncDefaultClientTelegram({ TELEGRAM_CHAT_ID: '', TELEGRAM_NOTIFICATIONS: '' });
  assert.equal(db.getClient('default').telegram_chat_id, '222');
  assert.equal(db.getClient('default').telegram_notifications, 'on');
});

test('TELEGRAM_NOTIFICATIONS=off in the .env switches Telegram off for every client', (t) => {
  process.env.TELEGRAM_BOT_TOKEN = '123:test';
  const client = { telegram_chat_id: '1', telegram_notifications: 'on' };
  assert.equal(isTelegramEnabled(client), true);
  process.env.TELEGRAM_NOTIFICATIONS = 'off';
  t.after(() => { process.env.TELEGRAM_NOTIFICATIONS = 'on'; });
  assert.equal(isTelegramEnabled(client), false);
});
