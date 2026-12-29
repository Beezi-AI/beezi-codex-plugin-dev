import { apiBase, ENDPOINTS } from './config.mjs';
import { postJson } from './http.mjs';
import { fetchCompat } from './fetch-compat.mjs';
import { TIMELINE_FACTS_VERSION } from './timeline-facts-codex.mjs';
import crypto from 'crypto';
import path from 'path';
import { kindsOf, sessionAnonymization } from './anonymization.mjs';
import { anonValue } from './anonymize.mjs';

// The only 400 the server answers with a `code`: it does not accept this facts version.
export const TIMELINE_FACTS_VERSION_UNSUPPORTED = 'TIMELINE_FACTS_VERSION_UNSUPPORTED';
export const FACTS_BATCH_MAX_LINES = 2000;
export const FACTS_BATCH_MAX_BYTES = 1024 * 1024;
// The DTO caps per upload.
export const FACTS_MAX_MARKERS = 6000;
export const FACTS_MAX_SUBAGENTS = 1000;
const MAX_RESENDS = 5;
const ENVELOPE_BYTES = 512;
const TIMEOUT_MS_PER_CHUNK = 3000;
const TIMEOUT_CHUNK_BYTES = 256 * 1024;
const MAX_TIMEOUT_MS = 30000;

const bytesOf = (value) => Buffer.byteLength(JSON.stringify(value), 'utf-8');
const sha256 = (value) => crypto.createHash('sha256').update(value, 'utf8').digest('hex');

// The hash-mode tag of a workspace that hides nothing; a keyed one is its key's fingerprint.
export const SHA_HASH_TAG = 'sha';
export const isKeyedHashTag = (tag) => typeof tag === 'string' && tag !== SHA_HASH_TAG;
const WINDOWS_ABSOLUTE = /^([a-zA-Z]:[\\/]|\\\\)/;

// How `sender`'s facts hash cwd and plan text: keyed (MCP tool names too) when its workspace hides any kind or a session
// already went keyed (`keyedBefore`), else SHA-256. -> { hide, key (null when this machine has none), tag }.
export function factsHashPolicy(sender, keyedBefore) {
  const block = sessionAnonymization(sender);
  if (keyedBefore !== true && kindsOf(block).length === 0) return { hide: false, key: null, tag: SHA_HASH_TAG };
  const key = block != null && typeof block.key === 'string' ? block.key : null;
  return { hide: true, key, tag: key == null ? null : sha256(key).slice(0, 16) };
}

// The cwd normalized by its shape, not this machine's platform; null for a relative one.
export function cwdForHash(cwd) {
  if (typeof cwd !== 'string') return null;
  if (WINDOWS_ABSOLUTE.test(cwd)) return path.win32.resolve(cwd).toLowerCase();
  if (cwd.charAt(0) === '/') return path.posix.resolve(cwd);
  return null;
}

function hashFacts(lines, policy) {
  const digest = (kind, value) => (policy.key == null ? sha256(value) : anonValue(policy.key, kind, value));
  return lines.map((fact) => {
    if (fact.cwd === undefined && fact.planText === undefined && fact.handoff === undefined) return fact;
    const out = Object.assign({}, fact);
    if (out.cwd !== undefined) {
      const cwd = cwdForHash(out.cwd);
      if (cwd === null) delete out.cwd;
      else out.cwd = digest('cwd', cwd);
    }
    if (typeof out.planText === 'string') out.planText = digest('plan', out.planText);
    if (typeof out.handoff === 'string') out.handoff = digest('plan', out.handoff);
    return out;
  });
}

// Codex names MCP tools `mcp__<server>__<tool>`; a hiding workspace gets them keyed, built-in names stay raw.
function hashMarkerTools(markers, policy) {
  if (!policy.hide) return markers;
  return markers.map((m) => (typeof m.toolName === 'string' && m.toolName.indexOf('mcp__') === 0
    ? Object.assign({}, m, { toolName: anonValue(policy.key, 'tool', m.toolName) })
    : m));
}

// The next batch from fact `index`: at most FACTS_BATCH_MAX_LINES facts and FACTS_BATCH_MAX_BYTES.
// Only the last batch carries the markers and subagents (`reserved` bytes); when they do not fit
// beside it, its last fact moves to one more batch that carries them.
function takeBatch(lines, index, reserved) {
  let j = index;
  let bytes = ENVELOPE_BYTES;
  while (j < lines.length && j - index < FACTS_BATCH_MAX_LINES) {
    const size = bytesOf(lines[j]) + 1;
    if (j > index && bytes + size > FACTS_BATCH_MAX_BYTES) break;
    bytes += size;
    j += 1;
  }
  if (j === lines.length && j - index > 1 && bytes + reserved > FACTS_BATCH_MAX_BYTES) j -= 1;
  return { lines: lines.slice(index, j), last: j === lines.length };
}

async function answerOf(res) {
  try {
    const body = await res.json();
    return body != null && typeof body === 'object' ? body : {};
  } catch {
    return {};
  }
}

function outcome(status, httpStatus, storedLines) {
  const out = { status };
  if (httpStatus != null) out.httpStatus = httpStatus;
  if (storedLines != null) out.storedLines = storedLines;
  return out;
}

