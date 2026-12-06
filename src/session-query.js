'use strict';

const i18n = require('./shared/i18n');
const { comparePresentationText } = require('./frozen-export-context');
const { setImmediate: yieldToLoop } = require('node:timers/promises');
const { queryPagination } = require('./shared/query-pagination');
const {
  compareLatestMatch,
  eventHasSearchHit,
  eventSearchMatchCount,
  eventSearchSnippet,
  hasActiveProjectExpression,
  normalizeQueryFilters,
  normalizeSearchPath: defaultNormalizeSearchPath,
  querySourceFiles,
  queryStructureMatches,
  readQueryFilters,
  recordedFileActivityPathKey,
  searchPhraseRegex,
  sessionWithinDateRange,
  sortQuerySessions,
} = require('./shared/session-search');
const {
  DATA_URL_MARKER,
  sanitizeLogicalDetailValue,
} = require('./shared/logical-detail-sanitizer');
const {
  fsPathApi,
  fsPathFlavor,
  isPathInsideOrSame,
  resolveFsPath,
} = require('./shared/fs-path');
const {
  validateCanonicalIndexedSessionShape,
  validateCanonicalLogicalEventShape,
  validateCanonicalRawEventShape,
  validateCanonicalSessionShape,
} = require('./canonical-contract');
const {
  readProjectQueryRowPreview,
  scanProjectQueryShard,
  requireValidatedProjectQueryStore,
} = require('./project-query-store');
const { rowForEvent: projectQueryRowForEvent } = require('./project-query-row');
const {
  cachePresentationFactsForEvent,
  mergePresentationFacts,
} = require('./cache-observation-presentation');

const PROJECT_QUERY_SCAN_CONCURRENCY = 8;
const { createSearchWorkBudget, searchTextParts } = require('./search-text-stream');

