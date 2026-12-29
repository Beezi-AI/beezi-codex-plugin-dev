import path from 'path';
import { readJson, writeJsonSecure } from './fs-store.mjs';
import { accountDir } from './paths.mjs';
import { readBrokenSince, stampRevoked } from './telemetry-auth.mjs';

// The re-login reminder: which accounts SessionStart asks to sign in again, and the "Skip, don't
// remind me" answer. File reads only (the index rows the caller passes, auth-state.json, one skip
// file per account): no request and no credential read, because SessionStart calls it.
export const RELOGIN_AFTER_MS = 48 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// `{ brokenSince }`: the break the user skipped. A later break has a new `since`, so it asks again.
const skipFile = (key) => path.join(accountDir(key), 'relogin-dismissed.json');

// Accounts broken for 48h or more (exactly 48h counts) that the user has not skipped for this very
// break, the default first, then by email. A revoked row is never authenticated again, so one revoked
// before the stamp existed is stamped here, once. One bad account drops only itself.
export function reloginCandidates({ rows, defaultKey, now }) {
  const out = [];
  for (const row of rows) {
    if (row == null || (row.status !== 'linked' && row.status !== 'revoked')) continue;
    try {
      if (row.status === 'revoked') stampRevoked(row.key, now);
      const brokenSince = readBrokenSince(row.key, now);
      if (brokenSince == null || now - brokenSince < RELOGIN_AFTER_MS) continue;
      const skip = readJson(skipFile(row.key), null);
      if (skip != null && skip.brokenSince === brokenSince) continue;
      out.push({ key: row.key, email: row.email || row.key, brokenSince, days: Math.floor((now - brokenSince) / DAY_MS) });
    } catch { /* a malformed key names no file */ }
  }
  const rank = (c) => (c.key === defaultKey ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b) || a.email.localeCompare(b.email));
}

// Remembers "don't remind me" for the current break; false when there is nothing to skip. A write
// that fails throws: the user must not be told the answer was saved.
export function rememberSkip(key, now) {
  const brokenSince = readBrokenSince(key, now);
  if (brokenSince == null) return false;
  writeJsonSecure(skipFile(key), { brokenSince });
  return true;
}