// Uploads one window of a session's facts, one batch at a time, to the live route (or deps.endpoint).
// window: { fromLine, lines, reset?, final?, markers?, subagents? }. Codex facts are dense (one per
// physical line), so each batch's lineCount is its number of facts. reset rides the first batch;
// final, markers and subagents the last; with no lines and `final` it posts the final signal (lineCount 0). A 409 resends from the server's storedLines when that
// falls inside the window. deps.timeLeft() (ms, or null for no deadline) bounds every request.
// cwd, planText, handoff and MCP marker tool names go out hashed by deps.hashPolicy (default factsHashPolicy(sender));
// a keyed policy with no key sends nothing and answers `withheld`.
// -> { status: 'stored'|'duplicate'|'skipped'|'gap'|'version-rejected'|'unavailable'|'rejected'|'forbidden'|'failed'|'withheld',
//      storedLines?, httpStatus? }
export async function uploadTimelineFacts(sessionId, window, sender, deps = {}) {
  const fetchImpl = deps.fetchImpl == null ? fetchCompat : deps.fetchImpl;
  const post = deps.postJson == null ? postJson : deps.postJson;
  const timeLeft = deps.timeLeft == null ? () => null : deps.timeLeft;
  const policy = deps.hashPolicy == null ? factsHashPolicy(sender, false) : deps.hashPolicy;
  if (policy.hide && policy.key == null) return { status: 'withheld' };
  const lines = hashFacts(window.lines, policy);
  const end = window.fromLine + lines.length;
  if (lines.length < 1 && !(window.final === true && window.fromLine >= 1)) return { status: 'duplicate', storedLines: window.fromLine };
  const markers = Array.isArray(window.markers) ? hashMarkerTools(window.markers.slice(-FACTS_MAX_MARKERS), policy) : [];
  const subagents = Array.isArray(window.subagents) ? window.subagents.slice(0, FACTS_MAX_SUBAGENTS) : [];
  const reserved = (markers.length > 0 ? bytesOf(markers) : 0) + (subagents.length > 0 ? bytesOf(subagents) : 0);
  const url = `${apiBase()}${deps.endpoint == null ? ENDPOINTS.sessionsTimelineFacts : deps.endpoint}`;

  let from = window.fromLine;
  let reset = window.reset === true && from === 0;
  let resends = 0;
  let stored = null;
  for (;;) {
    const left = timeLeft();
    if (left !== null && left <= 0) return outcome('failed', null, stored);
    const batch = takeBatch(lines, from - window.fromLine, reserved);
    const lineCount = batch.lines.length;
    const body = { sessionId, factsVersion: TIMELINE_FACTS_VERSION, fromLine: from, lineCount, lines: batch.lines };
    if (reset) body.reset = true;
    if (batch.last) {
      if (window.final === true) body.final = true;
      if (markers.length > 0) body.markers = markers;
      if (subagents.length > 0) body.subagents = subagents;
    }
    let res;
    try {
      // 3 s per started 256 KiB of body, at most 30 s, and never past the deadline.
      let timeoutMs = deps.timeoutMs != null
        ? deps.timeoutMs
        : Math.min(MAX_TIMEOUT_MS, TIMEOUT_MS_PER_CHUNK * Math.ceil(bytesOf(body) / TIMEOUT_CHUNK_BYTES));
      if (left !== null) timeoutMs = Math.min(timeoutMs, left);
      res = await post(url, sender, body, { fetchImpl, timeoutMs });
    } catch {
      return outcome('failed', null, stored);
    }
    const status = Number(res.status);
    const answer = await answerOf(res);
    if (status >= 200 && status < 300) {
      // History only: the server holds no such session, so no batch of it can land (rule 7).
      if (answer.status === 'skipped') return outcome('skipped', null, 0);
      stored = Number.isInteger(answer.storedLines) ? answer.storedLines : from + lineCount;
      // The server already holds lines past this batch: go on from its line, as a 409 does.
      if (answer.status === 'duplicate' && !batch.last && stored > from + lineCount) {
        if (stored >= end) return outcome(stored === end ? 'duplicate' : 'gap', null, stored);
        from = stored;
        reset = false;
        continue;
      }
      // Only the last batch carries the markers, so only its answer says whether they were stored (rule 6).
      if (batch.last) return outcome(answer.status === 'duplicate' ? 'duplicate' : 'stored', null, stored);
      reset = false;
      from += lineCount;
      continue;
    }
    if (status === 409) {
      const n = answer.storedLines;
      if (!Number.isInteger(n)) return outcome('failed', status, stored);
      // The lines are stored, but maybe by an earlier attempt with fewer markers: not `stored` (rule 6).
      if (n === end) return outcome('duplicate', null, n);
      if (n < window.fromLine || n > end) return outcome('gap', null, n);
      if (resends >= MAX_RESENDS) return outcome('failed', status, stored);
      resends += 1;
      from = n;
      reset = false;
      continue;
    }
    if (status === 400) {
      return outcome(answer.code === TIMELINE_FACTS_VERSION_UNSUPPORTED ? 'version-rejected' : 'rejected', status, stored);
    }
    if (status === 403) return outcome('forbidden', status, stored);
    if (status === 404) return outcome('unavailable', status, stored);
    if (status === 401 || status === 408 || status === 429 || status >= 500 || !(status >= 400)) {
      return outcome('failed', status, stored);
    }
    return outcome('rejected', status, stored);
  }
}
