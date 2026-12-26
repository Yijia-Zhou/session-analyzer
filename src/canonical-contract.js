'use strict';

const {
  CACHE_OBSERVATION_SCHEMA_VERSION,
  COMPARISON_STATE,
  POLICY_GATE_REASON_CODE_ORDER,
  cacheDiscontinuityReasonCodesForValidatedObservations,
  cachedInputDeltaTokens,
  createEmptyCacheDiscontinuityLinks,
  inputDeltaBasisPoints,
  inputDeltaTokens,
  isNormalizedCacheObservation,
  isPolicyGateReasonCode,
  isPublicComparisonState,
  reuseBasisPoints,
} = require('./cache-observation');
const { PROFILE: LEGACY_RAW_V2_PROFILE } = require('./legacy-raw-owner-budget');
const {
  ENCODING: CODEX_LEGACY_RAW_V2_ENCODING,
  exactPayloadByteCount,
  exactPayloadByteCountForCommit,
} = require('./codex-legacy-raw-owners');
const { plainValueByteLength } = require('./plain-value-stream');
const LEGACY_RAW_V2_DEFER_BYTE_COUNT = Symbol('legacyRawV2DeferByteCount');

// Small adapter -> shared-runtime contract. This is deliberately structural:
// source adapters keep ownership of source-specific interpretation, locators,
// and raw payloads. The shared runtime only requires the identity and
// collection fields it actually consumes.
const CANONICAL_LAYERS = new Set(['main', 'protocol']);
const INDEXED_SESSION_STRING_FIELDS = Object.freeze([
  'id',
  'sourceKind',
  'sourceSessionId',
  'sourceDerivedId',
  'sourceClientVersion',
  'projectAssociation',
  'title',
  'sourceFile',
  'agentNickname',
  'primarySessionMetaKind',
  'derivedRunId',
  'startedAt',
  'updatedAt',
]);
const INDEXED_SESSION_COUNT_FIELDS = Object.freeze([
  'turns',
  'messages',
  'userMessages',
  'assistantMessages',
  'reasoning',
  'toolCalls',
  'failedCommands',
  'issueEvents',
  'patches',
  'compactions',
  'aborts',
  'errors',
  'protocol',
  'planArtifacts',
  'planEvents',
]);
const INDEXED_SESSION_RELATIONSHIP_STRING_FIELDS = Object.freeze([
  'parentSessionId',
  'forkedFromSessionId',
  'forkStorageMode',
  'forkedAt',
  'forkPointUuid',
  'forkContinuationState',
  'supersededBySessionId',
  'supersededAt',
  'supersededReason',
]);
const INDEXED_SESSION_OPTIONAL_FIELDS = Object.freeze([
  'historyMayBeIncomplete',
  'attachedThread',
  'codexAgentPath',
  'codexRootSessionId',
  'derivedRelationship',
  'subagentToolUseId',
  'spawnDepth',
]);
const INDEXED_SESSION_CARRIED_FIELDS = Object.freeze([
  ...INDEXED_SESSION_STRING_FIELDS,
  'bytes',
  'lineCount',
  'cwdSet',
  'counts',
  'rawEventCount',
  'logicalEventCount',
  ...INDEXED_SESSION_RELATIONSHIP_STRING_FIELDS,
  'parentSessionInferred',
  'forkEvidence',
  'inheritedContext',
  'summary',
  ...INDEXED_SESSION_OPTIONAL_FIELDS,
]);
const INDEXED_SESSION_ALLOWED_FIELDS = new Set([
  ...INDEXED_SESSION_CARRIED_FIELDS,
  'materializationDescriptor',
  'queryShardId',
  'queryProjectionDigest',
]);
const STRICT_INDEXED_FORBIDDEN_FIELDS = Object.freeze([
  'rawEvents',
  'logicalEvents',
  'analysis',
  'presentationIndexes',
  '_logicalEvents',
  '_canonicalRawDigests',
  '_reviewMarkers',
]);
const MATERIALIZED_ALWAYS_FORBIDDEN_PRIVATE_FIELDS = new Set([
  '_logicalEvents',
  '_canonicalRawDigests',
  '_reviewMarkers',
]);
const MATERIALIZED_SESSION_ALLOWED_PUBLIC_FIELDS = new Set([
  ...INDEXED_SESSION_CARRIED_FIELDS,
  'materializationSnapshotId',
  'rawEvents',
  'logicalEvents',
  'analysis',
  'presentationIndexes',
]);
const MATERIALIZED_ANALYSIS_FIELDS = Object.freeze([
  'sessionId',
  'title',
  'counts',
  'toolUsage',
  'failedCommands',
  'slowCommands',
  'patchedFiles',
  'tokenStats',
  'timelineStats',
  'protocolStats',
]);
const MATERIALIZED_PRESENTATION_INDEX_FIELDS = Object.freeze([
  'codeModeDeclaredRequests',
  'cacheDiscontinuityLinks',
  'backgroundTerminalRequests',
  'backgroundTerminalOrigins',
  'backgroundTerminalContinuations',
]);
const CACHE_OBSERVATION_FIELDS = Object.freeze([
  'schemaVersion',
  'inputTokens',
  'cachedInputTokens',
  'uncachedInputTokens',
  'outputTokens',
  'totalTokens',
  'reuseBasisPoints',
  'comparison',
]);
const CACHE_OBSERVATION_COMPARISON_FIELDS = Object.freeze([
  'state',
  'reasonCodes',
  'previousEventId',
  'elapsedMs',
  'previousInputTokens',
  'inputDeltaTokens',
  'inputDeltaBasisPoints',
  'previousCachedInputTokens',
  'cachedInputDeltaTokens',
  'previousReuseBasisPoints',
]);
const CODE_MODE_REQUEST_EVIDENCE = 'declared_source';

const CANONICAL_CONTRACT = Object.freeze({
  index: Object.freeze([
    'sourceKind',
    'repoRoot',
    'sessions',
    'sessionsById',
  ]),
  session: Object.freeze([
    'id',
    'sourceKind',
    'rawEvents',
    'logicalEvents',
    'counts.messages',
    'counts.toolCalls',
    'counts.failedCommands',
  ]),
  logicalEvent: Object.freeze([
    'id',
    'sourceKind',
    'kind',
    'layer',
    'timestamp',
    'rawRefs',
  ]),
  rawEvent: Object.freeze([
    'rawId',
    'sourceKind',
  ]),
  rawReference: Object.freeze([
    'rawId',
  ]),
});

function contractError(owner, field, expectation) {
  const error = new Error(`Canonical ${owner}.${field} ${expectation}`);
  error.code = 'CANONICAL_CONTRACT_VIOLATION';
  return error;
}

function missingOwnership(owner) {
  const error = new Error(`Missing source ownership on ${owner}`);
  error.code = 'MISSING_SOURCE_OWNERSHIP';
  return error;
}

function ownershipMismatch(owner, expected, actual) {
  const error = new Error(`Source ownership mismatch on ${owner}: expected ${expected}, received ${actual}`);
  error.code = 'SOURCE_OWNERSHIP_MISMATCH';
  return error;
}

function requireObject(value, owner) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw contractError(owner, '<value>', 'must be an object');
  }
  return value;
}

function requireString(value, owner, field, { nonEmpty = false } = {}) {
  if (typeof value !== 'string' || (nonEmpty && value.trim() === '')) {
    throw contractError(owner, field, nonEmpty ? 'must be a non-empty string' : 'must be a string');
  }
  return value;
}

function requireArray(value, owner, field) {
  if (!Array.isArray(value)) throw contractError(owner, field, 'must be an array');
  return value;
}

function requireNonNegativeNumber(value, owner, field) {
  if (!Number.isFinite(value) || value < 0) {
    throw contractError(owner, field, 'must be a finite non-negative number');
  }
  return value;
}

function requireNonNegativeSafeInteger(value, owner, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw contractError(owner, field, 'must be a non-negative safe integer');
  }
  return value;
}

function requireBoolean(value, owner, field) {
  if (typeof value !== 'boolean') throw contractError(owner, field, 'must be a boolean');
  return value;
}

function requireNullableNonNegativeSafeInteger(value, owner, field) {
  if (value !== null) requireNonNegativeSafeInteger(value, owner, field);
  return value;
}

