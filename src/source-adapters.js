'use strict';

const { createHash } = require('node:crypto');
const { setImmediate: yieldImmediate } = require('node:timers/promises');
const os = require('node:os');
const path = require('node:path');
const fsPath = require('./shared/fs-path');
const { createProjectPathContext } = require('./project-path-context');
const { PROFILE: LEGACY_RAW_PROFILE, createBudget: createLegacyRawBudget } = require('./legacy-raw-owner-budget');
const codex = require('./codex');
const claude = require('./claude');
const deepseekHarness = require('./deepseek-harness');
const pi = require('./pi');
const opencode = require('./opencode');
const workbuddy = require('./workbuddy');
const qoder = require('./qoder');
const antigravity = require('./antigravity');
const { withIndexResources } = require('./index-resources');
const { indexedReadError } = require('./source-access');
const { buildClaudeEventDetail } = require('./claude-detail');
const { readClaudeImagePreview } = require('./claude-images');
const { collaborationNavigation } = require('./shared/collaboration-navigation');
const { detailNavigation } = require('./shared/detail-navigation');
const { withTurnLineage, turnLineageSection } = require('./codex-turn-lineage');
const { recordedConfigurationSection, configurationEvidenceReferences } = require('./codex-configuration');
const {
  inspectDataProperty,
  validateCanonicalDependencySet,
  validateCanonicalIndexFields,
  validateCanonicalIndexedSessionShape,
  validateCanonicalLegacyRawOwnerIndex,
  validateCanonicalLegacyRawOwnerIndexForCommit,
  validateCanonicalLogicalEventShape,
  validateCanonicalMaterializedSessionShape,
  validateCanonicalRawEventShape,
  validateCanonicalSessionShape,
  validateCanonicalSessionsProperty,
} = require('./canonical-contract');
const {
  projectQueryProjectionDigestAsync,
  projectQueryProjectionDigestForSession,
  validateProjectQueryStore,
  validateProjectQueryStoreForCommit,
} = require('./project-query-store');
const {
  deferToolAttemptSections,
  sanitizeStructuredLogicalDetailDto,
  validateLogicalDetailEnvelope,
  validateStructuredLogicalDetailDto,
} = require('./shared/logical-detail-contract');
const {
  createSourceAdapterRegistry,
  defineSourceAdapter,
  SESSION_LIFECYCLE,
} = require('./source-adapter-contract');
const { runWithMaterializationObserver } = require('./materialization-observer');

const SOURCE_KIND = Object.freeze({
  CODEX: 'codex',
  CLAUDE_CODE: 'claude-code',
  DEEPSEEK_HARNESS: 'deepseek-harness',
  PI: 'pi',
  OPENCODE: 'opencode',
  WORKBUDDY: 'workbuddy',
  QODER: 'qoder',
  ANTIGRAVITY: 'antigravity',
});

function graphFingerprint(value, identityState = {
  objectIds: new WeakMap(),
  symbolIds: new Map(),
  nextObjectId: 0,
  nextSymbolId: 0,
}) {
  const hash = createHash('sha256');
  const seen = new WeakSet();
  const objectId = (current) => {
    if (!identityState.objectIds.has(current)) {
      identityState.objectIds.set(current, identityState.nextObjectId);
      identityState.nextObjectId += 1;
    }
    return identityState.objectIds.get(current);
  };
  const symbolId = (current) => {
    if (!identityState.symbolIds.has(current)) {
      identityState.symbolIds.set(current, identityState.nextSymbolId);
      identityState.nextSymbolId += 1;
    }
    return identityState.symbolIds.get(current);
  };
  const write = (text) => {
    const valueText = String(text);
    hash.update(`${Buffer.byteLength(valueText, 'utf8')}:`);
    hash.update(valueText, 'utf8');
  };
  const writeKey = (key) => {
    if (typeof key === 'symbol') {
      write('symbol-key');
      write(symbolId(key));
      write(Symbol.keyFor(key) || '');
      write(key.description || '');
      return;
    }
    write('string-key');
    write(key);
  };
  const visit = (current) => {
    if (current === null) {
      write('null');
      return;
    }
    const type = typeof current;
    write(type);
    if (type === 'undefined') return;
    if (type === 'string') {
      write(current);
      return;
    }
    if (type === 'number') {
      write(Number.isNaN(current) ? 'NaN' : (Object.is(current, -0) ? '-0' : current));
      return;
    }
    if (type === 'bigint' || type === 'boolean') {
      write(current);
      return;
    }
    if (type === 'symbol') {
      write(symbolId(current));
      write(Symbol.keyFor(current) || '');
      write(current.description || '');
      return;
    }
    if (type === 'function') write(Function.prototype.toString.call(current));
    const referenceId = objectId(current);
    if (seen.has(current)) {
      write('reference');
      write(referenceId);
      return;
    }
    seen.add(current);
    write('object');
    write(referenceId);
    const prototype = Object.getPrototypeOf(current);
    if (prototype === null) {
      write('null-prototype');
    } else {
      write(objectId(prototype));
      const constructorDescriptor = Object.getOwnPropertyDescriptor(prototype, 'constructor');
      write(constructorDescriptor?.value?.name || 'anonymous-prototype');
    }
    if (current instanceof Date) write(current.getTime());
    if (current instanceof RegExp) {
      write(current.source);
      write(current.flags);
      write(current.lastIndex);
    }
    if (current instanceof Map) {
      write('map');
      write(current.size);
      for (const [key, nested] of current) {
        visit(key);
        visit(nested);
      }
    } else if (current instanceof Set) {
      write('set');
      write(current.size);
      for (const nested of current) visit(nested);
    } else if (ArrayBuffer.isView(current)) {
      write('array-buffer-view');
      hash.update(Buffer.from(current.buffer, current.byteOffset, current.byteLength));
    } else if (current instanceof ArrayBuffer) {
      write('array-buffer');
      hash.update(Buffer.from(current));
    }
    const keys = Reflect.ownKeys(current);
    write(keys.length);
    for (const key of keys) {
      writeKey(key);
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      write(descriptor.enumerable);
      write(descriptor.configurable);
      if (Object.hasOwn(descriptor, 'value')) {
        write('data');
        write(descriptor.writable);
        visit(descriptor.value);
      } else {
        write('accessor');
        visit(descriptor.get);
        visit(descriptor.set);
      }
    }
  };
  visit(value);
  return hash.digest('hex');
}

function captureGraphFingerprint(value) {
  const identityState = {
    objectIds: new WeakMap(),
    symbolIds: new Map(),
    nextObjectId: 0,
    nextSymbolId: 0,
  };
  return {
    digest: graphFingerprint(value, identityState),
    identityState,
  };
}

function graphFingerprintMatches(value, captured) {
  return graphFingerprint(value, captured.identityState) === captured.digest;
}

function materializationContractViolation(message, cause, retainCause = cause !== undefined) {
  const error = new Error(message);
  error.code = 'MATERIALIZATION_CONTRACT_VIOLATION';
  if (retainCause) error.cause = cause;
  return error;
}

function callbackErrorText(error) {
  try {
    if (error instanceof Error && error.message) return error.message;
    if (error === undefined) return 'undefined adapter rejection';
    return String(error);
  } catch {
    return 'unprintable adapter rejection';
  }
}

