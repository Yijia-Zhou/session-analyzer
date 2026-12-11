'use strict';

const i18n = require('../shared/i18n');
const { paginationInteger, queryPagination } = require('../shared/query-pagination');
const { staticTimeline, staticTimelinePage, staticSessions, staticFileActivity } = require('../shared/static-query');
const { staticReferenceFromEvent, decodeStaticReference, decodeLegacySessionKey } = require('../shared/static-reference');
const { staticReferenceResolution } = require('../shared/static-reference-resolution');
const { readStaticMetadata } = require('../shared/static-metadata');

const CACHE_BYTES = 32 * 1024 * 1024;
const PROJECT_SEARCH_CACHE_BYTES = 4 * 1024 * 1024;
const PROJECT_SEARCH_CACHE_ENTRIES = 24;
const VERSION_PATTERN = /^[a-f0-9]{64}$/;
const SAFE_SEGMENT = /^[a-z0-9_-][a-z0-9_.-]*$/i;
const LAYERS = new Set(['main', 'protocol', 'raw']);
const READ_ONLY_ROUTES = new Set(['/api/projects', '/api/source', '/api/project', '/api/project/status']);

function routeError(status, message, code, extra) {
  return Object.assign(new Error(message), { status, code }, extra);
}

function dataError(message, cause) {
  return routeError(500, message, 'STATIC_EXPORT_INVALID', { cause });
}

function throwDetailFailure(failure) {
  if (failure) throw routeError(failure.statusCode, failure.error, failure.code, { details: structuredClone(failure.details) });
}

function own(object, key) {
  return object != null && Object.hasOwn(object, key) ? object[key] : undefined;
}

function validateStaticConfig(config) {
  if (config?.schemaVersion !== 1 || typeof config.dataVersion !== 'string'
      || !VERSION_PATTERN.test(config.dataVersion)
      || !Array.isArray(config.locales) || config.locales.length === 0
      || new Set(config.locales).size !== config.locales.length
      || config.locales.some((locale) => !i18n.SUPPORTED_LOCALES.includes(locale))
      || !config.locales.includes(config.defaultLocale) || typeof config.capabilities?.raw !== 'boolean'
      || (config.sessionTitles !== undefined && (typeof config.sessionTitles !== 'string'
        || !config.sessionTitles.split('/').every((segment) => SAFE_SEGMENT.test(segment))))) {
    throw dataError('Invalid static export configuration');
  }
  return config;
}

const TITLE_LOCALE = { en: 'en', 'zh-CN': 'zh' };

function safeHomeUrl(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\\]/u.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed, 'https://static-export.invalid/');
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return '';
    return trimmed;
  } catch {
    return '';
  }
}

// Optional publisher chrome. Invalid values are ignored rather than failing
// the transcript viewer.
function siteChrome(config) {
  const chrome = {};
  if (typeof config.siteLabel === 'string' && config.siteLabel.trim()) chrome.siteLabel = config.siteLabel;
  const home = config.home;
  const url = home && safeHomeUrl(home.url);
  if (url && (home.label === undefined || (typeof home.label === 'string' && home.label.trim()))) {
    chrome.home = { url, ...(home.label && { label: home.label }) };
  }
  return chrome;
}

function sessionTitleMap(document) {
  if (document?.schemaVersion !== 1 || !Array.isArray(document.sessions)) throw dataError('Invalid publisher Session titles');
  const byLocale = { en: new Map(), zh: new Map() };
  for (const entry of document.sessions) {
    if (typeof entry?.sessionId !== 'string' || typeof entry.recordedTitle !== 'string'
        || !entry.title || typeof entry.title !== 'object') throw dataError('Invalid publisher Session titles');
    for (const locale of Object.keys(byLocale)) {
      const title = own(entry.title, locale);
      if (title === undefined) continue;
      if (typeof title !== 'string' || !title.trim()) throw dataError('Invalid publisher Session titles');
      byLocale[locale].set(entry.sessionId, { title, recordedTitle: entry.recordedTitle });
    }
  }
  return byLocale;
}