function requireNullableSafeInteger(value, owner, field) {
  if (value !== null && !Number.isSafeInteger(value)) {
    throw contractError(owner, field, 'must be a safe integer or null');
  }
  return value;
}

function requirePlainObject(value, owner, field = '<value>') {
  requireObject(value, owner);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw contractError(owner, field, 'must be a plain object');
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'symbol') throw contractError(owner, field, 'must not contain symbol properties');
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) {
      throw contractError(owner, `${field}.${key}`, 'must be an enumerable data property');
    }
  }
  return value;
}

function requireExactOwnKeys(value, expectedKeys, owner) {
  const actualKeys = Object.keys(value).sort();
  const sortedExpected = [...expectedKeys].sort();
  if (actualKeys.length !== sortedExpected.length
    || actualKeys.some((key, index) => key !== sortedExpected[index])) {
    throw contractError(owner, '<keys>', `must contain exactly ${sortedExpected.join(', ')}`);
  }
}

function requirePlainMap(value, owner, field) {
  if (!(value instanceof Map)
      || Object.getPrototypeOf(value) !== Map.prototype
      || Reflect.ownKeys(value).length !== 0) {
    throw contractError(owner, field, 'must be a plain Map without custom properties');
  }
  return value;
}

function createEmptyMaterializedPresentationIndexes() {
  return {
    codeModeDeclaredRequests: new Map(),
    backgroundTerminalRequests: new Map(),
    backgroundTerminalOrigins: new Map(),
    backgroundTerminalContinuations: new Map(),
    cacheDiscontinuityLinks: createEmptyCacheDiscontinuityLinks(),
  };
}

function validateBoundedPlainValue(value, owner, limits = {}) {
  const state = {
    entries: 0,
    seen: new Set(),
    maxDepth: limits.maxDepth ?? 8,
    scalable: limits.scalable === true,
    maxEntries: limits.maxEntries ?? 16_384,
    maxStringBytes: limits.maxStringBytes ?? 64 * 1024,
    allowUndefined: limits.allowUndefined === true,
  };
  const visit = (current, depth, path) => {
    if (depth > state.maxDepth) throw contractError(owner, path, 'exceeds maximum depth');
    if (current === undefined && state.allowUndefined) {
      state.entries += 1;
    } else if (current === null || typeof current === 'boolean') {
      return;
    } else if (typeof current === 'string') {
      if (!state.scalable && Buffer.byteLength(current, 'utf8') > state.maxStringBytes) {
        throw contractError(owner, path, 'exceeds maximum string bytes');
      }
      state.entries += 1;
    } else if (typeof current === 'number') {
      if (!Number.isFinite(current)) throw contractError(owner, path, 'must be finite');
      state.entries += 1;
    } else if (Array.isArray(current)) {
      if (state.seen.has(current)) throw contractError(owner, path, 'must be acyclic');
      state.seen.add(current);
      const keys = Reflect.ownKeys(current);
      for (const key of keys) {
        if (typeof key === 'symbol') throw contractError(owner, path, 'must not contain symbol properties');
        if (key === 'length') continue;
        if (!/^(?:0|[1-9]\d*)$/.test(key) || Number(key) >= current.length) {
          throw contractError(owner, `${path}.${key}`, 'must not contain extra properties');
        }
        const descriptor = Object.getOwnPropertyDescriptor(current, key);
        if (!Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) {
          throw contractError(owner, `${path}[${key}]`, 'must be an enumerable data property');
        }
      }
      for (let index = 0; index < current.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(current, String(index));
        if (!descriptor) throw contractError(owner, `${path}[${index}]`, 'must not be sparse');
        visit(descriptor.value, depth + 1, `${path}[${index}]`);
      }
      state.seen.delete(current);
      state.entries += current.length;
    } else if (current && typeof current === 'object') {
      requirePlainObject(current, owner, path);
      if (state.seen.has(current)) throw contractError(owner, path, 'must be acyclic');
      state.seen.add(current);
      for (const [key, nested] of Object.entries(current)) {
        if (!state.scalable && Buffer.byteLength(key, 'utf8') > state.maxStringBytes) {
          throw contractError(owner, `${path}.${key}`, 'has an overlong key');
        }
        visit(nested, depth + 1, `${path}.${key}`);
      }
      state.seen.delete(current);
      state.entries += Object.keys(current).length;
    } else {
      throw contractError(owner, path, 'must be a JSON-compatible plain value');
    }
    if (!state.scalable && state.entries > state.maxEntries) throw contractError(owner, path, 'exceeds maximum entries');
  };
  visit(value, 0, '<value>');
  return value;
}

function requireCanonicalSourceKind(value, owner) {
  if (typeof value !== 'string' || value.trim() === '') throw missingOwnership(owner);
  const sourceKind = value.trim();
  if (sourceKind !== value || sourceKind !== sourceKind.toLowerCase()) {
    throw contractError(owner, 'sourceKind', 'must use the exact canonical spelling');
  }
  return sourceKind;
}

function validateCanonicalIndexFields(index) {
  requireObject(index, 'index');
  const sourceKind = requireCanonicalSourceKind(index.sourceKind, 'index');
  requireString(index.repoRoot, 'index', 'repoRoot', { nonEmpty: true });
  if (!(index.sessionsById instanceof Map)) {
    throw contractError('index', 'sessionsById', 'must be a Map');
  }
  return sourceKind;
}

function validateCanonicalSessionsProperty(index, { allowUninspectableSessions = false } = {}) {
  const property = inspectDataProperty(index, 'sessions');
  if (property.kind === 'missing') {
    throw contractError('index', 'sessions', 'must be an array');
  }
  if (property.kind === 'accessor') {
    if (!allowUninspectableSessions) {
      throw contractError('index', 'sessions', 'must be a data-property array');
    }
    return { inspectable: false, sessions: [] };
  }
  if (!Array.isArray(property.value)) throw contractError('index', 'sessions', 'must be an array');
  return { inspectable: true, sessions: property.value };
}

function validateCanonicalSessionShape(session, expectedSourceKind = '') {
  requireObject(session, 'session');
  requireString(session.id, 'session', 'id', { nonEmpty: true });
  const sourceKind = requireCanonicalSourceKind(session.sourceKind, `session ${session.id}`);
  if (expectedSourceKind && sourceKind !== expectedSourceKind) {
    throw ownershipMismatch(`session ${session.id}`, expectedSourceKind, sourceKind);
  }
  requireArray(session.rawEvents, `session ${session.id}`, 'rawEvents');
  requireArray(session.logicalEvents, `session ${session.id}`, 'logicalEvents');
  requireObject(session.counts, `session ${session.id}.counts`);
  requireNonNegativeNumber(session.counts.messages, `session ${session.id}`, 'counts.messages');
  requireNonNegativeNumber(session.counts.toolCalls, `session ${session.id}`, 'counts.toolCalls');
  requireNonNegativeNumber(session.counts.failedCommands, `session ${session.id}`, 'counts.failedCommands');
  return sourceKind;
}

