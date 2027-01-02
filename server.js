#!/usr/bin/env node
'use strict';

const http = require('node:http');
const { createHash, randomUUID } = require('node:crypto');
const { createSourceDiagnostics } = require('./src/source-diagnostics');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { parseArgs, formatHelp, loadPathConfig } = require('./src/cli');
const url = require('node:url');
const { isDeepStrictEqual } = require('node:util');
const {
  SOURCE_KIND,
  buildEventDetailForSession,
  turnLineageForIndex,
  verifyTurnLineageSnapshotForSession,
  legacyRawLookupCapabilityForIndex,
  legacyRawLookupDiagnosticForIndex,
  materializeSessionForIndex,
  normalizeSourceKind,
  queryForIndex,
  readImagePreviewForSession,
  readIndexedRawRecord,
  readLegacyRawLineForSession,
  resolveLegacyRawOwnerForIndex,
  requireExplicitSourceKind,
  requireSourceAdapter,
  supportedSourceOptions,
  supportedSourceKinds,
  validateIndexOwnership,
  validateIndexOwnershipForCommit,
} = require('./src/source-adapters');
const {
  assertIndexRevisionCurrent,
  clearIndexRevision,
  initializeIndexRevisionState,
  installIndexRevision,
  materializeSessionWithLease,
  withIndexRevisionLease,
} = require('./src/index-revision-lease');
const { reconcileIndexRefresh, summarizeSourceAccess, unavailableSessionsPage, unavailableSessionsSummary } = require('./src/index-refresh');
const { SESSION_LIFECYCLE } = require('./src/source-adapter-contract');
const { scheduleBoundedSessionPrewarm } = require('./src/session-prewarm');
const { isPathInsideOrSame, normalizeFsPath } = require('./src/shared/fs-path');
const { interpretProjectPath, projectPathContains, PROJECT_PATH_VERSION } = require('./src/shared/project-path');
const { createProjectPathContext, normalizeProjectPathRules, projectSelection, nativeScopePath } = require('./src/project-path-context');
const { foldingProfiles } = require('./src/folding');
const i18n = require('./src/shared/i18n');
const { createIndexDiagnostics } = require('./src/runtime-diagnostics');
const { createLargeTranscriptHistoryWarning } = require('./src/runtime-capacity');
const { queryPagination, requireQueryRevision } = require('./src/shared/query-pagination');
const { readEventDetailForDelivery } = require('./src/shared/logical-detail-contract');
const { withQueryStoreBuildScope } = require('./src/project-query-disk');
const { withIndexResourceBuildScope } = require('./src/index-resources');
const { readPiNavigation, createPiEntryReference, resolvePiEntryReference } = require('./src/pi-navigation');
const { SNAPSHOT_CLEANUP_FAILED: QODER_TITLE_SNAPSHOT_CLEANUP_FAILED } = require('./src/qoder-desktop-titles');
const { SNAPSHOT_CLEANUP_FAILED: ANTIGRAVITY_METADATA_SNAPSHOT_CLEANUP_FAILED } = require('./src/antigravity-metadata');
const { publicSourceError } = require('./src/source-access');
const { publicHistoryError } = require('./src/history-server');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

const PUBLIC_RUNTIME_ERROR_CODES = new Set(['MATERIALIZATION_BUSY', 'MATERIALIZATION_CONTRACT_VIOLATION']);

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendError(res, status, message, details, code, reason) {
  sendJson(res, status, { error: message, details, code, reason });
}

// Promise rejection reasons may be any value, including null or undefined.
function normalizeCaughtError(error) {
  if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
    return error;
  }
  const normalized = new Error('Unhandled rejection');
  normalized.cause = error;
  return normalized;
}

function sendImage(res, image) {
  res.writeHead(200, {
    'content-type': image.mimeType,
    'content-length': String(image.bytes.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(image.bytes);
}

function requestAbortContext(req, res) {
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) controller.abort();
  };
  const onResponseClose = () => {
    if (!res.writableEnded) abort();
  };
  const cleanup = () => {
    req.removeListener('aborted', abort);
    res.removeListener('close', onResponseClose);
    res.removeListener('finish', cleanup);
  };
  req.once('aborted', abort);
  res.once('close', onResponseClose);
  res.once('finish', cleanup);
  return { signal: controller.signal, cleanup };
}

function parseQuery(reqUrl) {
  const parsed = new url.URL(reqUrl, 'http://localhost');
  return { pathname: parsed.pathname, searchParams: parsed.searchParams };
}

function decodePathSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    const error = new Error('Malformed URL path segment');
    error.statusCode = 400;
    throw error;
  }
}

async function readJsonBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const error = new Error('Request body too large');
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (error) {
    error.statusCode = 400;
    error.message = 'Invalid JSON request body';
    throw error;
  }
}

function liveFoldScope(index, projectPathPolicyId) {
  // The verified policy binds source kind, native home and path rules. Use
  // the installed root too, since pi can read a separate session directory.
  const root = index.sourceRoot;
  if (!Object.hasOwn(index, 'projectPathContext') || typeof root !== 'string'
      || !path.isAbsolute(root) || root.includes('\0')) return undefined;
  const project = projectSelection(index.repoRoot);
  if (index.projectPath?.key !== project.key) return undefined;
  return createHash('sha256').update(JSON.stringify([
    'live-folds:v1', projectPathPolicyId, nativeScopePath(root), project.key,
  ])).digest('hex');
}

function statePayload(state, locale = i18n.DEFAULT_LOCALE) {
  const resolvedLocale = i18n.resolveLocale(locale);
  const query = queryForIndex(state.index);
  const source = sourceConfigurationPayload(state);
  const localizeEventKindOptions = (items, labelForValue) => items
    .map((item) => ({ ...item, label: labelForValue(item.value, resolvedLocale) }))
    .sort((left, right) => i18n.compareEventKindOptions(left, right, resolvedLocale));
  const refreshJob = state.activeProjectJob;
  const refreshFailure = refreshJob?.dataMayBeStale
    && refreshJob.retainedIndexRevision === state.indexRevision
    && sameProjectJobScope(state, refreshJob)
    ? { jobId: refreshJob.id, status: refreshJob.status, error: refreshJob.error,
      errorCode: refreshJob.errorCode || '', retainedIndexRevision: state.indexRevision,
      ...(refreshJob.sqliteLosses?.size ? { sqliteLossCount: refreshJob.sqliteLosses.size } : {}),
      ...(refreshJob.historyMayBeIncomplete ? { historyMayBeIncomplete: true } : {}),
      ...sourceScanPayload(refreshJob),
      dataMayBeStale: true }
    : null;
  return {
    ...source,
    ...(state.adapter?.sourceRootForHome ? { sourceRoot: state.index.sourceRoot } : {}),
    locale: resolvedLocale,
    supportedLocales: i18n.SUPPORTED_LOCALES,
    repoRoot: state.index.repoRoot,
    projectPath: state.index.projectPath || projectSelection(state.index.repoRoot, state.localInputBase),
    generatedAt: state.index.generatedAt,
    indexRevision: state.indexRevision,
    snapshotId: state.revisionLease.snapshotId,
    foldScope: liveFoldScope(state.index, source.projectPathPolicyId),
    buildMs: state.buildMs,
    totals: state.index.totals,
    capabilities: { legacyRawLookup: legacyRawLookupCapabilityForIndex(state.index) },
    indexDiagnostics: { legacyRawLookup: legacyRawLookupDiagnosticForIndex(state.index) },
    sourceDiagnostics: state.index.sourceDiagnostics || createSourceDiagnostics().summary,
    ...sourceScanPayload(state.revisionLease.scan),
    eventKinds: state.index.eventKinds
      ? {
        main: localizeEventKindOptions(state.index.eventKinds.main, i18n.eventKindLabel),
        protocol: localizeEventKindOptions(state.index.eventKinds.protocol, i18n.eventKindLabel),
        raw: localizeEventKindOptions(state.index.eventKinds.raw, i18n.rawRecordLabel),
      }
      : state.index.eventKinds,
    ...query.indexPresentation(state.index, { locale: resolvedLocale }),
    foldingProfiles: foldingProfiles.map((profile) => i18n.localizeProfile(profile, resolvedLocale)),
    projectSelected: true,
    ...(refreshFailure ? { refreshFailure } : {}),
    ...(state.historyViewer ? { historyViewer: { fixedScope: true } } : {}),
  };
}

// State and job results describe the same scan in the same way.
function sourceScanPayload(scan) {
  const unavailableSessions = unavailableSessionsSummary(scan?.unavailableSessions);
  return {
    ...(scan?.sourceAccess ? { sourceAccess: scan.sourceAccess } : {}),
    ...(unavailableSessions ? { unavailableSessions } : {}),
  };
}

function sameProjectJobScope(state, job) {
  const context = activeProjectPathContext(state);
  return Boolean(state.index && state.revisionLease && !state.revisionLease.retirementController.signal.aborted
    && job.activeSourceRevision === state.activeSourceRevision
    && job.sourceKind === state.sourceKind
    && normalizeFsPath(job.sourceHome) === normalizeFsPath(activeSourceHome(state))
    && job.projectPathPolicyId === context.digest
    && indexProjectContextMatches(state.index, context)
    && job.projectPath.key === projectSelection(state.index.repoRoot, state.localInputBase).key);
}

function activeProjectPathContext(state, sourceConfigs = sourceConfigsFromState(state), sourceKind = state.sourceKind) {
  return createProjectPathContext({ sourceKind, sourceHome: activeSourceHome(state, sourceKind, sourceConfigs), sourceConfigs });
}

function indexProjectContextMatches(index, context) {
  if (!index) return false;
  const captured = Object.getOwnPropertyDescriptor(index, 'projectPathContext');
  return captured ? Object.hasOwn(captured, 'value') && captured.value === context.serialized : context.rules.length === 0;
}

function activeProjectJob(state) {
  const job = state.activeProjectJob;
  return job && ['queued', 'running'].includes(job.status) ? job : null;
}

function activeFailedProjectJob(state) {
  const job = state.activeProjectJob;
  return job?.status === 'failed' && job.activeSourceRevision === state.activeSourceRevision
    && job.sourceKind === state.sourceKind
    && normalizeFsPath(job.sourceHome) === normalizeFsPath(activeSourceHome(state)) ? job : null;
}