function requireUndefinedValidatorResult(result, label) {
  if (result === undefined) return;
  try {
    if (result instanceof Promise) result.catch(() => {});
  } catch {
    // The return value is already invalid; suppressing is best-effort only.
  }
  throw new Error(`${label} must return undefined synchronously`);
}

function invokeSynchronousAdapterValidator(callback, args, label) {
  try {
    requireUndefinedValidatorResult(callback(args), label);
  } catch (error) {
    throw materializationContractViolation(
      `${label} rejected: ${callbackErrorText(error)}`, error, true,
    );
  }
}

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}

function notifyProjectionPhase(options, phase, state) {
  try {
    const observer = options.onMaterializationPhase || options.onProjectionPhase;
    observer?.({ phase, state });
  } catch {
    // Profiling hooks are observational and must never affect admission.
  }
}

async function materializeResidentSession({ index, indexedSession, signal }) {
  throwIfAborted(signal);
  if (!(index?.sessionsById instanceof Map)
    || index.sessionsById.get(indexedSession?.id) !== indexedSession) {
    const error = new Error('Compatibility materialization requires exact captured Index ownership');
    error.code = 'CANONICAL_CONTRACT_VIOLATION';
    throw error;
  }
  return indexedSession;
}

function strictBoundaryError(message) {
  const error = new Error(message);
  error.code = 'CANONICAL_CONTRACT_VIOLATION';
  return error;
}

function captureOwnDataProperty(value, field, owner) {
  const descriptor = Object.getOwnPropertyDescriptor(value, field);
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
    throw strictBoundaryError(`${owner}.${field} must be an own data property`);
  }
  return descriptor.value;
}

function createStrictMaterializationContext(index, adapter) {
  const owner = `${adapter.kind} Index`;
  const sourceKind = captureOwnDataProperty(index, 'sourceKind', owner);
  const repoRoot = captureOwnDataProperty(index, 'repoRoot', owner);
  if (sourceKind !== adapter.kind
      || typeof repoRoot !== 'string'
      || repoRoot === ''
      || Buffer.byteLength(repoRoot, 'utf8') > 64 * 1024) {
    throw strictBoundaryError(`${adapter.kind} Index materialization ownership is invalid`);
  }
  const context = { sourceKind, repoRoot };
  if (Object.hasOwn(index, 'projectPathContext')) {
    const captured = captureOwnDataProperty(index, 'projectPathContext', owner);
    if (typeof captured !== 'string' || !captured || Buffer.byteLength(captured, 'utf8') > 64 * 1024) {
      throw strictBoundaryError(`${owner}.projectPathContext must be a bounded canonical string`);
    }
    try {
      const parsed = JSON.parse(captured);
      createProjectPathContext({ sourceKind, sourceHome: parsed.sourceHome, projectPathContext: captured });
    } catch {
      throw strictBoundaryError(`${owner}.projectPathContext is invalid`);
    }
    context.projectPathContext = captured;
  }
  if (Object.hasOwn(index, 'projectPathScopeRoot')) {
    const scopeRoot = captureOwnDataProperty(index, 'projectPathScopeRoot', owner);
    if (typeof scopeRoot !== 'string' || !scopeRoot || scopeRoot.includes('\0')
        || Buffer.byteLength(scopeRoot, 'utf8') > 64 * 1024
        || !path.isAbsolute(scopeRoot) || path.resolve(scopeRoot) !== scopeRoot) {
      throw strictBoundaryError(`${owner}.projectPathScopeRoot must be a bounded canonical absolute path`);
    }
    context.projectPathScopeRoot = scopeRoot;
  }
  for (const field of adapter.materializationContextFields) {
    const value = captureOwnDataProperty(index, field, owner);
    if (typeof value !== 'string'
        || value === ''
        || Buffer.byteLength(value, 'utf8') > 64 * 1024) {
      throw strictBoundaryError(`${adapter.kind} Index materialization context field ${field} is invalid`);
    }
    context[field] = value;
  }
  return context;
}

function captureStrictOwnership(index, indexedSession, dependencySet, materializationContext) {
  const owner = `${materializationContext.sourceKind} Index`;
  const sessionsById = captureOwnDataProperty(index, 'sessionsById', owner);
  const materializationDependencies = captureOwnDataProperty(
    index,
    'materializationDependencies',
    owner,
  );
  const sessionId = indexedSession.id;
  const descriptor = indexedSession.materializationDescriptor;
  const { dependencySetId, sourceSnapshotId } = descriptor;
  if (!(sessionsById instanceof Map)
      || sessionsById.get(sessionId) !== indexedSession
      || !(materializationDependencies instanceof Map)
      || dependencySet.id !== dependencySetId
      || materializationDependencies.get(dependencySetId) !== dependencySet) {
    throw strictBoundaryError(`${owner} does not own the selected materialization inputs`);
  }
  return {
    scope: { ...materializationContext },
    sessionsById,
    materializationDependencies,
    sessionId,
    descriptor,
    dependencySetId,
    sourceSnapshotId,
  };
}

function strictOwnershipMatches(index, indexedSession, dependencySet, materializationContext, captured) {
  try {
    const { scope, sessionId, descriptor, dependencySetId, sourceSnapshotId } = captured;
    const owner = `${scope.sourceKind} Index`;
    const scopeEntries = Object.entries(scope);
    return ['projectPathContext', 'projectPathScopeRoot'].every((field) => (
      Object.hasOwn(index, field) === Object.hasOwn(scope, field)
    ))
      && Object.keys(materializationContext).length === scopeEntries.length
      && scopeEntries.every(([field, value]) => (
        captureOwnDataProperty(index, field, owner) === value
        && captureOwnDataProperty(materializationContext, field, 'Materialization context') === value
      ))
      && captureOwnDataProperty(index, 'sessionsById', owner) === captured.sessionsById
      && captured.sessionsById.get(sessionId) === indexedSession
      && indexedSession.id === sessionId
      && indexedSession.sourceKind === scope.sourceKind
      && indexedSession.materializationDescriptor === descriptor
      && descriptor.dependencySetId === dependencySetId
      && descriptor.sourceSnapshotId === sourceSnapshotId
      && captureOwnDataProperty(
        index,
        'materializationDependencies',
        owner,
      ) === captured.materializationDependencies
      && captured.materializationDependencies.get(dependencySetId) === dependencySet
      && dependencySet.id === dependencySetId
      && dependencySet.sourceKind === scope.sourceKind;
  } catch {
    return false;
  }
}

function normalizeSourceKind(value) {
  const normalized = String(value || SOURCE_KIND.CODEX).trim().toLowerCase();
  if (normalized === 'claude' || normalized === 'claudecode' || normalized === 'claude_code') {
    return SOURCE_KIND.CLAUDE_CODE;
  }
  if (normalized === 'dsh' || normalized === 'deepseek' || normalized === 'deepseekharness' || normalized === 'deepseek_harness') {
    return SOURCE_KIND.DEEPSEEK_HARNESS;
  }
  if (normalized === 'agy' || normalized === 'antigravity-cli' || normalized === 'antigravity_cli') {
    return SOURCE_KIND.ANTIGRAVITY;
  }
  return normalized;
}