function validateCanonicalIndexedSessionShape(
  session,
  expectedSourceKind = '',
  { allowResidentComplete = false } = {},
) {
  if (allowResidentComplete) return validateCanonicalSessionShape(session, expectedSourceKind);

  requirePlainObject(session, 'indexed session');
  const owner = `indexed session ${session.id || '<unknown>'}`;
  for (const field of Object.keys(session)) {
    if (!INDEXED_SESSION_ALLOWED_FIELDS.has(field)) {
      throw contractError(owner, field, 'is not an allowed indexed field');
    }
  }
  for (const field of STRICT_INDEXED_FORBIDDEN_FIELDS) {
    if (Object.hasOwn(session, field)) throw contractError(owner, field, 'must not be retained');
  }
  for (const field of INDEXED_SESSION_STRING_FIELDS) {
    requireString(session[field], owner, field, { nonEmpty: field === 'id' });
  }
  const sourceKind = requireCanonicalSourceKind(session.sourceKind, owner);
  if (expectedSourceKind && sourceKind !== expectedSourceKind) {
    throw ownershipMismatch(owner, expectedSourceKind, sourceKind);
  }
  if (Object.hasOwn(session, 'historyMayBeIncomplete') && session.historyMayBeIncomplete !== true) {
    throw contractError(owner, 'historyMayBeIncomplete', 'must be true when present');
  }
  requireNonNegativeSafeInteger(session.bytes, owner, 'bytes');
  requireNonNegativeSafeInteger(session.lineCount, owner, 'lineCount');
  const cwdSet = requireArray(session.cwdSet, owner, 'cwdSet');
  const cwdSeen = new Set();
  for (const cwd of cwdSet) {
    requireString(cwd, owner, 'cwdSet entry');
    if (cwdSeen.has(cwd)) throw contractError(owner, 'cwdSet', 'must be deduplicated');
    cwdSeen.add(cwd);
  }

  requirePlainObject(session.counts, `${owner}.counts`);
  requireExactOwnKeys(session.counts, INDEXED_SESSION_COUNT_FIELDS, `${owner}.counts`);
  for (const field of INDEXED_SESSION_COUNT_FIELDS) {
    requireNonNegativeSafeInteger(session.counts[field], owner, `counts.${field}`);
  }
  requireNonNegativeSafeInteger(session.rawEventCount, owner, 'rawEventCount');
  requireNonNegativeSafeInteger(session.logicalEventCount, owner, 'logicalEventCount');
  for (const field of INDEXED_SESSION_RELATIONSHIP_STRING_FIELDS) {
    requireString(session[field], owner, field);
  }
  requireBoolean(session.parentSessionInferred, owner, 'parentSessionInferred');
  for (const field of ['forkEvidence', 'inheritedContext']) {
    if (session[field] !== null) {
      validateBoundedPlainValue(session[field], `${owner}.${field}`);
      if (Buffer.byteLength(JSON.stringify(session[field]), 'utf8') > 256 * 1024) {
        throw contractError(owner, field, 'exceeds maximum accounted bytes');
      }
    }
  }

  requirePlainObject(session.summary, `${owner}.summary`);
  requireExactOwnKeys(
    session.summary,
    ['topTools', 'failedCommandCount', 'patchedFiles', 'protocolCount'],
    `${owner}.summary`,
  );
  const topTools = requireArray(session.summary.topTools, owner, 'summary.topTools');
  const patchedFiles = requireArray(session.summary.patchedFiles, owner, 'summary.patchedFiles');
  if (topTools.length > 5) throw contractError(owner, 'summary.topTools', 'must contain at most 5 entries');
  if (patchedFiles.length > 5) throw contractError(owner, 'summary.patchedFiles', 'must contain at most 5 entries');
  topTools.forEach((entry, index) => {
    requirePlainObject(entry, `${owner}.summary.topTools[${index}]`);
    validateBoundedPlainValue(entry, `${owner}.summary.topTools[${index}]`);
  });
  patchedFiles.forEach((entry, index) => validateBoundedPlainValue(entry, `${owner}.summary.patchedFiles[${index}]`));
  requireNonNegativeSafeInteger(session.summary.failedCommandCount, owner, 'summary.failedCommandCount');
  requireNonNegativeSafeInteger(session.summary.protocolCount, owner, 'summary.protocolCount');
  if (Buffer.byteLength(JSON.stringify(session.summary), 'utf8') > 256 * 1024) {
    throw contractError(owner, 'summary', 'exceeds maximum accounted bytes');
  }

  requirePlainObject(session.materializationDescriptor, `${owner}.materializationDescriptor`);
  requireExactOwnKeys(
    session.materializationDescriptor,
    ['schemaVersion', 'dependencySetId', 'sourceSnapshotId', 'payload'],
    `${owner}.materializationDescriptor`,
  );
  if (session.materializationDescriptor.schemaVersion !== 1) {
    throw contractError(owner, 'materializationDescriptor.schemaVersion', 'must equal 1');
  }
  requireString(
    session.materializationDescriptor.dependencySetId,
    owner,
    'materializationDescriptor.dependencySetId',
    { nonEmpty: true },
  );
  requireString(
    session.materializationDescriptor.sourceSnapshotId,
    owner,
    'materializationDescriptor.sourceSnapshotId',
    { nonEmpty: true },
  );
  // Source adapters retain exact payload schemas and snapshot identity.
  // Encoded size is not evidence that a structurally valid descriptor is corrupt.
  validateBoundedPlainValue(session.materializationDescriptor.payload,
    `${owner}.materializationDescriptor.payload`, { scalable: true });
  requireString(session.queryShardId, owner, 'queryShardId', { nonEmpty: true });
  if (session.queryShardId !== session.id) throw contractError(owner, 'queryShardId', 'must equal id');
  requireString(session.queryProjectionDigest, owner, 'queryProjectionDigest', { nonEmpty: true });
  if (!/^[A-Za-z0-9_-]{43}$/u.test(session.queryProjectionDigest)) {
    throw contractError(owner, 'queryProjectionDigest', 'must be a SHA-256 base64url digest');
  }

  if (Object.hasOwn(session, 'codexAgentPath') && (sourceKind !== 'codex'
      || typeof session.codexAgentPath !== 'string' || session.codexAgentPath.length > 1000)) {
    throw contractError(owner, 'codexAgentPath', 'must be a bounded Codex worker path');
  }
  if (Object.hasOwn(session, 'codexRootSessionId') && (sourceKind !== 'codex' || !session.codexAgentPath
      || typeof session.codexRootSessionId !== 'string' || !/^[a-f0-9]{32}$/u.test(session.codexRootSessionId))) {
    throw contractError(owner, 'codexRootSessionId', 'must be a normalized Codex root UUID');
  }
  if (Object.hasOwn(session, 'attachedThread')) {
    const attachment = session.attachedThread;
    requirePlainObject(attachment, `${owner}.attachedThread`);
    requireExactOwnKeys(attachment, ['kind', 'parentSessionId'], `${owner}.attachedThread`);
    if (sourceKind !== 'codex' || !['attached_thread', 'tui_side_chat'].includes(attachment.kind)
        || typeof attachment.parentSessionId !== 'string' || attachment.parentSessionId.length > 36) {
      throw contractError(owner, 'attachedThread', 'must contain a recorded Codex attachment');
    }
  }
  if (Object.hasOwn(session, 'derivedRelationship') && session.derivedRelationship !== null) {
    validateBoundedPlainValue(session.derivedRelationship, `${owner}.derivedRelationship`);
    if (Buffer.byteLength(JSON.stringify(session.derivedRelationship), 'utf8') > 256 * 1024) {
      throw contractError(owner, 'derivedRelationship', 'exceeds maximum accounted bytes');
    }
  }
  if (Object.hasOwn(session, 'subagentToolUseId')) {
    requireString(session.subagentToolUseId, owner, 'subagentToolUseId');
  }
  if (Object.hasOwn(session, 'spawnDepth')
    && session.spawnDepth !== null) {
    requireNonNegativeSafeInteger(session.spawnDepth, owner, 'spawnDepth');
  }
  return sourceKind;
}