function retainedSqliteJob(state) {
  const job = activeFailedProjectJob(state);
  return job?.sqliteLosses?.size && job.retainedIndexRevision === state.indexRevision
    && sameProjectJobScope(state, job) ? job : null;
}

// Describe what the last blocked refresh actually found for this Session.
// Never expose the job's private ID sets, or guess from a project-wide error.
function staleSessionReason(state, sessionId) {
  const job = sessionId && retainedSqliteJob(state);
  if (!job) return;
  switch (job.sqliteLosses.get(sessionId)?.kind) {
    case 'missing': return 'sqlite_missing';
    case 'missing_import': return 'sqlite_missing_import';
    case 'sqlite':
    case 'jsonl': return 'sqlite_shorter';
    default: return job.sqliteCandidates?.has(sessionId) ? 'sqlite_pending' : undefined;
  }
}

function requireIndex(state, res, searchParams, options) {
  if (state.index) return state.index;
  // A pinned request can arrive between clearing a source and installing its successor.
  if (searchParams) requireQueryRevision(searchParams, null, options);
  sendError(res, 409, 'Project not selected', {
    ...sourceConfigurationPayload(state),
    projectSelected: false,
  });
  return null;
}

function materializeLeasedSession(capture, indexedSession, materializeSession) {
  return materializeSessionWithLease(
    capture.lease,
    indexedSession,
    capture.signal,
    ({ index, indexRevision, signal }) => materializeSession(index, indexedSession, {
      indexRevision,
      signal,
    }),
  );
}

function scheduleRevisionPrewarm(state, lease) {
  if (!state.sessionPrewarmPolicy
      || state.adapter.sessionLifecycle !== SESSION_LIFECYCLE.INDEXED_MATERIALIZED) return null;
  try {
    return scheduleBoundedSessionPrewarm(
      lease,
      (indexedSession, { index, indexRevision, signal }) => state.materializeSession(
        index,
        indexedSession,
        { indexRevision, signal },
      ),
      state.sessionPrewarmPolicy,
    );
  } catch (error) {
    try {
      state.warn(`Session prewarm scheduling skipped (${String(error?.code || error?.name || 'ERROR')}).`);
    } catch {
      // Background diagnostics must never change a committed project revision.
    }
    return null;
  }
}

const COMMITTED_COUNTS = Object.freeze(['candidateFileCount', 'indexedFileCount', 'skippedFileCount', 'unknownFileCount',
  'candidateBytes', 'indexedBytes', 'sessionCount', 'eventCount', 'rawEventCount']);

// Adapters finish before the index is validated and committed, and either step
// can still reject it. Only a committed job reports the `complete` phase.
function runningJobProgress(progress, reported) {
  const next = { ...progress, ...reported };
  return next.phase === 'complete' ? { ...next, phase: 'validating' } : next;
}

function committedJobProgress(progress, totals = {}) {
  const filesTotal = progress.filesTotal || totals.fileCount || 0;
  const counts = Object.fromEntries(COMMITTED_COUNTS.filter((key) => Number.isFinite(totals[key]))
    .map((key) => [key, totals[key]]));
  return { ...progress, ...counts, filesTotal, filesScanned: filesTotal, phase: 'complete' };
}

// Discovery reads just enough to list projects. What indexing admits can differ.
function discoveredProject(project, units) {
  return { ...project, sessionCountUnit: units.session,
    sessionCountKind: Number.isFinite(project.sessionCount) ? 'estimate' : 'unknown' };
}

function projectJobPayload(job) {
  if (!job) return null;
  return {
    id: job.id,
    sourceKind: job.sourceKind,
    repoRoot: job.repoRoot,
    projectPath: job.projectPath,
    projectPathPolicyId: job.projectPathPolicyId,
    projectPathVersion: PROJECT_PATH_VERSION,
    locale: job.locale || i18n.DEFAULT_LOCALE,
    status: job.status,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    buildMs: job.buildMs,
    error: job.error,
    errorCode: job.errorCode || '',
    ...(['failed', 'cancelled'].includes(job.status) ? {
      ...(job.sqliteLosses?.size ? { sqliteLossCount: job.sqliteLosses.size } : {}),
      ...(job.historyMayBeIncomplete ? { historyMayBeIncomplete: true } : {}),
      retainedIndexRevision: job.retainedIndexRevision || 0,
      dataMayBeStale: job.dataMayBeStale === true,
    } : {}),
    ...sourceScanPayload(job),
    progress: job.progress,
  };
}

function projectCachePayload(projects) {
  return (projects || []).map((project) => ({ ...project }));
}

function unverifiedProjectActivity(project) {
  return { ...project, statsPending: true, sessionCount: null, updatedAt: '' };
}

function configuredProjectsForDiscovery(state) {
  const known = state.projectConfigSnapshot?.projects || [];
  const read = state.projectConfigRead;
  if (read.verified) return known;

  // A partial read can surface valid sibling declarations without proving removals.
  const partial = state.projectConfigPartial?.discoveryId > (state.projectConfigSnapshot?.discoveryId || 0)
    ? state.projectConfigPartial.projects : [];
  const projects = new Map();
  for (const project of [...known, ...partial]) {
    projects.set(project.projectPath?.key || project.repoRoot, {
      ...unverifiedProjectActivity(project), configurationUnverified: true,
    });
  }
  return [...projects.values()];
}

function mergeProjectLists(configProjects = [], scannedProjects = [], options = {}) {
  const map = new Map();
  const order = [];
  const put = (project, override = true) => {
    const descriptor = project.projectPath || interpretProjectPath(project.repoRoot);
    const key = descriptor.status === 'valid' ? descriptor.key : '';
    if (!key) return;
    if (!map.has(key)) order.push(key);
    if (!override && map.has(key)) return;
    map.set(key, { ...project, projectPath: descriptor });
  };

  const putScanned = (project) => {
    put({
      ...project,
      statsPending: false,
      source: project.source || 'transcripts',
    });
  };

  if (options.full) {
    for (const project of scannedProjects) putScanned(project);
    for (const project of configProjects) put(project, false);
  } else {
    if (!options.transcriptsFirst) for (const project of configProjects) put(project);
    for (const project of scannedProjects) {
      if (project.source !== 'config') putScanned(project);
    }
    if (options.transcriptsFirst) for (const project of configProjects) put(project, false);
    for (const project of scannedProjects) {
      if (project.source !== 'config') continue;
      const configured = map.get(project.projectPath.key);
      if (configured && !configured.configurationUnverified && configured.projectPath.raw === project.projectPath.raw
          && !(options.unverifiedExtendedDriveStats && isExtendedDriveConfig(configured))) {
        put({ ...configured, statsPending: project.statsPending,
          sessionCount: project.sessionCount, updatedAt: project.updatedAt });
      }
    }
  }

  if (options.full) {
    for (const key of order) {
      const project = map.get(key);
      if (project.statsPending && !project.configurationUnverified
          && !(options.unverifiedExtendedDriveStats && isExtendedDriveConfig(project))) {
        // An unread transcript could belong to this project.
        map.set(key, options.incompleteScan ? unverifiedProjectActivity(project) : {
          ...project,
          sessionCount: 0,
          updatedAt: '',
          statsPending: false,
        });
      }
    }
  }

  return order.map((key) => map.get(key));
}

function isExtendedDriveConfig(project) {
  return project.source === 'config' && project.exists && project.projectPath?.namespace === 'windows-extended'
    && /^\\\\\?\\[A-Za-z]:\\$/.test(project.projectPath.root);
}

async function hideDuplicateCodexDriveProjects(projects, { sourceKind, signal }, scanCoverageComplete) {
  if (process.platform !== 'win32' || sourceKind !== SOURCE_KIND.CODEX || !scanCoverageComplete) return { projects };

  const recorded = projects.filter((project) => project.source === 'transcripts' && project.sessionCount > 0);
  const recordedByKey = new Map(recorded.map((project) => [project.projectPath.key, project]));
  const recordedExtendedPaths = recorded.filter((project) => project.projectPath.namespace === 'windows-extended')
    .map((project) => project.projectPath);
  const hidden = new Set();
  for (const project of projects) {
    if (!isExtendedDriveConfig(project) || project.statsPending) continue;
    const descriptor = project.projectPath;
    const ordinary = recordedByKey.get(interpretProjectPath(project.repoRoot.slice(4)).key);
    // Discovery groups exact cwd values, but selecting the root also indexes descendants.
    if (!ordinary?.exists || recordedExtendedPaths.some((cwd) => projectPathContains(cwd, descriptor))) continue;

    signal.throwIfAborted();
    const [extendedStat, ordinaryStat] = await Promise.all([
      fsp.stat(descriptor.raw, { bigint: true }),
      fsp.stat(ordinary.repoRoot, { bigint: true }),
    ]).catch(() => []);
    signal.throwIfAborted();
    if (extendedStat?.isDirectory() && ordinaryStat?.isDirectory()
        && extendedStat.dev !== 0n && extendedStat.ino !== 0n
        && extendedStat.dev === ordinaryStat.dev && extendedStat.ino === ordinaryStat.ino) {
      hidden.add(project);
    }
  }
  return hidden.size ? { projects: projects.filter((project) => !hidden.has(project)), hiddenProjects: [...hidden] } : { projects };
}

function sourceConfigHome(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config) || !Object.hasOwn(config, 'home')) return '';
  return typeof config.home === 'string' && config.home.trim() ? config.home : '';
}

function invalidSourceConfigError(kind) {
  const error = new Error(`${kind}.home must be an explicitly provided non-empty string.`);
  error.code = 'INVALID_SOURCE_CONFIG';
  return error;
}

function requireSourceConfigMap(sourceConfigs, owner = 'sourceConfigs') {
  if (!sourceConfigs || typeof sourceConfigs !== 'object' || Array.isArray(sourceConfigs)) {
    const error = new Error(`${owner} must be an object keyed by supported transcript source.`);
    error.code = 'INVALID_SOURCE_CONFIG';
    throw error;
  }
  const supportedKinds = new Set(supportedSourceKinds());
  for (const kind of Object.keys(sourceConfigs)) {
    if (!supportedKinds.has(kind)) {
      const error = new Error(`Unsupported source configuration: ${kind}.`);
      error.code = 'UNSUPPORTED_SOURCE_CONFIG';
      throw error;
    }
  }
  return sourceConfigs;
}

function sourceConfigEntryHome(sourceConfigs, kind) {
  if (!Object.hasOwn(sourceConfigs, kind)) return null;
  const home = sourceConfigHome(sourceConfigs[kind]);
  if (!home) throw invalidSourceConfigError(kind);
  return home;
}

