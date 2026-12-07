'use strict';

const FORMAT = 'session-analyzer-metadata-v1';
const STATIC_EXPORT_MARKER = 'session-analyzer-static-export';

async function readStaticMetadata(first, load, signal) {
  if (first?.format !== FORMAT || typeof first.first !== 'string') return first;
  const seen = new Set();
  let next = first.first;
  let value;
  while (next) {
    signal?.throwIfAborted?.();
    if (seen.has(next)) throw new Error('Static metadata contains a cycle.');
    seen.add(next);
    const part = await load(next, signal);
    if (!Array.isArray(part?.records) || (part.next !== null && typeof part.next !== 'string')) {
      throw new Error('Invalid static metadata part.');
    }
    for (const [keys, entry] of part.records) {
      if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string')) throw new Error('Invalid static metadata key.');
      const owned = entry && typeof entry === 'object' ? structuredClone(entry) : entry;
      if (!keys.length) {
        value = owned;
        continue;
      }
      let parent = value;
      for (const key of keys.slice(0, -1)) {
        if (!parent || !Object.hasOwn(parent, key)) throw new Error('Invalid static metadata parent.');
        parent = parent[key];
      }
      Object.defineProperty(parent, keys.at(-1), { value: owned, writable: true, enumerable: true, configurable: true });
    }
    next = part.next;
  }
  return value;
}

module.exports = { FORMAT, STATIC_EXPORT_MARKER, readStaticMetadata };