function validateCanonicalDependencySet(dependencySet, expectedSourceKind, expectedId = '') {
  requirePlainObject(dependencySet, 'materialization dependency set');
  requireExactOwnKeys(
    dependencySet,
    ['schemaVersion', 'id', 'sourceKind', 'entries'],
    'materialization dependency set',
  );
  if (dependencySet.schemaVersion !== 1) {
    throw contractError('materialization dependency set', 'schemaVersion', 'must equal 1');
  }
  requireString(dependencySet.id, 'materialization dependency set', 'id', { nonEmpty: true });
  if (expectedId && dependencySet.id !== expectedId) {
    throw contractError('materialization dependency set', 'id', `must equal ${expectedId}`);
  }
  const sourceKind = requireCanonicalSourceKind(
    dependencySet.sourceKind,
    `materialization dependency set ${dependencySet.id}`,
  );
  if (expectedSourceKind && sourceKind !== expectedSourceKind) {
    throw ownershipMismatch(
      `materialization dependency set ${dependencySet.id}`,
      expectedSourceKind,
      sourceKind,
    );
  }
  const entries = requireArray(
    dependencySet.entries,
    `materialization dependency set ${dependencySet.id}`,
    'entries',
  );
  const existenceValues = new Set(['present', 'absent']);
  const kindValues = new Set(['file', 'directory']);
  const policyValues = new Set(['accepted_prefix', 'exact', 'copied_value', 'directory_snapshot']);
  entries.forEach((entry, index) => {
    const owner = `materialization dependency set ${dependencySet.id}.entries[${index}]`;
    requirePlainObject(entry, owner);
    requireExactOwnKeys(entry, [
      'role',
      'pathIdentity',
      'existence',
      'kind',
      'policy',
      'acceptedBytes',
      'lineCount',
      'digest',
      'directoryEntries',
      'evidence',
    ], owner);
    requireString(entry.role, owner, 'role', { nonEmpty: true });
    requireString(entry.pathIdentity, owner, 'pathIdentity', { nonEmpty: true });
    if (!existenceValues.has(entry.existence)) {
      throw contractError(owner, 'existence', 'must be present or absent');
    }
    if (!kindValues.has(entry.kind)) throw contractError(owner, 'kind', 'must be file or directory');
    if (!policyValues.has(entry.policy)) throw contractError(owner, 'policy', 'is invalid');
    requireNonNegativeSafeInteger(entry.acceptedBytes, owner, 'acceptedBytes');
    requireNonNegativeSafeInteger(entry.lineCount, owner, 'lineCount');
    requireString(entry.digest, owner, 'digest');
    const directoryEntries = requireArray(entry.directoryEntries, owner, 'directoryEntries');
    directoryEntries.forEach((value) => requireString(value, owner, 'directoryEntries entry'));
    if (entry.evidence !== null) {
      validateBoundedPlainValue(entry.evidence, `${owner}.evidence`, {
        scalable: true,
      });
    }
    if (entry.existence === 'absent'
      && (entry.acceptedBytes !== 0
        || entry.lineCount !== 0
        || entry.digest !== ''
        || entry.directoryEntries.length !== 0)) {
      throw contractError(owner, '<absence>', 'must use zero/empty accepted values');
    }
  });
  return plainValueByteLength(dependencySet);
}

function validateCanonicalLegacyRawOwnerIndex(legacyRawOwners, expectedSourceKind, options = {}) {
  requirePlainObject(legacyRawOwners, 'legacy Raw owner index');
  if (!options.requireEmpty && legacyRawOwners.schemaVersion === 2) {
    const policy = options.policy || LEGACY_RAW_V2_PROFILE;
    const owner = 'legacy Raw owner index';
    const sourceKind = requireCanonicalSourceKind(legacyRawOwners.sourceKind, owner);
    if (sourceKind !== 'codex' || (expectedSourceKind && sourceKind !== expectedSourceKind)) {
      throw ownershipMismatch(owner, expectedSourceKind || 'codex', sourceKind);
    }
    if (legacyRawOwners.budgetProfile !== policy.name) {
      throw contractError(owner, 'budgetProfile', 'does not match the trusted policy');
    }
    if (legacyRawOwners.status === 'unavailable') {
      requireExactOwnKeys(legacyRawOwners,
        ['schemaVersion', 'sourceKind', 'status', 'reason', 'budgetProfile', 'capacity'], owner);
      if (legacyRawOwners.reason !== 'capacity_exceeded') {
        throw contractError(owner, 'reason', 'must be capacity_exceeded');
      }
      requirePlainObject(legacyRawOwners.capacity, `${owner}.capacity`);
      requireExactOwnKeys(legacyRawOwners.capacity,
        ['limitName', 'limit', 'observedLowerBound', 'phase'], `${owner}.capacity`);
      const limits = {
        payload_bytes: policy.payloadBytes,
        build_work_units: policy.buildWorkUnits,
        build_accounted_bytes: policy.buildAccountedBytes,
      };
      const { limitName, limit, observedLowerBound, phase } = legacyRawOwners.capacity;
      // Reject non-primitive values before object-key lookup or JSON serialization:
      // coercion and toJSON on an invalid receipt must never execute.
      if (typeof limitName !== 'string' || typeof limit !== 'number'
          || typeof observedLowerBound !== 'number' || typeof phase !== 'string'
          || !Object.hasOwn(limits, limitName) || limit !== limits[limitName]
          || !Number.isSafeInteger(limit) || !Number.isSafeInteger(observedLowerBound)
          || observedLowerBound <= limit || !['building', 'finalizing'].includes(phase)
          || (limitName === 'payload_bytes' && phase !== 'finalizing')) {
        throw contractError(owner, 'capacity', 'does not match the trusted capacity policy');
      }
      if (Buffer.byteLength(JSON.stringify(legacyRawOwners), 'utf8') > policy.unavailableBytes) {
        throw contractError(owner, '<value>', 'exceeds unavailable envelope budget');
      }
      return legacyRawOwners;
    }
    if (legacyRawOwners.status !== 'available') {
      throw contractError(owner, 'status', 'must be available or unavailable');
    }
    requireExactOwnKeys(legacyRawOwners, [
      'schemaVersion', 'sourceKind', 'status', 'encoding', 'budgetProfile', 'entryCount',
      'ambiguousLineCount', 'rangeCount', 'accountedBytes', 'payload',
    ], owner);
    if (legacyRawOwners.encoding !== CODEX_LEGACY_RAW_V2_ENCODING) {
      throw contractError(owner, 'encoding', 'is invalid');
    }
    for (const key of ['entryCount', 'ambiguousLineCount', 'rangeCount', 'accountedBytes']) {
      requireNonNegativeSafeInteger(legacyRawOwners[key], owner, key);
    }
    if (legacyRawOwners.accountedBytes > policy.payloadBytes) {
      throw contractError(owner, 'accountedBytes', 'exceeds maximum payload bytes');
    }
    if (legacyRawOwners.rangeCount > Math.floor(legacyRawOwners.accountedBytes / 7)) {
      throw contractError(owner, 'rangeCount', 'cannot fit within declared payload bytes');
    }
    if (options.deferByteCount !== LEGACY_RAW_V2_DEFER_BYTE_COUNT) {
      const actualBytes = exactPayloadByteCount(legacyRawOwners.payload, policy,
        Math.min(legacyRawOwners.accountedBytes, policy.buildWorkUnits),
        legacyRawOwners.accountedBytes);
      if (legacyRawOwners.accountedBytes !== actualBytes) {
        throw contractError(owner, 'accountedBytes', `must equal the payload byte count ${actualBytes}`);
      }
    }
    return legacyRawOwners;
  }
  requireExactOwnKeys(
    legacyRawOwners,
    ['schemaVersion', 'sourceKind', 'entryCount', 'accountedBytes', 'payload'],
    'legacy Raw owner index',
  );
  if (legacyRawOwners.schemaVersion !== 1) {
    throw contractError('legacy Raw owner index', 'schemaVersion', 'must equal 1');
  }
  const sourceKind = requireCanonicalSourceKind(
    legacyRawOwners.sourceKind,
    'legacy Raw owner index',
  );
  if (expectedSourceKind && sourceKind !== expectedSourceKind) {
    throw ownershipMismatch('legacy Raw owner index', expectedSourceKind, sourceKind);
  }
  if (options.requireEmpty) {
    const owner = 'legacy Raw owner index';
    requirePlainObject(legacyRawOwners.payload, owner, 'payload');
    requireExactOwnKeys(legacyRawOwners.payload, [], `${owner}.payload`);
    if (legacyRawOwners.entryCount !== 0 || legacyRawOwners.accountedBytes !== 2) {
      throw contractError(owner, '<value>', 'must describe an empty payload');
    }
    return legacyRawOwners;
  }
  requireNonNegativeSafeInteger(legacyRawOwners.entryCount, 'legacy Raw owner index', 'entryCount');
  requireNonNegativeSafeInteger(
    legacyRawOwners.accountedBytes,
    'legacy Raw owner index',
    'accountedBytes',
  );
  if (legacyRawOwners.entryCount > 1_000_000) {
    throw contractError('legacy Raw owner index', 'entryCount', 'exceeds maximum entries');
  }
  if (legacyRawOwners.accountedBytes > 64 * 1024 * 1024) {
    throw contractError('legacy Raw owner index', 'accountedBytes', 'exceeds maximum bytes');
  }
  validateBoundedPlainValue(legacyRawOwners.payload, 'legacy Raw owner index.payload', {
    // Every counted structural entry needs at least one serialized JSON byte.
    // Tie this safety budget to the bounded payload size so file and Session
    // dictionary overhead cannot reject an otherwise valid owner index.
    maxEntries: legacyRawOwners.accountedBytes,
  });
  const actualAccountedBytes = Buffer.byteLength(JSON.stringify(legacyRawOwners.payload), 'utf8');
  if (legacyRawOwners.accountedBytes !== actualAccountedBytes) {
    throw contractError(
      'legacy Raw owner index',
      'accountedBytes',
      `must equal the payload byte count ${actualAccountedBytes}`,
    );
  }
  return legacyRawOwners;
}