const codexAdapter = {
    kind: SOURCE_KIND.CODEX,
    label: 'Codex',
    homeOption: 'codexHome',
    homeLabel: 'Codex home',
    sessionLifecycle: SESSION_LIFECYCLE.INDEXED_MATERIALIZED,
    legacyRawLookup: 'indexed',
    defaultHome: () => path.join(os.homedir(), '.codex'),
    query: codex.query,
    async discoverConfiguredProjects(context) {
      return codex.discoverConfiguredProjects({ ...context, codexHome: context.sourceHome });
    },
    async discoverProjects(context) {
      return codex.discoverProjects({
        ...context,
        codexHome: context.sourceHome,
        signal: context.signal,
        onDiagnostic: context.onDiagnostic,
      });
    },
    async buildIndex(context) {
      return codex.buildSourceBackedIndex({
        ...context,
        codexHome: context.sourceHome,
      });
    },
    materializeSession: codex.materializeCodexSession,
    validateMaterializationDescriptor: codex.validateCodexMaterializationDescriptor,
    validateLegacyRawOwnerIndex: codex.validateCodexLegacyRawOwnerIndex,
    validateLegacyRawOwnerIndexForCommit: codex.validateCodexLegacyRawOwnerIndexForCommit,
    legacyRawSessionFacts: codex.legacyRawSessionFacts,
    validateMaterializedPrivateState: codex.validateCodexMaterializedPrivateState,
    materializationContextFields: ['sessionsRoot'],
    materializedPrivateFields: codex.materializedPrivateFields,
    async buildEventDetail(index, session, eventId, layer, options) {
      return codex.buildHydratedEventDetail(index, session, eventId, layer, options);
    },
    async readRawRecord(index, session, raw, options) {
      const value = await codex.readIndexedCodexRawRecord(index, session, raw, options);
      if (!value) return null;
      return {
        ...value,
        rawId: raw.rawId,
        sourceKind: SOURCE_KIND.CODEX,
        sourceLocator: raw.sourceLocator,
      };
    },
    async readImagePreview(index, session, eventId, previewId, options) {
      return codex.readImagePreview(index, session, eventId, previewId, options);
    },
    resolveLegacyRaw(index, file, line) {
      return codex.resolveIndexedCodexLegacyRaw(index, file, line);
    },
    async readLegacyRaw(index, match, options) {
      return codex.readIndexedCodexRawRecord(index, match.session, match.raw, options);
    },
  };

const claudeAdapter = {
    kind: SOURCE_KIND.CLAUDE_CODE,
    label: 'Claude Code',
    homeOption: 'claudeHome',
    homeLabel: 'Claude home',
    sessionLifecycle: SESSION_LIFECYCLE.INDEXED_MATERIALIZED,
    defaultHome: () => path.join(os.homedir(), '.claude'),
    query: claude.query,
    async discoverConfiguredProjects(context) {
      return claude.discoverClaudeConfiguredProjects({
        ...context,
        claudeHome: context.sourceHome,
        signal: context.signal,
      });
    },
    async discoverProjects(context) {
      return claude.discoverClaudeProjects({
        ...context,
        claudeHome: context.sourceHome,
        signal: context.signal,
        onDiagnostic: context.onDiagnostic,
      });
    },
    async buildIndex(context) {
      return claude.buildClaudeSourceBackedIndex({
        ...context,
        claudeHome: context.sourceHome,
      });
    },
    materializeSession: claude.materializeClaudeSession,
    mapRawRecords: claude.mapClaudeRawRecords,
    validateMaterializationDescriptor: claude.validateClaudeMaterializationDescriptor,
    validateMaterializedPrivateState: claude.validateClaudeMaterializedPrivateState,
    materializationContextFields: ['sourceRoot'],
    materializedPrivateFields: claude.materializedPrivateFields,
    async buildEventDetail(index, session, eventId, layer, options) {
      return buildClaudeEventDetail(session, eventId, layer, options);
    },
    async readRawRecord(index, session, raw, options) {
      return claude.readClaudeRawRecord(index, session, raw, options);
    },
    async readImagePreview(index, session, eventId, previewId, options) {
      return readClaudeImagePreview(index, session, eventId, previewId, {
        signal: options?.signal,
        readRawRecord: claude.readClaudeRawRecord,
      });
    },
  };

const adapters = createSourceAdapterRegistry([
  codexAdapter,
  claudeAdapter,
  deepseekHarness.deepSeekAdapter,
  pi.piAdapter,
  opencode.opencodeAdapter,
  workbuddy.workbuddyAdapter,
  qoder.qoderAdapter,
  antigravity.antigravityAdapter,
]);

function getSourceAdapter(value) {
  return adapters.get(value) || null;
}

function requireSourceAdapter(value) {
  const sourceKind = requireExplicitSourceKind(value, 'source');
  return adapters.get(sourceKind);
}

function requireExplicitSourceKind(value, owner = 'source') {
  const rawSourceKind = typeof value === 'string' ? value : '';
  if (!rawSourceKind || rawSourceKind.trim() === '') {
    const error = new Error(`Missing source ownership on ${owner}`);
    error.code = 'MISSING_SOURCE_OWNERSHIP';
    throw error;
  }
  const adapter = adapters.get(rawSourceKind);
  if (adapter) return adapter.kind;

  // This comparison only classifies an invalid canonical value for a clear
  // contract error; it never dispatches through the normalized value.
  const normalizedSourceKind = rawSourceKind.trim().toLowerCase();
  const canonicalAdapter = adapters.get(normalizedSourceKind);
  if (canonicalAdapter) {
    const error = new Error(`Canonical ${owner}.sourceKind must be ${canonicalAdapter.kind}`);
    error.code = 'CANONICAL_CONTRACT_VIOLATION';
    throw error;
  }

  const error = new Error(`Unsupported source ownership on ${owner}: ${value}`);
  error.code = 'UNSUPPORTED_SOURCE';
  throw error;
}

function appendLegacySourceBounds(fact, session, adapter, budget, policy) {
  if (!adapter.legacyRawSessionFacts) return;
  const label = 'Adapter legacy Raw Session facts';
  try {
    const extra = adapter.legacyRawSessionFacts(session);
    if (extra instanceof Promise) requireUndefinedValidatorResult(extra, label);
    if (!extra || typeof extra !== 'object'
        || ![Object.prototype, null].includes(Object.getPrototypeOf(extra))
        || Object.keys(extra).some((key) => key !== 'sourceFileBounds')) {
      throw new Error('Legacy Raw Session facts must contain only sourceFileBounds');
    }
    if (extra.sourceFileBounds === undefined) return;
    const entries = extra.sourceFileBounds;
    if (!Array.isArray(entries) || !entries.length || entries.length > 4096) {
      throw new Error('Legacy Raw sourceFileBounds must be a bounded nonempty array');
    }
    const bounds = [];
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string'
          || !entry[0] || !Number.isSafeInteger(entry[1]) || entry[1] < 0) {
        throw new Error('Legacy Raw sourceFileBounds entry is invalid');
      }
      const bytes = Buffer.byteLength(entry[0], 'utf8');
      if (bytes > policy.dictionaryStringBytes
          || budget.reserve('dictionaryEntry', 1, bytes, 'finalizing')) {
        throw new Error('Legacy Raw per-file Session facts exceed trusted workspace budget');
      }
      bounds.push([entry[0], entry[1]]);
    }
    fact.sourceFileBounds = bounds;
  } catch (error) {
    throw materializationContractViolation(
      `${label} rejected: ${callbackErrorText(error)}`, error, true,
    );
  }
}