function cloneSourceConfigs(sourceConfigs = {}) {
  const configuredSourceConfigs = requireSourceConfigMap(sourceConfigs);
  const result = {};
  for (const kind of supportedSourceKinds()) {
    const adapter = requireSourceAdapter(kind);
    const configured = sourceConfigEntryHome(configuredSourceConfigs, kind);
    const home = configured ?? adapter.defaultHome();
    result[kind] = normalizedSourceConfig(configuredSourceConfigs[kind], home, undefined, kind);
  }
  return result;
}

function normalizedSourceConfig(config, home, previous, kind) {
  const resolvedHome = path.resolve(home);
  const sameHome = previous && nativeScopePath(previous.home) === nativeScopePath(resolvedHome);
  const configuredHome = sameHome ? previous.home : resolvedHome;
  if (config && Object.keys(config).some((key) => !['home', 'projectPathRules', ...(kind === 'qoder' ? ['desktopDb'] : [])].includes(key))) {
    throw invalidSourceConfigError('Source configuration');
  }
  const rules = config && Object.hasOwn(config, 'projectPathRules') ? config.projectPathRules
    : (sameHome ? previous.projectPathRules : undefined);
  const desktopDb = kind === 'qoder' ? (config && Object.hasOwn(config, 'desktopDb')
    ? config.desktopDb : sameHome ? previous.desktopDb : undefined) : undefined;
  if (desktopDb !== undefined && (typeof desktopDb !== 'string' || desktopDb.includes('\0') || (desktopDb && !desktopDb.trim()))) {
    throw Object.assign(new Error('qoder.desktopDb must be a database path or an empty string to disable titles.'), { code: 'INVALID_SOURCE_CONFIG' });
  }
  return { home: configuredHome, ...(desktopDb !== undefined ? { desktopDb: desktopDb ? path.resolve(desktopDb) : '' } : {}), ...(rules !== undefined
    ? { projectPathRules: normalizeProjectPathRules(rules, configuredHome) } : {}) };
}

function sourceConfigsFromState(state) {
  if (Object.hasOwn(state, 'sourceConfigs')) {
    return cloneSourceConfigs(state.sourceConfigs);
  }
  const result = {};
  for (const kind of supportedSourceKinds()) {
    const adapter = requireSourceAdapter(kind);
    const legacyHome = state[adapter.homeOption];
    const fallback = kind === state.sourceKind ? state.sourceHome : adapter.defaultHome();
    result[kind] = { home: path.resolve(legacyHome || fallback) };
  }
  return result;
}

function activeSourceHome(state, sourceKind = state.sourceKind, sourceConfigs = sourceConfigsFromState(state)) {
  const home = sourceConfigHome(sourceConfigs[sourceKind]);
  if (!home) throw new Error(`Missing configured home for transcript source: ${sourceKind}`);
  return path.resolve(home);
}

function createInitialSourceConfigs(initialIndex, options, sourceKind) {
  const provided = Object.hasOwn(options, 'sourceConfigs')
    ? options.sourceConfigs
    : (initialIndex && Object.hasOwn(initialIndex, 'sourceConfigs') ? initialIndex.sourceConfigs : undefined);
  const canonicalSourceConfigs = provided === undefined ? null : requireSourceConfigMap(provided);
  const result = {};
  for (const kind of supportedSourceKinds()) {
    const adapter = requireSourceAdapter(kind);
    const configured = canonicalSourceConfigs
      ? sourceConfigEntryHome(canonicalSourceConfigs, kind)
      : null;
    let home = configured;
    if (home === null) {
      const legacy = initialIndex?.[adapter.homeOption]
        || initialIndex?.[`${kind}HomePath`]
        || options[adapter.homeOption];
      home = legacy || adapter.defaultHome();
      if (kind === sourceKind) {
        home = initialIndex?.sourceHome || options.sourceHome || home;
      }
    }
    const config = { ...canonicalSourceConfigs?.[kind] };
    if (kind === 'qoder' && !Object.hasOwn(config, 'desktopDb') && options.qoderDesktopDb !== undefined) config.desktopDb = options.qoderDesktopDb;
    result[kind] = normalizedSourceConfig(config, home, undefined, kind);
  }
  return result;
}

function legacySourceHomePayload(sourceConfigs) {
  const payload = {};
  for (const kind of supportedSourceKinds()) {
    const adapter = requireSourceAdapter(kind);
    payload[adapter.homeOption] = activeSourceHome({ sourceKind: kind }, kind, sourceConfigs);
  }
  return payload;
}

function sourceConfigurationPayload(state) {
  const sourceConfigs = sourceConfigsFromState(state);
  const context = activeProjectPathContext(state, sourceConfigs);
  const sourceHome = activeSourceHome(state, state.sourceKind, sourceConfigs);
  const sourceRoot = state.adapter?.sourceRootForHome?.(sourceHome);
  return {
    sourceKind: state.sourceKind,
    sourceHome,
    ...(sourceRoot ? { sourceRoot } : {}),
    sourceConfigs,
    projectPathPolicyId: context.digest,
    projectPathVersion: PROJECT_PATH_VERSION,
    ...legacySourceHomePayload(sourceConfigs),
    supportedSources: supportedSourceKinds(),
    sourceOptions: supportedSourceOptions(),
  };
}

function projectDiscoverySourcePayload(state) {
  const repoRoot = state.index?.repoRoot;
  const failedJob = activeFailedProjectJob(state);
  return {
    ...sourceConfigurationPayload(state),
    projectSelected: Boolean(repoRoot),
    ...(repoRoot ? { repoRoot } : {}),
    failedProjectJob: failedJob ? { id: failedJob.id, startedAt: failedJob.startedAt } : null,
  };
}

function cancelProjectJob(job) {
  if (!job || !['queued', 'running'].includes(job.status)) return;
  job.controller.abort();
  job.status = 'cancelled';
  job.completedAt = new Date().toISOString();
  job.buildMs = Date.now() - job.startedAtMs;
  job.error = 'Indexing cancelled';
  job.diagnostics?.finish('cancelled', { buildMs: job.buildMs });
}

function warnSnapshotCleanup(state, entry) {
  if (entry.code !== QODER_TITLE_SNAPSHOT_CLEANUP_FAILED
    && entry.code !== ANTIGRAVITY_METADATA_SNAPSHOT_CLEANUP_FAILED) return;
  // A failed or cancelled scan may never publish its diagnostic samples.
  try { state.warn(`${entry.code}: ${entry.path}: ${entry.message}`); } catch { /* Preserve the scan outcome. */ }
}