async function validateCanonicalLegacyRawOwnerIndexForCommit(legacyRawOwners, expectedSourceKind, options = {}) {
  const policy = options.policy || LEGACY_RAW_V2_PROFILE;
  validateCanonicalLegacyRawOwnerIndex(legacyRawOwners, expectedSourceKind,
    { policy, deferByteCount: LEGACY_RAW_V2_DEFER_BYTE_COUNT });
  if (legacyRawOwners.schemaVersion === 2 && legacyRawOwners.status === 'available') {
    const actualBytes = await exactPayloadByteCountForCommit(legacyRawOwners.payload,
      { policy, signal: options.signal, onChunk: options.onChunk,
        maxElements: Math.min(legacyRawOwners.accountedBytes, policy.buildWorkUnits),
        maxBytes: legacyRawOwners.accountedBytes });
    if (legacyRawOwners.accountedBytes !== actualBytes) {
      throw contractError('legacy Raw owner index', 'accountedBytes',
        `must equal the payload byte count ${actualBytes}`);
    }
  }
  return legacyRawOwners;
}

function validateCanonicalRawReferenceShape(reference, owner = 'raw reference') {
  requireObject(reference, owner);
  requireString(reference.rawId, owner, 'rawId', { nonEmpty: true });
  return reference;
}

function validateCanonicalRawEventShape(raw, expectedSourceKind = '') {
  requireObject(raw, 'raw event');
  requireString(raw.rawId, 'raw event', 'rawId', { nonEmpty: true });
  const sourceKind = requireCanonicalSourceKind(raw.sourceKind, `raw event ${raw.rawId}`);
  if (expectedSourceKind && sourceKind !== expectedSourceKind) {
    throw ownershipMismatch(`raw event ${raw.rawId}`, expectedSourceKind, sourceKind);
  }
  return sourceKind;
}

function sameStringArray(left, right) {
  return left.length === right.length
    && left.every((value, index) => value === right[index]);
}

function requireExactDenseArray(value, owner, field, maximumLength) {
  const array = requireArray(value, owner, field);
  if (array.length > maximumLength) {
    throw contractError(owner, field, `must contain no more than ${maximumLength} entries`);
  }
  const keys = Reflect.ownKeys(array);
  if (keys.length !== array.length + 1 || !keys.includes('length')) {
    throw contractError(owner, field, 'must be a dense array without custom properties');
  }
  for (let index = 0; index < array.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(array, String(index));
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) {
      throw contractError(owner, field, 'must use enumerable dense data entries');
    }
  }
  return array;
}

function validateCanonicalCacheObservationShape(cacheObservation, owner = 'cache observation') {
  requirePlainObject(cacheObservation, owner);
  requireExactOwnKeys(cacheObservation, CACHE_OBSERVATION_FIELDS, owner);
  if (cacheObservation.schemaVersion !== CACHE_OBSERVATION_SCHEMA_VERSION) {
    throw contractError(owner, 'schemaVersion', `must equal ${CACHE_OBSERVATION_SCHEMA_VERSION}`);
  }
  requireNonNegativeSafeInteger(cacheObservation.inputTokens, owner, 'inputTokens');
  requireNonNegativeSafeInteger(cacheObservation.cachedInputTokens, owner, 'cachedInputTokens');
  requireNonNegativeSafeInteger(cacheObservation.uncachedInputTokens, owner, 'uncachedInputTokens');
  requireNullableNonNegativeSafeInteger(cacheObservation.outputTokens, owner, 'outputTokens');
  requireNullableNonNegativeSafeInteger(cacheObservation.totalTokens, owner, 'totalTokens');
  requireNullableNonNegativeSafeInteger(
    cacheObservation.reuseBasisPoints,
    owner,
    'reuseBasisPoints',
  );
  if (!isNormalizedCacheObservation(cacheObservation)) {
    throw contractError(owner, '<values>', 'must contain consistent normalized token accounting');
  }

  const comparisonOwner = `${owner}.comparison`;
  const comparison = requirePlainObject(cacheObservation.comparison, comparisonOwner);
  requireExactOwnKeys(comparison, CACHE_OBSERVATION_COMPARISON_FIELDS, comparisonOwner);
  requireString(comparison.state, comparisonOwner, 'state', { nonEmpty: true });
  if (!isPublicComparisonState(comparison.state)) {
    throw contractError(comparisonOwner, 'state', 'must use the public comparison-state vocabulary');
  }
  const reasonCodes = requireExactDenseArray(
    comparison.reasonCodes,
    comparisonOwner,
    'reasonCodes',
    POLICY_GATE_REASON_CODE_ORDER.length,
  );
  let previousReasonIndex = -1;
  for (const reasonCode of reasonCodes) {
    requireString(reasonCode, comparisonOwner, 'reasonCodes entry', { nonEmpty: true });
    if (!isPolicyGateReasonCode(reasonCode)) {
      throw contractError(comparisonOwner, 'reasonCodes', `contains unknown code ${reasonCode}`);
    }
    const reasonIndex = POLICY_GATE_REASON_CODE_ORDER.indexOf(reasonCode);
    if (reasonIndex <= previousReasonIndex) {
      throw contractError(comparisonOwner, 'reasonCodes', 'must be unique and deterministically ordered');
    }
    previousReasonIndex = reasonIndex;
  }
  if (comparison.previousEventId !== null) {
    requireString(comparison.previousEventId, comparisonOwner, 'previousEventId', { nonEmpty: true });
  }
  requireNullableNonNegativeSafeInteger(comparison.elapsedMs, comparisonOwner, 'elapsedMs');
  requireNullableNonNegativeSafeInteger(
    comparison.previousInputTokens,
    comparisonOwner,
    'previousInputTokens',
  );
  requireNullableSafeInteger(comparison.inputDeltaTokens, comparisonOwner, 'inputDeltaTokens');
  requireNullableSafeInteger(
    comparison.inputDeltaBasisPoints,
    comparisonOwner,
    'inputDeltaBasisPoints',
  );
  requireNullableNonNegativeSafeInteger(
    comparison.previousCachedInputTokens,
    comparisonOwner,
    'previousCachedInputTokens',
  );
  requireNullableSafeInteger(
    comparison.cachedInputDeltaTokens,
    comparisonOwner,
    'cachedInputDeltaTokens',
  );
  requireNullableNonNegativeSafeInteger(
    comparison.previousReuseBasisPoints,
    comparisonOwner,
    'previousReuseBasisPoints',
  );

  const previousFields = [
    'previousEventId',
    'elapsedMs',
    'previousInputTokens',
    'inputDeltaTokens',
    'inputDeltaBasisPoints',
    'previousCachedInputTokens',
    'cachedInputDeltaTokens',
    'previousReuseBasisPoints',
  ];
  if (comparison.state === COMPARISON_STATE.NO_PREVIOUS_OBSERVATION) {
    if (previousFields.some((field) => comparison[field] !== null)) {
      throw contractError(comparisonOwner, '<previous>', 'must be null without a previous observation');
    }
    if (reasonCodes.length !== 0) {
      throw contractError(comparisonOwner, 'reasonCodes', 'must be empty without a previous observation');
    }
    return cacheObservation;
  }

  if (comparison.previousEventId === null
      || comparison.previousInputTokens === null
      || comparison.previousCachedInputTokens === null) {
    throw contractError(comparisonOwner, '<previous>', 'must contain complete previous accounting');
  }
  if (comparison.previousCachedInputTokens > comparison.previousInputTokens) {
    throw contractError(
      comparisonOwner,
      'previousCachedInputTokens',
      'must not exceed previousInputTokens',
    );
  }
  const expectedInputDelta = inputDeltaTokens(
    comparison.previousInputTokens,
    cacheObservation.inputTokens,
  );
  const expectedInputDeltaBasisPoints = inputDeltaBasisPoints(
    comparison.previousInputTokens,
    cacheObservation.inputTokens,
  );
  const expectedCachedInputDelta = cachedInputDeltaTokens(
    comparison.previousCachedInputTokens,
    cacheObservation.cachedInputTokens,
  );
  const expectedPreviousReuse = reuseBasisPoints(
    comparison.previousInputTokens,
    comparison.previousCachedInputTokens,
  );
  for (const [field, expected] of [
    ['inputDeltaTokens', expectedInputDelta],
    ['inputDeltaBasisPoints', expectedInputDeltaBasisPoints],
    ['cachedInputDeltaTokens', expectedCachedInputDelta],
    ['previousReuseBasisPoints', expectedPreviousReuse],
  ]) {
    if (comparison[field] !== expected) {
      throw contractError(comparisonOwner, field, `must equal the derived value ${expected}`);
    }
  }

  if (comparison.state === COMPARISON_STATE.UNKNOWN_OR_NON_MONOTONIC_TIMESTAMP) {
    if (comparison.elapsedMs !== null) {
      throw contractError(comparisonOwner, 'elapsedMs', 'must be null for an excluded timestamp edge');
    }
  } else if (comparison.elapsedMs === null || comparison.elapsedMs <= 0) {
    throw contractError(comparisonOwner, 'elapsedMs', 'must be a positive safe integer for this state');
  }

  const previous = {
    inputTokens: comparison.previousInputTokens,
    cachedInputTokens: comparison.previousCachedInputTokens,
    uncachedInputTokens: comparison.previousInputTokens - comparison.previousCachedInputTokens,
    outputTokens: null,
    totalTokens: null,
    reuseBasisPoints: comparison.previousReuseBasisPoints,
  };
  const expectedPolicyReasons = cacheDiscontinuityReasonCodesForValidatedObservations(
    previous,
    cacheObservation,
  );
  if (comparison.state === COMPARISON_STATE.COMPARABLE) {
    if (expectedPolicyReasons.length === 0 || !sameStringArray(reasonCodes, expectedPolicyReasons)) {
      throw contractError(
        comparisonOwner,
        'reasonCodes',
        'must exactly identify the failed v1 policy gates',
      );
    }
  } else if (comparison.state === COMPARISON_STATE.CACHE_DISCONTINUITY) {
    if (expectedPolicyReasons.length !== 0 || reasonCodes.length !== 0) {
      throw contractError(comparisonOwner, 'state', 'requires every v1 policy gate to pass');
    }
  } else if (reasonCodes.length !== 0) {
    throw contractError(
      comparisonOwner,
      'reasonCodes',
      'must be empty when the comparison state already explains exclusion',
    );
  }
  return cacheObservation;
}