function createLegacySessionFacts(index, policy = LEGACY_RAW_PROFILE, adapter = requireSourceAdapter(index.sourceKind)) {
  const facts = new Map();
  if (index?.legacyRawOwners?.schemaVersion !== 2
      || index.legacyRawOwners.status !== 'available') return facts;
  const budget = createLegacyRawBudget(policy);
  for (const id of index.legacyRawOwners.payload.sessionIds) {
    const session = index.sessionsById.get(id);
    if (!session) continue;
    const receipt = budget.reserve('dictionaryEntry', 1,
      Buffer.byteLength(id, 'utf8') + Buffer.byteLength(session.sourceFile, 'utf8'),
      'finalizing');
    if (receipt) {
      const error = new Error('Codex legacy Raw owner validation sessionFacts exceed trusted workspace budget');
      error.code = 'CANONICAL_CONTRACT_VIOLATION';
      throw error;
    }
    const fact = {
      id: session.id,
      sourceFile: session.sourceFile,
      lineCount: session.lineCount,
      rawEventCount: session.rawEventCount,
      acceptedBytes: session.bytes,
    };
    appendLegacySourceBounds(fact, session, adapter, budget, policy);
    facts.set(id, fact);
  }
  return facts;
}

async function legacyRawCommitCheckpoint(signal, onChunk, phase) {
  throwIfAborted(signal);
  try { onChunk?.({ phase }); } catch { /* Diagnostics cannot change admission. */ }
  await yieldImmediate(undefined, { signal });
  throwIfAborted(signal);
}

async function createLegacySessionIdsForCommit(index, { signal, onChunk, policy }) {
  const ids = new Set();
  let work = 0;
  for (const id of index.sessionsById.keys()) {
    ids.add(id);
    if (++work >= policy.chunkSize) {
      work = 0;
      await legacyRawCommitCheckpoint(signal, onChunk, 'legacy_raw_session_ids');
    }
  }
  throwIfAborted(signal);
  return ids;
}

async function createLegacySessionFactsForCommit(index, { signal, onChunk, policy, adapter }) {
  const facts = new Map();
  if (index.legacyRawOwners.status !== 'available') return facts;
  const budget = createLegacyRawBudget(policy);
  let work = 0;
  for (const id of index.legacyRawOwners.payload.sessionIds) {
    const session = index.sessionsById.get(id);
    if (session) {
      const receipt = budget.reserve('dictionaryEntry', 1,
        Buffer.byteLength(id, 'utf8') + Buffer.byteLength(session.sourceFile, 'utf8'),
        'finalizing');
      if (receipt) {
        const error = new Error('Codex legacy Raw owner validation sessionFacts exceed trusted workspace budget');
        error.code = 'CANONICAL_CONTRACT_VIOLATION';
        throw error;
      }
      const fact = {
        id: session.id,
        sourceFile: session.sourceFile,
        lineCount: session.lineCount,
        rawEventCount: session.rawEventCount,
        acceptedBytes: session.bytes,
      };
      appendLegacySourceBounds(fact, session, adapter, budget, policy);
      facts.set(id, fact);
    }
    if (++work >= policy.chunkSize) {
      work = 0;
      await legacyRawCommitCheckpoint(signal, onChunk, 'legacy_raw_session_facts');
    }
  }
  throwIfAborted(signal);
  return facts;
}

function legacyRawLookupCapabilityForIndex(index) {
  const adapter = requireSourceAdapter(requireExplicitSourceKind(index?.sourceKind, 'index'));
  if (adapter.legacyRawLookup === 'unsupported') return { status: 'unsupported' };
  if (index.legacyRawOwners?.schemaVersion === 2
      && index.legacyRawOwners.status === 'unavailable') {
    return { status: 'unavailable', reason: 'capacity_exceeded' };
  }
  return { status: 'available' };
}

function legacyRawLookupDiagnosticForIndex(index) {
  const ownerIndex = index?.legacyRawOwners;
  if (index?.sourceKind !== SOURCE_KIND.CODEX || ownerIndex?.schemaVersion !== 2) return null;
  if (ownerIndex.status === 'unavailable') {
    return {
      code: 'LEGACY_RAW_LOOKUP_CAPACITY_EXCEEDED',
      sourceKind: SOURCE_KIND.CODEX,
      budgetProfile: ownerIndex.budgetProfile,
      ...ownerIndex.capacity,
    };
  }
  return {
    sourceKind: SOURCE_KIND.CODEX,
    budgetProfile: ownerIndex.budgetProfile,
    entryCount: ownerIndex.entryCount,
    ambiguousLineCount: ownerIndex.ambiguousLineCount,
    rangeCount: ownerIndex.rangeCount,
    accountedBytes: ownerIndex.accountedBytes,
  };
}

