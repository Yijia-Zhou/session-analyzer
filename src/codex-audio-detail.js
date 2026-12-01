'use strict';

const { redactEmbeddedDataUrls } = require('./shared/logical-detail-sanitizer');
const AUDIO_DESCRIPTOR_LIMIT = 32;
const AUDIO_REFERENCE_PREVIEW_LIMIT = 240;

function audioReferenceKey(part) {
  const inline = typeof part?.audio_url === 'string' && part.audio_url.length > 0;
  const file = typeof part?.file_id === 'string' && part.file_id.length > 0;
  if (inline === file) return '';
  return inline ? 'audio_url' : 'file_id';
}

function audioContentKey(part, typed) {
  if (part?.type === (typed ? 'audio' : 'input_audio')) return audioReferenceKey(part);
  if (typed && part?.type === 'local_audio' && typeof part.path === 'string' && part.path) return 'path';
  return '';
}

// The residual JSON and descriptor use the same path relative to the recorded payload.
function residualAudioPosition(part, key, field, index) {
  const hasExtras = Object.keys(part).some(k => k !== key && (field === 'audio_references' || k !== 'type'));
  return hasExtras ? `${field}[${index}]` : '';
}

function hasCompleteAudioOrder(payload) {
  const order = payload.audio_order;
  const inline = payload.audio ?? [];
  const refs = payload.audio_references ?? [];
  return Array.isArray(order) && order.length > 0 && Array.isArray(inline) && Array.isArray(refs)
    && order.length === inline.length + refs.length
    && inline.every(url => typeof url === 'string' && url.length > 0)
    && refs.every(ref => audioReferenceKey(ref) === 'file_id')
    && order.every(kind => kind === 'inline' || kind === 'file')
    && order.reduce((count, kind) => count + Number(kind === 'inline'), 0) === inline.length;
}

// Retain malformed parts and extra fields on otherwise recognized parts.
// Only the logical fallback is reduced. Physical Raw reads use the original.
function unmodeledAudioPayload(payload, recordType) {
  const typed = recordType === 'event_msg' && payload?.type === 'item_completed' && payload.item?.type === 'UserMessage';
  const response = recordType === 'response_item' && payload?.type === 'message' && payload.role === 'user';
  const legacy = recordType === 'event_msg' && payload?.type === 'user_message';
  if (!typed && !response && !legacy) return payload;
  const body = typed ? payload.item : payload;
  let residual;
  function removeModeled(field, keyFor, removedPositions) {
    if (!Array.isArray(body[field]) || !body[field].length) return;
    const remaining = [];
    let changed = false;
    for (const [index, part] of body[field].entries()) {
      const key = keyFor(part);
      if (!key) {
        remaining.push(part);
        continue;
      }
      changed = true;
      if (typeof part === 'object') {
        const position = residualAudioPosition(part, key, typed ? 'item.content' : field, index);
        if (position) {
          const extra = { ...part };
          delete extra[key];
          remaining.push({ [position]: extra });
          continue;
        }
      }
      removedPositions?.add(index);
    }
    if (!changed) return;
    residual ??= { ...body };
    if (remaining.length) residual[field] = remaining;
    else delete residual[field];
  }
  if (legacy) {
    for (const field of ['audio', 'local_audio']) removeModeled(field, value => typeof value === 'string' && value.length);
    removeModeled('audio_references', audioReferenceKey);
    if (residual && hasCompleteAudioOrder(body)) delete residual.audio_order;
  } else {
    const metadata = body.internal_chat_message_metadata_passthrough;
    const vectors = ['content_item_kinds', 'content_item_metadata'].filter(key => Array.isArray(metadata?.[key]));
    const removed = vectors.length ? new Set() : null;
    removeModeled('content', part => audioContentKey(part, typed), removed);
    if (removed?.size) {
      const projected = { ...metadata };
      for (const key of vectors) projected[key] = metadata[key].filter((_, index) => !removed.has(index));
      residual.internal_chat_message_metadata_passthrough = projected;
    }
  }
  if (!residual) return payload;
  return typed ? { ...payload, item: residual } : residual;
}

