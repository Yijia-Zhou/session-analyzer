'use strict';

const { redactEmbeddedDataUrls } = require('./shared/logical-detail-sanitizer');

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

// Retain malformed parts and extra fields on otherwise recognized parts.
// Only the logical fallback is reduced. Physical Raw reads use the original.
function unmodeledAudioPayload(payload, recordType) {
  const typed = recordType === 'event_msg' && payload?.type === 'item_completed' && payload.item?.type === 'UserMessage';
  const response = recordType === 'response_item' && payload?.type === 'message' && payload.role === 'user';
  const legacy = recordType === 'event_msg' && payload?.type === 'user_message';
  if (!typed && !response && !legacy) return payload;
  const body = typed ? payload.item : payload;
  let residual;
  function removeModeled(field, keyFor) {
    if (!Array.isArray(body[field]) || !body[field].length) return;
    const remaining = [];
    let changed = false;
    for (const part of body[field]) {
      const key = keyFor(part);
      if (!key) {
        remaining.push(part);
        continue;
      }
      changed = true;
      if (typeof part === 'object') {
        const extra = { ...part };
        delete extra[key];
        if (Object.keys(extra).some(k => field !== 'content' || k !== 'type')) remaining.push(extra);
      }
    }
    if (!changed) return;
    residual ??= { ...body };
    if (remaining.length) residual[field] = remaining;
    else delete residual[field];
  }
  if (legacy) {
    for (const field of ['audio', 'local_audio']) removeModeled(field, value => typeof value === 'string' && value.length);
    removeModeled('audio_references', audioReferenceKey);
    if (residual && Array.isArray(body.audio_order) && body.audio_order.every(k => k === 'inline' || k === 'file')) delete residual.audio_order;
  } else {
    removeModeled('content', part => audioContentKey(part, typed));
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
  function add(kind, value) {
    if (entries.length >= 32) { omitted = true; return; }
    let description = label(kind);
    if (value) {
      const safe = redactEmbeddedDataUrls(value);
      description += ' · ' + (safe.length > 240 ? safe.slice(0, 239) + '…' : safe);
    }
    entries.push({ key: String(entries.length + 1), value: description });
  }
  function reference(part) {
    const key = audioReferenceKey(part);
    if (key === 'audio_url') add('Inline audio');
    if (key === 'file_id') add('Audio file reference', part.file_id);
  }
  if (recordType === 'event_msg' && payload?.type === 'user_message') {
    const inline = Array.isArray(payload.audio) ? payload.audio : [];
    const refs = Array.isArray(payload.audio_references) ? payload.audio_references : [];
    const order = payload.audio_order;
    const splitOrder = Array.isArray(order) && order.length > 0 && order.length === inline.length + refs.length
      && refs.every(ref => typeof ref?.file_id === 'string' && !ref.audio_url)
      && order.every(kind => kind === 'inline' || kind === 'file')
      && order.reduce((count, kind) => count + Number(kind === 'inline'), 0) === inline.length;
    if (splitOrder) {
      let i = 0, f = 0;
      for (const kind of order) reference(kind === 'inline' ? { audio_url: inline[i++] } : refs[f++]);
    } else if (refs.some(ref => audioReferenceKey(ref) === 'audio_url')) {
      // Older writers mirrored inline recordings in the ordered reference list.
      // Match occurrences so a partial list cannot hide a repeated recording.
      const mirrored = new Map();
      for (const ref of refs) {
        reference(ref);
        if (audioReferenceKey(ref) === 'audio_url') mirrored.set(ref.audio_url, (mirrored.get(ref.audio_url) || 0) + 1);
      }
      for (const url of inline) {
        if (typeof url !== 'string' || !url) continue;
        const count = mirrored.get(url) || 0;
        if (count) mirrored.set(url, count - 1);
        else {
          add('Inline audio');
          orderUnknown = true;
        }
      }
    } else {
      orderUnknown = inline.length > 0 && refs.length > 0;
      for (const audio_url of inline) reference({ audio_url });
      for (const ref of refs) reference(ref);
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
    if (Array.isArray(content)) for (const part of content) {
      const key = audioContentKey(part, typed);
      if (key === 'path') add('Local audio path', part.path);
      else if (key === 'audio_url') add('Inline audio');
      else if (key === 'file_id') add('Audio file reference', part.file_id);
    }
  }
  return { entries, omitted, orderUnknown };
}

module.exports = { audioDetail, unmodeledAudioPayload };