function validateIndexOwnershipCore(index, {
  allowUninspectableSessions = false,
  adapter: adapterOverride = null,
  verifyProjectQueryProjectionDigest = true,
  legacyRawOwnerPolicyForTests = undefined,
} = {}, deferCodexV2Legacy = false) {
  const indexKind = adapterOverride
    ? index?.sourceKind
    : requireExplicitSourceKind(index?.sourceKind, 'index');
  const adapter = adapterOverride || requireSourceAdapter(indexKind);
  if (adapter.kind !== indexKind) {
    const error = new Error(`Source ownership mismatch: index ${indexKind}, adapter ${adapter.kind}`);
    error.code = 'SOURCE_OWNERSHIP_MISMATCH';
    throw error;
  }
  const allowResidentComplete = adapter.sessionLifecycle === SESSION_LIFECYCLE.RESIDENT_COMPLETE;
  const sessionsById = index?.sessionsById;
  const sessionsPropertyDescriptor = inspectDataProperty(index, 'sessions');
  const validatedSessions = new Set();
  const listedSessionIds = new Set();
  const validateSession = (session, { fromArray = false, mapKey } = {}) => {
    const sessionKind = adapterOverride
      ? session?.sourceKind
      : requireExplicitSourceKind(session?.sourceKind, `session ${session?.id || '<unknown>'}`);
    if (sessionKind !== indexKind) {
      const error = new Error(`Source ownership mismatch: index ${indexKind}, session ${session?.id || '<unknown>'} ${sessionKind}`);
      error.code = 'SOURCE_OWNERSHIP_MISMATCH';
      throw error;
    }
    if (!validatedSessions.has(session)) {
      validateCanonicalIndexedSessionShape(session, indexKind, { allowResidentComplete });
      validatedSessions.add(session);
    }
    if (mapKey !== undefined && session.id !== mapKey) {
      const error = new Error(`Canonical index.sessionsById key ${mapKey} does not match session ${session.id}`);
      error.code = 'CANONICAL_CONTRACT_VIOLATION';
      throw error;
    }
    if (fromArray && sessionsById instanceof Map && sessionsById.get(session.id) !== session) {
      const error = new Error(`Canonical index.sessions must reference sessionsById[${session.id}]`);
      error.code = 'CANONICAL_CONTRACT_VIOLATION';
      throw error;
    }
  };

  if (sessionsById instanceof Map) {
    for (const [mapKey, session] of sessionsById.entries()) {
      validateSession(session, { mapKey });
    }
  }
  if (sessionsPropertyDescriptor.kind === 'data' && Array.isArray(sessionsPropertyDescriptor.value)) {
    for (const session of sessionsPropertyDescriptor.value) {
      validateSession(session, { fromArray: true });
      if (listedSessionIds.has(session.id)) {
        const error = new Error(`Canonical index.sessions contains duplicate session ${session.id}`);
        error.code = 'CANONICAL_CONTRACT_VIOLATION';
        throw error;
      }
      listedSessionIds.add(session.id);
    }
    if (sessionsById instanceof Map && listedSessionIds.size !== sessionsById.size) {
      const error = new Error('Canonical index.sessions and sessionsById must contain the same Session set');
      error.code = 'CANONICAL_CONTRACT_VIOLATION';
      throw error;
    }
  }

  validateCanonicalIndexFields(index);
  validateCanonicalSessionsProperty(index, { allowUninspectableSessions });
  if (index.projectQueryStore) {
    validateProjectQueryStore(index.projectQueryStore, [...sessionsById.keys()], {
      verifyProjectionDigest: verifyProjectQueryProjectionDigest,
    });
  } else if (!allowResidentComplete) {
    const error = new Error('Canonical strict Index.projectQueryStore is required');
    error.code = 'CANONICAL_CONTRACT_VIOLATION';
    throw error;
  }
  const supportsLegacyLookup = adapter.legacyRawLookup === 'indexed';
  const deferLegacyOwners = supportsLegacyLookup && deferCodexV2Legacy
    && index.legacyRawOwners?.schemaVersion === 2;
  if ((!allowResidentComplete || index.legacyRawOwners !== undefined) && !deferLegacyOwners) {
    validateCanonicalLegacyRawOwnerIndex(index.legacyRawOwners, indexKind, {
      policy: legacyRawOwnerPolicyForTests,
      requireEmpty: !allowResidentComplete && !supportsLegacyLookup,
    });
  }
  if (!allowResidentComplete) {
    if (!(index.materializationDependencies instanceof Map)) {
      const error = new Error('Canonical strict Index.materializationDependencies must be a Map');
      error.code = 'CANONICAL_CONTRACT_VIOLATION';
      throw error;
    }
    for (const [dependencyId, dependencySet] of index.materializationDependencies) {
      if (typeof dependencyId !== 'string' || dependencyId.trim() === '') {
        const error = new Error('Canonical materialization dependency Map keys must be non-empty strings');
        error.code = 'CANONICAL_CONTRACT_VIOLATION';
        throw error;
      }
      validateCanonicalDependencySet(
        dependencySet,
        indexKind,
        dependencyId,
      );
    }
    const materializationContext = createStrictMaterializationContext(index, adapter);
    for (const session of validatedSessions) {
      const descriptor = session.materializationDescriptor;
      const dependencySet = index.materializationDependencies.get(descriptor.dependencySetId);
      if (!dependencySet) {
        const error = new Error(`Missing materialization dependency set ${descriptor.dependencySetId}`);
        error.code = 'CANONICAL_CONTRACT_VIOLATION';
        throw error;
      }
      invokeSynchronousAdapterValidator(adapter.validateMaterializationDescriptor, {
        materializationContext, indexedSession: session, descriptor, dependencySet,
      }, 'Adapter materialization descriptor validation');
      if (projectQueryProjectionDigestForSession(
        index.projectQueryStore,
        session.queryShardId,
        { requireVerified: verifyProjectQueryProjectionDigest },
      ) !== session.queryProjectionDigest) {
        const error = new Error(`Canonical Session ${session.id} query projection digest does not match its shard`);
        error.code = 'CANONICAL_CONTRACT_VIOLATION';
        throw error;
      }
    }
    if (supportsLegacyLookup && !deferLegacyOwners) {
      const sessionIds = new Set(index.sessionsById.keys());
      const sessionFacts = createLegacySessionFacts(index,
        legacyRawOwnerPolicyForTests || LEGACY_RAW_PROFILE, adapter);
      invokeSynchronousAdapterValidator(adapter.validateLegacyRawOwnerIndex, {
        materializationContext, sessionIds, sessionFacts,
        legacyRawOwners: index.legacyRawOwners, policy: legacyRawOwnerPolicyForTests,
      }, 'Adapter legacy Raw owner validation');
    }
  }
  return indexKind;
}

function validateIndexOwnership(index, options = {}) {
  return validateIndexOwnershipCore(index, options, false);
}

async function validateIndexOwnershipForCommit(index, options = {}) {
  const { signal, onChunk } = options;
  throwIfAborted(signal);
  const indexKind = validateIndexOwnershipCore(index, {
    allowUninspectableSessions: options.allowUninspectableSessions === true,
    adapter: options.adapter || null,
    verifyProjectQueryProjectionDigest: false,
    legacyRawOwnerPolicyForTests: options.legacyRawOwnerPolicyForTests,
  }, true);
  throwIfAborted(signal);
  if (index.legacyRawOwners?.schemaVersion === 2) {
    await validateCanonicalLegacyRawOwnerIndexForCommit(index.legacyRawOwners, indexKind,
      { signal, onChunk, policy: options.legacyRawOwnerPolicyForTests });
    const adapter = options.adapter || requireSourceAdapter(indexKind);
    const materializationContext = createStrictMaterializationContext(index, adapter);
    const policy = options.legacyRawOwnerPolicyForTests || LEGACY_RAW_PROFILE;
    const sessionIds = await createLegacySessionIdsForCommit(index,
      { signal, onChunk, policy });
    const sessionFacts = await createLegacySessionFactsForCommit(index,
      { signal, onChunk, policy, adapter });
    const validateOwners = adapter.validateLegacyRawOwnerIndexForCommit || adapter.validateLegacyRawOwnerIndex;
    const label = 'Adapter legacy Raw owner commit validation';
    try {
      const result = await validateOwners({
        materializationContext, sessionIds, sessionFacts,
        legacyRawOwners: index.legacyRawOwners, signal, onChunk,
        policy: options.legacyRawOwnerPolicyForTests,
      });
      if (result !== undefined) throw new Error(`${label} must resolve to undefined`);
    } catch (error) {
      throwIfAborted(signal);
      if (error?.name === 'AbortError') throw error;
      throw materializationContractViolation(
        `${label} rejected: ${callbackErrorText(error)}`, error, true,
      );
    }
  }
  throwIfAborted(signal);
  if (index.projectQueryStore) {
    await validateProjectQueryStoreForCommit(
      index.projectQueryStore,
      [...index.sessionsById.keys()],
      { signal, onChunk, structurallyValidated: true },
    );
  }
  throwIfAborted(signal);
  return indexKind;
}

// Every request-time read of indexed evidence passes through here, so all
// sources report changed and unavailable evidence in the same way. Index
// builds call the adapters directly and keep the original errors.
async function readIndexedEvidence(index, operation) {
  try {
    return await withIndexResources(index, operation);
  } catch (error) {
    throw indexedReadError(error);
  }
}

async function materializeSessionForIndex(index, indexedSession, options = {}) {
  const indexKind = validateCanonicalIndexFields(index);
  const adapter = requireSourceAdapter(indexKind);
  return materializeSessionWithAdapter(index, indexedSession, adapter, options);
}

async function materializeSessionWithAdapter(index, indexedSession, adapter, options = {}) {
  return readIndexedEvidence(index, () => materializeSessionWithAdapterOwned(index, indexedSession, adapter, options));
}

