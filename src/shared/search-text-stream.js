'use strict';

const YIELD_BYTES = 1024 * 1024;
const PART_CODE_UNITS = 128 * 1024;
const encoder = new TextEncoder();

function yieldToLoop() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// One owner per query, shared by every field/event it scans. A fresh matcher
// must not erase work accumulated by earlier sub-budget fields.
function createSearchWorkBudget({ yieldToEventLoop = yieldToLoop, byteLength = (text) => encoder.encode(text).byteLength } = {}) {
  let bytesSinceYield = 0;
  return {
    consume(text, signal) {
      bytesSinceYield += byteLength(text);
      if (bytesSinceYield < YIELD_BYTES) return null;
      bytesSinceYield = 0;
      return yieldToEventLoop().then(() => signal?.throwIfAborted?.());
    },
  };
}

// Collapse only JS RegExp whitespace, so the literal phrase has a fixed UTF-16
// width. This avoids an unbounded overlap for a phrase spanning a long \s+ run.
function phrasePattern(query) {
  const phrase = String(query || '').trim().split(/\s+/).join(' ');
  if (!phrase) return null;
  return { width: phrase.length, regex: new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi') };
}

// The window uses normalized UTF-16 units, never navigation coordinates.
// A long phrase can borrow the leading context up to the full display cap.
function fieldMatcher(pattern, snippetOnly = false) {
  const { width, regex } = pattern;
  const after = Math.min(260, Math.max(180, width));
  const before = 260 - after;
  let buffer = '';
  let base = 0;
  let nextStart = 0;
  let count = 0;
  let endedInWhitespace = false;
  let first = -1;
  let snippet = '';
  let snippetComplete = false;

  const scan = (final = false) => {
    const end = base + buffer.length;
    regex.lastIndex = nextStart - base;
    let match;
    while ((!snippetOnly || first < 0) && (match = regex.exec(buffer))) {
      count += 1;
      if (first < 0) first = base + match.index;
      nextStart = base + regex.lastIndex;
    }
    nextStart = Math.max(nextStart, end - width + 1);
    if (first >= 0 && !snippetComplete && (final || end > first + after)) {
      let start = Math.max(0, first - before);
      let stop = Math.min(end, first + after);
      if (start > 0 && /[\uDC00-\uDFFF]/.test(buffer[start - base])) start++;
      if (stop < end && /[\uD800-\uDBFF]/.test(buffer[stop - base - 1])) stop--;
      // A producer preview can itself end mid-pair. Match its UTF-8 store
      // representation without changing the searched text or match offsets.
      const visible = buffer.slice(start - base, stop - base).trim().toWellFormed();
      snippet = `${start > 0 ? '...' : ''}${visible}${stop < end ? '...' : ''}`;
      snippetComplete = true;
    }
    let retainFrom = Math.max(0, nextStart - before);
    if (first >= 0 && !snippetComplete) retainFrom = Math.min(retainFrom, Math.max(0, first - before));
    buffer = buffer.slice(retainFrom - base);
    base = retainFrom;
  };

  function add(source) {
    let normalized = source.replace(/\s+/g, ' ');
    if (endedInWhitespace && normalized.startsWith(' ')) normalized = normalized.slice(1);
    endedInWhitespace = /\s$/.test(source);
    buffer += normalized;
    scan();
    return snippetComplete;
  }

  function finish() {
    scan(true);
    return { count, hit: count > 0, snippet };
  }

  return { add, finish };
}

function makeSnippet(text, query) {
  const pattern = phrasePattern(query);
  if (!pattern) return '';
  const field = fieldMatcher(pattern, true);
  const source = String(text || '');
  for (let offset = 0; offset < source.length; offset += PART_CODE_UNITS) {
    if (field.add(source.slice(offset, offset + PART_CODE_UNITS))) break;
  }
  return field.finish().snippet;
}

async function searchOne(parts, pattern, signal, budget) {
  const field = fieldMatcher(pattern);
  for await (const part of parts) {
    signal?.throwIfAborted?.();
    if (typeof part !== 'string') throw new TypeError('Search text parts must be decoded strings');
    for (let offset = 0; offset < part.length; offset += PART_CODE_UNITS) {
      const source = part.slice(offset, offset + PART_CODE_UNITS);
      field.add(source);
      const handoff = budget.consume(source, signal);
      if (handoff) await handoff;
    }
  }
  signal?.throwIfAborted?.();
  return field.finish();
}

async function searchTextParts(previewParts, searchParts, query, signal, budget = createSearchWorkBudget()) {
  signal?.throwIfAborted?.();
  const pattern = phrasePattern(query);
  if (!pattern) return { count: 0, hit: false, snippet: '' };
  const preview = await searchOne(previewParts, pattern, signal, budget);
  const search = await searchOne(searchParts, pattern, signal, budget);
  return {
    count: Math.max(preview.count, search.count),
    hit: preview.hit || search.hit,
    snippet: preview.snippet || search.snippet,
  };
}

module.exports = { createSearchWorkBudget, makeSnippet, searchTextParts };
