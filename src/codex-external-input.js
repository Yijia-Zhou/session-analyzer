'use strict';

const { isDeepStrictEqual } = require('node:util');
const { EXTERNALIZED_IMAGE_MARKER } = require('./codex-attachments');

// Producer: app-server request_processors/turn_processor.rs, Codex e269f216.
// A source name is attribution, never execution or authorization evidence.
function externalToolInputFromRaw(raw) {
  if (raw?.recordType !== 'response_item' || raw.payloadType !== 'function_call_output') return null;
  const payload = raw.parsed?.payload;
  if (!payload || (Object.hasOwn(payload, 'call_id') && payload.call_id !== null)) return null;
  // A conflicting compatibility alias is not a missing identity.
  if (Object.hasOwn(payload, 'callId')) return null;
  if (typeof payload.name !== 'string' || !payload.name.trim()) return null;
  const output = payload.output;
  if (typeof output !== 'string' && !Array.isArray(output)) return null;
  if (Array.isArray(output) && !output.every(validOutputPart)) return null;
  let text = typeof output === 'string' ? output.slice(0, 16000) : '';
  const opaqueContent = new Set();
  if (Array.isArray(output)) {
    for (const part of output) {
      if (typeof part.text === 'string' && part.text && text.length < 16000) {
        text += `${text ? '\n' : ''}${part.text.slice(0, 16000 - text.length)}`;
      }
      if (part.type === 'input_audio' || part.type === 'encrypted_content') opaqueContent.add(part.type);
    }
  }
  return {
    name: payload.name.slice(0, 1000),
    namespace: typeof payload.namespace === 'string' ? payload.namespace.slice(0, 1000) : '',
    text: text.slice(0, 16000),
    ...(opaqueContent.size ? { opaqueContent: [...opaqueContent] } : {}),
  };
}

function validOutputPart(part) {
  if (!part || typeof part !== 'object' || Array.isArray(part)) return false;
  if (part.type === 'input_text') return typeof part.text === 'string';
  if (part.type === 'input_image') {
    return (typeof part.file_id === 'string' && !!part.file_id && !Object.hasOwn(part, 'image_url'))
      || (typeof part.image_url === 'string' && !!part.image_url && !Object.hasOwn(part, 'file_id'));
  }
  if (part.type === 'input_audio') return typeof part.audio_url === 'string';
  if (part.type === 'encrypted_content') return typeof part.encrypted_content === 'string';
  return false;
}

function externalToolInputMirrorsMatch(left, right) {
  if (!externalToolInputFromRaw(left) || !externalToolInputFromRaw(right)) return false;
  const a = left.parsed.payload;
  const b = right.parsed.payload;
  if (a.name !== b.name || (a.namespace ?? null) !== (b.namespace ?? null)) return false;
  // Display text is bounded and omits opaque parts. Compare the entire source
  // output instead; a media placeholder cannot prove the original bytes equal.
  if (typeof a.output === 'string' || typeof b.output === 'string') {
    return a.output === b.output && !a.output.includes(EXTERNALIZED_IMAGE_MARKER);
  }
  if ([a.output, b.output].some(output => JSON.stringify(output).includes(EXTERNALIZED_IMAGE_MARKER))) return false;
  return isDeepStrictEqual(a.output, b.output);
}

const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function usableIdentity(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
    && !value.includes(EXTERNALIZED_IMAGE_MARKER);
}

function compatibleStamp(fields, thread, turn) {
  return fields && typeof fields === 'object' && !Array.isArray(fields)
    && (fields.turn_id === undefined || fields.turn_id === turn)
    && (fields.thread_id === undefined || fields.thread_id === thread)
    && fields.turnId === undefined && fields.threadId === undefined;
}

// Inspect the physical item. The semantic FunctionCallOutput view overwrites
// call_id and can also overwrite the item's own turn_id.
function compatibleRecord(raw, thread, turn) {
  const record = (raw.originalRaw || raw).parsed;
  const p = record?.payload;
  if (raw.sessionId !== thread || raw.subagentInherited || !p) return false;
  for (const fields of [record, record.metadata, p, p.item]) {
    if (fields === undefined) continue;
    if (!compatibleStamp(fields, thread, turn) || fields.call_id != null || fields.callId !== undefined
        || fields.clientAuthored !== undefined || (fields.client_authored !== undefined && fields.client_authored !== false)
        || fields.additionalContextToolOutput !== undefined || fields.inherited_user_message || fields.retained_source
        || (fields.additional_context_tool_output !== undefined && (fields !== record.metadata || record.type !== 'response_item'))
        || (fields !== record && fields.metadata !== undefined)) return false;
    for (const stamp of [fields.internal_chat_message_metadata_passthrough, fields.turn_attribution]) {
      if (stamp !== undefined && !compatibleStamp(stamp, thread, turn)) return false;
    }
  }
  return true;
}

// World state stores [fingerprint, response ID] under the *source key*.
// A different source may supply exactly the same display name and body.
function contextSources(record) {
  const entries = record?.payload?.state?.additional_context;
  if (record?.type !== 'world_state' || typeof record.payload?.full !== 'boolean'
      || !entries || typeof entries !== 'object' || Array.isArray(entries)) return null;
  const byId = new Map();
  for (const [key, value] of Object.entries(entries)) {
    // A merge patch can remove another key. It supplies no ID and therefore
    // cannot explain an intervening row. Snapshots contain no tombstones.
    if (!record.payload.full && key !== 'automation_run' && value === null) continue;
    if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== 'string' || !/^[a-f0-9]{40}$/.test(value[0])
        || typeof value[1] !== 'string' || !value[1] || byId.has(value[1])) return null;
    byId.set(value[1], key);
  }
  return byId;
}