async function mapProjectQuerySessions(sessions, signal, visit) {
  const results = new Array(sessions.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < sessions.length) {
      signal?.throwIfAborted?.();
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await visit(sessions[index], index);
    }
  }
  const workerCount = Math.min(PROJECT_QUERY_SCAN_CONCURRENCY, sessions.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

function defaultDisplayProjectFile(file, repoRoot) {
  const text = String(file || '').trim();
  if (!text) return '';
  const pathApi = fsPathApi(text);
  if (pathApi.isAbsolute(text)
      && repoRoot
      && fsPathFlavor(text) === fsPathFlavor(repoRoot)
      && isPathInsideOrSame(text, repoRoot)) {
    return pathApi.relative(resolveFsPath(repoRoot), resolveFsPath(text)).replace(/\\/g, '/');
  }
  return text.replace(/\\/g, '/').replace(/^\.\//, '');
}

function defaultDerivedSessionKind(session) {
  if (session?.primarySessionMetaKind) return session.primarySessionMetaKind;
  if (/\breview\b/i.test(session?.agentNickname || '')) return 'review';
  if (session?.parentSessionId) return 'subagent';
  return '';
}

function defaultLocalizedLogicalLabel(logical, locale = i18n.DEFAULT_LOCALE) {
  if (!logical) return '';
  const label = sanitizeLogicalDetailValue(logical.label, { marker: DATA_URL_MARKER });
  const translated = i18n.lookupKnownLabel(label, locale);
  if (translated) return translated;
  if (label) return label;
  if (logical.layer === 'protocol') return i18n.eventKindLabel(logical.subtype || logical.kind, locale);
  return i18n.eventKindLabel(logical.kind, locale);
}

function defaultRawRecordLabel(raw, locale = i18n.DEFAULT_LOCALE) {
  return i18n.rawRecordLabel(raw?.payloadType || raw?.recordType || '', locale);
}

function defaultSanitizeLogicalEnvelopeValue(value) {
  return sanitizeLogicalDetailValue(value, { marker: DATA_URL_MARKER });
}

function defaultSanitizeLogicalEventDto(dto) {
  const { id, source, rawRefs, ...rest } = dto;
  return {
    id,
    ...defaultSanitizeLogicalEnvelopeValue(rest),
    source,
    rawRefs,
  };
}

function sourceLocatorForRaw(raw) {
  return raw?.sourceLocator?.type ? raw.sourceLocator : null;
}

function defaultRawRef(raw) {
  const sourceLocator = sourceLocatorForRaw(raw);
  return {
    file: typeof raw?.source?.file === 'string' ? raw.source.file : sourceLocator?.file || '',
    line: Number.isSafeInteger(raw?.source?.line) ? raw.source.line : sourceLocator?.line ?? null,
    rawId: typeof raw?.rawId === 'string' ? raw.rawId : '',
    sourceLocator: sourceLocator ? { ...sourceLocator } : null,
    sourceRecordType: typeof raw?.recordType === 'string' ? raw.recordType : '',
    sourceEventType: typeof raw?.payloadType === 'string' ? raw.payloadType : '',
  };
}

function defaultEventKindCatalog(sessions, options = {}) {
  const locale = i18n.resolveLocale(options.locale);
  const counts = { main: new Map(), protocol: new Map(), raw: new Map() };
  const add = (layer, value) => {
    const key = String(value || '').trim();
    if (!key) return;
    counts[layer].set(key, (counts[layer].get(key) || 0) + 1);
  };
  for (const session of sessions || []) {
    for (const event of session.logicalEvents || []) {
      if (event.layer === 'protocol') {
        add('protocol', event.subtype || event.kind);
        continue;
      }
      add('main', event.kind);
    }
    for (const raw of session.rawEvents || []) add('raw', raw.payloadType || raw.recordType);
  }
  const eventLabel = options.eventKindLabel || ((value, currentLocale) => i18n.eventKindLabel(value, currentLocale));
  const rawLabel = options.rawRecordValueLabel || ((value, currentLocale) => i18n.rawRecordLabel(value, currentLocale));
  const optionsFromCounts = (map, labelFn) => [...map.entries()]
    .sort((left, right) => comparePresentationText(labelFn(left[0], locale), labelFn(right[0], locale))
      || comparePresentationText(left[0], right[0]))
    .map(([value, count]) => ({
      value,
      label: labelFn(value, locale),
      count,
    }));
  return {
    main: optionsFromCounts(counts.main, eventLabel),
    protocol: optionsFromCounts(counts.protocol, eventLabel),
    raw: optionsFromCounts(counts.raw, rawLabel),
  };
}

function createSessionQuery(options = {}) {
  const {
    schemaVersion = 1,
    defaultLocale = i18n.DEFAULT_LOCALE,
    derivedSessionKind = defaultDerivedSessionKind,
    displayProjectFile = defaultDisplayProjectFile,
    eventKindCatalog = defaultEventKindCatalog,
    localizedLogicalLabel = defaultLocalizedLogicalLabel,
    normalizeSearchPath = defaultNormalizeSearchPath,
    rawRecordLabel = defaultRawRecordLabel,
    rawRef = defaultRawRef,
    resolveLocale = i18n.resolveLocale,
    sanitizeLogicalEnvelopeValue = defaultSanitizeLogicalEnvelopeValue,
    sanitizeLogicalEventDto = defaultSanitizeLogicalEventDto,
    presentation = {},
  } = options;

  const {
    normalizeFilters: normalizePresentationFilters = (filters) => filters,
    matchesEvent: presentationMatchesEvent = () => true,
    hasActiveFilter: presentationHasActiveFilter = () => false,
    contextMap: presentationContextMap = () => null,
    factsForEvent: presentationFactsForEvent = () => null,
    projectRowFacts: presentationProjectRowFacts = () => null,
    matchesProjectRow: presentationMatchesProjectRow = () => true,
    facets: presentationFacets = () => [],
    indexPresentation = () => ({}),
  } = presentation;

  function normalizeFilters(filters) {
    return normalizeQueryFilters(filters, normalizePresentationFilters);
  }

  function filtersFromSearchParams(searchParams, optionsFromRequest = {}) {
    return normalizeFilters(readQueryFilters(searchParams, optionsFromRequest));
  }

  function matchTerms(text, q) {
    const regex = searchPhraseRegex(q);
    return regex ? regex.test(String(text || '')) : true;
  }

  function eventMatches(event, filters, session) {
    if (filters.layer && event.layer !== filters.layer) return false;
    if (!presentationMatchesEvent(event, filters, session)) return false;
    if (!queryStructureMatches(event, filters, normalizeSearchPath)) return false;
    return !filters.q || eventHasSearchHit(event, filters.q);
  }

  function projectRowMatches(row, filters) {
    return presentationMatchesProjectRow(row.presentation, filters)
      && queryStructureMatches(row, filters, normalizeSearchPath, row.filterFiles);
  }

  function sessionSummary(session, index) {
    const projected = Boolean(index?.projectQueryStore);
    const residentComplete = !projected
      && Array.isArray(session?.rawEvents)
      && Array.isArray(session?.logicalEvents);
    let sessionSourceKind;
    if (projected) {
      if (typeof session?.id !== 'string' || !session.id
          || typeof session.sourceKind !== 'string' || !session.sourceKind
          || session.sourceKind !== index.sourceKind
          || !session.counts || typeof session.counts !== 'object'
          || !Number.isSafeInteger(session.rawEventCount) || session.rawEventCount < 0
          || !Number.isSafeInteger(session.logicalEventCount) || session.logicalEventCount < 0
          || !session.summary || typeof session.summary !== 'object') {
        const error = new Error(`Project query Session projection is invalid for ${session?.id || '<unknown>'}`);
        error.code = 'PROJECT_QUERY_STORE_CONTRACT_VIOLATION';
        throw error;
      }
      sessionSourceKind = session.sourceKind;
    } else {
      sessionSourceKind = residentComplete
        ? validateCanonicalSessionShape(session, index?.sourceKind)
        : validateCanonicalIndexedSessionShape(session, index?.sourceKind);
    }
    const derivedKind = derivedSessionKind(session);
    const parentSession = session.parentSessionId ? index?.sessionsById?.get(session.parentSessionId) : null;
    const forkedFromSession = session.forkedFromSessionId ? index?.sessionsById?.get(session.forkedFromSessionId) : null;
    const forkDetails = session.forkStorageMode ? {
      forkStorageMode: session.forkStorageMode,
      forkedAt: session.forkedAt || '',
      forkPointUuid: session.forkPointUuid || '',
      forkContinuationState: session.forkContinuationState || '',
      forkEvidence: session.forkEvidence ? sanitizeLogicalEnvelopeValue(session.forkEvidence) : null,
      inheritedContext: session.inheritedContext ? sanitizeLogicalEnvelopeValue(session.inheritedContext) : null,
    } : {};
    return {
      id: session.id,
      sourceKind: sessionSourceKind,
      sourceSessionId: session.sourceSessionId || session.id,
      sourceDerivedId: session.sourceDerivedId || '',
      sourceClientVersion: session.sourceClientVersion || '',
      projectAssociation: session.projectAssociation || '',
      title: sanitizeLogicalEnvelopeValue(session.title),
      sourceFile: session.sourceFile,
      bytes: session.bytes,
      lineCount: session.lineCount,
      cwdSet: [...(session.cwdSet || [])],
      parentSessionId: session.parentSessionId,
      parentSessionInferred: Boolean(session.parentSessionInferred),
      parentSessionTitle: sanitizeLogicalEnvelopeValue(parentSession?.title || ''),
      forkedFromSessionId: session.forkedFromSessionId,
      ...(session.attachedThread && { attachedThread: { ...session.attachedThread } }),
      forkedFromSessionTitle: sanitizeLogicalEnvelopeValue(forkedFromSession?.title || ''),
      ...forkDetails,
      supersededBySessionId: session.supersededBySessionId || '',
      supersededAt: session.supersededAt || '',
      supersededReason: session.supersededReason || '',
      agentNickname: sanitizeLogicalEnvelopeValue(session.agentNickname),
      isDerivedSession: Boolean(derivedKind),
      derivedKind,
      derivedRunId: session.derivedRunId || '',
      derivedRelationship: session.derivedRelationship ? sanitizeLogicalEnvelopeValue(session.derivedRelationship) : null,
      startedAt: session.startedAt,
      updatedAt: session.updatedAt,
      counts: session.counts,
      topTools: projected || !residentComplete
        ? session.summary.topTools
        : (session.analysis?.toolUsage || []).slice(0, 5),
      failedCommands: projected || !residentComplete
        ? session.summary.failedCommandCount
        : (session.analysis?.failedCommands || []).length,
      patchedFiles: projected || !residentComplete
        ? session.summary.patchedFiles
        : (session.analysis?.patchedFiles || []).slice(0, 5),
      protocolCount: projected || !residentComplete
        ? session.summary.protocolCount
        : (session.analysis?.protocolStats || []).reduce((sum, item) => sum + item.count, 0),
      rawEventCount: projected || !residentComplete ? session.rawEventCount : session.rawEvents.length,
    };
  }

  function projectSessionMetadata(session) {
    validateCanonicalSessionShape(session, session?.sourceKind);
    return {
      rawEventCount: session.rawEvents.length,
      logicalEventCount: session.logicalEvents.length,
      summary: {
        topTools: sanitizeLogicalEnvelopeValue((session.analysis?.toolUsage || []).slice(0, 5)),
        failedCommandCount: (session.analysis?.failedCommands || []).length,
        patchedFiles: sanitizeLogicalEnvelopeValue((session.analysis?.patchedFiles || []).slice(0, 5)),
        protocolCount: (session.analysis?.protocolStats || []).reduce((sum, item) => sum + item.count, 0),
      },
    };
  }

  function rawEventDto(raw, q, locale = defaultLocale, session = null, expectedSourceKind = '') {
    const rawSourceKind = validateCanonicalRawEventShape(raw, expectedSourceKind);
    const hasSearchHit = q ? eventHasSearchHit(raw, q) : false;
    const forkSegment = presentation.rawForkSegment?.(session, raw.rawId) || '';
    const searchText = String(raw.searchText || '');
    return {
      id: raw.rawId,
      schemaVersion,
      sourceKind: rawSourceKind,
      timestamp: raw.timestamp,
      turnId: raw.turnId,
      recordType: raw.recordType,
      payloadType: raw.payloadType,
      sourceRecordType: raw.recordType || '',
      sourceEventType: raw.payloadType || '',
      kind: raw.payloadType || raw.recordType,
      subtype: raw.role || '',
      layer: 'raw',
      role: raw.role,
      label: rawRecordLabel(raw, locale),
      preview: raw.preview,
      severity: raw.payloadType === 'error' ? 'error' : 'normal',
      status: raw.status,
      toolName: raw.toolName,
      hasLongOutput: searchText.length > 1600,
      hasSearchHit,
      touchedFiles: raw.touchedFiles || [],
      outputStats: { exitCode: raw.exitCode, durationMs: raw.durationMs },
      source: raw.source,
      sourceLocator: sourceLocatorForRaw(raw),
      rawRefs: [rawRef(raw)],
      channels: [raw.recordType],
      searchText,
      snippet: hasSearchHit ? eventSearchSnippet(raw, q) : '',
      ...(forkSegment ? { forkSegment } : {}),
      ...(forkSegment === 'inherited_context' && session?.forkedFromSessionId
        ? { inheritedFromSessionId: session.forkedFromSessionId }
        : {}),
    };
  }

  // Both callers validate the original event before filtering or projecting it.
  function logicalEventDto(
    event,
    locale,
    presentationContexts,
    presentationFacts,
    searchMatch,
  ) {
    const hasSearchHit = searchMatch ? searchMatch.hit : false;
    const presentationContext = presentationContexts?.get(event.id);
    const preview = event.deliveredAssistantMessage?.complete === false
      && !event.deliveredAssistantMessage.excerpt
      ? i18n.sectionTitle('Host confirmed sending this message. The full body was not retained.', locale)
      : event.preview;
    return sanitizeLogicalEventDto({
      id: event.id,
      schemaVersion: event.schemaVersion,
      sourceKind: event.sourceKind,
      timestamp: event.timestamp,
      turnId: event.turnId,
      recordType: '',
      payloadType: event.subtype,
      kind: event.kind,
      subtype: event.subtype,
      layer: event.layer,
      role: event.role,
      label: localizedLogicalLabel(event, locale),
      preview,
      severity: event.severity,
      status: event.status,
      toolName: event.toolName,
      hasLongOutput: event.hasLongOutput,
      hasReadableReasoning: event.hasReadableReasoning,
      hasSearchHit,
      tags: event.tags || [],
      touchedFiles: event.touchedFiles,
      outputStats: event.outputStats,
      tokenUsage: event.tokenUsage,
      usageLimits: event.usageLimits,
      ...(event.provenance ? { provenance: event.provenance } : {}),
      source: event.source,
      sourceLocator: event.sourceLocator,
      rawRefs: event.rawRefs,
      channels: event.channels,
      snippet: hasSearchHit ? searchMatch.snippet : '',
      ...(presentationContext ? { presentationContext } : {}),
      ...(presentationFacts ? { presentationFacts } : {}),
    });
  }

  function sourceEventsForLayer(index, session, layer, locale, q = '') {
    const sessionSourceKind = validateCanonicalSessionShape(session, index?.sourceKind);
    if (layer === 'raw') {
      return session.rawEvents.map((raw) => rawEventDto(raw, q, locale, session, sessionSourceKind));
    }
    return session.logicalEvents
      .map((event) => {
        validateCanonicalLogicalEventShape(event, sessionSourceKind);
        return event;
      })
      .filter((event) => event.layer === layer);
  }

  function latestMatchedEvent(matches) {
    return matches.reduce((latest, candidate) => {
      if (!latest) return candidate;
      const timestampOrder = String(candidate.event.timestamp || '').localeCompare(String(latest.event.timestamp || ''));
      if (timestampOrder > 0 || (timestampOrder === 0 && candidate.timelineIndex > latest.timelineIndex)) return candidate;
      return latest;
    }, null);
  }

  function projectSearchResult(index, filters, locale) {
    const layer = filters.layer || 'main';
    const results = [];
    let matchingEventTotal = 0;
    for (const session of index.sessions || []) {
      if (!sessionWithinDateRange(session, filters)) continue;
      const sourceEvents = sourceEventsForLayer(index, session, layer, locale);
      const structuralFilters = { ...filters, q: '', layer };
      const structurallyMatched = sourceEvents.filter((event) => eventMatches(event, structuralFilters, session));
      const matches = structurallyMatched
        .map((event, timelineIndex) => ({ event, timelineIndex }))
        .filter(({ event }) => !filters.q || eventHasSearchHit(event, filters.q));
      if (!matches.length) continue;
      const latest = latestMatchedEvent(matches);
      matchingEventTotal += matches.length;
      results.push({ session, matches, latest });
    }
    results.sort((a, b) => compareLatestMatch({
      sessionId: a.session.id, timestamp: a.latest.event.timestamp, timelineIndex: a.latest.timelineIndex,
    }, {
      sessionId: b.session.id, timestamp: b.latest.event.timestamp, timelineIndex: b.latest.timelineIndex,
    }));
    return {
      total: results.length,
      matchingEventTotal,
      sessions: results.map(({ session, matches, latest }) => {
        const event = latest.event;
        const label = layer === 'raw' ? event.label : localizedLogicalLabel(event, locale);
        const snippet = filters.q ? eventSearchSnippet(event, filters.q) : event.preview;
        return {
          ...sessionSummary(session, index),
          searchMatch: {
            eventCount: matches.length,
            latestEvent: {
              id: event.id || event.rawId,
              timestamp: event.timestamp,
              label: sanitizeLogicalEnvelopeValue(label),
              snippet: sanitizeLogicalEnvelopeValue(snippet),
              timelineIndex: latest.timelineIndex,
            },
          },
        };
      }),
    };
  }

  function projectRowLabel(row, layer, locale) {
    if (layer === 'raw') {
      return rawRecordLabel({
        payloadType: row.labelFact.payloadType,
        recordType: row.labelFact.recordType,
      }, locale);
    }
    return localizedLogicalLabel({
      label: row.labelFact.sourceLabel,
      layer,
      kind: row.kind,
      subtype: row.subtype,
    }, locale);
  }

  async function packedProjectSearchResult(index, filters, locale, queryOptions = {}) {
    const searchBudget = createSearchWorkBudget();
    const store = requireValidatedProjectQueryStore(
      index.projectQueryStore,
      (index.sessions || []).map((session) => session.id),
    );
    const layer = filters.layer || 'main';
    const hasTextQuery = Boolean(String(filters.q || '').trim());
    const eligibleSessions = (index.sessions || []).filter((session) => sessionWithinDateRange(session, filters));
    const scanned = await mapProjectQuerySessions(eligibleSessions, queryOptions.signal, async (session) => {
      let structuralOrdinal = 0;
      let eventCount = 0;
      let latest = null;
      await scanProjectQueryShard(store, session.id, layer, {
        includeText: hasTextQuery,
        searchTextParts: (preview, text, signal) => searchTextParts(preview, text, filters.q, signal, searchBudget),
        signal: queryOptions.signal,
        onChunk: queryOptions.onChunk,
        onTextChunk: queryOptions.onTextChunk,
      }, (row, rowIndex) => {
        if (!projectRowMatches(row, filters)) return;
        const timelineIndex = structuralOrdinal;
        structuralOrdinal += 1;
        if (hasTextQuery && !eventHasSearchHit(row, filters.q)) return;
        eventCount += 1;
        const candidate = { row, rowIndex, timelineIndex };
        if (!latest
            || String(row.timestamp).localeCompare(String(latest.row.timestamp)) > 0
            || (row.timestamp === latest.row.timestamp && timelineIndex > latest.timelineIndex)) {
          latest = candidate;
        }
      });
      if (latest && !hasTextQuery) {
        latest.row.preview = await readProjectQueryRowPreview(
          store,
          session.id,
          layer,
          latest.rowIndex,
          {
            signal: queryOptions.signal,
            onTextChunk: queryOptions.onTextChunk,
          },
        );
      }
      return latest ? { session, eventCount, latest } : null;
    });
    const results = scanned.filter(Boolean);
    const matchingEventTotal = results.reduce((sum, result) => sum + result.eventCount, 0);
    results.sort((a, b) => compareLatestMatch({
      sessionId: a.session.id, timestamp: a.latest.row.timestamp, timelineIndex: a.latest.timelineIndex,
    }, {
      sessionId: b.session.id, timestamp: b.latest.row.timestamp, timelineIndex: b.latest.timelineIndex,
    }));
    return {
      total: results.length,
      matchingEventTotal,
      sessions: results.map(({ session, eventCount, latest }) => ({
        ...sessionSummary(session, index),
        searchMatch: {
          eventCount,
          latestEvent: {
            id: latest.row.eventId,
            timestamp: latest.row.timestamp,
            label: sanitizeLogicalEnvelopeValue(projectRowLabel(latest.row, layer, locale)),
            snippet: sanitizeLogicalEnvelopeValue(
              filters.q ? eventSearchSnippet(latest.row, filters.q) : latest.row.preview,
            ),
            timelineIndex: latest.timelineIndex,
          },
        },
      })),
    };
  }

  function ordinarySessionResult(index, filters, locale) {
    const sessions = (index.sessions || []).filter((session) => {
      if (!sessionWithinDateRange(session, filters)) return false;
      if (filters.kind || filters.status || filters.tool || filters.file || presentationHasActiveFilter(filters)) {
        const layer = filters.layer || 'main';
        const haystack = sourceEventsForLayer(index, session, layer, locale);
        return haystack.some((event) => eventMatches(event, { ...filters, layer }, session));
      }
      return true;
    });

    sortQuerySessions(sessions, filters.sort, (session) => (session.logicalEvents || []).length);

    return {
      total: sessions.length,
      sessions: sessions.map((session) => sessionSummary(session, index)),
    };
  }

  async function packedOrdinarySessionResult(index, filters, locale, queryOptions = {}) {
    const store = requireValidatedProjectQueryStore(
      index.projectQueryStore,
      (index.sessions || []).map((session) => session.id),
    );
    const eligibleSessions = (index.sessions || []).filter((session) => sessionWithinDateRange(session, filters));
    let sessions = eligibleSessions;
    if (filters.tool) {
      const matches = await mapProjectQuerySessions(eligibleSessions, queryOptions.signal, async (session) => {
        let matched = false;
        await scanProjectQueryShard(store, session.id, filters.layer || 'main', {
          includeText: false,
          signal: queryOptions.signal,
          onChunk: queryOptions.onChunk,
        }, (row) => {
          if (!matched && projectRowMatches(row, filters)) matched = true;
        });
        return matched;
      });
      sessions = eligibleSessions.filter((session, index) => matches[index]);
    }
    sortQuerySessions(sessions, filters.sort, (session) => session.logicalEventCount ?? session.logicalEvents?.length ?? 0);
    return {
      total: sessions.length,
      sessions: sessions.map((session) => sessionSummary(session, index)),
    };
  }

  function filterSessions(index, filters = {}, queryOptions = {}) {
    filters = normalizeFilters(filters);
    const locale = resolveLocale(filters.locale);
    if (index?.projectQueryStore) {
      if (hasActiveProjectExpression(filters, presentationHasActiveFilter)) {
        return packedProjectSearchResult(index, filters, locale, queryOptions);
      }
      return packedOrdinarySessionResult(index, filters, locale, queryOptions);
    }
    if (hasActiveProjectExpression(filters, presentationHasActiveFilter)) return projectSearchResult(index, filters, locale);
    return ordinarySessionResult(index, filters, locale);
  }

  function residentFileSuggestions(index, options = {}) {
    const normalizedOptions = typeof options === 'number' ? { limit: options } : options;
    const layer = normalizedOptions.layer || 'main';
    const limit = normalizedOptions.limit ?? 80;
    const sessions = normalizedOptions.sessionId
      ? [index.sessionsById.get(normalizedOptions.sessionId)].filter(Boolean)
      : index.sessions || [];
    const counts = new Map();
    for (const session of sessions) {
      const sessionSourceKind = validateCanonicalSessionShape(session, index?.sourceKind);
      const events = layer === 'raw'
        ? session.rawEvents.map((raw) => {
          validateCanonicalRawEventShape(raw, sessionSourceKind);
          return raw;
        })
        : session.logicalEvents
          .map((event) => {
            validateCanonicalLogicalEventShape(event, sessionSourceKind);
            return event;
          })
          .filter((event) => event.layer === layer);
      for (const event of events) {
        const eventFiles = new Map();
        for (const file of event.touchedFiles || []) {
          const display = displayProjectFile(file, index.repoRoot);
          const key = normalizeSearchPath(display);
          if (display && key && !eventFiles.has(key)) eventFiles.set(key, display);
        }
        for (const [key, file] of eventFiles) {
          const current = counts.get(key) || { file, count: 0 };
          current.count += 1;
          counts.set(key, current);
        }
      }
    }
    return [...counts.values()]
      .sort((a, b) => b.count - a.count || comparePresentationText(a.file, b.file))
      .slice(0, limit);
  }

  async function projectFileSuggestions(index, options = {}, queryOptions = {}) {
    if (!index?.projectQueryStore) return residentFileSuggestions(index, options);
    const normalizedOptions = typeof options === 'number' ? { limit: options } : options;
    if (normalizedOptions.sessionId) {
      const error = new Error('Session-scoped suggestions require an explicit Materialized Session');
      error.code = 'MATERIALIZED_SESSION_REQUIRED';
      throw error;
    }
    const store = requireValidatedProjectQueryStore(
      index.projectQueryStore,
      (index.sessions || []).map((session) => session.id),
    );
    const layer = normalizedOptions.layer || 'main';
    const limit = normalizedOptions.limit ?? 80;
    const counts = new Map();
    const sessionCounts = await mapProjectQuerySessions(index.sessions || [], queryOptions.signal, async (session) => {
      const localCounts = new Map();
      await scanProjectQueryShard(store, session.id, layer, {
        includeText: false,
        signal: queryOptions.signal,
        onChunk: queryOptions.onChunk,
      }, (row) => {
        const eventFiles = new Map();
        for (const file of row.suggestionFiles) {
          const display = displayProjectFile(file, index.repoRoot);
          const key = normalizeSearchPath(display);
          if (display && key && !eventFiles.has(key)) eventFiles.set(key, display);
        }
        for (const [key, file] of eventFiles) {
          const current = localCounts.get(key) || { file, count: 0 };
          current.count += 1;
          localCounts.set(key, current);
        }
      });
      return localCounts;
    });
    for (const localCounts of sessionCounts) {
      for (const [key, item] of localCounts) {
        const current = counts.get(key) || { file: item.file, count: 0 };
        current.count += item.count;
        counts.set(key, current);
      }
    }
    return [...counts.values()]
      .sort((a, b) => b.count - a.count || comparePresentationText(a.file, b.file))
      .slice(0, limit);
  }

  function sessionFileSuggestions(index, materializedSession, options = {}) {
    if (!materializedSession || typeof materializedSession !== 'object') {
      const error = new Error('Session-scoped suggestions require an explicit Materialized Session');
      error.code = 'MATERIALIZED_SESSION_REQUIRED';
      throw error;
    }
    return residentFileSuggestions({
      ...index,
      sessions: [materializedSession],
      sessionsById: new Map([[materializedSession.id, materializedSession]]),
    }, { ...options, sessionId: materializedSession.id });
  }

  function fileSuggestions(index, options = {}, queryOptions = {}) {
    if (index?.projectQueryStore) return projectFileSuggestions(index, options, queryOptions);
    return residentFileSuggestions(index, options);
  }

  function materializedSessionInput(index, value) {
    if (value && typeof value === 'object') return value;
    if (!index?.projectQueryStore) return index.sessionsById.get(value);
    const error = new Error('Event-level queries require an explicit Materialized Session');
    error.code = 'MATERIALIZED_SESSION_REQUIRED';
    throw error;
  }

  function sessionPresentationFactsForEvent(session, event) {
    return mergePresentationFacts(
      cachePresentationFactsForEvent(session, event),
      presentationFactsForEvent(session, event.id, event),
    );
  }

  function timelineEventDto(event, session, layer, locale, presentationContexts, searchMatch) {
    if (layer === 'raw') {
      const { searchText, ...dto } = event;
      return {
        ...dto,
        hasSearchHit: searchMatch?.hit || false,
        snippet: searchMatch?.snippet || '',
      };
    }
    return logicalEventDto(event, locale, presentationContexts, sessionPresentationFactsForEvent(session, event), searchMatch);
  }

  function timelineMetadata(index, session, layer, locale, filters) {
    return {
      session: sessionSummary(session, index),
      eventKinds: eventKindCatalog([session], { locale }),
      facets: layer === 'main' ? presentationFacets([session], { locale, filters }) : [],
    };
  }

  // Both drivers share structural pagination. Search annotates the timeline;
  // it does not remove non-hit rows or limit the count to the requested page.
  function* timelineSteps(index, materializedSession, filters) {
    filters = normalizeFilters(filters);
    filters = { ...filters, ...queryPagination(filters) };
    const locale = resolveLocale(filters.locale);
    const session = materializedSessionInput(index, materializedSession);
    if (!session) return null;
    const layer = filters.layer || 'main';
    const sourceKind = validateCanonicalSessionShape(session, index?.sourceKind);
    const sourceEvents = layer === 'raw' ? session.rawEvents : session.logicalEvents;
    const structuralFilters = { ...filters, q: '', layer };
    let total = 0;
    let searchMatchCount = 0;
    let searchEventCount = 0;
    const page = [];
    for (const sourceEvent of sourceEvents) {
      const event = layer === 'raw'
        ? rawEventDto(sourceEvent, '', locale, session, sourceKind)
        : sourceEvent;
      if (layer !== 'raw') validateCanonicalLogicalEventShape(event, sourceKind);
      if (!eventMatches(event, structuralFilters, session)) {
        yield null;
        continue;
      }
      const onPage = total >= filters.offset && total - filters.offset < filters.limit;
      total += 1;
      const searchMatch = yield filters.q ? { event, q: filters.q, onPage } : null;
      if (searchMatch) {
        searchMatchCount += searchMatch.count;
        searchEventCount += Number(searchMatch.hit);
      }
      if (onPage) {
        // Request-local annotations: concurrent searches must not mutate the
        // revision-owned Materialized Session or reuse another query's match.
        page.push({ event, searchMatch });
      }
    }
    const presentationContexts = layer === 'main' && page.length
      ? presentationContextMap(session.logicalEvents)
      : null;
    return {
      ...timelineMetadata(index, session, layer, locale, filters),
      total,
      searchMatchCount,
      searchEventCount,
      offset: filters.offset,
      limit: filters.limit,
      layer,
      events: page.map(({ event, searchMatch }) => (
        timelineEventDto(event, session, layer, locale, presentationContexts, searchMatch)
      )),
    };
  }

  // Retain the synchronous internal API for existing non-HTTP consumers.
  function getTimeline(index, materializedSession, filters) {
    const steps = timelineSteps(index, materializedSession, filters);
    let step = steps.next();
    while (!step.done) {
      const work = step.value;
      const match = work ? {
        count: eventSearchMatchCount(work.event, work.q),
        hit: eventHasSearchHit(work.event, work.q),
        snippet: work.onPage ? eventSearchSnippet(work.event, work.q) : '',
      } : null;
      step = steps.next(match);
    }
    return step.value;
  }

  async function getTimelineAsync(index, materializedSession, filters, { signal } = {}) {
    signal?.throwIfAborted?.();
    const searchBudget = createSearchWorkBudget();
    const steps = timelineSteps(index, materializedSession, filters);
    let step = steps.next();
    let rows = 0;
    while (!step.done) {
      signal?.throwIfAborted?.();
      const work = step.value;
      const match = work
        ? await searchTextParts([String(work.event.preview || '')], [String(work.event.searchText || '')], work.q, signal, searchBudget)
        : null;
      // Text yields alone cannot cover many small or structurally excluded rows.
      if (++rows % 256 === 0) await yieldToLoop();
      signal?.throwIfAborted?.();
      step = steps.next(match);
    }
    signal?.throwIfAborted?.();
    return step.value;
  }

  function getEvent(index, materializedSession, eventId, options = {}) {
    const locale = resolveLocale(options.locale);
    const session = materializedSessionInput(index, materializedSession);
    if (!session) return null;
    const layer = options.layer || 'main';
    const sourceEvents = sourceEventsForLayer(index, session, layer, locale);
    const event = sourceEvents.find((candidate) => (candidate.id || candidate.rawId) === eventId);
    if (!event) return null;
    if (layer === 'raw') {
      const { searchText, ...dto } = event;
      return dto;
    }
    const presentationContexts = layer === 'main'
      ? presentationContextMap(session.logicalEvents)
      : null;
    return logicalEventDto(
      event,
      locale,
      presentationContexts,
      sessionPresentationFactsForEvent(session, event),
    );
  }

  function getFileActivity(index, materializedSession, file, options = {}) {
    const session = materializedSessionInput(index, materializedSession);
    if (!session) return null;
    // These are recorded path associations, not reconstructed file contents or inferred reads.
    // Preserve case on POSIX: src/A.js and src/a.js need not name the same file.
    const windows = fsPathFlavor(index.repoRoot) === 'win32';
    const pathKey = (value) => recordedFileActivityPathKey(value, index.repoRoot, windows);
    const key = pathKey(file);
    const events = sourceEventsForLayer(index, session, 'main', resolveLocale(options.locale));
    const matched = events.filter((event) => key
      && (event.touchedFiles || []).some((candidate) => pathKey(candidate) === key));
    const { offset, limit } = queryPagination(options, 50, 100);
    return {
      file, total: matched.length, offset, limit,
      events: matched.slice(offset, offset + limit).map((event) => fileActivityRecord(event, resolveLocale(options.locale))),
    };
  }

  function fileActivityRecord(event, locale) {
    return {
      id: event.id, layer: event.layer, kind: event.kind, status: event.status,
      timestamp: event.timestamp, label: sanitizeLogicalEnvelopeValue(localizedLogicalLabel(event, locale)),
      toolName: sanitizeLogicalEnvelopeValue(event.toolName || ''),
      summary: sanitizeLogicalEnvelopeValue(Array.from(String(event.preview || '').replace(/\s+/g, ' ').trim()).slice(0, 120).join('')),
      association: event.kind === 'patch' ? 'patch_record' : 'recorded_path',
    };
  }

  function snapshotStaticTimeline(index, session, options = {}) {
    const layer = options.layer || 'main';
    const locale = resolveLocale(options.locale);
    const sourceEvents = sourceEventsForLayer(index, session, layer, locale);
    const presentationContexts = layer === 'main' && sourceEvents.length
      ? presentationContextMap(session.logicalEvents)
      : null;
    const timeline = timelineMetadata(index, session, layer, locale, { layer });
    const rows = sourceEvents.map((event, ordinal) => {
      // Packed project rows are built before the Raw DTO projects its fallback
      // reference. A recovered reference can affect an event's file filter.
      const original = layer === 'raw' ? session.rawEvents[ordinal] : event;
      const projectRow = projectQueryRowForEvent(session, layer, original, ordinal, presentationProjectRowFacts);
      const dto = timelineEventDto(event, session, layer, locale, presentationContexts);
      const filterFiles = [...new Set(querySourceFiles(event).filter(Boolean))];
      const { scriptOperation, declaredRequestNames } = projectRow;
      const preview = String(event.preview || '');
      const searchText = String(event.searchText || '');
      const query = {
        preview, searchText, filterFiles,
        kind: projectRow.kind,
        subtype: projectRow.subtype,
        status: projectRow.status,
        toolName: projectRow.toolName,
        ...(filterFiles.length !== projectRow.filterFiles.length
          || filterFiles.some((file, index) => file !== projectRow.filterFiles[index])
          ? { projectFilterFiles: projectRow.filterFiles } : {}),
        ...(scriptOperation || declaredRequestNames.length
          ? { presentation: { scriptOperation, declaredRequestNames } } : {}),
      };
      // The packed text columns are UTF-8. Keep the distinction only when a
      // parsed JS string originally contained an unmatched UTF-16 surrogate.
      if (!preview.isWellFormed()) query.projectPreview = preview.toWellFormed();
      if (!searchText.isWellFormed()) query.projectSearchText = searchText.toWellFormed();
      if (layer === 'main' && event.touchedFiles?.length) {
        return { dto, query, fileActivity: { ...fileActivityRecord(event, locale), touchedFiles: event.touchedFiles } };
      }
      return { dto, query };
    });
    return { timeline, rows };
  }

  return {
    filtersFromSearchParams,
    fileSuggestions,
    filterSessions,
    getEvent,
    getFileActivity,
    getTimeline,
    getTimelineAsync,
    indexPresentation,
    matchTerms,
    projectFileSuggestions,
    projectQueryPresentation: presentationProjectRowFacts,
    projectSessionMetadata,
    sessionFileSuggestions,
    snapshotStaticTimeline,
  };
}

module.exports = {
  createSessionQuery,
  defaultDisplayProjectFile,
  defaultEventKindCatalog,
  defaultRawRef,
};