async function materializeSessionWithAdapterOwned(index, indexedSession, adapter, options = {}) {
  const indexKind = validateCanonicalIndexFields(index);
  const trustedResidentBoundary = adapter.sessionLifecycle === SESSION_LIFECYCLE.RESIDENT_COMPLETE
    && adapter.materializeSession === materializeResidentSession;
  const allowResidentComplete = adapter.sessionLifecycle === SESSION_LIFECYCLE.RESIDENT_COMPLETE;
  if (allowResidentComplete && !trustedResidentBoundary) {
    validateIndexOwnership(index, { adapter });
  }
  if (adapter.kind !== indexKind) {
    const error = new Error(`Source ownership mismatch: index ${indexKind}, adapter ${adapter.kind}`);
    error.code = 'SOURCE_OWNERSHIP_MISMATCH';
    throw error;
  }
  if (!(index?.sessionsById instanceof Map)
    || index.sessionsById.get(indexedSession?.id) !== indexedSession) {
    const error = new Error(`Canonical Index does not own Session ${indexedSession?.id || '<unknown>'}`);
    error.code = 'CANONICAL_CONTRACT_VIOLATION';
    throw error;
  }
  validateCanonicalIndexedSessionShape(indexedSession, indexKind, { allowResidentComplete });
  throwIfAborted(options.signal);

  if (trustedResidentBoundary) {
    const materializedSession = await adapter.materializeSession({
      index,
      indexedSession,
      signal: options.signal,
      indexRevision: options.indexRevision,
    });
    throwIfAborted(options.signal);
    if (materializedSession !== indexedSession) {
      throw materializationContractViolation(
        'Compatibility materialization must return the exact resident Session identity',
      );
    }
    validateCanonicalMaterializedSessionShape(
      indexedSession,
      materializedSession,
      indexKind,
      { allowResidentComplete: true, index },
    );
    return materializedSession;
  }

  if (!allowResidentComplete) {
    // Conformance checks that the descriptor validator and materializer leave
    // their inputs untouched, including on rejection.
    let dependencySet;
    let materializationContext;
    let capturedOwnership;
    let storedProjectionDigest;
    notifyProjectionPhase(options, 'materialized_pre_adapter_validation', 'start');
    try {
      dependencySet = index.materializationDependencies?.get(
        indexedSession.materializationDescriptor.dependencySetId,
      );
      if (!dependencySet) {
        throw strictBoundaryError(
          `Missing materialization dependency set ${indexedSession.materializationDescriptor.dependencySetId}`,
        );
      }
      validateCanonicalDependencySet(
        dependencySet,
        indexKind,
        indexedSession.materializationDescriptor.dependencySetId,
      );
      materializationContext = createStrictMaterializationContext(index, adapter);
      capturedOwnership = captureStrictOwnership(index, indexedSession, dependencySet, materializationContext);
      invokeSynchronousAdapterValidator(adapter.validateMaterializationDescriptor, {
        materializationContext,
        indexedSession,
        descriptor: capturedOwnership.descriptor,
        dependencySet,
      }, 'Adapter materialization descriptor validation');
      try {
        storedProjectionDigest = projectQueryProjectionDigestForSession(
          index.projectQueryStore,
          indexedSession.queryShardId,
        );
      } catch (error) {
        throw materializationContractViolation(
          'Indexed Session query projection shard is invalid',
          error,
          true,
        );
      }
      if (storedProjectionDigest !== indexedSession.queryProjectionDigest) {
        throw materializationContractViolation(
          'Indexed Session query projection digest does not match its committed shard',
        );
      }
    } finally {
      notifyProjectionPhase(options, 'materialized_pre_adapter_validation', 'end');
    }
    let materializedSession;
    let materializationRejected = false;
    let materializationError;
    notifyProjectionPhase(options, 'adapter_materialization', 'start');
    try {
      const observer = options.onMaterializationPhase || options.onProjectionPhase;
      materializedSession = await runWithMaterializationObserver(observer, () => (
        adapter.materializeSession({
          materializationContext,
          indexedSession,
          dependencySet,
          signal: options.signal,
          indexRevision: options.indexRevision,
        })
      ));
    } catch (error) {
      materializationRejected = true;
      materializationError = error;
    } finally {
      notifyProjectionPhase(options, 'adapter_materialization', 'end');
    }
    notifyProjectionPhase(options, 'materialized_post_adapter_ownership', 'start');
    try {
      if (!strictOwnershipMatches(
        index,
        indexedSession,
        dependencySet,
        materializationContext,
        capturedOwnership,
      )) {
        throw materializationContractViolation(
          'Materialization mutated the selected repository ownership boundary',
          materializationRejected ? materializationError : undefined,
          materializationRejected,
        );
      }
    } finally {
      notifyProjectionPhase(options, 'materialized_post_adapter_ownership', 'end');
    }
    if (materializationRejected) throw materializationError;
    throwIfAborted(options.signal);
    notifyProjectionPhase(options, 'materialized_canonical_validation', 'start');
    try {
      validateCanonicalMaterializedSessionShape(
        indexedSession,
        materializedSession,
        indexKind,
        {
          allowResidentComplete: false,
          index,
          allowedPrivateFields: adapter.materializedPrivateFields,
        },
      );
    } finally {
      notifyProjectionPhase(options, 'materialized_canonical_validation', 'end');
    }
    throwIfAborted(options.signal);
    // Registered adapter callbacks and shared projection read these inputs
    // without modifying them. Adapter conformance tests enforce that contract.
    const privateValidationLabel = 'Adapter materialized private-state validation';
    notifyProjectionPhase(options, 'materialized_private_validation', 'start');
    try {
      const { validateMaterializedPrivateState } = adapter;
      requireUndefinedValidatorResult(validateMaterializedPrivateState({
        materializationContext, indexedSession, session: materializedSession,
      }), privateValidationLabel);
    } catch (error) {
      throwIfAborted(options.signal);
      throw materializationContractViolation(
        `${privateValidationLabel} rejected: ${callbackErrorText(error)}`,
        error,
        true,
      );
    } finally {
      notifyProjectionPhase(options, 'materialized_private_validation', 'end');
    }
    throwIfAborted(options.signal);

    let materializedProjectionDigest;
    notifyProjectionPhase(options, 'materialized_projection', 'start');
    try {
      materializedProjectionDigest = await projectQueryProjectionDigestAsync(
        materializedSession,
        adapter.query.projectQueryPresentation,
        { signal: options.signal, onChunk: options.onProjectionChunk },
      );
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      throw materializationContractViolation(
        'Materialized Session query projection could not be reconstructed',
        error,
        true,
      );
    } finally {
      notifyProjectionPhase(options, 'materialized_projection', 'end');
      // A cancellation observed here takes precedence over projection failure.
      throwIfAborted(options.signal);
    }
    notifyProjectionPhase(options, 'materialized_final_admission_check', 'start');
    try {
      throwIfAborted(options.signal);
      if (materializedProjectionDigest !== storedProjectionDigest
          || indexedSession.queryProjectionDigest !== storedProjectionDigest) {
        throw materializationContractViolation(
          'Materialized Session query projection does not match the committed Indexed projection',
        );
      }
    } finally {
      notifyProjectionPhase(options, 'materialized_final_admission_check', 'end');
    }
    return materializedSession;
  }

  // Non-repository resident compatibility adapters still receive the complete
  // Index and retain the original exception-safe mutation guard. Strict
  // adapters never enter this path.
  let materializationInputFingerprint;
  try {
    materializationInputFingerprint = captureGraphFingerprint(index);
  } catch (error) {
    throw materializationContractViolation(
      'Materialization inputs could not be fingerprinted',
      error,
      true,
    );
  }
  let materializedSession;
  let materializationRejected = false;
  let materializationError;
  try {
    materializedSession = await adapter.materializeSession({
      index,
      indexedSession,
      signal: options.signal,
      indexRevision: options.indexRevision,
    });
  } catch (error) {
    materializationRejected = true;
    materializationError = error;
  }
  let materializationInputsUnchanged = false;
  try {
    materializationInputsUnchanged = graphFingerprintMatches(
      index,
      materializationInputFingerprint,
    );
  } catch (error) {
    throw materializationContractViolation(
      'Materialization left the captured Index unverifiable',
      materializationRejected ? materializationError : error,
      true,
    );
  }
  if (!materializationInputsUnchanged) {
    throw materializationContractViolation(
      'Materialization mutated the captured Index or Indexed Session',
      materializationRejected ? materializationError : undefined,
      materializationRejected,
    );
  }
  if (materializationRejected) throw materializationError;
  throwIfAborted(options.signal);
  validateCanonicalMaterializedSessionShape(
    indexedSession,
    materializedSession,
    indexKind,
    {
      allowResidentComplete,
      index,
      allowedPrivateFields: adapter.materializedPrivateFields,
    },
  );
  return materializedSession;
}

