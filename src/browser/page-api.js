'use strict';

const { staticBudgetBytes } = require('../shared/static-projection');
const { decodeStaticReference, staticReferenceFromEvent } = require('../shared/static-reference');
const { staticReferenceResolution } = require('../shared/static-reference-resolution');

const { assertPinSyntax, assertViewOptions, captureView, retiredView, viewParameters } = require('./read-view');

const LAYERS = ['main', 'protocol', 'raw'];
const SEARCH_FILTERS = ['kind', 'status', 'tool', 'file'];
const TIMELINE_PAGE_SIZE = 500;
const SEARCH_CACHE_BYTES = 32 * 1024 * 1024;
const SEARCH_CACHE_ENTRIES = 8;
const CONTEXT_COUNT = 5;
const CONTEXT_BYTES = 256 * 1024;
const MAX_CONTEXT_BYTES = 1024 * 1024;
const encoder = new TextEncoder();

function pageApiError(code, message, status = 400, details) {
  return Object.assign(new Error(message), { code, status, ...(details ? { details } : {}) });
}

function invalid(message) {
  return pageApiError('INVALID_ARGUMENT', message);
}

function requiredText(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw invalid(`${name} must be a non-empty string`);
  return value;
}

function optionalText(value, name) {
  if (value === undefined) return '';
  if (typeof value !== 'string') throw invalid(`${name} must be a string`);
  return value;
}

function layerValue(value = 'main') {
  if (!LAYERS.includes(value)) throw invalid('layer must be main, protocol or raw');
  return value;
}

function boundedInteger(value, fallback, minimum, maximum, name) {
  const result = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(result) || result < minimum || result > maximum) {
    throw invalid(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return result;
}

function normalizeSearchOptions(options = {}) {
  const search = {
    q: requiredText(options.q, 'q').trim(),
    layer: layerValue(options.layer),
  };
  if (options.sessionId !== undefined) search.sessionId = requiredText(options.sessionId, 'sessionId');
  for (const name of SEARCH_FILTERS) {
    const value = optionalText(options[name], name);
    if (value) search[name] = value;
  }
  return search;
}

function withQuery(path, options = {}) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(options)) {
    if (value !== undefined && value !== null && value !== '') params.set(name, value);
  }
  return params.size ? `${path}?${params}` : path;
}

function sessionPath(sessionId) {
  return `/api/sessions/${encodeURIComponent(requiredText(sessionId, 'sessionId'))}`;
}

function eventPath({ sessionId, eventId }) {
  return `${sessionPath(sessionId)}/events/${encodeURIComponent(requiredText(eventId, 'eventId'))}`;
}