// Application context is persisted as a separate harness-authored message.
// Only its own state mapping and matching annotation let a batch span it.
function applicationContextMessage(payload, key) {
  const stamp = payload.internal_chat_message_metadata_passthrough;
  const kinds = stamp?.content_item_kinds;
  const metadata = stamp?.content_item_metadata;
  const provenance = metadata?.[0]?.provenance;
  const text = payload.content?.[0]?.text;
  return payload.role === 'developer' && payload.id.startsWith('msg_') && uuidV7.test(payload.id.slice(4))
    && usableIdentity(key) && Array.isArray(kinds) && kinds.length === 1 && kinds[0] === 'additional_content.' + key
    && Array.isArray(metadata) && metadata.length === 1 && provenance?.type === 'harness' && provenance.hook === false
    && Array.isArray(payload.content) && payload.content.length === 1 && payload.content[0]?.type === 'input_text'
    && typeof text === 'string' && text.startsWith('<' + key + '>') && text.endsWith('</' + key + '>')
    && !text.includes(EXTERNALIZED_IMAGE_MARKER);
}

// rust-v0.176.0 core/src/session/turn.rs emits a fresh completion after
// persisting the context batch. Never search past another submission.
function matchesAutomationBatch(rows, first, last, turn, responseById) {
  if (last < first + 2) return false;
  const owner = rows[first], mirror = rows[last];
  const thread = owner.sessionId;
  const completion = mirror.originalRaw?.parsed.payload;
  const item = completion?.item;
  if (mirror.typedItemType !== 'FunctionCallOutput' || completion?.thread_id !== thread || completion.turn_id !== turn
      || !uuidV7.test(item.id) || responseById.has(item.id) || 'fco_' + item.id === owner.parsed.payload.id
      || typeof item.output !== 'string' || !item.output) return false;
  const sources = contextSources(rows[last - 1].parsed);
  if (sources?.get(owner.parsed.payload.id) !== 'automation_run') return false;
  const ordinal = owner.parsed.ordinal;
  for (let i = first; i <= last; i++) {
    const raw = rows[i];
    if (!compatibleRecord(raw, thread, turn) || raw.source.file !== owner.source.file
        || raw.source.line !== owner.source.line + i - first) return false;
    if ((ordinal !== undefined || raw.parsed.ordinal !== undefined)
        && (!Number.isSafeInteger(ordinal) || ordinal < 0 || raw.parsed.ordinal !== ordinal + i - first)) return false;
    if (i >= last - 1) continue;
    const { type, metadata, payload } = raw.parsed;
    if (raw.typedItemType || type !== 'response_item' || typeof payload.id !== 'string'
        || responseById.get(payload.id)?.length !== 1 || !sources.has(payload.id)) return false;
    if (payload.type === 'message') {
      if (metadata?.additional_context_tool_output !== undefined
          || !applicationContextMessage(payload, sources.get(payload.id))) return false;
      continue;
    }
    if (payload.type !== 'function_call_output'
        || metadata?.additional_context_tool_output !== true || payload.namespace !== 'agent'
        || typeof payload.output !== 'string' || !payload.id.startsWith('fco_')
        || !uuidV7.test(payload.id.slice(4)) || !externalToolInputFromRaw(raw)) return false;
  }
  return externalToolInputMirrorsMatch(owner, mirror);
}

function attachAutomationMirrors(rows, epochs, responseById, typedMirrors, omittedTyped) {
  // A copied parent header precedes an as-yet unknown fork boundary. Explicit
  // paginated chains already exclude inherited records from this replay.
  const header = rows[0];
  if (header.recordType !== 'session_meta' || !usableIdentity(header.sessionId)
      || header.parsed?.payload?.id !== header.sessionId) return;
  for (let begin = 1; begin < rows.length;) {
    const scope = epochs.get(rows[begin].rawId);
    let first = -1, last = -1, ambiguous = false;
    let end = begin;
    for (; end < rows.length && epochs.get(rows[end].rawId).number === scope.number; end++) {
      const raw = rows[end];
      if (raw.recordType === 'session_meta') return;
      if (raw.canonicalType === 'task_started' || raw.recordType === 'turn_context') {
        if ((raw.canonicalType === 'task_started' && raw.recordType !== 'event_msg')
            || !compatibleRecord(raw, header.sessionId, scope.turnId)) ambiguous = true;
      }
      // Count even completions left in Protocol by a duplicate item identity.
      const record = (raw.originalRaw || raw).parsed;
      const p = record?.payload;
      const completed = record?.type === 'event_msg' && p?.type === 'item_completed' && p.item?.type === 'FunctionCallOutput';
      const item = completed ? p.item : p;
      if (item?.name !== 'automation_run' || item.namespace !== 'agent') continue;
      if (completed) {
        if (last !== -1) ambiguous = true;
        last = end;
      } else if (record.type === 'response_item' && p.type === 'function_call_output'
          && record.metadata?.additional_context_tool_output === true) {
        if (first !== -1) ambiguous = true;
        first = end;
      }
    }
    if (!ambiguous && first !== -1 && last !== -1 && usableIdentity(scope.turnId)
        && !typedMirrors.has(rows[first].rawId) && !omittedTyped.has(rows[last].rawId)
        && matchesAutomationBatch(rows, first, last, scope.turnId, responseById)) {
      typedMirrors.set(rows[first].rawId, rows[last]);
      omittedTyped.add(rows[last].rawId);
    }
    begin = end;
  }
}

module.exports = { externalToolInputFromRaw, externalToolInputMirrorsMatch, attachAutomationMirrors };
