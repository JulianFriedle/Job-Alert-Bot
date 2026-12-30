// Posting text: storage limits, truncation check, completing old postings.
// Offline — no network, no API calls, throwaway DB. The DOM extraction runs in
// Chromium when one is installed and is skipped otherwise.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.JOBS_DB_PATH = path.join(mkdtempSync(path.join(tmpdir(), 'jobbot-desc-')), 'test.db');

import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const d = await import('../src/job-description.js');
const docs = await import('../src/application-docs.js');
const db = await import('../src/database.js');
const { countPdfPages } = await import('../src/pdf.js');
const { DEFAULT_PROMPTS } = await import('../src/prompts.js');

test('the full posting is kept, only a safety cap applies', () => {
  assert.equal(d.capDescription('x'.repeat(9000)).length, 9000);
  assert.equal(d.capDescription('x'.repeat(50000)).length, d.MAX_DESCRIPTION_CHARS);
  assert.equal(d.capDescription(null), '');
});

test('isTruncatedDescription recognizes texts cut at a limit', () => {
  assert.equal(d.isTruncatedDescription('x'.repeat(4000)), true, 'legacy limit');
  assert.equal(d.isTruncatedDescription('x'.repeat(d.MAX_DESCRIPTION_CHARS)), true);
  for (const n of [0, 3999, 4001, 9000]) assert.equal(d.isTruncatedDescription('x'.repeat(n)), false, String(n));
});

test('isBetterDescription accepts a slightly shorter text, not an error page', () => {
  const old = 'x'.repeat(4000);
  assert.equal(d.isBetterDescription('y'.repeat(6000), old), true);
  assert.equal(d.isBetterDescription('y'.repeat(3400), old), true, 'cookie banner gone');
  assert.equal(d.isBetterDescription('Seite nicht gefunden', old), false);
  assert.equal(d.isBetterDescription('', old), false);
  assert.equal(d.isBetterDescription(old, old), false);
});

test('completePosting reloads a cut posting and keeps its score', async () => {
  db.saveJob('default', { id: 'cut', title: 'Referent', url: 'https://x/job/1', description: 'x'.repeat(4000), source: 'ACME' });
  db.markAnalyzed('default', 'cut', true, 8, 'passt');
  const job = db.getJobById('default', 'cut');
  const full = 'y'.repeat(5000) + ' Ihre Ansprechpartnerin: Frau Muster';
  const out = await docs.completePosting('default', job, async (jobs) => { jobs[0].description = full; });
  assert.equal(out.description, full);
  const stored = db.getJobById('default', 'cut');
  assert.equal(stored.description, full);
  assert.equal(stored.score, 8);
  assert.equal(stored.relevant, 1);
});

test('completePosting never makes a posting worse and never throws', async () => {
  const cut = { id: 'c', title: 'T', url: 'https://x', source: 'ACME', location: 'Ulm', description: 'x'.repeat(4000) };
  let calls = 0;
  const fail = async () => { calls++; throw new Error('offline'); };
  assert.equal(await docs.completePosting('default', cut, fail), cut);
  assert.equal(await docs.completePosting('default', cut, async (j) => { calls++; j[0].description = 'expired'; }), cut);
  assert.equal(calls, 2);
  for (const job of [{ ...cut, source: 'Manuell' }, { ...cut, url: '' }, { ...cut, description: 'kurz' }])
    assert.equal(await docs.completePosting('default', job, fail), job);
  assert.equal(calls, 2, 'complete, manual and link-less jobs are not fetched');
});

test('completePosting adds a missing location and keeps a complete text', async () => {
  const text = 'z'.repeat(900);
  db.saveJob('default', { id: 'noloc', title: 'Referent', url: 'https://x/job/2', description: text, source: 'ACME' });
  db.markAnalyzed('default', 'noloc', true, 7, 'ok');
  const job = db.getJobById('default', 'noloc');
  const out = await docs.completePosting('default', job, async (j) => { j[0].description = 'n'.repeat(950); j[0].location = 'Ditzingen, Deutschland'; });
  assert.equal(out.location, 'Ditzingen, Deutschland');
  assert.equal(out.description, text, 'a complete text is not replaced');
  const stored = db.getJobById('default', 'noloc');
  assert.deepEqual([stored.location, stored.description, stored.score], ['Ditzingen, Deutschland', text, 7]);

  const gone = { ...job, location: '' };
  const err = async (j) => { j[0].description = 'Stelle nicht mehr verfügbar'; j[0].location = 'Nirgendwo'; };
  assert.equal(await docs.completePosting('default', gone, err), gone, 'an expired page changes nothing');
  const board = { ...gone, platform: 'linkedin' };
  assert.equal(await docs.completePosting('default', board, async () => { throw new Error('must not fetch'); }), board);
});

