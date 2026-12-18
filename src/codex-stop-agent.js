'use strict';

const { catalogNames } = require('./codex-tool-identity');
const { uniqueArguments } = require('./codex-terminal-continuations');
const { collaborationThreadId, matchesDynamicTool, matchesToolOutput, semanticRaw } = require('./codex-turn-items');
const { isDynamicTransport, isToolLifecycleFamily, TOOL_LIFECYCLE_FAMILY } = require('./codex-tool-lifecycle-contract');
const { parseRolloutArtifactIdentity } = require('./codex-rollout-history');
const { EXTERNALIZED_IMAGE_MARKER } = require('./codex-attachments');

// rust-v0.174.0 / 0.177.4 multi_agents_v2/interrupt_agent.rs and agent_path.rs.
// This definition is direct-only. It must not register a Code Mode operation.
const STOP_AGENT = Object.freeze({ title: 'Request subagent stop', action: 'control' });

function workerPath(path) {
  return typeof path === 'string' && path.startsWith('/root/')
    && path.slice(6).split('/').every(name => name !== 'root' && /^[a-z0-9_]+$/.test(name));
}

function callerPath(meta) {
  if (!meta.source?.subagent && meta.thread_source !== 'subagent' && !meta.parent_thread_id
      && (meta.agent_path == null || meta.agent_path === '/root')) return '/root';
  const spawn = meta?.source?.subagent?.thread_spawn;
  const path = spawn?.agent_path ?? meta?.agent_path;
  const parent = spawn?.parent_thread_id ?? meta?.parent_thread_id;
  if (!workerPath(path) || !collaborationThreadId(parent) || parent === meta.id
      || (meta.thread_id != null && meta.thread_id !== meta.id)
      || (spawn?.depth != null && spawn.depth !== path.split('/').length - 2)
      || (meta.agent_path != null && meta.agent_path !== path)
      || (meta.parent_thread_id != null && meta.parent_thread_id !== parent)
      || (meta.thread_source != null && meta.thread_source !== 'subagent')
      || (!spawn && meta.thread_source !== 'subagent')) return '';
  return path;
}

function stopTarget(call) {
  const args = uniqueArguments(call.parsed.payload.arguments);
  return args && Object.keys(args).length === 1 && typeof args.target === 'string' ? args.target : '';
}

function targetMatches(call, meta, activity) {
  const target = stopTarget(call);
  const thread = collaborationThreadId(activity.agent_thread_id);
  const path = activity.agent_path;
  if (!target || !thread || thread === collaborationThreadId(meta.id) || !workerPath(path)) return false;
  const caller = callerPath(meta);
  if (!caller || path === caller) return false;
  const requested = collaborationThreadId(target);
  return requested ? requested === thread : path === (target.startsWith('/') ? target : caller + '/' + target);
}

function ownedHeader(raw) {
  const meta = raw?.parsed?.payload;
  if (raw?.recordType !== 'session_meta' || raw.source.line !== 1 || !collaborationThreadId(meta?.id)
      || meta.id !== raw.sessionId || !consistent(raw.parsed, meta.id)) return null;
  const physical = parseRolloutArtifactIdentity(raw.source.file);
  if (physical && physical.threadId !== meta.id.toLowerCase()) return null;
  return meta;
}

function recordedAgentPath(raw) {
  const meta = ownedHeader(raw);
  return meta ? callerPath(meta) : '';
}

function stopHeader(raw) {
  const meta = ownedHeader(raw);
  const dynamic = meta?.dynamic_tools;
  // The request carries the catalog decision for its own position. An
  // explicit clear must also release a declaration made in the header.
  if (dynamic != null && !catalogNames(dynamic)) return null;
  return meta;
}

function identity(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
    && !value.includes(EXTERNALIZED_IMAGE_MARKER);
}

function validStamp(fields, thread, turn, transport = false) {
  return fields && typeof fields === 'object' && !Array.isArray(fields)
    && (fields.thread_id === undefined || fields.thread_id === thread)
    && (fields.turn_id === undefined || fields.turn_id === turn)
    && fields.threadId === undefined
    && (fields.turnId === undefined || (transport && fields.turnId === turn));
}

function consistent(record, thread, turn, transport = false) {
  const p = record.payload;
  for (const fields of [record, record.metadata, p, p.item]) {
    if (fields === undefined) continue;
    if (!validStamp(fields, thread, turn, transport && fields === p)
        || fields.inherited_user_message || fields.retained_source
        || (fields !== record && fields.metadata !== undefined)) return false;
    for (const stamp of [fields.turn_attribution, fields.internal_chat_message_metadata_passthrough]) {
      if (stamp !== undefined && !validStamp(stamp, thread, turn)) return false;
    }
  }
  return true;
}

function candidate(raw) {
  const p = raw.parsed?.payload;
  return raw.recordType === 'response_item' && raw.payloadType === 'function_call'
    && p?.name === 'stop_agent' && p.namespace === 'collaboration' && !raw.scopedRequest
    && raw.callId === p.call_id && identity(raw.callId) && (!Object.hasOwn(p, 'callId') || p.callId === raw.callId);
}

