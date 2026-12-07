'use strict';

const { queryPagination } = require('./query-pagination');
const { createSearchWorkBudget, searchTextParts } = require('./search-text-stream');
const { sanitizeLogicalDetailValue } = require('./logical-detail-sanitizer');
const {
  compareLatestMatch,
  eventHasSearchHit,
  eventSearchSnippet,
  hasActiveProjectExpression,
  normalizeQueryFilters,
  queryStructureMatches,
  readQueryFilters,
  recordedFileActivityPathKey,
  sessionWithinDateRange,
  sortQuerySessions,
} = require('./session-search');
const {
  CODE_MODE_SCRIPT_OPERATION_KIND,
  codexSearchPresentationMatches,
  hasCodexSearchPresentationFilter,
  normalizeCodeModeRequest,
  normalizeCodexSearchFilters,
} = require('./codex-search-filters');

const LAYERS = new Set(['main', 'protocol', 'raw']);
const PRESENTATION = { codeModeScriptOperationKind: CODE_MODE_SCRIPT_OPERATION_KIND, normalizeCodeModeRequest };
const PROJECT_SEARCH_WORKERS = 4;

function readStaticFilters(searchParams, locale) {
  return normalizeQueryFilters(readQueryFilters(searchParams, { locale }), (filters, requestParams) => (
    normalizeCodexSearchFilters(filters, requestParams, PRESENTATION)
  ));
}

function rowMatches(row, filters, project = false) {
  const { query } = row;
  return codexSearchPresentationMatches(query.presentation, filters)
    && queryStructureMatches(query, filters, undefined, (project && query.projectFilterFiles) || query.filterFiles);
}

function hasTimelineFilters(filters) {
  return Boolean(filters.q || filters.kind || filters.status || filters.tool || filters.file
    || hasCodexSearchPresentationFilter(filters));
}

function staticTimelinePage(searchParams, { locale } = {}) {
  const filters = readStaticFilters(searchParams, locale);
  return hasTimelineFilters(filters) ? null : { offset: filters.offset, limit: filters.limit };
}