test('the prompt says when a posting is cut off and where the template comes from', () => {
  const base = { kind: 'cover', prompts: DEFAULT_PROMPTS, template: 'TPL' };
  const cut = docs.buildDocumentPrompt({ ...base, job: { title: 'T', source: 'ACME', description: 'x'.repeat(4000) } });
  assert.match(cut, /Text der Anzeige ist hier abgeschnitten/);
  assert.match(cut, /Unternehmen: ACME/, 'career-page source stands in for the company');
  assert.match(cut, /vom Bewerber geprüft/);
  const full = docs.buildDocumentPrompt({ ...base, templateIsDefault: true, job: { title: 'T', source: 'LinkedIn Suche', platform: 'linkedin', description: 'x'.repeat(4500) } });
  assert.doesNotMatch(full, /hier abgeschnitten/);
  assert.match(full, /Unternehmen: k\. A\./);
  assert.match(full, /anonymes Beispiel/);
});

test('page count and page limit note', () => {
  assert.equal(countPdfPages(Buffer.from('<</Type /Pages /Count 2>> <</Type /Page /A 1>> <</Type/Page>>')), 2);
  assert.equal(docs.pageLimitNote('cv', 2), null);
  assert.match(docs.pageLimitNote('cv', 3), /3 Seiten lang.*2 Seiten/);
  assert.match(docs.pageLimitNote('cover', 2), /höchstens eine Seite/);
});

test('extractPostingText drops cookie banners and separates blocks', async (t) => {
  let browser;
  try { browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || undefined }); }
  catch { return t.skip('no Chromium installed'); }
  try {
    const page = await browser.newPage();
    const posting = `<ul><li>${'Aufgabe '.repeat(30)}eins</li><li>Zwei</li></ul><p>Kontakt: Frau Muster</p>`;
    const text = async (html) => { await page.setContent(html); return page.evaluate(d.extractPostingText); };

    const workday = await text(`<div data-automation-id="legalNotice">Wir setzen Cookies ein</div><main><p>Loading</p></main><div>${posting}</div>`);
    assert.doesNotMatch(workday, /Cookies/, 'banner is removed from the whole-page fallback');
    assert.match(workday, /eins Zwei Kontakt: Frau Muster/);

    const wrapped = await text(`<div class="cookie-consent-page"><article>${posting}</article></div>`);
    assert.match(wrapped, /Frau Muster/);
    const wrappedBody = await text(`<div class="cookie-consent-page"><div id="cookie-bar">Cookies akzeptieren</div><div>${posting}</div></div>`);
    assert.match(wrappedBody, /Frau Muster/, 'a wrapper around the whole page is not mistaken for a banner');
    assert.doesNotMatch(wrappedBody, /Cookies akzeptieren/);
  } finally { await browser.close(); }
});

test('extractPostingLocation reads schema.org data, then Workday', async (t) => {
  let browser;
  try { browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || undefined }); }
  catch { return t.skip('no Chromium installed'); }
  try {
    const page = await browser.newPage();
    const loc = async (html) => { await page.setContent(html); return page.evaluate(d.extractPostingLocation); };
    const ld = (o) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
    const place = (addressLocality, addressCountry) => ({ '@type': 'Place', address: { addressLocality, addressCountry } });

    assert.equal(await loc(ld({ '@type': 'JobPosting', jobLocation: place('Ditzingen', 'Deutschland') })), 'Ditzingen, Deutschland');
    assert.equal(await loc(ld({ '@graph': [{ '@type': 'WebPage' }, { '@type': 'JobPosting', jobLocation: [place('Ulm', { name: 'DE' }), place('Bonn')] }] })), 'Ulm, DE / Bonn');
    assert.equal(await loc('<script type="application/ld+json">{kaputt</script><div data-automation-id="locations"><dl><dt>locations</dt><dd>Ditzingen</dd></dl></div>'), 'Ditzingen');
    assert.equal(await loc(ld({ '@type': 'Organization', address: { addressLocality: 'Berlin' } })), '', 'the company address is not the job location');
  } finally { await browser.close(); }
});