async function discoverProjectsForSource(state, mode, { signal } = {}) {
  const scopeRevision = () => state.projectDiscoveryRevision ?? state.activeSourceRevision ?? state.sourceRevision;
  const revision = scopeRevision();
  const summary = mode === 'summary';
  const discoveryId = (state.projectDiscoveryId || 0) + 1;
  state.projectDiscoveryId = discoveryId;
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  state.projectDiscoveries ||= new Set();
  state.projectDiscoveries.add(controller);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  try {
    controller.signal.throwIfAborted();
    const adapter = state.adapter;
    const sourceConfigs = sourceConfigsFromState(state);
    const configDiagnostics = createSourceDiagnostics();
    const transcriptDiagnostics = createSourceDiagnostics();
    const context = {
      signal: controller.signal,
      onDiagnostic: configDiagnostics.add,
      sourceKind: state.sourceKind,
      sourceHome: activeSourceHome(state, state.sourceKind, sourceConfigs),
      sourceConfigs,
      projectPathContext: activeProjectPathContext(state, sourceConfigs).serialized,
    };
    const { countUnits } = requireSourceAdapter(state.sourceKind);
    const readConfigProjects = await adapter.discoverConfiguredProjects(context);
    if (revision !== scopeRevision()) return { stale: true };
    controller.signal.throwIfAborted();
    const configReadable = !configDiagnostics.summary.counts.CODEX_PROJECT_CONFIG_UNREADABLE;
    const configVerified = configReadable && !configDiagnostics.summary.counts.CODEX_PROJECT_CONFIG_MALFORMED;
    if (configVerified && discoveryId > (state.projectConfigSnapshot?.discoveryId || 0)) {
      state.projectConfigSnapshot = { discoveryId, projects: readConfigProjects };
    }
    if (configReadable && !configVerified && discoveryId > (state.projectConfigPartial?.discoveryId || 0)) {
      state.projectConfigPartial = { discoveryId, projects: readConfigProjects };
    }
    if (discoveryId > (state.projectConfigRead?.discoveryId || 0)) {
      state.projectConfigRead = { discoveryId, verified: configVerified, diagnostics: configDiagnostics.summary };
    }
    const canHideExtendedDrive = process.platform === 'win32' && context.sourceKind === SOURCE_KIND.CODEX;
    const verifyCwdCoverage = !summary && canHideExtendedDrive && state.projectConfigRead.verified
      && configuredProjectsForDiscovery(state).some(isExtendedDriveConfig);
    let scanCoverageComplete = verifyCwdCoverage;
    let scannedProjects;
    const accessFailures = [];
    if (!summary) {
      try {
        scannedProjects = await adapter.discoverProjects({
          ...context,
          verifyCwdCoverage,
          onDiagnostic(entry) {
            warnSnapshotCleanup(state, entry);
            transcriptDiagnostics.add(entry);
            // Compatibility notices describe transcripts that still participated in discovery.
            if (entry.code !== 'PROJECT_PATH_NAMESPACE_COMPATIBILITY' && entry.code !== 'PROJECT_PATH_LEGACY_ASSUMPTION') {
              scanCoverageComplete = false;
            }
          },
          onAccessFailure: (failure) => { accessFailures.push(failure); },
        });
      } catch (error) {
        if (controller.signal.aborted || error?.name === 'AbortError'
            || discoveryId >= (state.settledProjectScan?.discoveryId || 0)) throw error;
        // The newer scan supplies the result even when this scan fails.
      }
    }
    const scanAccess = summarizeSourceAccess(accessFailures);
    for (;;) {
      if (revision !== scopeRevision()) return { stale: true };
      controller.signal.throwIfAborted();
      const settled = state.settledProjectScan;
      const superseded = !summary && discoveryId < (settled?.discoveryId || 0);
      if (superseded && settled.error) throw settled.error;
      const useCache = summary || superseded;
      const cache = state.projectCache;
      const coverage = useCache ? cache?.scanCoverageComplete === true : scanCoverageComplete;
      const configRead = state.projectConfigRead;
      const configSnapshot = state.projectConfigSnapshot;
      const configPartial = state.projectConfigPartial;
      const configured = configuredProjectsForDiscovery(state);
      const merged = mergeProjectLists(configured, useCache ? cache?.projects : scannedProjects, {
        full: !useCache,
        incompleteScan: !scanAccess.complete,
        transcriptsFirst: superseded,
        unverifiedExtendedDriveStats: canHideExtendedDrive && !coverage,
      });
      const chooserLists = await hideDuplicateCodexDriveProjects(merged, context, coverage && configRead.verified);
      if (revision !== scopeRevision()) return { stale: true };
      controller.signal.throwIfAborted();

      // Directory checks can yield to another request. Reuse results for an equivalent configuration.
      const latestConfig = state.projectConfigRead;
      if (useCache && cache !== state.projectCache) continue;
      if (superseded && settled !== state.settledProjectScan) continue;
      if (!useCache && discoveryId < (state.settledProjectScan?.discoveryId || 0)) continue;
      const observationsChanged = configRead !== latestConfig || configSnapshot !== state.projectConfigSnapshot
        || configPartial !== state.projectConfigPartial;
      if (configRead.verified !== latestConfig.verified
          || (observationsChanged && !isDeepStrictEqual(configured, configuredProjectsForDiscovery(state)))) continue;

      if (!useCache) {
        state.settledProjectScan = { discoveryId };
        state.projectCache = {
          generatedAt: new Date().toISOString(),
          projects: projectCachePayload(merged),
          scanCoverageComplete,
          transcriptDiagnostics: transcriptDiagnostics.summary,
          sourceAccess: scanAccess,
        };
      }
      const sourceAccess = useCache ? cache?.sourceAccess : scanAccess;
      const diagnostics = createSourceDiagnostics();
      diagnostics.merge(latestConfig.diagnostics);
      diagnostics.merge(useCache ? cache?.transcriptDiagnostics : transcriptDiagnostics.summary);
      return {
        stale: false,
        payload: {
          ...projectDiscoverySourcePayload(state),
          ...Object.fromEntries(Object.entries(chooserLists).map(([key, projects]) => [
            key, projects.map((project) => discoveredProject(project, countUnits))])),
          ...(summary ? { summary: true, cached: Boolean(cache) } : {}),
          ...(sourceAccess ? { sourceAccess } : {}),
          sourceDiagnostics: diagnostics.summary,
        },
      };
    }
  } catch (error) {
    if (revision !== scopeRevision()) return { stale: true };
    if (!summary && discoveryId >= (state.settledProjectScan?.discoveryId || 0)
        && !controller.signal.aborted && error?.name !== 'AbortError') {
      state.settledProjectScan = { discoveryId, error };
      const cache = state.projectCache;
      if (cache?.scanCoverageComplete) {
        state.projectCache = {
          ...cache,
          scanCoverageComplete: false,
          projects: cache.projects.map((project) => project.source === 'config' ? unverifiedProjectActivity(project) : project),
        };
      }
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
    state.projectDiscoveries.delete(controller);
  }
}

function abortProjectDiscoveries(state) {
  for (const controller of state.projectDiscoveries || []) controller.abort();
}

function resolveSourceMutation(state, body) {
  const errors = [];
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { errors: ['Invalid request body: expected a JSON object.'] };
  }
  const supportedKinds = supportedSourceKinds();
  const homeOptions = supportedKinds.map((kind) => requireSourceAdapter(kind).homeOption);
  const allowedFields = new Set(['source', 'sourceConfigs', ...homeOptions]);
  const unknownFields = Object.keys(body).filter((key) => !allowedFields.has(key));
  if (unknownFields.length > 0) {
    errors.push(`Unknown field${unknownFields.length > 1 ? 's' : ''}: ${unknownFields.join(', ')}.`);
  }
  const rawSource = body.source;
  if (typeof rawSource !== 'string' || rawSource.trim() === '') {
    errors.push(`Missing value for source. Expected one of: ${supportedSourceKinds().join(', ')}.`);
  } else {
    const candidateSourceKind = normalizeSourceKind(rawSource);
    if (!supportedKinds.includes(candidateSourceKind)) {
      errors.push(`Invalid value for source: ${JSON.stringify(rawSource)}. Expected one of: ${supportedKinds.join(', ')}.`);
    }
  }
  const currentSourceConfigs = sourceConfigsFromState(state);
  const nextSourceConfigs = cloneSourceConfigs(currentSourceConfigs);
  const resolveHome = (value, current) => {
    if (value === undefined) return current;
    if (typeof value !== 'string' || value.trim() === '') return null;
    return path.resolve(value);
  };

  if (Object.hasOwn(body, 'sourceConfigs')) {
    const canonicalKinds = new Set();
    if (!body.sourceConfigs || typeof body.sourceConfigs !== 'object' || Array.isArray(body.sourceConfigs)) {
      errors.push('sourceConfigs must be an object keyed by supported transcript source.');
    } else {
      for (const [kind, config] of Object.entries(body.sourceConfigs)) {
        if (!supportedKinds.includes(kind)) {
          errors.push(`Unsupported source configuration: ${kind}.`);
          continue;
        }
        canonicalKinds.add(kind);
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
          errors.push(`${kind} must be an object with a home when provided.`);
          continue;
        }
        if (!Object.hasOwn(config, 'home')
          || typeof config.home !== 'string'
          || config.home.trim() === '') {
          errors.push(`${kind}.home must be an explicitly provided non-empty string.`);
          continue;
        }
        try {
          nextSourceConfigs[kind] = normalizedSourceConfig(config, config.home, currentSourceConfigs[kind], kind);
        } catch (error) {
          errors.push(`${kind}: ${error.message}`);
        }
      }
    }

    for (const kind of supportedKinds) {
      const adapter = requireSourceAdapter(kind);
      if (canonicalKinds.has(kind) || !Object.hasOwn(body, adapter.homeOption)) continue;
      const nextHome = resolveHome(body[adapter.homeOption], sourceConfigHome(currentSourceConfigs[kind]));
      if (nextHome === null) {
        errors.push(`${adapter.homeOption} must be a non-empty string when provided.`);
      } else {
        nextSourceConfigs[kind] = normalizedSourceConfig({ home: nextHome }, nextHome, currentSourceConfigs[kind], kind);
      }
    }
  } else {
    for (const kind of supportedKinds) {
      const adapter = requireSourceAdapter(kind);
      if (!Object.hasOwn(body, adapter.homeOption)) continue;
      const nextHome = resolveHome(body[adapter.homeOption], sourceConfigHome(currentSourceConfigs[kind]));
      if (nextHome === null) {
        errors.push(`${adapter.homeOption} must be a non-empty string when provided.`);
      } else {
        nextSourceConfigs[kind] = normalizedSourceConfig({ home: nextHome }, nextHome, currentSourceConfigs[kind], kind);
      }
    }
  }
  if (errors.length > 0) return { errors };

  const nextSourceKind = normalizeSourceKind(rawSource);
  const desktopTitlesChanged = nextSourceConfigs.qoder?.desktopDb !== currentSourceConfigs.qoder?.desktopDb;
  const configChanged = nextSourceKind !== state.sourceKind
    || desktopTitlesChanged
    || supportedKinds.some((kind) => Object.hasOwn(nextSourceConfigs[kind], 'projectPathRules')
      !== Object.hasOwn(currentSourceConfigs[kind], 'projectPathRules'))
    || supportedKinds.some((kind) => (
      normalizeFsPath(nextSourceConfigs[kind].home) !== normalizeFsPath(currentSourceConfigs[kind].home)
      || activeProjectPathContext(state, nextSourceConfigs, kind).digest
        !== activeProjectPathContext(state, currentSourceConfigs, kind).digest
    ));
  if (configChanged) {
    const nextActiveHome = activeSourceHome(state, nextSourceKind, nextSourceConfigs);
    const discoveryRevision = state.projectDiscoveryRevision ?? state.activeSourceRevision ?? state.sourceRevision;
    const activeIdentityChanged = nextSourceKind !== state.sourceKind
      || (nextSourceKind === 'qoder' && desktopTitlesChanged)
      || normalizeFsPath(nextActiveHome) !== normalizeFsPath(activeSourceHome(state, state.sourceKind, currentSourceConfigs))
      || activeProjectPathContext(state, nextSourceConfigs, nextSourceKind).digest
        !== activeProjectPathContext(state, currentSourceConfigs).digest;
    const activeRuleAuthorityChanged = Object.hasOwn(nextSourceConfigs[nextSourceKind], 'projectPathRules')
      !== Object.hasOwn(currentSourceConfigs[nextSourceKind], 'projectPathRules');
    if (activeIdentityChanged) {
      state.activeSourceRevision = (state.activeSourceRevision || 0) + 1;
      cancelProjectJob(state.activeProjectJob);
      clearIndexRevision(state);
      state.projectCache = null;
      state.settledProjectScan = null;
      state.projectConfigSnapshot = null;
      state.projectConfigRead = null;
      state.projectConfigPartial = null;
      state.buildMs = 0;
      state.sourceKind = nextSourceKind;
      state.adapter = requireSourceAdapter(nextSourceKind);
    }
    state.sourceConfigs = nextSourceConfigs;
    state.sourceRevision += 1;
    if (activeIdentityChanged || activeRuleAuthorityChanged) {
      state.projectDiscoveryRevision = (discoveryRevision || 0) + 1;
      abortProjectDiscoveries(state);
    }
  } else if (!state.sourceConfigs) {
    state.sourceConfigs = currentSourceConfigs;
  }
  return {
    errors: [],
    payload: {
      ...sourceConfigurationPayload(state),
      projectSelected: Boolean(state.index),
    },
  };
}

