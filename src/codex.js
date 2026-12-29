'use strict';

const { hashPlainValue } = require('./plain-value-stream');
const { createTurnLineageBuilder, extractTurnLineageFact, validTurnLineageFact } = require('./codex-turn-lineage');
const { createConfigurationBuilder, extractConfigurationFact, validConfigurationFact } = require('./codex-configuration');

const {
  backgroundTerminalRequest,
  backgroundTerminalRequestValue,
  backgroundTerminalCall,
  buildBackgroundTerminalRequests,
} = require('./codex-background-terminal');
const { backgroundTerminalLabel, compactBackgroundTerminalSections, terminalOutcomeSummary } = require('./shared/background-terminal-presentation');
const { terminalSourceEvidence, parseTerminalReceipt, parseNativeCommandOutput, nativeExecCommandArguments, buildTerminalContinuations, backgroundTerminalFactsForEvent } = require('./codex-terminal-continuations');

const fs = require('node:fs');
const { hasFrozenCodexPresentation, comparePresentationText } = require('./frozen-export-context');
const { isUtf8 } = require('node:buffer');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createProjectPathContext, projectPathFor, projectSelection, projectContextIndexFields, projectPathMatches } = require('./project-path-context');
const { projectPathContains, sameProjectPath } = require('./shared/project-path');
const { performance } = require('node:perf_hooks');
const { isDeepStrictEqual } = require('node:util');
const crypto = require('node:crypto');
const { codexMarkdownRenderer } = require('./shared/codex-markdown');
const { SHELL_EXTERNAL_COMMAND_WORDS } = require('./shared/command-highlighting');
const { setDetailReadback, copyDetailReadback, NO_FINAL_NEWLINE } = require('./shared/detail-readback');
const {
  DATA_URL_MARKER: TOOL_DATA_URL_MARKER,
  redactEmbeddedBase64DataUrls,
  redactEmbeddedDataUrls,
  sanitizeLogicalDetailValue: sanitizeToolValue,
  uniqueSanitizedObjectKey,
  withMarkdownSource,
} = require('./shared/logical-detail-sanitizer');
const agentCoordination = require('./shared/agent-coordination');
const { genericToolEvent } = require('./codex-tool-identity');
const { STOP_AGENT, recordedAgentPath, stopTarget } = require('./codex-stop-agent');
const codeModeTools = require('./shared/code-mode-tools');
const codeModePresentationContract = require('./shared/code-mode-presentation-contract');
const planFacet = require('./shared/plan-facet');
const toolLifecycleContract = require('./codex-tool-lifecycle-contract');
const i18n = require('./shared/i18n');
const { asyncMessageMetadata } = require('./codex-async-message');
const { resolvedSubAgentStartup, additionalToolsSummary } = require('./codex-turn-items');
const rolloutHistory = require('./codex-rollout-history');
const { EXTERNALIZED_IMAGE_MARKER } = require('./codex-attachments');
const { readCurrentRolloutPaths } = require('./codex-current-rollout');
const { createAccessFailureReporter, retryWithoutUnreadableFiles } = require('./source-access');
const { historyFacts, validHistoryFacts, validHistoryTarget, resolveHistoryReference, historyOwner } = require('./codex-persisted-history');
const codexMessageEvidence = {
  ...require('./codex-turn-items'),
  ...require('./codex-stop-agent'),
  ...require('./codex-persisted-history'),
  ...require('./codex-audio-detail'),
  ...require('./codex-async-message'),
  ...require('./codex-attachments'),
  ...require('./codex-external-input'),
  ...require('./codex-delivered-message'),
};
const fsPath = require('./shared/fs-path');
const {
  codeModeAssociableOutputFragments,
  codeModeDisplayOutputText,
  codeModeOutputText,
  projectCodeModeOperations,
} = require('./codex-code-mode');
const { summarizeCodeModeToolAttempts } = require('./codex-code-mode-attempt-summary');
const {
  completedInventoryCellId, confirmedExecutedToolCall, executedToolCallMetadataForRaw,
  executedToolCallTruncation, hasCompleteInventoryClaim, ownedInventoryForPhase,
} = require('./codex-code-mode-attempt-inventory');
const { projectDeclaredCodeModeCalls } = require('./codex-code-mode-declared');
const {
  buildCodeModePresentationIndexes,
  CODE_MODE_SCRIPT_OPERATION_KIND,
  codeModeExecPhase,
  codeModePresentationFactsForEvent,
  codeModeRequestMatches,
  codeModeExecSource,
  codeModeRequestCatalog,
  isCodeModeScriptOperation,
  normalizeCodeModeRequest,
} = require('./codex-code-mode-presentation');
const { stripAnsiSequences } = require('./shared/terminal-text');
const {
  hasMaterializationObserver,
  notifyMaterializationObserver,
  observeMaterializationPhase,
  recordMaterializationDuration,
} = require('./materialization-observer');
const { deriveCodeModeFacts } = require('./codex-code-mode-facts');
const { codeModePresentationContextMap } = require('./shared/code-mode-presentation-context');
const { createCodexDetailBuilder } = require('./codex-detail');
const cacheObservationPresentation = require('./cache-observation-presentation');
const {
  sourceSizeCoversAcceptedBytes,
  sourceSizeEqualsAcceptedBytes,
  sourceSizeToSafeNumber,
} = require('./shared/codex-source-stat');
const codexRolloutStorage = require('./codex-rollout-storage');
const codexLegacyRawOwners = require('./codex-legacy-raw-owners');
const { createSourceDiagnostics } = require('./source-diagnostics');
const {
  createCodexCacheObservationSeed,
  finalizeCodexCacheObservation,
} = require('./codex-cache-observation');
const {
  createEmptyMaterializedPresentationIndexes,
  validateCanonicalLegacyRawOwnerIndex,
  validateCanonicalRawEventShape,
} = require('./canonical-contract');
const {
  goalResponseFromValue,
  goalSnapshotFromGoal,
  goalSnapshotFromRaw,
  goalSnapshotSignature,
  goalSnapshotTransition,
  normalizeGoalStatus,
} = require('./codex-goal');
const { createCodexLogicalBuilder } = require('./codex-logical');
const { createCodexSearch } = require('./codex-search');
const { createProjectQueryStoreBuilder } = require('./project-query-store');
const {
  canonicalRawRecordDigest,
  codexSubagentHistoryBoundary,
  hasCanonicalRawDigests,
  inferCodexMaterializedForks,
  inferEarlierBranches,
  isOwnedCodexHistoryMetadata,
  legacyCutoffEvidence,
  matchedForkPrefixLength,
  materializedForkInheritedContext,
  rawForkSegment,
  restoreCodexSubagentRawSegments,
} = require('./codex-forks');
const { appendReviewLifecycleMarker, reviewLifecycleFromRaw } = require('./review-lifecycle');
const {
  CANONICAL_SCHEMA_VERSION,
  CODEX_SOURCE_KIND,
  codexSourceLocator,
  codexFullSearchText,
  codexSearchValue,
  codexAsyncMessageText,
  codexAsyncSearchText,
  codexSourceEnvelope,
  createCodexRawParser,
  rawEventsForLogicalEvent,
  rawMatchesEvent,
  rawRef,
  subAgentActivityEventId,
} = require('./codex-source');

const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

const SECTION_TYPES = new Set(['markdown', 'code', 'terminal', 'json', 'diff', 'patch', 'kv', 'tool_attempts', 'notice', 'raw_json', 'token_usage', 'usage_limits', 'user_input', 'plan_update', 'collaboration', 'image_preview', 'event_refs', 'code_mode_trace', 'code_mode_tool_projection', 'code_mode_source', 'web_request']);
const TIMELINE_DATA_URL_MARKER = '[data URL omitted]';
const IMAGE_PREVIEW_LIMIT = 8;
const IMAGE_PREVIEW_MAX_ENCODED_CHARS = 16 * 1024 * 1024;
const IMAGE_PREVIEW_MAX_DECODED_BYTES = 12 * 1024 * 1024;
const SESSION_TITLE_LIMIT = 120;
const SUBAGENT_SESSION_TITLE_LIMIT = 160;
const REASONING_TEXT_LIMIT = 16000;
const TRUNCATE_NATIVE_THRESHOLD = 1000;
const RESET_TIME_CACHE_LIMIT = 512;
const CODE_MODE_STRUCTURED_RESULT_MAX_CHARS = 32_000;
const CODE_MODE_STRUCTURED_RESULT_MAX_DEPTH = 32;
const CODE_MODE_STRUCTURED_RESULT_MAX_NODES = 1_000;
const CODE_MODE_EXECUTION_INVENTORY_MAX_CALLS = 32;
const CODE_MODE_EXECUTION_INVENTORY_MAX_OUTPUTS = 16;
const CODE_MODE_EXECUTION_INVENTORY_MAX_SCAN = 256;
const CODE_MODE_EXECUTION_INVENTORY_MAX_READABLE_ROWS = 96;
const CODE_MODE_EXECUTION_INVENTORY_MAX_NAME_CHARS = 512;
const CODE_MODE_EXECUTION_INVENTORY_MAX_ARGUMENT_CHARS = 4_000;
const CODE_MODE_EXECUTION_INVENTORY_MAX_RESULT_CHARS = 4_000;
const CODEX_COMPACT_SESSION_REPRESENTATION = 'codex-compact-v3';
const CODEX_MATERIALIZATION_SCHEMA_VERSION = 1;
const CODEX_MATERIALIZED_SHELL_MAX_BYTES = 4 * 1024;
const CODEX_MATERIALIZATION_PRIVATE_FIELDS = Object.freeze(['_forkSegmentsByRawId', '_shell']);
const CODEX_RELATIONSHIP_FIELDS = Object.freeze([
  'parentSessionId',
  'parentSessionInferred',
  'forkedFromSessionId',
  'forkStorageMode',
  'forkedAt',
  'forkPointUuid',
  'forkContinuationState',
  'forkEvidence',
  'inheritedContext',
  'supersededBySessionId',
  'supersededAt',
  'supersededReason',
]);
const CODEX_FORK_SEGMENTS = Object.freeze([
  'fork_metadata',
  'inherited_context',
  'continuation',
]);
const CODEX_SOURCE_HYDRATION_CONCURRENCY = 2;
const CODEX_HYDRATION_SLOT_OWNED = Symbol('codexHydrationSlotOwned');
const CODEX_FORK_RAW_FACT = Object.freeze({
  RAW_ID: 0,
  TIMESTAMP: 1,
  RECORD_TYPE: 2,
  PAYLOAD_TYPE: 3,
  ROLE: 4,
  SESSION_META_ID: 5,
  REVIEW_PHASE: 6,
  REVIEW_THREAD_ID: 7,
});
const CODEX_FORK_LOGICAL_RANGE = Object.freeze({
  START_RAW_ORDINAL: 0,
  END_RAW_ORDINAL: 1,
  PROTOCOL: 2,
});

const SAME_DAY_RESET_TIME_FORMATTER = new Intl.DateTimeFormat('en-US', {
  hour: 'numeric',
  minute: '2-digit',
});
const FULL_RESET_TIME_FORMATTER = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});
const resetTimeCache = new Map();
const codexHydrationCoordinators = new WeakMap();

let gb18030ReverseMap = null;

function fsPathFlavor(input) {
  return fsPath.fsPathFlavor(input);
}

function fsPathApi(input) {
  return fsPath.fsPathApi(input);
}

function resolveFsPath(input) {
  return fsPath.resolveFsPath(input);
}

function normalizeFsPath(input) {
  return fsPath.normalizeFsPath(input);
}

function codexRolloutDescriptor(filePath, options = {}) {
  return codexRolloutStorage.normalizeArtifactDescriptor(filePath, options);
}

function codexRolloutRelativePath(sessionsRoot, filePath) {
  return codexRolloutStorage.logicalRelativePath(sessionsRoot, filePath);
}

function codexRolloutIdentityMatches(left, right) {
  return codexRolloutStorage.sameRolloutIdentity(left, right);
}

function createCodexLegacyRawOwnerIndexBuilder() {
  const sessionIds = [];
  const sessionIndexes = new Map();
  const files = {};
  let entryCount = 0;
  let finished = false;

  const addSession = (session) => {
    if (finished) throw new Error('Codex legacy Raw owner builder is already finished');
    const sessionId = String(session?.id || '');
    if (!sessionId) return;
    let sessionIndex = sessionIndexes.get(sessionId);
    if (sessionIndex === undefined) {
      sessionIndex = sessionIds.length;
      sessionIndexes.set(sessionId, sessionIndex);
      sessionIds.push(sessionId);
    }
    const seenSessionOwners = new Set();
    for (const raw of session.rawEvents || []) {
      const file = normalizeFsPath(raw?.source?.file || '');
      const line = raw?.source?.line;
      const rawId = String(raw?.rawId || '');
      if (!file || !Number.isSafeInteger(line) || line < 1 || !rawId) continue;
      const ownerKey = `${file}\u0000${line}`;
      if (seenSessionOwners.has(ownerKey)) continue;
      seenSessionOwners.add(ownerKey);
      if (!Object.hasOwn(files, file)) files[file] = {};
      const lineKey = String(line);
      if (Object.hasOwn(files[file], lineKey)) {
        if (files[file][lineKey] !== '') {
          files[file][lineKey] = '';
          entryCount -= 1;
        }
        continue;
      }
      files[file][lineKey] = `${sessionIndex}:${rawId}`;
      entryCount += 1;
    }
  };

  const finish = () => {
    if (finished) throw new Error('Codex legacy Raw owner builder is already finished');
    finished = true;
    const payload = { sessionIds, files };
    const legacyRawOwners = {
      schemaVersion: 1,
      sourceKind: CODEX_SOURCE_KIND,
      entryCount,
      accountedBytes: Buffer.byteLength(JSON.stringify(payload), 'utf8'),
      payload,
    };
    validateCanonicalLegacyRawOwnerIndex(legacyRawOwners, CODEX_SOURCE_KIND);
    return legacyRawOwners;
  };

  return Object.freeze({ addSession, finish });
}

function buildCodexLegacyRawOwnerIndex(sessions) {
  const builder = createCodexLegacyRawOwnerIndexBuilder();
  for (const session of sessions || []) builder.addSession(session);
  return builder.finish();
}

function isPathInsideOrSame(child, parent) {
  return fsPath.isPathInsideOrSame(child, parent);
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const error = new Error('Indexing cancelled');
  error.name = 'AbortError';
  throw error;
}

function emitProgress(onProgress, progress) {
  if (typeof onProgress === 'function') onProgress(progress);
}

function normalizeSearchPath(input) {
  return String(input || '').replace(/\\/g, '/').toLowerCase();
}

function displayProjectFile(file, repoRoot) {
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

function safeIso(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function isEcmaScriptWhitespace(codeUnit) {
  return (codeUnit >= 0x0009 && codeUnit <= 0x000d)
    || codeUnit === 0x0020
    || codeUnit === 0x00a0
    || codeUnit === 0x1680
    || (codeUnit >= 0x2000 && codeUnit <= 0x200a)
    || codeUnit === 0x2028
    || codeUnit === 0x2029
    || codeUnit === 0x202f
    || codeUnit === 0x205f
    || codeUnit === 0x3000
    || codeUnit === 0xfeff;
}

function truncate(value, limit = 240) {
  const source = String(value || '');
  if (source.length <= TRUNCATE_NATIVE_THRESHOLD || !Number.isInteger(limit) || limit < 0) {
    const text = source.replace(/\s+/g, ' ').trim();
    if (text.length <= limit) return text;
    return `${text.slice(0, Math.max(0, limit - 3))}...`;
  }

  const normalized = [];
  let pendingWhitespace = false;
  for (let index = 0; index < source.length; index += 1) {
    const codeUnit = source.charCodeAt(index);
    if (isEcmaScriptWhitespace(codeUnit)) {
      if (normalized.length) pendingWhitespace = true;
      continue;
    }
    if (pendingWhitespace) {
      normalized.push(' ');
      pendingWhitespace = false;
      if (normalized.length > limit) break;
    }
    normalized.push(source[index]);
    if (normalized.length > limit) break;
  }

  const text = normalized.join('');
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 3))}...`;
}

function truncatePreservingWhitespace(value, limit = 4000) {
  const text = String(value || '');
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 3))}...`;
}

const PROTOCOL_LABELS = Object.freeze({
  agents_instructions: 'AGENTS.md instructions',
  developer_collaboration_mode: 'Collaboration mode',
  developer_instruction: 'Developer instruction',
  developer_permissions: 'Developer permissions',
  environment_context: 'Environment context',
  session_configured: 'Session configured',
  thread_goal_updated: 'Thread goal updated',
  goal_context: 'Goal context',
  image_wrapper: 'Image attachment wrapper',
  meta_block: 'Protocol metadata block',
  side_conversation_boundary: 'Side conversation boundary',
  session_meta: 'Session metadata',
  skill_injection: 'Skill instructions',
  token_count: 'Token count',
  turn_aborted_marker: 'Turn aborted marker',
  turn_context: 'Recorded turn context',
  thread_settings_applied: 'Applied thread settings',
  configuration_update: 'Positional configuration control',
  realtime_session_started: 'Realtime session started',
  realtime_session_closed: 'Realtime session closed',
  bem_item_promoted: 'Realtime backing-agent reference',
  realtime_identity_conflict: 'Ambiguous realtime identity',
  user_shell_command: 'User shell command',
});

const EVENT_KIND_LABELS = Object.freeze({
  user_message: 'User message',
  assistant_message: 'Assistant message',
  command: 'Command',
  read: 'Read',
  patch: 'Patch',
  mcp_call: 'MCP call',
  js_repl: 'JS REPL',
  agent_coordination: 'Subagent coordination',
  other_tool_call: 'Other tool call',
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
  user_shell_command: 'User shell command',
  event: 'Event',
});

function flattenText(value, budget = 8000) {
  const parts = [];
  let used = 0;

  const push = (text) => {
    if (!text || used >= budget) return;
    const s = String(text);
    const remaining = budget - used;
    parts.push(s.length > remaining ? s.slice(0, remaining) : s);
    used += Math.min(s.length, remaining);
  };

  const visit = (node) => {
    if (used >= budget || node == null) return;
    if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
      push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node === 'object') {
      if (typeof node.text === 'string') push(node.text);
      if (typeof node.message === 'string') push(node.message);
      if (typeof node.content === 'string') push(node.content);
      if (Array.isArray(node.content)) visit(node.content);
      if (!node.text && !node.message && !node.content) {
        for (const key of Object.keys(node).slice(0, 24)) visit(node[key]);
      }
    }
  };

  visit(value);
  return parts.join('\n').trim();
}

const TOKEN_USAGE_ORDER = [
  'input_tokens',
  'cached_input_tokens',
  'cache_creation_input_tokens',
  'cache_read_input_tokens',
  'output_tokens',
  'reasoning_output_tokens',
  'total_tokens',
];

const TOKEN_USAGE_LABELS = Object.freeze({
  input_tokens: 'Input',
  cached_input_tokens: 'Cached input',
  cache_creation_input_tokens: 'Cache creation',
  cache_read_input_tokens: 'Cache read',
  output_tokens: 'Output',
  reasoning_output_tokens: 'Reasoning output',
  total_tokens: 'Total',
});

const USAGE_LIMIT_ORDER = ['5h', 'weekly'];

function humanizeTokenKey(key) {
  return String(key || '')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function humanizeUsageLimitKey(value) {
  return String(value || '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function eventKindLabel(value, locale = i18n.DEFAULT_LOCALE) {
  const key = String(value || '').trim();
  return i18n.eventKindLabel(key, locale) || EVENT_KIND_LABELS[key] || PROTOCOL_LABELS[key] || i18n.humanize(key) || key;
}

function rawRecordLabel(raw, locale = i18n.DEFAULT_LOCALE) {
  const key = raw?.payloadType || raw?.recordType || '';
  return i18n.rawRecordLabel(key, locale);
}

function rawRecordValueLabel(value, locale = i18n.DEFAULT_LOCALE) {
  return i18n.rawRecordLabel(value, locale);
}

function usageLimitKind(text) {
  const source = String(text || '').toLowerCase().replace(/[_-]+/g, ' ');
  if (/\bweekly\b|\bweek\b/.test(source)) return 'weekly';
  if (/\b5\s*h\b|\b5\s*hour\b|\bfive\s*hour\b/.test(source)) return '5h';
  return '';
}

function usageLimitKindFromWindowMinutes(value) {
  const minutes = Number(value);
  if (!Number.isFinite(minutes)) return '';
  if (minutes === 300) return '5h';
  if (minutes === 10080) return 'weekly';
  return '';
}

function usageLimitLabel(kind, fallback) {
  if (kind === '5h') return '5 hour usage limit';
  if (kind === 'weekly') return 'Weekly usage limit';
  const base = humanizeUsageLimitKey(fallback || 'Usage');
  return /\busage limit\b/i.test(base) ? base : `${base || 'Usage'} usage limit`;
}

function tokenUsageLabel(pathParts) {
  const parts = pathParts.filter((part) => part !== 'info');
  const key = parts.at(-1) || '';
  if (TOKEN_USAGE_LABELS[key]) return TOKEN_USAGE_LABELS[key];
  return parts.map(humanizeTokenKey).join(' ');
}

function collectTokenUsageEntries(payload) {
  const root = payload?.info && typeof payload.info === 'object' ? payload.info : payload;
  if (!root || typeof root !== 'object') return [];
  const entries = [];

  const visit = (node, pathParts) => {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      const nextPath = [...pathParts, key];
      if (nextPath.some((part) => /limit|quota|rate/i.test(part))) continue;
      if (typeof value === 'number' && Number.isFinite(value)) {
        entries.push({
          key: nextPath.join('.'),
          field: key,
          label: tokenUsageLabel(nextPath),
          value,
        });
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        visit(value, nextPath);
      }
    }
  };

  visit(root, root === payload ? [] : ['info']);
  return entries.sort((a, b) => {
    const aOrder = TOKEN_USAGE_ORDER.indexOf(a.field);
    const bOrder = TOKEN_USAGE_ORDER.indexOf(b.field);
    if (aOrder !== -1 || bOrder !== -1) return (aOrder === -1 ? 999 : aOrder) - (bOrder === -1 ? 999 : bOrder);
    return comparePresentationText(a.key, b.key);
  });
}

function tokenUsageItems(payload) {
  const entries = collectTokenUsageEntries(payload);
  const total = entries.find((entry) => entry.field === 'total_tokens');
  const ordered = total ? [total, ...entries.filter((entry) => entry !== total)] : entries;
  return ordered.map((entry) => ({
    key: entry.key,
    field: entry.field,
    label: entry.label,
    value: entry.value,
    formatted: formatTokenValue(entry.value),
    primary: entry.field === 'total_tokens',
  }));
}

function formatPercentValue(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '';
  const percent = number > 0 && number <= 1 ? number * 100 : number;
  const rounded = Math.round(percent * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
}

function formatResetTime(value, now = new Date()) {
  if (value == null || value === '') return '';
  const source = typeof value === 'number' ? (value < 10000000000 ? value * 1000 : value) : value;
  if (hasFrozenCodexPresentation()) {
    if (typeof source === 'string' && !/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?$/.test(source)) return String(value);
    const local = typeof source === 'string' && /T/.test(source) && !/(?:Z|[+-]\d\d:?\d\d)$/.test(source);
    const stable = new Date(local ? `${source}Z` : source);
    return Number.isNaN(stable.getTime()) ? String(value) : stable.toISOString();
  }
  const date = new Date(source);
  if (Number.isNaN(date.getTime())) return String(value);
  const sameYear = date.getFullYear() === now.getFullYear();
  const sameDay = sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  const mode = sameDay ? 'same-day' : 'full';
  const cacheKey = `${date.getTime()}|${mode}`;
  const cached = resetTimeCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const formatted = (sameDay ? SAME_DAY_RESET_TIME_FORMATTER : FULL_RESET_TIME_FORMATTER).format(date);
  if (resetTimeCache.size >= RESET_TIME_CACHE_LIMIT) {
    resetTimeCache.delete(resetTimeCache.keys().next().value);
  }
  resetTimeCache.set(cacheKey, formatted);
  return formatted;
}

function isRemainingKey(key) {
  const source = String(key || '').toLowerCase();
  return /remaining/.test(source) && (/percent|percentage|pct|ratio|fraction/.test(source) || source === 'remaining');
}

function isUsedPercentKey(key) {
  return /used.*percent|percent.*used|used_pct|usedPercent/.test(String(key || '').toLowerCase());
}

function isWindowMinutesKey(key) {
  return /window.*minutes|minutes.*window/.test(String(key || '').toLowerCase());
}

function isResetKey(key) {
  return /reset|resets|renew|renews/.test(String(key || '').toLowerCase());
}

function valueByKey(node, predicate) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return undefined;
  for (const [key, value] of Object.entries(node)) {
    if (predicate(key) && (typeof value === 'number' || typeof value === 'string')) return value;
  }
  return undefined;
}

function firstStringByKey(node, keys) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return '';
  for (const key of keys) {
    const value = node[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function collectUsageLimitItems(payload) {
  const root = payload;
  if (!root || typeof root !== 'object') return [];
  const items = [];
  const seen = new Set();

  const pushCandidate = (pathParts, node, remainingValue, resetValue) => {
    const remaining = formatPercentValue(remainingValue);
    const reset = formatResetTime(resetValue);
    if (!remaining || !reset) return;
    const pathText = pathParts.join(' ');
    const explicitLabel = firstStringByKey(node, ['label', 'name', 'title']);
    const windowText = firstStringByKey(node, ['window', 'period', 'duration', 'interval']);
    const windowMinutes = valueByKey(node, isWindowMinutesKey);
    const kind = usageLimitKindFromWindowMinutes(windowMinutes) || usageLimitKind(`${pathText} ${explicitLabel} ${windowText}`);
    const key = kind || pathParts.join('.') || explicitLabel || windowText;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({
      key,
      kind,
      label: usageLimitLabel(kind, explicitLabel || windowText || pathParts.at(-1)),
      remaining,
      reset,
      resetRaw: resetValue,
    });
  };

  const visit = (node, pathParts) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    let remainingValue = valueByKey(node, isRemainingKey);
    const usedPercentValue = valueByKey(node, isUsedPercentKey);
    if (remainingValue === undefined && usedPercentValue !== undefined) remainingValue = 100 - Number(usedPercentValue);
    const resetValue = valueByKey(node, isResetKey);
    if (remainingValue !== undefined && resetValue !== undefined) pushCandidate(pathParts, node, remainingValue, resetValue);
    for (const [key, value] of Object.entries(node)) {
      if (value && typeof value === 'object' && !Array.isArray(value)) visit(value, [...pathParts, key]);
    }
  };

  visit(root, []);
  return items.sort((a, b) => {
    const aOrder = USAGE_LIMIT_ORDER.indexOf(a.kind);
    const bOrder = USAGE_LIMIT_ORDER.indexOf(b.kind);
    if (aOrder !== -1 || bOrder !== -1) return (aOrder === -1 ? 999 : aOrder) - (bOrder === -1 ? 999 : bOrder);
    return comparePresentationText(a.label, b.label);
  });
}

function rateLimitReachedType(payload) {
  const value = payload?.rate_limits?.rate_limit_reached_type ?? payload?.rate_limit_reached_type;
  return typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim();
}

function formatTokenValue(value) {
  return Number(value).toLocaleString('en-US');
}

function formatTokenUsagePreview(payload) {
  const limits = collectUsageLimitItems(payload);
  if (limits.length) return limits.map((item) => `${item.label}: ${item.remaining} remaining; Resets ${item.reset}`).join('; ');
  const entries = collectTokenUsageEntries(payload);
  if (!entries.length) return '';
  const total = entries.find((entry) => entry.field === 'total_tokens');
  const ordered = total ? [total, ...entries.filter((entry) => entry !== total)] : entries;
  return ordered.map((entry) => `${entry.label}: ${formatTokenValue(entry.value)}`).join('; ');
}

function tokenUsageSearchText(payload) {
  const entries = collectTokenUsageEntries(payload);
  const limits = collectUsageLimitItems(payload).flatMap((item) => [
    `${item.label}: ${item.remaining} remaining`,
    `${item.label} resets: ${item.reset}`,
  ]);
  return [...limits, ...entries.map((entry) => `${entry.key}: ${entry.value}`)].join('\n');
}

function maxObservedTokenValue(payload) {
  const entries = collectTokenUsageEntries(payload);
  const total = entries.find((entry) => entry.field === 'total_tokens');
  if (total) return total.value;
  return entries.reduce((max, entry) => Math.max(max, entry.value), 0);
}

function extractContentText(content, { preserveWhitespace = false } = {}) {
  if (!Array.isArray(content)) return '';
  const source = content.map((item) => item && typeof item.text === 'string' ? item.text : '').join('\n');
  return preserveWhitespace ? source : source.trim();
}

function extractTypedContentText(content, type, budget = REASONING_TEXT_LIMIT) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  let used = 0;
  for (const item of content) {
    if (used >= budget) break;
    if (!item || item.type !== type || typeof item.text !== 'string' || !item.text.trim()) continue;
    const separatorLength = parts.length ? 1 : 0;
    const remaining = budget - used - separatorLength;
    if (remaining <= 0) break;
    const text = item.text.slice(0, remaining);
    parts.push(text);
    used += separatorLength + text.length;
  }
  return parts.join('\n').trim();
}

function extractReasoningText(payload, budget = REASONING_TEXT_LIMIT) {
  const summaryText = extractTypedContentText(payload?.summary, 'summary_text', budget);
  if (summaryText) return summaryText;
  return extractTypedContentText(payload?.content, 'reasoning_text', budget);
}

function extractEventReasoningText(payload, budget = REASONING_TEXT_LIMIT) {
  for (const value of [payload?.message, payload?.text]) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const text = value.slice(0, budget).trim();
    if (text) return text;
  }
  return '';
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function hydrationCoordinatorForIndex(index) {
  let coordinator = codexHydrationCoordinators.get(index);
  if (!coordinator) {
    coordinator = { active: 0, queue: [] };
    codexHydrationCoordinators.set(index, coordinator);
  }
  return coordinator;
}

function acquireCodexHydrationSlot(index, signal) {
  throwIfAborted(signal);
  const coordinator = hydrationCoordinatorForIndex(index);

  return new Promise((resolve, reject) => {
    const waiter = {
      signal,
      settled: false,
      onAbort: null,
      resolve,
      reject,
    };

    const settleAbort = () => {
      if (waiter.settled) return;
      waiter.settled = true;
      const indexInQueue = coordinator.queue.indexOf(waiter);
      if (indexInQueue >= 0) coordinator.queue.splice(indexInQueue, 1);
      try {
        throwIfAborted(signal);
      } catch (error) {
        reject(error);
      }
    };
    waiter.onAbort = settleAbort;

    const grant = () => {
      if (waiter.settled) return;
      if (signal?.aborted) {
        settleAbort();
        return;
      }
      waiter.settled = true;
      signal?.removeEventListener('abort', waiter.onAbort);
      coordinator.active += 1;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        coordinator.active -= 1;
        while (coordinator.queue.length > 0) {
          const next = coordinator.queue.shift();
          if (next.settled) continue;
          next.grant();
          break;
        }
      });
    };
    waiter.grant = grant;

    signal?.addEventListener('abort', waiter.onAbort, { once: true });
    if (coordinator.active < CODEX_SOURCE_HYDRATION_CONCURRENCY) grant();
    else coordinator.queue.push(waiter);
  });
}

async function withCodexHydrationSlot(index, signal, task) {
  const release = await acquireCodexHydrationSlot(index, signal);
  try {
    throwIfAborted(signal);
    return await task();
  } finally {
    release();
  }
}

function sourceLineDigest(line) {
  return crypto.createHash('sha256').update(String(line), 'utf8').digest('base64url');
}

function sourceSnapshotChangedError() {
  const error = new Error('Transcript changed while indexing; retry required');
  error.code = 'SOURCE_CHANGED_DURING_INDEX';
  return error;
}

async function hashFilePrefix(filePath, byteLength, signal) {
  const expectedBytes = Number(byteLength);
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0) throw sourceSnapshotChangedError();
  const descriptor = typeof filePath === 'string'
    ? codexRolloutDescriptor(filePath)
    : codexRolloutDescriptor(filePath?.physicalPath, filePath);
  if (descriptor.compression === 'zstd') {
    try {
      return await codexRolloutStorage.hashLogicalPrefix(descriptor, expectedBytes, signal);
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw sourceSnapshotChangedError();
      throw error;
    }
  }
  const hash = crypto.createHash('sha256');
  let bytesRead = 0;
  if (expectedBytes === 0) {
    return { bytesRead, fingerprint: hash.digest('base64url') };
  }
  const stream = fs.createReadStream(descriptor.physicalPath, { start: 0, end: expectedBytes - 1 });
  try {
    for await (const chunk of stream) {
      throwIfAborted(signal);
      bytesRead += chunk.length;
      hash.update(chunk);
    }
  } finally {
    stream.destroy();
  }
  return { bytesRead, fingerprint: hash.digest('base64url') };
}

function sameSourceStat(left, right) {
  return Boolean(left && right
    && left.sizeBigInt === right.sizeBigInt
    && left.mtimeMs === right.mtimeMs);
}

function renderMarkdownToHtml(text) {
  const source = String(text || '').trim();
  if (!source) return '';
  return codexMarkdownRenderer().render(source);
}

function uniqueNonEmpty(values) {
  return [...new Set((values || []).map((value) => String(value || '').trim()).filter(Boolean))];
}

function joinBoundedUniqueText(values, separator = '\n\n', budget = REASONING_TEXT_LIMIT) {
  const parts = [];
  let used = 0;
  for (const value of uniqueNonEmpty(values)) {
    const separatorLength = parts.length ? separator.length : 0;
    const remaining = budget - used - separatorLength;
    if (remaining <= 0) break;
    const text = value.slice(0, remaining);
    if (!text) continue;
    parts.push(text);
    used += separatorLength + text.length;
  }
  return parts.join(separator);
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (value == null) continue;
    if (typeof value === 'string' && value.trim()) return value;
    if (Array.isArray(value) && value.length) return value;
    if (typeof value === 'object' && Object.keys(value).length) return value;
  }
  return '';
}

function stringifyValue(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value, null, 2);
}

function displayValue(value, budget = 8000) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return flattenText(value, budget) || stringifyValue(value);
}

function ensureGb18030ReverseMap() {
  if (gb18030ReverseMap) return gb18030ReverseMap;
  const decoder = new TextDecoder('gb18030');
  const map = new Map();
  const add = (bytes) => {
    const decoded = decoder.decode(Buffer.from(bytes));
    if (!decoded || decoded.includes('\uFFFD')) return;
    if (Array.from(decoded).length !== 1) return;
    if (!map.has(decoded)) map.set(decoded, bytes);
  };

  for (let b = 0x00; b <= 0xff; b += 1) add([b]);
  for (let lead = 0x81; lead <= 0xfe; lead += 1) {
    for (let trail = 0x40; trail <= 0xfe; trail += 1) {
      if (trail === 0x7f) continue;
      add([lead, trail]);
    }
  }
  map.set('\u20ac', [0x80]);

  gb18030ReverseMap = map;
  return gb18030ReverseMap;
}

function encodeGb18030FromDecodedText(text, options = {}) {
  const map = ensureGb18030ReverseMap();
  const bytes = [];
  for (const char of String(text || '')) {
    if (options.skipReplacement && char === '\uFFFD') continue;
    if (options.skipSuspiciousQuestion && char === '?') continue;
    const encoded = map.get(char);
    if (!encoded) return null;
    bytes.push(...encoded);
  }
  return Buffer.from(bytes);
}

function countMatches(text, pattern) {
  return (String(text || '').match(pattern) || []).length;
}

function mojibakeScore(text) {
  const source = String(text || '');
  if (!source) return 0;
  const markers = [
    '\u947d', '\u741b', '\u93bb', '\u612c', '\u5f47', '\u7487', '\u67a1', '\u7ecb', '\u9366', '\u6d93',
    '\u9286', '\u4e63', '\u9428', '\u9354', '\u59dd', '\u6e36', '\u5bee', '\u5fda', '\u68f0', '\u5815',
    '\u93c3', '\u6d7c', '\u6c33', '\u763d', '\u9363', '\u8bf2', '\u5f5b', '\u71b7', '\u5bb3', '\u20ac?',
  ];
  let score = countMatches(source, /\uFFFD/g) * 10
    + countMatches(source, /[€™œ¢£¥]/g) * 4
    + countMatches(source, /[ÃÂÎÐÑÊµ]|[æçèé]/g) * 4;
  for (const marker of markers) {
    let index = source.indexOf(marker);
    while (index !== -1) {
      score += 2;
      index = source.indexOf(marker, index + marker.length);
    }
  }
  return score;
}

function countCjk(text) {
  return countMatches(text, /[\u3400-\u9FFF]/g);
}

function looksUsefulMojibakeRepair(source, repaired, sourceScore) {
  if (!repaired || repaired === source) return false;
  const repairedScore = mojibakeScore(repaired);
  const sourceReplacementCount = countMatches(source, /\uFFFD/g)
    + (sourceScore > 0 || /[\uE000-\uF8FF]/.test(source) ? countMatches(source, /\?/g) : 0);
  const repairedReplacementCount = countMatches(repaired, /\uFFFD/g);
  if (repairedReplacementCount > sourceReplacementCount) return false;
  if (repairedScore + 4 < sourceScore) return true;
  if (repairedReplacementCount === 0 && /[^\x00-\x7F]/.test(source) && countCjk(repaired) > 0) return true;
  return sourceReplacementCount > 0 && repairedReplacementCount <= sourceReplacementCount && countCjk(repaired) >= countCjk(source) / 2;
}

function repairLikelyMojibakeSegment(text, options = {}) {
  const source = String(text || '');
  if (!/[^\x00-\x7F]/.test(source)) return source;
  const sourceScore = mojibakeScore(source);

  const bytes = encodeGb18030FromDecodedText(source);
  if (bytes) {
    const repaired = bytes.toString('utf8');
    if (looksUsefulMojibakeRepair(source, repaired, sourceScore)) return repaired;
  }

  if (options.allowLossy && (source.includes('\uFFFD') || source.includes('?'))) {
    const lossyBytes = encodeGb18030FromDecodedText(source, {
      skipReplacement: true,
      skipSuspiciousQuestion: /[^\x00-\x7F]/.test(source),
    });
    if (lossyBytes) {
      const lossyRepaired = lossyBytes.toString('utf8');
      if (looksUsefulMojibakeRepair(source, lossyRepaired, sourceScore)) return lossyRepaired;
    }
  }
  return source;
}

function repairLikelyMojibake(text) {
  const source = String(text || '');
  const repaired = repairLikelyMojibakeSegment(source, { allowLossy: true });
  if (repaired !== source) return repaired;

  return source.replace(/[^\s`|<>{}\[\]()]+/g, (segment) => repairLikelyMojibakeSegment(segment, { allowLossy: true }));
}

function normalizeTerminalReplacementPlaceholders(text) {
  return String(text || '')
    .replace(/\uFFFD\??/g, '\u25A1')
    .replace(/[鍜銆鈥锛]\?/g, '\u25A1');
}

function coerceJsonValue(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return safeJsonParse(trimmed);
}

function looksLikeDiff(text) {
  const source = String(text || '').trim();
  if (!source) return false;
  return source.startsWith('*** Begin Patch')
    || source.startsWith('diff --git')
    || /^@@/m.test(source)
    || /^--- /m.test(source)
    || /^\+\+\+ /m.test(source);
}

function stripProposedPlanWrapper(text) {
  const source = String(text || '').trim();
  if (!source) return '';
  return source
    .replace(/^<proposed_plan>\s*/i, '')
    .replace(/\s*<\/proposed_plan>$/i, '')
    .trim();
}

function taggedBlockEntries(text) {
  const entries = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = line.trim().match(/^<([a-zA-Z0-9_]+)>(.*?)<\/\1>$/);
    if (!match) continue;
    if (match[1] === 'environment_context' || match[1] === 'proposed_plan') continue;
    const value = String(match[2] || '').trim();
    if (value) entries.push({ key: match[1], value });
  }
  return entries;
}

function isKvRepresentableValue(value) {
  if (value == null || value === '') return false;
  if (typeof value !== 'object') return true;
  return Array.isArray(value) && value.every((item) => typeof item !== 'object');
}

function toKvEntries(input, preferredKeys = []) {
  if (!input || typeof input !== 'object') return [];
  const used = new Set();
  const keys = [];
  for (const key of preferredKeys) {
    if (Object.hasOwn(input, key)) {
      keys.push(key);
      used.add(key);
    }
  }
  for (const key of Object.keys(input)) {
    if (!used.has(key)) keys.push(key);
  }
  const entries = [];
  for (const key of keys) {
    const value = input[key];
    if (!isKvRepresentableValue(value)) continue;
    entries.push({ key, value: Array.isArray(value) ? value.join(', ') : String(value) });
  }
  return entries;
}

function kvRepresentedKeys(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return [];
  return Object.keys(input).filter((key) => {
    const value = input[key];
    // Null and empty scalar fields are intentionally omitted rather than residual evidence.
    if (value == null || value === '') return true;
    return isKvRepresentableValue(value);
  });
}

function residualObjectFields(input, consumedKeys = []) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const consumed = new Set(consumedKeys);
  const residualEntries = Object.entries(input).filter(([key]) => !consumed.has(key));
  return residualEntries.length ? Object.fromEntries(residualEntries) : null;
}

function isFiniteNumberValue(value) {
  return value !== '' && Number.isFinite(Number(value));
}

function textLineCount(text) {
  const source = String(text || '');
  if (!source) return 0;
  const normalized = source.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return normalized.endsWith('\n') ? normalized.split('\n').length - 1 : normalized.split('\n').length;
}

function lineStatsFromUnifiedDiff(text) {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of String(text || '').split(/\r?\n/)) {
    if (line === NO_FINAL_NEWLINE) continue;
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk && (line.startsWith('+++') || line.startsWith('---'))) continue;
    if (line.startsWith('+')) additions += 1;
    else if (line.startsWith('-')) deletions += 1;
  }
  return { additions, deletions };
}

function lineStatsFromPatchChange(stats) {
  if (!stats || typeof stats !== 'object') return null;
  const changeType = String(stats.type || '').toLowerCase();
  if (isFiniteNumberValue(stats.additions) || isFiniteNumberValue(stats.deletions)) {
    return {
      additions: isFiniteNumberValue(stats.additions) ? Number(stats.additions) : 0,
      deletions: isFiniteNumberValue(stats.deletions) ? Number(stats.deletions) : 0,
    };
  }
  if (typeof stats.unified_diff === 'string') return lineStatsFromUnifiedDiff(stats.unified_diff);
  if (changeType === 'add' && typeof stats.content === 'string') {
    return { additions: textLineCount(stats.content), deletions: 0 };
  }
  if (changeType === 'delete' && typeof stats.content === 'string') {
    return { additions: 0, deletions: textLineCount(stats.content) };
  }
  return null;
}

function lineStatsLabel(stats) {
  return `+${Number(stats.additions || 0)} / -${Number(stats.deletions || 0)}`;
}

function patchInputStatsLabel(stats) {
  if (stats.additions || stats.deletions) return lineStatsLabel(stats);
  if (stats.action === 'Add') return 'added';
  if (stats.action === 'Delete') return 'deleted';
  return 'updated';
}

function diffStatsEntries(changes, repoRoot = '') {
  if (!changes || typeof changes !== 'object') return [];
  return Object.entries(changes).map(([file, stats]) => {
    const lineStats = lineStatsFromPatchChange(stats);
    return {
      key: displayProjectFile(file, repoRoot),
      recordedPath: file,
      value: lineStats ? lineStatsLabel(lineStats) : String(stats?.type || 'updated'),
    };
  });
}

function diffStatsEntriesFromPatchInput(input) {
  const entries = [];
  let current = null;

  const flush = () => {
    if (!current) return;
    entries.push({ key: current.file, recordedPath: current.file, value: patchInputStatsLabel(current) });
    current = null;
  };

  for (const line of String(input || '').split(/\r?\n/)) {
    const fileMatch = line.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/);
    if (fileMatch) {
      flush();
      current = { file: fileMatch[2], action: fileMatch[1], additions: 0, deletions: 0 };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('*** ')) continue;
    if (line.startsWith('+')) current.additions += 1;
    else if (line.startsWith('-')) current.deletions += 1;
  }
  flush();
  return entries;
}

const COMMON_POWERSHELL_EXTERNAL_COMMANDS = new Set(SHELL_EXTERNAL_COMMAND_WORDS);

function commandHead(commandText) {
  const match = String(commandText || '').trim().match(/^(?:&\s*)?(?:"([^"]+)"|'([^']+)'|([^\s|;&(){}]+))/);
  const token = match ? (match[1] || match[2] || match[3] || '') : '';
  return executableName(token);
}

function executableName(value) {
  return String(value || '').toLowerCase().replace(/\\/g, '/').split('/').pop().replace(/\.exe$/, '');
}

function normalizedSessionShell(value) {
  return executableName(value);
}

function boundedSessionShellContext(value) {
  const shell = normalizedSessionShell(value);
  return Buffer.byteLength(shell, 'utf8') <= CODEX_MATERIALIZED_SHELL_MAX_BYTES ? shell : '';
}

function sessionUsesPowerShell(value) {
  const shell = normalizedSessionShell(value);
  return shell === 'powershell' || shell === 'pwsh';
}

function commandLanguageContext(session = {}) {
  return { sessionShell: session.shell || session._shell || '' };
}

function inferCommandLanguage(commandText, args = {}, context = {}) {
  const commandArray = Array.isArray(args?.command) ? args.command : [];
  const joined = commandArray.length ? commandArray.join(' ') : String(commandText || '');
  const lower = joined.toLowerCase();
  const executable = executableName(commandArray[0] || '');
  const head = executable || commandHead(joined);
  if (head === 'powershell' || head === 'pwsh') return 'powershell';
  if (head === 'cmd' || /\bcmd(?:\.exe)?\s+\/c\b/.test(lower)) return 'batch';
  if (head === 'bash') return 'bash';
  if (head === 'sh') return 'sh';
  if (head === 'zsh') return 'zsh';
  if (head === 'fish') return 'fish';
  if (/\b(powershell(?:\.exe)?|pwsh(?:\.exe)?)\b/.test(lower) || lower.includes(' -command ')) return 'powershell';
  if (/\b(get-content|set-content|select-object|where-object|start-process|invoke-webrequest|remove-item|copy-item|move-item)\b/.test(lower)) return 'powershell';
  if (sessionUsesPowerShell(context.sessionShell) && COMMON_POWERSHELL_EXTERNAL_COMMANDS.has(head)) return 'powershell';
  if (/\b(bash|zsh|fish|sh)\b/.test(lower)) return 'shell';
  return 'shell';
}

function makePatchFile(pathname, changeType, recordedPath = pathname) {
  return {
    path: String(pathname || ''),
    recordedPath: String(recordedPath || ''),
    changeType: String(changeType || 'update').toLowerCase(),
    additions: 0,
    deletions: 0,
    hunks: [],
  };
}

function patchContentLines(content) {
  const text = String(content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!text) return [];
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text;
  return trimmed ? trimmed.split('\n') : [''];
}

function markPatchLineWithoutNewline(hunk) {
  const line = hunk?.lines.at(-1);
  if (line) setDetailReadback(line, { noFinalNewline: true });
}

const PATCH_PREVIEW_LINES = 2_000;

function patchPreview(files) {
  if (!files.length) return null;
  let remainingLines = PATCH_PREVIEW_LINES;
  for (const file of files) {
    let omittedLines = 0;
    file.hunks = file.hunks.filter((hunk) => {
      const total = hunk.lines.length;
      const visible = Math.min(remainingLines, total);
      remainingLines -= visible;
      omittedLines += total - visible;
      hunk.lines.length = visible;
      return visible > 0 || total === 0;
    });
    if (omittedLines) file.omittedLines = omittedLines;
  }
  return { type: 'patch', title: 'Patch', files, lineNumbers: files.some((file) => file.lineNumbers) };
}

function recordedUnifiedDiff(stats) {
  return typeof stats?.unified_diff === 'string' ? stats.unified_diff.trimStart().replace(/\r?\n(?![\s\S])/u, '') : '';
}

function parseUnifiedDiffPatchSection(changes, repoRoot = '', { forText = false } = {}) {
  if (!changes || typeof changes !== 'object') return null;
  const files = [];
  for (const [pathname, stats] of Object.entries(changes)) {
    const file = makePatchFile(displayProjectFile(pathname, repoRoot), stats?.type || 'update', pathname);
    const movePath = stats?.move_path;
    if (typeof movePath === 'string' && movePath) {
      const moveToIsAbsolute = fsPath.isAbsoluteRecordedPath(movePath);
      const target = moveToIsAbsolute ? movePath : displayProjectFile(movePath, repoRoot);
      setDetailReadback(file, { moveTo: redactEmbeddedDataUrls(target).slice(0, 100_000), moveToIsAbsolute });
    }
    const recordedDiff = recordedUnifiedDiff(stats);
    const diff = forText ? recordedDiff : recordedDiff.trimEnd();
    let hunk = null;
    let oldLine = 1;
    let newLine = 1;
    let hasLineNumbers = false;
    const flushHunk = () => {
      if (hunk) file.hunks.push(hunk);
      hunk = null;
    };
    for (const line of diff ? diff.split(/\r?\n/) : []) {
      if (line === NO_FINAL_NEWLINE) {
        markPatchLineWithoutNewline(hunk);
        continue;
      }
      if (!hunk && (line.startsWith('---') || line.startsWith('+++'))) continue;
      if (line.startsWith('@@')) {
        flushHunk();
        const range = line.match(/@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
        if (range) {
          oldLine = Number(range[1]);
          newLine = Number(range[2]);
          hasLineNumbers = true;
        }
        hunk = { header: line, lineNumbers: Boolean(range), lines: [] };
        continue;
      }
      if (!hunk) hunk = { header: '', lineNumbers: false, lines: [] };
      if (line.startsWith('+')) {
        file.additions += 1;
        hunk.lines.push({ kind: 'added', content: line.slice(1), oldLine: null, newLine, lineNumberReliable: hunk.lineNumbers });
        newLine += 1;
      } else if (line.startsWith('-')) {
        file.deletions += 1;
        hunk.lines.push({ kind: 'removed', content: line.slice(1), oldLine, newLine: null, lineNumberReliable: hunk.lineNumbers });
        oldLine += 1;
      } else {
        const content = line.startsWith(' ') ? line.slice(1) : line;
        hunk.lines.push({ kind: 'context', content, oldLine, newLine, lineNumberReliable: hunk.lineNumbers });
        oldLine += 1;
        newLine += 1;
      }
    }
    const contentLines = patchContentLines(stats?.content);
    if (!file.hunks.length && contentLines.length && ['add', 'delete'].includes(String(stats?.type || '').toLowerCase())) {
      const deleted = String(stats.type).toLowerCase() === 'delete';
      hunk = { header: '', lineNumbers: false, lines: [] };
      for (const [index, content] of contentLines.entries()) {
        if (deleted) {
          file.deletions += 1;
          hunk.lines.push({ kind: 'removed', content, oldLine: index + 1, newLine: null, lineNumberReliable: false });
        } else {
          file.additions += 1;
          hunk.lines.push({ kind: 'added', content, oldLine: null, newLine: index + 1, lineNumberReliable: false });
        }
      }
      if (!/[\r\n]$/u.test(stats.content)) markPatchLineWithoutNewline(hunk);
    }
    flushHunk();
    const headerOnly = stats?.move_path || ['add', 'delete'].includes(file.changeType);
    if (file.hunks.length || (forText && headerOnly)) {
      file.lineNumbers = hasLineNumbers;
      files.push(file);
    }
  }
  return patchPreview(files);
}

function patchReadbackSection(changes, repoRoot) {
  // Rebuild only when the viewer's trimmed preview omits source lines or
  // there is a recorded file operation without a displayed hunk.
  const needsReadback = Object.values(changes || {}).some((stats) => {
    const diff = recordedUnifiedDiff(stats);
    const emptyFile = stats?.content === '' && ['add', 'delete'].includes(stats?.type);
    return diff !== diff.trimEnd() || (!diff && (stats?.move_path || emptyFile));
  });
  return needsReadback ? parseUnifiedDiffPatchSection(changes, repoRoot, { forText: true }) : null;
}

function parsePatchSection(text) {
  const source = String(text || '').trim();
  if (!source) return null;
  const files = [];
  let file = null;
  let hunk = null;
  let oldLine = 1;
  let newLine = 1;

  const flushHunk = () => {
    if (file && hunk) file.hunks.push(hunk);
    hunk = null;
  };
  const flushFile = () => {
    flushHunk();
    if (file) files.push(file);
    file = null;
  };

  for (const line of source.split(/\r?\n/)) {
    if (line === NO_FINAL_NEWLINE) {
      markPatchLineWithoutNewline(hunk);
      continue;
    }
    const fileMatch = line.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/);
    if (fileMatch) {
      flushFile();
      file = makePatchFile(fileMatch[2], fileMatch[1]);
      oldLine = 1;
      newLine = 1;
      continue;
    }
    if (!file) continue;
    if (line.startsWith('*** Move to: ')) {
      setDetailReadback(file, { moveTo: redactEmbeddedDataUrls(line.slice('*** Move to: '.length)).slice(0, 100_000) });
    }
    if (line.startsWith('*** ')) continue;
    if (line.startsWith('@@')) {
      flushHunk();
      const range = line.match(/@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
      const hasLineNumbers = Boolean(range);
      if (range) {
        oldLine = Number(range[1]);
        newLine = Number(range[2]);
      }
      hunk = { header: line, lineNumbers: hasLineNumbers, lines: [] };
      continue;
    }
    if (!hunk) hunk = { header: '', lineNumbers: false, lines: [] };
    if (line.startsWith('+')) {
      file.additions += 1;
      hunk.lines.push({ kind: 'added', content: line.slice(1), oldLine: null, newLine, lineNumberReliable: hunk.lineNumbers });
      newLine += 1;
    } else if (line.startsWith('-')) {
      file.deletions += 1;
      hunk.lines.push({ kind: 'removed', content: line.slice(1), oldLine, newLine: null, lineNumberReliable: hunk.lineNumbers });
      oldLine += 1;
    } else {
      const content = line.startsWith(' ') ? line.slice(1) : line;
      hunk.lines.push({ kind: 'context', content, oldLine, newLine, lineNumberReliable: hunk.lineNumbers });
      oldLine += 1;
      newLine += 1;
    }
  }
  flushFile();
  for (const item of files) item.lineNumbers = item.hunks.some((hunk) => hunk.lineNumbers);
  return patchPreview(files);
}

function withDetailPurpose(section, purpose) {
  if (!section || !purpose) return section;
  return copyDetailReadback(section, { ...section, purpose });
}

function maybePushPatchSection(sections, title, text, purpose) {
  const section = parsePatchSection(text);
  if (!section) return false;
  section.title = title;
  sections.push(withDetailPurpose(section, purpose));
  return true;
}

function maybePushKvSection(sections, title, entries, purpose) {
  const filtered = (entries || []).filter((entry) => entry && entry.key && entry.value !== '');
  if (!filtered.length) return;
  sections.push(withDetailPurpose({ type: 'kv', title, entries: filtered }, purpose));
}

function withoutKeys(input, keys) {
  if (!input || typeof input !== 'object') return input;
  const omitted = new Set(keys || []);
  return Object.fromEntries(Object.entries(input).filter(([key]) => !omitted.has(key)));
}

function withoutSectionTypes(sections, types) {
  const omitted = new Set(types || []);
  return (sections || []).filter((section) => !omitted.has(section.type));
}

function maybePushMarkdownSection(sections, title, text, purpose, readback = text) {
  const source = String(text || '').trim();
  if (!source) return;
  sections.push(withMarkdownSource(withDetailPurpose({
    type: 'markdown',
    title,
    html: renderMarkdownToHtml(source),
  }, purpose), readback));
}

function normalizeLanguage(language, fallback = 'text') {
  const source = String(language || '').trim().toLowerCase();
  return source || fallback;
}

function maybePushCodeSection(sections, title, code, language = 'text', purpose) {
  const source = String(code || '').trim();
  if (!source) return;
  sections.push(withDetailPurpose({ type: 'code', title, code: source, language: normalizeLanguage(language, 'text') }, purpose));
}

function inferTerminalLanguage(text) {
  const source = String(text || '').trim();
  if (!source) return 'text';
  if (looksLikeDiff(source)) return 'diff';
  if (coerceJsonValue(source)) return 'json';
  return 'text';
}

function maybePushTerminalSection(sections, title, text, stream = 'stdout', language = '', purpose) {
  const source = normalizeTerminalReplacementPlaceholders(repairLikelyMojibake(stripAnsiSequences(text)));
  if (!source.trim()) return;
  sections.push(withDetailPurpose({ type: 'terminal', title, text: source, stream, language: normalizeLanguage(language || inferTerminalLanguage(source), 'text') }, purpose));
}

function maybePushStructuredSection(sections, title, value, options = {}) {
  const jsonValue = coerceJsonValue(value);
  if (jsonValue) {
    sections.push(withDetailPurpose({ type: 'json', title, value: jsonValue }, options.purpose));
    return 'json';
  }
  const text = stringifyValue(value).trim();
  if (!text) return '';
  if (looksLikeDiff(text)) {
    sections.push(withDetailPurpose({ type: 'diff', title, text }, options.purpose));
    return 'diff';
  }
  sections.push(withDetailPurpose({ type: options.rawType === 'raw_json'
    ? 'raw_json'
    : 'code', title, code: text, language: options.language || '' }, options.purpose));
  return options.rawType === 'raw_json' ? 'raw_json' : 'code';
}

function maybePushParsedOutputSection(sections, title, value, purpose) {
  const jsonValue = coerceJsonValue(value);
  if (jsonValue) {
    sections.push(withDetailPurpose({ type: 'json', title, value: jsonValue }, purpose));
    return true;
  }
  const text = stringifyValue(value).trim();
  if (looksLikeDiff(text)) {
    sections.push(withDetailPurpose({ type: 'diff', title, text }, purpose));
    return true;
  }
  return false;
}

function makeNoticeSection(title, text, level = 'info', purpose) {
  return withDetailPurpose({
    type: 'notice',
    title,
    level,
    text: String(text || '').trim(),
  }, purpose);
}

function hideSectionTitle(section) {
  if (section) section.hideTitle = true;
  return section;
}

function makeRawJsonSection(title, value, expanded = false, purpose) {
  return withDetailPurpose({
    type: 'raw_json',
    title,
    value,
    expanded,
  }, purpose);
}

function logicalFallbackPayload(raws, { omitModeledAudio = false } = {}) {
  const values = (raws || []).map((raw) => {
    if (omitModeledAudio) {
      const original = raw.originalRaw || raw;
      const payload = original.parsed?.payload;
      const residual = codexMessageEvidence.unmodeledAudioPayload(payload, original.recordType);
      if (residual !== payload) return residual;
    }
    if (raw?.parsed && Object.hasOwn(raw.parsed, 'payload')) return raw.parsed.payload;
    if (raw && Object.hasOwn(raw, 'payload')) return raw.payload;
    return raw?.parsed;
  }).filter((value) => value !== undefined);
  return values.length === 1 ? values[0] : values;
}

function maybePushResidualJsonSection(sections, title, input, consumedKeys = []) {
  const residual = residualObjectFields(input, consumedKeys);
  if (residual) sections.push(makeRawJsonSection(title, residual, false, 'fallback'));
  return residual;
}

function filterDetailSections(sections) {
  return sections.filter((section) => section && SECTION_TYPES.has(section.type));
}

function localizeDetailSections(sections, locale) {
  return filterDetailSections(sections).map((section) => i18n.localizeSection(section, locale));
}

function localizedLogicalLabel(logical, locale) {
  if (!logical) return '';
  const label = sanitizeLogicalEnvelopeValue(logical.label);
  return i18n.logicalEventLabel({ label, layer: logical.layer, kind: logical.kind, subtype: logical.subtype }, locale);
}

function readSessionIndexEntry(line) {
  try {
    const item = JSON.parse(line);
    if (typeof item.id !== 'string' || !item.id) return null;
    return {
      id: item.id,
      title: typeof item.thread_name === 'string' ? item.thread_name : '',
      updatedAt: safeIso(item.updated_at),
    };
  } catch {
    return null;
  }
}

function subagentSpawnSource(payload) {
  const value = payload?.source?.subagent?.thread_spawn;
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function forkedFromSessionIdFromMeta(payload) {
  return typeof payload?.forked_from_id === 'string' ? payload.forked_from_id : '';
}

function ownedAttachedThread(header, sessionId) {
  const meta = header?.parsed?.payload;
  if (header?.recordType !== 'session_meta' || header.source.line !== 1 || meta?.attached_thread !== true
      || meta.id !== sessionId || rolloutHistory.parseRolloutArtifactIdentity(header.source.file)?.threadId !== sessionId.toLowerCase()) return null;
  const parent = meta.forked_from_id;
  const parentSessionId = typeof parent === 'string' && UUID_RE.exec(parent)?.[0] === parent
    && parent.toLowerCase() !== sessionId.toLowerCase() ? parent : '';
  const kind = parentSessionId && meta.history_mode === 'paginated' && meta.thread_source === 'tui_side_chat'
    ? 'tui_side_chat' : 'attached_thread';
  return { kind, parentSessionId };
}

function parentSessionIdFromMeta(payload) {
  const nestedValue = subagentSpawnSource(payload)?.parent_thread_id;
  const nestedParent = typeof nestedValue === 'string' ? nestedValue : '';
  if (nestedParent) return nestedParent;
  // Top-level parent_thread_id is accepted only after independent metadata
  // already classifies the session as derived. A generic parent_thread_id
  // alone must not visually demote an unknown primary session.
  if (derivedSessionKindFromMeta(payload)) {
    return typeof payload?.parent_thread_id === 'string' ? payload.parent_thread_id : '';
  }
  return '';
}

function agentNicknameFromMeta(payload) {
  if (typeof payload?.agent_nickname === 'string') return payload.agent_nickname;
  const nestedNickname = subagentSpawnSource(payload)?.agent_nickname;
  return typeof nestedNickname === 'string' ? nestedNickname : '';
}

function derivedSessionKindFromMeta(payload) {
  const nickname = agentNicknameFromMeta(payload);
  const subagentSource = payload?.source?.subagent;
  const subagentLabel = typeof subagentSource === 'string' ? subagentSource : '';
  const isSubagent = Boolean(subagentSource || payload?.thread_source === 'subagent');
  if (/\breview\b/i.test(`${nickname}\n${subagentLabel}`)) return 'review';
  return isSubagent ? 'subagent' : '';
}

function createCodexLeadingSessionFacts() {
  return {
    firstRecordSeen: false,
    leadingSessionId: '',
    leadingForkedFromSessionId: '',
  };
}

function observeCodexLeadingSessionRecord(facts, record) {
  if (facts.firstRecordSeen || !record || typeof record !== 'object') return;
  facts.firstRecordSeen = true;
  if (record.type !== 'session_meta') return;
  facts.leadingSessionId = typeof record.payload?.id === 'string' ? record.payload.id : '';
  facts.leadingForkedFromSessionId = typeof record.payload?.forked_from_id === 'string'
    ? record.payload.forked_from_id.trim()
    : '';
}

function codexLeadingSessionProjection(facts) {
  return {
    leadingSessionId: String(facts?.leadingSessionId || ''),
    leadingForkedFromSessionId: String(facts?.leadingForkedFromSessionId || ''),
  };
}

function isCodexProjectMetadata(recordType, payload) {
  return recordType === 'session_meta' || (recordType === 'event_msg' && payload?.type === 'session_configured');
}

function applyCodexSessionRelationshipMetadata(
  session,
  recordType,
  payload,
  repoRoot,
  primarySessionMetaSeen,
  projectPathContext,
  physicalArtifact,
) {
  if (!isCodexProjectMetadata(recordType, payload)) return primarySessionMetaSeen;

  if (typeof payload.cwd === 'string' && payload.cwd) {
    session.cwdSet.add(payload.cwd);
    if (projectPathMatches(payload.cwd, repoRoot, physicalArtifact, projectPathContext)) session.matchesRepo = true;
  }
  let primarySeen = primarySessionMetaSeen;
  if (recordType === 'session_meta') {
    if (!primarySeen) {
      primarySeen = true;
      if (typeof payload.id === 'string' && payload.id) {
        session.id = payload.id;
        session.sourceSessionId = payload.id;
      }
      const forkedFromSessionId = forkedFromSessionIdFromMeta(payload);
      if (forkedFromSessionId || !session.forkedFromSessionId) {
        session.forkedFromSessionId = forkedFromSessionId;
      }
      session.parentSessionId = parentSessionIdFromMeta(payload);
      session.agentNickname = agentNicknameFromMeta(payload);
      session.primarySessionMetaKind = derivedSessionKindFromMeta(payload);
    }
  } else if (!primarySeen) {
    if (!session.forkedFromSessionId) {
      session.forkedFromSessionId = forkedFromSessionIdFromMeta(payload);
    }
    if (!session.parentSessionId) session.parentSessionId = parentSessionIdFromMeta(payload);
    if (!session.agentNickname) session.agentNickname = agentNicknameFromMeta(payload);
    if (!session.primarySessionMetaKind) {
      session.primarySessionMetaKind = derivedSessionKindFromMeta(payload);
    }
  }
  return primarySeen;
}

function derivedSessionKind(session) {
  if (session.primarySessionMetaKind) return session.primarySessionMetaKind;
  if (/\breview\b/i.test(session.agentNickname || '')) return 'review';
  if (session.parentSessionId) return 'subagent';
  return '';
}

function parseTimestampMs(value) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function reviewMarkerMatchesSession(marker, session) {
  const entered = parseTimestampMs(marker.enteredAt);
  const exited = parseTimestampMs(marker.exitedAt);
  const started = parseTimestampMs(session.startedAt);
  const updated = parseTimestampMs(session.updatedAt || session.startedAt);
  if (entered === null || started === null) return false;

  const nearEntered = Math.abs(entered - started) <= 5_000;
  const enclosesStart = entered <= started + 5_000 && (exited === null || exited >= started - 30_000);
  const nearExited = exited !== null && updated !== null && Math.abs(exited - updated) <= 120_000;
  return nearEntered || (enclosesStart && nearExited);
}

function sessionReviewMarkers(session) {
  if (Array.isArray(session._reviewMarkers)) return session._reviewMarkers;
  const markers = [];
  for (const raw of session.rawEvents || []) {
    appendReviewLifecycleMarker(markers, raw, { ownerId: session.id });
  }
  return markers;
}

function inferReviewParentSessions(sessions) {
  const primarySessions = sessions.filter((session) => !derivedSessionKind(session));
  for (const session of sessions) {
    if (session.parentSessionId || derivedSessionKind(session) !== 'review') continue;
    const candidates = new Map();
    for (const candidate of primarySessions) {
      if (sessionReviewMarkers(candidate).some((marker) => reviewMarkerMatchesSession(marker, session))) {
        candidates.set(candidate.id, candidate);
      }
    }
    if (candidates.size !== 1) continue;
    session.parentSessionId = [...candidates.values()][0].id;
    session.parentSessionInferred = true;
  }
}

async function collectJsonlFiles(root, options = {}) {
  const descriptors = await codexRolloutStorage.collectCodexRolloutFiles(root, options);
  return descriptors.map((descriptor) => descriptor.physicalPath);
}

function stripExtendedPathPrefix(value) {
  const text = String(value || '');
  return text.startsWith('\\\\?\\') ? text.slice(4) : text;
}

function expandEnvironmentVariables(value) {
  return String(value || '')
    .replace(/%([^%]+)%/g, (match, name) => process.env[name] ?? match)
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, name) => process.env[name] ?? match)
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, name) => process.env[name] ?? match);
}

const TOML_BASIC_KEY_ESCAPES = Object.freeze({
  b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\',
});

function readTomlQuotedKey(text, start) {
  const quote = text[start];
  if (quote !== '\'' && quote !== '"') return null;
  let value = '';
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === quote) return { value, next: i + 1, quoted: true };
    if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(ch)) break;
    if (quote === '"' && ch === '\\') {
      const next = text[i + 1];
      if (Object.hasOwn(TOML_BASIC_KEY_ESCAPES, next)) {
        value += TOML_BASIC_KEY_ESCAPES[next];
        i += 2;
        continue;
      }
      const width = { x: 2, u: 4, U: 8 }[next];
      if (!width) break;
      const hex = text.slice(i + 2, i + 2 + width);
      if (hex.length !== width || !/^[a-f0-9]+$/i.test(hex)) break;
      const scalar = Number.parseInt(hex, 16);
      if (scalar > 0x10ffff || (scalar >= 0xd800 && scalar <= 0xdfff)) break;
      value += String.fromCodePoint(scalar);
      i += 2 + width;
      continue;
    }
    value += ch;
    i += 1;
  }
  return { value, malformed: true };
}

function readTomlBareKey(text, start) {
  let i = start;
  while (i < text.length && /[A-Za-z0-9_-]/.test(text[i])) i += 1;
  if (i === start) return null;
  return { value: text.slice(start, i), next: i, quoted: false };
}

function readTomlKey(text, start) {
  return text[start] === '\'' || text[start] === '"' ? readTomlQuotedKey(text, start) : readTomlBareKey(text, start);
}

function parseProjectConfigHeader(line) {
  // Use relaxed whitespace to recognize a broken projects header, then enforce TOML whitespace.
  let malformedWhitespace = false;
  function trimSpace(text) {
    const trimmed = text.trimStart();
    malformedWhitespace ||= /[^ \t]/.test(text.slice(0, text.length - trimmed.length));
    return trimmed;
  }
  const text = trimSpace(line);
  let rest = trimSpace(text.slice(1));
  const arrayTable = rest.startsWith('[');
  if (arrayTable) rest = trimSpace(rest.slice(1));
  const first = readTomlKey(rest, 0);
  // null is a malformed projects header. Unrelated headers are outside this reader's scope.
  if (!first) return undefined;
  if (first.malformed) return /^projects(?=[\s.\]\\]|$)/.test(first.value) ? null : undefined;
  if (first.value !== 'projects') return undefined;
  if (arrayTable && !text.startsWith('[[')) return null;
  const parts = [];
  rest = trimSpace(rest.slice(first.next));
  while (rest.startsWith('.')) {
    rest = trimSpace(rest.slice(1));
    const key = readTomlKey(rest, 0);
    if (!key || key.malformed) return null;
    parts.push(key);
    rest = trimSpace(rest.slice(key.next));
  }
  const close = arrayTable ? ']]' : ']';
  if (!rest.startsWith(close)) return null;
  const suffix = trimSpace(rest.slice(close.length));
  if (malformedWhitespace || (suffix && !suffix.startsWith('#'))) return null;
  // The Codex projects map and its direct project values are tables.
  if (arrayTable) return parts.length < 2 ? null : undefined;
  return {
    tableKey: JSON.stringify(parts.map(({ value }) => value)),
    cwd: parts.length === 1 && parts[0].quoted ? parts[0].value : '',
  };
}

function advanceTomlValueContext(line, context) {
  let quote = context.multilineQuote;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (quote[0] === '"' && ch === '\\') {
        i += 1;
      } else if (ch === quote[0] && line.startsWith(quote, i)) {
        if (context.multilineQuote) {
          i += 2;
          while (line[i + 1] === ch) i += 1;
          context.multilineQuote = '';
        }
        quote = '';
      }
    } else if (ch === '#') {
      break;
    } else if (ch === '"' || ch === '\'') {
      quote = ch;
      if (line[i + 1] === ch && line[i + 2] === ch) {
        quote = ch.repeat(3);
        context.multilineQuote = quote;
        i += 2;
      }
    } else if (ch === '[' || ch === '{') {
      context.depth += 1;
    } else if ((ch === ']' || ch === '}') && context.depth) {
      context.depth -= 1;
    }
  }
}

async function discoverConfiguredProjects({ codexHome, signal, ...options }) {
  throwIfAborted(signal);
  const context = createProjectPathContext({ ...options, sourceKind: CODEX_SOURCE_KIND, sourceHome: codexHome });
  const configPath = path.join(path.resolve(codexHome), 'config.toml');
  let bytes;
  try {
    bytes = await fsp.readFile(configPath, { signal });
  } catch (error) {
    throwIfAborted(signal);
    if (error.code !== 'ENOENT') {
      options.onDiagnostic?.({ code: 'CODEX_PROJECT_CONFIG_UNREADABLE', path: configPath, message: error.message });
    }
    return [];
  }
  throwIfAborted(signal);
  if (!isUtf8(bytes)) {
    options.onDiagnostic?.({ code: 'CODEX_PROJECT_CONFIG_UNREADABLE', path: configPath,
      message: 'The Codex project configuration contains invalid UTF-8.' });
    return [];
  }

  const projects = new Map();
  const projectTables = new Set();
  const valueContext = { multilineQuote: '', depth: 0 };
  let lineNumber = 0;
  for (const line of bytes.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    lineNumber += 1;
    if (valueContext.multilineQuote || valueContext.depth || !line.trimStart().startsWith('[')) {
      advanceTomlValueContext(line, valueContext);
      continue;
    }
    const header = parseProjectConfigHeader(line);
    if (header === null || (header && projectTables.has(header.tableKey))) {
      options.onDiagnostic?.({ code: 'CODEX_PROJECT_CONFIG_MALFORMED', path: configPath,
        message: `Malformed Codex projects header on line ${lineNumber}.` });
      continue;
    }
    if (!header) continue;
    projectTables.add(header.tableKey);
    if (!header.cwd) continue;
    const projectPath = projectPathFor(expandEnvironmentVariables(header.cwd), context, configPath, options.onDiagnostic);
    if (projectPath.status !== 'valid') continue;
    const repoRoot = projectPath.path;
    const key = projectPath.key;
    if (!key || projects.has(key)) continue;
    projects.set(key, {
      repoRoot,
      sessionCount: null,
      updatedAt: '',
      exists: false,
      statsPending: true,
      source: 'config',
      projectPath, projectPathPolicyId: context.digest,
      legacyAssumption: projectPath.legacyAssumption, projectPathEvidence: [projectPath.evidence],
    });
  }
  if (valueContext.multilineQuote || valueContext.depth) {
    options.onDiagnostic?.({ code: 'CODEX_PROJECT_CONFIG_MALFORMED', path: configPath,
      message: 'The Codex project configuration ends inside a multiline value.' });
  }

  for (const project of projects.values()) {
    throwIfAborted(signal);
    try {
      project.exists = (await fsp.stat(project.repoRoot)).isDirectory();
    } catch {
      project.exists = false;
    }
  }
  throwIfAborted(signal);
  return [...projects.values()];
}

async function inspectSessionFile(filePath, options = {}) {
  throwIfAborted(options.signal);
  const descriptor = codexRolloutDescriptor(filePath);
  if (!options.verifyCwdCoverage || descriptor.compression !== 'none') {
    return inspectSessionMetadata(filePath, descriptor, options);
  }
  const fileHandle = await fsp.open(descriptor.physicalPath, 'r');
  try {
    return await inspectSessionMetadata(filePath, descriptor, options, fileHandle);
  } finally {
    await fileHandle.close();
  }
}

async function inspectSessionMetadata(filePath, descriptor, options, fileHandle) {
  const signal = options.signal;
  const repoRoot = options.repoRoot ? projectSelection(options.repoRoot).path : '';
  throwIfAborted(signal);
  const stat = await codexRolloutStorage.acquireRolloutStat(descriptor, fileHandle);
  const expectedSourceStat = options.verifyCwdCoverage && descriptor.compression === 'zstd' ? stat : undefined;
  const stream = codexRolloutStorage.createLogicalReadStream(descriptor, { signal, fileHandle, expectedSourceStat });
  const cwdSet = new Set();
  const leadingSessionFacts = createCodexLeadingSessionFacts();
  let historyBase = null;
  let paginated = false;
  let logicalBytes = 0;
  let matchedRepo = false;
  let cwdInspectionIncomplete = false;
  let artifactChanged = false;
  const onInvalidUtf8 = options.verifyCwdCoverage ? () => { cwdInspectionIncomplete = true; } : undefined;
  if (descriptor.compression === 'zstd') {
    stream.on('data', (chunk) => {
      logicalBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk), 'utf8');
    });
  }
  await codexRolloutStorage.visitLogicalLines(stream, (line) => {
    const text = line.trim();
    if (!text) return;
    const leading = !leadingSessionFacts.firstRecordSeen;
    // Any escaped spelling of the cwd key contains a Unicode escape.
    const couldContainCwd = line.includes('"cwd"') || line.includes('\\u');
    const checkCoverage = options.onDiagnostic && !cwdInspectionIncomplete
      && (options.verifyCwdCoverage || !text.endsWith('}') || /"(?:session_meta|session_configured)"/.test(text));
    if (!leading && !couldContainCwd && !checkCoverage) return;
    const record = safeJsonParse(line);
    if (!record) {
      cwdInspectionIncomplete = true;
      return;
    }
    if (leading) {
      paginated = record?.type === 'session_meta' && record.payload?.history_mode === 'paginated';
      if (record?.type === 'session_meta' && record.payload?.history_base != null) {
        const parsedBase = rolloutHistory.parseHistoryBase(record.payload.history_base);
        historyBase = parsedBase.error ? {} : record.payload.history_base;
        if (!parsedBase.error) historyBase = { thread_id: parsedBase.base.rolloutId,
          end_ordinal_exclusive: parsedBase.base.endOrdinalExclusive, end_byte_offset: parsedBase.base.endByteOffset };
      }
      observeCodexLeadingSessionRecord(leadingSessionFacts, record);
    }
    // The legacy leading-record check includes arrays. Chooser evidence still requires an object record.
    if (typeof record !== 'object' || Array.isArray(record)) {
      cwdInspectionIncomplete = true;
      return;
    }
    const { payload } = record;
    if (!isCodexProjectMetadata(record.type, payload)) return;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      cwdInspectionIncomplete = true;
      return;
    }
    if (!Object.hasOwn(payload, 'cwd')) return;
    const { cwd } = payload;
    if (typeof cwd !== 'string' || !cwd) {
      cwdInspectionIncomplete = true;
      return;
    }
    cwdSet.add(cwd);
    if (repoRoot && projectPathMatches(cwd, repoRoot, filePath, options.projectPathContext)) {
      matchedRepo = true;
      if (descriptor.compression === 'none') return false;
    }
  }, { signal, onInvalidUtf8 });

  if (descriptor.compression === 'zstd' || options.verifyCwdCoverage) {
    const pathnameStat = await codexRolloutStorage.acquireRolloutStat(descriptor);
    const verifiedStats = fileHandle ? [pathnameStat, await codexRolloutStorage.acquireRolloutStat(descriptor, fileHandle)]
      : [pathnameStat];
    artifactChanged = verifiedStats.some((verified) => !codexRolloutIdentityMatches(stat.fileIdentity, verified.fileIdentity)
        || stat.sizeBigInt !== verified.sizeBigInt
        || stat.mtimeNs !== verified.mtimeNs);
    if (artifactChanged) {
      if (descriptor.compression === 'zstd' && !options.verifyCwdCoverage) throw sourceSnapshotChangedError();
      cwdSet.clear();
    }
  }

  if (artifactChanged || cwdInspectionIncomplete) {
    options.onDiagnostic?.({ code: 'CODEX_ROLLOUT_CWD_UNREADABLE', path: filePath,
      message: artifactChanged ? 'The Codex rollout changed while checking project working directories.'
        : 'A Codex record could not be decoded or contained invalid project working directory metadata.' });
  }
  return {
    historyBase,
    paginated,
    bytes: descriptor.compression === 'none' ? stat.physicalBytes : logicalBytes,
    physicalBytes: stat.physicalBytes,
    updatedAt: safeIso(stat.mtime),
    sourceIdentity: structuredClone(stat.fileIdentity),
    compression: descriptor.compression,
    logicalFile: descriptor.logicalPath,
    physicalFile: descriptor.physicalPath,
    matchesRepo: matchedRepo,
    cwdSet,
    ...codexLeadingSessionProjection(leadingSessionFacts),
  };
}

function materializedForkDigestFilePaths(candidateFiles, inspectionsByFile) {
  const candidatesBySessionId = new Map();
  for (const filePath of candidateFiles) {
    const sessionId = inspectionsByFile.get(filePath)?.leadingSessionId || '';
    if (!sessionId) continue;
    const matches = candidatesBySessionId.get(sessionId) || [];
    matches.push(filePath);
    candidatesBySessionId.set(sessionId, matches);
  }

  const digestFilePaths = new Set();
  for (const childFilePath of candidateFiles) {
    const inspection = inspectionsByFile.get(childFilePath);
    const childSessionId = inspection?.leadingSessionId || '';
    const parentSessionId = inspection?.leadingForkedFromSessionId || '';
    if (!childSessionId || !parentSessionId || childSessionId === parentSessionId) continue;
    const parentMatches = candidatesBySessionId.get(parentSessionId) || [];
    if (parentMatches.length !== 1) continue;
    digestFilePaths.add(childFilePath);
    digestFilePaths.add(parentMatches[0]);
  }
  return digestFilePaths;
}

async function discoverProjects({ codexHome, signal, onDiagnostic, verifyCwdCoverage = false, ...options } = {}) {
  const context = createProjectPathContext({ ...options, sourceKind: CODEX_SOURCE_KIND, sourceHome: codexHome });
  const resolvedCodex = path.resolve(codexHome);
  const sessionsRoot = path.join(resolvedCodex, 'sessions');
  const onAccessFailure = rolloutAccessReporter(sessionsRoot, options.onAccessFailure);
  const files = await collectJsonlFiles(sessionsRoot, { signal, onDiagnostic, verifyCwdCoverage, onAccessFailure });
  const projects = new Map();

  for (const filePath of files) {
    throwIfAborted(signal);
    let inspected;
    try {
      inspected = await inspectSessionFile(filePath, { signal, onDiagnostic, verifyCwdCoverage });
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      if (!codexRolloutStorage.isStorageFailure(error)) throw error;
      onAccessFailure(error, filePath);
      onDiagnostic?.({ code: error.code || 'SOURCE_ARTIFACT_UNREADABLE', path: filePath, message: error.message });
      continue;
    }
    const { bytes, cwdSet, updatedAt } = inspected;

    const countedProjects = new Set();
    for (const rawCwd of cwdSet) {
      const projectPath = projectPathFor(rawCwd, context, filePath, onDiagnostic);
      if (projectPath.status !== 'valid') continue;
      const repoRoot = projectPath.path;
      const key = projectPath.key;
      const project = projects.get(key) || {
        repoRoot,
        sessionCount: 0,
        updatedAt: '',
        exists: false,
        projectPath, projectPathPolicyId: context.digest,
        legacyAssumption: false, projectPathEvidence: [],
      };
      project.legacyAssumption ||= projectPath.legacyAssumption;
      project.projectPathEvidence = [...new Set([...project.projectPathEvidence, projectPath.evidence])].sort();
      if (!countedProjects.has(key)) {
        project.sessionCount += 1;
        project.bytes = (project.bytes || 0) + bytes;
        countedProjects.add(key);
      }
      if (updatedAt && updatedAt > project.updatedAt) project.updatedAt = updatedAt;
      projects.set(key, project);
    }
  }

  for (const project of projects.values()) {
    throwIfAborted(signal);
    try {
      project.exists = (await fsp.stat(project.repoRoot)).isDirectory();
    } catch {
      project.exists = false;
    }
  }

  throwIfAborted(signal);
  return [...projects.values()].sort((a, b) => (
    String(b.updatedAt).localeCompare(String(a.updatedAt))
    || b.sessionCount - a.sessionCount
    || a.repoRoot.localeCompare(b.repoRoot)
  ));
}

async function readSessionIndex(codexHome, onDiagnostic) {
  const indexPath = path.join(codexHome, 'session_index.jsonl');
  const map = new Map();
  let text = '';
  try {
    text = await fsp.readFile(indexPath, 'utf8');
  } catch (error) {
    if (!codexRolloutStorage.isAccessFailure(error)) throw error;
    // These titles are optional; transcripts keep their own fallback titles.
    if (error.code !== 'ENOENT') onDiagnostic({ code: error.code, path: indexPath, message: error.message });
    return map;
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const item = readSessionIndexEntry(line);
    if (item) map.set(item.id, item);
  }
  return map;
}

function codexSessionIdFromFilePath(filePath) {
  const logicalPath = codexRolloutStorage.logicalRolloutPath(filePath);
  return path.basename(logicalPath).match(UUID_RE)?.[1] || path.basename(logicalPath, '.jsonl');
}

function rolloutAccessReporter(sessionsRoot, onAccessFailure) {
  return createAccessFailureReporter(onAccessFailure, {
    root: sessionsRoot,
    logicalPath: codexRolloutStorage.logicalRolloutPath,
    claimedId: (file, directory) => directory ? '' : codexSessionIdFromFilePath(file),
  });
}

function makeEmptySession(filePath, relFile, acceptedBytes, sourceUpdatedAt) {
  const idFromName = codexSessionIdFromFilePath(filePath);
  return {
    id: idFromName,
    sourceKind: CODEX_SOURCE_KIND,
    sourceSessionId: idFromName,
    sourceClientVersion: '',
    projectAssociation: 'embedded-cwd',
    title: '',
    sourceFile: relFile,
    sourceAbsFile: filePath,
    sourceUpdatedAt,
    sourceFingerprint: '',
    bytes: acceptedBytes,
    lineCount: 0,
    cwdSet: new Set(),
    startedAt: '',
    updatedAt: '',
    matchesRepo: false,
    parentSessionId: '',
    parentSessionInferred: false,
    forkedFromSessionId: '',
    forkStorageMode: '',
    forkedAt: '',
    forkPointUuid: '',
    forkContinuationState: '',
    forkEvidence: null,
    inheritedContext: null,
    supersededBySessionId: '',
    supersededAt: '',
    supersededReason: '',
    _parsedAncestry: null,
    agentNickname: '',
    shell: '',
    primarySessionMetaKind: '',
    _reviewMarkers: null,
    rawEvents: [],
    logicalEvents: [],
    counts: emptySessionCounts(),
    analysis: null,
  };
}

function emptySessionCounts() {
  return {
    turns: 0,
    messages: 0,
    userMessages: 0,
    assistantMessages: 0,
    reasoning: 0,
    toolCalls: 0,
    failedCommands: 0,
    issueEvents: 0,
    patches: 0,
    compactions: 0,
    aborts: 0,
    errors: 0,
    protocol: 0,
    planArtifacts: 0,
    planEvents: 0,
  };
}

function emptyAnalysisDraft() {
  return {
    toolUsage: new Map(),
    commands: [],
    failedCommands: [],
    patchedFiles: new Map(),
    tokenStats: { maxObserved: 0 },
  };
}

// Invariant: callers pass an already normalized ISO timestamp; do not repeat safeIso here.
function updateTimeRangeFromNormalizedTimestamp(session, timestamp) {
  if (!timestamp) return;
  if (!session.startedAt || timestamp < session.startedAt) session.startedAt = timestamp;
  if (!session.updatedAt || timestamp > session.updatedAt) session.updatedAt = timestamp;
}

function commandToText(command) {
  if (Array.isArray(command)) return command.map((part) => displayValue(part, 1000)).join(' ');
  return displayValue(command, 2000);
}

function durationMs(duration) {
  if (!duration || typeof duration !== 'object') return 0;
  const secs = Number(duration.secs || 0);
  const nanos = Number(duration.nanos || 0);
  return Math.round(secs * 1000 + nanos / 1e6);
}

const { makeRawEvent } = createCodexRawParser({
  commandToText,
  displayValue,
  durationMs,
  extractContentText,
  extractEventReasoningText,
  extractReasoningText,
  firstNonEmpty,
  flattenText,
  formatTokenUsagePreview,
  safeIso,
  stringifyValue,
  tokenUsageSearchText,
  truncate,
});

function relatedReasoning(eventText, responseText) {
  const a = String(eventText || '').trim();
  const b = String(responseText || '').trim();
  if (!a || !b) return false;
  return a === b || b.includes(a) || a.includes(b);
}

function parseFormattedCommandOutput(text) {
  const source = String(text || '');
  const native = parseNativeCommandOutput(source);
  if (native) return native;
  const match = source.match(/^Exit code:\s*(-?\d+)\r?\nWall time:\s*([^\n]+)\r?\nOutput:\r?\n([\s\S]*)$/);
  if (!match) return null;
  return {
    exitCode: Number(match[1]),
    wallTime: match[2],
    output: match[3],
  };
}

function parseOutputEnvelope(text) {
  const obj = safeJsonParse(text);
  if (obj && typeof obj === 'object') return obj;
  return null;
}

function numericExitCode(...values) {
  for (const value of values) {
    if (value != null && isFiniteNumberValue(value)) return Number(value);
  }
  return null;
}

function patchFilesFromPatchInput(input) {
  const matches = [];
  const regex = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;
  let match;
  while ((match = regex.exec(String(input || '')))) {
    matches.push(match[1]);
  }
  return [...new Set(matches)];
}

function touchFilesFromOutputText(text) {
  const files = [];
  const regex = /^[AMDR?]+\s+(.+)$/gm;
  let match;
  while ((match = regex.exec(String(text || '')))) {
    files.push(match[1].trim());
  }
  return [...new Set(files)];
}

function patchOutputText(envelope, rawOutput) {
  return stringifyValue(envelope && Object.hasOwn(envelope, 'output') ? envelope.output : rawOutput).trim();
}

function patchOutputHasFailure(text) {
  return /(?:apply_patch verification failed|failed to find expected lines|invalid patch|error:)/i.test(String(text || ''));
}

function patchOutputHasSuccess(text) {
  return /(?:success\. updated the following files|^done\b|patch applied)/i.test(String(text || '').trim());
}

function inferPatchSuccess(patchEnd, customOutputObj, rawOutput) {
  const explicitStatus = String(patchEnd?.status || customOutputObj?.metadata?.status || '').toLowerCase();
  if (explicitStatus === 'failed' || explicitStatus === 'declined') return false;
  if (explicitStatus === 'success') return true;
  if (explicitStatus === 'incomplete') return null;
  if (patchEnd && Object.hasOwn(patchEnd.parsed?.payload || {}, 'success')) {
    return patchEnd.parsed.payload.success === true;
  }
  const exitCode = customOutputObj?.metadata?.exit_code;
  if (isFiniteNumberValue(exitCode)) return Number(exitCode) === 0;
  const outputSignals = [
    patchEnd?.parsed?.payload?.stderr,
    patchEnd?.parsed?.payload?.stdout,
    patchOutputText(customOutputObj, rawOutput),
  ];
  if (outputSignals.some((text) => patchOutputHasFailure(text))) return false;
  if (outputSignals.some((text) => patchOutputHasSuccess(text))) return true;
  return null;
}

function humanizeProtocolSubtype(subtype) {
  const text = String(subtype || '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return 'Protocol event';
  return text.replace(/\b\w/g, (char) => char.toUpperCase());
}

function protocolLabelFor(subtype, fallback = '') {
  if (subtype === 'additional_tools') return 'Additional tools';
  return PROTOCOL_LABELS[subtype] || humanizeProtocolSubtype(fallback || subtype);
}

function readXmlTag(source, tagName) {
  const pattern = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const match = String(source || '').match(pattern);
  return match ? match[1].replace(/\s+/g, ' ').trim() : '';
}

function readRawXmlTag(source, tagName) {
  const pattern = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const match = String(source || '').match(pattern);
  return match ? match[1].trim() : '';
}

function protocolTagName(source) {
  const match = String(source || '').trim().match(/^<([A-Za-z][\w:-]*)(?:\s|>)/);
  return match ? match[1] : '';
}

function firstProtocolBodyLine(source) {
  for (const line of String(source || '').split(/\r?\n/)) {
    const cleaned = line.replace(/^#+\s*/, '').replace(/<\/?[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (cleaned) return cleaned;
  }
  return '';
}

function formatPreviewEntries(entries) {
  return entries
    .filter((entry) => entry && entry.key && entry.value !== '')
    .map((entry) => `${entry.key}: ${displayValue(entry.value, 1000).trim()}`)
    .join('; ');
}

function payloadPreview(payload, keys) {
  if (!payload || typeof payload !== 'object') return '';
  return formatPreviewEntries(keys.map((key) => ({ key, value: payload[key] == null ? '' : payload[key] })));
}

function protocolPreviewFor(raw, subtype) {
  if (subtype === 'additional_tools' && raw.recordType === 'response_item') {
    const summary = additionalToolsSummary(raw.parsed?.payload);
    if (!summary.valid) return 'Unmodeled additional tools fields';
    return truncate(`${summary.entries} recorded definitions; ${summary.names.join(', ')}`);
  }
  const source = String(raw.messageText || raw.searchText || raw.preview || '').trim();

  if (subtype === 'session_meta') {
    return payloadPreview(raw.parsed?.payload, ['id', 'cwd', 'originator']) || raw.preview;
  }
  if (subtype === 'session_configured') {
    return payloadPreview(raw.parsed?.payload, ['thread_name', 'cwd', 'model']) || raw.preview;
  }
  if (subtype === 'thread_goal_updated') {
    return truncate(displayValue(firstNonEmpty(raw.parsed?.payload?.thread_goal, raw.parsed?.payload?.goal, raw.preview, 'Thread goal updated'), 1000));
  }
  if (subtype === 'goal_context') {
    return truncate(readXmlTag(source, 'objective') || firstProtocolBodyLine(source) || 'Goal context');
  }
  if (subtype === 'turn_context') {
    return payloadPreview(raw.parsed?.payload, ['turn_id', 'cwd', 'model', 'effort']) || raw.preview;
  }
  if (subtype === 'token_count') {
    return formatTokenUsagePreview(raw.parsed?.payload) || raw.preview;
  }
  if (subtype === 'agents_instructions') {
    const target = source.match(/^#\s*AGENTS\.md instructions(?:\s+for\s+(.+))?/i)?.[1];
    return target ? `Repository instructions for ${target.trim()}` : 'Repository AGENTS.md instructions';
  }
  if (subtype === 'environment_context') {
    return formatPreviewEntries([
      { key: 'cwd', value: readXmlTag(source, 'cwd') },
      { key: 'shell', value: readXmlTag(source, 'shell') },
      { key: 'current_date', value: readXmlTag(source, 'current_date') },
      { key: 'timezone', value: readXmlTag(source, 'timezone') },
    ]) || 'Environment context';
  }
  if (subtype === 'developer_collaboration_mode') {
    const mode = source.match(/#\s*Collaboration Mode:\s*([^\n]+)/i)?.[1];
    return mode ? `mode: ${mode.trim()}` : 'Collaboration-mode instructions';
  }
  if (subtype === 'developer_permissions') {
    return firstProtocolBodyLine(source) || 'Filesystem and command permission policy';
  }
  if (subtype === 'developer_instruction') {
    return firstProtocolBodyLine(source) || 'Developer instruction';
  }
  if (subtype === 'user_shell_command') {
    return truncate(readXmlTag(source, 'user_shell_command') || firstProtocolBodyLine(source) || 'User shell command');
  }
  if (subtype === 'skill_injection') {
    return firstProtocolBodyLine(source) || 'Skill instructions';
  }
  if (subtype === 'image_wrapper') {
    return 'Image attachment metadata';
  }
  if (subtype === 'turn_aborted_marker') {
    return 'Turn aborted marker';
  }
  if (subtype === 'meta_block') {
    const tagName = protocolTagName(source);
    return tagName ? `Protocol metadata block: <${tagName}>` : 'Protocol metadata block';
  }

  return truncate(firstProtocolBodyLine(source) || raw.preview || protocolLabelFor(subtype));
}

function classifyProtocolText(text, role) {
  const source = String(text || '');
  if (role === 'developer') {
    if (source.startsWith('<permissions instructions>')) return 'developer_permissions';
    if (source.startsWith('<collaboration_mode>')) return 'developer_collaboration_mode';
    if (source.startsWith('<environment_context>')) return 'environment_context';
    if (source.startsWith('<codex_internal_context source="goal">')) return 'goal_context';
    if (source.startsWith('<skill>')) return 'skill_injection';
    if (source.startsWith('<')) return 'meta_block';
    return '';
  }
  if (source.startsWith('# AGENTS.md instructions')) return 'agents_instructions';
  if (source.startsWith('<environment_context>')) return 'environment_context';
  if (source.startsWith('<turn_aborted>')) return 'turn_aborted_marker';
  if (source.startsWith('<codex_internal_context source="goal">')) return 'goal_context';
  if (source.startsWith('<user_shell_command>')) return 'user_shell_command';
  if (source.startsWith('<skill>')) return 'skill_injection';
  if (source.startsWith('<image ')) return 'image_wrapper';
  if (source.startsWith('<')) return 'meta_block';
  return '';
}

function recordedSessionShell(session) {
  const contextIds = new Set();
  for (const event of session._logicalEvents) {
    if (event.layer === 'protocol' && event.subtype === 'environment_context') contextIds.add(event.rawRefs[0].rawId);
  }
  if (contextIds.size) {
    for (const raw of session.rawEvents) {
      if (!contextIds.has(raw.rawId) || raw.parsed?.metadata?.inherited_user_message === true) continue;
      const shell = readXmlTag(raw.messageText, 'shell');
      if (shell) return boundedSessionShellContext(shell);
    }
  }
  return '';
}

function commandArgsFromRaw(raw) {
  const args = coerceJsonValue(raw?.output);
  return args && typeof args === 'object' ? args : null;
}

function toolOutputEnvelope(raw) {
  return parseOutputEnvelope(raw?.output);
}

function structuredOutputValue(value) {
  const envelope = parseOutputEnvelope(value);
  if (envelope && Object.hasOwn(envelope, 'output')) return envelope.output;
  return value;
}

function rawMeta(raw) {
  return {
    timestamp: raw.timestamp || '',
    turnId: raw.turnId || '',
    status: raw.status || '',
    severity: raw.payloadType === 'error' ? 'error' : 'normal',
    toolName: raw.toolName || '',
    touchedFiles: raw.touchedFiles || [],
    outputStats: {
      exitCode: raw.exitCode,
      durationMs: raw.durationMs,
    },
    channels: [raw.recordType],
    source: raw.source || null,
  };
}

function logicalMeta(event) {
  return {
    timestamp: sanitizeLogicalEnvelopeValue(event.timestamp || ''),
    turnId: sanitizeLogicalEnvelopeValue(event.turnId || ''),
    status: sanitizeLogicalEnvelopeValue(event.status || ''),
    severity: sanitizeLogicalEnvelopeValue(event.severity || 'normal'),
    toolName: sanitizeLogicalEnvelopeValue(event.toolName || ''),
    touchedFiles: sanitizeLogicalEnvelopeValue(event.touchedFiles || []),
    outputStats: sanitizeLogicalEnvelopeValue(event.outputStats || {}),
    channels: sanitizeLogicalEnvelopeValue(event.channels || []),
    source: event.source || null,
  };
}

function extractConversationSections(raws, options) {
  const sections = [];
  const messages = new Map();
  for (const raw of raws) {
    const displayed = String(raw.messageText || '').trim();
    if (!displayed || messages.has(displayed)) continue;
    const payload = raw.parsed?.payload;
    // Use the same admitted message and deduplication as the viewer. Recover
    // edge whitespace only when the recorded body matches its displayed text.
    let source = raw.messageText;
    if (raw.recordType === 'response_item' && raw.payloadType === 'message') {
      const recorded = extractContentText(payload?.content, { preserveWhitespace: true });
      if (redactEmbeddedDataUrls(recorded).trim() === displayed) source = recorded;
    }
    messages.set(displayed, source);
  }
  maybePushMarkdownSection(sections, 'Message', [...messages.keys()].join('\n\n'), 'content', [...messages.values()].join('\n\n'));
  hideSectionTitle(sections[0]);
  if (!sections.length) sections.push(makeRawJsonSection('Unmodeled fields', logicalFallbackPayload(raws, options), false, 'fallback'));
  return sections;
}

function extractReasoningSections(raws) {
  const sections = [];
  const text = joinBoundedUniqueText(raws.map((raw) => raw.messageText), '\n\n', REASONING_TEXT_LIMIT);
  if (text) {
    maybePushMarkdownSection(sections, 'Reasoning', text, 'content');
    hideSectionTitle(sections[0]);
  } else {
    sections.push(hideSectionTitle(makeNoticeSection('Reasoning', 'This reasoning record did not contain any text.', 'warning', 'content')));
  }
  return sections;
}

function extractPlanSections(raws) {
  const sections = [];
  const planText = stripProposedPlanWrapper(firstNonEmpty(
    raws.find((raw) => raw.recordType === 'response_item' && raw.payloadType === 'message')?.messageText,
    raws.find((raw) => raw.recordType === 'event_msg' && raw.payloadType === 'item_completed')?.parsed?.payload?.item?.text,
    raws.find((raw) => raw.recordType === 'event_msg' && ['plan_update', 'plan_delta'].includes(raw.payloadType)) ? planUpdateText(raws.find((raw) => raw.recordType === 'event_msg' && ['plan_update', 'plan_delta'].includes(raw.payloadType))) : '',
  ));
  maybePushMarkdownSection(sections, 'Plan', planText, 'content');
  hideSectionTitle(sections[0]);
  if (!sections.length) sections.push(makeRawJsonSection('Unmodeled plan fields', logicalFallbackPayload(raws), false, 'fallback'));
  return sections;
}

function recordedTruncationSections(raws) {
  let command = false;
  let mcp = false;
  for (const raw of raws) {
    const record = raw.originalRaw?.parsed || raw.parsed;
    const p = record?.payload;
    const item = record?.type === 'event_msg' && p?.type === 'item_completed' ? p.item : null;
    if (item?.type === 'CommandExecution' && typeof item.aggregated_output === 'string'
        && item.aggregated_output.includes('\n... command output truncated for persistence ...\n')) command = true;
    const result = item?.type === 'McpToolCall' ? item.result
      : record?.type === 'event_msg' && p?.type === 'mcp_tool_call_end' ? p.result : null;
    if (Array.isArray(result?.content) && result.content.some((part) => part?.type === 'text'
        && typeof part.text === 'string' && /…\d+ chars truncated…/.test(part.text))) mcp = true;
  }
  const sections = [];
  if (command) sections.push(makeNoticeSection('Recorded output truncation', 'Recorded aggregated output contains the Codex persistence truncation marker. Original output length is unknown; Analyzer display shortening is separate.', 'warning', 'result'));
  if (mcp) sections.push(makeNoticeSection('Recorded output truncation', 'Recorded MCP result text contains a truncation marker or preview. The truncation stage and original result length are unknown; Analyzer display shortening is separate.', 'warning', 'result'));
  return sections;
}

function sanitizeExecutionInventoryValue(value, maxTotalStringChars) {
  return sanitizeToolValue(value, {
    marker: TIMELINE_DATA_URL_MARKER,
    maxStringChars: 1_000,
    maxTotalStringChars,
    maxDepth: 6,
    maxNodes: 128,
    maxArrayItems: 12,
    maxObjectEntries: 24,
  });
}

function executedToolCallResultEvidence(call) {
  if (!call || typeof call !== 'object' || Array.isArray(call)) return null;
  const result = {};
  if (Object.hasOwn(call, 'tool_result_sources') && Array.isArray(call.tool_result_sources)
      && call.tool_result_sources.length > 0) {
    const scanned = call.tool_result_sources.slice(0, 16);
    let captureMarkers = 0;
    const sources = scanned.flatMap((source) => {
      if (!source || typeof source !== 'object' || Array.isArray(source)) return [];
      if (source.type === 'parse_failed' && source.id === '') {
        captureMarkers += 1;
        return [];
      }
      const type = typeof source.type === 'string' ? source.type : '';
      const id = typeof source.id === 'string' ? source.id : '';
      return type || id ? [{
        type: truncatePreservingWhitespace(redactEmbeddedDataUrls(type, TIMELINE_DATA_URL_MARKER), 256),
        id: truncatePreservingWhitespace(redactEmbeddedDataUrls(id, TIMELINE_DATA_URL_MARKER), 256),
      }] : [];
    });
    if (sources.length) {
      result.sources = sources;
      const omitted = call.tool_result_sources.length - captureMarkers - sources.length;
      if (omitted) result.sourcesOmitted = omitted;
    }
  }
  const recorded = call.tool_result_metadata;
  if (typeof recorded === 'string' && /^omitted_due_to_size_limit(?: \(overage_bytes=\d+\))?$/u.test(recorded)) {
    result.metadataOmitted = true;
  } else if (recorded != null) {
    const metadata = sanitizeExecutionInventoryValue(recorded, CODE_MODE_EXECUTION_INVENTORY_MAX_RESULT_CHARS);
    if ((typeof recorded === 'object' && !Array.isArray(recorded)) || hasMeaningfulToolValue(metadata)) {
      result.metadata = metadata;
    }
  }
  return Object.keys(result).length ? result : null;
}

function executedToolCallEntry(call, index) {
  const admitted = confirmedExecutedToolCall(call);
  if (!admitted) return null;
  const { name, truncation } = admitted;
  const redactedName = redactEmbeddedDataUrls(name, TIMELINE_DATA_URL_MARKER);
  const boundedName = truncatePreservingWhitespace(redactedName, CODE_MODE_EXECUTION_INVENTORY_MAX_NAME_CHARS);
  const nameWasBounded = boundedName.length < redactedName.length || redactedName !== name;
  const entry = {
    ordinal: index + 1,
    name: boundedName,
    nameCompleteness: truncation?.originalNameBytes != null || nameWasBounded ? 'truncated' : 'complete',
    argumentCompleteness: truncation ? 'truncated' : 'complete',
  };
  if (truncation) {
    entry.arguments = {
      originalBytes: truncation.originalBytes,
      maxBytes: truncation.maxBytes,
      ...(truncation.omittedCalls != null ? { omittedCalls: truncation.omittedCalls } : {}),
      ...(truncation.originalNameBytes != null ? { originalNameBytes: truncation.originalNameBytes } : {}),
    };
  } else {
    entry.arguments = sanitizeExecutionInventoryValue(call.arguments, CODE_MODE_EXECUTION_INVENTORY_MAX_ARGUMENT_CHARS);
  }
  const result = executedToolCallResultEvidence(call);
  if (result) entry.result = result;
  return entry;
}

function executedToolCallInventoryForRaw(raw, expectedCellId = '', completedCellId = '') {
  const metadata = executedToolCallMetadataForRaw(raw);
  if (!metadata) return null;
  const cellId = typeof metadata.cell_id === 'string' ? metadata.cell_id : '';
  if (expectedCellId && cellId && cellId !== expectedCellId) return null;
  const sourceCalls = metadata.executed_tool_calls;
  const entries = [];
  let invalidCount = 0;
  const callScanLimit = Math.min(sourceCalls.length, CODE_MODE_EXECUTION_INVENTORY_MAX_CALLS);
  for (let index = 0; index < callScanLimit; index += 1) {
    const entry = executedToolCallEntry(sourceCalls[index], index);
    if (entry) entries.push(entry);
    else invalidCount += 1;
  }
  const displayedEntries = entries;
  const uninspectedEntries = Math.max(0, sourceCalls.length - callScanLimit);
  const completeClaim = hasCompleteInventoryClaim(metadata, completedCellId);
  let hasHostOmission = false;
  let hostOmittedCalls = 0;
  for (let index = 0; index < callScanLimit; index += 1) {
    const omittedCalls = executedToolCallTruncation(sourceCalls[index]?.arguments)?.omittedCalls || 0;
    if (omittedCalls > 0) hasHostOmission = true;
    hostOmittedCalls += omittedCalls;
  }
  const hasTruncatedName = entries.some((entry) => entry.nameCompleteness === 'truncated');
  const listCompleteness = completeClaim && !invalidCount && !hasHostOmission && !uninspectedEntries ? 'complete' : 'partial';
  const nameCompleteness = hasTruncatedName || uninspectedEntries ? 'partial' : 'complete';
  const inventoryCompleteness = listCompleteness === 'complete' && nameCompleteness === 'complete'
    ? 'complete' : 'partial';
  // An absent/empty non-complete list is not evidence of zero executions.
  if (!displayedEntries.length && !completeClaim) return null;
  return {
    rawId: String(raw.rawId || ''),
    callId: String(raw.callId || raw.parsed?.payload?.call_id || ''),
    cellId,
    inventoryCompleteness,
    listCompleteness,
    nameCompleteness,
    recordedCount: sourceCalls.length,
    shownCount: displayedEntries.length,
    ...(invalidCount ? { invalidEntries: invalidCount } : {}),
    ...(uninspectedEntries ? { uninspectedEntries } : {}),
    ...(hostOmittedCalls ? { hostOmittedCalls } : {}),
    calls: displayedEntries,
  };
}

function collectExecutedToolCallInventories(records, expectedCellId = '') {
  const source = Array.isArray(records) ? records : [];
  const inventories = [];
  let omittedOutputs = 0;
  const scanLimit = Math.min(source.length, CODE_MODE_EXECUTION_INVENTORY_MAX_SCAN);
  for (let index = 0; index < scanLimit; index += 1) {
    const inventory = executedToolCallInventoryForRaw(source[index], expectedCellId);
    if (!inventory) continue;
    if (inventories.length < CODE_MODE_EXECUTION_INVENTORY_MAX_OUTPUTS) inventories.push(inventory);
    else omittedOutputs += 1;
  }
  return { inventories, omittedOutputs };
}

const TOOL_ATTEMPTS_DETAIL_LIMIT = Object.freeze({
  groups: CODE_MODE_EXECUTION_INVENTORY_MAX_OUTPUTS,
  calls: CODE_MODE_EXECUTION_INVENTORY_MAX_CALLS,
  scan: CODE_MODE_EXECUTION_INVENTORY_MAX_SCAN,
  nameChars: CODE_MODE_EXECUTION_INVENTORY_MAX_NAME_CHARS,
  argumentChars: CODE_MODE_EXECUTION_INVENTORY_MAX_ARGUMENT_CHARS,
  resultChars: CODE_MODE_EXECUTION_INVENTORY_MAX_RESULT_CHARS,
  nodes: 12_000,
  stringChars: 300_000,
});

function toolAttemptsDisplayCost(value) {
  const cost = { nodes: 0, stringChars: 0 };
  function visit(item) {
    if (typeof item === 'string') {
      cost.stringChars += item.length;
      return;
    }
    if (!item || typeof item !== 'object') return;
    cost.nodes += 1;
    if (Array.isArray(item)) {
      for (const child of item) visit(child);
    } else {
      for (const key of Object.keys(item)) {
        cost.stringChars += key.length;
        visit(item[key]);
      }
    }
  }
  visit(value);
  return cost;
}

function toolAttemptsGroup(inventory, fields = {}) {
  if (!inventory || typeof inventory !== 'object') return null;
  const group = {
    ...fields,
    phase: String(fields.phase || inventory.phase || 'direct'),
    availability: inventory.listCompleteness === 'complete' && inventory.nameCompleteness === 'complete'
      ? 'complete' : 'partial',
    listCompleteness: String(inventory.listCompleteness || 'partial'),
    nameCompleteness: String(inventory.nameCompleteness || 'partial'),
    recordedCount: Number.isSafeInteger(inventory.recordedCount) ? inventory.recordedCount : 0,
    shownCount: Number.isSafeInteger(inventory.shownCount) ? inventory.shownCount : 0,
    calls: Array.isArray(inventory.calls) ? inventory.calls : [],
  };
  for (const key of ['waitIndex', 'phaseIndex', 'invalidEntries', 'uninspectedEntries', 'hostOmittedCalls']) {
    if (fields[key] !== undefined) group[key] = fields[key];
    else if (inventory[key] !== undefined) group[key] = inventory[key];
  }
  return group;
}

function toolAttemptsSection(groups, {
  omittedOutputs = 0,
  omittedCalls = 0,
  uninspectedPhases = 0,
  phasesWithoutInventory = 0,
} = {}) {
  if (!Array.isArray(groups) || !groups.length) return null;
  let displayOmittedCalls = omittedCalls;
  let remainingCalls = CODE_MODE_EXECUTION_INVENTORY_MAX_READABLE_ROWS;
  const boundedGroups = groups.map((group) => ({ ...group, calls: [] }));
  const sectionFor = () => ({
    purpose: 'result',
    type: 'tool_attempts',
    title: 'Attempted tools',
    groups: boundedGroups,
    limit: { ...TOOL_ATTEMPTS_DETAIL_LIMIT },
    ...(omittedOutputs ? { omittedOutputs } : {}),
    ...(displayOmittedCalls ? { omittedCalls: displayOmittedCalls } : {}),
    ...(uninspectedPhases ? { uninspectedPhases } : {}),
    ...(phasesWithoutInventory ? { phasesWithoutInventory } : {}),
  });
  const baseCost = toolAttemptsDisplayCost(sectionFor());
  let usedNodes = baseCost.nodes;
  let usedStringChars = baseCost.stringChars;
  let stop = false;
  for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
    const calls = Array.isArray(groups[groupIndex].calls) ? groups[groupIndex].calls : [];
    if (stop) {
      displayOmittedCalls += calls.length;
      continue;
    }
    for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
      const call = calls[callIndex];
      if (remainingCalls <= 0) {
        displayOmittedCalls += calls.length - callIndex;
        stop = true;
        break;
      }
      const cost = toolAttemptsDisplayCost(call);
      if (usedNodes + cost.nodes > TOOL_ATTEMPTS_DETAIL_LIMIT.nodes
          || usedStringChars + cost.stringChars > TOOL_ATTEMPTS_DETAIL_LIMIT.stringChars) {
        displayOmittedCalls += calls.length - callIndex;
        stop = true;
        break;
      }
      boundedGroups[groupIndex].calls.push(call);
      usedNodes += cost.nodes;
      usedStringChars += cost.stringChars;
      remainingCalls -= 1;
    }
  }
  return sectionFor();
}

function executedToolCallInventorySections(raws, expectedCellId = '') {
  const { inventories, omittedOutputs } = collectExecutedToolCallInventories(raws, expectedCellId);
  if (!inventories.length) return [];
  const groups = inventories.map((inventory) => toolAttemptsGroup(inventory));
  const section = toolAttemptsSection(groups, { omittedOutputs });
  return section ? [section] : [];
}

function extractCommandSections(raws, event, session = {}, locale = 'en') {
  const timelineSections = [];
  const inspectorSections = [];
  inspectorSections.push(...executedToolCallInventorySections(raws));
  const functionCall = raws.find((raw) => raw.recordType === 'response_item' && raw.payloadType === 'function_call');
  const functionOutput = raws.find((raw) => raw.recordType === 'response_item' && raw.payloadType === 'function_call_output');
  const execEnd = raws.find((raw) => raw.recordType === 'event_msg' && raw.payloadType === 'exec_command_end');
  const execAny = execEnd || raws.find((raw) => raw.recordType === 'event_msg' && raw.payloadType.startsWith('exec_command_'));
  const args = nativeExecCommandArguments(functionCall) || commandArgsFromRaw(functionCall);
  const formatted = parseFormattedCommandOutput(functionOutput?.output);
  const commandText = execAny?.commandText || commandToText(args?.cmd ?? args?.command);
  maybePushCodeSection(timelineSections, 'Command', commandText, inferCommandLanguage(commandText, args, commandLanguageContext(session)), 'request');
  if (timelineSections.at(-1)?.type === 'code') timelineSections.at(-1).role = 'command';

  maybePushKvSection(inspectorSections, 'Run context', [
    { key: 'cwd', value: String(execAny?.parsed?.payload?.cwd || args?.workdir || '') },
    { key: 'process_id', value: String(execAny?.parsed?.payload?.process_id ?? formatted?.processId ?? '') },
    { key: 'source', value: String(execAny?.parsed?.payload?.source || '') },
    { key: 'interaction_input', value: String(execAny?.parsed?.payload?.interaction_input || '') },
  ], 'context');

  if (args) {
    inspectorSections.push({ purpose: 'request', type: 'json', title: 'Arguments', value: args });
  }

  const stdout = firstNonEmpty(execEnd?.stdout, execAny?.stdout);
  const stderr = execEnd?.stderr || execAny?.stderr || '';
  const combined = !stdout && !stderr ? firstNonEmpty(execEnd?.aggregatedOutput, execAny?.aggregatedOutput) : '';
  const output = !stdout && !stderr && !combined ? firstNonEmpty(execEnd?.parsed?.payload?.formatted_output, formatted?.output, formatted ? '' : functionOutput?.output) : '';
  maybePushTerminalSection(timelineSections, 'stdout', stdout, 'stdout', '', 'result');
  maybePushTerminalSection(timelineSections, 'stderr', stderr, 'stderr', '', 'result');
  maybePushTerminalSection(timelineSections, 'Combined output', combined, 'output', '', 'result');
  maybePushTerminalSection(timelineSections, 'Output', output, 'output', '', 'result');
  timelineSections.push(...recordedTruncationSections(raws));

  if (stdout) maybePushParsedOutputSection(inspectorSections, 'stdout structure', stdout, 'result');
  if (stderr) maybePushParsedOutputSection(inspectorSections, 'stderr structure', stderr, 'result');
  if (combined || output) maybePushParsedOutputSection(inspectorSections, 'Output structure', combined || output, 'result');
  if (functionOutput?.output) maybePushParsedOutputSection(inspectorSections, 'Tool output', structuredOutputValue(functionOutput.output), 'result');

  if (!timelineSections.length && !inspectorSections.length) inspectorSections.push(makeRawJsonSection('Unmodeled fields', logicalFallbackPayload(raws), false, 'fallback'));
  return { timelineSections, inspectorSections };
}

function extractPatchSections(raws, event, session = {}, locale = 'en') {
  const timelineSections = [];
  const inspectorSections = [];
  const customCall = raws.find((raw) => raw.recordType === 'response_item' && raw.payloadType === 'custom_tool_call');
  const customOutput = raws.find((raw) => raw.recordType === 'response_item' && raw.payloadType === 'custom_tool_call_output');
  const patchEnd = raws.find((raw) => raw.recordType === 'event_msg' && raw.payloadType === 'patch_apply_end');
  const patchAny = patchEnd || raws.find((raw) => raw.recordType === 'event_msg' && raw.payloadType.startsWith('patch_apply_'));
  const envelope = toolOutputEnvelope(customOutput);
  const changes = patchEnd?.parsed?.payload?.changes;
  const resultPatchSection = parseUnifiedDiffPatchSection(changes, session.repoRoot);
  const textPatch = patchReadbackSection(changes, session.repoRoot);
  if (resultPatchSection) {
    if (textPatch) setDetailReadback(resultPatchSection, { patch: textPatch });
    timelineSections.push(withDetailPurpose(resultPatchSection, 'result'));
  }
  const patchText = customCall?.output || patchAny?.output || '';
  if (!timelineSections.length && patchText.trim() && !maybePushPatchSection(timelineSections, 'Patch', patchText, 'request')) {
    timelineSections.push({ purpose: 'request', type: 'diff', title: 'Patch', text: patchText.trim() });
  }

  const patchFileEntries = diffStatsEntries(changes, session.repoRoot);
  const fallbackPatchFileEntries = patchFileEntries.length ? [] : diffStatsEntriesFromPatchInput(patchText);
  maybePushKvSection(
    inspectorSections,
    'Files',
    (patchFileEntries.length ? patchFileEntries : fallbackPatchFileEntries)
      .map((entry) => ({ ...entry, fact: 'touchedFile' })),
    'context',
  );
  // A move without any hunks still gives the viewer the existing file list.
  if (textPatch && !resultPatchSection && inspectorSections.length) {
    setDetailReadback(inspectorSections.at(-1), { patch: textPatch });
  }
  if (!patchFileEntries.length && !fallbackPatchFileEntries.length) {
    maybePushKvSection(inspectorSections, 'Touched files', event.touchedFiles.map((file) => ({ key: file, recordedPath: file, value: 'updated', fact: 'touchedFile' })), 'context');
  }

  const noticeText = firstNonEmpty(
    envelope?.output,
    patchAny?.parsed?.payload?.stdout,
    patchAny?.parsed?.payload?.stderr,
    event.status ? `Patch ${event.status}.` : '',
  );
  if (noticeText) {
    inspectorSections.push(makeNoticeSection('Result', noticeText, event.severity === 'error' ? 'error' : event.severity === 'warning' ? 'warning' : 'info', 'result'));
  }

  if (!timelineSections.length && !inspectorSections.length) {
    inspectorSections.push(makeRawJsonSection('Unmodeled fields', logicalFallbackPayload(raws), false, 'fallback'));
  }
  inspectorSections.push(...executedToolCallInventorySections(raws));
  return { timelineSections, inspectorSections };
}

function extractJsReplSections(raws, event, locale = 'en') {
  const timelineSections = [];
  const inspectorSections = [];
  const customCall = raws.find((raw) => raw.recordType === 'response_item' && raw.payloadType === 'custom_tool_call');
  const customOutput = raws.find((raw) => raw.recordType === 'response_item' && raw.payloadType === 'custom_tool_call_output');
  const envelope = toolOutputEnvelope(customOutput);
  maybePushCodeSection(timelineSections, 'JavaScript', customCall?.output, 'javascript', 'request');
  maybePushKvSection(inspectorSections, 'Run context', [
    { key: 'status', value: String(event.status || '') },
    { key: 'exitCode', value: event.outputStats.exitCode == null ? '' : String(event.outputStats.exitCode), fact: 'exitCode' },
    { key: 'durationMs', value: event.outputStats.durationMs == null ? '' : String(event.outputStats.durationMs), fact: 'duration' },
  ], 'context');
  const outputValue = envelope && Object.hasOwn(envelope, 'output') ? envelope.output : customOutput?.output;
  if (coerceJsonValue(outputValue)) {
    timelineSections.push({ purpose: 'result', type: 'json', title: 'Output', value: coerceJsonValue(outputValue) });
  } else {
    maybePushTerminalSection(timelineSections, 'Output', stringifyValue(outputValue), event.status === 'failed' ? 'stderr' : 'stdout', '', 'result');
  }
  if (!timelineSections.length && !inspectorSections.length) {
    inspectorSections.push(makeRawJsonSection('Unmodeled fields', logicalFallbackPayload(raws), false, 'fallback'));
  }
  inspectorSections.push(...executedToolCallInventorySections(raws));
  return { timelineSections, inspectorSections };
}

function toolDetailValues(raws) {
  const functionCall = raws.find((raw) => raw.recordType === 'response_item' && raw.payloadType === 'function_call');
  const functionOutput = raws.find((raw) => raw.recordType === 'response_item' && raw.payloadType === 'function_call_output');
  const customCall = raws.find((raw) => raw.recordType === 'response_item' && raw.payloadType === 'custom_tool_call');
  const customOutput = raws.find((raw) => raw.recordType === 'response_item' && raw.payloadType === 'custom_tool_call_output');
  const imageCall = raws.find((raw) => raw.recordType === 'response_item' && raw.payloadType === 'image_generation_call');
  const requestValue = firstNonEmpty(
    commandArgsFromRaw(functionCall),
    coerceJsonValue(customCall?.output),
    functionCall?.output,
    customCall?.output,
    raws.find((raw) => raw.recordType === 'event_msg' && /_begin$/.test(raw.payloadType || ''))?.parsed?.payload,
  );
  const responseEnvelope = toolOutputEnvelope(customOutput);
  const typedSleep = raws.some((raw) => raw.typedItemType === 'Extension' && raw.parsed?.payload?.kind === 'clock.sleep');
  const responseValue = firstNonEmpty(
    typedSleep ? responseEnvelope?.output : '',
    typedSleep ? parseOutputEnvelope(functionOutput?.output) || functionOutput?.output : '',
    raws.find((raw) => raw.recordType === 'event_msg' && /_end$/.test(raw.payloadType || ''))?.parsed?.payload,
    imageCall?.parsed?.payload,
    responseEnvelope?.output,
    parseOutputEnvelope(functionOutput?.output),
    functionOutput?.output,
    customOutput?.output,
  );
  return { requestValue, responseValue };
}

function extractToolSections(raws, event, locale = 'en') {
  const sections = [];
  sections.push(...recordedTruncationSections(raws));
  sections.push(...executedToolCallInventorySections(raws));
  const { requestValue, responseValue } = toolDetailValues(raws);

  maybePushKvSection(sections, 'Tool context', [
    { key: 'tool', value: String(event.toolName || ''), fact: 'tool' },
    { key: 'status', value: String(event.status || '') },
    { key: 'durationMs', value: event.outputStats.durationMs == null ? '' : String(event.outputStats.durationMs), fact: 'duration' },
  ], 'context');

  if (requestValue) {
    if (typeof requestValue === 'object') {
      sections.push({ purpose: 'request', type: 'json', title: 'Request', value: requestValue });
    } else {
      maybePushStructuredSection(sections, 'Request', requestValue, { purpose: 'request' });
    }
  }

  if (responseValue) {
    if (typeof responseValue === 'object') {
      sections.push({ purpose: 'result', type: 'json', title: 'Response', value: responseValue });
    } else {
      maybePushStructuredSection(sections, 'Response', responseValue, { purpose: 'result' });
    }
  }

  // Typed completions can contain only display metadata (notably clock.sleep),
  // while the response mirror carries the actual wake-up/interruption result.
  // Keep that independently observed result available in hydrated Inspector.
  if (raws.some((raw) => raw.typedItemType)) {
    for (const raw of raws) {
      if (raw.recordType !== 'response_item' || !['function_call_output', 'custom_tool_call_output'].includes(raw.payloadType)
          || !raw.output || raw.output === responseValue) continue;
      maybePushStructuredSection(sections, 'Tool output', structuredOutputValue(raw.output), { purpose: 'result' });
    }
  }

  if (!sections.length) sections.push(makeRawJsonSection('Unmodeled fields', logicalFallbackPayload(raws), false, 'fallback'));
  return sections;
}

function conciseToolValue(value, budget = 4000) {
  return truncate(redactEmbeddedDataUrls(displayValue(value, budget).trim()), budget);
}

function markdownField(label, value, budget = 4000) {
  const text = conciseToolValue(value, budget);
  if (!text) return '';
  return text.includes('\n') ? `**${label}:**\n\n${text}` : `**${label}:** ${text}`;
}

function requestUserInputSection(requestValue, responseValue) {
  const questions = Array.isArray(requestValue?.questions) ? requestValue.questions : [];
  const answers = responseValue?.answers && typeof responseValue.answers === 'object' ? responseValue.answers : {};
  const items = questions.map((question, index) => {
    if (!question || typeof question !== 'object') return '';
    const sourceId = String(question.id || '');
    const id = conciseToolValue(sourceId, 500);
    const title = conciseToolValue(firstNonEmpty(question.header, id, `Question ${index + 1}`), 200);
    const prompt = conciseToolValue(question.question, 2000);
    const answerValue = answers[sourceId]?.answers || answers[sourceId];
    const answerValues = (Array.isArray(answerValue) ? answerValue : [answerValue]).map((answer) => conciseToolValue(answer, 1000)).filter(Boolean);
    const options = Array.isArray(question.options) ? question.options.map((option) => {
      if (!option || typeof option !== 'object') return null;
      const label = conciseToolValue(option.label, 500);
      if (!label) return null;
      return {
        label,
        description: conciseToolValue(option.description, 1200),
        selected: answerValues.includes(label),
      };
    }).filter(Boolean) : [];
    return { id, title, prompt, options, answers: answerValues };
  }).filter(Boolean);
  return items.length ? { purpose: 'content', type: 'user_input', title: 'User input', questions: items } : null;
}

function goalStatusLabel(status) {
  const normalized = normalizeGoalStatus(status);
  if (normalized === 'complete') return 'Complete';
  if (normalized === 'blocked') return 'Blocked';
  if (normalized === 'active') return 'Active';
  if (normalized === 'budget_limited') return 'Budget limited';
  if (normalized === 'usage_limited') return 'Usage limited';
  if (normalized === 'incomplete') return 'Incomplete';
  return normalized ? humanizeProtocolSubtype(normalized) : '';
}

function goalLimitValue(value) {
  if (value === undefined || value === null || value === '') return 'Unbounded';
  return conciseToolValue(value, 1000);
}

function goalSection(raws, event, requestValue, responseValue, snapshotOverride = null) {
  const response = goalResponseFromValue(responseValue);
  const snapshot = snapshotOverride || response.snapshot;
  const requestSnapshot = goalSnapshotFromGoal(requestValue);
  const objective = conciseToolValue(firstNonEmpty(snapshot?.objective, requestSnapshot?.objective), 4000);
  const status = normalizeGoalStatus(firstNonEmpty(snapshot?.status, responseValue?.status, event.status, requestSnapshot?.status));
  const hasTokenBudget = Boolean(snapshot) || Boolean(requestSnapshot?.hasTokenBudget);
  const tokenBudget = snapshot ? snapshot.tokenBudget : requestSnapshot?.tokenBudget;
  const entries = [
    { key: 'Status', value: goalStatusLabel(status) || status },
    { key: 'Token budget', value: hasTokenBudget ? goalLimitValue(tokenBudget) : '' },
    { key: 'Tokens used', value: snapshot?.tokensUsed == null ? '' : String(snapshot.tokensUsed) },
    { key: 'Time used', value: snapshot?.timeUsedSeconds == null ? '' : `${snapshot.timeUsedSeconds}s` },
    { key: 'Created', value: snapshot?.createdAt == null ? '' : String(snapshot.createdAt) },
    { key: 'Updated', value: snapshot?.updatedAt == null ? '' : String(snapshot.updatedAt) },
    { key: 'Remaining tokens', value: response.hasRemainingTokens ? goalLimitValue(response.remainingTokens) : '' },
  ].filter((entry) => entry.value !== '');
  const lines = [
    `### ${event.label || 'Goal'}`,
    status ? `**Status:** ${goalStatusLabel(status) || status}` : '',
    hasTokenBudget ? `**Token budget:** ${goalLimitValue(tokenBudget)}` : '',
    objective ? `**Objective:**\n\n${objective}` : '',
  ].filter(Boolean);
  const sections = [];
  maybePushMarkdownSection(sections, 'Goal', lines.join('\n\n'), 'content');
  maybePushKvSection(sections, 'Goal usage', entries, 'context');
  if (response.hasCompletionBudgetReport && response.completionBudgetReport != null && response.completionBudgetReport !== '') {
    maybePushStructuredSection(sections, 'Completion budget', response.completionBudgetReport, { purpose: 'context' });
  }
  if (!sections.length) {
    sections.push(hideSectionTitle(makeNoticeSection(event.label || 'Goal', event.preview || event.label || 'Goal', event.severity === 'warning' ? 'warning' : 'info', 'content')));
  }
  return sections;
}

function extractGoalSections(raws, event, locale = 'en') {
  const toolInspectorSections = sanitizeToolInspectorSections(extractToolSections(raws, event, locale));
  const { requestValue, responseValue } = toolDetailValues(raws);
  const snapshotRaw = raws.find((raw) => raw.recordType === 'event_msg' && raw.payloadType === 'thread_goal_updated');
  const normalizedSnapshot = goalSnapshotFromRaw(snapshotRaw);
  const snapshotGoal = normalizedSnapshot?.goal;
  const resolvedResponseValue = responseValue || (snapshotGoal && typeof snapshotGoal === 'object' ? { goal: snapshotGoal } : null);
  const goalSections = goalSection(raws, event, requestValue, resolvedResponseValue, normalizedSnapshot);
  const timelineSections = goalSections.filter((section) => section.purpose === 'content');
  const goalInspectorSections = goalSections.filter((section) => section.purpose !== 'content');
  const hasToolRows = raws.some((raw) => raw.recordType === 'response_item'
    && ['function_call', 'function_call_output'].includes(raw.payloadType));
  return {
    timelineSections,
    inspectorSections: hasToolRows
      ? [...goalInspectorSections, ...toolInspectorSections]
      : snapshotGoal && typeof snapshotGoal === 'object'
        ? [...goalInspectorSections, { purpose: 'result', type: 'json', title: 'Goal status', value: snapshotGoal }]
        : [...goalInspectorSections, ...toolInspectorSections],
  };
}

function viewImageMarkdown(requestValue, responseValue) {
  const dimensions = responseValue && !Array.isArray(responseValue) && typeof responseValue === 'object'
    ? [responseValue.width, responseValue.height].filter((value) => value != null).join(' x ')
    : '';
  return [
    '### Image inspection',
    markdownField('Path', requestValue?.path, 2000),
    markdownField('Detail', requestValue?.detail, 200),
    markdownField('Dimensions', dimensions, 200),
    markdownField('MIME type', responseValue?.mimeType, 200),
  ].filter(Boolean).join('\n\n');
}

function formatBytes(value) {
  const bytes = Number(value || 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function imageGenerationMarkdown(raws, responseValue) {
  if (!responseValue || typeof responseValue !== 'object') return '';
  const imageByKey = new Map();
  for (const image of raws.flatMap((raw) => raw.embeddedImages || [])) {
    if (!image?.dedupeKey || imageByKey.has(image.dedupeKey)) continue;
    imageByKey.set(image.dedupeKey, image);
  }
  const images = [...imageByKey.values()];
  const totalBytes = images.reduce((sum, image) => sum + Number(image.estimatedBytes || 0), 0);
  return [
    '### Image generation',
    markdownField('Status', responseValue.status, 200),
    markdownField('Saved image', responseValue.saved_path, 2000),
    markdownField('Generated payload', images.length ? `${images.length} image${images.length === 1 ? '' : 's'}${totalBytes ? `, ${formatBytes(totalBytes)}` : ''}` : '', 200),
    markdownField('Revised prompt', responseValue.revised_prompt, 1200),
  ].filter(Boolean).join('\n\n');
}

function inspectSupportedImageDataUrl(value) {
  const source = String(value || '');
  const match = source.match(/^data:image\/(png|jpeg|gif|webp|avif);base64,([\s\S]*)$/i);
  if (!match) return null;
  const payload = match[2];
  let encodedLength = 0;
  let padding = 0;
  for (let index = 0; index < payload.length; index += 1) {
    const char = payload[index];
    if (/\s/.test(char)) continue;
    encodedLength += 1;
    padding = char === '=' ? padding + 1 : 0;
  }
  return {
    mimeType: `image/${match[1].toLowerCase()}`,
    payload,
    encodedLength,
    estimatedBytes: Math.max(0, Math.floor(encodedLength * 3 / 4) - Math.min(padding, 2)),
  };
}

function imageMimeTypeFromBytes(bytes) {
  if (!Buffer.isBuffer(bytes)) return '';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif';
  return '';
}

function inspectSupportedBareImageBase64(value) {
  const payload = String(value || '').replace(/\s+/g, '');
  if (payload.length < 64 || payload.length % 4 !== 0) return null;
  if (!/^(?:[a-z0-9+/]{4})*(?:[a-z0-9+/]{2}==|[a-z0-9+/]{3}=)?$/i.test(payload)) return null;
  const header = Buffer.from(payload.slice(0, Math.min(payload.length, 128)), 'base64');
  const mimeType = imageMimeTypeFromBytes(header);
  if (!mimeType || mimeType === 'image/gif') return null;
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  return {
    mimeType,
    payload,
    encodedLength: payload.length,
    estimatedBytes: Math.max(0, Math.floor(payload.length * 3 / 4) - padding),
  };
}

function inspectSupportedImagePayload(value, encoding = '') {
  if (encoding === 'bare_base64') return inspectSupportedBareImageBase64(value);
  if (encoding === 'data_url') return inspectSupportedImageDataUrl(value);
  return inspectSupportedImageDataUrl(value) || inspectSupportedBareImageBase64(value);
}

function imagePresentationKey(value, mimeType) {
  const source = String(value || '');
  let first = 2166136261;
  let second = 2246822519;
  for (let index = 0; index < source.length; index += 1) {
    const code = source.charCodeAt(index);
    first = Math.imul(first ^ code, 16777619);
    second = Math.imul(second ^ code, 3266489917);
  }
  return `${mimeType}:${source.length}:${(first >>> 0).toString(36)}:${(second >>> 0).toString(36)}`;
}

function externalizeEmbeddedImages(value, source, images = [], jsonPath = [], seen = new WeakSet()) {
  if (typeof value === 'string') {
    const inspected = inspectSupportedImageDataUrl(value);
    if (inspected) {
      images.push({
        previewId: `image-${source.line}-${images.length}`,
        source: {
          file: source.file,
          line: source.line,
          jsonPath,
        },
        mimeType: inspected.mimeType,
        estimatedBytes: inspected.estimatedBytes,
        dedupeKey: imagePresentationKey(value, inspected.mimeType),
      });
      return EXTERNALIZED_IMAGE_MARKER;
    }
    if (!/data:image\/(?:png|jpeg|gif|webp|avif);base64,/i.test(value)) return value;
    return redactEmbeddedBase64DataUrls(
      value,
      /data:image\/(?:png|jpeg|gif|webp|avif);base64,/gi,
      EXTERNALIZED_IMAGE_MARKER,
    );
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      value[index] = externalizeEmbeddedImages(value[index], source, images, [...jsonPath, index], seen);
    }
    return value;
  }
  for (const [key, item] of Object.entries(value)) {
    value[key] = externalizeEmbeddedImages(item, source, images, [...jsonPath, key], seen);
  }
  return value;
}

function externalizeKnownImageGenerationResult(record, source, images = []) {
  const originalPayload = record?.payload || {};
  const typedImage = record?.type === 'event_msg' && originalPayload.type === 'item_completed'
    && originalPayload.item?.type === 'Extension' && originalPayload.item.kind === 'image_gen.generation';
  const payload = typedImage ? originalPayload.item : originalPayload;
  if (!typedImage && !['image_generation_end', 'image_generation_call'].includes(payload.type)) return;
  if (typeof payload.result !== 'string') return;
  if (typedImage && codexMessageEvidence.hasGeneratedImageFile(payload)) {
    // GeneratedImageRef::File wins even when a migration left stale inline bytes.
    // The exact row remains available through its snapshot-bound Raw reference.
    if (payload.result) payload.result = EXTERNALIZED_IMAGE_MARKER;
    return;
  }
  const inspected = inspectSupportedBareImageBase64(payload.result);
  if (!inspected) return;
  images.push({
    previewId: `image-${source.line}-${images.length}`,
    source: {
      file: source.file,
      line: source.line,
      jsonPath: typedImage ? ['payload', 'item', 'result'] : ['payload', 'result'],
    },
    mimeType: inspected.mimeType,
    estimatedBytes: inspected.estimatedBytes,
    dedupeKey: imagePresentationKey(payload.result, inspected.mimeType),
    encoding: 'bare_base64',
    detail: 'generated image',
  });
  payload.result = EXTERNALIZED_IMAGE_MARKER;
}

function imagePreviewUrl(sessionId, eventId, previewId) {
  return `/api/sessions/${encodeURIComponent(sessionId)}/events/${encodeURIComponent(eventId)}/image-previews/${encodeURIComponent(previewId)}`;
}

function safeImagePreviewUrl(value) {
  const source = String(value || '');
  return /^\/api\/sessions\/[^/?#]+\/events\/[^/?#]+\/image-previews\/[^/?#]+$/.test(source) ? source : '';
}

function imagePreviewSection(raws, event, requestValue) {
  const items = raws.flatMap((raw) => raw.embeddedImages || []);
  const seen = new Set();
  const images = items.map((item, index) => {
    if (!item || seen.has(item.dedupeKey) || seen.size >= IMAGE_PREVIEW_LIMIT) return null;
    seen.add(item.dedupeKey);
    return {
      previewId: item.previewId,
      src: imagePreviewUrl(raws[0]?.sessionId, event.id, item.previewId),
      mimeType: item.mimeType,
      estimatedBytes: item.estimatedBytes,
      detail: conciseToolValue(firstNonEmpty(item.detail, requestValue?.detail), 200),
      alt: `Image preview ${index + 1}`,
    };
  }).filter(Boolean);
  const supportedCount = new Set(items.map((item) => item.dedupeKey).filter(Boolean)).size;
  return {
    purpose: 'content',
    type: 'image_preview',
    title: 'Image preview',
    images,
    notice: supportedCount > images.length
      ? `Showing ${images.length} image previews. ${supportedCount - images.length} additional embedded images remain available through raw refs.`
      : images.length ? '' : 'Image preview is unavailable. The transcript did not retain a supported embedded image.',
  };
}

function sanitizeToolInspectorValue(value, options = {}) {
  return sanitizeToolValue(value, { ...options, marker: TOOL_DATA_URL_MARKER });
}

function sanitizeLogicalEnvelopeValue(value) {
  return sanitizeToolValue(value, { marker: TOOL_DATA_URL_MARKER });
}

function sanitizeLogicalEventDto(dto) {
  const {
    id,
    source,
    rawRefs,
    ...rest
  } = dto;
  return {
    id,
    ...sanitizeLogicalEnvelopeValue(rest),
    source,
    rawRefs,
  };
}

function sanitizeLogicalDetailSection(section) {
  const sanitized = sanitizeToolInspectorValue(section);
  if (section?.type === 'event_refs') {
    sanitized.items = sanitized.items.filter((item, index) => item.id === section.items[index].id);
    const omitted = section.items.length - sanitized.items.length;
    if (omitted) sanitized.omittedCount = (section.omittedCount || 0) + omitted;
  }
  if (section?.type !== 'image_preview') return sanitized;
  sanitized.images = (section.images || []).map((image) => {
    const src = safeImagePreviewUrl(image?.src);
    return src ? { ...sanitizeToolInspectorValue(image), src } : null;
  }).filter(Boolean);
  return sanitized;
}

function sanitizeLogicalDetailSections(detailSections) {
  return {
    timelineSections: (detailSections.timelineSections || []).map(sanitizeLogicalDetailSection),
    inspectorSections: (detailSections.inspectorSections || []).map(sanitizeLogicalDetailSection),
  };
}

function statusName(value) {
  const source = String(value || '').trim().toLowerCase();
  return ['completed', 'success', 'running', 'in_progress', 'pending', 'pending_init', 'failed', 'blocked', 'declined'].includes(source) ? source : '';
}

function collaborationStatusEntries(value, fallbackLabel = 'Status', fallbackLabelKind = 'generic') {
  if (!value) return [];
  if (typeof value === 'string') return [{ label: fallbackLabel, labelKind: fallbackLabelKind, status: value }];
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      const agentLabel = firstNonEmpty(
        item?.agent_name,
        item?.agent_nickname,
        item?.nickname,
        item?.agent_id,
        item?.thread_id,
      );
      return collaborationStatusEntries(
        firstNonEmpty(item?.agent_status, item?.status),
        agentLabel || fallbackLabel,
        agentLabel ? 'agent' : fallbackLabelKind,
      );
    });
  }
  if (typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => {
    if (statusName(key)) return [{ label: fallbackLabel, labelKind: fallbackLabelKind, status: key }];
    if (key === 'status') return collaborationStatusEntries(item, fallbackLabel, fallbackLabelKind);
    if (key === 'previous_status') return collaborationStatusEntries(item, 'Previous status', 'generic');
    return collaborationStatusEntries(item, key, 'agent');
  });
}

function collaborationStatusItems(responseValue) {
  if (!responseValue || typeof responseValue !== 'object') return [];
  const source = firstNonEmpty(
    responseValue.agent_statuses,
    responseValue.statuses,
    responseValue.previous_status,
    responseValue.status,
    responseValue.agents,
  );
  const fallbackLabel = source === responseValue.previous_status ? 'Previous status' : 'Status';
  const items = collaborationStatusEntries(source, fallbackLabel).map((item) => ({
    label: conciseToolValue(item.label, 500),
    labelKind: item.labelKind,
    status: conciseToolValue(item.status, 1000),
  })).filter((item) => item.label && item.status);
  return [...new Map(items.map((item) => [`${item.labelKind}\n${item.label}\n${item.status}`, item])).values()];
}

function collaborationResultEntries(value, label = '') {
  if (!value) return [];
  if (typeof value === 'string') return statusName(label) ? [{ label, value }] : [];
  if (Array.isArray(value)) return value.flatMap((item) => collaborationResultEntries(item?.status, firstNonEmpty(item?.agent_nickname, item?.thread_id, label)));
  if (typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => {
    if (typeof item === 'string' && statusName(key)) return [{ label: label ? `${label} · ${key}` : key, value: item }];
    return collaborationResultEntries(item, key);
  });
}

function collaborationResultMarkdown(responseValue) {
  if (!responseValue || typeof responseValue !== 'object') return '';
  const direct = firstNonEmpty(responseValue.result, responseValue.output, responseValue.message);
  if (direct) return stringifyValue(direct);
  const agentMessages = (Array.isArray(responseValue.agents) ? responseValue.agents : [])
    .map((agent) => ({
      label: firstNonEmpty(agent?.agent_name, agent?.agent_nickname, agent?.nickname, agent?.agent_id, agent?.thread_id),
      message: firstNonEmpty(agent?.last_task_message, agent?.task_message),
    }))
    .filter((agent) => agent.message);
  if (agentMessages.length) {
    return agentMessages.map(({ label, message }) => [
      label ? `### ${label}` : '',
      stringifyValue(message),
    ].filter(Boolean).join('\n\n')).join('\n\n');
  }
  const source = firstNonEmpty(responseValue.agent_statuses, responseValue.statuses, responseValue.previous_status, responseValue.status);
  const entries = collaborationResultEntries(source);
  return [...new Map(entries.map((item) => [`${item.label}\n${item.value}`, item])).values()].map(({ label, value }) => [
    label ? `### ${label}` : '',
    stringifyValue(value),
  ].filter(Boolean).join('\n\n')).join('\n\n');
}

function collaborationResponseCaptured(responseValue) {
  if (!responseValue || typeof responseValue !== 'object') return false;
  return Array.isArray(responseValue.agents)
    || collaborationStatusItems(responseValue).length > 0
    || Boolean(collaborationResultMarkdown(responseValue))
    || Boolean(firstNonEmpty(
      responseValue.agent_id,
      responseValue.new_thread_id,
      responseValue.nickname,
      responseValue.new_agent_nickname,
      responseValue.receiver_agent_nickname,
      responseValue.receiver_thread_id,
      responseValue.prompt,
    ))
    || responseValue.timed_out === true;
}

function hasMeaningfulToolValue(value) {
  if (value == null || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

function collaborationToolSection(toolName, requestValue, responseValue, raws = []) {
  const definition = agentCoordination.agentCoordinationDefinition(toolName);
  if (!definition) return null;
  const spawnedAgentId = firstNonEmpty(responseValue?.agent_id, responseValue?.new_thread_id);
  const targets = uniqueNonEmpty([
    ...(Array.isArray(requestValue?.targets) ? requestValue.targets : [requestValue?.target]),
    spawnedAgentId,
  ]).map((target) => conciseToolValue(target, 1000));
  const fields = [
    { key: 'Timeout ms', value: requestValue?.timeout_ms },
    { key: 'Agent type', value: requestValue?.agent_type },
    { key: 'Requested model', value: requestValue?.model },
    { key: 'Requested reasoning effort', value: requestValue?.reasoning_effort },
    { key: 'Fork context', value: firstNonEmpty(requestValue?.fork_context, requestValue?.fork_turns) },
    { key: 'Task', value: requestValue?.task_name },
    { key: 'Path prefix', value: requestValue?.path_prefix },
    { key: 'Agent count', value: Array.isArray(responseValue?.agents) ? responseValue.agents.length : null },
    { key: 'Nickname', value: firstNonEmpty(responseValue?.nickname, responseValue?.new_agent_nickname) },
    { key: 'Receiver', value: firstNonEmpty(responseValue?.receiver_agent_nickname, responseValue?.receiver_thread_id) },
  ].filter((entry) => entry.value != null && entry.value !== '').map((entry) => ({
    key: entry.key,
    value: conciseToolValue(entry.value, 1000),
  }));
  const startup = resolvedSubAgentStartup(raws);
  if (startup) {
    for (const [key, label] of [['model', 'Resolved startup model'], ['reasoning_effort', 'Resolved startup reasoning effort'], ['agent_thread_id', 'Startup agent thread'], ['agent_path', 'Startup agent path']]) {
      if (startup[key]) fields.push({ key: label, value: conciseToolValue(startup[key], 1000) });
    }
  }
  const message = redactEmbeddedDataUrls(stringifyValue(firstNonEmpty(requestValue?.message, responseValue?.prompt)));
  const result = redactEmbeddedDataUrls(collaborationResultMarkdown(responseValue));
  return {
    purpose: 'content',
    type: 'collaboration',
    title: definition.title,
    action: definition.action,
    targets,
    fields,
    statuses: collaborationStatusItems(responseValue),
    timedOut: responseValue?.timed_out === true,
    messageHtml: message ? renderMarkdownToHtml(message) : '',
    resultHtml: result ? renderMarkdownToHtml(result) : '',
  };
}

function sanitizeToolTimelineValue(value, depth = 0) {
  if (depth > 5) return '[nested value omitted]';
  if (typeof value === 'string') {
    return truncate(redactEmbeddedDataUrls(value, TIMELINE_DATA_URL_MARKER), 4000);
  }
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    const items = value.slice(0, 12).map((item) => sanitizeToolTimelineValue(item, depth + 1));
    if (value.length > items.length) items.push(`[${value.length - items.length} more items omitted]`);
    return items;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value);
    const usedKeys = new Set();
    const summarized = Object.fromEntries(entries.slice(0, 24).map(([key, item]) => [
      uniqueSanitizedObjectKey(key, usedKeys, TIMELINE_DATA_URL_MARKER),
      sanitizeToolTimelineValue(item, depth + 1),
    ]));
    if (entries.length > 24) summarized['[additional fields omitted]'] = entries.length - 24;
    return summarized;
  }
  return String(value);
}

function maybePushToolSummaryCodeSection(sections, title, value, purpose) {
  if (value == null || value === '') return;
  const summarized = sanitizeToolTimelineValue(value);
  maybePushCodeSection(sections, title, stringifyValue(summarized), typeof summarized === 'object' ? 'json' : 'text', purpose);
}

function mcpPayloadValue(value) {
  if (!value || typeof value !== 'object') return value;
  return firstNonEmpty(value.result, value.output, value.response, value.message, value.content, value.data, value);
}

function isTextualMcpMime(mime) {
  const value = String(mime || '').toLowerCase();
  return value.startsWith('text/') || value === 'application/json' || /\+json$/.test(value);
}

function isMcpMediaPayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const type = String(value.type || '').toLowerCase();
  const mime = String(firstNonEmpty(value.mimeType, value.mime_type) || '').toLowerCase();
  const mediaType = ['image', 'audio', 'video', 'blob', 'binary'].includes(type);
  const mediaMime = mime && !isTextualMcpMime(mime);
  const hasBarePayload = ['blob', 'base64'].some((key) => Object.hasOwn(value, key));
  return Boolean(mediaType || mediaMime || hasBarePayload);
}

function mcpTextFragments(value, depth = 0, key = '') {
  if (value == null || depth > 6) return [];
  const normalizedKey = String(key || '').toLowerCase();
  if (['blob', 'base64'].includes(normalizedKey)) return [];
  if (typeof value === 'string') return [value];
  if (typeof value === 'number' || typeof value === 'boolean') return [String(value)];
  if (Array.isArray(value)) return value.flatMap((item) => mcpTextFragments(item, depth + 1, key));
  if (typeof value !== 'object') return [];
  if (isMcpMediaPayload(value)) return [];
  if (typeof value.text === 'string') return [value.text];
  if (typeof value.content === 'string') return [value.content];
  return Object.entries(value).flatMap(([key, item]) => {
    if (['type', 'mimeType', 'mime_type', 'annotations', 'blob', 'base64'].includes(key)) return [];
    return mcpTextFragments(item, depth + 1, key);
  });
}

function pushMcpRequestSummary(sections, event, requestValue) {
  if (!requestValue || typeof requestValue !== 'object') {
    maybePushToolSummaryCodeSection(sections, 'Request summary', requestValue, 'request');
    return;
  }
  const payload = firstNonEmpty(requestValue.arguments, requestValue.input, requestValue.request, mcpPayloadValue(requestValue));
  const code = firstNonEmpty(payload?.code, requestValue.code, payload?.script, requestValue.script);
  const language = String(firstNonEmpty(payload?.language, requestValue.language, event.toolName === 'js' ? 'javascript' : '') || '').toLowerCase();
  if (code) {
    maybePushCodeSection(sections, language === 'javascript' ? 'JavaScript' : 'Code', String(code), language || 'text', 'request');
  }
  const entries = Object.entries(payload && typeof payload === 'object' ? payload : requestValue)
    .filter(([key, value]) => !['code', 'script'].includes(key) && value != null && value !== '' && typeof value !== 'object')
    .slice(0, 8)
    .map(([key, value]) => ({ key, value: conciseToolValue(value, 1000) }));
  if (entries.length) sections.push({ purpose: 'request', type: 'kv', title: 'Request', entries });
  if (!code && !entries.length) maybePushToolSummaryCodeSection(sections, 'Request summary', requestValue, 'request');
}

function sanitizeMcpTimelineValue(value, depth = 0, key = '') {
  if (depth > 5) return '[nested value omitted]';
  const normalizedKey = String(key || '').toLowerCase();
  if (['blob', 'base64'].includes(normalizedKey)) return '[non-text MCP payload omitted]';
  if (typeof value === 'string') return truncate(redactEmbeddedDataUrls(value, TIMELINE_DATA_URL_MARKER), 4000);
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    const items = value.slice(0, 12).map((item) => sanitizeMcpTimelineValue(item, depth + 1, key));
    if (value.length > items.length) items.push(`[${value.length - items.length} more items omitted]`);
    return items;
  }
  if (typeof value !== 'object') return String(value);
  if (isMcpMediaPayload(value)) return '[non-text MCP payload omitted]';
  const entries = Object.entries(value);
  const usedKeys = new Set();
  const summarized = Object.fromEntries(entries.slice(0, 24).map(([entryKey, item]) => [
    uniqueSanitizedObjectKey(entryKey, usedKeys, TIMELINE_DATA_URL_MARKER),
    sanitizeMcpTimelineValue(item, depth + 1, entryKey),
  ]));
  if (entries.length > 24) summarized['[additional fields omitted]'] = entries.length - 24;
  return summarized;
}
function pushMcpResponseSummary(sections, responseValue) {
  const payload = mcpPayloadValue(responseValue);
  const fragments = mcpTextFragments(payload).map((item) => item.trim()).filter(Boolean);
  const text = uniqueNonEmpty(fragments).join('\n\n');
  if (text) {
    maybePushTerminalSection(sections, 'Result', truncatePreservingWhitespace(redactEmbeddedDataUrls(text, TIMELINE_DATA_URL_MARKER), 4000), 'stdout', '', 'result');
    return;
  }
  const summarized = sanitizeMcpTimelineValue(payload);
  maybePushCodeSection(sections, 'Response summary', stringifyValue(summarized), typeof summarized === 'object' ? 'json' : 'text', 'result');
}

function extractMcpSections(raws, event, locale = 'en') {
  const toolInspectorSections = extractToolSections(raws, event, locale);
  const { requestValue, responseValue } = toolDetailValues(raws);
  const timelineSections = [];
  // The resolver admits a typed null with a non-null request only after
  // proving omission. Inspect that pair, never infer this from a lone Raw.
  const input = raws.find(raw => raw.recordType === 'response_item' && raw.payloadType === 'function_call')?.parsed.payload.arguments;
  if (typeof input === 'string' && raws.some(raw => raw.typedItemType === 'McpToolCall'
      && raw.originalRaw.parsed.payload.item.arguments === null) && !/^\p{White_Space}*(?:null\p{White_Space}*)?$/u.test(input)) {
    const note = makeNoticeSection('MCP completion arguments', 'The completion records arguments as null. The original request exceeds 262144 UTF-8 bytes as compact JSON, consistent with Codex omitting the arguments. The displayed input comes from the request.', 'info', 'request');
    timelineSections.push(note);
    toolInspectorSections.unshift(note);
  }
  pushMcpRequestSummary(timelineSections, event, requestValue);
  pushMcpResponseSummary(timelineSections, responseValue);
  timelineSections.push(...recordedTruncationSections(raws));
  if (!timelineSections.length) {
    timelineSections.push(hideSectionTitle(makeNoticeSection(event.label, event.preview || event.label, event.severity === 'error' ? 'error' : event.severity === 'warning' ? 'warning' : 'info', 'result')));
  }
  return {
    timelineSections: sanitizeUnmodeledToolTimelineSections(timelineSections),
    inspectorSections: sanitizeToolInspectorSections(toolInspectorSections),
  };
}
function sanitizeUnmodeledToolTimelineSection(section) {
  const sanitized = sanitizeToolValue(section, { marker: TIMELINE_DATA_URL_MARKER });
  if (sanitized.type === 'code') sanitized.code = truncatePreservingWhitespace(sanitized.code, 4000);
  if (sanitized.type === 'diff' || sanitized.type === 'terminal') sanitized.text = truncatePreservingWhitespace(sanitized.text, 4000);
  if (sanitized.type === 'notice') sanitized.text = truncatePreservingWhitespace(sanitized.text, 4000);
  return sanitized;
}

function sanitizeUnmodeledToolTimelineSections(sections) {
  return (sections || []).map(sanitizeUnmodeledToolTimelineSection);
}

function sanitizeToolInspectorSections(sections, imagePreview = null) {
  const previewSources = new Set((imagePreview?.images || []).map((image) => image.src));
  return (sections || []).map((section) => sanitizeToolInspectorValue(section, {
    previewSources: section.purpose === 'result' ? previewSources : new Set(),
  }));
}

function extractToolOperationSections(raws, event, locale = 'en') {
  const nativeName = genericToolEvent(event) ? '' : event.toolName;
  const toolInspectorSections = extractToolSections(raws, event, locale);
  const { requestValue, responseValue } = toolDetailValues(raws);
  const timelineSections = [];
  const terminalCall = backgroundTerminalCall(raws, event);
  const terminal = terminalCall && backgroundTerminalRequest(terminalCall.output);
  if (terminal) {
    timelineSections.push(...compactBackgroundTerminalSections([
      ...codeModeBackgroundTerminalRequestSections(JSON.parse(terminalCall.output), terminal),
      ...sanitizeUnmodeledToolTimelineSections(backgroundTerminalResultSections(responseValue)),
    ]));
  }
  const userInput = nativeName === 'request_user_input' ? requestUserInputSection(requestValue, responseValue) : null;
  if (userInput) timelineSections.push(userInput);
  const stop = event.kind === 'agent_coordination' && nativeName === 'stop_agent';
  const target = stop && stopTarget(raws[0]);
  const collaboration = stop ? {
    type: 'collaboration', purpose: 'content', ...STOP_AGENT,
    targets: target ? [conciseToolValue(target, 1000)] : [], fields: [], statuses: [],
  } : event.kind === 'agent_coordination' ? collaborationToolSection(nativeName, requestValue, responseValue, raws) : null;
  if (collaboration) timelineSections.push(collaboration);
  if (collaboration && resolvedSubAgentStartup(raws)) timelineSections.push(makeNoticeSection('Startup settings evidence', 'Recorded started activity supplies startup settings only; later settings and token attribution are not inferred.', 'info', 'context'));
  if (stop) {
    const receipt = raws.find(raw => raw.payloadType === 'function_call_output');
    if (receipt?.output === '') {
      const empty = hideSectionTitle(makeNoticeSection('Response', 'Empty stop receipt', 'info', 'result'));
      timelineSections.push(empty);
      toolInspectorSections.push(empty);
    } else if (receipt) {
      maybePushToolSummaryCodeSection(timelineSections, 'Response summary', receipt.output, 'result');
    }
  } else if (collaboration && hasMeaningfulToolValue(responseValue) && !collaborationResponseCaptured(responseValue)) {
    maybePushToolSummaryCodeSection(timelineSections, 'Response summary', responseValue, 'result');
  }
  const markdown = nativeName === 'view_image' ? viewImageMarkdown(requestValue, responseValue) : '';
  maybePushMarkdownSection(timelineSections, 'Other tool call', markdown, 'content');
  const imageGeneration = nativeName === 'image_generation' ? imageGenerationMarkdown(raws, responseValue) : '';
  maybePushMarkdownSection(timelineSections, 'Image generation', imageGeneration, 'content');
  if (timelineSections.length
      && !collaboration
      && nativeName !== 'update_plan'
      && !terminal && typeof responseValue !== 'object'
      && hasMeaningfulToolValue(responseValue)) {
    maybePushToolSummaryCodeSection(timelineSections, 'Response summary', responseValue, 'result');
  }
  if (!timelineSections.length) {
    maybePushToolSummaryCodeSection(timelineSections, 'Request summary', requestValue, 'request');
    maybePushToolSummaryCodeSection(timelineSections, 'Response summary', responseValue, 'result');
  }
  if (!timelineSections.length) {
    timelineSections.push(hideSectionTitle(makeNoticeSection(event.label, event.preview || event.label, event.severity === 'error' ? 'error' : event.severity === 'warning' ? 'warning' : 'info', 'result')));
  }
  const imagePreview = ['view_image', 'image_generation'].includes(nativeName) ? imagePreviewSection(raws, event, requestValue) : null;
  const inspectorSections = sanitizeToolInspectorSections(toolInspectorSections, imagePreview);
  const activityRows = raws.filter((raw) => raw.recordType === 'event_msg' && raw.payloadType === 'sub_agent_activity');
  for (const raw of activityRows) inspectorSections.push({ purpose: 'context', type: 'json', title: 'Recorded subagent activity', value: raw.parsed.payload });
  return {
    timelineSections,
    inspectorSections: imagePreview ? [imagePreview, ...inspectorSections] : inspectorSections,
  };
}

function updatePlanSection(requestValue) {
  if (!requestValue || typeof requestValue !== 'object') return null;
  const explanation = truncatePreservingWhitespace(redactEmbeddedDataUrls(displayValue(requestValue.explanation, 4000).trim()), 4000);
  const steps = Array.isArray(requestValue.plan) ? requestValue.plan : [];
  const items = steps.map((item) => {
    if (!item || typeof item !== 'object') return null;
    const step = conciseToolValue(item.step, 2000);
    const status = conciseToolValue(item.status, 200);
    if (!step && !status) return null;
    return { step: step || '(unnamed step)', status };
  }).filter(Boolean);
  if (!explanation && !items.length) return null;
  return {
    purpose: 'content',
    type: 'plan_update',
    title: 'Plan update',
    explanationHtml: explanation ? renderMarkdownToHtml(explanation) : '',
    steps: items,
  };
}

function extractUpdatePlanSections(raws, event, locale = 'en') {
  const toolInspectorSections = extractToolSections(raws, event, locale);
  const { requestValue, responseValue } = toolDetailValues(raws);
  const timelineSections = [];
  const planUpdate = updatePlanSection(requestValue);
  if (planUpdate) timelineSections.push(planUpdate);
  if (!timelineSections.length) {
    maybePushToolSummaryCodeSection(timelineSections, 'Request summary', requestValue, 'request');
    maybePushToolSummaryCodeSection(timelineSections, 'Response summary', responseValue, 'result');
  }
  if (!timelineSections.length) {
    timelineSections.push(hideSectionTitle(makeNoticeSection(event.label, event.preview || event.label, event.severity === 'error' ? 'error' : event.severity === 'warning' ? 'warning' : 'info', 'result')));
  }
  return {
    timelineSections,
    inspectorSections: sanitizeToolInspectorSections(toolInspectorSections),
  };
}

const CODE_MODE_WEB_OPERATION_TITLES = Object.freeze({
  search_query: 'Web search',
  image_query: 'Image search',
  open: 'Open webpage',
  click: 'Follow web link',
  find: 'Find on page',
  screenshot: 'Web screenshot',
  finance: 'Finance lookup',
  weather: 'Weather lookup',
  sports: 'Sports lookup',
  time: 'Time lookup',
});

const CODE_MODE_WEB_GROUP_TITLES = Object.freeze({
  search_query: 'Queries',
  image_query: 'Image queries',
  open: 'Pages',
  click: 'Links',
  find: 'Page matches',
  screenshot: 'Screenshots',
  finance: 'Finance requests',
  weather: 'Weather requests',
  sports: 'Sports requests',
  time: 'Time requests',
});

const CODE_MODE_WEB_PRIMARY_KEYS = Object.freeze([
  'q',
  'ref_id',
  'ticker',
  'location',
  'team',
  'utc_offset',
  'id',
]);

const CODE_MODE_WEB_FIELD_LABELS = Object.freeze({
  lineno: 'Line number',
  id: 'Link ID',
  pageno: 'Page number',
  response_length: 'Response length',
  utc_offset: 'UTC offset',
  date_from: 'From',
  date_to: 'To',
  num_games: 'Count',
});

function codeModeWebFieldLabel(key) {
  return CODE_MODE_WEB_FIELD_LABELS[key] || humanizeProtocolSubtype(key);
}

function codeModeWebOperationKeys(requestValue) {
  if (!requestValue || typeof requestValue !== 'object' || Array.isArray(requestValue)) return [];
  return Object.keys(CODE_MODE_WEB_OPERATION_TITLES)
    .filter((key) => Array.isArray(requestValue[key]) && requestValue[key].length > 0);
}

function codeModeWebProjectionTitle(requestValue) {
  const operationKeys = codeModeWebOperationKeys(requestValue);
  if (operationKeys.length === 1) return CODE_MODE_WEB_OPERATION_TITLES[operationKeys[0]];
  if (operationKeys.length > 1) return 'Web browsing operation';
  return 'Web request';
}

function codeModeWebItem(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return { primary: conciseToolValue(item, 4000), entries: [] };
  }
  const primaryKey = CODE_MODE_WEB_PRIMARY_KEYS.find((key) => item[key] != null && item[key] !== '');
  const entries = Object.entries(item)
    .filter(([key, value]) => key !== primaryKey && value != null && value !== '')
    .map(([key, value]) => ({
      key: codeModeWebFieldLabel(key),
      value: conciseToolValue(value, 2000),
    }));
  return {
    primary: conciseToolValue(primaryKey ? item[primaryKey] : item, 4000),
    entries,
  };
}

function codeModeWebRequestSection(requestValue) {
  const args = requestValue && typeof requestValue === 'object' && !Array.isArray(requestValue)
    ? requestValue
    : {};
  const groups = codeModeWebOperationKeys(args).map((key) => ({
    kind: key,
    title: CODE_MODE_WEB_GROUP_TITLES[key],
    items: args[key].map(codeModeWebItem).filter((item) => item.primary || item.entries.length),
  })).filter((group) => group.items.length);
  const options = Object.entries(args)
    .filter(([key, value]) => !Object.hasOwn(CODE_MODE_WEB_OPERATION_TITLES, key) && value != null && value !== '')
    .map(([key, value]) => ({
      key: codeModeWebFieldLabel(key),
      value: conciseToolValue(value, 2000),
    }));
  if (!groups.length && !options.length) return null;
  return {
    purpose: 'request',
    type: 'web_request',
    title: 'Web request',
    groups,
    options,
  };
}

function codeModeWebResultSection(resultText) {
  const original = String(resultText || '');
  const source = truncatePreservingWhitespace(
    redactEmbeddedDataUrls(original.trim()),
    100000,
  );
  if (!source) return null;
  return withMarkdownSource({
    purpose: 'result',
    type: 'markdown',
    role: 'web_result',
    title: 'Web results',
    html: renderMarkdownToHtml(source),
  }, original);
}

function codeModeToolProjectionTitle(toolName, requestValue) {
  if (toolName === 'web__run') return codeModeWebProjectionTitle(requestValue);
  if (toolName === 'write_stdin') {
    const terminal = backgroundTerminalRequestValue(requestValue);
    if (terminal?.action === 'poll') return 'Background terminal poll request';
    if (terminal?.action === 'input') return 'Background terminal input request';
  }
  return codeModeTools.codeModeToolDefinition(toolName)?.title || humanizeProtocolSubtype(toolName);
}

function isBoundedCodeModeStructuredResult(value) {
  if (!value || typeof value !== 'object') return true;
  const stack = [{ value, depth: 0 }];
  const seen = new WeakSet();
  let nodes = 0;
  while (stack.length) {
    const current = stack.pop();
    if (!current.value || typeof current.value !== 'object' || seen.has(current.value)) continue;
    seen.add(current.value);
    nodes += 1;
    if (nodes > CODE_MODE_STRUCTURED_RESULT_MAX_NODES
        || current.depth > CODE_MODE_STRUCTURED_RESULT_MAX_DEPTH) return false;
    for (const child of Array.isArray(current.value) ? current.value : Object.values(current.value)) {
      if (child && typeof child === 'object') stack.push({ value: child, depth: current.depth + 1 });
    }
  }
  return true;
}

function codeModeStructuredResponseValue(resultText) {
  const source = String(resultText || '');
  if (!source || source.length > CODE_MODE_STRUCTURED_RESULT_MAX_CHARS) return null;
  const value = coerceJsonValue(source);
  return value != null && isBoundedCodeModeStructuredResult(value) ? value : null;
}

function codeModeShellRequestSections(requestValue, session) {
  const sections = [];
  const args = requestValue && typeof requestValue === 'object' && !Array.isArray(requestValue)
    ? requestValue
    : {};
  const command = commandToText(firstNonEmpty(args.command, args.cmd));
  maybePushCodeSection(
    sections,
    'Command',
    command,
    inferCommandLanguage(command, args, commandLanguageContext(session)),
    'request',
  );
  if (sections.at(-1)?.type === 'code') sections.at(-1).role = 'command';
  maybePushKvSection(sections, 'Run context', [
    { key: 'cwd', value: conciseToolValue(firstNonEmpty(args.workdir, args.cwd), 2000) },
    { key: 'Timeout ms', value: conciseToolValue(args.timeout_ms ?? args.timeoutMs, 200) },
    { key: 'Sandbox permissions', value: conciseToolValue(args.sandbox_permissions, 200) },
  ], 'context');
  return sections;
}

function codeModeShellResultSections(resultText) {
  const sections = [];
  const formatted = parseFormattedCommandOutput(resultText);
  if (formatted) {
    maybePushKvSection(sections, 'Run result', [
      { key: 'Exit code', value: formatted.exitCode == null ? '' : String(formatted.exitCode) },
      { key: 'process_id', value: formatted.processId == null ? '' : String(formatted.processId) },
      { key: 'Wall time', value: formatted.wallTime },
    ], 'result');
    maybePushTerminalSection(sections, 'Output', formatted.output, 'output', '', 'result');
  } else {
    maybePushTerminalSection(sections, 'Result', resultText, 'output', '', 'result');
  }
  return sections;
}

function codeModeBackgroundTerminalRequestSections(requestValue, terminal) {
  const sections = [];
  maybePushKvSection(sections, 'Request', [
    { key: 'Process ID', value: terminal.processId == null ? '—' : String(terminal.processId) },
  ], 'request');
  hideSectionTitle(sections[0]);
  if (terminal.action === 'input') {
    // JSON string notation preserves whitespace and makes control characters visible.
    sections.push({
      purpose: 'request',
      type: 'code',
      title: 'Requested input (JSON string)',
      language: 'json',
      code: truncatePreservingWhitespace(JSON.stringify(requestValue.chars), 4000),
    });
  }
  return sections;
}

// Display-only decoding. This never establishes a continuation or changes event status.
function backgroundTerminalResultSections(value) {
  const sections = [];
  if (!hasMeaningfulToolValue(value)) return sections;
  const metadata = [];
  let output;
  if (typeof value === 'string') {
    const receipt = parseTerminalReceipt(value);
    const formatted = parseFormattedCommandOutput(value);
    if (receipt) {
      const boundary = value.indexOf('Output:\n') + 'Output:\n'.length;
      metadata.push({ key: 'Wall time', value: value.match(/^Wall time: (.+)$/m)[1] });
      metadata.push(Object.hasOwn(receipt, 'exitCode')
        ? { key: 'Exit code', value: String(receipt.exitCode) }
        : { key: 'Process running with session ID', value: String(receipt.processId) });
      output = value.slice(boundary);
    } else if (formatted) {
      metadata.push({ key: 'Exit code', value: String(formatted.exitCode) },
        { key: 'Wall time', value: formatted.wallTime });
      output = formatted.output;
    } else output = value;
  } else if (value && !Array.isArray(value) && typeof value === 'object'
      && typeof value.output === 'string'
      && Object.keys(value).every((key) => ['output', 'session_id', 'exit_code', 'wall_time_seconds', 'chunk_id', 'original_token_count'].includes(key))
      && ['session_id', 'exit_code', 'original_token_count'].every((key) => value[key] == null || Number.isSafeInteger(value[key]))
      && (value.wall_time_seconds == null || (typeof value.wall_time_seconds === 'number' && Number.isFinite(value.wall_time_seconds)))
      && (value.chunk_id == null || typeof value.chunk_id === 'string')) {
    for (const [key, label] of [['session_id', 'Process ID'], ['exit_code', 'Exit code'], ['wall_time_seconds', 'Wall time']]) {
      if (value[key] != null) metadata.push({ key: label, value: String(value[key]) });
    }
    output = value.output;
  } else {
    maybePushToolSummaryCodeSection(sections, 'Response summary', value, 'result');
    return sections;
  }
  maybePushKvSection(sections, 'Run result', metadata, 'result');
  hideSectionTitle(sections[0]);
  maybePushTerminalSection(sections, 'Output', output, 'output', '', 'result');
  return sections;
}

function codeModeAttemptInventorySection(operation, phases, rawById) {
  const outputs = [];
  const sourcePhases = Array.isArray(phases) ? phases : [];
  const expectedCellId = String(operation?.outerCallId || '');
  const completedCellId = completedInventoryCellId(sourcePhases, rawById, expectedCellId);
  let outputsOmitted = 0;
  let phasesWithoutInventory = 0;
  let waitPhaseCount = 0;
  const scanLimit = Math.min(sourcePhases.length, CODE_MODE_EXECUTION_INVENTORY_MAX_SCAN);
  for (let phaseIndex = 0; phaseIndex < scanLimit; phaseIndex += 1) {
    const phase = sourcePhases[phaseIndex];
    const phaseKind = String(phase.kind || '');
    if (phaseKind === 'wait') waitPhaseCount += 1;
    if (!['exec', 'wait'].includes(phaseKind)) continue;
    const expectedPayloadType = phaseKind === 'exec' ? 'custom_tool_call_output' : 'function_call_output';
    const owned = ownedInventoryForPhase(
      phase,
      rawById,
      expectedCellId,
      expectedPayloadType,
    );
    if (!owned) {
      phasesWithoutInventory += 1;
      continue;
    }
    if (outputs.length >= CODE_MODE_EXECUTION_INVENTORY_MAX_OUTPUTS) {
      const metadata = owned.metadata;
      if (hasCompleteInventoryClaim(metadata, completedCellId)
          || metadata.executed_tool_calls.slice(0, CODE_MODE_EXECUTION_INVENTORY_MAX_CALLS).some(confirmedExecutedToolCall)) {
        outputsOmitted += 1;
      } else {
        phasesWithoutInventory += 1;
      }
      continue;
    }
    const inventory = executedToolCallInventoryForRaw(owned.raw, expectedCellId, completedCellId);
    if (!inventory) {
      phasesWithoutInventory += 1;
      continue;
    }
    const group = toolAttemptsGroup(inventory, {
      phaseIndex,
      phase: phaseKind,
      ...(phaseKind === 'wait' ? { waitIndex: waitPhaseCount } : {}),
    });
    if (group) outputs.push(group);
  }
  if (!outputs.length) return null;
  return toolAttemptsSection(outputs, {
    omittedOutputs: outputsOmitted,
    uninspectedPhases: Math.max(0, sourcePhases.length - scanLimit),
    phasesWithoutInventory,
  });
}

function codeModeToolProjectionSection(call, session = {}) {
  const toolName = String(call?.toolName || '');
  const requestValue = call?.requestValue;
  const terminal = toolName === 'write_stdin' ? backgroundTerminalRequestValue(requestValue) : null;
  const associated = call?.resultAssociation
    === codeModePresentationContract.CODE_MODE_RESULT_ASSOCIATION.BOUNDED;
  const responseValue = associated ? codeModeStructuredResponseValue(call.resultText) : null;
  const requestSections = [];
  const resultSections = [];

  if (terminal) {
    requestSections.push(...codeModeBackgroundTerminalRequestSections(requestValue, terminal));
  } else if (toolName === 'update_plan') {
    const planUpdate = updatePlanSection(requestValue);
    if (planUpdate) requestSections.push(planUpdate);
  } else if (toolName === 'request_user_input') {
    const userInput = requestUserInputSection(requestValue, responseValue);
    if (userInput) requestSections.push(userInput);
  } else if (['shell_command', 'exec_command'].includes(toolName)) {
    requestSections.push(...codeModeShellRequestSections(requestValue, session));
  } else if (toolName === 'apply_patch') {
    const patchText = typeof requestValue === 'string' ? requestValue : String(requestValue?.patch || '');
    if (patchText && !maybePushPatchSection(requestSections, 'Patch', patchText, 'request')) {
      maybePushCodeSection(requestSections, 'Patch', patchText, 'diff', 'request');
    }
  } else if (toolName === 'view_image') {
    const dimensions = responseValue && !Array.isArray(responseValue) && typeof responseValue === 'object'
      ? [responseValue.width, responseValue.height].filter((value) => value != null).join(' x ')
      : '';
    maybePushKvSection(requestSections, 'Image inspection', [
      { key: 'Path', value: conciseToolValue(requestValue?.path, 2000) },
      { key: 'Detail', value: conciseToolValue(requestValue?.detail, 200) },
      { key: 'Dimensions', value: conciseToolValue(dimensions, 200) },
      { key: 'MIME type', value: conciseToolValue(firstNonEmpty(responseValue?.mimeType, responseValue?.mime_type), 200) },
    ], 'request');
  } else if (toolName === 'web__run') {
    const webRequest = codeModeWebRequestSection(requestValue);
    if (webRequest) requestSections.push(webRequest);
  } else {
    const collaboration = collaborationToolSection(toolName, requestValue, responseValue);
    if (collaboration) requestSections.push(collaboration);
  }

  if (!requestSections.length) maybePushToolSummaryCodeSection(requestSections, 'Request summary', requestValue, 'request');
  if (!requestSections.length) requestSections.push(makeNoticeSection('Declared request', toolName, 'info', 'request'));

  if (associated && ['shell_command', 'exec_command'].includes(toolName)) {
    resultSections.push(...codeModeShellResultSections(call.resultText));
  } else if (associated && toolName === 'web__run') {
    const webResult = codeModeWebResultSection(call.resultText);
    if (webResult) resultSections.push(webResult);
  } else if (associated && terminal) {
    resultSections.push(...backgroundTerminalResultSections(responseValue == null ? call.resultText : responseValue));
  } else if (associated && toolName !== 'update_plan' && toolName !== 'request_user_input') {
    const collaboration = collaborationToolSection(toolName, requestValue, responseValue);
    if (!collaboration || !collaborationResponseCaptured(responseValue)) {
      maybePushToolSummaryCodeSection(resultSections, 'Response summary', responseValue == null ? call.resultText : responseValue, 'result');
    }
  }
  if (associated) {
    resultSections.push({
      purpose: 'result',
      type: 'code_mode_source',
      title: 'Associated result',
      code: String(call.resultText || ''),
      language: 'text',
    });
  }

  return {
    purpose: 'content',
    type: 'code_mode_tool_projection',
    title: codeModeToolProjectionTitle(toolName, requestValue),
    toolName,
    requestEvidence: codeModePresentationContract.CODE_MODE_REQUEST_EVIDENCE.DECLARED_SOURCE,
    resultAssociation: associated
      ? codeModePresentationContract.CODE_MODE_RESULT_ASSOCIATION.BOUNDED
      : codeModePresentationContract.CODE_MODE_RESULT_ASSOCIATION.NONE,
    requestSections: sanitizeUnmodeledToolTimelineSections(requestSections).map((section) => withDetailPurpose(section, 'request')),
    resultSections: sanitizeUnmodeledToolTimelineSections(resultSections).map((section) => withDetailPurpose(section, 'result')),
    resultObserved: associated,
    sourceOrder: Number(call?.sourceOrder || 0),
  };
}

function extractWebSearchSections(raws, event) {
  const timelineSections = [];
  const inspectorSections = [];
  const searchCall = raws.find((raw) => raw.recordType === 'response_item' && raw.payloadType === 'web_search_call');
  const searchEnd = raws.find((raw) => raw.recordType === 'event_msg' && raw.payloadType === 'web_search_end');
  const action = searchCall?.parsed?.payload?.action;

  if (typeof action === 'string') {
    maybePushMarkdownSection(timelineSections, 'Search action', action, 'request');
  } else if (action && typeof action === 'object') {
    timelineSections.push({ purpose: 'request', type: 'json', title: 'Search action', value: action });
  }

  maybePushKvSection(inspectorSections, 'Search status', [
    { key: 'status', value: String(event.status || searchCall?.status || searchEnd?.status || '') },
  ], 'result');

  if (searchEnd?.parsed?.payload) {
    inspectorSections.push({ purpose: 'result', type: 'json', title: 'Search payload', value: searchEnd.parsed.payload });
  } else if (searchCall?.parsed?.payload) {
    inspectorSections.push({ purpose: 'request', type: 'json', title: 'Search payload', value: searchCall.parsed.payload });
  }

  if (!timelineSections.length && !inspectorSections.length) {
    inspectorSections.push(makeRawJsonSection('Unmodeled fields', logicalFallbackPayload(raws), false, 'fallback'));
  }
  return { timelineSections, inspectorSections };
}

function extractProtocolDetailSections(event, raws, locale = 'en', { receiptPreview = true } = {}) {
  const timelineSections = [];
  const inspectorSections = [];
  const primary = raws[0];
  if (primary.recordType === 'dynamic_tools_updated') {
    const catalog = primary.parsed?.payload;
    const tools = catalog?.tools;
    if (primary.sessionId && catalog?.thread_id === primary.sessionId && Array.isArray(tools)) {
      if (tools.every(tool => ['function', 'namespace'].includes(tool?.type) && typeof tool.name === 'string' && tool.name.trim())) {
        const preview = tools.slice(0, 8);
        const names = preview.map(tool => truncatePreservingWhitespace(redactEmbeddedDataUrls(tool.name, TIMELINE_DATA_URL_MARKER), 128));
        maybePushKvSection(timelineSections, tools.length ? 'Recorded tool catalog replacement' : 'Tool catalog cleared', [
          { key: 'Top-level definition entries', value: String(tools.length) },
          { key: 'Tool names and namespaces', value: names.join('\n') },
          { key: 'Additional entries in Raw', value: tools.length > preview.length ? String(tools.length - preview.length) : '' },
        ], 'context');
        return { timelineSections, inspectorSections };
      }
    }
  }
  if (event.subtype === 'additional_tools' && primary.recordType === 'response_item') {
    const summary = additionalToolsSummary(primary.parsed?.payload);
    if (!summary.valid) {
      inspectorSections.push(makeRawJsonSection('Unmodeled protocol fields', primary.parsed?.payload, false, 'fallback'));
      return { timelineSections, inspectorSections };
    }
    maybePushKvSection(timelineSections, 'Additional tools', [
      { key: 'Top-level definition entries', value: String(summary.entries) },
      { key: 'Recognized function definitions (bounded scan)', value: `${summary.count}${summary.incomplete ? '+' : ''}` },
      { key: 'Unsupported definitions (bounded scan)', value: `${summary.unsupported}${summary.incomplete ? '+' : ''}` },
      { key: 'Tool names and namespaces', value: summary.names.join('\n') },
    ], 'context');
    timelineSections.push(makeNoticeSection('Definition summary', 'Bounded summary of recorded tool definitions; complete definitions remain in Raw refs. Definitions do not establish tool execution.', 'info', 'context'));
    return { timelineSections, inspectorSections };
  }
  if (['agents_instructions', 'developer_instruction', 'developer_permissions', 'developer_collaboration_mode', 'skill_injection'].includes(event.subtype)) {
    maybePushMarkdownSection(timelineSections, 'Protocol text', primary.messageText, 'content');
    hideSectionTitle(timelineSections[0]);
    return { timelineSections, inspectorSections };
  }
  if (event.subtype === 'goal_context') {
    const objective = readRawXmlTag(primary.messageText, 'objective');
    if (objective) {
      maybePushMarkdownSection(timelineSections, 'Goal objective', objective, 'content');
      hideSectionTitle(timelineSections[0]);
    }
    const budgetMatch = String(primary.messageText || '').match(/Budget:\s*([\s\S]*?)(?:\n\s*\n[A-Z][^\n]*:|<\/codex_internal_context>)/);
    if (budgetMatch) maybePushMarkdownSection(inspectorSections, 'Budget', budgetMatch[1].trim(), 'context');
    maybePushResidualJsonSection(
      inspectorSections,
      'Unmodeled protocol fields',
      primary.parsed?.payload,
      ['type', 'role', 'content'],
    );
    return { timelineSections, inspectorSections };
  }
  if (event.subtype === 'environment_context' || event.subtype === 'session_meta' || event.subtype === 'session_configured' || event.subtype === 'thread_goal_updated' || event.subtype === 'turn_context') {
    if (event.subtype === 'turn_context') {
      timelineSections.push(makeNoticeSection('Recorded turn context', 'Captured turn configuration; not proof that every internal request used identical settings or completed successfully.', 'info', 'context'));
      // Preserve summary as recorded scalar evidence. Without an established
      // schema version it must not be relabeled as an effective setting.
      inspectorSections.push(makeNoticeSection('Recorded fields', 'summary is compatibility-only evidence. realtime_active does not identify an audio session.', 'info', 'context'));
    }
    const entries = event.subtype === 'environment_context'
      ? taggedBlockEntries(primary.messageText)
      : toKvEntries(primary.parsed?.payload, ['cwd', 'turn_id', 'model', 'id', 'originator', 'thread_id', 'thread_name', 'thread_goal', 'goal']);
    maybePushKvSection(inspectorSections, 'Protocol fields', entries, 'context');
    const consumedKeys = event.subtype === 'environment_context'
      ? ['type', 'role', 'content']
      : kvRepresentedKeys(primary.parsed?.payload);
    maybePushResidualJsonSection(inspectorSections, 'Unmodeled protocol fields', primary.parsed?.payload, consumedKeys);
    return { timelineSections, inspectorSections };
  }
  if (event.subtype === 'token_count') {
    const usageLimits = collectUsageLimitItems(primary.parsed?.payload);
    if (usageLimits.length) inspectorSections.push({ purpose: 'context', type: 'usage_limits', title: 'Usage limits', items: usageLimits });
    const tokenItems = event.cacheObservation ? [] : tokenUsageItems(primary.parsed?.payload);
    if (tokenItems.length && !usageLimits.length) inspectorSections.push({ purpose: 'context', type: 'token_usage', title: 'Token usage', items: tokenItems });
    maybePushKvSection(inspectorSections, 'Event fields', toKvEntries(primary.parsed?.payload, ['type', 'turn_id', 'thread_id', 'thread_name']), 'context');
    const consumedKeys = new Set(kvRepresentedKeys(primary.parsed?.payload));
    if (event.cacheObservation || usageLimits.length || tokenItems.length) {
      consumedKeys.add('info');
      consumedKeys.add('rate_limits');
    }
    maybePushResidualJsonSection(inspectorSections, 'Unmodeled protocol fields', primary.parsed?.payload, consumedKeys);
    return { timelineSections, inspectorSections };
  }
  if (event.subtype === 'user_shell_command') {
    maybePushCodeSection(timelineSections, 'Shell command wrapper', primary.messageText, 'shell', 'request');
    return { timelineSections, inspectorSections };
  }
  if (event.subtype === 'image_wrapper' || event.subtype === 'meta_block' || event.subtype === 'turn_aborted_marker') {
    inspectorSections.push(makeNoticeSection('Protocol wrapper', primary.messageText || event.preview, 'warning', 'context'));
    return { timelineSections, inspectorSections };
  }
  if (primary.messageText) {
    maybePushMarkdownSection(timelineSections, 'Protocol text', primary.messageText, 'content');
    hideSectionTitle(timelineSections[0]);
  }
  // Unpaired receipts own their physical evidence independently of any Main request.
  const metadata = raws.length === 1 && executedToolCallMetadataForRaw(primary);
  const inventory = metadata && executedToolCallInventorySections(raws)[0];
  if (inventory) inspectorSections.push(inventory);
  if (!timelineSections.length) {
    let payload = logicalFallbackPayload(raws, { omitModeledAudio: true });
    if (receiptPreview && primary.recordType === 'realtime_item' && codexMessageEvidence.standaloneFrameReceipt(payload)
        && payload.source_event_ids.length > codexMessageEvidence.RECEIPT_SOURCE_ID_LIMIT) {
      const ids = payload.source_event_ids;
      const shown = ids.slice(0, codexMessageEvidence.RECEIPT_SOURCE_ID_LIMIT);
      maybePushKvSection(inspectorSections, 'Receipt preview', [
        { key: 'Source IDs shown (full list in Raw)', value: `${shown.length} / ${ids.length}` },
      ], 'traceability');
      payload = { ...payload, source_event_ids: shown };
    }
    if (inventory) {
      const key = 'internal_chat_message_metadata_passthrough';
      const consumed = ['executed_tool_calls'];
      if (typeof metadata.tool_calls_complete === 'boolean') consumed.push('tool_calls_complete');
      const residual = withoutKeys(metadata, consumed);
      payload = withoutKeys(payload, [key]);
      if (Object.keys(residual).length) payload[key] = residual;
    }
    inspectorSections.push(makeRawJsonSection('Unmodeled protocol fields', payload, false, 'fallback'));
  }
  return { timelineSections, inspectorSections };
}

function extractProtocolSections(event, raws, locale = 'en') {
  const detail = extractProtocolDetailSections(event, raws, locale, { receiptPreview: false });
  return [...detail.timelineSections, ...detail.inspectorSections];
}

function extractLifecycleDetailSections(event, raws) {
  const timelineSections = [];
  const inspectorSections = [];
  const primary = raws[0];
  if (event.kind === 'review') {
    return extractReviewLifecycleDetailSections(event, raws);
  }
  let usageLimits = [];
  let tokenItems = [];
  if (event.kind === 'usage_limit_warning') {
    usageLimits = collectUsageLimitItems(primary.parsed?.payload);
    if (usageLimits.length) {
      timelineSections.push({ purpose: 'context', type: 'usage_limits', title: 'Usage limits', items: usageLimits });
    } else {
      timelineSections.push(hideSectionTitle(makeNoticeSection(event.label, event.preview || event.label, 'info', 'context')));
    }
    tokenItems = tokenUsageItems(primary.parsed?.payload);
    if (tokenItems.length && !usageLimits.length) timelineSections.push({ purpose: 'context', type: 'token_usage', title: 'Token usage', items: tokenItems });
  } else {
    timelineSections.push(hideSectionTitle(makeNoticeSection(event.label, event.preview || event.label, event.severity === 'error' ? 'error' : event.severity === 'warning' ? 'warning' : 'info', 'result')));
  }
  const eventFields = toKvEntries(primary.parsed?.payload, ['type', 'turn_id', 'thread_id', 'thread_name']);
  maybePushKvSection(inspectorSections, 'Event fields', eventFields, 'context');
  const consumedKeys = new Set(kvRepresentedKeys(primary.parsed?.payload));
  if (usageLimits.length || tokenItems.length) {
    consumedKeys.add('info');
    consumedKeys.add('rate_limits');
  }
  maybePushResidualJsonSection(inspectorSections, 'Unmodeled event fields', primary.parsed?.payload, consumedKeys);
  return { timelineSections, inspectorSections };
}

function extractLifecycleSections(event, raws) {
  const detail = extractLifecycleDetailSections(event, raws);
  return [...detail.timelineSections, ...detail.inspectorSections];
}

function rawConversationRole(raw) {
  const history = historyFacts(raw);
  if (history?.role) return history.role;
  if (raw.recordType === 'event_msg' && raw.payloadType === 'user_message') return 'user';
  if (raw.recordType === 'event_msg' && raw.payloadType === 'agent_message') return 'assistant';
  if (raw.recordType === 'response_item' && raw.payloadType === 'message' && ['user', 'assistant'].includes(raw.role)) {
    const subtype = classifyProtocolText(raw.messageText, raw.role);
    if (!subtype && !raw.messageText.startsWith('<proposed_plan>')) return raw.role;
  }
  return '';
}

function rawToolSections(raw, relatedEvent, session = {}, locale = 'en') {
  const sections = [];
  const omitPayloadKeys = [];
  const typed = codexMessageEvidence.semanticRaw(raw);
  if (typed !== raw && typed.typedItemType === 'CommandExecution') {
    const detail = extractCommandSections([typed], relatedEvent || {}, session);
    return { sections: [...detail.timelineSections, ...detail.inspectorSections], omitPayloadKeys };
  }
  sections.push(...recordedTruncationSections([raw]));
  sections.push(...executedToolCallInventorySections([raw]));
  const namespace = raw.parsed?.payload?.namespace;
  const generic = genericToolEvent(relatedEvent);
  const nativeToolName = !generic && (namespace == null || namespace === '' || namespace === 'functions')
    ? raw.toolName || relatedEvent?.toolName || relatedEvent?.subtype || '' : '';

  if (raw.recordType === 'response_item' && raw.payloadType === 'function_call' && nativeToolName === 'shell_command') {
    const args = commandArgsFromRaw(raw);
    const commandText = commandToText(args?.command);
    maybePushCodeSection(sections, 'Command', commandText, inferCommandLanguage(commandText, args, commandLanguageContext(session)));
    maybePushKvSection(sections, 'Run context', [
      { key: 'cwd', value: String(args?.workdir || '') },
      { key: 'timeoutMs', value: args?.timeout_ms == null ? '' : String(args.timeout_ms) },
    ]);
    if (args) sections.push({ type: 'json', title: 'Command arguments', value: args });
    omitPayloadKeys.push('arguments');
  } else if (raw.recordType === 'response_item' && raw.payloadType === 'function_call_output' && relatedEvent?.kind === 'command') {
    const formatted = parseFormattedCommandOutput(raw.output);
  if (formatted) {
      maybePushKvSection(sections, 'Output status', [
        { key: 'exitCode', value: String(formatted.exitCode) },
        { key: 'wallTime', value: formatted.wallTime },
      ]);
      maybePushTerminalSection(sections, 'Output', formatted.output, 'output');
    } else {
      maybePushStructuredSection(sections, 'Command output', structuredOutputValue(raw.output));
    }
    omitPayloadKeys.push('output');
  } else if (raw.recordType === 'event_msg' && raw.payloadType === 'exec_command_end') {
    maybePushCodeSection(sections, 'Command', raw.commandText, inferCommandLanguage(raw.commandText, {}, commandLanguageContext(session)));
    maybePushKvSection(sections, 'Run context', [
      { key: 'cwd', value: String(raw.parsed?.payload?.cwd || '') },
      { key: 'status', value: String(raw.status || '') },
      { key: 'exitCode', value: raw.exitCode == null ? '' : String(raw.exitCode) },
      { key: 'durationMs', value: raw.durationMs == null ? '' : String(raw.durationMs) },
    ]);
    const stdout = raw.stdout;
    maybePushTerminalSection(sections, 'stdout', stdout, 'stdout');
    maybePushTerminalSection(sections, 'stderr', raw.stderr, 'stderr');
    if (!stdout && !raw.stderr) {
      maybePushTerminalSection(sections, raw.aggregatedOutput ? 'Combined output' : 'Output', firstNonEmpty(raw.aggregatedOutput, raw.parsed?.payload?.formatted_output), 'output');
    }
    if (stdout) maybePushParsedOutputSection(sections, 'stdout (structured)', stdout);
    if (raw.stderr) maybePushParsedOutputSection(sections, 'stderr (structured)', raw.stderr);
    omitPayloadKeys.push('command', 'cwd', 'stdout', 'stderr', 'aggregated_output', 'formatted_output', 'exit_code', 'duration', 'status');
  } else if (raw.recordType === 'response_item' && raw.payloadType === 'custom_tool_call' && nativeToolName === 'apply_patch') {
    if (String(raw.output || '').trim() && !maybePushPatchSection(sections, 'Patch', raw.output)) sections.push({ type: 'diff', title: 'Patch', text: String(raw.output).trim() });
    omitPayloadKeys.push('input');
  } else if (raw.recordType === 'event_msg' && raw.payloadType === 'patch_apply_end') {
    const patchSection = parseUnifiedDiffPatchSection(raw.parsed?.payload?.changes, session.repoRoot);
    if (patchSection) sections.push(patchSection);
    maybePushKvSection(sections, 'Files', diffStatsEntries(raw.parsed?.payload?.changes, session.repoRoot));
    const patchStdout = raw.parsed?.payload?.stdout;
    const patchStderr = raw.parsed?.payload?.stderr;
    const noticeText = [patchStdout, patchStderr].filter((text) => String(text || '').trim()).join('\n')
      || (raw.status ? `Patch ${raw.status}.` : '');
    const patchFailed = raw.parsed?.payload?.success === false
      || patchOutputHasFailure(patchStderr)
      || patchOutputHasFailure(patchStdout);
    if (noticeText) sections.push(makeNoticeSection('Result', noticeText, patchFailed ? 'error' : 'info'));
    maybePushKvSection(sections, 'Apply result', [
      { key: 'status', value: String(raw.status || '') },
      { key: 'durationMs', value: raw.durationMs == null ? '' : String(raw.durationMs) },
    ]);
    omitPayloadKeys.push('stdout', 'stderr', 'changes', 'duration', 'status', 'success');
  } else if (raw.recordType === 'response_item' && raw.payloadType === 'custom_tool_call_output' && relatedEvent?.kind === 'patch') {
    const envelope = toolOutputEnvelope(raw);
    const output = firstNonEmpty(envelope?.output, raw.output);
    const patchSuccess = inferPatchSuccess(null, envelope, raw.output);
    if (output) sections.push(makeNoticeSection('Result', stringifyValue(output), patchSuccess === true ? 'info' : patchSuccess === false ? 'error' : 'warning'));
    maybePushKvSection(sections, 'Apply result', [
      { key: 'exitCode', value: envelope?.metadata?.exit_code == null ? '' : String(envelope.metadata.exit_code) },
      { key: 'durationMs', value: envelope?.metadata?.duration_seconds == null ? '' : String(Math.round(Number(envelope.metadata.duration_seconds) * 1000)) },
    ]);
    omitPayloadKeys.push('output');
  } else if (raw.recordType === 'response_item' && raw.payloadType === 'custom_tool_call' && nativeToolName === 'js_repl') {
    maybePushCodeSection(sections, 'JavaScript', raw.output, 'javascript');
    omitPayloadKeys.push('input');
  } else if (raw.recordType === 'response_item' && raw.payloadType === 'custom_tool_call_output' && relatedEvent?.kind === 'js_repl') {
    const envelope = toolOutputEnvelope(raw);
    const outputValue = envelope && Object.hasOwn(envelope, 'output') ? envelope.output : raw.output;
    if (coerceJsonValue(outputValue)) {
      sections.push({ type: 'json', title: 'Output', value: coerceJsonValue(outputValue) });
    } else {
      maybePushTerminalSection(sections, 'Output', stringifyValue(outputValue), relatedEvent.status === 'failed' ? 'stderr' : 'stdout');
    }
    omitPayloadKeys.push('output');
  }

  return { sections, omitPayloadKeys };
}

const codexDetailBuilder = createCodexDetailBuilder({
  envelope: {
    CANONICAL_SCHEMA_VERSION,
    CODEX_SOURCE_KIND,
    sanitizeLogicalDetailSections,
    sanitizeLogicalEnvelopeValue,
  },
  cacheObservationPresentation,
  messages: codexMessageEvidence,
  backgroundTerminalLabel,
  compactBackgroundTerminalSections,
  backgroundTerminalFactsForEvent,
  terminalOutcomeSummary,
  parseTerminalReceipt,
  sourceTrace: {
    classifyProtocolText,
    codexSourceLocator,
    commandLanguageContext,
    logicalMeta,
    rawConversationRole,
    rawEventsForLogicalEvent,
    rawMatchesEvent,
    rawMeta,
    rawRef,
    rawToolSections,
  },
  localization: {
    i18n,
    localizeDetailSections,
    localizedLogicalLabel,
    rawRecordLabel,
  },
  sectionBuilders: {
    filterDetailSections,
    logicalFallbackPayload,
    makeNoticeSection,
    makeRawJsonSection,
    maybePushCodeSection,
    maybePushKvSection,
    maybePushMarkdownSection,
    maybePushStructuredSection,
    maybePushTerminalSection,
    structuredOutputValue,
    toKvEntries,
    withoutKeys,
    withoutSectionTypes,
  },
  sectionExtractors: {
    codeModeToolProjectionSection,
    extractCommandSections,
    extractConversationSections,
    extractJsReplSections,
    extractLifecycleDetailSections,
    extractLifecycleSections,
    extractMcpSections,
    extractPatchSections,
    extractPlanSections,
    extractGoalSections,
    extractProtocolDetailSections,
    extractProtocolSections,
    extractReasoningSections,
    extractToolOperationSections,
    extractToolSections,
    extractUpdatePlanSections,
    extractWebSearchSections,
    inferCommandLanguage,
  },
  codeMode: {
    codeModeAssociableOutputFragments,
    codeModeAttemptInventorySection,
    codeModeDisplayOutputText,
    codeModeExecSource,
    codeModeOutputText,
    projectDeclaredCodeModeCalls,
  },
  codeModeTools,
  codeModePresentationContract,
  agentCoordination,
});
const { buildEventDetail: buildParsedEventDetail } = codexDetailBuilder;

function buildEventDetail(session, eventId, layer = 'main', options = {}) {
  const requiresHydration = (session?.rawEvents || []).some((raw) => (
    raw?.sourceKind === CODEX_SOURCE_KIND && !Object.hasOwn(raw, 'parsed')
  ));
  if (requiresHydration) {
    const error = new Error('Compact Codex detail requires source hydration');
    error.code = 'DETAIL_SOURCE_HYDRATION_REQUIRED';
    throw error;
  }
  return buildParsedEventDetail(session, eventId, layer, options);
}

function reviewFindingMarkdown(finding, index) {
  if (!finding || typeof finding !== 'object') return '';
  const title = displayValue(firstNonEmpty(finding.title, finding.summary, `Finding ${index + 1}`), 400).trim();
  const body = displayValue(firstNonEmpty(finding.body, finding.description, finding.message), 4000).trim();
  const priority = finding.priority == null ? displayValue(finding.severity, 100).trim() : `P${displayValue(finding.priority, 100)}`;
  const confidence = finding.confidence_score == null ? displayValue(finding.confidence, 100).trim() : `confidence ${displayValue(finding.confidence_score, 100)}`;
  const location = finding.location || finding.code_location || {};
  const locationText = typeof location === 'object' && location
    ? uniqueNonEmpty([
      displayValue(firstNonEmpty(location.absolute_file_path, location.file_path, location.path), 1000),
      location.line_range?.start ? `lines ${location.line_range.start}-${location.line_range.end || location.line_range.start}` : '',
    ]).join(':')
    : displayValue(location, 400).trim();
  const meta = uniqueNonEmpty([priority, confidence, locationText]).join(' | ');
  return [
    `### ${title}`,
    meta,
    body,
  ].filter(Boolean).join('\n\n');
}

function reviewTargetLabel(target) {
  if (!target || typeof target !== 'object') return '';
  switch (target.type) {
    case 'uncommittedChanges':
    case 'uncommitted_changes':
      return 'Uncommitted changes';
    case 'baseBranch':
    case 'base_branch':
      return target.branch ? `Base branch: ${displayValue(target.branch, 400)}` : 'Base branch';
    case 'commit':
      return uniqueNonEmpty([
        target.sha ? `Commit ${displayValue(target.sha, 200)}` : 'Commit',
        displayValue(target.title, 400),
      ]).join(' - ');
    case 'custom':
      return target.instructions ? `Custom: ${displayValue(target.instructions, 1000)}` : 'Custom';
    default:
      return flattenText(target, 1000);
  }
}

function extractReviewLifecycleDetailSections(event, raws) {
  const timelineSections = [];
  const inspectorSections = [];
  const primary = raws[0];
  const lifecycle = reviewLifecycleFromRaw(primary, { ownerId: primary.sessionId });
  const payload = lifecycle?.payload || primary.parsed?.payload || {};
  const output = payload.review_output || {};

  if (event.subtype === 'entered_review_mode') {
    maybePushKvSection(timelineSections, 'Review request', [
      { key: 'Status', value: 'Started' },
      { key: 'Target', value: reviewTargetLabel(payload.target) },
      { key: 'Hint', value: displayValue(payload.user_facing_hint, 400) },
    ], 'request');
  } else {
    const findings = Array.isArray(output.findings) ? output.findings : [];
    maybePushKvSection(timelineSections, 'Review result', [
      { key: 'Status', value: 'Completed' },
      { key: 'Correctness', value: displayValue(output.overall_correctness, 400) },
      { key: 'Confidence', value: output.overall_confidence_score == null ? displayValue(output.confidence, 400) : displayValue(output.overall_confidence_score, 400) },
      { key: 'Findings', value: String(findings.length) },
    ], 'result');
    maybePushMarkdownSection(timelineSections, 'Overall explanation', displayValue(firstNonEmpty(output.overall_explanation, output.explanation), 4000), 'result');
    if (findings.length) {
      maybePushMarkdownSection(timelineSections, 'Findings', findings.map(reviewFindingMarkdown).filter(Boolean).join('\n\n'), 'result');
    } else {
      timelineSections.push(makeNoticeSection('Findings', 'No findings were reported.', 'info', 'result'));
    }
    if (Object.keys(output).length) inspectorSections.push({ purpose: 'result', type: 'json', title: 'Review output', value: output });
  }

  maybePushKvSection(inspectorSections, 'Event fields', toKvEntries(payload, ['type', 'turn_id', 'thread_id']), 'context');
  const consumedKeys = new Set(kvRepresentedKeys(payload));
  consumedKeys.add(event.subtype === 'entered_review_mode' ? 'target' : 'review_output');
  maybePushResidualJsonSection(inspectorSections, 'Unmodeled event fields', payload, consumedKeys);
  return { timelineSections, inspectorSections };
}

function planUpdateText(raw) {
  const payload = raw.parsed?.payload || {};
  if (payload.explanation) return displayValue(payload.explanation, 8000);
  if (payload.delta) return flattenText(payload.delta, 8000);
  if (Array.isArray(payload.plan)) {
    return payload.plan.map((item) => {
      if (!item || typeof item !== 'object') return displayValue(item, 1000);
      return `${displayValue(item.status || 'pending', 100)}: ${displayValue(firstNonEmpty(item.step, item.text), 1000)}`.trim();
    }).filter(Boolean).join('\n');
  }
  return flattenText(payload, 8000);
}

const codexLogicalBuilder = createCodexLogicalBuilder({
  messages: codexMessageEvidence,
  agentCoordination,
  codeMode: {
    deriveCodeModeFacts,
    projectCodeModeOperations,
    summarizeCodeModeToolAttempts,
  },
  reviewLifecycle: { reviewLifecycleFromRaw },
  envelope: {
    CANONICAL_SCHEMA_VERSION,
    CODEX_SOURCE_KIND,
    sanitizeLogicalEnvelopeValue,
    rawRef,
    subAgentActivityEventId,
  },
  goal: {
    goalResponseFromValue,
    goalSnapshotFromGoal,
    goalSnapshotFromRaw,
    goalSnapshotSignature,
    goalSnapshotTransition,
    normalizeGoalStatus,
  },
  protocol: {
    classifyProtocolText,
    humanizeProtocolSubtype,
    parseRolloutArtifactIdentity: rolloutHistory.parseRolloutArtifactIdentity,
    protocolLabelFor,
    protocolPreviewFor,
  },
  tool: {
    ...toolLifecycleContract,
    commandArgsFromRaw,
    nativeExecCommandArguments,
    commandToText,
    inferPatchSuccess,
    isFiniteNumberValue,
    numericExitCode,
    parseFormattedCommandOutput,
    parseOutputEnvelope,
    patchFilesFromPatchInput,
    touchFilesFromOutputText,
  },
  text: {
    codexFullSearchText,
    codexSearchValue,
    codexAsyncMessageText,
    codexAsyncSearchText,
    displayValue,
    firstNonEmpty,
    planUpdateText,
    relatedReasoning,
    truncate,
    uniqueNonEmpty,
  },
  usage: {
    tokenUsageItems,
    collectUsageLimitItems,
    rateLimitReachedType,
  },
});

function countBy(items, fn) {
  const map = new Map();
  for (const item of items) {
    const key = fn(item);
    map.set(key, (map.get(key) || 0) + 1);
  }
  return [...map.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count }));
}

function eventKindOptionsFromCounts(counts, locale = i18n.DEFAULT_LOCALE, labelFn = eventKindLabel, matchFields = new Map()) {
  return [...counts.entries()]
    .map(([value, count]) => ({
      value,
      label: labelFn(value, locale),
      count,
      ...(matchFields.has(value) ? { matchField: matchFields.get(value) } : {}),
    }))
    .sort((left, right) => i18n.compareEventKindOptions(left, right, locale));
}

function eventKindCatalog(sessions, options = {}) {
  const locale = i18n.resolveLocale(options.locale);
  const counts = {
    main: new Map(),
    protocol: new Map(),
    raw: new Map(),
  };
  const matchFields = {
    main: new Map(),
    protocol: new Map(),
    raw: new Map(),
  };
  const add = (layer, value, matchField = '') => {
    const key = String(value || '').trim();
    if (!key) return;
    counts[layer].set(key, (counts[layer].get(key) || 0) + 1);
    if (matchField) matchFields[layer].set(key, matchField);
  };
  for (const session of sessions || []) {
    for (const event of session.logicalEvents || []) {
      if (event.layer === 'protocol') add('protocol', event.subtype || event.kind);
      else {
        add('main', event.kind);
        if (event.kind === 'code_mode_operation'
            && isCodeModeScriptOperation(event, session.presentationIndexes)) {
          add('main', CODE_MODE_SCRIPT_OPERATION_KIND, 'presentation_fallback');
        }
      }
    }
    for (const raw of session.rawEvents || []) {
      add('raw', raw.payloadType || raw.recordType);
    }
  }
  return {
    main: eventKindOptionsFromCounts(counts.main, locale, eventKindLabel, matchFields.main),
    protocol: eventKindOptionsFromCounts(counts.protocol, locale, eventKindLabel, matchFields.protocol),
    raw: eventKindOptionsFromCounts(counts.raw, locale, rawRecordValueLabel, matchFields.raw),
  };
}

function addCounts(session, logicalEvent) {
  if (logicalEvent.turnId) session._turnIds.add(logicalEvent.turnId);
  if (logicalEvent.layer === 'protocol') {
    session.counts.protocol += 1;
    return;
  }
  if (logicalEvent.kind === 'user_message' || logicalEvent.kind === 'assistant_message') {
    session.counts.messages += 1;
  }
  if (logicalEvent.kind === 'user_message') session.counts.userMessages += 1;
  if (logicalEvent.kind === 'assistant_message') session.counts.assistantMessages += 1;
  if (logicalEvent.kind === 'reasoning') session.counts.reasoning += 1;
  if (['command', 'read', 'patch', 'mcp_call', 'web_search', 'agent_coordination', 'other_tool_call', 'code_mode_operation', 'js_repl', 'hook'].includes(logicalEvent.kind)
      || (logicalEvent.kind === 'goal' && logicalEvent.toolName)) {
    session.counts.toolCalls += 1;
  }
  if (logicalEvent.kind === 'command' && logicalEvent.status === 'failed') session.counts.failedCommands += 1;
  if (logicalEvent.status === 'failed' || logicalEvent.severity !== 'normal') session.counts.issueEvents += 1;
  if (logicalEvent.kind === 'patch') session.counts.patches += 1;
  if (logicalEvent.kind === 'compaction') session.counts.compactions += 1;
  if (logicalEvent.kind === 'abort') session.counts.aborts += 1;
  if (logicalEvent.kind === 'error') session.counts.errors += 1;
  if (planFacet.isPlanArtifactEvent(logicalEvent)) session.counts.planArtifacts += 1;
  if (planFacet.isPlanEvent(logicalEvent)) session.counts.planEvents += 1;
}

function updateAnalysisDraft(session, event) {
  if (event.layer === 'protocol') return;
  const draft = session._analysisDraft;
  if (event.toolName) {
    draft.toolUsage.set(event.toolName, (draft.toolUsage.get(event.toolName) || 0) + 1);
  }
  if (event.kind === 'command') {
    const commandInfo = {
      id: event.id,
      timestamp: event.timestamp,
      command: event.preview,
      status: event.status,
      exitCode: event.outputStats.exitCode,
      durationMs: event.outputStats.durationMs || 0,
      source: event.source,
    };
    draft.commands.push(commandInfo);
    if (event.status === 'failed') draft.failedCommands.push(commandInfo);
  }
  if (event.kind === 'patch') {
    for (const file of event.touchedFiles) {
      draft.patchedFiles.set(file, (draft.patchedFiles.get(file) || 0) + 1);
    }
  }
  if (event.kind === 'usage_limit_warning') {
    const primaryRaw = event.rawRefs?.[0]?.rawId ? session.rawEvents.find((raw) => raw.rawId === event.rawRefs[0].rawId) : null;
    const observed = Number(primaryRaw?.maxObservedTokens || 0);
    if (observed > draft.tokenStats.maxObserved) draft.tokenStats.maxObserved = observed;
  }
}

function hasMalformedTitleText(text) {
  const source = String(text || '');
  if (!source) return true;
  if (source.includes('\uFFFD')) return true;
  const controlMatches = source.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g) || [];
  return controlMatches.length > Math.max(2, Math.floor(source.length * 0.05));
}

function cleanTitleLine(line) {
  return String(line || '')
    .trim()
    .replace(/^>\s*/, '')
    .replace(/^#{1,6}\s*/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+[.)]\s+/, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/<\/?[^>]+>/g, ' ')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isLowInformationTitleLine(line) {
  const text = String(line || '').trim();
  if (!text) return true;
  if (/^[-=*_`|:.\s]+$/.test(text)) return true;
  return /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?$/.test(text);
}

function normalizeTitleCandidate(text) {
  const source = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!source || hasMalformedTitleText(source)) return '';
  if (classifyProtocolText(source, 'user')) return '';

  const body = stripProposedPlanWrapper(source);
  for (const line of body.split('\n')) {
    const cleaned = cleanTitleLine(line);
    if (isLowInformationTitleLine(cleaned)) continue;
    return truncate(cleaned, SESSION_TITLE_LIMIT);
  }
  return '';
}

function titleFromUserEvents(events, preferLast = false) {
  const ordered = preferLast ? [...events].reverse() : events;
  for (const event of ordered) {
    const title = normalizeTitleCandidate(event.searchText || event.preview);
    if (title) return title;
  }
  return '';
}

function inferSessionTitle(session) {
  const userEvents = session.logicalEvents.filter((event) => event.layer === 'main' && event.kind === 'user_message');
  const kind = derivedSessionKind(session);
  if (kind) {
    const taskPreview = titleFromUserEvents(userEvents, true) || path.basename(session.sourceFile, '.jsonl');
    const baseLabel = kind === 'review' ? 'Review' : 'Subagent';
    const nickname = session.agentNickname && session.agentNickname.toLowerCase() !== baseLabel.toLowerCase() ? ` ${session.agentNickname}` : '';
    const label = nickname ? `${baseLabel}${nickname}` : `${baseLabel} session`;
    return truncate(`${label}: ${taskPreview}`, SUBAGENT_SESSION_TITLE_LIMIT);
  }
  const preferLast = Boolean(session.forkedFromSessionId && session.forkStorageMode !== 'materialized');
  return titleFromUserEvents(userEvents, preferLast) || path.basename(session.sourceFile, '.jsonl');
}

function transcriptMetadataTitle(session) {
  let title = '';
  for (const raw of session.rawEvents || []) {
    if (rawForkSegment(session, raw.rawId) === 'inherited_context') continue;
    if (raw.recordType !== 'event_msg' || !raw.threadName) continue;
    if (raw.payloadType === 'session_configured' && !title) title = raw.threadName;
    if (raw.payloadType === 'thread_name_updated' && !session.parentSessionId) title = raw.threadName;
  }
  return title;
}

function resetOwnedRawFacts(session) {
  session.startedAt = '';
  session.updatedAt = '';
  const reviewMarkers = [];
  for (const raw of session.rawEvents || []) {
    if (rawForkSegment(session, raw.rawId) === 'inherited_context') continue;
    updateTimeRangeFromNormalizedTimestamp(session, raw.timestamp);
    appendReviewLifecycleMarker(reviewMarkers, raw, { ownerId: session.id });
  }
  session._reviewMarkers = reviewMarkers;
}

function applySessionIndexMetadata(session, sessionIndexEntry) {
  session.title = typeof sessionIndexEntry?.title === 'string' && sessionIndexEntry.title
    ? sessionIndexEntry.title
    : session.transcriptTitle;
  session.updatedAt = session.transcriptUpdatedAt;
  if (sessionIndexEntry?.updatedAt && (!session.updatedAt || sessionIndexEntry.updatedAt > session.updatedAt)) {
    session.updatedAt = sessionIndexEntry.updatedAt;
  }
}

function finalizeSession(session, sessionIndexEntry) {
  session.counts = emptySessionCounts();
  session._turnIds = new Set();
  session._analysisDraft = emptyAnalysisDraft();
  resetOwnedRawFacts(session);
  for (const event of session.logicalEvents || []) {
    addCounts(session, event);
    updateAnalysisDraft(session, event);
  }
  session.counts.turns = session._turnIds.size;
  session.transcriptTitle = transcriptMetadataTitle(session) || inferSessionTitle(session);
  session.transcriptUpdatedAt = session.updatedAt;
  applySessionIndexMetadata(session, sessionIndexEntry);

  const draft = session._analysisDraft;
  session.analysis = {
    sessionId: session.id,
    title: session.title,
    counts: session.counts,
    toolUsage: [...draft.toolUsage.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })),
    failedCommands: draft.failedCommands.slice(0, 100),
    slowCommands: [...draft.commands].sort((a, b) => b.durationMs - a.durationMs).slice(0, 25),
    patchedFiles: [...draft.patchedFiles.entries()].sort((a, b) => b[1] - a[1]).map(([file, count]) => ({ file, count })),
    tokenStats: draft.tokenStats,
    timelineStats: countBy(session.logicalEvents.filter((event) => event.layer !== 'protocol'), (event) => event.kind),
    protocolStats: countBy(session.logicalEvents.filter((event) => event.layer === 'protocol'), (event) => event.subtype),
  };
  session.presentationIndexes = {
    ...createEmptyMaterializedPresentationIndexes(),
    ...buildCodeModePresentationIndexes(session),
    backgroundTerminalRequests: buildBackgroundTerminalRequests(session),
    ...buildTerminalContinuations(session),
  };
  session.eventKinds = eventKindCatalog([session]);

  delete session._turnIds;
  delete session._analysisDraft;
  return session;
}

function extractResidentRawFacts(raw, record) {
  const configuration = extractConfigurationFact(record);
  if (configuration) raw.configurationFact = configuration;
  const lineage = extractTurnLineageFact(record);
  if (lineage) raw.turnLineageFact = lineage;
  const terminalEvidence = terminalSourceEvidence(record);
  if (terminalEvidence) raw.terminalSourceEvidence = terminalEvidence;
  const payload = record?.payload;
  if (!payload || typeof payload !== 'object') return;
  if (record.type === 'session_meta' && typeof payload.id === 'string' && payload.id) {
    raw.sessionMetaId = payload.id;
  }
  if (record.type === 'event_msg' && typeof payload.thread_name === 'string' && payload.thread_name) {
    raw.threadName = payload.thread_name;
  }
  const reviewLifecycle = reviewLifecycleFromRaw(raw);
  if (reviewLifecycle) {
    raw.reviewLifecyclePhase = reviewLifecycle.phase;
    if (typeof payload.thread_id === 'string' && payload.thread_id) raw.reviewThreadId = payload.thread_id;
  }
  if (record.type === 'event_msg' && payload.type === 'token_count') {
    const observed = maxObservedTokenValue(payload);
    if (observed > 0) raw.maxObservedTokens = observed;
  }
}

function compactString(value) {
  return typeof value === 'string' ? value : '';
}

function compactInteger(value, fallback = null) {
  return Number.isSafeInteger(value) ? value : fallback;
}

function compactEmbeddedImageDescriptor(image) {
  const descriptor = {
    previewId: compactString(image.previewId),
    source: {
      file: compactString(image.source?.file),
      line: compactInteger(image.source?.line),
      jsonPath: (Array.isArray(image.source?.jsonPath) ? image.source.jsonPath : [])
        .filter((part) => typeof part === 'string' || Number.isSafeInteger(part)),
    },
    mimeType: compactString(image.mimeType),
    estimatedBytes: compactInteger(image.estimatedBytes, 0),
    dedupeKey: compactString(image.dedupeKey),
  };
  if (typeof image.encoding === 'string' && image.encoding) descriptor.encoding = image.encoding;
  if (typeof image.detail === 'string' && image.detail) descriptor.detail = image.detail;
  return descriptor;
}

function compactCodexRawEvent(raw) {
  const compact = {
    rawId: compactString(raw.rawId),
    sessionId: compactString(raw.sessionId),
    sourceKind: CODEX_SOURCE_KIND,
    line: compactInteger(raw.line),
    source: { file: compactString(raw.source?.file), line: compactInteger(raw.source?.line) },
    sourceLocator: raw.sourceLocator ? {
      type: raw.sourceLocator.type === 'jsonl_line' ? 'jsonl_line' : '',
      file: compactString(raw.sourceLocator.file),
      line: compactInteger(raw.sourceLocator.line),
    } : null,
    sourceLineDigest: compactString(raw.sourceLineDigest),
    timestamp: compactString(raw.timestamp),
    turnId: compactString(raw.turnId),
    recordType: compactString(raw.recordType),
    payloadType: compactString(raw.payloadType),
    canonicalType: compactString(raw.canonicalType),
    role: compactString(raw.role),
    typeKey: compactString(raw.typeKey),
    callId: compactString(raw.callId),
    toolName: compactString(raw.toolName),
    status: compactString(raw.status),
    messageText: compactString(raw.messageText),
    searchText: compactString(raw.searchText),
    preview: compactString(raw.preview),
    commandText: compactString(raw.commandText),
    stdout: compactString(raw.stdout),
    stderr: compactString(raw.stderr),
    aggregatedOutput: compactString(raw.aggregatedOutput),
    exitCode: typeof raw.exitCode === 'number' || typeof raw.exitCode === 'string' ? raw.exitCode : null,
    durationMs: Number.isFinite(raw.durationMs) ? raw.durationMs : 0,
    touchedFiles: (Array.isArray(raw.touchedFiles) ? raw.touchedFiles : []).filter((file) => typeof file === 'string'),
    embeddedImages: (Array.isArray(raw.embeddedImages) ? raw.embeddedImages : []).map(compactEmbeddedImageDescriptor),
    output: compactString(raw.output),
    rawIndex: compactInteger(raw.rawIndex),
    sourceClientVersion: compactString(raw.sourceClientVersion),
  };
  if (raw.deliveredAssistantMessage) {
    compact.deliveredAssistantMessage = codexMessageEvidence.compactDeliveredAssistantMessage(raw.deliveredAssistantMessage);
  }
  if (typeof raw.sessionMetaId === 'string' && raw.sessionMetaId) compact.sessionMetaId = raw.sessionMetaId;
  const asyncMessage = asyncMessageMetadata(raw.asyncMessage);
  if (asyncMessage) compact.asyncMessage = asyncMessage;
  if (raw.historyFacts) compact.historyFacts = structuredClone(raw.historyFacts);
  if (raw.turnLineageFact) compact.turnLineageFact = structuredClone(raw.turnLineageFact);
  if (raw.configurationFact) compact.configurationFact = structuredClone(raw.configurationFact);
  if (raw.historyTarget) compact.historyTarget = { ...raw.historyTarget };
  if (raw.subagentInherited === true) compact.subagentInherited = true;
  if (typeof raw.terminalSourceEvidence === 'string') compact.terminalSourceEvidence = raw.terminalSourceEvidence;
  if (typeof raw.threadName === 'string' && raw.threadName) compact.threadName = raw.threadName;
  if (typeof raw.reviewLifecyclePhase === 'string' && raw.reviewLifecyclePhase) compact.reviewLifecyclePhase = raw.reviewLifecyclePhase;
  if (typeof raw.reviewThreadId === 'string' && raw.reviewThreadId) compact.reviewThreadId = raw.reviewThreadId;
  if (Number.isFinite(raw.maxObservedTokens) && raw.maxObservedTokens > 0) compact.maxObservedTokens = raw.maxObservedTokens;
  return compact;
}

const COMPACT_RAW_KEYS = new Set([
  'turnLineageFact', 'configurationFact',
  'subagentInherited',
  'historyFacts', 'historyTarget',
  'asyncMessage',
  'terminalSourceEvidence',
  'aggregatedOutput', 'callId', 'canonicalType', 'commandText', 'durationMs', 'embeddedImages',
  'exitCode', 'line', 'maxObservedTokens', 'messageText', 'output', 'payloadType', 'preview',
  'rawId', 'rawIndex', 'recordType', 'reviewLifecyclePhase', 'reviewThreadId', 'role',
  'searchText', 'sessionId', 'sessionMetaId', 'source', 'sourceClientVersion', 'sourceKind',
  'sourceLineDigest', 'sourceLocator', 'status', 'stderr', 'stdout', 'threadName', 'timestamp',
  'toolName', 'touchedFiles', 'turnId', 'typeKey', 'deliveredAssistantMessage',
]);
const COMPACT_RAW_STRING_FIELDS = [
  'aggregatedOutput', 'callId', 'canonicalType', 'commandText', 'messageText', 'output',
  'payloadType', 'preview', 'rawId', 'recordType', 'role', 'searchText', 'sessionId',
  'sourceClientVersion', 'sourceKind', 'sourceLineDigest', 'status', 'stderr', 'stdout',
  'timestamp', 'toolName', 'turnId', 'typeKey',
];
const COMPACT_SESSION_STRING_FIELDS = [
  'agentNickname', 'forkContinuationState', 'forkPointUuid', 'forkStorageMode', 'forkedAt',
  'forkedFromSessionId', 'id', 'parentSessionId', 'primarySessionMetaKind', 'projectAssociation',
  'residentRepresentation', 'shell', 'sourceAbsFile', 'sourceClientVersion', 'sourceFile',
  'sourceFingerprint', 'sourceKind', 'sourceSessionId', 'sourceUpdatedAt', 'startedAt',
  'supersededAt', 'supersededBySessionId', 'supersededReason', 'title', 'transcriptTitle',
  'transcriptUpdatedAt', 'updatedAt',
];
const COMPACT_LOGICAL_KEYS = new Set([
  'historyFacts',
  'asyncMessage',
  'cacheObservation', 'channels', 'codeModeOperation', 'hasLongOutput', 'hasReadableReasoning', 'id', 'kind', 'label', 'layer',
  'outputStats', 'preview', 'rawRefs', 'role', 'schemaVersion', 'searchText', 'severity',
  'source', 'sourceKind', 'sourceLocator', 'status', 'subtype', 'tags', 'timestamp',
  'tokenUsage', 'toolName', 'touchedFiles', 'turnId', 'usageLimits', 'deliveredAssistantMessage',
]);
const COMPACT_LOGICAL_STRING_FIELDS = [
  'id', 'kind', 'label', 'layer', 'preview', 'role', 'searchText', 'severity', 'sourceKind',
  'status', 'subtype', 'timestamp', 'toolName', 'turnId',
];
const COMPACT_RAW_REF_KEYS = new Set([
  'file', 'line', 'rawId', 'sourceLocator', 'sourceRecordType', 'sourceEventType',
]);
const COMPACT_IMAGE_DESCRIPTOR_KEYS = new Set([
  'dedupeKey', 'detail', 'encoding', 'estimatedBytes', 'mimeType', 'previewId', 'source',
]);
const COMPACT_IMAGE_SOURCE_KEYS = new Set(['file', 'jsonPath', 'line']);

function isCompactSourceLocator(locator) {
  return locator === null || (
    locator
    && typeof locator === 'object'
    && !Array.isArray(locator)
    && Object.keys(locator).length === 3
    && locator.type === 'jsonl_line'
    && typeof locator.file === 'string'
    && Number.isSafeInteger(locator.line)
    && locator.line > 0
  );
}

function isCompactEmbeddedImageDescriptor(image) {
  if (!image || typeof image !== 'object' || Array.isArray(image)) return false;
  if (!Object.keys(image).every((key) => COMPACT_IMAGE_DESCRIPTOR_KEYS.has(key))) return false;
  if (!['dedupeKey', 'mimeType', 'previewId'].every((key) => typeof image[key] === 'string')) return false;
  if (image.detail !== undefined && typeof image.detail !== 'string') return false;
  if (image.encoding !== undefined && typeof image.encoding !== 'string') return false;
  if (!Number.isSafeInteger(image.estimatedBytes)) return false;
  const source = image.source;
  return source
    && typeof source === 'object'
    && !Array.isArray(source)
    && Object.keys(source).every((key) => COMPACT_IMAGE_SOURCE_KEYS.has(key))
    && typeof source.file === 'string'
    && Number.isSafeInteger(source.line)
    && Array.isArray(source.jsonPath)
    && source.jsonPath.every((part) => typeof part === 'string' || Number.isSafeInteger(part));
}

function isReusableCompactRaw(raw) {
  return raw
    && typeof raw === 'object'
    && !Array.isArray(raw)
    && Object.keys(raw).every((key) => COMPACT_RAW_KEYS.has(key))
    && COMPACT_RAW_STRING_FIELDS.every((key) => typeof raw[key] === 'string')
    && raw.sourceKind === CODEX_SOURCE_KIND
    && (raw.asyncMessage === undefined || isReusableAsyncMessage(raw.asyncMessage))
    && (raw.deliveredAssistantMessage === undefined
      || codexMessageEvidence.isReusableDeliveredAssistantMessage(raw.deliveredAssistantMessage))
    && (raw.historyFacts === undefined || validHistoryFacts(raw.historyFacts))
    && (raw.turnLineageFact === undefined || validTurnLineageFact(raw.turnLineageFact))
    && (raw.configurationFact === undefined || validConfigurationFact(raw.configurationFact))
    && (raw.historyTarget === undefined || validHistoryTarget(raw.historyTarget))
    && (raw.subagentInherited === undefined || raw.subagentInherited === true)
    && Number.isSafeInteger(raw.line)
    && Number.isSafeInteger(raw.rawIndex)
    && (raw.exitCode === null || typeof raw.exitCode === 'string' || typeof raw.exitCode === 'number')
    && Number.isFinite(raw.durationMs)
    && raw.source
    && typeof raw.source === 'object'
    && !Array.isArray(raw.source)
    && Object.keys(raw.source).length === 2
    && typeof raw.source.file === 'string'
    && Number.isSafeInteger(raw.source.line)
    && isCompactSourceLocator(raw.sourceLocator)
    && Array.isArray(raw.touchedFiles)
    && raw.touchedFiles.every((file) => typeof file === 'string')
    && Array.isArray(raw.embeddedImages)
    && raw.embeddedImages.every(isCompactEmbeddedImageDescriptor)
    && (raw.maxObservedTokens === undefined || (Number.isFinite(raw.maxObservedTokens) && raw.maxObservedTokens > 0))
    && (raw.sessionMetaId === undefined || typeof raw.sessionMetaId === 'string')
    && (raw.terminalSourceEvidence === undefined || ['native-local-direct-v1', 'barrier'].includes(raw.terminalSourceEvidence))
    && (raw.threadName === undefined || typeof raw.threadName === 'string')
    && (raw.reviewLifecyclePhase === undefined || typeof raw.reviewLifecyclePhase === 'string')
    && (raw.reviewThreadId === undefined || typeof raw.reviewThreadId === 'string')
    && !Object.hasOwn(raw, 'parsed')
    && !Object.hasOwn(raw, 'payload');
}

function isReusableCompactRawRef(ref) {
  return ref
    && typeof ref === 'object'
    && !Array.isArray(ref)
    && Object.keys(ref).every((key) => COMPACT_RAW_REF_KEYS.has(key))
    && typeof ref.file === 'string'
    && Number.isSafeInteger(ref.line)
    && typeof ref.rawId === 'string'
    && typeof ref.sourceRecordType === 'string'
    && typeof ref.sourceEventType === 'string'
    && isCompactSourceLocator(ref.sourceLocator);
}

function isReusableCompactLogicalEvent(event) {
  return event
    && typeof event === 'object'
    && !Array.isArray(event)
    && Object.keys(event).every((key) => COMPACT_LOGICAL_KEYS.has(key))
    && COMPACT_LOGICAL_STRING_FIELDS.every((key) => typeof event[key] === 'string')
    && (event.asyncMessage === undefined || isReusableAsyncMessage(event.asyncMessage))
    && (event.deliveredAssistantMessage === undefined
      || codexMessageEvidence.isReusableDeliveredAssistantMessage(event.deliveredAssistantMessage))
    && (event.historyFacts === undefined || validHistoryFacts(event.historyFacts))
    && Array.isArray(event.rawRefs)
    && event.rawRefs.every(isReusableCompactRawRef)
    && (event.source == null || event.rawRefs.includes(event.source))
    && isCompactSourceLocator(event.sourceLocator)
    && (event.codeModeOperation === undefined
      || (event.codeModeOperation
        && typeof event.codeModeOperation === 'object'
        && !Array.isArray(event.codeModeOperation)
        && !retainsForbiddenSourceContainer(event.codeModeOperation)))
    && !Object.hasOwn(event, 'parsed')
    && !Object.hasOwn(event, 'payload');
}

function isReusableAsyncMessage(value) {
  return Boolean(value && isDeepStrictEqual(value, asyncMessageMetadata(value)));
}

function retainsForbiddenSourceContainer(root) {
  const pending = [root];
  const seen = new Set();
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    if (Object.hasOwn(value, 'parsed') || Object.hasOwn(value, 'payload')) return true;
    if (value instanceof Map) {
      for (const [key, entry] of value) pending.push(key, entry);
    } else if (value instanceof Set) {
      for (const entry of value) pending.push(entry);
    } else {
      for (const entry of Object.values(value)) pending.push(entry);
    }
  }
  return false;
}

function isReusableCompactSession(session) {
  return session?.residentRepresentation === CODEX_COMPACT_SESSION_REPRESENTATION
    && COMPACT_SESSION_STRING_FIELDS.every((key) => typeof session[key] === 'string')
    && session.cwdSet instanceof Set
    && [...session.cwdSet].every((cwd) => typeof cwd === 'string')
    && (!session._parsedAncestry
      || (typeof session._parsedAncestry === 'object'
        && !Array.isArray(session._parsedAncestry)
        && typeof session._parsedAncestry.forkedFromSessionId === 'string'
        && Object.keys(session._parsedAncestry).every((key) => key === 'forkedFromSessionId')))
    && Array.isArray(session.rawEvents)
    && session.rawEvents.every(isReusableCompactRaw)
    && Array.isArray(session._logicalEvents || session.logicalEvents)
    && (session._logicalEvents || session.logicalEvents).every(isReusableCompactLogicalEvent);
}

function hasExpectedSourceIdentityShape(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return (keys.length === 2 || keys.length === 3)
    && keys.includes('device')
    && keys.includes('inode')
    && (keys.length === 2 || value.compression === 'zstd')
    && typeof value.device === 'string'
    && typeof value.inode === 'string';
}

async function readCodexRolloutPrefix(filePath, relFile, repoRoot, signal, options) {
  throwIfAborted(signal);
  const acceptedSnapshot = options.acceptedSourceSnapshot || null;
  const descriptor = options.sourceDescriptor
    ? codexRolloutDescriptor(options.sourceDescriptor.physicalPath, options.sourceDescriptor)
    : codexRolloutDescriptor(filePath, acceptedSnapshot?.compression
      ? { compression: acceptedSnapshot.compression }
      : {});
  let initial;
  try {
    initial = await codexRolloutStorage.acquireRolloutStat(descriptor);
  } catch (error) {
    if (acceptedSnapshot && (error?.code === 'ENOENT' || error?.code === 'ENOTDIR')) {
      throw indexedSourceStaleError();
    }
    throw error;
  }
  const snapshotFailure = acceptedSnapshot ? indexedSourceStaleError : sourceSnapshotChangedError;
  const acceptedBytes = acceptedSnapshot
    ? acceptedSnapshot.acceptedBytes
    : (Number.isSafeInteger(options.acceptedLogicalBytes)
      ? options.acceptedLogicalBytes
      : sourceSizeToSafeNumber(initial.sizeBigInt));
  if (!Number.isSafeInteger(acceptedBytes)
      || acceptedBytes < 0
      || (acceptedSnapshot
        && (!codexRolloutIdentityMatches(initial.fileIdentity, acceptedSnapshot.fileIdentity)
          || (acceptedSnapshot.compression && descriptor.compression !== acceptedSnapshot.compression)))) {
    throw snapshotFailure();
  }
  if (descriptor.compression === 'none'
      && !sourceSizeCoversAcceptedBytes(initial.sizeBigInt, acceptedBytes)) {
    throw snapshotFailure();
  }
  const session = makeEmptySession(filePath, relFile, acceptedBytes, safeIso(initial.mtime));
  const captureCacheObservationSeeds = options.captureCacheObservationSeeds === true;
  if (captureCacheObservationSeeds) session._cacheObservationSeeds = [];
  session._sourceIdentity = {
    ...initial.fileIdentity,
  };
  session._sourceCompression = descriptor.compression;
  let primarySessionMetaSeen = false;
  const relationshipPlanningFacts = typeof options.onAcceptedRelationshipPlanningProjection === 'function'
    ? createCodexLeadingSessionFacts()
    : null;
  const includeCanonicalRawDigests = options.canonicalRawDigests === true;
  let copiedHeaderDigest;
  let intactRawCount;
  const sourceHash = crypto.createHash('sha256');
  let sourceBytesRead = 0;
  let lastHistoryByte = -1;

  const stream = codexRolloutStorage.createLogicalReadStream(descriptor, {
    signal,
    maxBytes: acceptedBytes,
  });
  stream.on('data', (chunk) => {
    sourceBytesRead += chunk.length;
    sourceHash.update(chunk);
    if (options.requireCompleteHistoryRows && chunk.length) lastHistoryByte = chunk[chunk.length - 1];
  });
  const lines = codexRolloutStorage.readLogicalLines(stream, { signal });
  let lineNumber = 0;
  let terminalSourceGap = false;
  let hasStopRequest = false;
  const observeSourcePhases = hasMaterializationObserver();
  const sourceStreamStartedAt = observeSourcePhases ? performance.now() : 0;
  let sourceRecordParseMs = 0;
  let cacheSeedCaptureMs = 0;
  if (observeSourcePhases) {
    notifyMaterializationObserver({ phase: 'adapter_source_stream', state: 'start' });
  }

  try {
    for await (const line of lines) {
      throwIfAborted(signal);
      lineNumber += 1;
      if (!line.trim()) {
        if (options.requireCompleteHistoryRows) throw Object.assign(new Error('Codex history contains a blank row'), { code: 'CODEX_HISTORY_BOUNDARY_INVALID' });
        terminalSourceGap = true; continue;
      }
      const recordStartedAt = observeSourcePhases ? performance.now() : 0;
      session.lineCount += 1;
      const record = safeJsonParse(line);
      if (relationshipPlanningFacts) {
        observeCodexLeadingSessionRecord(relationshipPlanningFacts, record);
      }
      if (!record) {
        if (options.requireCompleteHistoryRows) throw Object.assign(new Error('Codex history contains an invalid JSONL row'), { code: 'CODEX_HISTORY_BOUNDARY_INVALID' });
        // Blank lines were skipped above. Only the first rejected nonblank row
        // limits the prefix available to the Legacy header backfill check.
        if (includeCanonicalRawDigests) intactRawCount ??= session.rawEvents.length;
        terminalSourceGap = true;
        if (observeSourcePhases) sourceRecordParseMs += performance.now() - recordStartedAt;
        continue;
      }
      const { payload, recordType } = codexSourceEnvelope(record);
      if (recordType === 'response_item' && payload.name === 'stop_agent') hasStopRequest = true;
      primarySessionMetaSeen = applyCodexSessionRelationshipMetadata(
        session,
        recordType,
        payload,
        repoRoot,
        primarySessionMetaSeen,
        options.projectPathContext,
        filePath,
      );
      if (recordType === 'event_msg' && payload.type === 'session_configured') {
        if (!session.title && typeof payload.thread_name === 'string' && payload.thread_name) {
          session.title = payload.thread_name;
        }
      }
      if (!session.parentSessionId
          && recordType === 'event_msg'
          && payload.type === 'thread_name_updated'
          && typeof payload.thread_name === 'string'
          && payload.thread_name) {
        session.title = payload.thread_name;
      }
      const embeddedImages = [];
      const canonicalDigest = includeCanonicalRawDigests ? canonicalRawRecordDigest(record) : '';
      if (includeCanonicalRawDigests && !options.requireCompleteHistoryRows
          && session.rawEvents.length === 1 && recordType === 'session_meta'
          && ['v1', 'v2', 'v3'].includes(payload.multi_agent_version) && payload.history_mode === 'legacy') {
        copiedHeaderDigest = canonicalRawRecordDigest({ ...record, payload: { ...payload, multi_agent_version: null } });
      }
      codexMessageEvidence.captureToolArgumentEvidence(record, line);
      const attachmentSummary = codexMessageEvidence.summarizeCodexAttachments(
        codexMessageEvidence.typedItemRecord(record, session.id)?.payload || record.payload,
      );
      externalizeKnownImageGenerationResult(record, { file: relFile, line: lineNumber }, embeddedImages);
      externalizeEmbeddedImages(record, { file: relFile, line: lineNumber }, embeddedImages);
      const raw = makeRawEvent(record, lineNumber, relFile, session.id, embeddedImages, attachmentSummary);
      raw.sourceLineDigest = sourceLineDigest(line);
      if (canonicalDigest) raw._canonicalRawDigest = canonicalDigest;
      raw.sourceClientVersion = typeof record.version === 'string' ? record.version : '';
      extractResidentRawFacts(raw, record);
      if (terminalSourceGap) { raw.terminalSourceEvidence = 'barrier'; terminalSourceGap = false; }
      if (captureCacheObservationSeeds) {
        const seedCaptureStartedAt = observeSourcePhases ? performance.now() : 0;
        const seed = createCodexCacheObservationSeed(raw, payload);
        if (seed) session._cacheObservationSeeds.push(seed);
        if (observeSourcePhases) {
          cacheSeedCaptureMs += performance.now() - seedCaptureStartedAt;
        }
      }
      if (!session.sourceClientVersion && typeof record.version === 'string' && record.version) {
        session.sourceClientVersion = record.version;
      }
      updateTimeRangeFromNormalizedTimestamp(session, raw.timestamp);
      session.rawEvents.push(raw);
      if (observeSourcePhases) sourceRecordParseMs += performance.now() - recordStartedAt;
    }
  } catch (error) {
    if (error?.code === codexRolloutStorage.CODEX_ROLLOUT_RECORD_TOO_LARGE) error.sourceFile = relFile;
    throw error;
  } finally {
    stream.destroy();
    if (observeSourcePhases) {
      const sourceStreamMs = performance.now() - sourceStreamStartedAt;
      notifyMaterializationObserver({ phase: 'adapter_source_stream', state: 'end' });
      recordMaterializationDuration('adapter_source_record_parse', sourceRecordParseMs);
      recordMaterializationDuration(
        'adapter_source_read_wait',
        Math.max(0, sourceStreamMs - sourceRecordParseMs),
      );
      if (captureCacheObservationSeeds) {
        notifyMaterializationObserver({ phase: 'codex_cache_seed_capture', state: 'event' });
        recordMaterializationDuration('codex_cache_seed_capture_duration', cacheSeedCaptureMs);
      }
    }
  }

  throwIfAborted(signal);
  if (options.requireCompleteHistoryRows && sourceBytesRead > 0 && lastHistoryByte !== 10) {
    throw Object.assign(new Error('Codex history byte boundary does not end after a JSONL row'), { code: 'CODEX_HISTORY_BOUNDARY_INVALID' });
  }
  const sourceFingerprint = sourceHash.digest('base64url');
  if (typeof options.beforeSourceSnapshotVerificationForTests === 'function') {
    await options.beforeSourceSnapshotVerificationForTests({ filePath, snapshotBytes: acceptedBytes });
  }
  let verified;
  let verifiedStat;
  await observeMaterializationPhase('adapter_source_verification_read', async () => {
    verified = await hashFilePrefix(descriptor, acceptedBytes, signal);
    verifiedStat = await codexRolloutStorage.acquireRolloutStat(descriptor);
  });
  if (sourceBytesRead !== acceptedBytes
      || verified.bytesRead !== acceptedBytes
      || verified.fingerprint !== sourceFingerprint
      || (descriptor.compression === 'none'
        && !sourceSizeCoversAcceptedBytes(verifiedStat.sizeBigInt, acceptedBytes))
      || !codexRolloutIdentityMatches(verifiedStat.fileIdentity, initial.fileIdentity)
      || (acceptedSnapshot && sourceFingerprint !== acceptedSnapshot.digest)) {
    throw snapshotFailure();
  }
  if (relationshipPlanningFacts) {
    options.onAcceptedRelationshipPlanningProjection(
      codexLeadingSessionProjection(relationshipPlanningFacts),
    );
  }
  session.sourceFingerprint = sourceFingerprint;
  const attachment = ownedAttachedThread(session.rawEvents[0], session.id);
  if (attachment) session.attachedThread = attachment;
  if (hasStopRequest || session.parentSessionId || options.requireCompleteHistoryRows) {
    const header = session.rawEvents[0];
    const agentPath = recordedAgentPath(header);
    const cwd = header?.parsed?.payload?.cwd;
    if (agentPath && agentPath.length <= 1000 && typeof cwd === 'string'
        && projectPathMatches(cwd, repoRoot, filePath, options.projectPathContext)) {
      session.codexAgentPath = agentPath;
      // The writer can synthesize an identity for legacy rollouts. Compare
      // only explicit root UUIDs from the same owned headers as the paths.
      const root = codexMessageEvidence.collaborationThreadId(header.parsed.payload.session_id);
      if (root) session.codexRootSessionId = root;
    }
  }
  session._parsedAncestry = {
    forkedFromSessionId: String(session.forkedFromSessionId || '').trim(),
  };
  if (includeCanonicalRawDigests && !options.requireCompleteHistoryRows) {
    const cutoff = legacyCutoffEvidence(session, copiedHeaderDigest, intactRawCount);
    if (cutoff) session._legacyCutoff = cutoff;
  }
  const subagentBoundary = codexSubagentHistoryBoundary(session.rawEvents);
  if (subagentBoundary) {
    for (let index = 1; index <= subagentBoundary.inheritedRawCount; index += 1) {
      session.rawEvents[index].subagentInherited = true;
    }
    restoreCodexSubagentRawSegments(session);
  }
  return session;
}

// A copied session_meta masks the current thread's tool registry and V3
// context. Only the relationship pass can establish where the copy ends.
// Match by raw ordinal, never by physical line or the next apparent turn.
function forkToolPrefix(session, relationship) {
  if (session._historyPlan || relationship?.forkStorageMode !== 'materialized') return 0;
  const n = relationship.forkEvidence?.matchedParentRawCount;
  if (!Number.isSafeInteger(n) || n < 1 || n >= session.rawEvents.length) return 0;
  return session.rawEvents.some((raw, i) => i > n && raw.recordType === 'response_item'
    && ['function_call', 'custom_tool_call'].includes(raw.payloadType)) ? n : 0;
}

function sessionLogicalEvents(session, prefix) {
  const rows = session.rawEvents;
  const replay = prefix ? [rows[0], ...rows.slice(prefix + 1)] : rows;
  return codexLogicalBuilder.buildLogicalEvents(replay.filter(raw => raw.subagentInherited !== true));
}

// A partial copy cannot use the summary of the entire inherited range.
// Keep the original grouping for that range, plus the replayed owner.
function completeForkProjection(session, prefix, originalEvents) {
  const copied = new Set(session.rawEvents.slice(1, prefix + 1).map(raw => raw.rawId));
  const inherited = originalEvents.filter(event => event.rawRefs.every(ref => copied.has(ref.rawId)));
  return inherited.concat(session.logicalEvents);
}

async function parseSessionFile(filePath, relFile, repoRoot, signal, options = {}) {
  const session = await readCodexRolloutPrefix(filePath, relFile, repoRoot, signal, options);
  throwIfAborted(signal);
  return observeMaterializationPhase('adapter_source_canonical_construction', () => {
    const prefix = forkToolPrefix(session, options.verifiedRelationship);
    session._logicalEvents = sessionLogicalEvents(session, prefix);
    session.shell = recordedSessionShell(session);
    session.logicalEvents = session._logicalEvents;
    if (prefix && options.hasPartialForkCopy) {
      session._logicalEvents = completeForkProjection(session, prefix, sessionLogicalEvents(session, 0));
    }
    if (options.canonicalRawDigests === true) {
      session._canonicalRawDigests = session.rawEvents.map((raw) => raw._canonicalRawDigest);
    }
    return finishParsedCodexSession(session, options);
  });
}

function finishParsedCodexSession(session, options) {
  if (typeof options.onTransientMemorySample === 'function') {
    options.onTransientMemorySample({
      phase: 'pre_raw_compaction',
      sessionId: session.id,
      rawEventCount: session.rawEvents.length,
      logicalEventCount: session.logicalEvents.length,
    });
  }
  if (options.retainFullSourceRecordsForTests !== true) {
    session.rawEvents = session.rawEvents.map(compactCodexRawEvent);
    session.residentRepresentation = CODEX_COMPACT_SESSION_REPRESENTATION;
  }
  return session;
}

async function parseSessionHistory(plan, sessionsRoot, repoRoot, signal, options = {}) {
  const parts = [];
  const snapshots = [];
  for (const [position, segment] of plan.segments.entries()) {
    throwIfAborted(signal);
    const expected = options.historySnapshots?.find((entry) => entry.sourceFile === segment.sourceFile);
    const selectedPrefix = options.frozenPrefixes?.get(plan.segments[position + 1]?.sourceFile);
    const unreadSegment = (error) => codexRolloutStorage.isAccessFailure(error)
      ? Object.assign(error, { sourceFile: segment.sourceFile }) : error;
    let descriptor;
    try {
      descriptor = await codexRolloutStorage.resolveRolloutArtifact(sessionsRoot, segment.sourceFile, {
        compression: expected?.compression || selectedPrefix?.compression,
        allowArchivedHistory: true,
      });
    } catch (error) {
      if (expected && (error?.code === 'ENOENT' || error?.code === 'ENOTDIR')) throw indexedSourceStaleError();
      if (selectedPrefix && (error?.code === 'ENOENT' || error?.code === 'ENOTDIR')) throw sourceSnapshotChangedError();
      throw unreadSegment(error);
    }
    if (!codexRolloutStorage.isHistoryRelativePath(sessionsRoot, segment.sourceFile)) throw indexedSourceStaleError();
    const part = await readCodexRolloutPrefix(descriptor.physicalPath, segment.sourceFile, repoRoot, signal, {
      ...options,
      onAcceptedRelationshipPlanningProjection: undefined,
      acceptedSourceSnapshot: expected ? { acceptedBytes: expected.acceptedBytes, digest: expected.digest,
        fileIdentity: expected.fileIdentity, compression: expected.compression } : null,
      acceptedLogicalBytes: segment.acceptedBytes,
      sourceDescriptor: descriptor,
      requireCompleteHistoryRows: true,
      canonicalRawDigests: true,
    }).catch((error) => { throw unreadSegment(error); });
    throwIfAborted(signal);
    if (selectedPrefix && (selectedPrefix.digest !== part.sourceFingerprint
        || !codexRolloutIdentityMatches(selectedPrefix.fileIdentity, part._sourceIdentity))) throw sourceSnapshotChangedError();
    rolloutHistory.validateHistorySegmentBoundary(segment, part.rawEvents.length, part.bytes);
    if (part.rawEvents[0]?.recordType !== 'session_meta' || part.rawEvents[0].sessionMetaId !== segment.sessionId) {
      throw Object.assign(new Error('Codex rollout header does not match history plan'), { code: 'CODEX_HISTORY_OWNER_CONFLICT' });
    }
    if (part.rawEvents[0].parsed?.payload?.history_mode !== 'paginated') {
      throw Object.assign(new Error('Explicit Codex history chains require recorded paginated history mode'), { code: 'CODEX_HISTORY_MODE_UNSUPPORTED' });
    }
    if (part.rawEvents.some((raw, position) => !Number.isSafeInteger(raw.parsed?.ordinal)
        || raw.parsed.ordinal !== segment.startOrdinal + position)) {
      throw Object.assign(new Error('Codex history recorded ordinals are missing or discontinuous'), { code: 'CODEX_HISTORY_ORDINAL_INVALID' });
    }
    const actualBase = rolloutHistory.parseHistoryBase(part.rawEvents[0].parsed?.payload?.history_base);
    if (actualBase.error || (actualBase.base?.endOrdinalExclusive || 0) !== segment.startOrdinal) throw indexedSourceStaleError();
    const previous = snapshots.at(-1);
    if (!previous && actualBase.base) throw Object.assign(new Error('Codex root history artifact unexpectedly declares a base'), { code: 'CODEX_HISTORY_BASE_INVALID' });
    if (previous && (!actualBase.base || actualBase.base.rolloutId !== previous.rolloutId
        || actualBase.base.endByteOffset !== previous.acceptedBytes
        || actualBase.base.endOrdinalExclusive !== previous.endOrdinalExclusive)) throw indexedSourceStaleError();
    snapshots.push({ ...segment, acceptedBytes: part.bytes, recordCount: part.rawEvents.length,
      digest: part.sourceFingerprint, fileIdentity: structuredClone(part._sourceIdentity), compression: descriptor.compression });
    parts.push(part);
  }
  return observeMaterializationPhase('adapter_source_canonical_construction',
    () => assembleCodexHistorySession(plan, parts, snapshots, options));
}

function assembleCodexHistorySession(plan, parts, snapshots, options) {
  const head = parts.at(-1);
  const session = { ...head, id: plan.sessionId, sourceSessionId: plan.sessionId, rawEvents: [],
    cwdSet: new Set(), startedAt: '', updatedAt: '', bytes: 0, lineCount: 0,
    _historyPlan: structuredClone(plan), _historySnapshots: snapshots };
  if (session.attachedThread && parts.some(part => part.id === session.id
      && !isDeepStrictEqual(part.attachedThread, session.attachedThread))) delete session.attachedThread;
  let initialOwnedHeader = null;
  const historyHeaders = new Map();
  if (parts.some(part => part.id === session.id && part.codexAgentPath !== session.codexAgentPath)) delete session.codexAgentPath;
  const roots = new Set(parts.filter(part => part.id === session.id && part.codexRootSessionId)
    .map(part => part.codexRootSessionId));
  if (roots.size > 1) delete session.codexAgentPath;
  if (!session.codexAgentPath) delete session.codexRootSessionId;
  else if (roots.size === 1) session.codexRootSessionId = roots.values().next().value;
  for (const [index, part] of parts.entries()) {
    const segment = snapshots[index];
    session.bytes += part.bytes;
    session.lineCount += part.lineCount;
    for (const cwd of part.cwdSet) session.cwdSet.add(cwd);
    const firstRawIndex = session.rawEvents.length;
    for (const original of part.rawEvents) {
      const physicalLine = original.source.line;
      const raw = makeRawEvent(original.parsed, segment.startOrdinal + physicalLine,
        segment.sourceFile, plan.sessionId, original.embeddedImages || [], original.attachmentSummary);
      raw.source = { ...original.source };
      raw.sourceLocator = codexSourceLocator(raw.source);
      raw.sourceLineDigest = original.sourceLineDigest;
      raw.rawId = segment.rolloutId && segment.rolloutId !== plan.sessionId
        ? `${plan.sessionId}:raw:${physicalLine}:rollout:${segment.rolloutId}` : `${plan.sessionId}:raw:${physicalLine}`;
      raw.sourceClientVersion = original.sourceClientVersion;
      extractResidentRawFacts(raw, original.parsed);
      raw._canonicalRawDigest = original._canonicalRawDigest;
      raw._historyChainId = plan.sessionId;
      if (original.subagentInherited === true || segment.sessionId !== plan.sessionId) raw.subagentInherited = true;
      // The replay below omits physical headers. Preserve the first copied
      // boundary for stop ownership without changing other replay consumers.
      if (!raw.subagentInherited && raw.recordType === 'session_meta') {
        if (physicalLine === 1) historyHeaders.set(raw.source.file, { header: raw });
        else if (historyHeaders.has(raw.source.file)) historyHeaders.get(raw.source.file).copiedHeader ??= physicalLine;
      }
      updateTimeRangeFromNormalizedTimestamp(session, raw.timestamp);
      session.rawEvents.push(raw);
    }
    if (segment.sessionId === plan.sessionId && segment.rolloutId === plan.sessionId.toLowerCase()) {
      initialOwnedHeader = session.rawEvents[firstRawIndex] ?? null;
    }
  }
  const canonicalMetadata = session.rawEvents.find((raw) => raw.source.file === plan.headSourceFile
    && raw.source.line === 1);
  session.rawEvents = [canonicalMetadata, ...session.rawEvents.filter((raw) => raw !== canonicalMetadata)].filter(Boolean);
  if (session.rawEvents.some((raw) => raw.subagentInherited === true)) restoreCodexSubagentRawSegments(session);
  // Head metadata is authoritative for replay, while Raw retains all headers.
  const replay = [canonicalMetadata, ...session.rawEvents.filter((raw) => raw.recordType !== 'session_meta'
    && raw.subagentInherited !== true)].filter(Boolean);
  session._logicalEvents = codexLogicalBuilder.buildLogicalEvents(replay, initialOwnedHeader, historyHeaders);
  session.shell = recordedSessionShell(session);
  const historyEventIds = new Map(session._logicalEvents.map((event) => {
    const suffix = event.rawRefs[0]?.rawId?.split(':rollout:')[1];
    return [event.id, suffix ? `${event.id}:rollout:${suffix}` : event.id];
  }));
  for (const event of session._logicalEvents) {
    event.id = historyEventIds.get(event.id);
    if (event.codeModeOperation) {
      event.codeModeOperation.id = historyEventIds.get(event.codeModeOperation.id) || event.codeModeOperation.id;
      event.codeModeOperation.eventRefs = (event.codeModeOperation.eventRefs || []).map((id) => historyEventIds.get(id) || id);
      event.codeModeOperation.phaseEventRefs = (event.codeModeOperation.phaseEventRefs || []).map((reference) => ({
        ...reference, eventId: historyEventIds.get(reference.eventId) || reference.eventId }));
    }
  }
  session.logicalEvents = session._logicalEvents;
  session.sourceFingerprint = hashCodexMaterializationValue(snapshots);
  session._canonicalRawDigests = session.rawEvents.map((raw) => raw._canonicalRawDigest);
  session.matchesRepo = parts.some((part) => part.matchesRepo);
  session._parsedAncestry = { forkedFromSessionId: String(session.forkedFromSessionId || '') };
  if (options.captureCacheObservationSeeds) {
    session._cacheObservationSeeds = session.rawEvents.filter((raw) => !raw.subagentInherited)
      .map((raw) => createCodexCacheObservationSeed(raw, raw.parsed?.payload)).filter(Boolean);
  }
  options.onAcceptedRelationshipPlanningProjection?.({ leadingSessionId: session.id,
    leadingForkedFromSessionId: session.forkedFromSessionId || '' });
  return finishParsedCodexSession(session, options);
}

function compactCodexForkRawFact(raw) {
  return [
    String(raw?.rawId || ''),
    String(raw?.timestamp || ''),
    String(raw?.recordType || ''),
    String(raw?.payloadType || ''),
    String(raw?.role || ''),
    String(raw?.sessionMetaId || ''),
    String(raw?.reviewLifecyclePhase || ''),
    String(raw?.reviewThreadId || ''),
  ];
}

function compactCodexForkLogicalRanges(session) {
  const rawOrdinals = new Map(session.rawEvents.map((raw, index) => [String(raw.rawId || ''), index]));
  return (session._logicalEvents || session.logicalEvents).map((event) => {
    const ordinals = (event.rawRefs || []).map((reference) => rawOrdinals.get(String(reference?.rawId || '')));
    const valid = ordinals.length > 0 && ordinals.every(Number.isSafeInteger);
    let start = -1;
    let end = -1;
    if (valid) {
      start = ordinals[0];
      end = ordinals[0];
      for (const ordinal of ordinals.slice(1)) {
        if (ordinal < start) start = ordinal;
        if (ordinal > end) end = ordinal;
      }
    }
    return [
      start,
      end,
      event.layer === 'protocol' ? 1 : 0,
    ];
  });
}

function buildCodexRelationshipEvidence(session, retainForkEvidence) {
  const rawFacts = retainForkEvidence
    ? session.rawEvents.map(compactCodexForkRawFact)
    : session.rawEvents.slice(0, 2).map(compactCodexForkRawFact);
  const rawTimestampMs = session.rawEvents.map((raw) => Date.parse(raw.timestamp));
  const allRawTimestampsValid = rawTimestampMs.every(Number.isFinite);
  let latestRawTimestampMs = null;
  if (rawTimestampMs.length && allRawTimestampsValid) {
    latestRawTimestampMs = rawTimestampMs[0];
    for (const timestampMs of rawTimestampMs.slice(1)) {
      if (timestampMs > latestRawTimestampMs) latestRawTimestampMs = timestampMs;
    }
  }
  return {
    id: session.id,
    sourceKind: session.sourceKind,
    ...(session._historyPlan ? { _historyPlan: structuredClone(session._historyPlan),
      _historySnapshots: structuredClone(session._historySnapshots) } : {}),
    sourceFile: session.sourceFile,
    sourceClientVersion: session.sourceClientVersion,
    sourceFingerprint: session.sourceFingerprint,
    sourceUpdatedAt: session.sourceUpdatedAt,
    sourceIdentity: structuredClone(session._sourceIdentity),
    bytes: session.bytes,
    lineCount: session.lineCount,
    rawEventCount: session.rawEvents.length,
    cwdSet: [...session.cwdSet],
    matchesRepo: session.matchesRepo,
    startedAt: session.startedAt,
    updatedAt: session.updatedAt,
    parentSessionId: session.parentSessionId,
    parentSessionInferred: false,
    forkedFromSessionId: session.forkedFromSessionId,
    forkStorageMode: '',
    forkedAt: '',
    forkPointUuid: '',
    forkContinuationState: '',
    forkEvidence: null,
    inheritedContext: null,
    supersededBySessionId: '',
    supersededAt: '',
    supersededReason: '',
    agentNickname: session.agentNickname,
    primarySessionMetaKind: session.primarySessionMetaKind,
    _parsedAncestry: structuredClone(session._parsedAncestry),
    _reviewMarkers: retainForkEvidence
      ? null
      : structuredClone(sessionReviewMarkers(session)),
    ...(retainForkEvidence && session._legacyCutoff ? { _legacyCutoff: session._legacyCutoff } : {}),
    _canonicalRawDigests: retainForkEvidence
      ? [...(session._canonicalRawDigests || [])]
      : [],
    _forkRawFacts: rawFacts,
    _forkLogicalRanges: retainForkEvidence ? compactCodexForkLogicalRanges(session) : [],
    _allRawTimestampsValid: allRawTimestampsValid,
    _latestRawTimestampMs: latestRawTimestampMs,
    _continuationMainPresent: false,
    ...(session.rawEvents.some((raw) => raw.subagentInherited === true) ? { _hasSubagentHistoryBoundary: true } : {}),
  };
}

async function scanCodexRelationshipEvidence(
  filePath,
  relFile,
  repoRoot,
  signal,
  options = {},
) {
  throwIfAborted(signal);
  const descriptor = codexRolloutDescriptor(filePath);
  const stat = await codexRolloutStorage.acquireRolloutStat(descriptor);
  const acceptedBytes = Number.isSafeInteger(options.acceptedLogicalBytes)
    ? options.acceptedLogicalBytes
    : (descriptor.compression === 'zstd'
      ? null
      : sourceSizeToSafeNumber(stat.sizeBigInt));
  if (!Number.isSafeInteger(acceptedBytes)
      || acceptedBytes < 0
      || (descriptor.compression === 'none'
        && !sourceSizeCoversAcceptedBytes(stat.sizeBigInt, acceptedBytes))) {
    throw sourceSnapshotChangedError();
  }
  const idFromName = codexSessionIdFromFilePath(filePath);
  const relationshipState = {
    id: idFromName,
    sourceSessionId: idFromName,
    sourceClientVersion: '',
    cwdSet: new Set(),
    matchesRepo: false,
    startedAt: '',
    updatedAt: '',
    parentSessionId: '',
    forkedFromSessionId: '',
    agentNickname: '',
    primarySessionMetaKind: '',
  };
  const planningFacts = createCodexLeadingSessionFacts();
  const firstRawFacts = [];
  const reviewLifecycleFacts = [];
  const sourceHash = crypto.createHash('sha256');
  let sourceBytesRead = 0;
  let primarySessionMetaSeen = false;
  let lineNumber = 0;
  let lineCount = 0;
  let rawEventCount = 0;
  let allRawTimestampsValid = true;
  let latestRawTimestampMs = null;
  let requiresFullParse = false;

  const stream = codexRolloutStorage.createLogicalReadStream(descriptor, {
    signal,
    maxBytes: acceptedBytes,
  });
  stream.on('data', (chunk) => {
    sourceBytesRead += chunk.length;
    sourceHash.update(chunk);
  });
  const lines = codexRolloutStorage.readLogicalLines(stream, { signal });
  try {
    for await (const line of lines) {
      throwIfAborted(signal);
      lineNumber += 1;
      if (!line.trim()) continue;
      lineCount += 1;
      const record = safeJsonParse(line);
      observeCodexLeadingSessionRecord(planningFacts, record);
      if (!record) {
        requiresFullParse = true;
        continue;
      }

      const {
        payload,
        recordType,
        payloadType,
        role,
      } = codexSourceEnvelope(record);
      if (recordType === 'session_meta' && !primarySessionMetaSeen
          && Object.hasOwn(payload, 'subagent_history_start_ordinal')) requiresFullParse = true;
      primarySessionMetaSeen = applyCodexSessionRelationshipMetadata(
        relationshipState,
        recordType,
        payload,
        repoRoot,
        primarySessionMetaSeen,
        options.projectPathContext,
        filePath,
      );
      if (!relationshipState.sourceClientVersion
          && typeof record.version === 'string'
          && record.version) {
        relationshipState.sourceClientVersion = record.version;
      }

      const timestamp = safeIso(record.timestamp);
      updateTimeRangeFromNormalizedTimestamp(relationshipState, timestamp);
      const timestampMs = Date.parse(timestamp);
      if (!Number.isFinite(timestampMs)) {
        allRawTimestampsValid = false;
      } else if (latestRawTimestampMs === null || timestampMs > latestRawTimestampMs) {
        latestRawTimestampMs = timestampMs;
      }

      rawEventCount += 1;
      const raw = {
        rawId: `${relationshipState.id}:raw:${lineNumber}`,
        timestamp,
        recordType,
        payloadType,
        role,
        parsed: record,
      };
      if (recordType === 'session_meta' && typeof payload.id === 'string' && payload.id) {
        raw.sessionMetaId = payload.id;
      }
      const reviewLifecycle = reviewLifecycleFromRaw(raw);
      if (reviewLifecycle) {
        raw.reviewLifecyclePhase = reviewLifecycle.phase;
        if (typeof payload.thread_id === 'string' && payload.thread_id) {
          raw.reviewThreadId = payload.thread_id;
        }
        reviewLifecycleFacts.push({
          timestamp: raw.timestamp,
          recordType: raw.recordType,
          payloadType: raw.payloadType,
          reviewLifecyclePhase: raw.reviewLifecyclePhase,
          reviewThreadId: raw.reviewThreadId || '',
        });
      }
      if (firstRawFacts.length < 2) firstRawFacts.push(compactCodexForkRawFact(raw));
    }
  } finally {
    stream.destroy();
  }

  throwIfAborted(signal);
  const sourceFingerprint = sourceHash.digest('base64url');
  if (typeof options.beforeSourceSnapshotVerificationForTests === 'function') {
    await options.beforeSourceSnapshotVerificationForTests({
      filePath,
      snapshotBytes: acceptedBytes,
    });
  }
  throwIfAborted(signal);
  const verified = await hashFilePrefix(descriptor, acceptedBytes, signal);
  const verifiedStat = await codexRolloutStorage.acquireRolloutStat(descriptor);
  throwIfAborted(signal);
  if (sourceBytesRead !== acceptedBytes
      || verified.bytesRead !== acceptedBytes
      || verified.fingerprint !== sourceFingerprint
      || (descriptor.compression === 'none'
        && !sourceSizeCoversAcceptedBytes(verifiedStat.sizeBigInt, acceptedBytes))
      || !codexRolloutIdentityMatches(verifiedStat.fileIdentity, stat.fileIdentity)) {
    throw sourceSnapshotChangedError();
  }

  const reviewMarkers = [];
  for (const fact of reviewLifecycleFacts) {
    appendReviewLifecycleMarker(reviewMarkers, fact, { ownerId: relationshipState.id });
  }
  const evidence = {
    id: relationshipState.id,
    sourceKind: CODEX_SOURCE_KIND,
    sourceFile: relFile,
    sourceClientVersion: relationshipState.sourceClientVersion,
    sourceFingerprint,
    sourceUpdatedAt: safeIso(stat.mtime),
    sourceIdentity: structuredClone(stat.fileIdentity),
    bytes: acceptedBytes,
    lineCount,
    rawEventCount,
    cwdSet: [...relationshipState.cwdSet],
    matchesRepo: relationshipState.matchesRepo,
    startedAt: relationshipState.startedAt,
    updatedAt: relationshipState.updatedAt,
    parentSessionId: relationshipState.parentSessionId,
    parentSessionInferred: false,
    forkedFromSessionId: relationshipState.forkedFromSessionId,
    forkStorageMode: '',
    forkedAt: '',
    forkPointUuid: '',
    forkContinuationState: '',
    forkEvidence: null,
    inheritedContext: null,
    supersededBySessionId: '',
    supersededAt: '',
    supersededReason: '',
    agentNickname: relationshipState.agentNickname,
    primarySessionMetaKind: relationshipState.primarySessionMetaKind,
    _parsedAncestry: {
      forkedFromSessionId: String(relationshipState.forkedFromSessionId || '').trim(),
    },
    _reviewMarkers: reviewMarkers,
    _canonicalRawDigests: [],
    _forkRawFacts: firstRawFacts,
    _forkLogicalRanges: [],
    _allRawTimestampsValid: allRawTimestampsValid,
    _latestRawTimestampMs: rawEventCount > 0 && allRawTimestampsValid
      ? latestRawTimestampMs
      : null,
    _continuationMainPresent: false,
  };
  return {
    evidence,
    planningProjection: codexLeadingSessionProjection(planningFacts),
    requiresFullParse,
  };
}

function codexForkRawFactShape(fact) {
  return [
    fact?.[CODEX_FORK_RAW_FACT.RECORD_TYPE] || '',
    fact?.[CODEX_FORK_RAW_FACT.PAYLOAD_TYPE] || '',
    fact?.[CODEX_FORK_RAW_FACT.ROLE] || '',
  ].join('\u0000');
}

function codexForkRawFactIsSessionMeta(fact, sessionId) {
  return fact?.[CODEX_FORK_RAW_FACT.RECORD_TYPE] === 'session_meta'
    && fact?.[CODEX_FORK_RAW_FACT.SESSION_META_ID] === sessionId;
}

function codexForkSegmentForOrdinal(ordinal, matchedParentRawCount) {
  if (ordinal === 0) return 'fork_metadata';
  if (ordinal <= matchedParentRawCount) return 'inherited_context';
  return 'continuation';
}

function codexForkPrefixCanEndAt(parent, child, matchedParentRawCount, forkedAt) {
  const forkedAtMs = Date.parse(forkedAt);
  const parentTail = parent._forkRawFacts.slice(matchedParentRawCount);
  const tailTimes = parentTail.map((fact) => Date.parse(fact[CODEX_FORK_RAW_FACT.TIMESTAMP]));
  if (!Number.isFinite(forkedAtMs) || tailTimes.some((value) => !Number.isFinite(value))) return false;
  if (tailTimes.every((value) => value > forkedAtMs)) return true;
  const parentBoundary = parentTail[0];
  const childBoundary = child._forkRawFacts[matchedParentRawCount + 1];
  return Boolean(parentBoundary && childBoundary
    && codexForkRawFactShape(parentBoundary) !== codexForkRawFactShape(childBoundary));
}

function resetCodexIndexedForkInference(evidence) {
  evidence.forkedFromSessionId = String(evidence._parsedAncestry?.forkedFromSessionId || '').trim();
  evidence.forkStorageMode = '';
  evidence.forkedAt = '';
  evidence.forkPointUuid = '';
  evidence.forkContinuationState = '';
  evidence.forkEvidence = null;
  evidence.inheritedContext = null;
  evidence.supersededBySessionId = '';
  evidence.supersededAt = '';
  evidence.supersededReason = '';
  evidence._continuationMainPresent = false;
}

function recomputeCodexIndexedOwnedRawFacts(evidence) {
  if (evidence.forkStorageMode !== 'materialized') return;
  const inheritedCount = evidence.forkEvidence.matchedParentRawCount;
  const ownedFacts = evidence._forkRawFacts.filter((fact, index) => index === 0 || index > inheritedCount);
  evidence.startedAt = '';
  evidence.updatedAt = '';
  for (const fact of ownedFacts) {
    updateTimeRangeFromNormalizedTimestamp(evidence, fact[CODEX_FORK_RAW_FACT.TIMESTAMP]);
  }
  finalizeCodexIndexedReviewMarkers(evidence, ownedFacts);
}

function finalizeCodexIndexedReviewMarkers(evidence, facts = evidence._forkRawFacts) {
  const reviewMarkers = [];
  for (const fact of facts) {
    appendReviewLifecycleMarker(reviewMarkers, {
      timestamp: fact[CODEX_FORK_RAW_FACT.TIMESTAMP],
      recordType: fact[CODEX_FORK_RAW_FACT.RECORD_TYPE],
      payloadType: fact[CODEX_FORK_RAW_FACT.PAYLOAD_TYPE],
      reviewLifecyclePhase: fact[CODEX_FORK_RAW_FACT.REVIEW_PHASE],
      reviewThreadId: fact[CODEX_FORK_RAW_FACT.REVIEW_THREAD_ID],
    }, { ownerId: evidence.id });
  }
  evidence._reviewMarkers = reviewMarkers;
}

function inferCodexIndexedMaterializedForks(evidenceList) {
  const byId = new Map();
  for (const evidence of evidenceList) {
    resetCodexIndexedForkInference(evidence);
    const matches = byId.get(evidence.id) || [];
    matches.push(evidence);
    byId.set(evidence.id, matches);
  }

  let inferred = 0;
  for (const child of evidenceList) {
    if (child._hasSubagentHistoryBoundary) continue;
    const parentId = child.forkedFromSessionId;
    const parentMatches = byId.get(parentId) || [];
    if (!parentId || parentMatches.length !== 1) continue;
    const [parent] = parentMatches;
    if (parent === child
        || !codexForkRawFactIsSessionMeta(parent._forkRawFacts[0], parent.id)
        || !codexForkRawFactIsSessionMeta(child._forkRawFacts[0], child.id)
        || !codexForkRawFactIsSessionMeta(child._forkRawFacts[1], parent.id)
        || parent._canonicalRawDigests.length !== parent.rawEventCount
        || child._canonicalRawDigests.length !== child.rawEventCount) continue;
    const matchedParentRawCount = matchedForkPrefixLength(
      parent, child, parent._canonicalRawDigests, child._canonicalRawDigests,
    );
    if (!matchedParentRawCount) continue;
    const forkedAt = child._forkRawFacts[0]?.[CODEX_FORK_RAW_FACT.TIMESTAMP] || '';
    if (matchedParentRawCount < parent._canonicalRawDigests.length
        && !codexForkPrefixCanEndAt(parent, child, matchedParentRawCount, forkedAt)) continue;

    let validLogicalOwnership = true;
    let continuationMainPresent = false;
    for (const range of child._forkLogicalRanges) {
      const start = range?.[CODEX_FORK_LOGICAL_RANGE.START_RAW_ORDINAL];
      const end = range?.[CODEX_FORK_LOGICAL_RANGE.END_RAW_ORDINAL];
      if (!Number.isSafeInteger(start)
          || !Number.isSafeInteger(end)
          || start < 0
          || end < start
          || end >= child.rawEventCount
          || codexForkSegmentForOrdinal(start, matchedParentRawCount)
            !== codexForkSegmentForOrdinal(end, matchedParentRawCount)) {
        validLogicalOwnership = false;
        break;
      }
      if (range[CODEX_FORK_LOGICAL_RANGE.PROTOCOL] === 0
          && codexForkSegmentForOrdinal(start, matchedParentRawCount) === 'continuation') {
        continuationMainPresent = true;
      }
    }
    if (!validLogicalOwnership) continue;

    child.forkStorageMode = 'materialized';
    child.forkedAt = forkedAt;
    child.forkEvidence = {
      sourceSessionId: parent.id,
      childMetadataRawId: child._forkRawFacts[0][CODEX_FORK_RAW_FACT.RAW_ID],
      embeddedParentMetadataRawId: child._forkRawFacts[1][CODEX_FORK_RAW_FACT.RAW_ID],
      parentMetadataRawId: parent._forkRawFacts[0][CODEX_FORK_RAW_FACT.RAW_ID],
      matchedParentRawCount,
    };
    child._continuationMainPresent = continuationMainPresent;
    recomputeCodexIndexedOwnedRawFacts(child);
    inferred += 1;
  }
  for (const evidence of evidenceList) {
    if (!Array.isArray(evidence._reviewMarkers)) finalizeCodexIndexedReviewMarkers(evidence);
  }
  return inferred;
}

function codexIndexedForkRelationIsCycleSafe(child, byId) {
  const visited = new Set([child.id]);
  let current = child;
  while (current?.forkedFromSessionId) {
    if (visited.has(current.forkedFromSessionId)) return false;
    visited.add(current.forkedFromSessionId);
    current = byId.get(current.forkedFromSessionId);
    if (!current) break;
  }
  return true;
}

function inferCodexIndexedEarlierBranches(evidenceList) {
  const byId = new Map(evidenceList.map((evidence) => [evidence.id, evidence]));
  const childrenByParent = new Map();
  for (const evidence of evidenceList) {
    evidence.supersededBySessionId = '';
    evidence.supersededAt = '';
    evidence.supersededReason = '';
    if (!evidence.forkedFromSessionId || evidence.primarySessionMetaKind || evidence.parentSessionId) continue;
    const children = childrenByParent.get(evidence.forkedFromSessionId) || [];
    children.push(evidence);
    childrenByParent.set(evidence.forkedFromSessionId, children);
  }
  for (const child of evidenceList) {
    if (child.forkStorageMode !== 'materialized'
        || child.primarySessionMetaKind
        || child.parentSessionId
        || !child._continuationMainPresent) continue;
    const parent = byId.get(child.forkedFromSessionId);
    const siblings = childrenByParent.get(child.forkedFromSessionId) || [];
    const forkedAtMs = Date.parse(child.forkedAt);
    if (!parent
        || siblings.length !== 1
        || siblings[0] !== child
        || !codexIndexedForkRelationIsCycleSafe(child, byId)
        || !Number.isFinite(forkedAtMs)
        || !parent._allRawTimestampsValid
        || parent._latestRawTimestampMs > forkedAtMs) continue;
    parent.supersededBySessionId = child.id;
    parent.supersededAt = child.forkedAt;
    parent.supersededReason = 'inactive_after_fork';
  }
}

function orderCodexEvidenceParentsFirst(evidenceList) {
  const uniqueById = new Map();
  for (const evidence of evidenceList) {
    if (uniqueById.has(evidence.id)) uniqueById.set(evidence.id, null);
    else uniqueById.set(evidence.id, evidence);
  }
  const ordered = [];
  const visited = new Set();
  const visiting = new Set();
  const visit = (evidence) => {
    if (visited.has(evidence) || visiting.has(evidence)) return;
    visiting.add(evidence);
    if (evidence.forkStorageMode === 'materialized') {
      const parent = uniqueById.get(evidence.forkedFromSessionId);
      if (parent) visit(parent);
    }
    visiting.delete(evidence);
    visited.add(evidence);
    ordered.push(evidence);
  };
  for (const evidence of evidenceList) visit(evidence);
  return ordered;
}

function codexMaterializedCycleEvidence(evidenceList) {
  const uniqueById = new Map();
  for (const evidence of evidenceList) {
    if (uniqueById.has(evidence.id)) uniqueById.set(evidence.id, null);
    else uniqueById.set(evidence.id, evidence);
  }
  const cycleEvidence = new Set();
  const state = new Map();
  const stack = [];
  const stackIndexes = new Map();
  const visit = (evidence) => {
    state.set(evidence, 1);
    stackIndexes.set(evidence, stack.length);
    stack.push(evidence);
    if (evidence.forkStorageMode === 'materialized') {
      const parent = uniqueById.get(evidence.forkedFromSessionId);
      if (parent && !state.has(parent)) visit(parent);
      else if (parent && state.get(parent) === 1) {
        const cycleStart = stackIndexes.get(parent);
        for (const member of stack.slice(cycleStart)) cycleEvidence.add(member);
      }
    }
    stack.pop();
    stackIndexes.delete(evidence);
    state.set(evidence, 2);
  };
  for (const evidence of evidenceList) {
    if (!state.has(evidence)) visit(evidence);
  }
  return cycleEvidence;
}

function logicalForkSegment(event, rawSegments) {
  if (!Array.isArray(event?.rawRefs) || event.rawRefs.length === 0) return '';
  const segments = new Set();
  for (const reference of event.rawRefs) {
    const segment = rawSegments.get(reference.rawId);
    if (!segment) return '';
    segments.add(segment);
  }
  return segments.size === 1 ? [...segments][0] : '';
}

function applyCodexRelationshipEvidence(session, evidence, errorFactory = sourceSnapshotChangedError) {
  for (const field of CODEX_RELATIONSHIP_FIELDS) {
    session[field] = evidence[field] === null || typeof evidence[field] !== 'object'
      ? evidence[field]
      : structuredClone(evidence[field]);
  }
  session._forkSegmentsByRawId = new Map();
  restoreCodexSubagentRawSegments(session);
  session.logicalEvents = session._logicalEvents || session.logicalEvents;
  if (evidence.forkStorageMode !== 'materialized') return session;

  const matchedParentRawCount = evidence.forkEvidence?.matchedParentRawCount;
  const expectedRawEventCount = Number.isSafeInteger(evidence.rawEventCount)
    ? evidence.rawEventCount
    : evidence.rawEvents.length;
  if (!Number.isSafeInteger(matchedParentRawCount)
      || matchedParentRawCount < 1
      || session.rawEvents.length !== expectedRawEventCount) {
    throw errorFactory();
  }
  for (let index = 0; index < session.rawEvents.length; index += 1) {
    const raw = session.rawEvents[index];
    const segment = index === 0
      ? 'fork_metadata'
      : (index <= matchedParentRawCount ? 'inherited_context' : 'continuation');
    session._forkSegmentsByRawId.set(raw.rawId, segment);
  }
  const kept = [];
  for (const event of session._logicalEvents || []) {
    const segment = logicalForkSegment(event, session._forkSegmentsByRawId);
    if (!segment) throw errorFactory();
    if (segment !== 'inherited_context') kept.push(event);
  }
  session.logicalEvents = kept;
  return session;
}

function codexRelationshipSnapshot(session) {
  const snapshot = {};
  for (const field of CODEX_RELATIONSHIP_FIELDS) {
    snapshot[field] = session[field] === null || typeof session[field] !== 'object'
      ? session[field]
      : structuredClone(session[field]);
  }
  return snapshot;
}

function codexForkSegmentRanges(session) {
  if (session.forkStorageMode !== 'materialized') return [];
  const inheritedCount = session.forkEvidence?.matchedParentRawCount;
  if (!Number.isSafeInteger(inheritedCount) || inheritedCount < 1) throw sourceSnapshotChangedError();
  return [
    { segment: 'fork_metadata', start: 0, end: 1 },
    { segment: 'inherited_context', start: 1, end: inheritedCount + 1 },
    { segment: 'continuation', start: inheritedCount + 1, end: session.rawEvents.length },
  ];
}

function hashCodexMaterializationValue(value) {
  return hashPlainValue(value);
}

function buildCodexMaterializationState(session, relationshipEvidence, sessionIndexEntry) {
  const rawSegments = codexForkSegmentRanges(session);
  const copiedPrefixCount = session.forkStorageMode === 'materialized'
    ? session.forkEvidence.matchedParentRawCount
    : 0;
  const copiedPrefixDigest = copiedPrefixCount > 0
    ? crypto.createHash('sha256').update(
      relationshipEvidence._canonicalRawDigests.slice(1, copiedPrefixCount + 1).join('\n'),
      'utf8',
    ).digest('base64url')
    : '';
  const payload = {
    sourceFile: session.sourceFile,
    rawSegments,
    copiedPrefixCount,
    copiedPrefixDigest,
    relationship: codexRelationshipSnapshot(session),
  };
  if (session._historyPlan) {
    payload.kind = 'rollout-history-v1';
    payload.historyPlan = structuredClone(session._historyPlan);
    payload.historySnapshots = structuredClone(session._historySnapshots);
  }
  const dependencyEntry = {
    role: 'primary_transcript',
    pathIdentity: session.sourceFile,
    existence: 'present',
    kind: 'file',
    policy: 'accepted_prefix',
    acceptedBytes: session.bytes,
    lineCount: session.lineCount,
    digest: session.sourceFingerprint,
    directoryEntries: [],
    evidence: {
      fileIdentity: structuredClone(session._sourceIdentity),
    },
  };
  const copiedMetadataEntry = {
    role: 'copied_session_metadata',
    pathIdentity: `session_index.jsonl#${encodeURIComponent(session.id)}`,
    existence: 'present',
    kind: 'file',
    policy: 'copied_value',
    acceptedBytes: 0,
    lineCount: 0,
    digest: hashCodexMaterializationValue({
      title: session.title,
      updatedAt: session.updatedAt,
    }),
    directoryEntries: [],
    evidence: {
      title: session.title,
      updatedAt: session.updatedAt,
      sourceEntry: sessionIndexEntry
        ? {
          title: String(sessionIndexEntry.title || ''),
          updatedAt: String(sessionIndexEntry.updatedAt || ''),
        }
        : null,
    },
  };
  const dependencyEntries = session._historySnapshots
    ? [...session._historySnapshots.map((snapshot) => ({ role: snapshot.sourceFile === session.sourceFile ? 'primary_transcript' : 'history_transcript',
      pathIdentity: snapshot.sourceFile, existence: 'present', kind: 'file', policy: 'accepted_prefix',
      acceptedBytes: snapshot.acceptedBytes, lineCount: snapshot.recordCount, digest: snapshot.digest,
      directoryEntries: [], evidence: { fileIdentity: structuredClone(snapshot.fileIdentity) } })), copiedMetadataEntry]
    : [dependencyEntry, copiedMetadataEntry];
  const dependencySetId = `codex-dependency:${hashCodexMaterializationValue(dependencyEntries)}`;
  const dependencySet = {
    schemaVersion: CODEX_MATERIALIZATION_SCHEMA_VERSION,
    id: dependencySetId,
    sourceKind: CODEX_SOURCE_KIND,
    entries: dependencyEntries,
  };
  const sourceSnapshotId = `codex-snapshot:${hashCodexMaterializationValue({
    dependencySet,
    payload,
  })}`;
  return {
    dependencySet,
    descriptor: {
      schemaVersion: CODEX_MATERIALIZATION_SCHEMA_VERSION,
      dependencySetId,
      sourceSnapshotId,
      payload,
    },
  };
}

function projectCodexCarriedSession(session, summary) {
  const projected = {
    id: String(session.id || ''),
    sourceKind: CODEX_SOURCE_KIND,
    sourceSessionId: String(session.sourceSessionId || session.id || ''),
    sourceDerivedId: String(session.sourceDerivedId || ''),
    sourceClientVersion: String(session.sourceClientVersion || ''),
    projectAssociation: String(session.projectAssociation || ''),
    title: String(session.title || ''),
    sourceFile: String(session.sourceFile || ''),
    agentNickname: String(session.agentNickname || ''),
    primarySessionMetaKind: String(session.primarySessionMetaKind || ''),
    derivedRunId: String(session.derivedRunId || ''),
    startedAt: String(session.startedAt || ''),
    updatedAt: String(session.updatedAt || ''),
    bytes: Number(session.bytes || 0),
    lineCount: Number(session.lineCount || 0),
    cwdSet: [...(session.cwdSet || [])].map(String),
    counts: { ...emptySessionCounts(), ...(session.counts || {}) },
    rawEventCount: session.rawEvents.length,
    logicalEventCount: session.logicalEvents.length,
    parentSessionId: String(session.parentSessionId || ''),
    forkedFromSessionId: String(session.forkedFromSessionId || ''),
    forkStorageMode: String(session.forkStorageMode || ''),
    forkedAt: String(session.forkedAt || ''),
    forkPointUuid: String(session.forkPointUuid || ''),
    forkContinuationState: String(session.forkContinuationState || ''),
    supersededBySessionId: String(session.supersededBySessionId || ''),
    supersededAt: String(session.supersededAt || ''),
    supersededReason: String(session.supersededReason || ''),
    parentSessionInferred: Boolean(session.parentSessionInferred),
    forkEvidence: session.forkEvidence === null ? null : structuredClone(session.forkEvidence),
    inheritedContext: session.inheritedContext === null ? null : structuredClone(session.inheritedContext),
    summary: structuredClone(summary),
  };
  for (const field of ['derivedRelationship', 'subagentToolUseId', 'spawnDepth', 'attachedThread', 'codexAgentPath', 'codexRootSessionId']) {
    if (Object.hasOwn(session, field)) {
      projected[field] = session[field] === null || typeof session[field] !== 'object'
        ? session[field]
        : structuredClone(session[field]);
    }
  }
  return projected;
}

function createCodexCatalogAccumulator() {
  const eventCounts = { main: new Map(), protocol: new Map(), raw: new Map() };
  const eventMatchFields = { main: new Map(), protocol: new Map(), raw: new Map() };
  const requestCounts = new Map();
  const addSession = (session) => {
    const eventCatalog = eventKindCatalog([session]);
    for (const layer of ['main', 'protocol', 'raw']) {
      for (const item of eventCatalog[layer]) {
        eventCounts[layer].set(item.value, (eventCounts[layer].get(item.value) || 0) + item.count);
        if (item.matchField) eventMatchFields[layer].set(item.value, item.matchField);
      }
    }
    for (const item of codeModeRequestCatalog([session])) {
      requestCounts.set(item.value, (requestCounts.get(item.value) || 0) + item.count);
    }
  };
  const finish = () => ({
    eventKinds: {
      main: eventKindOptionsFromCounts(eventCounts.main, i18n.DEFAULT_LOCALE, eventKindLabel, eventMatchFields.main),
      protocol: eventKindOptionsFromCounts(eventCounts.protocol, i18n.DEFAULT_LOCALE, eventKindLabel, eventMatchFields.protocol),
      raw: eventKindOptionsFromCounts(eventCounts.raw, i18n.DEFAULT_LOCALE, rawRecordValueLabel, eventMatchFields.raw),
    },
    codeModeRequests: [...requestCounts.entries()]
      .map(([value, count]) => ({
        value,
        label: value,
        count,
        evidence: 'declared_source',
      }))
      .sort((left, right) => comparePresentationText(left.label, right.label)
        || comparePresentationText(left.value, right.value)),
  });
  return Object.freeze({ addSession, finish });
}

function copiedSessionIndexEntry(entry) {
  return entry
    ? {
      title: String(entry.title || ''),
      updatedAt: String(entry.updatedAt || ''),
    }
    : null;
}

async function canReuseWholeSourceBackedIndex({
  previousIndex,
  candidates,
  candidateInspections,
  sessionsRoot,
  resolvedRepo,
  resolvedCodex,
  sessionIndex,
  signal,
}) {
  if (previousIndex?.sourceKind !== CODEX_SOURCE_KIND
      || !sameProjectPath(previousIndex.projectPath || previousIndex.repoRoot, projectSelection(resolvedRepo))
      || path.resolve(previousIndex.codexHome || '') !== resolvedCodex
      || !Array.isArray(previousIndex.sessions)
      || previousIndex.sessions.length !== candidates.length
      || !(previousIndex.sessionsById instanceof Map)
      || !(previousIndex.materializationDependencies instanceof Map)
      || !previousIndex.projectQueryStore
      || !previousIndex.legacyRawOwners) {
    return false;
  }
  const previousBySourceFile = new Map(
    previousIndex.sessions.map((session) => [session.sourceFile, session]),
  );
  if (previousBySourceFile.size !== candidates.length) return false;

  for (const filePath of candidates) {
    throwIfAborted(signal);
    const sourceFile = codexRolloutRelativePath(sessionsRoot, filePath);
    const indexedSession = previousBySourceFile.get(sourceFile);
    if (!indexedSession || candidateInspections.get(filePath)?.bytes !== indexedSession.bytes) {
      return false;
    }
    const dependencySet = previousIndex.materializationDependencies.get(
      indexedSession.materializationDescriptor?.dependencySetId,
    );
    const transcriptEntry = dependencySet?.entries?.[0];
    const copiedMetadataEntry = dependencySet?.entries?.[1];
    if (transcriptEntry?.role !== 'primary_transcript'
        || transcriptEntry.pathIdentity !== sourceFile
        || transcriptEntry.acceptedBytes !== indexedSession.bytes
        || copiedMetadataEntry?.role !== 'copied_session_metadata'
        || !isDeepStrictEqual(
          copiedMetadataEntry.evidence?.sourceEntry,
          copiedSessionIndexEntry(sessionIndex.get(indexedSession.id)),
        )) {
      return false;
    }
    let before;
    try {
      before = await codexRolloutStorage.acquireRolloutStat(filePath);
    } catch {
      return false;
    }
    const acceptedBytes = transcriptEntry.acceptedBytes;
    const expectedCompression = transcriptEntry.evidence?.fileIdentity?.compression;
    if ((expectedCompression && before.descriptor.compression !== expectedCompression)
        || (!expectedCompression && before.descriptor.compression !== 'none')
        || (before.descriptor.compression === 'none'
          && !sourceSizeEqualsAcceptedBytes(before.sizeBigInt, acceptedBytes))
        || !codexRolloutIdentityMatches(before.fileIdentity, transcriptEntry.evidence?.fileIdentity)) {
      return false;
    }
    let fingerprint;
    let after;
    try {
      fingerprint = await hashFilePrefix(filePath, acceptedBytes, signal);
      after = await codexRolloutStorage.acquireRolloutStat(filePath);
    } catch (error) {
      throwIfAborted(signal);
      if (!codexRolloutStorage.isAccessFailure(error)) throw error;
      return false;
    }
    if (fingerprint.bytesRead !== acceptedBytes
        || fingerprint.fingerprint !== transcriptEntry.digest
        || (after.descriptor.compression === 'none'
          && !sourceSizeEqualsAcceptedBytes(after.sizeBigInt, acceptedBytes))
        || !codexRolloutIdentityMatches(after.fileIdentity, before.fileIdentity)) {
      return false;
    }
  }
  return true;
}

function codexPhysicalFileKey(sessionsRoot, file) {
  return normalizeFsPath(path.resolve(sessionsRoot, codexRolloutStorage.logicalRolloutPath(file)));
}

function codexSelectedPhysicalFiles(candidates, historyPlans, sessionsRoot) {
  const files = new Set();
  for (const file of candidates) {
    const plan = historyPlans.get(file);
    if (plan) for (const segment of plan.segments) files.add(codexPhysicalFileKey(sessionsRoot, segment.sourceFile));
    else files.add(codexPhysicalFileKey(sessionsRoot, file));
  }
  return files;
}

// Only explicitly referenced ancestors take this path. A comparison against
// an already proven live prefix avoids building a snapshot of an unused copy.
async function inspectFrozenPrefix(file, inspection, end, sessionsRoot, signal, onDiagnostic, liveDigest) {
  const start = rolloutHistory.parseHistoryBase(inspection.historyBase);
  if (start.error) return null;
  const startOrdinal = start.base?.endOrdinalExclusive || 0;
  const sourceFile = codexRolloutRelativePath(sessionsRoot, file);
  const descriptor = await codexRolloutStorage.resolveRolloutArtifact(sessionsRoot, sourceFile, {
    compression: inspection.compression, allowArchivedHistory: true,
  });
  const initial = await codexRolloutStorage.acquireRolloutStat(descriptor);
  if (!codexRolloutIdentityMatches(initial.fileIdentity, inspection.sourceIdentity)) throw sourceSnapshotChangedError();
  const hash = crypto.createHash('sha256');
  let bytes = 0, rows = 0, lastByte = -1, valid = true;
  const stream = liveDigest && descriptor.compression === 'zstd'
    ? codexRolloutStorage.createReplicaComparisonStream(descriptor, end.endByteOffset, initial.sizeBigInt, liveDigest, signal)
    : codexRolloutStorage.createLogicalReadStream(descriptor, { signal, maxBytes: end.endByteOffset });
  stream.on('data', chunk => {
    hash.update(chunk);
    bytes += chunk.length;
    lastByte = chunk[chunk.length - 1];
  });
  try {
    await codexRolloutStorage.visitLogicalLines(stream, line => {
      const row = safeJsonParse(line);
      if (!row || row.ordinal !== startOrdinal + rows
          || (rows === 0 && (row.type !== 'session_meta' || row.payload?.history_mode !== 'paginated'
            || row.payload.id !== inspection.leadingSessionId
            || !isDeepStrictEqual(rolloutHistory.parseHistoryBase(row.payload.history_base), start)))) {
        valid = false;
        return false;
      }
      rows++;
    }, { signal, onInvalidUtf8() { valid = false; } });
  } catch (error) {
    if (error.code !== codexRolloutStorage.CODEX_ROLLOUT_STORAGE_INVALID
        || descriptor.compression !== 'zstd') throw error;
    onDiagnostic({ code: error.code, path: sourceFile, message: error.message });
    valid = false;
  }
  const after = await codexRolloutStorage.acquireRolloutStat(descriptor);
  if (initial.mtimeNs !== after.mtimeNs || initial.sizeBigInt !== after.sizeBigInt
      || !codexRolloutIdentityMatches(initial.fileIdentity, after.fileIdentity)) throw sourceSnapshotChangedError();
  if (!valid || !rows || bytes !== end.endByteOffset || lastByte !== 10
      || startOrdinal + rows !== end.endOrdinalExclusive) return null;
  return { sourceFile, base: start.base, acceptedBytes: bytes, digest: hash.digest('base64url'),
    fileIdentity: initial.fileIdentity, compression: descriptor.compression };
}

async function inspectReplicaHeader(file, sessionsRoot, signal) {
  const sourceFile = codexRolloutRelativePath(sessionsRoot, file);
  const compression = codexRolloutStorage.compressionForArtifact(file);
  const descriptor = await codexRolloutStorage.resolveRolloutArtifact(sessionsRoot, sourceFile,
    { allowArchivedHistory: true, compression });
  const before = await codexRolloutStorage.acquireRolloutStat(descriptor);
  const line = await codexRolloutStorage.readReplicaHeader(descriptor, signal);
  const after = await codexRolloutStorage.acquireRolloutStat(descriptor);
  if (!codexRolloutIdentityMatches(before.fileIdentity, after.fileIdentity)
      || before.sizeBigInt !== after.sizeBigInt || before.mtimeNs !== after.mtimeNs) throw sourceSnapshotChangedError();
  const row = line && safeJsonParse(line);
  const expectedOwner = rolloutHistory.parseRolloutArtifactIdentity(file).threadId;
  const owner = row?.type === 'session_meta' ? row.payload?.id : null;
  if (typeof owner !== 'string' || owner.length !== expectedOwner.length || owner.toLowerCase() !== expectedOwner) return null;
  const { base, error } = rolloutHistory.parseHistoryBase(row.payload.history_base);
  return { leadingSessionId: owner, compression, sourceIdentity: before.fileIdentity,
    historyBase: error ? {} : base && { thread_id: base.rolloutId, end_byte_offset: base.endByteOffset,
      end_ordinal_exclusive: base.endOrdinalExclusive } };
}

async function admitArchivedHistoryDependencies(candidateIds, inspections, discoveredFiles, sessionsRoot, signal, onDiagnostic,
  onAccessFailure, unreadableFiles) {
  const active = new Map();
  for (const file of discoveredFiles) {
    const id = rolloutHistory.parseRolloutArtifactIdentity(file)?.rolloutId;
    if (id) active.set(id, active.has(id) ? null : file);
  }
  const roots = [...inspections].filter(([file, inspected]) => inspected.historyBase
    && candidateIds.has(inspected.leadingSessionId || codexSessionIdFromFilePath(file))).map(([file]) => file);
  const choices = new Map();
  const dependencyOnly = new Set();
  let inspectedArchiveCount = 0;
  if (!roots.length) return { choices, dependencyOnly, inspectedArchiveCount };
  const archived = new Map();
  const archivedRoot = path.resolve(sessionsRoot, '..', 'archived_sessions');
  const archivedFiles = await collectJsonlFiles(archivedRoot, { signal, onDiagnostic,
    // Codex creates this folder only when the first Session is archived.
    onAccessFailure: (error, dir, details) => {
      if (error.code !== 'ENOENT' || dir !== archivedRoot) onAccessFailure(error, dir, details);
    } });
  for (const file of archivedFiles) {
    const id = rolloutHistory.parseRolloutArtifactIdentity(file)?.rolloutId;
    if (id) archived.set(id, archived.has(id) ? null : file);
  }
  const headers = new Map();
  async function readHeader(file) {
    if (!headers.has(file)) {
      try {
        const unreadable = unreadableFiles?.get(codexPhysicalFileKey(sessionsRoot, file));
        if (unreadable) throw unreadable;
        headers.set(file, await inspectReplicaHeader(file, sessionsRoot, signal));
        if (headers.get(file) && isPathInsideOrSame(file, archivedRoot)) inspectedArchiveCount++;
      } catch (error) {
        if (!codexRolloutStorage.isStorageFailure(error)) throw error;
        onDiagnostic({ code: error.code, path: file, message: error.message });
        onAccessFailure(error, file);
        headers.set(file, null);
      }
    }
    return headers.get(file);
  }
  const byBoundary = new Map();
  const visited = new Set();
  // Multi-source BFS processes each file at its shortest reachable depth.
  // Independent heads retain their own depth budget.
  const pending = roots.map(file => ({ file, depth: 1 }));
  for (let cursor = 0; cursor < pending.length; cursor++) {
    throwIfAborted(signal);
    const { file: childFile, depth } = pending[cursor];
    if (visited.has(childFile)) continue;
    visited.add(childFile);
    const child = inspections.get(childFile) || headers.get(childFile);
    const end = rolloutHistory.parseHistoryBase(child?.historyBase).base;
    if (!end) continue;
    const id = end.rolloutId;
    const live = active.get(id);
    const copy = archived.get(id);
    const childSource = codexRolloutRelativePath(sessionsRoot, childFile);
    if (depth >= rolloutHistory.MAX_ARTIFACTS_PER_HISTORY) {
      choices.set(childSource, { error: 'CODEX_HISTORY_CHAIN_CAPACITY_EXCEEDED' });
      continue;
    }
    if (copy === null || live === null) {
      choices.set(childSource, { error: 'CODEX_HISTORY_ARTIFACT_ID_AMBIGUOUS' });
      continue;
    }
    if (!copy) {
      if (live) pending.push({ file: live, depth: depth + 1 });
      continue;
    }
    const archiveHeader = await readHeader(copy);
    if (!archiveHeader) {
      choices.set(childSource, { error: 'CODEX_HISTORY_OWNER_CONFLICT' });
      continue;
    }
    if (!live) inspections.set(copy, archiveHeader);
    const inspected = inspections.get(live);
    const liveHeader = live && (inspected || await readHeader(live));
    if (live && (!liveHeader || liveHeader.leadingSessionId?.toLowerCase() !== rolloutHistory.parseRolloutArtifactIdentity(live).threadId
        || archiveHeader.leadingSessionId !== liveHeader.leadingSessionId)) {
      choices.set(childSource, { error: 'CODEX_HISTORY_OWNER_CONFLICT' });
      continue;
    }
    const key = [id, end.endByteOffset, end.endOrdinalExclusive].join('/');
    if (!byBoundary.has(key)) {
      const provePrefix = (file, header, liveDigest) => inspectFrozenPrefix(file, header, end, sessionsRoot, signal, onDiagnostic, liveDigest)
        .catch((error) => { onAccessFailure(error, file); throw error; });
      try {
        const liveProof = inspected && await provePrefix(live, inspected);
        const archiveProof = await provePrefix(copy, archiveHeader, liveProof?.digest);
        const choice = liveProof && archiveProof && liveProof.digest !== archiveProof.digest
          ? { error: 'CODEX_HISTORY_BASE_AMBIGUOUS' }
          : liveProof || archiveProof || { error: 'CODEX_HISTORY_BOUNDARY_INVALID' };
        if (live && !inspected && archiveProof) {
          // The failed live file contributes only independently verified owner
          // evidence. Only this edge can clear its unreadable-identity guard.
          inspections.set(copy, archiveHeader);
          choice.replacesUnreadableLive = true;
        }
        byBoundary.set(key, choice);
      } catch (error) {
        if (error.code !== 'CODEX_HISTORY_BASE_AMBIGUOUS') {
          if (!codexRolloutStorage.isStorageFailure(error)) throw error;
          onDiagnostic({ code: error.code, path: childSource, message: error.message });
        }
        byBoundary.set(key, { error: 'CODEX_HISTORY_BASE_AMBIGUOUS' });
      }
    }
    const choice = byBoundary.get(key);
    choices.set(childSource, choice);
    if (!choice.error) {
      const selected = live && choice.sourceFile === codexRolloutRelativePath(sessionsRoot, live) ? live : copy;
      pending.push({ file: selected, depth: depth + 1 });
    }
  }
  // Archived ancestors reached exclusively through a replacement's own base
  // belong to that prefix. They must not create independent filesystem heads
  // or disconnect the owner's original active graph.
  const nominal = new Set(roots);
  for (const file of nominal) {
    const parent = rolloutHistory.parseHistoryBase(inspections.get(file)?.historyBase).base?.rolloutId;
    const next = active.has(parent) ? active.get(parent) : archived.get(parent);
    if (next && inspections.has(next)) nominal.add(next);
  }
  for (const copy of headers.keys()) {
    if (inspections.has(copy) && isPathInsideOrSame(copy, archivedRoot) && !nominal.has(copy)) dependencyOnly.add(copy);
  }
  return { choices, dependencyOnly, inspectedArchiveCount };
}

// An unresolved history may rest on a rollout or pointer that could not be read.
// Its absence is then no evidence that the Session was removed.
function reportUnverifiedHistories(files, inspections, unreadPointers, onAccessFailure) {
  const unreadThreads = new Set();
  const unreadRollouts = new Set();
  let incompleteListing = false;
  for (const { path: file, directory } of onAccessFailure.failures) {
    const identity = directory ? null : rolloutHistory.parseRolloutArtifactIdentity(file);
    incompleteListing ||= directory;
    if (identity) { unreadThreads.add(identity.threadId); unreadRollouts.add(identity.rolloutId); }
  }
  if (!unreadPointers.size && !incompleteListing && !unreadRollouts.size) return;
  const inspectedRollouts = new Map([...inspections.keys()].map((file) => [
    rolloutHistory.parseRolloutArtifactIdentity(file)?.rolloutId, file]));
  const reachesUnread = (head) => {
    const seen = new Set();
    for (let file = head; file && !seen.has(file);) {
      seen.add(file);
      const parent = rolloutHistory.parseHistoryBase(inspections.get(file)?.historyBase).base?.rolloutId;
      if (!parent) return false;
      if (unreadRollouts.has(parent)) return true;
      file = inspectedRollouts.get(parent);
      if (!file) return incompleteListing;
    }
    return false;
  };
  for (const file of files) {
    const threadId = String(inspections.get(file)?.leadingSessionId || codexSessionIdFromFilePath(file)).toLowerCase();
    const unreadPath = unreadPointers.get(threadId);
    if (unreadPath || unreadThreads.has(threadId) || reachesUnread(file)) onAccessFailure.unverified(file, { unreadPath });
  }
}

async function prepareCodexHistoryCandidates(candidates, inspections, discoveredFiles, sessionsRoot, codexHome, signal, onDiagnostic, currentPathsOverride,
  onAccessFailure, unreadableFiles) {
  const candidateIds = new Set(candidates.map((file) => inspections.get(file)?.leadingSessionId || codexSessionIdFromFilePath(file)));
  const unreadableByOwner = new Map();
  const uninspectedRolloutIds = new Set();
  for (const file of discoveredFiles) {
    if (inspections.has(file)) continue;
    const identity = rolloutHistory.parseRolloutArtifactIdentity(file);
    if (!identity) continue;
    if (!unreadableByOwner.has(identity.threadId)) unreadableByOwner.set(identity.threadId, new Set());
    unreadableByOwner.get(identity.threadId).add(identity.rolloutId);
    uninspectedRolloutIds.add(identity.rolloutId);
  }
  const { choices: frozenPrefixes, dependencyOnly, inspectedArchiveCount } = await admitArchivedHistoryDependencies(
    candidateIds, inspections, discoveredFiles, sessionsRoot, signal, onDiagnostic, onAccessFailure, unreadableFiles);
  const nodes = [...inspections].map(([file, inspection]) => ({ sourceFile: codexRolloutRelativePath(sessionsRoot, file),
    sessionId: inspection.leadingSessionId || codexSessionIdFromFilePath(file), historyBase: inspection.historyBase,
    paginated: inspection.paginated, bytes: inspection.bytes, dependencyOnly: dependencyOnly.has(file) }));
  const physicalFiles = new Map([...inspections.keys()].map((file) => [codexRolloutRelativePath(sessionsRoot, file), file]));
  const groups = new Map();
  for (const node of nodes) {
    if (node.dependencyOnly) continue;
    const group = groups.get(node.sessionId) || [];
    group.push(node); groups.set(node.sessionId, group);
  }
  const historyCandidateIds = new Set([...candidateIds].filter((id) => {
    const group = groups.get(id) || [];
    return group.length > 1 || group.some((node) => node.historyBase != null
      || rolloutHistory.parseRolloutArtifactIdentity(node.sourceFile)?.rolloutId !== id
        && rolloutHistory.parseRolloutArtifactIdentity(node.sourceFile));
  }));
  // A lone paginated root can outlive its replacement. Check its pointer
  // without imposing history-chain parsing on the standalone file.
  const affectedIds = [...candidateIds].filter((id) => historyCandidateIds.has(id) || unreadableByOwner.has(id.toLowerCase())
    || groups.get(id)?.some((node) => node.paginated && rolloutHistory.parseRolloutArtifactIdentity(node.sourceFile)));
  if (!affectedIds.length) return new Map();
  const pointer = currentPathsOverride ? { currentPaths: currentPathsOverride, diagnostics: [], evidence: {
    kind: 'codex-current-rollout-v1', status: 'test-override', entries: affectedIds.map((sessionId) => ({ sessionId,
      rolloutPath: currentPathsOverride.get(sessionId) || null, status: currentPathsOverride.has(sessionId) ? 'valid' : 'absent' })) } }
    : await readCurrentRolloutPaths({ codexHome, sessionsRoot, signal, sessionIds: affectedIds });
  for (const diagnostic of pointer.diagnostics) onDiagnostic(diagnostic);
  const resolved = rolloutHistory.resolveRolloutHistoryPlans(nodes, { currentPaths: pointer.currentPaths, sessionsRoot, frozenPrefixes });
  const plans = new Map();
  plans.frozenPrefixes = frozenPrefixes;
  const confirmedSingleFiles = new Set();
  plans.archivedDependencyFileCount = inspectedArchiveCount;
  const invalidHints = new Set(pointer.evidence.entries.filter((entry) => entry.status === 'invalid').map((entry) => entry.sessionId));
  const affectedSet = new Set(affectedIds);
  const unreadPointers = new Map();
  for (const { sessionId, code, sourceFile } of resolved.diagnostics) {
    if (!affectedSet.has(sessionId)) continue;
    onDiagnostic({ code, path: sourceFile, message: 'The explicit Codex rollout history could not be resolved completely.' });
    // Only a choice between competing histories requires a pointer.
    const id = sessionId.toLowerCase();
    if (pointer.accessFailures?.has(id) && (code === 'CODEX_HISTORY_HEAD_AMBIGUOUS' || code === 'CODEX_HISTORY_DISCONNECTED')) {
      unreadPointers.set(id, pointer.accessFailures.get(id));
    }
  }
  for (const plan of resolved.plans) {
    if (!affectedSet.has(plan.sessionId) || invalidHints.has(plan.sessionId)) continue;
    // Only a proven same-owner replacement for a particular frozen edge can
    // account for its failed live file. Other unreadable heads stay unresolved.
    const recovered = new Set();
    for (let i = 1; i < plan.segments.length; i++) {
      const choice = frozenPrefixes.get(plan.segments[i].sourceFile);
      const parent = plan.segments[i - 1];
      if (choice?.replacesUnreadableLive && choice.sourceFile === parent.sourceFile) recovered.add(parent.rolloutId);
    }
    const unreadable = unreadableByOwner.get(plan.sessionId.toLowerCase());
    if (plan.headSelection === 'filesystem-inferred' && unreadable && [...unreadable].some(id => !recovered.has(id))) continue;
    const ambiguousSegment = uninspectedRolloutIds.size
      ? plan.segments.find((segment) => uninspectedRolloutIds.has(segment.rolloutId) && !recovered.has(segment.rolloutId))
      : undefined;
    if (ambiguousSegment) {
      onDiagnostic({ code: 'CODEX_HISTORY_ARTIFACT_ID_AMBIGUOUS', path: ambiguousSegment.sourceFile,
        message: 'An unreadable Codex artifact shares the rollout identity of the selected history segment.' });
      continue;
    }
    // Archives are source dependencies, never standalone current-session heads.
    // Keep the same artifact available to another valid child's prefix chain.
    const headFile = physicalFiles.get(plan.headSourceFile);
    if (!headFile || !isPathInsideOrSame(headFile, sessionsRoot)) {
      onDiagnostic({ code: 'CODEX_HISTORY_STANDALONE_HEAD_UNAVAILABLE', path: plan.headSourceFile,
        message: 'The inferred current history head is archived; its logical session is excluded while explicit dependent histories remain available.' });
      continue;
    }
    if (plan.headSelection === 'filesystem-inferred') onDiagnostic({ code: 'CODEX_HISTORY_HEAD_INFERRED', path: plan.headSourceFile,
      message: 'A unique filesystem history head was inferred; the current rollout database pointer is unavailable.' });
    // Standalone files with a resolved head still use the ordinary parser.
    if (!historyCandidateIds.has(plan.sessionId)) {
      confirmedSingleFiles.add(headFile);
      continue;
    }
    const entry = pointer.evidence.entries.find((entry) => entry.sessionId === plan.sessionId);
    plan.currentPointer = { kind: pointer.evidence.kind, status: entry?.status === 'unavailable' ? 'unavailable' : pointer.evidence.status,
      sourceFile: pointer.evidence.sourceFile || '',
      entry: entry?.status === 'unavailable' ? null : structuredClone(entry || null) };
    plans.set(headFile, plan);
  }
  const sessionIdFor = (file) => inspections.get(file)?.leadingSessionId || codexSessionIdFromFilePath(file);
  const remainingCandidates = candidates.filter((file) => confirmedSingleFiles.has(file) || !affectedSet.has(sessionIdFor(file)));
  const resolvedIds = new Set([...remainingCandidates.map(sessionIdFor), ...[...plans.values()].map((plan) => plan.sessionId)]);
  reportUnverifiedHistories(candidates.filter((file) => !resolvedIds.has(sessionIdFor(file))), inspections,
    unreadPointers, onAccessFailure);
  candidates.splice(0, candidates.length, ...remainingCandidates, ...plans.keys());
  return plans;
}

async function buildIndex({
  repoRoot,
  codexHome,
  onProgress,
  signal,
  onDiagnostic: observeDiagnostic,
  previousIndex = null,
  retainFullSourceRecordsForTests = false,
  beforeSourceSnapshotVerificationForTests = null,
  cacheObservationForTests = false,
  currentRolloutPathsForTests = null,
  onAccessFailure: notifyAccessFailure,
  ...pathOptions
}) {
  const sourceDiagnostics = createSourceDiagnostics();
  const onDiagnostic = (diagnostic) => {
    sourceDiagnostics.add(diagnostic);
    observeDiagnostic?.(diagnostic);
  };
  const context = createProjectPathContext({ ...pathOptions, sourceKind: CODEX_SOURCE_KIND, sourceHome: codexHome });
  const resolvedRepo = projectSelection(repoRoot, undefined, pathOptions.projectPathSemantics).path;
  if (previousIndex?.projectPathContext !== context.serialized) previousIndex = null;
  const resolvedCodex = path.resolve(codexHome);
  const sessionsRoot = path.join(resolvedCodex, 'sessions');
  const startedAt = Date.now();
  throwIfAborted(signal);
  emitProgress(onProgress, {
    phase: 'scanning',
    repoRoot: resolvedRepo,
    filesTotal: 0,
    filesScanned: 0,
    candidateFileCount: 0,
    skippedFileCount: 0,
    unknownFileCount: 0,
    indexedFileCount: 0,
    indexedBytes: 0,
    elapsedMs: 0,
  });
  const onAccessFailure = rolloutAccessReporter(sessionsRoot, notifyAccessFailure);
  const sessionIndex = await readSessionIndex(resolvedCodex, onDiagnostic);
  const files = await collectJsonlFiles(sessionsRoot, { signal, onDiagnostic, onAccessFailure });
  const candidates = [];
  const candidateInspections = new Map();
  let skippedFileCount = 0;
  let unknownFileCount = 0;
  let candidateBytes = 0;
  let filesScanned = 0;

  emitProgress(onProgress, {
    phase: 'selecting',
    repoRoot: resolvedRepo,
    filesTotal: files.length,
    filesScanned: 0,
    candidateFileCount: 0,
    skippedFileCount,
    unknownFileCount,
    indexedFileCount: 0,
    indexedBytes: 0,
    elapsedMs: Date.now() - startedAt,
  });

  for (const filePath of files) {
    throwIfAborted(signal);
    let inspected;
    try {
      inspected = await inspectSessionFile(filePath, { repoRoot: resolvedRepo, signal, projectPathContext: context.serialized });
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      if (!codexRolloutStorage.isStorageFailure(error)) throw error;
      onAccessFailure(error, filePath);
      unknownFileCount += 1;
      onDiagnostic?.({ code: error.code || 'SOURCE_ARTIFACT_UNREADABLE', path: filePath, message: error.message });
      continue;
    }
    candidateInspections.set(filePath, inspected);
    const hasCwd = inspected.cwdSet.size > 0;
    const matchesRepo = [...inspected.cwdSet].some((cwd) => projectPathContains(projectPathFor(cwd, context, filePath, onDiagnostic), projectSelection(resolvedRepo)));
    if (matchesRepo) {
      candidates.push(filePath);
      candidateBytes += inspected.bytes;
    } else if (!hasCwd) {
      unknownFileCount += 1;
    } else {
      skippedFileCount += 1;
    }
    filesScanned += 1;
    emitProgress(onProgress, {
      phase: 'selecting',
      repoRoot: resolvedRepo,
      filesTotal: files.length,
      filesScanned,
      candidateFileCount: candidates.length,
      skippedFileCount,
      unknownFileCount,
      indexedFileCount: 0,
      indexedBytes: 0,
      candidateBytes,
      elapsedMs: Date.now() - startedAt,
    });
  }

  const sessions = [];
  const historyPlans = await prepareCodexHistoryCandidates(candidates, candidateInspections, files, sessionsRoot,
    resolvedCodex, signal, onDiagnostic, currentRolloutPathsForTests, onAccessFailure);
  const selectedPhysicalFileCount = codexSelectedPhysicalFiles(candidates, historyPlans, sessionsRoot).size;
  const discoveredPhysicalFileCount = files.length + (historyPlans.archivedDependencyFileCount || 0);
  const sessionsById = new Map();
  let logicalEventCount = 0;
  let rawEventCount = 0;
  let indexedFileCount = 0;
  const indexedPhysicalFiles = new Set();
  let reusedFileCount = 0;
  let parsedBytes = 0;
  const canReusePrevious = previousIndex
    && Array.isArray(previousIndex.sessions)
    && sameProjectPath(previousIndex.projectPath || previousIndex.repoRoot, projectSelection(resolvedRepo))
    && path.resolve(previousIndex.codexHome || '') === resolvedCodex;
  const previousSessionsBySource = canReusePrevious
    ? new Map(previousIndex.sessions.map((session) => [session.sourceFile, session]))
    : new Map();
  const canonicalDigestFilePaths = materializedForkDigestFilePaths(candidates, candidateInspections);

  emitProgress(onProgress, {
    phase: 'parsing',
    repoRoot: resolvedRepo,
    filesTotal: discoveredPhysicalFileCount,
    filesScanned: discoveredPhysicalFileCount,
    candidateFileCount: selectedPhysicalFileCount,
    skippedFileCount,
    unknownFileCount,
    indexedFileCount,
    indexedBytes: 0,
    candidateBytes,
    elapsedMs: Date.now() - startedAt,
  });

  for (const filePath of candidates) {
    throwIfAborted(signal);
    const relFile = codexRolloutRelativePath(sessionsRoot, filePath);
    const previousSession = historyPlans.has(filePath) ? null : previousSessionsBySource.get(relFile);
    const currentStat = previousSession
      ? await codexRolloutStorage.acquireRolloutStat(filePath)
      : null;
    const requiresCanonicalRawDigests = canonicalDigestFilePaths.has(filePath);
    const statReusable = previousSession
      && !cacheObservationForTests
      && hasExpectedSourceIdentityShape(previousSession._sourceIdentity)
      && codexRolloutIdentityMatches(currentStat.fileIdentity, previousSession._sourceIdentity)
      && (currentStat.descriptor.compression === 'zstd'
        || sourceSizeEqualsAcceptedBytes(currentStat.sizeBigInt, previousSession.bytes))
      && previousSession.sourceUpdatedAt === safeIso(currentStat.mtime)
      && typeof previousSession.sourceFingerprint === 'string'
      && previousSession.sourceFingerprint.length > 0
      && isReusableCompactSession(previousSession)
      && (!requiresCanonicalRawDigests || hasCanonicalRawDigests(previousSession));
    let reusable = false;
    if (statReusable) {
      const acceptedBytes = previousSession.bytes;
      const currentSource = await hashFilePrefix(filePath, acceptedBytes, signal);
      const verifiedStat = await codexRolloutStorage.acquireRolloutStat(filePath);
      reusable = currentSource.bytesRead === acceptedBytes
        && currentSource.fingerprint === previousSession.sourceFingerprint
        && sameSourceStat(currentStat, verifiedStat)
        && codexRolloutIdentityMatches(currentStat.fileIdentity, verifiedStat.fileIdentity);
    }
    let session;
    if (reusable) {
      session = {
        ...previousSession,
        parentSessionId: previousSession.parentSessionInferred ? '' : previousSession.parentSessionId,
        parentSessionInferred: false,
        _logicalEvents: previousSession._logicalEvents || previousSession.logicalEvents,
      };
      reusedFileCount += 1;
    } else {
      const parse = historyPlans.has(filePath)
        ? (file, relative, repo, abort, opts) => parseSessionHistory(historyPlans.get(file), sessionsRoot, repo, abort, { ...opts, frozenPrefixes: historyPlans.frozenPrefixes })
        : parseSessionFile;
      try {
      session = await parse(filePath, relFile, resolvedRepo, signal, {
        projectPathContext: context.serialized,
        canonicalRawDigests: requiresCanonicalRawDigests,
        retainFullSourceRecordsForTests,
        acceptedLogicalBytes: codexRolloutStorage.compressionForArtifact(filePath) === 'zstd'
          ? candidateInspections.get(filePath)?.bytes
          : undefined,
        beforeSourceSnapshotVerificationForTests,
        captureCacheObservationSeeds: cacheObservationForTests,
      });
      } catch (error) {
        if (error.code !== codexRolloutStorage.CODEX_ROLLOUT_RECORD_TOO_LARGE
            && (!historyPlans.has(filePath) || !String(error.code || '').startsWith('CODEX_HISTORY_'))) throw error;
        onDiagnostic({ code: error.code, path: error.sourceFile ?? relFile, message: error.message });
        unknownFileCount += 1;
        continue;
      }
    }
    const selectedPlan = historyPlans.get(filePath);
    if (selectedPlan) for (const segment of selectedPlan.segments) indexedPhysicalFiles.add(codexPhysicalFileKey(sessionsRoot, segment.sourceFile));
    else indexedPhysicalFiles.add(codexPhysicalFileKey(sessionsRoot, filePath));
    indexedFileCount = indexedPhysicalFiles.size;
    parsedBytes += session.bytes;
    if (session.matchesRepo) {
      sessions.push(session);
      sessionsById.set(session.id, session);
      logicalEventCount += (session._logicalEvents || session.logicalEvents).length;
      rawEventCount += session.rawEvents.length;
    }
    emitProgress(onProgress, {
      phase: 'parsing',
      repoRoot: resolvedRepo,
      filesTotal: discoveredPhysicalFileCount,
      filesScanned: discoveredPhysicalFileCount,
      candidateFileCount: selectedPhysicalFileCount,
      skippedFileCount,
      unknownFileCount,
      indexedFileCount,
      reusedFileCount,
      indexedBytes: parsedBytes,
      candidateBytes,
      sessionCount: sessions.length,
      eventCount: logicalEventCount,
      rawEventCount,
      elapsedMs: Date.now() - startedAt,
    });
  }

  throwIfAborted(signal);
  inferCodexMaterializedForks(sessions);
  // The resident reader learns the prefix after compaction. Re-open only
  // affected, snapshot-bound rollouts. Leave _logicalEvents intact so losing
  // the parent on a warm refresh also withdraws the previous fork evidence.
  for (const session of sessions) {
    const prefix = forkToolPrefix(session, session);
    const previous = previousSessionsBySource.get(session.sourceFile);
    const reused = previous && previous._logicalEvents === session._logicalEvents;
    const previousPrefix = reused ? forkToolPrefix(session, previous) : 0;
    if (!prefix && !previousPrefix) continue;
    if (prefix === previousPrefix) {
      session.logicalEvents = previous.logicalEvents;
      continue;
    }
    const original = session.rawEvents[0].parsed ? session : await readCodexRolloutPrefix(
      session.sourceAbsFile, session.sourceFile, resolvedRepo, signal, {
        projectPathContext: context.serialized,
        acceptedSourceSnapshot: { acceptedBytes: session.bytes, digest: session.sourceFingerprint,
          fileIdentity: session._sourceIdentity, compression: session._sourceCompression },
      });
    if (prefix) session.logicalEvents = sessionLogicalEvents(original, prefix);
    session.shell = recordedSessionShell({ rawEvents: original.rawEvents, _logicalEvents: session.logicalEvents });
  }
  // A descendant needs the parent's final preview even if an intermediate
  // session has only messages. The original grouping remains available for
  // copies ending inside a parent's inherited range.
  const forks = sessions.filter(session => session.forkStorageMode === 'materialized');
  for (const session of orderCodexEvidenceParentsFirst(forks)) {
    const parent = sessionsById.get(session.forkedFromSessionId);
    if (parent?.forkStorageMode !== 'materialized') continue;
    session.inheritedContext = materializedForkInheritedContext(parent, session.forkEvidence.matchedParentRawCount);
  }
  const lineageBuilder = createTurnLineageBuilder();
  const configurationBuilder = createConfigurationBuilder();
  for (const session of sessions) {
    throwIfAborted(signal);
    finalizeSession(session, sessionIndex.get(session.id));
    lineageBuilder.addSession(session);
    configurationBuilder.addSession(session);
    if (cacheObservationForTests) finalizeCapturedCodexCacheObservation(session);
  }
  throwIfAborted(signal);
  inferReviewParentSessions(sessions);
  throwIfAborted(signal);
  inferEarlierBranches(sessions);
  logicalEventCount = sessions.reduce((sum, session) => sum + session.logicalEvents.length, 0);
  rawEventCount = sessions.reduce((sum, session) => sum + session.rawEvents.length, 0);
  sessions.sort((a, b) => String(b.updatedAt || b.startedAt).localeCompare(String(a.updatedAt || a.startedAt)));
  emitProgress(onProgress, {
    phase: 'complete',
    repoRoot: resolvedRepo,
    filesTotal: discoveredPhysicalFileCount,
    filesScanned: discoveredPhysicalFileCount,
    candidateFileCount: selectedPhysicalFileCount,
    skippedFileCount,
    unknownFileCount,
    indexedFileCount,
    reusedFileCount,
    indexedBytes: parsedBytes,
    candidateBytes,
    sessionCount: sessions.length,
    eventCount: logicalEventCount,
    rawEventCount,
    elapsedMs: Date.now() - startedAt,
  });
  return {
    ...projectContextIndexFields(context, resolvedRepo),
    sourceKind: CODEX_SOURCE_KIND,
    sourceHome: resolvedCodex,
    sourceRoot: sessionsRoot,
    repoRoot: resolvedRepo,
    codexHome: resolvedCodex,
    sessionsRoot,
    generatedAt: new Date().toISOString(),
    sessions,
    sessionsById,
    legacyRawOwners: buildCodexLegacyRawOwnerIndex(sessions),
    codexTurnLineage: lineageBuilder.finish(),
    codexConfiguration: configurationBuilder.finish(),
    sourceDiagnostics: sourceDiagnostics.summary,
    eventKinds: eventKindCatalog(sessions),
    codeModeRequests: codeModeRequestCatalog(sessions),
    totals: {
      fileCount: files.length,
      candidateFileCount: selectedPhysicalFileCount,
      indexedFileCount,
      reusedFileCount,
      skippedFileCount,
      unknownFileCount,
      sessionCount: sessions.length,
      eventCount: logicalEventCount,
      rawEventCount,
      indexedBytes: sessions.reduce((sum, session) => sum + session.bytes, 0),
      candidateBytes,
    },
  };
}

function buildSourceBackedIndex(options) {
  return retryWithoutUnreadableFiles(options, buildSourceBackedIndexOnce);
}

async function buildSourceBackedIndexOnce({
  repoRoot,
  codexHome,
  onProgress,
  signal,
  onDiagnostic: observeDiagnostic,
  onAccessFailure: notifyAccessFailure,
  unreadableFiles,
  previousIndex = null,
  beforeSourceSnapshotVerificationForTests = null,
  beforeRelationshipInferenceForTests = null,
  forceFullRelationshipPassForTests = false,
  onRelationshipCandidateModeForTests = null,
  onTransientMemorySample = null,
  legacyRawOwnerPolicyForTests = undefined,
  onLegacyRawCapacity = null,
  currentRolloutPathsForTests = null,
  ...pathOptions
}) {
  const sourceDiagnostics = createSourceDiagnostics();
  const onDiagnostic = (diagnostic) => {
    sourceDiagnostics.add(diagnostic);
    observeDiagnostic?.(diagnostic);
  };
  const context = createProjectPathContext({ ...pathOptions, sourceKind: CODEX_SOURCE_KIND, sourceHome: codexHome });
  const resolvedRepo = projectSelection(repoRoot, undefined, pathOptions.projectPathSemantics).path;
  if (previousIndex?.projectPathContext !== context.serialized) previousIndex = null;
  const resolvedCodex = path.resolve(codexHome);
  const sessionsRoot = path.join(resolvedCodex, 'sessions');
  const startedAt = Date.now();
  throwIfAborted(signal);
  emitProgress(onProgress, {
    phase: 'scanning',
    repoRoot: resolvedRepo,
    filesTotal: 0,
    filesScanned: 0,
    candidateFileCount: 0,
    skippedFileCount: 0,
    unknownFileCount: 0,
    indexedFileCount: 0,
    indexedBytes: 0,
    elapsedMs: 0,
  });
  const onAccessFailure = rolloutAccessReporter(sessionsRoot, notifyAccessFailure);
  const sessionIndex = await readSessionIndex(resolvedCodex, onDiagnostic);
  const files = await collectJsonlFiles(sessionsRoot, { signal, onDiagnostic, onAccessFailure });
  const candidates = [];
  const candidateInspections = new Map();
  let skippedFileCount = 0;
  let unknownFileCount = 0;
  let candidateBytes = 0;
  let filesScanned = 0;

  emitProgress(onProgress, {
    phase: 'selecting',
    repoRoot: resolvedRepo,
    filesTotal: files.length,
    filesScanned: 0,
    candidateFileCount: 0,
    skippedFileCount,
    unknownFileCount,
    indexedFileCount: 0,
    indexedBytes: 0,
    elapsedMs: Date.now() - startedAt,
  });
  for (const filePath of files) {
    throwIfAborted(signal);
    let inspected;
    try {
      const unreadable = unreadableFiles?.get(codexPhysicalFileKey(sessionsRoot, filePath));
      if (unreadable) throw unreadable;
      inspected = await inspectSessionFile(filePath, { repoRoot: resolvedRepo, signal, projectPathContext: context.serialized });
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      if (!codexRolloutStorage.isStorageFailure(error)) throw error;
      onAccessFailure(error, filePath);
      unknownFileCount += 1;
      onDiagnostic?.({ code: error.code || 'SOURCE_ARTIFACT_UNREADABLE', path: filePath, message: error.message });
      continue;
    }
    candidateInspections.set(filePath, inspected);
    const hasCwd = inspected.cwdSet.size > 0;
    const matchesRepo = [...inspected.cwdSet].some((cwd) => projectPathContains(projectPathFor(cwd, context, filePath, onDiagnostic), projectSelection(resolvedRepo)));
    if (matchesRepo) {
      candidates.push(filePath);
      candidateBytes += inspected.bytes;
    } else if (!hasCwd) {
      unknownFileCount += 1;
    } else {
      skippedFileCount += 1;
    }
    filesScanned += 1;
    emitProgress(onProgress, {
      phase: 'selecting',
      repoRoot: resolvedRepo,
      filesTotal: files.length,
      filesScanned,
      candidateFileCount: candidates.length,
      skippedFileCount,
      unknownFileCount,
      indexedFileCount: 0,
      indexedBytes: 0,
      candidateBytes,
      elapsedMs: Date.now() - startedAt,
    });
  }

  const historyPlans = await prepareCodexHistoryCandidates(candidates, candidateInspections, files, sessionsRoot,
    resolvedCodex, signal, onDiagnostic, currentRolloutPathsForTests, onAccessFailure, unreadableFiles);
  let selectedPhysicalFileCount = codexSelectedPhysicalFiles(candidates, historyPlans, sessionsRoot).size;
  const discoveredPhysicalFileCount = files.length + (historyPlans.archivedDependencyFileCount || 0);
  if (!historyPlans.size && previousIndex?.codexTurnLineage?.schemaVersion === 1
      && previousIndex?.codexConfiguration?.schemaVersion === 1 && await canReuseWholeSourceBackedIndex({
    previousIndex,
    candidates,
    candidateInspections,
    sessionsRoot,
    resolvedRepo,
    resolvedCodex,
    sessionIndex,
    signal,
  })) {
    const logicalEventCount = previousIndex.sessions.reduce(
      (sum, session) => sum + session.logicalEventCount,
      0,
    );
    const rawEventCount = previousIndex.sessions.reduce(
      (sum, session) => sum + session.rawEventCount,
      0,
    );
    const indexedBytes = previousIndex.sessions.reduce((sum, session) => sum + session.bytes, 0);
    emitProgress(onProgress, {
      phase: 'complete',
      repoRoot: resolvedRepo,
      filesTotal: discoveredPhysicalFileCount,
      filesScanned: discoveredPhysicalFileCount,
      candidateFileCount: selectedPhysicalFileCount,
      skippedFileCount,
      unknownFileCount,
      indexedFileCount: previousIndex.sessions.length,
      analyzedFileCount: 0,
      reusedFileCount: previousIndex.sessions.length,
      indexedBytes,
      candidateBytes,
      sessionCount: previousIndex.sessions.length,
      eventCount: logicalEventCount,
      rawEventCount,
      elapsedMs: Date.now() - startedAt,
    });
    return {
      ...projectContextIndexFields(context, resolvedRepo),
      sourceKind: CODEX_SOURCE_KIND,
      sourceHome: resolvedCodex,
      sourceRoot: sessionsRoot,
      repoRoot: resolvedRepo,
      codexHome: resolvedCodex,
      sessionsRoot,
      generatedAt: new Date().toISOString(),
      sessions: previousIndex.sessions,
      sessionsById: previousIndex.sessionsById,
      projectQueryStore: previousIndex.projectQueryStore,
      materializationDependencies: previousIndex.materializationDependencies,
      legacyRawOwners: previousIndex.legacyRawOwners,
      codexTurnLineage: previousIndex.codexTurnLineage,
      codexConfiguration: previousIndex.codexConfiguration,
      sourceDiagnostics: sourceDiagnostics.summary,
      eventKinds: previousIndex.eventKinds,
      codeModeRequests: previousIndex.codeModeRequests,
      totals: {
        fileCount: files.length,
        candidateFileCount: selectedPhysicalFileCount,
        indexedFileCount: previousIndex.sessions.length,
        reusedFileCount: previousIndex.sessions.length,
        skippedFileCount,
        unknownFileCount,
        sessionCount: previousIndex.sessions.length,
        eventCount: logicalEventCount,
        rawEventCount,
        indexedBytes,
        candidateBytes,
      },
    };
  }

  const initialDeepFilePaths = materializedForkDigestFilePaths(candidates, candidateInspections);
  const acceptedPrefixInspections = new Map();
  const relationshipResultsByFile = new Map();
  let analyzedFileCount = 0;
  let analyzedBytes = 0;
  let acceptedRelationshipEvidenceCount = 0;
  emitProgress(onProgress, {
    phase: 'parsing',
    repoRoot: resolvedRepo,
    filesTotal: discoveredPhysicalFileCount,
    filesScanned: discoveredPhysicalFileCount,
    candidateFileCount: selectedPhysicalFileCount,
    skippedFileCount,
    unknownFileCount,
    indexedFileCount: 0,
    reusedFileCount: 0,
    indexedBytes: 0,
    candidateBytes,
    elapsedMs: Date.now() - startedAt,
  });

  const unreadableRollout = (error, relFile) => codexRolloutStorage.isAccessFailure(error)
    ? Object.assign(error, { unreadableFile: codexPhysicalFileKey(sessionsRoot, error.sourceFile ?? relFile) }) : error;
  const parseFullRelationshipCandidate = async (
    filePath,
    relFile,
    retainForkEvidence,
    acceptedEvidence = null,
  ) => {
    let planningProjection = null;
    const parseOptions = {
      projectPathContext: context.serialized,
      canonicalRawDigests: retainForkEvidence,
      acceptedLogicalBytes: acceptedEvidence
        ? undefined
        : (codexRolloutStorage.compressionForArtifact(filePath) === 'zstd'
          ? candidateInspections.get(filePath)?.bytes
          : undefined),
      beforeSourceSnapshotVerificationForTests,
      onTransientMemorySample,
      onAcceptedRelationshipPlanningProjection: (projection) => {
        planningProjection = projection;
      },
    };
    if (acceptedEvidence) {
      parseOptions.acceptedSourceSnapshot = {
        acceptedBytes: acceptedEvidence.bytes,
        digest: acceptedEvidence.sourceFingerprint,
        fileIdentity: acceptedEvidence.sourceIdentity,
      };
    }
    let session;
    try {
      session = historyPlans.has(filePath)
        ? await parseSessionHistory(historyPlans.get(filePath), sessionsRoot, resolvedRepo, signal, { ...parseOptions, frozenPrefixes: historyPlans.frozenPrefixes })
        : await parseSessionFile(filePath, relFile, resolvedRepo, signal, parseOptions);
    } catch (error) {
      if (acceptedEvidence && error?.code === 'INDEXED_SOURCE_STALE') {
        throw sourceSnapshotChangedError();
      }
      throw unreadableRollout(error, relFile);
    }
    if (!planningProjection) throw sourceSnapshotChangedError();
    return {
      evidence: buildCodexRelationshipEvidence(session, retainForkEvidence),
      planningProjection,
      retainForkEvidence,
      mode: 'full',
    };
  };

  for (const filePath of candidates) {
    throwIfAborted(signal);
    const relFile = codexRolloutRelativePath(sessionsRoot, filePath);
    const initiallyDeep = initialDeepFilePaths.has(filePath);
    let result;
    let scanned;
    try {
      if (forceFullRelationshipPassForTests === true || initiallyDeep || historyPlans.has(filePath)) {
        result = await parseFullRelationshipCandidate(
          filePath,
          relFile,
          initiallyDeep,
        );
      } else {
        scanned = await scanCodexRelationshipEvidence(
          filePath,
          relFile,
          resolvedRepo,
          signal,
          {
            projectPathContext: context.serialized,
            beforeSourceSnapshotVerificationForTests,
            acceptedLogicalBytes: codexRolloutStorage.compressionForArtifact(filePath) === 'zstd'
              ? candidateInspections.get(filePath)?.bytes
              : undefined,
          },
        );
      }
    } catch (error) {
      if (error.code !== codexRolloutStorage.CODEX_ROLLOUT_RECORD_TOO_LARGE
            && (!historyPlans.has(filePath) || !String(error.code || '').startsWith('CODEX_HISTORY_'))) throw unreadableRollout(error, relFile);
      onDiagnostic({ code: error.code, path: error.sourceFile ?? relFile, message: error.message });
      unknownFileCount += 1;
      continue;
    }
    if (scanned) {
      // The light scan verified this prefix. A failed replay rejects the build.
      result = scanned.requiresFullParse
        ? await parseFullRelationshipCandidate(filePath, relFile, false, scanned.evidence)
        : {
          evidence: scanned.evidence,
          planningProjection: scanned.planningProjection,
          retainForkEvidence: false,
          mode: 'light',
        };
    }
    relationshipResultsByFile.set(filePath, result);
    acceptedPrefixInspections.set(filePath, result.planningProjection);
    analyzedFileCount += 1;
    analyzedBytes += result.evidence.bytes;
    if (result.evidence.matchesRepo) acceptedRelationshipEvidenceCount += 1;
    emitProgress(onProgress, {
      phase: 'parsing',
      repoRoot: resolvedRepo,
      filesTotal: discoveredPhysicalFileCount,
      filesScanned: discoveredPhysicalFileCount,
      candidateFileCount: selectedPhysicalFileCount,
      skippedFileCount,
      unknownFileCount,
      indexedFileCount: 0,
      analyzedFileCount,
      reusedFileCount: 0,
      indexedBytes: analyzedBytes,
      candidateBytes,
      sessionCount: acceptedRelationshipEvidenceCount,
      elapsedMs: Date.now() - startedAt,
    });
  }

  throwIfAborted(signal);
  const previousCandidateCount = candidates.length;
  candidates.splice(0, candidates.length, ...candidates.filter((filePath) => relationshipResultsByFile.has(filePath)));
  if (candidates.length !== previousCandidateCount)
    selectedPhysicalFileCount = codexSelectedPhysicalFiles(candidates, historyPlans, sessionsRoot).size;
  const effectiveDeepFilePaths = new Set(initialDeepFilePaths);
  for (const filePath of materializedForkDigestFilePaths(candidates, acceptedPrefixInspections)) {
    effectiveDeepFilePaths.add(filePath);
  }
  for (const filePath of candidates) {
    throwIfAborted(signal);
    const current = relationshipResultsByFile.get(filePath);
    if (!effectiveDeepFilePaths.has(filePath) || current.retainForkEvidence) continue;
    const promoted = await parseFullRelationshipCandidate(
      filePath,
      current.evidence.sourceFile,
      true,
      current.evidence,
    );
    if (!isDeepStrictEqual(promoted.planningProjection, current.planningProjection)) {
      throw sourceSnapshotChangedError();
    }
    relationshipResultsByFile.set(filePath, promoted);
  }

  throwIfAborted(signal);
  if (typeof onRelationshipCandidateModeForTests === 'function') {
    for (const filePath of candidates) {
      throwIfAborted(signal);
      const result = relationshipResultsByFile.get(filePath);
      await onRelationshipCandidateModeForTests({
        sourceFile: result.evidence.sourceFile,
        mode: result.mode,
      });
      throwIfAborted(signal);
    }
  }
  const relationshipEvidence = candidates
    .map((filePath) => relationshipResultsByFile.get(filePath).evidence)
    .filter((evidence) => evidence.matchesRepo);

  throwIfAborted(signal);
  if (typeof beforeRelationshipInferenceForTests === 'function') {
    await beforeRelationshipInferenceForTests({ relationshipEvidence });
  }
  throwIfAborted(signal);
  inferCodexIndexedMaterializedForks(relationshipEvidence);
  throwIfAborted(signal);
  inferReviewParentSessions(relationshipEvidence);
  throwIfAborted(signal);
  inferCodexIndexedEarlierBranches(relationshipEvidence);

  const canReusePrevious = previousIndex?.sourceKind === CODEX_SOURCE_KIND
    && sameProjectPath(previousIndex.projectPath || previousIndex.repoRoot, projectSelection(resolvedRepo))
    && path.resolve(previousIndex.codexHome || '') === resolvedCodex
    && Array.isArray(previousIndex.sessions)
    && previousIndex.sessionsById instanceof Map
    && previousIndex.materializationDependencies instanceof Map;

  let queryStoreBuilder = createProjectQueryStoreBuilder({
    signal,
    presentationForEvent: codexSearch.projectQueryPresentation,
  });
  const legacyRawOwnerBuilder = codexLegacyRawOwners.createCodexLegacyRawOwnerBuilder({
    policy: legacyRawOwnerPolicyForTests,
    onCapacity: onLegacyRawCapacity,
  });
  const catalogAccumulator = createCodexCatalogAccumulator();
  const materializationDependencies = new Map();
  const indexedSessions = [];
  const lineageBuilder = createTurnLineageBuilder();
  const configurationBuilder = createConfigurationBuilder();
  const sessionsById = new Map();
  let logicalEventCount = 0;
  let rawEventCount = 0;
  let indexedFileCount = 0;
  const indexedPhysicalFiles = new Set();
  let indexedBytes = 0;
  let reusedFileCount = 0;

  try {
  const orderedRelationshipEvidence = orderCodexEvidenceParentsFirst(relationshipEvidence);
  const materializedChildrenByParentId = new Map();
  for (const evidence of relationshipEvidence) {
    if (evidence.forkStorageMode !== 'materialized') continue;
    const children = materializedChildrenByParentId.get(evidence.forkedFromSessionId) || [];
    children.push(evidence);
    materializedChildrenByParentId.set(evidence.forkedFromSessionId, children);
  }

  const parseAcceptedRelationshipEvidence = async (evidence) => {
    let descriptor;
    try {
      descriptor = await codexRolloutStorage.resolveRolloutArtifact(sessionsRoot, evidence.sourceFile, {
        compression: evidence.sourceIdentity?.compression,
      });
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw sourceSnapshotChangedError();
      throw unreadableRollout(error, evidence.sourceFile);
    }
    const filePath = descriptor.physicalPath;
    if (!isPathInsideOrSame(filePath, sessionsRoot)) throw sourceSnapshotChangedError();
    let session;
    try {
      const parse = evidence._historyPlan
        ? (file, relative, repo, abort, opts) => parseSessionHistory(evidence._historyPlan, sessionsRoot, repo, abort,
          { ...opts, acceptedSourceSnapshot: null, historySnapshots: evidence._historySnapshots })
        : parseSessionFile;
      session = await parse(filePath, evidence.sourceFile, resolvedRepo, signal, {
        projectPathContext: context.serialized,
        verifiedRelationship: evidence,
        hasPartialForkCopy: materializedChildrenByParentId.get(evidence.id)?.some(child =>
          child.forkEvidence.matchedParentRawCount <= evidence.forkEvidence?.matchedParentRawCount),
        sourceDescriptor: descriptor,
        acceptedSourceSnapshot: {
          acceptedBytes: evidence.bytes,
          digest: evidence.sourceFingerprint,
          fileIdentity: evidence.sourceIdentity,
          compression: descriptor.compression,
        },
        beforeSourceSnapshotVerificationForTests,
        onTransientMemorySample,
      });
    } catch (error) {
      if (error?.code === 'INDEXED_SOURCE_STALE') throw sourceSnapshotChangedError();
      throw unreadableRollout(error, evidence.sourceFile);
    }
    if (session.id !== evidence.id
        || session.sourceFingerprint !== evidence.sourceFingerprint
        || session.lineCount !== evidence.lineCount) {
      throw sourceSnapshotChangedError();
    }
    return session;
  };

  for (const evidence of codexMaterializedCycleEvidence(relationshipEvidence)) {
    throwIfAborted(signal);
    const session = await parseAcceptedRelationshipEvidence(evidence);
    applyCodexRelationshipEvidence(session, evidence, sourceSnapshotChangedError);
    for (const childEvidence of materializedChildrenByParentId.get(session.id) || []) {
      childEvidence.inheritedContext = materializedForkInheritedContext(
        session,
        childEvidence.forkEvidence.matchedParentRawCount,
      );
    }
  }

  for (const evidence of orderedRelationshipEvidence) {
    throwIfAborted(signal);
    const session = await parseAcceptedRelationshipEvidence(evidence);
    applyCodexRelationshipEvidence(session, evidence, sourceSnapshotChangedError);
    for (const childEvidence of materializedChildrenByParentId.get(session.id) || []) {
      childEvidence.inheritedContext = materializedForkInheritedContext(
        session,
        childEvidence.forkEvidence.matchedParentRawCount,
      );
    }
    if (evidence.forkStorageMode === 'materialized' && !evidence.inheritedContext) {
      throw sourceSnapshotChangedError();
    }
    finalizeSession(session, sessionIndex.get(session.id));
    if (typeof onTransientMemorySample === 'function') {
      onTransientMemorySample({
        phase: 'post_finalize',
        sessionId: session.id,
        rawEventCount: session.rawEvents.length,
        logicalEventCount: session.logicalEvents.length,
      });
    }
    const queryProjectionDigest = await queryStoreBuilder.addSessionAsync(session);
    lineageBuilder.addSession(session);
    configurationBuilder.addSession(session);
    await legacyRawOwnerBuilder.observeSession(session, { signal });
    catalogAccumulator.addSession(session);
    const summary = codexSearch.projectSessionMetadata(session).summary;
    const materializationState = buildCodexMaterializationState(
      session,
      evidence,
      sessionIndex.get(session.id),
    );
    if (materializationDependencies.has(materializationState.dependencySet.id)) {
      throw sourceSnapshotChangedError();
    }
    const projectedIndexedSession = {
      ...projectCodexCarriedSession(session, summary),
      materializationDescriptor: materializationState.descriptor,
      queryShardId: session.id,
      queryProjectionDigest,
    };
    const previousSession = canReusePrevious
      ? previousIndex.sessionsById.get(projectedIndexedSession.id)
      : null;
    const previousDependencySet = previousSession
      ? previousIndex.materializationDependencies.get(
        previousSession.materializationDescriptor?.dependencySetId,
      )
      : null;
    const reuseDependencySet = previousDependencySet
      && isDeepStrictEqual(previousDependencySet, materializationState.dependencySet);
    const reuseIndexedProjection = previousSession
      && reuseDependencySet
      && isDeepStrictEqual(previousSession, projectedIndexedSession);
    const indexedSession = reuseIndexedProjection
      ? previousSession
      : projectedIndexedSession;
    const dependencySet = reuseDependencySet
      ? previousDependencySet
      : materializationState.dependencySet;
    materializationDependencies.set(dependencySet.id, dependencySet);
    if (reuseIndexedProjection) reusedFileCount += 1;
    indexedSessions.push(indexedSession);
    sessionsById.set(indexedSession.id, indexedSession);
    logicalEventCount += indexedSession.logicalEventCount;
    rawEventCount += indexedSession.rawEventCount;
    const selectedPlan = evidence._historyPlan;
    if (selectedPlan) for (const segment of selectedPlan.segments) indexedPhysicalFiles.add(codexPhysicalFileKey(sessionsRoot, segment.sourceFile));
    else indexedPhysicalFiles.add(codexPhysicalFileKey(sessionsRoot, evidence.sourceFile));
    indexedFileCount = indexedPhysicalFiles.size;
    indexedBytes += indexedSession.bytes;
    evidence._forkRawFacts = [];
    evidence._forkLogicalRanges = [];
    evidence._canonicalRawDigests = [];
    emitProgress(onProgress, {
      phase: 'parsing',
      repoRoot: resolvedRepo,
      filesTotal: discoveredPhysicalFileCount,
      filesScanned: discoveredPhysicalFileCount,
      candidateFileCount: selectedPhysicalFileCount,
      skippedFileCount,
      unknownFileCount,
      indexedFileCount,
      analyzedFileCount,
      reusedFileCount,
      indexedBytes,
      candidateBytes,
      sessionCount: indexedSessions.length,
      eventCount: logicalEventCount,
      rawEventCount,
      elapsedMs: Date.now() - startedAt,
    });
  }

  let projectQueryStore = queryStoreBuilder.finish();
  queryStoreBuilder = null;
  let legacyRawOwners = await legacyRawOwnerBuilder.finish({ signal });
  let catalogs = catalogAccumulator.finish();
  if (canReusePrevious
      && reusedFileCount === indexedSessions.length
      && previousIndex.sessions.length === indexedSessions.length) {
    if (previousIndex.projectQueryStore
        && isDeepStrictEqual(previousIndex.projectQueryStore, projectQueryStore)) {
      projectQueryStore = previousIndex.projectQueryStore;
    }
    if (previousIndex.legacyRawOwners
        && isDeepStrictEqual(previousIndex.legacyRawOwners, legacyRawOwners)) {
      legacyRawOwners = previousIndex.legacyRawOwners;
    }
    if (isDeepStrictEqual(previousIndex.eventKinds, catalogs.eventKinds)
        && isDeepStrictEqual(previousIndex.codeModeRequests, catalogs.codeModeRequests)) {
      catalogs = {
        eventKinds: previousIndex.eventKinds,
        codeModeRequests: previousIndex.codeModeRequests,
      };
    }
  }
  indexedSessions.sort((left, right) => (
    String(right.updatedAt || right.startedAt).localeCompare(String(left.updatedAt || left.startedAt))
  ));
  emitProgress(onProgress, {
    phase: 'complete',
    repoRoot: resolvedRepo,
    filesTotal: discoveredPhysicalFileCount,
    filesScanned: discoveredPhysicalFileCount,
    candidateFileCount: selectedPhysicalFileCount,
    skippedFileCount,
    unknownFileCount,
    indexedFileCount,
    analyzedFileCount,
    reusedFileCount,
    indexedBytes,
    candidateBytes,
    sessionCount: indexedSessions.length,
    eventCount: logicalEventCount,
    rawEventCount,
    elapsedMs: Date.now() - startedAt,
  });
  return {
    ...projectContextIndexFields(context, resolvedRepo),
    sourceKind: CODEX_SOURCE_KIND,
    sourceHome: resolvedCodex,
    sourceRoot: sessionsRoot,
    repoRoot: resolvedRepo,
    codexHome: resolvedCodex,
    sessionsRoot,
    generatedAt: new Date().toISOString(),
    sessions: indexedSessions,
    codexTurnLineage: lineageBuilder.finish(),
    codexConfiguration: configurationBuilder.finish(),
    sessionsById,
    projectQueryStore,
    materializationDependencies,
    legacyRawOwners,
    sourceDiagnostics: sourceDiagnostics.summary,
    eventKinds: catalogs.eventKinds,
    codeModeRequests: catalogs.codeModeRequests,
    totals: {
      fileCount: files.length,
      candidateFileCount: selectedPhysicalFileCount,
      indexedFileCount,
      reusedFileCount,
      skippedFileCount,
      unknownFileCount,
      sessionCount: indexedSessions.length,
      eventCount: logicalEventCount,
      rawEventCount,
      indexedBytes,
      candidateBytes,
    },
  };
  } finally {
    legacyRawOwnerBuilder.dispose();
  }
}

function finalizeCapturedCodexCacheObservation(session) {
  if (!Array.isArray(session?._cacheObservationSeeds)) {
    throw new Error('Codex cache finalization requires captured materialization seeds');
  }
  try {
    return finalizeCodexCacheObservation(session, session._cacheObservationSeeds);
  } finally {
    delete session._cacheObservationSeeds;
  }
}

async function materializeCodexSessionInternal(
  { materializationContext, indexedSession, dependencySet, signal },
  { cacheObservation = true } = {},
) {
  throwIfAborted(signal);
  const index = materializationContext;
  const descriptor = indexedSession.materializationDescriptor;
  const entry = dependencySet.entries.find((candidate) => candidate.role === 'primary_transcript');
  let sourceDescriptor;
  try {
    sourceDescriptor = await codexRolloutStorage.resolveRolloutArtifact(
      index.sessionsRoot,
      descriptor.payload.sourceFile,
      {
        compression: entry.evidence?.fileIdentity?.compression,
      },
    );
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw indexedSourceStaleError();
    throw error;
  }
  const target = sourceDescriptor.physicalPath;
  if (!isPathInsideOrSame(target, index.sessionsRoot)) throw indexedSourceStaleError();
  const session = await (descriptor.payload.kind === 'rollout-history-v1'
    ? parseSessionHistory(descriptor.payload.historyPlan, index.sessionsRoot, index.repoRoot, signal, {
      projectPathContext: index.projectPathContext,
      historySnapshots: descriptor.payload.historySnapshots,
      canonicalRawDigests: indexedSession.forkStorageMode === 'materialized',
      captureCacheObservationSeeds: cacheObservation,
    }) : parseSessionFile(
    target,
    descriptor.payload.sourceFile,
    index.repoRoot,
    signal,
    {
      projectPathContext: index.projectPathContext,
      verifiedRelationship: indexedSession,
      acceptedSourceSnapshot: {
        acceptedBytes: entry.acceptedBytes,
        digest: entry.digest,
        fileIdentity: entry.evidence.fileIdentity,
        compression: sourceDescriptor.compression,
      },
      sourceDescriptor,
      canonicalRawDigests: indexedSession.forkStorageMode === 'materialized',
      captureCacheObservationSeeds: cacheObservation,
    },
  )).catch((error) => { throw indexedContentError(error); });
  return observeMaterializationPhase('adapter_source_finalization', () => {
    if (session.id !== indexedSession.id || session.lineCount !== indexedSession.lineCount) {
      throw indexedSourceStaleError();
    }
    if (indexedSession.forkStorageMode === 'materialized') {
      const copiedPrefixDigest = crypto.createHash('sha256').update(
        session._canonicalRawDigests
          .slice(1, descriptor.payload.copiedPrefixCount + 1)
          .join('\n'),
        'utf8',
      ).digest('base64url');
      if (copiedPrefixDigest !== descriptor.payload.copiedPrefixDigest) {
        throw indexedSourceStaleError();
      }
    }
    observeMaterializationPhase('codex_relationship_application', () => {
      applyCodexRelationshipEvidence(session, {
        ...descriptor.payload.relationship,
        rawEventCount: indexedSession.rawEventCount,
      }, indexedSourceStaleError);
    });
    observeMaterializationPhase('codex_base_session_finalization', () => {
      finalizeSession(session, {
        title: indexedSession.title,
        updatedAt: indexedSession.updatedAt,
      });
    });
    if (cacheObservation) finalizeCapturedCodexCacheObservation(session);
    const summary = codexSearch.projectSessionMetadata(session).summary;
    const carried = projectCodexCarriedSession(session, summary);
    const materialized = {
      ...carried,
      materializationSnapshotId: descriptor.sourceSnapshotId,
      rawEvents: session.rawEvents,
      logicalEvents: session.logicalEvents,
      analysis: session.analysis,
      presentationIndexes: session.presentationIndexes,
      _shell: String(session.shell || ''),
    };
    if (indexedSession.forkStorageMode === 'materialized' || session.rawEvents.some((raw) => raw.subagentInherited === true)) {
      materialized._forkSegmentsByRawId = session._forkSegmentsByRawId;
    }
    return materialized;
  });
}

async function materializeCodexSession(args) {
  return materializeCodexSessionInternal(args, { cacheObservation: true });
}

function requireExactCodexKeys(value, keys, owner) {
  const actual = value && typeof value === 'object' && !Array.isArray(value)
    ? Object.keys(value).sort()
    : [];
  const expected = [...keys].sort();
  if (actual.length !== expected.length
      || actual.some((key, index) => key !== expected[index])) {
    throw new Error(`${owner} must contain exactly ${expected.join(', ')}`);
  }
}

function validateCodexHistoryMaterializationDescriptor(index, indexedSession, descriptor, dependencySet) {
  const payload = descriptor.payload;
  requireExactCodexKeys(payload, ['kind', 'sourceFile', 'rawSegments', 'copiedPrefixCount', 'copiedPrefixDigest',
    'relationship', 'historyPlan', 'historySnapshots'], 'Codex history materialization payload');
  const plan = payload.historyPlan;
  requireExactCodexKeys(plan, ['sessionId', 'headSourceFile', 'headRolloutId', 'headSelection',
    'unselectedSourceFiles', 'segments', 'currentPointer'], 'Codex history plan');
  const snapshots = payload.historySnapshots;
  if (plan.sessionId !== indexedSession.id || plan.headSourceFile !== indexedSession.sourceFile
      || payload.sourceFile !== indexedSession.sourceFile || !['state-pointer', 'filesystem-inferred'].includes(plan.headSelection)
      || !Array.isArray(snapshots) || snapshots.length < 1 || snapshots.length > rolloutHistory.MAX_ARTIFACTS_PER_HISTORY
      || !Array.isArray(plan.segments) || plan.segments.length !== snapshots.length
      || dependencySet.entries.length !== snapshots.length + 1) throw new Error('Codex history snapshot shape is invalid');
  requireExactCodexKeys(plan.currentPointer, ['kind', 'status', 'sourceFile', 'entry'], 'Codex copied current-rollout pointer');
  if (plan.currentPointer.kind !== 'codex-current-rollout-v1'
      || !['available', 'missing', 'unavailable', 'not-needed', 'test-override'].includes(plan.currentPointer.status)
      || typeof plan.currentPointer.sourceFile !== 'string' || plan.currentPointer.sourceFile.length > 32768
      || !Array.isArray(plan.unselectedSourceFiles) || plan.unselectedSourceFiles.length > rolloutHistory.MAX_ARTIFACTS_PER_HISTORY
      || plan.unselectedSourceFiles.some((file) => typeof file !== 'string' || file.length > 32768
        || !codexRolloutStorage.isHistoryRelativePath(index.sessionsRoot, file))) throw new Error('Codex head-selection evidence is invalid');
  if (plan.currentPointer.entry) {
    requireExactCodexKeys(plan.currentPointer.entry, ['sessionId', 'rolloutPath', 'status'], 'Codex copied pointer entry');
    if (plan.currentPointer.entry.sessionId !== indexedSession.id || !['valid', 'absent'].includes(plan.currentPointer.entry.status)
        || (plan.currentPointer.entry.status === 'valid' && (typeof plan.currentPointer.entry.rolloutPath !== 'string'
          || !isPathInsideOrSame(plan.currentPointer.entry.rolloutPath, index.sessionsRoot)))
        || plan.currentPointer.entry.status === 'absent' && plan.currentPointer.entry.rolloutPath !== null) throw new Error('Codex head pointer ownership is invalid');
    if (plan.currentPointer.entry.status === 'valid'
        && normalizeFsPath(codexRolloutStorage.logicalRolloutPath(plan.currentPointer.entry.rolloutPath))
          !== normalizeFsPath(path.resolve(index.sessionsRoot, plan.headSourceFile))) throw new Error('Codex copied current pointer does not match selected head');
  }
  if (plan.headSelection === 'state-pointer' && plan.currentPointer.entry?.status !== 'valid') throw new Error('Codex state-backed head lacks a copied valid pointer');
  let bytes = 0;
  let rows = 0;
  const files = new Set();
  for (const [position, snapshot] of snapshots.entries()) {
    requireExactCodexKeys(snapshot, ['sourceFile', 'sessionId', 'rolloutId', 'startOrdinal', 'contentStartOrdinal',
      'endOrdinalExclusive', 'acceptedBytes', 'recordCount', 'digest', 'fileIdentity', 'compression'], 'Codex history source snapshot');
    const identity = rolloutHistory.parseRolloutArtifactIdentity(snapshot.sourceFile);
    requireExactCodexKeys(snapshot.fileIdentity, snapshot.compression === 'zstd' ? ['device', 'inode', 'compression'] : ['device', 'inode'], 'Codex history physical file identity');
    if (!identity || identity.rolloutId !== snapshot.rolloutId || identity.threadId !== snapshot.sessionId
        || files.has(snapshot.sourceFile) || path.isAbsolute(snapshot.sourceFile)
        || !codexRolloutStorage.isHistoryRelativePath(index.sessionsRoot, snapshot.sourceFile)
        || !Number.isSafeInteger(snapshot.recordCount) || snapshot.recordCount < 1
        || !Number.isSafeInteger(snapshot.acceptedBytes) || snapshot.acceptedBytes < 1
        || snapshot.contentStartOrdinal !== snapshot.startOrdinal + 1
        || !/^[A-Za-z0-9_-]{43}$/.test(snapshot.digest)
        || !['none', 'zstd'].includes(snapshot.compression)
        || !hasExpectedSourceIdentityShape(snapshot.fileIdentity)) throw new Error('Codex history segment is invalid');
    rolloutHistory.validateHistorySegmentBoundary(snapshot, snapshot.recordCount, snapshot.acceptedBytes);
    if (position === 0 && snapshot.startOrdinal !== 0
        || position > 0 && snapshot.startOrdinal !== snapshots[position - 1].endOrdinalExclusive
        || position < snapshots.length - 1 && snapshot.endOrdinalExclusive == null
        || position === snapshots.length - 1 && snapshot.endOrdinalExclusive != null) throw new Error('Codex history ordinals are invalid');
    const planned = plan.segments[position];
    requireExactCodexKeys(planned, ['sourceFile', 'sessionId', 'rolloutId', 'startOrdinal', 'contentStartOrdinal',
      'endOrdinalExclusive', 'acceptedBytes'], 'Codex history planned segment');
    if (!Object.entries(planned).every(([key, value]) => isDeepStrictEqual(value, snapshot[key]))) throw new Error('Codex history plan and snapshots differ');
    const entry = dependencySet.entries[position];
    if (entry.role !== (position === snapshots.length - 1 ? 'primary_transcript' : 'history_transcript')
        || entry.pathIdentity !== snapshot.sourceFile || entry.existence !== 'present' || entry.kind !== 'file'
        || entry.policy !== 'accepted_prefix' || entry.acceptedBytes !== snapshot.acceptedBytes
        || entry.lineCount !== snapshot.recordCount || entry.digest !== snapshot.digest
        || entry.directoryEntries.length !== 0 || !isDeepStrictEqual(entry.evidence, { fileIdentity: snapshot.fileIdentity })) throw new Error('Codex history dependency is invalid');
    files.add(snapshot.sourceFile);
    bytes += snapshot.acceptedBytes; rows += snapshot.recordCount;
  }
  const head = snapshots.at(-1);
  if (!Number.isSafeInteger(bytes) || !Number.isSafeInteger(rows) || bytes !== indexedSession.bytes
      || rows !== indexedSession.lineCount || rows !== indexedSession.rawEventCount
      || head.sourceFile !== indexedSession.sourceFile || head.sessionId !== indexedSession.id
      || head.rolloutId !== plan.headRolloutId) throw new Error('Codex history totals or head identity are invalid');
  const expectedDependencyId = `codex-dependency:${hashCodexMaterializationValue(dependencySet.entries)}`;
  const expectedSnapshotId = `codex-snapshot:${hashCodexMaterializationValue({ dependencySet, payload })}`;
  if (dependencySet.id !== expectedDependencyId || descriptor.dependencySetId !== expectedDependencyId
      || descriptor.sourceSnapshotId !== expectedSnapshotId) throw new Error('Codex history snapshot identity is invalid');
  validateCodexSessionBinding(index, indexedSession, payload);
  validateCodexCopiedSessionMetadata(indexedSession, dependencySet.entries.at(-1));
  validateCodexForkProjection(indexedSession, payload);
}

function validateCodexSessionBinding(index, indexedSession, payload) {
  const sourceFile = payload.sourceFile;
  if (typeof sourceFile !== 'string'
      || !sourceFile
      || path.isAbsolute(sourceFile)
      || !isPathInsideOrSame(path.resolve(index.sessionsRoot, sourceFile), index.sessionsRoot)
      || sourceFile !== indexedSession.sourceFile) {
    throw new Error('Codex materialization sourceFile is invalid');
  }
  if (!isDeepStrictEqual(
    payload.relationship,
    codexRelationshipSnapshot(indexedSession),
  )) {
    throw new Error('Codex materialization relationship snapshot is invalid');
  }
}

function validateCodexMaterializationDescriptor({
  materializationContext,
  indexedSession,
  descriptor,
  dependencySet,
}) {
  const payload = descriptor.payload;
  if (payload?.kind === 'rollout-history-v1') {
    validateCodexHistoryMaterializationDescriptor(materializationContext, indexedSession, descriptor, dependencySet);
    return;
  }
  requireExactCodexKeys(
    payload,
    ['sourceFile', 'rawSegments', 'copiedPrefixCount', 'copiedPrefixDigest', 'relationship'],
    'Codex materialization payload',
  );
  validateCodexSessionBinding(materializationContext, indexedSession, payload);
  if (!Array.isArray(dependencySet.entries) || dependencySet.entries.length !== 2) {
    throw new Error('Codex materialization requires transcript and copied metadata dependencies');
  }
  const [entry, copiedMetadataEntry] = dependencySet.entries;
  if (entry.role !== 'primary_transcript'
      || entry.pathIdentity !== payload.sourceFile
      || entry.existence !== 'present'
      || entry.kind !== 'file'
      || entry.policy !== 'accepted_prefix'
      || entry.acceptedBytes !== indexedSession.bytes
      || entry.lineCount !== indexedSession.lineCount
      || !/^[A-Za-z0-9_-]{43}$/.test(entry.digest)
      || entry.directoryEntries.length !== 0) {
    throw new Error('Codex transcript dependency is invalid');
  }
  requireExactCodexKeys(entry.evidence, ['fileIdentity'], 'Codex transcript dependency evidence');
  const identityKeys = entry.evidence.fileIdentity && typeof entry.evidence.fileIdentity === 'object'
    ? Object.keys(entry.evidence.fileIdentity)
    : [];
  if (!(identityKeys.length === 2 || identityKeys.length === 3)
      || !identityKeys.includes('device')
      || !identityKeys.includes('inode')
      || (identityKeys.length === 3 && !identityKeys.includes('compression'))) {
    throw new Error('Codex file identity is invalid');
  }
  if (typeof entry.evidence.fileIdentity.device !== 'string'
      || typeof entry.evidence.fileIdentity.inode !== 'string'
      || (entry.evidence.fileIdentity.compression !== undefined
        && entry.evidence.fileIdentity.compression !== 'zstd')) {
    throw new Error('Codex file identity is invalid');
  }
  validateCodexCopiedSessionMetadata(indexedSession, copiedMetadataEntry);
  const expectedDependencySetId = `codex-dependency:${hashCodexMaterializationValue(
    dependencySet.entries,
  )}`;
  if (dependencySet.id !== expectedDependencySetId
      || descriptor.dependencySetId !== expectedDependencySetId) {
    throw new Error('Codex dependency identity is invalid');
  }
  validateCodexForkProjection(indexedSession, payload);
  const expectedSnapshotId = `codex-snapshot:${hashCodexMaterializationValue({ dependencySet, payload })}`;
  if (descriptor.sourceSnapshotId !== expectedSnapshotId) {
    throw new Error('Codex materialization snapshot identity is invalid');
  }
}

function validateCodexCopiedSessionMetadata(indexedSession, copiedMetadataEntry) {
  requireExactCodexKeys(
    copiedMetadataEntry.evidence,
    ['title', 'updatedAt', 'sourceEntry'],
    'Codex copied Session metadata evidence',
  );
  if (copiedMetadataEntry.evidence.sourceEntry !== null) {
    requireExactCodexKeys(
      copiedMetadataEntry.evidence.sourceEntry,
      ['title', 'updatedAt'],
      'Codex copied source metadata entry',
    );
    if (typeof copiedMetadataEntry.evidence.sourceEntry.title !== 'string'
        || typeof copiedMetadataEntry.evidence.sourceEntry.updatedAt !== 'string') {
      throw new Error('Codex copied source metadata entry is invalid');
    }
  }
  if (copiedMetadataEntry.role !== 'copied_session_metadata'
      || copiedMetadataEntry.pathIdentity !== `session_index.jsonl#${encodeURIComponent(indexedSession.id)}`
      || copiedMetadataEntry.existence !== 'present'
      || copiedMetadataEntry.kind !== 'file'
      || copiedMetadataEntry.policy !== 'copied_value'
      || copiedMetadataEntry.acceptedBytes !== 0
      || copiedMetadataEntry.lineCount !== 0
      || copiedMetadataEntry.directoryEntries.length !== 0
      || copiedMetadataEntry.evidence.title !== indexedSession.title
      || copiedMetadataEntry.evidence.updatedAt !== indexedSession.updatedAt
      || copiedMetadataEntry.digest !== hashCodexMaterializationValue({
        title: indexedSession.title,
        updatedAt: indexedSession.updatedAt,
      })) {
    throw new Error('Codex copied Session metadata dependency is invalid');
  }
}

function validateCodexForkProjection(indexedSession, payload) {
  const expectedCopiedCount = indexedSession.forkStorageMode === 'materialized'
    ? indexedSession.forkEvidence?.matchedParentRawCount
    : 0;
  if (payload.copiedPrefixCount !== expectedCopiedCount) {
    throw new Error('Codex copied-prefix count is invalid');
  }
  const expectedRanges = indexedSession.forkStorageMode === 'materialized'
    ? [
      { segment: 'fork_metadata', start: 0, end: 1 },
      { segment: 'inherited_context', start: 1, end: expectedCopiedCount + 1 },
      { segment: 'continuation', start: expectedCopiedCount + 1, end: indexedSession.rawEventCount },
    ]
    : [];
  if (!isDeepStrictEqual(payload.rawSegments, expectedRanges)
      || (expectedCopiedCount > 0
        ? !/^[A-Za-z0-9_-]{43}$/.test(payload.copiedPrefixDigest)
        : payload.copiedPrefixDigest !== '')) {
    throw new Error('Codex fork segment projection is invalid');
  }
}

function validateCodexLegacyRawOwnerIndex({ sessionIds: ownedSessionIds, sessionFacts, legacyRawOwners, policy }) {
  if (legacyRawOwners.schemaVersion === 2) {
    codexLegacyRawOwners.validateCodexV2(legacyRawOwners, ownedSessionIds, sessionFacts, policy);
    return;
  }
  requireExactCodexKeys(legacyRawOwners.payload, ['sessionIds', 'files'], 'Codex legacy Raw owner payload');
  const { sessionIds, files } = legacyRawOwners.payload;
  if (!Array.isArray(sessionIds) || !files || typeof files !== 'object' || Array.isArray(files)) {
    throw new Error('Codex legacy Raw owner payload is invalid');
  }
  const uniqueSessionIds = new Set(sessionIds);
  if (uniqueSessionIds.size !== sessionIds.length
      || !(ownedSessionIds instanceof Set)
      || sessionIds.some((sessionId) => typeof sessionId !== 'string' || !ownedSessionIds.has(sessionId))) {
    throw new Error('Codex legacy Raw owner Session dictionary is invalid');
  }
  let entryCount = 0;
  for (const [file, lines] of Object.entries(files)) {
    if (!file || normalizeFsPath(file) !== file || !lines || typeof lines !== 'object' || Array.isArray(lines)) {
      throw new Error('Codex legacy Raw owner file dictionary is invalid');
    }
    for (const [lineKey, encoded] of Object.entries(lines)) {
      const line = Number(lineKey);
      if (!Number.isSafeInteger(line) || line < 1 || String(line) !== lineKey || typeof encoded !== 'string') {
        throw new Error('Codex legacy Raw owner line entry is invalid');
      }
      if (!encoded) continue;
      const separator = encoded.indexOf(':');
      const sessionIndex = Number(encoded.slice(0, separator));
      const sessionId = sessionIds[sessionIndex];
      const rawId = encoded.slice(separator + 1);
      if (separator < 1
          || !Number.isSafeInteger(sessionIndex)
          || sessionIndex < 0
          || !sessionId
          || rawId !== `${sessionId}:raw:${line}`) {
        throw new Error('Codex legacy Raw owner encoding is invalid');
      }
      entryCount += 1;
    }
  }
  if (entryCount !== legacyRawOwners.entryCount) {
    throw new Error('Codex legacy Raw owner entry count is invalid');
  }
}

function legacyRawSessionFacts(indexedSession) {
  if (indexedSession.materializationDescriptor?.payload?.kind !== 'rollout-history-v1') return {};
  return { sourceFileBounds: indexedSession.materializationDescriptor.payload.historySnapshots
    .map((snapshot) => [snapshot.sourceFile, snapshot.acceptedBytes]) };
}

async function validateCodexLegacyRawOwnerIndexForCommit(args) {
  if (args.legacyRawOwners.schemaVersion === 2) {
    await codexLegacyRawOwners.validateCodexV2ForCommit(
      args.legacyRawOwners, args.sessionIds, args.sessionFacts,
      { signal: args.signal, onChunk: args.onChunk, policy: args.policy },
    );
  } else {
    validateCodexLegacyRawOwnerIndex(args);
  }
}

function validateCodexMaterializedPrivateState({ indexedSession, session }) {
  if (typeof session._shell !== 'string'
      || Buffer.byteLength(session._shell, 'utf8') > CODEX_MATERIALIZED_SHELL_MAX_BYTES) {
    throw new Error(`Codex Materialized Session shell must be a string of at most ${CODEX_MATERIALIZED_SHELL_MAX_BYTES} UTF-8 bytes`);
  }
  const rawSegments = session._forkSegmentsByRawId;
  if (indexedSession.forkStorageMode !== 'materialized') {
    if (session.rawEvents.some((raw) => raw.subagentInherited === true)) {
      if (!(rawSegments instanceof Map) || rawSegments.size !== session.rawEvents.length) {
        throw new Error('Explicit Codex subagent ownership must cover every Raw Record');
      }
      let continuationSeen = false;
      for (const [index, raw] of session.rawEvents.entries()) {
        if (index === 0 && raw.subagentInherited === true) throw new Error('Subagent metadata cannot be inherited');
        const historyMetadata = indexedSession.materializationDescriptor?.payload?.kind === 'rollout-history-v1'
          && isOwnedCodexHistoryMetadata(session, raw, indexedSession.materializationDescriptor.payload.historySnapshots);
        if (index > 0 && raw.subagentInherited !== true && !historyMetadata) continuationSeen = true;
        if (continuationSeen && raw.subagentInherited === true) throw new Error('Inherited subagent context must be a prefix');
        const expected = index === 0 || historyMetadata ? 'fork_metadata' : raw.subagentInherited === true ? 'inherited_context' : 'continuation';
        if (rawSegments.get(raw.rawId) !== expected) throw new Error('Invalid explicit subagent Raw ownership');
      }
      return;
    }
    if (rawSegments !== undefined) throw new Error('Ordinary Codex Session must not retain fork segments');
    return;
  }
  if (!(rawSegments instanceof Map) || rawSegments.size !== session.rawEvents.length) {
    throw new Error('Materialized Codex fork segments must cover every Raw Record');
  }
  const expectedRanges = indexedSession.materializationDescriptor.payload.rawSegments;
  for (let index = 0; index < session.rawEvents.length; index += 1) {
    const expected = expectedRanges.find((range) => index >= range.start && index < range.end)?.segment || '';
    if (!CODEX_FORK_SEGMENTS.includes(expected)
        || rawSegments.get(session.rawEvents[index].rawId) !== expected) {
      throw new Error('Materialized Codex fork segment ownership is invalid');
    }
  }
}

const codexSearch = createCodexSearch({
  backgroundTerminalFactsForEvent,
  canonicalSchemaVersion: CANONICAL_SCHEMA_VERSION,
  codeModePresentationFactsForEvent,
  codeModePresentationContextMap,
  codeModeRequestCatalog,
  codeModeRequestLabel: i18n.codeModeRequestLabel,
  codeModeRequestMatches,
  normalizeCodeModeRequest,
  codeModeScriptOperationKind: CODE_MODE_SCRIPT_OPERATION_KIND,
  codexSourceLocator,
  defaultLocale: i18n.DEFAULT_LOCALE,
  derivedSessionKind,
  displayProjectFile,
  eventKindCatalog,
  isCodeModeScriptOperation,
  localizedLogicalLabel,
  normalizeSearchPath,
  rawRecordLabel,
  rawRef,
  rawForkSegment,
  resolveLocale: i18n.resolveLocale,
  sanitizeLogicalEnvelopeValue,
  sanitizeLogicalEventDto,
});
const {
  fileSuggestions,
  filterSessions,
  getEvent,
  getTimeline,
  matchTerms,
} = codexSearch;

async function readRawLine(index, relFile, lineNumber, options = {}) {
  let descriptor;
  try {
    descriptor = await codexRolloutStorage.resolveRolloutArtifact(index.sessionsRoot, relFile, {
      allowArchivedHistory: index.sessions.some((session) => (session._historySnapshots
        || session.materializationDescriptor?.payload?.historySnapshots || []).some((entry) => entry.sourceFile === relFile)),
    });
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
  if (!codexRolloutStorage.isHistoryRelativePath(index.sessionsRoot, relFile)) return null;
  const row = await codexRolloutStorage.readLogicalLine(descriptor, lineNumber, options);
  if (!row) return null;
  return { file: relFile, line: lineNumber, raw: row.line, parsed: safeJsonParse(row.line) };
}

function indexedSourceStaleError() {
  const error = new Error('Indexed source changed; reindex required');
  error.name = 'IndexedSourceStaleError';
  error.code = 'INDEXED_SOURCE_STALE';
  error.statusCode = 409;
  return error;
}

// Indexed content met every storage and history rule. A later read that
// breaks one of them shows that the content changed. The decoder also wraps
// system errors, such as a full disk, that say nothing about the content.
function indexedContentError(error) {
  return /^CODEX_(?:HISTORY_\w+|ROLLOUT_STORAGE_INVALID|ROLLOUT_RECORD_TOO_LARGE)$/.test(error?.code)
    && !/^E[A-Z0-9]+$/.test(error.cause?.code) ? indexedSourceStaleError() : error;
}

function validateIndexedCodexRaw(session, raw, sessionRawIds, historySources = null) {
  const expectedLocator = codexSourceLocator(raw?.source);
  const locator = raw?.sourceLocator;
  if (!raw
      || !sessionRawIds.has(raw.rawId)
      || !expectedLocator
      || locator?.type !== expectedLocator.type
      || locator.file !== expectedLocator.file
      || locator.line !== expectedLocator.line
      || !Number.isInteger(raw.source?.line)
      || raw.source.line < 1
      || !raw.sourceLineDigest
      || (historySources ? !historySources.has(normalizeFsPath(raw.source.file))
        : session.sourceFile && normalizeFsPath(raw.source.file) !== normalizeFsPath(session.sourceFile))) {
    throw indexedSourceStaleError();
  }
}

async function readIndexedCodexSourceRowsUncoordinated(index, session, raws, options = {}) {
  const { signal } = options;
  throwIfAborted(signal);
  const groups = new Map();
  const sessionRawIds = new Set((session.rawEvents || []).map((raw) => raw.rawId));
  const owner = index.sessionsById?.get(session.id);
  const historySnapshots = owner?.materializationDescriptor?.payload?.kind === 'rollout-history-v1'
    ? owner.materializationDescriptor.payload.historySnapshots : session._historySnapshots;
  const historySources = historySnapshots ? new Map(historySnapshots.map((snapshot) => [normalizeFsPath(snapshot.sourceFile), snapshot])) : null;
  for (const raw of raws || []) {
    throwIfAborted(signal);
    validateIndexedCodexRaw(session, raw, sessionRawIds, historySources);
    const relFile = raw.source.file;
    if (!groups.has(relFile)) groups.set(relFile, new Map());
    const lines = groups.get(relFile);
    if (!lines.has(raw.source.line)) lines.set(raw.source.line, []);
    lines.get(raw.source.line).push(raw);
  }

  // Verification callers need identity/digest coverage only. In particular, a
  // configuration span can reference many large tool outputs; do not parse or
  // retain their payloads when the caller will discard them.
  const checkedRawIds = options.verifyOnly ? new Set() : null;
  const rowsByRawId = checkedRawIds ? null : new Map();
  const indexedOwner = session.materializationDescriptor
    ? session
    : index.sessionsById?.get(session.id);
  const dependencySet = index.materializationDependencies?.get(
    indexedOwner?.materializationDescriptor?.dependencySetId,
  );
  const transcriptEntries = dependencySet?.entries?.filter((entry) =>
    ['primary_transcript', 'history_transcript'].includes(entry.role))
    || (options.verifyAcceptedPrefix ? (historySnapshots || [{
      sourceFile: session.sourceFile, acceptedBytes: session.bytes,
      digest: session.sourceFingerprint, fileIdentity: session._sourceIdentity,
    }]).map((snapshot) => ({
      pathIdentity: snapshot.sourceFile, acceptedBytes: snapshot.acceptedBytes,
      digest: snapshot.digest, evidence: { fileIdentity: snapshot.fileIdentity },
    })) : []);
  if (options.verifyAcceptedPrefix) {
    if (!transcriptEntries.length) throw indexedSourceStaleError();
    // Include every accepted history dependency, even one with no retained Raw rows.
    for (const entry of transcriptEntries) {
      if (!Number.isSafeInteger(entry.acceptedBytes) || entry.acceptedBytes < 0
          || !entry.digest || !entry.evidence?.fileIdentity) throw indexedSourceStaleError();
      if (!groups.has(entry.pathIdentity)) groups.set(entry.pathIdentity, new Map());
    }
  }
  for (const [relFile, expectedLines] of groups) {
    const transcriptEntry = transcriptEntries.find((entry) => normalizeFsPath(entry.pathIdentity) === normalizeFsPath(relFile));
    if (options.verifyAcceptedPrefix && !transcriptEntry) throw indexedSourceStaleError();
    throwIfAborted(signal);
    let descriptor;
    try {
      descriptor = await codexRolloutStorage.resolveRolloutArtifact(index.sessionsRoot, relFile, {
        compression: transcriptEntry?.evidence?.fileIdentity?.compression,
        allowArchivedHistory: Boolean(historySources?.has(normalizeFsPath(relFile))),
      });
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw indexedSourceStaleError();
      throw indexedContentError(error);
    }
    if (!codexRolloutStorage.isHistoryRelativePath(index.sessionsRoot, relFile)) throw indexedSourceStaleError();
    await options.onFileOpen?.(relFile);
    throwIfAborted(signal);
    let maxLine = 0;
    for (const line of expectedLines.keys()) maxLine = Math.max(maxLine, line);
    const acceptedBytes = transcriptEntry?.acceptedBytes;
    const stream = codexRolloutStorage.createLogicalReadStream(descriptor, {
      signal,
      maxBytes: Number.isSafeInteger(acceptedBytes) ? acceptedBytes : Number.POSITIVE_INFINITY,
    });
    const sourceHash = crypto.createHash('sha256');
    let sourceBytesRead = 0;
    stream.on('data', (chunk) => {
      sourceBytesRead += chunk.length;
      sourceHash.update(chunk);
    });
    const lines = codexRolloutStorage.readLogicalLines(stream, { signal });
    const abortScan = () => {
      stream.destroy();
    };
    signal?.addEventListener('abort', abortScan, { once: true });
    let current = 0;
    try {
      for await (const line of lines) {
        throwIfAborted(signal);
        current += 1;
        options.onSourceLine?.(relFile, current);
        throwIfAborted(signal);
        const expectedRaws = expectedLines.get(current);
        if (expectedRaws) {
          const digest = sourceLineDigest(line);
          for (const raw of expectedRaws) {
            if (digest !== raw.sourceLineDigest) throw indexedSourceStaleError();
            if (checkedRawIds) {
              checkedRawIds.add(raw.rawId);
            } else {
              rowsByRawId.set(raw.rawId, {
                file: relFile,
                line: current,
                raw: line,
                parsed: safeJsonParse(line),
              });
            }
          }
        }
        if (current >= maxLine && descriptor.compression === 'none' && !options.verifyAcceptedPrefix) break;
      }
      throwIfAborted(signal);
      if (transcriptEntry) {
        const verifiedStat = await codexRolloutStorage.acquireRolloutStat(descriptor);
        const digest = sourceHash.digest('base64url');
        if (((descriptor.compression === 'zstd' || options.verifyAcceptedPrefix)
              && (sourceBytesRead !== transcriptEntry.acceptedBytes || digest !== transcriptEntry.digest))
            || !codexRolloutIdentityMatches(
              verifiedStat.fileIdentity,
              transcriptEntry.evidence?.fileIdentity,
            )
            || (descriptor.compression === 'none'
              && !sourceSizeCoversAcceptedBytes(verifiedStat.sizeBigInt, transcriptEntry.acceptedBytes))) {
          throw indexedSourceStaleError();
        }
      }
    } catch (error) {
      throwIfAborted(signal);
      if (error.code === 'ENOENT' && !error.privateCopy) throw indexedSourceStaleError();
      throw indexedContentError(error);
    } finally {
      signal?.removeEventListener('abort', abortScan);
      stream.destroy();
    }
  }

  const result = checkedRawIds || rowsByRawId;
  if (result.size !== (raws || []).length) throw indexedSourceStaleError();
  return result;
}

const FROZEN_EXPORT_ROWS = Symbol('verified frozen export rows');

function frozenCodexDetailLookup(index, session, options) {
  const frozen = options[FROZEN_EXPORT_ROWS];
  return frozen?.index === index && frozen.session === session ? frozen : null;
}

async function readIndexedCodexSourceRows(index, session, raws, options = {}) {
  const frozen = frozenCodexDetailLookup(index, session, options);
  if (frozen) {
    const selected = new Map();
    for (const raw of raws) {
      throwIfAborted(options.signal);
      const row = frozen.rows.get(raw.rawId);
      if (!row) throw indexedSourceStaleError();
      // Detail hydration externalizes attachments in place.
      if (!options.verifyOnly) selected.set(raw.rawId, { ...row, parsed: structuredClone(row.parsed) });
    }
    return options.verifyOnly ? new Set(raws.map((raw) => raw.rawId)) : selected;
  }
  if (options[CODEX_HYDRATION_SLOT_OWNED]) {
    return readIndexedCodexSourceRowsUncoordinated(index, session, raws, options);
  }
  return withCodexHydrationSlot(index, options.signal, () => (
    readIndexedCodexSourceRowsUncoordinated(index, session, raws, options)
  ));
}

async function withFrozenCodexSourceRows(index, session, visit) {
  const rows = await readIndexedCodexSourceRows(index, session, session.rawEvents, { verifyAcceptedPrefix: true });
  const rawById = new Map();
  const rawOwners = new Map();
  const logicalByLayer = new Map();
  const logicalById = new Map();
  const targetLayers = new Map();
  const addTarget = (id, layer) => targetLayers.set(id, targetLayers.has(id) ? null : layer);
  for (const event of session.logicalEvents) {
    if (!logicalByLayer.has(event.layer)) logicalByLayer.set(event.layer, new Map());
    logicalByLayer.get(event.layer).set(event.id, event);
    if (!logicalById.has(event.id)) logicalById.set(event.id, event);
    addTarget(event.id, event.layer);
    for (const rawId of new Set(event.rawRefs.map((ref) => ref.rawId))) {
      if (!rawOwners.has(rawId)) rawOwners.set(rawId, []);
      rawOwners.get(rawId).push(event);
    }
  }
  for (const raw of session.rawEvents) {
    rawById.set(raw.rawId, raw);
    addTarget(raw.rawId, 'raw');
  }
  return visit(rows, { [FROZEN_EXPORT_ROWS]: { index, session, rows, rawById, rawOwners, logicalByLayer, logicalById, targetLayers } });
}

async function hydrateCodexRawEvents(index, session, raws, options = {}) {
  const rowsByRawId = await readIndexedCodexSourceRows(index, session, raws, options);
  return raws.map((residentRaw) => {
    throwIfAborted(options.signal);
    const sourceRow = rowsByRawId.get(residentRaw.rawId);
    const record = sourceRow?.parsed;
    if (!record) throw indexedSourceStaleError();
    const embeddedImages = [];
    const attachmentSummary = codexMessageEvidence.summarizeCodexAttachments(
      codexMessageEvidence.typedItemRecord(record, residentRaw.sessionId)?.payload || record.payload,
    );
    externalizeKnownImageGenerationResult(record, residentRaw.source, embeddedImages);
    externalizeEmbeddedImages(record, residentRaw.source, embeddedImages);
    const hydratedRaw = makeRawEvent(
      record,
      residentRaw.source.line,
      residentRaw.source.file,
      residentRaw.sessionId,
      embeddedImages,
      attachmentSummary,
    );
    return {
      ...residentRaw,
      ...hydratedRaw,
      rawId: residentRaw.rawId,
      line: residentRaw.line,
      sourceLineDigest: residentRaw.sourceLineDigest,
    };
  });
}

async function verifyCodexConfigurationEvidence(index, session, references = [], options = {}) {
  const evidence = new Set(references.map((ref) => ref.rawId));
  const raws = session.rawEvents.filter((raw) => evidence.has(raw.rawId));
  if (raws.length !== evidence.size) throw indexedSourceStaleError();
  // Normal detail verifies requested evidence, not the complete accepted prefix.
  await readIndexedCodexSourceRows(index, session, raws, { ...options, verifyOnly: true });
}

async function verifyCodexTurnLineageSnapshot(index, session, references = [], options = {}) {
  const evidence = new Set(references.map((ref) => ref.rawId));
  const files = new Set();
  const raws = session.rawEvents.filter((raw) => {
    const first = !files.has(raw.source.file);
    files.add(raw.source.file);
    return first || evidence.has(raw.rawId);
  });
  if (references.some((ref) => !raws.some((raw) => raw.rawId === ref.rawId))) throw indexedSourceStaleError();
  await readIndexedCodexSourceRows(index, session, raws, { ...options, verifyAcceptedPrefix: true, verifyOnly: true });
}

async function buildHydratedEventDetail(index, session, eventId, layer = 'main', options = {}) {
  return withCodexHydrationSlot(index, options.signal, async () => {
    const frozen = frozenCodexDetailLookup(index, session, options);
    let raws;
    if (layer === 'raw') {
      const raw = frozen ? frozen.rawById.get(eventId) : session.rawEvents.find((candidate) => candidate.rawId === eventId);
      if (!raw) return null;
      raws = [raw];
    } else {
      const logical = frozen ? frozen.logicalByLayer.get(layer)?.get(eventId)
        : session.logicalEvents.find((candidate) => candidate.id === eventId && candidate.layer === layer);
      if (!logical) return null;
      raws = rawEventsForLogicalEvent(session, logical, frozen?.rawById);
    }
    const hydratedRaws = await hydrateCodexRawEvents(index, session, raws, {
      ...options,
      [CODEX_HYDRATION_SLOT_OWNED]: true,
    });
    throwIfAborted(options.signal);
    if (options.onStopActivity) {
      const activities = hydratedRaws.map(codexMessageEvidence.semanticRaw)
        .filter(raw => raw.recordType === 'event_msg' && raw.payloadType === 'sub_agent_activity');
      if (activities.length === 1) options.onStopActivity(activities[0].parsed.payload);
    }
    const historyReference = resolveHistoryReference(session, frozen ? frozen.logicalById.get(eventId)
      : session.logicalEvents.find((event) => event.id === eventId));
    return buildEventDetail({ ...session, rawEvents: hydratedRaws }, eventId, layer, { ...options, referenceSession: session,
      historyReference, historyOwnerId: historyOwner(session), rawOwners: frozen?.rawOwners });
  });
}

async function buildFoldedCodeModePresentation(index, session, event, rawById, options = {}) {
  // Folded labels and previews come from the exec declaration. Output and wait
  // rows can contain a much larger inventory and are only hydrated for full Detail.
  const rawId = codeModeExecPhase(event)?.callRef?.rawId;
  const call = rawId && event.rawRefs.some((ref) => ref.rawId === rawId)
    ? rawById.get(rawId) : null;
  return withCodexHydrationSlot(index, options.signal, async () => {
    const raws = call ? await hydrateCodexRawEvents(index, session, [call], {
      ...options, [CODEX_HYDRATION_SLOT_OWNED]: true,
    }) : [];
    throwIfAborted(options.signal);
    return codexDetailBuilder.buildFoldedCodeModePresentation(event, raws, session, options.locale);
  });
}

async function readIndexedCodexRawRecord(index, session, raw, options = {}) {
  if (!options[CODEX_HYDRATION_SLOT_OWNED]) {
    return withCodexHydrationSlot(index, options.signal, () => readIndexedCodexRawRecord(index, session, raw, {
      ...options,
      [CODEX_HYDRATION_SLOT_OWNED]: true,
    }));
  }
  const rowsByRawId = await readIndexedCodexSourceRows(index, session, [raw], options);
  throwIfAborted(options.signal);
  return rowsByRawId.get(raw.rawId) || null;
}

function resolveIndexedCodexLegacyRaw(index, file, line) {
  if (typeof file !== 'string' || !file || !Number.isSafeInteger(line) || line < 1) return null;
  if (index?.legacyRawOwners?.schemaVersion === 2) {
    return codexLegacyRawOwners.resolveCodexV2(index, file, line);
  }
  const normalizedFile = normalizeFsPath(file);
  const payload = index?.legacyRawOwners?.payload;
  const encodedOwner = payload?.files?.[normalizedFile]?.[String(line)];
  if (typeof encodedOwner !== 'string' || !encodedOwner) return null;
  const separator = encodedOwner.indexOf(':');
  if (separator < 1) return null;
  const sessionIndex = Number(encodedOwner.slice(0, separator));
  const rawIdHint = encodedOwner.slice(separator + 1);
  const sessionId = payload?.sessionIds?.[sessionIndex];
  if (!Number.isSafeInteger(sessionIndex)
      || sessionIndex < 0
      || typeof sessionId !== 'string'
      || !sessionId
      || !rawIdHint) return null;
  return { sessionId, rawIdHint, line };
}

function jsonPathValue(value, jsonPath) {
  let current = value;
  for (const key of jsonPath || []) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  return current;
}

function imagePreviewError(statusCode, error, code = '') {
  return { statusCode, error, ...(code ? { code } : {}) };
}

function decodeImagePreviewDataUrl(value, options = {}) {
  const maxEncodedChars = options.maxEncodedChars ?? IMAGE_PREVIEW_MAX_ENCODED_CHARS;
  const maxDecodedBytes = options.maxDecodedBytes ?? IMAGE_PREVIEW_MAX_DECODED_BYTES;
  const inspected = inspectSupportedImageDataUrl(value);
  if (!inspected) return imagePreviewError(422, 'Image preview payload is malformed');
  if (inspected.encodedLength > maxEncodedChars || inspected.estimatedBytes > maxDecodedBytes) {
    return imagePreviewError(413, 'Image preview is too large');
  }
  const compact = inspected.payload.replace(/\s+/g, '');
  if (!compact || compact.length % 4 !== 0 || !/^(?:[a-z0-9+/]{4})*(?:[a-z0-9+/]{2}==|[a-z0-9+/]{3}=)?$/i.test(compact)) {
    return imagePreviewError(422, 'Image preview payload is malformed');
  }
  const bytes = Buffer.from(compact, 'base64');
  if (bytes.length > maxDecodedBytes) return imagePreviewError(413, 'Image preview is too large');
  return {
    bytes,
    mimeType: inspected.mimeType,
  };
}

async function readImagePreview(index, sessionOrId, eventId, previewId, options = {}) {
  if (!options[CODEX_HYDRATION_SLOT_OWNED]) {
    return withCodexHydrationSlot(index, options.signal, () => readImagePreview(
      index,
      sessionOrId,
      eventId,
      previewId,
      { ...options, [CODEX_HYDRATION_SLOT_OWNED]: true },
    ));
  }
  const session = sessionOrId && typeof sessionOrId === 'object'
    ? sessionOrId
    : index.sessionsById.get(sessionOrId);
  if (!session) return imagePreviewError(404, 'Unknown session');
  const event = session.logicalEvents.find((candidate) => candidate.id === eventId);
  if (!event) return imagePreviewError(404, 'Unknown event');
  const raws = rawEventsForLogicalEvent(session, event);
  let selectedRaw = null;
  let descriptor = null;
  for (const raw of raws) {
    const match = (raw.embeddedImages || []).find((image) => image.previewId === previewId);
    if (!match) continue;
    selectedRaw = raw;
    descriptor = match;
    break;
  }
  if (!descriptor || !selectedRaw) return imagePreviewError(404, 'Unknown image preview');
  if (options.expectedSourceKind) {
    validateCanonicalRawEventShape(selectedRaw, options.expectedSourceKind);
  }
  if (descriptor.source.file !== selectedRaw.source.file || descriptor.source.line !== selectedRaw.source.line) {
    return imagePreviewError(409, 'Image preview source is stale', 'INDEXED_SOURCE_STALE');
  }
  let sourceRow;
  try {
    const rowsByRawId = await readIndexedCodexSourceRows(index, session, [selectedRaw], options);
    sourceRow = rowsByRawId.get(selectedRaw.rawId);
  } catch (error) {
    if (error.code === 'INDEXED_SOURCE_STALE') {
      return imagePreviewError(409, 'Image preview source is stale', error.code);
    }
    throw error;
  }
  throwIfAborted(options.signal);
  if (!sourceRow?.parsed) return imagePreviewError(409, 'Image preview source is stale', 'INDEXED_SOURCE_STALE');
  const value = jsonPathValue(sourceRow.parsed, descriptor.source.jsonPath);
  const inspected = inspectSupportedImagePayload(value, descriptor.encoding);
  if (!inspected || inspected.mimeType !== descriptor.mimeType) {
    return imagePreviewError(409, 'Image preview source is stale', 'INDEXED_SOURCE_STALE');
  }
  if (inspected.encodedLength > IMAGE_PREVIEW_MAX_ENCODED_CHARS
      || inspected.estimatedBytes > IMAGE_PREVIEW_MAX_DECODED_BYTES) {
    return imagePreviewError(413, 'Image preview payload is too large');
  }
  if (imagePresentationKey(value, inspected.mimeType) !== descriptor.dedupeKey) {
    return imagePreviewError(409, 'Image preview source is stale', 'INDEXED_SOURCE_STALE');
  }
  throwIfAborted(options.signal);
  if (descriptor.encoding === 'bare_base64') {
    const decoded = decodeImagePreviewDataUrl(`data:${descriptor.mimeType};base64,${inspected.payload}`);
    if (decoded.error === 'Image preview payload is malformed') return imagePreviewError(422, decoded.error);
    throwIfAborted(options.signal);
    return decoded;
  }
  const decoded = decodeImagePreviewDataUrl(value);
  throwIfAborted(options.signal);
  return decoded;
}

// Test-only introspection for focused equivalence coverage; this is not a supported runtime API.
const __testOnly = Object.freeze({
  buildUncompactedIndexForDetailTests: (options) => buildIndex({
    ...options,
    retainFullSourceRecordsForTests: true,
  }),
  buildCacheObservationResidentOracleForTests: (options) => buildIndex({
    ...options,
    cacheObservationForTests: true,
  }),
  compactCodexRawEvent,
  formatResetTime,
  isReusableCompactSession,
  materializeCodexSessionWithoutCacheForTests: (args) => (
    materializeCodexSessionInternal(args, { cacheObservation: false })
  ),
  isEcmaScriptWhitespace,
  resetTimeCacheLimit: RESET_TIME_CACHE_LIMIT,
  resetTimeCacheSize: () => resetTimeCache.size,
  sessionReviewMarkers,
  truncate,
});

module.exports = {
  verifyCodexConfigurationEvidence,
  verifyCodexTurnLineageSnapshot,
  __testOnly,
  buildCodexLegacyRawOwnerIndex,
  buildHydratedEventDetail,
  buildFoldedCodeModePresentation,
  buildIndex,
  buildSourceBackedIndex,
  discoverProjects,
  decodeImagePreviewDataUrl,
  discoverConfiguredProjects,
  buildEventDetail,
  fileSuggestions,
  filterSessions,
  getEvent,
  getTimeline,
  eventKindCatalog,
  readImagePreview,
  resolveIndexedCodexLegacyRaw,
  readIndexedCodexRawRecord,
  readIndexedCodexSourceRows,
  withFrozenCodexSourceRows,
  frozenCodexDetailLookup,
  readRawLine,
  sourceLineDigest,
  normalizeFsPath,
  isPathInsideOrSame,
  matchTerms,
  normalizeCodeModeRequest,
  materializeCodexSession,
  materializedPrivateFields: CODEX_MATERIALIZATION_PRIVATE_FIELDS,
  legacyRawSessionFacts,
  query: codexSearch,
  validateCodexLegacyRawOwnerIndex,
  validateCodexLegacyRawOwnerIndexForCommit,
  validateCodexMaterializationDescriptor,
  validateCodexMaterializedPrivateState,
};
