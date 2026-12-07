'use strict';

const { queryPagination } = require('./query-pagination');

function normalizeSearchPath(value) {
  return String(value || '').replace(/\\/g, '/').toLowerCase();
}

function normalizeQueryFilters(filters, normalizePresentationFilters = (value) => value) {
  const source = filters && typeof filters === 'object' && !Array.isArray(filters) ? { ...filters } : {};
  const requestParams = source.requestParams;
  delete source.requestParams;
  const normalized = normalizePresentationFilters(source, requestParams);
  return normalized && typeof normalized === 'object' && !Array.isArray(normalized) ? normalized : source;
}

function readQueryFilters(searchParams, options = {}) {
  const value = (name) => searchParams?.get?.(name) || '';
  return {
    requestParams: searchParams,
    q: value('q'),
    from: value('from'),
    to: value('to'),
    layer: value('layer'),
    kind: value('kind'),
    status: value('status'),
    tool: value('tool'),
    file: value('file'),
    sort: value('sort') || 'updated-desc',
    ...queryPagination({
      offset: options.offset ?? searchParams?.get?.('offset'),
      limit: options.limit ?? searchParams?.get?.('limit'),
    }),
    locale: options.locale ?? value('locale'),
  };
}

function searchPhraseRegex(q, flags = '') {
  const phrase = String(q || '').trim();
  if (!phrase) return null;
  const pattern = phrase.split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('\\s+');
  return new RegExp(pattern, flags.includes('i') ? flags : `${flags}i`);
}

function countSearchMatches(text, q) {
  const regex = searchPhraseRegex(q, 'g');
  if (!regex) return 0;
  let count = 0;
  const source = String(text || '');
  while (regex.exec(source)) count += 1;
  return count;
}

function eventSearchMatchCount(event, q) {
  if (event.searchMatch) return event.searchMatch.count;
  return Math.max(countSearchMatches(event.preview, q), countSearchMatches(event.searchText, q));
}

function eventHasSearchHit(event, q) {
  if (event.searchMatch) return event.searchMatch.hit;
  const regex = searchPhraseRegex(q);
  return Boolean(regex && (regex.test(String(event.preview || '')) || regex.test(String(event.searchText || ''))));
}

function makeSnippet(text, q) {
  const regex = searchPhraseRegex(q);
  if (!regex) return '';
  const source = String(text || '');
  const match = regex.exec(source);
  if (!match) return '';
  const first = match.index;
  const start = Math.max(0, first - 80);
  const end = Math.min(source.length, first + 180);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < source.length ? '...' : '';
  return `${prefix}${source.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`;
}

function eventSearchSnippet(event, q) {
  if (event.searchMatch) return event.searchMatch.snippet;
  return makeSnippet(event.preview, q) || makeSnippet(event.searchText, q);
}

function querySourceFiles(event) {
  return [event.source?.file, ...(event.touchedFiles || []), ...(event.rawRefs || []).map((ref) => ref.file)];
}

function queryStructureMatches(event, filters, normalizePath = normalizeSearchPath, filterFiles) {
  if (filters.kind && event.kind !== filters.kind && event.subtype !== filters.kind) return false;
  if (filters.status && event.status !== filters.status) return false;
  if (filters.tool && !String(event.toolName || '').toLowerCase().includes(filters.tool.toLowerCase())) return false;
  if (!filters.file) return true;
  const needle = normalizePath(filters.file);
  return (filterFiles || querySourceFiles(event)).some((file) => normalizePath(file).includes(needle));
}

function hasActiveProjectExpression(filters, hasPresentationFilter) {
  return Boolean(String(filters.q || '').trim()
    || String(filters.file || '').trim()
    || String(filters.kind || '').trim()
    || String(filters.status || '').trim()
    || hasPresentationFilter(filters));
}

function sessionWithinDateRange(session, filters) {
  const activityAt = String(session.updatedAt || session.startedAt || '');
  if (filters.from && activityAt < `${filters.from}T00:00:00.000Z`) return false;
  if (filters.to && activityAt > `${filters.to}T23:59:59.999Z`) return false;
  return true;
}

function compareLatestMatch(left, right) {
  const timestampOrder = String(right.timestamp || '').localeCompare(String(left.timestamp || ''));
  if (timestampOrder) return timestampOrder;
  const timelineOrder = right.timelineIndex - left.timelineIndex;
  if (timelineOrder) return timelineOrder;
  return String(left.sessionId).localeCompare(String(right.sessionId));
}

function sortQuerySessions(sessions, sort, logicalEventCount) {
  if (sort === 'started-asc') {
    return sessions.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
  }
  if (sort === 'events-desc') {
    return sessions.sort((a, b) => logicalEventCount(b) - logicalEventCount(a));
  }
  if (sort === 'failures-desc') {
    return sessions.sort((a, b) => b.counts.failedCommands - a.counts.failedCommands);
  }
  return sessions.sort((a, b) => String(b.updatedAt || b.startedAt).localeCompare(String(a.updatedAt || a.startedAt)));
}

function recordedFileActivityPathKey(file, repoRoot, windows) {
  // Preserve recorded traversal, including '..' after a symbolic link.
  const spelling = (value) => {
    const original = String(value || '');
    const text = windows ? original.replace(/\\/g, '/') : original;
    const prefix = text.startsWith('//') ? '//' : text.startsWith('/') ? '/'
      : text.match(/^[A-Za-z]:\//)?.[0] || '';
    const normalized = prefix + text.slice(prefix.length).split('/').filter((part) => part && part !== '.').join('/');
    return windows ? normalized.toLowerCase() : normalized;
  };
  const key = spelling(file);
  const root = spelling(repoRoot);
  if (!root || !(root.startsWith('/') || /^[a-zA-Z]:\//.test(root))) return key;
  if (key === root) return '';
  const boundary = root.endsWith('/') ? root : `${root}/`;
  return key.startsWith(boundary) ? key.slice(boundary.length) : key;
}

module.exports = {
  compareLatestMatch,
  eventHasSearchHit,
  eventSearchMatchCount,
  eventSearchSnippet,
  hasActiveProjectExpression,
  normalizeQueryFilters,
  normalizeSearchPath,
  querySourceFiles,
  queryStructureMatches,
  readQueryFilters,
  recordedFileActivityPathKey,
  searchPhraseRegex,
  sessionWithinDateRange,
  sortQuerySessions,
};