function validateCanonicalLogicalEventShape(event, expectedSourceKind = '') {
  requireObject(event, 'logical event');
  requireString(event.id, 'logical event', 'id', { nonEmpty: true });
  const sourceKind = requireCanonicalSourceKind(event.sourceKind, `logical event ${event.id}`);
  if (expectedSourceKind && sourceKind !== expectedSourceKind) {
    throw ownershipMismatch(`logical event ${event.id}`, expectedSourceKind, sourceKind);
  }
  requireString(event.kind, `logical event ${event.id}`, 'kind', { nonEmpty: true });
  requireString(event.layer, `logical event ${event.id}`, 'layer', { nonEmpty: true });
  if (!CANONICAL_LAYERS.has(event.layer)) {
    throw contractError(`logical event ${event.id}`, 'layer', 'must be main or protocol');
  }
  requireString(event.timestamp, `logical event ${event.id}`, 'timestamp');
  const rawRefs = requireArray(event.rawRefs, `logical event ${event.id}`, 'rawRefs');
  rawRefs.forEach((reference, index) => validateCanonicalRawReferenceShape(
    reference,
    `logical event ${event.id}.rawRefs[${index}]`,
  ));
  if (Object.hasOwn(event, 'cacheObservation')) {
    if (event.layer !== 'protocol' || event.subtype !== 'token_count') {
      throw contractError(
        `logical event ${event.id}`,
        'cacheObservation',
        'is allowed only on protocol token_count events',
      );
    }
    validateCanonicalCacheObservationShape(
      event.cacheObservation,
      `logical event ${event.id}.cacheObservation`,
    );
  }
  return sourceKind;
}

function materializationContractError(message, cause) {
  const error = new Error(message);
  error.code = 'MATERIALIZATION_CONTRACT_VIOLATION';
  if (cause) error.cause = cause;
  return error;
}

function deepEqualPlainValue(left, right, seen = new Map()) {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => deepEqualPlainValue(value, right[index], seen));
  }
  if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false;
  if (seen.get(left) === right) return true;
  seen.set(left, right);
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length
    || leftKeys.some((key, index) => key !== rightKeys[index])) return false;
  return leftKeys.every((key) => deepEqualPlainValue(left[key], right[key], seen));
}

function validateMaterializedAnalysis(analysis) {
  requirePlainObject(analysis, 'materialized session.analysis');
  requireExactOwnKeys(
    analysis,
    MATERIALIZED_ANALYSIS_FIELDS,
    'materialized session.analysis',
  );
  validateBoundedPlainValue(analysis, 'materialized session.analysis', {
    maxDepth: 32,
    scalable: true,
    allowUndefined: true,
  });
}

function logicalEventRawOrder(event, rawOrdinals) {
  let latest = -1;
  for (const reference of event?.rawRefs || []) {
    const ordinal = rawOrdinals.get(reference.rawId);
    if (Number.isSafeInteger(ordinal) && ordinal > latest) latest = ordinal;
  }
  return latest;
}

function validateMaterializedCacheObservationContext(logicalEvents, validationContext = null) {
  if (validationContext && !validationContext.hasPreviousCacheObservation) return;
  if (!validationContext
      && !logicalEvents.some((event) => event.cacheObservation?.comparison?.previousEventId)) return;
  const logicalById = validationContext?.logicalById
    || new Map(logicalEvents.map((event) => [event.id, event]));
  const rawOrdinals = validationContext?.rawOrdinals || new Map();
  for (const event of logicalEvents) {
    const cacheObservation = event.cacheObservation;
    const previousEventId = cacheObservation?.comparison?.previousEventId;
    if (!previousEventId) continue;
    const previousEvent = logicalById.get(previousEventId);
    if (!previousEvent
        || previousEvent.layer !== 'protocol'
        || previousEvent.subtype !== 'token_count'
        || !previousEvent.cacheObservation) {
      throw contractError(
        `logical event ${event.id}.cacheObservation.comparison`,
        'previousEventId',
        `must identify an owned cache-observed protocol token_count event: ${previousEventId}`,
      );
    }
    const previousRawOrder = logicalEventRawOrder(previousEvent, rawOrdinals);
    const currentRawOrder = logicalEventRawOrder(event, rawOrdinals);
    if (previousRawOrder < 0 || currentRawOrder < 0 || previousRawOrder >= currentRawOrder) {
      throw contractError(
        `logical event ${event.id}.cacheObservation.comparison`,
        'previousEventId',
        'must identify an earlier owned event in Raw order',
      );
    }
    const comparison = cacheObservation.comparison;
    for (const [field, expected] of [
      ['previousInputTokens', previousEvent.cacheObservation.inputTokens],
      ['previousCachedInputTokens', previousEvent.cacheObservation.cachedInputTokens],
      ['previousReuseBasisPoints', previousEvent.cacheObservation.reuseBasisPoints],
    ]) {
      if (comparison[field] !== expected) {
        throw contractError(
          `logical event ${event.id}.cacheObservation.comparison`,
          field,
          `must equal the referenced previous observation value ${expected}`,
        );
      }
    }
  }
}

