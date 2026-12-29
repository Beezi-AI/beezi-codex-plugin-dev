import {
  isInterrupt, collaborationModeOf, planMarkersOf, isPlanningSkill, isExcludedPlanSkill, isPlanDocPath, skillsUsedBy,
} from './session-timeline-codex.mjs';
import {
  argsOf, callName, callWait, isBackgroundNotification, isBookkeeping, isTimelineUserPrompt,
} from './timeline-waits-codex.mjs';
import {
  PLAN_HANDOFF_PREFIX, PLAN_MATCH_CHARS, promptText, isTailBookkeeping, isRawUserMessage, isPlanItem,
} from './plan-handoff-codex.mjs';
import { approvalLabel } from './codex-permissions.mjs';
import { editedPathsOf } from './code-changes-codex.mjs';

export const TIMELINE_FACTS_VERSION = 1;

/**
 * One fact per rollout line, file order, from the timeline builders' own per-record predicates.
 * @typedef {object} CodexFact
 * @property {1} [skip] the line parsed to null; the builders drop it before indexing
 * @property {string|number} [ts] raw record.timestamp when truthy
 * @property {string} [mode] collaborationModeOf
 * @property {1} [prompt] isTimelineUserPrompt and not isInterrupt
 * @property {1} [interrupt] isInterrupt
 * @property {1} [bg] isBackgroundNotification
 * @property {1} [bk] isBookkeeping
 * @property {1} [tbk] isTailBookkeeping
 * @property {1} [rawUser] isRawUserMessage
 * @property {1} [started] event_msg task_started
 * @property {1} [done] event_msg task_complete
 * @property {string} [turnId] truthy turn_id of a task_complete or Plan item
 * @property {string} [callId] truthy call_id of a wait or async-question call, or of any call output
 * @property {'idle'|'question_answer'|'command_approval'} [wait] callWait of a call that has a callId
 * @property {1} [asyncQ] callName request_user_input_async, with a callId
 * @property {1} [accepted] output parses to an object with accepted === true
 * @property {1} [answered] output parses to an object with a non-empty answers object
 * @property {1} [error] output parses to an object with a truthy error
 * @property {1} [presented] a Plan item or a final_answer containing <proposed_plan>
 * @property {1} [planItem] isPlanItem
 * @property {string} [planText] Plan item text, trimmed, first PLAN_MATCH_CHARS (200); absent when blank
 * @property {'start'|'ready'} [planUpdate] planMarkersOf of a response_item update_plan call, judged in plan mode
 * @property {1} [planSkill] skillsUsedBy some isPlanningSkill
 * @property {1} [execSkill] skillsUsedBy some isExcludedPlanSkill
 * @property {('plan'|'other')[]} [edits] editedPathsOf in order, isPlanDocPath ? 'plan' : 'other'
 * @property {number} [cmdStartMs] started_at_ms of a CommandExecution item_completed
 * @property {number} [fileChangeDoneMs] completed_at_ms of a FileChange item_completed
 * @property {{policy: string, reviewer?: string}} [ctx] turn_context: approvalLabel(approval_policy), approvals_reviewer when a string
 * @property {1} [meta] a session_meta record
 * @property {string} [cwd] session_meta payload.cwd when a string
 * @property {string} [handoff] prompt text after PLAN_HANDOFF_PREFIX, trimmed, first 200; absent when blank
 */

/**
 * Permission-hook marker as readPermissionMarkers returns it.
 * @typedef {object} CodexMarker
 * @property {number} ts
 * @property {string} [toolName]
 * @property {string} [permissionMode]
 * @property {string} [agentId]
 */

/**
 * Subagent sidecar record, as the SubagentStart/SubagentStop hooks leave it.
 * @typedef {object} CodexAgent
 * @property {string} agentId
 * @property {string} [agentType]
 * @property {string} [startedAt] raw started_at
 * @property {string|null} endedAt raw ended_at, null when absent
 */

const HANDOFF_LEAD = PLAN_HANDOFF_PREFIX + '\n\n';
const OUTPUT_TYPES = ['function_call_output', 'custom_tool_call_output'];

function clip(text) {
  return text.trim().slice(0, PLAN_MATCH_CHARS);
}

function callFacts(p, fact) {
  if (!p.call_id) return;
  if (callName(p) === 'request_user_input_async') {
    fact.callId = p.call_id;
    fact.asyncQ = 1;
  }
  const wait = callWait(p);
  if (wait) {
    fact.callId = p.call_id;
    fact.wait = wait.state === 'idle' ? 'idle' : wait.subtype;
  }
}

