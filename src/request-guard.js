// ── Requests from other websites ─────────────────────────────────────────────
// Pure checks behind the API gate in server.js (see the comment there): who may
// send state-changing requests, and under which host names the GUI answers
// without a login. No I/O — unit-tested in test/request-guard.test.js.
import net from 'net';

const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

export function hostOf(value) {
  try { return new URL(`http://${String(value || '').trim()}`).hostname.toLowerCase(); }
  catch { return ''; }
}

export function isCrossSiteWrite(method, headers) {
  if (SAFE_METHODS.includes(String(method || '').toUpperCase())) return false;
  const site = String(headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (site) return site !== 'same-origin' && site !== 'none';
  const origin = String(headers.origin || '').trim();
  if (!origin) return false;
  let originHost;
  try { originHost = new URL(origin).host.toLowerCase(); } catch { return true; }
  // Behind a reverse proxy the browser's host may arrive as X-Forwarded-Host.
  const own = [headers.host, ...String(headers['x-forwarded-host'] || '').split(',')]
    .map(h => String(h || '').trim().toLowerCase()).filter(Boolean);
  return !own.includes(originHost);
}

const LOCAL_SUFFIXES = ['.local', '.lan', '.internal', '.home.arpa', '.localhost'];

export function isAllowedHost(hostHeader, env = process.env) {
  const host = hostOf(hostHeader);
  if (!host) return false;
  const bare = host.replace(/^\[|\]$/g, '');
  if (net.isIP(bare)) return true;                       // rebinding needs a name
  if (!host.includes('.')) return true;                  // localhost, a NAS name, a compose service
  if (LOCAL_SUFFIXES.some(s => host.endsWith(s))) return true;
  return String(env.GUI_ALLOWED_HOSTS || '').split(',')
    .map(h => hostOf(h) || h.trim().toLowerCase()).filter(Boolean).includes(host);
}
