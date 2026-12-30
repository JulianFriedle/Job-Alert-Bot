// ── Job posting text: limits, extraction, truncation check ───────────────────
// The full posting is stored; each consumer decides how much of it it sends.
// The end of a posting matters for application documents (contact person,
// documents asked for, start date), but not for the relevance score — so the
// analyzer keeps a lower limit and its cost per job stays the same.

// Safety cap for what is stored. Real postings are well below this.
export const MAX_DESCRIPTION_CHARS = 20000;

// What the relevance analysis sees per job.
export const ANALYZER_DESCRIPTION_CHARS = 4000;

// Up to 2.4.0 postings were stored cut to exactly this length.
const LEGACY_DESCRIPTION_CHARS = 4000;

export function capDescription(text) {
  return String(text ?? '').slice(0, MAX_DESCRIPTION_CHARS);
}

// A text that fills a limit exactly was cut there; a posting that happens to
// have that length is rare enough to accept a needless second look.
export function isTruncatedDescription(text) {
  const n = String(text ?? '').length;
  return n === LEGACY_DESCRIPTION_CHARS || n >= MAX_DESCRIPTION_CHARS;
}

// A re-fetched text replaces the stored one unless it is much shorter (error
// page, expired posting). It may be somewhat shorter and still be the better
// one: the old text can carry a cookie banner the new one no longer has.
export function isBetterDescription(fresh, old) {
  const a = String(fresh ?? '').trim();
  const b = String(old ?? '').trim();
  return a !== b && a.length >= 300 && a.length >= b.length * 0.6;
}

// Runs in the browser (page.evaluate) — must stay self-contained.
export function extractPostingText() {
  const NOISE =
    'nav, header, footer, script, style, noscript, ' +
    '[class*="apply"], [class*="share"], [class*="social"], ' +
    'button, iframe, [aria-hidden="true"]';
  const CONSENT =
    '#onetrust-consent-sdk, #CybotCookiebotDialog, #usercentrics-root, [data-automation-id="legalNotice"], ' +
    '[id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i]';
  const BLOCKS = 'p, li, br, div, section, tr, dt, dd, h1, h2, h3, h4, h5, h6';

  const textOf = (root) => {
    const clone = root.cloneNode(true);
    for (const el of clone.querySelectorAll(NOISE)) el.remove();
    // Some sites put "cookie"/"consent" on a wrapper around the whole page;
    // only drop such an element when it is a small part of the text.
    const total = clone.textContent.length;
    for (const el of clone.querySelectorAll(CONSENT)) {
      if (el.textContent.length < total / 2) el.remove();
    }
    // textContent glues neighbouring blocks together ("…SchnittstellenIn enger…").
    for (const el of clone.querySelectorAll(BLOCKS)) el.after(' ');
    return clone.textContent.replace(/\s+/g, ' ').trim();
  };

  const selectors = [
    // Job-board platforms (LinkedIn guest, StepStone, Indeed)
    '.show-more-less-html__markup', '.description__text',
    '[data-at="job-ad-content"]', '#jobDescriptionText',
    // Workday
    '[data-automation-id="jobPostingDescription"]',
    '[class*="job-description"]', '[class*="jobDescription"]',
    '[class*="job-detail"]',      '[class*="jobDetail"]',
    '[class*="vacancy-body"]',    '[class*="position-description"]',
    '[class*="job-content"]',     '[class*="jobContent"]',
    '[class*="job-body"]',        '[class*="requisition"]',
    'article', 'main', '[role="main"]',
  ];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const text = textOf(el);
    if (text.length > 150) return text;
  }
  return document.body ? textOf(document.body) : '';
}

// Runs in the browser (page.evaluate) — must stay self-contained. Many career
// pages ship schema.org data for search engines ("JobPosting"); Workday also
// shows the location next to the text, outside the description element.
export function extractPostingLocation() {
  const clean = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
  const nameOf = (v) => clean(typeof v === 'object' && v ? v.name : v);
  const list = (v) => (Array.isArray(v) ? v : v ? [v] : []);
  const places = [];
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    let data;
    try { data = JSON.parse(script.textContent); } catch { continue; }
    for (const node of list(data).flatMap(d => [d, ...list(d?.['@graph'])])) {
      if (!list(node?.['@type']).includes('JobPosting')) continue;
      for (const place of list(node.jobLocation)) {
        const a = place?.address;
        const text = typeof a === 'string' ? clean(a)
          : [clean(a?.addressLocality), nameOf(a?.addressCountry)].filter(Boolean).join(', ');
        if (text) places.push(text);
      }
    }
  }
  if (!places.length) {
    for (const el of document.querySelectorAll('[data-automation-id="locations"] dd')) places.push(clean(el.textContent));
  }
  return [...new Set(places.filter(Boolean))].slice(0, 5).join(' / ').slice(0, 200);
}