function validateMaterializedPresentationIndexes(
  presentationIndexes,
  logicalEvents,
  rawEvents,
  validationContext = null,
) {
  requirePlainObject(presentationIndexes, 'materialized session.presentationIndexes');
  requireExactOwnKeys(
    presentationIndexes,
    MATERIALIZED_PRESENTATION_INDEX_FIELDS,
    'materialized session.presentationIndexes',
  );
  const declaredRequests = requirePlainMap(
    presentationIndexes.codeModeDeclaredRequests,
    'materialized session.presentationIndexes',
    'codeModeDeclaredRequests',
  );
  const logicalById = validationContext?.logicalById
    || new Map(logicalEvents.map((event) => [event.id, event]));
  const terminalOwner = 'materialized session.presentationIndexes.backgroundTerminalRequests';
  const terminalRequests = requirePlainMap(presentationIndexes.backgroundTerminalRequests, terminalOwner, 'requests');
  const terminalOrigins = requirePlainMap(presentationIndexes.backgroundTerminalOrigins, terminalOwner, 'origins');
  const terminalContinuations = requirePlainMap(presentationIndexes.backgroundTerminalContinuations, terminalOwner, 'continuations');
  for (const [eventId, origin] of terminalOrigins) {
    const event = logicalById.get(eventId);
    if (event?.sourceKind !== 'codex' || event.layer !== 'main' || event.toolName !== 'exec_command') {
      throw contractError(terminalOwner, 'origin', 'must identify an owned Main exec_command');
    }
    requirePlainObject(origin, terminalOwner);
    requireExactOwnKeys(origin, ['processId', 'commandPreview'], terminalOwner);
    if (!Number.isInteger(origin.processId) || origin.processId < -2147483648 || origin.processId > 2147483647
        || typeof origin.commandPreview !== 'string' || Array.from(origin.commandPreview).length > 160
        || /[\u0000-\u001f\u007f-\u009f]/.test(origin.commandPreview)) {
      throw contractError(terminalOwner, 'origin', 'must contain only an i32 and bounded command preview');
    }
  }
  const referencedTerminalOrigins = new Set();
  for (const [eventId, relation] of terminalContinuations) {
    requirePlainObject(relation, terminalOwner);
    requireExactOwnKeys(relation, ['originEventId'], terminalOwner);
    requireString(relation.originEventId, terminalOwner, 'originEventId', { nonEmpty: true });
    const origin = terminalOrigins.get(relation.originEventId);
    const event = logicalById.get(eventId);
    if (event?.layer !== 'main' || !terminalRequests.has(eventId) || !origin
        || origin.processId !== terminalRequests.get(eventId).processId) {
      throw contractError(terminalOwner, 'continuation', 'must reference an owned matching terminal origin');
    }
    referencedTerminalOrigins.add(relation.originEventId);
  }
  for (const eventId of terminalOrigins.keys()) {
    if (!referencedTerminalOrigins.has(eventId)) {
      throw contractError(terminalOwner, 'origin', 'must be referenced by a terminal continuation');
    }
  }
  for (const [eventId, fact] of terminalRequests) {
    const event = logicalById.get(eventId);
    if (event?.sourceKind !== 'codex' || event?.toolName !== 'write_stdin') {
      throw contractError(terminalOwner, 'eventId', 'must identify an owned Codex write_stdin event');
    }
    requirePlainObject(fact, terminalOwner);
    requireExactOwnKeys(fact, Object.hasOwn(fact, 'processId') ? ['action', 'processId'] : ['action'], terminalOwner);
    if (!['poll', 'input'].includes(fact.action)) throw contractError(terminalOwner, 'action', 'must be poll or input');
    if (Object.hasOwn(fact, 'processId') && (!Number.isInteger(fact.processId)
        || fact.processId < -2147483648 || fact.processId > 2147483647)) {
      throw contractError(terminalOwner, 'processId', 'must be an i32');
    }
  }
  for (const [eventId, fact] of Map.prototype.entries.call(declaredRequests)) {
    requireString(eventId, 'materialized session.presentationIndexes', 'eventId', { nonEmpty: true });
    if (!logicalById.has(eventId)) {
      throw contractError(
        'materialized session.presentationIndexes',
        'eventId',
        `must identify an owned Logical Event: ${eventId}`,
      );
    }
    requirePlainObject(fact, 'materialized session.presentationIndexes.codeModeDeclaredRequests');
    requireExactOwnKeys(
      fact,
      ['toolNames', 'requestEvidence'],
      'materialized session.presentationIndexes.codeModeDeclaredRequests fact',
    );
    requireArray(
      fact.toolNames,
      'materialized session.presentationIndexes.codeModeDeclaredRequests fact',
      'toolNames',
    );
    if (fact.toolNames.length === 0) {
      throw contractError(
        'materialized session.presentationIndexes.codeModeDeclaredRequests fact',
        'toolNames',
        'must not be empty',
      );
    }
    validateBoundedPlainValue(
      fact.toolNames,
      'materialized session.presentationIndexes.codeModeDeclaredRequests fact.toolNames',
    );
    const uniqueNames = new Set();
    for (const toolName of fact.toolNames) {
      requireString(
        toolName,
        'materialized session.presentationIndexes.codeModeDeclaredRequests fact',
        'toolNames entry',
        { nonEmpty: true },
      );
      if (uniqueNames.has(toolName)) {
        throw contractError(
          'materialized session.presentationIndexes.codeModeDeclaredRequests fact',
          'toolNames',
          'must contain unique names',
        );
      }
      uniqueNames.add(toolName);
    }
    if (fact.requestEvidence !== CODE_MODE_REQUEST_EVIDENCE) {
      throw contractError(
        'materialized session.presentationIndexes.codeModeDeclaredRequests fact',
        'requestEvidence',
        `must equal ${CODE_MODE_REQUEST_EVIDENCE}`,
      );
    }
  }

  const linksOwner = 'materialized session.presentationIndexes.cacheDiscontinuityLinks';
  const links = requirePlainObject(presentationIndexes.cacheDiscontinuityLinks, linksOwner);
  requireExactOwnKeys(
    links,
    ['protocolEventIdsByMainEventId', 'mainEventIdByProtocolEventId'],
    linksOwner,
  );
  const protocolIdsByMain = requirePlainMap(
    links.protocolEventIdsByMainEventId,
    linksOwner,
    'protocolEventIdsByMainEventId',
  );
  const mainIdByProtocol = requirePlainMap(
    links.mainEventIdByProtocolEventId,
    linksOwner,
    'mainEventIdByProtocolEventId',
  );
  if (protocolIdsByMain.size === 0 && mainIdByProtocol.size === 0) return;
  const rawOrdinals = validationContext?.rawOrdinals
    || new Map(rawEvents.map((raw, index) => [raw.rawId, index]));
  const linkedProtocolIds = new Set();
  for (const [mainEventId, protocolEventIds] of Map.prototype.entries.call(protocolIdsByMain)) {
    requireString(mainEventId, linksOwner, 'Main event ID', { nonEmpty: true });
    const mainEvent = logicalById.get(mainEventId);
    if (!mainEvent || mainEvent.layer !== 'main') {
      throw contractError(linksOwner, 'protocolEventIdsByMainEventId', 'must key owned Main events');
    }
    requireArray(protocolEventIds, linksOwner, `protocolEventIdsByMainEventId.${mainEventId}`);
    validateBoundedPlainValue(protocolEventIds, `${linksOwner}.${mainEventId}`);
    if (protocolEventIds.length === 0) {
      throw contractError(linksOwner, `protocolEventIdsByMainEventId.${mainEventId}`, 'must not be empty');
    }
    let previousRawOrder = -1;
    for (const protocolEventId of protocolEventIds) {
      requireString(protocolEventId, linksOwner, 'Protocol event ID', { nonEmpty: true });
      if (linkedProtocolIds.has(protocolEventId)) {
        throw contractError(linksOwner, 'protocolEventIdsByMainEventId', 'must not duplicate Protocol IDs');
      }
      linkedProtocolIds.add(protocolEventId);
      const protocolEvent = logicalById.get(protocolEventId);
      if (!protocolEvent
          || protocolEvent.layer !== 'protocol'
          || protocolEvent.subtype !== 'token_count'
          || protocolEvent.cacheObservation?.comparison?.state
            !== COMPARISON_STATE.CACHE_DISCONTINUITY) {
        throw contractError(
          linksOwner,
          'protocolEventIdsByMainEventId',
          'must reference owned discontinuity protocol token_count events',
        );
      }
      const rawOrder = logicalEventRawOrder(protocolEvent, rawOrdinals);
      if (rawOrder < 0 || rawOrder <= previousRawOrder) {
        throw contractError(
          linksOwner,
          `protocolEventIdsByMainEventId.${mainEventId}`,
          'must follow strict Raw order',
        );
      }
      previousRawOrder = rawOrder;
      if (Map.prototype.get.call(mainIdByProtocol, protocolEventId) !== mainEventId) {
        throw contractError(linksOwner, 'mainEventIdByProtocolEventId', 'must be the exact inverse');
      }
    }
  }
  for (const [protocolEventId, mainEventId] of Map.prototype.entries.call(mainIdByProtocol)) {
    requireString(protocolEventId, linksOwner, 'Protocol event ID', { nonEmpty: true });
    requireString(mainEventId, linksOwner, 'Main event ID', { nonEmpty: true });
    const protocolEventIds = Map.prototype.get.call(protocolIdsByMain, mainEventId);
    if (!linkedProtocolIds.has(protocolEventId)
        || !Array.isArray(protocolEventIds)
        || !protocolEventIds.includes(protocolEventId)) {
      throw contractError(linksOwner, 'mainEventIdByProtocolEventId', 'must be the exact inverse');
    }
  }
}