// Describe the content of one physical user input. Never dereference a file or
// copy an inline recording into the descriptor.
function audioDetail(payload, recordType, label) {
  const entries = [];
  let omitted = false;
  let orderUnknown = false;
  function add(kind, value, position) {
    if (entries.length >= AUDIO_DESCRIPTOR_LIMIT) { omitted = true; return; }
    let description = label(kind);
    if (value) {
      let preview = redactEmbeddedDataUrls(value);
      if (preview.length > AUDIO_REFERENCE_PREVIEW_LIMIT) {
        let end = AUDIO_REFERENCE_PREVIEW_LIMIT - 1; // Leave room for the ellipsis.
        if (preview.codePointAt(end - 1) > 0xffff) end -= 1;
        preview = preview.slice(0, end) + '…';
      }
      description += ' · ' + preview;
    }
    const ordinal = String(entries.length + 1);
    entries.push({ key: position ? ordinal + ' · ' + position : ordinal, value: description });
  }
  function reference(part, field, index, key = audioReferenceKey(part)) {
    if (!key) return;
    const position = field && entries.length < AUDIO_DESCRIPTOR_LIMIT && residualAudioPosition(part, key, field, index);
    if (key === 'audio_url') {
      if (/^https?:\/\//i.test(part.audio_url)) add('Remote audio URL', part.audio_url, position);
      else if (/^data:/i.test(part.audio_url)) add('Inline audio', undefined, position);
      else add('Audio reference', undefined, position);
    }
    if (key === 'file_id') add('Audio file reference', part.file_id, position);
    if (key === 'path') add('Local audio path', part.path, position);
  }
  if (recordType === 'event_msg' && payload?.type === 'user_message') {
    const inline = Array.isArray(payload.audio) ? payload.audio : [];
    const refs = Array.isArray(payload.audio_references) ? payload.audio_references : [];
    const order = payload.audio_order;
    if (hasCompleteAudioOrder(payload)) {
      let i = 0, f = 0;
      for (const kind of order) {
        if (kind === 'inline') reference({ audio_url: inline[i++] });
        else {
          reference(refs[f], 'audio_references', f);
          f++;
        }
      }
    } else if (refs.some(ref => audioReferenceKey(ref) === 'audio_url')) {
      // Older writers mirrored inline recordings in the ordered reference list.
      // Match occurrences so a partial list cannot hide a repeated recording.
      const mirrored = new Map();
      for (const [index, ref] of refs.entries()) {
        reference(ref, 'audio_references', index);
        if (audioReferenceKey(ref) === 'audio_url') mirrored.set(ref.audio_url, (mirrored.get(ref.audio_url) || 0) + 1);
      }
      for (const url of inline) {
        if (typeof url !== 'string' || !url) continue;
        const count = mirrored.get(url) || 0;
        if (count) mirrored.set(url, count - 1);
        else {
          reference({ audio_url: url });
          orderUnknown = true;
        }
      }
    } else {
      orderUnknown = inline.length > 0 && refs.length > 0;
      for (const audio_url of inline) reference({ audio_url });
      for (const [index, ref] of refs.entries()) reference(ref, 'audio_references', index);
    }
    for (const path of Array.isArray(payload.local_audio) ? payload.local_audio : []) {
      if (typeof path === 'string' && path) {
        if (inline.length || refs.length) orderUnknown = true;
        add('Local audio path', path);
      }
    }
  } else {
    const typed = recordType === 'event_msg' && payload?.type === 'item_completed' && payload.item?.type === 'UserMessage';
    const response = recordType === 'response_item' && payload?.type === 'message' && payload.role === 'user';
    const content = typed ? payload.item.content : response ? payload.content : null;
    if (Array.isArray(content)) for (const [index, part] of content.entries()) {
      reference(part, typed ? 'item.content' : 'content', index, audioContentKey(part, typed));
    }
  }
  return { entries, omitted, orderUnknown };
}

module.exports = { audioDetail, unmodeledAudioPayload };