function startProjectJob(state, repoRoot, locale = i18n.DEFAULT_LOCALE, semantics, confirmedSqliteLosses) {
  const jobSourceConfigs = sourceConfigsFromState(state);
  const jobSourceKind = state.sourceKind;
  const jobSourceHome = activeSourceHome(state, jobSourceKind, jobSourceConfigs);
  const projectPathContext = activeProjectPathContext(state, jobSourceConfigs);
  const projectPath = projectSelection(repoRoot, state.localInputBase, semantics);
  const previousIndex = indexProjectContextMatches(state.index, projectPathContext)
    && projectSelection(state.index.repoRoot, state.localInputBase).key === projectPath.key ? state.index : null;
  const previousScan = previousIndex ? state.revisionLease?.scan : null;
  const accessFailures = [];
  const jobAdapter = state.adapter;
  repoRoot = projectPath.path;
  cancelProjectJob(state.activeProjectJob);

  // A retained tab can submit a loss confirmation after a server restart.
  const id = randomUUID();
  const controller = new AbortController();
  const resolvedLocale = i18n.resolveLocale(locale);
  const startedAtMs = Date.now();
  const job = {
    id,
    repoRoot,
    projectPath,
    projectPathContext: projectPathContext.serialized,
    projectPathPolicyId: projectPathContext.digest,
    locale: resolvedLocale,
    controller,
    status: 'running',
    startedAt: new Date().toISOString(),
    startedAtMs,
    completedAt: '',
    buildMs: 0,
    error: '',
    progress: {
      phase: 'queued',
      inputUnit: jobAdapter.countUnits.input,
      sessionCountUnit: jobAdapter.countUnits.session,
      repoRoot,
      filesTotal: 0,
      filesScanned: 0,
      candidateFileCount: 0,
      skippedFileCount: 0,
      unknownFileCount: 0,
      indexedFileCount: 0,
      indexedBytes: 0,
      elapsedMs: 0,
    },
  };
  job.diagnostics = createIndexDiagnostics({
    logDir: state.logDir,
    jobId: id,
    sourceKind: state.sourceKind,
  });
  job.capacityWarning = createLargeTranscriptHistoryWarning({
    warn: state.warn,
    onWarning: (warning) => job.diagnostics?.capacityWarning(warning),
  });
  state.activeProjectJob = job;

  job.sourceKind = jobSourceKind;
  job.sourceHome = jobSourceHome;
  job.activeSourceRevision = state.activeSourceRevision || 0;
  const buildIndex = state.buildIndexOverride || ((context) => jobAdapter.buildIndex(context));
  job.promise = withIndexResourceBuildScope(() => withQueryStoreBuildScope(() => Promise.resolve().then(() => buildIndex({
    repoRoot,
    sourceKind: jobSourceKind,
    sourceHome: jobSourceHome,
    sourceConfigs: jobSourceConfigs,
    projectPathContext: projectPathContext.serialized,
    previousIndex,
    ...(confirmedSqliteLosses ? { confirmedSqliteLosses } : {}),
    signal: controller.signal,
    onDiagnostic: (entry) => warnSnapshotCleanup(state, entry),
    onAccessFailure: (failure) => { accessFailures.push(failure); },
    onProgress: (progress) => {
      if (job.status !== 'running') return;
      const reported = { ...job.progress, ...progress };
      job.progress = runningJobProgress(job.progress, progress);
      job.diagnostics?.progress(reported);
      job.capacityWarning.observe(reported);
    },
  })).then(async (index) => {
    if (controller.signal.aborted) {
      job.status = 'cancelled';
      job.error = 'Indexing cancelled';
      job.completedAt ||= new Date().toISOString();
      job.buildMs = Date.now() - startedAtMs;
      job.diagnostics?.finish('cancelled', { buildMs: job.buildMs });
      return;
    }
    job.progress = { ...job.progress, phase: 'validating', filesScanned: job.progress.filesTotal };
    const claimedIndexSourceKind = requireExplicitSourceKind(index?.sourceKind, 'index');
    if (claimedIndexSourceKind !== jobSourceKind) {
      const error = new Error(`Source ownership mismatch: job ${jobSourceKind}, index ${claimedIndexSourceKind}`);
      error.code = 'SOURCE_OWNERSHIP_MISMATCH';
      throw error;
    }
    if (!indexProjectContextMatches(index, projectPathContext)
        || projectSelection(index.repoRoot, state.localInputBase).key !== projectPath.key) {
      throw Object.assign(new Error('Project path ownership does not match the captured job context.'), { code: 'PROJECT_PATH_SCOPE_MISMATCH' });
    }
    await validateIndexOwnershipForCommit(index, {
      signal: controller.signal,
      onChunk: state.onIndexValidationChunk,
      legacyRawOwnerPolicyForTests: state.legacyRawOwnerPolicyForTests,
    });
    const scan = await reconcileIndexRefresh({ previousIndex, previousScan, index, failures: accessFailures });
    if (!indexProjectContextMatches(index, projectPathContext)
        || projectSelection(index.repoRoot, state.localInputBase).key !== projectPath.key) {
      throw Object.assign(new Error('Project path ownership changed during Index validation.'), { code: 'PROJECT_PATH_SCOPE_MISMATCH' });
    }
    if (controller.signal.aborted || state.activeProjectJob !== job
        || state.activeSourceRevision !== job.activeSourceRevision
        || activeProjectPathContext(state).digest !== projectPathContext.digest) {
      job.status = 'cancelled';
      job.error = 'Indexing cancelled';
      job.completedAt ||= new Date().toISOString();
      job.buildMs = Date.now() - startedAtMs;
      job.diagnostics?.finish('cancelled', { buildMs: job.buildMs });
      return;
    }
    job.status = 'succeeded';
    job.progress = committedJobProgress(job.progress, index.totals);
    job.resultSummary = {
      totals: index.totals,
      sourceDiagnostics: index.sourceDiagnostics || createSourceDiagnostics().summary,
      capabilities: { legacyRawLookup: legacyRawLookupCapabilityForIndex(index) },
      indexDiagnostics: { legacyRawLookup: legacyRawLookupDiagnosticForIndex(index) },
    };
    job.completedAt = new Date().toISOString();
    job.buildMs = Date.now() - startedAtMs;
    job.sourceAccess = scan.sourceAccess;
    job.unavailableSessions = scan.unavailableSessions;
    const lease = installIndexRevision(state, index);
    lease.scan = scan;
    state.buildMs = job.buildMs;
    job.diagnostics?.finish('succeeded', { buildMs: job.buildMs });
    scheduleRevisionPrewarm(state, lease);
    return index;
  }).catch((error) => {
    const safeError = normalizeCaughtError(error);
    job.completedAt ||= new Date().toISOString();
    job.buildMs = Date.now() - startedAtMs;
    if (controller.signal.aborted || job.status === 'cancelled' || safeError.name === 'AbortError') {
      job.status = 'cancelled';
      job.error = 'Indexing cancelled';
      job.diagnostics?.finish('cancelled', { buildMs: job.buildMs });
      return;
    }
    job.status = 'failed';
    job.error = safeError.message || 'Indexing failed';
    job.errorCode = safeError.code || '';
    if (safeError.sqliteLosses instanceof Map) {
      job.sqliteLosses = safeError.sqliteLosses;
      job.sqliteCandidates = safeError.sqliteCandidates;
    }
    job.historyMayBeIncomplete = safeError.historyMayBeIncomplete === true;
    if (Array.isArray(safeError.unavailableSessions)) job.unavailableSessions = safeError.unavailableSessions;
    job.diagnostics?.finish('failed', {
      buildMs: job.buildMs,
      errorName: safeError.name || 'Error',
      errorCode: safeError.code || '',
    });
  }).then(async (committedIndex) => {
    if (['failed', 'cancelled'].includes(job.status)) {
      job.retainedIndexRevision = sameProjectJobScope(state, job) ? state.indexRevision : 0;
      job.dataMayBeStale = job.retainedIndexRevision > 0;
      // A later failed retry cannot restore confidence in an older revision.
      if (job.dataMayBeStale) {
        if (job.historyMayBeIncomplete) state.revisionLease.historyMayBeIncomplete = true;
        job.historyMayBeIncomplete = state.revisionLease.historyMayBeIncomplete === true;
      }
    }
    // Observability cannot change a settled job or invalidate its committed index.
    try {
      await state.onProjectJobSettled?.({
        ...projectJobPayload(job),
        ...(job.status === 'succeeded' ? job.resultSummary : {}),
      });
    } catch {
      // The consumer owns reporting failures in its optional callback.
    }
    return committedIndex;
  })));

  return job;
}