function supportedSourceKinds() {
  return [...adapters.keys()];
}

function supportedSourceOptions() {
  return supportedSourceKinds().map((kind) => {
    const adapter = requireSourceAdapter(kind);
    return {
      kind: adapter.kind,
      label: adapter.label || adapter.kind,
      homeOption: adapter.homeOption,
      homeLabel: adapter.homeLabel || `${adapter.label || adapter.kind} home`,
    };
  });
}

function queryForIndex(index) {
  const sourceKind = requireExplicitSourceKind(index?.sourceKind, 'index');
  validateCanonicalIndexFields(index);
  return requireSourceAdapter(sourceKind).query;
}

function adapterForSession(session) {
  return requireSourceAdapter(requireExplicitSourceKind(session?.sourceKind, `session ${session?.id || '<unknown>'}`));
}

async function buildEventDetailForSession(index, session, eventId, layer, options = {}) {
  return readIndexedEvidence(index, () => buildEventDetailForSessionOwned(index, session, eventId, layer, options));
}

async function buildEventDetailForSessionOwned(index, session, eventId, layer, options = {}) {
  const indexKind = requireExplicitSourceKind(index?.sourceKind, 'index');
  const sessionSourceKind = validateCanonicalSessionShape(session, indexKind);
  const requestedLayer = layer === undefined ? 'main' : layer;
  const frozen = indexKind === SOURCE_KIND.CODEX ? codex.frozenCodexDetailLookup(index, session, options) : null;
  let selectedLogicalEvent = null;
  let rawById;
  if (requestedLayer === 'raw') {
    const raw = frozen ? frozen.rawById.get(eventId) : session.rawEvents.find((candidate) => candidate.rawId === eventId);
    if (!raw) return null;
    validateCanonicalRawEventShape(raw, sessionSourceKind);
  } else {
    const event = frozen ? frozen.logicalByLayer.get(requestedLayer)?.get(eventId) : session.logicalEvents.find((candidate) => (
      candidate.id === eventId && candidate.layer === requestedLayer
    ));
    if (!event) return null;
    selectedLogicalEvent = event;
    validateCanonicalLogicalEventShape(event, sessionSourceKind);
    rawById = validateLogicalEventRawReferences(session, event, sessionSourceKind, frozen?.rawById);
  }
  const adapter = adapterForSession(session);
  if (adapter.kind !== indexKind) {
    const error = new Error(`Source ownership mismatch: index ${indexKind}, session ${session?.id || '<unknown>'} ${adapter.kind}`);
    error.code = 'SOURCE_OWNERSHIP_MISMATCH';
    throw error;
  }
  if (options.foldedCodeMode) {
    return indexKind === SOURCE_KIND.CODEX && requestedLayer === 'main' && selectedLogicalEvent?.kind === 'code_mode_operation'
      ? codex.buildFoldedCodeModePresentation(index, session, selectedLogicalEvent, rawById, options) : null;
  }
  // Keep navigation evidence out of the public Detail and independent of
  // translated fields, shortened display labels and untrusted tool output.
  let stopActivity;
  const stop = indexKind === SOURCE_KIND.CODEX && selectedLogicalEvent?.kind === 'agent_coordination'
    && selectedLogicalEvent.toolName === 'stop_agent';
  const detail = await adapter.buildEventDetail(index, session, eventId, layer, stop
    ? { ...options, onStopActivity(activity) { stopActivity = activity; } } : options);
  if (requestedLayer === 'raw') return detailNavigation(session, detail, options.locale, frozen);

  const attempts = indexKind === SOURCE_KIND.CODEX && detail ? deferToolAttemptSections(detail) : null;
  const conformed = conformStructuredLogicalDetail(attempts?.body || detail, selectedLogicalEvent);
  const navigable = collaborationNavigation(
    index, session, conformed, options.indexRevision, stopActivity,
  );
  // Links and the Inspector directory can exceed the DTO budget before evidence reads.
  if (navigable !== conformed) validateStructuredLogicalDetailDto(navigable);
  let inspected = withTurnLineage(index, session, navigable, options.indexRevision);
  const configuration = recordedConfigurationSection(index, session.id, eventId);
  if (configuration && inspected) {
    // Validate only this event's configuration/ownership evidence through the same
    // bounded source reader as ordinary details, including materialized cache hits.
    await codex.verifyCodexConfigurationEvidence(index, session,
      configurationEvidenceReferences(index, session.id, eventId), options);
    inspected = { ...inspected, inspectorSections: [configuration, ...inspected.inspectorSections] };
  }
  const linked = detailNavigation(session, inspected, options.locale, frozen);
  const result = attempts ? attempts.restore(linked) : linked;
  validateStructuredLogicalDetailDto(result);
  return result;
}

function conformStructuredLogicalDetail(detail, selectedLogicalEvent) {
  validateLogicalDetailEnvelope(detail, selectedLogicalEvent);
  const sanitized = sanitizeStructuredLogicalDetailDto(detail);
  validateLogicalDetailEnvelope(sanitized, selectedLogicalEvent);
  return sanitized;
}

function validateLogicalEventRawReferences(session, event, expectedSourceKind, rawById = new Map(session.rawEvents.map((raw) => [raw.rawId, raw]))) {
  for (const reference of event.rawRefs) {
    const raw = rawById.get(reference.rawId);
    if (!raw) {
      const error = new Error(`Canonical logical event ${event.id}.rawRefs references missing raw event ${reference.rawId}`);
      error.code = 'CANONICAL_CONTRACT_VIOLATION';
      throw error;
    }
    validateCanonicalRawEventShape(raw, expectedSourceKind);
  }
  return rawById;
}

async function readImagePreviewForSession(index, session, eventId, previewId, options = {}) {
  return readIndexedEvidence(index, () => readImagePreviewForSessionOwned(index, session, eventId, previewId, options));
}