async function staticTimeline(meta, rows, searchParams, { locale, signal, rowsOffset = 0, totalRows } = {}) {
  signal?.throwIfAborted?.();
  const filters = readStaticFilters(searchParams, locale);
  const layer = filters.layer || 'main';
  const { offset, limit, q } = filters;
  const { session, eventKinds, codeModeRequests } = meta;
  const envelope = { session, eventKinds, codeModeRequests: layer === 'main' ? codeModeRequests : [], offset, limit, layer };
  if (totalRows !== undefined && !hasTimelineFilters(filters)) {
    const start = Math.max(0, offset - rowsOffset);
    const end = Math.max(start, offset - rowsOffset + limit);
    return {
      ...envelope,
      total: totalRows,
      searchMatchCount: 0,
      searchEventCount: 0,
      events: rows.slice(start, end).map((row) => row.dto),
    };
  }
  const searchBudget = createSearchWorkBudget();
  let total = 0;
  let searchMatchCount = 0;
  let searchEventCount = 0;
  const events = [];
  for (const [index, row] of rows.entries()) {
    signal?.throwIfAborted?.();
    if (index > 0 && index % 256 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    if (!rowMatches(row, filters)) continue;
    const onPage = total >= offset && total - offset < limit;
    total += 1;
    const { preview, searchText } = row.query;
    const match = q ? await searchTextParts([preview], [searchText], q, signal, searchBudget) : null;
    if (match?.hit) {
      searchMatchCount += match.count;
      searchEventCount += 1;
    }
    if (onPage) {
      const snippet = match?.snippet || '';
      events.push({
        ...row.dto,
        hasSearchHit: match?.hit || false,
        snippet: layer === 'raw' ? snippet : sanitizeLogicalDetailValue(snippet),
      });
    }
  }
  signal?.throwIfAborted?.();
  return {
    ...envelope, total, searchMatchCount, searchEventCount, events,
  };
}

async function projectMatches(shards, filters, session, textMode, searchBudget, signal) {
  let scanned = 0;
  let timelineIndex = 0;
  let eventCount = 0;
  let latestEvent = null;
  const hasTextQuery = Boolean(String(filters.q || '').trim());
  for await (const rows of shards) {
    for (const row of rows) {
      signal.throwIfAborted();
      scanned += 1;
      if (scanned % 256 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
      if (!rowMatches(row, filters, true)) continue;
      const position = timelineIndex;
      timelineIndex += 1;
      const { query, dto } = row;
      const preview = query.projectPreview ?? query.preview;
      const searchText = query.projectSearchText ?? query.searchText;
      const search = { preview, searchText };
      if (hasTextQuery && textMode === 'stream') {
        search.searchMatch = await searchTextParts([preview], [searchText], filters.q, signal, searchBudget);
      }
      if (hasTextQuery && !eventHasSearchHit(search, filters.q)) continue;
      eventCount += 1;
      if (latestEvent && compareLatestMatch({
        timestamp: dto.timestamp, timelineIndex: position, sessionId: session.id,
      }, { ...latestEvent, sessionId: session.id }) >= 0) continue;
      latestEvent = {
        id: dto.id,
        timestamp: dto.timestamp,
        label: sanitizeLogicalDetailValue(dto.label),
        snippet: sanitizeLogicalDetailValue(filters.q ? eventSearchSnippet(search, filters.q) : preview),
        timelineIndex: position,
      };
    }
  }
  return latestEvent ? { ...session, searchMatch: { eventCount, latestEvent } } : null;
}

async function scanProjectSessions(sessions, { signal, onProgress }, scan) {
  const controller = new AbortController();
  const scanSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const total = sessions.length;
  const results = new Array(total);
  let next = 0;
  let completed = 0;

  async function worker() {
    while (next < total) {
      scanSignal.throwIfAborted();
      const index = next++;
      results[index] = await scan(sessions[index], scanSignal);
      scanSignal.throwIfAborted();
      completed += 1;
      onProgress?.({ completed, total });
    }
  }

  scanSignal.throwIfAborted();
  onProgress?.({ completed, total });
  try {
    await Promise.all(Array.from({ length: Math.min(total, PROJECT_SEARCH_WORKERS) }, worker));
    scanSignal.throwIfAborted();
    return results.filter(Boolean);
  } catch (error) {
    controller.abort(error);
    throw error;
  }
}

async function staticSessions(defaultResponse, searchParams, options) {
  const { locale, signal, textMode, loadShards, logicalEventCounts } = options;
  const filters = readStaticFilters(searchParams, locale);
  const layer = filters.layer || 'main';
  let sessions = defaultResponse.sessions.filter((session) => sessionWithinDateRange(session, filters));
  const expression = hasActiveProjectExpression(filters, hasCodexSearchPresentationFilter);
  if (sessions.length && (expression || filters.tool) && !LAYERS.has(layer)) {
    throw Object.assign(new Error('Internal server error'), { status: 500 });
  }
  if (expression) {
    const searchBudget = createSearchWorkBudget();
    const results = await scanProjectSessions(sessions, options, (session, scanSignal) => projectMatches(
      loadShards(session.id, layer, scanSignal), filters, session, textMode, searchBudget, scanSignal,
    ));
    results.sort((a, b) => compareLatestMatch(
      { ...a.searchMatch.latestEvent, sessionId: a.id }, { ...b.searchMatch.latestEvent, sessionId: b.id },
    ));
    return {
      total: results.length,
      matchingEventTotal: results.reduce((sum, session) => sum + session.searchMatch.eventCount, 0),
      sessions: results,
    };
  }
  if (filters.tool) {
    sessions = await scanProjectSessions(sessions, options, async (session, scanSignal) => {
      for await (const rows of loadShards(session.id, layer, scanSignal)) {
        scanSignal.throwIfAborted();
        if (rows.some((row) => rowMatches(row, filters, true))) return session;
      }
      return null;
    });
  }
  signal?.throwIfAborted?.();
  sortQuerySessions(sessions, filters.sort, (session) => logicalEventCounts?.[session.id] || 0);
  return { total: sessions.length, sessions };
}

function staticFileActivity(repoRoot, file, rows, searchParams, { signal } = {}) {
  const pagination = queryPagination({ offset: searchParams.get('offset'), limit: searchParams.get('limit') }, 50, 100);
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(repoRoot);
  const fileKey = recordedFileActivityPathKey(file, repoRoot, windows);
  const matches = [];
  for (const { fileActivity } of rows) {
    signal?.throwIfAborted?.();
    if (!fileKey || !fileActivity) continue;
    const { touchedFiles, ...dto } = fileActivity;
    if (touchedFiles.some((candidate) => recordedFileActivityPathKey(candidate, repoRoot, windows) === fileKey)) {
      matches.push(dto);
    }
  }
  const { offset, limit } = pagination;
  return { file, total: matches.length, offset, limit, events: matches.slice(offset, offset + limit) };
}

module.exports = { staticFileActivity, staticSessions, staticTimeline, staticTimelinePage };