async function serveStatic(res, pathname) {
  const publicRoot = path.join(__dirname, 'public');
  const target = resolveStaticAssetPath(publicRoot, pathname);
  if (!target) {
    sendError(res, 403, 'Forbidden');
    return;
  }
  try {
    const data = await fsp.readFile(target);
    res.writeHead(200, {
      'content-type': MIME[path.extname(target)] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(data);
  } catch (error) {
    if (error.code === 'ENOENT') {
      sendError(res, 404, 'Not found');
      return;
    }
    sendError(res, 500, 'Unable to read static asset');
  }
}

function resolveStaticAssetPath(publicRoot, pathname) {
  const safePath = pathname === '/' ? '/index.html' : pathname;
  const target = path.resolve(publicRoot, `.${safePath}`);
  return isPathInsideOrSame(target, publicRoot) ? target : '';
}

function createServer(initialIndex = null, buildMs = 0, options = {}) {
  const debugErrors = options.debugErrors ?? process.env.SESSION_ANALYZER_DEBUG_ERRORS === '1';
  const sourceKind = initialIndex?.repoRoot
    ? validateIndexOwnership(initialIndex, {
      allowUninspectableSessions: options.allowUninspectableSessions === true,
      legacyRawOwnerPolicyForTests: options.legacyRawOwnerPolicyForTests,
    })
    : normalizeSourceKind(options.sourceKind || options.source);
  const adapter = requireSourceAdapter(sourceKind);
  const sourceConfigs = createInitialSourceConfigs(initialIndex, options, sourceKind);
  if (initialIndex?.repoRoot && !indexProjectContextMatches(initialIndex,
    createProjectPathContext({ sourceKind, sourceHome: activeSourceHome({ sourceKind }, sourceKind, sourceConfigs), sourceConfigs }))) {
    throw Object.assign(new Error('Initial Index belongs to another project path policy.'), { code: 'PROJECT_PATH_SCOPE_MISMATCH' });
  }
  const state = {
    index: initialIndex?.repoRoot ? initialIndex : null,
    buildMs: initialIndex?.repoRoot ? buildMs : 0,
    sourceKind,
    sourceConfigs,
    adapter,
    sourceRevision: 0,
    activeSourceRevision: 0,
    projectDiscoveryRevision: 0,
    localInputBase: process.cwd(),
    buildIndexOverride: options.buildIndex || null,
    onProjectJobSettled: options.onProjectJobSettled || null,
    onIndexValidationChunk: options.onIndexValidationChunk || null,
    legacyRawOwnerPolicyForTests: options.legacyRawOwnerPolicyForTests,
    materializeSession: options.materializeSession || materializeSessionForIndex,
    buildEventDetail: options.buildEventDetail || buildEventDetailForSession,
    sessionPrewarmPolicy: options.sessionPrewarm === false || options.historyViewer
      ? null
      : { ...(options.sessionPrewarm || {}) },
    activeProjectJob: null,
    projectCache: null,
    settledProjectScan: null,
    projectConfigSnapshot: null,
    projectConfigRead: null,
    projectConfigPartial: null,
    logDir: options.logDir ? path.resolve(options.logDir) : '',
    warn: options.warn || console.warn,
    historyViewer: options.historyViewer || null,
  };
  initializeIndexRevisionState(state, state.index);
  if (options.repo && !state.historyViewer) startProjectJob(state, options.repo, options.locale, options.projectPathSemantics);

  const server = http.createServer(async (req, res) => {
    const requestAbort = requestAbortContext(req, res);
    let readingSessionId;
    let readLease;
    try {
      const { pathname, searchParams } = parseQuery(req.url);
      function readIndex(operation, options) {
        return withIndexRevisionLease(state, requestAbort.signal, capture => {
          readLease = capture.lease;
          requireQueryRevision(searchParams, capture.lease, options);
          return operation(capture);
        });
      }

      // The route resumes in a separate microtask. Recheck at the last await,
      // then publish synchronously, including bare JSON and binary responses.
      function forPublication(read) {
        assertIndexRevisionCurrent(state, read.lease, requestAbort.signal);
        res.setHeader('X-Index-Revision', String(read.lease.indexRevision));
        res.setHeader('X-Snapshot-Id', read.lease.snapshotId);
        return read;
      }

      if (state.historyViewer) {
        const origin = `http://127.0.0.1:${server.address().port}`;
        res.setHeader('referrer-policy', 'no-referrer');
        res.setHeader('x-content-type-options', 'nosniff');
        res.setHeader('cross-origin-resource-policy', 'same-origin');
        res.setHeader('cache-control', 'no-store');
        // A user may follow a citation from a hosted chat. Only the top-level
        // document may arrive cross-site; its subsequent data reads are same-origin.
        const entryNavigation = pathname === '/' && req.method === 'GET'
          && req.headers['sec-fetch-mode'] === 'navigate'
          && req.headers['sec-fetch-dest'] === 'document';
        if (req.headers.host !== new URL(origin).host
            || (req.headers.origin && req.headers.origin !== origin)
            || (req.headers['sec-fetch-site'] === 'cross-site' && !entryNavigation)) {
          sendError(res, 403, 'Use this viewer from its local origin.', undefined, 'LOCAL_VIEWER_REQUIRED');
          return;
        }
        if (req.method !== 'GET' || ['/api/projects', '/api/source', '/api/project', '/api/project/status'].includes(pathname)) {
          sendError(res, 403, 'The history viewer has a fixed read-only scope.', undefined, 'HISTORY_VIEWER_READ_ONLY');
          return;
        }
        if (pathname === '/api/history/resolve') {
          const { value: { result, error } } = forPublication(await readIndex(async () => {
            try { return { result: await state.historyViewer.resolve(searchParams.get('ref')) }; }
            catch (error) { return { error }; }
          }));
          const shown = error && publicHistoryError(error);
          if (!error) {
            sendJson(res, 200, result);
          } else if (!shown) {
            sendError(res, 500, 'Evidence resolution failed.');
          } else if (shown.code === 'INVALID_REFERENCE' && shown.sessionFallback) {
            sendJson(res, 400, { error: shown.message, code: shown.code,
              targetVerified: false, sessionFallback: shown.sessionFallback });
          } else {
            if (shown.retryAfterSeconds) res.setHeader('retry-after', String(shown.retryAfterSeconds));
            sendError(res, shown.statusCode, shown.message, undefined, shown.code, shown.reason);
          }
          return;
        }
      }
      const locale = i18n.resolveLocale(searchParams.get('locale') || req.headers['accept-language']);
      if (pathname === '/api/projects') {
        const mode = searchParams.get('summary') === '1' ? 'summary' : 'full';
        const result = await discoverProjectsForSource(state, mode, { signal: requestAbort.signal });
        if (result.stale) {
          sendError(res, 409, 'Source changed during project discovery', projectDiscoverySourcePayload(state));
          return;
        }
        sendJson(res, 200, result.payload);
        return;
      }

      if (pathname === '/api/source' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = resolveSourceMutation(state, body);
        if (result.errors.length > 0) {
          sendError(res, 400, result.errors.join(' '));
          return;
        }
        sendJson(res, 200, result.payload);
        return;
      }

      if (pathname === '/api/project' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const repoRoot = typeof body?.repoRoot === 'string' ? body.repoRoot.trim() : '';
        if (!repoRoot) {
          sendError(res, 400, 'repoRoot is required');
          return;
        }
        if (body.projectPathSemantics !== undefined && !['windows', 'posix'].includes(body.projectPathSemantics)) {
          sendError(res, 400, 'projectPathSemantics must be windows or posix.', undefined, 'INVALID_PROJECT_PATH_POLICY');
          return;
        }
        let selection;
        try {
          selection = projectSelection(repoRoot, state.localInputBase, body.projectPathSemantics);
        } catch (error) {
          sendError(res, 400, error.message, undefined, error.code);
          return;
        }
        // A page that refreshes the project it shows names its view. Another
        // source, project or index may have replaced that view since.
        if (['indexRevision', 'snapshotId'].some((pin) => body[pin] !== undefined && body[pin] !== state.revisionLease?.[pin])) {
          sendError(res, 409, 'Index revision retired; reload and retry', undefined, 'INDEX_REVISION_RETIRED');
          return;
        }
        // Another page may be opening a project that has no index yet. Starting
        // this refresh would cancel it.
        const activeJob = state.activeProjectJob;
        if ((body.indexRevision !== undefined || body.snapshotId !== undefined)
            && ['queued', 'running'].includes(activeJob?.status) && activeJob.projectPath.key !== selection.key) {
          sendError(res, 409, 'Another project is being indexed. Wait for it to finish.', undefined, 'PROJECT_JOB_ACTIVE');
          return;
        }
        if ((body.projectPathPolicyId !== undefined && body.projectPathPolicyId !== activeProjectPathContext(state).digest)
            || (body.projectPathKey !== undefined && body.projectPathKey !== selection.key)) {
          sendError(res, 409, 'Project path interpretation changed; refresh the project list.', undefined, 'PROJECT_PATH_SCOPE_MISMATCH');
          return;
        }
        let confirmedSqliteLosses;
        if (body.confirmSqliteLossJobId !== undefined) {
          const failed = retainedSqliteJob(state);
          if (!failed || body.confirmSqliteLossJobId !== failed.id
              || failed.projectPath.key !== selection.key) {
            sendError(res, 409, 'The previous refresh is no longer current. Reindex again.', undefined, 'INDEX_REVISION_RETIRED');
            return;
          }
          // Starting this new job consumes the confirmation. Only the
          // server knows the exact loss set. Rebuild from the live source.
          confirmedSqliteLosses = failed.sqliteLosses;
        }
        const job = startProjectJob(state, repoRoot, body.locale || locale, body.projectPathSemantics, confirmedSqliteLosses);
        sendJson(res, 202, { job: projectJobPayload(job) });
        return;
      }

      if (pathname === '/api/project/status' && req.method === 'GET') {
        const job = state.activeProjectJob;
        const jobId = searchParams.get('jobId') || '';
        if (!job || (jobId && job.id !== jobId)) {
          sendError(res, 404, 'Project indexing job not found');
          return;
        }
        const payload = { job: projectJobPayload(job) };
        if (job.status === 'succeeded' && sameProjectJobScope(state, job)) {
          const stateLocale = searchParams.has('locale') ? locale : (job.locale || locale);
          payload.state = statePayload(state, stateLocale);
        }
        sendJson(res, 200, payload);
        return;
      }

      if (pathname === '/api/project/status' && req.method === 'DELETE') {
        const job = state.activeProjectJob;
        const jobId = searchParams.get('jobId') || '';
        if (!job || (jobId && job.id !== jobId)) {
          sendError(res, 404, 'Project indexing job not found');
          return;
        }
        cancelProjectJob(job);
        sendJson(res, 200, { job: projectJobPayload(job) });
        return;
      }

      if (pathname === '/api/state') {
        const activeJob = activeProjectJob(state);
        if (activeJob) {
          const payload = {
            ...sourceConfigurationPayload(state),
            projectSelected: false,
            job: projectJobPayload(activeJob),
          };
          if (state.index) {
            const stateLocale = searchParams.has('locale') ? locale : (activeJob.locale || locale);
            payload.currentState = statePayload(state, stateLocale);
          }
          sendJson(res, 202, payload);
          return;
        }
        const failedJob = !state.index && activeFailedProjectJob(state);
        if (failedJob) {
          sendJson(res, 200, {
            ...sourceConfigurationPayload(state), projectSelected: false,
            job: projectJobPayload(failedJob),
          });
          return;
        }
        if (!requireIndex(state, res)) return;
        sendJson(res, 200, statePayload(state, locale));
        return;
      }

      if (pathname === '/api/sessions') {
        if (!requireIndex(state, res, searchParams)) return;
        const { value: result, lease } = forPublication(await readIndex(
          async ({ index, signal }) => {
            const query = queryForIndex(index);
            const result = await query.filterSessions(
              index,
              query.filtersFromSearchParams(searchParams, { locale }),
              { signal },
            );
            const adapter = requireSourceAdapter(index.sourceKind);
            if (adapter.historyWarningsForIndex) {
              const uncertain = await adapter.historyWarningsForIndex(index, signal);
              for (const session of result.sessions) {
                if (uncertain(index.sessionsById.get(session.id))) session.historyMayBeIncomplete = true;
              }
            }
            return result;
          },
        ));
        sendJson(res, 200, { ...result, indexRevision: lease.indexRevision });
        return;
      }

      // Sessions that the last refresh could not read or verify.
      if (pathname === '/api/unavailable-sessions') {
        if (!requireIndex(state, res, searchParams)) return;
        const pagination = queryPagination({ offset: searchParams.get('offset'), limit: searchParams.get('limit') }, 50, 100);
        const { value: page, lease } = forPublication(await readIndex(({ lease }) => unavailableSessionsPage(
          lease.scan?.unavailableSessions, { ...pagination, sessionId: searchParams.get('sessionId') || '' },
        )));
        sendJson(res, 200, { ...page, indexRevision: lease.indexRevision });
        return;
      }

      // A routing change can be discovered after a Session was cached.
      // Keep its warning on this response, outside the committed index.
      let historyMayBeIncomplete = false;
      async function readSession(capture, indexedSession) {
        readingSessionId = indexedSession.id;
        const session = await materializeLeasedSession(capture, indexedSession, state.materializeSession);
        const adapter = requireSourceAdapter(capture.index.sourceKind);
        if (adapter.verifySessionRead) {
          historyMayBeIncomplete = await adapter.verifySessionRead(capture.index, indexedSession, capture.signal);
        }
        return session;
      }
      function sendSession(payload) {
        if (historyMayBeIncomplete) {
          res.setHeader?.('X-Session-History-Incomplete', '1');
          payload = { ...payload, historyMayBeIncomplete: true };
          if (payload.session) payload.session = { ...payload.session, historyMayBeIncomplete: true };
        }
        sendJson(res, 200, payload);
      }

      if (pathname === '/api/file-suggestions') {
        if (!requireIndex(state, res, searchParams)) return;
        const sessionId = searchParams.get('sessionId') || '';
        const { value: files, lease } = forPublication(await readIndex(
          async (capture) => {
            const { index, signal } = capture;
            const query = queryForIndex(index);
            const options = { layer: searchParams.get('layer') || 'main' };
            if (!sessionId) return query.projectFileSuggestions(index, options, { signal });
            const indexedSession = index.sessionsById.get(sessionId);
            if (!indexedSession) return null;
            const materializedSession = await readSession(capture, indexedSession);
            return query.sessionFileSuggestions(index, materializedSession, options);
          },
        ));
        if (files === null) {
          sendError(res, 404, 'Unknown session');
          return;
        }
        sendSession({ files, indexRevision: lease.indexRevision });
        return;
      }

      if (['/api/pi/navigation', '/api/pi/entry-reference', '/api/pi/entry'].includes(pathname)) {
        if (req.method !== 'GET') { sendError(res, 405, 'This navigation endpoint is read-only'); return; }
        const pin = { required: true };
        if (!requireIndex(state, res, searchParams, pin)) return;
        if (searchParams.get('source') !== 'pi' || !searchParams.get('repoRoot')) {
          sendError(res, 400, 'Source, project and index revision are required', undefined, 'INVALID_NAVIGATION_REQUEST'); return;
        }
        const branchOffset = searchParams.get('branchOffset');
        if (pathname === '/api/pi/entry' && branchOffset !== null
            && (!/^(0|[1-9]\d*)$/.test(branchOffset) || !Number.isSafeInteger(Number(branchOffset)))) {
          sendError(res, 400, 'Invalid branch offset'); return;
        }
        const { value: result, lease } = forPublication(await readIndex(async (capture) => {
          const { index, signal } = capture;
          if (index.sourceKind !== 'pi' || index.repoRoot !== searchParams.get('repoRoot')) return null;
          if (pathname === '/api/pi/entry') return resolvePiEntryReference(index, searchParams.get('reference'), {
            signal, branchId: searchParams.get('branchId') || '', branchOffset: branchOffset === null ? 0 : Number(branchOffset),
          });
          const session = index.sessionsById.get(searchParams.get('sessionId'));
          if (!session) return null;
          if (pathname === '/api/pi/navigation') return readPiNavigation(index, session, { signal });
          const layer = searchParams.get('layer') || 'main';
          if (!['main', 'protocol', 'raw'].includes(layer)) return null;
          return createPiEntryReference(index, session, searchParams.get('eventId'), layer, { signal });
        }, pin));
        if (!result) { sendError(res, 404, 'The selected pi history is unavailable'); return; }
        sendJson(res, 200, { ...result, indexRevision: lease.indexRevision });
        return;
      }

      const fileActivityMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/file-activity$/);
      if (fileActivityMatch) {
        if (!requireIndex(state, res, searchParams)) return;
        const sessionId = decodePathSegment(fileActivityMatch[1]);
        const file = searchParams.get('file') || '';
        if (!file || file.length > 8192) { sendError(res, 400, 'Invalid file path'); return; }
        const pagination = queryPagination({ offset: searchParams.get('offset'), limit: searchParams.get('limit') }, 50, 100);
        const { value: result, lease } = forPublication(await readIndex(async (capture) => {
          const indexedSession = capture.index.sessionsById.get(sessionId);
          if (!indexedSession) return null;
          const session = await readSession(capture, indexedSession);
          return queryForIndex(capture.index).getFileActivity(capture.index, session, file, {
            ...pagination, locale,
          });
        }));
        if (!result) { sendError(res, 404, 'Unknown session'); return; }
        sendSession({ ...result, indexRevision: lease.indexRevision });
        return;
      }

      const timelineMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/timeline$/);
      if (timelineMatch) {
        if (!requireIndex(state, res, searchParams)) return;
        const sessionId = decodePathSegment(timelineMatch[1]);
        const pagination = queryPagination({ offset: searchParams.get('offset'), limit: searchParams.get('limit') });
        const { value: result, lease } = forPublication(await readIndex(
          async (capture) => {
            const { index } = capture;
            const indexedSession = index.sessionsById.get(sessionId);
            if (!indexedSession) return null;
            const session = await readSession(capture, indexedSession);
            const query = queryForIndex(index);
            return query.getTimelineAsync(index, session, query.filtersFromSearchParams(searchParams, {
              ...pagination,
              locale,
            }), { signal: capture.signal });
          },
        ));
        if (!result) {
          sendError(res, 404, 'Unknown session');
          return;
        }
        sendSession({ ...result, indexRevision: lease.indexRevision });
        return;
      }

      const eventMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/events\/([^/]+)$/);
      if (eventMatch) {
        if (!requireIndex(state, res, searchParams)) return;
        const sessionId = decodePathSegment(eventMatch[1]);
        const eventId = decodePathSegment(eventMatch[2]);
        const { value: event } = forPublication(await readIndex(
          async (capture) => {
            const { index } = capture;
            const indexedSession = index.sessionsById.get(sessionId);
            if (!indexedSession) return null;
            const session = await readSession(capture, indexedSession);
            return queryForIndex(index).getEvent(index, session, eventId, {
              layer: searchParams.get('layer') || 'main',
              locale,
            });
          },
        ));
        if (!event) {
          sendError(res, 404, 'Unknown event');
          return;
        }
        sendSession(event);
        return;
      }

      const lineageMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/events\/([^/]+)\/turn-lineage$/);
      if (lineageMatch) {
        const pin = { required: true };
        if (!requireIndex(state, res, searchParams, pin)) return;
        const relation = searchParams.get('relation');
        if (!['parent', 'root'].includes(relation)) {
          sendError(res, 400, 'Invalid turn relationship request', undefined, 'INVALID_NAVIGATION_REQUEST'); return;
        }
        const { value: lineage } = forPublication(await readIndex(async (capture) => {
          const { index, signal } = capture;
          if (index.sourceKind !== searchParams.get('source') || index.repoRoot !== searchParams.get('repoRoot')) return null;
          const ownerId = decodePathSegment(lineageMatch[1]);
          const eventId = decodePathSegment(lineageMatch[2]);
          const section = turnLineageForIndex(index, ownerId, eventId, capture.indexRevision);
          const destination = section?.[relation]?.target;
          if (!destination) return null;
          const readDetail = (session, id, layer) => readEventDetailForDelivery({ sessionId: session.id, eventId: id, layer, view: 'default' },
            () => state.buildEventDetail(index, session, id, layer, { locale, signal, indexRevision: capture.indexRevision }));
          // Revalidate only the two participating Sessions and their physical evidence.
          const owner = await materializeLeasedSession(capture, index.sessionsById.get(ownerId), state.materializeSession);
          await verifyTurnLineageSnapshotForSession(index, owner, section[relation].rawRefs, { signal });
          const ownerEvent = owner.logicalEvents.find((event) => event.id === eventId);
          if (!ownerEvent) return null;
          const ownerDetail = await readDetail(owner, eventId, ownerEvent.layer);
          if (ownerDetail.failure) return ownerDetail;
          if (!ownerDetail.detail) return null;
          const session = await materializeLeasedSession(capture, index.sessionsById.get(destination.sessionId), state.materializeSession);
          if (session.id !== owner.id) await verifyTurnLineageSnapshotForSession(index, session, [], { signal });
          const destinationDetail = await readDetail(session, destination.eventId, destination.layer);
          if (destinationDetail.failure) return destinationDetail;
          return destinationDetail.detail ? { target: destination } : null;
        }, pin));
        if (lineage?.failure) {
          const { statusCode, error, details, code } = lineage.failure;
          sendError(res, statusCode, error, details, code);
          return;
        }
        if (!lineage?.target) { sendError(res, 404, 'Turn relationship target unavailable'); return; }
        sendJson(res, 200, lineage.target);
        return;
      }

      const detailMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/events\/([^/]+)\/detail$/);
      if (detailMatch) {
        if (!requireIndex(state, res, searchParams)) return;
        const sessionId = decodePathSegment(detailMatch[1]);
        const layer = searchParams.get('layer') || 'main';
        const view = searchParams.get('view') === 'folded' ? 'folded' : 'default';
        const { value: result } = forPublication(await readIndex(async (capture) => {
          const { index, signal } = capture;
          const indexedSession = index.sessionsById.get(sessionId);
          if (!indexedSession) return null;
          const session = await readSession(capture, indexedSession);
          const eventId = decodePathSegment(detailMatch[2]);
          return readEventDetailForDelivery({ sessionId, eventId, layer, view }, () => state.buildEventDetail(
            index,
            session,
            eventId,
            layer,
            { locale, signal, indexRevision: capture.indexRevision, foldedCodeMode: view === 'folded' },
          ));
        }));
        if (result?.failure) {
          const { statusCode, error, details, code } = result.failure;
          sendError(res, statusCode, error, details, code);
          return;
        }
        if (!result?.detail) {
          sendError(res, 404, 'Unknown event');
          return;
        }
        sendSession(result.detail);
        return;
      }

      // Native images cannot verify response headers. The live path also
      // fails closed on an older listener that ignores query parameters.
      const imagePreviewMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/events\/([^/]+)\/image-previews\/(live\/)?([^/]+)$/);
      if (imagePreviewMatch) {
        const pin = { requireSnapshot: Boolean(imagePreviewMatch[3]) };
        if (!requireIndex(state, res, searchParams, pin)) return;
        const sessionId = decodePathSegment(imagePreviewMatch[1]);
        const { value: image } = forPublication(await readIndex(
          async (capture) => {
            const { index, signal } = capture;
            const indexedSession = index.sessionsById.get(sessionId);
            if (!indexedSession) return { statusCode: 404, error: 'Unknown session' };
            const session = await readSession(capture, indexedSession);
            return readImagePreviewForSession(
              index,
              session,
              decodePathSegment(imagePreviewMatch[2]),
              decodePathSegment(imagePreviewMatch[4]),
              { signal },
            );
          }, pin,
        ));
        if (image.error) {
          sendError(
            res,
            image.statusCode,
            image.code === 'INDEXED_SOURCE_STALE'
              ? 'Indexed source changed; reindex required'
              : image.error,
            undefined,
            image.code,
          );
          return;
        }
        sendImage(res, image);
        return;
      }

      const analysisMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/analysis$/);
      if (analysisMatch) {
        if (!requireIndex(state, res, searchParams)) return;
        const sessionId = decodePathSegment(analysisMatch[1]);
        const { value: analysis } = forPublication(await readIndex(
          async (capture) => {
            const { index } = capture;
            const indexedSession = index.sessionsById.get(sessionId);
            if (!indexedSession) return null;
            const session = await readSession(capture, indexedSession);
            return session.analysis;
          },
        ));
        if (!analysis) {
          sendError(res, 404, 'Unknown session');
          return;
        }
        sendSession(analysis);
        return;
      }

      const rawRecordMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/raw\/([^/]+)$/);
      if (rawRecordMatch) {
        if (!requireIndex(state, res, searchParams)) return;
        const sessionId = decodePathSegment(rawRecordMatch[1]);
        const { value: raw } = forPublication(await readIndex(
          async (capture) => {
            const { index, signal } = capture;
            const indexedSession = index.sessionsById.get(sessionId);
            if (!indexedSession) return null;
            const session = await readSession(capture, indexedSession);
            return readIndexedRawRecord(index, session, decodePathSegment(rawRecordMatch[2]), { signal });
          },
        ));
        if (!raw) {
          sendError(res, 404, 'Raw record not found');
          return;
        }
        sendSession(raw);
        return;
      }

      if (pathname === '/api/raw') {
        if (!requireIndex(state, res, searchParams)) return;
        const file = searchParams.get('file') || '';
        const lineText = searchParams.get('line') || '';
        const line = /^[1-9]\d*$/.test(lineText) ? Number(lineText) : Number.NaN;
        if (!file || !Number.isSafeInteger(line)) {
          sendError(res, 400, 'file and line are required');
          return;
        }
        const { value: result } = forPublication(await readIndex(
          async (capture) => {
            const { index, signal } = capture;
            if (legacyRawLookupCapabilityForIndex(index).status === 'unavailable') {
              return { unavailable: true, indexRevision: capture.indexRevision };
            }
            const owner = resolveLegacyRawOwnerForIndex(index, file, line);
            if (!owner) return { raw: null };
            const indexedSession = index.sessionsById.get(owner.sessionId);
            if (!indexedSession) return { raw: null };
            const session = await materializeLeasedSession(capture, indexedSession, state.materializeSession);
            return { raw: await readLegacyRawLineForSession(index, session, owner, owner.adapter,
              { signal, requestedFile: file }) };
          },
        ));
        if (result.unavailable) {
          sendJson(res, 409, {
            error: 'Legacy file/line lookup is unavailable for this index',
            code: 'LEGACY_RAW_LOOKUP_UNAVAILABLE',
            indexRevision: result.indexRevision,
            reason: 'capacity_exceeded',
            retryable: false,
          });
          return;
        }
        const raw = result.raw;
        if (!raw) {
          sendError(res, 404, 'Raw line not found');
          return;
        }
        sendJson(res, 200, raw);
        return;
      }

      await serveStatic(res, pathname);
    } catch (error) {
      if (res.destroyed) return;
      if (readLease) {
        try { assertIndexRevisionCurrent(state, readLease, requestAbort.signal); }
        catch (retirement) { error = retirement; }
      }
      const safeError = normalizeCaughtError(error);
      if (safeError.name === 'AbortError') return;
      const sourceError = publicSourceError(safeError);
      const statusCode = sourceError?.statusCode || safeError.statusCode || 500;
      if (safeError.retryAfterSeconds && !res.headersSent) {
        res.setHeader('retry-after', String(safeError.retryAfterSeconds));
      }
      const details = debugErrors
        ? (statusCode >= 500 ? safeError.stack || safeError.message : safeError.message)
        : undefined;
      sendError(
        res,
        statusCode,
        sourceError?.message || (statusCode >= 500 ? 'Internal server error' : safeError.message),
        details,
        sourceError || statusCode < 500 || PUBLIC_RUNTIME_ERROR_CODES.has(safeError.code)
          ? safeError.code
          : undefined,
        safeError.code === 'INDEXED_SOURCE_STALE' ? staleSessionReason(state, readingSessionId) : sourceError?.reason,
      );
    } finally {
      requestAbort.cleanup();
    }
  });
  server.on('close', () => {
    abortProjectDiscoveries(state);
    cancelProjectJob(state.activeProjectJob);
    clearIndexRevision(state, { dispose: !state.historyViewer });
  });
  return server;
}