function outputFacts(p, fact) {
  if (!p.call_id) return;
  fact.callId = p.call_id;
  const out = argsOf(p.output);
  if (out && out.accepted === true) fact.accepted = 1;
  if (out && out.answers && typeof out.answers === 'object' && Object.keys(out.answers).length > 0) fact.answered = 1;
  if (out && out.error) fact.error = 1;
}

function presentsPlan(rec, p) {
  if (rec.type === 'event_msg' && p.type === 'item_completed' && p.item && p.item.type === 'Plan') return true;
  return rec.type === 'response_item' && p.type === 'message' && p.role === 'assistant' && p.phase === 'final_answer'
    && Array.isArray(p.content) && p.content.some((b) => typeof b.text === 'string' && b.text.indexOf('<proposed_plan>') !== -1);
}

/** @returns {CodexFact} */
export function factOfRecord(rec) {
  const fact = {};
  if (rec === null || rec === undefined) {
    fact.skip = 1;
    return fact;
  }
  const p = rec.payload || {};
  const event = rec.type === 'event_msg';
  const response = rec.type === 'response_item';
  if (rec.timestamp) fact.ts = rec.timestamp;
  const mode = collaborationModeOf(rec);
  if (mode !== null) fact.mode = mode;
  if (isTimelineUserPrompt(rec) && !isInterrupt(rec)) fact.prompt = 1;
  if (isInterrupt(rec)) fact.interrupt = 1;
  if (isBackgroundNotification(rec)) fact.bg = 1;
  if (isBookkeeping(rec)) fact.bk = 1;
  if (isTailBookkeeping(rec)) fact.tbk = 1;
  if (isRawUserMessage(rec)) fact.rawUser = 1;
  if (event && p.type === 'task_started') fact.started = 1;
  if (event && p.type === 'task_complete') {
    fact.done = 1;
    if (p.turn_id) fact.turnId = p.turn_id;
  }
  if (response && (p.type === 'function_call' || p.type === 'custom_tool_call')) callFacts(p, fact);
  if (response && OUTPUT_TYPES.indexOf(p.type) !== -1) outputFacts(p, fact);
  if (presentsPlan(rec, p)) fact.presented = 1;
  if (isPlanItem(rec)) {
    fact.planItem = 1;
    if (p.turn_id) fact.turnId = p.turn_id;
    if (typeof p.item.text === 'string' && p.item.text.trim()) fact.planText = clip(p.item.text);
  }
  if (response) {
    const update = planMarkersOf(rec, 'plan');
    if (update) fact.planUpdate = update.ready ? 'ready' : 'start';
  }
  const skills = skillsUsedBy(rec);
  if (skills.some(isPlanningSkill)) fact.planSkill = 1;
  if (skills.some(isExcludedPlanSkill)) fact.execSkill = 1;
  const edits = editedPathsOf(rec).map((file) => (isPlanDocPath(file) ? 'plan' : 'other'));
  if (edits.length > 0) fact.edits = edits;
  if (event && p.type === 'item_completed' && p.item) {
    if (p.item.type === 'CommandExecution' && Number.isFinite(p.started_at_ms)) fact.cmdStartMs = p.started_at_ms;
    if (p.item.type === 'FileChange' && Number.isFinite(p.completed_at_ms)) fact.fileChangeDoneMs = p.completed_at_ms;
  }
  if (rec.type === 'turn_context') {
    fact.ctx = { policy: approvalLabel(p.approval_policy) };
    if (typeof p.approvals_reviewer === 'string') fact.ctx.reviewer = p.approvals_reviewer;
  }
  if (rec.type === 'session_meta') {
    fact.meta = 1;
    if (typeof p.cwd === 'string') fact.cwd = p.cwd;
  }
  if (isTimelineUserPrompt(rec)) {
    const text = promptText(rec);
    const plan = text.indexOf(HANDOFF_LEAD) === 0 ? clip(text.slice(HANDOFF_LEAD.length)) : '';
    if (plan !== '') fact.handoff = plan;
  }
  return fact;
}

/** @returns {CodexMarker} */
export function markerFact(marker) {
  const fact = { ts: marker.ts };
  if (marker.toolName) fact.toolName = marker.toolName;
  if (marker.permissionMode) fact.permissionMode = marker.permissionMode;
  if (marker.agentId) fact.agentId = marker.agentId;
  return fact;
}

/** @returns {CodexAgent} */
export function agentFact(agentId, sidecarRecord) {
  const rec = sidecarRecord || {};
  const fact = { agentId: String(agentId) };
  if (rec.agent_type) fact.agentType = String(rec.agent_type);
  if (rec.started_at !== undefined && rec.started_at !== null) fact.startedAt = rec.started_at;
  fact.endedAt = rec.ended_at === undefined ? null : rec.ended_at;
  return fact;
}