async function readImagePreviewForSessionOwned(index, session, eventId, previewId, options = {}) {
  const indexKind = requireExplicitSourceKind(index?.sourceKind, 'index');
  const sessionSourceKind = validateCanonicalSessionShape(session, indexKind);
  const event = session.logicalEvents.find((candidate) => candidate.id === eventId);
  if (!event) return { statusCode: 404, error: 'Unknown event' };
  validateCanonicalLogicalEventShape(event, sessionSourceKind);
  validateLogicalEventRawReferences(session, event, sessionSourceKind);
  const adapter = adapterForSession(session);
  if (adapter.kind !== indexKind) {
    const error = new Error(`Source ownership mismatch: index ${indexKind}, session ${session?.id || '<unknown>'} ${adapter.kind}`);
    error.code = 'SOURCE_OWNERSHIP_MISMATCH';
    throw error;
  }
  return adapter.readImagePreview(index, session, eventId, previewId, {
    ...options,
    expectedSourceKind: sessionSourceKind,
  });
}

async function readIndexedRawRecord(index, session, rawId, options = {}) {
  return readIndexedEvidence(index, () => readIndexedRawRecordOwned(index, session, rawId, options));
}

async function readIndexedRawRecordOwned(index, session, rawId, options = {}) {
  const raw = session?.rawEvents?.find((candidate) => candidate.rawId === rawId);
  if (!raw) return null;
  const adapter = rawRecordAdapter(index, session);
  validateCanonicalRawEventShape(raw, adapter.kind);
  return adapter.readRawRecord(index, session, raw, options);
}

function rawRecordAdapter(index, session) {
  const indexKind = requireExplicitSourceKind(index?.sourceKind, 'index');
  const adapter = adapterForSession(session);
  if (adapter.kind !== indexKind) {
    const error = new Error(`Source ownership mismatch: index ${indexKind}, session ${session?.id || '<unknown>'} ${adapter.kind}`);
    error.code = 'SOURCE_OWNERSHIP_MISMATCH';
    throw error;
  }
  return adapter;
}

// Callers select canonical events from one materialized Session. Preserve
// source ownership and validate each distinct record before the shared read.
async function mapIndexedRawRecords(index, session, raws, project, options = {}) {
  return readIndexedEvidence(index, () => {
    const adapter = rawRecordAdapter(index, session);
    const selected = new Set(raws);
    const owned = session.rawEvents.filter(raw => selected.has(raw));
    if (owned.length !== selected.size) {
      throw Object.assign(new Error('Raw selection does not belong to this Session'), { code: 'SOURCE_OWNERSHIP_MISMATCH' });
    }
    for (const raw of owned) validateCanonicalRawEventShape(raw, adapter.kind);
    return adapter.mapRawRecords(index, session, owned, project, options);
  });
}

function resolveLegacyRawOwnerForIndex(index, file, line) {
  const indexKind = requireExplicitSourceKind(index?.sourceKind, 'index');
  const adapter = requireSourceAdapter(indexKind);
  const owner = adapter.resolveLegacyRaw(index, file, line);
  if (!owner) return null;
  const keys = Object.keys(owner).sort();
  if (keys.length !== 3
      || keys[0] !== 'line'
      || keys[1] !== 'rawIdHint'
      || keys[2] !== 'sessionId'
      || typeof owner.sessionId !== 'string'
      || !owner.sessionId
      || typeof owner.rawIdHint !== 'string'
      || !owner.rawIdHint
      || !Number.isSafeInteger(owner.line)
      || owner.line < 0) {
    const error = new Error('Adapter returned an invalid legacy Raw owner');
    error.code = 'CANONICAL_CONTRACT_VIOLATION';
    throw error;
  }
  const indexedSession = index.sessionsById.get(owner.sessionId);
  if (!indexedSession) {
    const error = new Error(`Legacy Raw owner references unknown Session ${owner.sessionId}`);
    error.code = 'CANONICAL_CONTRACT_VIOLATION';
    throw error;
  }
  const sessionSourceKind = requireExplicitSourceKind(
    indexedSession.sourceKind,
    `session ${indexedSession.id || '<unknown>'}`,
  );
  if (sessionSourceKind !== indexKind || indexedSession.id !== owner.sessionId) {
    const error = new Error(`Source ownership mismatch for legacy Raw owner ${owner.sessionId}`);
    error.code = 'SOURCE_OWNERSHIP_MISMATCH';
    throw error;
  }
  return { ...owner, adapter };
}

async function readLegacyRawLineForSession(index, materializedSession, owner, adapter, options = {}) {
  return readIndexedEvidence(index, () => readLegacyRawLineForSessionOwned(index, materializedSession, owner, adapter, options));
}

async function readLegacyRawLineForSessionOwned(index, materializedSession, owner, adapter, options = {}) {
  const indexKind = requireExplicitSourceKind(index?.sourceKind, 'index');
  const sessionSourceKind = validateCanonicalSessionShape(materializedSession, indexKind);
  if (materializedSession.id !== owner.sessionId) {
    const error = new Error(`Materialized Session ${materializedSession.id} does not own legacy Raw lookup`);
    error.code = 'SOURCE_OWNERSHIP_MISMATCH';
    throw error;
  }
  const materializedRaw = materializedSession.rawEvents.find((candidate) => (
    candidate.rawId === owner.rawIdHint
  ));
  if (!materializedRaw) return null;
  validateCanonicalRawEventShape(materializedRaw, sessionSourceKind);
  if (indexKind === SOURCE_KIND.CODEX
      && (fsPath.normalizeFsPath(materializedRaw.source?.file) !== fsPath.normalizeFsPath(options.requestedFile)
        || materializedRaw.source?.line !== owner.line)) {
    const error = new Error('Legacy Raw locator does not match the Materialized Session');
    error.code = 'CANONICAL_CONTRACT_VIOLATION';
    throw error;
  }
  return adapter.readLegacyRaw(index, {
    session: materializedSession,
    raw: materializedRaw,
    owner,
  }, options);
}

function turnLineageForIndex(index, sessionId, eventId, indexRevision) {
  return index.sourceKind === SOURCE_KIND.CODEX ? turnLineageSection(index, sessionId, eventId, indexRevision) : null;
}

async function verifyTurnLineageSnapshotForSession(index, session, references, options) {
  if (index.sourceKind === SOURCE_KIND.CODEX && session.sourceKind === SOURCE_KIND.CODEX) {
    await readIndexedEvidence(index, () => codex.verifyCodexTurnLineageSnapshot(index, session, references, options));
  }
}

module.exports = {
  turnLineageForIndex,
  verifyTurnLineageSnapshotForSession,
  SOURCE_KIND,
  adapterForSession,
  buildEventDetailForSession,
  conformStructuredLogicalDetail,
  createSourceAdapterRegistry,
  defineSourceAdapter,
  getSourceAdapter,
  materializeSessionForIndex,
  materializeSessionWithAdapter,
  normalizeSourceKind,
  queryForIndex,
  readImagePreviewForSession,
  readIndexedRawRecord,
  mapIndexedRawRecords,
  readLegacyRawLineForSession,
  legacyRawLookupCapabilityForIndex,
  legacyRawLookupDiagnosticForIndex,
  resolveLegacyRawOwnerForIndex,
  requireSourceAdapter,
  requireExplicitSourceKind,
  supportedSourceOptions,
  supportedSourceKinds,
  validateIndexOwnership,
  validateIndexOwnershipForCommit,
};
