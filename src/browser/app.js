'use strict';

const { backgroundTerminalLabel } = require('../shared/background-terminal-presentation');
const { sourceReferenceLabel } = require('../shared/source-reference-presentation');

const { referenceFromHash, createEvidenceNavigation, createHistoryTraversalGuard } = require('./history-evidence');
const {
  captureView, checkReadResponse, isViewRead, pinRead, retiredView, sameView, viewParameters, viewScope,
} = require('./read-view');
const { createPageApi, eventPermalink, pageApiError } = require('./page-api');
const { decodeStaticReference } = require('../shared/static-reference');
const searchExcerpt = require('./search-excerpt');
const { groupPiBranches, piSessionTitle, piPreview } = require('./pi-branches');
const piEntryNavigation = createEvidenceNavigation();
let piBranchChooser = null;
let piHydratedUrl = '';
const piEntryReferences = new Map();
const piReadingHistoryOwner = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
const piReadingPositions = new Map();
let piReadingPositionId = 0;
const piNativeScrollRestoration = window.history.scrollRestoration;
const piHistoryTraversal = createHistoryTraversalGuard();
const evidenceNavigation = createEvidenceNavigation();
const pageViewNavigation = createEvidenceNavigation();
const pageViewTraversal = createHistoryTraversalGuard();
const pageViewHistoryOwner = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
const pageViewPositions = new Map();
let pageViewPositionId = 0;

const rendererApi = window.sessionRenderers;
const escapeHtml = rendererApi.escapeHtml;
const renderInspectorSections = rendererApi.renderInspectorSections;
const renderSections = rendererApi.renderSections;
const renderTimelineSections = rendererApi.renderTimelineSections;
const searchControls = window.sessionSearchControls;
const searchTargets = window.sessionSearchTargets;
const searchHighlighter = window.sessionSearchHighlighter;
const foldingApi = window.sessionFolding;
const i18n = window.sessionI18n;
const navigationApi = window.sessionNavigation;
const eventChipsApi = window.sessionEventChips;
const detailPresentationApi = window.sessionDetailPresentation;
const codeModePresentationContract = window.sessionCodeModePresentationContract;
const transitionSafety = require('./transition-safety');
const { JOB_POLL_INTERVAL_MS, isActiveJob, isRetriableJobError, jobMatchesOwner, nextJobRetryDelay } = require('./job-observation');
const isIntentionalAbort = transitionSafety.isIntentionalAbort;
const timelineEventStateApi = require('./timeline-event-state');
const timelineCardLifecycleApi = require('./timeline-card-lifecycle');
const timelineSearchBatchApi = require('./timeline-search-batch');
const trajectoryPresentationApi = require('./trajectory-presentation');
const {
  SEARCH_BATCH_KINDS,
  acceptTimelineSearchBatchPage,
  beginTimelineSearchBatchAttempt,
  createTimelineSearchBatch,
  failTimelineSearchBatchAttempt,
  retireTimelineSearchBatch,
  takeTimelineSearchBatchPublication,
  takeTimelineSearchPreloadSuccessor,
  timelineSearchBatchIdentityMatches,
  timelineSearchBatchSnapshot,
} = timelineSearchBatchApi;
const { sameProjectRoot } = require('../shared/project-root');
const { interpretProjectPath, PROJECT_PATH_VERSION } = require('../shared/project-path');
const { queryPagination } = require('../shared/query-pagination');
const { loadStaticTransport } = require('./static-transport');
const { STATIC_EXPORT_MARKER } = require('../shared/static-metadata');

const staticPage = Boolean(document.querySelector(`meta[name="${STATIC_EXPORT_MARKER}"]`));
let staticTransport = null;
let staticTransportProbe = null;
// Settle at the first view decision, without waiting for a user to pick a
// project or for Timeline and Detail to finish loading.
let completeInitialView;
const initialView = new Promise(resolve => { completeInitialView = resolve; });

function isTransportRevision(value) {
  return staticTransport ? value === staticTransport.config.dataVersion : Number.isSafeInteger(value);
}

async function initializeDataTransport() {
  staticTransportProbe ||= loadStaticTransport(document.baseURI);
  staticTransport = await staticTransportProbe;
  if (!staticTransport) throw Object.assign(new Error('Static export configuration is missing'), { code: 'STATIC_EXPORT_INVALID' });
  const { dataVersion, locales, title } = staticTransport.config;
  window.sessionAnalyzerStaticImagePrefix = `./data/${dataVersion}/`;
  if (title) document.title = title;
  document.documentElement.toggleAttribute('data-static-export-locales', locales.length > 1);
  for (const option of el.localeSelect?.options || []) option.hidden = !locales.includes(option.value);
}

const requestOwners = {
  timeline: transitionSafety.createRequestOwner(),
  sessions: transitionSafety.createRequestOwner(),
  projectResults: transitionSafety.createRequestOwner(),
  analysis: transitionSafety.createRequestOwner(),
  fileSuggestions: transitionSafety.createRequestOwner(),
  navigation: transitionSafety.createRequestOwner(),
  eventEnvelope: transitionSafety.createRequestOwner(),
  contextEventEnvelope: transitionSafety.createRequestOwner(),
  rawReferences: transitionSafety.createRequestOwner(),
  piOverview: transitionSafety.createRequestOwner(),
  piEntryActions: transitionSafety.createRequestOwner(),
  piBranchPages: transitionSafety.createRequestOwner(),
};
const paginationIntents = transitionSafety.createPaginationIntentState();
const detailRequestControllers = new Map();
const DETAIL_REQUEST_TRANSACTION = Symbol('detailRequestTransaction');
let nextObservedDetailRequestSerial = 1;
let nextObservedVisibleDetailScanSerial = 1;

const NAVIGATION_PAGE_LIMIT = 500;
const NAVIGATION_BACKGROUND_PAGE_HANDOFF_MS = 500;
const TIMELINE_AUTO_LOAD_SCROLL_THRESHOLD = 96;
const SEARCH_TARGET_PRELOAD_MIN = 5;
const SEARCH_TARGET_PRELOAD_MAX_PAGES = 3;
const FILE_SUGGESTION_LIMIT = 12;
const SEARCH_HIGHLIGHT_INPUT_DELAY_MS = 300;
const DETAIL_VIEW_ORIGIN_SEARCH = 'searchTransient';
const DETAIL_VIEW_ORIGIN_USER = 'userConfirmed';
const LEGACY_REPO_STORAGE_KEY = 'sessionAnalyzer.repoRoot';
const CUSTOM_PROFILES_KEY = 'sessionAnalyzer.customProfiles';
const preferenceStorage = require('./preference-storage');
const folds = require('./fold-preferences').createFoldPreferences(preferenceStorage);
const LOCALE_STORAGE_KEY = 'sessionAnalyzer.locale';
const DISPLAY_STATES = foldingApi.DISPLAY_STATES;
const CONDITION_DISPLAY_STATES = foldingApi.CONDITION_DISPLAY_STATES;
const EDITABLE_KIND_GROUPS = foldingApi.EDITABLE_KIND_GROUPS;
const CONDITION_DEFINITIONS = foldingApi.CONDITION_DEFINITIONS;
const normalizeRules = foldingApi.normalizeRules;
const evaluateDisplayStateFromRules = foldingApi.displayStateFromRules;
const inheritedCodeModeRequestState = foldingApi.inheritedCodeModeRequestState;
const inspectorChipValues = eventChipsApi.inspectorChipValues;
const rawRefsSubtitle = eventChipsApi.rawRefsSubtitle;
const KIND_LABELS = {
  user_message: 'User message',
  assistant_message: 'Assistant message',
  command: 'Command',
  read: 'Read',
  patch: 'Patch',
  mcp_call: 'MCP call',
  js_repl: 'JS REPL',
  agent_coordination: 'Subagent coordination',
  other_tool_call: 'Other tool call',
  external_tool_input: 'External tool input',
  code_mode_operation: 'Code Mode tool call',
  proposed_plan: 'Proposed plan',
  plan_update: 'Plan update',
  protocol: 'Protocol',
  error: 'Error',
  warning: 'Warning',
  abort: 'Turn aborted',
  rollback: 'Thread rollback',
  compaction: 'Context compaction',
  usage_limit_warning: 'Usage limit warning',
  subagent: 'Subagent activity',
  review: 'Review',
  reasoning: 'Reasoning',
  web_search: 'Web search',
  goal: 'Goal',
  hook: 'Hook',
  developer_message: 'Developer message',
  event: 'Event',
};
const LAYER_LABELS = {
  main: 'Main timeline',
  protocol: 'Protocol layer',
  raw: 'Raw records',
};
const NAVIGATION_CATEGORIES = navigationApi.NAVIGATION_CATEGORIES;
const initialTimelineEventState = timelineEventStateApi.createTimelineEventState();
const timelineCardLifecycle = timelineCardLifecycleApi.createTimelineCardLifecycle();

function browserLocale() {
  const saved = preferenceStorage.getItem(LOCALE_STORAGE_KEY);
  if (saved) return i18n.resolveLocale(saved);
  return i18n.resolveLocale(navigator.languages?.[0] || navigator.language || '');
}

function t(key, vars = {}) {
  return i18n.t(state?.locale || browserLocale(), 'ui', key, vars);
}

// Pi's indexed histories are branches; these counts do not deduplicate their
// shared entries into a count of source sessions.
function sessionCountLabel(count, unit = state.sourceKind === 'pi' ? 'branch' : 'session') {
  return t(unit === 'branch' ? (count === 1 ? 'piBranchCountOne' : 'piBranchCount') : 'sessionCount', { count });
}

// Discovery lists projects without indexing them, so its counts can include
// copies, replaced history or files that indexing then rejects.
function discoveredCountFact(project) {
  const count = Number(project.sessionCount || 0);
  const branches = project.sessionCountUnit === 'branch';
  if (!count || project.sessionCountKind !== 'estimate') {
    return `<span>${escapeHtml(sessionCountLabel(count, project.sessionCountUnit))}</span>`;
  }
  return `<span title="${escapeHtml(t('sessionCountEstimateHint'))}">${escapeHtml(t(branches ? 'branchCountEstimate' : 'sessionCountEstimate', { count }))}</span>`;
}

function displayStateLabel(value) {
  return i18n.displayStateLabel(value, state?.locale || browserLocale());
}

function statusLabel(value) {
  return i18n.statusLabel(value, state?.locale || browserLocale());
}

function searchStatusLabel(value) {
  return i18n.searchStatusLabel(value, state?.locale || browserLocale());
}

const state = {
  historyViewer: false,
  historyReferenceReady: false,
  historyEvidence: null,
  historyEvidencePending: false,
  historyBusyAction: null,
  pageEventHighlight: null,
  locale: browserLocale(),
  sourceKind: 'codex',
  sourceHome: '',
  sourceConfigs: {},
  projectPathVersion: 0,
  projectPathPolicyId: '',
  projectPath: null,
  projectPathRulesDraft: null,
  projectPathRulesDraftScope: '',
  projectPathRestorePaused: false,
  projectPathRulesRestoreAttempted: false,
  sourceOptions: [],
  supportedSources: [],
  projectDiscoveryLoading: false,
  pendingSourceAction: null,
  pendingSourceTarget: '',
  sourceDiagnostics: null,
  sourceAccess: null,
  // Sessions that the current index lacks because their sources were unreadable.
  unavailableSessions: null,
  // One of them was open during the refresh. Wait for the user to choose.
  unavailableSession: null,
  legacyRawLookup: null,
  legacyRawNoticeKey: '',
  legacyRawNoticeDismissedKey: '',
  failedProjectJob: null,
  sourceSwitchBusy: false,
  homeEditorDirty: false,
  sessions: [],
  expandedSessionGroups: new Set(),
  collapsedPiGroups: new Set(),
  projectResults: [],
  indexRevision: 0,
  readView: null,
  viewGeneration: 0,
  projectResultsRevision: 0,
  revisionRecovery: null,
  repoRoot: '',
  projects: [],
  projectChoices: null,
  projectSelected: false,
  selectingProject: false,
  analyzerDisabled: false,
  projectLoadingRoot: '',
  projectJobId: '',
  projectPollTimer: 0,
  projectObservation: null,
  projectRefreshJobId: '',
  projectRefreshPollTimer: 0,
  projectRefreshRequestId: 0,
  projectRefreshObservation: null,
  projectRefreshNoticeTimer: 0,
  projectRefreshing: false,
  refreshHistoryMayBeIncomplete: false,
  // Why the selected Session or its Timeline could not be read.
  sessionReadError: null,
  projectSummary: '',
  // Read errors that the state line reports, by the read that ends each one.
  readErrors: {},
  failedRefreshGeneration: 0,
  incompleteHistoryIds: new Set(),
  projectChooserRequestId: 0,
  projectReturning: false,
  sessionsRequestId: 0,
  projectSearchRequestId: 0,
  projectSearchDataContext: '',
  projectSearchTotal: 0,
  projectSearchEventTotal: 0,
  projectSearchSort: 'latest-match-desc',
  projectSearchLoading: false,
  projectSearchProgress: null,
  projectSearchPendingContext: '',
  projectReturnContext: null,
  readingHistory: [],
  readingNavigationId: 0,
  readingRestoration: null,
  pendingReturnReads: null,
  readingPositions: new Map(),
  eventSelectionIntentId: 0,
  inspectorNavigationSettlement: null,
  analysisRequestId: 0,
  deferredAnalysis: false,
  deferredAnalysisRequest: null,
  selectedSessionId: '',
  selectedEventId: '',
  offset: initialTimelineEventState.offset,
  limit: 150,
  timelineLoading: false,
  timelineRequestId: 0,
  timelineSearchBatchGeneration: 0,
  timelineSearchBatchInvocationId: 0,
  sessionsDataContext: '',
  timelineDataContext: initialTimelineEventState.timelineDataContext,
  sessionGrandTotal: 0,
  sessionTotal: 0,
  timelineTotal: 0,
  timelineSearchMatchCount: 0,
  timelineSearchEventCount: 0,
  currentEvents: initialTimelineEventState.currentEvents,
  currentEventsById: initialTimelineEventState.currentEventsById,
  navigationEventReveal: null,
  temporaryEventReveal: null,
  contextReveal: null,
  contextRevealPending: null,
  contextRevealRequestId: 0,
  contextParentCache: Object.create(null),
  fileSuggestions: [],
  fileSuggestionsContext: '',
  deferredFileSuggestions: false,
  fileSuggestionRequestId: 0,
  eventKinds: { main: [], protocol: [], raw: [] },
  sessionEventKinds: { main: [], protocol: [], raw: [] },
  codeModeRequests: [],
  sessionCodeModeRequests: [],
  profiles: [],
  builtinProfiles: [],
  customProfiles: readJsonStorage(CUSTOM_PROFILES_KEY, []),
  profileId: preferenceStorage.getItem('sessionAnalyzer.profile') || 'narrative',
  previousProfileBeforeMetric: '',
  previousLayerBeforeProtocol: '',
  dirtyProfileDecisionPending: null,
  profileDraft: null,
  layerId: preferenceStorage.getItem('sessionAnalyzer.layer') || 'main',
  mainPresentationId: 'timeline',
  trajectoryPresentationState: {
    context: '',
    expandedGroupIds: new Set(),
    zoom: 1,
    scrollLeft: 0,
  },
  trajectorySearchRefreshFrame: 0,
  detailCache: {},
  detailErrors: {},
  detailPending: {},
  detailCacheGeneration: 0,
  presentationRevisions: {
    localePresentationRevision: 0,
    foldingPresentationRevision: 0,
    overridesRevision: 0,
    navigationRevealRevision: 0,
    searchTransientRevision: 0,
    temporaryRevealRevision: 0,
    detailPresentationRevision: 0,
  },
  presentationRevisionOverflowed: false,
  detailViewportTimer: 0,
  detailView: { type: 'profileRules' },
  detailHistory: [],
  detailSelectionKey: '',
  navigationCategoryId: '',
  navigationCategoryManualId: '',
  navigationCache: { key: '', events: [], total: 0, pending: null },
  navigationLoadErrorKey: '',
  searchHighlight: { query: '', marks: [] },
  searchScope: 'session',
  searchQuery: '',
  searchFilters: { file: '', kind: '', status: '', codeModeRequest: '' },
  searchTargetRegistry: { key: '', targets: [], activeTargetId: '' },
  searchNavigation: { running: false, queue: [] },
  searchProgrammaticScroll: { active: false, timer: 0 },
  timelineUserPaginationIntent: null,
  timelineUserPaginationSettleTimer: 0,
  timelineUserPaginationCheckFrame: 0,
  timelineUserPaginationHasDownwardScroll: false,
  timelineLastScrollTop: 0,
  timelineScrollIntentId: 0,
  projectScrollbarPress: null,
  timelineReplacementRetry: null,
  searchHighlightTimer: 0,
  searchTargetPreload: { key: '', pages: 0, pending: false, exhausted: false },
  searchTransientExpansion: { key: '', eventIds: [] },
  searchStructureKey: '',
  searchSurfaceContexts: { sessions: '', timeline: '', detail: '' },
  mobileView: 'sessions',
};

const el = {
  topbar: document.querySelector('.topbar'),
  projectTitle: document.getElementById('projectTitle'),
  projectSwitchControl: document.getElementById('projectSwitchControl'),
  projectSwitchHint: document.querySelector('.projectSwitchHint'),
  stateLine: document.getElementById('stateLine'),
  projectRefreshBtn: document.getElementById('projectRefreshBtn'),
  projectRefreshStatus: document.getElementById('projectRefreshStatus'),
  searchInput: document.getElementById('searchInput'),
  searchScopeButtons: document.querySelectorAll('[data-search-scope]'),
  searchHudScope: document.getElementById('searchHudScope'),
  searchHudScopeValue: document.getElementById('searchHudScopeValue'),
  searchFilterBtn: document.getElementById('searchFilterBtn'),
  searchFilterCount: document.getElementById('searchFilterCount'),
  localeSelect: document.getElementById('localeSelect'),
  searchAssist: document.getElementById('searchAssist'),
  searchAssistClose: document.getElementById('searchAssistClose'),
  searchField: document.querySelector('.searchField'),
  searchLayerShortcut: document.getElementById('searchLayerShortcut'),
  searchLayerShortcutValue: document.getElementById('searchLayerShortcutValue'),
  searchLayerHint: document.getElementById('searchLayerHint'),
  searchFilterRows: document.getElementById('searchFilterRows'),
  searchMetricsPanel: document.getElementById('searchMetricsPanel'),
  searchResultsSection: document.getElementById('searchResultsSection'),
  searchAssistFooter: document.getElementById('searchAssistFooter'),
  searchClearAllBtn: document.getElementById('searchClearAllBtn'),
  searchEnterHint: document.getElementById('searchEnterHint'),
  searchKindLabel: document.getElementById('searchKindLabel'),
  searchKindSelect: document.getElementById('searchKindSelect'),
  searchStatusSelect: document.getElementById('searchStatusSelect'),
  searchFileInput: document.getElementById('searchFileInput'),
  searchFileSuggestions: document.getElementById('searchFileSuggestions'),
  topbarLayerGroup: document.getElementById('topbarLayerGroup'),
  topbarLayerLabel: document.getElementById('topbarLayerLabel'),
  topbarLayerScopeBadge: document.getElementById('topbarLayerScopeBadge'),
  topbarFoldGroup: document.getElementById('topbarFoldGroup'),
  topbarFoldLabel: document.getElementById('topbarFoldLabel'),
  topbarFoldStatusBadge: document.getElementById('topbarFoldStatusBadge'),
  profileRulesBtn: document.getElementById('profileRulesBtn'),
  profileSelect: document.getElementById('profileSelect'),
  layerSelect: document.getElementById('layerSelect'),
  mainPresentationControl: document.getElementById('mainPresentationControl'),
  mainPresentationButtons: document.querySelectorAll('[data-main-presentation]'),
  sortSelect: document.getElementById('sortSelect'),
  sessionList: document.getElementById('sessionList'),
  sessionHeader: document.getElementById('sessionHeader'),
  analysisPanel: document.getElementById('analysisPanel'),
  timeline: document.getElementById('timeline'),
  detail: document.getElementById('detail'),
  resetFoldsBtn: document.getElementById('resetFoldsBtn'),
  loadMoreBtn: document.getElementById('loadMoreBtn'),
  resultSummary: document.getElementById('resultSummary'),
  dirtyProfileDialog: document.getElementById('dirtyProfileDialog'),
  dirtyProfileCurrentName: document.getElementById('dirtyProfileCurrentName'),
  dirtyProfileSaveName: document.getElementById('dirtyProfileSaveName'),
  mobileViewButtons: document.querySelectorAll('button[data-mobile-view]'),
  projectChooser: document.getElementById('projectChooser'),
  projectStatus: document.getElementById('projectStatus'),
  projectProgress: document.getElementById('projectProgress'),
  projectCancelBtn: document.getElementById('projectCancelBtn'),
  projectPollRecovery: document.getElementById('projectPollRecovery'),
  projectList: document.getElementById('projectList'),
  projectChooserTitle: document.querySelector('.projectChooserHeader h2'),
  projectChooserDescription: document.querySelector('.projectChooserHeader p'),
  projectSourceSwitch: document.getElementById('projectSourceSwitch'),
  projectSourceKind: document.getElementById('projectSourceKind'),
  projectSourceHome: document.getElementById('projectSourceHome'),
  projectSourceAction: document.getElementById('projectSourceAction'),
  projectSourceChoices: document.getElementById('projectSourceChoices'),
  unavailableSessions: document.getElementById('unavailableSessions'),
  sourceDiagnostics: document.getElementById('sourceDiagnostics'),
  legacyRawNotice: document.getElementById('legacyRawNotice'),
  projectFailure: document.getElementById('projectFailure'),
  projectPathNotice: document.getElementById('projectPathNotice'),
  projectPathPolicyEditor: document.getElementById('projectPathPolicyEditor'),
  projectPathRulesList: document.getElementById('projectPathRulesList'),
  projectPathRuleScope: document.getElementById('projectPathRuleScope'),
  projectPathRulePath: document.getElementById('projectPathRulePath'),
  projectPathRuleInterpretation: document.getElementById('projectPathRuleInterpretation'),
  projectPathRuleAdd: document.getElementById('projectPathRuleAdd'),
  projectPathRuleApply: document.getElementById('projectPathRuleApply'),
  projectPathRuleError: document.getElementById('projectPathRuleError'),
  projectSourceCancel: document.getElementById('projectSourceCancel'),
  projectSourceConfirm: document.getElementById('projectSourceConfirm'),
  projectHomeEditor: document.getElementById('projectHomeEditor'),
  projectHomeFields: document.getElementById('projectHomeFields'),
  projectHomeApplyBtn: document.getElementById('projectHomeApplyBtn'),
  projectSourceError: document.getElementById('projectSourceError'),
};

function notifyTimelineLifecycleObserver(methodName, createPayload) {
  let observer;
  try {
    observer = globalThis.__sessionAnalyzerTimelineLifecycleObserver;
  } catch {
    return false;
  }
  return timelineCardLifecycleApi.notifyObserverSafely(observer, methodName, createPayload);
}

function timelineLifecycleObserverMethodIsCallable(methodName) {
  try {
    const observer = globalThis.__sessionAnalyzerTimelineLifecycleObserver;
    return typeof observer?.[methodName] === 'function';
  } catch {
    return false;
  }
}

function observedDetailRequestSerial(transaction) {
  if (!Object.hasOwn(transaction, 'observerSerial')) {
    transaction.observerSerial = nextObservedDetailRequestSerial;
    nextObservedDetailRequestSerial += 1;
  }
  return transaction.observerSerial;
}

function recordDetailRequestObservation(transaction, phase, fields = {}) {
  return notifyTimelineLifecycleObserver('recordDetailRequest', () => ({
    requestSerial: observedDetailRequestSerial(transaction),
    phase,
    requestCreated: phase === 'requestCreated',
    requestReused: phase === 'requestReused',
    acceptedMutation: fields.acceptedMutation || 'none',
    presentationSettlement: phase === 'presentationSettlement',
    settlementOutcome: fields.settlementOutcome || 'none',
    presentationErrorStage: fields.presentationErrorStage || 'none',
    acceptedStateReclassified: fields.acceptedStateReclassified === true,
    presentationFailed: fields.presentationFailed === true,
  }));
}

function recordDetailBodyObservation(transaction, createFields) {
  notifyTimelineLifecycleObserver('recordDetailBody', () => {
    const fields = createFields();
    return {
      requestSerial: observedDetailRequestSerial(transaction),
      eventClassification: fields.eventClassification,
      expanded: fields.expanded === true,
      bodyPresent: fields.bodyPresent === true,
      articleIdentityPreserved: fields.articleIdentityPreserved === true,
      contextSlotIdentityPreserved: fields.contextSlotIdentityPreserved === true,
      headerIdentityPreserved: fields.headerIdentityPreserved === true,
      toggleIdentityPreserved: fields.toggleIdentityPreserved === true,
      previewIdentityPreserved: fields.previewIdentityPreserved === true,
      footerIdentityPreserved: fields.footerIdentityPreserved === true,
    };
  });
}

function recordVisibleDetailScanObservation(fields) {
  notifyTimelineLifecycleObserver('recordVisibleDetailScan', () => ({
    scanSerial: nextObservedVisibleDetailScanSerial++,
    mountedArticleCount: fields.mountedArticleCount,
    candidateArticleCount: fields.candidateArticleCount,
    articleGeometryReadCount: fields.articleGeometryReadCount,
    scrollportGeometryReadCount: fields.scrollportGeometryReadCount,
    ensuredDetailCount: fields.ensuredDetailCount,
  }));
}

function advancePresentationRevision(field) {
  if (!Object.hasOwn(state.presentationRevisions, field)) {
    throw new Error(`Unknown presentation revision: ${field}`);
  }
  const next = timelineCardLifecycleApi.advanceMonotonicRevision(state.presentationRevisions[field]);
  state.presentationRevisions[field] = next.value;
  if (next.overflowed) state.presentationRevisionOverflowed = true;
  notifyTimelineLifecycleObserver('recordRevision', () => ({
    revisionKind: field,
    revisionValue: state.presentationRevisions[field],
    overflowed: state.presentationRevisionOverflowed,
  }));
}

function currentTimelinePresentationToken() {
  const revisions = state.presentationRevisions;
  return timelineCardLifecycleApi.capturePresentationToken({
    valid: !state.presentationRevisionOverflowed,
    localePresentationRevision: revisions.localePresentationRevision,
    foldingPresentationRevision: revisions.foldingPresentationRevision,
    overridesRevision: revisions.overridesRevision,
    navigationRevealRevision: revisions.navigationRevealRevision,
    searchTransientRevision: revisions.searchTransientRevision,
    temporaryRevealRevision: revisions.temporaryRevealRevision,
    detailPresentationRevision: revisions.detailPresentationRevision,
  });
}

function mountedCanonicalMainCardDescriptors(events = state.currentEvents) {
  const articlesById = new Map(
    [...el.timeline.querySelectorAll('.event[data-event-id]')]
      .map((articleNode) => [articleNode.dataset.eventId, articleNode]),
  );
  return events.map((event) => {
    const articleNode = articlesById.get(event.id);
    if (!articleNode) throw new Error('Mounted Main Timeline card parity failed');
    const candidateSlot = articleNode.previousElementSibling;
    const contextSlotNode = candidateSlot?.classList.contains('contextRevealSlot')
        && candidateSlot.dataset.contextSourceId === event.id
      ? candidateSlot
      : null;
    return { eventId: event.id, articleNode, contextSlotNode };
  });
}

function recordTimelineLifecycle(operation, mode, result) {
  notifyTimelineLifecycleObserver('recordLifecycle', () => ({
    operation,
    mode,
    ...result,
    ...timelineCardLifecycle.contentFreeObservation(),
  }));
}

function replaceTimelineRoot(markup, mode) {
  if (mode !== 'main' && mode !== 'non-main') {
    throw new Error(`Unknown Timeline root replacement mode: ${mode}`);
  }
  let retiredResult = null;
  if (mode === 'non-main') {
    retiredResult = timelineCardLifecycle.retireAll();
  }

  trajectoryPresentationApi.disposeTrajectoryPresentation(el.timeline);
  el.timeline.classList.remove('trajectoryPresentationRoot');
  el.timeline.innerHTML = markup;
  if (retiredResult) {
    recordTimelineLifecycle('replace', mode, retiredResult);
    return retiredResult;
  }
  try {
    const cards = mountedCanonicalMainCardDescriptors();
    const result = timelineCardLifecycle.reconcileMain({
      canonicalContext: state.timelineDataContext,
      presentationToken: currentTimelinePresentationToken(),
      cards,
    });
    recordTimelineLifecycle('replace', mode, result);
    return result;
  } catch (error) {
    const result = timelineCardLifecycle.retireAll();
    recordTimelineLifecycle('replace-failed', 'non-main', result);
    throw error;
  }
}

let profileInfoSlot = null;

function selectMobileView(view) {
  state.timelineScrollIntentId += 1;
  setMobileView(view);
}

function setMobileView(view, options = {}) {
  if (!['sessions', 'events', 'detail'].includes(view)) return;
  const changed = state.mobileView !== view;
  state.mobileView = view;
  document.body.dataset.mobileView = view;
  for (const button of el.mobileViewButtons) {
    const active = button.dataset.mobileView === view;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  if (view === 'events') queueVisibleDetailLoad();
  updateDetailViewChrome();
  if (changed && options.scroll !== false && window.matchMedia('(max-width: 760px)').matches) {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }
  syncProfileInfoSlot();
}

function updateDetailViewChrome() {
  document.body.dataset.detailView = state.detailView?.type || 'profileRules';
  syncTopbarReadingControls();
}

function setText(node, text) {
  if (node) node.textContent = text;
}

function setSelectOptionText(select, value, text) {
  const option = select ? [...select.options].find((item) => item.value === value) : null;
  if (option) option.textContent = text;
}

function applyStaticLocale() {
  window.sessionAnalyzerLocale = state.locale;
  document.documentElement.lang = state.locale;
  if (el.localeSelect) el.localeSelect.value = state.locale;
  document.querySelector('.localeControl .srOnly') && setText(document.querySelector('.localeControl .srOnly'), t('localeLabel'));
  if (el.localeSelect) el.localeSelect.setAttribute('aria-label', t('localeLabel'));
  if (!state.repoRoot && !state.projectLoadingRoot) setText(el.stateLine, t('stateLoading'));
  syncSearchScopeUi();
  document.querySelector('[data-search-match-controls]')?.setAttribute('title', t('searchMatchTitle'));
  document.querySelector('[data-search-match-nav="previous"]')?.setAttribute('aria-label', t('previousSearchMatch'));
  document.querySelector('[data-search-match-nav="previous"]')?.setAttribute('title', t('previousSearchMatch'));
  document.querySelector('[data-search-match-nav="next"]')?.setAttribute('aria-label', t('nextSearchMatch'));
  document.querySelector('[data-search-match-nav="next"]')?.setAttribute('title', t('nextSearchMatch'));
  setText(document.getElementById('searchAssistHeading'), t('searchParameters'));
  if (el.searchAssistClose) {
    el.searchAssistClose.setAttribute('aria-label', t('closeSearchOptions'));
    el.searchAssistClose.setAttribute('title', t('closeSearchOptions'));
  }
  setText(document.getElementById('searchScopeHeading'), t('searchScope'));
  setText(document.getElementById('searchLayerHeading'), t('layer'));
  setText(el.searchLayerHint, t('layerViewerContextHint'));
  renderStaticChrome();
  setText(el.topbarLayerLabel, t('layer'));
  setText(el.topbarFoldLabel, t('foldingShort'));
  setText(document.getElementById('searchFiltersHeading'), t('filters'));
  setText(document.getElementById('searchResultsHeading'), t('searchResultsBreakdown'));
  setText(el.searchClearAllBtn, t('clearAll'));
  el.searchClearAllBtn?.setAttribute('aria-label', t('clearAll'));
  el.searchClearAllBtn?.setAttribute('title', t('clearAllSearchTitle'));
  document.querySelector('[data-search-filter-row="file"] label') && setText(document.querySelector('[data-search-filter-row="file"] label'), t('touchedFileFilter'));
  document.querySelector('[data-search-filter-row="kind"] label') && setText(document.querySelector('[data-search-filter-row="kind"] label'), t('kind'));
  document.querySelector('[data-search-filter-row="status"] label') && setText(document.querySelector('[data-search-filter-row="status"] label'), t('status'));
  if (el.searchFileInput) el.searchFileInput.setAttribute('placeholder', t('anyFile'));
  setSelectOptionText(el.searchKindSelect, '', t('anyKind'));
  setSelectOptionText(el.searchStatusSelect, '', t('anyStatus'));
  document.getElementById('searchStatusGoalGroup')?.setAttribute('label', t('statusGroupGoalLifecycle'));
  document.getElementById('searchStatusExecutionGroup')?.setAttribute('label', t('statusGroupExecutionOutcome'));
  document.getElementById('searchStatusEventGroup')?.setAttribute('label', t('statusGroupEventLifecycle'));
  setSelectOptionText(el.searchStatusSelect, 'active', searchStatusLabel('active'));
  setSelectOptionText(el.searchStatusSelect, 'blocked', searchStatusLabel('blocked'));
  setSelectOptionText(el.searchStatusSelect, 'complete', searchStatusLabel('complete'));
  setSelectOptionText(el.searchStatusSelect, 'failed', searchStatusLabel('failed'));
  setSelectOptionText(el.searchStatusSelect, 'success', searchStatusLabel('success'));
  setSelectOptionText(el.searchStatusSelect, 'completed', searchStatusLabel('completed'));
  setSelectOptionText(el.layerSelect, 'main', t('mainTimeline'));
  setSelectOptionText(el.layerSelect, 'protocol', t('protocolLayer'));
  setSelectOptionText(el.layerSelect, 'raw', t('rawRecords'));
  if (el.mainPresentationControl) {
    el.mainPresentationControl.setAttribute('aria-label', t('mainPresentation'));
  }
  for (const button of el.mainPresentationButtons) {
    button.textContent = button.dataset.mainPresentation === 'trajectory'
      ? t('trajectoryPresentation')
      : t('timelinePresentation');
  }
  setSelectOptionText(el.sortSelect, 'updated-desc', t('updatedDesc'));
  setSelectOptionText(el.sortSelect, 'started-asc', t('startedAsc'));
  setSelectOptionText(el.sortSelect, 'events-desc', t('eventsDesc'));
  setSelectOptionText(el.sortSelect, 'failures-desc', t('failuresDesc'));
  setText(document.querySelector('.mobileViewTab[data-mobile-view="sessions"]'), t('sessions'));
  setText(document.querySelector('.mobileViewTab[data-mobile-view="events"]'), t('events'));
  setText(document.querySelector('.mobileViewTab[data-mobile-view="detail"]'), t('detail'));
  setText(el.resetFoldsBtn, t('resetFolds'));
  setText(el.loadMoreBtn, t('loadMore'));
  setText(document.querySelector('.projectChooserHeader h2'), t('selectProject'));
  setText(document.querySelector('.projectChooserHeader p'), t('chooseProject'));
  setText(el.projectCancelBtn, t('cancelIndexing'));
  renderProjectPollRecovery();
  setText(document.querySelector('#projectHomeEditor summary'), t('customHomeDirectories'));
  setText(document.querySelector('#projectPathPolicyEditor summary'), t('projectPathPolicy'));
  for (const key of ['projectPathPolicyHelp', 'projectPathRuleScopeLabel', 'projectPathRulePathLabel',
    'projectPathRuleInterpretationLabel', 'projectPathRulePathHelp', 'projectPathRuleWholeRoot', 'projectPathRuleClosesProject']) {
    setText(document.getElementById(key), t(key.replace(/Label$/, '')));
  }
  setSelectOptionText(el.projectPathRuleScope, 'container', t('projectPathRuleContainer'));
  setSelectOptionText(el.projectPathRuleScope, 'artifact', t('projectPathRuleArtifact'));
  setSelectOptionText(el.projectPathRuleInterpretation, 'unc', t('projectPathRuleUnc'));
  setSelectOptionText(el.projectPathRuleInterpretation, 'posix', t('projectPathRulePosix'));
  setText(el.projectPathRuleAdd, t('projectPathRuleAdd'));
  setText(el.projectPathRuleApply, t('projectPathRuleApply'));
  setText(el.projectHomeApplyBtn, t('applyHomeDirectories'));
  setText(el.projectSourceCancel, t('cancelSwitch'));
  setText(document.querySelector('.sessionsPane .sessionListHeader h2'), t('sessions'));
  setText(document.querySelector('.sortControl .srOnly'), t('sort'));
  if (el.projectRefreshBtn) {
    el.projectRefreshBtn.setAttribute('aria-label', t('reindexCurrentProject'));
    el.projectRefreshBtn.setAttribute('title', t('reindexCurrentProject'));
  }
  el.layerSelect?.setAttribute('aria-label', t('layer'));
  el.profileSelect?.setAttribute('aria-label', t('foldingStrategy'));
  setText(document.getElementById('dirtyProfileTitle'), t('dirtyProfileTitle'));
  setText(document.getElementById('dirtyProfileMessage'), t('dirtyProfileMessage'));
  setText(document.querySelector('.appDialogMeta dt'), t('currentStrategy'));
  setText(document.querySelector('.appDialogField span'), t('saveAs'));
  setText(document.querySelector('[data-dirty-profile-choice="save"]'), t('saveAndSwitch'));
  setText(document.querySelector('[data-dirty-profile-choice="discard"]'), t('discardAndSwitch'));
  setText(document.querySelector('[data-dirty-profile-choice="cancel"]'), t('cancel'));
  syncSearchAssistControls();
  renderSearchAssistChips();
  const sessionHeaderTitle = el.sessionHeader?.querySelector('h2');
  const sessionHeaderText = el.sessionHeader?.querySelector('p');
  if (!state.selectedSessionId) {
    setText(sessionHeaderTitle, t('chooseSession'));
    setText(sessionHeaderText, t('leftListFiltered'));
  }
  if (!state.selectedEventId && !el.detail?.querySelector('.detailView')) {
    const detailTitle = el.detail?.querySelector('h2');
    const detailText = el.detail?.querySelector('p');
    setText(detailTitle, t('eventDetail'));
    setText(detailText, t('clickTimelineEvent'));
  }
  renderSourceSwitch();
  updateProjectChooserHeader();
  updateProjectSwitchControl();
  syncMainPresentationUi();
  syncTopbarReadingControls();
}

function readJsonStorage(key, fallback) {
  try {
    const value = JSON.parse(preferenceStorage.getItem(key) || 'null');
    return value == null ? fallback : value;
  } catch {
    return fallback;
  }
}

function writeJsonStorage(key, value) {
  preferenceStorage.setItem(key, JSON.stringify(value));
}

function abortableDelay(ms, signal) {
  const abortError = () => (signal?.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
  if (signal?.aborted) return Promise.reject(abortError());
  if (!ms) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer = 0;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(abortError());
    }
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function api(path, options = {}) {
  const { preserveLocale, onProjectSearchProgress, readView, ...init } = options;
  const origin = state.readView;
  const view = readView || origin;
  let bound = false;
  const guard = () => {
    if (init.signal?.aborted || (bound && !readView && origin !== state.readView)) {
      // A response delivered after cancellation is stale. A fetch that
      // actually aborted never produced a response to classify.
      throw Object.assign(new DOMException('The reading view changed', 'AbortError'), { staleResponse: true });
    }
  };
  let requestPath = path;
  let paginationRequest = null;
  let historySessionId;
  const historyIds = state.incompleteHistoryIds;
  const refreshGeneration = state.failedRefreshGeneration;
  const method = String(init.method || 'GET').toUpperCase();
  if (method === 'GET') {
    const url = new URL(path, window.location.origin);
    bound = isViewRead(url.pathname);
    if (bound) {
      if (!view) return Promise.reject(retiredView());
      try { pinRead(url, view); } catch (error) { return Promise.reject(error); }
    }
    if (state.sourceKind === 'deepseek-harness') {
      const sessionPath = url.pathname.match(/^\/api\/sessions\/([^/]+)\//);
      if (sessionPath) historySessionId = decodeURIComponent(sessionPath[1]);
    }
    if (!preserveLocale || !url.searchParams.has('locale')) url.searchParams.set('locale', state.locale);
    if (/^\/api\/sessions\/[^/]+\/(timeline|file-activity)$/.test(url.pathname)) {
      paginationRequest = {
        ...queryPagination({ offset: url.searchParams.get('offset'), limit: url.searchParams.get('limit') },
          url.pathname.endsWith('/file-activity') ? 50 : 150,
          url.pathname.endsWith('/file-activity') ? 100 : 500),
        indexRevision: view.indexRevision,
      };
    }
    requestPath = `${url.pathname}${url.search}${url.hash}`;
  }
  if (options.body && typeof options.body !== 'string') {
    init.body = JSON.stringify(options.body);
    init.headers = { 'content-type': 'application/json', ...(options.headers || {}) };
  }
  const validatePage = (body) => {
    if (paginationRequest && (body.indexRevision !== paginationRequest.indexRevision
        || body.offset !== paginationRequest.offset || body.limit !== paginationRequest.limit)) {
      const error = new Error('Timeline or file activity page changed; reload and retry');
      error.status = 409;
      error.code = body.indexRevision !== paginationRequest.indexRevision
        ? 'INDEX_REVISION_RETIRED' : 'INVALID_PAGINATION_RESPONSE';
      throw error;
    }
    return body;
  };
  if (staticTransport) return staticTransport.request(requestPath, { ...init, onProjectSearchProgress }).then(validatePage);
  const request = (allowRetry) => fetch(requestPath, init).then(async (res) => {
    let body;
    try {
      body = await res.json();
    } catch (error) {
      // A truncated success body still failed at the HTTP read boundary.
      error.status = res.status;
      throw error;
    }
    guard();
    if (!res.ok) {
      if (allowRetry
          && method === 'GET'
          && res.status === 503
          && body?.code === 'MATERIALIZATION_BUSY') {
        const retryAfterHeader = res.headers.get('retry-after');
        const retryAfter = retryAfterHeader && retryAfterHeader.trim()
          ? Number(retryAfterHeader)
          : Number.NaN;
        const delayMs = Number.isFinite(retryAfter)
          ? Math.max(0, Math.min(5, retryAfter)) * 1000
          : 1000;
        await abortableDelay(delayMs, init.signal);
        guard();
        return request(false);
      }
      const error = new Error(body?.error || `HTTP ${res.status}`);
      error.status = res.status;
      error.code = body?.code;
      error.reason = body?.reason;
      // The response may have crossed a blocked replacement without a revision change.
      if (isIndexedSourceStaleError(error) && allowRetry && method === 'GET'
          && refreshGeneration !== state.failedRefreshGeneration && !init.signal?.aborted) return request(false);
      error.message = readFailureMessage(error);
      error.details = body?.details;
      error.sessionFallback = body?.sessionFallback;
      throw error;
    }
    if (bound) checkReadResponse(res, body, view);
    validatePage(body);
    // A cached timeline, a Detail request or a Raw read can be the first
    // response to report that this Session's source has become uncertain.
    if (historySessionId && !readView && historyIds === state.incompleteHistoryIds && !init.signal?.aborted
        && (res.headers.get('X-Session-History-Incomplete') === '1'
          || body?.historyMayBeIncomplete === true || body?.session?.historyMayBeIncomplete === true)) {
      noteIncompleteHistory(historySessionId);
    }
    return body;
  });
  return request(true).catch(async error => {
    if (isIntentionalAbort(error)) throw error;
    guard();
    // Page API callers receive typed failures. Interactive reads retire as
    // one unit, including Detail, Raw and navigation with their own handlers.
    if (bound && !readView && error.code === 'SNAPSHOT_ID_REQUIRED') {
      requireExplicitReload(t('snapshotUpgradeRequired'));
      throw new DOMException('Unverified snapshot', 'AbortError');
    }
    if (bound && !readView && isRetiredIndexRevisionError(error) && await recoverRetiredIndexRevision(error)) {
      throw new DOMException('The reading view was retired', 'AbortError');
    }
    throw error;
  });
}

function debounce(fn, ms) {
  let timer = 0;
  const debounced = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
  debounced.cancel = () => {
    clearTimeout(timer);
    timer = 0;
  };
  return debounced;
}

function fmtDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

const LOCALE_DATE_TIME_OPTIONS = { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' };
const LOCALE_DATE_TIME_FORMATTER = new Intl.DateTimeFormat(undefined, LOCALE_DATE_TIME_OPTIONS);
const TIME_OF_DAY_PARTS = new Set(['hour', 'minute', 'second', 'dayPeriod']);

// Same text as fmtDate, but keeps the time of day on one line when the label wraps.
function fmtDateHtml(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return escapeHtml(value);
  const parts = LOCALE_DATE_TIME_FORMATTER.formatToParts(date);
  const text = date.toLocaleString();
  const split = parts.findIndex((part) => TIME_OF_DAY_PARTS.has(part.type));
  const join = (list) => list.map((part) => part.value).join('');
  if (split <= 0 || join(parts) !== text) return escapeHtml(text);
  return `${escapeHtml(join(parts.slice(0, split)))}<span class="timeOfDay">${escapeHtml(join(parts.slice(split)))}</span>`;
}

function projectName(repoRoot) {
  const text = String(repoRoot || '').replace(/[\\/]+$/, '');
  if (!text) return t('selectProject');
  return text.split(/[\\/]/).filter(Boolean).pop() || text;
}

function setProjectHeader(repoRoot, summary, status = repoRoot ? 'ready' : 'idle') {
  updateProjectSwitchControl({ displayRoot: repoRoot, returnRoot: state.repoRoot });
  if (!el.stateLine) return;
  state.projectSummary = summary;
  state.readErrors = {};
  el.stateLine.textContent = summary || '';
  el.stateLine.title = summary || '';
  el.stateLine.dataset.state = status;
}

// A static export has no project chooser or reindexing. The publisher can
// supply a header label and a link back to its own page.
function renderStaticChrome() {
  const chrome = state.staticChrome;
  if (chrome) document.body.dataset.staticExport = 'true';
  else delete document.body.dataset.staticExport;
  let link = document.getElementById('staticHomeLink');
  if (!chrome?.home) {
    link?.remove();
    return;
  }
  if (!link) {
    link = document.createElement('a');
    link.id = 'staticHomeLink';
    link.className = 'staticHomeLink';
    document.querySelector('.projectHeader')?.prepend(link);
  }
  link.href = chrome.home.url;
  link.textContent = `← ${chrome.home.label || t('staticHome')}`;
  link.title = t('staticHomeTitle');
}

function updateProjectChrome(options = {}) {
  if (el.topbar) el.topbar.hidden = Boolean(state.projectLoadingRoot);
  updateProjectChooserHeader();
  updateProjectSwitchControl(options);
  updateProjectRefreshControl();
}

function updateProjectChooserHeader() {
  if (!el.projectChooserTitle || !el.projectChooserDescription) return;
  if (state.projectLoadingRoot) {
    el.projectChooserTitle.textContent = t('openingProject', { name: projectName(state.projectLoadingRoot) });
    el.projectChooserDescription.textContent = t('indexingProject');
  } else {
    el.projectChooserTitle.textContent = t('selectProject');
    el.projectChooserDescription.textContent = t('chooseProject');
  }
}

function sourceConfigBusy() {
  return Boolean(
    state.projectLoadingRoot
    || state.projectJobId
    || state.projectRefreshing
    || state.projectRefreshJobId
    || state.projectReturning
    || state.sourceSwitchBusy,
  );
}

function renderSourceSwitch() {
  renderSourceDiagnostics();
  renderProjectFailure();
  if (!el.projectSourceSwitch) return;
  const sourceKinds = supportedSourceKindsForUi();
  const hasConfig = Boolean(state.sourceHome || sourceKinds.length);
  el.projectSourceSwitch.hidden = !state.selectingProject || !hasConfig;
  if (el.projectSourceSwitch.hidden) return;
  const configBusy = sourceConfigBusy();
  el.projectSourceSwitch.dataset.source = state.sourceKind;
  el.projectSourceSwitch.dataset.pending = state.pendingSourceAction || '';
  const targetLabel = sourceKindLabel(state.pendingSourceTarget);
  const emptyState = !state.projects.length && !state.projectLoadingRoot && !state.projectDiscoveryLoading;
  if (el.projectSourceKind) {
    el.projectSourceKind.textContent = emptyState
      ? t('chooseTranscriptSource')
      : `${t('transcriptSource')}: ${sourceKindLabel(state.sourceKind)}`;
    const summary = el.projectSourceKind.parentElement;
    if (summary) {
      if (emptyState) summary.setAttribute('data-empty', 'true');
      else summary.removeAttribute('data-empty');
    }
  }
  if (el.projectSourceHome) {
    el.projectSourceHome.textContent = state.sourceHome;
  }
  if (el.projectSourceChoices) {
    el.projectSourceChoices.setAttribute('aria-label', t('transcriptSource'));
    el.projectSourceChoices.innerHTML = sourceKinds.map((kind) => `<button type="button" class="ghostBtn" data-source-choice="${escapeHtml(kind)}" aria-pressed="${kind === state.sourceKind}"${configBusy ? ' disabled' : ''}>${escapeHtml(sourceKindLabel(kind))}</button>`).join('');
  }
  if (el.projectSourceAction) {
    el.projectSourceAction.hidden = !state.pendingSourceAction;
    el.projectSourceAction.textContent = state.pendingSourceAction === 'switch'
      ? t('confirmSwitchToSource', { source: targetLabel })
      : t('confirmHomeChange');
    el.projectSourceAction.disabled = configBusy;
  }
  if (el.projectSourceCancel) {
    el.projectSourceCancel.hidden = !state.pendingSourceAction;
    el.projectSourceCancel.disabled = configBusy;
  }
  if (el.projectSourceConfirm) {
    let confirmText = state.pendingSourceAction === 'switch' && state.repoRoot
      ? t('switchClosesProject', { source: targetLabel, root: state.repoRoot })
      : state.pendingSourceAction === 'home' && state.repoRoot
        ? t('homeChangeClosesProject', { root: state.repoRoot })
        : '';
    if (state.pendingSourceAction === 'switch' && state.homeEditorDirty) {
      confirmText += `${confirmText ? ' ' : ''}${t('switchAppliesDraft', { source: targetLabel })}`;
    }
    el.projectSourceConfirm.textContent = confirmText;
    el.projectSourceConfirm.hidden = !confirmText;
  }
  const preserveHomeInputs = state.pendingSourceAction === 'home' || state.homeEditorDirty;
  renderHomeFields({ configBusy, preserveHomeInputs, sourceKinds });
  if (el.projectHomeApplyBtn) el.projectHomeApplyBtn.disabled = configBusy;
  renderProjectPathPolicyEditor(configBusy);
}

function projectHasLegacyAssumption(project) {
  return project?.projectPath?.legacyAssumption === true || project?.legacyAssumption === true;
}

function renderProjectPathNotice() {
  if (!el.projectPathNotice) return;
  const legacy = state.projects.some(projectHasLegacyAssumption);
  el.projectPathNotice.hidden = !state.projectPathRestorePaused && !legacy;
  el.projectPathNotice.textContent = state.projectPathRestorePaused
    ? t('projectPathRestorePaused') : legacy ? t('projectPathLegacyNotice') : '';
}

function renderProjectPathPolicyEditor(configBusy = sourceConfigBusy()) {
  renderProjectPathNotice();
  if (!el.projectPathPolicyEditor) return;
  const scope = JSON.stringify([state.sourceKind, state.sourceHome, state.projectPathPolicyId]);
  if (state.projectPathRulesDraftScope !== scope) {
    state.projectPathRulesDraftScope = scope;
    state.projectPathRulesDraft = structuredClone(state.sourceConfigs[state.sourceKind]?.projectPathRules || []);
  }
  setText(document.getElementById('projectPathPolicySource'), t('projectPathPolicySource', { source: sourceKindLabel(state.sourceKind), home: state.sourceHome }));
  const closeNotice = document.getElementById('projectPathRuleClosesProject');
  if (closeNotice) closeNotice.hidden = !state.repoRoot;
  if (el.projectPathRulesList) {
    const rules = state.projectPathRulesDraft || [];
    el.projectPathRulesList.innerHTML = rules.length ? rules.map((rule, index) => `<div class="projectPathRule">
      <span>${escapeHtml(t(rule.scope === 'artifact' ? 'projectPathRuleArtifact' : 'projectPathRuleContainer'))}</span>
      <code class="projectPathRulePath">${escapeHtml(rule.path)}</code>
      <span>${escapeHtml(t(rule.interpretation === 'unc' ? 'projectPathRuleUnc' : 'projectPathRulePosix'))}</span>
      <button type="button" class="smallBtn" data-path-rule-remove="${index}"${configBusy ? ' disabled' : ''}>${escapeHtml(t('projectPathRuleRemove'))}</button>
    </div>`).join('') : `<p>${escapeHtml(t('projectPathRuleEmpty'))}</p>`;
  }
  for (const control of [el.projectPathRuleScope, el.projectPathRulePath, el.projectPathRuleInterpretation,
    el.projectPathRuleAdd, el.projectPathRuleApply]) if (control) control.disabled = configBusy || state.historyViewer;
}

function addProjectPathRule() {
  const path = el.projectPathRulePath?.value || '';
  if (!path) {
    if (el.projectPathRuleError) el.projectPathRuleError.textContent = t('projectPathRuleRequired');
    el.projectPathRulePath?.focus();
    return false;
  }
  const rule = { scope: el.projectPathRuleScope.value, path, interpretation: el.projectPathRuleInterpretation.value };
  if (path.includes('\u0000') || !['artifact', 'container'].includes(rule.scope) || !['unc', 'posix'].includes(rule.interpretation)) {
    if (el.projectPathRuleError) el.projectPathRuleError.textContent = t('projectPathRuleInvalid');
    return false;
  }
  state.projectPathRulesDraft ||= [];
  if (!state.projectPathRulesDraft.some((entry) => JSON.stringify(entry) === JSON.stringify(rule))) state.projectPathRulesDraft.push(rule);
  el.projectPathRulePath.value = '';
  if (el.projectPathRuleError) el.projectPathRuleError.textContent = '';
  renderProjectPathPolicyEditor();
  return true;
}

async function applyProjectPathRules() {
  if (sourceConfigBusy()) return;
  const previousPolicy = state.projectPathPolicyId;
  if (el.projectPathRulePath?.value && !addProjectPathRule()) return;
  const config = { home: state.sourceHome, projectPathRules: structuredClone(state.projectPathRulesDraft || []) };
  invalidateProjectDiscovery();
  if (el.projectPathRuleError) el.projectPathRuleError.textContent = '';
  try {
    const result = await commitSourceConfig(state.sourceKind, null, { [state.sourceKind]: config });
    applyAuthoritativeSourceMutationState(result);
    state.projectPathRulesDraftScope = '';
    state.projectPathRestorePaused = previousPolicy !== state.projectPathPolicyId && Boolean(readLastSelectedRepo(state.sourceKind));
    await refreshProjectList();
  } catch (error) {
    if (el.projectPathRuleError) el.projectPathRuleError.textContent = error.message || String(error);
  }
}

function renderHomeFields({ configBusy = false, preserveHomeInputs = false, sourceKinds = supportedSourceKindsForUi() } = {}) {
  if (!el.projectHomeFields) return;
  const currentHomes = readHomeDraft();
  const fields = [...el.projectHomeFields.children];
  if (fields.length === sourceKinds.length && fields.every((field, i) => field.dataset.sourceHomeField === sourceKinds[i])) {
    for (const field of fields) {
      const kind = field.dataset.sourceHomeField;
      const input = field.querySelector('input');
      field.querySelector('[data-source-home-label]').textContent = sourceHomeLabel(kind);
      if (!preserveHomeInputs) {
        const home = sourceHomeFor(kind);
        if (input.value !== home) input.value = home;
      }
      input.disabled = configBusy;
    }
    return;
  }
  el.projectHomeFields.innerHTML = sourceKinds.map((kind) => {
    const currentHome = preserveHomeInputs && Object.hasOwn(currentHomes, kind)
      ? currentHomes[kind]
      : sourceHomeFor(kind);
    return `<label class="projectHomeField" data-source-home-field="${escapeHtml(kind)}">
      <span data-source-home-label="${escapeHtml(kind)}">${escapeHtml(sourceHomeLabel(kind))}</span>
      <input id="${escapeHtml(sourceHomeInputId(kind))}" data-source-home="${escapeHtml(kind)}" type="text" autocomplete="off" spellcheck="false" value="${escapeHtml(currentHome)}"${configBusy ? ' disabled' : ''}>
    </label>`;
  }).join('');
}

function clearSourceError() {
  if (el.projectSourceError) el.projectSourceError.textContent = '';
}

// Discovery diagnostics, failed index jobs and read requests carry the same
// machine codes. Keep recovery guidance consistent across those surfaces.
const sourceFailureKeys = {
  SOURCE_ROOT_UNREADABLE: 'sourceRootUnreadable',
  DEEPSEEK_STORAGE_INVALID: 'sourceStorageInvalid',
  DEEPSEEK_FORMAT_VERSION_UNSUPPORTED: 'sourceFormatUnsupported',
  DEEPSEEK_SCHEMA_UNSUPPORTED: 'deepseekSchemaUnsupported',
  DEEPSEEK_HISTORY_INCOMPLETE: 'deepseekHistoryIncomplete',
  DEEPSEEK_ZSTD_UNAVAILABLE: 'sourceZstdUnavailable',
  DEEPSEEK_SOURCE_BUSY: 'sourceBusy',
  DEEPSEEK_DISK_FULL: 'sourceDatabaseDiskFull',
  DEEPSEEK_PERMISSION_DENIED: 'sourceDatabasePermission',
  DEEPSEEK_SQLITE_UNAVAILABLE: 'sourceSqliteUnavailable',
  DEEPSEEK_SOURCE_UNREADABLE: 'sourceDatabaseUnreadable',
  OPENCODE_DISK_FULL: 'sourceDatabaseDiskFull',
  OPENCODE_PERMISSION_DENIED: 'sourceDatabasePermission',
  OPENCODE_SQLITE_UNAVAILABLE: 'sourceSqliteUnavailable',
  OPENCODE_SOURCE_UNREADABLE: 'sourceDatabaseUnreadable',
  OPENCODE_DATABASE_NOT_FOUND: 'sourceDatabaseNotFound',
  OPENCODE_DATABASE_INVALID: 'sourceDatabaseInvalid',
  OPENCODE_DATA_INVALID: 'sourceStorageInvalid',
  OPENCODE_SCHEMA_UNSUPPORTED: 'sourceDatabaseSchema',
  OPENCODE_DATABASE_BUSY: 'sourceDatabaseBusy',
  OPENCODE_CAPTURE_LIMIT: 'sourceCaptureLimit',
  OPENCODE_BUDGET_EXCEEDED: 'sourceCaptureLimit',
  REFRESH_SESSIONS_UNVERIFIED: 'refreshSessionsUnverified',
  REFRESH_SOURCE_UNAVAILABLE: 'refreshSourceUnavailable',
  STALE_REFERENCE: 'historyReferenceStale',
};

function sourceFailureMessage(code, fallback, values) {
  return Object.hasOwn(sourceFailureKeys, code) ? t(sourceFailureKeys[code], values) : fallback;
}

function projectFailureMessage(job) {
  return sourceFailureMessage(job.errorCode, job.error || t('indexingFailed'), { count: job.unavailableSessions?.totalCount });
}

const unavailableReasonKeys = {
  busy: 'unavailableReasonBusy',
  permission_denied: 'unavailableReasonDenied',
  unreadable: 'unavailableReasonUnreadable',
  dependency_unverified: 'unavailableReasonDependency',
  ownership_unverified: 'unavailableReasonOwnership',
};

function unavailableReason(reason) {
  return t(unavailableReasonKeys[reason] || 'unavailableReasonUnreadable');
}

function unavailableSessionItems(sessions) {
  return sessions.map(({ id, reason }) => `<li><code>${escapeHtml(id)}</code> · ${escapeHtml(unavailableReason(reason))}</li>`).join('');
}

function renderUnavailableSessions() {
  if (!el.unavailableSessions) return;
  const unavailable = state.unavailableSessions;
  const open = el.unavailableSessions.querySelector('details')?.open;
  el.unavailableSessions.hidden = !unavailable;
  if (!unavailable) {
    el.unavailableSessions.replaceChildren();
    return;
  }
  const reasons = Object.entries(unavailable.counts)
    .map(([reason, count]) => `<li>${escapeHtml(unavailableReason(reason))} (${escapeHtml(count)})</li>`).join('');
  const sessions = unavailableSessionItems(unavailable.sessions);
  const rest = unavailable.totalCount - unavailable.sessions.length;
  el.unavailableSessions.innerHTML = `<details${open ? ' open' : ''}><summary><strong>${escapeHtml(t('unavailableSessionsTitle', { count: unavailable.totalCount }))}</strong> · ${escapeHtml(t('unavailableSessionsCompact'))}</summary><p>${escapeHtml(t('unavailableSessionsHelp'))}</p><ul>${reasons}</ul><h4>${escapeHtml(t('unavailableSessionsList'))}</h4><ul>${sessions}</ul>${rest > 0 ? `<button type="button" class="smallBtn" data-more-unavailable-sessions>${escapeHtml(t('unavailableSessionsMore', { count: rest }))}</button>` : ''}</details>`;
}

async function showMoreUnavailableSessions() {
  const unavailable = state.unavailableSessions;
  const page = await api(`/api/unavailable-sessions?offset=${unavailable.sessions.length}&limit=100`);
  if (unavailable !== state.unavailableSessions) return;
  unavailable.sessions.push(...page.items);
  renderUnavailableSessions();
  (el.unavailableSessions.querySelector('[data-more-unavailable-sessions]')
    || el.unavailableSessions.querySelector('summary')).focus();
}

// Explain why the new list lacks the Session that was open.
async function unavailableSelection(sessions) {
  const { selectedSessionId: sessionId, unavailableSessions } = state;
  if (!sessionId || !unavailableSessions || sessions.some(({ id }) => id === sessionId)) return null;
  return unavailableSessions.sessions.find(({ id }) => id === sessionId)
    || (await api(`/api/unavailable-sessions?sessionId=${encodeURIComponent(sessionId)}`)).items[0] || null;
}

// The Session that was open when a refresh could no longer read its source.
function heldSession() {
  return state.selectedSessionId ? null : state.unavailableSession;
}

function renderSourceDiagnostics() {
  if (!el.sourceDiagnostics) return;
  const diagnostics = state.sourceDiagnostics;
  el.sourceDiagnostics.hidden = !diagnostics?.totalCount;
  if (el.sourceDiagnostics.hidden) {
    el.sourceDiagnostics.innerHTML = '';
    return;
  }
  const explanations = {
    ...sourceFailureKeys,
    EBUSY: 'sourceBusy',
    EACCES: 'sourceFileDenied',
    EPERM: 'sourceFileDenied',
    SOURCE_ROOT_NOT_FOUND: 'sourceRootNotFound',
    SOURCE_ROOT_NOT_DIRECTORY: 'sourceRootNotDirectory',
    CODEX_CURRENT_ROLLOUT_UNAVAILABLE: 'codexRolloutDatabaseUnavailable',
    CODEX_HISTORY_HEAD_INFERRED: 'codexRolloutInferred',
    CODEX_CURRENT_ROLLOUT_INVALID: 'codexRolloutPointerInvalid',
    CODEX_HISTORY_CURRENT_PATH_UNRESOLVED: 'codexRolloutPathUnresolved',
    CLAUDE_SESSION_ID_INVALID: 'claudeSessionIdInvalid',
    CLAUDE_SESSION_ID_AMBIGUOUS: 'claudeSessionIdAmbiguous',
    DEEPSEEK_SESSION_ID_AMBIGUOUS: 'deepseekSessionIdAmbiguous',
    PI_SESSION_ID_AMBIGUOUS: 'piSessionIdAmbiguous',
    PROJECT_PATH_LEGACY_ASSUMPTION: 'projectPathLegacyBadge',
    PROJECT_PATH_NAMESPACE_COMPATIBILITY: 'projectPathNamespaceCompatibility',
    PROJECT_PATH_CONFLICT: 'projectPathConflict',
    PROJECT_PATH_UNSUPPORTED: 'projectPathUnsupported',
  };
  const pathOnly = Object.keys(diagnostics.counts || {}).length > 0
    && Object.keys(diagnostics.counts).every((code) => code.startsWith('PROJECT_PATH_'));
  const source = sourceKindLabel(state.sourceKind);
  const fallback = state.sourceKind === 'opencode' ? 'sourceDatabaseUnreadable' : 'sourceUnreadable';
  const counts = Object.entries(diagnostics.counts || {}).map(([code, count]) => (
    `<li>${escapeHtml(t(explanations[code] || fallback, { source }))} (${escapeHtml(count)})</li>`
  )).join('');
  const samples = (diagnostics.samples || []).slice(0, 20).map((sample) => (
    `<li><code>${escapeHtml(sample.path || '')}</code><p>${escapeHtml(sample.message || sample.code || '')}</p></li>`
  )).join('');
  el.sourceDiagnostics.innerHTML = `<details><summary><strong>${escapeHtml(t(pathOnly ? 'projectPathDiagnosticsTitle' : 'sourceDiagnosticsTitle', { count: diagnostics.totalCount }))}</strong> · ${escapeHtml(t(pathOnly ? 'projectPathDiagnosticsCompact' : 'sourceDiagnosticsCompact'))}</summary><p>${escapeHtml(t(pathOnly ? 'projectPathDiagnostics' : state.sourceKind === 'opencode' ? 'sourceDatabaseUnreadable' : 'sourceDiagnosticsPartial'))}</p><ul>${counts}</ul><h4>${escapeHtml(t('sourceDiagnosticsDetails'))}</h4><ul>${samples}</ul>${diagnostics.truncatedCount ? `<p>${escapeHtml(t('sourceDiagnosticsTruncated', { count: diagnostics.truncatedCount }))}</p>` : ''}</details>`;
}

function renderLegacyRawNotice() {
  if (!el.legacyRawNotice) return;
  const visible = state.legacyRawLookup?.status === 'unavailable'
    && state.legacyRawNoticeDismissedKey !== state.legacyRawNoticeKey;
  el.legacyRawNotice.hidden = !visible;
  el.legacyRawNotice.innerHTML = visible
    ? `<p>${escapeHtml(t('legacyRawLookupUnavailable'))}</p><button type="button" class="smallBtn" data-dismiss-legacy-raw>${escapeHtml(t('dismiss'))}</button>`
    : '';
}

function renderProjectFailure() {
  if (!el.projectFailure) return;
  const job = state.failedProjectJob;
  el.projectFailure.hidden = !job;
  if (!job) {
    el.projectFailure.innerHTML = '';
    return;
  }
  el.projectFailure.innerHTML = `<strong>${escapeHtml(t('projectStartupFailed'))}</strong><p>${escapeHtml(job.repoRoot || '')}</p><p>${escapeHtml(projectFailureMessage(job))}</p><button type="button" class="ghostBtn" data-project-retry${sourceConfigBusy() ? ' disabled' : ''}>${escapeHtml(t('retryProject'))}</button> <button type="button" class="ghostBtn" data-project-config${sourceConfigBusy() ? ' disabled' : ''}>${escapeHtml(t('changeSourceConfiguration'))}</button>`;
}

async function showFailedProjectJob(job) {
  resetProjectObservation();
  clearProjectPollTimer();
  state.failedProjectJob = job;
  state.projectJobId = '';
  state.projectLoadingRoot = '';
  setProjectMode(true);
  renderProjectFailure();
  await showProjectChooser({ autoRestore: false });
  renderProjectFailure();
}

function clearSubmittedHomeDraft(homes) {
  if (!homes) return;
  const currentHomes = readHomeDraft();
  const matches = supportedSourceKindsForUi().every((kind) => (
    normalizeHomePathForCompare(currentHomes[kind]) === normalizeHomePathForCompare(homes[kind])
  ));
  if (matches) {
    state.homeEditorDirty = false;
  }
}

function validateHomePaths(homes) {
  const sourceKinds = supportedSourceKindsForUi();
  let errorKey = '';
  if (!sourceKinds.length || sourceKinds.some((kind) => !String(homes?.[kind] || '').trim())) {
    errorKey = 'homePathsRequired';
  } else {
    const serverPathKind = absoluteHomePathKind(state.sourceHome)
      || sourceKinds.map((kind) => absoluteHomePathKind(sourceHomeFor(kind))).find(Boolean);
    if (!serverPathKind
        || sourceKinds.some((kind) => absoluteHomePathKind(homes[kind]) !== serverPathKind)) {
      errorKey = 'homePathsAbsolute';
    }
  }
  if (!errorKey) return true;
  if (el.projectSourceError) el.projectSourceError.textContent = t(errorKey);
  renderSourceSwitch();
  return false;
}

function projectPathRulesKey(rules, home) {
  const win = absoluteHomePathKind(home) === 'win32';
  return JSON.stringify((rules || []).map((rule) => {
    const absolute = win ? /^(?:[A-Za-z]:[\\/]|[\\/]{2})/.test(rule.path) : rule.path.startsWith('/');
    let path = absolute ? rule.path : `${home}${win ? '\\' : '/'}${rule.path}`;
    if (win && path.startsWith('//')) path = path.replace(/\//g, '\\');
    return [rule.scope, normalizeHomePathForCompare(path, { preserveWhitespace: true }), rule.interpretation];
  }).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
}

function sourceConfigMatchesMutation(payload, source, homes, configs) {
  if (payload?.sourceKind !== source) return false;
  if (configs && !Object.entries(configs).every(([kind, config]) => (
    projectPathHomeKey(sourceHomeFromPayload(payload, kind)) === projectPathHomeKey(config.home)
    && (!Object.hasOwn(config, 'projectPathRules')
      || projectPathRulesKey(payload.sourceConfigs?.[kind]?.projectPathRules, config.home)
        === projectPathRulesKey(config.projectPathRules, config.home))
  ))) return false;
  return !homes || supportedSourceKindsForUi().every((kind) => (
    normalizeHomePathForCompare(sourceHomeFromPayload(payload, kind))
      === normalizeHomePathForCompare(homes[kind])
  ));
}

function applyAuthoritativeSourceMutationState(payload) {
  const selectedState = payload?.currentState?.projectSelected ? payload.currentState : null;
  const result = selectedState
    ? { ...payload, projectSelected: true, repoRoot: selectedState.repoRoot }
    : payload;
  applySourceConfig(result);
  if (result?.projectSelected === false) {
    resetReturnableProject();
    setProjectChoices();
    resetProjectViewState();
    updateProjectChrome({ displayRoot: '', returnRoot: '' });
    renderProjects();
  } else if (result?.projectSelected === true && result.repoRoot) {
    state.repoRoot = result.repoRoot;
    updateProjectChrome({ displayRoot: '', returnRoot: state.repoRoot });
  }
  return result;
}

function clearRetiredSourceContext(previousKind, previousHome, payload, previousPolicy = state.projectPathPolicyId) {
  if (previousKind === state.sourceKind
      && normalizeHomePathForCompare(previousHome) === normalizeHomePathForCompare(state.sourceHome)
      && previousPolicy === state.projectPathPolicyId) return;
  state.sourceDiagnostics = payload.sourceDiagnostics || null;
  state.failedProjectJob = null;
  renderSourceDiagnostics();
  renderProjectFailure();
}

async function reconcileUncertainSourceMutation(source, homes, configs) {
  let authoritative;
  try {
    authoritative = await api('/api/state');
  } catch (error) {
    if (error.status !== 409 || !error.details) throw error;
    authoritative = error.details;
  }
  const previousKind = state.sourceKind;
  const previousHome = state.sourceHome;
  const previousPolicy = state.projectPathPolicyId;
  const result = applyAuthoritativeSourceMutationState(authoritative);
  clearRetiredSourceContext(previousKind, previousHome, result, previousPolicy);
  if (!sourceConfigMatchesMutation(result, source, homes, configs)) return null;
  return result;
}

async function commitSourceConfig(source, homes = null, configs = null) {
  let submittedConfigs = null;
  state.sourceSwitchBusy = true;
  clearSourceError();
  renderProjects();
  updateProjectChrome();
  try {
    const body = { source };
    if (homes) {
      body.sourceConfigs = Object.fromEntries(
        supportedSourceKindsForUi().map((kind) => [kind, sourceConfigForHome(kind, homes[kind])]),
      );
    }
    if (configs) body.sourceConfigs = Object.fromEntries(Object.entries(configs).map(([kind, config]) => [kind, {
      ...sourceConfigForHome(kind, config.home), ...config,
    }]));
    submittedConfigs = body.sourceConfigs || null;
    const result = await api('/api/source', { method: 'POST', body });
    const previousKind = state.sourceKind;
    const previousHome = state.sourceHome;
    const previousPolicy = state.projectPathPolicyId;
    applySourceConfig(result);
    clearRetiredSourceContext(previousKind, previousHome, result, previousPolicy);
    return result;
  } catch (error) {
    if (typeof error.status !== 'number') {
      try {
        const reconciled = await reconcileUncertainSourceMutation(source, homes, submittedConfigs);
        if (reconciled) return reconciled;
      } catch (reconciliationError) {
        console.warn('Unable to reconcile uncertain source mutation', reconciliationError);
      }
    }
    if (el.projectSourceError) {
      el.projectSourceError.textContent = t('sourceSwitchFailed', { message: error.message || String(error) });
    }
    throw error;
  } finally {
    state.sourceSwitchBusy = false;
    renderProjects();
    updateProjectChrome();
  }
}

function resetReturnableProject() {
  state.repoRoot = '';
  state.projectReturning = false;
}

function setProjectChoices(discovery = null, provisional = false) {
  const previous = state.projectChoices;
  const policyId = discovery?.projectPathPolicyId;
  const pendingKeys = new Set(policyId && previous?.discovery.projectPathPolicyId === policyId
    ? previous.unverifiedProjects.map((project) => projectDescriptor(project).key) : []);
  const visible = discovery?.projects || [];
  const reexposed = provisional ? (discovery.hiddenProjects || []).map((project) => ({
    ...project, statsPending: true, sessionCount: null, updatedAt: '',
  })) : [];
  state.projectChoices = discovery ? {
    discovery, provisional,
    unverifiedProjects: [...visible.filter((project) => project.configurationUnverified
      || (project.statsPending && pendingKeys.has(projectDescriptor(project).key))), ...reexposed],
  } : null;
  state.projects = [...visible, ...reexposed];
}

function applyProjectDiscoveryScope(payload) {
  const previousKind = state.sourceKind;
  const previousHome = state.sourceHome;
  const previousPolicy = state.projectPathPolicyId;
  applySourceConfig(payload);
  clearRetiredSourceContext(previousKind, previousHome, payload, previousPolicy);
  const failedJob = state.failedProjectJob;
  if (failedJob && Object.hasOwn(payload, 'failedProjectJob')
      && (payload.failedProjectJob?.id !== failedJob.id || payload.failedProjectJob?.startedAt !== failedJob.startedAt)) {
    state.failedProjectJob = null;
    renderProjectFailure();
  }
  if (payload.projectSelected === false) resetReturnableProject();
  else if (payload.projectSelected === true && payload.repoRoot) state.repoRoot = payload.repoRoot;
  updateProjectChrome({ displayRoot: '', returnRoot: state.repoRoot });
}

async function reconcileProjectDiscoveryScope(scope, requestId, retryScope) {
  clearProjectDiscoveryLoading(requestId);
  setProjectChoices();
  const hasScope = typeof scope?.projectPathPolicyId === 'string' && scope.projectPathPolicyId
    && scope.sourceKind && typeof scope.sourceHome === 'string';
  if (hasScope) applyProjectDiscoveryScope(scope);
  if (hasScope && retryScope) {
    await refreshProjectList({ retryScope: false });
  } else {
    renderProjects();
    if (el.projectStatus) el.projectStatus.textContent = t('projectDiscoveryScopeChanged');
  }
  return false;
}

async function refreshProjectList({ retryScope = true } = {}) {
  const requestId = state.projectChooserRequestId + 1;
  state.projectChooserRequestId = requestId;
  let policyId = state.projectPathPolicyId;
  state.projectDiscoveryLoading = true;
  renderProjects();
  let summary = null;
  try {
    summary = await api('/api/projects?summary=1');
  } catch (error) {
    if (error.status === 409) {
      if (isActiveProjectChooserRequest(requestId) && policyId === state.projectPathPolicyId) {
        return reconcileProjectDiscoveryScope(error.details, requestId, retryScope);
      }
      return false;
    }
    console.warn('Unable to load project summary', error);
  }
  if (!isActiveProjectChooserRequest(requestId) || policyId !== state.projectPathPolicyId) return false;
  if (summary) {
    if (!projectPolicyMatches(summary, policyId)) {
      return reconcileProjectDiscoveryScope(summary, requestId, retryScope);
    }
    applyProjectDiscoveryScope(summary);
    policyId = state.projectPathPolicyId;
    const previousChoices = state.projectChoices;
    const provisional = previousChoices?.provisional && previousChoices.discovery.projectPathPolicyId === policyId;
    setProjectChoices(summary, provisional);
    renderProjects();
    if (el.projectStatus) {
      el.projectStatus.textContent = state.projects.length
        ? t('projectActivityLoading', { sourceHome: summary.sourceRoot || summary.sourceHome })
        : t('discoveringProjects');
    }
  }
  let data;
  try {
    data = await api('/api/projects');
  } catch (error) {
    if (!isActiveProjectChooserRequest(requestId) || policyId !== state.projectPathPolicyId) return false;
    if (error.status === 409) {
      return reconcileProjectDiscoveryScope(error.details, requestId, retryScope);
    }
    clearProjectDiscoveryLoading(requestId);
    const previousDiscovery = state.projectChoices?.discovery;
    if (policyId && previousDiscovery?.projectPathPolicyId === policyId) {
      setProjectChoices(previousDiscovery, true);
    }
    renderProjects();
    throw error;
  }
  if (!isActiveProjectChooserRequest(requestId) || policyId !== state.projectPathPolicyId) return false;
  if (!projectPolicyMatches(data, policyId)) {
    return reconcileProjectDiscoveryScope(data, requestId, retryScope);
  }
  applyProjectDiscoveryScope(data);
  state.projectDiscoveryLoading = false;
  setProjectChoices(data);
  renderProjects();
  renderSourceSwitch();
  if (el.projectStatus) {
    el.projectStatus.textContent = state.projects.length
      ? t('projectCandidates', { count: state.projects.length, sourceHome: data.sourceRoot || data.sourceHome })
      : t('noProjectCandidates', { sourceHome: data.sourceRoot || data.sourceHome });
  }
  return data;
}

async function performPendingSourceAction() {
  if (state.pendingSourceAction === 'switch') {
    const target = state.pendingSourceTarget;
    if (!target || target === state.sourceKind || sourceConfigBusy()) return;
    const homes = state.homeEditorDirty ? readHomeDraft() : null;
    if (homes && !validateHomePaths(homes)) return;
    invalidateProjectDiscovery();
    state.pendingSourceAction = null;
    let result;
    try {
      result = await commitSourceConfig(target, homes);
    } catch (error) {
      try {
        await refreshProjectList();
      } catch {
        // Keep the original source-mutation error visible; reconciliation is best-effort.
      }
      throw error;
    }
    clearSubmittedHomeDraft(homes);
    if (result.projectSelected === false) {
      resetReturnableProject();
      setProjectChoices();
      resetProjectViewState();
      updateProjectChrome({ displayRoot: '', returnRoot: '' });
      await refreshProjectList();
    } else {
      renderSourceSwitch();
    }
    return;
  }
  if (state.pendingSourceAction === 'home') {
    const homes = readHomeDraft();
    if (!validateHomePaths(homes)) return;
    await performHomeChange(homes);
  }
}

async function performHomeChange(homes) {
  state.pendingSourceAction = null;
  const result = await commitSourceConfig(state.sourceKind, homes);
  clearSubmittedHomeDraft(homes);
  if (result.projectSelected === false) {
    resetReturnableProject();
    setProjectChoices();
    resetProjectViewState();
    updateProjectChrome({ displayRoot: '', returnRoot: '' });
  } else {
    renderSourceSwitch();
  }
  await refreshProjectList();
}

function armSourceSwitch(target) {
  if (sourceConfigBusy() || !supportedSourceKindsForUi().includes(target)) return;
  if (target === state.sourceKind) return cancelPendingSourceAction();
  state.pendingSourceAction = 'switch';
  state.pendingSourceTarget = target;
  clearSourceError();
  if (!state.repoRoot && !state.homeEditorDirty) {
    performPendingSourceAction().catch(showError);
    return;
  }
  renderSourceSwitch();
}

function armHomeChange() {
  const homes = readHomeDraft();
  if (!validateHomePaths(homes)) return;
  const activeHomeInput = homes[state.sourceKind] || '';
  const activeHomeChanged = normalizeHomePathForCompare(activeHomeInput) !== normalizeHomePathForCompare(state.sourceHome);
  if (!activeHomeChanged || !state.repoRoot) {
    performHomeChange(homes).catch(showError);
    return;
  }
  state.pendingSourceAction = 'home';
  clearSourceError();
  renderSourceSwitch();
}

function cancelPendingSourceAction() {
  state.pendingSourceAction = null;
  state.pendingSourceTarget = '';
  clearSourceError();
  renderSourceSwitch();
}

function updateProjectSwitchControl(options = {}) {
  const displayRoot = Object.hasOwn(options, 'displayRoot') ? options.displayRoot : state.repoRoot;
  const returnRoot = Object.hasOwn(options, 'returnRoot') ? options.returnRoot : state.repoRoot;
  const canReturn = state.selectingProject && Boolean(returnRoot);
  const labelRoot = canReturn ? returnRoot : displayRoot;
  if (el.projectTitle) el.projectTitle.textContent = state.staticChrome?.siteLabel || projectName(labelRoot);
  if (el.projectSwitchHint) {
    el.projectSwitchHint.textContent = state.projectReturning
      ? t('returning')
      : (canReturn ? t('return') : (displayRoot ? t('changeProject') : t('selectProjectAction')));
  }
  if (!el.projectSwitchControl) return;
  el.projectSwitchControl.disabled = state.historyViewer || sourceConfigBusy();
  el.projectSwitchControl.setAttribute('aria-controls', 'projectChooser');
  el.projectSwitchControl.setAttribute('aria-expanded', state.selectingProject ? 'true' : 'false');
  if (state.staticChrome) {
    const label = state.staticChrome.siteLabel || projectName(labelRoot);
    el.projectSwitchControl.title = label;
    el.projectSwitchControl.setAttribute('aria-label', label);
  } else if (state.projectReturning && returnRoot) {
    el.projectSwitchControl.title = t('returningToProject', { root: returnRoot });
    el.projectSwitchControl.setAttribute('aria-label', t('returningToCurrentProject', { root: returnRoot }));
  } else if (canReturn) {
    el.projectSwitchControl.title = t('returnToProject', { root: returnRoot });
    el.projectSwitchControl.setAttribute('aria-label', t('returnToCurrentProject', { root: returnRoot }));
  } else {
    el.projectSwitchControl.title = displayRoot ? t('switchProject', { root: displayRoot }) : t('selectProject');
    el.projectSwitchControl.setAttribute('aria-label', displayRoot ? t('switchTargetProject', { root: displayRoot }) : t('selectProject'));
  }
}

function fmtBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let n = bytes;
  let i = 0;
  while (n > 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function fmtDuration(ms) {
  const n = Number(ms || 0);
  if (!Number.isFinite(n) || n <= 0) return '0s';
  if (n < 1000) return `${Math.round(n)}ms`;
  return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}s`;
}

function humanizeKind(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (/^mcp\b/i.test(text)) return text.replace(/_/g, ' ').replace(/^mcp/i, 'MCP');
  return text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (letter) => letter.toUpperCase())
    .replace(/\bJs\b/g, 'JS');
}

function kindLabel(value) {
  return i18n.eventKindLabel(value, state.locale) || KIND_LABELS[value] || humanizeKind(value) || value;
}

function timelineEventDetail(eventId) {
  const layer = activeLayerId();
  return state.detailCache[detailKey(state.selectedSessionId, layer, eventId)]
    || (layer === 'main' && state.detailCache[detailKey(state.selectedSessionId, 'folded-main', eventId)]) || null;
}

function codeModeEventPresentation(event, detail = timelineEventDetail(event?.id)) {
  if (event?.kind !== 'code_mode_operation') return null;
  const presentation = detail?.presentation;
  return presentation && codeModePresentationContract.isCodeModePresentationVariant(presentation.variant)
    ? presentation
    : null;
}

function detailHasWebProjection(detail) {
  if (detail?.hasWebProjection) return true;
  if (detail?.presentation?.variant
      === codeModePresentationContract.CODE_MODE_PRESENTATION_VARIANT.SINGLE_TOOL
      && detail.presentation.toolName === 'web__run') return true;
  return (detail?.timelineSections || []).some((section) => (
    section?.type === 'code_mode_tool_projection' && section.toolName === 'web__run'
  ));
}

function isCompactWebLifecycle(event) {
  if (event.kind !== 'web_search') return false;
  const parentId = navigationApi.enclosingOperationParentId(event);
  return Boolean(parentId && detailHasWebProjection(timelineEventDetail(parentId)));
}

function codeModeRequestEvidenceBadge(value) {
  const badge = codeModePresentationContract.codeModeRequestEvidenceBadge(value);
  return badge ? { className: badge.className, label: t(badge.labelKey) } : null;
}

function codeModeResultAssociationBadge(value) {
  const badge = codeModePresentationContract.codeModeResultAssociationBadge(value);
  return badge ? { className: badge.className, label: t(badge.labelKey) } : null;
}

function renderCodeModePresentationChips(presentation, isCodeMode = false) {
  if (!presentation && !isCodeMode) return '';
  const resultAssociation = codeModeResultAssociationBadge(presentation?.resultAssociation);
  return [
    `<span class="chip codeModeChip">${escapeHtml(t('codeMode'))}</span>`,
    presentation?.variant === codeModePresentationContract.CODE_MODE_PRESENTATION_VARIANT.MULTI_TOOL
      ? `<span class="chip countChip">${escapeHtml(t('declaredRequests', { count: presentation.declaredToolCount }))}</span>`
      : '',
    resultAssociation
      ? `<span class="codeModeEvidenceBadge resultAssociation ${resultAssociation.className}">${escapeHtml(resultAssociation.label)}</span>`
      : '',
  ].join('');
}

function presentedEventLabel(event, presentation = codeModeEventPresentation(event), compactWebLifecycle = false) {
  const terminalLabel = backgroundTerminalLabel(event?.presentationFacts?.backgroundTerminal, state.locale);
  if (terminalLabel) return terminalLabel;
  if (compactWebLifecycle) return t('webActivityObserved');
  if (event?.presentationFacts?.cacheUsage) return t('tokenUsage');
  if (presentation) return presentation.label;
  return state.sourceKind === 'deepseek-harness' && event.layer === 'protocol'
    ? i18n.knownLabel(event.label, state.locale) : event.label;
}

function cacheUsageFact(event) {
  const fact = event?.presentationFacts?.cacheUsage;
  return fact && typeof fact === 'object' ? fact : null;
}

function cacheDiscontinuityLinkFact(event) {
  const fact = event?.presentationFacts?.cacheDiscontinuityLink;
  return fact && typeof fact === 'object' ? fact : null;
}

function formatCompactCacheNumber(value) {
  if (!Number.isSafeInteger(value) || value < 0) return '';
  const units = [
    { threshold: 1_000_000_000, suffix: 'b' },
    { threshold: 1_000_000, suffix: 'm' },
    { threshold: 1_000, suffix: 'k' },
  ];
  const unit = units.find((candidate) => value >= candidate.threshold);
  if (!unit) return new Intl.NumberFormat(state.locale).format(value);
  const scaled = value / unit.threshold;
  const formatted = new Intl.NumberFormat(state.locale, {
    maximumFractionDigits: scaled < 100 ? 1 : 0,
    minimumFractionDigits: 0,
  }).format(scaled);
  return `${formatted}${unit.suffix}`;
}

function formatCacheReuseBasisPoints(value) {
  if (!Number.isSafeInteger(value)) return '';
  const percentage = value / 100;
  return `${new Intl.NumberFormat(state.locale, {
    maximumFractionDigits: value % 100 === 0 ? 0 : (value % 10 === 0 ? 1 : 2),
  }).format(percentage)}%`;
}

function formatCacheElapsed(value) {
  if (!Number.isSafeInteger(value) || value < 0) return '';
  if (value < 1_000) return `${value}ms`;
  if (value < 60_000) {
    const seconds = value / 1_000;
    return `${new Intl.NumberFormat(state.locale, { maximumFractionDigits: seconds < 10 ? 1 : 0 }).format(seconds)}s`;
  }
  if (value < 3_600_000) {
    const minutes = value / 60_000;
    return `${new Intl.NumberFormat(state.locale, { maximumFractionDigits: minutes < 10 ? 1 : 0 }).format(minutes)}m`;
  }
  const hours = value / 3_600_000;
  return `${new Intl.NumberFormat(state.locale, { maximumFractionDigits: hours < 10 ? 1 : 0 }).format(hours)}h`;
}

// Null means the total is unknown, so the bar shows activity without a share.
function projectProgressPercent(job) {
  const progress = job?.progress || {};
  if (job?.status === 'succeeded') return 100;
  if (progress.phase === 'validating' || progress.phase === 'complete') return 99;
  if (progress.phase === 'parsing') {
    const total = Number(progress.candidateFileCount || 0);
    const done = Number(progress.indexedFileCount || 0);
    return total ? Math.max(5, Math.min(99, Math.round((done / total) * 100))) : null;
  }
  const total = progress.phase === 'selecting' ? Number(progress.filesTotal || 0) : 0;
  const done = Number(progress.filesScanned || 0);
  return total ? Math.max(1, Math.min(95, Math.round((done / total) * 100))) : null;
}

function projectJobStatusText(job) {
  const progress = job?.progress || {};
  const phase = progress.phase || job?.status || 'queued';
  const sourceKind = job?.sourceKind || state.sourceKind;
  const countsSessions = (progress.inputUnit || (sourceKind === 'opencode' ? 'session' : 'file')) === 'session';
  const parts = [];
  if (job?.status === 'failed') {
    parts.push(projectFailureMessage(job));
  } else if (job?.status === 'cancelled') {
    parts.push(t('indexingCancelled'));
  } else if (phase === 'validating') {
    parts.push(t('validatingIndex'));
  } else if (phase === 'selecting') {
    parts.push(t(countsSessions ? 'scanningSessions' : 'scanningFiles', { done: progress.filesScanned || 0, total: progress.filesTotal || 0 }));
    parts.push(t('candidates', { count: progress.candidateFileCount || 0 }));
    parts.push(t('skipped', { count: progress.skippedFileCount || 0 }));
  } else if (phase === 'parsing') {
    parts.push(t(countsSessions ? 'parsingSessions' : 'parsingFiles', { done: progress.indexedFileCount || 0, total: progress.candidateFileCount || 0 }));
    parts.push(sessionCountLabel(progress.sessionCount || 0,
      progress.sessionCountUnit || (sourceKind === 'pi' ? 'branch' : 'session')));
    parts.push(fmtBytes(progress.indexedBytes || 0));
  } else if (phase === 'capturing') {
    parts.push(t('capturingSessions', { count: progress.capturedSessionCount || progress.sessionCount || 0 }));
  } else {
    parts.push(t('preparingIndex', { name: projectName(job?.repoRoot || progress.repoRoot || '') }));
  }
  if (progress.elapsedMs || job?.buildMs) parts.push(fmtDuration(progress.elapsedMs || job.buildMs));
  return parts.join(' | ');
}

function renderProjectJob(job) {
  if (el.projectStatus) el.projectStatus.textContent = projectJobStatusText(job);
  if (el.projectProgress) {
    el.projectProgress.hidden = !job || ['failed', 'cancelled'].includes(job.status);
    const percent = projectProgressPercent(job);
    if (percent === null) el.projectProgress.removeAttribute('value');
    else el.projectProgress.value = percent;
  }
  if (el.projectCancelBtn) {
    el.projectCancelBtn.hidden = !job || !['queued', 'running'].includes(job.status);
  }
}

function clearProjectRefreshPollTimer() {
  clearTimeout(state.projectRefreshPollTimer);
  state.projectRefreshPollTimer = 0;
}

function clearProjectRefreshNoticeTimer() {
  clearTimeout(state.projectRefreshNoticeTimer);
  state.projectRefreshNoticeTimer = 0;
}

function setProjectRefreshStatus(message = '', kind = '') {
  if (!el.projectRefreshStatus) return;
  el.projectRefreshStatus.textContent = message;
  el.projectRefreshStatus.hidden = !message;
  el.projectRefreshStatus.classList.toggle('error', kind === 'error');
  el.projectRefreshStatus.classList.toggle('success', kind === 'success');
}

// Name the Sessions that kept a refresh from replacing the current index.
function listUnverifiedSessions(job) {
  const unavailable = job?.unavailableSessions;
  if (!unavailable) return;
  const details = document.createElement('details');
  details.innerHTML = `<summary>${escapeHtml(t('unavailableSessionsList'))}</summary><ul>${unavailableSessionItems(unavailable.samples)}${
    unavailable.truncatedCount ? `<li>${escapeHtml(t('unavailableSessionsRest', { count: unavailable.truncatedCount }))}</li>` : ''}</ul>`;
  el.projectRefreshStatus.append(details);
}

function offerSqliteReindex(job) {
  const count = job?.sqliteLossCount;
  const jobId = job?.jobId || job?.id;
  if (state.sourceKind !== 'deepseek-harness' || state.historyViewer || !jobId
      || !Number.isSafeInteger(count) || count < 1 || job.retainedIndexRevision !== state.indexRevision) return;
  const warning = document.createElement('span');
  warning.id = 'sqliteLossWarning';
  warning.textContent = t('deepseekReindexLoss', { count });
  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'confirmSqliteLossBtn';
  button.className = 'smallBtn';
  button.setAttribute('aria-describedby', warning.id);
  button.textContent = t('deepseekReindexAnyway');
  button.addEventListener('click', () => {
    if (button.isConnected && !button.disabled && job.retainedIndexRevision === state.indexRevision) {
      refreshCurrentProject({ confirmSqliteLossJobId: jobId }).catch(handleProjectRefreshError);
    }
  });
  el.projectRefreshStatus.append(warning, button);
}

function updateProjectRefreshControl() {
  if (!el.projectRefreshBtn) return;
  const refreshing = Boolean(state.projectRefreshing || state.projectRefreshJobId);
  const disabled = state.historyViewer || !state.repoRoot || !state.readView
    || refreshing
    || state.selectingProject
    || state.projectReturning
    || Boolean(state.projectLoadingRoot || state.projectJobId);
  el.projectRefreshBtn.disabled = disabled;
  const confirmation = el.projectRefreshStatus?.querySelector('#confirmSqliteLossBtn');
  if (confirmation) confirmation.disabled = disabled;
  el.projectRefreshBtn.dataset.refreshing = refreshing ? 'true' : 'false';
  el.projectRefreshBtn.setAttribute('aria-busy', refreshing ? 'true' : 'false');
}

function renderProjectRefreshJob(job) {
  setProjectRefreshStatus(projectJobStatusText(job));
  updateProjectRefreshControl();
}

function beginRefreshObservation(jobId) {
  clearProjectRefreshPollTimer();
  const owner = { jobId, requestId: state.projectRefreshRequestId, sourceKind: state.sourceKind, scope: state.readView.scope,
    sourceHome: state.sourceHome, projectPathPolicyId: state.projectPathPolicyId,
    projectPath: projectDescriptor(state), failures: 0, pending: false, paused: false, error: null };
  state.projectRefreshJobId = jobId;
  state.projectRefreshObservation = owner;
  return owner;
}

function refreshObservationCurrent(owner) {
  return Boolean(owner) && state.projectRefreshObservation === owner
    && state.projectRefreshRequestId === owner.requestId
    && state.sourceKind === owner.sourceKind && state.sourceHome === owner.sourceHome
    && state.projectPathPolicyId === owner.projectPathPolicyId;
}

function scheduleProjectRefreshPoll(owner, delayMs = JOB_POLL_INTERVAL_MS) {
  if (!refreshObservationCurrent(owner)) return;
  clearProjectRefreshPollTimer();
  state.projectRefreshPollTimer = setTimeout(() => { pollProjectRefreshJob(owner); }, delayMs);
}

// A page that cannot read the job's status cannot tell whether indexing failed.
// Keep the message key, because the language can change while this is shown.
function observationProblem(owner, error, { loadingResult = false } = {}) {
  const missingJob = !loadingResult && error.status === 404;
  owner.error = { key: missingJob ? 'projectJobMissing' : error.messageKey, message: error.message || String(error) };
}

function observationProblemLines({ error: { key, message }, paused, finished }) {
  const text = key ? t(key) : message;
  if (key === 'projectJobMissing') return [text];
  if (finished) return [t('projectResultNotLoaded'), text];
  return [t(paused ? 'projectStatusCheckPaused' : 'projectStatusCheckRetrying'), text];
}

function observationError(messageKey) {
  return Object.assign(new Error(t(messageKey)), { messageKey });
}

// Only the paused state hands control back: its button asks about the same job.
function renderRefreshObservationProblem(owner) {
  setProjectRefreshStatus(observationProblemLines(owner).join(' '), owner.paused ? 'error' : '');
  if (!owner.paused) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'continueRefreshCheckBtn';
  button.className = 'smallBtn';
  button.textContent = t('continueProjectStatusCheck');
  button.addEventListener('click', () => {
    if (!button.isConnected || !owner.paused || !refreshObservationCurrent(owner) || sourceConfigBusy()) return;
    owner.failures = 0;
    owner.paused = false;
    state.projectRefreshing = true;
    state.projectRefreshJobId = owner.jobId;
    setProjectRefreshStatus(t('refreshingCurrentProject'));
    updateProjectChrome();
    pollProjectRefreshJob(owner);
  });
  el.projectRefreshStatus.append(button);
}

function handleRefreshObservationError(owner, error, options) {
  if (!refreshObservationCurrent(owner)) return;
  observationProblem(owner, error, options);
  const delay = nextJobRetryDelay(owner, error);
  if (delay === null) {
    owner.paused = true;
    clearProjectRefreshPollTimer();
    state.projectRefreshing = false;
    state.projectRefreshJobId = '';
    updateProjectChrome();
  } else scheduleProjectRefreshPoll(owner, delay);
  renderRefreshObservationProblem(owner);
}

function captureReplacementContext() {
  const held = heldSession();
  const sessionId = state.selectedSessionId || held?.id || '';
  return {
    sessionId,
    sessionTitle: held?.title || state.sessions.find((session) => session.id === sessionId)?.title || '',
    held: Boolean(held),
    restoreResults: state.projectReturnContext?.pending,
  };
}

async function resumeProjectView(appState, context) {
  // Discard a pending card's target. Once the drill-down is committed,
  // keep the selected Session if it still exists, never its event ordinal.
  if (context.restoreResults) {
    state.searchScope = 'project';
    setMobileView('sessions');
  } else {
    state.selectedSessionId = context.sessionId;
    // Waiting for this Session had moved the view to the project scope.
    if (context.held && !hasActiveSearchExpression()) state.searchScope = 'session';
  }
  if (!applyAppState(appState, unsavedProfileDraft())) return false;
  setAnalyzerDisabled(false);
  return loadSessions({ sessionTitle: context.sessionTitle });
}

async function finishProjectRefresh(appState, requestId) {
  if (requestId !== state.projectRefreshRequestId) return;
  if (viewScope(appState) !== state.readView?.scope) {
    requireExplicitReload();
    return;
  }
  const context = captureReplacementContext();
  resetProjectViewState();
  await resumeProjectView(appState, context);
  if (requestId !== state.projectRefreshRequestId) return;
  endRefreshObservation();
  const unavailableCount = appState.unavailableSessions?.totalCount;
  if (unavailableCount) setProjectRefreshStatus(t('projectRefreshPartial', { count: unavailableCount }));
  else setProjectRefreshStatus(t('projectRefreshComplete'), 'success');
  updateProjectChrome();
  clearProjectRefreshNoticeTimer();
  state.projectRefreshNoticeTimer = setTimeout(() => {
    setProjectRefreshStatus();
    state.projectRefreshNoticeTimer = 0;
  }, 4000);
}

function endRefreshObservation() {
  state.projectRefreshing = false;
  state.projectRefreshJobId = '';
  state.projectRefreshObservation = null;
  clearProjectRefreshPollTimer();
}

function handleProjectRefreshError(error) {
  endRefreshObservation();
  clearProjectRefreshNoticeTimer();
  const failure = t('projectRefreshFailed', {
    message: error?.message || t('indexingFailed'),
  });
  setProjectRefreshStatus(state.sourceKind === 'opencode' || error?.dataMayBeStale
    ? `${failure} ${t('projectRefreshSnapshotStale')}` : failure, 'error');
  listUnverifiedSessions(error?.refreshJob);
  offerSqliteReindex(error?.refreshJob);
  updateProjectChrome();
}

function renderRetainedHistoryWarnings() {
  renderSessions();
  if (state.searchScope === 'session') {
    renderSessionHistoryNotice(state.sessions.find(item => item.id === state.selectedSessionId));
  }
}

// A moved route can affect just one retained Session, including one in a
// previous search. Merge warnings without restarting searches or session reads.
async function syncRetainedHistoryWarnings(job, requestId) {
  if (job.retainedIndexRevision !== state.indexRevision) return;
  const ids = state.incompleteHistoryIds;
  let data;
  try {
    data = await api('/api/sessions');
  } catch {
    // A failed warning lookup must not displace the original failure or its confirmation.
    return;
  }
  if (requestId !== state.projectRefreshRequestId || ids !== state.incompleteHistoryIds
      || data.indexRevision !== job.retainedIndexRevision) return;
  const previousSize = ids.size;
  for (const session of data.sessions) {
    if (session.historyMayBeIncomplete) ids.add(session.id);
  }
  if (ids.size !== previousSize) renderRetainedHistoryWarnings();
}

async function pollProjectRefreshJob(owner) {
  if (!refreshObservationCurrent(owner) || owner.pending) return;
  clearProjectRefreshPollTimer();
  owner.pending = true;
  let data;
  let appState;
  try {
    data = await api(`/api/project/status?jobId=${encodeURIComponent(owner.jobId)}`);
    if (!refreshObservationCurrent(owner)) return;
    assertJobResponse(data, owner);
    appState = data.state;
    if (data.job.status === 'succeeded' && !appState) {
      const current = await api('/api/state');
      if (!refreshObservationCurrent(owner)) return;
      appState = current.currentState || (!current.job ? current : null);
      if (!appState?.projectSelected) throw observationError('projectIndexUnavailable');
    }
  } catch (error) {
    handleRefreshObservationError(owner, error, { loadingResult: Boolean(data) });
    return;
  } finally {
    owner.pending = false;
  }
  if (!refreshObservationCurrent(owner)) return;
  // Showing the result is separate from observing the job.
  try {
    await showRefreshJob(data.job, appState, owner);
  } catch (error) {
    if (!refreshObservationCurrent(owner)) return;
    // A failed HTTP read cannot undo a committed job. Only temporary failures
    // qualify for an automatic retry, and a missing list does not mean a missing job.
    if (owner.finished && (Number.isInteger(error.status) || isRetriableJobError(error))) {
      handleRefreshObservationError(owner, error, { loadingResult: true });
    } else handleProjectRefreshError(error);
  }
}

async function showRefreshJob(job, appState, owner) {
  renderProjectRefreshJob(job);
  if (isActiveJob(job)) {
    owner.failures = 0;
    scheduleProjectRefreshPoll(owner);
    return;
  }
  if (job.status === 'succeeded') {
    await finishProjectRefresh(appState, owner.requestId);
    return;
  }
  const incomplete = job.historyMayBeIncomplete === true;
  if (state.refreshHistoryMayBeIncomplete !== incomplete) {
    state.refreshHistoryMayBeIncomplete = incomplete;
    renderRetainedHistoryWarnings();
  }
  if (job.status === 'cancelled') throw new Error(t('indexingCancelled'));
  if (state.sourceKind === 'deepseek-harness') {
    syncRetainedHistoryWarnings(job, owner.requestId);
    refreshStaleSessionReads();
  }
  throw Object.assign(new Error(projectFailureMessage(job)), { dataMayBeStale: job.dataMayBeStale, refreshJob: job });
}

// A stale warning belongs to the view that showed it. A button left over from
// another view must not refresh the current project.
function reindexFromWarning(button) {
  const view = state.readView;
  if (!view || button.dataset.snapshot !== view.snapshotId) return;
  refreshCurrentProject({ view }).catch(handleProjectRefreshError);
}

// With a view, the server refuses the refresh when another page has replaced it.
async function refreshCurrentProject({ confirmSqliteLossJobId = '', view = null } = {}) {
  if (state.historyViewer || !state.readView || !state.repoRoot || state.projectRefreshing || state.projectRefreshJobId) return;
  const requestId = state.projectRefreshRequestId + 1;
  const policyId = state.projectPathPolicyId;
  state.projectRefreshRequestId = requestId;
  state.projectRefreshing = true;
  state.projectRefreshObservation = null;
  clearProjectRefreshNoticeTimer();
  setProjectRefreshStatus(t('refreshingCurrentProject'));
  updateProjectChrome();
  try {
    const started = await api('/api/project', {
      method: 'POST',
      body: { repoRoot: state.repoRoot, locale: state.locale,
        ...(view ? viewParameters(view) : {}),
        ...(confirmSqliteLossJobId ? { confirmSqliteLossJobId } : {}),
        ...(state.projectPath?.status === 'valid' ? { projectPathSemantics: state.projectPath.semantics, projectPathKey: state.projectPath.key } : {}),
        ...(policyId ? { projectPathPolicyId: policyId } : {}) },
    });
    if (requestId !== state.projectRefreshRequestId || policyId !== state.projectPathPolicyId) {
      await cancelProjectJob(started.job?.id || '');
      return;
    }
    if (!started.job?.id) throw new Error(t('projectIndexUnavailable'));
    const owner = beginRefreshObservation(started.job.id);
    renderProjectRefreshJob(started.job);
    await pollProjectRefreshJob(owner);
  } catch (error) {
    if (requestId !== state.projectRefreshRequestId) return;
    if (view && await recoverRetiredIndexRevision(error)) return;
    handleProjectRefreshError(error.code === 'PROJECT_JOB_ACTIVE' ? new Error(t('projectJobActive')) : error);
  }
}

function currentSearchState() {
  return {
    scope: state.searchScope,
    q: state.searchQuery,
    file: state.searchFilters.file,
    kind: state.searchFilters.kind,
    status: state.searchFilters.status,
    codeModeRequest: state.searchFilters.codeModeRequest,
    layer: state.layerId || 'main',
  };
}

function isAnalyzerInteractionDisabled() {
  return Boolean(state.analyzerDisabled || state.selectingProject || state.projectLoadingRoot || state.projectJobId);
}

function syncSearchScopeUi() {
  document.body.dataset.searchScope = state.searchScope;
  const analyzerDisabled = isAnalyzerInteractionDisabled();
  for (const button of el.searchScopeButtons) {
    const scope = button.dataset.searchScope;
    button.setAttribute('aria-pressed', scope === state.searchScope ? 'true' : 'false');
    button.disabled = analyzerDisabled || (scope === 'session' && !state.selectedSessionId);
    button.textContent = scope === 'session' ? t('currentSessionScope') : t('entireProjectScope');
  }
  if (el.searchHudScope) {
    const scopeLabel = state.searchScope === 'session'
      ? t('currentSessionScopeShort')
      : t('entireProjectScopeShort');
    setText(el.searchHudScopeValue, scopeLabel);
    el.searchHudScope.title = state.searchScope === 'session' ? t('currentSessionScope') : t('entireProjectScope');
    el.searchHudScope.setAttribute('aria-label', t('searchScopeValue', { value: el.searchHudScope.title }));
    el.searchHudScope.disabled = analyzerDisabled;
  }
  if (el.searchFilterBtn) el.searchFilterBtn.disabled = analyzerDisabled;
  const group = document.querySelector('.searchScopeControl');
  if (group) group.setAttribute('aria-label', t('searchScope'));
  if (el.searchInput) {
    el.searchInput.placeholder = state.searchScope === 'project'
      ? t('projectSearchPlaceholder')
      : t('sessionSearchPlaceholder');
  }
  if (el.sortSelect) el.sortSelect.disabled = analyzerDisabled || state.searchScope === 'project';
}

function hasActiveSearchExpression() {
  const search = currentSearchState();
  return Boolean(search.q || search.file || search.kind || search.status || search.codeModeRequest);
}

function searchInputValueFromState() {
  return state.searchQuery;
}

function syncSearchInputValue() {
  const value = searchInputValueFromState();
  if (el.searchInput.value !== value) el.searchInput.value = value;
}

function commitSearchInput() {
  const nextQuery = el.searchInput.value.trim();
  const changed = nextQuery !== state.searchQuery;
  if (changed && state.historyEvidence?.active) leaveHistoryEvidence();
  state.searchQuery = nextQuery;
  return changed;
}

function activeLayerId() {
  return currentSearchState().layer || 'main';
}

function rememberedMainPresentationId() {
  if (state.historyEvidence?.active) return 'timeline';
  return state.mainPresentationId === 'trajectory' ? 'trajectory' : 'timeline';
}

function effectiveMainPresentationId() {
  return activeLayerId() === 'main' ? rememberedMainPresentationId() : 'timeline';
}

function trajectoryPresentationActive() {
  return state.searchScope === 'session'
    && activeLayerId() === 'main'
    && rememberedMainPresentationId() === 'trajectory';
}

function syncMainPresentationUi(analyzerDisabled = isAnalyzerInteractionDisabled()) {
  const visible = state.searchScope === 'session'
    && activeLayerId() === 'main'
    && Boolean(state.selectedSessionId);
  const remembered = rememberedMainPresentationId();
  if (el.mainPresentationControl) {
    el.mainPresentationControl.hidden = !visible;
    el.mainPresentationControl.setAttribute('aria-label', t('mainPresentation'));
  }
  for (const button of el.mainPresentationButtons) {
    const selected = button.dataset.mainPresentation === remembered;
    button.setAttribute('aria-pressed', selected ? 'true' : 'false');
    button.disabled = analyzerDisabled || !visible;
  }
  document.body.dataset.mainPresentation = effectiveMainPresentationId();
  document.body.dataset.rememberedMainPresentation = remembered;
}

function profileAppliesToActiveLayer() {
  return activeLayerId() === 'main';
}

function activeLayerLabel() {
  const layer = activeLayerId();
  if (layer === 'main') return t('mainTimeline');
  if (layer === 'protocol') return t('protocolLayer');
  if (layer === 'raw') return t('rawRecords');
  return LAYER_LABELS[layer] || layer;
}

function highlightTerms() {
  return searchHighlighter.searchTerms(currentSearchState().q);
}

function highlightRoots() {
  return [el.timeline, el.detail].filter(Boolean);
}

function sessionsDataContextKey() {
  return JSON.stringify([
    state.projectPath?.key || state.repoRoot, state.projectPathPolicyId,
    el.sortSelect?.value || '',
    state.locale,
  ]);
}

function projectSearchDataContextKey() {
  const search = currentSearchState();
  return JSON.stringify([
    state.projectPath?.key || state.repoRoot, state.projectPathPolicyId,
    search.scope,
    state.selectedSessionId,
    search.q,
    search.layer,
    search.kind,
    search.status,
    search.file,
    search.codeModeRequest,
    state.projectSearchSort,
    state.locale,
  ]);
}

function timelineDataContextKey() {
  const search = currentSearchState();
  return JSON.stringify([
    state.projectPath?.key || state.repoRoot, state.projectPathPolicyId,
    search.scope,
    state.selectedSessionId,
    search.layer,
    search.q,
    search.kind,
    search.status,
    search.file,
    search.codeModeRequest,
    state.locale,
  ]);
}

// Capture after starting the replacement. Switching away and back can reuse
// the same key, but the original read no longer owns the Timeline.
function captureTimelineReplacementGuard() {
  const generation = state.timelineSearchBatchGeneration;
  const context = timelineDataContextKey();
  return () => generation === state.timelineSearchBatchGeneration && context === timelineDataContextKey();
}

function recordTimelineEventState(desiredContext = state.timelineDataContext) {
  return timelineEventStateApi.profileTimelineEventStateSnapshot(state, desiredContext);
}

function resetCommittedTimelineEventState() {
  clearSessionReadError();
  timelineEventStateApi.resetTimelineEventState(state);
  return recordTimelineEventState('');
}

function commitTimelineEventReplacement(requestContext, events) {
  endTimelineReadError();
  timelineEventStateApi.commitTimelineEventReplacement(state, requestContext, events);
  return recordTimelineEventState(requestContext);
}

function commitTimelineEventAppend(events) {
  endTimelineReadError();
  timelineEventStateApi.appendTimelineEvents(state, events);
  return recordTimelineEventState(state.timelineDataContext);
}

function captureTimelineAppendBoundary(prefixLength) {
  if (!Number.isSafeInteger(prefixLength) || prefixLength < 0
      || state.currentEvents.length !== prefixLength) return null;
  return {
    canonicalContext: state.timelineDataContext,
    mountedPresentationToken: currentTimelinePresentationToken(),
    prefixLength,
    prefixEventIds: state.currentEvents.map((event) => event.id),
    searchTargetKey: searchTargetKey(),
    searchHighlightQuery: state.searchHighlight.query,
  };
}

function canonicalTimelineEvent(eventId, purpose = 'canonical') {
  return timelineEventStateApi.timelineEventById(state, eventId, { purpose });
}

function hasCanonicalTimelineEvent(eventId, purpose = 'canonical') {
  return timelineEventStateApi.hasTimelineEvent(state, eventId, { purpose });
}

function foldingProfileSearchContextKey() {
  return JSON.stringify([
    state.profileId,
    normalizeRules(activeProfileRules()),
  ]);
}

function timelineSearchSurfaceContextKey() {
  return JSON.stringify([
    timelineDataContextKey(),
    foldingProfileSearchContextKey(),
    effectiveMainPresentationId(),
    el.sortSelect?.value || '',
  ]);
}

function detailSearchSurfaceContextKey() {
  return JSON.stringify([
    timelineDataContextKey(),
    state.detailCacheGeneration,
    state.detailView?.type || '',
    state.detailView?.eventId || '',
  ]);
}

function searchDiscoveryContextReady() {
  if (state.searchScope !== 'session') return false;
  const sessionsReady = state.searchSurfaceContexts.sessions === sessionsDataContextKey();
  const timelineReady = !state.selectedSessionId
    || state.searchSurfaceContexts.timeline === timelineSearchSurfaceContextKey();
  return sessionsReady && timelineReady;
}

function searchTargetKey() {
  const search = currentSearchState();
  return [
    state.repoRoot,
    search.scope,
    state.selectedSessionId,
    search.layer,
    search.q,
    search.kind,
    search.status,
    search.file,
    search.codeModeRequest,
    foldingProfileSearchContextKey(),
    search.scope === 'project' ? state.projectSearchSort : (el.sortSelect?.value || ''),
    state.locale,
    state.viewGeneration,
  ].join('\u001f');
}

function searchTargetPreloadKey() {
  return searchTargetKey();
}

function resetSearchTargetRegistry(key = searchTargetKey()) {
  state.searchTargetRegistry = { key, targets: [], activeTargetId: '' };
}

function syncSearchTargetRegistryKey() {
  const key = searchTargetKey();
  if (state.searchTargetRegistry.key !== key) resetSearchTargetRegistry(key);
  return key;
}

function beginSearchTargetContextTransition() {
  const key = searchTargetKey();
  if (state.searchTargetRegistry.key === key) return false;
  // Undoing a query edit before debounce restores the key, but the old jump
  // no longer owns the scroll position.
  if (state.projectReturnContext) state.timelineScrollIntentId += 1;
  clearContextReveal({ render: false });
  requestOwners.navigation.abort();
  clearQueuedSearchNavigations();
  state.searchTargetPreload = { key: '', pages: 0, pending: false, exhausted: false };
  highlightRoots().forEach((root) => searchHighlighter.clear(root));
  state.searchHighlight = { query: currentSearchState().q, marks: [] };
  resetSearchTargetRegistry(key);
  state.timelineSearchMatchCount = 0;
  state.timelineSearchEventCount = 0;
  state.trajectoryPresentationState = {
    context: '', expandedGroupIds: new Set(), zoom: 1, scrollLeft: 0,
  };
  updateSearchMatchControls();
  return true;
}

function searchTargetId(searchKey, ownerId) {
  return searchTargets.targetId(searchKey, ownerId);
}

function searchTargetIndex() {
  const { targets, activeTargetId } = state.searchTargetRegistry;
  return targets.findIndex((target) => target.id === activeTargetId);
}

function activeSearchTarget() {
  const index = searchTargetIndex();
  return index >= 0 ? state.searchTargetRegistry.targets[index] : null;
}

function searchableHighlightOwners() {
  if (!searchDiscoveryContextReady()) return [];
  const owners = [];
  const eventIds = new Set(state.currentEvents.map((event) => event.id));
  for (const article of el.timeline?.querySelectorAll('[data-event-id]:not(.hiddenByProfile)') || []) {
    if (eventIds.has(article.dataset.eventId)) {
      owners.push({ surface: 'timeline', ownerId: article.dataset.eventId, root: article });
    }
  }
  if (state.detailView.type === 'inspector' && state.detailView.eventId) {
    const inspector = el.detail?.querySelector('.inspector');
    const detailReady = state.searchSurfaceContexts.detail === detailSearchSurfaceContextKey();
    if (inspector && detailReady && eventIds.has(state.detailView.eventId)) {
      owners.push({ surface: 'inspector', ownerId: state.detailView.eventId, root: inspector });
    }
  }
  return owners;
}

function discoverCanonicalSearchTargets(searchKey) {
  const result = searchTargets.discover(state.searchTargetRegistry.targets, searchKey, state.currentEvents);
  state.searchTargetRegistry.targets = result.targets;
  return result.addedIds;
}

function bindSearchTarget(owner, occurrence, mark, targetsById) {
  const id = searchTargetId(state.searchTargetRegistry.key, owner.ownerId);
  const target = targetsById.get(id);
  if (!target) return false;
  searchTargets.bind(target, owner.surface, mark);
  mark.dataset.searchTargetId = id;
  mark.dataset.searchTargetSurface = owner.surface;
  mark.dataset.searchTargetOwner = owner.ownerId;
  mark.dataset.searchTargetOccurrence = String(occurrence);
  return true;
}

function resetSearchTransientExpansions() {
  const hadExpansions = Boolean(
    state.searchTransientExpansion.key || state.searchTransientExpansion.eventIds.length,
  );
  state.searchTransientExpansion = { key: '', eventIds: [] };
  if (hadExpansions) advancePresentationRevision('searchTransientRevision');
  return hadExpansions;
}

function currentSearchTransientExpansionIds() {
  const key = searchTargetPreloadKey();
  const search = currentSearchState();
  if (!search.q || state.searchTransientExpansion.key !== key) return [];
  return state.searchTransientExpansion.eventIds;
}

function reconcileSearchTransientExpansions() {
  const search = currentSearchState();
  const key = searchTargetPreloadKey();
  if (!search.q || (state.searchTransientExpansion.key && state.searchTransientExpansion.key !== key)) {
    return resetSearchTransientExpansions();
  }
  return false;
}

function addSearchTransientExpansion(eventId) {
  const search = currentSearchState();
  if (!search.q || !eventId) return;
  const key = searchTargetPreloadKey();
  let changed = false;
  if (state.searchTransientExpansion.key !== key) {
    state.searchTransientExpansion = { key, eventIds: [] };
    changed = true;
  }
  if (!state.searchTransientExpansion.eventIds.includes(eventId)) {
    state.searchTransientExpansion.eventIds.push(eventId);
    changed = true;
  }
  if (changed) advancePresentationRevision('searchTransientRevision');
}

function clearSearchTransientExpansion(eventId) {
  if (!eventId || !state.searchTransientExpansion.eventIds.length) return;
  const previousLength = state.searchTransientExpansion.eventIds.length;
  state.searchTransientExpansion.eventIds = state.searchTransientExpansion.eventIds.filter((id) => id !== eventId);
  if (!state.searchTransientExpansion.eventIds.length) state.searchTransientExpansion.key = '';
  if (state.searchTransientExpansion.eventIds.length !== previousLength) {
    advancePresentationRevision('searchTransientRevision');
  }
}

function structuredSearchKey() {
  const search = currentSearchState();
  return `${search.scope}\u001e${searchControls.structuredSearchKey(
    {
      kind: search.kind,
      status: search.status,
      file: search.file,
      codeModeRequest: search.codeModeRequest,
    },
    state.layerId || '',
    search.scope === 'project' ? state.projectSearchSort : (el.sortSelect?.value || ''),
  )}`;
}

function currentSearchMetricsModel() {
  const search = currentSearchState();
  const { targets } = state.searchTargetRegistry;
  const active = search.scope === 'project' ? hasActiveSearchExpression() : Boolean(search.q);
  return searchControls.searchMetricsModel({
    scope: search.scope,
    active,
    loading: search.scope === 'project' && state.projectSearchLoading,
    currentIndex: searchTargetIndex(),
    jumpTargetCount: targets.length,
    fullTextCount: state.timelineSearchMatchCount,
    projectSessionCount: state.projectSearchTotal,
    projectEventCount: state.projectSearchEventTotal,
  });
}

function compactSearchMetricsLabel(model = currentSearchMetricsModel()) {
  if (model.mode === 'loading') {
    return state.projectSearchProgress?.total ? t('compactProjectSearchProgress', state.projectSearchProgress) : t('searching');
  }
  if (model.mode !== 'ready') return '';
  if (model.scope === 'project') return state.sourceKind === 'pi'
    ? sessionCountLabel(model.sessions) : t('compactProjectMatches', { count: model.sessions });
  return t('compactJumpTargets', { current: model.current, total: model.jumpTotal });
}

function projectSearchLoadingLabel() {
  const progress = state.projectSearchProgress;
  return progress?.total ? t('projectSearchProgress', progress) : t('searching');
}

function renderSearchMetrics() {
  const model = currentSearchMetricsModel();
  const noMatches = model.mode === 'ready' && (model.scope === 'project'
    ? model.events === 0
    : model.jumpTotal === 0 && model.fullTextTotal === 0);
  if (el.searchResultsSection) el.searchResultsSection.hidden = model.mode === 'idle';
  if (el.searchMetricsPanel) {
    if (model.mode === 'idle') {
      el.searchMetricsPanel.innerHTML = '';
    } else if (model.mode === 'loading') {
      el.searchMetricsPanel.innerHTML = `<p class="searchMetricsEmpty" data-project-search-progress>${escapeHtml(projectSearchLoadingLabel())}</p>`;
    } else if (noMatches) {
      el.searchMetricsPanel.innerHTML = `<p class="searchMetricsEmpty">${escapeHtml(t('noSearchMatches'))}</p>`;
    } else if (model.scope === 'project') {
      el.searchMetricsPanel.innerHTML = `<div class="searchMetric"><span>${escapeHtml(t(state.sourceKind === 'pi' ? 'piMatchingBranches' : 'matchingSessions'))}</span><strong>${model.sessions}</strong></div>
        <div class="searchMetric"><span>${escapeHtml(t('matchingEvents'))}</span><strong>${model.events}</strong></div>`;
    } else {
      const navigation = model.jumpTotal > 0 || model.fullTextTotal > 0
        ? `<div class="searchMetricsNavigation" data-search-match-controls>
            <button class="searchInlineBtn" type="button" data-search-match-nav="previous" aria-label="${escapeHtml(t('previousSearchMatch'))}" title="${escapeHtml(t('previousSearchMatch'))}">↑</button>
            <button class="searchInlineBtn" type="button" data-search-match-nav="next" aria-label="${escapeHtml(t('nextSearchMatch'))}" title="${escapeHtml(t('nextSearchMatch'))}">↓</button>
          </div>`
        : '';
      const canLoadMoreTargets = !state.searchTargetPreload.exhausted
        && state.offset < state.timelineTotal;
      el.searchMetricsPanel.innerHTML = `<div class="searchMetric searchMetricTargets"><div class="searchMetricHeader"><span>${escapeHtml(t('jumpTargets'))}</span>${navigation}</div><strong>${model.current} / ${model.jumpTotal} ${escapeHtml(t('discovered'))}</strong></div>
        <div class="searchMetric"><span>${escapeHtml(t('fullTextHits'))}</span><strong>${model.fullTextTotal} ${escapeHtml(t('occurrences'))}</strong></div>
        <div class="searchMetricsFooter">
          <p class="searchMetricsNote">${escapeHtml(t('searchTargetsMayGrow'))}</p>
          ${canLoadMoreTargets ? `<button class="searchMetricsLoadMore" type="button" data-search-load-more-targets${state.searchTargetPreload.pending ? ' disabled' : ''}>${escapeHtml(t(state.searchTargetPreload.pending ? 'loadingMoreSearchTargets' : 'loadMoreSearchTargets'))}</button>` : ''}
        </div>`;
    }
    el.searchMetricsPanel.dataset.searchTargetIds = JSON.stringify(
      state.searchTargetRegistry.targets.map((target) => target.id),
    );
    el.searchMetricsPanel.dataset.searchActiveTargetId = state.searchTargetRegistry.activeTargetId;
  }
  if (el.searchEnterHint) {
    el.searchEnterHint.textContent = state.searchScope === 'project' ? t('enterFocusesResults') : t('enterMovesNextTarget');
    const canNavigate = model.scope === 'project'
      ? model.mode === 'ready' && model.events > 0
      : searchDiscoveryContextReady()
        && model.mode === 'ready'
        && (model.jumpTotal > 0 || model.fullTextTotal > 0);
    el.searchEnterHint.hidden = !canNavigate;
  }
  if (el.searchAssistFooter) el.searchAssistFooter.hidden = !hasActiveSearchExpression();
  return model;
}

function syncSearchInlineLayout() {
  if (!el.searchField) return;
  if (el.searchAssist && el.searchInput) {
    const fieldLeft = el.searchField.getBoundingClientRect().left;
    const inputLeft = Math.max(0, el.searchInput.getBoundingClientRect().left - fieldLeft);
    el.searchAssist.style.setProperty('--search-input-inline-start', `${inputLeft}px`);
  }
  const controls = el.searchField.querySelector('.searchInlineMatches');
  if (!controls) return;
  el.searchField.classList.toggle('searchMetricsConstrained', el.searchField.clientWidth < 460);
}

function updateSearchMatchControls() {
  syncSearchTargetRegistryKey();
  const model = renderSearchMetrics();
  const controls = document.querySelectorAll('[data-search-match-controls]');
  const { targets } = state.searchTargetRegistry;
  const analyzerDisabled = isAnalyzerInteractionDisabled();
  const sessionNavigation = state.searchScope === 'session' && Boolean(currentSearchState().q);
  const visible = sessionNavigation || (state.searchScope === 'project' && hasActiveSearchExpression());
  const canNavigate = searchDiscoveryContextReady()
    && (targets.length > 0 || state.timelineSearchMatchCount > 0);
  controls.forEach((control) => {
    control.hidden = !visible;
    control.title = sessionNavigation ? t('searchMatchTitle') : t(state.sourceKind === 'pi' ? 'piProjectCompactMatchTitle' : 'projectCompactMatchTitle');
    control.toggleAttribute('data-search-navigation-pending', state.searchNavigation.running);
    const label = control.querySelector('[data-search-match-count]');
    if (label) label.textContent = compactSearchMetricsLabel(model);
    control.querySelectorAll('[data-search-match-nav]').forEach((button) => {
      button.hidden = !sessionNavigation;
      button.disabled = analyzerDisabled || !canNavigate;
    });
  });
  requestAnimationFrame(syncSearchInlineLayout);
}

function maybePreloadSearchTargets() {
  if (historyExcerptActive()) return;
  const search = currentSearchState();
  if (search.scope !== 'session' || !search.q || !state.selectedSessionId) return;
  if (!searchDiscoveryContextReady()) return;
  if (state.searchTargetRegistry.targets.length >= SEARCH_TARGET_PRELOAD_MIN) return;
  if (state.offset >= state.timelineTotal) return;
  if (state.timelineLoading || state.searchTargetPreload.pending || state.searchNavigation.running) return;

  const key = searchTargetPreloadKey();
  if (state.searchTargetPreload.key !== key) {
    state.searchTargetPreload = { key, pages: 0, pending: false, exhausted: false };
  }
  if (state.searchTargetPreload.pages >= SEARCH_TARGET_PRELOAD_MAX_PAGES) return;

  const invocation = beginTimelineSearchBatchInvocation(SEARCH_BATCH_KINDS.PRELOAD, key);
  state.searchTargetPreload.pending = true;
  state.searchTargetPreload.ownerId = invocation.id;
  updateSearchMatchControls();
  loadTimelineSearchBatch({
    kind: SEARCH_BATCH_KINDS.PRELOAD,
    searchKey: key,
    invocation,
    consumedPreloadAttempts: state.searchTargetPreload.pages,
    knownTargetOwnerIds: state.searchTargetRegistry.targets.map((target) => target.ownerId),
    paginationIntent: paginationIntent('search-preload'),
  })
    .catch((error) => {
      if (timelineSearchBatchInvocationIsCurrent(invocation)
          && state.searchTargetPreload.ownerId === invocation.id) showError(error);
    })
    .finally(() => {
      if (!timelineSearchBatchInvocationIsCurrent(invocation)
          || state.searchTargetPreload.key !== key
          || state.searchTargetPreload.ownerId !== invocation.id) return;
      state.searchTargetPreload.pending = false;
      state.searchTargetPreload.ownerId = 0;
      updateSearchMatchControls();
      if (state.searchTargetRegistry.targets.length < SEARCH_TARGET_PRELOAD_MIN) {
        maybePreloadSearchTargets();
      }
    });
}

function liveSearchTargetBinding(target, surface) {
  return searchTargets.liveBinding(target, surface, (node, candidate) => (
    node?.isConnected && !node.closest('.searchSupplement[hidden]') && node.dataset.searchTargetId === candidate.id
  ));
}

function liveSearchTargetNode(target) {
  const mark = liveSearchTargetBinding(target, 'timeline') || liveSearchTargetBinding(target, 'inspector');
  if (mark || !target) return mark;
  // Readable phrases can cross Markdown nodes or live in link text excluded by
  // the highlighter. The canonical event remains a valid event-level landing.
  const card = timelineCardLifecycle.lookup(target.ownerId)?.articleNode
    || el.timeline.querySelector(`[data-event-id="${CSS.escape(target.ownerId)}"]`);
  if (card?.dataset.searchAnchorKey === state.searchTargetRegistry.key) return card;
  const inspector = el.detail.querySelector('.inspector');
  return inspector?.dataset.searchAnchorEvent === target.ownerId
    && inspector.dataset.searchAnchorKey === state.searchTargetRegistry.key ? inspector : null;
}

function endProgrammaticSearchScrollGuard() {
  if (state.searchProgrammaticScroll.timer) clearTimeout(state.searchProgrammaticScroll.timer);
  state.searchProgrammaticScroll.active = false;
  state.searchProgrammaticScroll.timer = 0;
}

function scheduleProgrammaticSearchScrollGuard(timeout) {
  state.searchProgrammaticScroll.active = true;
  if (state.searchProgrammaticScroll.timer) clearTimeout(state.searchProgrammaticScroll.timer);
  state.searchProgrammaticScroll.timer = setTimeout(() => {
    endProgrammaticSearchScrollGuard();
  }, timeout);
}

function beginProgrammaticSearchScroll() {
  clearTimelineUserPaginationIntent();
  scheduleProgrammaticSearchScrollGuard(1500);
}

function keepProgrammaticSearchScrollGuard() {
  if (!state.searchProgrammaticScroll.active) return;
  scheduleProgrammaticSearchScrollGuard(250);
}

function setActiveSearchTarget(target, options = {}) {
  state.searchHighlight.marks.forEach((mark) => mark.classList.remove('activeSearchMark'));
  if (!target) {
    state.searchTargetRegistry.activeTargetId = '';
    updateSearchMatchControls();
    return false;
  }

  state.searchTargetRegistry.activeTargetId = target.id;
  let mark = liveSearchTargetNode(target);
  if (mark?.classList.contains('searchMark')) mark.classList.add('activeSearchMark');

  if (options.scroll || options.syncDetail) {
    const confirmedEventDetail = isSelectedEventDetailView()
      && state.detailView.origin === DETAIL_VIEW_ORIGIN_USER;
    if (!(options.passive && confirmedEventDetail)) {
      state.selectedEventId = target.ownerId;
      updateSelectedTimelineEvent();
      const item = canonicalTimelineEvent(target.ownerId);
      if (options.syncDetail) {
        const confirmedCurrentEvent = confirmedEventDetail && state.detailView.eventId === item?.id;
        if (item && !confirmedCurrentEvent) {
          showInspector(item, { replace: true, origin: DETAIL_VIEW_ORIGIN_SEARCH });
          mark = liveSearchTargetNode(target);
        }
      }
      if (item && options.scroll && !options.passive) syncStaticEventLink(item);
    }
  }

  if (options.scroll && mark) {
    beginProgrammaticSearchScroll();
    // A project jump can span hundreds of expanded cards. Animating past
    // them would request Details for each intermediate viewport.
    searchHighlighter.reveal(mark, options.projectArrival ? { behavior: 'instant' } : {});
    if (options.projectArrival) recordProjectScrollPosition();
  }
  updateSearchMatchControls();
  return Boolean(mark);
}

function refreshSearchHighlights(options = {}) {
  const roots = highlightRoots();
  roots.forEach(syncSearchSupplements);
  const searchKey = syncSearchTargetRegistryKey();
  const previousActiveTargetId = state.searchTargetRegistry.activeTargetId;
  searchTargets.resetBindings(state.searchTargetRegistry.targets);
  roots.forEach((root) => searchHighlighter.clear(root));

  const query = currentSearchState().q;
  const terms = highlightTerms();
  const marks = [];
  if (terms.length) {
    discoverCanonicalSearchTargets(searchKey);
    const targetsById = new Map(state.searchTargetRegistry.targets.map((target) => [target.id, target]));
    for (const owner of searchableHighlightOwners()) {
      const ownerMarks = searchHighlighter.apply(owner.root, terms);
      ownerMarks.forEach((mark, occurrence) => bindSearchTarget(owner, occurrence, mark, targetsById));
      marks.push(...ownerMarks);
    }
  }
  state.searchHighlight = { query, marks };

  if (!query) resetSearchTargetRegistry(searchKey);
  const activeTargetStillKnown = options.preserveActive
    && state.searchTargetRegistry.targets.some((target) => target.id === previousActiveTargetId);
  if (!activeTargetStillKnown) {
    state.searchTargetRegistry.activeTargetId = state.searchTargetRegistry.targets
      .find((candidate) => liveSearchTargetNode(candidate))?.id || '';
  }

  const target = activeSearchTarget();
  if (target) {
    setActiveSearchTarget(target, {
      scroll: false,
      syncDetail: options.syncDetail,
      passive: options.passive,
    });
  } else {
    updateSearchMatchControls();
  }
  applyPageEventHighlight();
  convergeSelectedEventDetailView();
  if (options.allowPreload !== false) maybePreloadSearchTargets();
}

function prepareScopedSearchOwnerRefresh(surface, ownerId, root) {
  if (!['timeline', 'inspector'].includes(surface) || !root?.isConnected) {
    throw new Error('Scoped search owner is not mounted');
  }
  const query = currentSearchState().q;
  if (state.searchScope !== 'session'
      || !searchDiscoveryContextReady()
      || state.searchHighlight.query !== query
      || state.searchTargetRegistry.key !== searchTargetKey()) {
    throw new Error('Scoped search context is stale');
  }
  const expectedSurfaceContext = surface === 'timeline'
    ? timelineSearchSurfaceContextKey()
    : detailSearchSurfaceContextKey();
  if (state.searchSurfaceContexts[surface === 'timeline' ? 'timeline' : 'detail']
      !== expectedSurfaceContext) {
    throw new Error('Scoped search surface is stale');
  }
  const rootMarks = [...root.querySelectorAll('mark.searchMark')];
  const trackedMarks = new Set(state.searchHighlight.marks);
  if (rootMarks.some((mark) => !trackedMarks.has(mark))) {
    throw new Error('Scoped search marks are not tracked');
  }
  const targets = state.searchTargetRegistry.targets.filter((target) => target.ownerId === ownerId);
  if (targets.length > 1) throw new Error('Scoped search owner has duplicate canonical targets');
  const target = targets[0] || null;
  const terms = highlightTerms();
  const canonicalEvent = canonicalTimelineEvent(ownerId);
  if (terms.length && canonicalEvent?.hasSearchHit && !target) {
    throw new Error('Scoped search owner is missing its canonical target');
  }
  if (target) {
    const bindings = target.bindings?.[surface];
    if (!Array.isArray(bindings)
        || bindings.some((node) => !node?.isConnected || !root.contains(node))) {
      throw new Error('Scoped search target bindings are stale');
    }
    const boundMarks = rootMarks.filter((mark) => mark.dataset.searchTargetId === target.id);
    if (rootMarks.length !== bindings.length
        || boundMarks.length !== bindings.length
        || boundMarks.some((mark) => !bindings.includes(mark))) {
      throw new Error('Scoped search target binding parity failed');
    }
  } else if (rootMarks.some((mark) => mark.dataset.searchTargetId)) {
    throw new Error('Scoped visual marks reference an unknown target');
  }
  return {
    surface,
    ownerId,
    root,
    rootMarks,
    target,
    targetBindings: target?.bindings[surface] || null,
    terms,
  };
}

function detachScopedSearchOwner(prepared) {
  const affectedMarks = new Set(prepared.rootMarks);
  state.searchHighlight = {
    query: state.searchHighlight.query,
    marks: state.searchHighlight.marks.filter((mark) => !affectedMarks.has(mark)),
  };
  if (prepared.target) {
    const removed = searchTargets.resetSurfaceBindings(prepared.target, prepared.surface);
    if (removed !== prepared.targetBindings) {
      throw new Error('Scoped search target reset failed');
    }
  }
  searchHighlighter.clear(prepared.root);
}

function applyScopedSearchOwner(prepared, root = prepared.root) {
  if (!root?.isConnected) throw new Error('Scoped search replacement root is not mounted');
  syncSearchSupplements(root);
  const marks = prepared.terms.length ? searchHighlighter.apply(root, prepared.terms) : [];
  if (prepared.target) {
    const owner = { surface: prepared.surface, ownerId: prepared.ownerId, root };
    marks.forEach((mark, occurrence) => {
      if (!bindSearchTarget(owner, occurrence, mark, new Map([[prepared.target.id, prepared.target]]))) {
        throw new Error('Scoped search target rebind failed');
      }
    });
  }
  state.searchHighlight = {
    query: state.searchHighlight.query,
    marks: [...state.searchHighlight.marks, ...marks],
  };
  return marks;
}

function restoreScopedActiveSearchPresentation(ownerId, refreshedSurfaces) {
  const target = activeSearchTarget();
  if (target?.ownerId === ownerId) {
    for (const surface of refreshedSurfaces) {
      for (const mark of target.bindings?.[surface] || []) {
        mark.classList.remove('activeSearchMark');
      }
    }
    const liveMark = liveSearchTargetNode(target);
    if (liveMark?.classList.contains('searchMark') && !liveMark.classList.contains('activeSearchMark')) {
      liveMark.classList.add('activeSearchMark');
    }
  }
}

function refreshAppendedSearchHighlights(suffixEvents, owners, baseTimelineIndex, expectedSearchKey) {
  const searchKey = syncSearchTargetRegistryKey();
  if (searchKey !== expectedSearchKey) throw new Error('Search target context changed during Timeline append');
  const previousActiveTargetId = state.searchTargetRegistry.activeTargetId;
  const query = currentSearchState().q;
  const terms = highlightTerms();
  const appendedMarks = [];

  if (terms.length) {
    const result = searchTargets.discover(
      state.searchTargetRegistry.targets,
      searchKey,
      suffixEvents,
      { baseTimelineIndex },
    );
    state.searchTargetRegistry.targets = result.targets;
    const targetsById = new Map(result.targets.map((target) => [target.id, target]));
    for (const owner of owners) {
      if (owner.articleNode.classList.contains('hiddenByProfile')) continue;
      const searchableOwner = {
        surface: 'timeline',
        ownerId: owner.eventId,
        root: owner.articleNode,
      };
      syncSearchSupplements(owner.articleNode);
      const ownerMarks = searchHighlighter.apply(owner.articleNode, terms);
      ownerMarks.forEach((mark, occurrence) => (
        bindSearchTarget(searchableOwner, occurrence, mark, targetsById)
      ));
      appendedMarks.push(...ownerMarks);
    }
  }

  state.searchHighlight = {
    query,
    marks: [...state.searchHighlight.marks, ...appendedMarks],
  };
  const preservedActive = state.searchTargetRegistry.targets.find((target) => (
    target.id === previousActiveTargetId && liveSearchTargetNode(target)
  ));
  const active = preservedActive
    || state.searchTargetRegistry.targets.find((target) => liveSearchTargetNode(target))
    || null;
  state.searchTargetRegistry.activeTargetId = active?.id || '';
  const activeMark = active ? liveSearchTargetNode(active) : null;
  if (activeMark?.classList.contains('searchMark')) activeMark.classList.add('activeSearchMark');
  updateSearchMatchControls();
  convergeSelectedEventDetailView();
  maybePreloadSearchTargets();
}

function persistedDisplayOverride(eventId) {
  return folds.get(state.selectedSessionId, eventId);
}

function waitForTimelineIdle() {
  if (!state.timelineLoading) return Promise.resolve();
  return new Promise((resolve) => {
    const poll = () => {
      if (!state.timelineLoading) resolve();
      else setTimeout(poll, 25);
    };
    poll();
  });
}

function timelineSearchTargets(eventId) {
  return state.searchTargetRegistry.targets.filter((target) => (
    target.ownerId === eventId && liveSearchTargetBinding(target, 'timeline')
  ));
}

function searchOperationIsCurrent(searchKey, invocation) {
  return searchTargetPreloadKey() === searchKey
    && (!invocation || timelineSearchBatchInvocationIsCurrent(invocation));
}

function searchTargetIsCurrent(searchKey, options) {
  return searchOperationIsCurrent(searchKey, options.invocation)
    && (!options.projectArrival || options.projectArrival());
}

async function settleSearchTargetDetails(event, searchKey, options) {
  if (displayState(event) === 'expanded') await loadEventDetail(event);
  if (!searchTargetIsCurrent(searchKey, options)) return false;
  // A visible patch above the hit can still be loading. A project jump
  // should not wait for the entire preceding transcript.
  const visible = loadVisibleExpandedDetails();
  if (!options.projectArrival) {
    await Promise.all(Object.values(state.detailPending));
  } else {
    // A long body can push another pending card out of view. Recheck only
    // the original visible requests after each completion, without expanding
    // the wait to newly discovered cards.
    while (visible.size) {
      await Promise.race(visible.keys());
      if (!searchTargetIsCurrent(searchKey, options)) return false;
      if (visible.size === 1) break;
      const pending = new Set(Object.values(state.detailPending));
      const bounds = visibleTimelineBounds();
      for (const [request, eventId] of visible) {
        // A necessary fallback can remount the original visible event.
        const article = pending.has(request)
          && el.timeline.querySelector(`.event[data-event-id="${CSS.escape(eventId)}"]`);
        if (!article || !rectIntersectsScrollport(article.getBoundingClientRect(), bounds, true)) {
          visible.delete(request);
        }
      }
    }
  }
  return searchTargetIsCurrent(searchKey, options);
}

async function materializeSearchEvent(event, direction, options = {}) {
  if (!searchTargetIsCurrent(options.searchKey, options)) return false;
  await ensureEventLoaded(event.id, { allowSearchTargetPreload: false });
  if (!searchTargetIsCurrent(options.searchKey, options)) return false;
  const loaded = canonicalTimelineEvent(event.id) || event;
  if (!await settleSearchTargetDetails(loaded, options.searchKey, options)) return false;
  let targets = timelineSearchTargets(loaded.id);
  if (targets.length) return direction < 0 ? targets[targets.length - 1] : targets[0];

  const override = persistedDisplayOverride(loaded.id);
  if (override && override !== 'expanded') return false;
  const needsTransientExpansion = !override && displayState(loaded) !== 'expanded';

  await loadEventDetail(loaded);
  if (!searchTargetIsCurrent(options.searchKey, options)) return false;
  if (needsTransientExpansion) addSearchTransientExpansion(loaded.id);
  renderTimeline();
  targets = timelineSearchTargets(loaded.id);
  return (direction < 0 ? targets[targets.length - 1] : targets[0]) || false;
}

async function resolveSearchTargetNode(target, searchKey, options) {
  if (!searchTargetIsCurrent(searchKey, options)) return null;
  const loaded = target && canonicalTimelineEvent(target.ownerId);
  // A project arrival just settled its original visible set during
  // materialization. Revalidate the target without adopting new waiters.
  if (!options.projectArrival && loaded && !await settleSearchTargetDetails(loaded, searchKey, options)) return null;
  let node = liveSearchTargetNode(target);
  if (node || !target || !searchTargetIsCurrent(searchKey, options)) return node;

  await ensureEventLoaded(target.ownerId, { allowSearchTargetPreload: false });
  if (!searchTargetIsCurrent(searchKey, options)) return null;
  node = liveSearchTargetNode(target);

  const event = canonicalTimelineEvent(target.ownerId);
  if (!event) return null;
  if (!node) {
    const override = persistedDisplayOverride(event.id);
    const needsTransientExpansion = !override && displayState(event) !== 'expanded';
    await loadEventDetail(event);
    if (!searchTargetIsCurrent(searchKey, options)) return null;
    if (needsTransientExpansion) addSearchTransientExpansion(event.id);
    renderTimeline();
  }
  if (!liveSearchTargetNode(target) && trajectoryPresentationActive()) {
    showInspector(event, { replace: true, passive: true, origin: DETAIL_VIEW_ORIGIN_SEARCH });
    await loadEventDetail(event);
    if (!searchTargetIsCurrent(searchKey, options)) return null;
  }
  return liveSearchTargetNode(target);
}

async function activateSearchTarget(target, options = {}) {
  if (!target) return false;
  const searchKey = state.searchTargetRegistry.key;
  if (!searchTargetIsCurrent(searchKey, options)) return false;
  const node = await resolveSearchTargetNode(target, searchKey, options);
  if (!searchTargetIsCurrent(searchKey, options)) return false;
  if (!node) {
    setActiveSearchTarget(activeSearchTarget());
    return false;
  }
  return setActiveSearchTarget(target, options);
}

async function activateSearchTargetCandidates(candidates, options, attempted, searchKey) {
  for (const target of candidates) {
    if (!searchOperationIsCurrent(searchKey, options.invocation)) return false;
    if (!target || attempted.has(target.id)) continue;
    attempted.add(target.id);
    if (await activateSearchTarget(target, options)) return true;
    if (!searchOperationIsCurrent(searchKey, options.invocation)) return false;
  }
  return false;
}

async function materializeNextSearchTarget(direction, invocation) {
  const search = currentSearchState();
  if (!search.q || !state.timelineSearchMatchCount || !searchDiscoveryContextReady()) return false;
  const searchKey = searchTargetPreloadKey();
  if (!searchOperationIsCurrent(searchKey, invocation)) return false;
  const currentTarget = activeSearchTarget();
  const activeEventId = currentTarget?.ownerId || '';
  const activeEventIndex = state.currentEvents.findIndex((event) => event.id === activeEventId);
  const initiallyKnownTargetIds = new Set(state.searchTargetRegistry.targets.map((target) => target.id));
  const attempted = new Set();

  const tryEvents = async (events) => {
    for (const event of events) {
      if (!searchOperationIsCurrent(searchKey, invocation)) return false;
      if (!event.hasSearchHit || attempted.has(event.id)) continue;
      attempted.add(event.id);
      const newlyDiscovered = timelineSearchTargets(event.id)
        .filter((target) => !initiallyKnownTargetIds.has(target.id));
      if (newlyDiscovered.length) {
        return direction < 0 ? newlyDiscovered[newlyDiscovered.length - 1] : newlyDiscovered[0];
      }
      const target = await materializeSearchEvent(event, direction, { searchKey, invocation });
      if (target) return target;
      if (!searchOperationIsCurrent(searchKey, invocation)) return false;
    }
    return false;
  };

  if (direction >= 0) {
    const scanOffset = activeEventIndex >= 0 ? activeEventIndex + 1 : 0;
    let target = await tryEvents(state.currentEvents.slice(scanOffset));
    if (target) return target;
    if (!searchOperationIsCurrent(searchKey, invocation)) return false;
    if (state.offset < state.timelineTotal) {
      const batchStart = state.currentEvents.length;
      const outcome = await loadTimelineSearchBatch({
        kind: SEARCH_BATCH_KINDS.NAVIGATION,
        navigationDirection: 'forward',
        searchKey,
        invocation,
        paginationIntent: paginationIntent('search-navigation'),
      });
      if (!timelineSearchBatchOutcomeIsCurrent(outcome, invocation)) return false;
      target = await tryEvents(state.currentEvents.slice(batchStart));
      if (target) return target;
    }
    if (activeEventIndex >= 0) {
      return tryEvents(state.currentEvents.slice(0, activeEventIndex));
    }
    return false;
  }

  if (activeEventIndex >= 0) {
    const target = await tryEvents(state.currentEvents.slice(0, activeEventIndex).reverse());
    if (target) return target;
    if (!searchOperationIsCurrent(searchKey, invocation)) return false;
  }

  if (state.offset < state.timelineTotal) {
    const outcome = await loadTimelineSearchBatch({
      kind: SEARCH_BATCH_KINDS.NAVIGATION,
      navigationDirection: 'reverse',
      searchKey,
      invocation,
      paginationIntent: paginationIntent('search-navigation'),
    });
    if (!timelineSearchBatchOutcomeIsCurrent(outcome, invocation)) return false;
  }
  if (!searchOperationIsCurrent(searchKey, invocation)) return false;
  const wrapStart = activeEventIndex >= 0 ? activeEventIndex + 1 : 0;
  return tryEvents(state.currentEvents.slice(wrapStart).reverse());
}

async function loadMoreSearchTargets() {
  const search = currentSearchState();
  if (search.scope !== 'session' || !search.q || !state.selectedSessionId) return false;
  if (!searchDiscoveryContextReady() || state.searchNavigation.running || state.searchTargetPreload.pending) return false;
  const searchKey = searchTargetPreloadKey();
  if (state.searchTargetPreload.key !== searchKey) {
    state.searchTargetPreload = { key: searchKey, pages: 0, pending: false, exhausted: false };
  }
  const beforeIds = new Set(state.searchTargetRegistry.targets.map((target) => target.id));
  const knownTargetOwnerIds = state.searchTargetRegistry.targets.map((target) => target.ownerId);
  const previousExhausted = state.searchTargetPreload.exhausted;
  const invocation = beginTimelineSearchBatchInvocation(SEARCH_BATCH_KINDS.LOAD_MORE, searchKey);
  state.searchTargetPreload.pending = true;
  state.searchTargetPreload.ownerId = invocation.id;
  updateSearchMatchControls();
  try {
    const outcome = await loadTimelineSearchBatch({
      kind: SEARCH_BATCH_KINDS.LOAD_MORE,
      searchKey,
      invocation,
      knownTargetOwnerIds,
      priorLoadMoreExhausted: previousExhausted,
      paginationIntent: paginationIntent('search-load-more'),
    });
    if (!timelineSearchBatchOutcomeIsCurrent(outcome, invocation)) return false;
    const addedIds = state.searchTargetRegistry.targets
      .map((target) => target.id)
      .filter((id) => !beforeIds.has(id));
    if (addedIds.length) {
      state.searchTargetPreload.exhausted = false;
      return true;
    }
    state.searchTargetPreload.exhausted = Boolean(outcome?.decision?.exhausted);
    return false;
  } catch (error) {
    if (timelineSearchBatchInvocationIsCurrent(invocation)
        && state.searchTargetPreload.ownerId === invocation.id) {
      state.searchTargetPreload.exhausted = previousExhausted;
    }
    throw error;
  } finally {
    if (timelineSearchBatchInvocationIsCurrent(invocation)
        && state.searchTargetPreload.key === searchKey
        && state.searchTargetPreload.ownerId === invocation.id) {
      state.searchTargetPreload.pending = false;
      state.searchTargetPreload.ownerId = 0;
      updateSearchMatchControls();
    }
  }
}

async function navigateSearchMatch(direction) {
  const searchKey = syncSearchTargetRegistryKey();
  await waitForTimelineIdle();
  if (searchTargetPreloadKey() !== searchKey) return false;
  if (!searchDiscoveryContextReady()) return false;
  const invocation = beginTimelineSearchBatchInvocation(
    SEARCH_BATCH_KINDS.NAVIGATION,
    searchKey,
  );
  if (!timelineSearchBatchInvocationIsCurrent(invocation)) return false;
  reconcileSearchTransientExpansions();
  if (!state.searchTargetRegistry.targets.length) {
    refreshSearchHighlights({ preserveActive: true, syncDetail: true });
  }
  const targets = state.searchTargetRegistry.targets;
  if (!targets.length) {
    const materialized = await materializeNextSearchTarget(direction, invocation);
    if (!timelineSearchBatchInvocationIsCurrent(invocation)) return false;
    return activateSearchTarget(materialized, {
      scroll: true,
      syncDetail: true,
      invocation,
    });
  }

  const options = { scroll: true, syncDetail: true, invocation };
  const attempted = new Set();
  const activeTargetId = state.searchTargetRegistry.activeTargetId;
  const current = searchTargetIndex();
  const beforeBoundary = current < 0
    ? (direction < 0 ? [...targets].reverse() : [...targets])
    : direction < 0
      ? targets.slice(0, current).reverse()
      : targets.slice(current + 1);
  if (await activateSearchTargetCandidates(beforeBoundary, options, attempted, searchKey)) return true;
  if (!timelineSearchBatchInvocationIsCurrent(invocation)) return false;

  const knownBeforeMaterialization = new Set(
    state.searchTargetRegistry.targets.map((target) => target.id),
  );
  const materialized = await materializeNextSearchTarget(direction, invocation);
  if (materialized && await activateSearchTargetCandidates(
    [materialized], options, attempted, searchKey,
  )) return true;
  if (!timelineSearchBatchInvocationIsCurrent(invocation)) return false;

  const newlyRegistered = state.searchTargetRegistry.targets.filter(
    (target) => !knownBeforeMaterialization.has(target.id),
  );
  if (await activateSearchTargetCandidates(
    direction < 0 ? newlyRegistered.reverse() : newlyRegistered,
    options,
    attempted,
    searchKey,
  )) return true;
  if (!timelineSearchBatchInvocationIsCurrent(invocation)) return false;

  const updatedTargets = state.searchTargetRegistry.targets;
  const updatedCurrent = updatedTargets.findIndex((target) => target.id === activeTargetId);
  const wrapped = updatedCurrent < 0
    ? (direction < 0 ? [...updatedTargets].reverse() : [...updatedTargets])
    : direction < 0
      ? updatedTargets.slice(updatedCurrent).reverse()
      : updatedTargets.slice(0, updatedCurrent + 1);
  return activateSearchTargetCandidates(wrapped, options, attempted, searchKey);
}

function clearQueuedSearchNavigations() {
  const queued = state.searchNavigation.queue.splice(0);
  queued.forEach(({ resolve }) => resolve(false));
}

async function drainSearchNavigationQueue() {
  if (state.searchNavigation.running) return;
  state.searchNavigation.running = true;
  updateSearchMatchControls();
  try {
    while (state.searchNavigation.queue.length) {
      const item = state.searchNavigation.queue.shift();
      try {
        item.resolve(await navigateSearchMatch(item.direction));
      } catch (error) {
        item.reject(error);
      }
    }
  } finally {
    state.searchNavigation.running = false;
    updateSearchMatchControls();
    maybePreloadSearchTargets();
  }
}

function queueSearchNavigation(direction) {
  const normalizedDirection = direction < 0 ? -1 : 1;
  const pending = new Promise((resolve, reject) => {
    state.searchNavigation.queue.push({ direction: normalizedDirection, resolve, reject });
  });
  drainSearchNavigationQueue();
  return pending;
}

function scheduleSearchHighlightRefresh(options = {}) {
  if (state.searchHighlightTimer) clearTimeout(state.searchHighlightTimer);
  const scheduledKey = searchTargetKey();
  state.searchHighlightTimer = setTimeout(() => {
    state.searchHighlightTimer = 0;
    if (scheduledKey !== searchTargetKey()) return;
    refreshSearchHighlights(options);
    renderResultSummary();
  }, SEARCH_HIGHLIGHT_INPUT_DELAY_MS);
}

function currentQuery(extra = {}, options = {}) {
  const params = new URLSearchParams();
  const filters = currentSearchState();
  if (options.includeExpression !== false) {
    if (options.includeQ !== false && filters.q) params.set('q', filters.q);
    if (filters.kind) params.set('kind', filters.kind);
    if (filters.status) params.set('status', filters.status);
    if (filters.codeModeRequest) params.set('codeModeRequest', filters.codeModeRequest);
    if (filters.file) params.set('file', filters.file);
  }
  if (options.includeLayer !== false && filters.layer) params.set('layer', filters.layer);
  for (const [key, value] of Object.entries(extra)) {
    if (value !== '' && value != null) params.set(key, value);
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

function detailKey(sessionId, layerId, eventId) {
  return `${sessionId}:${layerId}:${eventId}`;
}

function detailSelectionContextKey() {
  const search = currentSearchState();
  return JSON.stringify([
    state.repoRoot,
    search.scope,
    state.selectedSessionId,
    search.layer,
    search.kind,
    search.status,
    search.file,
    search.codeModeRequest,
    state.locale,
    state.detailCacheGeneration,
  ]);
}

function clearContextReveal(options = {}) {
  const hadReveal = Boolean(state.contextReveal || state.contextRevealPending);
  requestOwners.contextEventEnvelope.abort();
  state.contextReveal = null;
  state.contextRevealPending = null;
  state.contextRevealRequestId += 1;
  if (options.clearParentCache !== false) state.contextParentCache = Object.create(null);
  if (options.render && hadReveal) renderTimeline();
  else if (options.syncDom !== false) syncContextRevealDom();
  return hadReveal;
}

function detachedContextEvent(eventId) {
  return state.contextParentCache?.[String(eventId || '')] || null;
}

function reconcileContextRevealState() {
  if (!state.contextReveal) return false;
  const next = navigationApi.reconcileContextReveal({
    reveal: state.contextReveal,
    sessionId: state.selectedSessionId,
    layerId: activeLayerId(),
    dataContext: timelineDataContextKey(),
    foldingContext: foldingProfileSearchContextKey(),
    detailGeneration: state.detailCacheGeneration,
    events: state.currentEvents,
  });
  if (next) return false;
  clearContextReveal({ render: false });
  return true;
}

function detailRequestKeyForSelection() {
  return state.detailSelectionKey.replace(/^raw:/, '');
}

function invalidateDetailSelection() {
  requestOwners.rawReferences.abort();
  const key = detailRequestKeyForSelection();
  detailRequestControllers.get(key)?.abort();
  state.detailSelectionKey = '';
}

function isCurrentDetailSelection(type, key, eventId, context) {
  return state.searchScope === 'session'
    && state.detailSelectionKey === key
    && state.detailView?.type === type
    && state.detailView?.eventId === eventId
    && detailSelectionContextKey() === context;
}

function resetDetailPane() {
  clearContextReveal({ render: false });
  invalidateDetailSelection();
  state.selectedEventId = '';
  state.navigationCategoryId = '';
  state.navigationCategoryManualId = '';
  state.detailHistory = [];
  state.searchTargetPreload = { key: '', pages: 0, pending: false, exhausted: false };
  state.detailView = { type: 'profileRules' };
  renderProfileRulesPane({ reveal: false });
  updateSelectedTimelineEvent();
}

function cloneProfile(profile) {
  return JSON.parse(JSON.stringify(profile || {}));
}

function defaultRules() {
  return { kindStates: {}, codeModeRequestStates: {}, fallback: 'summary', conditions: [] };
}

function normalizeProfiles(profiles) {
  return (Array.isArray(profiles) ? profiles : []).map((profile) => ({
    ...profile,
    rules: normalizeRules(profile.rules || defaultRules()),
  }));
}

function activeProfile() {
  return state.profiles.find((profile) => profile.id === state.profileId)
    || state.profiles.find((profile) => profile.id === 'narrative')
    || state.profiles[0]
    || i18n.localizeProfile({ id: 'narrative', name: 'narrative', description: '', rules: defaultRules() }, state.locale);
}

function renderProfileOptions() {
  return state.profiles.map((profile) => (
    `<option value="${escapeHtml(profile.id)}" title="${escapeHtml(profile.description || '')}">${escapeHtml(profile.name || profile.id)}</option>`
  )).join('');
}

function renderProfileInfoItems() {
  const dirty = profileDirty();
  const rows = state.profiles.map((profile) => {
    const active = profile.id === state.profileId;
    const custom = !isBuiltinProfile(profile.id);
    const description = profile.description || t('profileInfoMissingDescription');
    const badges = [
      custom ? `<span class="profileInfoBadge">${escapeHtml(t('customStrategyBadge'))}</span>` : '',
      active && dirty ? `<span class="profileInfoBadge">${escapeHtml(t('unsavedBadge'))}</span>` : '',
    ].filter(Boolean).join('');
    return `<div class="profileInfoItem${active ? ' active' : ''}">
      <strong><span>${escapeHtml(profile.name || profile.id)}</span>${badges}</strong>
      <p>${escapeHtml(description)}</p>
    </div>`;
  }).join('');
  const listHtml = rows || `<div class="profileInfoItem"><p>${escapeHtml(t('profileInfoEmpty'))}</p></div>`;
  const rulesHint = returnableRulesEventDetailView() ? t('returnFromFoldingRules') : t('editFoldingRules');
  return `<header class="profileInfoActionHint">${escapeHtml(rulesHint)}</header>${listHtml}`;
}

function profileInfoLabel() {
  const profile = activeProfile();
  const description = profile.description || t('profileInfoMissingDescription');
  return t('profileInfoLabel', { name: profile.name || profile.id, description });
}

function positionProfileInfoPopover(slot = profileInfoSlot) {
  const popover = slot?.querySelector('.profileInfoPopover');
  if (!popover) return;
  popover.style.removeProperty('--profile-info-shift-x');
  if (window.matchMedia('(max-width: 760px)').matches) return;
  const rect = popover.getBoundingClientRect();
  if (!rect.width) return;
  const margin = 8;
  let shift = 0;
  if (rect.left < margin) shift = margin - rect.left;
  else if (rect.right > window.innerWidth - margin) shift = (window.innerWidth - margin) - rect.right;
  if (shift !== 0) popover.style.setProperty('--profile-info-shift-x', `${Math.round(shift)}px`);
}

function ensureProfileInfoSlot() {
  if (profileInfoSlot) return profileInfoSlot;
  profileInfoSlot = document.createElement('span');
  profileInfoSlot.className = 'profileInfoSlot';
  profileInfoSlot.innerHTML = `<button class="profileInfoBtn" type="button"><svg class="profileInfoIcon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9"></circle><line x1="12" y1="16" x2="12" y2="11.5"></line><circle cx="12" cy="8" r="0.9" fill="currentColor" stroke="none"></circle></svg></button><div id="profileInfoPopover" class="profileInfoPopover" role="tooltip"></div>`;
  const infoBtn = profileInfoSlot.querySelector('.profileInfoBtn');
  const activateInfoSource = () => {
    if (el.topbarFoldGroup) {
      el.topbarFoldGroup.removeAttribute('data-profile-info-dismissed');
      el.topbarFoldGroup.dataset.profileInfoSource = 'info';
    }
    positionProfileInfoPopover(profileInfoSlot);
  };
  infoBtn?.addEventListener('pointerenter', activateInfoSource);
  infoBtn?.addEventListener('focusin', activateInfoSource);
  profileInfoSlot.addEventListener('pointerenter', () => positionProfileInfoPopover(profileInfoSlot));
  profileInfoSlot.addEventListener('focusin', () => positionProfileInfoPopover(profileInfoSlot));
  profileInfoSlot.addEventListener('pointerleave', () => {
    if (!profileInfoSlot.matches(':focus-within') && !el.profileRulesBtn?.matches(':focus-visible')) {
      el.topbarFoldGroup?.removeAttribute('data-profile-info-dismissed');
    }
  });
  profileInfoSlot.addEventListener('focusout', (event) => {
    if (!profileInfoSlot.matches(':hover') && !profileInfoSlot.contains(event.relatedTarget)) {
      el.topbarFoldGroup?.removeAttribute('data-profile-info-dismissed');
    }
  });
  window.addEventListener('resize', () => {
    if (profileInfoSlot?.matches(':hover, :focus-within') || el.profileRulesBtn?.matches(':hover, :focus-visible')) {
      positionProfileInfoPopover(profileInfoSlot);
    }
  });
  return profileInfoSlot;
}

// Keep the strategy info slot permanently mounted in the topbar picker to avoid width jumps.
function syncProfileInfoSlot(analyzerDisabled = isAnalyzerInteractionDisabled()) {
  const topbarHost = el.profileSelect?.closest('[data-profile-picker-host="topbar"]');
  const slot = ensureProfileInfoSlot();
  const previousHost = slot.closest('[data-profile-picker-host]');
  if (previousHost && previousHost !== topbarHost) previousHost.classList.remove('hasProfileInfo');
  if (!topbarHost) {
    slot.remove();
    return;
  }
  if (slot.parentElement !== topbarHost) topbarHost.appendChild(slot);
  topbarHost.classList.add('hasProfileInfo');
  const button = slot.querySelector('.profileInfoBtn');
  const popover = slot.querySelector('.profileInfoPopover');
  const enabled = !analyzerDisabled && foldingControlsApplicable();
  button.disabled = !enabled;
  button.setAttribute('aria-label', profileInfoLabel());
  button.setAttribute('aria-describedby', popover.id);
  if (el.profileRulesBtn) {
    if (enabled) el.profileRulesBtn.setAttribute('aria-describedby', popover.id);
    else el.profileRulesBtn.removeAttribute('aria-describedby');
  }
  if (!enabled && el.topbarFoldGroup) {
    el.topbarFoldGroup.removeAttribute('data-profile-info-dismissed');
    el.topbarFoldGroup.removeAttribute('data-profile-info-source');
  }
  popover.innerHTML = enabled ? renderProfileInfoItems() : '';
}

function activeProfileRules() {
  return state.profileDraft?.rules || activeProfile().rules || defaultRules();
}

function unsavedProfileDraft() {
  return profileDirty()
    ? { profileId: state.profileId, rules: normalizeRules(cloneProfile(state.profileDraft).rules || defaultRules()) }
    : null;
}

function resetProfileDraft() {
  state.profileDraft = cloneProfile(activeProfile());
  advancePresentationRevision('foldingPresentationRevision');
}

function isBuiltinProfile(profileId) {
  return state.builtinProfiles.some((profile) => profile.id === profileId);
}

function profileDirty() {
  const base = activeProfile();
  return JSON.stringify(state.profileDraft?.rules || {}) !== JSON.stringify(base.rules || {});
}

function saveCustomProfiles(profiles) {
  const normalized = normalizeProfiles(profiles);
  // An explicit Save must succeed before clearing the draft or manual folds.
  try {
    localStorage.setItem(CUSTOM_PROFILES_KEY, JSON.stringify(normalized));
  } catch (error) {
    showError(error);
    return false;
  }
  state.customProfiles = normalized;
  state.profiles = normalizeProfiles([...state.builtinProfiles, ...state.customProfiles]);
  advancePresentationRevision('foldingPresentationRevision');
  return true;
}

function hasOwnRuleForKind(profile, kind) {
  return Boolean(profile?.rules?.kindStates && Object.hasOwn(profile.rules.kindStates, kind));
}

function profileRuleForKind(profile, kind) {
  return hasOwnRuleForKind(profile, kind) ? profile.rules.kindStates[kind] : '';
}

function baseProfileFor(profile) {
  if (!profile?.baseProfileId) return null;
  return state.builtinProfiles.find((candidate) => candidate.id === profile.baseProfileId) || null;
}

function dynamicKindMatchesAnyBuiltin(kind, display) {
  return state.builtinProfiles.some((profile) => profileRuleForKind(profile, kind) === display);
}

function addProfileKindDifferences(kinds, profile, baseProfile = null) {
  if (!profile?.rules?.kindStates) return;
  const base = baseProfile || baseProfileFor(profile);
  for (const kind of Object.keys(profile.rules.kindStates)) {
    if (!foldingApi.isDynamicEditableKind(kind)) {
      if (!base || profileRuleForKind(profile, kind) !== profileRuleForKind(base, kind)) kinds.add(kind);
      continue;
    }
    const display = profileRuleForKind(profile, kind);
    if (base ? display !== profileRuleForKind(base, kind) : !dynamicKindMatchesAnyBuiltin(kind, display)) {
      kinds.add(kind);
    }
  }
  if (!base?.rules?.kindStates) return;
  for (const kind of Object.keys(base.rules.kindStates)) {
    if (foldingApi.isDynamicEditableKind(kind) && profileRuleForKind(profile, kind) !== profileRuleForKind(base, kind)) {
      kinds.add(kind);
    }
  }
}

function knownEventKinds() {
  const kinds = new Set();
  for (const profile of state.customProfiles) addProfileKindDifferences(kinds, profile);
  if (state.profileDraft) addProfileKindDifferences(kinds, state.profileDraft, activeProfile());
  for (const item of state.sessionEventKinds?.main || []) {
    const kind = String(item?.value || '').trim();
    if (kind) kinds.add(kind);
  }
  for (const event of state.currentEvents) {
    if (event.kind) kinds.add(event.kind);
  }
  const projectedCatalogKinds = new Set([
    ...(state.eventKinds?.main || []),
    ...(state.sessionEventKinds?.main || []),
  ].filter((item) => item?.matchField).map((item) => String(item.value || '').trim()).filter(Boolean));
  return [...kinds]
    .filter((kind) => kind !== 'code_mode_operation' && !projectedCatalogKinds.has(kind))
    .sort(compareEditableKinds);
}

function compareEditableKinds(left, right) {
  const leftGroup = foldingApi.editableKindGroup(left);
  const rightGroup = foldingApi.editableKindGroup(right);
  return leftGroup.groupPriority - rightGroup.groupPriority
    || leftGroup.kindPriority - rightGroup.kindPriority
    || kindLabel(left).localeCompare(kindLabel(right))
    || left.localeCompare(right);
}

function groupedEditableKinds(kinds) {
  const byGroup = new Map(EDITABLE_KIND_GROUPS.map((group) => [group.id, { group, kinds: [] }]));
  for (const kind of kinds) {
    const groupId = foldingApi.editableKindGroup(kind).groupId;
    const entry = byGroup.get(groupId) || byGroup.get('other');
    entry.kinds.push(kind);
  }
  return EDITABLE_KIND_GROUPS
    .map((group) => byGroup.get(group.id))
    .filter((entry) => entry && entry.kinds.length)
    .map((entry) => ({
      ...entry,
      kinds: [...entry.kinds].sort(compareEditableKinds),
    }));
}

function editableKindGroupLabel(group) {
  const id = String(group?.id || 'other');
  return t(`kindGroup${id[0].toUpperCase()}${id.slice(1)}Name`);
}

function conditionDefinitions() {
  return CONDITION_DEFINITIONS.map((condition) => i18n.localizeCondition(condition, state.locale));
}

function sourceRefs(event) {
  const refs = event.rawRefs?.length ? event.rawRefs : [event.source];
  return refs.filter((ref) => ref && (ref.rawId || (ref.file && ref.line != null)));
}

function sourceLabel(ref) {
  return sourceReferenceLabel(ref);
}

function rawReferenceUrl(ref) {
  const sessionId = ref?.sessionId || state.selectedSessionId;
  if (ref?.rawId && sessionId) {
    return `/api/sessions/${encodeURIComponent(sessionId)}/raw/${encodeURIComponent(ref.rawId)}`;
  }
  if (ref?.file && ref?.line != null) {
    return `/api/raw?file=${encodeURIComponent(ref.file)}&line=${encodeURIComponent(ref.line)}`;
  }
  return '';
}

function renderChips(values) {
  return values.filter(Boolean).map((value) => `<span class="chip">${escapeHtml(value)}</span>`).join('');
}

function formatList(values, limit = 6) {
  const items = (values || []).filter(Boolean);
  if (!items.length) return '';
  const visible = items.slice(0, limit).join(', ');
  return items.length > limit ? `${visible}, +${items.length - limit} more` : visible;
}

function shortId(value) {
  return String(value || '').slice(0, 8);
}

function shortSessionTitle(value, limit = 54) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text || text.length <= limit) return text;
  return `${text.slice(0, limit - 1).trimEnd()}…`;
}

function sourceKindLabel(value) {
  const option = sourceOptionFor(value);
  return option?.label || humanizeKind(value) || String(value || '');
}

function sourceOptionFor(kind) {
  const option = state.sourceOptions.find((candidate) => (
    typeof candidate === 'string' ? candidate === kind : candidate?.kind === kind
  ));
  return typeof option === 'string' ? { kind: option } : option || null;
}

function supportedSourceKindsForUi() {
  const kinds = [
    ...state.supportedSources,
    ...state.sourceOptions.map((option) => (typeof option === 'string' ? option : option?.kind)),
    ...Object.keys(state.sourceConfigs),
  ];
  return [...new Set(kinds.filter(Boolean))];
}

function sourceHomeFor(kind) {
  const config = state.sourceConfigs[kind];
  if (!config || typeof config !== 'object' || Array.isArray(config) || !Object.hasOwn(config, 'home')) return '';
  return typeof config.home === 'string' ? config.home : '';
}

function sourceHomeOptionFor(kind) {
  return sourceOptionFor(kind)?.homeOption
    || `${String(kind || '').split(/[-_]+/u).filter(Boolean)[0] || 'source'}Home`;
}

function canonicalSourceConfigMapFromPayload(payload) {
  if (!payload || typeof payload !== 'object' || !Object.hasOwn(payload, 'sourceConfigs')) return undefined;
  const sourceConfigs = payload.sourceConfigs;
  if (!sourceConfigs || typeof sourceConfigs !== 'object' || Array.isArray(sourceConfigs)) return null;
  return sourceConfigs;
}

function sourceHomeFromPayload(payload, kind) {
  const sourceConfigs = canonicalSourceConfigMapFromPayload(payload);
  if (sourceConfigs !== undefined) {
    if (sourceConfigs === null) return '';
    if (Object.hasOwn(sourceConfigs, kind)) {
      const config = sourceConfigs[kind];
      if (!config || typeof config !== 'object' || Array.isArray(config) || !Object.hasOwn(config, 'home')) {
        return '';
      }
      return typeof config.home === 'string' && config.home.trim() ? config.home : '';
    }
  }
  const legacy = sourceHomeOptionFor(kind);
  if (typeof payload?.[legacy] === 'string') return payload[legacy];
  return '';
}

function sourceHomeLabel(kind) {
  return t(kind === 'opencode' ? 'sourceDatabaseHomeLabel' : 'sourceHomeLabel', { source: sourceKindLabel(kind) });
}

function sourceHomeInputId(kind) {
  const token = String(kind || 'source').split(/[-_]+/u).filter(Boolean)[0] || 'source';
  return `project${token.charAt(0).toUpperCase()}${token.slice(1)}HomeInput`;
}

function readHomeDraft() {
  const homes = {};
  for (const kind of supportedSourceKindsForUi()) {
    homes[kind] = sourceHomeFor(kind);
  }
  for (const input of el.projectHomeFields?.querySelectorAll('input[data-source-home]') || []) {
    homes[input.dataset.sourceHome] = input.value.trim();
  }
  return homes;
}

function repoStorageKey(sourceKind) {
  return `sessionAnalyzer.repoRoot.${sourceKind}`;
}

const PROJECT_PATH_RULES_STORAGE_KEY = 'sessionAnalyzer.projectPathRules.v1';
const projectPathStorageKey = (kind) => `sessionAnalyzer.projectPath.${kind}`;
const projectPathHomeKey = (home) => normalizeHomePathForCompare(home, { preserveWhitespace: true });

function rememberedProjectPathRules(kind, home) {
  const saved = readJsonStorage(PROJECT_PATH_RULES_STORAGE_KEY, null);
  if (saved?.version !== 1 || !Array.isArray(saved.entries)) return undefined;
  const entry = saved.entries.find((item) => item.sourceKind === kind && projectPathHomeKey(item.home) === projectPathHomeKey(home));
  return entry && Array.isArray(entry.rules) ? structuredClone(entry.rules) : undefined;
}

function sourceConfigForHome(kind, home) {
  const current = state.sourceConfigs[kind];
  // An explicit server rule set, including an explicit clear, wins for its
  // current home. A different home can recover only its own remembered rules.
  const rules = current && projectPathHomeKey(current.home) === projectPathHomeKey(home)
    && Object.hasOwn(current, 'projectPathRules') ? structuredClone(current.projectPathRules)
    : rememberedProjectPathRules(kind, home);
  const desktopDb = kind === 'qoder' && current && projectPathHomeKey(current.home) === projectPathHomeKey(home)
    ? current.desktopDb : undefined;
  return { home, ...(desktopDb === undefined ? {} : { desktopDb }), ...(rules === undefined ? {} : { projectPathRules: rules }) };
}

function persistProjectPathRules() {
  const saved = readJsonStorage(PROJECT_PATH_RULES_STORAGE_KEY, { version: 1, entries: [] });
  const entries = saved?.version === 1 && Array.isArray(saved.entries) ? [...saved.entries] : [];
  for (const [sourceKind, config] of Object.entries(state.sourceConfigs)) {
    if (!Object.hasOwn(config, 'projectPathRules')) continue;
    const entry = { sourceKind, home: config.home, rules: structuredClone(config.projectPathRules) };
    const position = entries.findIndex((item) => item.sourceKind === sourceKind
      && projectPathHomeKey(item.home) === projectPathHomeKey(config.home));
    if (position === -1) entries.push(entry); else entries[position] = entry;
  }
  writeJsonStorage(PROJECT_PATH_RULES_STORAGE_KEY, { version: 1, entries });
}

async function restoreStoredProjectPathRules(payload) {
  if (state.projectPathRulesRestoreAttempted || payload?.historyViewer?.fixedScope) return false;
  state.projectPathRulesRestoreAttempted = true;
  const configs = {};
  for (const [kind, config] of Object.entries(payload.sourceConfigs || {})) {
    if (Object.hasOwn(config, 'projectPathRules')) continue;
    const rules = rememberedProjectPathRules(kind, config.home);
    if (rules !== undefined) configs[kind] = { home: config.home, projectPathRules: rules };
  }
  if (!Object.keys(configs).length) return false;
  await commitSourceConfig(payload.sourceKind, null, configs);
  return true;
}

function projectDescriptor(project) {
  return project?.projectPath?.status === 'valid' ? project.projectPath
    : interpretProjectPath(project?.repoRoot || '', { legacyNamespace: true });
}

function samePayloadProject(left, right) {
  return sameProjectRoot(projectDescriptor(left), projectDescriptor(right));
}

function projectPolicyMatches(payload, policy = state.projectPathPolicyId) {
  return !policy || payload?.projectPathPolicyId === policy;
}

function matchingSavedProject(saved, { projects, hiddenProjects = [] }) {
  const metadata = readJsonStorage(projectPathStorageKey(state.sourceKind), null);
  const descriptor = metadata?.projectPath || interpretProjectPath(saved, { legacyNamespace: true });
  const matches = (project) => sameProjectRoot(projectDescriptor(project), descriptor);
  const project = projects.find(matches) || hiddenProjects.find(matches);
  if (!project || projectHasLegacyAssumption(project)) return null;
  if (metadata) {
    return metadata.version === PROJECT_PATH_VERSION && metadata.repoRoot === saved
      && metadata.policyId === state.projectPathPolicyId && !metadata.legacyAssumption
      && normalizeHomePathForCompare(metadata.sourceHome) === normalizeHomePathForCompare(state.sourceHome)
      ? project : null;
  }
  // Migrate a bare, unambiguous saved root only under the default compatibility
  // policy, using fresh discovery evidence. Unknown // strings stay paused.
  return descriptor.status === 'valid' && !descriptor.legacyAssumption
    && !(state.sourceConfigs[state.sourceKind]?.projectPathRules || []).length ? project : null;
}

function readLastSelectedRepo(sourceKind) {
  const namespaced = preferenceStorage.getItem(repoStorageKey(sourceKind));
  if (sourceKind !== 'codex') return namespaced || '';
  const legacy = preferenceStorage.getItem(LEGACY_REPO_STORAGE_KEY);
  if (namespaced) return namespaced;
  if (legacy) {
    preferenceStorage.setItem(repoStorageKey('codex'), legacy);
  }
  return legacy || '';
}

function writeLastSelectedRepo(sourceKind, repoRoot, appState) {
  if (repoRoot) {
    preferenceStorage.setItem(repoStorageKey(sourceKind), repoRoot);
    const selected = state.projects.find((project) => samePayloadProject(project, appState || { repoRoot }));
    writeJsonStorage(projectPathStorageKey(sourceKind), {
      version: PROJECT_PATH_VERSION, repoRoot, sourceHome: appState?.sourceHome || state.sourceHome,
      policyId: appState?.projectPathPolicyId || state.projectPathPolicyId,
      projectPath: projectDescriptor(appState || { repoRoot }),
      legacyAssumption: projectHasLegacyAssumption(selected) || projectHasLegacyAssumption(appState),
    });
  }
}

function applySourceConfig(payload) {
  if (!payload || typeof payload !== 'object') return;
  const previousPolicy = state.projectPathPolicyId;
  if (Object.hasOwn(payload, 'sourceDiagnostics')) state.sourceDiagnostics = payload.sourceDiagnostics;
  renderSourceDiagnostics();
  renderProjectFailure();
  if (Array.isArray(payload.sourceOptions)) state.sourceOptions = payload.sourceOptions;
  if (Array.isArray(payload.supportedSources)) state.supportedSources = payload.supportedSources;
  if (payload.sourceKind) state.sourceKind = payload.sourceKind;
  const canonicalSourceConfigs = canonicalSourceConfigMapFromPayload(payload);
  const sourceKinds = [...new Set([...supportedSourceKindsForUi(), state.sourceKind].filter(Boolean))];
  const nextSourceConfigs = { ...state.sourceConfigs };
  for (const kind of sourceKinds) {
    const home = sourceHomeFromPayload(payload, kind);
    const hasExplicitCanonicalEntry = canonicalSourceConfigs === null
      || (canonicalSourceConfigs && Object.hasOwn(canonicalSourceConfigs, kind));
    if (hasExplicitCanonicalEntry) {
      if (home) nextSourceConfigs[kind] = { home,
        ...(kind === 'qoder' && typeof canonicalSourceConfigs[kind].desktopDb === 'string'
          ? { desktopDb: canonicalSourceConfigs[kind].desktopDb } : {}),
        ...(Object.hasOwn(canonicalSourceConfigs[kind], 'projectPathRules')
          ? { projectPathRules: structuredClone(canonicalSourceConfigs[kind].projectPathRules) } : {}) };
      else delete nextSourceConfigs[kind];
    } else if (home) {
      nextSourceConfigs[kind] = { home };
    }
  }
  if (canonicalSourceConfigs !== undefined || Object.keys(nextSourceConfigs).length) {
    state.sourceConfigs = nextSourceConfigs;
  }
  if (canonicalSourceConfigs !== undefined) state.sourceHome = sourceHomeFor(state.sourceKind);
  else if (typeof payload.sourceHome === 'string') state.sourceHome = payload.sourceHome;
  else state.sourceHome = sourceHomeFor(state.sourceKind) || state.sourceHome;
  if (Number.isSafeInteger(payload.projectPathVersion)) state.projectPathVersion = payload.projectPathVersion;
  if (typeof payload.projectPathPolicyId === 'string') state.projectPathPolicyId = payload.projectPathPolicyId;
  if (previousPolicy && previousPolicy !== state.projectPathPolicyId) {
    resetProjectObservation();
    invalidateProjectDiscovery();
    resetProjectViewState();
    resetReturnableProject();
    state.projectPath = null;
    state.projectJobId = '';
    stopObservingRefresh();
    state.projectLoadingRoot = '';
    setProjectChoices();
    state.projectPathRestorePaused = Boolean(readLastSelectedRepo(state.sourceKind));
    setProjectMode(true);
  }
  if (Object.hasOwn(payload, 'projectPath')) state.projectPath = payload.projectPath;
  persistProjectPathRules();
}

function absoluteHomePathKind(value) {
  const text = String(value || '').trim();
  if (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(text)) return 'win32';
  if (text.startsWith('/')) return 'posix';
  return '';
}

function normalizeHomePathForCompare(value, { preserveWhitespace = false } = {}) {
  const raw = String(value || '');
  const text = preserveWhitespace ? raw : raw.trim();
  if (!text) return '';
  const pathKind = absoluteHomePathKind(text);
  const win32 = pathKind === 'win32';
  if (!pathKind) return text;
  const parts = text.split(win32 ? /[\\/]+/ : /\/+/).filter(Boolean);
  let root;
  if (win32) {
    if (/^\\\\/.test(text)) {
      root = `\\\\${parts.slice(0, 2).join('\\')}\\`;
      parts.splice(0, 2);
    } else {
      root = `${parts.shift().toLowerCase()}\\`;
    }
  } else {
    root = '/';
  }
  const stack = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') stack.pop();
    else stack.push(part);
  }
  const separator = win32 ? '\\' : '/';
  const normalized = root + stack.join(separator);
  return win32 ? normalized.toLowerCase() : normalized;
}

function clearProjectDiscoveryLoading(requestId) {
  if (requestId === state.projectChooserRequestId) {
    state.projectDiscoveryLoading = false;
  }
}

function invalidateProjectDiscovery() {
  state.projectChooserRequestId += 1;
  state.projectDiscoveryLoading = false;
}

let sessionRelationshipIndexCache = {
  sessions: null,
  earlierBranchBySuccessorId: new Map(),
};

function sessionRelationshipIndex(sessions = state.sessions) {
  if (sessionRelationshipIndexCache.sessions === sessions) return sessionRelationshipIndexCache;
  const earlierBranchBySuccessorId = new Map();
  for (const session of sessions) {
    if (!session.supersededBySessionId || earlierBranchBySuccessorId.has(session.supersededBySessionId)) continue;
    earlierBranchBySuccessorId.set(session.supersededBySessionId, session);
  }
  sessionRelationshipIndexCache = { sessions, earlierBranchBySuccessorId };
  return sessionRelationshipIndexCache;
}

function sessionRelationshipLabel(session, relationships = sessionRelationshipIndex()) {
  if (session.supersededBySessionId) return t('earlierBranch');
  const earlierBranch = relationships.earlierBranchBySuccessorId.get(session.id);
  if (earlierBranch) {
    const parentLabel = shortSessionTitle(earlierBranch.title) || shortId(earlierBranch.id);
    return t('continuesFromEarlierBranch', { parent: parentLabel });
  }
  if (session.derivedKind === 'side' || session.forkEvidence?.origin === 'rewind') {
    const kind = t(session.derivedKind === 'side' ? 'sideConversationKind' : 'rewindKind');
    const parent = shortSessionTitle(session.parentSessionTitle || session.forkedFromSessionTitle)
      || shortId(session.forkEvidence?.sourceSessionId || session.derivedRelationship?.sourceParentSessionId || session.parentSessionId);
    return parent ? t('derivedFrom', { kind, nickname: '', parent }) : kind;
  }
  if (session.isDerivedSession) {
    const parent = shortId(session.parentSessionId);
    const kind = session.derivedKind === 'review'
      ? t('reviewKind')
      : session.derivedKind === 'forked-skill'
        ? t('forkedSkillKind')
        : session.derivedKind === 'workflow-agent'
          ? t('workflowAgentKind')
          : t('subagentKind');
    const nickname = session.agentNickname && session.agentNickname.toLowerCase() !== kind.toLowerCase() ? ` ${session.agentNickname}` : '';
    const parentLabel = shortSessionTitle(session.parentSessionTitle) || parent;
    if (parentLabel) return t('derivedFrom', { kind, nickname, parent: parentLabel });
    return t('derivedSession', { kind, nickname });
  }
  const forkedFrom = shortId(session.forkEvidence?.sourceSessionId || session.forkedFromSessionId);
  const forkedFromLabel = shortSessionTitle(session.forkedFromSessionTitle) || forkedFrom;
  if (forkedFromLabel) return t('forkFrom', { parent: forkedFromLabel });
  return '';
}

function sessionListRelationshipLabel(session, relationships) {
  return sessionRelationshipLabel(session, relationships)
    || (session.forkStorageMode === 'materialized' ? t('materializedFork') : '');
}

function sessionRelationshipTitle(session, fallback = '', relationships = sessionRelationshipIndex()) {
  if (session.supersededBySessionId) return t('earlierBranchExplanation');
  const earlierBranch = relationships.earlierBranchBySuccessorId.get(session.id);
  if (earlierBranch) return earlierBranch.title || earlierBranch.id || fallback;
  if (session.isDerivedSession) return session.parentSessionTitle || session.parentSessionId || fallback;
  return session.forkedFromSessionTitle || session.forkedFromSessionId || fallback;
}

function sessionItemClasses(session, active) {
  const classes = ['sessionItem'];
  if (session.supersededBySessionId) {
    classes.push('secondarySession', 'earlierBranchSession');
  } else if (session.isDerivedSession) {
    classes.push('secondarySession');
    if (session.derivedKind === 'side') classes.push('derived-side');
    else classes.push(session.derivedKind === 'review' ? 'derived-review' : 'derived-subagent');
  }
  if (active) classes.push('active');
  return classes.join(' ');
}

function sessionHierarchy(sessions = state.sessions) {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const attachedParentIds = new Map();
  const childrenByParentId = new Map();
  const desiredParentId = (session) => {
    if (session.supersededBySessionId && byId.has(session.supersededBySessionId)) return session.supersededBySessionId;
    if (session.isDerivedSession && session.parentSessionId && byId.has(session.parentSessionId)) return session.parentSessionId;
    return '';
  };

  for (const session of sessions) {
    const directParentId = desiredParentId(session);
    if (!directParentId) continue;
    const visited = new Set([session.id]);
    let parentId = directParentId;
    let cyclic = false;
    while (parentId && byId.has(parentId)) {
      if (visited.has(parentId)) {
        cyclic = true;
        break;
      }
      visited.add(parentId);
      const parent = byId.get(parentId);
      parentId = desiredParentId(parent);
    }
    if (cyclic) continue;
    attachedParentIds.set(session.id, directParentId);
    const children = childrenByParentId.get(directParentId) || [];
    children.push(session);
    childrenByParentId.set(directParentId, children);
  }

  return {
    roots: sessions.filter((session) => !attachedParentIds.has(session.id)),
    childrenByParentId,
    attachedParentIds,
  };
}

function firstVisibleSession(sessions = state.sessions) {
  return sessionHierarchy(sessions).roots[0] || sessions[0] || null;
}

function expandSessionAncestors(sessionId) {
  const hierarchy = sessionHierarchy();
  const visited = new Set([sessionId]);
  let parentId = hierarchy.attachedParentIds.get(sessionId);
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    state.expandedSessionGroups.add(parentId);
    parentId = hierarchy.attachedParentIds.get(parentId);
  }
}

function isUpdatePlanEvent(event) {
  return navigationApi.isPlanUpdateEvent(event);
}

function metadataRow(label, value) {
  if (value == null || value === '') return '';
  return `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`;
}

function renderInspectorMetadata(event, refs, detail = null) {
  const meta = detail?.meta || event;
  const outputStats = meta.outputStats || event.outputStats || {};
  const channels = meta.channels || event.channels || [];
  const touchedFiles = meta.touchedFiles || event.touchedFiles || [];
  const items = [
    { id: 'time', label: t('time'), value: fmtDate(meta.timestamp || event.timestamp) },
    { id: 'tool', label: t('tool'), value: meta.toolName || event.toolName },
    { id: 'provider', label: t('provider'), value: meta.provider || event.provider },
    { id: 'model', label: t('model'), value: meta.model || event.model },
    { id: 'effort', label: t('reasoningEffort'), value: meta.effort || event.effort },
    { id: 'attributionSkill', label: t('attributionSkill'), value: meta.provenance?.attributionSkill || event.provenance?.attributionSkill },
    { id: 'exitCode', label: t('exitCode'), value: outputStats.exitCode == null ? '' : String(outputStats.exitCode) },
    {
      id: 'duration',
      label: t('duration'),
      value: outputStats.durationMs == null ? '' : `${outputStats.durationMs} ms`,
      aliases: outputStats.durationMs == null ? [] : [String(outputStats.durationMs)],
    },
    { id: 'recordType', label: t('recordType'), value: event.recordType },
    { id: 'channels', label: t('channels'), value: formatList(channels), sourceValues: channels },
    { id: 'touchedFiles', label: t('touchedFiles'), value: formatList(touchedFiles), sourceValues: touchedFiles },
  ];
  return detailPresentationApi
    .filterInspectorMetadata(items, detail?.inspectorSections)
    .map((item) => metadataRow(item.label, item.value))
    .join('');
}

function renderInspectorMetadataSection(event, refs, detail = null) {
  const rows = renderInspectorMetadata(event, refs, detail);
  if (!rows) return '';
  return `<section class="inspectorSection inspectorMetadataSection">
    <h3>${escapeHtml(t('metadata'))}</h3>
    <dl class="inspectorMeta">${rows}</dl>
  </section>`;
}

function renderInspectorRawAction(refs) {
  if (state.rawRecordAvailable === false) return '';
  return `<button class="smallBtn inspectorRawAction" type="button" data-detail-action="raw" aria-label="${escapeHtml(t('rawRefs'))}">${escapeHtml(t('rawAction', { count: refs.length }))}</button>`;
}

function staticEventFragment(event) {
  return staticTransport ? pageEventFragment(eventPermalink(state.selectedSessionId, event)) : '';
}

function renderCopyEventLinkAction(event) {
  const fragment = staticEventFragment(event);
  return fragment ? `<button class="smallBtn" type="button" data-detail-action="copy-event-link" data-event-permalink="${escapeHtml(fragment)}">${escapeHtml(t('copyEventLink'))}</button>` : '';
}

function syncStaticEventLink(event) {
  const fragment = staticEventFragment(event);
  if (fragment) replaceStaticPageFragment(fragment);
}

function clearStaticEventLink() {
  if (staticTransport && pageViewFragment()?.get('view') === 'event') replaceStaticPageFragment('');
}

function replaceStaticPageFragment(fragment) {
  if (fragment === location.hash) return;
  const url = new URL(location.href);
  url.hash = fragment;
  const { sessionAnalyzerPageView: _previousView, ...historyState } = window.history.state || {};
  window.history.replaceState(historyState, '', url.href);
}

function renderCacheMainContextAction(event) {
  const mainEventId = cacheUsageFact(event)?.mainContextEventId;
  if (!mainEventId) return '';
  return `<button class="smallBtn cacheMainContextAction" type="button" data-detail-action="navigate-linked-event" data-target-layer="main" data-target-event-id="${escapeHtml(mainEventId)}">${escapeHtml(t('viewMainContext'))}</button>`;
}

function renderInspectorSource(event, detail = null) {
  const meta = detail?.meta || event;
  const source = sourceLabel({ source: meta.source || event.source, sourceLocator: meta.sourceLocator || event.sourceLocator });
  if (!source) return '';
  return `<section class="inspectorSection">
    <h3>${escapeHtml(t('source'))}</h3>
    <div class="inspectorSourcePath">${escapeHtml(source)}</div>
  </section>`;
}

// The retained revision can now have a different explanation for the same 409.
// Re-read failed views only. A replacement index still requires an explicit click.
function refreshStaleSessionReads() {
  state.failedRefreshGeneration += 1;
  if (state.searchScope !== 'session' || !state.selectedSessionId) return;
  let staleDetail = false;
  for (const [key, error] of Object.entries(state.detailErrors)) {
    if (!isIndexedSourceStaleError(error)) continue;
    delete state.detailErrors[key];
    staleDetail = true;
  }
  if (state.sessionReadError?.loadFailed) {
    selectSession(state.selectedSessionId, { preserveReadingHistory: true }).catch(showError);
    return;
  }
  clearSessionReadError();
  if (staleDetail) {
    advancePresentationRevision('detailPresentationRevision');
    renderTimeline({ preserveAttemptDisclosures: true });
  }
  if (el.detail.querySelector('[data-source-stale]')) {
    const view = state.mobileView;
    renderCurrentDetailView();
    if (state.mobileView !== view) setMobileView(view, { scroll: false });
  }
}

function detailErrorState(error) {
  if (error && typeof error === 'object' && typeof error.message === 'string') {
    return {
      message: error.message,
      status: error.status,
      code: error.code,
      reason: error.reason,
    };
  }
  return { message: String(error || '') };
}

function isIndexedSourceStaleError(error) {
  return error?.status === 409 && error?.code === 'INDEXED_SOURCE_STALE';
}

// The recorded evidence changed, or its source cannot be opened now.
function isSourceReadFailure(error) {
  return isIndexedSourceStaleError(error) || error?.code === 'INDEXED_SOURCE_UNAVAILABLE';
}

// The guidance for a failed read. The locale, the viewer and the latest
// refresh attempt can change it, so choose it when it is shown.
function readFailureMessage(error) {
  if (isIndexedSourceStaleError(error)) return t(staleRecoveryKey(error));
  if (error?.code === 'INDEXED_SOURCE_UNAVAILABLE') {
    return t(error.reason === 'busy' ? 'indexedSourceBusy' : 'indexedSourceDenied');
  }
  return sourceFailureMessage(error?.code, error?.message || String(error || ''));
}

function staleRecoveryKey(error) {
  // A fixed viewer cannot replace its index.
  if (state.historyViewer) return 'historyReferenceStale';
  switch (error.reason) {
    case 'sqlite_pending':
    case 'sqlite_shorter':
      // Another tab may have attempted the refresh. Offer a local reindex first.
      if (!el.projectRefreshStatus?.querySelector('#confirmSqliteLossBtn:enabled')) return 'indexedSourceStaleRecovery';
      return error.reason === 'sqlite_pending' ? 'deepseekSessionPending' : 'deepseekSessionShorter';
    case 'sqlite_missing': return 'deepseekSessionMissing';
    case 'sqlite_missing_import': return 'deepseekSessionMissingImport';
    default: return 'indexedSourceStaleRecovery';
  }
}

const readRetryKeys = {
  'retry-detail': 'retryDetail',
  'retry-raw': 'retryRaw',
  'retry-timeline': 'retryTimeline',
  'retry-image': 'retryImage',
};

// Changed evidence needs a new index, if this viewer can build one. Every
// other failed read can be tried again.
function renderReadFailure(error, actionAttribute, retryAction = 'retry-detail') {
  const message = `<p>${escapeHtml(readFailureMessage(error))}</p>`;
  if (isIndexedSourceStaleError(error)) {
    const warning = `<div class="notice warning" data-source-stale>${message}</div>`;
    if (staleRecoveryKey(error) !== 'indexedSourceStaleRecovery') return warning;
    return `${warning}<button class="smallBtn" type="button" ${actionAttribute}="reindex-project" data-snapshot="${escapeHtml(state.readView?.snapshotId || '')}">${escapeHtml(t('reindexCurrentProject'))}</button>`;
  }
  return `<div class="notice error">${message}</div>
    <button class="smallBtn" type="button" ${actionAttribute}="${retryAction}">${escapeHtml(t(readRetryKeys[retryAction]))}</button>`;
}

function renderInspectorDetail(event) {
  const key = detailKey(state.selectedSessionId, activeLayerId(), event.id);
  const detail = state.detailCache[key];
  const error = state.detailErrors[key];
  if (detail) {
    const includePrimary = trajectoryPresentationActive();
    const primary = includePrimary
      ? renderTimelineSections((detail.timelineSections || []).filter((section) => !(section.type === 'notice'
        && section.hideTitle === true && (detail.inspectorSections || []).some((other) => other.type === 'notice' && other.text === section.text))))
      : '';
    const timelineSections = detail.timelineSections || [];
    const primaryForInspector = includePrimary ? [] : cacheUsageFact(event)
      ? timelineSections : timelineSections.filter(section => section.type === 'tool_attempts');
    const supplementalSections = [...primaryForInspector, ...(detail.inspectorSections || [])].filter((section) => !(includePrimary
        && section.type === 'collaboration' && section.purpose === 'traceability'));
    const terminal = event.presentationFacts?.backgroundTerminal;
    const terminalDirectoryTitles = ['Follow-up terminal requests', 'Associated terminal requests']
      .map((title) => i18n.sectionTitle(title, state.locale));
    const leading = supplementalSections.filter((section) => (
      section.type === 'turn_lineage' || section.type === 'recorded_configuration'
      ||
      (section.type === 'collaboration' && section.purpose === 'traceability')
      || (section.type === 'notice' && section.purpose === 'content' && section.hideTitle === true)
      || (terminalDirectoryTitles.includes(section.title) && ['event_refs', 'notice'].includes(section.type))
      || (terminal && ((section.type === 'notice' && section.purpose === 'content')
        || (section.type === 'event_refs' && section.items?.length === 1)))
    ));
    const recorded = detail.sourceKind === 'pi'
      ? supplementalSections.filter((section) => section.type === 'json' && section.purpose === 'context') : [];
    const supplemental = renderInspectorSections(supplementalSections.filter((section) => !leading.includes(section) && !recorded.includes(section)));
    const recordedDisclosure = recorded.length
      ? `<details class="piRecordedDetails"><summary>${escapeHtml(t('piRecordedDetails'))}</summary>${renderInspectorSections(recorded)}</details>` : '';
    const supplement = includePrimary ? renderEventSearchSupplement(event) : '';
    const body = `${renderSections(leading)}${primary}${supplement}${supplemental}${recordedDisclosure}`;
    if (!body) return '';
    return `<section class="inspectorSection">
      <h3>${escapeHtml(t('details'))}</h3>
      <div class="inspectorDetailBody">${body}</div>
    </section>`;
  }
  if (error) {
    return `<section class="inspectorSection">
      <h3>${escapeHtml(t('details'))}</h3>
      <div class="inspectorDetailBody">${renderReadFailure(error, 'data-detail-action')}${trajectoryPresentationActive() ? renderEventSearchSupplement(event) : ''}</div>
    </section>`;
  }
  return `<section class="inspectorSection">
    <h3>${escapeHtml(t('details'))}</h3>
    <div class="notice info"><p>${escapeHtml(t('loadingStructuredDetail'))}</p></div>
  </section>`;
}

function shouldShowInspectorSummary(event, preview, detail = null) {
  const source = String(preview || '').trim();
  if (!source) return false;
  if (source === String(event.label || '').trim()) return false;
  if (event.layer === 'raw') return true;
  if (detail) {
    return !detail.timelineSections?.some((section) => (
      section.purpose === 'content'
      || section.purpose === 'request'
      || section.purpose === 'result'
    ));
  }
  const bodyOwnedKinds = new Set([
    'user_message',
    'assistant_message',
    'proposed_plan',
    'plan_update',
    'reasoning',
    'command',
    'patch',
    'js_repl',
  ]);
  if (bodyOwnedKinds.has(event.kind)) return false;
  return true;
}

function activeFilters() {
  const search = currentSearchState();
  return searchControls.activeFilterEntries(search, {
    file: t('touchedFileFilter'),
    kind: t('kind'),
    status: t('status'),
  }).map((entry) => ({
    ...entry,
    displayValue: entry.key === 'kind'
      ? kindFilterDisplayLabel(search)
      : (entry.key === 'status'
        ? searchStatusLabel(entry.value)
        : entry.value),
    label: `${entry.label}: ${entry.key === 'kind'
      ? kindFilterDisplayLabel(search)
      : (entry.key === 'status'
        ? searchStatusLabel(entry.value)
        : entry.value)}`,
  }));
}

function hasFocusedTimelineContext() {
  const search = currentSearchState();
  return Boolean(search.kind || search.status || search.file || search.codeModeRequest || activeLayerId() !== 'main');
}

function renderReadFromHereAction() {
  if (!state.selectedSessionId || !state.selectedEventId || !hasFocusedTimelineContext()) return '';
  return `<button class="smallBtn readFromHereBtn" type="button" data-detail-action="read-from-here" title="${escapeHtml(t('readFromHereTitle'))}">${escapeHtml(t('readFromHere'))}</button>`;
}

function renderBackToProjectResultsAction() {
  if (!state.projectReturnContext || state.searchScope !== 'session') return '';
  return `<button class="smallBtn" type="button" data-detail-action="back-to-project-results">${escapeHtml(t('backToProjectResults'))}</button>`;
}

function renderReadingReturnAction() {
  return state.searchScope === 'session' && state.readingHistory.length
    ? `<button class="smallBtn" type="button" data-reading-back>${escapeHtml(t('backToReadingPosition'))}</button>` : '';
}

function renderHeaderProjectReturnAction() {
  if (state.searchScope !== 'session') return '';
  return renderReadingReturnAction() + (state.projectReturnContext
    ? `<button class="smallBtn" type="button" data-search-back-to-project>${escapeHtml(t('backToProjectResults'))}</button>` : '');
}

function renderSearchAssistChips() {
  const filters = activeFilters();
  const filterSummary = filters.map((filter) => filter.label).join(' · ');
  const filterCount = filters.length;
  const analyzerDisabled = isAnalyzerInteractionDisabled();
  if (el.searchFilterCount) {
    el.searchFilterCount.textContent = filterCount
      ? t('filterHudCount', { count: filterCount })
      : t('filters');
    el.searchFilterCount.hidden = false;
  }
  if (el.searchFilterBtn) {
    el.searchFilterBtn.classList.toggle('active', filterCount > 0);
    el.searchFilterBtn.title = filterSummary || t('noActiveFilters');
    el.searchFilterBtn.setAttribute('aria-label', filterCount
      ? t('activeFilterSummary', { count: filterCount, summary: filterSummary })
      : t('searchFilters'));
  }
  setText(el.searchLayerShortcutValue, activeLayerLabel());
  for (const key of searchControls.FILTER_ORDER) {
    const row = el.searchFilterRows?.querySelector(`[data-search-filter-row="${key}"]`);
    const value = state.searchFilters[key] || '';
    row?.classList.toggle('active', Boolean(value));
  }
  if (el.searchLayerShortcut) el.searchLayerShortcut.disabled = analyzerDisabled;
  el.searchFilterRows?.querySelectorAll('[data-search-filter-control]').forEach((control) => {
    control.disabled = analyzerDisabled;
  });
  if (el.searchClearAllBtn) el.searchClearAllBtn.disabled = analyzerDisabled || (!state.searchQuery && filterCount === 0);
  renderSearchMetrics();
  requestAnimationFrame(syncSearchInlineLayout);
}

function setSelectIfOption(select, value) {
  if (!select) return;
  const hasOption = [...select.options].some((option) => option.value === value);
  select.value = hasOption ? value : '';
}

function normalizedKindOptions(layerId = activeLayerId()) {
  const seen = new Set();
  const options = [];
  const source = state.searchScope === 'session' && state.selectedSessionId
    ? state.sessionEventKinds
    : state.eventKinds;
  for (const item of source?.[layerId] || []) {
    const value = String(item?.value ?? '');
    if (!value || seen.has(value)) continue;
    seen.add(value);
    options.push({
      value,
      label: item.label || kindLabel(value),
      count: Number(item.count || 0),
      matchField: String(item.matchField || '').trim(),
    });
  }
  return options.sort((a, b) => {
    if (layerId === 'main') {
      const semanticPriority = (value) => (
        value === 'code_mode_operation' || value === 'code_mode_script_operation'
          ? { groupPriority: 25, kindPriority: 0 }
          : foldingApi.editableKindGroup(value)
      );
      const left = semanticPriority(a.value);
      const right = semanticPriority(b.value);
      const semanticOrder = left.groupPriority - right.groupPriority
        || left.kindPriority - right.kindPriority;
      if (semanticOrder) return semanticOrder;
    }
    return i18n.compareEventKindOptions(a, b, state.locale);
  });
}

function normalizedCodeModeRequestOptions(layerId = activeLayerId()) {
  if (layerId !== 'main') return [];
  const seen = new Set();
  const options = [];
  const source = state.searchScope === 'session' && state.selectedSessionId
    ? state.sessionCodeModeRequests
    : state.codeModeRequests;
  for (const item of source || []) {
    const value = String(item?.value || '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    options.push({
      value,
      label: String(item?.label || i18n.codeModeRequestLabel(value, state.locale) || value),
      count: Number(item?.count || 0),
      evidence: String(item?.evidence || ''),
    });
  }
  const labels = new Map();
  for (const option of options) labels.set(option.label, (labels.get(option.label) || 0) + 1);
  return options
    .map((option) => ({
      ...option,
      displayLabel: labels.get(option.label) > 1 ? `${option.label} (${option.value})` : option.label,
    }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value));
}

function codeModeRequestDisplayLabel(value) {
  const request = String(value || '').trim();
  if (!request) return '';
  const options = normalizedCodeModeRequestOptions('main');
  const option = options.find((item) => item.value === request);
  if (option) return option.displayLabel;
  return i18n.codeModeRequestLabel(request, state.locale) || request;
}

const CODE_MODE_REQUEST_KIND_PREFIX = 'code_mode_request:';

function codeModeRequestKindValue(value) {
  const request = String(value || '').trim();
  return request ? `${CODE_MODE_REQUEST_KIND_PREFIX}${request}` : '';
}

function codeModeRequestFromKindValue(value) {
  const selected = String(value || '');
  return selected.startsWith(CODE_MODE_REQUEST_KIND_PREFIX)
    ? selected.slice(CODE_MODE_REQUEST_KIND_PREFIX.length).trim()
    : '';
}

function kindControlValue(search = currentSearchState()) {
  if (search.codeModeRequest) return codeModeRequestKindValue(search.codeModeRequest);
  return search.kind || '';
}

function kindFilterDisplayLabel(search = currentSearchState()) {
  const kind = search.kind || (search.codeModeRequest ? 'code_mode_operation' : '');
  if (search.layer === 'raw') return i18n.rawRecordLabel(kind, state.locale);
  if (kind !== 'code_mode_operation' || !search.codeModeRequest) return kindLabel(kind);
  return `${kindLabel(kind)} › ${t('declaredRequestOption', {
    value: codeModeRequestDisplayLabel(search.codeModeRequest),
  })}`;
}

function profileCodeModeRequestCatalog(rules) {
  const current = normalizedCodeModeRequestOptions('main');
  const currentValues = new Set(current.map((item) => item.value));
  const historical = Object.keys(rules?.codeModeRequestStates || {})
    .filter((value) => !currentValues.has(value))
    .map((value) => ({
      value,
      label: codeModeRequestDisplayLabel(value),
      displayLabel: codeModeRequestDisplayLabel(value),
      count: 0,
      historical: true,
    }))
    .sort((left, right) => left.displayLabel.localeCompare(right.displayLabel) || left.value.localeCompare(right.value));
  return { current, historical };
}

function renderKindOptions() {
  if (!el.searchKindSelect) return;
  const search = currentSearchState();
  const options = normalizedKindOptions(search.layer);
  const values = new Set(options.map((option) => option.value));
  const rows = [`<option value="">${escapeHtml(t('anyKind'))}</option>`];
  const requestOptions = normalizedCodeModeRequestOptions(search.layer);
  const requestValues = new Set(requestOptions.map((option) => option.value));
  if (search.codeModeRequest && !requestValues.has(search.codeModeRequest)) {
    requestOptions.push({
      value: search.codeModeRequest,
      displayLabel: codeModeRequestDisplayLabel(search.codeModeRequest),
      count: 0,
    });
    requestOptions.sort((left, right) => (
      left.displayLabel.localeCompare(right.displayLabel) || left.value.localeCompare(right.value)
    ));
  }
  if (search.kind && search.kind !== 'code_mode_operation' && !values.has(search.kind)) {
    options.push({
      value: search.kind,
      label: `${kindLabel(search.kind)} (${search.kind})`,
      count: 0,
      matchField: '',
    });
  }
  const renderOrdinaryKindOption = (option) => {
    const label = option.count ? `${option.label} (${option.count})` : option.label;
    const matchField = option.matchField ? ` data-match-field="${escapeHtml(option.matchField)}"` : '';
    return `<option value="${escapeHtml(option.value)}"${matchField}>${escapeHtml(label)}</option>`;
  };
  const codeModeKind = options.find((option) => option.value === 'code_mode_operation');
  const codeModeScriptKind = options.find((option) => option.value === 'code_mode_script_operation');
  const renderCodeModeGroup = () => {
    if (!codeModeKind && !codeModeScriptKind && !requestOptions.length && !search.codeModeRequest) return '';
    const scriptOption = codeModeScriptKind || {
      value: 'code_mode_script_operation',
      label: kindLabel('code_mode_script_operation'),
      count: 0,
      matchField: 'presentation_fallback',
    };
    const scriptLabel = scriptOption.count ? `${scriptOption.label} (${scriptOption.count})` : scriptOption.label;
    const scriptMatchField = scriptOption.matchField
      ? ` data-match-field="${escapeHtml(scriptOption.matchField)}"`
      : '';
    const requestRows = requestOptions.map((option) => {
      const requestLabel = t('declaredRequestOption', { value: option.displayLabel });
      const label = option.count ? `${requestLabel} (${option.count})` : requestLabel;
      return `<option value="${escapeHtml(codeModeRequestKindValue(option.value))}">${escapeHtml(label)}</option>`;
    });
    return [
      `<optgroup data-kind-group="code-mode" label="${escapeHtml(t('codeModeKindSubgroup'))}">`,
      ...(codeModeScriptKind ? [
        `<option value="${escapeHtml(scriptOption.value)}"${scriptMatchField}>${escapeHtml(scriptLabel)}</option>`,
      ] : []),
      ...requestRows,
      '</optgroup>',
    ].join('');
  };

  if (search.layer !== 'main') {
    rows.push(...options.map(renderOrdinaryKindOption));
  } else {
    const codeModeValues = new Set(['code_mode_operation', 'code_mode_script_operation']);
    const optionsByGroup = new Map(EDITABLE_KIND_GROUPS.map((group) => [group.id, []]));
    for (const option of options) {
      if (codeModeValues.has(option.value)) continue;
      const groupId = foldingApi.editableKindGroup(option.value).groupId;
      (optionsByGroup.get(groupId) || optionsByGroup.get('other')).push(option);
    }
    for (const group of EDITABLE_KIND_GROUPS) {
      const groupedOptions = optionsByGroup.get(group.id) || [];
      if (groupedOptions.length) {
        rows.push([
          `<optgroup label="${escapeHtml(editableKindGroupLabel(group))}">`,
          ...groupedOptions.map(renderOrdinaryKindOption),
          '</optgroup>',
        ].join(''));
      }
      if (group.id === 'commonWork') rows.push(renderCodeModeGroup());
    }
  }
  el.searchKindSelect.innerHTML = rows.join('');
  el.searchKindSelect.value = kindControlValue(search);
}

function syncSearchAssistControls() {
  const search = currentSearchState();
  renderKindOptions();
  setSelectIfOption(el.searchKindSelect, kindControlValue(search));
  setSelectIfOption(el.searchStatusSelect, search.status);
  if (el.searchFileInput) el.searchFileInput.value = search.file;
  renderSearchAssistChips();
}

let searchAssistInvoker = null;

function showSearchAssist({ mode = 'parameters', focusTarget = '' } = {}) {
  if (!el.searchAssist) return;
  if (isAnalyzerInteractionDisabled()) {
    hideSearchAssist();
    return;
  }
  if (mode === 'parameters') {
    searchAssistInvoker = document.activeElement;
    abortPendingNavigationLoad();
  }
  if (mode === 'results' && currentSearchMetricsModel().mode === 'idle') {
    hideSearchAssist();
    return;
  }
  el.searchAssist.dataset.mode = mode;
  el.searchAssist.hidden = false;
  el.searchInput?.setAttribute('aria-expanded', mode === 'results' ? 'true' : 'false');
  el.searchHudScope?.setAttribute('aria-expanded', mode === 'parameters' ? 'true' : 'false');
  el.searchFilterBtn?.setAttribute('aria-expanded', mode === 'parameters' ? 'true' : 'false');
  syncSearchAssistControls();
  if (mode !== 'parameters' || !focusTarget) return;
  const firstVisibleFilterControl = [...(el.searchFilterRows?.querySelectorAll('[data-search-filter-control]') || [])]
    .find((control) => !control.closest('[data-search-filter-row]')?.hidden && !control.disabled);
  const target = focusTarget === 'scope'
    ? [...el.searchScopeButtons].find((button) => button.getAttribute('aria-pressed') === 'true')
    : focusTarget === 'layer'
      ? el.searchLayerShortcut
      : firstVisibleFilterControl;
  target?.focus();
}

function showSearchResultsAssist() {
  showSearchAssist({ mode: 'results' });
}

function hideSearchAssist({ restoreFocus = false } = {}) {
  if (!el.searchAssist) return;
  el.searchAssist.hidden = true;
  delete el.searchAssist.dataset.mode;
  hideFileSuggestions();
  for (const control of [el.searchInput, el.searchHudScope, el.searchFilterBtn]) {
    control?.setAttribute('aria-expanded', 'false');
  }
  renderSearchAssistChips();
  if (restoreFocus && searchAssistInvoker instanceof HTMLElement) searchAssistInvoker.focus({ preventScroll: true });
  searchAssistInvoker = null;
}

function focusSearchEnd() {
  el.searchInput.focus();
  const end = el.searchInput.value.length;
  el.searchInput.setSelectionRange(end, end);
}

function applySearchFilter(operator, value) {
  if (!Object.hasOwn(state.searchFilters, operator)) return;
  const nextFilters = { ...state.searchFilters };
  if (operator === 'kind') {
    const request = activeLayerId() === 'main' ? codeModeRequestFromKindValue(value) : '';
    nextFilters.kind = request ? 'code_mode_operation' : (value || '');
    nextFilters.codeModeRequest = request;
  } else if (operator === 'codeModeRequest') {
    const request = activeLayerId() === 'main' ? (value || '') : '';
    nextFilters.codeModeRequest = request;
    if (request) nextFilters.kind = 'code_mode_operation';
  } else {
    nextFilters[operator] = value || '';
  }
  if (Object.keys(nextFilters).every((key) => nextFilters[key] === state.searchFilters[key])) return;
  state.searchFilters = nextFilters;
  state.searchStructureKey = structuredSearchKey();
  beginProjectSearchPendingTransition();
  beginSearchTargetContextTransition();
  refreshActiveSearch({ structural: true, transitionKind: 'structured-filter' }).catch(showError);
  syncSearchAssistControls();
  updateProfileApplicabilityUi();
}

function normalizeFileSuggestionText(value) {
  return String(value || '').trim().replace(/\\/g, '/').toLowerCase();
}

function fileSuggestionContextKey() {
  return JSON.stringify([
    state.repoRoot,
    state.searchScope,
    activeLayerId(),
    state.searchScope === 'session' ? state.selectedSessionId : '',
    state.locale,
  ]);
}

function isRetiredIndexRevisionError(error) {
  return error?.status === 409 && error?.code === 'INDEX_REVISION_RETIRED';
}

async function acceptRevisionBearingQueryResponse(data) {
  if (isTransportRevision(data?.indexRevision)
      && data.indexRevision === state.indexRevision) return true;
  if (staticTransport) throw Object.assign(new Error('Index revision retired; reload and retry'), {
    status: 409, code: 'INDEX_REVISION_RETIRED',
  });
  await recoverIndexRevision();
  return false;
}

async function recoverRetiredIndexRevision(error) {
  if (staticTransport || !isRetiredIndexRevisionError(error)) return false;
  await recoverIndexRevision();
  return true;
}

async function refreshFileSuggestions(options = {}) {
  const requestId = state.fileSuggestionRequestId + 1;
  const requestContext = fileSuggestionContextKey();
  const result = (suggestionCommitted) => {
    if (!options.returnOutcome) return suggestionCommitted;
    return Object.freeze({
      suggestionRequestId: requestId,
      suggestionContext: requestContext,
      suggestionCommitted,
    });
  };
  state.fileSuggestionRequestId = requestId;
  state.deferredFileSuggestions = false;
  const owner = requestOwners.fileSuggestions.start(requestContext);
  // A keyboard Session change leaves the filter open until the next render.
  if (!fileSuggestionsLoaded()) renderFileSuggestions();
  const params = new URLSearchParams({ layer: activeLayerId() });
  if (state.searchScope === 'session' && state.selectedSessionId) {
    params.set('sessionId', state.selectedSessionId);
  }
  const isCurrent = () => requestOwners.fileSuggestions.isCurrent(owner)
    && requestId === state.fileSuggestionRequestId
    && requestContext === fileSuggestionContextKey();
  try {
    const data = await api(`/api/file-suggestions?${params.toString()}`, { signal: owner.controller.signal });
    if (!isCurrent()) return result(false);
    if (!(await acceptRevisionBearingQueryResponse(data))) return result(false);
    if (data.historyMayBeIncomplete && params.has('sessionId')) noteIncompleteHistory(params.get('sessionId'));
    state.fileSuggestions = data.files || [];
    state.fileSuggestionsContext = requestContext;
    state.deferredFileSuggestions = false;
    endReadError('fileSuggestions');
    renderFileSuggestions();
    return result(true);
  } catch (error) {
    if (isIntentionalAbort(error) || !isCurrent()) return result(false);
    if (await recoverRetiredIndexRevision(error) || !isCurrent()) return result(false);
    deferFileSuggestions();
    error.readOwner = 'fileSuggestions';
    throw error;
  } finally {
    requestOwners.fileSuggestions.finish(owner);
  }
}

// The next Timeline read, or opening the filter, loads the missing files.
function deferFileSuggestions() {
  state.deferredFileSuggestions = true;
  renderFileSuggestions();
}

function resumeFileSuggestions() {
  if (!state.deferredFileSuggestions) return;
  const promise = refreshFileSuggestions();
  trackReturnRetry('fileSuggestions', promise);
  promise.catch(error => showPanelFailure('fileSuggestions', error));
}

// The files belong to one Session or project and one layer.
function fileSuggestionsLoaded() {
  return state.fileSuggestionsContext === fileSuggestionContextKey();
}

function fileSuggestionsPending() {
  const request = requestOwners.fileSuggestions.current();
  return Boolean(request) && !request.controller.signal.aborted && request.context === fileSuggestionContextKey();
}

function sessionsSuggestionHandoffCurrent({
  requestId,
  requestContext,
  delegatedSessionId,
  suggestionResult,
}) {
  const guards = {
    sessionsRequest: requestId === state.sessionsRequestId,
    sessionsContext: requestContext === state.sessionsDataContext
      && requestContext === sessionsDataContextKey(),
    delegatedSession: delegatedSessionId === state.selectedSessionId,
    sessionScope: state.searchScope === 'session',
    suggestionContext: suggestionResult.suggestionContext === fileSuggestionContextKey(),
    suggestionRequest: suggestionResult.suggestionRequestId === state.fileSuggestionRequestId,
  };
  const passed = Object.values(guards).every(Boolean);
  try {
    globalThis.__sessionAnalyzerProfileObserver?.recordSuggestionHandoff?.({ ...guards, passed });
  } catch {}
  return passed;
}

function recordAutomaticSelectionSettled() {
  try {
    globalThis.__sessionAnalyzerProfileObserver?.recordAutomaticSelectionSettled?.();
  } catch {}
}

function visibleFileSuggestions() {
  if (!fileSuggestionsLoaded()) return [];
  const text = normalizeFileSuggestionText(el.searchFileInput?.value);
  const suggestions = text
    ? state.fileSuggestions.filter((item) => normalizeFileSuggestionText(item.file).includes(text))
    : state.fileSuggestions;
  return suggestions.slice(0, FILE_SUGGESTION_LIMIT);
}

function positionFileSuggestions() {
  if (!el.searchFileSuggestions || !el.searchFileInput || el.searchFileSuggestions.hidden) return;
  const inputRect = el.searchFileInput.getBoundingClientRect();
  const suggestionRect = el.searchFileSuggestions.getBoundingClientRect();
  const viewportGap = 8;
  const controlGap = 4;
  const spaceBelow = window.innerHeight - inputRect.bottom - viewportGap;
  const spaceAbove = inputRect.top - viewportGap;
  const openAbove = spaceBelow < Math.min(suggestionRect.height, 160) && spaceAbove > spaceBelow;
  const top = openAbove
    ? Math.max(viewportGap, inputRect.top - suggestionRect.height - controlGap)
    : Math.min(inputRect.bottom + controlGap, window.innerHeight - suggestionRect.height - viewportGap);
  const left = Math.min(
    Math.max(viewportGap, inputRect.left),
    Math.max(viewportGap, window.innerWidth - inputRect.width - viewportGap),
  );
  el.searchFileSuggestions.style.left = `${left}px`;
  el.searchFileSuggestions.style.top = `${Math.max(viewportGap, top)}px`;
  el.searchFileSuggestions.style.width = `${inputRect.width}px`;
}

function setFileSuggestionsOpen(open) {
  if (!el.searchFileSuggestions || !el.searchFileInput) return;
  const shouldOpen = open;
  el.searchFileSuggestions.hidden = !shouldOpen;
  el.searchFileInput.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
  if (shouldOpen) positionFileSuggestions();
}

function hideFileSuggestions() {
  setFileSuggestionsOpen(false);
}

function renderFileSuggestions() {
  if (!el.searchFileSuggestions) return;
  const suggestions = visibleFileSuggestions();
  const emptyText = fileSuggestionsLoaded()
    ? (state.fileSuggestions.length ? 'noMatchingTouchedFiles' : 'noTouchedFilesInScope')
    : state.deferredFileSuggestions ? 'touchedFilesFailed'
      : fileSuggestionsPending() ? 'loading' : 'noTouchedFilesInScope';
  el.searchFileSuggestions.innerHTML = suggestions.length
    ? suggestions.map((item) => (
      `<button class="fileSuggestion" type="button" role="option" data-search-file-suggestion="${escapeHtml(item.file)}">
        <span class="fileSuggestionPath">${escapeHtml(item.file)}</span>
        <span class="fileSuggestionHits">${escapeHtml(t('suggestionEventCount', { count: item.count }))}</span>
      </button>`
    )).join('')
    : `<span class="fileSuggestionEmpty" role="status">${escapeHtml(t(emptyText))}</span>`;
  setFileSuggestionsOpen(document.activeElement === el.searchFileInput);
}

function isSuggestedFile(value) {
  const text = String(value || '').trim();
  return !!text && fileSuggestionsLoaded() && state.fileSuggestions.some((item) => item.file === text);
}

function renderResultSummary() {
  if (!el.resultSummary) return;
  const filters = activeFilters();
  const search = currentSearchState();
  renderSearchAssistChips();
  if (search.scope === 'project') {
    if (!hasActiveSearchExpression()
        || state.projectSearchLoading
        || state.projectSearchDataContext !== projectSearchDataContextKey()) {
      el.resultSummary.replaceChildren();
      updateSearchMatchControls();
      return;
    }
    const summary = t(state.sourceKind === 'pi' ? 'piProjectResultSummary' : 'projectResultSummary', {
      sessions: state.projectSearchTotal,
      events: state.projectSearchEventTotal,
    });
    el.resultSummary.innerHTML = `<div class="resultCounts">${escapeHtml(summary)}</div>`;
    updateSearchMatchControls();
    return;
  }
  if (!filters.length && !search.q) {
    el.resultSummary.replaceChildren();
    return;
  }
  const eventText = filters.length && state.selectedSessionId
    ? (state.offset < state.timelineTotal ? t('eventsMatchLoaded', { count: state.timelineTotal, loaded: state.offset }) : t('eventsMatch', { count: state.timelineTotal }))
    : (filters.length ? t('eventsSelectSession') : '');
  const committed = state.timelineDataContext === timelineDataContextKey();
  const matchingEventCount = search.q ? state.timelineSearchEventCount : state.timelineTotal;
  const projectFallback = committed && hasActiveSearchExpression() && matchingEventCount === 0
    ? `<button class="smallBtn projectFallbackBtn" type="button" data-search-project-fallback>${escapeHtml(t('searchEntireProject'))}</button>`
    : '';
  el.resultSummary.innerHTML = `${eventText ? `<div class="resultCounts">${escapeHtml(eventText)}</div>` : ''}${projectFallback}`;
  updateSearchMatchControls();
}

function clearActiveFilter(key) {
  const structureBefore = structuredSearchKey();
  if (key === 'all') {
    state.searchQuery = '';
    state.searchFilters = { file: '', kind: '', status: '', codeModeRequest: '' };
  } else if (key === 'q') {
    state.searchQuery = '';
  } else if (Object.hasOwn(state.searchFilters, key)) {
    state.searchFilters = key === 'kind'
      ? { ...state.searchFilters, kind: '', codeModeRequest: '' }
      : { ...state.searchFilters, [key]: '' };
  }
  syncSearchInputValue();
  beginProjectSearchPendingTransition();
  beginSearchTargetContextTransition();
  syncSearchAssistControls();
  renderSearchAssistChips();
  updateProfileApplicabilityUi();
  if (reconcileSearchTransientExpansions()) renderTimeline();
  const structureAfter = structuredSearchKey();
  state.searchStructureKey = structureAfter;
  refreshActiveSearch({
    structural: structureBefore !== structureAfter,
    transitionKind: structureBefore !== structureAfter ? 'structured-filter' : '',
  }).catch(showError);
}

function resetTimelineScroll() {
  const pane = el.timeline.closest('.timelinePane');
  if (!pane) return;
  pane.scrollTop = 0;
  state.timelineLastScrollTop = pane.scrollTop;
}

function eventPrimaryLine(event) {
  const line = event?.rawRefs?.[0]?.line ?? event?.source?.line ?? 0;
  const number = Number(line);
  return Number.isFinite(number) ? number : 0;
}

function captureFocusAnchor() {
  const event = currentSelectedEvent() || rulesReturnEvent();
  if (!event) return { hadSelection: false };
  const eventView = activeOrReturnableEventDetailView();
  return {
    hadSelection: true,
    eventId: event.id,
    timestamp: event.timestamp || '',
    line: eventPrimaryLine(event),
    detailType: eventView?.type === 'rawRefs' ? 'rawRefs' : 'inspector',
  };
}

function compareEventToAnchor(event, anchor) {
  const eventTime = event.timestamp || '';
  const anchorTime = anchor.timestamp || '';
  if (eventTime !== anchorTime) return eventTime < anchorTime ? -1 : 1;
  return eventPrimaryLine(event) - (anchor.line || 0);
}

function isVisibleFocusCandidate(event) {
  return displayState(event) !== 'hidden';
}

function isExpandedFocusCandidate(event) {
  return displayState(event) === 'expanded';
}

async function allFocusEvents() {
  const cache = await ensureNavigationEvents();
  return cache?.events || state.currentEvents;
}

async function resolveFocusTarget(anchor) {
  const events = await allFocusEvents();
  if (!events.length) return null;
  if (!anchor?.hadSelection) {
    return events.find(isExpandedFocusCandidate) || null;
  }

  const sameEvent = events.find((event) => event.id === anchor.eventId);
  if (sameEvent && isVisibleFocusCandidate(sameEvent)) return sameEvent;

  const insertionIndex = events.findIndex((event) => compareEventToAnchor(event, anchor) >= 0);
  const startIndex = insertionIndex >= 0 ? insertionIndex : events.length;
  for (let index = startIndex; index < events.length; index += 1) {
    if (isVisibleFocusCandidate(events[index])) return events[index];
  }
  for (let index = Math.min(startIndex - 1, events.length - 1); index >= 0; index -= 1) {
    if (isVisibleFocusCandidate(events[index])) return events[index];
  }
  return null;
}

function captureSelectionGuard() {
  const { readView, selectedSessionId, readingNavigationId, eventSelectionIntentId } = state;
  return () => readView === state.readView && selectedSessionId === state.selectedSessionId
    && readingNavigationId === state.readingNavigationId && eventSelectionIntentId === state.eventSelectionIntentId;
}

function captureFocusRestoreGuard() {
  const selectionCurrent = captureSelectionGuard();
  const scope = readingScopeKey();
  const context = timelineSearchSurfaceContextKey();
  const mobileView = state.mobileView;
  return () => selectionCurrent()
    && readingScopeKey() === scope
    && timelineSearchSurfaceContextKey() === context
    && state.mobileView === mobileView;
}

async function restoreFocus(anchor, options = {}) {
  const current = options.current || captureFocusRestoreGuard();
  if (!state.selectedSessionId || !current()) return null;
  let target;
  try {
    target = await resolveFocusTarget(anchor);
    if (!current()) return null;
    if (target) await ensureEventLoaded(target.id, { current });
  } catch (error) {
    if (!current() || isIntentionalAbort(error)) return null;
    throw error;
  }
  if (!current()) return null;
  if (!target) {
    if (anchor?.hadSelection) closeDetailView();
    if (options.mobileView) setMobileView(options.mobileView);
    return null;
  }
  const loaded = canonicalTimelineEvent(target.id) || target;
  if (returnableRulesEventDetailView()) {
    state.detailHistory.pop();
  }
  if (anchor?.detailType === 'rawRefs') {
    const pending = showRaw(loaded, { replace: true });
    // Our own selection advances intent and may switch the mobile surface.
    const selectionCurrent = captureFocusRestoreGuard();
    try { await pending; } catch (error) {
      if (!selectionCurrent() || isIntentionalAbort(error)) return null;
      throw error;
    }
    if (!selectionCurrent()) return null;
  } else showInspector(loaded, { replace: true, mobileView: options.mobileView });
  scrollToTimelineEvent(loaded.id);
  return loaded;
}

function clearCurrentSessionOverrides() {
  if (isAnalyzerInteractionDisabled() || !folds.clear(state.selectedSessionId)) return;
  advancePresentationRevision('overridesRevision');
  updateResetFoldsButton();
}

function foldingControlsApplicable() {
  return state.searchScope === 'session'
    && Boolean(state.selectedSessionId)
    && profileAppliesToActiveLayer();
}

const topbarSpotlightTimers = new WeakMap();

function pulseTopbarControlGroup(groupEl) {
  if (!groupEl) return;
  const previousTimer = topbarSpotlightTimers.get(groupEl);
  if (previousTimer) clearTimeout(previousTimer);
  groupEl.removeAttribute('data-spotlight');
  void groupEl.offsetWidth;
  groupEl.dataset.spotlight = 'true';
  const timer = setTimeout(() => {
    groupEl.removeAttribute('data-spotlight');
    topbarSpotlightTimers.delete(groupEl);
  }, 900);
  topbarSpotlightTimers.set(groupEl, timer);
}

function updateResetFoldsButton() {
  if (!el.resetFoldsBtn) return;
  const visible = state.searchScope === 'session'
    && Boolean(state.selectedSessionId)
    && folds.has(state.selectedSessionId);
  el.resetFoldsBtn.hidden = !visible;
  el.resetFoldsBtn.closest('.foldControls')?.toggleAttribute('data-has-reset-folds', visible);
}

function syncTopbarReadingControls(analyzerDisabled = isAnalyzerInteractionDisabled()) {
  updateProfileApplicabilityUi(analyzerDisabled);
  updateResetFoldsButton();
}

function updateProfileApplicabilityUi(analyzerDisabled = isAnalyzerInteractionDisabled()) {
  const projectScope = state.searchScope === 'project';
  const layer = activeLayerId();
  const layerApplies = profileAppliesToActiveLayer();
  const applicable = !projectScope && Boolean(state.selectedSessionId) && layerApplies;
  const controls = el.profileSelect?.closest('.foldControls');
  if (el.topbarLayerGroup) {
    el.topbarLayerGroup.toggleAttribute('data-nondefault-layer', layer !== 'main');
  }
  if (el.topbarLayerScopeBadge) {
    el.topbarLayerScopeBadge.hidden = !projectScope;
    if (projectScope) {
      el.topbarLayerScopeBadge.textContent = t('projectLayerBadge');
      el.topbarLayerScopeBadge.dataset.tone = 'accent';
    } else {
      el.topbarLayerScopeBadge.removeAttribute('data-tone');
    }
  }
  if (el.profileSelect) {
    el.profileSelect.disabled = analyzerDisabled || !applicable;
    const profile = activeProfile();
    const label = projectScope
      ? t('foldingSessionOnlyHint')
      : (layerApplies ? t('foldingStrategy') : t('fixedProfileRules'));
    const title = projectScope
      ? t('foldingSessionOnlyHint')
      : (!layerApplies
        ? t('fixedProfileRules')
        : (profile.description ? `${t('foldingStrategy')}: ${profile.name} — ${profile.description}` : t('foldingStrategy')));
    el.profileSelect.setAttribute('title', title);
    el.profileSelect.setAttribute('aria-label', label);
  }
  if (el.topbarFoldStatusBadge) {
    let statusText = '';
    let statusTone = 'muted';
    if (projectScope) {
      statusText = t('sessionOnlyBadge');
    } else if (!layerApplies) {
      statusText = t('fixedRulesBadge');
    } else if (profileDirty()) {
      statusText = t('unsavedBadge');
      statusTone = 'warn';
    }
    el.topbarFoldStatusBadge.hidden = !statusText;
    if (statusText) {
      el.topbarFoldStatusBadge.textContent = statusText;
      el.topbarFoldStatusBadge.dataset.tone = statusTone;
    } else {
      el.topbarFoldStatusBadge.removeAttribute('data-tone');
    }
  }
  if (el.profileRulesBtn) {
    const rulesOpen = state.detailView?.type === 'profileRules';
    el.profileRulesBtn.hidden = !applicable;
    el.profileRulesBtn.disabled = analyzerDisabled || !applicable;
    el.profileRulesBtn.setAttribute('aria-pressed', rulesOpen ? 'true' : 'false');
    el.profileRulesBtn.textContent = t('foldingRulesShort');
    el.profileRulesBtn.removeAttribute('aria-label');
    el.profileRulesBtn.removeAttribute('title');
  }
  syncProfileInfoSlot(analyzerDisabled);
  controls?.toggleAttribute('data-profile-inactive', !applicable);
}

function setAnalyzerDisabled(disabled) {
  state.analyzerDisabled = Boolean(disabled);
  const analyzerDisabled = isAnalyzerInteractionDisabled();
  if (analyzerDisabled) hideSearchAssist();
  const controls = new Set([
    el.searchInput,
    el.searchHudScope,
    el.searchFilterBtn,
    el.searchLayerShortcut,
    el.layerSelect,
    el.sortSelect,
    el.resetFoldsBtn,
    el.loadMoreBtn,
    ...el.searchScopeButtons,
    ...el.mainPresentationButtons,
  ].filter(Boolean));
  el.searchAssist?.querySelectorAll('button, input, select').forEach((control) => controls.add(control));
  el.searchField?.querySelectorAll('[data-search-match-nav]').forEach((control) => controls.add(control));
  for (const control of controls) {
    control.disabled = analyzerDisabled;
  }
  syncTopbarReadingControls(analyzerDisabled);
  syncSearchScopeUi();
  renderSearchAssistChips();
  updateSearchMatchControls();
  updateProjectRefreshControl();
  syncMainPresentationUi(analyzerDisabled);
}

function setProjectMode(selecting) {
  if (selecting) completeInitialView({});
  state.selectingProject = selecting;
  state.projectSelected = !selecting;
  if (!selecting) {
    state.pendingSourceAction = null;
    state.projectDiscoveryLoading = false;
    state.homeEditorDirty = false;
  }
  document.body.dataset.projectMode = selecting ? 'selecting' : 'analyzing';
  if (el.projectChooser) el.projectChooser.hidden = !selecting;
  setAnalyzerDisabled(selecting);
  updateProjectChrome({ displayRoot: state.repoRoot, returnRoot: state.repoRoot });
}

function resetProjectViewState() {
  state.readView = null;
  folds.activate(null);
  state.viewGeneration += 1;
  // Keep the query, but wait for the next list to validate the Session.
  refreshFind.cancel();
  reload.cancel();
  clearQueuedSearchNavigations();
  state.eventSelectionIntentId += 1;
  pageViewNavigation.cancel();
  pageViewPositions.clear();
  state.pageEventHighlight = null;
  cancelHistoryNavigation();
  state.historyEvidence = null;
  renderHistoryEvidence();
  cancelPiEntryNavigation();
  piReadingPositions.clear();
  piEntryReferences.clear();
  closeFileActivity();
  state.readingPositions.clear();
  state.readingHistory = [];
  state.readingNavigationId += 1;
  Object.values(requestOwners).forEach((owner) => owner.clear());
  clearContextReveal({ render: false });
  clearNavigationEventReveal();
  state.sessions = [];
  state.sourceAccess = null;
  state.unavailableSessions = null;
  state.unavailableSession = null;
  renderUnavailableSessions();
  state.refreshHistoryMayBeIncomplete = false;
  state.incompleteHistoryIds = new Set();
  clearProjectRefreshNoticeTimer();
  setProjectRefreshStatus();
  state.expandedSessionGroups.clear();
  state.projectResults = [];
  state.legacyRawLookup = null;
  state.legacyRawNoticeKey = '';
  if (el.legacyRawNotice) {
    el.legacyRawNotice.hidden = true;
    el.legacyRawNotice.replaceChildren();
  }
  state.projectResultsRevision = 0;
  state.sessionsRequestId += 1;
  state.projectSearchRequestId += 1;
  state.projectSearchDataContext = '';
  state.projectSearchTotal = 0;
  state.projectSearchEventTotal = 0;
  state.projectSearchLoading = false;
  state.projectSearchProgress = null;
  state.projectSearchPendingContext = '';
  state.projectReturnContext = null;
  state.analysisRequestId += 1;
  state.selectedSessionId = '';
  state.selectedEventId = '';
  state.timelineLoading = false;
  state.timelineRequestId += 1;
  state.sessionsDataContext = '';
  resetCommittedTimelineEventState();
  state.timelineReplacementRetry = null;
  state.sessionGrandTotal = 0;
  state.sessionTotal = 0;
  state.timelineTotal = 0;
  state.timelineSearchMatchCount = 0;
  state.timelineSearchEventCount = 0;
  state.trajectoryPresentationState = {
    context: '', expandedGroupIds: new Set(), zoom: 1, scrollLeft: 0,
  };
  state.searchSurfaceContexts = { sessions: '', timeline: '', detail: '' };
  state.searchTargetPreload = { key: '', pages: 0, pending: false, exhausted: false };
  state.fileSuggestions = [];
  state.fileSuggestionsContext = '';
  state.deferredFileSuggestions = false;
  state.fileSuggestionRequestId += 1;
  renderFileSuggestions();
  state.eventKinds = { main: [], protocol: [], raw: [] };
  state.sessionEventKinds = { main: [], protocol: [], raw: [] };
  state.codeModeRequests = [];
  state.sessionCodeModeRequests = [];
  resetSessionDetailCache();
  invalidateNavigationCache();
  el.sessionList.innerHTML = '';
  el.analysisPanel.innerHTML = '';
  replaceTimelineRoot('', 'non-main');
  el.resultSummary.textContent = '';
  el.sessionHeader.innerHTML = `<h2>${escapeHtml(t('chooseSession'))}</h2><p>${escapeHtml(t('selectSessionFirst'))}</p>`;
  el.loadMoreBtn.disabled = true;
  el.loadMoreBtn.textContent = t('loadMore');
  updateResetFoldsButton();
  resetDetailPane();
  syncMainPresentationUi();
}

function renderQoderProjectGroups(renderProject, loadingRoot) {
  const expanded = new Set([...el.projectList.querySelectorAll('details[data-project-group][open]')]
    .map((group) => group.dataset.projectGroup));
  const projectKeys = new Set(state.projects.map((project) => projectDescriptor(project).key));
  const workspaces = [];
  const remoteTasks = [];
  const primary = [];
  const subagentDirectories = new Map();
  for (const project of state.projects) {
    if (project.chooserParentKey && projectKeys.has(project.chooserParentKey)) {
      const children = subagentDirectories.get(project.chooserParentKey) || [];
      children.push(project);
      subagentDirectories.set(project.chooserParentKey, children);
    } else if (project.chooserGroup === 'qoder-workspaces') {
      workspaces.push(project);
    } else if (project.chooserGroup === 'qoder-remote-tasks') {
      remoteTasks.push(project);
    } else {
      primary.push(project);
    }
  }
  const renderGroup = (key, label, projects, renderEntry) => {
    if (!projects.length) return '';
    const open = expanded.has(key) || projects.some((project) => project.repoRoot === loadingRoot
      || subagentDirectories.get(projectDescriptor(project).key)?.some((child) => child.repoRoot === loadingRoot));
    return `<details class="projectGroup" data-project-group="${escapeHtml(key)}"${open ? ' open' : ''}>
      <summary>${escapeHtml(t(label))} (${projects.length})</summary>
      <div class="projectList">${projects.map(renderEntry).join('')}</div>
    </details>`;
  };
  const renderEntry = (project) => {
    const key = projectDescriptor(project).key;
    const row = renderProject(project);
    const children = subagentDirectories.get(key);
    if (!children) return row;
    return `<div class="projectWithSubagents">${row}${renderGroup(
      'subagent:' + key, 'qoderProjectSubagentDirectories', children, renderProject,
    )}</div>`;
  };
  return primary.map(renderEntry).join('')
    + renderGroup('qoder-workspaces', 'qoderProjectWorkspaces', workspaces, renderEntry)
    + renderGroup('qoder-remote-tasks', 'qoderProjectRemoteTasks', remoteTasks, renderEntry);
}

function renderProjects() {
  renderSourceDiagnostics();
  renderProjectFailure();
  if (!el.projectList) return;
  const loadingRoot = state.projectLoadingRoot;
  const selectionLocked = Boolean(loadingRoot || state.sourceSwitchBusy);
  el.projectList.setAttribute('aria-busy', selectionLocked ? 'true' : 'false');
  if (el.projectChooser) el.projectChooser.dataset.loading = loadingRoot ? 'true' : 'false';
  if (!state.projects.length) {
    el.projectList.innerHTML = (loadingRoot || state.projectDiscoveryLoading)
      ? ''
      : `<div class="notice warning"><p>${escapeHtml(t(state.sourceDiagnostics?.totalCount ? 'noReadableProjects' : 'noTranscriptProjects'))}</p></div>`;
    renderSourceSwitch();
    return;
  }
  const saved = readLastSelectedRepo(state.sourceKind) || '';
  const savedDescriptor = readJsonStorage(projectPathStorageKey(state.sourceKind), null)?.projectPath
    || interpretProjectPath(saved, { legacyNamespace: true });
  const renderProject = (project) => {
    const isSaved = sameProjectRoot(projectDescriptor(project), savedDescriptor);
    const isLoading = project.repoRoot === loadingRoot;
    const statsPending = Boolean(project.statsPending);
    const classes = [
      'projectItem',
      isSaved ? 'lastSelected' : '',
      project.exists ? '' : 'missing',
      isLoading ? 'loading' : '',
    ].filter(Boolean).join(' ');
    const badges = [
      isSaved ? `<span class="projectBadge">${escapeHtml(t('lastSelected'))}</span>` : '',
      project.exists ? '' : `<span class="projectBadge warning">${escapeHtml(t('missingDirectory'))}</span>`,
      projectHasLegacyAssumption(project) ? `<span class="projectBadge warning">${escapeHtml(t('projectPathLegacyBadge'))}</span>` : '',
    ].join('');
    const action = isLoading ? `<span class="projectSpinner" aria-hidden="true"></span><span>${escapeHtml(t('indexing'))}</span>` : `<span>${escapeHtml(t('open'))}</span>`;
    const facts = statsPending
      ? `<span>${escapeHtml(t(state.projectDiscoveryLoading ? 'activityLoading' : 'activityUnverified'))}</span>`
      : `${discoveredCountFact(project)}<span>${escapeHtml(project.updatedAt ? fmtDate(project.updatedAt) : t('noTranscriptActivity'))}</span>`;
    return `<button class="${classes}" type="button" data-project-root="${escapeHtml(project.repoRoot)}" data-project-key="${escapeHtml(projectDescriptor(project).key)}"${selectionLocked ? ' disabled' : ''}>
      <span class="projectMain">
        <span class="projectName">${escapeHtml(projectName(project.repoRoot))}${badges}</span>
        <span class="projectPath">${escapeHtml(project.repoRoot)}</span>
      </span>
      <span class="projectFacts" aria-label="${escapeHtml(t('projectActivity'))}">
        ${facts}
      </span>
      <span class="projectAction">${action}</span>
    </button>`;
  };
  el.projectList.innerHTML = state.sourceKind === 'qoder'
    ? renderQoderProjectGroups(renderProject, loadingRoot) : state.projects.map(renderProject).join('');
  renderSourceSwitch();
}

function clearProjectPollTimer() {
  if (!state.projectPollTimer) return;
  clearTimeout(state.projectPollTimer);
  state.projectPollTimer = 0;
}

function isActiveProjectChooserRequest(requestId) {
  return requestId === state.projectChooserRequestId
    && state.selectingProject
    && !state.projectLoadingRoot
    && !state.projectJobId;
}

function resetSessionDetailCache() {
  clearContextReveal({ render: false });
  for (const controller of detailRequestControllers.values()) controller.abort();
  detailRequestControllers.clear();
  state.detailCache = {};
  state.detailErrors = {};
  state.detailPending = {};
  state.detailCacheGeneration += 1;
  advancePresentationRevision('detailPresentationRevision');
}

async function cancelProjectJob(jobId) {
  if (!jobId) return;
  try {
    await api(`/api/project/status?jobId=${encodeURIComponent(jobId)}`, { method: 'DELETE' });
  } catch (error) {
    if (error.status !== 404) throw error;
  }
}

async function showProjectChooser(options = {}) {
  resetProjectObservation();
  state.projectReturning = false;
  state.pendingSourceAction = null;
  state.homeEditorDirty = false;
  setProjectMode(true);
  state.projectLoadingRoot = '';
  state.projectJobId = '';
  updateProjectChrome({ displayRoot: '', returnRoot: state.repoRoot });
  clearProjectPollTimer();
  resetProjectViewState();
  setProjectHeader('', t('chooseTargetProjectContinue'));
  if (el.projectStatus) el.projectStatus.textContent = t('loadingProjectList');
  if (el.projectProgress) el.projectProgress.hidden = true;
  if (el.projectCancelBtn) el.projectCancelBtn.hidden = true;
  state.projects = state.projectChoices?.unverifiedProjects || [];
  const discovered = await refreshProjectList();
  if (!discovered) return;
  const saved = readLastSelectedRepo(state.sourceKind);
  if (options.autoRestore && saved && !state.repoRoot) {
    const project = matchingSavedProject(saved, discovered);
    if (project?.configurationUnverified) return;
    if (project) await selectProject(project.repoRoot, { restore: true, projectPath: projectDescriptor(project) });
    else {
      state.projectPathRestorePaused = true;
      renderProjectPathNotice();
    }
  }
}

async function exitProjectChooser() {
  resetProjectObservation();
  state.projectChooserRequestId += 1;
  const jobId = state.projectJobId;
  state.projectReturning = true;
  clearProjectPollTimer();
  state.projectLoadingRoot = '';
  state.projectJobId = '';
  updateProjectChrome({ displayRoot: state.repoRoot, returnRoot: state.repoRoot });
  try {
    await cancelProjectJob(jobId);
    const appState = await api('/api/state');
    const currentState = appState.currentState || (!appState.job ? appState : null);
    if (!currentState?.projectSelected) throw new Error(t('projectUnavailable'));
    await finishProjectSelection(currentState, { restore: true, activeJob: appState.job });
  } catch (error) {
    state.projectReturning = false;
    updateProjectChrome({ displayRoot: state.repoRoot, returnRoot: state.repoRoot });
    throw error;
  }
}

function applyAppState(appState, draft = null) {
  // The fixed viewer must stay read-only even if this state lacks a pin.
  state.historyViewer = Boolean(appState.historyViewer?.fixedScope);
  let view = state.readView;
  if (!sameView(view, appState)) {
    try {
      view = captureView(appState, t('snapshotUpgradeRequired'));
    } catch (error) {
      if (error.code !== 'SNAPSHOT_ID_REQUIRED') throw error;
      completeInitialView({ error });
      requireExplicitReload(error.message);
      return false;
    }
  }
  state.rawRecordAvailable = appState.staticExport?.raw !== false;
  state.staticChrome = appState.staticExport
    ? { siteLabel: appState.staticExport.siteLabel || '', home: appState.staticExport.home || null }
    : null;
  const totals = appState.totals || {};
  if (appState.locale) {
    const nextLocale = i18n.resolveLocale(appState.locale);
    if (nextLocale !== state.locale) {
      state.locale = nextLocale;
      advancePresentationRevision('localePresentationRevision');
    }
  }
  applyStaticLocale();
  applySourceConfig(appState);
  state.repoRoot = appState.repoRoot || '';
  if (state.readView !== view) {
    state.incompleteHistoryIds = new Set();
    setProjectRefreshStatus();
  }
  state.indexRevision = view.indexRevision;
  state.readView = view;
  folds.activate(appState);
  completeInitialView({ view });
  updateProjectRefreshControl();
  state.refreshHistoryMayBeIncomplete = appState.refreshFailure?.historyMayBeIncomplete === true;
  state.sourceAccess = appState.sourceAccess || null;
  state.unavailableSessions = appState.unavailableSessions
    ? { ...appState.unavailableSessions, sessions: [...appState.unavailableSessions.samples] } : null;
  renderUnavailableSessions();
  state.legacyRawLookup = appState.capabilities?.legacyRawLookup || null;
  state.legacyRawNoticeKey = JSON.stringify([
    state.sourceKind, state.repoRoot, state.indexRevision, appState.generatedAt || '',
  ]);
  renderLegacyRawNotice();
  state.builtinProfiles = normalizeProfiles(appState.foldingProfiles);
  state.profiles = normalizeProfiles([...state.builtinProfiles, ...state.customProfiles]);
  advancePresentationRevision('foldingPresentationRevision');
  state.eventKinds = appState.eventKinds;
  state.codeModeRequests = Array.isArray(appState.codeModeRequests) ? appState.codeModeRequests : [];
  state.sessionGrandTotal = totals.sessionCount || 0;
  setProjectHeader(
    appState.repoRoot,
    [
      sourceKindLabel(state.sourceKind),
      sessionCountLabel(totals.sessionCount || 0),
      t('logicalEventCount', { count: totals.eventCount || 0 }),
      t('rawRecordCount', { count: totals.rawEventCount || 0 }),
    ].join(' | '),
  );
  el.profileSelect.innerHTML = renderProfileOptions();
  el.profileSelect.value = state.profileId;
  if (!el.profileSelect.value) {
    state.profileId = 'narrative';
    advancePresentationRevision('foldingPresentationRevision');
    el.profileSelect.value = state.profileId;
    preferenceStorage.setItem('sessionAnalyzer.profile', state.profileId);
  }
  syncProfileInfoSlot();
  updateProfileApplicabilityUi();
  resetProfileDraft();
  if (draft && draft.profileId === state.profileId && state.profiles.some(profile => profile.id === draft.profileId)) {
    state.profileDraft.rules = draft.rules;
  }
  el.layerSelect.value = state.layerId;
  syncSearchAssistControls();
  resetDetailPane();
  if (appState.refreshFailure?.dataMayBeStale) {
    handleProjectRefreshError({ message: projectFailureMessage(appState.refreshFailure),
      dataMayBeStale: true, refreshJob: appState.refreshFailure });
  }
  return true;
}

async function finishProjectSelection(appState, options = {}) {
  resetProjectObservation();
  state.failedProjectJob = null;
  writeLastSelectedRepo(appState.sourceKind || state.sourceKind, appState.repoRoot, appState);
  state.projectPathRestorePaused = false;
  state.projectLoadingRoot = '';
  state.projectJobId = '';
  state.projectReturning = false;
  clearProjectPollTimer();
  updateProjectChrome({ displayRoot: appState.repoRoot, returnRoot: appState.repoRoot });
  renderProjects();
  resetProjectViewState();
  if (!applyAppState(appState)) return;
  setProjectMode(false);
  // Closing the chooser can reveal the same running refresh. A completed
  // refresh already supplied its result in /api/state, so load it normally.
  const refresh = state.projectRefreshObservation;
  if (refresh?.paused) {
    if (refreshObservationCurrent(refresh) && state.readView.scope === refresh.scope
        && isActiveJob(options.activeJob) && matchesObservedJob(options.activeJob, refresh)) {
      renderRefreshObservationProblem(refresh);
    } else stopObservingRefresh();
  }
  await loadSessions();
  await hydratePiEntryUrl();
  if (!options.restore && el.projectStatus) el.projectStatus.textContent = '';
  if (el.projectProgress) el.projectProgress.hidden = true;
  if (el.projectCancelBtn) el.projectCancelBtn.hidden = true;
}

async function changeLocale(locale) {
  const next = i18n.resolveLocale(locale);
  if (next === state.locale || (state.projectSelected && !state.readView)) return;
  state.locale = next;
  advancePresentationRevision('localePresentationRevision');
  clearContextReveal({ render: false });
  beginSearchTargetContextTransition();
  preferenceStorage.setItem(LOCALE_STORAGE_KEY, state.locale);
  resetSessionDetailCache();
  applyStaticLocale();
  if (state.projectSelected) {
    const linkedRecord = state.historyEvidence?.active && !hasCanonicalTimelineEvent(state.historyEvidence.target?.eventId)
      ? state.historyEvidence : null;
    const origin = state.readView;
    const localeRevision = state.presentationRevisions.localePresentationRevision;
    const stillCurrent = () => origin === state.readView
      && localeRevision === state.presentationRevisions.localePresentationRevision;
    let appState;
    try {
      appState = await api('/api/state');
    } catch (error) {
      if (!stillCurrent()) return;
      if (error.status === 409 && error.details?.projectSelected === false) return requireExplicitReload();
      throw error;
    }
    if (!stillCurrent()) return;
    const current = appState.currentState || appState;
    if (!current.projectSelected || viewScope(current) !== origin.scope) return requireExplicitReload();
    if (!sameView(origin, current)) {
      await recoverIndexRevision(current);
      return;
    }
    if (!applyAppState(current, unsavedProfileDraft())) return;
    await loadSessions({ skipSelection: Boolean(linkedRecord) });
    if (linkedRecord && state.historyEvidence === linkedRecord && linkedRecord.active) {
      // An earlier notice keeps the old language, and its retry no longer works.
      // The panel reports this new attempt. Renew the notice only for a Session
      // that never loaded, because nothing else explains the empty page.
      const failure = state.sessionReadError;
      clearSessionReadError();
      if (failure?.loadFailed) {
        failure.error.message = readFailureMessage(failure.error);
        handleSessionLoadError(failure.error, state.readingNavigationId);
      }
      await openHistoryEvidence(linkedRecord.ref, { originalRef: linkedRecord.originalRef });
    }
  } else {
    renderProjects();
  }
  renderHistoryEvidence();
  const refresh = state.projectRefreshObservation;
  if (refresh?.paused && !state.selectingProject && refreshObservationCurrent(refresh)) renderRefreshObservationProblem(refresh);
}

function resetProjectObservation() {
  clearProjectPollTimer();
  state.projectObservation = null;
  renderProjectPollRecovery();
}

function projectObservationCurrent(owner) {
  return owner && state.projectObservation === owner
    && state.projectJobId === owner.jobId
    && state.projectChooserRequestId === owner.requestId
    && state.sourceKind === owner.sourceKind && state.sourceHome === owner.sourceHome
    && state.projectPathPolicyId === owner.projectPathPolicyId;
}

function beginProjectObservation(jobId, options = {}) {
  resetProjectObservation();
  const owner = { jobId, options, projectPath: options.projectPath, requestId: state.projectChooserRequestId,
    sourceKind: state.sourceKind, sourceHome: state.sourceHome,
    projectPathPolicyId: state.projectPathPolicyId,
    failures: 0, pending: false, paused: false, error: null };
  state.projectObservation = owner;
  return owner;
}

function renderProjectPollRecovery() {
  if (!el.projectPollRecovery) return;
  const owner = state.projectObservation;
  el.projectPollRecovery.hidden = !owner?.error;
  el.projectPollRecovery.innerHTML = owner?.error
    ? `${observationProblemLines(owner).map((line) => `<p>${escapeHtml(line)}</p>`).join('')}${owner.paused ? `<button type="button" class="ghostBtn" data-project-continue${owner.pending ? ' disabled' : ''}>${escapeHtml(t('continueProjectStatusCheck'))}</button>` : ''}`
    : '';
}

function handleProjectJobError(owner, error, options) {
  if (!projectObservationCurrent(owner)) return;
  observationProblem(owner, error, options);
  const delay = nextJobRetryDelay(owner, error);
  if (delay === null) owner.paused = true;
  else scheduleProjectJobPoll(owner, delay);
  renderProjectPollRecovery();
}

function matchesObservedJob(job, owner) {
  return jobMatchesOwner(job, owner, (value, projectPath) => sameProjectRoot(projectDescriptor(value), projectPath));
}

function assertJobResponse(data, owner) {
  if (!matchesObservedJob(data?.job, owner)) {
    throw observationError('projectStatusInvalid');
  }
  owner.finished = data.job.status === 'succeeded';
}

async function handleProjectJobResponse(data, owner) {
  if (!projectObservationCurrent(owner)) return;
  const job = data.job;
  renderProjectJob(job);
  if (job.status === 'succeeded') {
    await finishProjectSelection(data.state, owner.options);
    return;
  }
  if (job.status === 'failed') {
    await showFailedProjectJob(job);
    return;
  }
  if (job.status === 'cancelled') {
    resetProjectObservation();
    state.projectLoadingRoot = '';
    state.projectJobId = '';
    state.projectReturning = false;
    setAnalyzerDisabled(false);
    updateProjectChrome({ displayRoot: state.repoRoot, returnRoot: state.repoRoot });
    if (el.projectStatus) el.projectStatus.textContent = t('indexingCancelledSentence');
    if (el.projectProgress) el.projectProgress.hidden = true;
    if (el.projectCancelBtn) el.projectCancelBtn.hidden = true;
    if (state.projects.length) renderProjects();
    else await showProjectChooser({ autoRestore: false });
    return;
  }
  scheduleProjectJobPoll(owner);
}

async function pollProjectJob(jobId, options = {}, observation = null) {
  const owner = observation || state.projectObservation || beginProjectObservation(jobId, options);
  if (!projectObservationCurrent(owner) || owner.pending) return;
  clearProjectPollTimer();
  owner.pending = true;
  renderProjectPollRecovery();
  let data;
  try {
    data = await api(`/api/project/status?jobId=${encodeURIComponent(jobId)}`);
    if (!projectObservationCurrent(owner)) return;
    assertJobResponse(data, owner);
    if (data.job.status === 'succeeded' && !data.state) {
      const current = await api('/api/state');
      if (!projectObservationCurrent(owner)) return;
      data.state = current.currentState || (!current.job ? current : null);
    }
    if (data.job.status === 'succeeded' && (!data.state?.projectSelected
        || !projectPolicyMatches(data.state, owner.projectPathPolicyId)
        || !samePayloadProject(data.state, data.job))) {
      throw observationError('projectIndexUnavailable');
    }
  } catch (error) {
    handleProjectJobError(owner, error, { loadingResult: Boolean(data) });
    return;
  } finally {
    owner.pending = false;
    if (projectObservationCurrent(owner)) renderProjectPollRecovery();
  }
  if (!projectObservationCurrent(owner)) return;
  owner.failures = 0;
  owner.error = null;
  owner.paused = false;
  renderProjectPollRecovery();
  // UI failures are separate from status transport failures.
  try { await handleProjectJobResponse(data, owner); } catch (error) { showError(error); }
}

function scheduleProjectJobPoll(owner, delay = JOB_POLL_INTERVAL_MS) {
  if (!projectObservationCurrent(owner)) return;
  clearProjectPollTimer();
  state.projectPollTimer = setTimeout(() => {
    pollProjectJob(owner.jobId, owner.options, owner);
  }, delay);
}

async function selectProject(repoRoot, options = {}) {
  if (!repoRoot || sourceConfigBusy()) return;
  const selection = options.projectPath || state.projects.find((project) => project.repoRoot === repoRoot)?.projectPath
    || (state.repoRoot === repoRoot && state.projectPath) || interpretProjectPath(repoRoot, { legacyNamespace: true });
  options = { ...options, projectPath: selection };
  const policyId = state.projectPathPolicyId;
  resetProjectObservation();
  const requestId = state.projectChooserRequestId + 1;
  state.projectChooserRequestId = requestId;
  state.projectReturning = false;
  state.projectLoadingRoot = repoRoot;
  state.projectJobId = '';
  clearProjectPollTimer();
  updateProjectChrome({ displayRoot: state.repoRoot, returnRoot: state.repoRoot });
  renderProjects();
  if (el.projectStatus) el.projectStatus.textContent = t('readingMatchingSessions', { repoRoot });
  setAnalyzerDisabled(true);
  try {
    const started = await api('/api/project', {
      method: 'POST',
      body: { repoRoot, locale: state.locale,
        ...(selection?.status === 'valid' ? { projectPathSemantics: selection.semantics, projectPathKey: selection.key } : {}),
        ...(policyId ? { projectPathPolicyId: policyId } : {}) },
    });
    const job = started.job || {};
    if (requestId !== state.projectChooserRequestId || policyId !== state.projectPathPolicyId) {
      await cancelProjectJob(job.id || '');
      return;
    }
    if (!projectPolicyMatches(job, policyId) || !sameProjectRoot(projectDescriptor(job), selection)) throw new Error(t('projectStatusInvalid'));
    state.projectJobId = job.id || '';
    renderProjectJob(job);
    if (state.projectJobId) await pollProjectJob(state.projectJobId, options);
  } catch (error) {
    if (requestId !== state.projectChooserRequestId) return;
    clearProjectPollTimer();
    state.projectJobId = '';
    state.projectLoadingRoot = '';
    state.projectReturning = false;
    state.projectDiscoveryLoading = false;
    updateProjectChrome({ displayRoot: state.repoRoot, returnRoot: state.repoRoot });
    renderProjects();
    setAnalyzerDisabled(false);
    throw error;
  }
}

function historyEvidencePanel() {
  let panel = document.getElementById('historyEvidence');
  if (!panel) {
    panel = document.createElement('section');
    panel.id = 'historyEvidence';
    panel.className = 'historyReadingActions';
    el.timeline.after(panel);
  }
  return panel;
}

function historyContextCurrent() {
  const evidence = state.historyEvidence;
  return Boolean(evidence?.active && evidence.target?.sessionId === state.selectedSessionId
    && evidence.target.layer === activeLayerId() && state.searchScope === 'session');
}

function historyExcerptActive() {
  return historyContextCurrent() && state.historyEvidence.mode === 'excerpts';
}

function historyContextEvent(eventId) {
  return historyContextCurrent() ? state.historyEvidence.events?.get(eventId) : null;
}

function historyContextViewport() {
  const mobile = window.matchMedia('(max-width: 760px)').matches;
  const pane = el.timeline.closest('.timelinePane');
  const top = mobile ? 0 : pane.getBoundingClientRect().top;
  const cards = [...el.timeline.querySelectorAll('.event[data-event-id]')];
  const anchor = cards.find((node) => node.getClientRects().length && node.getBoundingClientRect().bottom > top);
  return { mobile, anchorId: anchor?.dataset.eventId, anchorTop: anchor?.getBoundingClientRect().top,
    cards: cards.map((node) => ({ id: node.dataset.eventId,
      open: [...node.querySelectorAll('details')].map((item) => item.open),
      scroll: [...node.querySelectorAll('pre')].map((item) => [item.scrollTop, item.scrollLeft]),
    })) };
}

function restoreHistoryContextViewport(saved) {
  if (!saved) return;
  for (const item of saved.cards) {
    const card = el.timeline.querySelector(`[data-event-id="${CSS.escape(item.id)}"]`);
    card?.querySelectorAll('details').forEach((node, index) => { if (index < item.open.length) node.open = item.open[index]; });
    card?.querySelectorAll('pre').forEach((node, index) => {
      if (item.scroll[index]) { node.scrollTop = item.scroll[index][0]; node.scrollLeft = item.scroll[index][1]; }
    });
  }
  if (saved.mobile !== window.matchMedia('(max-width: 760px)').matches || !saved.anchorId) return;
  const anchor = el.timeline.querySelector(`[data-event-id="${CSS.escape(saved.anchorId)}"]`);
  if (!anchor?.getClientRects().length) return;
  const delta = anchor.getBoundingClientRect().top - saved.anchorTop;
  beginProgrammaticSearchScroll();
  if (saved.mobile) window.scrollBy({ top: delta, behavior: 'instant' });
  else {
    const pane = el.timeline.closest('.timelinePane');
    pane.scrollTop += delta;
    state.timelineLastScrollTop = pane.scrollTop;
  }
}

function focusHistoryEvent(eventId) {
  const header = el.timeline.querySelector(`[data-event-id="${CSS.escape(eventId)}"] .eventHeader`);
  if (!header?.getClientRects().length) return;
  clearTimelineUserPaginationIntent();
  beginProgrammaticSearchScroll();
  header.scrollIntoView({ block: 'start', behavior: 'instant' });
}

function renderHistoryContextCards(events) {
  const context = state.historyEvidence.context;
  const gap = (label) => `<div class="historyContextGap">⋯ <span>${escapeHtml(label)}</span></div>`;
  return `${context.previous ? gap(t('historyEarlierRecords')) : ''}${events.map((event, index) => {
    const before = events[index - 1];
    const omitted = before && context.gaps?.find((item) => item.beforeEventId === before.id && item.afterEventId === event.id);
    return `${omitted?.count > 0 ? gap(t('historySkippedRecords', { count: omitted.count })) : ''}${renderTimelineCardMarkup(event)}`;
  }).join('')}${context.next ? gap(t('historyLaterRecords')) : ''}`;
}

function renderHistoryEvidence() {
  const evidence = state.historyEvidence;
  const panel = historyEvidencePanel();
  panel.hidden = !evidence;
  if (!evidence) {
    delete document.body.dataset.historyReading;
    return;
  }
  const target = evidence.target;
  const atTarget = historyContextCurrent();
  const inTimeline = atTarget && evidence.mode === 'timeline';
  const busy = state.historyBusyAction;
  const returning = busy?.action === 'return';
  const continuing = busy?.action === 'continue';
  panel.classList.toggle('historyReadingDock', inTimeline || Boolean(busy?.dock));
  document.body.dataset.historyReading = historyExcerptActive() || (!target && state.historyEvidencePending) ? 'isolated' : 'timeline';
  const showReturn = returning || (target ? !atTarget || inTimeline || state.selectedEventId !== target.eventId || evidence.error : !state.historyEvidencePending);
  const focusedAction = panel.contains(document.activeElement) ? document.activeElement.dataset.historyAction : '';
  const messageKey = busy && evidence.messageKey === 'historyResolving' ? '' : evidence.messageKey;
  panel.innerHTML = `${messageKey ? `<p role="status">${escapeHtml(t(messageKey, evidence.messageParams))}</p>` : ''}
    ${evidence.error ? `<p role="alert">${escapeHtml(evidence.error)}</p>` : ''}
    <div class="historyEvidenceActions">
      ${!returning && ((target && !inTimeline) || continuing) ? renderHistoryActionButton('continue', continuing ? busy.labelKey : historyActionLabel('continue'), continuing, state.historyEvidencePending) : ''}
      ${showReturn ? renderHistoryActionButton('return', returning ? busy.labelKey : historyActionLabel('return'), returning) : ''}
      ${evidence.sessionFallback ? `<button type="button" class="smallBtn" data-history-action="session">${escapeHtml(t('historyViewSession'))}</button>` : ''}
      ${state.historyEvidencePending ? `<button type="button" class="smallBtn" data-history-action="cancel">${escapeHtml(t('cancel'))}</button>` : ''}
    </div>${busy ? `<span class="srOnly" role="status">${escapeHtml(t('loading'))}</span>` : ''}`;
  if (focusedAction) panel.querySelector(`[data-history-action="${focusedAction}"]`)?.focus({ preventScroll: true });
  syncSearchSupplements(el.timeline);
}

function historyActionLabel(action) {
  const evidence = state.historyEvidence;
  if (action === 'return') return evidence?.target ? 'historyReturn' : 'historyOpenRetry';
  return evidence?.target?.layer !== 'main' ? 'historyViewMain' : evidence.error ? 'historyContinueRetry' : 'historyContinue';
}

function renderHistoryActionButton(action, labelKey, busy, disabled = false) {
  // aria-disabled preserves keyboard focus while the handler ignores activation.
  return `<button type="button" class="smallBtn busyButton${action === 'continue' ? ' primaryBtn' : ''}" data-history-action="${action}" aria-busy="${Boolean(busy)}" aria-disabled="${Boolean(busy)}"${disabled && !busy ? ' disabled' : ''}><span>${escapeHtml(t(labelKey))}</span><span class="busyButtonIndicator" aria-hidden="true"></span></button>`;
}

async function runHistoryAction(action, task) {
  if (state.historyBusyAction?.action === action) return state.historyBusyAction.promise;
  const owner = { action, labelKey: historyActionLabel(action), dock: historyEvidencePanel().classList.contains('historyReadingDock') };
  const restoreActionFocus = document.activeElement?.dataset.historyAction === action;
  // Let the task retire its previous navigation synchronously before attaching
  // this feedback owner. Its first await yields with pending work already set.
  const promise = task();
  owner.promise = promise;
  if (state.historyEvidencePending) {
    state.historyBusyAction = owner;
    renderHistoryEvidence();
    if (restoreActionFocus) historyEvidencePanel().querySelector(`[data-history-action="${action}"]`)?.focus({ preventScroll: true });
  }
  try { return await promise; }
  finally {
    if (state.historyBusyAction === owner) {
      state.historyBusyAction = null;
      renderHistoryEvidence();
    }
  }
}

function eventSearchSupplement(event) {
  if (!event || state.searchScope !== 'session') return null;
  const evidence = state.historyEvidence;
  const target = evidence?.target;
  let data;
  if (evidence?.active && target?.eventId === event.id && target.sessionId === state.selectedSessionId
      && target.layer === activeLayerId() && evidence.excerpt) {
    data = { mode: 'history', excerpt: evidence.excerpt, identity: evidence.ref };
  } else {
    const query = currentSearchState().q;
    if (!query || !event.hasSearchHit || !event.snippet || state.timelineDataContext !== timelineDataContextKey()) return null;
    data = { mode: 'search', query, text: event.snippet, identity: query };
  }
  return { ...data, eventId: event.id, key: JSON.stringify([
    state.sourceKind, state.sourceHome, state.projectPath?.key || state.repoRoot, state.projectPathPolicyId,
    state.viewGeneration, state.selectedSessionId,
    activeLayerId(), state.locale, effectiveMainPresentationId(), event.id, data.mode, data.identity,
  ]) };
}

function renderEventSearchSupplement(event) {
  return searchExcerpt.renderSupplement(eventSearchSupplement(event), { escapeHtml, t });
}

function syncSearchSupplements(root) {
  let changed = false;
  for (const wrapper of root?.querySelectorAll('.searchSupplement') || []) {
    const eventId = wrapper.dataset.supplementEvent;
    const event = currentTimelineEvent(eventId)
      || (state.temporaryEventReveal?.event.id === eventId ? state.temporaryEventReveal.event : null);
    const data = eventSearchSupplement(event);
    const body = wrapper.closest('.eventBody, .inspectorDetailBody');
    const owner = wrapper.closest('article[data-event-id], .inspector');
    const key = detailKey(state.selectedSessionId, activeLayerId(), eventId);
    const ready = Boolean(state.detailCache[key] || state.detailErrors[key]);
    const current = data?.key === wrapper.dataset.supplementKey;
    const covered = current && ready && (data.mode === 'search'
      ? searchExcerpt.queryCoveredByBody(data.query, body)
      : searchExcerpt.excerptCoveredByBody(data.excerpt, body));
    const show = current && ready && !covered;
    if (wrapper.hidden === show) { wrapper.hidden = !show; changed = true; }
    if (owner) {
      if (current && ready && data.mode === 'search') {
        owner.dataset.searchAnchorKey = searchTargetKey();
        owner.dataset.searchAnchorEvent = eventId;
      } else {
        delete owner.dataset.searchAnchorKey;
        delete owner.dataset.searchAnchorEvent;
      }
    }
    searchExcerpt.restoreSupplementScroll(wrapper);
  }
  return changed;
}

// Disclosure changes affect only their event owner. Full render, suffix append
// and local detail settlement call the same synchronization before highlighting.
document.addEventListener('toggle', (event) => {
  const supplement = event.target.closest?.('.searchSupplement');
  if (supplement) {
    if (event.target.open) searchExcerpt.restoreSupplementScroll(supplement);
    searchExcerpt.saveSupplementState(supplement);
    return;
  }
  const owner = event.target.closest?.('article[data-event-id], .inspector');
  if (!owner || !syncSearchSupplements(owner) || !currentSearchState().q) return;
  const surface = owner.classList.contains('inspector') ? 'inspector' : 'timeline';
  const eventId = surface === 'inspector' ? state.detailView.eventId : owner.dataset.eventId;
  if (!searchDiscoveryContextReady()) return;
  try {
    const prepared = prepareScopedSearchOwnerRefresh(surface, eventId, owner);
    detachScopedSearchOwner(prepared);
    applyScopedSearchOwner(prepared);
    restoreScopedActiveSearchPresentation(eventId, [surface]);
    updateSearchMatchControls();
  } catch {
    refreshSearchHighlights({ preserveActive: true });
  }
}, true);
document.addEventListener('scroll', (event) => {
  const wrapper = event.target.closest?.('.searchSupplement');
  if (wrapper) searchExcerpt.saveSupplementState(wrapper);
}, { capture: true, passive: true });

function piApiParams(values = {}) {
  return new URLSearchParams({ source: state.sourceKind, repoRoot: state.repoRoot,
    indexRevision: String(state.indexRevision), ...values });
}

function piEntryUrl(reference) {
  const url = new URL(location.href);
  url.searchParams.set('source', 'pi');
  url.searchParams.set('repoRoot', state.repoRoot);
  if (state.projectPath?.key) url.searchParams.set('projectPathKey', state.projectPath.key);
  if (state.projectPathPolicyId) url.searchParams.set('projectPathPolicyId', state.projectPathPolicyId);
  url.searchParams.set('piEntry', reference);
  url.searchParams.delete('repo');
  url.searchParams.delete('evidenceRef');
  url.searchParams.delete('ref');
  url.hash = '';
  return url.href;
}

function rememberPiBrowserPosition() {
  if (state.sourceKind !== 'pi' || state.searchScope !== 'session' || !state.selectedSessionId) return;
  const saved = window.history.state?.sessionAnalyzerPiReading;
  // A reference URL keeps the branch/entry it opened, even if the user reads
  // another session before opening their next reference in this history slot.
  if (new URL(location.href).searchParams.has('piEntry') && saved?.owner === piReadingHistoryOwner) {
    const target = piReadingPositions.get(saved.id);
    if (!target || target.sessionId !== state.selectedSessionId || target.layerId !== activeLayerId()
        || target.selectedEventId !== state.selectedEventId) return;
  }
  const id = saved?.owner === piReadingHistoryOwner ? saved.id : ++piReadingPositionId;
  piReadingPositions.delete(id);
  piReadingPositions.set(id, structuredClone(captureReadingPosition(el.sessionHeader)));
  // Keep browser state free of transcript content and bound retained UI snapshots.
  if (piReadingPositions.size > 40) piReadingPositions.delete(piReadingPositions.keys().next().value);
  window.history.replaceState({ ...window.history.state,
    sessionAnalyzerPiReading: { owner: piReadingHistoryOwner, id, scope: readingScopeKey() } }, '', location.href);
  // These entries restore both the pane and mobile document viewport themselves.
  window.history.scrollRestoration = 'manual';
}

async function restorePiBrowserPosition(saved) {
  const position = piReadingPositions.get(saved.id);
  if (!state.projectSelected || state.selectingProject || saved.scope !== readingScopeKey()
      || (position && position.scope !== readingScopeKey())) {
    el.stateLine.textContent = t('piEntryUnavailable');
    return;
  }
  // An evicted UI snapshot must not retire an otherwise durable entry locator.
  if (!position && new URL(location.href).searchParams.has('piEntry')) return hydratePiEntryUrl();
  if (!position) { el.stateLine.textContent = t('piEntryUnavailable'); return; }
  // Retire any in-app return before excerpt resolution can await its first read.
  state.readingNavigationId += 1;
  const navigation = piEntryNavigation.start();
  const current = () => navigation.current() && state.projectSelected && !state.selectingProject
    && position.scope === readingScopeKey()
    && window.history.state?.sessionAnalyzerPiReading?.owner === piReadingHistoryOwner
    && window.history.state?.sessionAnalyzerPiReading?.id === saved.id;
  const operation = { current };
  try {
    const restored = await restoreReadingPosition(position, operation, {
      consumeHistory: false, historyCurrent: current, piNavigation: true,
    });
    if (restored && current()) piHydratedUrl = location.href;
  } catch (error) {
    if (operation.current() && !isIntentionalAbort(error)) throw error;
  }
}

function cancelPiEntryNavigation() {
  piEntryNavigation.cancel();
  requestOwners.piBranchPages.abort();
  if (piBranchChooser) {
    piBranchChooser.close();
    piBranchChooser.remove();
    piBranchChooser = null;
  }
}

function piReferenceButton(reference, label, branchId = '') {
  if (!reference) return `<span>${escapeHtml(label)}</span>`;
  return `<button type="button" class="smallBtn" data-pi-entry="${escapeHtml(reference)}"${branchId ? ` data-pi-branch="${escapeHtml(branchId)}"` : ''}>${escapeHtml(label)}</button>`;
}

function renderPiNativeStatistics(statistics) {
  if (statistics?.schemaVersion !== 1 || statistics.scope !== 'native_session') return '';
  const countGroups = [
    ['piNativeRecords', ['rawRecords', 'entryRecords', 'unlinkedRecords', 'malformedRecords']],
    ['piNativeMessages', ['userMessages', 'assistantMessages', 'systemMessages', 'otherMessages']],
    ['piNativeTools', ['assistantToolRequests', 'toolResultMessages', 'directShellExecutions']],
  ];
  const fields = ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h', 'reasoning', 'imageOutput', 'totalTokens'];
  const categories = ['assistant', 'tool_nested_model_work', 'usage', 'compaction', 'branch_summary'];
  const usage = categories.filter((category) => statistics.usageByCategory?.[category]).map((category) => {
    const group = statistics.usageByCategory[category];
    const rows = fields.map((field) => {
      const coverage = group.fields?.[field];
      const sum = coverage?.overflow ? t('piNativeOverflow') : coverage?.recordedSum == null
        ? t('piNativeUnknown') : t('piNativePartialSum', { count: coverage.recordedSum });
      return `<div class="piNativeUsageField" data-pi-usage-field="${field}"><dt>${escapeHtml(t(`piNativeField_${field}`))}</dt><dd><strong>${escapeHtml(sum)}</strong><span>${escapeHtml(coverage
        ? t('piNativeFieldCoverage', { recorded: coverage.recordedCount, missing: coverage.missingCount, invalid: coverage.invalidCount })
        : t('piNativeNoReceipts'))}</span></dd></div>`;
    }).join('');
    return `<details class="piNativeUsageCategory" data-pi-usage-category="${category}"><summary>${escapeHtml(t(`piNativeCategory_${category}`))}</summary><p class="piNativeNote">${escapeHtml(t('piNativeReceiptCoverage', { eligible: group.eligibleRecords, receipts: group.receipts, missing: group.missingUsageRecords }))}</p><dl class="piNativeUsageFields">${rows}</dl></details>`;
  }).join('');
  return `<details class="piNativeStatistics" data-pi-native-statistics><summary>${escapeHtml(t('piNativeStatistics'))}</summary>
    <p class="piNativeNote">${escapeHtml(t('piNativeScope'))}</p>
    <p class="piNativeSource">${escapeHtml(statistics.sourceSessionId)}<br>${escapeHtml(statistics.sourceFile)}</p>
    <div class="piNativeCountGroups">${countGroups.map(([title, keys]) => `<section><h4>${escapeHtml(t(title))}</h4><dl class="piNativeCounts">${keys.map((key) => `<div><dt>${escapeHtml(t(`piNativeCount_${key}`))}</dt><dd data-pi-native-count="${key}">${escapeHtml(statistics.counts[key])}</dd></div>`).join('')}</dl></section>`).join('')}</div>
    <p class="piNativeNote">${escapeHtml(t('piNativeCountBasis'))}</p>
    <p class="piNativeNote">${escapeHtml(t('piNativeToolBasis'))}</p>
    <h4>${escapeHtml(t('piNativeUsage'))}</h4>
    <p class="piNativeNote">${escapeHtml(t('piNativeUsageBasis'))}</p>
    ${usage || `<p class="piNativeNote">${escapeHtml(t('piNativeNoUsage'))}</p>`}
    <p class="piNativeNote">${escapeHtml(t('piNativeUsageSubsets'))}</p>
  </details>`;
}

async function loadPiOverview(sessionId) {
  requestOwners.piOverview.abort();
  if (state.sourceKind !== 'pi' || state.searchScope !== 'session') return;
  const scope = readingScopeKey();
  const owner = requestOwners.piOverview.start(JSON.stringify([scope, sessionId, state.locale]));
  try {
    const data = await api(`/api/pi/navigation?${piApiParams({ sessionId })}`, { signal: owner.controller.signal });
    if (!requestOwners.piOverview.isCurrent(owner) || scope !== readingScopeKey()
        || sessionId !== state.selectedSessionId || state.searchScope !== 'session'
        || data.indexRevision !== state.indexRevision) return;
    el.sessionHeader.querySelector('[data-pi-overview]')?.remove();
    const branch = data.branches.find((item) => item.sessionId === sessionId);
    const title = data.name || piSessionTitle(branch || state.sessions.find((item) => item.id === sessionId));
    const branchItems = data.branches.map((item) => `<li${item.sessionId === sessionId ? ' aria-current="true"' : ''}>
      <button type="button" class="smallBtn" data-pi-session="${escapeHtml(item.sessionId)}">${escapeHtml(piPreview(item.tip) || item.title || item.leafId)}</button>
      ${item.sessionId === sessionId ? `<span class="chip">${escapeHtml(t('piSelectedBranch'))}</span>` : ''}
      ${item.divergence ? `<p class="piDivergence">${escapeHtml(t('piDivergence'))} ${piReferenceButton(item.divergence.reference, item.divergence.preview || item.divergence.entryId, item.sessionId)}</p>` : ''}
      <small>${escapeHtml(item.leafId)}</small>
    </li>`).join('');
    el.sessionHeader.insertAdjacentHTML('beforeend', `<section class="piOverview" data-pi-overview>
      <h3 class="piOverviewTitle">${escapeHtml(title)}</h3>
      ${branch ? `<p class="piSelectedTip"><strong>${escapeHtml(t('piBranchTip'))}:</strong> ${escapeHtml(piPreview(branch.tip) || branch.title || branch.leafId)}</p>` : ''}
      ${data.summaryTarget ? `<p><button type="button" class="smallBtn" data-pi-summary-target="${escapeHtml(JSON.stringify(data.summaryTarget))}" data-pi-scope="${escapeHtml(scope)}">${escapeHtml(t('piModelsUsage'))}</button></p>` : ''}
      <details data-pi-branches${data.branchCount <= 4 && !window.matchMedia('(max-width: 760px)').matches ? ' open' : ''}>
      <summary>${escapeHtml(t('piOverview'))} <span class="chip">${escapeHtml(t('piVisibleBranches', { count: data.branches.length }))}</span></summary>
      <ul class="piOverviewBranches">${branchItems}</ul>
      <div class="piLabelAnchors"><strong>${escapeHtml(t('piLabels'))}</strong> ${data.labels.length
        ? data.labels.map((label) => piReferenceButton(label.reference, label.label)).join(' ')
        : `<span>${escapeHtml(t('piNoLabels'))}</span>`}</div>
      ${data.truncated ? `<p class="piSessionGroupNote">${escapeHtml(t('piOverviewTruncated'))}</p>` : ''}
    </details>${renderPiNativeStatistics(data.nativeStatistics)}</section>`);
  } catch (error) {
    if (!isIntentionalAbort(error) && requestOwners.piOverview.isCurrent(owner) && scope === readingScopeKey()) throw error;
  } finally { requestOwners.piOverview.finish(owner); }
}

function piEntryActionKey(event) {
  return JSON.stringify([readingScopeKey(), state.locale, state.selectedSessionId, activeLayerId(), event.id]);
}

function renderPiEntryActions(event) {
  if (state.sourceKind !== 'pi') return '';
  const key = piEntryActionKey(event);
  const data = piEntryReferences.get(key);
  return `<span class="piEntryActions" data-pi-entry-actions="${escapeHtml(key)}">${data ? piEntryActionContents(data) : ''}</span>`;
}

function piEntryActionContents(data) {
  return `${data.reference ? `<button type="button" class="smallBtn" data-pi-copy-entry="${escapeHtml(data.reference)}">${escapeHtml(t('piCopyEntryLink'))}</button><a class="smallBtn" href="${escapeHtml(piEntryUrl(data.reference))}" data-pi-entry="${escapeHtml(data.reference)}">${escapeHtml(t('piOpenEntryLink'))}</a>` : ''}
    ${data.relatedReference ? piReferenceButton(data.relatedReference, t(data.relatedLabel === 'summarized_branch' ? 'piSummarizedBranch' : 'piRelatedEntry')) : ''}`;
}

async function loadPiEntryActions(event) {
  if (state.sourceKind !== 'pi') return;
  const key = piEntryActionKey(event);
  if (piEntryReferences.has(key)) return;
  const owner = requestOwners.piEntryActions.start(key);
  try {
    const data = await api(`/api/pi/entry-reference?${piApiParams({ sessionId: state.selectedSessionId,
      eventId: event.id, layer: activeLayerId() })}`, { signal: owner.controller.signal });
    if (!requestOwners.piEntryActions.isCurrent(owner) || key !== piEntryActionKey(event)
        || data.indexRevision !== state.indexRevision) return;
    piEntryReferences.set(key, data);
    if (piEntryReferences.size > 100) piEntryReferences.delete(piEntryReferences.keys().next().value);
    const slot = el.detail.querySelector('[data-pi-entry-actions]');
    if (slot?.dataset.piEntryActions === key) slot.innerHTML = piEntryActionContents(data);
  } catch (error) {
    if (!isIntentionalAbort(error) && requestOwners.piEntryActions.isCurrent(owner)
        && key === piEntryActionKey(event)) throw error;
  } finally { requestOwners.piEntryActions.finish(owner); }
}

function showPiBranchChooser(data, reference, scope, options) {
  const dialog = document.createElement('dialog');
  const sessionId = state.selectedSessionId;
  const intent = state.eventSelectionIntentId;
  const current = () => piBranchChooser === dialog && scope === readingScopeKey()
    && sessionId === state.selectedSessionId && intent === state.eventSelectionIntentId;
  const branchItems = (branches) => branches.map((branch) => `<li>${piReferenceButton(reference, piPreview(branch.tip) || branch.title || branch.leafId, branch.sessionId)}<small>${escapeHtml(branch.leafId)}</small></li>`).join('');
  let nextOffset = data.nextOffset;
  let loaded = data.branches.length;
  dialog.className = 'piBranchChooser';
  dialog.piNavigationOptions = options;
  dialog.setAttribute('aria-label', t('piChooseBranch'));
  dialog.innerHTML = `<header><h2>${escapeHtml(t('piChooseBranch'))}</h2><button type="button" class="smallBtn" data-pi-chooser-close>${escapeHtml(t('close'))}</button></header>
    <p>${escapeHtml(t('piChooseBranchNotice'))}</p>
    <ul>${branchItems(data.branches)}</ul>
    <button type="button" class="smallBtn" data-pi-branches-more${nextOffset == null ? ' hidden' : ''}>${escapeHtml(t('loadMoreCount', { loaded, total: data.branchCount }))}</button>`;
  const more = dialog.querySelector('[data-pi-branches-more]');
  piBranchChooser = dialog;
  document.body.append(dialog);
  dialog.addEventListener('cancel', () => cancelPiEntryNavigation());
  dialog.addEventListener('click', (event) => {
    if (event.target.closest('[data-pi-chooser-close]') || !current()) cancelPiEntryNavigation();
  });
  more.addEventListener('click', async () => {
    if (!current() || more.disabled || nextOffset == null) return;
    const offset = nextOffset;
    const owner = requestOwners.piBranchPages.start(JSON.stringify([scope, reference, offset]));
    more.disabled = true;
    more.textContent = t('loading');
    try {
      const page = await api(`/api/pi/entry?${piApiParams({ reference, branchOffset: String(offset) })}`, { signal: owner.controller.signal });
      if (!current() || !requestOwners.piBranchPages.isCurrent(owner)) return;
      if (page.indexRevision !== state.indexRevision || page.status !== 'choose_branch'
          || page.reference !== reference || page.branchCount !== data.branchCount) throw new Error(t('piEntryUnavailable'));
      dialog.querySelector('ul').insertAdjacentHTML('beforeend', branchItems(page.branches));
      loaded += page.branches.length;
      nextOffset = page.nextOffset;
      more.hidden = nextOffset == null;
    } catch (error) {
      if (current() && requestOwners.piBranchPages.isCurrent(owner) && !isIntentionalAbort(error)) showError(error);
    } finally {
      if (current() && requestOwners.piBranchPages.isCurrent(owner)) {
        more.disabled = false;
        more.textContent = t('loadMoreCount', { loaded, total: data.branchCount });
      }
      requestOwners.piBranchPages.finish(owner);
    }
  });
  dialog.showModal();
}

async function openPiEntryReference(reference, branchId = '', options = {}) {
  cancelPiEntryNavigation();
  if (state.sourceKind !== 'pi' || !state.projectSelected || state.selectingProject) throw new Error(t('piEntryScopeMismatch'));
  // Save before any cross-branch work, including opening a modal chooser.
  if (!options.replaceUrl) rememberPiBrowserPosition();
  const operation = piEntryNavigation.start();
  const scope = readingScopeKey();
  const intent = state.eventSelectionIntentId;
  const current = () => operation.current() && scope === readingScopeKey() && intent === state.eventSelectionIntentId;
  try {
    const data = await api(`/api/pi/entry?${piApiParams({ reference, ...(branchId ? { branchId } : {}) })}`, { signal: operation.signal });
    if (!current()) return false;
    if (data.indexRevision !== state.indexRevision) throw new Error(t('piEntryUnavailable'));
    if (data.status === 'choose_branch') { showPiBranchChooser(data, reference, scope, options); return false; }
    const target = data.target;
    if (data.status !== 'resolved' || !target?.sessionId || !target.eventId || !['main', 'protocol', 'raw'].includes(target.layer)) throw new Error(t('piEntryUnavailable'));
    if (state.selectedSessionId !== target.sessionId || state.searchScope !== 'session') {
      // Keep the current search and filters. The referenced event is explicitly
      // revealed by the existing event navigation path even when filtered out.
      await openSession(target.sessionId, { piNavigation: true, preserveReadingHistory: true });
      if (!current()) return false;
    }
    const navigated = await navigateToLayerEvent(target.layer, target.eventId, {
      mobileView: target.layer === 'main' && !trajectoryPresentationActive() ? 'events' : 'detail', scrollBehavior: 'auto',
    });
    if (!operation.current() || scope !== readingScopeKey() || !navigated) return false;
    const url = piEntryUrl(data.reference || reference);
    if (options.replaceUrl || url === location.href) window.history.replaceState(null, '', url);
    else window.history.pushState(null, '', url);
    rememberPiBrowserPosition();
    piHydratedUrl = location.href;
    if (data.projectionUnavailable) el.stateLine.textContent = t('piEntryRawFallback');
    return true;
  } catch (error) {
    if (!operation.current() || scope !== readingScopeKey() || isIntentionalAbort(error)) return false;
    throw error;
  }
}

async function hydratePiEntryUrl() {
  if (!state.projectSelected || state.selectingProject || piHydratedUrl === location.href) return;
  const params = new URL(location.href).searchParams;
  const reference = params.get('piEntry');
  if (!reference) return;
  const repo = params.get('repoRoot') || params.get('repo');
  if (state.sourceKind !== 'pi' || (params.has('source') && params.get('source') !== state.sourceKind)
      || (params.has('projectPathPolicyId') && params.get('projectPathPolicyId') !== state.projectPathPolicyId)
      || (params.has('projectPathKey') && params.get('projectPathKey') !== state.projectPath?.key)
      || (repo && !sameProjectRoot(interpretProjectPath(repo, { legacyNamespace: true }), state.projectPath || projectDescriptor(state)))) {
    el.stateLine.textContent = t('piEntryScopeMismatch');
    return;
  }
  piHydratedUrl = location.href;
  await openPiEntryReference(reference, '', { replaceUrl: true });
}

window.addEventListener('popstate', (event) => {
  cancelPiEntryNavigation();
  pageViewNavigation.cancel();
  piHydratedUrl = '';
  const pageOwner = currentPageHistoryOwner();
  pageViewTraversal.claim(location.href, pageOwner);
  if (pageOwner && state.historyReferenceReady) {
    restorePageView(pageOwner).catch(showError);
    return;
  }
  const saved = event.state?.sessionAnalyzerPiReading;
  piHistoryTraversal.claim(location.href, saved?.owner === piReadingHistoryOwner ? saved : null);
  if (saved?.owner === piReadingHistoryOwner) {
    window.history.scrollRestoration = 'manual';
    restorePiBrowserPosition(saved).catch(showError);
    return;
  }
  window.history.scrollRestoration = piNativeScrollRestoration;
  hydratePiEntryUrl().catch(showError);
});
document.addEventListener('click', (event) => {
  const summary = event.target.closest('[data-pi-summary-target]');
  if (summary) {
    if (summary.dataset.piScope !== readingScopeKey()) return;
    const target = JSON.parse(summary.dataset.piSummaryTarget);
    openReadingEvent({ ...target, id: target.eventId }, summary).catch(showError);
    return;
  }
  const branch = event.target.closest('[data-pi-session]');
  if (branch) { selectSession(branch.dataset.piSession, { mobileView: 'events' }).catch(showError); return; }
  const entry = event.target.closest('[data-pi-entry]');
  if (entry && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
    event.preventDefault();
    openPiEntryReference(entry.dataset.piEntry, entry.dataset.piBranch || '',
      entry.closest('dialog.piBranchChooser')?.piNavigationOptions || {}).catch(showError);
    return;
  }
  const copy = event.target.closest('[data-pi-copy-entry]');
  if (copy) {
    const url = piEntryUrl(copy.dataset.piCopyEntry);
    copyLink(copy, url, 'piEntryLinkCopied', 'piEntryUnavailable').catch(showError);
  }
});

async function copyLink(button, url, successKey, failureKey) {
  if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(url);
  else {
    const input = document.createElement('textarea');
    input.value = url;
    document.body.append(input);
    try {
      input.select();
      if (!document.execCommand('copy')) throw new Error(t(failureKey));
    } finally {
      input.remove();
      if (button.isConnected) button.focus({ preventScroll: true });
    }
  }
  if (button.isConnected) button.textContent = t(successKey);
}
for (const input of ['pointerdown', 'wheel', 'touchstart', 'keydown', 'change', 'input']) {
  document.addEventListener(input, () => piEntryNavigation.cancel(), { capture: true, passive: true });
}

function cancelHistoryNavigation() {
  evidenceNavigation.cancel();
  if (!state.historyEvidencePending) return;
  state.historyBusyAction = null;
  requestOwners.timeline.abort();
  state.timelineRequestId += 1;
  state.timelineLoading = false;
  state.historyEvidencePending = false;
  if (state.historyEvidence) state.historyEvidence.messageKey = 'historyCancelled';
  renderHistoryEvidence();
  updateLoadMoreButton();
}

function leaveHistoryEvidence() {
  const wasExcerpt = historyExcerptActive();
  cancelHistoryNavigation();
  if (state.historyEvidence) {
    state.historyEvidence.active = false;
    if (!state.historyEvidence.error) state.historyEvidence.messageKey = '';
    renderHistoryEvidence();
    if (wasExcerpt) renderTimeline();
  }
}

async function openHistoryEvidence(reference, options = {}) {
  if (!state.readView) return;
  cancelHistoryNavigation();
  // Retire the prior Inspector before its excerpt disappears. A pending detail
  // settlement must not close that stale view and cancel this new reference.
  resetDetailPane();
  const operation = evidenceNavigation.start();
  const originalRef = options.originalRef || reference;
  state.historyEvidence = { ref: reference, originalRef, active: true, messageKey: 'historyResolving' };
  state.historyEvidencePending = true;
  renderHistoryEvidence();
  try {
    const resolved = decodeStaticReference(reference)
      ? await readFragment(operation, reader => reader.resolveRef(reference, { signal: operation.signal }))
      : await api(`/api/history/resolve?ref=${encodeURIComponent(reference)}`, { signal: operation.signal });
    if (!operation.current()) return;
    const target = resolved.target;
    if (!target?.eventId || !target.sessionId || !['main', 'protocol', 'raw'].includes(target.layer)) {
      throw new Error(t('historyMissing'));
    }
    if (target.historyMayBeIncomplete) state.incompleteHistoryIds.add(target.sessionId);
    state.historyEvidence = { ...resolved, ref: resolved.evidenceRef, originalRef, active: true,
      mode: 'excerpts', events: new Map(), displayOverrides: { [target.eventId]: 'expanded', ...options.displayOverrides } };
    state.layerId = target.layer;
    state.searchQuery = '';
    state.searchFilters = { file: '', kind: '', status: '', codeModeRequest: '' };
    el.layerSelect.value = target.layer;
    syncSearchInputValue();
    await selectSession(target.sessionId, { historyEvidence: true, preserveReadingHistory: options.preserveReadingHistory,
      piNavigation: options.piNavigation });
    if (!operation.current()) return;
    // Older listeners can still show the exact target. Ordered context requires
    // explicit positions, never frontend decoding of an evidence reference.
    const items = resolved.context.events.every((item) => Number.isSafeInteger(item.timelineIndex))
      ? resolved.context.events : resolved.context.events.filter((item) => item.anchor);
    const entries = await Promise.all(items.map(async (item) => {
      const event = await api(`/api/sessions/${encodeURIComponent(target.sessionId)}/events/${encodeURIComponent(item.eventId)}?layer=${target.layer}&locale=${state.locale}`, { signal: operation.signal });
      if (event.id !== item.eventId || event.layer !== target.layer) throw new Error(t('historyMissing'));
      return [event.id, event];
    }));
    if (!operation.current()) return;
    state.historyEvidence.events = new Map(entries);
    state.historyEvidence.messageKey = '';
    const event = state.historyEvidence.events.get(target.eventId);
    if (!event) throw new Error(t('historyMissing'));
    setTemporaryEventReveal(null);
    clearTimelineUserPaginationIntent();
    renderTimeline();
    showInspector(event, { replace: true, passive: true, mobileView: 'events' });
    renderHistoryEvidence();
    // Preview height can fit without scrolling even when the hydrated body
    // cannot. Locate once at readable height, unless newer input supersedes it.
    await ensureEventDetail(event);
    if (!operation.current()) return;
    focusHistoryEvent(event.id);
    return operation;
  } catch (error) {
    if (!operation.current() || isIntentionalAbort(error)) return;
    state.historyEvidence.error = `${error.code || 'EVIDENCE_UNAVAILABLE'}: ${error.message}`;
    state.historyEvidence.sessionFallback = error.sessionFallback;
    state.historyEvidence.messageKey = 'historyFailed';
  } finally {
    if (operation.current()) {
      state.historyEvidencePending = false;
      renderHistoryEvidence();
    }
  }
}

async function continueHistoryReading() {
  const evidence = state.historyEvidence;
  if (!evidence?.target) return;
  if (!evidence.active || state.selectedSessionId !== evidence.target.sessionId || activeLayerId() !== evidence.target.layer
      || !evidence.events?.has(evidence.target.eventId)) {
    const reopened = await openHistoryEvidence(evidence.ref, { originalRef: evidence.originalRef });
    if (!reopened?.current()) return;
  }
  if (evidence.target.layer !== 'main') {
    await changeLayer('main', { restoreFocus: false });
    return;
  }
  const operation = evidenceNavigation.start();
  state.historyEvidencePending = true;
  const currentEvidence = state.historyEvidence;
  const target = currentEvidence.target;
  const groupIds = [...new Set([target.eventId, ...(currentEvidence.events?.keys() || [])])];
  const selectedId = state.selectedEventId || target.eventId;
  try {
    do {
      state.historyEvidence.messageKey = 'historyProgress';
      state.historyEvidence.messageParams = { count: state.offset, total: state.timelineTotal || '…' };
      renderHistoryEvidence();
      const previousOffset = state.offset;
      const loaded = await loadTimeline(state.offset > 0, {
        preserveEvidence: true, keepScroll: true, allowSearchTargetPreload: false,
        paginationIntent: paginationIntent('selected-event-navigation'),
      });
      if (!operation.current()) return;
      if (!loaded) throw new Error(t('historyRetry'));
      if (groupIds.every(hasCanonicalTimelineEvent)) break;
      if (state.offset <= previousOffset) throw new Error(t('historyMissing'));
    } while (state.offset < state.timelineTotal);
    if (!operation.current()) return;
    const event = canonicalTimelineEvent(selectedId);
    if (!event || !groupIds.every(hasCanonicalTimelineEvent) || state.historyEvidence !== currentEvidence) throw new Error(t('historyMissing'));
    const viewport = historyContextViewport();
    currentEvidence.mode = 'timeline';
    state.historyEvidence.error = '';
    state.historyEvidence.messageKey = '';
    renderTimeline();
    updateLoadMoreButton();
    resumeDeferredReads();
    // The same records now belong to the loaded prefix. Keep the reader's
    // existing Inspector (including Raw or a closed pane) and mobile surface.
    // Restoring the first visible excerpt is unsafe: newly inserted events
    // between it and the selected record can push that record off screen.
    restoreHistoryContextViewport({ ...viewport, anchorId: '' });
    focusHistoryEvent(event.id);
    return operation;
  } catch (error) {
    if (!operation.current() || isIntentionalAbort(error)) return;
    state.historyEvidence.error = `${error.code || 'READING_FAILED'}: ${error.message}`;
    state.historyEvidence.messageKey = 'historyRetry';
  } finally {
    if (operation.current()) {
      state.historyEvidencePending = false;
      renderHistoryEvidence();
    }
  }
}

async function returnToHistoryReference() {
  cancelHistoryNavigation();
  if (historyExcerptActive() && state.historyEvidence.events?.has(state.historyEvidence.target.eventId)) {
    const operation = evidenceNavigation.start();
    const target = state.historyEvidence.events.get(state.historyEvidence.target.eventId);
    state.historyEvidencePending = true;
    try {
      state.historyEvidence.messageKey = '';
      state.historyEvidence.error = '';
      state.historyEvidence.displayOverrides[target.id] = 'expanded';
      renderTimeline();
      showInspector(target, { replace: true, passive: true, mobileView: 'events' });
      renderHistoryEvidence();
      await ensureEventDetail(target);
      if (operation.current()) focusHistoryEvent(target.id);
    } finally {
      if (operation.current()) {
        state.historyEvidencePending = false;
        renderHistoryEvidence();
      }
    }
    return;
  }
  const original = state.historyEvidence.originalRef;
  if (referenceFromHash(location.hash) !== original) window.history.pushState(null, '', `#ref=${encodeURIComponent(original)}`);
  await openHistoryEvidence(original);
}

function pageViewFragment() {
  const params = new URLSearchParams(location.hash.slice(1));
  return ['event', 'search'].includes(params.get('view')) ? params : null;
}

function pageEventFragment(permalink, q = '') {
  const params = new URLSearchParams(permalink.slice(1));
  params.set('view', 'event');
  params.set('locale', state.locale);
  if (q) params.set('q', q);
  return `#${params}`;
}

function currentPageHistoryOwner() {
  const saved = window.history.state?.sessionAnalyzerPageView;
  if (saved?.owner === pageViewHistoryOwner) return saved;
  return pageViewFragment() ? { owner: pageViewHistoryOwner, id: 0 } : null;
}

function capturePageView() {
  return {
    url: location.href,
    locale: state.locale,
    scope: readingScopeKey(),
    mobileView: state.mobileView,
    selectedSessionId: state.selectedSessionId,
    search: currentSearchState(),
    projectSort: state.projectSearchSort,
    highlight: state.pageEventHighlight,
    reading: state.searchScope === 'session' && state.selectedSessionId
      ? captureReadingPosition(el.sessionHeader)
      : null,
  };
}

function commitPageView(previous, fragment) {
  if (!previous) return;
  if (previous.url !== location.href) throw pageApiError('NAVIGATION_CANCELLED', 'Navigation changed', 409);
  const id = ++pageViewPositionId;
  pageViewPositions.set(id, previous);
  if (pageViewPositions.size > 40) pageViewPositions.delete(pageViewPositions.keys().next().value);
  window.history.replaceState({
    ...window.history.state,
    sessionAnalyzerPageView: { owner: pageViewHistoryOwner, id },
  }, '', previous.url);
  window.history.pushState(null, '', fragment);
}

function applyPageSearchFields({ q = '', layer = 'main', kind = '', status = '', file = '', codeModeRequest = '' }) {
  state.pageEventHighlight = null;
  state.searchQuery = q;
  state.searchFilters = { file, kind, status, codeModeRequest };
  state.layerId = layer;
  el.layerSelect.value = layer;
  syncSearchInputValue();
  syncSearchAssistControls();
  updateProfileApplicabilityUi();
}

function applyPageEventHighlight() {
  const marked = state.pageEventHighlight;
  if (!marked || currentSearchState().q || marked.sessionId !== state.selectedSessionId
      || marked.layer !== activeLayerId() || marked.eventId !== state.selectedEventId) return false;
  const terms = searchHighlighter.searchTerms(marked.q);
  const event = el.timeline.querySelector(`[data-event-id="${CSS.escape(marked.eventId)}"]`);
  const inspector = state.detailView.type === 'inspector' && state.detailView.eventId === marked.eventId
    ? el.detail.querySelector('.inspector')
    : null;
  const owners = [event, inspector].filter(Boolean);
  let shown = false;
  for (const owner of owners) {
    searchHighlighter.applyVisible(owner, terms);
    shown = searchHighlighter.hasVisibleMark(owner) || shown;
  }
  return shown;
}

function assertPageViewCurrent(operation, expectedSessionId) {
  if (!operation.current() || (expectedSessionId && state.selectedSessionId !== expectedSessionId)) {
    throw pageApiError('NAVIGATION_CANCELLED', 'Navigation changed', 409);
  }
}

async function presentPageEvent(target, { restore = false, operation }) {
  if (!state.projectSelected || isAnalyzerInteractionDisabled()) {
    throw pageApiError('INDEX_UNAVAILABLE', 'A selected, indexed project is required', 409);
  }
  const previous = restore ? null : capturePageView();
  applyPageSearchFields({ layer: target.layer });
  state.mainPresentationId = 'timeline';
  syncMainPresentationUi();
  await openSession(target.sessionId, { mobileView: 'events' });
  assertPageViewCurrent(operation, target.sessionId);
  const contextEnd = Math.min(target.total - 1, target.index + 2);
  if (state.offset <= contextEnd && !await loadTimelineThroughIndex(contextEnd)) {
    throw pageApiError('NAVIGATION_CANCELLED', 'The Timeline could not be opened', 409);
  }
  assertPageViewCurrent(operation, target.sessionId);
  const nearbyIds = state.currentEvents.slice(Math.max(0, target.index - 1), target.index + 2)
    .map(({ id }) => id).filter((id) => id !== target.eventId);
  if (!await navigateToLayerEvent(target.layer, target.eventId, { scroll: false, mobileView: 'events',
    nearbyIds, expandInline: window.matchMedia('(max-width: 1100px)').matches })) {
    throw pageApiError('NAVIGATION_CANCELLED', 'The event could not be opened', 409);
  }
  assertPageViewCurrent(operation, target.sessionId);
  const selected = currentTimelineEvent(target.eventId);
  if (!selected) throw pageApiError('NAVIGATION_CANCELLED', 'The event could not be opened', 409);
  await ensureEventDetail(selected);
  assertPageViewCurrent(operation, target.sessionId);
  const header = el.timeline.querySelector(`[data-event-id="${CSS.escape(target.eventId)}"] .eventHeader`);
  beginProgrammaticSearchScroll();
  header?.scrollIntoView({ block: 'center', behavior: 'instant' });
  let highlight = 'none';
  if (target.q) {
    highlight = 'no-hit';
    if (target.event.hasSearchHit) {
      state.pageEventHighlight = {
        sessionId: target.sessionId, layer: target.layer, eventId: target.eventId, q: target.q,
      };
      highlight = applyPageEventHighlight() ? 'shown' : 'not-rendered';
    }
  }
  const permalink = pageEventFragment(target.permalink, target.q);
  commitPageView(previous, permalink);
  return { sessionId: target.sessionId, eventId: target.eventId, layer: target.layer, permalink, highlight };
}

async function presentPageSearch(query, { restore = false, operation }) {
  if (!state.projectSelected || isAnalyzerInteractionDisabled()) {
    throw pageApiError('INDEX_UNAVAILABLE', 'A selected, indexed project is required', 409);
  }
  if (query.sessionId && !state.sessions.some(({ id }) => id === query.sessionId)) {
    throw pageApiError('UNKNOWN_SESSION', 'Unknown session', 404);
  }
  const previous = restore ? null : capturePageView();
  applyPageSearchFields(query);
  state.projectSearchSort = 'latest-match-desc';
  if (query.sessionId) await openSession(query.sessionId, { mobileView: 'events' });
  else await setSearchScope('project', { force: true, mobileView: false });
  assertPageViewCurrent(operation, query.sessionId);
  if (!query.sessionId && state.projectSearchDataContext !== projectSearchDataContextKey()) {
    throw pageApiError('NAVIGATION_CANCELLED', 'The project search could not be opened', 409);
  }
  if (!query.sessionId) setMobileView('sessions');
  const { sessionId, ...conditions } = query;
  const fragment = new URLSearchParams({ view: 'search', locale: state.locale, ...conditions });
  if (sessionId) fragment.set('session', sessionId);
  const permalink = `#${fragment}`;
  commitPageView(previous, permalink);
  return {
    conditions: query,
    total: sessionId ? state.timelineSearchEventCount : state.projectSearchEventTotal,
    permalink,
  };
}

const pageReaderOptions = {
  displayedView: () => state.readView,
  initialView: () => state.indexRevision ? null : initialView,
  staticPage,
  api: (path, options) => api(path, { ...options, preserveLocale: true }),
  presentEvent: presentPageEvent,
  presentSearch: presentPageSearch,
};
globalThis.sessionAnalyzer = createPageApi({
  ...pageReaderOptions,
  // Only public navigation waits for the initial UI. Restoring a fragment
  // is itself part of initialization and uses its own operation below.
  beginNavigation: () => ({ ...pageViewNavigation.start(), ready: initialPageLoad }),
});

// A fragment is an interactive read. The public page API reports retirement
// to its caller, while this navigation owns recovery for its original view.
async function readFragment(operation, read) {
  const origin = state.readView;
  let replacement;
  const reader = createPageApi({
    ...pageReaderOptions,
    beginNavigation: () => operation,
    observeState: current => { replacement = sameView(origin, current) ? undefined : current; },
  });
  try {
    return await read(reader);
  } catch (error) {
    if (!operation.current() || origin !== state.readView) return;
    if (error.code === 'SNAPSHOT_ID_REQUIRED') return requireExplicitReload(t('snapshotUpgradeRequired'));
    if (staticTransport || !isRetiredIndexRevisionError(error)) throw error;
    await recoverIndexRevision(replacement);
  }
}

async function restorePageView(owner) {
  const origin = state.readView;
  if (!origin) return;
  const restoringUrl = location.href;
  const snapshot = owner?.id ? pageViewPositions.get(owner.id) : null;
  const fragment = pageViewFragment();
  const locale = snapshot?.locale || fragment?.get('locale');
  if (locale && locale !== state.locale) await changeLocale(locale);
  if (restoringUrl !== location.href || origin !== state.readView) return;
  if (snapshot?.scope === readingScopeKey()) {
    const operation = pageViewNavigation.start();
    const current = () => operation.current() && snapshot.url === location.href;
    state.projectSearchSort = snapshot.projectSort;
    if (snapshot.reading) {
      await restoreReadingPosition(snapshot.reading, { current }, { consumeHistory: false, historyCurrent: current, pageNavigation: true });
      if (current()) {
        state.pageEventHighlight = snapshot.highlight;
        applyPageEventHighlight();
      }
    } else {
      applyPageSearchFields(snapshot.search);
      state.selectedSessionId = snapshot.selectedSessionId;
      await setSearchScope('project', { force: true, mobileView: false });
      if (current()) setMobileView(snapshot.mobileView, { scroll: false });
    }
    return;
  }
  if (fragment?.get('view') === 'event') {
    await readFragment(pageViewNavigation.start(), reader => reader.openEvent({
      permalink: location.hash, q: fragment.get('q') || undefined,
    }, { restore: true }));
  } else if (fragment?.get('view') === 'search') {
    const query = Object.fromEntries(['q', 'layer', 'kind', 'status', 'file']
      .filter((name) => fragment.has(name)).map((name) => [name, fragment.get(name)]));
    if (fragment.has('session')) query.sessionId = fragment.get('session');
    await readFragment(pageViewNavigation.start(), reader => reader.showSearch(query, { restore: true }));
  }
}

let historyReferenceExcursion = null;
window.addEventListener('hashchange', (event) => {
  // A newer navigation may have overtaken this queued fragment notification.
  if (event.newURL !== location.href) return;
  // Owned popstate already restores (or explicitly rejects) this exact entry.
  // Its companion must neither clear the owner nor start a second resolver.
  if (piHistoryTraversal.consume(event.newURL, window.history.state?.sessionAnalyzerPiReading)) {
    historyReferenceExcursion = null;
    return;
  }
  if (pageViewTraversal.consume(event.newURL, currentPageHistoryOwner())) return;
  if (!state.historyReferenceReady) return;
  pageViewNavigation.cancel();
  if (pageViewFragment()) {
    restorePageView().catch(showError);
    return;
  }
  const reference = referenceFromHash(location.hash);
  const originalRef = historyReferenceExcursion?.ref === reference ? historyReferenceExcursion.originalRef : '';
  historyReferenceExcursion = null;
  if (reference) {
    const url = new URL(location.href);
    url.searchParams.delete('piEntry');
    window.history.replaceState(null, '', url.href);
    openHistoryEvidence(reference, { originalRef }).catch(showError);
  }
  else leaveHistoryEvidence();
});
document.addEventListener('click', (event) => {
  const reference = event.target.closest('[data-history-ref]')?.dataset.historyRef;
  if (reference) {
    const originalRef = state.historyEvidence.originalRef;
    if (referenceFromHash(location.hash) === reference) openHistoryEvidence(reference, { originalRef }).catch(showError);
    else {
      historyReferenceExcursion = { ref: reference, originalRef };
      location.hash = `ref=${encodeURIComponent(reference)}`;
    }
    return;
  }
  const button = event.target.closest('[data-history-action]');
  if (button?.disabled || button?.getAttribute('aria-disabled') === 'true') { event.preventDefault(); return; }
  const action = button?.dataset.historyAction;
  if (action === 'return') {
    runHistoryAction('return', returnToHistoryReference).catch(showError);
  }
  if (action === 'continue') runHistoryAction('continue', continueHistoryReading).catch(showError);
  if (action === 'cancel') cancelHistoryNavigation();
  if (action === 'session') {
    const target = state.historyEvidence.sessionFallback;
    if (!target) return;
    leaveHistoryEvidence();
    state.layerId = target.layer;
    el.layerSelect.value = target.layer;
    state.historyEvidence.messageKey = 'historySessionFallback';
    renderHistoryEvidence();
    selectSession(target.sessionId).catch(showError);
  }
});
for (const input of ['pointerdown', 'wheel', 'touchstart', 'touchmove', 'keydown', 'change']) {
  document.addEventListener(input, (event) => {
    pageViewNavigation.cancel();
    const busyButton = event.target.closest?.('[data-history-action][aria-busy="true"]');
    if (busyButton && (input === 'pointerdown' || input === 'touchstart'
        || (input === 'keydown' && ['Enter', ' '].includes(event.key)))) return;
    if (state.historyEvidencePending) cancelHistoryNavigation();
  }, { capture: true, passive: true });
}

async function init() {
  const requestedLocale = pageViewFragment()?.get('locale');
  if (requestedLocale) state.locale = i18n.resolveLocale(requestedLocale);
  if (staticPage) await initializeDataTransport();
  setMobileView(state.mobileView, { scroll: false });
  try {
    const appState = await api('/api/state');
    applySourceConfig(appState);
    if (await restoreStoredProjectPathRules(appState)) return init();
    if (appState.job) {
      const job = appState.job;
      const currentState = appState.currentState;
      if (job.status === 'failed' && !currentState?.projectSelected) {
        await showFailedProjectJob(job);
        return;
      }
      if (currentState?.projectSelected && projectPolicyMatches(currentState) && samePayloadProject(currentState, job)) {
        state.projectRefreshRequestId += 1;
        state.projectRefreshing = true;
        if (!applyAppState(currentState)) return;
        const owner = job.id ? beginRefreshObservation(job.id) : null;
        state.projectRefreshing = Boolean(owner);
        setProjectMode(false);
        renderProjectRefreshJob(job);
        await loadSessions();
        await hydratePiEntryUrl();
        scheduleProjectRefreshPoll(owner);
        return;
      }
      setProjectMode(true);
      state.projectLoadingRoot = job.repoRoot || '';
      state.projectJobId = job.id || '';
      updateProjectChrome({ displayRoot: state.repoRoot, returnRoot: state.repoRoot });
      resetProjectViewState();
      renderProjectJob(job);
      renderProjects();
      if (state.projectJobId) await pollProjectJob(state.projectJobId, { restore: true });
      return;
    }
    if (!applyAppState(appState)) return;
    setProjectMode(false);
  } catch (error) {
    if (error.status !== 409) throw error;
    applySourceConfig(error.details);
    if (await restoreStoredProjectPathRules(error.details)) return init();
    await showProjectChooser({ autoRestore: true });
    if (state.projectSelected) return;
    return;
  }
  const reference = new URL(location.href).searchParams.has('piEntry') ? '' : referenceFromHash(location.hash);
  await loadSessions({ skipSelection: Boolean(reference || pageViewFragment()) });
  await hydratePiEntryUrl();
  state.historyReferenceReady = true;
  if (pageViewFragment()) {
    await restorePageView();
    return;
  }
  const latestReference = referenceFromHash(location.hash);
  if (latestReference && !new URL(location.href).searchParams.has('piEntry')) await openHistoryEvidence(latestReference);
}

async function loadSessions(options = {}) {
  const requestReadingScope = readingScopeKey();
  updateProfileApplicabilityUi();
  state.searchStructureKey = structuredSearchKey();
  const requestId = state.sessionsRequestId + 1;
  const requestContext = sessionsDataContextKey();
  state.sessionsRequestId = requestId;
  const owner = requestOwners.sessions.start(requestContext);
  let data;
  let unavailable;
  try {
    data = await api(`/api/sessions${currentQuery(
      { sort: el.sortSelect.value },
      { includeExpression: false, includeLayer: false },
    )}`, { signal: owner.controller.signal });
    unavailable = await unavailableSelection(data.sessions);
  } catch (error) {
    if (isIntentionalAbort(error)) return false;
    if (await recoverRetiredIndexRevision(error)) return false;
    throw error;
  } finally {
    requestOwners.sessions.finish(owner);
  }
  if (requestId !== state.sessionsRequestId || requestContext !== sessionsDataContextKey()) return false;
  if (!(await acceptRevisionBearingQueryResponse(data))) return false;
  state.sessionsDataContext = requestContext;
  state.sessions = data.sessions;
  state.sessionTotal = data.total;
  if (options.skipSelection) { renderSessions(); return true; }
  const previousSessionId = state.selectedSessionId;
  if (previousSessionId) state.unavailableSession = null;
  // Do not open another Session in place of one whose source is only blocked.
  // A confirmed removal keeps the usual fallback.
  if (unavailable && unavailable.id === previousSessionId) {
    state.unavailableSession = { ...unavailable, title: options.sessionTitle || '' };
    state.selectedSessionId = '';
    state.searchScope = 'project';
    if (state.mobileView === 'detail') setMobileView('events');
  }
  const sameReadingScope = requestReadingScope === readingScopeKey()
    && state.readingHistory.every((position) => position.scope === requestReadingScope);
  let delegatedSessionId = '';
  let suggestionResult = null;
  if (!data.sessions.length) {
    state.readingHistory = [];
    state.readingNavigationId += 1;
    state.selectedSessionId = '';
    state.searchScope = 'project';
    state.timelineRequestId += 1;
    resetCommittedTimelineEventState();
    state.timelineTotal = 0;
    state.timelineSearchMatchCount = 0;
    state.timelineSearchEventCount = 0;
    state.searchStructureKey = structuredSearchKey();
    resetDetailPane();
    syncSearchScopeUi();
    renderProjectSearchView();
  } else {
    if (heldSession()) {
      // Wait for the user to choose a Session.
    } else if (!state.selectedSessionId || !data.sessions.some((session) => session.id === state.selectedSessionId)) {
      state.selectedSessionId = firstVisibleSession(data.sessions)?.id || '';
    } else {
      expandSessionAncestors(state.selectedSessionId);
    }
    if (state.searchScope === 'project') {
      state.searchStructureKey = structuredSearchKey();
      syncSearchScopeUi();
      if (!(await loadProjectResults())) return false;
    } else {
      delegatedSessionId = state.selectedSessionId;
      suggestionResult = await selectSession(delegatedSessionId, {
        preserveReadingHistory: sameReadingScope && delegatedSessionId === previousSessionId,
      });
      recordAutomaticSelectionSettled();
      if (suggestionResult === false) return false;
    }
  }
  renderSearchAssistChips();
  if (suggestionResult) {
    if (!sessionsSuggestionHandoffCurrent({
      requestId,
      requestContext,
      delegatedSessionId,
      suggestionResult,
    })) return false;
    if (suggestionResult.suggestionCommitted) return true;
  }
  if (!(await refreshFileSuggestions())) return false;
  return true;
}

function beginProjectSearchPendingTransition() {
  if (state.searchScope !== 'project') return false;
  const requestContext = projectSearchDataContextKey();
  const active = hasActiveSearchExpression();
  if (state.projectSearchPendingContext === requestContext
      && state.projectSearchLoading === active
      && state.projectResults.length === 0
      && state.projectSearchTotal === 0
      && state.projectSearchEventTotal === 0) return false;
  requestOwners.projectResults.abort();
  state.projectSearchRequestId += 1;
  state.projectSearchPendingContext = requestContext;
  state.projectSearchDataContext = '';
  state.projectSearchLoading = active;
  state.projectSearchProgress = null;
  state.projectResults = [];
  state.projectSearchTotal = 0;
  state.projectSearchEventTotal = 0;
  renderProjectSearchView();
  return true;
}

async function loadProjectResults() {
  state.projectSearchRequestId += 1;
  const requestId = state.projectSearchRequestId;
  const requestContext = projectSearchDataContextKey();
  const owner = requestOwners.projectResults.start(requestContext);
  const { signal } = owner.controller;
  const isCurrentSearch = () => requestId === state.projectSearchRequestId && requestContext === projectSearchDataContextKey();
  const ownsSearch = () => !signal.aborted && requestOwners.projectResults.isCurrent(owner) && isCurrentSearch();
  state.projectSearchProgress = null;
  if (state.searchScope !== 'project' || !hasActiveSearchExpression()) {
    state.projectSearchLoading = false;
    state.projectSearchPendingContext = '';
    state.projectSearchDataContext = requestContext;
    state.projectResults = [];
    state.projectSearchTotal = 0;
    state.projectSearchEventTotal = 0;
    renderProjectSearchView();
    requestOwners.projectResults.finish(owner);
    return true;
  }
  state.projectSearchLoading = true;
  state.projectSearchPendingContext = requestContext;
  state.projectSearchDataContext = '';
  state.projectResults = [];
  state.projectSearchTotal = 0;
  state.projectSearchEventTotal = 0;
  renderProjectSearchView();
  try {
    const data = await api(`/api/sessions${currentQuery({ sort: state.projectSearchSort })}`, {
      signal,
      onProjectSearchProgress(progress) {
        if (!ownsSearch()) return;
        state.projectSearchProgress = progress;
        const message = projectSearchLoadingLabel();
        for (const root of [el.timeline, el.searchMetricsPanel]) {
          const label = root?.querySelector('[data-project-search-progress]');
          if (label) label.textContent = message;
        }
        const compact = el.searchField?.querySelector('[data-search-match-count]');
        if (compact) compact.textContent = compactSearchMetricsLabel();
      },
    });
    if (!ownsSearch()) return false;
    const accepted = await acceptRevisionBearingQueryResponse(data);
    if (!accepted || !ownsSearch()) return false;
    state.projectSearchDataContext = requestContext;
    state.projectSearchPendingContext = '';
    state.projectResults = data.sessions || [];
    state.projectResultsRevision = isTransportRevision(data.indexRevision) ? data.indexRevision : 0;
    state.projectSearchTotal = data.total || 0;
    state.projectSearchEventTotal = data.matchingEventTotal || 0;
    return true;
  } catch (error) {
    if (isIntentionalAbort(error)) return false;
    if (await recoverRetiredIndexRevision(error)) return false;
    throw error;
  } finally {
    const currentOwner = requestOwners.projectResults.finish(owner);
    if (currentOwner && isCurrentSearch()) {
      state.projectSearchLoading = false;
      state.projectSearchProgress = null;
      state.projectSearchPendingContext = '';
      renderProjectSearchView();
    }
  }
}

function stopObservingRefresh() {
  state.projectRefreshRequestId += 1;
  endRefreshObservation();
}

function requireExplicitReload(message = t('snapshotScopeChanged')) {
  stopObservingRefresh();
  resetProjectViewState();
  setAnalyzerDisabled(true);
  setProjectHeader(state.repoRoot, message, 'error');
  if (state.selectingProject && el.projectStatus) el.projectStatus.textContent = message;
}

// Several images and data requests can detect one retirement together.
const viewStateChecks = new WeakMap();
function checkViewState(origin) {
  if (!viewStateChecks.has(origin)) {
    const request = api('/api/state').finally(() => viewStateChecks.delete(origin));
    viewStateChecks.set(origin, request);
  }
  return viewStateChecks.get(origin);
}

async function recoverIndexRevision(knownState) {
  const origin = state.readView;
  if (!origin) return false;
  // Reset synchronously to coalesce a burst from this view. A replacement
  // can itself retire even while one of its other reads is still pending.
  const previous = state.revisionRecovery;
  const attempt = previous?.generation === state.viewGeneration ? previous.attempt + 1 : 1;
  if (attempt > 3) {
    requireExplicitReload();
    return false;
  }
  const context = captureReplacementContext();
  stopObservingRefresh();
  resetProjectViewState();
  setAnalyzerDisabled(true);
  const recovery = { attempt, generation: state.viewGeneration };
  state.revisionRecovery = recovery;
  try {
    // A failed state check leaves no verified view to resume.
    const payload = knownState || await checkViewState(origin).catch(() => null);
    if (state.viewGeneration !== recovery.generation || state.selectingProject) return false;
    const current = payload?.currentState || payload;
    if (!current?.projectSelected || viewScope(current) !== origin.scope || state.historyViewer) {
      requireExplicitReload();
      return false;
    }
    return await resumeProjectView(current, context);
  } catch (error) {
    if (state.viewGeneration !== recovery.generation) return false;
    if (error.code !== 'SNAPSHOT_ID_REQUIRED') throw error;
    requireExplicitReload(t('snapshotUpgradeRequired'));
    return false;
  } finally {
    if (state.revisionRecovery === recovery) state.revisionRecovery = null;
  }
}

async function refreshActiveSearch(options = {}) {
  state.projectSearchRequestId += 1;
  if (state.searchScope === 'project') {
    await loadProjectResults();
    return;
  }
  if (!state.selectedSessionId) return;
  if (options.structural) {
    await loadTimeline(false, {
      keepScroll: true,
      viewportPolicy: options.transitionKind === 'structured-filter' ? 'structured-filter' : 'focus-restore',
    });
  } else {
    await refreshTimelineFindState();
  }
}

function focusFirstProjectResult(preferredSessionId = '') {
  const preferred = preferredSessionId
    ? el.sessionList.querySelector(`[data-project-result-session-id="${CSS.escape(preferredSessionId)}"]`)
    : null;
  const target = preferred || el.sessionList.querySelector('[data-project-result-session-id]');
  target?.focus();
  return Boolean(target);
}

function restoreProjectResultFocus(preferredSessionId = '') {
  const focused = focusFirstProjectResult(preferredSessionId);
  requestAnimationFrame(() => focusFirstProjectResult(preferredSessionId));
  return focused;
}

async function setSearchScope(scope, options = {}) {
  if (!['session', 'project'].includes(scope)) return false;
  if (scope === 'session' && !state.selectedSessionId) return false;
  if (scope === state.searchScope && !options.force) {
    syncSearchScopeUi();
    return true;
  }
  leaveHistoryEvidence();
  state.readingNavigationId += 1;
  state.readingHistory = [];
  clearContextReveal({ render: false });
  state.searchScope = scope;
  syncMainPresentationUi();
  state.searchStructureKey = structuredSearchKey();
  beginSearchTargetContextTransition();
  syncSearchScopeUi();
  syncSearchAssistControls();
  renderSearchAssistChips();
  syncTopbarReadingControls();
  updateSearchMatchControls();
  if (scope === 'project') {
    requestOwners.timeline.abort();
    requestOwners.analysis.abort();
    beginTimelineReplacement(timelineDataContextKey());
    state.timelineRequestId += 1;
    state.analysisRequestId += 1;
    state.timelineLoading = false;
    resetSessionDetailCache();
    resetDetailPane();
    beginProjectSearchPendingTransition();
    await Promise.all([loadProjectResults(), refreshFileSuggestions()]);
    if (state.searchScope !== 'project') return false;
    if (options.mobileView !== false) setMobileView('sessions');
    if (options.focusResults) restoreProjectResultFocus(options.preferredSessionId || '');
    return true;
  }
  state.projectSearchRequestId += 1;
  state.projectSearchLoading = false;
  state.projectSearchProgress = null;
  state.projectSearchPendingContext = '';
  state.projectReturnContext = null;
  await selectSession(state.selectedSessionId, { mobileView: options.mobileView === false ? '' : 'events' });
  return true;
}

async function backToProjectResults() {
  clearStaticEventLink();
  const preferredSessionId = state.projectReturnContext?.sessionId || '';
  await setSearchScope('project', {
    force: true,
    focusResults: true,
    preferredSessionId,
    mobileView: true,
  });
  restoreProjectResultFocus(preferredSessionId);
}

async function drillDownProjectResult(sessionId) {
  if (state.searchScope !== 'project') return false;
  if (state.projectResultsRevision !== state.indexRevision) {
    await recoverIndexRevision();
    return false;
  }
  const result = state.projectResults.find((item) => item.id === sessionId);
  const latest = result?.searchMatch?.latestEvent;
  if (!result || !latest) return false;
  if (result.historyMayBeIncomplete) state.incompleteHistoryIds.add(sessionId);
  leaveHistoryEvidence();
  const readingNavigationId = ++state.readingNavigationId;
  state.readingHistory = [];
  const returnContext = {
    pending: true,
    sessionId,
    eventId: latest.id,
    timelineIndex: latest.timelineIndex,
    contextKey: projectSearchDataContextKey(),
  };
  state.projectReturnContext = returnContext;
  clearContextReveal({ render: false });
  clearNavigationEventReveal();
  expandSessionAncestors(sessionId);
  if (state.selectedSessionId !== sessionId) resetSessionDetailCache();
  state.searchScope = 'session';
  state.projectSearchPendingContext = '';
  state.projectSearchRequestId += 1;
  state.selectedSessionId = sessionId;
  state.searchStructureKey = structuredSearchKey();
  syncSearchScopeUi();
  beginSearchTargetContextTransition();
  state.timelineLoading = false;
  state.timelineRequestId += 1;
  resetCommittedTimelineEventState();
  state.sessionEventKinds = { main: [], protocol: [], raw: [] };
  state.sessionCodeModeRequests = [];
  state.searchTargetPreload = { key: '', pages: 0, pending: false, exhausted: false };
  resetSearchTransientExpansions();
  invalidateNavigationCache();
  resetDetailPane();
  renderSessions();
  const session = state.sessions.find((item) => item.id === sessionId) || result;
  el.sessionHeader.innerHTML = `<h2>${escapeHtml(session.title)}</h2>
    <div class="sessionMeta" aria-label="${escapeHtml(t('sessionMetadata'))}">
      <span class="sessionMetaChip">${escapeHtml(sourceKindLabel(session.sourceKind))}</span>
      <span class="sessionMetaChip">${escapeHtml(fmtDate(session.startedAt))} - ${escapeHtml(fmtDate(session.updatedAt))}</span>
      <span class="sessionSource" title="${escapeHtml(session.sourceFile)}">${escapeHtml(session.sourceFile)}</span>
    </div>
    ${renderHeaderProjectReturnAction()}${renderSessionReadingRelations(session)}`;
  loadPiOverview(sessionId).catch(showError);
  return loadProjectResultMatch(returnContext, readingNavigationId, session);
}

// A card retry needs the same Timeline prefix and selection as the first read.
async function loadProjectResultMatch(returnContext, readingNavigationId, session) {
  const { sessionId, eventId, timelineIndex } = returnContext;
  const scrollIntent = state.timelineScrollIntentId;
  const selectionIntent = state.eventSelectionIntentId;
  clearSessionReadError();
  renderSessionHistoryNotice(session);
  const retry = () => loadProjectResultMatch(returnContext, readingNavigationId, session);
  state.deferredAnalysis = false;
  const timeline = loadTimelineThroughIndex(timelineIndex, () => (isCurrent() ? retry() : loadTimelineThroughIndex(timelineIndex)));
  const timelineIsCurrent = captureTimelineReplacementGuard();
  const isCurrent = () => state.projectReturnContext === returnContext
    && state.readingNavigationId === readingNavigationId
    && state.eventSelectionIntentId === selectionIntent
    && timelineIsCurrent();
  // A temporary panel failure does not invalidate a verified match. Changed
  // evidence still follows the Session's reindex path.
  const panelFailure = (part) => (error) => {
    if (isIndexedSourceStaleError(error)) throw error;
    if (!isCurrent()) return;
    showPanelFailure(part, error);
  };
  const loaded = await Promise.all([
    loadAnalysis(sessionId, timelineIsCurrent).catch(panelFailure('analysis')),
    timeline,
    refreshFileSuggestions().catch(panelFailure('fileSuggestions')),
  ]).catch(error => handleSessionLoadError(error, readingNavigationId, 'events', { retry, isCurrent }));
  // A local retry can discover stale evidence and abort a pending sibling.
  // Keep the retry guard independent so a blocked card can still be reopened.
  const canSelect = () => isCurrent() && !state.sessionReadError?.loadFailed;
  if (!loaded?.[1] || !canSelect()) return false;
  const event = canonicalTimelineEvent(eventId);
  if (!event) return false;
  returnContext.pending = false;
  // Mobile hides the Timeline while choosing a result. Reveal it before
  // measuring or scrolling so the view switch cannot undo the arrival.
  if (scrollIntent === state.timelineScrollIntentId) setMobileView('events');
  state.selectedEventId = event.id;
  updateSelectedTimelineEvent();
  // The selected event owns the static link even if the reader stops the jump.
  syncStaticEventLink(event);
  const projectArrival = () => canSelect() && scrollIntent === state.timelineScrollIntentId;
  if (state.searchQuery) {
    const searchKey = searchTargetPreloadKey();
    const target = await materializeSearchEvent(event, 1, { searchKey, projectArrival });
    if (!searchOperationIsCurrent(searchKey) || !canSelect()) return false;
    if (target && await activateSearchTarget(target, { scroll: true, syncDetail: false, projectArrival })
        && projectArrival()) {
      returnContext.landing = { targetId: target.id, scrollIntent, selectionIntent, readingNavigationId };
    }
  }
  if (!projectArrival()) return false;
  // The prefix and any transient expansion are already mounted. Replacing
  // those cards here detaches the just-activated match and its controls.
  if (trajectoryPresentationActive() || state.searchSurfaceContexts.timeline !== timelineSearchSurfaceContextKey()) {
    renderTimeline();
  }
  updateSelectedTimelineEvent();
  // A compact Trajectory label can omit the matching output. Reveal the
  // selected row when no inline target was available for the first jump.
  if (!returnContext.landing) {
    if (trajectoryPresentationActive()) {
      beginProgrammaticSearchScroll();
      trajectoryPresentationApi.revealTrajectoryEvent(el.timeline, event.id, { scroll: true, behavior: 'instant' });
    } else {
      scrollToTimelineEvent(event.id, { behavior: 'instant' });
    }
  }
  renderResultSummary();
  return true;
}

function renderProjectResultSnippet(text) {
  return searchHighlighter.highlightedParts(text, highlightTerms()).map((part) => (
    part.match
      ? `<mark class="projectSearchHighlight">${escapeHtml(part.text)}</mark>`
      : escapeHtml(part.text)
  )).join('');
}

function noteIncompleteHistory(sessionId) {
  if (state.incompleteHistoryIds.has(sessionId)) return;
  const session = state.sessions.find(item => item.id === sessionId);
  const alreadyVisible = sessionHistoryMayBeIncomplete(session);
  state.incompleteHistoryIds.add(sessionId);
  if (!session || alreadyVisible) return;
  renderSessions();
  if (state.selectedSessionId === sessionId && state.searchScope === 'session') renderSessionHistoryNotice(session);
}

function sessionHistoryMayBeIncomplete(session) {
  return session?.sourceKind === 'deepseek-harness'
    && (session.historyMayBeIncomplete === true
      || state.incompleteHistoryIds.has(session.id)
      || (state.refreshHistoryMayBeIncomplete && /\.jsonl(?:\.zstd)?$/.test(session.sourceFile)));
}

function renderSessionHistoryBadge(session) {
  return sessionHistoryMayBeIncomplete(session)
    ? `<span class="projectBadge warning">${escapeHtml(t('deepseekHistoryBadge'))}</span>`
    : '';
}

function clearSessionReadNotice() {
  if (!state.sessionReadError) return;
  state.sessionReadError = null;
  el.loadMoreBtn.hidden = false;
  el.sessionHeader.querySelector('[data-session-read-error]')?.remove();
}

function clearSessionReadError() {
  clearSessionReadNotice();
  if (Object.keys(state.readErrors).length) setProjectHeader(state.repoRoot, state.projectSummary);
}

// A successful read ends only its own error. An older one can still need a retry.
function endReadError(owner) {
  if (!state.readErrors[owner]) return;
  delete state.readErrors[owner];
  const remaining = Object.values(state.readErrors).at(-1);
  if (remaining) showError(remaining);
  else setProjectHeader(state.repoRoot, state.projectSummary);
}

function endTimelineReadError() {
  if (!state.sessionReadError) return;
  clearSessionReadNotice();
  endReadError('timeline');
}

function showSessionReadError(error, { loadFailed = false } = {}) {
  error.readOwner = 'timeline';
  state.readErrors.timeline = error;
  state.sessionReadError = { error, loadFailed };
  el.sessionHeader.querySelector('[data-session-read-error]')?.remove();
  el.sessionHeader.insertAdjacentHTML('beforeend',
    `<div data-session-read-error>${renderReadFailure(error, 'data-session-action', 'retry-timeline')}</div>`);
}

function handleSessionLoadError(error, readingNavigationId, mobileView, { retry, isCurrent } = {}) {
  if (state.searchScope !== 'session' || state.readingNavigationId !== readingNavigationId
      || (isCurrent && !isCurrent())) return false;
  if (!isSourceReadFailure(error)) {
    // A Timeline failure already installed its retry in the Events pane.
    if (mobileView && state.sessionReadError?.error === error) setMobileView(mobileView);
    throw error;
  }
  // One failed request ends the load. The others must not change this state.
  for (const owner of ['timeline', 'analysis', 'fileSuggestions']) requestOwners[owner].abort();
  state.timelineRequestId += 1;
  state.timelineLoading = false;
  const sessionId = state.selectedSessionId;
  setTimelineReplacementRetry(timelineDataContextKey(), sessionId,
    retry || (() => selectSession(sessionId, { preserveReadingHistory: true, mobileView })), isCurrent);
  showSessionReadError(error, { loadFailed: true });
  showError(error);
  el.sessionHeader.querySelector('[data-incomplete-history]')?.remove();
  // Any later Timeline read that succeeds also loads these again.
  el.analysisPanel.replaceChildren();
  state.deferredAnalysis = true;
  deferFileSuggestions();
  el.resultSummary.replaceChildren();
  if (!state.currentEvents.length) replaceTimelineRoot('', 'non-main');
  resetTimelineScroll();
  updateLoadMoreButton();
  if (mobileView) setMobileView(mobileView);
  return false;
}

function renderSessionHistoryNotice(session) {
  el.sessionHeader.querySelector('[data-incomplete-history]')?.remove();
  if (!state.sessionReadError?.loadFailed && sessionHistoryMayBeIncomplete(session)) {
    const message = session.sourceFile?.endsWith('.sqlite') ? 'deepseekSqliteHistoryNotice' : 'deepseekHistoryNotice';
    el.sessionHeader.querySelector('.sessionMeta')?.insertAdjacentHTML('afterend',
      `<p class="notice warning" data-incomplete-history>${escapeHtml(t(message))}</p>`);
  }
}

function renderProjectResultCard(session, relationships = sessionRelationshipIndex()) {
  const latest = session.searchMatch?.latestEvent || {};
  const relationship = sessionListRelationshipLabel(session, relationships);
  return `<button class="sessionItem projectResultCard" type="button" data-project-result-session-id="${escapeHtml(session.id)}">
    <span class="sessionTitle">${escapeHtml(session.sourceKind === 'pi' ? piSessionTitle(session) : session.title)}</span>
    ${session.sourceKind === 'pi' ? `<span class="chip piBranchLabel">${escapeHtml(t('piBranchLeaf', { leaf: session.sourceDerivedId || session.id }))}</span>` : ''}
    <span class="meta">${escapeHtml(fmtDate(session.updatedAt || session.startedAt))} | ${escapeHtml(fmtBytes(session.bytes))}</span>
    ${renderSessionHistoryBadge(session)}
    ${relationship ? `<span class="chip relationshipChip">${escapeHtml(relationship)}</span>` : ''}
    <span class="projectResultCount">${escapeHtml(t('projectResultCount', { count: session.searchMatch?.eventCount || 0 }))}</span>
    <span class="projectLatestMatch">
      <span class="projectLatestMeta"><strong>${escapeHtml(latest.label || t('latestMatch'))}</strong><time>${escapeHtml(fmtDate(latest.timestamp))}</time></span>
      <span class="projectLatestSnippet">${renderProjectResultSnippet(latest.snippet || '')}</span>
    </span>
  </button>`;
}

function renderSessions() {
  const visibleSessions = state.searchScope === 'project' && hasActiveSearchExpression() ? state.projectResults : state.sessions;
  if (!visibleSessions.length && !state.selectingProject && !state.projectSearchLoading
      && state.sessionsDataContext === sessionsDataContextKey()) {
    const key = state.sessionGrandTotal ? 'filteredSessionsEmpty'
      : state.sourceAccess?.complete === false ? 'unverifiedRepositorySessions'
        : state.sourceDiagnostics?.totalCount ? 'noReadableSessions' : 'noRepositorySessions';
    el.sessionList.innerHTML = `<p class="notice warning" data-session-empty>${escapeHtml(t(key))}</p>`;
    state.searchSurfaceContexts.sessions = '';
    return;
  }
  const relationships = sessionRelationshipIndex();
  if (state.searchScope === 'project' && hasActiveSearchExpression()) {
    const groups = groupPiBranches(state.projectResults);
    const piGroups = groups.filter((group) => group.branches);
    const countNotice = piGroups.length ? `<p class="piSessionGroupNote" data-pi-search-count>${escapeHtml(t(piGroups.length === 1 ? 'piSearchGroupsOne' : 'piSearchGroups', { sessions: piGroups.length, branches: piGroups.reduce((sum, group) => sum + group.branches.length, 0) }))}. ${escapeHtml(t('piBranchCountsNotice'))}</p>` : '';
    el.sessionList.innerHTML = countNotice + groups.map((group) => group.session
      ? renderProjectResultCard(group.session, relationships)
      : `<section class="piSessionGroup" data-pi-native-session="${escapeHtml(group.sourceSessionId)}"><h3 class="piSessionGroupTitle">${escapeHtml(piSessionTitle(group.branches[0]))}</h3><p class="piSessionGroupNote">${escapeHtml(t('piSearchGroupCount', { count: group.branches.length }))}</p>${group.branches.map((session) => renderProjectResultCard(session, relationships)).join('')}</section>`).join('');
    state.searchSurfaceContexts.sessions = '';
    return;
  }
  const hierarchy = sessionHierarchy();
  const renderPiBranchLabel = (session) => session.sourceKind === 'pi'
    ? `<span class="chip piBranchLabel">${escapeHtml(t('piBranchLeaf', { leaf: session.sourceDerivedId || session.id }))}</span>`
    : '';
  const renderSessionBranch = (session) => {
    const active = session.id === state.selectedSessionId;
    const relationship = sessionListRelationshipLabel(session, relationships);
    const relationshipTitle = sessionRelationshipTitle(session, relationship, relationships);
    const children = hierarchy.childrenByParentId.get(session.id) || [];
    const expanded = children.length > 0 && state.expandedSessionGroups.has(session.id);
    const childrenId = `session-children-${session.id}`;
    const oneChild = children.length === 1;
    const earlierBranchCount = children.filter((child) => child.supersededBySessionId === session.id).length;
    const derivedChildCount = children.length - earlierBranchCount;
    const groupKind = earlierBranchCount && derivedChildCount ? 'related' : (earlierBranchCount ? 'earlier' : 'derived');
    const groupKeys = groupKind === 'earlier'
      ? {
        countOne: 'earlierBranchCountOne', count: 'earlierBranchCount',
        expandOne: 'expandEarlierBranchesOne', expand: 'expandEarlierBranches',
        collapseOne: 'collapseEarlierBranchesOne', collapse: 'collapseEarlierBranches',
      }
      : (groupKind === 'related'
        ? {
          countOne: 'relatedSessionCountOne', count: 'relatedSessionCount',
          expandOne: 'expandRelatedSessionsOne', expand: 'expandRelatedSessions',
          collapseOne: 'collapseRelatedSessionsOne', collapse: 'collapseRelatedSessions',
        }
        : {
          countOne: 'childSessionCountOne', count: 'childSessionCount',
          expandOne: 'expandChildSessionsOne', expand: 'expandChildSessions',
          collapseOne: 'collapseChildSessionsOne', collapse: 'collapseChildSessions',
        });
    const toggleLabel = expanded
      ? t(oneChild ? groupKeys.collapseOne : groupKeys.collapse, { count: children.length })
      : t(oneChild ? groupKeys.expandOne : groupKeys.expand, { count: children.length });
    const groupCountLabel = t(oneChild ? groupKeys.countOne : groupKeys.count, { count: children.length });
    const earlierBranchExplanation = session.supersededReason === 'inactive_after_fork'
      ? `<span class="earlierBranchExplanation">${escapeHtml(t('earlierBranchExplanation'))}</span>`
      : '';
    return `<div class="sessionBranch" data-session-branch-id="${escapeHtml(session.id)}">
      <div class="sessionRow${children.length ? ' hasSessionChildren' : ''}">
        <button class="${sessionItemClasses(session, active)}" type="button" data-session-id="${escapeHtml(session.id)}"${active ? ' aria-current="true"' : ''}>
          <span class="sessionTitle">${escapeHtml(session.sourceKind === 'pi' ? piSessionTitle(session) : session.title)}</span>
          <span class="meta">${escapeHtml(fmtDate(session.updatedAt || session.startedAt))} | ${escapeHtml(fmtBytes(session.bytes))}</span>
          <span class="chips">
            ${renderSessionHistoryBadge(session)}
            ${renderPiBranchLabel(session)}
            ${relationship ? `<span class="chip relationshipChip" title="${escapeHtml(relationshipTitle)}">${escapeHtml(relationship)}</span>` : ''}
            ${session.forkContinuationState === 'waiting_for_prompt' ? `<span class="chip forkStateChip">${escapeHtml(t('forkWaitingForPrompt'))}</span>` : ''}
            <span class="chip">${escapeHtml(t('messageCountShort', { count: session.counts.messages }))}</span>
            <span class="chip">${escapeHtml(t('toolCountShort', { count: session.counts.toolCalls }))}</span>
            <span class="chip${session.counts.failedCommands ? ' failedChip' : ''}">${escapeHtml(t('failedCommandCountShort', { count: session.counts.failedCommands }))}</span>
          </span>
          ${earlierBranchExplanation}
        </button>
        ${children.length ? `<button class="sessionChildrenToggle" type="button" data-session-children-toggle="${escapeHtml(session.id)}" aria-expanded="${expanded}" aria-controls="${escapeHtml(childrenId)}" aria-label="${escapeHtml(toggleLabel)}" title="${escapeHtml(toggleLabel)}"><span class="sessionChildrenChevron" aria-hidden="true"></span><span class="sessionChildrenLabel" aria-hidden="true">${escapeHtml(groupCountLabel)}</span></button>` : ''}
      </div>
      ${children.length ? `<div class="sessionChildren" id="${escapeHtml(childrenId)}"${expanded ? '' : ' hidden'}>${children.map(renderSessionBranch).join('')}</div>` : ''}
    </div>`;
  };
  el.sessionList.innerHTML = groupPiBranches(hierarchy.roots).map((group) => {
    if (group.session) return renderSessionBranch(group.session);
    const collapsed = state.collapsedPiGroups.has(group.sourceSessionId);
    const groupId = `pi-branches-${encodeURIComponent(group.sourceSessionId)}`;
    return `<section class="piSessionGroup" aria-label="${escapeHtml(t('piNativeSession', { id: group.sourceSessionId }))}" data-pi-native-session="${escapeHtml(group.sourceSessionId)}">
      <h3 class="piSessionGroupTitle"><button type="button" class="piGroupToggle" data-pi-group-toggle="${escapeHtml(group.sourceSessionId)}" aria-expanded="${!collapsed}" aria-controls="${escapeHtml(groupId)}" title="${escapeHtml(t('piToggleBranches'))}"><span aria-hidden="true">${collapsed ? '▸' : '▾'}</span> ${escapeHtml(piSessionTitle(group.branches[0]))}</button></h3>
      <p class="piSessionGroupNote">${escapeHtml(t(group.branches.length === 1 ? 'piVisibleBranchOne' : 'piVisibleBranches', { count: group.branches.length }))} ${escapeHtml(t('piBranchCountsNotice'))}</p>
      <div id="${escapeHtml(groupId)}"${collapsed ? ' hidden' : ''}>${group.branches.map(renderSessionBranch).join('')}</div>
    </section>`;
  }).join('');
  state.searchSurfaceContexts.sessions = state.sessionsDataContext === sessionsDataContextKey()
    ? sessionsDataContextKey()
    : '';
  refreshSearchHighlights({ preserveActive: true });
}

function renderProjectSearchView() {
  if (state.searchScope !== 'project') return;
  clearSessionReadError();
  syncMainPresentationUi();
  const active = hasActiveSearchExpression();
  const noResults = active && !state.projectSearchLoading && state.projectSearchTotal === 0;
  const message = !active
    ? t('projectSearchPrompt')
    : (state.projectSearchLoading ? projectSearchLoadingLabel() : (noResults ? t('projectNoResults') : t(state.sourceKind === 'pi' ? 'piProjectResultsGuidance' : 'projectResultsGuidance')));
  const held = heldSession();
  el.sessionHeader.innerHTML = `<h2>${escapeHtml(t('projectSearchTitle'))}</h2>${held
    ? `<p class="notice warning" role="status" data-session-unavailable>${escapeHtml(t('selectedSessionUnavailable', {
      title: shortSessionTitle(held.title) || held.id, reason: unavailableReason(held.reason),
    }))}</p>` : ''}`;
  el.analysisPanel.innerHTML = '';
  const progressAttributes = state.projectSearchLoading ? ' data-project-search-progress' : '';
  const returnBtn = !active && state.selectedSessionId
    ? `<button class="smallBtn" type="button" data-return-to-session>${escapeHtml(t('returnToActiveSession'))}</button>`
    : '';
  replaceTimelineRoot(`<div class="projectSearchState"><p${progressAttributes}>${escapeHtml(message)}</p>${returnBtn}</div>`, 'non-main');
  el.timeline.querySelector('[data-return-to-session]')?.addEventListener('click', () => {
    setSearchScope('session', { mobileView: false }).catch(showError);
  });
  el.detail.innerHTML = '';
  state.searchSurfaceContexts.timeline = '';
  state.searchSurfaceContexts.detail = '';
  el.loadMoreBtn.disabled = true;
  el.loadMoreBtn.textContent = t('loadMore');
  renderSessions();
  renderResultSummary();
}

function renderInheritedContextCard() {
  const session = state.sessions.find((item) => item.id === state.selectedSessionId);
  const context = session?.inheritedContext;
  if (!context) return '';
  const sourceSessionId = context.sourceSessionId || context.ownerSessionId || session.forkedFromSessionId;
  const isDeepSeek = session.sourceKind === 'deepseek-harness';
  const canOpenSource = sourceSessionId && (!isDeepSeek || session.forkedFromSessionTitle
    || state.sessions.some((candidate) => candidate.id === sourceSessionId));
  const parentLabel = shortSessionTitle(session.forkedFromSessionTitle)
    || shortId(session.forkEvidence?.sourceSessionId || sourceSessionId);
  const forkTime = fmtDate(session.forkedAt || session.startedAt);
  const forkPoint = Number.isSafeInteger(context.seedBoundarySeq)
    ? `seq ${context.seedBoundarySeq}`
    : shortId(context.forkPointUuid || context.forkPointRawId);
  const previewEvents = Array.isArray(context.previewEvents) ? context.previewEvents : [];
  const previewItems = previewEvents.map((event) => `<li class="inheritedContextEvent">
    <div class="inheritedContextEventHeader">
      <span>${escapeHtml(kindLabel(event.kind || event.subtype))}</span>
      <time>${escapeHtml(fmtDate(event.timestamp))}</time>
    </div>
    <p>${escapeHtml(event.preview || '')}</p>
  </li>`).join('');
  const preview = previewEvents.length
    ? `<details class="inheritedContextPreview">
        <summary>${escapeHtml(t('inheritedContextPreview', { count: previewEvents.length }))}</summary>
        <ol>${previewItems}</ol>
        ${context.omittedPreviewEventCount > 0
          ? `<p class="inheritedContextOmitted">${escapeHtml(t('inheritedContextPreviewOmitted', { count: context.omittedPreviewEventCount }))}</p>`
          : ''}
      </details>`
    : `<p class="inheritedContextEmpty">${escapeHtml(t('inheritedContextNoMainEvents'))}</p>`;
  return `<aside class="inheritedContextCard" data-inherited-context>
    <div class="inheritedContextHeader">
      <div>
        <strong>${escapeHtml(t('inheritedContextTitle'))}</strong>
        <p>${escapeHtml(sourceSessionId
          ? t('inheritedContextFrom', { parent: parentLabel, time: forkTime })
          : t(isDeepSeek ? 'inheritedContextNoParent' : 'inheritedContextAt', { time: forkTime }))}</p>
      </div>
      <span class="chip inheritedContextOwner">${escapeHtml(t('inheritedContextSource'))}</span>
    </div>
    <p class="inheritedContextSummary">${escapeHtml(t('inheritedContextSummary', {
      raw: context.rawRecordCount || 0,
      main: context.mainEventCount || 0,
      protocol: context.protocolEventCount || 0,
    }))}</p>
    ${preview}
    <div class="inheritedContextActions">
      <span>${escapeHtml(t('inheritedContextForkPoint', { id: forkPoint }))}</span>
      ${canOpenSource ? `<button class="smallBtn" type="button" data-inherited-parent-session="${escapeHtml(sourceSessionId)}" data-inherited-target-layer="${escapeHtml(context.forkPointTarget?.layer || '')}" data-inherited-target-event="${escapeHtml(context.forkPointTarget?.eventId || '')}" data-inherited-target-index="${escapeHtml(context.forkPointTarget?.timelineIndex ?? '')}">${escapeHtml(t('openParentSession'))}</button>` : ''}
    </div>
  </aside>`;
}

async function openInheritedSourceSession(button) {
  const sessionId = button.dataset.inheritedParentSession || '';
  if (!sessionId) return;
  const targetLayer = ['main', 'protocol', 'raw'].includes(button.dataset.inheritedTargetLayer)
    ? button.dataset.inheritedTargetLayer
    : 'main';
  const targetEventId = button.dataset.inheritedTargetEvent || '';
  const targetIndex = Number(button.dataset.inheritedTargetIndex);
  state.projectReturnContext = null;
  if (!targetEventId) {
    await selectSession(sessionId, { mobileView: 'events' });
    return;
  }
  state.searchQuery = '';
  state.searchFilters = { file: '', kind: '', status: '', codeModeRequest: '' };
  state.layerId = targetLayer;
  el.layerSelect.value = targetLayer;
  preferenceStorage.setItem('sessionAnalyzer.layer', targetLayer);
  syncSearchInputValue();
  syncSearchAssistControls();
  renderSearchAssistChips();
  updateProfileApplicabilityUi();
  const loading = openSession(sessionId, { mobileView: 'events' });
  const current = captureSelectionGuard();
  await loading;
  if (!current() || state.selectedSessionId !== sessionId) return;
  if (!hasCanonicalTimelineEvent(targetEventId)
      && Number.isInteger(targetIndex) && targetIndex >= 0) {
    if (!await loadTimelineThroughIndex(targetIndex) || !current()) return;
  }
  const target = canonicalTimelineEvent(targetEventId);
  if (!target) return;
  if (displayState(target) === 'hidden') {
    setNavigationEventReveal({
      sessionId,
      layerId: targetLayer,
      eventId: target.id,
    });
    renderTimeline();
  }
  state.selectedEventId = target.id;
  updateSelectedTimelineEvent();
  scrollToTimelineEvent(target.id, { behavior: 'auto' });
}

// selectSession shows a failed source read in the Session header and returns
// false. A caller that continues to something in that Session must stop.
async function openSession(sessionId, options) {
  const opened = await selectSession(sessionId, options);
  const failure = state.sessionReadError;
  if (opened === false && failure?.loadFailed && state.selectedSessionId === sessionId) throw failure.error;
  return opened;
}

async function selectSession(sessionId, options = {}) {
  state.pageEventHighlight = null;
  if (!options.piNavigation) cancelPiEntryNavigation();
  if (!options.historyEvidence) leaveHistoryEvidence();
  else resetDetailPane();
  closeFileActivity();
  requestOwners.projectResults.abort();
  state.projectSearchLoading = false;
  state.projectSearchProgress = null;
  const readingNavigationId = ++state.readingNavigationId;
  if (!options.preserveReadingHistory) state.readingHistory = [];
  clearContextReveal({ render: false });
  clearNavigationEventReveal();
  expandSessionAncestors(sessionId);
  if (state.selectedSessionId !== sessionId) resetSessionDetailCache();
  state.searchScope = 'session';
  state.projectSearchPendingContext = '';
  state.projectSearchRequestId += 1;
  state.selectedSessionId = sessionId;
  state.searchStructureKey = structuredSearchKey();
  syncSearchScopeUi();
  beginSearchTargetContextTransition();
  state.timelineLoading = false;
  state.timelineRequestId += 1;
  resetCommittedTimelineEventState();
  state.sessionEventKinds = { main: [], protocol: [], raw: [] };
  state.sessionCodeModeRequests = [];
  state.searchTargetPreload = { key: '', pages: 0, pending: false, exhausted: false };
  resetSearchTransientExpansions();
  invalidateNavigationCache();
  updateResetFoldsButton();
  renderSessions();
  resetDetailPane();
  const session = state.sessions.find((item) => item.id === sessionId)
    || { id: sessionId, title: sessionId };
  if (session) {
    const relationship = sessionRelationshipLabel(session);
    el.sessionHeader.innerHTML = `<h2>${escapeHtml(session.title)}</h2>
      <div class="sessionMeta" aria-label="${escapeHtml(t('sessionMetadata'))}">
        <span class="sessionMetaChip">${escapeHtml(sourceKindLabel(session.sourceKind))}</span>
        ${relationship ? `<span class="sessionMetaChip">${escapeHtml(relationship)}</span>` : ''}
        ${session.forkStorageMode === 'pointer' ? `<span class="sessionMetaChip">${escapeHtml(t('pointerFork'))}</span>` : ''}
        ${session.forkStorageMode === 'materialized' ? `<span class="sessionMetaChip">${escapeHtml(t('materializedFork'))}</span>` : ''}
        ${session.forkContinuationState === 'waiting_for_prompt' ? `<span class="sessionMetaChip">${escapeHtml(t('forkWaitingForPrompt'))}</span>` : ''}
        <span class="sessionMetaChip">${escapeHtml(fmtDate(session.startedAt))} - ${escapeHtml(fmtDate(session.updatedAt))}</span>
        <span class="sessionSource" title="${escapeHtml(session.sourceFile)}">${escapeHtml(session.sourceFile)}</span>
      </div>${renderHeaderProjectReturnAction()}${renderSessionReadingRelations(session)}`;
    renderSessionHistoryNotice(session);
  }
  renderSearchAssistChips();
  renderTimeline();
  const selectionIntentId = state.eventSelectionIntentId;
  // The new title must never be paired with the previous Session's statistics.
  el.analysisPanel.replaceChildren();
  state.deferredAnalysisRequest = null;
  if (options.historyEvidence) {
    requestOwners.analysis.abort();
    state.analysisRequestId += 1;
    requestOwners.fileSuggestions.clear();
    state.fileSuggestionRequestId += 1;
    state.deferredAnalysis = true;
    deferFileSuggestions();
    state.timelineTotal = 0;
    commitTimelineEventReplacement(timelineDataContextKey(), []);
    updateLoadMoreButton();
    return true;
  }
  state.deferredAnalysis = false;
  const piOverview = loadPiOverview(sessionId);
  // A failed first page can leave the original panel requests outstanding.
  // A Session retry supersedes those reads as well as the Timeline.
  const timeline = loadTimeline(false, {
    settleRequests: options.settleRequests,
    retry: () => selectSession(sessionId, { preserveReadingHistory: true, mobileView: options.mobileView }),
  });
  const timelineIsCurrent = captureTimelineReplacementGuard();
  const analysis = loadAnalysis(sessionId, timelineIsCurrent, options.settleRequests);
  const fileSuggestions = refreshFileSuggestions({ returnOutcome: true });
  // pi disclosures affect the scroll geometry saved by browser history.
  if (!options.piNavigation || !options.settleRequests) piOverview.catch(showError);
  if (options.settleRequests) {
    const reads = { analysis, timeline, fileSuggestions };
    if (options.piNavigation) reads.session = piOverview;
    await settleReturnReads(readingNavigationId, reads);
  } else {
    const loaded = await Promise.all([analysis, timeline, fileSuggestions]).catch(error =>
      handleSessionLoadError(error, readingNavigationId, options.mobileView, { isCurrent: timelineIsCurrent }));
    if (!loaded) return false;
  }
  if (readingNavigationId === state.readingNavigationId
      && selectionIntentId === state.eventSelectionIntentId && options.mobileView) setMobileView(options.mobileView);
  return options.settleRequests ? true : fileSuggestions;
}

// A reader can retry a panel while another part of the return is still loading.
// Restore the saved position only after the latest attempt for each part settles.
function trackReturnRetry(part, promise) {
  const pending = state.pendingReturnReads;
  if (pending?.navigationId === state.readingNavigationId) {
    pending.reads = { ...pending.reads, [part]: promise };
  }
}

async function settleReturnReads(navigationId, reads) {
  const pending = { navigationId, reads };
  state.pendingReturnReads = pending;
  try {
    let results;
    do {
      reads = pending.reads;
      results = await Promise.allSettled(Object.values(reads));
    } while (reads !== pending.reads);
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        result.reason.readOwner ||= Object.keys(reads)[index];
        throw result.reason;
      }
    }
  } finally {
    if (state.pendingReturnReads === pending) state.pendingReturnReads = null;
  }
}

function readingScopeKey() {
  return JSON.stringify([state.sourceKind, state.sourceHome, state.projectPath?.key || state.repoRoot,
    state.projectPathPolicyId, state.indexRevision, state.viewGeneration]);
}

function renderSessionReadingRelations(session) {
  const peers = state.sessions.filter(item => item.sourceKind === session.sourceKind);
  const byId = new Map();
  for (const item of peers) byId.set(item.id, byId.has(item.id) ? null : item);
  const readingParent = item => (!item.parentSessionInferred && item.parentSessionId)
    || (item.attachedThread ? item.attachedThread.parentSessionId : !item.parentSessionInferred && item.forkedFromSessionId);
  const parentId = readingParent(session);
  const parent = parentId && byId.get(parentId);
  const attached = session.attachedThread;
  const children = peers.filter(item => item.attachedThread?.parentSessionId === session.id && byId.get(item.id));
  if (!parent && !attached && !children.length) return '';
  const label = item => {
    const title = shortSessionTitle(item.title) || shortId(item.id);
    return item.attachedThread ? `${t(item.attachedThread.kind === 'tui_side_chat' ? 'sideChat' : 'attachedThread')} · ${title}` : title;
  };
  const button = (item, caption = label(item)) => `<button class="smallBtn" type="button" data-reading-session="${escapeHtml(item.id)}" data-reading-scope="${escapeHtml(readingScopeKey())}">${escapeHtml(caption)}</button>`;
  const group = (key, items) => items.length ? `<details><summary>${escapeHtml(t(key))}</summary>${items.map(item => button(item)).join('')}</details>` : '';
  const siblings = parent ? peers.filter(item => item.id !== session.id && byId.get(item.id) && readingParent(item) === parentId) : [];
  let path = parent ? `${button(parent)} / ` : '';
  if (parent || attached) path += `<span aria-current="page">${escapeHtml(label(session))}</span>`;
  if (attached?.parentSessionId && (!parent || parentId !== attached.parentSessionId)) {
    const target = byId.get(attached.parentSessionId);
    path += ' · ';
    path += target ? button(target, t('attachmentParent', { title: label(target) }))
      : `<span>${escapeHtml(t('recordedAttachmentParent', { id: attached.parentSessionId }))}</span>`;
  }
  return `<nav class="sessionReadingRelations" aria-label="${escapeHtml(t('sessionReadingRelations'))}">${path}${group('sessionSiblings', siblings)}${group('attachedThreads', children)}</nav>`;
}

function rememberReadingPosition(position) {
  const key = `${position.scope}\n${position.sessionId}`;
  state.readingPositions.delete(key);
  state.readingPositions.set(key, position);
  if (state.readingPositions.size > 20) state.readingPositions.delete(state.readingPositions.keys().next().value);
}

async function selectReadingSession(sessionId, targetEventId = '') {
  // Every reading entrance must respect edits made while the Session's parallel requests settle.
  // Capture after selectSession synchronously establishes the destination context.
  const loading = openSession(sessionId, { preserveReadingHistory: true });
  const navigationId = state.readingNavigationId;
  const intent = state.eventSelectionIntentId;
  const scope = readingScopeKey();
  const context = timelineSearchSurfaceContextKey();
  const mobileView = state.mobileView;
  const current = () => navigationId === state.readingNavigationId && intent === state.eventSelectionIntentId
    && scope === readingScopeKey() && context === timelineSearchSurfaceContextKey()
    && state.selectedSessionId === sessionId && state.searchScope === 'session' && mobileView === state.mobileView;
  try {
    await loading;
  } catch (error) {
    if (!current()) return false;
    throw error;
  }
  if (!current()) return false;
  // navigateToLayerEvent takes over context ownership, including its own selection intent.
  const eventId = targetEventId || state.currentEvents[0]?.id;
  if (!eventId) { clearStaticEventLink(); setMobileView('events'); return true; }
  return navigateToLayerEvent(activeLayerId(), eventId, {
    mobileView: activeLayerId() === 'main' && !trajectoryPresentationActive() ? 'events' : 'detail',
    scrollBehavior: 'auto', sourceEventId: '', updateEventLink: true,
  });
}

async function openRelatedReadingSession(button) {
  if (button.dataset.readingScope !== readingScopeKey()) throw new Error(t('readingTargetUnavailable'));
  const sessionId = button.dataset.readingSession;
  const position = captureReadingPosition(button);
  pushReadingPosition(position);
  const visited = state.readingPositions.get(`${readingScopeKey()}\n${sessionId}`);
  if (visited) return startReadingRestoration(visited, { historyPosition: position, consumeHistory: false });
  state.searchQuery = '';
  state.searchFilters = { file: '', kind: '', status: '', codeModeRequest: '' };
  state.layerId = 'main';
  el.layerSelect.value = 'main';
  state.projectReturnContext = null;
  syncSearchInputValue();
  updateProfileApplicabilityUi();
  return selectReadingSession(sessionId);
}

function captureCollaborationAction(button) {
  const detail = el.detail.contains(button);
  const header = el.sessionHeader.contains(button);
  const owner = header ? el.sessionHeader : detail ? el.detail : button.closest('.event[data-event-id]');
  if (!button.dataset.openCollaborationSession) {
    const attributes = ['data-turn-lineage', 'data-lineage-session', 'data-lineage-event', 'data-file-activity', 'data-target-event-id', 'data-target-layer', 'data-event-ref-id', 'data-reading-session'];
    const selector = attributes.filter((name) => button.hasAttribute(name))
      .map((name) => `[${name}="${CSS.escape(button.getAttribute(name))}"]`).join('');
    return { detail, header, eventId: detail ? state.detailView?.eventId || '' : owner?.dataset.eventId || '',
      selector, index: selector && owner ? [...owner.querySelectorAll(selector)].indexOf(button) : -1 };
  }
  return {
    detail,
    eventId: detail ? state.detailView?.eventId || '' : owner?.dataset.eventId || '',
    sessionId: button.dataset.openCollaborationSession,
    blockIndex: owner ? [...owner.querySelectorAll('.collaborationBlock')].indexOf(button.closest('.collaborationBlock')) : -1,
    actionId: button.dataset.collaborationAction || '',
  };
}

function restoreCollaborationActionFocus(action, original) {
  if (action.selector) {
    const owner = action.header ? el.sessionHeader : action.detail
      ? (state.detailView?.eventId === action.eventId ? el.detail : null)
      : el.timeline.querySelector(`.event[data-event-id="${CSS.escape(action.eventId)}"]`);
    owner?.querySelectorAll(action.selector)[action.index]?.focus({ preventScroll: true });
    return;
  }
  if (!action.eventId || !action.actionId || action.blockIndex < 0) return;
  const owner = action.detail
    ? (state.detailView?.eventId === action.eventId ? el.detail : null)
    : el.timeline.querySelector(`.event[data-event-id="${CSS.escape(action.eventId)}"]`);
  const block = owner?.querySelectorAll('.collaborationBlock')[action.blockIndex];
  const matches = block?.querySelectorAll(`[data-collaboration-action="${CSS.escape(action.actionId)}"][data-open-collaboration-session="${CSS.escape(action.sessionId)}"]`);
  // Do not substitute another link to the same child if the original action disappeared.
  if (matches?.length === 1) {
    const target = matches[0];
    if (original && ['navigationSource', 'navigationProject', 'navigationRevision']
      .some(key => original.dataset[key] !== target.dataset[key])) return;
    target.focus({ preventScroll: true });
    return target;
  }
}

// The find response can replace both surfaces. Capture at commit time, so a
// Tab, click or navigation during the request always takes precedence.
function captureCollaborationRefreshFocus() {
  const button = document.activeElement;
  if (!button?.dataset.openCollaborationSession
      || !(el.timeline.contains(button) || el.detail.contains(button))) return;
  const action = captureCollaborationAction(button);
  const current = captureFocusRestoreGuard();
  const { selectedEventId, timelineRequestId } = state;
  const detailType = state.detailView.type;
  return () => {
    if (button.isConnected || document.activeElement !== document.body || !current()
        || state.timelineRequestId !== timelineRequestId) return;
    // Either the highlight pass or Inspector convergence can close a transient
    // selection. An explicit selection invalidates the intent guard above.
    const closed = selectedEventId && !state.selectedEventId && state.detailView.type === 'profileRules';
    if (!closed && (state.selectedEventId !== selectedEventId
        || (action.detail && state.detailView.type !== detailType))) return;
    restoreCollaborationActionFocus(action, button);
    if (document.activeElement !== document.body) return;
    const fallback = action.detail
      ? el.detail.querySelector('[data-detail-action="close"]')
      : el.timeline.querySelector(`.event[data-event-id="${CSS.escape(action.eventId)}"] .eventToggle`);
    fallback?.focus({ preventScroll: true });
    if (document.activeElement === document.body) el.searchInput.focus({ preventScroll: true });
  };
}

function pushReadingPosition(position) {
  rememberReadingPosition(position);
  state.readingHistory.push(position);
  if (state.readingHistory.length > 20) state.readingHistory.shift();
  if (!el.sessionHeader.querySelector('[data-reading-back]')) {
    el.sessionHeader.insertAdjacentHTML('beforeend', renderReadingReturnAction());
  }
}

async function openReadingEvent(target, button, savedPosition = null) {
  if (state.searchScope !== 'session' || !target.id || !['main', 'protocol', 'raw'].includes(target.layer)) return false;
  const position = savedPosition || captureReadingPosition(button);
  if (position.scope !== readingScopeKey()) throw new Error(t('readingTargetUnavailable'));
  pushReadingPosition(position);
  const sessionId = target.sessionId || state.selectedSessionId;
  const mobileView = target.layer === 'main' && state.mainPresentationId === 'timeline' ? 'events' : 'detail';
  if (sessionId !== state.selectedSessionId) {
    state.searchQuery = '';
    state.searchFilters = { file: '', kind: '', status: '', codeModeRequest: '' };
    state.projectReturnContext = null;
    state.layerId = target.layer;
    el.layerSelect.value = target.layer;
    syncSearchInputValue();
    updateProfileApplicabilityUi();
    return selectReadingSession(sessionId, target.id);
  } else {
    state.readingNavigationId += 1;
    if (historyExcerptActive() && target.layer === activeLayerId() && !historyContextEvent(target.id)) {
      // Keep the excerpt in the saved return position, then establish the normal
      // reading context before navigateToLayerEvent captures its request guards.
      leaveHistoryEvidence();
    }
  }
  return navigateToLayerEvent(target.layer, target.id, { mobileView, scrollBehavior: 'auto', updateEventLink: true,
    sourceEventId: sessionId === position.sessionId ? position.returnFocus.eventId || position.selectedEventId : '',
  });
}

function fileActivityTime(timestamp) {
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat(state.locale, {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'shortOffset',
  }).format(date) : (timestamp || '');
}

let fileActivityView = null;

function closeFileActivity() {
  const view = fileActivityView;
  if (!view) return;
  fileActivityView = null;
  view.controller?.abort();
  view.dialog.close();
  view.dialog.remove();
}

async function loadFileActivity(view, offset = 0) {
  view.controller?.abort();
  const controller = new AbortController();
  view.controller = controller;
  const current = () => fileActivityView === view && view.controller === controller
    && view.scope === readingScopeKey() && view.sessionId === state.selectedSessionId
    && view.locale === state.locale;
  const body = view.dialog.querySelector('[data-file-activity-body]');
  body.innerHTML = `<p role="status">${escapeHtml(t('loading'))}</p>`;
  try {
    const params = new URLSearchParams({ file: view.file, layer: 'main', locale: view.locale, offset: String(offset), limit: '50' });
    const data = await api(view.project ? `/api/sessions?${params}`
      : `/api/sessions/${encodeURIComponent(view.sessionId)}/file-activity?${params}`, { signal: controller.signal });
    if (!current()) return;
    if (data.indexRevision !== state.indexRevision) throw new Error(t('readingTargetUnavailable'));
    const entries = view.project ? (data.sessions || []).map((session) => ({
      ...session.searchMatch?.latestEvent, sessionId: session.id, layer: 'main',
      label: `${session.title} · ${session.searchMatch?.latestEvent?.label || ''}`, association: 'project_search',
    })).filter((entry) => entry.id).slice(offset, offset + 50) : data.events;
    view.entries = entries;
    view.offset = offset;
    view.total = data.total;
    body.innerHTML = `<p>${escapeHtml(t(view.project ? (state.sourceKind === 'pi' ? 'piFileProjectCount' : 'fileProjectCount') : 'fileActivityCount', { count: data.total }))}</p><ul class="fileActivityList">${entries.map((entry, index) =>
      `<li><button type="button" class="smallBtn" data-file-activity-entry="${index}">${escapeHtml(entry.label || entry.id)}${entry.toolName ? ` · ${escapeHtml(entry.toolName)}` : ''}</button><time title="${escapeHtml(entry.timestamp || '')}" datetime="${escapeHtml(entry.timestamp || '')}">${escapeHtml(fileActivityTime(entry.timestamp))}</time>${entry.summary ? `<span>${escapeHtml(entry.summary)}</span>` : ''}<span>${escapeHtml(t(entry.association === 'patch_record' ? 'filePatchRecord' : entry.association === 'project_search' ? 'fileProjectMatch' : 'fileRecordedPath'))}</span></li>`).join('')}</ul>
      ${offset ? `<button type="button" class="smallBtn" data-file-activity-page="${Math.max(0, offset - 50)}">${escapeHtml(t('previous'))}</button>` : ''}
      ${offset + entries.length < data.total ? `<button type="button" class="smallBtn" data-file-activity-page="${offset + 50}">${escapeHtml(t('next'))}</button>` : ''}`;
  } catch (error) {
    if (!current() || isIntentionalAbort(error)) return;
    body.innerHTML = `<p role="alert">${escapeHtml(error.message)}</p><button type="button" class="smallBtn" data-file-activity-page="${offset}">${escapeHtml(t('retryDetail'))}</button>`;
  }
}

function openFileActivity(button) {
  const file = button.dataset.fileActivity;
  if (!file || state.searchScope !== 'session') return;
  closeFileActivity();
  const dialog = document.createElement('dialog');
  dialog.className = 'fileActivityDialog';
  dialog.setAttribute('aria-label', t('fileActivity'));
  dialog.innerHTML = `<header><h2>${escapeHtml(t('fileActivity'))}</h2><button type="button" class="smallBtn" data-file-activity-close>${escapeHtml(t('close'))}</button></header><p><strong>${escapeHtml(file)}</strong></p><p>${escapeHtml(t('fileActivityNote'))}</p><button type="button" class="smallBtn" data-file-activity-project>${escapeHtml(t('fileSearchProject'))}</button><div data-file-activity-body></div>`;
  const view = { dialog, file, sessionId: state.selectedSessionId, scope: readingScopeKey(), locale: state.locale,
    position: captureReadingPosition(button), project: false, entries: [] };
  fileActivityView = view;
  document.body.append(dialog);
  dialog.addEventListener('cancel', () => closeFileActivity());
  dialog.addEventListener('click', (event) => {
    if (event.target.closest('[data-file-activity-close]')) { closeFileActivity(); return; }
    if (view.scope !== readingScopeKey() || view.sessionId !== state.selectedSessionId) { closeFileActivity(); return; }
    if (event.target.closest('[data-file-activity-project]')) {
      view.project = !view.project;
      event.target.closest('button').textContent = t(view.project ? 'fileSearchSession' : 'fileSearchProject');
      loadFileActivity(view);
    }
    const page = event.target.closest('[data-file-activity-page]');
    if (page) loadFileActivity(view, Number(page.dataset.fileActivityPage));
    const entry = event.target.closest('[data-file-activity-entry]');
    if (entry) {
      const target = view.entries[Number(entry.dataset.fileActivityEntry)];
      closeFileActivity();
      if (target) openReadingEvent(target, button, view.position).catch(showError);
    }
  });
  dialog.showModal();
  loadFileActivity(view);
}

function handleReadingAction(event) {
  const lineage = event.target.closest('[data-turn-lineage]');
  if (lineage) {
    event.preventDefault();
    event.stopPropagation();
    openTurnLineage(lineage).catch(showError);
    return true;
  }
  const directory = event.target.closest('[data-patch-file-index]');
  const file = event.target.closest('[data-file-activity]');
  const ref = event.target.closest('[data-target-event-id], [data-event-ref-id]');
  if (!directory && !file && !ref) return false;
  event.preventDefault();
  event.stopPropagation();
  if (directory) {
    const target = directory.closest('.patchBlock')?.querySelector(`[data-patch-index="${CSS.escape(directory.dataset.patchFileIndex)}"]`);
    target?.scrollIntoView({ block: 'start', behavior: 'auto' });
    target?.focus({ preventScroll: true });
  } else if (file) openFileActivity(file);
  else openReadingEvent({ layer: ref.dataset.targetLayer || activeLayerId(), id: ref.dataset.targetEventId || ref.dataset.eventRefId }, ref).catch(showError);
  return true;
}

function captureReadingPosition(button) {
  const pane = el.timeline.closest('.timelinePane');
  const viewportIsMobile = window.matchMedia('(max-width: 760px)').matches;
  const top = viewportIsMobile ? 0 : pane.getBoundingClientRect().top;
  const anchor = [...el.timeline.querySelectorAll('.event[data-event-id]')]
    .find((node) => node.getClientRects().length && node.getBoundingClientRect().bottom > top);
  const bounds = visibleTimelineBounds();
  const visibleExpandedIds = new Set([...el.timeline.querySelectorAll('.event.expanded[data-event-id]')]
    .filter((node) => rectIntersectsScrollport(node.getBoundingClientRect(), bounds, true))
    .map((node) => node.dataset.eventId));
  const layer = activeLayerId();
  const detailRequests = [];
  for (const event of renderedTimelineEvents()) {
    const key = detailKey(state.selectedSessionId, layer, event.id);
    if (state.detailCache[key] || state.detailPending[key] || visibleExpandedIds.has(event.id)) {
      detailRequests.push({ eventId: event.id, key, foldedCodeMode: false });
    } else if (layer === 'main' && event.kind === 'code_mode_operation') {
      const foldedKey = detailKey(state.selectedSessionId, 'folded-main', event.id);
      if (state.detailCache[foldedKey] || state.detailPending[foldedKey]) {
        detailRequests.push({ eventId: event.id, key: foldedKey, foldedCodeMode: true });
      }
    }
  }
  return {
    scope: readingScopeKey(), sessionId: state.selectedSessionId,
    historyContext: historyExcerptActive() ? { ref: state.historyEvidence.ref,
      originalRef: state.historyEvidence.originalRef, displayOverrides: { ...state.historyEvidence.displayOverrides },
      viewport: historyContextViewport() } : null,
    layerId: layer, searchQuery: state.searchQuery, searchFilters: { ...state.searchFilters },
    mainPresentationId: state.mainPresentationId, profileId: state.profileId,
    profileDraft: cloneProfile(state.profileDraft || activeProfile()),
    projectReturnContext: state.projectReturnContext,
    selectedEventId: state.selectedEventId, detailView: { ...state.detailView },
    offset: state.offset, scrollTop: pane.scrollTop,
    anchorId: anchor?.dataset.eventId || '', anchorOffset: anchor ? anchor.getBoundingClientRect().top - top : 0,
    collaborationOffset: button.dataset.openCollaborationSession && el.timeline.contains(button)
      ? button.getBoundingClientRect().top - top : null,
    viewportIsMobile, documentScrollTop: window.scrollY, documentScrollLeft: window.scrollX,
    detailScrollTop: el.detail.closest('.detailPane').scrollTop,
    mobileView: state.mobileView,
    returnFocus: captureCollaborationAction(button),
    detailRequests,
    navigationEventReveal: structuredClone(state.navigationEventReveal),
    temporaryEventReveal: state.temporaryEventReveal ? {
      eventId: state.temporaryEventReveal.event.id,
      sourceEventId: state.temporaryEventReveal.sourceEventId,
    } : null,
    // Save user-visible intent, not the derived key (which includes session-list sorting).
    searchTransientEventIds: [...currentSearchTransientExpansionIds()],
    trajectory: structuredClone(state.trajectoryPresentationState),
    openDetails: [...el.timeline.querySelectorAll('.event[data-event-id]')].map((node) => ({
      eventId: node.dataset.eventId,
      open: [...node.querySelectorAll('details')].map((detail) => detail.open),
    })).filter((item) => item.open.length),
    inspectorOpenDetails: [...el.detail.querySelectorAll('details')].map((detail) => detail.open),
    headerOpenDetails: [...el.sessionHeader.querySelectorAll('details')].map((detail) => detail.open),
    navigationCategoryId: state.navigationCategoryId, navigationCategoryManualId: state.navigationCategoryManualId,
  };
}

async function openTurnLineage(button) {
  if (state.searchScope !== 'session') return false;
  if (button.dataset.navigationSource !== state.sourceKind
      || !sameProjectRoot(interpretProjectPath(button.dataset.navigationProject, { legacyNamespace: true }), state.projectPath || projectDescriptor(state))
      || button.dataset.navigationRevision !== String(state.indexRevision)) throw new Error(t('readingTargetUnavailable'));
  const position = captureReadingPosition(button);
  const ownerEventId = el.detail.contains(button) ? state.detailView.eventId : button.closest('.event[data-event-id]')?.dataset.eventId;
  const navigationId = ++state.readingNavigationId;
  const intent = state.eventSelectionIntentId;
  const context = timelineSearchSurfaceContextKey();
  const presentation = state.mainPresentationId;
  const mobileView = state.mobileView;
  const current = () => navigationId === state.readingNavigationId && intent === state.eventSelectionIntentId
    && context === timelineSearchSurfaceContextKey() && presentation === state.mainPresentationId && mobileView === state.mobileView
    && position.scope === readingScopeKey() && position.sessionId === state.selectedSessionId
    && position.searchQuery === state.searchQuery && position.layerId === activeLayerId()
    && JSON.stringify(position.searchFilters) === JSON.stringify(state.searchFilters);
  const params = new URLSearchParams({ relation: button.dataset.turnLineage,
    indexRevision: button.dataset.navigationRevision, source: state.sourceKind, repoRoot: state.repoRoot });
  try {
    const target = await api(`/api/sessions/${encodeURIComponent(position.sessionId)}/events/${encodeURIComponent(ownerEventId)}/turn-lineage?${params}`);
    if (!current()) return false;
    if (target.sessionId !== button.dataset.lineageSession || target.eventId !== button.dataset.lineageEvent
        || target.indexRevision !== state.indexRevision) throw new Error(t('readingTargetUnavailable'));
    // A jump within this Session does not load it again, so end the message of
    // an earlier jump here, and load what is still missing.
    endReadError('jump');
    if (target.sessionId === state.selectedSessionId) resumeDeferredReads();
    return openReadingEvent({ ...target, id: target.eventId }, button, position);
  } catch (error) {
    if (!current()) return false;
    // A source that cannot be read, or that changed, has its own guidance.
    const failure = isSourceReadFailure(error) ? error : new Error(t('readingTargetUnavailable'), { cause: error });
    // The next jump or Session that opens ends this message.
    throw Object.assign(failure, { readOwner: 'jump' });
  }
}

async function openCollaborationSession(button) {
  if (button.dataset.navigationSource !== state.sourceKind
      || !sameProjectRoot(interpretProjectPath(button.dataset.navigationProject, { legacyNamespace: true }), state.projectPath || projectDescriptor(state))
      || button.dataset.navigationRevision !== String(state.indexRevision)) {
    throw new Error(t('readingTargetUnavailable'));
  }
  const sessionId = button.dataset.openCollaborationSession;
  if (!sessionId || state.searchScope !== 'session') return false;
  pushReadingPosition(captureReadingPosition(button));
  state.projectReturnContext = null;
  state.searchQuery = '';
  state.searchFilters = { file: '', kind: '', status: '', codeModeRequest: '' };
  state.layerId = 'main';
  el.layerSelect.value = 'main';
  syncSearchInputValue();
  updateProfileApplicabilityUi();
  // Main contains the child's own events; inherited context stays in its separate card.
  return selectReadingSession(sessionId);
}

function backToReadingPosition() {
  const pending = state.readingRestoration;
  if (pending?.current()) return pending.promise;
  const position = state.readingHistory.at(-1);
  if (!position) return Promise.resolve(false);
  if (state.searchScope === 'session') rememberReadingPosition(captureReadingPosition(el.sessionHeader));
  return startReadingRestoration(position);
}

function startReadingRestoration(position, { historyPosition = position, consumeHistory = true } = {}) {
  if (position.scope !== readingScopeKey()) return Promise.reject(new Error(t('readingTargetUnavailable')));
  const navigationId = state.readingNavigationId;
  const operation = {
    current: () => state.readingRestoration === operation && state.readingHistory.at(-1) === historyPosition
      && navigationId === state.readingNavigationId && position.scope === readingScopeKey(),
  };
  state.readingRestoration = operation;
  operation.promise = Promise.resolve().then(() => {
    if (!operation.current()) return false;
    return restoreReadingPosition(position, operation, { historyPosition, consumeHistory });
  }).catch((error) => {
    if (!operation.current()) return false;
    // Keep the immutable snapshot and let either return control or timeline Retry restart all phases.
    const retryCurrent = operation.current;
    setTimelineReplacementRetry(timelineDataContextKey(), position.sessionId,
      () => startReadingRestoration(position, { historyPosition, consumeHistory }), retryCurrent);
    updateLoadMoreButton();
    throw error;
  }).finally(() => {
    if (state.readingRestoration === operation) {
      state.readingRestoration = null;
      updateLoadMoreButton();
    }
  });
  return operation.promise;
}

async function restoreReadingDetails(requests) {
  await Promise.all(requests.map(({ eventId, key, foldedCodeMode }) => {
    const event = currentTimelineEvent(eventId);
    return event && (state.detailPending[key] || ensureEventDetail(event, { foldedCodeMode }));
  }));
  return requests.map(({ key }) => state.detailErrors[key]).find(Boolean);
}

async function restoreReadingPosition(position, operation, { historyPosition = position, consumeHistory = true,
  historyCurrent = () => state.readingHistory.at(-1) === historyPosition, piNavigation = false, pageNavigation = false } = {}) {
  state.searchQuery = position.searchQuery;
  state.searchFilters = { ...position.searchFilters };
  state.layerId = position.layerId;
  state.profileId = position.profileId;
  state.profileDraft = cloneProfile(position.profileDraft);
  advancePresentationRevision('foldingPresentationRevision');
  preferenceStorage.setItem('sessionAnalyzer.profile', state.profileId);
  state.mainPresentationId = position.mainPresentationId;
  state.projectReturnContext = position.projectReturnContext;
  el.layerSelect.value = position.layerId;
  el.profileSelect.value = position.profileId;
  syncSearchInputValue();
  updateProfileApplicabilityUi();
  // Retry failures for the same representation saved at departure.
  for (const { key } of position.detailRequests) delete state.detailErrors[key];
  if (position.historyContext) {
    const current = () => (piNavigation || pageNavigation || state.readingRestoration === operation) && historyCurrent()
      && position.scope === readingScopeKey();
    operation.current = current;
    const opened = await openHistoryEvidence(position.historyContext.ref, {
      originalRef: position.historyContext.originalRef, preserveReadingHistory: true,
      displayOverrides: position.historyContext.displayOverrides, piNavigation,
    });
    if (current() && !opened && state.historyEvidence?.error) throw new Error(state.historyEvidence.error);
    operation.current = () => current() && opened?.current();
    if (!operation.current()) return false;
    const selected = currentTimelineEvent(position.selectedEventId);
    if (selected && ['inspector', 'rawRefs'].includes(position.detailView.type)) {
      if (position.detailView.type === 'rawRefs') await showRaw(selected, { replace: true, passive: true });
      else showInspector(selected, { replace: true, passive: true, mobileView: 'events' });
    } else resetDetailPane();
    if (!operation.current()) return false;
    const detailFailure = await restoreReadingDetails(position.detailRequests);
    if (!operation.current()) return false;
    if (detailFailure) throw Object.assign(new Error(detailFailure.message), detailFailure);
    setMobileView(position.mobileView, { scroll: false });
    restoreHistoryContextViewport(position.historyContext.viewport);
    el.detail.querySelectorAll('details').forEach((node, index) => { node.open = position.inspectorOpenDetails[index] ?? node.open; });
    el.detail.closest('.detailPane').scrollTop = position.detailScrollTop;
    restoreCollaborationActionFocus(position.returnFocus);
    if (consumeHistory) state.readingHistory.pop();
    if (!state.readingHistory.length) document.querySelectorAll('[data-reading-back]').forEach((button) => button.remove());
    renderHistoryEvidence();
    if (staticTransport && !piNavigation && !pageNavigation) {
      replaceStaticPageFragment(`#ref=${encodeURIComponent(position.historyContext.ref)}`);
    }
    return true;
  }
  const navigationId = state.readingNavigationId + 1;
  let selectionIntentId = state.eventSelectionIntentId;
  let searchKey;
  const current = () => navigationId === state.readingNavigationId && position.scope === readingScopeKey()
    && historyCurrent()
    && selectionIntentId === state.eventSelectionIntentId
    && searchKey === searchTargetKey() && position.mainPresentationId === state.mainPresentationId
    && state.selectedSessionId === position.sessionId && activeLayerId() === position.layerId
    && state.searchScope === 'session' && state.searchQuery === position.searchQuery
    && JSON.stringify(state.searchFilters) === JSON.stringify(position.searchFilters);
  operation.current = current;
  const loading = selectSession(position.sessionId, { mobileView: 'events', preserveReadingHistory: true, settleRequests: true, piNavigation });
  searchKey = searchTargetKey();
  await loading;
  if (!current()) return false;
  if (position.offset > state.offset && !await loadTimelineThroughIndex(position.offset - 1)) return false;
  if (!current()) return false;
  resetSearchTransientExpansions();
  position.searchTransientEventIds.forEach(addSearchTransientExpansion);
  state.trajectoryPresentationState = structuredClone(position.trajectory);
  state.navigationCategoryId = position.navigationCategoryId;
  state.navigationCategoryManualId = position.navigationCategoryManualId;
  renderTimeline();
  if (position.selectedEventId) {
    const selection = navigateToLayerEvent(position.layerId, position.selectedEventId, {
      scroll: false,
      settleInspector: true,
      ...(position.temporaryEventReveal?.eventId === position.selectedEventId
        ? { sourceEventId: position.temporaryEventReveal.sourceEventId } : {}),
    });
    selectionIntentId = state.eventSelectionIntentId;
    const selected = await selection;
    if (!current()) return false;
    if (!selected) throw new Error(t('readingTargetUnavailable'));
    if (position.detailView.type === 'rawRefs') {
      const raw = showRaw(currentSelectedEvent(), { replace: true, updateEventLink: false });
      selectionIntentId = state.eventSelectionIntentId;
      await raw;
      if (!current()) return false;
    } else if (position.detailView.type !== 'inspector') {
      closeDetailView();
      selectionIntentId = state.eventSelectionIntentId;
    }
  }
  setNavigationEventReveal(position.navigationEventReveal);
  const detailFailure = await restoreReadingDetails(position.detailRequests);
  if (!current()) return false;
  if (detailFailure) throw Object.assign(new Error(detailFailure.message), detailFailure);
  // Detail arrival can change card heights. Restore the viewport after those details settle.
  state.trajectoryPresentationState = structuredClone(position.trajectory);
  renderTimeline();
  // Hidden mobile panes have no useful geometry; expose the saved surface first.
  setMobileView(position.mobileView, { scroll: false });
  await new Promise((resolve) => requestAnimationFrame(resolve));
  if (!current()) return false;
  // Commit only after all required data and DOM work settles. No await after consuming the snapshot.
  if (consumeHistory) state.readingHistory.pop();
  if (state.readingRestoration === operation) state.readingRestoration = null;
  updateLoadMoreButton();
  if (!state.readingHistory.length) {
    document.querySelectorAll('[data-reading-back]').forEach((button) => button.remove());
  }
  for (const item of position.openDetails) {
    const node = el.timeline.querySelector(`.event[data-event-id="${CSS.escape(item.eventId)}"]`);
    node?.querySelectorAll('details').forEach((detail, index) => { detail.open = item.open[index] ?? detail.open; });
  }
  el.detail.querySelectorAll('details').forEach((detail, index) => { detail.open = position.inspectorOpenDetails[index] ?? detail.open; });
  el.sessionHeader.querySelectorAll('details').forEach((detail, index) => { detail.open = position.headerOpenDetails[index] ?? detail.open; });
  const pane = el.timeline.closest('.timelinePane');
  const viewportIsMobile = window.matchMedia('(max-width: 760px)').matches;
  const anchor = position.anchorId ? el.timeline.querySelector(`.event[data-event-id="${CSS.escape(position.anchorId)}"]`) : null;
  const usableAnchor = anchor?.getClientRects().length && viewportIsMobile === position.viewportIsMobile;
  pane.scrollTop = usableAnchor && !viewportIsMobile
    ? pane.scrollTop + anchor.getBoundingClientRect().top - pane.getBoundingClientRect().top - position.anchorOffset
    : position.scrollTop;
  state.timelineLastScrollTop = pane.scrollTop;
  el.detail.closest('.detailPane').scrollTop = position.detailScrollTop;
  if (viewportIsMobile) {
    window.scrollTo({
      top: usableAnchor && position.mobileView === 'events'
        ? window.scrollY + anchor.getBoundingClientRect().top - position.anchorOffset
        : position.documentScrollTop,
      left: position.documentScrollLeft,
      behavior: 'instant',
    });
  }
  const restoredAction = restoreCollaborationActionFocus(position.returnFocus);
  // Rich names can change the height of preceding cards as they settle. Keep
  // the actual originating action at its saved offset when it still exists.
  if (restoredAction?.getClientRects().length && position.collaborationOffset != null
      && viewportIsMobile === position.viewportIsMobile) {
    const delta = restoredAction.getBoundingClientRect().top
      - (viewportIsMobile ? 0 : pane.getBoundingClientRect().top) - position.collaborationOffset;
    if (viewportIsMobile) window.scrollBy({ top: delta, behavior: 'instant' });
    else pane.scrollTop += delta;
    state.timelineLastScrollTop = pane.scrollTop;
  }
  if (!pageNavigation && !piNavigation) {
    const restoredEvent = currentSelectedEvent();
    if (restoredEvent) syncStaticEventLink(restoredEvent);
    else clearStaticEventLink();
  }
  return true;
}

function restoreDeferredAnalysis() {
  if (!state.deferredAnalysis || historyExcerptActive() || state.searchScope !== 'session' || !state.selectedSessionId) return;
  const context = JSON.stringify([readingScopeKey(), state.selectedSessionId, state.locale]);
  if (state.deferredAnalysisRequest?.context === context) return;
  const request = { context };
  state.deferredAnalysisRequest = request;
  const promise = loadAnalysis(state.selectedSessionId);
  trackReturnRetry('analysis', promise);
  const requestId = state.analysisRequestId;
  promise.catch((error) => {
    if (isIntentionalAbort(error) || requestId !== state.analysisRequestId || state.searchScope !== 'session'
        || context !== JSON.stringify([readingScopeKey(), state.selectedSessionId, state.locale])) return;
    showPanelFailure('analysis', error);
  }).finally(() => {
    if (state.deferredAnalysisRequest === request) state.deferredAnalysisRequest = null;
  });
}

// A local retry can discover that the previously blocked source changed.
function showPanelFailure(part, error) {
  if (isIndexedSourceStaleError(error) && state.searchScope === 'session') {
    delete state.readErrors[part];
    handleSessionLoadError(error, state.readingNavigationId, 'events');
    return;
  }
  if (part === 'analysis') {
    showAnalysisRetry(error);
    if (!isSourceReadFailure(error) && !state.readErrors.analysis) return;
  }
  error.readOwner = part;
  showError(error);
}

function showAnalysisRetry(error) {
  state.deferredAnalysis = true;
  const message = error?.code === 'INDEXED_SOURCE_UNAVAILABLE' ? readFailureMessage(error) : t('historyAnalysisFailed');
  el.analysisPanel.innerHTML = `<p role="status">${escapeHtml(message)} <button type="button" class="smallBtn" data-analysis-retry>${escapeHtml(t('retryAnalysis'))}</button></p>`;
}

function resumeDeferredReads() {
  restoreDeferredAnalysis();
  resumeFileSuggestions();
}

// `required` statistics, as in a reading return, fail with the load they belong to.
async function loadAnalysis(sessionId, timelineIsCurrent = null, required = false) {
  const requestId = state.analysisRequestId + 1;
  const requestLocale = state.locale;
  const requestScope = state.searchScope;
  state.analysisRequestId = requestId;
  const requestContext = JSON.stringify([sessionId, requestScope, requestLocale]);
  const owner = requestOwners.analysis.start(requestContext);
  const isCurrent = () => requestId === state.analysisRequestId
    && sessionId === state.selectedSessionId
    && requestScope === state.searchScope
    && state.searchScope === 'session'
    && requestLocale === state.locale;
  let analysis;
  let deferred = false;
  try {
    analysis = await api(`/api/sessions/${encodeURIComponent(sessionId)}/analysis`, { signal: owner.controller.signal });
  } catch (error) {
    if (isIntentionalAbort(error)) return;
    // Other statistics alone do not end the load, unless their source cannot be read.
    if (!timelineIsCurrent || (timelineIsCurrent() && (required || isSourceReadFailure(error)))) {
      if (required && isCurrent()) {
        showAnalysisRetry(error);
        error.readOwner = 'analysis';
      }
      throw error;
    }
    deferred = true;
  } finally {
    requestOwners.analysis.finish(owner);
  }
  if (!isCurrent()) return;
  if (deferred) {
    // The Timeline may already be visible. Otherwise its commit resumes analysis.
    el.analysisPanel.replaceChildren();
    state.deferredAnalysis = true;
    if (state.timelineDataContext === timelineDataContextKey()) restoreDeferredAnalysis();
    return;
  }
  state.deferredAnalysis = false;
  endReadError('analysis');
  const planCount = analysis.counts.planEvents ?? analysis.counts.planArtifacts;
  const issueCount = analysis.counts.issueEvents ?? analysis.counts.failedCommands;
  el.analysisPanel.innerHTML = [
    metric(t('metricTurns'), analysis.counts.turns),
    metric(t('metricMessages'), analysis.counts.messages, { action: 'profile', value: 'conversation', label: t('switchToConversationProfile') }),
    metric(t('metricIssues'), issueCount, { action: 'profile', value: 'debug', label: t('switchToIssueProfile') }),
    metric(t('metricFiles'), analysis.patchedFiles.length, { action: 'profile', value: 'changes', label: t('switchToChangesProfile') }),
    metric(t('metricProtocol'), analysis.counts.protocol, { action: 'layer', value: 'protocol', label: t('switchToProtocolLayer') }),
    metric(t('metricPlans'), planCount, { action: 'profile', value: 'planning', label: t('switchToPlanningProfile') }),
  ].join('');
}

function isMetricActionActive(action) {
  if (!action) return false;
  if (action.action === 'profile' && !profileAppliesToActiveLayer()) return false;
  if (action.action === 'profile') return state.profileId === action.value;
  if (action.action === 'layer') return activeLayerId() === action.value;
  return false;
}

function metric(label, value, action = null) {
  const hasValue = Number(value) > 0;
  const disabledProfileAction = action?.action === 'profile' && !profileAppliesToActiveLayer() && hasValue;
  const isActionable = action && hasValue && !disabledProfileAction;
  const actionLabel = disabledProfileAction
    ? t('metricShortcutMainOnly', { label })
    : (action?.label ? t('metricActionCount', { action: action.label, value, label }) : '');
  const actionAttrs = isActionable
    ? ` role="button" tabindex="0" aria-pressed="${isMetricActionActive(action) ? 'true' : 'false'}" aria-label="${escapeHtml(actionLabel)}" title="${escapeHtml(actionLabel)}" data-metric-action="${escapeHtml(action.action)}" data-metric-value="${escapeHtml(action.value)}"`
    : (disabledProfileAction ? ` aria-disabled="true" title="${escapeHtml(actionLabel)}"` : '');
  const classes = [
    'metric',
    isActionable ? 'filterable' : '',
    disabledProfileAction ? 'disabled' : '',
    isActionable && isMetricActionActive(action) ? 'active' : '',
  ].filter(Boolean).join(' ');
  return `<div class="${classes}"${actionAttrs}><strong>${escapeHtml(value)}</strong><span>${escapeHtml(label)}</span></div>`;
}

function syncMetricAction(metricEl) {
  const action = {
    action: metricEl.dataset.metricAction,
    value: metricEl.dataset.metricValue,
  };
  const active = isMetricActionActive(action);
  metricEl.classList.toggle('active', active);
  metricEl.setAttribute('aria-pressed', active ? 'true' : 'false');
}

function updateMetricActionStates() {
  el.analysisPanel?.querySelectorAll('[data-metric-action]').forEach(syncMetricAction);
}

async function applyMetricAction(metricEl) {
  const action = metricEl.dataset.metricAction;
  if (action === 'profile' && !profileAppliesToActiveLayer()) return;
  if (action === 'profile') {
    const targetProfileId = metricEl.dataset.metricValue;
    if (state.profileId === targetProfileId) {
      const previousProfileId = state.profiles.some((profile) => profile.id === state.previousProfileBeforeMetric && profile.id !== targetProfileId)
        ? state.previousProfileBeforeMetric
        : 'narrative';
      if (await changeProfile(previousProfileId)) {
        state.previousProfileBeforeMetric = '';
        pulseTopbarControlGroup(el.topbarFoldGroup);
      }
      updateMetricActionStates();
      return;
    }
    const previousProfileId = state.profileId;
    if (await changeProfile(targetProfileId)) {
      state.previousProfileBeforeMetric = previousProfileId;
      pulseTopbarControlGroup(el.topbarFoldGroup);
    }
    updateMetricActionStates();
    return;
  }
  if (action === 'layer') {
    await applyMetricLayer(metricEl.dataset.metricValue);
  }
}

async function applyMetricLayer(targetLayerId) {
  const currentLayerId = activeLayerId();
  if (currentLayerId === targetLayerId) {
    const previousLayerId = ['main', 'protocol', 'raw'].includes(state.previousLayerBeforeProtocol) && state.previousLayerBeforeProtocol !== targetLayerId
      ? state.previousLayerBeforeProtocol
      : 'main';
    await changeLayer(previousLayerId);
    state.previousLayerBeforeProtocol = '';
    pulseTopbarControlGroup(el.topbarLayerGroup);
    return;
  }
  state.previousLayerBeforeProtocol = currentLayerId;
  await changeLayer(targetLayerId);
  pulseTopbarControlGroup(el.topbarLayerGroup);
}

function trajectoryStateForCurrentContext() {
  const context = timelineDataContextKey();
  if (state.trajectoryPresentationState.context !== context) {
    state.trajectoryPresentationState = {
      context,
      expandedGroupIds: new Set(),
      zoom: 1,
      scrollLeft: 0,
    };
  }
  return state.trajectoryPresentationState;
}

async function changeMainPresentation(presentationId) {
  if (!['timeline', 'trajectory'].includes(presentationId)
      || activeLayerId() !== 'main'
      || state.searchScope !== 'session'
      || !state.selectedSessionId
      || rememberedMainPresentationId() === presentationId) return false;
  if (historyExcerptActive()) {
    const operation = await runHistoryAction('continue', continueHistoryReading);
    if (!operation?.current()) return false;
  }
  const evidenceSelection = historyContextCurrent() && state.selectedEventId;
  leaveHistoryEvidence();
  if (evidenceSelection) {
    setNavigationEventReveal({ sessionId: state.selectedSessionId, layerId: 'main', eventId: evidenceSelection });
  }
  clearContextReveal({ render: false });
  state.timelineScrollIntentId += 1;
  state.mainPresentationId = presentationId;
  syncMainPresentationUi();
  renderTimeline();
  updateSelectedTimelineEvent();
  if (state.detailView.type === 'inspector') {
    const item = eventForDetailView();
    if (item) renderInspectorPresentation(item, { navigationPending: currentNavigationPending() });
  }
  if (state.selectedEventId) {
    scrollToTimelineEvent(state.selectedEventId, { behavior: 'auto' });
  }
  return true;
}

async function changeLayer(layerId, options = {}) {
  leaveHistoryEvidence();
  if (!['main', 'protocol', 'raw'].includes(layerId)) return;
  const restoreFocusAfterChange = options.restoreFocus !== false;
  const focusAnchor = restoreFocusAfterChange && state.searchScope === 'session'
    ? captureFocusAnchor()
    : { hadSelection: false };
  if (focusAnchor.hadSelection || isSelectedEventDetailView()) resetDetailPane();
  clearContextReveal({ render: false });
  clearNavigationEventReveal();
  resetSearchTransientExpansions();
  state.layerId = layerId;
  if (layerId !== 'main' && state.searchFilters.codeModeRequest) {
    state.searchFilters = { ...state.searchFilters, codeModeRequest: '' };
  }
  el.layerSelect.value = state.layerId;
  syncMainPresentationUi();
  state.searchStructureKey = structuredSearchKey();
  beginProjectSearchPendingTransition();
  beginSearchTargetContextTransition();
  preferenceStorage.setItem('sessionAnalyzer.layer', state.layerId);
  syncSearchAssistControls();
  renderSearchAssistChips();
  syncTopbarReadingControls();
  if (state.detailView.type === 'profileRules') renderProfileRulesPane();
  // Capture the destination before waiting; a later Session/filter/event choice wins.
  const current = captureFocusRestoreGuard();
  try {
    await Promise.all([
      refreshActiveSearch({ structural: true, transitionKind: 'focus-restore' }),
      refreshFileSuggestions(),
    ]);
  } catch (error) {
    if (!current() || isIntentionalAbort(error)) return;
    throw error;
  }
  if (restoreFocusAfterChange && focusAnchor.hadSelection) await restoreFocus(focusAnchor, { current });
  updateMetricActionStates();
}

function updateLoadMoreButton() {
  if (!el.loadMoreBtn) return;
  el.loadMoreBtn.hidden = Boolean(state.sessionReadError?.loadFailed);
  const readingPending = state.readingRestoration?.current();
  const replacementRetry = currentTimelineReplacementRetry();
  const hasMore = !historyExcerptActive() && (Boolean(replacementRetry) || state.offset < state.timelineTotal);
  el.loadMoreBtn.disabled = !state.selectedSessionId || state.timelineLoading || readingPending || !hasMore;
  if (state.timelineLoading || readingPending) {
    el.loadMoreBtn.textContent = t('loading');
  } else if (replacementRetry) {
    el.loadMoreBtn.textContent = t('retryTimeline');
  } else {
    el.loadMoreBtn.textContent = hasMore
      ? t('loadMoreCount', { loaded: state.offset, total: state.timelineTotal })
      : t('loadedCount', { loaded: state.offset });
  }
}

function paginationIntent(kind) {
  return paginationIntents.createIntent(kind);
}

function currentTimelineReplacementRetry() {
  const retry = state.timelineReplacementRetry;
  if (!retry) return null;
  if (retry.sessionId === state.selectedSessionId && retry.requestContext === timelineDataContextKey()
      && (!retry.isCurrent || retry.isCurrent())) {
    return retry;
  }
  state.timelineReplacementRetry = null;
  return null;
}

function setTimelineReplacementRetry(requestContext, sessionId, retry, isCurrent = null) {
  if (sessionId !== state.selectedSessionId || requestContext !== timelineDataContextKey()) return;
  state.timelineReplacementRetry = { requestContext, sessionId, retry, isCurrent };
}

function retryTimelineReplacement() {
  const retry = currentTimelineReplacementRetry();
  if (!retry || state.timelineLoading) return Promise.resolve(false);
  return retry.retry();
}

function beginTimelineReplacement(requestContext) {
  clearContextReveal({ render: false });
  clearTimelineUserPaginationIntent();
  state.timelineReplacementRetry = null;
  state.timelineSearchBatchGeneration += 1;
  if (state.searchTargetPreload.pending) {
    state.searchTargetPreload.pending = false;
    state.searchTargetPreload.ownerId = 0;
  }
  recordTimelineEventState(requestContext);
  const epoch = paginationIntents.beginReplacement(requestContext);
  return epoch;
}

function beginTimelineSearchBatchInvocation(kind, searchKey) {
  return Object.freeze({
    id: state.timelineSearchBatchInvocationId += 1,
    generation: state.timelineSearchBatchGeneration,
    kind,
    searchKey,
  });
}

function timelineSearchBatchInvocationIsCurrent(invocation) {
  return Boolean(invocation)
    && invocation.id === state.timelineSearchBatchInvocationId
    && invocation.generation === state.timelineSearchBatchGeneration
    && invocation.searchKey === searchTargetPreloadKey();
}

function timelineSearchBatchOutcomeIsCurrent(outcome, invocation) {
  return Boolean(outcome)
    && outcome.stale !== true
    && outcome.invocationId === invocation.id
    && outcome.generation === invocation.generation
    && timelineSearchBatchInvocationIsCurrent(invocation);
}

function timelineSearchBatchIdentity(requestId, requestOwnerId) {
  return {
    selectedSessionId: state.selectedSessionId,
    timelineContext: timelineDataContextKey(),
    committedTimelineContext: state.timelineDataContext,
    searchKey: searchTargetPreloadKey(),
    indexRevision: state.indexRevision,
    requestId,
    requestOwnerId,
    batchGeneration: state.timelineSearchBatchGeneration,
    batchInvocationId: state.timelineSearchBatchInvocationId,
  };
}

function timelineSearchBatchIsCurrent(batch, owner, requestId) {
  return requestOwners.timeline.isCurrent(owner)
    && requestId === state.timelineRequestId
    && state.timelineDataContext === batch.identity.timelineContext
    && timelineSearchBatchIdentityMatches(
      batch,
      timelineSearchBatchIdentity(requestId, owner.id),
    );
}

function timelineSearchBatchOutcome(invocation, values) {
  return {
    invocationId: invocation.id,
    generation: invocation.generation,
    ...values,
  };
}

function retireStaleTimelineSearchBatch(batch, invocation) {
  retireTimelineSearchBatch(batch);
  return timelineSearchBatchOutcome(invocation, {
    started: true,
    stale: true,
    published: false,
    decision: null,
  });
}

function publishTimelineSearchBatch(batch, owner, requestId) {
  if (!timelineSearchBatchIsCurrent(batch, owner, requestId)) return false;
  const snapshot = timelineSearchBatchSnapshot(batch);
  if (state.offset !== snapshot.baseOffset || state.currentEvents.length !== snapshot.baseOffset) {
    return false;
  }
  const publication = takeTimelineSearchBatchPublication(
    batch,
    timelineSearchBatchIdentity(requestId, owner.id),
  );
  const appendBoundary = captureTimelineAppendBoundary(snapshot.baseOffset);
  commitTimelineEventAppend(publication.events);
  if (state.temporaryEventReveal
      && hasCanonicalTimelineEvent(state.temporaryEventReveal.event.id)) {
    setTemporaryEventReveal(null);
  }
  state.timelineTotal = publication.metadata.total;
  state.timelineSearchMatchCount = publication.metadata.searchMatchCount || 0;
  state.timelineSearchEventCount = publication.metadata.searchEventCount || 0;
  state.sessionEventKinds = publication.metadata.eventKinds;
  state.sessionCodeModeRequests = Array.isArray(publication.metadata.codeModeRequests)
    ? publication.metadata.codeModeRequests
    : [];
  syncSearchAssistControls();
  if (state.detailView.type === 'profileRules') {
    renderProfileRulesPane({ preserveTimelinePresentation: true, refreshSearch: false });
  }
  presentCommittedTimelineAppend(appendBoundary, publication.events);
  convergeSelectedEventDetailView({ refreshedHitState: true });
  paginationIntents.commitReplacement();
  renderResultSummary();
  return true;
}

async function loadTimelineSearchBatch(options) {
  const outcome = (values) => timelineSearchBatchOutcome(options.invocation, values);
  if (!timelineSearchBatchInvocationIsCurrent(options.invocation)) {
    return outcome({ started: false, stale: true, published: false, decision: null });
  }
  if (!state.selectedSessionId || state.timelineLoading) {
    return outcome({ started: false, stale: false, published: false, decision: null });
  }
  if (!paginationIntents.claim(options.paginationIntent)) {
    return outcome({ started: false, stale: false, published: false, decision: null });
  }
  const sessionId = state.selectedSessionId;
  const requestContext = timelineDataContextKey();
  if (state.timelineDataContext !== requestContext || options.searchKey !== searchTargetPreloadKey()) {
    return outcome({ started: false, stale: true, published: false, decision: null });
  }
  const requestId = state.timelineRequestId + 1;
  state.timelineRequestId = requestId;
  const owner = requestOwners.timeline.start(requestContext);
  let batch;
  state.timelineLoading = true;
  updateLoadMoreButton();
  try {
    batch = createTimelineSearchBatch({
      kind: options.kind,
      identity: timelineSearchBatchIdentity(requestId, owner.id),
      baseOffset: state.offset,
      baseTimelineTotal: state.timelineTotal,
      navigationDirection: options.navigationDirection,
      consumedPreloadAttempts: options.consumedPreloadAttempts,
      preloadMaxAttempts: SEARCH_TARGET_PRELOAD_MAX_PAGES,
      preloadMinTargetCount: SEARCH_TARGET_PRELOAD_MIN,
      knownTargetOwnerIds: options.knownTargetOwnerIds || [],
      priorLoadMoreExhausted: options.priorLoadMoreExhausted,
    });
    while (true) {
      if (!timelineSearchBatchIsCurrent(batch, owner, requestId)) {
        return retireStaleTimelineSearchBatch(batch, options.invocation);
      }
      const attempt = beginTimelineSearchBatchAttempt(batch);
      if (!attempt.started) {
        return outcome({
          started: false,
          stale: false,
          published: false,
          decision: attempt.decision,
        });
      }
      if (batch.kind === SEARCH_BATCH_KINDS.PRELOAD
          && state.searchTargetPreload.key === options.searchKey) {
        state.searchTargetPreload.pages = attempt.attemptsConsumed;
      }

      let decision;
      try {
        const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}/timeline${currentQuery({
          offset: attempt.offset,
          limit: state.limit,
        })}`, { signal: owner.controller.signal });
        if (!timelineSearchBatchIsCurrent(batch, owner, requestId)) {
          return retireStaleTimelineSearchBatch(batch, options.invocation);
        }
        const additionsById = timelineEventStateApi.validateTimelineEventAdditions(
          data.events,
          [state.currentEventsById, batch.acceptedById],
        );
        decision = acceptTimelineSearchBatchPage(batch, {
          events: data.events,
          additionsById,
          metadata: {
            total: data.total,
            searchMatchCount: data.searchMatchCount,
            searchEventCount: data.searchEventCount,
            eventKinds: data.eventKinds,
            codeModeRequests: data.codeModeRequests,
          },
        });
      } catch (error) {
        if (isIntentionalAbort(error) || !timelineSearchBatchIsCurrent(batch, owner, requestId)) {
          return retireStaleTimelineSearchBatch(batch, options.invocation);
        }
        const failure = failTimelineSearchBatchAttempt(batch);
        let published = false;
        let successor = null;
        if (failure.flush) {
          published = publishTimelineSearchBatch(batch, owner, requestId);
          if (!published) return retireStaleTimelineSearchBatch(batch, options.invocation);
          if (batch.kind === SEARCH_BATCH_KINDS.PRELOAD && failure.continueAfterError) {
            successor = takeTimelineSearchPreloadSuccessor(
              batch,
              timelineSearchBatchIdentity(requestId, owner.id),
            );
          }
        }
        if (batch.kind !== SEARCH_BATCH_KINDS.PRELOAD) throw error;
        showError(error);
        if (failure.continueAfterError) {
          successor ||= batch;
          if (timelineSearchBatchIsCurrent(successor, owner, requestId)) {
            batch = successor;
            continue;
          }
        }
        return outcome({
          started: true,
          stale: false,
          published,
          decision: failure,
        });
      }

      if (decision.action === 'continue') continue;
      let published = false;
      if (decision.flush) {
        published = publishTimelineSearchBatch(batch, owner, requestId);
        if (!published) return retireStaleTimelineSearchBatch(batch, options.invocation);
      }
      return outcome({
        started: true,
        stale: false,
        published,
        decision,
      });
    }
  } finally {
    const currentOwner = requestOwners.timeline.finish(owner);
    if (currentOwner && requestId === state.timelineRequestId) {
      state.timelineLoading = false;
      updateLoadMoreButton();
    }
  }
}

async function loadTimeline(append, options = {}) {
  if (historyExcerptActive() && !options.preserveEvidence) leaveHistoryEvidence();
  if (!state.selectedSessionId) return false;
  if (append && state.timelineLoading) return false;
  if (append && !paginationIntents.claim(options.paginationIntent)) return false;
  if (!append && !options.preserveEvidence) setTemporaryEventReveal(null);
  const sessionId = state.selectedSessionId;
  const requestContext = timelineDataContextKey();
  if (append && state.timelineDataContext !== requestContext) return false;
  const appendOffset = append ? state.offset : 0;
  let appendBoundary = null;
  const selectedBeforeReplacement = append ? '' : state.selectedEventId;
  const replacementEpoch = append ? 0 : beginTimelineReplacement(requestContext);
  const requestId = state.timelineRequestId + 1;
  state.timelineRequestId = requestId;
  const owner = requestOwners.timeline.start(requestContext);
  state.timelineLoading = true;
  updateLoadMoreButton();
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}/timeline${currentQuery({
      offset: appendOffset,
      limit: state.limit,
    })}`, { signal: owner.controller.signal });
    if (!requestOwners.timeline.isCurrent(owner)
        || requestId !== state.timelineRequestId
        || sessionId !== state.selectedSessionId
        || requestContext !== timelineDataContextKey()) return false;
    if (append) {
      if (appendOffset !== state.offset || appendOffset !== state.currentEvents.length) return false;
      appendBoundary = historyExcerptActive() ? null : captureTimelineAppendBoundary(appendOffset);
      commitTimelineEventAppend(data.events);
    } else {
      commitTimelineEventReplacement(requestContext, data.events);
    }
    if (state.temporaryEventReveal
        && hasCanonicalTimelineEvent(state.temporaryEventReveal.event.id)) {
      setTemporaryEventReveal(null);
    }
    state.timelineTotal = data.total;
    state.timelineSearchMatchCount = data.searchMatchCount || 0;
    state.timelineSearchEventCount = data.searchEventCount || 0;
    state.sessionEventKinds = data.eventKinds;
    state.sessionCodeModeRequests = Array.isArray(data.codeModeRequests) ? data.codeModeRequests : [];
    syncSearchAssistControls();
    if (state.detailView.type === 'profileRules') {
      renderProfileRulesPane(append
        ? { preserveTimelinePresentation: true, refreshSearch: false }
        : {});
    }
    if (!historyExcerptActive()) {
      // A reading return reports a failed part only after all parts settle.
      if (!options.settleRequests) resumeDeferredReads();
      if (append) presentCommittedTimelineAppend(appendBoundary, data.events);
      else renderTimeline();
      convergeSelectedEventDetailView({ refreshedHitState: true });
    }
    if (!append && options.viewportPolicy === 'structured-filter') {
      const selected = selectedBeforeReplacement
        ? canonicalTimelineEvent(selectedBeforeReplacement)
        : null;
      if (selected) scrollToTimelineEvent(selected.id, { behavior: 'auto' });
      else resetTimelineScroll();
    } else if (!append && !options.keepScroll) {
      resetTimelineScroll();
    }
    if (append) paginationIntents.commitReplacement();
    else paginationIntents.commitReplacement(replacementEpoch);
    renderResultSummary();
    if (options.allowSearchTargetPreload !== false) maybePreloadSearchTargets();
    return true;
  } catch (error) {
    if (isIntentionalAbort(error)) return false;
    if (requestOwners.timeline.isCurrent(owner)
        && requestId === state.timelineRequestId
        && sessionId === state.selectedSessionId
        && requestContext === timelineDataContextKey()) {
      if (!append) {
        const retryOptions = {
          preserveEvidence: options.preserveEvidence,
          keepScroll: options.keepScroll,
          viewportPolicy: options.viewportPolicy,
          allowSearchTargetPreload: options.allowSearchTargetPreload,
        };
        setTimelineReplacementRetry(requestContext, sessionId, options.retry || (() => loadTimeline(false, retryOptions)));
      }
      showSessionReadError(error);
    }
    throw error;
  } finally {
    const currentOwner = requestOwners.timeline.finish(owner);
    if (currentOwner && requestId === state.timelineRequestId) {
      state.timelineLoading = false;
      updateLoadMoreButton();
      if (options.allowSearchTargetPreload !== false) maybePreloadSearchTargets();
    }
  }
}

async function loadTimelineThroughIndex(timelineIndex, retry = () => loadTimelineThroughIndex(timelineIndex)) {
  if (!state.selectedSessionId || state.searchScope !== 'session') return false;
  const sessionId = state.selectedSessionId;
  const requestContext = timelineDataContextKey();
  const replacementEpoch = beginTimelineReplacement(requestContext);
  const requiredCount = Math.max(1, Number(timelineIndex || 0) + 1);
  const requestId = state.timelineRequestId + 1;
  state.timelineRequestId = requestId;
  const owner = requestOwners.timeline.start(requestContext);
  state.timelineLoading = true;
  updateLoadMoreButton();
  try {
    const events = [];
    let total = 0;
    let searchMatchCount = 0;
    let searchEventCount = 0;
    let eventKinds = null;
    let codeModeRequests = null;
    while (events.length < requiredCount) {
      const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}/timeline${currentQuery({
        offset: events.length,
        limit: Math.min(500, requiredCount - events.length),
      })}`, { signal: owner.controller.signal });
      if (!requestOwners.timeline.isCurrent(owner)
          || requestId !== state.timelineRequestId
          || sessionId !== state.selectedSessionId
          || state.searchScope !== 'session'
          || requestContext !== timelineDataContextKey()) return false;
      total = data.total;
      searchMatchCount = data.searchMatchCount || 0;
      searchEventCount = data.searchEventCount || 0;
      eventKinds = data.eventKinds;
      codeModeRequests = data.codeModeRequests;
      events.push(...data.events);
      if (!data.events.length || events.length >= total) break;
    }
    commitTimelineEventReplacement(requestContext, events);
    state.timelineTotal = total;
    state.timelineSearchMatchCount = searchMatchCount;
    state.timelineSearchEventCount = searchEventCount;
    state.sessionEventKinds = eventKinds || { main: [], protocol: [], raw: [] };
    state.sessionCodeModeRequests = Array.isArray(codeModeRequests) ? codeModeRequests : [];
    syncSearchAssistControls();
    resumeDeferredReads();
    renderTimeline();
    renderResultSummary();
    resetTimelineScroll();
    paginationIntents.commitReplacement(replacementEpoch);
    return true;
  } catch (error) {
    if (isIntentionalAbort(error)) return false;
    if (requestOwners.timeline.isCurrent(owner)
        && requestId === state.timelineRequestId
        && sessionId === state.selectedSessionId
        && requestContext === timelineDataContextKey()) {
      setTimelineReplacementRetry(requestContext, sessionId, retry);
      showSessionReadError(error);
    }
    throw error;
  } finally {
    const currentOwner = requestOwners.timeline.finish(owner);
    if (currentOwner && requestId === state.timelineRequestId) {
      state.timelineLoading = false;
      updateLoadMoreButton();
    }
  }
}

async function refreshTimelineFindState(options = {}) {
  if (historyExcerptActive()) leaveHistoryEvidence();
  if (!state.selectedSessionId) return;
  const sessionId = state.selectedSessionId;
  const requestContext = timelineDataContextKey();
  const replacementEpoch = beginTimelineReplacement(requestContext);
  const targetCount = Math.max(state.currentEvents.length, state.offset, state.limit);
  if (!targetCount) {
    await loadTimeline(false, { keepScroll: true, ...options });
    return;
  }

  const requestId = state.timelineRequestId + 1;
  state.timelineRequestId = requestId;
  const owner = requestOwners.timeline.start(requestContext);
  state.timelineLoading = true;
  updateLoadMoreButton();
  try {
    const events = [];
    let total = 0;
    let searchMatchCount = 0;
    let searchEventCount = 0;
    let eventKinds = null;
    let codeModeRequests = null;
    while (events.length < targetCount) {
      const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}/timeline${currentQuery({
        offset: events.length,
        limit: Math.min(500, targetCount - events.length),
      })}`, { signal: owner.controller.signal });
      if (!requestOwners.timeline.isCurrent(owner)
          || requestId !== state.timelineRequestId
          || sessionId !== state.selectedSessionId
          || requestContext !== timelineDataContextKey()) return;
      total = data.total;
      searchMatchCount = data.searchMatchCount || 0;
      searchEventCount = data.searchEventCount || 0;
      eventKinds = data.eventKinds;
      codeModeRequests = data.codeModeRequests;
      events.push(...data.events);
      if (!data.events.length || events.length >= total) break;
    }
    const restoreAction = captureCollaborationRefreshFocus();
    commitTimelineEventReplacement(requestContext, events);
    state.timelineTotal = total;
    state.timelineSearchMatchCount = searchMatchCount;
    state.timelineSearchEventCount = searchEventCount;
    state.sessionEventKinds = eventKinds;
    state.sessionCodeModeRequests = Array.isArray(codeModeRequests) ? codeModeRequests : [];
    syncSearchAssistControls();
    if (state.detailView.type === 'profileRules') renderProfileRulesPane();
    renderTimeline();
    if (!convergeSelectedEventDetailView({ refreshedHitState: true })) refreshSearchSensitiveDetailView();
    restoreAction?.();
    resumeDeferredReads();
    renderResultSummary();
    paginationIntents.commitReplacement(replacementEpoch);
    maybePreloadSearchTargets();
  } catch (error) {
    if (isIntentionalAbort(error)) return false;
    if (requestOwners.timeline.isCurrent(owner)
        && requestId === state.timelineRequestId
        && sessionId === state.selectedSessionId
        && requestContext === timelineDataContextKey()) {
      const retryOptions = { ...options };
      setTimelineReplacementRetry(requestContext, sessionId, () => refreshTimelineFindState(retryOptions));
      showSessionReadError(error);
    }
    throw error;
  } finally {
    const currentOwner = requestOwners.timeline.finish(owner);
    if (currentOwner && requestId === state.timelineRequestId) {
      state.timelineLoading = false;
      updateLoadMoreButton();
      maybePreloadSearchTargets();
    }
  }
}

function naturalDisplayState(event) {
  const layer = activeLayerId();

  if (layer === 'protocol') {
    return event.kind === 'protocol' ? 'summary' : 'collapsed';
  }
  if (layer === 'raw') {
    return ['event_msg', 'response_item'].includes(event.recordType) ? 'collapsed' : 'summary';
  }

  const profile = { ...activeProfile(), rules: activeProfileRules() };
  return evaluateDisplayStateFromRules(event, profile?.rules || defaultRules());
}

function setNavigationEventReveal(nextReveal) {
  if (state.navigationEventReveal === nextReveal) return false;
  state.navigationEventReveal = nextReveal;
  advancePresentationRevision('navigationRevealRevision');
  return true;
}

function clearNavigationEventReveal(eventId = '') {
  if (!state.navigationEventReveal || (eventId && state.navigationEventReveal.eventId !== eventId)) return false;
  return setNavigationEventReveal(null);
}

function setTemporaryEventReveal(nextReveal) {
  if (state.temporaryEventReveal === nextReveal) return false;
  state.temporaryEventReveal = nextReveal;
  advancePresentationRevision('temporaryRevealRevision');
  return true;
}

function isNavigationEventRevealed(event) {
  const reveal = state.navigationEventReveal;
  return Boolean(reveal
    && reveal.sessionId === state.selectedSessionId
    && reveal.layerId === activeLayerId()
    && reveal.eventId === event.id);
}

function hasActiveStructuredEventFilter() {
  const search = currentSearchState();
  return Boolean(search.file || search.kind || search.status || search.codeModeRequest);
}

function displayState(event) {
  if (historyContextEvent(event.id)) return state.historyEvidence.displayOverrides[event.id] || 'summary';
  const reveal = state.navigationEventReveal;
  if (isNavigationEventRevealed(event)) return reveal.expandInline ? 'expanded' : 'summary';
  const override = persistedDisplayOverride(event.id);
  const nearby = reveal?.sessionId === state.selectedSessionId && reveal.layerId === activeLayerId()
    && reveal.nearbyIds?.includes(event.id);
  if (override) return nearby && override === 'hidden' ? 'collapsed' : override;
  if (currentSearchTransientExpansionIds().includes(event.id)) return 'expanded';
  const natural = naturalDisplayState(event);
  if (natural === 'hidden' && (nearby || (state.searchScope === 'session' && hasActiveStructuredEventFilter()))) {
    return 'collapsed';
  }
  return natural;
}

function foldedDisplayState(event) {
  const natural = naturalDisplayState(event);
  return ['summary', 'collapsed'].includes(natural) ? natural : 'collapsed';
}

function renderEventBody(event, display) {
  if (display !== 'expanded') return '';
  const key = detailKey(state.selectedSessionId, activeLayerId(), event.id);
  const detail = state.detailCache[key];
  const error = state.detailErrors[key];
  if (detail) {
    const preview = i18n.messagePreview(event, event.snippet || event.preview, state.locale) || event.label;
    return `<div class="eventBody">${renderTimelineSections(detail.timelineSections, preview)}${renderEventSearchSupplement(event)}</div>`;
  }
  if (error) {
    return `<div class="eventBody">${renderReadFailure(error, 'data-action')}${renderEventSearchSupplement(event)}</div>`;
  }
  const snippet = event.hasSearchHit && event.snippet
    ? `<div class="eventPreview eventLoadingSnippet">${escapeHtml(i18n.messagePreview(event, event.snippet, state.locale))}</div>`
    : '';
  return `<div class="eventBody">${snippet}<div class="notice info"><p>${escapeHtml(t('loadingStructuredDetail'))}</p></div></div>`;
}

function renderEventFooterActions(display) {
  if (display !== 'expanded') return '';
  const label = t('collapseEvent');
  return `<div class="eventFooterActions">
    <button class="eventCollapseBtn" type="button" data-action="toggle" aria-label="${label}" title="${label}">
      <svg class="eventCollapseIcon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M6 15l6-6 6 6"></path>
      </svg>
      <span class="srOnly">${label}</span>
    </button>
  </div>`;
}

function renderEnclosingOperationAffordance(event, display) {
  const parentId = navigationApi.enclosingOperationParentId(event);
  if (!parentId) return '';
  const relevant = navigationApi.shouldShowEnclosingOperationAffordance(
    event,
    display,
    currentSearchState(),
    state.selectedEventId,
  );
  const busy = state.contextRevealPending?.sourceEventId === event.id ? ' aria-busy="true"' : '';
  return `<button class="enclosingOperationAffordance" type="button" data-action="reveal-context-parent" data-context-parent-id="${escapeHtml(parentId)}"${relevant ? '' : ' hidden'}${busy}>${escapeHtml(t('viewEnclosingOperation'))}</button>`;
}

function renderContextRevealSlot(event) {
  if (!navigationApi.enclosingOperationParentId(event)) return '';
  return `<div class="contextRevealSlot" data-context-source-id="${escapeHtml(event.id)}" hidden></div>`;
}

function renderContextRevealRowContents(event) {
  const reveal = state.contextReveal;
  if (!reveal || reveal.sourceEventId !== event.id || !reveal.parentEvent) return '';
  const parent = reveal.parentEvent;
  const title = parent.label || kindLabel(parent.kind) || t('enclosingOperation');
  const preview = String(parent.preview || '').replace(/\s+/g, ' ').trim();
  return `<span class="contextRevealMarker" aria-hidden="true">↳</span>
    <span class="contextRevealText"><strong>${escapeHtml(t('enclosingOperation'))}</strong><span>${escapeHtml(title)}${preview && preview !== title ? ` · ${escapeHtml(preview)}` : ''}</span></span>
    <button class="contextRevealAction" type="button" data-action="inspect-context-parent" data-context-parent-id="${escapeHtml(parent.id)}">${escapeHtml(t('inspectEnclosingOperation'))}</button>`;
}

function syncContextRevealDom(slots = null) {
  if (!el.timeline) return;
  const reveal = state.contextReveal;
  const mountedSlots = slots || el.timeline.querySelectorAll('.contextRevealSlot');
  for (const slot of mountedSlots) {
    const active = Boolean(reveal && slot.dataset.contextSourceId === reveal.sourceEventId && reveal.parentEvent);
    slot.hidden = !active;
    slot.classList.toggle('contextRevealRow', active);
    slot.setAttribute('role', active ? 'note' : 'presentation');
    slot.replaceChildren();
    if (active) slot.innerHTML = renderContextRevealRowContents({ id: reveal.sourceEventId });
  }
}

function syncEnclosingOperationAffordances(articles = null) {
  if (!el.timeline) return;
  const search = currentSearchState();
  timelineEventStateApi.forEachIndexedTimelineCard(
    articles || el.timeline.querySelectorAll('.event[data-event-id]'),
    (eventId, purpose) => currentTimelineEvent(eventId, purpose),
    (article, item) => {
      const button = article.querySelector('[data-action="reveal-context-parent"]');
      if (!item || !button) return;
      const visible = navigationApi.shouldShowEnclosingOperationAffordance(
        item,
        displayState(item),
        search,
        state.selectedEventId,
      );
      button.hidden = !visible;
      button.setAttribute('aria-hidden', visible ? 'false' : 'true');
      button.toggleAttribute('disabled', state.contextRevealPending?.sourceEventId === item.id);
    },
    { purpose: 'enclosingAffordance' },
  );
}

function renderCodeModeCollapsedPreview(presentation, display) {
  const preview = presentation?.collapsedPreview;
  if (!preview) return '';
  const summaryClass = display === 'summary' ? ' codeModeSummaryPreview' : '';
  if (preview.kind === 'declared_sequence') {
    const items = (preview.items || []).map((item) => {
      const detail = item.detail ? `<span class="codeModeCollapsedPreviewDetail">${escapeHtml(item.detail)}</span>` : '';
      return `<span class="codeModeCollapsedPreviewItem"><span>${escapeHtml(item.label || '')}</span>${detail}</span>`;
    });
    const ordered = items.map((item, index) => (
      `${index ? '<span class="codeModeCollapsedPreviewArrow" aria-hidden="true">→</span>' : ''}${item}`
    ));
    if (preview.omittedCount > 0) {
      ordered.push(`<span class="codeModeCollapsedPreviewMore">+${escapeHtml(preview.omittedCount)}</span>`);
    }
    return `<div class="eventPreview codeModeCollapsedPreview codeModeDeclaredSequencePreview${summaryClass}"><span class="codeModeCollapsedPreviewLabel">${escapeHtml(preview.label || '')}</span><span class="codeModeDeclaredSequenceItems">${ordered.join('')}</span></div>`;
  }
  if (preview.kind === 'request_summary' && preview.text) {
    return `<div class="eventPreview codeModeCollapsedPreview codeModeRequestSummaryPreview${summaryClass}"><span class="codeModeCollapsedPreviewLabel">${escapeHtml(preview.label || '')}</span><span class="codeModeRequestSummaryText" dir="auto">${escapeHtml(preview.text)}</span></div>`;
  }
  if (preview.kind === 'source_excerpt' && preview.text) {
    if (display === 'summary') {
      const summaryLines = (Array.isArray(preview.summaryLines) && preview.summaryLines.length
        ? preview.summaryLines
        : [preview.text])
        .slice(0, 2)
        .map((line) => String(line || '').trim())
        .filter(Boolean);
      const lines = summaryLines
        .map((line) => `<span class="codeModeSummaryExcerptLine" dir="auto">${escapeHtml(line)}</span>`)
        .join('');
      const continuation = preview.hasMoreSource === true
        ? `<span class="codeModeSummaryExcerptContinuation"><span aria-hidden="true">…</span><span class="srOnly">${escapeHtml(t('codeModeSourceExcerptMore'))}</span></span>`
        : '';
      return `<div class="eventPreview codeModeCollapsedPreview codeModeSourceExcerptPreview${summaryClass}"><span class="codeModeCollapsedPreviewLabel">${escapeHtml(preview.label || '')}</span><span class="codeModeSummaryExcerptBody">${lines}${continuation}</span></div>`;
    }
    const excerpt = `<code class="codeModeSourceExcerpt">${escapeHtml(preview.text)}</code>`;
    return `<div class="eventPreview codeModeCollapsedPreview codeModeSourceExcerptPreview${summaryClass}"><span class="codeModeCollapsedPreviewLabel">${escapeHtml(preview.label || '')}</span>${excerpt}</div>`;
  }
  return '';
}

function renderCacheUsagePreview(event) {
  const usage = cacheUsageFact(event);
  if (!usage) return '';
  const parts = [
    { label: t('cacheInput'), value: formatCompactCacheNumber(usage.inputTokens) },
    {
      label: t('cacheCached'),
      value: `${formatCompactCacheNumber(usage.cachedInputTokens)}${Number.isSafeInteger(usage.reuseBasisPoints) ? ` (${formatCacheReuseBasisPoints(usage.reuseBasisPoints)})` : ''}`,
    },
    Number.isSafeInteger(usage.outputTokens)
      ? { label: t('cacheOutput'), value: formatCompactCacheNumber(usage.outputTokens) }
      : null,
  ].filter((part) => part?.value);
  const body = parts.map((part) => (
    `<span class="cacheUsageMetric"><span>${escapeHtml(part.label)}</span> <strong>${escapeHtml(part.value)}</strong></span>`
  )).join('<span class="cacheUsageSeparator" aria-hidden="true">·</span>');
  return body ? `<div class="eventPreview cacheUsagePreview">${body}</div>` : '';
}

function renderCacheDiscontinuityContext(event) {
  const usage = cacheUsageFact(event);
  const discontinuity = usage?.discontinuity;
  if (!discontinuity) return '';
  const parts = [];
  const elapsed = formatCacheElapsed(discontinuity.elapsedMs);
  if (elapsed) parts.push(t('cacheDiscontinuityAfter', { elapsed }));
  const previous = formatCompactCacheNumber(discontinuity.previousCachedInputTokens);
  const current = formatCompactCacheNumber(usage.cachedInputTokens);
  if (previous && current) {
    parts.push(t('cacheDiscontinuityCachedChange', { previous, current }));
  }
  return parts.length
    ? `<div class="cacheDiscontinuityContext">${parts.map((part) => `<span>${escapeHtml(part)}</span>`).join('<span class="cacheUsageSeparator" aria-hidden="true">·</span>')}</div>`
    : '';
}

function renderMainCacheDiscontinuityAffordance(event) {
  const link = cacheDiscontinuityLinkFact(event);
  if (!link?.protocolEventId || !Number.isSafeInteger(link.count) || link.count < 1) return '';
  const label = link.count === 1
    ? t('cacheDiscontinuitySingleLink')
    : t('cacheDiscontinuityMultipleLink', { count: link.count });
  return `<button class="cacheDiscontinuityAffordance" type="button" data-action="navigate-linked-event" data-target-layer="protocol" data-target-event-id="${escapeHtml(link.protocolEventId)}">${escapeHtml(label)}</button>`;
}

function renderEventPreview(event, display, presentation = null) {
  if (display === 'expanded') return '';
  if (historyExcerptActive()) {
    const item = state.historyEvidence.context.events.find((item) => item.eventId === event.id);
    if (item?.excerpt?.text) return `<div class="eventPreview historyContextPreview">${escapeHtml(i18n.messagePreview(event, item.excerpt.text, state.locale))}</div>`;
  }
  if (backgroundTerminalLabel(event?.presentationFacts?.backgroundTerminal, state.locale)) return '';
  if (event.kind === 'usage_limit_warning' && event.usageLimits?.length) {
    return `<div class="eventPreview usageLimitPreview">${renderUsageLimitPreview(event.usageLimits)}</div>`;
  }
  if (event.kind === 'usage_limit_warning' && event.tokenUsage?.length) {
    return `<div class="eventPreview tokenPreview">${renderTokenUsageBadges(event.tokenUsage)}</div>`;
  }
  const cacheUsagePreview = renderCacheUsagePreview(event);
  if (cacheUsagePreview) {
    const searchPreview = event.hasSearchHit && event.snippet
      ? `<div class="eventPreview cacheUsageSearchSnippet">${escapeHtml(event.snippet)}</div>`
      : '';
    return `${cacheUsagePreview}${renderCacheDiscontinuityContext(event)}${searchPreview}`;
  }
  if (event.hasSearchHit && event.snippet) {
    return `<div class="eventPreview">${escapeHtml(i18n.messagePreview(event, event.snippet, state.locale))}</div>`;
  }
  const codeModePreview = renderCodeModeCollapsedPreview(presentation, display);
  if (codeModePreview) return codeModePreview;
  if (presentation?.variant === codeModePresentationContract.CODE_MODE_PRESENTATION_VARIANT.SINGLE_TOOL) return '';
  const preview = i18n.messagePreview(event, event.snippet || event.preview, state.locale) || presentedEventLabel(event, presentation);
  return `<div class="eventPreview">${escapeHtml(preview)}</div>`;
}

function renderTokenUsageBadges(items) {
  return items.map((item) => {
    const primary = item.primary ? ' primary' : '';
    return `<span class="tokenBadge${primary}"><span>${escapeHtml(item.label || '')}</span><strong>${escapeHtml(item.formatted ?? item.value ?? '')}</strong></span>`;
  }).join('');
}

function renderUsageLimitPreview(items) {
  return items.map((item) => `<div class="usageLimitMini"><strong>${escapeHtml(item.label || '')}</strong><span>${escapeHtml(item.remaining || '')} ${escapeHtml(t('remaining'))}</span><em>${escapeHtml(t('resets'))} ${escapeHtml(item.reset || '')}</em></div>`).join('');
}

function cssToken(value) {
  return String(value || 'unknown').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'unknown';
}

function renderRawForkSegmentHeading(event, previousEvent) {
  if (activeLayerId() !== 'raw' || !event.forkSegment || event.forkSegment === previousEvent?.forkSegment) return '';
  const key = {
    fork_metadata: 'rawForkMetadata',
    inherited_context: 'rawInheritedContext',
    continuation: 'rawForkContinuation',
  }[event.forkSegment];
  return key ? `<h3 class="rawForkSegmentHeading" data-fork-segment="${escapeHtml(event.forkSegment)}">${escapeHtml(t(key))}</h3>` : '';
}

function renderTimelineCardMarkup(event, compactWebLifecycle = isCompactWebLifecycle(event)) {
  const ds = displayState(event);
  const presentation = codeModeEventPresentation(event);
  const temporaryReveal = state.temporaryEventReveal?.event.id === event.id
    && !hasCanonicalTimelineEvent(event.id);
  const historyLinked = historyContextCurrent() && state.historyEvidence.target.eventId === event.id;
  const cacheUsage = cacheUsageFact(event);
  const classes = [
    'event',
    ds,
    `state-${cssToken(ds)}`,
    `kind-${cssToken(event.kind)}`,
    event.severity,
    event.status ? `status-${cssToken(event.status)}` : '',
    event.id === state.selectedEventId ? 'selected' : '',
    event.hasSearchHit ? 'searchHit' : '',
    ds === 'hidden' ? 'hiddenByProfile' : '',
    temporaryReveal ? 'temporaryReferenceReveal' : '',
    isNavigationEventRevealed(event) && state.navigationEventReveal.expandInline ? 'pageNavigationInlineDetail' : '',
    historyExcerptActive() ? 'historyContextRecord' : '',
    presentation ? `code-mode-${cssToken(presentation.variant)}` : '',
    compactWebLifecycle ? 'code-mode-web-lifecycle' : '',
    cacheUsage ? 'cacheUsageEvent' : '',
    cacheUsage?.discontinuity ? 'cacheDiscontinuityEvent' : '',
  ].filter(Boolean).join(' ');
  const displayToolName = compactWebLifecycle || event.kind === 'code_mode_operation' ? '' : event.toolName;
  const chips = [
    event.status ? `<span class="chip statusChip statusChip-${cssToken(event.status)}">${escapeHtml(event.status)}</span>` : '',
    ...(Array.isArray(event.tags) ? event.tags.map((tag) => `<span class="chip">${escapeHtml(tag)}</span>`) : []),
    renderCodeModePresentationChips(presentation, event.kind === 'code_mode_operation'),
    cacheUsage?.discontinuity
      ? `<span class="chip cacheDiscontinuityChip">${escapeHtml(t('cacheDiscontinuity'))}</span>`
      : '',
    displayToolName ? `<span class="chip toolChip">${escapeHtml(displayToolName)}</span>` : '',
    event.touchedFiles?.length ? `<span class="chip countChip">${event.touchedFiles.length} ${escapeHtml(t('files'))}</span>` : '',
    historyLinked ? `<span class="chip historyLinkedRecord">${escapeHtml(t('historyLinkedRecord'))}</span>`
      : temporaryReveal ? `<span class="chip temporaryReferenceChip">${escapeHtml(t('temporaryReferencedEvent'))}</span>` : '',
  ].join('');
  const toggleLabel = ds === 'expanded' ? t('collapseEvent') : t('expandEvent');
  return `${renderContextRevealSlot(event)}<article class="${classes}" data-event-id="${escapeHtml(event.id)}">
      <div class="eventHeader">
        <button class="eventToggle" type="button" data-action="toggle" aria-expanded="${ds === 'expanded'}" aria-label="${toggleLabel}" title="${toggleLabel}">
          <span class="srOnly">${toggleLabel}</span>
        </button>
        <span class="eventKind">${escapeHtml(presentedEventLabel(event, presentation, compactWebLifecycle))}</span>
        ${chips ? `<span class="chips">${chips}</span>` : ''}
        <span class="eventTime">${fmtDateHtml(event.timestamp)}</span>
      </div>
      ${event.kind === 'code_mode_operation' && (ds === 'summary' || ds === 'collapsed')
        ? rendererApi.renderAttemptSummary(event.presentationFacts?.toolAttempts) : ''}
      ${compactWebLifecycle && !event.hasSearchHit ? '' : renderEventPreview(event, ds, presentation)}
      ${renderMainCacheDiscontinuityAffordance(event)}
      ${renderEnclosingOperationAffordance(event, ds)}
      ${renderEventBody(event, ds)}
      ${renderEventFooterActions(ds)}
    </article>`;
}

function validateIncrementalMainAppend(boundary, suffixEvents) {
  if (historyExcerptActive()) throw new Error('Excerpt groups are not canonical prefix owners');
  if (!boundary || state.searchScope !== 'session' || activeLayerId() !== 'main') {
    throw new Error('Timeline append presentation context is not Main Session Scope');
  }
  if (!Array.isArray(suffixEvents) || suffixEvents.length === 0
      || !Number.isSafeInteger(boundary.prefixLength) || boundary.prefixLength <= 0) {
    throw new Error('Timeline append must be a non-empty canonical suffix');
  }
  if (state.timelineDataContext !== boundary.canonicalContext
      || state.timelineDataContext !== timelineDataContextKey()) {
    throw new Error('Timeline append canonical context is not current');
  }
  if (state.currentEvents.length !== boundary.prefixLength + suffixEvents.length
      || boundary.prefixEventIds.length !== boundary.prefixLength) {
    throw new Error('Timeline append canonical length is not contiguous');
  }
  for (let index = 0; index < boundary.prefixLength; index += 1) {
    if (state.currentEvents[index]?.id !== boundary.prefixEventIds[index]) {
      throw new Error('Timeline append canonical prefix changed');
    }
  }
  for (let index = 0; index < suffixEvents.length; index += 1) {
    if (state.currentEvents[boundary.prefixLength + index] !== suffixEvents[index]) {
      throw new Error('Timeline append suffix is not the committed canonical suffix');
    }
  }
  if (state.temporaryEventReveal || state.timelineReplacementRetry || state.selectingProject) {
    throw new Error('Timeline append has incompatible temporary presentation state');
  }
  const presentationToken = currentTimelinePresentationToken();
  if (!timelineCardLifecycleApi.presentationTokensEqual(
    boundary.mountedPresentationToken,
    presentationToken,
  ) || !timelineCardLifecycle.mountedContextAndTokenMatch(
    boundary.canonicalContext,
    presentationToken,
  )) {
    throw new Error('Timeline append mounted presentation token is stale');
  }
  if (searchTargetKey() !== boundary.searchTargetKey
      || state.searchTargetRegistry.key !== boundary.searchTargetKey
      || state.searchHighlight.query !== boundary.searchHighlightQuery
      || state.searchHighlight.query !== currentSearchState().q) {
    throw new Error('Timeline append search presentation context is stale');
  }
  const prefixEvents = state.currentEvents.slice(0, boundary.prefixLength);
  const prefixCards = mountedCanonicalMainCardDescriptors(prefixEvents);
  const parity = timelineCardLifecycle.paritySnapshot({
    expectedEventIds: boundary.prefixEventIds,
    cards: prefixCards,
  });
  if (!parity.parityPassed) throw new Error('Timeline append owner/card/order parity failed');
  return { presentationToken, prefixCards };
}

function prepareIncrementalMainAppend(boundary, suffixEvents) {
  const eligibility = validateIncrementalMainAppend(boundary, suffixEvents);
  const template = document.createElement('template');
  template.innerHTML = suffixEvents.map((event) => (
    renderTimelineCardMarkup(event)
  )).join('');
  const fragment = template.content;
  const articles = [...fragment.querySelectorAll('.event[data-event-id]')];
  if (articles.length !== suffixEvents.length
      || articles.some((article) => article.parentNode !== fragment)) {
    throw new Error('Timeline append fragment card count is invalid');
  }
  const cards = articles.map((articleNode, index) => {
    const event = suffixEvents[index];
    if (articleNode.dataset.eventId !== event.id) {
      throw new Error('Timeline append fragment card order is invalid');
    }
    const candidateSlot = articleNode.previousElementSibling;
    const contextSlotNode = candidateSlot?.classList.contains('contextRevealSlot')
        && candidateSlot.dataset.contextSourceId === event.id
      ? candidateSlot
      : null;
    return { eventId: event.id, articleNode, contextSlotNode };
  });
  timelineCardLifecycle.validateMainOwnerRegistration({
    canonicalContext: boundary.canonicalContext,
    presentationToken: eligibility.presentationToken,
    cards,
  });
  return {
    ...eligibility,
    fragment,
    cards,
  };
}

function finalizeIncrementalMainAppend(boundary, suffixEvents, prepared) {
  const lifecycleResult = timelineCardLifecycle.registerMainOwners({
    canonicalContext: boundary.canonicalContext,
    presentationToken: prepared.presentationToken,
    cards: prepared.cards,
  });
  syncContextRevealDom(prepared.cards.map((owner) => owner.contextSlotNode).filter(Boolean));
  syncEnclosingOperationAffordances(prepared.cards.map((owner) => owner.articleNode));
  state.searchSurfaceContexts.timeline = state.timelineDataContext === timelineDataContextKey()
    ? timelineSearchSurfaceContextKey()
    : '';
  if (!searchDiscoveryContextReady()) throw new Error('Timeline append search surface is not ready');
  refreshAppendedSearchHighlights(
    suffixEvents,
    prepared.cards,
    boundary.prefixLength,
    boundary.searchTargetKey,
  );
  queueVisibleDetailLoad();
  recordTimelineLifecycle('append', 'main', lifecycleResult);
}

function trajectoryPresentationLabels() {
  return {
    region: t('trajectoryPresentationRegion'),
    overview: t('trajectoryOverview'),
    sequence: t('trajectorySequence'),
    loadedSequence: t('trajectoryLoadedSequence', { loaded: state.offset }),
    overviewHint: t('trajectoryOverviewHint'),
    overviewSelect: t('trajectoryOverviewSelect'),
    selectedEvent: t('trajectorySelectedEvent'),
    zoomOut: t('trajectoryZoomOut'),
    zoomIn: t('trajectoryZoomIn'),
    fitAll: t('trajectoryFitAll'),
    fitSequence: t('trajectoryFitSequence'),
    panSequence: t('trajectoryPanSequence'),
    narrative: t('trajectoryNarrative'),
    input: t('trajectoryInputLane'),
    model: t('trajectoryModelLane'),
    tools: t('trajectoryToolsLane'),
    other: t('trajectoryOtherLane'),
    event: t('event'),
    turn: t('trajectoryTurn'),
    toolActivity: t('trajectoryToolActivity'),
    toolCall: t('trajectoryToolCall'),
    toolCalls: t('trajectoryToolCalls'),
    failed: statusLabel('failed'),
    empty: t('trajectoryNoEvents'),
  };
}

function scheduleTrajectorySearchRefresh() {
  if (!currentSearchState().q || state.trajectorySearchRefreshFrame) return;
  state.trajectorySearchRefreshFrame = requestAnimationFrame(() => {
    state.trajectorySearchRefreshFrame = 0;
    if (!trajectoryPresentationActive() || !el.timeline.querySelector('.trajectoryPresentation')) return;
    state.searchSurfaceContexts.timeline = state.timelineDataContext === timelineDataContextKey()
      ? timelineSearchSurfaceContextKey()
      : '';
    refreshSearchHighlights({ preserveActive: true });
  });
}

function selectTrajectoryEvent(item) {
  if (!item?.id || !trajectoryPresentationActive()) return false;
  hideSearchAssist();
  if (displayState(item) === 'hidden') {
    setNavigationEventReveal({
      sessionId: state.selectedSessionId,
      layerId: 'main',
      eventId: item.id,
    });
    renderTimeline();
  }
  const current = currentTimelineEvent(item.id) || item;
  showInspector(current, { origin: DETAIL_VIEW_ORIGIN_USER });
  return true;
}

function prependTrajectoryContextCards() {
  const markup = renderInheritedContextCard();
  if (!markup) return;
  const template = document.createElement('template');
  template.innerHTML = markup;
  el.timeline.prepend(template.content);
}

function trajectoryDetachedReferenceEvent() {
  const event = state.temporaryEventReveal?.event;
  if (!event?.id || hasCanonicalTimelineEvent(event.id)) return null;
  return event;
}

function prependTrajectoryDetachedReference() {
  const event = trajectoryDetachedReferenceEvent();
  if (!event) return;
  const template = document.createElement('template');
  template.innerHTML = `<section class="trajectoryDetachedReference" data-trajectory-detached-event-id="${escapeHtml(event.id)}" aria-label="${escapeHtml(t('trajectoryDetachedReference'))}">
    <header class="trajectoryDetachedReferenceHeader">
      <h3>${escapeHtml(t('trajectoryDetachedReference'))}</h3>
      <p>${escapeHtml(t('trajectoryDetachedReferenceHint'))}</p>
    </header>
    ${renderTimelineCardMarkup(event, false)}
  </section>`;
  el.timeline.prepend(template.content);
}

function renderTrajectoryProjection() {
  const trajectoryState = trajectoryStateForCurrentContext();
  replaceTimelineRoot('', 'non-main');
  const model = trajectoryPresentationApi.renderTrajectoryPresentation({
    root: el.timeline,
    events: state.currentEvents,
    locale: state.locale,
    selectedEventId: state.selectedEventId,
    loadedEventCount: state.offset,
    totalEventCount: state.timelineTotal,
    loadedStatus: state.offset < state.timelineTotal
      ? t('trajectoryLoadedPrefix', { loaded: state.offset, total: state.timelineTotal })
      : t('trajectoryLoadedSequence', { loaded: state.offset }),
    viewState: trajectoryState,
    displayStateForEvent: (event) => displayState(event),
    terminalLabelForEvent: (event) => {
      const presentation = codeModeEventPresentation(event);
      return presentation?.variant === 'single_tool' && presentation.toolName === 'write_stdin'
        ? presentation.label : '';
    },
    labels: trajectoryPresentationLabels(),
    expandedGroupIds: trajectoryState.expandedGroupIds,
    onGroupToggle: (groupId, open) => {
      if (open) trajectoryState.expandedGroupIds.add(groupId);
      else trajectoryState.expandedGroupIds.delete(groupId);
    },
    onGroupMaterialized: () => scheduleTrajectorySearchRefresh(),
    onSelect: (item) => selectTrajectoryEvent(item),
  });
  prependTrajectoryDetachedReference();
  prependTrajectoryContextCards();
  state.searchSurfaceContexts.timeline = state.timelineDataContext === timelineDataContextKey()
    ? timelineSearchSurfaceContextKey()
    : '';
  refreshSearchHighlights({ preserveActive: true });
  return model;
}

function presentCommittedTimelineAppend(boundary, suffixEvents) {
  if (trajectoryPresentationActive()) {
    renderTimeline();
    return true;
  }
  let prepared;
  try {
    prepared = prepareIncrementalMainAppend(boundary, suffixEvents);
  } catch {
    renderTimeline();
    return false;
  }

  try {
    el.timeline.append(prepared.fragment);
    finalizeIncrementalMainAppend(boundary, suffixEvents, prepared);
    return true;
  } catch {
    renderTimeline();
    return false;
  }
}

function captureTimelineAttemptDisclosures() {
  const disclosures = el.timeline.querySelectorAll('.event details[data-attempt-disclosure]:is([open], :focus-within)');
  return Array.from(disclosures, node => {
    const eventId = node.closest('.event').dataset.eventId;
    const key = node.dataset.attemptDisclosure;
    const summary = node.querySelector('summary');
    const pre = node.querySelector('pre');
    return {
      selector: `.event[data-event-id="${CSS.escape(eventId)}"] details[data-attempt-disclosure="${CSS.escape(key)}"]`,
      open: node.open,
      focusedPart: summary === document.activeElement ? 'summary' : pre === document.activeElement ? 'pre' : null,
      scrollTop: pre.scrollTop,
      scrollLeft: pre.scrollLeft,
    };
  });
}

function renderTimeline({ preserveAttemptDisclosures = false } = {}) {
  syncMainPresentationUi();
  if (state.searchScope !== 'session') {
    clearContextReveal({ render: false });
    renderProjectSearchView();
    return;
  }
  reconcileContextRevealState();
  if (trajectoryPresentationActive()) {
    renderTrajectoryProjection();
    return;
  }
  const timelineEvents = renderedTimelineEvents();
  const excerpt = historyExcerptActive();
  const viewport = excerpt && el.timeline.dataset.historyContextRef === state.historyEvidence.ref ? historyContextViewport() : null;
  const markup = excerpt ? renderHistoryContextCards(timelineEvents)
    : `${renderInheritedContextCard()}${timelineEvents.map((event, index) => (
      `${renderRawForkSegmentHeading(event, timelineEvents[index - 1])}${renderTimelineCardMarkup(event)}`
    )).join('')}`;
  const ownsMountedMainCards = activeLayerId() === 'main'
    && !excerpt
    && state.currentEvents.length > 0
    && Boolean(state.timelineDataContext);
  const disclosures = preserveAttemptDisclosures ? captureTimelineAttemptDisclosures() : [];
  replaceTimelineRoot(markup, ownsMountedMainCards ? 'main' : 'non-main');
  for (const saved of disclosures) {
    const node = el.timeline.querySelector(saved.selector);
    if (!node) continue;
    node.open = saved.open;
    if (saved.scrollTop || saved.scrollLeft) {
      node.querySelector('pre').scrollTo(saved.scrollLeft, saved.scrollTop);
    }
    if (saved.focusedPart && document.activeElement === document.body) {
      node.querySelector(saved.focusedPart).focus({ preventScroll: true });
    }
  }
  state.searchSurfaceContexts.timeline = state.timelineDataContext === timelineDataContextKey()
    ? timelineSearchSurfaceContextKey()
    : '';
  syncContextRevealDom();
  syncEnclosingOperationAffordances();
  queueVisibleDetailLoad();
  refreshSearchHighlights({ preserveActive: true });
  el.timeline.dataset.historyContextRef = excerpt ? state.historyEvidence.ref : '';
  restoreHistoryContextViewport(viewport);
}

function setOverride(eventId, value) {
  if (!state.readView || isAnalyzerInteractionDisabled()) return;
  if (historyContextEvent(eventId)) {
    cancelHistoryNavigation();
    state.historyEvidence.displayOverrides[eventId] = value;
    advancePresentationRevision('overridesRevision');
    return;
  }
  clearContextReveal({ render: false });
  clearNavigationEventReveal(eventId);
  clearSearchTransientExpansion(eventId);
  if (!folds.set(state.selectedSessionId, eventId, value)) return;
  advancePresentationRevision('overridesRevision');
  updateResetFoldsButton();
}

function closedDetailRequestResult({
  requestOutcome,
  acceptedMutation = false,
  settlementOutcome = 'none',
  presentationFailed = false,
}) {
  return Object.freeze({
    requestOutcome,
    acceptedMutation,
    settlementOutcome,
    presentationFailed,
  });
}

function detailMutationTokensAreCompatible(beforeToken, afterToken) {
  if (!beforeToken?.valid || !afterToken?.valid) return false;
  for (const field of timelineCardLifecycleApi.PRESENTATION_TOKEN_FIELDS) {
    if (field === 'detailPresentationRevision') continue;
    if (beforeToken[field] !== afterToken[field]) return false;
  }
  return Number.isSafeInteger(beforeToken.detailPresentationRevision)
    && beforeToken.detailPresentationRevision < Number.MAX_SAFE_INTEGER
    && afterToken.detailPresentationRevision === beforeToken.detailPresentationRevision + 1;
}

function directChildrenMatching(root, selector) {
  return [...(root?.children || [])].filter((node) => node.matches(selector));
}

function sameNodeList(left, right) {
  return left.length === right.length && left.every((node, index) => node === right[index]);
}

function captureMobileTimelineFocusAnchor() {
  // Late detail bodies can move a focused reading action on the mobile document.
  if (!window.matchMedia('(max-width: 760px)').matches) return null;
  const node = document.activeElement;
  const article = node?.closest?.('.event[data-event-id]');
  if (article?.parentElement !== el.timeline || !currentTimelineEvent(article.dataset.eventId)) return null;
  const rect = node.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0 || rect.bottom <= 0 || rect.top >= window.innerHeight) return null;
  return { node, article, top: rect.top };
}

function currentProjectHit() {
  const context = state.projectReturnContext;
  const landing = context?.landing;
  if (!landing || landing.scrollIntent !== state.timelineScrollIntentId
      || landing.selectionIntent !== state.eventSelectionIntentId
      || landing.readingNavigationId !== state.readingNavigationId
      || context.sessionId !== state.selectedSessionId || context.eventId !== state.selectedEventId
      || landing.targetId !== state.searchTargetRegistry.activeTargetId) return null;
  return liveSearchTargetBinding(activeSearchTarget(), 'timeline');
}

function visibleProjectHitBeforePatch(article) {
  if (!article?.isConnected) return null;
  const hit = currentProjectHit();
  if (!hit || !(article.compareDocumentPosition(hit) & Node.DOCUMENT_POSITION_FOLLOWING)
      || article.contains(hit)) return null;
  const rect = hit.getBoundingClientRect();
  const bounds = visibleTimelineBounds();
  return rect.height > 0 && rect.top >= bounds.top && rect.bottom <= bounds.bottom ? hit : null;
}

function keepProjectHitVisible(hit) {
  const rect = hit.getBoundingClientRect();
  const bounds = visibleTimelineBounds();
  if (rect.top < bounds.top || rect.bottom > bounds.bottom) {
    hit.scrollIntoView({ block: 'center', behavior: 'instant' });
    recordProjectScrollPosition();
  }
}

function captureOrdinaryOwnerIdentity(owner) {
  const article = owner.articleNode;
  const timelineScroller = el.timeline.closest('.timelinePane');
  if (!timelineScroller?.isConnected) {
    throw new Error('Mounted Timeline scroll container is incompatible');
  }
  const headers = directChildrenMatching(article, '.eventHeader');
  const toggles = headers.length === 1
    ? [...headers[0].querySelectorAll(':scope > .eventToggle')]
    : [];
  const previews = directChildrenMatching(article, '.eventPreview');
  const affordances = directChildrenMatching(article, '.enclosingOperationAffordance');
  const footers = directChildrenMatching(article, '.eventFooterActions');
  const footerControls = footers.flatMap((footer) => [...footer.querySelectorAll('button')]);
  if (headers.length !== 1 || toggles.length !== 1 || footers.length !== 1) {
    throw new Error('Ordinary expanded owner structure is incompatible');
  }
  return {
    article,
    contextSlot: owner.contextSlotNode,
    headers,
    toggles,
    previews,
    affordances,
    footers,
    footerControls,
    className: article.className,
    selected: article.classList.contains('selected'),
    timelineScroller,
    timelineScrollTop: timelineScroller.scrollTop,
    windowScrollX: window.scrollX,
    windowScrollY: window.scrollY,
    mobileFocusAnchor: captureMobileTimelineFocusAnchor(),
    projectHit: visibleProjectHitBeforePatch(article),
  };
}

function timelineScrollRestored(scroller, savedTop, top = scroller.scrollTop) {
  if (top === savedTop) return true;
  // A shorter body can make the old position unreachable. Accept only the
  // new bottom after restoring it. Avoid layout reads on the normal path.
  if (!scroller) return false;
  const maximum = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  return savedTop > maximum && top === maximum;
}

function restoreAndValidateOrdinaryOwnerIdentity(identity, owner) {
  const timelineScroller = el.timeline.closest('.timelinePane');
  if (timelineScroller !== identity.timelineScroller || !timelineScroller?.isConnected) {
    throw new Error('Mounted Timeline scroll container changed during detail patch');
  }
  if (timelineScroller.scrollTop !== identity.timelineScrollTop) {
    timelineScroller.scrollTop = identity.timelineScrollTop;
  }
  const anchor = identity.mobileFocusAnchor;
  const anchorStillOwned = anchor?.node.isConnected && document.activeElement === anchor.node
    && anchor.article.parentElement === el.timeline && anchor.node.closest('.event[data-event-id]') === anchor.article
    && currentTimelineEvent(anchor.article.dataset.eventId);
  const anchorRect = anchorStillOwned ? anchor.node.getBoundingClientRect() : null;
  const keepMobileFocusOffset = anchorRect && anchorRect.width > 0 && anchorRect.height > 0;
  const nextWindowScrollY = keepMobileFocusOffset
    ? window.scrollY + anchorRect.top - anchor.top
    : identity.windowScrollY;
  if (window.scrollX !== identity.windowScrollX || window.scrollY !== nextWindowScrollY) {
    window.scrollTo({ left: identity.windowScrollX, top: nextWindowScrollY, behavior: 'instant' });
  }
  // Document scrolling rounds and clamps; validate the accepted scroll position below.
  const expectedWindowScrollY = keepMobileFocusOffset ? window.scrollY : identity.windowScrollY;
  const article = owner.articleNode;
  const headers = directChildrenMatching(article, '.eventHeader');
  const toggles = headers.length === 1
    ? [...headers[0].querySelectorAll(':scope > .eventToggle')]
    : [];
  const previews = directChildrenMatching(article, '.eventPreview');
  const affordances = directChildrenMatching(article, '.enclosingOperationAffordance');
  const footers = directChildrenMatching(article, '.eventFooterActions');
  const footerControls = footers.flatMap((footer) => [...footer.querySelectorAll('button')]);
  const facts = {
    articleIdentityPreserved: article === identity.article,
    contextSlotIdentityPreserved: owner.contextSlotNode === identity.contextSlot,
    headerIdentityPreserved: sameNodeList(identity.headers, headers),
    toggleIdentityPreserved: sameNodeList(identity.toggles, toggles),
    previewIdentityPreserved: sameNodeList(identity.previews, previews),
    footerIdentityPreserved: sameNodeList(identity.footers, footers)
      && sameNodeList(identity.footerControls, footerControls),
  };
  const exact = Object.values(facts).every(Boolean)
    && sameNodeList(identity.affordances, affordances)
    && article.className === identity.className
    && article.classList.contains('selected') === identity.selected
    && el.timeline.closest('.timelinePane') === identity.timelineScroller
    && identity.timelineScroller.isConnected
    && timelineScrollRestored(identity.timelineScroller, identity.timelineScrollTop)
    && window.scrollX === identity.windowScrollX
    && timelineScrollRestored(document.scrollingElement, expectedWindowScrollY, window.scrollY);
  if (!exact) throw new Error('Ordinary detail patch changed owner identity or scroll state');
  // A previously offscreen patch can grow above the arrival. Keep an
  // already visible match readable without following it after user input.
  const hit = identity.projectHit;
  if (!keepMobileFocusOffset && hit && hit === currentProjectHit()) keepProjectHitVisible(hit);
  return facts;
}

function prepareOrdinaryDetailBody(event) {
  const template = document.createElement('template');
  template.innerHTML = renderEventBody(event, 'expanded');
  const elementChildren = [...template.content.children];
  const nonWhitespaceText = [...template.content.childNodes].some((node) => (
    node.nodeType === Node.TEXT_NODE && node.textContent.trim()
  ));
  if (nonWhitespaceText || elementChildren.length !== 1
      || !elementChildren[0].classList.contains('eventBody')) {
    throw new Error('Ordinary detail body shape is incompatible');
  }
  return elementChildren[0];
}

function prepareSelectedInspectorDetailSettlement(transaction, event) {
  if (state.detailView?.type !== 'inspector' || state.detailView.eventId !== event.id) {
    return { kind: 'unaffected' };
  }
  const selectionContext = detailSelectionContextKey();
  if (state.detailSelectionKey !== transaction.key
      || !isCurrentDetailSelection('inspector', transaction.key, event.id, selectionContext)
      || eventForDetailView() !== event) {
    throw new Error('Selected Inspector detail context is incompatible');
  }
  const root = el.detail?.querySelector('.inspector');
  if (!root?.isConnected) throw new Error('Selected Inspector root is not mounted');
  return {
    kind: 'scoped',
    selectionContext,
    search: prepareScopedSearchOwnerRefresh('inspector', event.id, root),
  };
}

function applySelectedInspectorDetailSettlement(transaction, event, prepared) {
  if (prepared.kind === 'unaffected') return;
  detachScopedSearchOwner(prepared.search);
  renderInspectorPresentation(event, {
    navigationPending: currentNavigationPending(),
    refreshSearch: false,
  });
  if (!isCurrentDetailSelection('inspector', transaction.key, event.id, prepared.selectionContext)) {
    throw new Error('Selected Inspector changed during scoped settlement');
  }
  const nextRoot = el.detail?.querySelector('.inspector');
  applyScopedSearchOwner(prepared.search, nextRoot);
}

function ordinaryDetailSettlementEligibility(transaction, accepted) {
  if (historyExcerptActive()) return null;
  if (state.searchScope !== 'session' || activeLayerId() !== 'main'
      || state.selectedSessionId !== transaction.sessionId
      || state.detailCacheGeneration !== transaction.generation
      || state.timelineDataContext !== timelineDataContextKey()
      || !state.timelineDataContext
      || state.temporaryEventReveal
      || state.timelineReplacementRetry
      || state.selectingProject) return null;
  const event = canonicalTimelineEvent(transaction.event.id);
  if (event !== transaction.event || event.kind === 'code_mode_operation'
      || (accepted.requestOutcome === 'success' && accepted.detail?.kind === 'code_mode_operation')) {
    return null;
  }
  if (!detailMutationTokensAreCompatible(accepted.beforeToken, accepted.afterToken)
      || !timelineCardLifecycleApi.presentationTokensEqual(
        currentTimelinePresentationToken(),
        accepted.afterToken,
      )
      || !timelineCardLifecycle.mountedContextAndTokenMatch(
        state.timelineDataContext,
        accepted.beforeToken,
      )) return null;
  if (state.searchSurfaceContexts.timeline !== timelineSearchSurfaceContextKey()
      || state.searchHighlight.query !== currentSearchState().q
      || state.searchTargetRegistry.key !== searchTargetKey()
      || !searchDiscoveryContextReady()) return null;
  const owner = timelineCardLifecycle.lookup(event.id);
  const article = owner?.articleNode;
  if (!owner || owner.mountedCanonicalContext !== state.timelineDataContext
      || !article?.isConnected || article.parentElement !== el.timeline
      || article.dataset.eventId !== event.id
      || article.classList.contains('temporaryReferenceReveal')) return null;
  const adjacentContextSlot = article.previousElementSibling?.classList.contains('contextRevealSlot')
      && article.previousElementSibling.dataset.contextSourceId === event.id
    ? article.previousElementSibling
    : null;
  if (owner.contextSlotNode !== adjacentContextSlot) return null;
  if (owner.contextSlotNode) {
    if (!owner.contextSlotNode.isConnected
        || owner.contextSlotNode.parentElement !== el.timeline
        || owner.contextSlotNode.nextElementSibling !== article
        || owner.contextSlotNode.dataset.contextSourceId !== event.id) return null;
  }
  return { event, owner, canonicalContext: state.timelineDataContext };
}

function validateLocalDetailSettlementStillCurrent(canonicalContext, accepted) {
  if (state.timelineDataContext !== canonicalContext
      || timelineDataContextKey() !== canonicalContext
      || !timelineCardLifecycleApi.presentationTokensEqual(
        currentTimelinePresentationToken(),
        accepted.afterToken,
      )
      || state.searchSurfaceContexts.timeline !== timelineSearchSurfaceContextKey()
      || state.searchHighlight.query !== currentSearchState().q
      || state.searchTargetRegistry.key !== searchTargetKey()
      || !searchDiscoveryContextReady()) {
    throw new Error('Ordinary detail transaction changed during local presentation');
  }
}

function presentOrdinaryDetailLocally(transaction, accepted) {
  const eligible = ordinaryDetailSettlementEligibility(transaction, accepted);
  if (!eligible) return null;
  const { event, owner, canonicalContext } = eligible;
  const inspector = prepareSelectedInspectorDetailSettlement(transaction, event);
  const display = displayState(event);
  if (display !== 'expanded') {
    if (owner.articleNode.classList.contains('expanded')
        || directChildrenMatching(owner.articleNode, '.eventBody').length !== 0) {
      throw new Error('Collapsed ordinary owner retains an unexpected detail body');
    }
    applySelectedInspectorDetailSettlement(transaction, event, inspector);
    restoreScopedActiveSearchPresentation(
      event.id,
      inspector.kind === 'scoped' ? ['inspector'] : [],
    );
    validateLocalDetailSettlementStillCurrent(canonicalContext, accepted);
    const adoption = timelineCardLifecycle.adoptMountedPresentationToken({
      canonicalContext,
      expectedPreviousToken: accepted.beforeToken,
      nextToken: accepted.afterToken,
    });
    recordTimelineLifecycle('adopt', 'main', adoption);
    return {
      outcome: 'noDomAdoption',
      bodyFacts: {
        eventClassification: 'ordinary',
        expanded: false,
        bodyPresent: false,
        articleIdentityPreserved: true,
        contextSlotIdentityPreserved: true,
        headerIdentityPreserved: true,
        toggleIdentityPreserved: true,
        previewIdentityPreserved: true,
        footerIdentityPreserved: true,
      },
    };
  }

  const bodies = directChildrenMatching(owner.articleNode, '.eventBody');
  if (!owner.articleNode.classList.contains('expanded') || bodies.length !== 1) {
    throw new Error('Expanded ordinary owner body is missing, duplicated, or stale');
  }
  const nextBody = prepareOrdinaryDetailBody(event);
  const identity = captureOrdinaryOwnerIdentity(owner);
  const timelineSearch = prepareScopedSearchOwnerRefresh('timeline', event.id, owner.articleNode);
  detachScopedSearchOwner(timelineSearch);
  bodies[0].replaceWith(nextBody);
  applyScopedSearchOwner(timelineSearch, owner.articleNode);
  applySelectedInspectorDetailSettlement(transaction, event, inspector);
  restoreScopedActiveSearchPresentation(
    event.id,
    inspector.kind === 'scoped' ? ['timeline', 'inspector'] : ['timeline'],
  );
  const bodyFacts = restoreAndValidateOrdinaryOwnerIdentity(identity, owner);
  validateLocalDetailSettlementStillCurrent(canonicalContext, accepted);
  const adoption = timelineCardLifecycle.adoptMountedPresentationToken({
    canonicalContext,
    expectedPreviousToken: accepted.beforeToken,
    nextToken: accepted.afterToken,
  });
  recordTimelineLifecycle('adopt', 'main', adoption);
  return {
    outcome: 'bodyPatch',
    bodyFacts: {
      eventClassification: 'ordinary',
      expanded: true,
      bodyPresent: true,
      ...bodyFacts,
    },
  };
}

function selectedInspectorNeedsDetailFallback(transaction) {
  return state.detailView?.type === 'inspector'
    && state.detailView.eventId === transaction.event.id
    && state.detailSelectionKey === transaction.key;
}

function presentDetailWithFullRenderFallback(transaction) {
  // A late Code Mode body above the hit needs a full render. Keep its
  // position only if the same landing has a live binding after the redraw.
  const landing = state.projectReturnContext?.landing;
  const preserveHit = landing && visibleProjectHitBeforePatch(timelineCardLifecycle.lookup(transaction.event.id)?.articleNode);
  // A detail settlement replaces Trajectory's DOM, but must not interrupt keyboard reading.
  // Capture focus at settlement time, not request time: the user may have moved elsewhere.
  const restoreOverviewFocus = trajectoryPresentationActive()
    && document.activeElement === el.timeline.querySelector('.trajectoryOverviewViewport');
  // The reader may have tabbed to another card while Code Mode Detail loaded.
  const focusedControlSelector = transaction.event.kind === 'code_mode_operation'
    && ['.eventToggle', '.attemptSummary', '.eventCollapseBtn'].find(selector => document.activeElement?.matches(selector));
  const focusedEventId = focusedControlSelector && document.activeElement.closest('.event')?.dataset.eventId;
  const mobileFocus = preserveHit && focusedEventId && captureMobileTimelineFocusAnchor();
  if (selectedInspectorNeedsDetailFallback(transaction)) {
    const current = currentTimelineEvent(transaction.event.id)
      || detachedContextEvent(transaction.event.id);
    if (current) {
      renderInspectorPresentation(current, {
        navigationPending: currentNavigationPending(),
        refreshSearch: false,
      });
    }
  }
  renderTimeline({ preserveAttemptDisclosures: true });
  if (restoreOverviewFocus && trajectoryPresentationActive() && document.activeElement === document.body) {
    el.timeline.querySelector('.trajectoryOverviewViewport')?.focus({ preventScroll: true });
  } else if (focusedEventId && document.activeElement === document.body) {
    const control = el.timeline.querySelector(`.event[data-event-id="${CSS.escape(focusedEventId)}"] ${focusedControlSelector}`);
    control?.focus({ preventScroll: true });
    if (mobileFocus && control === document.activeElement) {
      window.scrollBy({ top: control.getBoundingClientRect().top - mobileFocus.top, behavior: 'instant' });
      return;
    }
  }
  if (preserveHit && landing === state.projectReturnContext?.landing) {
    const hit = currentProjectHit();
    if (hit) keepProjectHitVisible(hit);
  }
}

function acceptedDetailStateWasReclassified(transaction, accepted) {
  if (accepted.requestOutcome === 'success') {
    return state.detailCache[transaction.key] !== accepted.detail
      || Boolean(state.detailErrors[transaction.key]);
  }
  return state.detailErrors[transaction.key] !== accepted.errorState;
}

function presentAcceptedDetailMutation(transaction, accepted) {
  if (transaction.presentationSettled) {
    throw new Error('Detail request attempted duplicate presentation settlement');
  }
  transaction.presentationSettled = true;
  let local = null;
  let settlementOutcome = 'fullRenderFallback';
  let presentationErrorStage = 'none';
  let presentationFailed = false;
  let fallbackError = null;
  try {
    local = presentOrdinaryDetailLocally(transaction, accepted);
  } catch {
    presentationErrorStage = 'local';
  }
  if (local) {
    settlementOutcome = local.outcome;
  } else {
    try {
      presentDetailWithFullRenderFallback(transaction);
    } catch (error) {
      presentationErrorStage = 'fallback';
      presentationFailed = true;
      fallbackError = error;
    }
  }
  const acceptedStateReclassified = acceptedDetailStateWasReclassified(transaction, accepted);
  recordDetailRequestObservation(transaction, 'presentationSettlement', {
    acceptedMutation: accepted.requestOutcome,
    settlementOutcome,
    presentationErrorStage,
    acceptedStateReclassified,
    presentationFailed,
  });
  recordDetailBodyObservation(transaction, () => {
    if (local?.bodyFacts) return local.bodyFacts;
    const fallbackEvent = canonicalTimelineEvent(transaction.event.id);
    const fallbackOwner = fallbackEvent ? timelineCardLifecycle.lookup(fallbackEvent.id) : null;
    return {
      eventClassification: transaction.event.kind === 'code_mode_operation'
          || accepted.detail?.kind === 'code_mode_operation'
        ? 'codeMode'
        : 'ordinary',
      expanded: fallbackEvent ? displayState(fallbackEvent) === 'expanded' : false,
      bodyPresent: directChildrenMatching(fallbackOwner?.articleNode, '.eventBody').length === 1,
      articleIdentityPreserved: false,
      contextSlotIdentityPreserved: false,
      headerIdentityPreserved: false,
      toggleIdentityPreserved: false,
      previewIdentityPreserved: false,
      footerIdentityPreserved: false,
    };
  });
  const result = closedDetailRequestResult({
    requestOutcome: accepted.requestOutcome,
    acceptedMutation: true,
    settlementOutcome,
    presentationFailed,
  });
  if (fallbackError) showError(fallbackError);
  return result;
}

function loadEventDetail(event, { foldedCodeMode = false } = {}) {
  const layer = activeLayerId();
  const sessionId = state.selectedSessionId;
  const generation = state.detailCacheGeneration;
  const origin = state.readView;
  const fullKey = detailKey(sessionId, layer, event.id);
  const key = foldedCodeMode ? detailKey(sessionId, 'folded-main', event.id) : fullKey;
  if (state.detailCache[key] || state.detailErrors[key]) {
    return Promise.resolve(closedDetailRequestResult({ requestOutcome: 'alreadyAvailable' }));
  }
  if (!state.detailPending[key]) {
    const controller = new AbortController();
    const transaction = {
      event,
      key,
      sessionId,
      layer,
      generation,
      presentationSettled: false,
    };
    detailRequestControllers.set(key, controller);
    const view = foldedCodeMode ? '&view=folded' : '';
    const transportPromise = api(`/api/sessions/${encodeURIComponent(sessionId)}/events/${encodeURIComponent(event.id)}/detail?layer=${encodeURIComponent(layer)}${view}`, {
      signal: controller.signal,
    });
    const classifiedPromise = transportPromise.then(
      (detail) => {
        if (origin !== state.readView || detailRequestControllers.get(key) !== controller
            || (foldedCodeMode && state.detailCache[fullKey])
            || state.selectedSessionId !== sessionId
            || state.detailCacheGeneration !== generation) {
          return { requestOutcome: 'stale', acceptedMutation: false };
        }
        const beforeToken = currentTimelinePresentationToken();
        if (!staticTransport) rendererApi.bindImagePreviews(detail, viewParameters(origin));
        state.detailCache[key] = detail;
        delete state.detailErrors[key];
        advancePresentationRevision('detailPresentationRevision');
        const accepted = {
          requestOutcome: 'success',
          acceptedMutation: true,
          detail,
          beforeToken,
          afterToken: currentTimelinePresentationToken(),
        };
        recordDetailRequestObservation(transaction, 'acceptedMutation', {
          acceptedMutation: 'success',
        });
        return accepted;
      },
      (error) => {
        if (isIntentionalAbort(error)) {
          return { requestOutcome: error.staleResponse ? 'stale' : 'abort', acceptedMutation: false };
        }
        if (origin !== state.readView || detailRequestControllers.get(key) !== controller
            || (foldedCodeMode && state.detailCache[fullKey])
            || state.selectedSessionId !== sessionId
            || state.detailCacheGeneration !== generation) {
          return { requestOutcome: 'stale', acceptedMutation: false };
        }
        const beforeToken = currentTimelinePresentationToken();
        const errorState = detailErrorState(error);
        state.detailErrors[key] = errorState;
        advancePresentationRevision('detailPresentationRevision');
        const accepted = {
          requestOutcome: 'error',
          acceptedMutation: true,
          errorState,
          beforeToken,
          afterToken: currentTimelinePresentationToken(),
        };
        recordDetailRequestObservation(transaction, 'acceptedMutation', {
          acceptedMutation: 'error',
        });
        return accepted;
      },
    );
    let pending;
    pending = classifiedPromise
      .then((classified) => {
        if (classified.acceptedMutation) {
          return presentAcceptedDetailMutation(transaction, classified);
        }
        recordDetailRequestObservation(transaction, 'requestSettled', {
          settlementOutcome: classified.requestOutcome,
        });
        return closedDetailRequestResult({
          requestOutcome: classified.requestOutcome,
          settlementOutcome: classified.requestOutcome,
        });
      })
      .finally(() => {
        if (detailRequestControllers.get(key) === controller) detailRequestControllers.delete(key);
        if (state.detailPending[key] === pending) delete state.detailPending[key];
      });
    state.detailPending[key] = pending;
    const detailRequestObservationActive = recordDetailRequestObservation(
      transaction,
      'requestCreated',
    );
    if (detailRequestObservationActive) {
      Object.defineProperty(pending, DETAIL_REQUEST_TRANSACTION, { value: transaction });
    }
  } else if (timelineLifecycleObserverMethodIsCallable('recordDetailRequest')) {
    const transaction = state.detailPending[key][DETAIL_REQUEST_TRANSACTION];
    if (transaction) recordDetailRequestObservation(transaction, 'requestReused');
  }
  return state.detailPending[key];
}

function ensureEventDetail(event, { foldedCodeMode = false } = {}) {
  const key = detailKey(state.selectedSessionId, activeLayerId(), event.id);
  if (state.detailCache[key] || (!foldedCodeMode && state.detailErrors[key])) return undefined;
  if (foldedCodeMode && state.detailPending[key]) return state.detailPending[key];
  return loadEventDetail(event, { foldedCodeMode });
}

function rectIntersectsScrollport(rect, bounds, hasScroller) {
  if ((hasScroller && (bounds.width <= 0 || bounds.height <= 0))
      || (rect.width <= 0 && rect.height <= 0)) return false;
  return rect.bottom >= bounds.top && rect.top <= bounds.bottom;
}

function visibleTimelineBounds(scroller = el.timeline.closest('.timelinePane')) {
  const scrollport = scroller
    ? scroller.getBoundingClientRect()
    : { top: 0, bottom: window.innerHeight, width: window.innerWidth };
  // A mobile pane follows the document, so its rectangle alone includes offscreen cards.
  const top = Math.max(0, scrollport.top);
  const bottom = Math.min(window.innerHeight, scrollport.bottom);
  return { top, bottom, width: scrollport.width, height: Math.max(0, bottom - top) };
}

function loadVisibleExpandedDetails() {
  state.detailViewportTimer = 0;
  const pending = new Map();
  if (!searchDiscoveryContextReady()) return pending;
  const articles = [...el.timeline.querySelectorAll('.event[data-event-id]')];
  const candidates = [];
  const candidateNodes = new Set();
  for (const article of articles) {
    if (article.classList.contains('hiddenByProfile')) continue;
    const item = currentTimelineEvent(article.dataset.eventId);
    if (item && (article.classList.contains('expanded')
        || (activeLayerId() === 'main' && item.kind === 'code_mode_operation'))) {
      if (!candidateNodes.has(article)) {
        candidateNodes.add(article);
        candidates.push({ article, item });
      }
    }
  }
  const scroller = el.timeline.closest('.timelinePane');
  const bounds = visibleTimelineBounds(scroller);
  let articleGeometryReadCount = 0;
  let ensuredDetailCount = 0;
  for (const { article, item } of candidates) {
    const rect = article.getBoundingClientRect();
    articleGeometryReadCount += 1;
    if (!rectIntersectsScrollport(rect, bounds, Boolean(scroller))) continue;
    const request = ensureEventDetail(item, { foldedCodeMode: state.sourceKind === 'codex' && !article.classList.contains('expanded') });
    if (request) pending.set(request, item.id);
    ensuredDetailCount += 1;
  }
  recordVisibleDetailScanObservation({
    mountedArticleCount: articles.length,
    candidateArticleCount: candidates.length,
    articleGeometryReadCount,
    scrollportGeometryReadCount: scroller ? 1 : 0,
    ensuredDetailCount,
  });
  return pending;
}

function queueVisibleDetailLoad() {
  if (state.detailViewportTimer) cancelAnimationFrame(state.detailViewportTimer);
  state.detailViewportTimer = requestAnimationFrame(loadVisibleExpandedDetails);
}

const TIMELINE_USER_INTENT_EXPIRY_MS = 250;
const TIMELINE_USER_SCROLL_SETTLE_MS = 120;

function clearTimelineUserPaginationIntent(expectedIntent = null) {
  const intent = state.timelineUserPaginationIntent;
  if (!intent || (expectedIntent && intent !== expectedIntent)) return false;
  if (state.timelineUserPaginationSettleTimer) clearTimeout(state.timelineUserPaginationSettleTimer);
  if (state.timelineUserPaginationCheckFrame) cancelAnimationFrame(state.timelineUserPaginationCheckFrame);
  state.timelineUserPaginationSettleTimer = 0;
  state.timelineUserPaginationCheckFrame = 0;
  state.timelineUserPaginationIntent = null;
  state.timelineUserPaginationHasDownwardScroll = false;
  paginationIntents.revokeUser(intent);
  return true;
}

function scheduleTimelineUserPaginationExpiry(intent, delay) {
  if (!intent || state.timelineUserPaginationIntent !== intent) return;
  if (state.timelineUserPaginationSettleTimer) clearTimeout(state.timelineUserPaginationSettleTimer);
  state.timelineUserPaginationSettleTimer = setTimeout(() => {
    state.timelineUserPaginationSettleTimer = 0;
    clearTimelineUserPaginationIntent(intent);
  }, delay);
}

function claimTimelineUserPaginationIntent(intent) {
  if (!intent
      || state.timelineUserPaginationIntent !== intent
      || !state.timelineUserPaginationHasDownwardScroll) return false;
  if (state.timelineUserPaginationSettleTimer) clearTimeout(state.timelineUserPaginationSettleTimer);
  if (state.timelineUserPaginationCheckFrame) cancelAnimationFrame(state.timelineUserPaginationCheckFrame);
  state.timelineUserPaginationSettleTimer = 0;
  state.timelineUserPaginationCheckFrame = 0;
  state.timelineUserPaginationIntent = null;
  state.timelineUserPaginationHasDownwardScroll = false;
  return true;
}

function recordTimelineUserPaginationScroll(scroller) {
  const scrollTop = Number(scroller?.scrollTop) || 0;
  const previousScrollTop = state.timelineLastScrollTop;
  state.timelineLastScrollTop = scrollTop;
  const intent = state.timelineUserPaginationIntent;
  if (!intent) return false;
  const delta = scrollTop - previousScrollTop;
  if (delta <= 0) {
    if (delta < 0) clearTimelineUserPaginationIntent(intent);
    return false;
  }
  state.timelineUserPaginationHasDownwardScroll = true;
  return true;
}

function maybeLoadMoreTimeline(scroller, hasDownwardScroll = false) {
  if (historyExcerptActive()) { clearTimelineUserPaginationIntent(); return; }
  const intent = state.timelineUserPaginationIntent;
  if (!intent) return;
  if (!hasDownwardScroll || !state.timelineUserPaginationHasDownwardScroll) return;
  if (!scroller || !state.selectedSessionId || state.timelineLoading || state.offset >= state.timelineTotal) {
    clearTimelineUserPaginationIntent(intent);
    return;
  }
  const remaining = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
  if (remaining > TIMELINE_AUTO_LOAD_SCROLL_THRESHOLD) {
    scheduleTimelineUserPaginationExpiry(intent, TIMELINE_USER_SCROLL_SETTLE_MS);
    return;
  }
  if (!claimTimelineUserPaginationIntent(intent)) return;
  loadTimeline(true, { paginationIntent: intent }).catch(showError);
}

function queueTimelinePaginationCheck(scroller, intent) {
  if (!scroller || !intent || state.timelineUserPaginationIntent !== intent) return;
  if (state.timelineUserPaginationCheckFrame) cancelAnimationFrame(state.timelineUserPaginationCheckFrame);
  state.timelineUserPaginationCheckFrame = requestAnimationFrame(() => {
    state.timelineUserPaginationCheckFrame = 0;
    if (state.timelineUserPaginationIntent !== intent) return;
    maybeLoadMoreTimeline(scroller, state.timelineUserPaginationHasDownwardScroll);
  });
}

const TIMELINE_SCROLL_KEYS = new Set([
  'ArrowDown',
  'ArrowUp',
  'End',
  'Home',
  'PageDown',
  'PageUp',
  ' ',
]);
const TIMELINE_PAGINATION_KEYS = new Set(['ArrowDown', 'End', 'PageDown', ' ']);

// A reader can hold the pane padding across the jump or a later correction.
// Record the instant scroll synchronously, before its scroll event arrives.
function recordProjectScrollPosition() {
  const press = state.projectScrollbarPress;
  if (press) press.top = press.scroller.scrollTop;
}

// Native scrollbars can consume the entire drag after pointerdown. Overlay
// scrollbars share the pane's padding, so confirm the gesture with a vertical
// scroll. An ordinary click on that same padding leaves the jump active.
function watchProjectScrollbar(event, scroller) {
  if (!scroller || event.target !== scroller || event.button !== 0
      || scroller.scrollHeight <= scroller.clientHeight) return;
  const context = state.projectReturnContext;
  const intent = state.timelineScrollIntentId;
  const press = { scroller, top: scroller.scrollTop };
  state.projectScrollbarPress = press;
  const gesture = new AbortController();
  const stop = () => {
    gesture.abort();
    if (state.projectScrollbarPress === press) state.projectScrollbarPress = null;
  };
  const options = { signal: gesture.signal, passive: true };
  const capture = { ...options, capture: true };
  for (const type of ['click', 'pointercancel', 'pointerdown']) document.addEventListener(type, stop, capture);
  window.addEventListener('blur', stop, options);
  // A track click can start scrolling just after pointerup.
  document.addEventListener('pointerup', () => setTimeout(stop, TIMELINE_USER_INTENT_EXPIRY_MS), { ...capture, once: true });
  const surface = scroller === document.scrollingElement ? document : scroller;
  surface.addEventListener('scroll', () => {
    if (scroller.scrollTop === press.top) return;
    stop();
    if (state.projectReturnContext === context && state.timelineScrollIntentId === intent) {
      state.timelineScrollIntentId += 1;
    }
  }, options);
}

// Mobile scrolls the document and PageDown can scroll a pane even when
// focus is on a card button. Neither case authorizes automatic pagination.
function interruptProjectArrival(event) {
  if (!state.projectReturnContext || state.searchScope !== 'session' || event.altKey || event.metaKey) return;
  // Ctrl+Home and Ctrl+End scroll the Timeline without authorizing pagination.
  if (event.ctrlKey && !(event.type === 'keydown' && (event.key === 'Home' || event.key === 'End'))) return;
  if (event.type === 'wheel' && !event.deltaY) return;
  if (event.type === 'keydown') {
    if (!TIMELINE_SCROLL_KEYS.has(event.key) || event.target.closest?.('input, select, textarea')) return;
    if (event.key === ' ' && event.target.closest?.('button, [role="button"]')) return;
  }
  const mobileEvents = state.mobileView === 'events' && window.matchMedia('(max-width: 760px)').matches;
  if (event.type === 'pointerdown') {
    watchProjectScrollbar(event, mobileEvents ? document.scrollingElement : timelinePane);
    return;
  }
  if (mobileEvents || timelinePane?.contains(event.target)) state.timelineScrollIntentId += 1;
}

function onTimelineUserScrollIntent(event) {
  if (event.type === 'keydown' && !TIMELINE_SCROLL_KEYS.has(event.key)) return;
  const scroller = event.currentTarget;
  const ownsKeyboardEnd = event.type === 'keydown'
    && event.key === 'End'
    && event.target === scroller;
  const interactiveTarget = event.target instanceof Element
    && event.target.closest('button, input, select, textarea, a[href], [role="button"]');
  if (event.type === 'pointerdown') {
    scroller.focus({ preventScroll: true });
  }
  if (interactiveTarget && event.type !== 'wheel') {
    clearTimelineUserPaginationIntent();
    state.timelineLastScrollTop = Number(scroller?.scrollTop) || 0;
    return;
  }
  if (event.type === 'pointerdown') {
    clearTimelineUserPaginationIntent();
    state.timelineLastScrollTop = Number(scroller?.scrollTop) || 0;
    return;
  }
  if (event.type === 'pointermove' && !event.buttons) return;
  if (event.type === 'pointermove') interruptProjectArrival(event);
  clearTimelineUserPaginationIntent();
  const scrollTop = Number(scroller?.scrollTop) || 0;
  const observedScrollDelta = scrollTop - state.timelineLastScrollTop;
  state.timelineLastScrollTop = scrollTop;
  const kind = event.type === 'wheel'
    ? 'wheel'
    : (event.type === 'touchmove' ? 'touch' : (event.type.startsWith('pointer') ? 'pointer' : 'keyboard'));
  const hasUnsupportedModifier = event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
  const qualifiesForPagination = !hasUnsupportedModifier
    && observedScrollDelta >= 0
    && (event.type !== 'keydown' || TIMELINE_PAGINATION_KEYS.has(event.key))
    && (event.type !== 'wheel' || event.deltaY > 0)
    && event.type !== 'pointerdown'
    && !state.timelineLoading
    && Boolean(state.selectedSessionId)
    && state.offset < state.timelineTotal;
  const intent = qualifiesForPagination ? paginationIntents.authorizeUser(kind) : null;
  state.timelineUserPaginationIntent = intent;
  state.timelineUserPaginationHasDownwardScroll = Boolean(intent && observedScrollDelta > 0);
  scheduleTimelineUserPaginationExpiry(intent, TIMELINE_USER_INTENT_EXPIRY_MS);
  if (state.timelineUserPaginationHasDownwardScroll) queueTimelinePaginationCheck(scroller, intent);
  if (intent && ownsKeyboardEnd) {
    event.preventDefault();
    scroller.scrollTop = scroller.scrollHeight;
  }
  if (!state.searchProgrammaticScroll.active) return;
  if (!hasUnsupportedModifier && (event.type !== 'wheel' || event.deltaY !== 0)) {
    // Stop the browser's search animation at the position reached by this
    // input. Clearing only the guard lets it pull the pane back before the
    // existing pagination intent can observe the user's downward scroll.
    scroller.scrollTo({ top: scroller.scrollTop, left: scroller.scrollLeft, behavior: 'instant' });
  }
  endProgrammaticSearchScrollGuard();
}

function onTimelinePaneScroll(event) {
  const searchScroll = state.searchProgrammaticScroll.active;
  const hasDownwardUserScroll = recordTimelineUserPaginationScroll(event.currentTarget);
  if (searchScroll) keepProgrammaticSearchScrollGuard();
  if (document.activeElement !== el.searchInput && !searchScroll) hideSearchAssist();
  queueVisibleDetailLoad();
  if (!searchScroll) maybeLoadMoreTimeline(event.currentTarget, hasDownwardUserScroll);
}

function updateSelectedTimelineEvent() {
  for (const article of el.timeline.querySelectorAll('.event[data-event-id]')) {
    article.classList.toggle('selected', article.dataset.eventId === state.selectedEventId);
  }
  trajectoryPresentationApi.syncTrajectorySelection(el.timeline, state.selectedEventId);
  syncEnclosingOperationAffordances();
}

function navigationCacheKey() {
  const search = currentSearchState();
  return JSON.stringify({
    sessionId: state.selectedSessionId,
    layer: search.layer,
    q: search.q,
    kind: search.kind,
    status: search.status,
    file: search.file,
    codeModeRequest: search.codeModeRequest,
  });
}

function invalidateNavigationCache() {
  requestOwners.navigation.abort();
  state.inspectorNavigationSettlement = null;
  state.navigationCache = { key: '', events: [], total: 0, pending: null };
  state.navigationLoadErrorKey = '';
}

function abortPendingNavigationLoad() {
  if (!state.navigationCache.pending) return false;
  requestOwners.navigation.abort();
  state.inspectorNavigationSettlement = null;
  state.navigationCache = { key: '', events: [], total: 0, pending: null };
  return true;
}

function currentNavigationCache() {
  const key = navigationCacheKey();
  return state.navigationCache.key === key && !state.navigationCache.pending ? state.navigationCache : null;
}

function currentNavigationPending() {
  const key = navigationCacheKey();
  return state.navigationCache.key === key ? state.navigationCache.pending : null;
}

function ensureNavigationEvents() {
  const key = navigationCacheKey();
  if (state.navigationCache.key === key && state.navigationCache.pending) return state.navigationCache.pending;
  if (state.navigationCache.key === key && state.navigationCache.events.length === state.navigationCache.total) {
    return Promise.resolve(state.navigationCache);
  }

  const owner = requestOwners.navigation.start(key);
  const pending = (async () => {
    const events = [];
    let total = 0;
    while (events.length === 0 || events.length < total) {
      if (!requestOwners.navigation.isCurrent(owner) || navigationCacheKey() !== key) return null;
      const data = await api(`/api/sessions/${encodeURIComponent(state.selectedSessionId)}/timeline${currentQuery({
        offset: events.length,
        limit: NAVIGATION_PAGE_LIMIT,
      })}`, { signal: owner.controller.signal });
      if (!requestOwners.navigation.isCurrent(owner) || navigationCacheKey() !== key) return null;
      total = data.total;
      events.push(...data.events);
      if (!data.events.length) break;
      if (events.length < total) {
        const selectedDetailKey = detailKey(
          state.selectedSessionId,
          activeLayerId(),
          state.detailView?.eventId || state.selectedEventId,
        );
        if (state.detailPending[selectedDetailKey]) {
          await state.detailPending[selectedDetailKey];
        }
        await new Promise((resolve) => setTimeout(resolve, NAVIGATION_BACKGROUND_PAGE_HANDOFF_MS));
      }
    }
    if (navigationCacheKey() !== key) return null;
    state.navigationCache = { key, events, total, pending: null };
    return state.navigationCache;
  })().catch((error) => {
    if (isIntentionalAbort(error)) {
      if (requestOwners.navigation.isCurrent(owner) && state.navigationCache.key === key) {
        state.navigationCache = { key: '', events: [], total: 0, pending: null };
      }
      return null;
    }
    throw error;
  }).finally(() => {
    const currentOwner = requestOwners.navigation.finish(owner);
    if (currentOwner && state.navigationCache.key === key) state.navigationCache.pending = null;
  });

  state.navigationCache = { key, events: [], total: 0, pending };
  return pending;
}

function navigationCategoriesForEvent(event, events) {
  return navigationApi.navigationCategoriesForEvent(event, events, NAVIGATION_CATEGORIES);
}

function defaultNavigationCategoryId(event, categories) {
  const preferred = [
    event.hasSearchHit ? 'search_hits' : '',
    isUpdatePlanEvent(event) ? 'update_plan' : '',
    event.kind === 'command' && event.status === 'failed' ? 'failed_commands' : '',
    event.kind === 'patch' && event.status === 'success' ? 'patch_applied' : '',
    event.kind === 'patch' && event.status === 'failed' ? 'patch_failed' : '',
    event.severity !== 'normal' || event.status === 'failed' ? 'errors_warnings' : '',
  ].filter(Boolean);
  for (const id of preferred) {
    if (categories.some((category) => category.id === id)) return id;
  }
  return categories[0]?.id || '';
}

function selectedNavigationCategoryId(event, categories) {
  if (state.navigationCategoryManualId && categories.some((category) => category.id === state.navigationCategoryManualId)) {
    state.navigationCategoryId = state.navigationCategoryManualId;
    return state.navigationCategoryManualId;
  }
  const next = defaultNavigationCategoryId(event, categories);
  state.navigationCategoryId = next;
  return next;
}

function renderInspectorNavigation(event, options = {}) {
  const cache = currentNavigationCache();
  if (!cache) {
    if (!options.pending) return '';
    return `<nav class="eventNavigator" aria-label="${escapeHtml(t('eventQuickNavigation'))}"><span class="navStatus">${escapeHtml(t('loadingNavigation'))}</span></nav>`;
  }
  const categories = navigationCategoriesForEvent(event, cache.events);
  if (!categories.length) return '';

  const categoryId = selectedNavigationCategoryId(event, categories);
  const category = categories.find((item) => item.id === categoryId) || categories[0];
  const matches = category.matchesInResult;
  const index = matches.findIndex((candidate) => candidate.id === event.id);
  const position = index >= 0 ? index + 1 : 0;
  const localizedCategoryLabel = (item) => i18n.t(state.locale, 'navigation', item.id) || item.label;
  const categoryControl = categories.length > 1
    ? `<select class="navSelect" data-navigation-category aria-label="${escapeHtml(t('quickNavigationCategory'))}">${categories.map((item) => (
      `<option value="${escapeHtml(item.id)}"${item.id === category.id ? ' selected' : ''}>${escapeHtml(`${localizedCategoryLabel(item)} (${item.matchesInResult.length})`)}</option>`
    )).join('')}</select>`
    : `<span class="navCategorySingle">${escapeHtml(localizedCategoryLabel(category))}</span>`;
  return `<nav class="eventNavigator" aria-label="${escapeHtml(t('eventQuickNavigation'))}">
    ${categoryControl}
    <button class="navBtn" type="button" data-detail-action="navigate-event" data-nav-direction="prev"${index <= 0 ? ' disabled' : ''}>${escapeHtml(t('previous'))}</button>
    <span class="navPosition">${escapeHtml(`${position}/${matches.length}`)}</span>
    <button class="navBtn" type="button" data-detail-action="navigate-event" data-nav-direction="next"${index < 0 || index >= matches.length - 1 ? ' disabled' : ''}>${escapeHtml(t('next'))}</button>
  </nav>`;
}

function currentSelectedEvent() {
  return currentTimelineEvent(state.selectedEventId)
    || detachedContextEvent(state.selectedEventId)
    || currentNavigationCache()?.events.find((candidate) => candidate.id === state.selectedEventId)
    || null;
}

function renderedTimelineEvents() {
  if (historyExcerptActive()) return [...(state.historyEvidence.events?.values() || [])];
  return navigationApi.withTemporaryEventReveal(state.currentEvents, state.temporaryEventReveal);
}

function currentTimelineEvent(eventId, purpose = 'canonical') {
  return (historyExcerptActive() && historyContextEvent(eventId)) || canonicalTimelineEvent(eventId, purpose)
    || (state.temporaryEventReveal?.event.id === eventId ? state.temporaryEventReveal.event : null);
}

async function ensureEventLoaded(eventId, options = {}) {
  const { current = captureSelectionGuard(), ...loadingOptions } = options;
  if (hasCanonicalTimelineEvent(eventId)) return current();
  while (current() && state.offset < state.timelineTotal) {
    await waitForTimelineIdle();
    if (!current()) return false;
    if (hasCanonicalTimelineEvent(eventId)) return true;
    const loaded = await loadTimeline(true, {
      ...loadingOptions,
      paginationIntent: paginationIntent(options.paginationIntentKind || 'selected-event-navigation'),
    });
    if (!loaded || !current()) return false;
    if (hasCanonicalTimelineEvent(eventId)) return true;
  }
  return false;
}

function scrollToTimelineEvent(eventId, options = {}) {
  const article = el.timeline.querySelector(`[data-event-id="${CSS.escape(eventId)}"]`);
  if (article) {
    beginProgrammaticSearchScroll();
    article.scrollIntoView({ block: 'center', behavior: options.behavior || 'smooth' });
  }
}

function inspectContextParent(parent, sourceEventId = '') {
  if (!parent?.id) return false;
  state.contextParentCache[String(parent.id)] = parent;
  clearContextReveal({ render: false, clearParentCache: false });
  showInspector(parent, { origin: DETAIL_VIEW_ORIGIN_USER });
  if (hasCanonicalTimelineEvent(parent.id)) scrollToTimelineEvent(parent.id);
  return true;
}

async function revealEnclosingOperation(sourceEvent) {
  const source = sourceEvent && currentTimelineEvent(sourceEvent.id) || sourceEvent;
  const parentId = navigationApi.enclosingOperationParentId(source);
  if (!source?.id || !parentId || !state.selectedSessionId || state.searchScope !== 'session') return false;
  const materialized = canonicalTimelineEvent(parentId);
  if (materialized && displayState(materialized) !== 'hidden') {
    return inspectContextParent(materialized, source.id);
  }

  const sessionId = state.selectedSessionId;
  const layer = activeLayerId();
  const dataContext = timelineDataContextKey();
  const foldingContext = foldingProfileSearchContextKey();
  const detailGeneration = state.detailCacheGeneration;
  const requestContext = JSON.stringify([
    sessionId,
    layer,
    source.id,
    parentId,
    dataContext,
    foldingContext,
    detailGeneration,
  ]);
  clearContextReveal({ render: false });
  const requestId = state.contextRevealRequestId + 1;
  state.contextRevealRequestId = requestId;
  const owner = requestOwners.contextEventEnvelope.start(requestContext);
  state.contextRevealPending = {
    requestId,
    sourceEventId: source.id,
    parentEventId: parentId,
    dataContext,
    foldingContext,
    detailGeneration,
  };
  syncEnclosingOperationAffordances();
  try {
    const parent = await api(`/api/sessions/${encodeURIComponent(sessionId)}/events/${encodeURIComponent(parentId)}?layer=${encodeURIComponent(layer)}&locale=${encodeURIComponent(state.locale)}`, {
      signal: owner.controller.signal,
    });
    const currentSource = currentTimelineEvent(source.id);
    if (!requestOwners.contextEventEnvelope.isCurrent(owner)
        || state.contextRevealRequestId !== requestId
        || state.contextRevealPending?.requestId !== requestId
        || state.selectedSessionId !== sessionId
        || state.searchScope !== 'session'
        || activeLayerId() !== layer
        || dataContext !== timelineDataContextKey()
        || foldingContext !== foldingProfileSearchContextKey()
        || detailGeneration !== state.detailCacheGeneration
        || !currentSource
        || navigationApi.enclosingOperationParentId(currentSource) !== parentId) return false;
    if (!parent || String(parent.id || '') !== parentId) return false;
    state.contextReveal = {
      sessionId,
      layerId: layer,
      dataContext,
      sourceEventId: source.id,
      parentEventId: parentId,
      parentEvent: parent,
      foldingContext,
      detailGeneration,
    };
    state.contextRevealPending = null;
    syncContextRevealDom();
    return true;
  } catch (error) {
    if (isIntentionalAbort(error)) return false;
    throw error;
  } finally {
    const currentOwner = requestOwners.contextEventEnvelope.finish(owner);
    if (currentOwner && state.contextRevealRequestId === requestId) {
      state.contextRevealPending = null;
      syncEnclosingOperationAffordances();
    }
  }
}

async function inspectAndRevealEvent(target, options = {}) {
  const current = options.current || captureSelectionGuard();
  if (!current()) return false;
  if (options.temporary) {
    setTemporaryEventReveal({
      sourceEventId: options.sourceEventId || '',
      event: target,
    });
    renderTimeline();
  } else if (!await ensureEventLoaded(target.id, { current })) return false;
  if (!current()) return false;
  const loaded = currentTimelineEvent(target.id) || target;
  if (displayState(loaded) === 'hidden') {
    setNavigationEventReveal({ sessionId: state.selectedSessionId, layerId: activeLayerId(), eventId: loaded.id });
    renderTimeline();
  }
  showInspector(loaded, { replace: options.replace !== false, origin: DETAIL_VIEW_ORIGIN_USER });
  scrollToTimelineEvent(loaded.id);
}

async function navigateToLayerEvent(targetLayerId, targetEventId, options = {}) {
  if (!['main', 'protocol', 'raw'].includes(targetLayerId)
      || !targetEventId
      || !state.selectedSessionId
      || state.searchScope !== 'session') return false;
  const sessionId = state.selectedSessionId;
  const selectionIntentId = ++state.eventSelectionIntentId;
  const readingNavigationId = state.readingNavigationId;
  const sourceEventId = options.sourceEventId ?? state.selectedEventId;
  // changeLayer establishes its own destination context synchronously. Capture after that
  // transition but before awaiting its requests, so our own layer change does not invalidate us.
  const layerLoading = activeLayerId() !== targetLayerId
    ? changeLayer(targetLayerId, { restoreFocus: false }) : null;
  const scope = readingScopeKey();
  const context = timelineSearchSurfaceContextKey();
  const mobileView = state.mobileView;
  const current = () => selectionIntentId === state.eventSelectionIntentId
    && state.readingNavigationId === readingNavigationId && state.selectedSessionId === sessionId
    && state.searchScope === 'session' && activeLayerId() === targetLayerId
    && scope === readingScopeKey() && context === timelineSearchSurfaceContextKey() && mobileView === state.mobileView;
  if (layerLoading) {
    try { await layerLoading; } catch (error) {
      if (!current() || isIntentionalAbort(error)) return false;
      throw error;
    }
  }
  if (!current()) return false;

  let target = canonicalTimelineEvent(targetEventId);
  if (!target) {
    const requestLocale = state.locale;
    const requestContext = JSON.stringify([
      sessionId,
      targetLayerId,
      targetEventId,
      requestLocale,
    ]);
    const owner = requestOwners.eventEnvelope.start(requestContext);
    try {
      target = await api(`/api/sessions/${encodeURIComponent(sessionId)}/events/${encodeURIComponent(targetEventId)}?layer=${encodeURIComponent(targetLayerId)}&locale=${encodeURIComponent(requestLocale)}`, {
        signal: owner.controller.signal,
      });
      if (!requestOwners.eventEnvelope.isCurrent(owner) || !current()) return false;
    } catch (error) {
      if (isIntentionalAbort(error) || !requestOwners.eventEnvelope.isCurrent(owner) || !current()) return false;
      throw error;
    } finally {
      requestOwners.eventEnvelope.finish(owner);
    }
  }
  // No selection, reveal, viewport or surface mutation may precede this final check.
  if (!current() || !target || target.id !== targetEventId || target.layer !== targetLayerId) return false;

  const canonical = canonicalTimelineEvent(targetEventId);
  setTemporaryEventReveal(canonical ? null : { sourceEventId, event: target });
  setNavigationEventReveal({
    sessionId,
    layerId: targetLayerId,
    eventId: targetEventId,
    ...(options.nearbyIds ? { nearbyIds: options.nearbyIds, expandInline: options.expandInline } : {}),
  });
  renderTimeline();
  const selected = currentTimelineEvent(targetEventId) || target;
  const settlement = showInspector(selected, {
    replace: true, origin: DETAIL_VIEW_ORIGIN_USER, mobileView: options.mobileView, passive: true,
  });
  if (options.updateEventLink) syncStaticEventLink(selected);
  if (options.scroll !== false) scrollToTimelineEvent(targetEventId, { behavior: options.scrollBehavior });
  if (options.settleInspector) await settlement;
  return true;
}

async function inspectEventRef(eventId) {
  if (!eventId) return;
  state.eventSelectionIntentId += 1;
  const selectionCurrent = captureSelectionGuard();
  const sourceEventId = state.selectedEventId;
  const current = currentTimelineEvent(eventId);
  const requestContext = JSON.stringify([state.selectedSessionId, activeLayerId(), eventId, state.locale]);
  const owner = requestOwners.eventEnvelope.start(requestContext);
  let target = current;
  try {
    target = target || await api(`/api/sessions/${encodeURIComponent(state.selectedSessionId)}/events/${encodeURIComponent(eventId)}?layer=${encodeURIComponent(activeLayerId())}&locale=${encodeURIComponent(state.locale)}`, {
      signal: owner.controller.signal,
    });
    if (!requestOwners.eventEnvelope.isCurrent(owner) || !selectionCurrent()) return false;
  } catch (error) {
    if (isIntentionalAbort(error)) return false;
    throw error;
  } finally {
    requestOwners.eventEnvelope.finish(owner);
  }
  await inspectAndRevealEvent(target, {
    temporary: !current,
    sourceEventId,
    replace: false,
    current: selectionCurrent,
  });
  return true;
}

async function navigateSelectedEvent(direction) {
  const current = currentSelectedEvent();
  if (!current) return;
  state.eventSelectionIntentId += 1;
  const selectionCurrent = captureSelectionGuard();
  const cache = await ensureNavigationEvents();
  if (!cache || !selectionCurrent()) return;
  const categories = navigationCategoriesForEvent(current, cache.events);
  if (!categories.length) return;
  const categoryId = selectedNavigationCategoryId(current, categories);
  const category = categories.find((item) => item.id === categoryId) || categories[0];
  const matches = category.matchesInResult;
  const index = matches.findIndex((event) => event.id === current.id);
  const nextIndex = direction === 'next' ? index + 1 : index - 1;
  if (index < 0 || nextIndex < 0 || nextIndex >= matches.length) return;
  await inspectAndRevealEvent(matches[nextIndex], { current: selectionCurrent });
}

function isSelectedEventDetailView(view = state.detailView) {
  return view?.type === 'inspector' || view?.type === 'rawRefs';
}

function returnableRulesEventDetailView() {
  if (state.detailView?.type !== 'profileRules' || state.detailView?.returnToEvent !== true) return null;
  const topHistory = state.detailHistory[state.detailHistory.length - 1];
  return isSelectedEventDetailView(topHistory) ? topHistory : null;
}

function activeOrReturnableEventDetailView() {
  return isSelectedEventDetailView(state.detailView)
    ? state.detailView
    : returnableRulesEventDetailView();
}

function detailViewOrigin(type, eventId, options = {}) {
  if (options.origin) return options.origin;
  if (options.replace && state.detailView?.type === type && state.detailView?.eventId === eventId) {
    return state.detailView.origin || DETAIL_VIEW_ORIGIN_USER;
  }
  return DETAIL_VIEW_ORIGIN_USER;
}

function eventDetailView(type, eventId, options = {}) {
  return { type, eventId, origin: detailViewOrigin(type, eventId, options) };
}

function rulesReturnEvent(view = returnableRulesEventDetailView()) {
  return view?.detachedContextKey === timelineDataContextKey() ? view.detachedEvent : null;
}

function selectedEventInCurrentTimeline() {
  const eventId = state.detailView?.eventId || state.selectedEventId;
  if (!eventId) return null;
  return currentTimelineEvent(eventId) || detachedContextEvent(eventId) || rulesReturnEvent();
}

function eventForDetailView(view = state.detailView) {
  const eventId = String(view?.eventId || '');
  if (!eventId) return null;
  return currentTimelineEvent(eventId)
    || detachedContextEvent(eventId)
    || currentNavigationCache()?.events.find((candidate) => candidate.id === eventId)
    || null;
}

function convergeSelectedEventDetailView(options = {}) {
  const eventView = activeOrReturnableEventDetailView();
  if (!eventView) return false;
  const item = selectedEventInCurrentTimeline();
  if (!item) {
    closeDetailView();
    return true;
  }
  if (eventView.origin !== DETAIL_VIEW_ORIGIN_SEARCH) return false;
  const query = currentSearchState().q;
  if (!query) {
    closeDetailView();
    return true;
  }
  if (!options.refreshedHitState) return false;
  if (!state.timelineSearchMatchCount || !item.hasSearchHit) {
    closeDetailView();
    return true;
  }
  return false;
}

function pushDetailView(nextView) {
  if (state.detailView && !(state.detailView.type === 'profileRules' && state.detailView.returnToEvent === true)) {
    const previousView = nextView.origin === DETAIL_VIEW_ORIGIN_USER
      && isSelectedEventDetailView(state.detailView)
      && state.detailView.eventId === nextView.eventId
      ? { ...state.detailView, origin: DETAIL_VIEW_ORIGIN_USER }
      : state.detailView;
    state.detailHistory.push(previousView);
  }
  state.detailView = nextView;
  return reconcileDetailViewState();
}

function replaceDetailView(nextView) {
  state.detailView = nextView;
  return reconcileDetailViewState();
}

function reconcileDetailViewState() {
  const reconciled = navigationApi.reconcileTemporaryEventReveal({
    reveal: state.temporaryEventReveal,
    detailView: state.detailView,
    history: state.detailHistory,
  });
  state.selectedEventId = reconciled.selectedEventId;
  setTemporaryEventReveal(reconciled.reveal);
  state.detailHistory = reconciled.history;
  return reconciled.cleared;
}

function closeDetailView() {
  if (historyExcerptActive()) cancelHistoryNavigation();
  else leaveHistoryEvidence();
  clearContextReveal({ render: false });
  invalidateDetailSelection();
  state.detailHistory = [];
  state.selectedEventId = '';
  state.navigationCategoryId = '';
  state.navigationCategoryManualId = '';
  const hadTemporaryReveal = Boolean(state.temporaryEventReveal);
  setTemporaryEventReveal(null);
  state.detailView = { type: 'profileRules' };
  renderProfileRulesPane();
  if (hadTemporaryReveal) renderTimeline();
  updateSelectedTimelineEvent();
  renderHistoryEvidence();
}

function backDetailView() {
  state.eventSelectionIntentId += 1;
  const detachedEvent = rulesReturnEvent();
  clearContextReveal({ render: false });
  const previous = state.detailHistory.pop() || { type: 'profileRules' };
  if (detachedEvent) state.contextParentCache[previous.eventId] = detachedEvent;
  state.detailView = previous;
  const clearedTemporaryReveal = reconcileDetailViewState();
  if (clearedTemporaryReveal) renderTimeline();
  renderCurrentDetailView();
  const event = eventForDetailView();
  if (event) syncStaticEventLink(event);
  else clearStaticEventLink();
}

function renderCurrentDetailView(mobileView) {
  if (state.detailView.type === 'inspector') {
    const item = eventForDetailView();
    if (item) showInspector(item, { replace: true, passive: true, mobileView });
    else closeDetailView();
    return;
  }
  if (state.detailView.type === 'rawRefs') {
    const item = eventForDetailView();
    if (item) showRaw(item, { replace: true, passive: true, mobileView }).catch(showError);
    else closeDetailView();
    return;
  }
  renderProfileRulesPane();
}

function refreshSearchSensitiveDetailView() {
  if (isSelectedEventDetailView()) {
    renderCurrentDetailView(state.mobileView);
  }
}

async function readFromSelectedEvent() {
  const anchor = { ...captureFocusAnchor(), detailType: 'inspector' };
  if (!anchor.hadSelection) return;
  // Clearing filters can restore the search key that queued a passive first-hit selection.
  clearTimeout(state.searchHighlightTimer);
  state.searchHighlightTimer = 0;
  resetDetailPane();
  hideSearchAssist();
  state.searchScope = 'session';
  state.projectSearchPendingContext = '';
  state.searchFilters = { file: '', kind: '', status: '', codeModeRequest: '' };
  state.layerId = 'main';
  el.layerSelect.value = state.layerId;
  preferenceStorage.setItem('sessionAnalyzer.layer', state.layerId);
  syncSearchInputValue();
  state.searchStructureKey = structuredSearchKey();
  syncSearchAssistControls();
  renderSearchAssistChips();
  beginSearchTargetContextTransition();
  clearQueuedSearchNavigations();
  updateProfileApplicabilityUi();
  const current = captureFocusRestoreGuard();
  try {
    await loadTimeline(false, { keepScroll: true, viewportPolicy: 'focus-restore' });
  } catch (error) {
    if (!current() || isIntentionalAbort(error)) return;
    throw error;
  }
  await restoreFocus(anchor, { current, mobileView: 'events' });
  updateMetricActionStates();
}

function renderDetailShell({
  title,
  subtitle = '',
  actions = '',
  body = '',
  closeable = true,
  backable = state.detailHistory.length > 0,
  headerClass = '',
  refreshSearch = true,
}) {
  updateDetailViewChrome();
  actions = renderReadingReturnAction() + actions;
  const hasChromeControls = backable || closeable;
  const resolvedHeaderClass = [headerClass, hasChromeControls ? 'detailChromeHeader' : ''].filter(Boolean).join(' ');
  const backButton = backable
    ? `<button class="detailIconBtn detailBackBtn" type="button" data-detail-action="back" aria-label="${escapeHtml(t('back'))}" title="${escapeHtml(t('back'))}">&larr;</button>`
    : '';
  const closeButton = closeable
    ? `<button class="detailIconBtn detailCloseBtn" type="button" data-detail-action="close" aria-label="${escapeHtml(t('close'))}" title="${escapeHtml(t('close'))}">&times;</button>`
    : '';
  el.detail.innerHTML = `<article class="detailView">
    <header class="detailViewHeader ${escapeHtml(resolvedHeaderClass)}">
      ${backButton}
      <div class="detailViewTitle">
        <h2>${escapeHtml(title)}</h2>
        ${subtitle ? `<p>${escapeHtml(subtitle)}</p>` : ''}
      </div>
      ${closeButton}
      ${actions ? `<div class="detailViewActions">${actions}</div>` : ''}
    </header>
    ${body}
  </article>`;
  state.searchSurfaceContexts.detail = detailSearchSurfaceContextKey();
  syncProfileInfoSlot();
  if (refreshSearch) refreshSearchHighlights({ preserveActive: true });
}

function renderProfileRulesPane(options = {}) {
  const topHistory = state.detailHistory[state.detailHistory.length - 1];
  const keepEventReturn = (options.preserveEventReturn === true || state.detailView?.returnToEvent === true)
    && state.searchScope === 'session'
    && profileAppliesToActiveLayer()
    && isSelectedEventDetailView(topHistory);
  if (!options.preserveTimelinePresentation) {
    clearContextReveal({ render: false });
    invalidateDetailSelection();
    state.detailView = keepEventReturn
      ? { type: 'profileRules', returnToEvent: true, eventId: String(topHistory.eventId || '') }
      : { type: 'profileRules' };
    const clearedTemporaryReveal = reconcileDetailViewState();
    if (!state.selectedEventId) {
      state.navigationCategoryId = '';
      state.navigationCategoryManualId = '';
    }
    if (clearedTemporaryReveal) renderTimeline();
  }
  if (options.reveal === true) setMobileView('detail', { scroll: false });
  updateSelectedTimelineEvent();
  updateDetailViewChrome();
  if (state.searchScope === 'project') {
    el.detail.innerHTML = '';
    state.searchSurfaceContexts.detail = '';
    return;
  }
  const canReturnToEvent = Boolean(returnableRulesEventDetailView());
  if (!profileAppliesToActiveLayer()) {
    const layer = activeLayerId();
    const fixedRuleText = layer === 'protocol'
      ? t('protocolFixedRules')
      : t('rawFixedRules');
    renderDetailShell({
      title: t('foldingStrategy'),
      subtitle: t('fixedRuleSubtitle', { layer: activeLayerLabel() }),
      actions: `<button class="smallBtn" type="button" data-detail-action="view-main-layer">${escapeHtml(t('viewMainTimeline'))}</button>`,
      headerClass: 'profileDetailHeader',
      closeable: false,
      backable: canReturnToEvent,
      refreshSearch: options.refreshSearch !== false,
      body: `<section class="profileRules profileRulesInactive">
        <div class="notice info">
          <p>${escapeHtml(t('fixedProfileRules'))}</p>
        </div>
        <section class="profileRuleSection">
          <h3>${escapeHtml(activeLayerLabel())}</h3>
          <p class="profileInactiveText">${escapeHtml(fixedRuleText)}</p>
        </section>
      </section>`,
    });
    return;
  }
  if (!state.profileDraft) resetProfileDraft();
  const profile = activeProfile();
  const draft = state.profileDraft || cloneProfile(profile);
  const dirty = profileDirty();
  const status = dirty ? t('unsavedPreview') : '';
  const activeDisplayName = dirty && isBuiltinProfile(profile.id)
    ? nextCustomProfileName(profile.id)
    : profile.name;
  const profileOptions = state.profiles.map((item) => {
    const name = dirty && item.id === state.profileId && isBuiltinProfile(item.id)
      ? nextCustomProfileName(item.id)
      : item.name;
    return `<option value="${escapeHtml(item.id)}"${item.id === state.profileId ? ' selected' : ''}>${escapeHtml(name)}</option>`;
  }).join('');
  const stateOptions = (value, includeDisabled = false, states = DISPLAY_STATES, emptyLabel = t('disabled')) => [
    includeDisabled ? `<option value=""${value ? '' : ' selected'}>${escapeHtml(emptyLabel)}</option>` : '',
    ...states.map((stateId) => `<option value="${stateId}"${stateId === value ? ' selected' : ''}>${escapeHtml(displayStateLabel(stateId))}</option>`),
  ].join('');
  const rules = normalizeRules(draft.rules);
  const savedRules = normalizeRules(profile.rules);
  const conditionMap = new Map(rules.conditions.map((condition) => [condition.id, condition.state]));
  const savedConditionMap = new Map(savedRules.conditions.map((condition) => [condition.id, condition.state]));
  const editableKindCounts = new Map((state.sessionEventKinds?.main || [])
    .filter((item) => !item?.matchField)
    .map((item) => [String(item?.value || '').trim(), Number(item?.count || 0)]));
  const renderKindRow = (kind) => {
    const display = rules.kindStates[kind] || '';
    const inheritedOtherToolDisplay = ['agent_coordination', 'read'].includes(kind) && !display
      ? evaluateDisplayStateFromRules({
        kind,
        subtype: '',
        toolName: '',
        status: 'success',
        severity: 'normal',
        touchedFiles: [],
      }, rules)
      : '';
    const count = editableKindCounts.get(kind) || 0;
    const metadata = [
      `<code>${escapeHtml(kind)}</code>`,
      count ? escapeHtml(t('suggestionEventCount', { count })) : '',
    ].filter(Boolean).join('<span aria-hidden="true">·</span>');
    return `<label class="profileRuleRow">
      <span>
        <strong>${escapeHtml(kindLabel(kind))}</strong>
        <span class="profileRuleMeta">${metadata}</span>
      </span>
      <select data-profile-kind="${escapeHtml(kind)}">
        <option value=""${display ? '' : ' selected'}>${inheritedOtherToolDisplay
    ? escapeHtml(t('inheritOrdinaryToolState', { state: displayStateLabel(inheritedOtherToolDisplay) }))
    : `${escapeHtml(displayStateLabel(rules.fallback))} (${escapeHtml(t('default'))})`}</option>
        ${DISPLAY_STATES.map((stateId) => `<option value="${stateId}"${stateId === display ? ' selected' : ''}>${escapeHtml(displayStateLabel(stateId))}</option>`).join('')}
      </select>
    </label>`;
  };
  const renderCodeModeRequestRow = (request) => {
    const display = rules.codeModeRequestStates[request.value] || '';
    const savedDisplay = savedRules.codeModeRequestStates[request.value] || '';
    const inheritedDisplay = inheritedCodeModeRequestState(request.value, rules);
    const changed = display !== savedDisplay;
    const label = request.displayLabel || request.label || codeModeRequestDisplayLabel(request.value) || request.value;
    const metadata = [
      `<code>${escapeHtml(request.value)}</code>`,
      request.historical ? escapeHtml(t('historicalRule')) : '',
      request.count ? escapeHtml(t('suggestionEventCount', { count: request.count })) : '',
      changed ? `<span class="profileRuleChanged">${escapeHtml(t('changed'))}</span>` : '',
    ].filter(Boolean).join('<span aria-hidden="true">·</span>');
    return `<label class="profileRuleRow" data-profile-code-mode-request-row="${escapeHtml(request.value)}">
      <span>
        <strong>${escapeHtml(label)}</strong>
        <span class="profileRuleMeta">${metadata}</span>
      </span>
      <select data-profile-code-mode-request="${escapeHtml(request.value)}">
        <option value=""${display ? '' : ' selected'}>${escapeHtml(t('inheritOrdinaryToolState', {
          state: displayStateLabel(inheritedDisplay),
        }))}</option>
        ${DISPLAY_STATES.map((stateId) => `<option value="${stateId}"${stateId === display ? ' selected' : ''}>${escapeHtml(displayStateLabel(stateId))}</option>`).join('')}
      </select>
    </label>`;
  };
  const explicitKinds = knownEventKinds().filter((kind) => rules.kindStates[kind]);
  const defaultKinds = knownEventKinds().filter((kind) => !rules.kindStates[kind]);
  const codeModeRequestCatalog = profileCodeModeRequestCatalog(rules);
  const codeModeRequestRows = codeModeRequestCatalog.current.map(renderCodeModeRequestRow).join('');
  const historicalCodeModeRequestRows = codeModeRequestCatalog.historical.map(renderCodeModeRequestRow).join('');
  const codeModeOperationCount = normalizedKindOptions('main')
    .find((option) => option.value === 'code_mode_operation')?.count || 0;
  const codeModeScriptState = conditionMap.get('codeModeScriptOperation') || '';
  const codeModeScriptChanged = codeModeScriptState !== (savedConditionMap.get('codeModeScriptOperation') || '');
  const codeModeScriptMetadata = codeModeScriptChanged
    ? `<span class="profileRuleMeta"><span class="profileRuleChanged">${escapeHtml(t('changed'))}</span></span>`
    : '';
  const codeModeScriptRow = `<label class="profileRuleRow">
    <span>
      <strong>${escapeHtml(t('codeModeScriptOperation'))}</strong>
      ${codeModeScriptMetadata}
    </span>
    <select data-profile-condition="codeModeScriptOperation">${stateOptions(
    codeModeScriptState,
    true,
    CONDITION_DISPLAY_STATES,
    t('inheritOrdinaryToolState', {
      state: displayStateLabel(inheritedCodeModeRequestState('', rules)),
    }),
  )}</select>
  </label>`;
  const codeModeRuleSubgroup = `<div class="profileRuleSubgroup" data-profile-section="code-mode">
    <p><strong>${escapeHtml(t('codeModeRules'))}</strong> · ${escapeHtml(t('codeModeRulesDescription'))}</p>
    <div class="profileRuleList">${codeModeScriptRow}${codeModeRequestRows}</div>
    ${historicalCodeModeRequestRows ? `<details class="profileRuleDetails">
      <summary>${escapeHtml(t('codeModeRequestHistoricalGroup'))}</summary>
      <div class="profileRuleList">${historicalCodeModeRequestRows}</div>
    </details>` : ''}
  </div>`;
  const renderKindGroup = (entry, includeCodeMode = false) => `<section class="profileRuleGroup">
    <h4>${escapeHtml(editableKindGroupLabel(entry.group))}</h4>
    <p>${escapeHtml(t(`kindGroup${entry.group.id[0].toUpperCase()}${entry.group.id.slice(1)}Description`))}</p>
    ${entry.kinds.length ? `<div class="profileRuleList">${entry.kinds.map(renderKindRow).join('')}</div>` : ''}
    ${includeCodeMode ? codeModeRuleSubgroup : ''}
  </section>`;
  const explicitKindGroups = groupedEditableKinds(explicitKinds);
  const hasCodeModeControls = codeModeOperationCount > 0
    || codeModeScriptState
    || codeModeRequestCatalog.current.length > 0
    || codeModeRequestCatalog.historical.length > 0;
  if (hasCodeModeControls && !explicitKindGroups.some((entry) => entry.group.id === 'commonWork')) {
    const commonWorkGroup = EDITABLE_KIND_GROUPS.find((group) => group.id === 'commonWork');
    if (commonWorkGroup) {
      explicitKindGroups.push({ group: commonWorkGroup, kinds: [] });
      explicitKindGroups.sort((left, right) => left.group.priority - right.group.priority);
    }
  }
  const explicitKindRows = explicitKindGroups
    .map((entry) => renderKindGroup(entry, hasCodeModeControls && entry.group.id === 'commonWork'))
    .join('');
  const defaultKindRows = groupedEditableKinds(defaultKinds)
    .map((entry) => renderKindGroup(entry))
    .join('');
  const genericConditionDefinitions = conditionDefinitions().filter((condition) => condition.id !== 'codeModeScriptOperation');
  const activeConditionRows = genericConditionDefinitions.filter((condition) => conditionMap.has(condition.id)).map((condition) => (
    `<label class="profileRuleRow">
      <span>
        <strong>${escapeHtml(condition.name)}</strong>
        <span title="${escapeHtml(condition.description)}">${escapeHtml(condition.description)}</span>
      </span>
      <select data-profile-condition="${escapeHtml(condition.id)}">${stateOptions(conditionMap.get(condition.id) || '', true, CONDITION_DISPLAY_STATES)}</select>
    </label>`
  )).join('');
  const inactiveConditionRows = genericConditionDefinitions.filter((condition) => !conditionMap.has(condition.id)).map((condition) => (
    `<label class="profileRuleRow">
      <span>
        <strong>${escapeHtml(condition.name)}</strong>
        <span title="${escapeHtml(condition.description)}">${escapeHtml(condition.description)}</span>
      </span>
      <select data-profile-condition="${escapeHtml(condition.id)}">${stateOptions('', true, CONDITION_DISPLAY_STATES)}</select>
    </label>`
  )).join('');
  const defaultKindNames = defaultKinds.map((kind) => kindLabel(kind)).join(', ');
  const saveIcon = `<svg class="profileActionIcon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M5 3h12l2 2v16H5z"></path>
    <path d="M8 3v6h8V3"></path>
    <path d="M8 21v-7h8v7"></path>
  </svg>`;
  const cancelIcon = `<svg class="profileActionIcon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M6 6l12 12"></path>
    <path d="M18 6L6 18"></path>
  </svg>`;
  const editActions = dirty
    ? `<span class="profileActionButtons">
      <button class="smallBtn profileActionIconBtn" type="button" data-detail-action="save-profile" aria-label="${escapeHtml(t('saveProfileChanges'))}" title="${escapeHtml(t('save'))}">${saveIcon}</button>
      <button class="smallBtn profileActionIconBtn" type="button" data-detail-action="cancel-profile" aria-label="${escapeHtml(t('cancelProfileChanges'))}" title="${escapeHtml(t('cancel'))}">${cancelIcon}</button>
    </span>`
    : '';
  const actions = `<div class="profileActionStack">
      <span class="profileActiveNameBadge">${escapeHtml(activeDisplayName)}</span>
      <div class="profilePickerCompact" data-profile-picker-host="detail">
        <select data-profile-picker aria-label="${escapeHtml(t('strategy'))}">${profileOptions}</select>
      </div>
      ${editActions}
  </div>`;
  renderDetailShell({
    title: t('foldingStrategy'),
    subtitle: status,
    actions,
    headerClass: 'profileDetailHeader',
    closeable: false,
    backable: canReturnToEvent,
    refreshSearch: options.refreshSearch !== false,
    body: `<section class="profileRules">
      ${draft.description ? `<p class="profileStrategyDescription">${escapeHtml(draft.description)}</p>` : ''}
      <section class="profileRuleSection">
        <div class="profileRuleSectionHeader">
          <h3>${escapeHtml(t('eventKinds'))}</h3>
        </div>
        <div class="profileRuleList">${explicitKindRows || `<div class="profileRuleEmpty">${escapeHtml(t('noExplicitKindRules'))}</div>`}</div>
      </section>
      ${defaultKinds.length ? `<details class="profileRuleDetails" data-profile-default-kinds>
        <summary>
          <span>${escapeHtml(t('defaultKindCount', { count: defaultKinds.length }))}</span>
          <label class="profileDefaultInline">
            <span>${escapeHtml(t('default'))}</span>
            <select data-profile-fallback>${stateOptions(rules.fallback)}</select>
          </label>
        </summary>
        <p>${escapeHtml(defaultKindNames)}</p>
        <div class="profileRuleList">${defaultKindRows}</div>
      </details>` : ''}
      <section class="profileRuleSection">
        <h3>${escapeHtml(t('conditions'))}</h3>
        <div class="profileRuleList">${activeConditionRows || `<div class="profileRuleEmpty">${escapeHtml(t('noActiveConditions'))}</div>`}</div>
      </section>
      <details class="profileRuleDetails">
        <summary>${escapeHtml(t('inactiveConditions', {
          count: genericConditionDefinitions.filter((condition) => !conditionMap.has(condition.id)).length,
        }))}</summary>
        <div class="profileRuleList">${inactiveConditionRows}</div>
      </details>
    </section>`,
  });
}

function rerenderCurrentInspectorNavigation() {
  if (state.detailView.type !== 'inspector') return;
  const item = selectedEventInCurrentTimeline();
  if (!item) return;
  // Trajectory can settle its Inspector navigation after the find render.
  const restoreAction = captureCollaborationRefreshFocus();
  showInspector(item, { replace: true, mobileView: state.mobileView, passive: true });
  restoreAction?.();
}

function renderInspectorPresentation(event, options = {}) {
  const key = detailKey(state.selectedSessionId, activeLayerId(), event.id);
  const refs = sourceRefs(event);
  const preview = event.snippet || event.preview || '';
  const detail = state.detailCache[key];
  const presentation = codeModeEventPresentation(event, detail);
  const presentationChipValues = presentation
    ? [
      t('codeMode'),
      codeModeRequestEvidenceBadge(presentation.requestEvidence)?.label,
      codeModeResultAssociationBadge(presentation.resultAssociation)?.label,
    ]
    : [];
  if (cacheUsageFact(event)?.discontinuity) presentationChipValues.push(t('cacheDiscontinuity'));
  const chips = renderChips([...inspectorChipValues(event), ...presentationChipValues]);
  renderDetailShell({
    title: presentedEventLabel(event, presentation),
    actions: [
      renderBackToProjectResultsAction(),
      renderPiEntryActions(event),
      renderCopyEventLinkAction(event),
      renderReadFromHereAction(),
      renderCacheMainContextAction(event),
      renderInspectorRawAction(refs),
      renderInspectorNavigation(event, { pending: Boolean(options.navigationPending) }),
    ].filter(Boolean).join(''),
    body: `<div class="inspector">
    ${chips ? `<div class="chips">${chips}</div>` : ''}
    ${shouldShowInspectorSummary(event, preview, detail) ? `<section class="inspectorSection"><h3>${escapeHtml(t('summary'))}</h3><div class="inspectorLead">${escapeHtml(preview)}</div></section>` : ''}
    ${renderInspectorDetail(event)}
    ${renderInspectorMetadataSection(event, refs, detail)}
    ${renderInspectorSource(event, detail)}
  </div>`,
    refreshSearch: options.refreshSearch !== false,
  });
  loadPiEntryActions(event).catch(showError);
}

function showInspector(event, options = {}) {
  if (!options.passive) cancelHistoryNavigation();
  if (!options.passive && !historyContextEvent(event.id)) leaveHistoryEvidence();
  if (!options.passive) state.eventSelectionIntentId += 1;
  if (state.contextReveal || state.contextRevealPending) clearContextReveal({ render: false });
  const layer = activeLayerId();
  const key = detailKey(state.selectedSessionId, layer, event.id);
  if (state.detailSelectionKey !== key) invalidateDetailSelection();
  else requestOwners.rawReferences.abort();
  state.detailSelectionKey = key;
  const clearedTemporaryReveal = options.replace
    ? replaceDetailView(eventDetailView('inspector', event.id, options))
    : pushDetailView(eventDetailView('inspector', event.id, options));
  if (clearedTemporaryReveal) renderTimeline();
  setMobileView(options.mobileView || 'detail');
  updateSelectedTimelineEvent();
  if (!options.passive && state.detailView.origin === DETAIL_VIEW_ORIGIN_USER) syncStaticEventLink(event);
  const selectionContext = detailSelectionContextKey();
  const navigationKey = navigationCacheKey();
  const userRequestedNavigation = state.detailView.origin === DETAIL_VIEW_ORIGIN_USER
    && (options.replace !== true || options.retryNavigation === true);
  if (userRequestedNavigation && state.navigationLoadErrorKey === navigationKey) {
    state.navigationLoadErrorKey = '';
  }
  let navigationPending = currentNavigationPending();
  const shouldLoadNavigation = !historyExcerptActive() && state.detailView.origin !== DETAIL_VIEW_ORIGIN_SEARCH
    && !currentNavigationCache()
    && !navigationPending
    && state.navigationLoadErrorKey !== navigationKey;
  if (shouldLoadNavigation) {
    navigationPending = ensureNavigationEvents();
    const settlement = navigationPending.then(() => {
      if (navigationCacheKey() !== navigationKey
          || !isCurrentDetailSelection('inspector', key, event.id, selectionContext)) return;
      if (state.navigationLoadErrorKey === navigationKey) state.navigationLoadErrorKey = '';
      rerenderCurrentInspectorNavigation();
    }).catch((error) => {
      if (navigationCacheKey() !== navigationKey
          || !isCurrentDetailSelection('inspector', key, event.id, selectionContext)) return;
      if (state.navigationCache.key === navigationKey) {
        state.navigationCache = { key: '', events: [], total: 0, pending: null };
      }
      state.navigationLoadErrorKey = navigationKey;
      showError(error);
      rerenderCurrentInspectorNavigation();
    });
    state.inspectorNavigationSettlement = { key: navigationKey, pending: settlement };
  }
  renderInspectorPresentation(event, { navigationPending });

  if (!state.detailCache[key] && !state.detailErrors[key]) {
    loadEventDetail(event);
  }
  return state.inspectorNavigationSettlement?.key === navigationKey
    ? state.inspectorNavigationSettlement.pending : Promise.resolve();
}

function rawPayloadText(raw) {
  if (raw?.parsed == null) return String(raw?.raw || '');
  return JSON.stringify(raw.parsed, null, 2);
}

async function showRaw(event, options = {}) {
  loadPiEntryActions(event).catch(showError);
  if (!options.passive) cancelHistoryNavigation();
  if (!options.passive) state.eventSelectionIntentId += 1;
  if (state.contextReveal || state.contextRevealPending) clearContextReveal({ render: false });
  const refs = sourceRefs(event);
  const layer = activeLayerId();
  const rawKey = `raw:${detailKey(state.selectedSessionId, layer, event.id)}`;
  if (state.detailSelectionKey !== rawKey) invalidateDetailSelection();
  const owner = requestOwners.rawReferences.start(rawKey);
  state.detailSelectionKey = rawKey;
  const clearedTemporaryReveal = options.replace
    ? replaceDetailView(eventDetailView('rawRefs', event.id, options))
    : pushDetailView(eventDetailView('rawRefs', event.id, options));
  if (clearedTemporaryReveal) renderTimeline();
  setMobileView(options.mobileView || 'detail');
  updateSelectedTimelineEvent();
  if (!options.passive && options.updateEventLink !== false && state.detailView.origin === DETAIL_VIEW_ORIGIN_USER) syncStaticEventLink(event);
  const selectionContext = detailSelectionContextKey();
  if (!refs.length) {
    renderDetailShell({
      title: t('rawRefs'),
      subtitle: rawRefsSubtitle(event),
      actions: [renderBackToProjectResultsAction(), renderPiEntryActions(event), renderReadFromHereAction(), `<button class="smallBtn" type="button" data-detail-action="inspect">${escapeHtml(t('inspectEvent'))}</button>`].filter(Boolean).join(''),
      body: `<div class="rawRefsView">
      <div class="notice warning"><p>${escapeHtml(t('noRawRows'))}</p></div>
    </div>`,
    });
    requestOwners.rawReferences.finish(owner);
    return true;
  }
  renderDetailShell({
    title: t('rawRefs'),
    subtitle: rawRefsSubtitle(event),
    actions: [renderBackToProjectResultsAction(), renderPiEntryActions(event), renderReadFromHereAction(), `<button class="smallBtn" type="button" data-detail-action="inspect">${escapeHtml(t('inspectEvent'))}</button>`].filter(Boolean).join(''),
    body: `<div class="rawRefsView">
      <p class="rawMeta">${escapeHtml(t('loading'))}</p>
    </div>`,
  });
  try {
    const payloads = await Promise.all(refs.map(async (ref) => {
      const fallback = !(ref?.rawId && (ref?.sessionId || state.selectedSessionId));
      if (fallback && state.legacyRawLookup?.status === 'unavailable') return { unavailable: true };
      try {
        return { raw: await api(rawReferenceUrl(ref), { signal: owner.controller.signal }) };
      } catch (error) {
        if (fallback && error?.code === 'LEGACY_RAW_LOOKUP_UNAVAILABLE') return { unavailable: true };
        throw error;
      }
    }));
    if (!requestOwners.rawReferences.isCurrent(owner)
        || !isCurrentDetailSelection('rawRefs', rawKey, event.id, selectionContext)) return false;
    renderDetailShell({
      title: t('rawRefs'),
      subtitle: rawRefsSubtitle(event),
      actions: [renderBackToProjectResultsAction(), renderPiEntryActions(event), renderReadFromHereAction(), `<button class="smallBtn" type="button" data-detail-action="inspect">${escapeHtml(t('inspectEvent'))}</button>`].filter(Boolean).join(''),
      body: `<div class="rawRefsView">
      <p class="rawMeta">${escapeHtml(t('rawRowsForEvent', { count: refs.length, plural: refs.length === 1 ? '' : 's', eventId: event.id }))}</p>
      ${payloads.map((item) => item.unavailable
    ? `<div class="notice warning"><p>${escapeHtml(t('legacyRawLookupUnavailable'))}</p></div>`
    : `<section class="inspectorSection"><p class="rawMeta">${escapeHtml(sourceLabel(item.raw))}</p><pre>${escapeHtml(rawPayloadText(item.raw))}</pre></section>`).join('')}
    </div>`,
    });
    return true;
  } catch (error) {
    if (isIntentionalAbort(error)) return false;
    owner.controller.abort();
    if ((isSourceReadFailure(error) || Object.hasOwn(sourceFailureKeys, error?.code))
        && requestOwners.rawReferences.isCurrent(owner)
        && isCurrentDetailSelection('rawRefs', rawKey, event.id, selectionContext)) {
      renderDetailShell({
        title: t('rawRefs'),
        subtitle: rawRefsSubtitle(event),
        actions: [renderBackToProjectResultsAction(), renderPiEntryActions(event), renderReadFromHereAction(), `<button class="smallBtn" type="button" data-detail-action="inspect">${escapeHtml(t('inspectEvent'))}</button>`].filter(Boolean).join(''),
        body: `<div class="rawRefsView">${renderReadFailure(error, 'data-detail-action', 'retry-raw')}</div>`,
      });
      return true;
    }
    throw error;
  } finally {
    requestOwners.rawReferences.finish(owner);
  }
}

function ensureProfileDraft() {
  if (!state.profileDraft) resetProfileDraft();
  state.profileDraft.rules = normalizeRules(state.profileDraft.rules || defaultRules());
}

function setProfileId(profileId, options = {}) {
  clearContextReveal({ render: false });
  clearNavigationEventReveal();
  state.profileId = profileId;
  advancePresentationRevision('foldingPresentationRevision');
  preferenceStorage.setItem('sessionAnalyzer.profile', state.profileId);
  el.profileSelect.value = state.profileId;
  resetSearchTransientExpansions();
  resetProfileDraft();
  clearCurrentSessionOverrides();
  syncTopbarReadingControls();
  renderTimeline();
  updateMetricActionStates();
  if (!options.keepScroll) resetTimelineScroll();
  if (state.detailView.type === 'profileRules') renderProfileRulesPane();
}

async function changeProfile(profileId) {
  if (isAnalyzerInteractionDisabled() || !state.profiles.some(profile => profile.id === profileId)) return false;
  if (profileId === state.profileId) return true;
  const selectionCurrent = captureSelectionGuard();
  const focusAnchor = captureFocusAnchor();
  const draft = unsavedProfileDraft();
  if (draft) {
    const { readView, selectedSessionId, projectChooserRequestId } = state;
    // A native select shows its proposed value even if the decision later expires.
    el.profileSelect.value = state.profileId;
    const { choice, name } = await dirtyProfileSwitchChoice();
    // Recovery can carry the same draft to a new snapshot. Browser Back can
    // replace it even in the same Session. Only the original selection owns focus.
    const recovered = readView && readView !== state.readView && readView.scope === state.readView?.scope
      && projectChooserRequestId === state.projectChooserRequestId && selectedSessionId === state.selectedSessionId;
    if (isAnalyzerInteractionDisabled() || (!selectionCurrent() && !recovered)
        || JSON.stringify(unsavedProfileDraft()) !== JSON.stringify(draft)) return false;
    const confirmed = choice === 'save' ? saveProfileDraft(name) : choice === 'discard';
    if (!confirmed) {
      if (state.detailView.type === 'profileRules') renderProfileRulesPane();
      else syncTopbarReadingControls();
      return false;
    }
  }
  setProfileId(profileId, { keepScroll: true });
  if (selectionCurrent()) await restoreFocus(focusAnchor);
  return true;
}

function dirtyProfileSwitchChoice() {
  if (state.dirtyProfileDecisionPending) return state.dirtyProfileDecisionPending;
  if (!el.dirtyProfileDialog) return Promise.resolve({ choice: 'cancel', name: '' });

  state.dirtyProfileDecisionPending = new Promise((resolve) => {
    const previousFocus = document.activeElement;
    const currentProfile = activeProfile();
    const defaultName = isBuiltinProfile(state.profileId)
      ? nextCustomProfileName(state.profileId)
      : currentProfile.name;
    if (el.dirtyProfileCurrentName) el.dirtyProfileCurrentName.textContent = currentProfile.name;
    if (el.dirtyProfileSaveName) el.dirtyProfileSaveName.value = defaultName;
    const finish = (choice) => {
      el.dirtyProfileDialog.hidden = true;
      el.dirtyProfileDialog.removeEventListener('click', onClick);
      document.removeEventListener('keydown', onKeydown);
      state.dirtyProfileDecisionPending = null;
      if (previousFocus?.focus) previousFocus.focus();
      resolve({ choice, name: el.dirtyProfileSaveName?.value.trim() || defaultName });
    };
    const onClick = (event) => {
      const choice = event.target.closest('[data-dirty-profile-choice]')?.dataset.dirtyProfileChoice;
      if (choice) finish(choice);
    };
    const onKeydown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish('cancel');
        return;
      }
      if (event.key === 'Enter' && event.target === el.dirtyProfileSaveName) {
        event.preventDefault();
        finish('save');
      }
    };
    el.dirtyProfileDialog.hidden = false;
    el.dirtyProfileDialog.addEventListener('click', onClick);
    document.addEventListener('keydown', onKeydown);
    el.dirtyProfileSaveName?.focus();
    el.dirtyProfileSaveName?.select();
  });

  return state.dirtyProfileDecisionPending;
}

function nextCustomProfileName(baseProfileId) {
  const base = state.builtinProfiles.find((profile) => profile.id === baseProfileId)
    || state.profiles.find((profile) => profile.id === baseProfileId)
    || activeProfile();
  const count = state.customProfiles.filter((profile) => profile.baseProfileId === baseProfileId).length + 1;
  return t('customProfileName', { name: base.name, count });
}

function saveProfileDraft(name = '') {
  clearContextReveal({ render: false });
  ensureProfileDraft();
  const draft = normalizeProfiles([state.profileDraft])[0];
  if (isBuiltinProfile(state.profileId)) {
    const baseProfileId = state.profileId;
    const saved = {
      ...draft,
      id: `custom:${Date.now()}`,
      baseProfileId,
      name: String(name || '').trim() || nextCustomProfileName(baseProfileId),
      description: `Custom strategy based on ${activeProfile().name}`,
    };
    if (!saveCustomProfiles([...state.customProfiles, saved])) return false;
    state.profileId = saved.id;
    advancePresentationRevision('foldingPresentationRevision');
  } else {
    const profiles = state.customProfiles.map((profile) => (
      profile.id === state.profileId
        ? { ...draft, id: state.profileId, name: String(name || '').trim() || profile.name, baseProfileId: profile.baseProfileId }
        : profile
    ));
    if (!saveCustomProfiles(profiles)) return false;
  }
  preferenceStorage.setItem('sessionAnalyzer.profile', state.profileId);
  el.profileSelect.innerHTML = renderProfileOptions();
  el.profileSelect.value = state.profileId;
  resetProfileDraft();
  clearCurrentSessionOverrides();
  syncTopbarReadingControls();
  renderTimeline();
  renderProfileRulesPane();
  return true;
}

function cancelProfileDraft() {
  clearContextReveal({ render: false });
  resetProfileDraft();
  syncTopbarReadingControls();
  renderTimeline();
  renderProfileRulesPane();
}

el.projectList?.addEventListener('click', (event) => {
  const item = event.target.closest('[data-project-root]');
  if (item) {
    const project = state.projects.find((candidate) => projectDescriptor(candidate).key === item.dataset.projectKey);
    if (project) selectProject(project.repoRoot, { projectPath: projectDescriptor(project) }).catch(showError);
  }
});

el.projectPathRuleAdd?.addEventListener('click', addProjectPathRule);
el.projectPathRuleApply?.addEventListener('click', () => applyProjectPathRules().catch(showError));
el.projectPathRulesList?.addEventListener('click', (event) => {
  const button = event.target.closest('[data-path-rule-remove]');
  if (!button || sourceConfigBusy()) return;
  state.projectPathRulesDraft.splice(Number(button.dataset.pathRuleRemove), 1);
  renderProjectPathPolicyEditor();
});

el.projectSwitchControl?.addEventListener('click', () => {
  if (sourceConfigBusy()) return;
  const action = state.selectingProject && state.repoRoot ? exitProjectChooser : showProjectChooser;
  action({ autoRestore: false }).catch(showError);
});

el.projectRefreshBtn?.addEventListener('click', () => {
  refreshCurrentProject().catch(handleProjectRefreshError);
});

el.localeSelect?.addEventListener('change', () => {
  changeLocale(el.localeSelect.value).catch(showError);
});

el.projectCancelBtn?.addEventListener('click', async () => {
  const jobId = state.projectJobId;
  if (!jobId || el.projectCancelBtn.disabled) return;
  const owner = beginProjectObservation(jobId, state.projectObservation?.options || {});
  owner.pending = true;
  el.projectCancelBtn.disabled = true;
  let data;
  try {
    data = await api(`/api/project/status?jobId=${encodeURIComponent(jobId)}`, { method: 'DELETE' });
    if (!projectObservationCurrent(owner)) return;
    assertJobResponse(data, owner);
  } catch (error) {
    if (!projectObservationCurrent(owner)) return;
    if (error.status === 404) {
      data = { job: { id: jobId, status: 'cancelled' } };
    } else {
      owner.pending = false;
      observationProblem(owner, error);
      renderProjectPollRecovery();
      // The DELETE outcome is uncertain. Observe it without repeating DELETE.
      await pollProjectJob(jobId, owner.options, owner);
      return;
    }
  } finally {
    owner.pending = false;
    el.projectCancelBtn.disabled = false;
  }
  if (!projectObservationCurrent(owner)) return;
  if (data.job.status === 'succeeded') await pollProjectJob(jobId, owner.options, owner);
  else {
    try { await handleProjectJobResponse(data, owner); } catch (error) { showError(error); }
  }
});

el.projectPollRecovery?.addEventListener('click', (event) => {
  const owner = state.projectObservation;
  if (!event.target.closest('[data-project-continue]') || !projectObservationCurrent(owner) || owner.pending) return;
  owner.failures = 0;
  owner.paused = false;
  pollProjectJob(owner.jobId, owner.options, owner);
});

el.projectSourceAction?.addEventListener('click', () => {
  if (state.pendingSourceAction) performPendingSourceAction().catch(showError);
});
el.projectSourceChoices?.addEventListener('click', (event) => {
  const button = event.target.closest('[data-source-choice]');
  if (button) armSourceSwitch(button.dataset.sourceChoice);
});

el.projectSourceCancel?.addEventListener('click', cancelPendingSourceAction);
el.projectFailure?.addEventListener('click', (event) => {
  if (sourceConfigBusy()) return;
  if (event.target.closest('[data-project-retry]')) {
    selectProject(state.failedProjectJob?.repoRoot).catch(showError);
  } else if (event.target.closest('[data-project-config]')) {
    el.projectHomeEditor.open = true;
    el.projectHomeFields?.querySelector('input')?.focus();
  }
});

el.projectHomeApplyBtn?.addEventListener('click', armHomeChange);

el.projectHomeFields?.addEventListener('input', (event) => {
  if (!event.target.matches('input[data-source-home]')) return;
  state.homeEditorDirty = true;
  clearSourceError();
});

el.sessionList.addEventListener('click', (event) => {
  const piToggle = event.target.closest('[data-pi-group-toggle]');
  if (piToggle) {
    const id = piToggle.dataset.piGroupToggle;
    if (state.collapsedPiGroups.has(id)) state.collapsedPiGroups.delete(id);
    else state.collapsedPiGroups.add(id);
    renderSessions();
    el.sessionList.querySelector(`[data-pi-group-toggle="${CSS.escape(id)}"]`)?.focus();
    return;
  }
  const childToggle = event.target.closest('[data-session-children-toggle]');
  if (childToggle) {
    const sessionId = childToggle.dataset.sessionChildrenToggle;
    if (state.expandedSessionGroups.has(sessionId)) state.expandedSessionGroups.delete(sessionId);
    else state.expandedSessionGroups.add(sessionId);
    renderSessions();
    el.sessionList.querySelector(`[data-session-children-toggle="${CSS.escape(sessionId)}"]`)?.focus();
    return;
  }
  const projectResult = event.target.closest('[data-project-result-session-id]');
  if (projectResult) {
    drillDownProjectResult(projectResult.dataset.projectResultSessionId).catch(showError);
    return;
  }
  const item = event.target.closest('[data-session-id]');
  if (item) {
    clearStaticEventLink();
    state.projectReturnContext = null;
    selectSession(item.dataset.sessionId, { mobileView: 'events' }).catch(showError);
  }
});

el.sessionList.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const projectResult = event.target.closest('[data-project-result-session-id]');
  if (!projectResult) return;
  event.preventDefault();
  drillDownProjectResult(projectResult.dataset.projectResultSessionId).catch(showError);
});

el.sessionHeader?.addEventListener('click', (event) => {
  const readAction = event.target.closest('[data-session-action]');
  if (readAction) {
    if (readAction.dataset.sessionAction === 'reindex-project') reindexFromWarning(readAction);
    else retrySessionRead(readAction).catch(showError);
    return;
  }
  const related = event.target.closest('[data-reading-session]');
  if (related) { openRelatedReadingSession(related).catch(showError); return; }
  if (event.target.closest('[data-reading-back]')) {
    backToReadingPosition().catch(showError);
    return;
  }
  if (!event.target.closest('[data-search-back-to-project]')) return;
  backToProjectResults().catch(showError);
});

for (const button of el.mobileViewButtons) {
  button.addEventListener('click', () => selectMobileView(button.dataset.mobileView));
}

el.timeline.addEventListener('click', (event) => {
  if (handleImageAction(event)) return;
  if (event.target.closest('.searchSupplement')) return;
  if (event.target.closest('.toolAttempts details')) return;
  if (handleReadingAction(event)) return;
  const collaborationTarget = event.target.closest('[data-open-collaboration-session]');
  if (collaborationTarget) {
    event.preventDefault();
    event.stopPropagation();
    openCollaborationSession(collaborationTarget).catch(showError);
    return;
  }
  if (event.target.closest('[data-search-back-to-project]')) {
    backToProjectResults().catch(showError);
    return;
  }
  const inheritedParent = event.target.closest('[data-inherited-parent-session]');
  if (inheritedParent) {
    openInheritedSourceSession(inheritedParent).catch(showError);
    return;
  }
  const contextAction = event.target.closest('[data-action="reveal-context-parent"], [data-action="inspect-context-parent"]');
  if (contextAction) {
    event.preventDefault();
    event.stopPropagation();
    if (contextAction.dataset.action === 'inspect-context-parent') {
      const parentId = contextAction.dataset.contextParentId || '';
      const reveal = state.contextReveal;
      const parent = reveal?.parentEvent?.id === parentId ? reveal.parentEvent : detachedContextEvent(parentId);
      if (parent) inspectContextParent(parent, reveal?.sourceEventId || '');
    } else {
      const article = contextAction.closest('.event[data-event-id]');
      const item = article ? currentTimelineEvent(article.dataset.eventId) : null;
      if (item) revealEnclosingOperation(item).catch(showError);
    }
    return;
  }
  const article = event.target.closest('[data-event-id]');
  if (!article) return;
  hideSearchAssist();
  const item = currentTimelineEvent(article.dataset.eventId);
  if (!item) return;
  const actionTarget = event.target.closest('[data-action]');
  const action = actionTarget?.dataset.action || 'inspect';
  // Explicit card actions take over positioning before the card redraws or
  // starts a new read. Automatic Detail loads can still keep a hit in view.
  if (state.projectReturnContext && (action === 'toggle' || action === 'retry-detail')) {
    state.timelineScrollIntentId += 1;
  }
  if (action === 'reindex-project') {
    reindexFromWarning(actionTarget);
  } else if (action === 'navigate-linked-event') {
    event.preventDefault();
    event.stopPropagation();
    navigateToLayerEvent(
      actionTarget.dataset.targetLayer || '',
      actionTarget.dataset.targetEventId || '',
      { updateEventLink: true },
    ).catch(showError);
  } else if (action === 'toggle') {
    const next = article.classList.contains('expanded') ? foldedDisplayState(item) : 'expanded';
    const focusedSummary = actionTarget.matches('.attemptSummary') && actionTarget === document.activeElement;
    setOverride(item.id, next);
    renderTimeline();
    if (focusedSummary) {
      el.timeline.querySelector(`.event[data-event-id="${CSS.escape(item.id)}"] .eventToggle`)?.focus({ preventScroll: true });
    }
    if (next === 'expanded') ensureEventDetail(item);
  } else if (action === 'retry-detail') {
    const key = detailKey(state.selectedSessionId, activeLayerId(), item.id);
    delete state.detailErrors[key];
    delete state.detailCache[key];
    advancePresentationRevision('detailPresentationRevision');
    ensureEventDetail(item);
  } else if (action === 'raw') {
    showRaw(item).catch(showError);
  } else {
    if (!article.classList.contains('expanded')) {
      setOverride(item.id, 'expanded');
      renderTimeline();
      ensureEventDetail(item);
    }
    showInspector(item, historyExcerptActive() ? { mobileView: 'events' } : {});
  }
  if (historyContextCurrent()) renderHistoryEvidence();
});

function showImagePreviewError(event) {
  const image = event.target.closest?.('.imagePreviewGrid img');
  if (!image) return;
  image.closest('figure')?.classList.add('failed');
  // Native image errors do not expose HTTP status. A decode failure on
  // the current lease stays local to the image and must not trigger retries.
  const origin = state.readView;
  if (!origin || staticTransport || !image.isConnected) return;
  const url = new URL(image.src);
  if (url.searchParams.get('indexRevision') !== String(origin.indexRevision)
      || url.searchParams.get('snapshotId') !== origin.snapshotId) return;
  checkViewState(origin).then(payload => {
    const current = payload.currentState || payload;
    if (origin !== state.readView) return undefined;
    return sameView(origin, current) ? explainImageFailure(image, url) : recoverIndexRevision(current);
  }).catch(error => {
    if (origin === state.readView && error.status === 409) requireExplicitReload();
  });
}

const imageErrorText = () => i18n.t(state.locale, 'renderer', 'imageError');

// An image element does not say why it failed, so read the image again.
async function explainImageFailure(image, { pathname, search }) {
  const error = await api(pathname + search).catch(failure => failure);
  if (!image.isConnected || isIntentionalAbort(error)) return;
  // Without a status, the server sent an image after all, or did not answer.
  // A 4xx response rejects the image itself, so reading it again cannot help.
  const failure = isSourceReadFailure(error) ? error
    : !(error?.status >= 400 && error.status < 500) && { message: imageErrorText() };
  if (!failure) return;
  image.closest('figure').querySelector('.imagePreviewError').innerHTML
    = renderReadFailure(failure, 'data-image-action', 'retry-image');
}

function handleImageAction(event) {
  const button = event.target.closest('[data-image-action]');
  if (!button) return false;
  if (button.dataset.imageAction === 'reindex-project') {
    reindexFromWarning(button);
    return true;
  }
  const figure = button.closest('figure');
  const image = figure.querySelector('img');
  figure.classList.remove('failed');
  figure.querySelector('.imagePreviewError').textContent = imageErrorText();
  image.src = image.getAttribute('src');
  return true;
}

el.timeline.addEventListener('error', showImagePreviewError, true);
el.detail.addEventListener('error', showImagePreviewError, true);

el.detail.addEventListener('click', (event) => {
  if (handleImageAction(event) || handleReadingAction(event)) return;
  if (event.target.closest('[data-reading-back]')) {
    backToReadingPosition().catch(showError);
    return;
  }
  const collaborationTarget = event.target.closest('[data-open-collaboration-session]');
  if (collaborationTarget) {
    event.preventDefault();
    event.stopPropagation();
    openCollaborationSession(collaborationTarget).catch(showError);
    return;
  }
  const actionButton = event.target.closest('[data-detail-action]');
  const action = actionButton?.dataset.detailAction;
  if (!action) return;
  if (action === 'copy-event-link') {
    const url = new URL(actionButton.dataset.eventPermalink, location.href);
    copyLink(actionButton, url.href, 'eventLinkCopied', 'eventLinkCopyFailed').catch(showError);
    return;
  }
  if (action === 'back') {
    backDetailView();
    return;
  }
  if (action === 'close') {
    clearStaticEventLink();
    state.eventSelectionIntentId += 1;
    closeDetailView();
    return;
  }
  if (action === 'save-profile') {
    saveProfileDraft();
    return;
  }
  if (action === 'cancel-profile') {
    cancelProfileDraft();
    return;
  }
  if (action === 'view-main-layer') {
    clearStaticEventLink();
    changeLayer('main').catch(showError);
    return;
  }
  if (action === 'read-from-here') {
    readFromSelectedEvent().catch(showError);
    return;
  }
  if (action === 'back-to-project-results') {
    backToProjectResults().catch(showError);
    return;
  }
  if (action === 'navigate-event') {
    navigateSelectedEvent(event.target.closest('[data-nav-direction]')?.dataset.navDirection || '').catch(showError);
    return;
  }
  if (action === 'jump-event-ref') {
    inspectEventRef(event.target.closest('[data-event-ref-id]')?.dataset.eventRefId || '').catch(showError);
    return;
  }
  if (action === 'navigate-linked-event') {
    const target = event.target.closest('[data-target-event-id]');
    navigateToLayerEvent(
      target?.dataset.targetLayer || '',
      target?.dataset.targetEventId || '',
      { updateEventLink: true },
    ).catch(showError);
    return;
  }
  if (action === 'reindex-project') {
    reindexFromWarning(actionButton);
    return;
  }
  const key = state.detailSelectionKey.replace(/^raw:/, '');
  const item = renderedTimelineEvents().find((candidate) => detailKey(state.selectedSessionId, activeLayerId(), candidate.id) === key);
  if (!item) return;
  if (action === 'inspect') {
    showInspector(item, { replace: true, origin: DETAIL_VIEW_ORIGIN_USER, retryNavigation: true });
  } else if (action === 'raw' || action === 'retry-raw') {
    showRaw(item, { replace: action === 'retry-raw' }).catch(showError);
  } else if (action === 'retry-detail') {
    delete state.detailErrors[key];
    delete state.detailCache[key];
    advancePresentationRevision('detailPresentationRevision');
    showInspector(item, { replace: true });
  }
});

function refreshProfileRulePreview(control) {
  const focused = document.activeElement === control;
  const attribute = ['data-profile-fallback', 'data-profile-kind', 'data-profile-code-mode-request', 'data-profile-condition']
    .find((name) => control.hasAttribute(name));
  const selector = attribute ? `[${attribute}="${CSS.escape(control.getAttribute(attribute))}"]` : '';
  const sessionId = state.selectedSessionId;
  const profileId = state.profileId;
  renderTimeline();
  renderProfileRulesPane();
  if (focused && selector && state.detailView.type === 'profileRules'
      && sessionId === state.selectedSessionId && profileId === state.profileId) {
    el.detail.querySelector(selector)?.focus({ preventScroll: true });
  }
}

el.detail.addEventListener('change', (event) => {
  const profilePicker = event.target.closest('[data-profile-picker]');
  if (profilePicker) {
    changeProfile(profilePicker.value).catch(showError);
    return;
  }
  const fallback = event.target.closest('[data-profile-fallback]');
  if (fallback) {
    clearContextReveal({ render: false });
    ensureProfileDraft();
    state.profileDraft.rules.fallback = fallback.value;
    state.profileDraft.rules = normalizeRules(state.profileDraft.rules);
    advancePresentationRevision('foldingPresentationRevision');
    refreshProfileRulePreview(fallback);
    return;
  }
  const kindSelect = event.target.closest('[data-profile-kind]');
  if (kindSelect) {
    clearContextReveal({ render: false });
    ensureProfileDraft();
    const kind = kindSelect.dataset.profileKind;
    if (kindSelect.value) state.profileDraft.rules.kindStates[kind] = kindSelect.value;
    else delete state.profileDraft.rules.kindStates[kind];
    state.profileDraft.rules = normalizeRules(state.profileDraft.rules);
    advancePresentationRevision('foldingPresentationRevision');
    refreshProfileRulePreview(kindSelect);
    return;
  }
  const codeModeRequestSelect = event.target.closest('[data-profile-code-mode-request]');
  if (codeModeRequestSelect) {
    clearContextReveal({ render: false });
    ensureProfileDraft();
    const request = codeModeRequestSelect.dataset.profileCodeModeRequest;
    if (codeModeRequestSelect.value) state.profileDraft.rules.codeModeRequestStates[request] = codeModeRequestSelect.value;
    else delete state.profileDraft.rules.codeModeRequestStates[request];
    state.profileDraft.rules = normalizeRules(state.profileDraft.rules);
    advancePresentationRevision('foldingPresentationRevision');
    refreshProfileRulePreview(codeModeRequestSelect);
    return;
  }
  const conditionSelect = event.target.closest('[data-profile-condition]');
  if (conditionSelect) {
    clearContextReveal({ render: false });
    ensureProfileDraft();
    const conditionId = conditionSelect.dataset.profileCondition;
    state.profileDraft.rules.conditions = state.profileDraft.rules.conditions.filter((condition) => condition.id !== conditionId);
    if (conditionSelect.value) state.profileDraft.rules.conditions.push({ id: conditionId, state: conditionSelect.value });
    state.profileDraft.rules = normalizeRules(state.profileDraft.rules);
    advancePresentationRevision('foldingPresentationRevision');
    refreshProfileRulePreview(conditionSelect);
    return;
  }
  const select = event.target.closest('[data-navigation-category]');
  if (!select) return;
  const wasFocused = document.activeElement === select;
  state.navigationCategoryId = select.value;
  state.navigationCategoryManualId = select.value;
  const item = currentSelectedEvent();
  if (item) {
    showInspector(item, { replace: true, origin: DETAIL_VIEW_ORIGIN_USER });
    if (wasFocused) el.detail.querySelector('[data-navigation-category]')?.focus({ preventScroll: true });
  }
});

el.profileSelect.addEventListener('change', () => {
  changeProfile(el.profileSelect.value).catch(showError);
});

el.profileRulesBtn?.addEventListener('click', () => {
  if (isAnalyzerInteractionDisabled() || !foldingControlsApplicable()) return;
  if (el.topbarFoldGroup) el.topbarFoldGroup.dataset.profileInfoDismissed = 'true';
  if (state.detailView?.type === 'profileRules') {
    if (returnableRulesEventDetailView()) {
      backDetailView();
      return;
    }
    if (window.matchMedia('(max-width: 760px)').matches) {
      selectMobileView('detail');
    }
    el.detail?.querySelector('[data-profile-kind], [data-profile-condition], [data-profile-fallback], [data-profile-picker]')?.focus();
    return;
  }
  state.eventSelectionIntentId += 1;
  const currentEventView = { ...state.detailView };
  const detachedEvent = detachedContextEvent(currentEventView.eventId);
  if (detachedEvent) {
    currentEventView.detachedContextKey = timelineDataContextKey();
    currentEventView.detachedEvent = detachedEvent;
  }
  state.detailHistory.push(currentEventView);
  state.detailView = { type: 'profileRules', returnToEvent: true, eventId: String(currentEventView.eventId || '') };
  renderProfileRulesPane({ reveal: true, preserveEventReturn: true });
});

el.profileRulesBtn?.addEventListener('pointerenter', () => {
  if (el.profileRulesBtn.disabled || el.profileRulesBtn.hidden) return;
  if (el.topbarFoldGroup) {
    el.topbarFoldGroup.removeAttribute('data-profile-info-dismissed');
    el.topbarFoldGroup.dataset.profileInfoSource = 'rules';
  }
  positionProfileInfoPopover(profileInfoSlot);
});

el.profileRulesBtn?.addEventListener('focusin', () => {
  if (el.profileRulesBtn.disabled || el.profileRulesBtn.hidden || !el.profileRulesBtn.matches(':focus-visible')) return;
  if (el.topbarFoldGroup) {
    el.topbarFoldGroup.removeAttribute('data-profile-info-dismissed');
    el.topbarFoldGroup.dataset.profileInfoSource = 'rules';
  }
  positionProfileInfoPopover(profileInfoSlot);
});

el.profileRulesBtn?.addEventListener('pointerleave', () => {
  if (!el.profileRulesBtn.matches(':focus-visible')) {
    el.topbarFoldGroup?.removeAttribute('data-profile-info-dismissed');
  }
});

el.profileRulesBtn?.addEventListener('blur', () => {
  if (!el.profileRulesBtn.matches(':hover')) {
    el.topbarFoldGroup?.removeAttribute('data-profile-info-dismissed');
  }
});

el.layerSelect.addEventListener('change', () => {
  clearStaticEventLink();
  changeLayer(el.layerSelect.value).catch(showError);
});

for (const button of el.mainPresentationButtons) {
  button.addEventListener('click', () => {
    if (button.disabled) return;
    changeMainPresentation(button.dataset.mainPresentation || '').catch(showError);
  });
}

el.resetFoldsBtn.addEventListener('click', () => {
  clearContextReveal({ render: false });
  clearCurrentSessionOverrides();
  renderTimeline();
});
el.unavailableSessions?.addEventListener('click', (event) => {
  const button = event.target.closest('[data-more-unavailable-sessions]');
  if (!button) return;
  button.disabled = true;
  showMoreUnavailableSessions().catch((error) => {
    renderUnavailableSessions();
    showError(error);
  });
});

el.legacyRawNotice?.addEventListener('click', (event) => {
  if (!event.target.closest('[data-dismiss-legacy-raw]')) return;
  state.legacyRawNoticeDismissedKey = state.legacyRawNoticeKey;
  renderLegacyRawNotice();
});

async function continueTimeline() {
  if (historyExcerptActive()) return;
  hideSearchAssist();
  if (currentTimelineReplacementRetry()) await retryTimelineReplacement();
  else await loadTimeline(true, { paginationIntent: paginationIntent('explicit-load-more') });
}

// Excerpts stay on the page until the Timeline that contains them has loaded.
async function retrySessionRead(button) {
  const focused = document.activeElement === button;
  try {
    await (historyExcerptActive() ? runHistoryAction('continue', continueHistoryReading) : continueTimeline());
  } finally {
    // A retry that failed again replaced the button.
    if (focused && document.activeElement === document.body) {
      el.sessionHeader.querySelector('[data-session-action="retry-timeline"]')?.focus({ preventScroll: true });
    }
  }
}
el.loadMoreBtn.addEventListener('click', () => { continueTimeline().catch(showError); });
el.analysisPanel?.addEventListener('click', (event) => {
  if (event.target.closest('[data-analysis-retry]')) {
    restoreDeferredAnalysis();
    return;
  }
  const metricEl = event.target.closest('[data-metric-action]');
  if (!metricEl) return;
  applyMetricAction(metricEl).catch(showError);
});
el.analysisPanel?.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const metricEl = event.target.closest('[data-metric-action]');
  if (!metricEl) return;
  event.preventDefault();
  applyMetricAction(metricEl).catch(showError);
});
el.resultSummary?.addEventListener('click', (event) => {
  if (event.target.closest('[data-search-project-fallback]')) {
    clearStaticEventLink();
    setSearchScope('project').catch(showError);
    return;
  }
  if (event.target.closest('[data-search-back-to-project]')) {
    backToProjectResults().catch(showError);
    return;
  }
  const clear = event.target.closest('[data-clear-filter]')?.dataset.clearFilter;
  if (clear) {
    clearActiveFilter(clear);
    return;
  }
  const nav = event.target.closest('[data-search-match-nav]')?.dataset.searchMatchNav;
  if (nav === 'previous') {
    hideSearchAssist();
    queueSearchNavigation(-1).catch(showError);
  } else if (nav === 'next') {
    hideSearchAssist();
    queueSearchNavigation(1).catch(showError);
  }
});
for (const button of el.searchScopeButtons) {
  button.addEventListener('click', () => {
    if (isAnalyzerInteractionDisabled()) return;
    if (button.dataset.searchScope !== state.searchScope) clearStaticEventLink();
    setSearchScope(button.dataset.searchScope).catch(showError);
  });
}
el.searchHudScope?.addEventListener('click', () => showSearchAssist({ focusTarget: 'scope' }));
el.searchFilterBtn?.addEventListener('click', () => showSearchAssist({ focusTarget: 'filters' }));
el.searchField?.addEventListener('click', (event) => {
  if (isAnalyzerInteractionDisabled()) {
    hideSearchAssist();
    return;
  }
  if (event.target.closest('[data-search-load-more-targets]')) {
    loadMoreSearchTargets().catch(showError);
    return;
  }
  const nav = event.target.closest('[data-search-match-nav]')?.dataset.searchMatchNav;
  const preserveResultsAssist = Boolean(event.target.closest('#searchMetricsPanel'));
  if (nav === 'previous') {
    if (!preserveResultsAssist) hideSearchAssist();
    queueSearchNavigation(-1).catch(showError);
  } else if (nav === 'next') {
    if (!preserveResultsAssist) hideSearchAssist();
    queueSearchNavigation(1).catch(showError);
  } else if (
    event.target === el.searchField
    || (event.target.closest('.searchInputRow') && !event.target.closest('button'))
  ) {
    el.searchInput.focus();
  }
});
const timelinePane = el.timeline.closest('.timelinePane');
for (const input of ['wheel', 'touchmove', 'keydown', 'pointerdown']) {
  document.addEventListener(input, interruptProjectArrival, { capture: true, passive: true });
}
timelinePane?.addEventListener('scroll', onTimelinePaneScroll, { passive: true });
timelinePane?.addEventListener('wheel', onTimelineUserScrollIntent, { passive: true });
timelinePane?.addEventListener('touchmove', onTimelineUserScrollIntent, { passive: true });
timelinePane?.addEventListener('pointerdown', onTimelineUserScrollIntent, { passive: true });
timelinePane?.addEventListener('pointermove', onTimelineUserScrollIntent, { passive: true });
timelinePane?.addEventListener('keydown', onTimelineUserScrollIntent);
window.addEventListener('scroll', () => {
  // Mobile Timeline cards move with the document instead of the pane scroller.
  if (window.matchMedia('(max-width: 760px)').matches && state.mobileView === 'events') {
    queueVisibleDetailLoad();
  }
}, { passive: true });
window.addEventListener('resize', () => {
  queueVisibleDetailLoad();
  syncProfileInfoSlot();
  syncSearchScopeUi();
  renderSearchAssistChips();
  syncSearchInlineLayout();
  positionFileSuggestions();
});

const reload = debounce(() => {
  syncSearchAssistControls();
  renderSearchAssistChips();
  updateProfileApplicabilityUi();
  if (state.detailView.type === 'profileRules') renderProfileRulesPane();
  refreshActiveSearch({ structural: true, transitionKind: 'structured-filter' }).catch(showError);
}, 220);
const refreshFind = debounce(() => {
  refreshActiveSearch({ structural: false }).catch(showError);
}, SEARCH_HIGHLIGHT_INPUT_DELAY_MS);

el.searchInput.addEventListener('focus', showSearchResultsAssist);
el.searchInput.addEventListener('click', showSearchResultsAssist);
el.searchInput.addEventListener('keydown', (event) => {
  if (isAnalyzerInteractionDisabled()) {
    event.preventDefault();
    hideSearchAssist();
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    hideSearchAssist();
    return;
  }
  if (event.key === 'Enter') {
    const search = currentSearchState();
    if (search.scope === 'project') {
      event.preventDefault();
      hideSearchAssist();
      commitSearchInput();
      if (el.sessionList.querySelector('[data-project-result-session-id]')) {
        focusFirstProjectResult();
        return;
      }
      beginProjectSearchPendingTransition();
      refreshFind.cancel();
      reload.cancel();
      loadProjectResults()
        .then(() => focusFirstProjectResult())
        .catch(showError);
    } else if (search.q) {
      event.preventDefault();
      hideSearchAssist();
      queueSearchNavigation(event.shiftKey ? -1 : 1).catch(showError);
    } else if (!el.searchAssist?.hidden) {
      event.preventDefault();
      hideSearchAssist();
      el.searchInput.blur();
    }
  }
});
el.searchInput.addEventListener('input', () => {
  if (isAnalyzerInteractionDisabled()) {
    hideSearchAssist();
    syncSearchInputValue();
    return;
  }
  const queryChanged = commitSearchInput();
  showSearchResultsAssist();
  if (!queryChanged) return;
  beginProjectSearchPendingTransition();
  const clearedTransientExpansions = reconcileSearchTransientExpansions();
  beginSearchTargetContextTransition();
  syncSearchAssistControls();
  renderSearchAssistChips();
  if (clearedTransientExpansions) renderTimeline();
  scheduleSearchHighlightRefresh({ allowPreload: false, syncDetail: true, passive: true });
  const nextStructureKey = structuredSearchKey();
  const structureChanged = state.searchStructureKey && state.searchStructureKey !== nextStructureKey;
  state.searchStructureKey = nextStructureKey;
  if (structureChanged) {
    refreshFind.cancel();
    reload();
  } else {
    refreshFind();
  }
});
el.searchInput.addEventListener('change', () => {
  if (isAnalyzerInteractionDisabled()) {
    hideSearchAssist();
    syncSearchInputValue();
    return;
  }
  const queryChanged = commitSearchInput();
  if (!queryChanged) return;
  beginProjectSearchPendingTransition();
  if (reconcileSearchTransientExpansions()) renderTimeline();
  const nextStructureKey = structuredSearchKey();
  if (nextStructureKey !== state.searchStructureKey) {
    state.searchStructureKey = nextStructureKey;
    refreshFind.cancel();
    reload();
  } else {
    refreshFind();
  }
});

el.searchAssist?.addEventListener('click', (event) => {
  if (isAnalyzerInteractionDisabled()) {
    event.preventDefault();
    hideSearchAssist();
    return;
  }
  const clear = event.target.closest('[data-clear-filter]')?.dataset.clearFilter;
  if (clear) {
    clearActiveFilter(clear);
    focusSearchEnd();
    return;
  }
  const suggestedFile = event.target.closest('[data-search-file-suggestion]')?.dataset.searchFileSuggestion;
  if (suggestedFile) {
    if (isSuggestedFile(suggestedFile)) applySearchFilter('file', suggestedFile);
    hideFileSuggestions();
    return;
  }
});

el.searchAssistClose?.addEventListener('click', () => {
  hideSearchAssist({ restoreFocus: true });
});

el.searchAssist?.addEventListener('focusin', (event) => {
  if (isAnalyzerInteractionDisabled()) {
    hideSearchAssist();
    return;
  }
  if (event.target !== el.searchFileInput) return;
  if (!fileSuggestionsLoaded() && !fileSuggestionsPending() && (state.searchScope === 'project' || state.selectedSessionId)) {
    state.deferredFileSuggestions = true;
  }
  resumeFileSuggestions();
  renderFileSuggestions();
  setFileSuggestionsOpen(true);
});

el.searchAssist?.querySelector('.searchAssistBody')?.addEventListener('scroll', () => {
  positionFileSuggestions();
}, { passive: true });

el.searchAssist?.addEventListener('change', (event) => {
  if (isAnalyzerInteractionDisabled()) {
    event.preventDefault();
    hideSearchAssist();
    return;
  }
  const control = event.target.closest('[data-search-filter-control]');
  if (!control) return;
  const key = control.dataset.searchFilterControl;
  if (key === 'file') hideFileSuggestions();
  applySearchFilter(key, key === 'file' ? control.value.trim() : control.value);
});

el.searchAssist?.addEventListener('input', (event) => {
  if (isAnalyzerInteractionDisabled()) {
    event.preventDefault();
    hideSearchAssist();
    return;
  }
  const control = event.target.closest('[data-search-filter-control="file"]');
  if (!control) return;
  renderFileSuggestions();
  setFileSuggestionsOpen(true);
  if (isSuggestedFile(control.value)) {
    hideFileSuggestions();
    applySearchFilter('file', control.value.trim());
  }
});

el.searchAssist?.addEventListener('keydown', (event) => {
  if (isAnalyzerInteractionDisabled()) {
    event.preventDefault();
    hideSearchAssist();
    return;
  }
  if (event.key === 'Escape' && event.target === el.searchFileInput && !el.searchFileSuggestions?.hidden) {
    event.preventDefault();
    event.stopPropagation();
    hideFileSuggestions();
    return;
  }
  if (event.key === 'ArrowDown' && event.target === el.searchFileInput && !el.searchFileSuggestions?.hidden) {
    const firstSuggestion = el.searchFileSuggestions.querySelector('[data-search-file-suggestion]');
    if (firstSuggestion) {
      event.preventDefault();
      firstSuggestion.focus();
    }
    return;
  }
  if (event.key !== 'Enter') return;
  const control = event.target.closest('[data-search-filter-control]');
  if (!control) return;
  event.preventDefault();
  hideFileSuggestions();
  const key = control.dataset.searchFilterControl;
  applySearchFilter(key, key === 'file' ? control.value.trim() : control.value);
});

el.searchLayerShortcut?.addEventListener('click', () => {
  if (isAnalyzerInteractionDisabled()) {
    hideSearchAssist();
    return;
  }
  hideSearchAssist();
  el.layerSelect?.focus();
  pulseTopbarControlGroup(el.topbarLayerGroup);
  try {
    el.layerSelect?.showPicker?.();
  } catch {
    // Focus remains on the canonical Layer control when the native picker is unavailable.
  }
});

document.addEventListener('pointerdown', (event) => {
  if (el.searchFileInput && !event.target.closest('.fileSuggestControl')) hideFileSuggestions();
  if (!el.searchField || el.searchField.contains(event.target)) return;
  hideSearchAssist();
});

const reloadForSearchContextChange = () => {
  beginSearchTargetContextTransition();
  if (state.searchScope === 'session') loadSessions().catch(showError);
};
el.sortSelect.addEventListener('change', reloadForSearchContextChange);

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !el.searchAssist?.hidden) {
    event.preventDefault();
    hideSearchAssist({ restoreFocus: el.searchAssist?.dataset.mode === 'parameters' });
    return;
  }
  if (
    event.key === 'Escape'
    && el.topbarFoldGroup
    && el.topbarFoldGroup.dataset.profileInfoDismissed !== 'true'
    && (
      profileInfoSlot?.matches(':hover, :focus-within')
      || el.profileRulesBtn?.matches(':hover, :focus-visible')
    )
  ) {
    event.preventDefault();
    el.topbarFoldGroup.dataset.profileInfoDismissed = 'true';
    return;
  }
  if (event.altKey && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) {
    if (isAnalyzerInteractionDisabled() || !foldingControlsApplicable() || !state.profiles.length) return;
    const step = event.key === 'ArrowRight' ? 1 : -1;
    const i = state.profiles.findIndex((profile) => profile.id === state.profileId);
    const baseIndex = i >= 0 ? i : 0;
    const next = state.profiles[(baseIndex + step + state.profiles.length) % state.profiles.length];
    if (next) {
      changeProfile(next.id).then((changed) => {
        if (changed) pulseTopbarControlGroup(el.topbarFoldGroup);
      }).catch(showError);
    }
  }
});

function showError(error) {
  if (isIntentionalAbort(error)) return;
  if (state.selectingProject) {
    setProjectHeader('', error.message, 'error');
  } else {
    const owner = error.readOwner || (isSourceReadFailure(error) && 'timeline');
    if (owner) {
      delete state.readErrors[owner];
      state.readErrors[owner] = error;
    }
    el.stateLine.textContent = error.message;
    el.stateLine.title = error.message;
    el.stateLine.dataset.state = 'error';
  }
  if (state.selectingProject && el.projectStatus) el.projectStatus.textContent = error.message;
  console.error(error);
}

applyStaticLocale();
let initialPageLoad = init().catch(error => {
  completeInitialView({ error });
  showError(error);
  return { error };
}).finally(() => { initialPageLoad = null; });
