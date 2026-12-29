import fs from 'fs';
import path from 'path';
import { stateDir } from './paths.mjs';
import { readJson, writeJsonSecure, safeFileName } from './fs-store.mjs';
import { readRolloutLines, readRolloutTail, rolloutHeadHash } from './transcript-reader-codex.mjs';
import { TIMELINE_FACTS_VERSION, factOfRecord, markerFact, agentFact } from './timeline-facts-codex.mjs';
import { uploadTimelineFacts, FACTS_MAX_SUBAGENTS, factsHashPolicy, isKeyedHashTag } from './timeline-facts-upload.mjs';
import { readPermissionMarkers as _readPermissionMarkers } from './permission-markers-codex.mjs';
import {
  computeSessionTimeline as _computeSessionTimeline,
  postSessionTimeline as _postSessionTimeline,
} from './session-timeline-codex.mjs';
import { recordIssue as _recordIssue, DIAGNOSTIC_CODES, DIAGNOSTIC_SOURCES } from './diagnostics.mjs';
import { POST_TIMEOUT_MS } from './http.mjs';
import { ENDPOINTS } from './config.mjs';
import { ACTIVE_SESSION_WINDOW_MS } from './workspace-rules.mjs';
import { withLock, sharedLock } from './single-instance-lock.mjs';

// What a workspace gets once the server answered something other than a facts upload: the
// plugin-built timeline on the old route (old API, or this facts version rejected), or nothing.
export const FACTS_MODES = Object.freeze({ TIMELINE: 'timeline', TIMELINE_REJECTED: 'timeline-rejected', STOPPED: 'stopped' });
// In those modes an unchanged rollout is not rebuilt, and one over 8 MB at most every 5 minutes.
const FALLBACK_MIN_INTERVAL_MS = 5 * 60 * 1000;
const FALLBACK_ALWAYS_BYTES = 8 * 1024 * 1024;
const HISTORY_RETRY_BACKOFF_MS = 500;

// One file per session beside state/<id>.json, keyed by `key:tenantId`. Not `.json`: the state
// dir's `.json` names are read as session ids. Pruned with the rest of the state dir.
export function factsStatePath(sessionId) {
  return path.join(stateDir(), `${safeFileName(sessionId)}.facts`);
}

// Writes one workspace's entry, `update(the entry on disk)`, into the file as it is now: the live
// path and a history sync write it from two processes. Best-effort: a lost write is re-sent from the old cursor.
function saveEntry(sessionId, target, update) {
  try {
    withLock(sharedLock(`facts-${safeFileName(sessionId)}`), {}, () => {
      const statePath = factsStatePath(sessionId);
      const file = readJson(statePath, null) || {};
      file[target] = update(file[target]);
      writeJsonSecure(statePath, file);
    });
  } catch { /* best-effort */ }
}

// Whether a workspace is still owed something of this idle session: a final for the last line it
// holds (this facts version), or on the old route the full timeline of a rollout (`rollout`:
// { size, mtimeMs }) that changed since the last one posted, which the 5-minute limit held back.
// The rollout watcher asks it of idle sessions.
export function owesFinal(sessionId, rollout) {
  let file = null;
  try { file = readJson(factsStatePath(sessionId), null); } catch { file = null; }
  if (file == null || typeof file !== 'object') return false;
  return Object.keys(file).some((target) => {
    const st = file[target];
    if (st != null && (st.mode === FACTS_MODES.TIMELINE || st.mode === FACTS_MODES.TIMELINE_REJECTED)) {
      const last = st.fallbackPosted;
      return last != null && rollout != null && (last.size !== rollout.size || last.mtimeMs !== rollout.mtimeMs);
    }
    return st != null && st.mode == null && st.accepted === true && st.version === TIMELINE_FACTS_VERSION
      && Number.isInteger(st.sentLines) && st.sentLines >= 1 && st.finalLines !== st.sentLines;
  });
}