async function main() {
  if (process.argv[2] === 'export-static') {
    process.exitCode = await require('./src/static-export').runStaticExportCli(process.argv.slice(3));
    return;
  }
  if (process.argv[2] === 'history') {
    process.exitCode = await require('./src/history-cli').runHistoryCli(process.argv.slice(3));
    return;
  }
  const opts = parseArgs(process.argv);
  if (opts.help) {
    console.log(formatHelp());
    return;
  }
  if (opts.errors.length > 0) {
    for (const message of opts.errors) {
      console.error(`Error: ${message}`);
    }
    console.log(formatHelp());
    process.exitCode = 1;
    return;
  }

  const warnUnavailableSessions = (unavailable) => {
    for (const { id, reason } of unavailable?.samples || []) console.warn('  ' + reason + ': ' + id);
    if (unavailable?.truncatedCount) console.warn('  and ' + unavailable.truncatedCount + ' more');
  };
  const sourceConfigs = opts.pathConfig ? await loadPathConfig(opts.pathConfig) : undefined;
  const server = createServer(null, 0, {
    source: opts.source,
    codexHome: opts.codexHome,
    claudeHome: opts.claudeHome,
    dshHome: opts.dshHome,
    piHome: opts.piHome,
    opencodeHome: opts.opencodeHome,
    workbuddyHome: opts.workbuddyHome,
    qoderHome: opts.qoderHome,
    qoderDesktopDb: opts.qoderDesktopDb,
    antigravityHome: opts.antigravityHome,
    repo: opts.repo,
    projectPathSemantics: opts.projectPathSemantics,
    ...(sourceConfigs ? { sourceConfigs } : {}),
    logDir: opts.logDir,
    onProjectJobSettled(job) {
      if (job.status === 'succeeded') {
        const count = job.totals?.sessionCount || 0;
        const warnings = job.sourceDiagnostics?.totalCount || 0;
        console.log('Repo: indexing succeeded for ' + job.repoRoot + ' (' + count + (job.progress?.sessionCountUnit === 'branch' ? ' branches, ' : ' sessions, ') + warnings + ' source diagnostics)');
        if (job.capabilities?.legacyRawLookup?.status === 'unavailable') {
          const diagnostic = job.indexDiagnostics?.legacyRawLookup;
          console.warn(`LEGACY_RAW_LOOKUP_CAPACITY_EXCEEDED: legacy file/line lookup is unavailable for this index (${diagnostic?.limitName || 'capacity'}).`);
        }
        if (!count) {
          console.log(job.sourceAccess?.complete === false
            ? 'No session could be verified because some source files could not be read. Resolve the diagnostics below, then reindex.'
            : warnings ? 'No readable matching sessions; inspect source diagnostics in the browser.'
              : 'No matching sessions found; check the selected source and target repository.');
        }
        if (job.unavailableSessions) {
          console.warn('PARTIAL_REFRESH: ' + job.unavailableSessions.totalCount + ' previously indexed sessions could not be read and are not in this index.');
          warnUnavailableSessions(job.unavailableSessions);
        }
        for (const diagnostic of job.sourceDiagnostics?.samples || []) {
          if (diagnostic.code === QODER_TITLE_SNAPSHOT_CLEANUP_FAILED
            || diagnostic.code === ANTIGRAVITY_METADATA_SNAPSHOT_CLEANUP_FAILED) continue;
          console.warn(diagnostic.code + ': ' + diagnostic.path + ': ' + diagnostic.message);
        }
      } else {
        console.error('Repo: indexing ' + job.status + ' for ' + job.repoRoot + ': ' + (job.errorCode ? job.errorCode + ': ' : '') + job.error);
        warnUnavailableSessions(job.unavailableSessions);
      }
    },
  });
  const startupSourceConfigs = createInitialSourceConfigs(null, { ...opts, ...(sourceConfigs ? { sourceConfigs } : {}) }, opts.source);
  const startupAdapter = requireSourceAdapter(opts.source);
  const startupSourceHome = activeSourceHome({ sourceKind: opts.source }, opts.source, startupSourceConfigs);
  const startupProject = opts.repo ? projectSelection(opts.repo, process.cwd(), opts.projectPathSemantics) : null;

  server.listen(opts.port, opts.host, () => {
    console.log(`Session Analyzer: http://${opts.host}:${opts.port}`);
    console.log(`Transcript source: ${opts.source}`);
    console.log(`${startupAdapter.homeLabel}: ${startupSourceHome}`);
    if (opts.repo) {
      console.log(`Repo: indexing ${startupProject.path}`);
    } else {
      console.log('Repo: select in browser');
    }
  });
}

if (require.main === module) {
  main().catch((error) => {
    const safeError = normalizeCaughtError(error);
    console.error(safeError.stack || safeError.message);
    process.exitCode = 1;
  });
}

module.exports = {
  createServer,
  discoverProjectsForSource,
  parseArgs,
  resolveSourceMutation,
  resolveStaticAssetPath,
};