function encodeCursor(cursor) {
  let bytes = '';
  for (const byte of encoder.encode(JSON.stringify(cursor))) bytes += String.fromCharCode(byte);
  return `rc1.${btoa(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

function decodeCursor(value) {
  if (typeof value === 'string' && /^rc1\.[A-Za-z\d_-]{1,8192}$/.test(value)) {
    try {
      const bytes = atob(value.slice(4).replace(/-/g, '+').replace(/_/g, '/'));
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes, (byte) => byte.charCodeAt(0))));
    } catch {
      // Invalid encodings all have the same public contract.
    }
  }
  throw pageApiError('INVALID_CURSOR', 'Invalid read cursor');
}

function contextIdentity(state) {
  return JSON.stringify(state.staticExport
    ? ['static', state.staticExport.dataVersion ?? state.indexRevision]
    : ['server', state.indexRevision, state.snapshotId, state.serverInstanceId, state.generatedAt, state.sourceKind,
      state.projectPath?.key ?? state.repoRoot, state.projectPathPolicyId]);
}

function eventPermalink(sessionId, event) {
  const reference = staticReferenceFromEvent(sessionId, event);
  return reference ? `#ref=${encodeURIComponent(reference)}` : `#${new URLSearchParams({
    view: 'event', session: sessionId, event: event.id, layer: event.layer,
  })}`;
}

function createPageApi({
  api,
  displayedView,
  initialView,
  staticPage = false,
  observeState,
  permalink = eventPermalink,
  beginNavigation = () => ({ current: () => true }),
  presentEvent,
  presentSearch,
}) {
  const searchSnapshots = new Map();
  const pendingSearches = new Map();
  let cachedSearchBytes = 0;
  let pendingSearchBytes = 0;

  function assertOwner(context) {
    if (context.origin && displayedView() !== context.origin) throw retiredView();
  }

  function staleCursor() {
    return pageApiError('STALE_CURSOR', 'Read cursor no longer matches the selected data', 409);
  }

  function unavailable() {
    return pageApiError('INDEX_UNAVAILABLE', 'A selected, indexed project is required', 409);
  }

  // Only wait for startup. Once a view has existed, its disappearance must
  // never let an old call acquire the next project's view.
  async function firstView(pins = {}, cursor) {
    const first = await initialView?.();
    if (first?.view && first.view === displayedView()) return first.view;
    assertPinSyntax(pins, staticPage);
    if (first?.error) throw first.error;
    if (cursor) throw staleCursor();
    if (!first || first.view || pins.indexRevision !== undefined || pins.snapshotId !== undefined) throw retiredView();
    throw unavailable();
  }

  async function captureContext(signal, locale, { indexRevision, snapshotId } = {}, { current = false, cursor } = {}) {
    const pins = { indexRevision, snapshotId };
    const origin = current || !displayedView ? undefined : displayedView() || await firstView(pins, cursor);
    const payload = await whileOwned({ origin }, () => api(withQuery('/api/state', { locale }), { signal }))
      .catch(error => {
        // Source selection can clear the index before the next job starts.
        if (error.status === 409 && error.details?.projectSelected === false) return error.details;
        throw error;
      });
    const state = payload.currentState || payload;
    observeState?.(state);
    if (!state.projectSelected || !state.indexRevision) {
      assertPinSyntax(pins);
      if (cursor) throw staleCursor();
      if (origin || indexRevision !== undefined || snapshotId !== undefined) throw retiredView();
      throw unavailable();
    }
    const view = captureView(state);
    const identity = contextIdentity(state);
    if (cursor && cursor.identity !== identity) {
      assertPinSyntax(pins, view.static);
      throw staleCursor();
    }
    assertViewOptions(pins, view);
    if (origin) {
      if (origin !== displayedView() || view.scope !== origin.scope) throw retiredView();
      assertViewOptions(origin, view);
    }
    return { state, origin, view, identity, locale: state.locale, signal };
  }

  function assertRevision(data, context) {
    if (data.indexRevision !== context.state.indexRevision) throw retiredView();
  }

  async function assertContext(context) {
    assertOwner(context);
    const current = await captureContext(context.signal, context.locale);
    assertOwner(context);
    if (current.identity !== context.identity) throw retiredView();
  }

  function link(sessionId, event) {
    return permalink(sessionId, event);
  }

  async function whileOwned(context, operation) {
    assertOwner(context);
    try {
      return await operation();
    } finally {
      assertOwner(context);
    }
  }

  function read(context, path, params) {
    const query = { ...params, ...viewParameters(context.view), locale: context.locale };
    return whileOwned(context, () => api(withQuery(path, query), { signal: context.signal, readView: context.view }));
  }

  // Direct getters use the visible view by default. An explicit current read
  // captures the listener once, independently of the tab's displayed data.
  async function direct(options, path, params) {
    if (options.current !== undefined && typeof options.current !== 'boolean') throw invalid('current must be a boolean');
    // An export has one immutable view. It cannot ask a live listener for
    // a current index while its configuration is still loading.
    if (!displayedView || (options.current && !staticPage)) {
      const context = await captureContext(undefined, options.locale, options, { current: true });
      return read(context, path, params);
    }
    const { indexRevision, snapshotId, locale } = options;
    const pins = { indexRevision, snapshotId };
    const view = displayedView() || await firstView(pins);
    assertViewOptions(pins, view);
    return read({ view, origin: view, locale }, path, params);
  }

  async function getSnapshot() {
    const view = displayedView ? displayedView() || await firstView() : (await captureContext()).view;
    if (displayedView) assertOwner({ origin: view });
    return viewParameters(view);
  }

  function getEvent(options = {}) {
    return direct(options, eventPath(options), { layer: layerValue(options.layer) });
  }

  function getEventDetail(options = {}) {
    const view = options.view;
    if (view !== undefined && !['default', 'folded'].includes(view)) throw invalid('view must be default or folded');
    return direct(options, `${eventPath(options)}/detail`, { layer: layerValue(options.layer), view });
  }

  function getRawRecord(options = {}) {
    if (options.sessionId !== undefined || options.rawId !== undefined) {
      const rawId = encodeURIComponent(requiredText(options.rawId, 'rawId'));
      return direct(options, `${sessionPath(options.sessionId)}/raw/${rawId}`);
    }
    const file = requiredText(options.file, 'file');
    const line = boundedInteger(options.line, 0, 1, Number.MAX_SAFE_INTEGER, 'line');
    return direct(options, '/api/raw', { file, line });
  }

  async function resolveReference(reference, context) {
    const anchor = decodeStaticReference(reference);
    if (!anchor || context.state.staticExport) {
      return read(context, '/api/history/resolve', { ref: reference });
    }
    const rows = readTimeline(context, anchor.sessionId, { layer: anchor.layer });
    const { event, index, total } = await rows.locate(
      (candidate) => link(anchor.sessionId, candidate) === `#ref=${encodeURIComponent(reference)}`,
      () => pageApiError('INVALID_REFERENCE', 'The referenced event is unavailable'),
    );
    const start = Math.max(0, index - 2);
    const end = Math.min(total, index + 3);
    const items = await Promise.all(Array.from({ length: end - start }, (_item, offset) => rows.at(start + offset)));
    await assertContext(context);
    return staticReferenceResolution(reference,
      { sessionId: anchor.sessionId, eventId: event.id, layer: anchor.layer },
      items.map(({ event: item }) => item), start);
  }

  async function resolveRef(options = {}, { signal } = {}) {
    const reference = requiredText(typeof options === 'string' ? options : options.ref, 'ref');
    return resolveReference(reference, await captureContext(signal, undefined, options));
  }

  function listSessions(options = {}) {
    const { current, ...filters } = options;
    return direct(options, '/api/sessions', filters);
  }

  function timeline(context, sessionId, filters, offset) {
    return read(context, `${sessionPath(sessionId)}/timeline`, {
      ...filters, offset, limit: TIMELINE_PAGE_SIZE,
    }).then((data) => {
      assertRevision(data, context);
      if (!Array.isArray(data.events) || data.offset !== offset || !Number.isSafeInteger(data.total)
          || data.events.length !== Math.min(TIMELINE_PAGE_SIZE, Math.max(0, data.total - offset))) {
        throw pageApiError('INVALID_PAGINATION_RESPONSE', 'Timeline page is incomplete', 409);
      }
      return data;
    });
  }

  function rememberSearch(key, snapshot, bytes) {
    searchSnapshots.set(key, { snapshot, bytes });
    cachedSearchBytes += bytes;
    while (cachedSearchBytes > SEARCH_CACHE_BYTES || searchSnapshots.size > SEARCH_CACHE_ENTRIES) {
      const oldest = searchSnapshots.keys().next().value;
      cachedSearchBytes -= searchSnapshots.get(oldest).bytes;
      searchSnapshots.delete(oldest);
    }
  }

  function snapshotPage(snapshot, offset, limit) {
    if (!snapshot) return null;
    if (offset >= snapshot.total) return { total: snapshot.total, results: [] };
    const end = Math.min(snapshot.total, offset + limit);
    return end <= snapshot.matches.length
      ? { total: snapshot.total, results: snapshot.matches.slice(offset, end) }
      : null;
  }

  function sharedSearch(key, run) {
    if (!pendingSearches.has(key)) {
      pendingSearches.set(key, run().finally(() => pendingSearches.delete(key)));
    }
    return pendingSearches.get(key);
  }

  async function scanSearch(context, sessionId, filters, offset, limit, cacheKey) {
    // Retain a compact contiguous prefix. Large searches can still return any
    // requested window and its exact total without retaining all matching DTOs.
    const matches = [];
    const overhead = cacheKey ? cacheKey.length * 2 + 256 : 0;
    let bytes = pendingSearchBytes + overhead <= SEARCH_CACHE_BYTES ? overhead : 0;
    let collecting = bytes > 0;
    pendingSearchBytes += bytes;
    let total = 0;
    const results = [];
    try {
      let candidates = [{ id: sessionId }];
      if (!sessionId) {
        const data = await read(context, '/api/sessions', { ...filters, sort: 'latest-match-desc' });
        assertRevision(data, context);
        candidates = data.sessions;
      }
      for (const session of candidates) {
        let start = 0;
        let page;
        do {
          page = await timeline(context, session.id, filters, start);
          for (const event of page.events) {
            if (!event.hasSearchHit) continue;
            const include = total >= offset && results.length < limit;
            total += 1;
            if (!collecting && !include) continue;
            const hit = {
              sessionId: session.id,
              sessionTitle: page.session?.title ?? session.title ?? '',
              eventId: event.id,
              layer: event.layer,
              kind: event.kind,
              status: event.status,
              timestamp: event.timestamp,
              snippet: event.snippet || '',
              permalink: link(session.id, event),
            };
            if (include) results.push(hit);
            if (collecting) {
              const weight = Object.values(hit).reduce((size, field) => size + (typeof field === 'string' ? field.length * 2 : 0), 128);
              collecting = pendingSearchBytes + weight <= SEARCH_CACHE_BYTES;
              if (collecting) {
                matches.push(hit);
                bytes += weight;
                pendingSearchBytes += weight;
              }
            }
          }
          start += page.events.length;
        } while (start < page.total);
      }
      await assertContext(context);
      assertOwner(context);
      const snapshot = { total, matches };
      if (bytes) rememberSearch(cacheKey, snapshot, bytes);
      return { snapshot, window: { total, results }, offset, limit };
    } finally {
      pendingSearchBytes -= bytes;
    }
  }

  async function searchEvents(options = {}) {
    const { sessionId, ...filters } = normalizeSearchOptions(options);
    const offset = boundedInteger(options.offset, 0, 0, Number.MAX_SAFE_INTEGER, 'offset');
    const limit = boundedInteger(options.limit, 20, 1, 100, 'limit');
    const context = await captureContext(undefined, undefined, options);
    const key = JSON.stringify([context.identity, context.locale, sessionId, filters]);
    const cached = searchSnapshots.get(key);
    let page = snapshotPage(cached?.snapshot, offset, limit);
    if (cached) {
      searchSnapshots.delete(key);
      searchSnapshots.set(key, cached);
      if (page) await assertContext(context);
    } else {
      const search = await sharedSearch(key, () => scanSearch(context, sessionId, filters, offset, limit, key));
      page = snapshotPage(search.snapshot, offset, limit);
      if (!page && search.offset === offset && search.limit === limit) page = search.window;
    }
    if (!page) {
      const windowKey = `${key}\n${offset}:${limit}`;
      const { window } = await sharedSearch(windowKey, () => scanSearch(context, sessionId, filters, offset, limit));
      page = window;
    }
    assertOwner(context);
    return { total: page.total, offset, limit, results: structuredClone(page.results) };
  }

  function readTimeline(context, sessionId, filters) {
    const pages = new Map();
    function pageAt(start) {
      if (!pages.has(start)) pages.set(start, timeline(context, sessionId, filters, start));
      return pages.get(start);
    }
    return {
      async locate(matches, missing = () => pageApiError('UNKNOWN_EVENT', 'Unknown event', 404)) {
        let start = 0;
        let page;
        do {
          page = await pageAt(start);
          const index = page.events.findIndex(matches);
          if (index !== -1) return { event: page.events[index], index: start + index, total: page.total };
          start += page.events.length;
        } while (start < page.total);
        throw missing();
      },
      async at(index) {
        const start = Math.floor(index / TIMELINE_PAGE_SIZE) * TIMELINE_PAGE_SIZE;
        const page = await pageAt(start);
        return { event: page.events[index - start], total: page.total };
      },
    };
  }

  async function readAround(options = {}) {
    options = { ...options };
    const cursor = options.cursor === undefined ? undefined : decodeCursor(options.cursor);
    let sessionId;
    let layer;
    let startingIndex;
    let before;
    let after;
    let previousCount;
    let nextCount;
    let includeDetail;
    let maxBytes;
    if (options.cursor !== undefined) {
      if (['sessionId', 'eventId', 'layer', 'before', 'after', 'includeDetail', 'maxBytes'].some((name) => options[name] !== undefined)) {
        throw invalid('A read cursor must be used by itself');
      }
      if (!cursor || typeof cursor !== 'object') throw pageApiError('INVALID_CURSOR', 'Invalid read cursor');
      ({
        sessionId, layer, index: startingIndex, before, after, previousCount, nextCount, includeDetail, maxBytes,
      } = cursor);
      const invalidCursor = typeof cursor.identity !== 'string' || !cursor.identity
        || typeof sessionId !== 'string' || !sessionId || !LAYERS.includes(layer)
        || typeof cursor.locale !== 'string' || !cursor.locale
        || !Number.isSafeInteger(startingIndex) || startingIndex < 0
        || ![before, after].every((count) => Number.isInteger(count) && count >= 0 && count < 50)
        || ![previousCount, nextCount].every((count) => Number.isInteger(count) && count >= 1 && count <= 50)
        || typeof includeDetail !== 'boolean'
        || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_CONTEXT_BYTES;
      if (invalidCursor) throw pageApiError('INVALID_CURSOR', 'Invalid read cursor');
    } else {
      sessionId = requiredText(options.sessionId, 'sessionId');
      layer = layerValue(options.layer);
      before = boundedInteger(options.before, CONTEXT_COUNT, 0, 50, 'before');
      after = boundedInteger(options.after, CONTEXT_COUNT, 0, 50, 'after');
      previousCount = before || CONTEXT_COUNT;
      nextCount = after || CONTEXT_COUNT;
      includeDetail = options.includeDetail === undefined ? false : options.includeDetail;
      if (typeof includeDetail !== 'boolean') throw invalid('includeDetail must be a boolean');
      maxBytes = boundedInteger(options.maxBytes, CONTEXT_BYTES, 1, MAX_CONTEXT_BYTES, 'maxBytes');
    }

    const context = await captureContext(undefined, undefined, options, { cursor });
    if (cursor) context.locale = cursor.locale;
    const rows = readTimeline(context, sessionId, { layer });
    if (startingIndex === undefined) {
      const eventId = requiredText(options.eventId, 'eventId');
      const location = await rows.locate((event) => event.id === eventId);
      startingIndex = location.index;
    }
    const { event: anchor, total } = await rows.at(startingIndex);
    if (!anchor) throw pageApiError('INVALID_CURSOR', 'Invalid read cursor');

    async function measure(event) {
      const record = includeDetail
        ? { ...event, detail: await read(context, `${eventPath({ sessionId, eventId: event.id })}/detail`, { layer }) }
        : event;
      const bytes = staticBudgetBytes(record, context.state.sourceHome);
      return { bytes, record: { ...record, permalink: link(sessionId, event) } };
    }

    const measuredAnchor = await measure(anchor);
    if (measuredAnchor.bytes > maxBytes) {
      throw pageApiError('READ_BUDGET_EXCEEDED', 'Event exceeds the requested byte budget', 400, {
        sessionId, eventId: anchor.id, layer, requiredBytes: measuredAnchor.bytes,
      });
    }
    let budget = maxBytes - measuredAnchor.bytes;
    const previous = [];
    const next = [];
    let previousIndex = startingIndex - 1;
    let nextIndex = startingIndex + 1;
    let readingPrevious = before > 0 && previousIndex >= 0;
    let readingNext = after > 0 && nextIndex < total;
    while (readingPrevious || readingNext) {
      if (readingPrevious) {
        const measured = await measure((await rows.at(previousIndex)).event);
        if (measured.bytes <= budget) {
          previous.push(measured.record);
          budget -= measured.bytes;
          previousIndex -= 1;
        } else {
          readingPrevious = false;
        }
        readingPrevious &&= previousIndex >= 0 && previous.length < before;
      }
      if (readingNext) {
        const measured = await measure((await rows.at(nextIndex)).event);
        if (measured.bytes <= budget) {
          next.push(measured.record);
          budget -= measured.bytes;
          nextIndex += 1;
        } else {
          readingNext = false;
        }
        readingNext &&= nextIndex < total && next.length < after;
      }
    }
    await assertContext(context);
    assertOwner(context);
    const cursorOptions = {
      identity: context.identity, locale: context.locale, sessionId, layer, previousCount, nextCount, includeDetail, maxBytes,
    };
    return {
      anchor: measuredAnchor.record,
      events: [...previous.reverse(), measuredAnchor.record, ...next],
      hasBefore: previousIndex >= 0,
      hasAfter: nextIndex < total,
      beforeCursor: previousIndex >= 0
        ? encodeCursor({ ...cursorOptions, index: previousIndex, before: previousCount - 1, after: 0 })
        : null,
      afterCursor: nextIndex < total
        ? encodeCursor({ ...cursorOptions, index: nextIndex, before: 0, after: nextCount - 1 })
        : null,
    };
  }

  async function presentWhenReady(context, operation, present) {
    const startup = operation.ready && await operation.ready;
    assertOwner(context);
    if (!operation.current()) throw pageApiError('NAVIGATION_CANCELLED', 'Navigation changed', 409);
    if (startup?.error) throw startup.error;
    return whileOwned(context, present);
  }

  async function openEvent(options = {}, navigation) {
    options = { ...options };
    const modes = [options.eventId !== undefined || options.sessionId !== undefined || options.layer !== undefined,
      options.permalink !== undefined, options.ref !== undefined];
    if (modes.filter(Boolean).length !== 1) throw invalid('Specify an event, a permalink or a reference');
    const q = optionalText(options.q, 'q').trim();
    const operation = beginNavigation();
    const context = await captureContext(operation.signal, undefined, options);
    let target;
    if (options.ref !== undefined) {
      target = (await resolveReference(requiredText(options.ref, 'ref'), context)).target;
    } else if (options.permalink !== undefined) {
      const url = requiredText(options.permalink, 'permalink');
      const fragment = new URLSearchParams(url.includes('#') ? url.slice(url.indexOf('#') + 1) : '');
      const ref = fragment.get('ref') || fragment.get('evidenceRef');
      target = ref ? (await resolveReference(ref, context)).target : {
        sessionId: fragment.get('session'), eventId: fragment.get('event'), layer: fragment.get('layer') || 'main',
      };
    } else {
      target = options;
    }
    const sessionId = requiredText(target?.sessionId, 'sessionId');
    const eventId = requiredText(target?.eventId, 'eventId');
    const layer = layerValue(target.layer);
    const rows = readTimeline(context, sessionId, { layer, q });
    const location = await rows.locate((event) => event.id === eventId);
    await assertContext(context);
    return presentWhenReady(context, operation, () => presentEvent({
      sessionId, eventId, layer, q, ...location, permalink: link(sessionId, location.event),
    }, { ...navigation, operation }));
  }

  async function showSearch(options = {}, navigation) {
    const query = normalizeSearchOptions(options);
    let origin = displayedView?.();
    if (origin) assertViewOptions(options, origin);
    if (query.tool) {
      throw pageApiError('UNSUPPORTED_IN_UI', 'The interface does not support the tool filter', 400, { conditions: ['tool'] });
    }
    const operation = beginNavigation();
    if (displayedView && !origin) {
      const pins = { indexRevision: options.indexRevision, snapshotId: options.snapshotId };
      origin = await firstView(pins);
      assertViewOptions(pins, origin);
    }
    return presentWhenReady({ origin }, operation, () => presentSearch(query, { ...navigation, operation }));
  }

  return Object.freeze({
    version: 1,
    getSnapshot, listSessions, searchEvents, readAround, getEvent, getEventDetail, getRawRecord, resolveRef, openEvent, showSearch,
  });
}

module.exports = { createPageApi, eventPermalink, pageApiError };