// The byte cursor just past physical line `line` of `view` (records[0] is line `base`, read from
// `startByte`), or null where none exists: a compressed rollout, or an unterminated last line.
function cursorAt(view, base, startByte, line) {
  if (!Array.isArray(view.lineEnds) || !view.head) return null;
  const byte = line === base ? startByte : view.lineEnds[line - base - 1];
  if (!Number.isInteger(byte) || byte < 0) return null;
  const head = rolloutHeadHash(view.head, byte);
  return head === null ? null : { line, byte, size: view.size, head };
}

function windowOf(read, from) {
  return { fromLine: from, lines: read.view.records.slice(from - read.base).map(factOfRecord) };
}

// Uploads, for one workspace (`sender`), the facts of the rollout lines its server does not hold
// yet, the permission markers since the last stored upload and the subagents whose sidecar changed
// (deps.agents: agentId -> sidecar record). Line 0 on the first upload (rule 1); line 0 with
// `reset` when the cursor no longer fits the rollout, the facts version changed or the hash scheme
// changed. Codex has no session-end hook: once the rollout has been idle for the active window the
// last batch is `final`, or with no new lines the final signal (rule 3), once per idle period (`finalLines`).
// -> { confirmed, withheld? }: false only when a retry can still deliver (failed post, budget,
// unreadable rollout, or `withheld`: a hiding workspace whose key is not on this machine yet).
//
// shortcut: a marker or sidecar change after the rollout's last line rides only the idle final
// signal, so one made after that signal is lost; accepted.
export async function deliverTimelineFacts(sessionId, transcriptPath, sender, deps = {}) {
  const readLines = deps.readLines == null ? readRolloutLines : deps.readLines;
  const readTail = deps.readTail == null ? readRolloutTail : deps.readTail;
  const readMarkers = deps.readPermissionMarkers == null ? _readPermissionMarkers : deps.readPermissionMarkers;
  const computeSessionTimeline = deps.computeSessionTimeline == null ? _computeSessionTimeline : deps.computeSessionTimeline;
  const postSessionTimeline = deps.postSessionTimeline == null ? _postSessionTimeline : deps.postSessionTimeline;
  const recordIssue = deps.recordIssue == null ? _recordIssue : deps.recordIssue;
  const timeLeft = deps.timeLeft == null ? () => null : deps.timeLeft;
  const now = deps.now == null ? Date.now : deps.now;
  const agents = deps.agents == null ? {} : deps.agents;
  const uploadDeps = { fetchImpl: deps.fetchImpl, timeLeft };

  const target = `${sender.key}:${sender.tenantId}`;
  const st = (readJson(factsStatePath(sessionId), null) || {})[target] || {};
  const save = () => saveEntry(sessionId, target, () => st);
  const done = { confirmed: true };
  const retry = { confirmed: false };
  const withheld = { confirmed: false, withheld: true };
  // The server dropped what it held: every marker and agent goes again, even after a cut-off run.
  const forgetSent = () => {
    delete st.markersSentTs;
    delete st.finalLines;
    st.agentsSent = {};
    save();
  };
  // The plugin-built timeline on the old route; the stat is taken before the build reads the file.
  const postTimeline = async () => {
    let stat = null;
    try { stat = fs.statSync(transcriptPath); } catch { stat = null; }
    const last = st.fallbackPosted;
    const nowMs = now();
    if (stat != null && last != null
      && ((stat.size === last.size && stat.mtimeMs === last.mtimeMs)
        || (stat.size > FALLBACK_ALWAYS_BYTES && nowMs >= last.at && nowMs - last.at < FALLBACK_MIN_INTERVAL_MS))) {
      return done;
    }
    const left = timeLeft();
    if (left !== null && left <= 0) return retry;
    const timeline = computeSessionTimeline(transcriptPath, sessionId, { readAgents: () => agents, readLines });
    if (!(timeline && (timeline.periods.length > 0 || timeline.subagents.length > 0 || timeline.plan_events.length > 0))) return done;
    const body = Object.assign({ sessionId }, timeline);
    if (st.mode === FACTS_MODES.TIMELINE_REJECTED) body.factsRejected = true;
    const posted = await postSessionTimeline(body, sender,
      { fetchImpl: deps.fetchImpl, timeoutMs: left === null ? POST_TIMEOUT_MS : Math.min(POST_TIMEOUT_MS, left) });
    if (!(posted != null && posted.reported === true)) return retry;
    if (stat != null) {
      st.fallbackPosted = { size: stat.size, mtimeMs: stat.mtimeMs, at: nowMs };
      save();
    }
    return done;
  };
  // A whole read; a read error on a rollout still there is retried, a missing rollout has nothing to send.
  const readWhole = () => {
    try {
      return { view: readLines(transcriptPath), base: 0, startByte: 0 };
    } catch {
      return fs.existsSync(transcriptPath) ? retry : done;
    }
  };

  if (st.mode === FACTS_MODES.STOPPED) return done;
  if (st.mode === FACTS_MODES.TIMELINE || st.mode === FACTS_MODES.TIMELINE_REJECTED) return postTimeline();

  // One session never mixes hash schemes: a changed tag resets like a changed version, and keyed stays keyed.
  const hashPolicy = factsHashPolicy(sender, isKeyedHashTag(st.hashTag));
  if (hashPolicy.hide && hashPolicy.key == null) return withheld;
  uploadDeps.hashPolicy = hashPolicy;
  const known = Number.isInteger(st.sentLines) && st.version === TIMELINE_FACTS_VERSION && st.hashTag === hashPolicy.tag;
  // A tag with no cursor is a history upload's scheme: the server holds the session under it.
  let reset = (Number.isInteger(st.sentLines) && !known) || (st.hashTag != null && st.hashTag !== hashPolicy.tag);
  let read = null;
  let cursorBroke = false;
  if (known && st.cursor && st.cursor.line === st.sentLines) {
    let tail;
    try { tail = readTail(transcriptPath, st.cursor); } catch { return fs.existsSync(transcriptPath) ? retry : done; }
    if (tail !== null) read = { view: tail, base: st.cursor.line, startByte: st.cursor.byte };
    else cursorBroke = true;
  }
  if (read === null) {
    read = readWhole();
    if (read === retry || read === done) return read;
    // A plain rollout the cursor does not fit is another one. Codex compresses a finished rollout,
    // which has no byte offsets to check; there, as with no cursor, only a shorter one is another one.
    if (known && ((cursorBroke && read.view.lineEnds != null) || read.view.records.length < st.sentLines)) reset = true;
  }
  let from = reset || !known ? 0 : st.sentLines;
  if (reset) forgetSent();

  let allMarkers = [];
  try { allMarkers = readMarkers(sessionId).map(markerFact); } catch { allMarkers = []; }
  const sent = st.agentsSent || {};
  const allAgents = Object.keys(agents).map((id) => agentFact(id, agents[id]));
  const all = from === 0 || st.markersSentTs == null;
  const markers = all ? allMarkers : allMarkers.filter((m) => m.ts >= st.markersSentTs);
  const changed = from === 0 ? allAgents : allAgents.filter((a) => sent[a.agentId] !== JSON.stringify(a));

  let window = Object.assign(windowOf(read, from), { reset, markers, subagents: changed });
  let idle = false;
  try { idle = now() - fs.statSync(transcriptPath).mtimeMs >= ACTIVE_SESSION_WINDOW_MS; } catch { idle = false; }
  // The final signal needs facts the server already holds, at its line, not yet finalized there.
  if (idle && (window.lines.length > 0 || (known && !reset && from >= 1 && st.finalLines !== from))) window.final = true;
  if (window.lines.length < 1 && window.final !== true) return done;
  let r = await uploadTimelineFacts(sessionId, window, sender, uploadDeps);
  if (r.status === 'gap') {
    // The server holds less (or other) than this window assumes: resend from its line, with every
    // marker and agent, since a server missing lines may miss those too.
    if (r.storedLines < window.fromLine) forgetSent();
    if (r.storedLines < read.base) {
      read = readWhole();
      if (read === retry || read === done) return read;
    }
    from = Math.min(r.storedLines, read.base + read.view.records.length);
    window = Object.assign(windowOf(read, from), { markers: allMarkers, subagents: allAgents, final: window.final });
    r = window.lines.length < 1 ? { status: 'duplicate' } : await uploadTimelineFacts(sessionId, window, sender, uploadDeps);
    if (r.status === 'gap') r = { status: 'failed' };
  }
  // A 404 from a server that already took facts of this session is passing, not an old API.
  if (r.status === 'unavailable' && (st.accepted === true || r.storedLines != null)) r = Object.assign({}, r, { status: 'failed' });

  const advance = (line) => {
    st.accepted = true;
    st.version = TIMELINE_FACTS_VERSION;
    st.hashTag = hashPolicy.tag;
    st.sentLines = line;
    st.cursor = cursorAt(read.view, read.base, read.startByte, line);
  };
  // `duplicate` for a window with lines says the lines are held, not that this batch's final, markers
  // and agents were taken (rule 6): the final signal carries them on its own.
  if (r.status === 'duplicate' && window.final === true && window.lines.length > 0) {
    advance(window.fromLine + window.lines.length);
    save();
    window = { fromLine: st.sentLines, lines: [], final: true, markers: window.markers, subagents: window.subagents };
    r = await uploadTimelineFacts(sessionId, window, sender, uploadDeps);
    if (r.status === 'unavailable') r = Object.assign({}, r, { status: 'failed' });
  }
  if (r.status === 'stored' || r.status === 'duplicate') {
    advance(window.fromLine + window.lines.length);
    if (window.final === true) st.finalLines = st.sentLines;
    // Markers and agents count as sent only when the batch carrying them was stored (rule 6).
    if (r.status === 'stored') {
      for (const m of window.markers) {
        if (st.markersSentTs == null || m.ts > st.markersSentTs) st.markersSentTs = m.ts;
      }
      st.agentsSent = Object.assign({}, st.agentsSent);
      for (const a of window.subagents.slice(0, FACTS_MAX_SUBAGENTS)) st.agentsSent[a.agentId] = JSON.stringify(a);
    }
    save();
    return done;
  }
  if (r.status === 'version-rejected' || r.status === 'unavailable') {
    st.mode = r.status === 'version-rejected' ? FACTS_MODES.TIMELINE_REJECTED : FACTS_MODES.TIMELINE;
    save();
    return postTimeline();
  }
  if (r.status === 'skipped') return done;
  if (r.status === 'rejected') {
    try { recordIssue({ code: DIAGNOSTIC_CODES.QUEUE_FLUSH_HTTP_ERROR, source: DIAGNOSTIC_SOURCES.CHECKPOINT, httpStatus: r.httpStatus }); } catch { /* diagnostics only observe */ }
    st.mode = FACTS_MODES.STOPPED;
    save();
    return done;
  }
  // failed or forbidden: keep what the server confirmed, so the next run starts there.
  if (Number.isInteger(r.storedLines) && r.storedLines > window.fromLine) {
    advance(Math.min(r.storedLines, read.base + read.view.records.length));
    save();
  }
  // Tracking is off for this workspace right now. It can come back, so nothing is saved against the
  // session and its next run asks again.
  return r.status === 'forbidden' ? done : retry;
}