// Index only IDs that have a possible direct request. Unlike ordinary tools,
// their receipts and observations must not bridge a rollback or physical replay
// segment. A stamped observation cannot open a turn or change the current one.
function stopAgentGroups(raws, headers, consumed, ids) {
  const groups = [];
  let file, meta, turn, version, calls, copiedHeader;
  for (const raw of raws) {
    const original = raw.originalRaw || raw;
    const p = original.parsed?.payload;
    if (file !== raw.source.file || raw.recordType === 'session_meta') {
      file = raw.source.file;
      const segment = headers?.get(file);
      copiedHeader = segment?.copiedHeader ?? Infinity;
      meta = stopHeader(raw.recordType === 'session_meta' ? raw : segment?.header);
      turn = '';
      if (raw.recordType === 'session_meta') continue;
    }
    if (!meta || raw.sessionId !== meta.id || !p || raw.source.line >= copiedHeader) continue;
    if (raw.recordType === 'event_msg' && ['task_complete', 'turn_aborted', 'thread_rolled_back', 'session_configured'].includes(raw.canonicalType)) {
      turn = '';
      continue;
    }
    const start = raw.recordType === 'event_msg' && raw.canonicalType === 'task_started';
    if (start || raw.recordType === 'turn_context') {
      if (!start && turn && p.turn_id !== turn) {
        turn = '';
        continue;
      }
      if (start || !turn) {
        turn = p.turn_id;
        calls = new Map();
        version = meta.multi_agent_version;
      }
      if (!identity(turn) || !consistent(original.parsed, meta.id, turn)) {
        turn = '';
      } else if (!start && Object.hasOwn(p, 'multi_agent_version')) {
        version = p.multi_agent_version;
      }
      continue;
    }
    if (!turn) continue;
    const item = original.payloadType === 'item_completed' ? p.item : null;
    const activity = item?.type === 'SubAgentActivity' || original.payloadType === 'sub_agent_activity';
    const key = item ? item.id : activity ? p.event_id : raw.callId;
    if (!ids.has(key)) continue;
    if (!calls.has(key)) {
      const group = { meta, requests: [], receipts: [], observations: [], native: [], peers: [], dynamic: false };
      calls.set(key, group);
      groups.push(group);
    }
    const group = calls.get(key);
    if (raw.recordType === 'response_item' && ['function_call', 'custom_tool_call'].includes(raw.payloadType)) {
      group.requests.push(raw);
      if (candidate(raw) && version === 'v3' && consistent(original.parsed, meta.id, turn)
          && !consumed.has(raw.rawId)) group.native.push(raw);
      continue;
    }
    if (consumed.has(raw.rawId)) continue;
    const [call] = group.requests;
    const transport = isDynamicTransport(original);
    if (!consistent(original.parsed, meta.id, turn, transport)) continue;
    if (call && (!['function_call_output', 'custom_tool_call_output'].includes(original.payloadType) || matchesToolOutput(call, raw))) {
      group.peers.push(raw.rawId);
    }
    if (original.recordType === 'response_item' && p.type === 'function_call_output'
        && p.call_id === key && (p.callId == null || p.callId === key) && (p.name == null || p.name === 'stop_agent')
        && (p.namespace == null || p.namespace === 'collaboration') && typeof p.output === 'string') {
      group.receipts.push(raw);
    } else if (original.recordType === 'event_msg' && (item?.type === 'DynamicToolCall' || transport
        || isToolLifecycleFamily(original.payloadType, TOOL_LIFECYCLE_FAMILY.DYNAMIC_TOOL))) {
      if (group.native.length && matchesDynamicTool(group.native[0], original) !== false) group.dynamic = true;
    } else if (original.recordType === 'event_msg' && activity && (item || p).kind === 'interrupted'
        && p.call_id === undefined && p.callId === undefined && (p.event_id === undefined || p.event_id === key)
        && (!item || (p.thread_id === meta.id && p.turn_id === turn && item.call_id === undefined
          && item.callId === undefined && (item.event_id === undefined || item.event_id === key)))) {
      group.observations.push(semanticRaw(original));
    }
  }
  const stops = new Map();
  const remainingPeers = new Set();
  for (const group of groups) {
    // Removing a stop must not make its rejected receipt eligible for a
    // different, otherwise unique owner of a reused ID.
    if (group.dynamic || !group.native.length) {
      if (group.requests.length === 1) {
        for (const id of group.peers) remainingPeers.add(id);
      }
      continue;
    }
    for (const call of group.native) {
      if (!stops.has(call.callId)) stops.set(call.callId, []);
      stops.get(call.callId).push(stopAgentPeers(group, call));
    }
  }
  return { stops, remainingPeers };
}

function stopAgentPeers(group, call) {
  const { requests, receipts, observations, meta } = group;
  if (requests.length !== 1 || receipts.length > 1) return { semantic: [call], trace: [] };
  const [receipt] = receipts;
  const semantic = receipt && receipt.line > call.line ? [call, receipt] : [call];
  const [activity] = observations;
  // Both writers emit the interruption before returning to the model.
  const matched = observations.length === 1 && activity.line > call.line
    && (!receipt || activity.line < receipt.line) && targetMatches(call, meta, activity.parsed.payload);
  return { semantic, trace: matched ? [activity] : [] };
}

module.exports = { STOP_AGENT, recordedAgentPath, stopTarget, stopAgentGroups };
