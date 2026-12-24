// Load .env before any other module reads process.env. Import this FIRST.
//
// From a clone or Docker this is plain `dotenv/config` (reads ./.env relative to
// the working directory), exactly as before. In the desktop app the .env lives
// in the per-user data folder instead — see paths.js.

import dotenv from 'dotenv';
import { readFileSync } from 'fs';
import path from 'path';
import { ENV_FILE } from './paths.js';

// What the real environment (shell, Docker, the desktop shell) set before the
// .env was read. dotenv never overrides those, and neither does a reload.
const fromRealEnv = new Set(Object.keys(process.env));

// The file loaded at startup: the per-user one in the desktop app, otherwise
// ./.env relative to the working directory — exactly what `dotenv/config` reads.
const LOADED_ENV_FILE = process.env.APP_DATA_DIR ? ENV_FILE : path.resolve(process.cwd(), '.env');

dotenv.config({ path: LOADED_ENV_FILE });

// Re-read the .env for the given keys. The scheduler is a long-lived process and
// the GUI — another process — is where settings are changed: without this a
// switch flipped in Einstellungen (dry run back on, auto-apply off) would only
// reach the apply worker after a restart. A key removed from the file falls back
// to its default (unset); keys from the real environment are left alone, and a
// missing or unreadable file changes nothing. `file` and `env` are injectable
// for tests.
export function reloadEnv(keys, { file = LOADED_ENV_FILE, env = process.env, pinned = fromRealEnv } = {}) {
  let parsed;
  try { parsed = dotenv.parse(readFileSync(file)); }
  catch { return false; }
  for (const key of keys) {
    if (pinned.has(key)) continue;
    if (Object.prototype.hasOwnProperty.call(parsed, key)) env[key] = parsed[key];
    else delete env[key];
  }
  return true;
}