// Publisher titles replace recorded titles in viewer responses for the
// matching locale. The recorded title stays available as `recordedTitle`.
function applySessionTitles(pathname, result, titles) {
  if (!titles.size || !result || typeof result !== 'object') return;
  const retitle = (session) => {
    if (!session || typeof session !== 'object') return;
    const entry = typeof session.id === 'string' && titles.get(session.id);
    if (entry && typeof session.title === 'string') {
      session.recordedTitle = session.title;
      session.title = entry.title;
    }
    for (const [idField, titleField] of [['parentSessionId', 'parentSessionTitle'], ['forkedFromSessionId', 'forkedFromSessionTitle']]) {
      const related = typeof session[idField] === 'string' && titles.get(session[idField]);
      if (related && typeof session[titleField] === 'string' && session[titleField]) session[titleField] = related.title;
    }
  };
  if (Array.isArray(result.sessions)) result.sessions.forEach(retitle);
  retitle(result.session);
  const analysis = /^\/api\/sessions\/([^/]+)\/analysis$/.exec(pathname);
  if (analysis && typeof result.title === 'string') {
    const entry = titles.get(decodePathSegment(analysis[1]));
    if (entry) {
      result.recordedTitle = result.title;
      result.title = entry.title;
    }
  }
}

function portableDataPath(path) {
  if (typeof path !== 'string' || !path.split('/').every((segment) => SAFE_SEGMENT.test(segment))) {
    throw dataError('Invalid static export data path');
  }
  return path;
}

function requestBase(documentUrl) {
  const base = new URL('.', documentUrl);
  if (!['http:', 'https:'].includes(base.protocol)) throw dataError('Static export requires HTTP hosting');
  return base;
}

function createByteCache(byteLimit, entryLimit = Infinity) {
  const cache = new Map();
  let retainedBytes = 0;
  return {
    get(key) {
      const entry = cache.get(key);
      if (!entry) return undefined;
      cache.delete(key);
      cache.set(key, entry);
      return entry.value;
    },
    set(key, value, bytes) {
      if (bytes > byteLimit) return;
      retainedBytes -= cache.get(key)?.bytes || 0;
      cache.delete(key);
      cache.set(key, { value, bytes });
      retainedBytes += bytes;
      while (retainedBytes > byteLimit || cache.size > entryLimit) {
        const oldest = cache.keys().next().value;
        retainedBytes -= cache.get(oldest).bytes;
        cache.delete(oldest);
      }
    },
  };
}

function createJsonLoader({ base, fetchImpl, cacheBytes }) {
  const cache = createByteCache(cacheBytes);
  const pending = new Map();

  function start(path, url) {
    const controller = new AbortController();
    const load = { controller, readers: 0, promise: null };
    load.promise = Promise.resolve().then(async () => {
      const response = await fetchImpl(url, { signal: controller.signal, mode: 'same-origin', redirect: 'error' });
      if (!response.ok) throw dataError(`Unable to load static export data (${response.status})`);
      const text = await response.text();
      const value = JSON.parse(text);
      controller.signal.throwIfAborted();
      // UTF-16 text length approximates memory retained by the parsed entry.
      cache.set(path, value, text.length * 2);
      return value;
    }).catch((error) => {
      if (controller.signal.aborted || error?.code === 'STATIC_EXPORT_INVALID') throw error;
      throw dataError('Unable to read static export data', error);
    }).finally(() => {
      if (pending.get(path) === load) pending.delete(path);
    });
    pending.set(path, load);
    return load;
  }

  return function loadJson(path, signal) {
    signal?.throwIfAborted();
    const url = new URL(portableDataPath(path), base);
    const cached = cache.get(path);
    if (cached !== undefined) return Promise.resolve(cached);
    const load = pending.get(path) || start(path, url);
    load.readers += 1;
    return new Promise((resolve, reject) => {
      const finish = (settle, value) => {
        signal?.removeEventListener('abort', abort);
        load.readers -= 1;
        settle(value);
      };
      const abort = () => {
        finish(reject, signal.reason);
        if (!load.readers && pending.get(path) === load) {
          pending.delete(path);
          load.controller.abort();
        }
      };
      signal?.addEventListener('abort', abort, { once: true });
      // A caller that has already aborted remains detached when a shared read finishes.
      load.promise.then((value) => { if (!signal?.aborted) finish(resolve, value); },
        (error) => { if (!signal?.aborted) finish(reject, error); });
    });
  };
}

function decodePathSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw routeError(400, 'Malformed URL path segment');
  }
}

function requireStaticRevision(value, version) {
  if (value == null || value === version) return;
  // Keep server errors for malformed legacy numeric revisions. A revision in
  // the static format is a valid token even when it belongs to another export.
  if (!VERSION_PATTERN.test(value)) {
    try {
      paginationInteger(value, 'indexRevision', undefined, 1);
    } catch (error) {
      throw routeError(error.statusCode, error.message, error.code);
    }
  }
  throw routeError(409, 'Index revision retired; reload and retry', 'INDEX_REVISION_RETIRED');
}

function checkPagination(searchParams, defaultLimit, maxLimit) {
  try {
    return queryPagination({ offset: searchParams.get('offset'), limit: searchParams.get('limit') }, defaultLimit, maxLimit);
  } catch (error) {
    throw routeError(error.statusCode, error.message, error.code);
  }
}

function chunkForKey(chunks, key) {
  let low = 0;
  let high = chunks?.length || 0;
  while (low < high) {
    const index = Math.floor((low + high) / 2);
    const chunk = chunks[index];
    if (key < chunk.first) high = index;
    else if (key > chunk.last) low = index + 1;
    else return chunk.path;
  }
  return null;
}

function createStaticTransport(rawConfig, { documentUrl, fetchImpl = globalThis.fetch, cacheBytes = CACHE_BYTES } = {}) {
  const config = validateStaticConfig(rawConfig);
  const base = requestBase(documentUrl);
  const dataPrefix = `data/${config.dataVersion}/`;
  const loadJson = createJsonLoader({ base, fetchImpl, cacheBytes });
  const projectSearchCache = createByteCache(PROJECT_SEARCH_CACHE_BYTES, PROJECT_SEARCH_CACHE_ENTRIES);
  const loadData = (path, signal) => loadJson(`${dataPrefix}${portableDataPath(path)}`, signal);
  const data = async (path, signal) => readStaticMetadata(await loadData(path, signal), loadData, signal);
  const catalog = (signal) => data('catalog.json', signal);
  const localeFor = (requested) => {
    const resolved = i18n.resolveLocale(requested);
    return config.locales.includes(resolved) ? resolved : config.defaultLocale;
  };
  const snapshot = (name, locale, signal) => data(`${name}.${locale}.json`, signal);

  async function sessionIndex(sessionId, signal, knownCatalog) {
    const directory = own((knownCatalog || await catalog(signal)).sessions, sessionId);
    return directory === undefined ? null : data(`${portableDataPath(directory)}/index.json`, signal);
  }

  function queryDescriptor(index, locale, layer) {
    return own(own(index.query, locale), layer);
  }

  async function rowsFor(query, signal) {
    return (await Promise.all((query?.chunks || []).map((path) => data(path, signal)))).flat();
  }

  async function timeline(index, query, searchParams, locale, signal) {
    const options = { locale, signal };
    const page = staticTimelinePage(searchParams, options);
    if (!page || !Array.isArray(query?.pageChunks)) {
      return staticTimeline(query || queryDescriptor(index, locale, 'main'), await rowsFor(query, signal), searchParams, options);
    }
    const { offset, limit } = page;
    const chunks = query.pageChunks.filter(({ start, count }) => start < offset + limit && start + count > offset);
    const rows = await rowsFor({ chunks: chunks.map(({ path }) => path) }, signal);
    return staticTimeline(query, rows, searchParams, {
      ...options, rowsOffset: chunks[0]?.start ?? 0, totalRows: query.rowCount,
    });
  }

  async function readChunkRecord(chunks, key, signal) {
    const path = chunkForKey(chunks, key);
    return path ? own(await data(path, signal), key) : undefined;
  }

  function unavailable(locale, raw = false) {
    const message = raw
      ? (locale === 'zh-CN' ? '原始记录未随本站导出' : 'Raw records were not included in this static export')
      : (locale === 'zh-CN' ? '静态版不可用' : 'Not available in the static export');
    return routeError(403, message, 'STATIC_EXPORT_UNAVAILABLE');
  }

  async function resolveReference(ref, locale, signal) {
    if (typeof ref !== 'string' || !ref.trim() || ref.length > 4096) {
      throw routeError(400, 'refs must contain at most 1 nonempty strings (4096 characters each)', 'INVALID_ARGUMENT');
    }
    const anchor = decodeStaticReference(ref);
    if (!anchor) {
      const legacyKey = decodeLegacySessionKey(ref);
      if (ref.startsWith('er2.') && (!legacyKey || !['e', 'f', 'b'].includes(ref.split('.')[5]) || ref.split('.').length > 8)) {
        throw routeError(400, 'Malformed compact reference', 'INVALID_REFERENCE');
      }
      if (ref.startsWith('sf1.')) throw routeError(400, 'Malformed static reference', 'INVALID_REFERENCE');
      if (!legacyKey && !ref.startsWith('er1.')) throw routeError(400, 'Expected er1. reference', 'INVALID_REFERENCE');
      if (ref.startsWith('er1.')) {
        try {
          const bytes = atob(ref.slice(4).replace(/-/g, '+').replace(/_/g, '/'));
          JSON.parse(new TextDecoder().decode(Uint8Array.from(bytes, (character) => character.charCodeAt(0))));
        } catch {
          throw routeError(400, 'Malformed reference', 'INVALID_REFERENCE');
        }
      }
      const sessionId = legacyKey ? own((await catalog(signal)).legacyRefSessions, legacyKey) : undefined;
      throw routeError(400, 'Evidence belongs to another project/source/root', 'REFERENCE_SCOPE_MISMATCH', sessionId
        ? { sessionFallback: { sessionId, layer: ref.split('.')[4] } } : undefined);
    }
    const index = await sessionIndex(anchor.sessionId, signal);
    const rows = index ? await rowsFor(queryDescriptor(index, locale, anchor.layer), signal) : [];
    let timelineIndex = -1;
    for (const [position, row] of rows.entries()) {
      if (staticReferenceFromEvent(anchor.sessionId, row.dto) !== ref) continue;
      if (timelineIndex !== -1) throw routeError(400, 'Event locator collision', 'AMBIGUOUS_REFERENCE');
      timelineIndex = position;
    }
    if (timelineIndex === -1) {
      throw routeError(400, 'Event is not present in the referenced snapshot', 'INVALID_REFERENCE', index
        ? { sessionFallback: { sessionId: anchor.sessionId, layer: anchor.layer } } : undefined);
    }
    const eventId = rows[timelineIndex].dto.id;
    const offset = Math.max(0, timelineIndex - 2);
    return staticReferenceResolution(ref, { sessionId: anchor.sessionId, eventId, layer: anchor.layer },
      rows.slice(offset, timelineIndex + 3).map((row) => row.dto), offset);
  }

  async function legacyRaw(searchParams, locale, signal) {
    if (!config.capabilities.raw) throw unavailable(locale, true);
    const file = searchParams.get('file') || '';
    const lineText = searchParams.get('line') || '';
    const line = /^[1-9]\d*$/.test(lineText) ? Number(lineText) : NaN;
    if (!file || !Number.isSafeInteger(line)) throw routeError(400, 'file and line are required');
    const state = await snapshot('state', locale, signal);
    if (state.capabilities?.legacyRawLookup?.status === 'unavailable') {
      throw routeError(409, 'Legacy file/line lookup is unavailable for this index', 'LEGACY_RAW_LOOKUP_UNAVAILABLE',
        { indexRevision: config.dataVersion, reason: 'capacity_exceeded', retryable: false });
    }
    const sessionIds = own((await catalog(signal)).legacyRawFiles, file) || [];
    for (const sessionId of sessionIds) {
      const index = await sessionIndex(sessionId, signal);
      const rawId = own(own(index?.legacyRaw, file), String(line));
      if (!rawId) continue;
      const raw = await readChunkRecord(index.raw, rawId, signal);
      if (raw) return { file: raw.file, line: raw.line, raw: raw.raw, parsed: raw.parsed };
    }
    throw routeError(404, 'Raw line not found');
  }

  async function sessionRoute(pathname, searchParams, locale, layer, signal) {
    const match = /^\/api\/sessions\/([^/]+)\/(timeline|file-activity|analysis|raw\/[^/]+|events\/[^/]+(?:\/detail|\/turn-lineage|\/image-previews\/[^/]+)?)$/.exec(pathname);
    if (!match) throw routeError(404, 'Not found');
    const [, sessionSegment, route] = match;
    if (route.startsWith('raw/') && !config.capabilities.raw) throw unavailable(locale, true);
    const sessionId = decodePathSegment(sessionSegment);
    let file;
    let relation;
    if (route === 'file-activity') {
      file = searchParams.get('file') || '';
      if (!file || file.length > 8192) throw routeError(400, 'Invalid file path');
      checkPagination(searchParams, 50, 100);
    }
    if (route === 'timeline') checkPagination(searchParams);
    if (route.endsWith('/turn-lineage')) {
      relation = searchParams.get('relation');
      if (!['parent', 'root'].includes(relation) || !searchParams.has('indexRevision')) {
        throw routeError(400, 'Invalid turn relationship request');
      }
    }
    if (route === 'timeline' || route === 'file-activity' || relation) {
      requireStaticRevision(searchParams.get('indexRevision'), config.dataVersion);
    }
    const index = await sessionIndex(sessionId, signal);
    if (route === 'analysis' && index) return data(index.analysis, signal);
    if (route === 'timeline' && index) {
      const query = queryDescriptor(index, locale, layer);
      const result = await timeline(index, query, searchParams, locale, signal);
      return { ...result, indexRevision: config.dataVersion };
    }
    if (route === 'file-activity' && index) {
      const state = await snapshot('state', locale, signal);
      const rows = await rowsFor(queryDescriptor(index, locale, 'main'), signal);
      const result = await staticFileActivity(state.repoRoot, file, rows, searchParams, { signal });
      return { ...result, indexRevision: config.dataVersion };
    }
    if (route.startsWith('raw/')) {
      const raw = await readChunkRecord(index?.raw, decodePathSegment(route.slice(4)), signal);
      if (raw) return raw;
      throw routeError(404, 'Raw record not found');
    }
    if (route.startsWith('events/')) {
      const [, eventSegment, mode, imageSegment] = route.split('/');
      if (mode === 'image-previews' && !index) throw routeError(404, 'Unknown session');
      if (!index && mode === 'detail') throw routeError(404, 'Unknown event');
      const eventId = decodePathSegment(eventSegment);
      if (relation) {
        const state = await snapshot('state', locale, signal);
        const target = searchParams.get('source') === state.sourceKind && searchParams.get('repoRoot') === state.repoRoot
          ? own(index?.lineage, eventId)?.[relation] : undefined;
        if (!target) throw routeError(404, 'Turn relationship target unavailable');
        const failures = (await catalog(signal)).detailFailures;
        const failureFor = (id, event) => own(own(own(failures, id), locale), event);
        throwDetailFailure(failureFor(sessionId, eventId) || failureFor(target.sessionId, target.eventId));
        return target;
      }
      if (mode === 'detail') {
        const record = await readChunkRecord(own(index.details, locale), JSON.stringify([layer, eventId]), signal);
        const view = searchParams.get('view') === 'folded' ? 'folded' : 'default';
        throwDetailFailure(record?.[`${view}Error`]);
        const detail = record?.[view];
        if (detail) return detail;
      } else if (mode === 'image-previews') {
        const previewId = decodePathSegment(imageSegment);
        const image = own(own(index.images, eventId), previewId);
        if (image?.error) throw routeError(image.statusCode, image.error, image.code);
        if (image) return { src: `./${dataPrefix}${portableDataPath(image.path)}`, mimeType: image.mimeType };
        // The image handler looks at all Logical Event layers, then resolves the descriptor.
        const query = await Promise.all(['main', 'protocol'].map((entry) => rowsFor(queryDescriptor(index, locale, entry), signal)));
        if (query.some((rows) => rows.some((row) => row.dto.id === eventId))) throw routeError(404, 'Unknown image preview');
      } else {
        const row = (await rowsFor(index && queryDescriptor(index, locale, layer), signal)).find(({ dto }) => dto.id === eventId);
        if (row) return row.dto;
      }
      throw routeError(404, 'Unknown event');
    }
    throw routeError(404, 'Unknown session');
  }

  async function request(path, { method = 'GET', signal, onProjectSearchProgress } = {}) {
    signal?.throwIfAborted();
    const url = new URL(path, base);
    const { pathname, searchParams } = url;
    const locale = localeFor(searchParams.get('locale'));
    const layer = searchParams.get('layer') || 'main';
    if (url.origin !== base.origin || String(method).toUpperCase() !== 'GET'
        || READ_ONLY_ROUTES.has(pathname) || pathname.startsWith('/api/pi/')) throw unavailable(locale);
    switch (pathname) {
      case '/api/state':
        return { ...await snapshot('state', locale, signal), indexRevision: config.dataVersion,
          historyViewer: { fixedScope: true },
          staticExport: { ...config.capabilities, title: config.title, dataVersion: config.dataVersion, ...siteChrome(config) } };
      case '/api/sessions': {
        checkPagination(searchParams);
        const cacheParams = new URLSearchParams(searchParams);
        cacheParams.set('locale', locale);
        cacheParams.delete('offset');
        cacheParams.delete('limit');
        cacheParams.sort();
        const key = cacheParams.toString();
        const cached = projectSearchCache.get(key);
        if (cached) return cached;
        const [defaultResponse, catalogData] = await Promise.all([snapshot('sessions', locale, signal), catalog(signal)]);
        const result = await staticSessions(defaultResponse, searchParams, {
          locale, signal, textMode: config.projectSearchTextMode, onProgress: onProjectSearchProgress,
          logicalEventCounts: catalogData.logicalEventCounts,
          async *loadShards(sessionId, requestedLayer, scanSignal) {
            const index = await sessionIndex(sessionId, scanSignal, catalogData);
            const query = index && queryDescriptor(index, locale, requestedLayer);
            for (const path of query?.chunks || []) yield await data(path, scanSignal);
          },
        });
        signal?.throwIfAborted();
        const response = { ...result, indexRevision: config.dataVersion };
        projectSearchCache.set(key, response, (key.length + JSON.stringify(response).length) * 2);
        return response;
      }
      case '/api/file-suggestions': {
        const sessionId = searchParams.get('sessionId') || '';
        if (!sessionId && !LAYERS.has(layer)) throw routeError(500, 'Internal server error');
        const index = sessionId ? await sessionIndex(sessionId, signal) : null;
        if (sessionId && !index) throw routeError(404, 'Unknown session');
        const suggestions = sessionId ? index.fileSuggestions : await data('project-files.json', signal);
        return { files: own(suggestions, layer) || [], indexRevision: config.dataVersion };
      }
      case '/api/history/resolve':
        return resolveReference(searchParams.get('ref'), locale, signal);
      case '/api/raw':
        return legacyRaw(searchParams, locale, signal);
      default:
        return sessionRoute(pathname, searchParams, locale, layer, signal);
    }
  }

  let sessionTitles = null;
  async function titlesFor(path, signal) {
    if (!config.sessionTitles) return null;
    const url = new URL(path, base);
    // Publisher titles are optional presentation data: a load failure keeps
    // the recorded titles instead of failing transcript requests.
    sessionTitles ||= loadData(config.sessionTitles).then(sessionTitleMap).catch((error) => {
      globalThis.console?.warn?.('Publisher Session titles unavailable', error);
      return null;
    });
    const byLocale = await sessionTitles;
    signal?.throwIfAborted();
    return byLocale && { pathname: url.pathname, titles: byLocale[TITLE_LOCALE[localeFor(url.searchParams.get('locale'))]] };
  }

  return {
    config,
    async request(path, options) {
      const [result, titles] = await Promise.all([request(path, options), titlesFor(path, options?.signal)]);
      options?.signal?.throwIfAborted();
      const copy = structuredClone(result);
      if (titles?.titles) applySessionTitles(titles.pathname, copy, titles.titles);
      return copy;
    },
  };
}

async function loadStaticTransport(documentUrl, { fetchImpl = globalThis.fetch } = {}) {
  const base = requestBase(documentUrl);
  const response = await fetchImpl(new URL('static-config.json', base), { mode: 'same-origin', redirect: 'error' });
  if (response.status === 404) return null;
  if (!response.ok) throw dataError(`Unable to load static export configuration (${response.status})`);
  let config;
  try {
    config = await response.json();
  } catch (error) {
    throw dataError('Invalid static export configuration', error);
  }
  return createStaticTransport(config, { documentUrl, fetchImpl });
}

module.exports = { createStaticTransport, loadStaticTransport };
