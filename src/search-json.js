'use strict';

const { forEachJsonChunk } = require('./plain-value-stream');

// Resource contents carry a URI beside their binary payload. A field named
// blob alone can hold ordinary text, including examples of encoded data.
function isResourceBlob(key, parent) {
  return key === 'blob' && typeof parent.blob === 'string'
    && typeof parent.uri === 'string' && parent.uri.length > 0;
}

// Existing media policies also inspect JSON-shaped prose. Apply the resource
// rule only to structured input or a field the adapter knows encodes JSON.
function createResourceSearch(policy) {
  const structured = { ...policy,
    omitEntry: (key, parent) => isResourceBlob(key, parent) || policy.omitEntry?.(key, parent) };
  return (value, { encodedJson = false } = {}) =>
    projectSearchJson(value, typeof value === 'string' && !encodedJson ? policy : structured);
}

// Raw search sees these fields as strings inside the original record. Keep
// unrelated content and the original JSON spelling when no payload changes.
function projectEncodedResourceField(record, key) {
  if (typeof record[key] !== 'string') return record;
  const projected = projectSearchJson(record[key], { omitEntry: isResourceBlob });
  return projected === record[key] ? record : { ...record, [key]: projected };
}

// Match sanitizeLogicalDetailValue's maxDepth: only containers at the
// cutoff are omitted. Stop at the first one without walking its descendants.
function jsonExceedsDepth(value, maxDepth) {
  if (!value || typeof value !== 'object') return false;
  if (maxDepth <= 0) return true;
  const stack = [Object.values(value)];
  while (stack.length) {
    const children = stack.at(-1);
    if (!children.length) { stack.pop(); continue; }
    const child = children.pop();
    if (!child || typeof child !== 'object') continue;
    if (stack.length >= maxDepth) return true;
    stack.push(Object.values(child));
  }
  return false;
}

// Source-owned policies decide which fields are textual evidence. Traversal
// and encoding are iterative: JSON carried inside a string may be much deeper
// than the bounded canonical descriptor/analysis schemas.
function projectSearchJson(value, policy) {
  const original = typeof value === 'string' ? value : null;
  const redact = policy.redactString || ((text) => text);
  let parsed = value;
  if (original !== null) {
    try { parsed = JSON.parse(original); } catch { return redact(original); }
    if (!parsed || typeof parsed !== 'object') return redact(original);
  }
  if (parsed == null) return '';
  const opaque = (item) => item && typeof item === 'object' && policy.opaqueTypes?.has(item.type);
  const excluded = (key, parent) => policy.excludedKeys?.has(key) || policy.omitEntry?.(key, parent);
  const pending = [parsed];
  const visited = new Set();
  let changed = false;
  while (pending.length && !changed) {
    const item = pending.pop();
    if (typeof item === 'string') { changed = redact(item) !== item; continue; }
    if (!item || typeof item !== 'object' || visited.has(item)) continue;
    visited.add(item);
    if (opaque(item)) { changed = true; break; }
    for (const key of Object.keys(item)) {
      if (excluded(key, item) || redact(key) !== key) { changed = true; break; }
      pending.push(item[key]);
    }
  }
  if (original !== null && !changed) return original;
  let safe = parsed;
  if (changed) {
    const root = Object.create(null);
    const frames = [{ source: { value: parsed }, target: root, keys: ['value'], index: 0 }];
    const ancestors = new Set();
    while (frames.length) {
      const frame = frames.at(-1);
      if (frame.index === frame.keys.length) {
        ancestors.delete(frame.source); frames.pop(); continue;
      }
      const key = frame.keys[frame.index++];
      if (excluded(key, frame.source)) continue;
      const safeKey = redact(key);
      let targetKey = safeKey;
      let collision = 1;
      while (Object.hasOwn(frame.target, targetKey)) targetKey = `${safeKey} (${collision++})`;
      const item = frame.source[key];
      if (opaque(item)) { frame.target[targetKey] = null; continue; }
      if (typeof item === 'string') { frame.target[targetKey] = redact(item); continue; }
      if (!item || typeof item !== 'object') { frame.target[targetKey] = item; continue; }
      if (ancestors.has(item)) throw new TypeError('Cannot project cyclic search data');
      ancestors.add(item);
      const target = Array.isArray(item) ? new Array(item.length) : Object.create(null);
      frame.target[targetKey] = target;
      frames.push({ source: item, target, keys: Object.keys(item), index: 0 });
    }
    safe = root.value;
  }
  const chunks = [];
  forEachJsonChunk(safe, (chunk) => chunks.push(chunk));
  return chunks.join('');
}

module.exports = { createResourceSearch, jsonExceedsDepth, projectEncodedResourceField, projectSearchJson };