// History sync and backfill (rules 7-9): after the chunk that stored the session, the whole
// rollout's facts go to the history route from line 0, final, with every marker and the raw
// agent records (deps.agents: agentId -> sidecar record). A reset only when the session's recorded hash scheme differs; a 409 resends from the server's line. `timeline`
// is the plugin-built one, posted with factsRejected on a version rejection.
// -> { status: 'attached'|'skipped'|'unavailable'|'forbidden'|'rejected'|'failed'|'withheld', httpStatus?, versionRejected? }
export async function deliverHistoryFacts(sessionId, transcriptPath, timeline, sender, deps = {}) {
  const readLines = deps.readLines == null ? readRolloutLines : deps.readLines;
  const readMarkers = deps.readPermissionMarkers == null ? _readPermissionMarkers : deps.readPermissionMarkers;
  const postSessionTimeline = deps.postSessionTimeline == null ? _postSessionTimeline : deps.postSessionTimeline;
  const recordIssue = deps.recordIssue == null ? _recordIssue : deps.recordIssue;
  const sleep = deps.sleep == null ? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))) : deps.sleep;
  // The live path's scheme for this session and workspace, so a keyed session stays keyed here too.
  // deps.target: the live state's key for this workspace (`key:tenantId`, tenantId null on a one-workspace account).
  const target = deps.target == null ? `${sender.key}:${sender.tenantId}` : deps.target;
  const live = (readJson(factsStatePath(sessionId), null) || {})[target];
  const hashPolicy = factsHashPolicy(sender, isKeyedHashTag(live == null ? null : live.hashTag));
  if (hashPolicy.hide && hashPolicy.key == null) return { status: 'withheld' };
  // A session recorded under another hash scheme is replaced from line 0, so no line of the old scheme stays beside the new ones.
  const reset = live != null && typeof live.hashTag === 'string' && live.hashTag !== hashPolicy.tag;
  // Built before the first await, so the parsed rollout is not held while the posts run.
  let window;
  try {
    let markers = [];
    try { markers = readMarkers(sessionId).map(markerFact); } catch { markers = []; }
    const agents = deps.agents == null ? {} : deps.agents;
    const subagents = Object.keys(agents).map((id) => agentFact(id, agents[id]));
    window = Object.assign(windowOf({ view: readLines(transcriptPath), base: 0 }, 0), { final: true, reset, markers, subagents });
  } catch {
    return { status: 'failed' };
  }

  let current = sender;
  let renewed = false;
  let retried = false;
  // A 404 after a batch of this session stored is not an older API but a passing fault.
  let storedAny = false;
  for (;;) {
    const r = await uploadTimelineFacts(sessionId, window, current, {
      fetchImpl: deps.fetchImpl,
      postJson: deps.postJson,
      timeoutMs: deps.timeoutMs,
      endpoint: ENDPOINTS.sessionsTimelineFactsHistory,
      hashPolicy,
    });
    // A gap here means the server holds lines past this rollout's end: nothing left to send.
    if (r.status === 'stored' || r.status === 'duplicate' || r.status === 'gap') {
      // The scheme it sent under, on an entry with none yet or after a reset, so a later upload resets only on another scheme.
      if (live == null || typeof live.hashTag !== 'string' || reset) {
        saveEntry(sessionId, target, (entry) => (entry == null || typeof entry.hashTag !== 'string' || reset
          ? Object.assign({}, entry, { hashTag: hashPolicy.tag })
          : entry));
      }
      return { status: 'attached' };
    }
    if (r.storedLines != null) storedAny = true;
    if (r.status === 'unavailable' && !storedAny) return { status: 'unavailable' };
    if (r.status === 'skipped' || r.status === 'forbidden') return { status: r.status };
    if (r.status === 'version-rejected') {
      const posted = await postSessionTimeline(Object.assign({ sessionId }, timeline, { factsRejected: true }), current,
        { fetchImpl: deps.fetchImpl, timeoutMs: deps.timeoutMs == null ? POST_TIMEOUT_MS : deps.timeoutMs });
      if (posted != null && posted.reported === true) return { status: 'attached', versionRejected: true };
      return posted != null && posted.status != null
        ? { status: 'failed', httpStatus: posted.status, versionRejected: true }
        : { status: 'failed', versionRejected: true };
    }
    if (r.status === 'rejected') {
      try { recordIssue({ code: DIAGNOSTIC_CODES.QUEUE_FLUSH_HTTP_ERROR, source: deps.source == null ? DIAGNOSTIC_SOURCES.SYNC : deps.source, httpStatus: r.httpStatus }); } catch { /* diagnostics only observe */ }
      return { status: 'rejected' };
    }
    if (r.httpStatus === 401 && !renewed && deps.renewSession != null) {
      renewed = true;
      const next = await deps.renewSession(current).catch(() => null);
      if (next != null) {
        current = next;
        continue;
      }
    }
    if (r.httpStatus !== 401 && !retried) {
      retried = true;
      await sleep(HISTORY_RETRY_BACKOFF_MS);
      continue;
    }
    return r.httpStatus == null ? { status: 'failed' } : { status: 'failed', httpStatus: r.httpStatus };
  }
}