function validateCompleteSessionEventOwnership(session, expectedSourceKind, { strictReferences = false } = {}) {
  validateCanonicalSessionShape(session, expectedSourceKind);
  const rawById = new Map();
  for (let rawIndex = 0; rawIndex < session.rawEvents.length; rawIndex += 1) {
    const raw = session.rawEvents[rawIndex];
    validateCanonicalRawEventShape(raw, expectedSourceKind);
    if (rawById.has(raw.rawId)) {
      throw contractError(`session ${session.id}`, 'rawEvents', `contains duplicate rawId ${raw.rawId}`);
    }
    rawById.set(raw.rawId, raw);
  }
  const logicalById = new Map();
  let hasPreviousCacheObservation = false;
  for (const event of session.logicalEvents) {
    validateCanonicalLogicalEventShape(event, expectedSourceKind);
    if (logicalById.has(event.id)) {
      throw contractError(`session ${session.id}`, 'logicalEvents', `contains duplicate id ${event.id}`);
    }
    logicalById.set(event.id, event);
    if (event.cacheObservation?.comparison?.previousEventId) {
      hasPreviousCacheObservation = true;
    }
    for (const reference of event.rawRefs) {
      const raw = rawById.get(reference.rawId);
      if (!raw) {
        throw contractError(
          `logical event ${event.id}`,
          'rawRefs',
          `references missing raw event ${reference.rawId}`,
        );
      }
      validateCanonicalRawEventShape(raw, expectedSourceKind);
      if (strictReferences) {
        for (const field of ['sourceKind', 'sourceLocator']) {
          if (Object.hasOwn(reference, field)
            && !deepEqualPlainValue(reference[field], raw[field])) {
            throw contractError(
              `logical event ${event.id}`,
              `rawRefs.${field}`,
              `must equal owned raw event ${reference.rawId}`,
            );
          }
        }
      }
    }
  }
  const rawOrdinals = hasPreviousCacheObservation
    ? new Map(session.rawEvents.map((raw, index) => [raw.rawId, index]))
    : null;
  const validationContext = { logicalById, rawOrdinals, hasPreviousCacheObservation };
  validateMaterializedCacheObservationContext(session.logicalEvents, validationContext);
  return validationContext;
}

function validateCanonicalMaterializedSessionShape(
  indexedSession,
  materializedSession,
  expectedSourceKind = '',
  {
    allowResidentComplete = false,
    index = null,
    allowedPrivateFields = [],
  } = {},
) {
  try {
    if (allowResidentComplete) {
      if (!index || !(index.sessionsById instanceof Map)) {
        throw contractError('materialized session', 'index', 'must own sessionsById');
      }
      if (materializedSession !== indexedSession
        || index.sessionsById.get(indexedSession?.id) !== indexedSession) {
        throw contractError(
          'materialized session',
          'identity',
          'must equal the resident indexed Session owned by the captured Index',
        );
      }
      validateCompleteSessionEventOwnership(materializedSession, expectedSourceKind);
      return materializedSession;
    }

    validateCanonicalIndexedSessionShape(indexedSession, expectedSourceKind);
    if (materializedSession === indexedSession) {
      throw contractError('materialized session', 'identity', 'must be distinct from the Indexed Session');
    }
    const validationContext = validateCompleteSessionEventOwnership(materializedSession, expectedSourceKind, {
      strictReferences: true,
    });
    requirePlainObject(materializedSession, 'materialized session');
    requireString(
      materializedSession.materializationSnapshotId,
      'materialized session',
      'materializationSnapshotId',
      { nonEmpty: true },
    );
    if (materializedSession.materializationSnapshotId
      !== indexedSession.materializationDescriptor.sourceSnapshotId) {
      throw contractError(
        'materialized session',
        'materializationSnapshotId',
        'must equal indexed materializationDescriptor.sourceSnapshotId',
      );
    }
    if (materializedSession.rawEvents.length !== indexedSession.rawEventCount) {
      throw contractError('materialized session', 'rawEvents.length', 'must equal indexed rawEventCount');
    }
    if (materializedSession.logicalEvents.length !== indexedSession.logicalEventCount) {
      throw contractError('materialized session', 'logicalEvents.length', 'must equal indexed logicalEventCount');
    }
    for (const field of INDEXED_SESSION_CARRIED_FIELDS) {
      const indexedHasField = Object.hasOwn(indexedSession, field);
      if (!indexedHasField && INDEXED_SESSION_OPTIONAL_FIELDS.includes(field)) {
        if (Object.hasOwn(materializedSession, field)) {
          throw contractError('materialized session', field, 'must remain absent when absent from Indexed Session');
        }
        continue;
      }
      if (!Object.hasOwn(materializedSession, field)
        || !deepEqualPlainValue(materializedSession[field], indexedSession[field])) {
        throw contractError('materialized session', field, 'must equal the Indexed Session copied fact');
      }
    }
    validateMaterializedAnalysis(materializedSession.analysis);
    validateMaterializedPresentationIndexes(
      materializedSession.presentationIndexes,
      materializedSession.logicalEvents,
      materializedSession.rawEvents,
      validationContext,
    );
    const allowedPrivate = new Set(allowedPrivateFields);
    for (const key of Object.keys(materializedSession)) {
      if (MATERIALIZED_SESSION_ALLOWED_PUBLIC_FIELDS.has(key)) continue;
      if (MATERIALIZED_ALWAYS_FORBIDDEN_PRIVATE_FIELDS.has(key)
        || !key.startsWith('_')
        || !allowedPrivate.has(key)) {
        throw contractError('materialized session', key, 'is not an allowed Materialized Session field');
      }
    }
    return materializedSession;
  } catch (error) {
    if (error?.code === 'MATERIALIZATION_CONTRACT_VIOLATION') throw error;
    throw materializationContractError(`Materialized Session validation failed: ${error.message}`, error);
  }
}

function inspectDataProperty(value, property) {
  let current = value;
  while (current) {
    const descriptor = Object.getOwnPropertyDescriptor(current, property);
    if (!descriptor) {
      current = Object.getPrototypeOf(current);
      continue;
    }
    if (descriptor.get || descriptor.set) return { kind: 'accessor', value: undefined };
    return { kind: 'data', value: descriptor.value };
  }
  return { kind: 'missing', value: undefined };
}

module.exports = {
  CANONICAL_CONTRACT,
  INDEXED_SESSION_COUNT_FIELDS,
  INDEXED_SESSION_STRING_FIELDS,
  createEmptyMaterializedPresentationIndexes,
  inspectDataProperty,
  validateCanonicalCacheObservationShape,
  validateCanonicalIndexFields,
  validateCanonicalDependencySet,
  validateCanonicalIndexedSessionShape,
  validateCanonicalLegacyRawOwnerIndex,
  validateCanonicalLegacyRawOwnerIndexForCommit,
  validateCanonicalMaterializedSessionShape,
  validateCanonicalSessionsProperty,
  validateCanonicalLogicalEventShape,
  validateCanonicalRawEventShape,
  validateCanonicalRawReferenceShape,
  validateCanonicalSessionShape,
};
