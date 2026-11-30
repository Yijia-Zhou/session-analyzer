'use strict';

const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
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
const { withIndexResources } = require('./index-resources');
const { buildClaudeEventDetail } = require('./claude-detail');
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

async function graphFingerprintAsync(value, identityState = {
  objectIds: new WeakMap(),
  symbolIds: new Map(),
  nextObjectId: 0,
  nextSymbolId: 0,
}, options = {}) {
  const { signal, onChunk, phase = 'materialized_fingerprint' } = options;
  // Internal diagnostics emit one content-free summary per completed invocation.
  const profile = typeof options.onFingerprintProfile === 'function' ? {
    role: options.profileRole,
    yieldWaitMs: 0, visitTaskCount: 0, writeTaskCount: 0, byteTaskCount: 0,
    iteratorTaskCount: 0,
    firstObjectVisitCount: 0, repeatedReferenceCount: 0, ownPropertyCount: 0,
    mapEntryCount: 0, setEntryCount: 0, writeTokenCount: 0,
    textValueUtf8Bytes: 0, textPrefixBytes: 0, binaryHashBytes: 0,
    textHashUpdateCallCount: 0,
  } : null;
  const started = profile ? performance.now() : 0;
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
  const textBatchLimit = 64 * 1024;
  let pendingText = '';
  let pendingTextBytes = 0;
  const flushText = () => {
    if (pendingTextBytes === 0) return;
    hash.update(pendingText, 'utf8');
    if (profile) profile.textHashUpdateCallCount += 1;
    pendingText = '';
    pendingTextBytes = 0;
  };
  const write = (text) => {
    const valueText = String(text);
    const valueBytes = Buffer.byteLength(valueText, 'utf8');
    const prefix = `${valueBytes}:`;
    if (profile) {
      profile.writeTokenCount += 1;
      profile.textValueUtf8Bytes += valueBytes;
      profile.textPrefixBytes += prefix.length;
    }
    const tokenBytes = prefix.length + valueBytes;
    if (tokenBytes > textBatchLimit) {
      flushText();
      hash.update(prefix);
      hash.update(valueText, 'utf8');
      if (profile) profile.textHashUpdateCallCount += 2;
      return;
    }
    if (pendingTextBytes + tokenBytes > textBatchLimit) flushText();
    // Keep complete values separated by ASCII length prefixes: even lone
    // surrogates cannot form a new pair across textual token boundaries.
    pendingText += prefix + valueText;
    pendingTextBytes += tokenBytes;
  };
  const appendWriteKey = (sequence, key) => {
    if (typeof key === 'symbol') {
      sequence.push({ type: 'write', value: 'symbol-key' });
      sequence.push({ type: 'write', value: symbolId(key) });
      sequence.push({ type: 'write', value: Symbol.keyFor(key) || '' });
      sequence.push({ type: 'write', value: key.description || '' });
      return;
    }
    sequence.push({ type: 'write', value: 'string-key' });
    sequence.push({ type: 'write', value: key });
  };
  const pushSequence = (stack, sequence) => {
    for (let index = sequence.length - 1; index >= 0; index -= 1) stack.push(sequence[index]);
  };
  const stack = [{ type: 'visit', value }];
  let operations = 0;
  let chunkIndex = 0;
  throwIfAborted(signal);
  while (stack.length > 0) {
    const task = stack.pop();
    if (task.type === 'write') {
      if (profile) profile.writeTaskCount += 1;
      write(task.value);
    } else if (task.type === 'bytes') {
      const end = Math.min(task.buffer.length, task.offset + 256 * 1024);
      if (profile) {
        profile.byteTaskCount += 1;
        profile.binaryHashBytes += end - task.offset;
      }
      flushText();
      hash.update(task.buffer.subarray(task.offset, end));
      if (end < task.buffer.length) {
        stack.push({ ...task, offset: end });
      }
    } else if (task.type === 'mapEntries' || task.type === 'setEntries') {
      if (profile) profile.iteratorTaskCount += 1;
      const next = task.iterator.next();
      if (!next.done) {
        stack.push(task);
        if (task.type === 'mapEntries') {
          if (profile) profile.mapEntryCount += 1;
          stack.push({ type: 'visit', value: next.value[1] });
          stack.push({ type: 'visit', value: next.value[0] });
        } else {
          if (profile) profile.setEntryCount += 1;
          stack.push({ type: 'visit', value: next.value });
        }
      }
    } else if (task.type === 'ownKeys') {
      if (profile) profile.iteratorTaskCount += 1;
      if (task.index < task.keys.length) {
        const key = task.keys[task.index];
        const descriptor = Object.getOwnPropertyDescriptor(task.value, key);
        stack.push({ ...task, index: task.index + 1 });
        const sequence = [];
        appendWriteKey(sequence, key);
        sequence.push({ type: 'write', value: descriptor.enumerable });
        sequence.push({ type: 'write', value: descriptor.configurable });
        if (Object.hasOwn(descriptor, 'value')) {
          sequence.push({ type: 'write', value: 'data' });
          sequence.push({ type: 'write', value: descriptor.writable });
          sequence.push({ type: 'visit', value: descriptor.value });
        } else {
          sequence.push({ type: 'write', value: 'accessor' });
          sequence.push({ type: 'visit', value: descriptor.get });
          sequence.push({ type: 'visit', value: descriptor.set });
        }
        pushSequence(stack, sequence);
      }
    } else {
      if (profile) profile.visitTaskCount += 1;
      const current = task.value;
      if (current === null) {
        write('null');
      } else {
        const type = typeof current;
        write(type);
        if (type === 'string') {
          write(current);
        } else if (type === 'number') {
          write(Number.isNaN(current) ? 'NaN' : (Object.is(current, -0) ? '-0' : current));
        } else if (type === 'bigint' || type === 'boolean') {
          write(current);
        } else if (type === 'symbol') {
          write(symbolId(current));
          write(Symbol.keyFor(current) || '');
          write(current.description || '');
        } else if (type !== 'undefined') {
          if (type === 'function') write(Function.prototype.toString.call(current));
          const referenceId = objectId(current);
          if (seen.has(current)) {
            if (profile) profile.repeatedReferenceCount += 1;
            write('reference');
            write(referenceId);
          } else {
            seen.add(current);
            if (profile) profile.firstObjectVisitCount += 1;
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
            const sequence = [];
            if (current instanceof Date) sequence.push({ type: 'write', value: current.getTime() });
            if (current instanceof RegExp) {
              sequence.push({ type: 'write', value: current.source });
              sequence.push({ type: 'write', value: current.flags });
              sequence.push({ type: 'write', value: current.lastIndex });
            }
            if (current instanceof Map) {
              sequence.push({ type: 'write', value: 'map' });
              sequence.push({ type: 'write', value: current.size });
              sequence.push({ type: 'mapEntries', iterator: current.entries() });
            } else if (current instanceof Set) {
              sequence.push({ type: 'write', value: 'set' });
              sequence.push({ type: 'write', value: current.size });
              sequence.push({ type: 'setEntries', iterator: current.values() });
            } else if (ArrayBuffer.isView(current)) {
              sequence.push({ type: 'write', value: 'array-buffer-view' });
              sequence.push({
                type: 'bytes',
                buffer: Buffer.from(current.buffer, current.byteOffset, current.byteLength),
                offset: 0,
              });
            } else if (current instanceof ArrayBuffer) {
              sequence.push({ type: 'write', value: 'array-buffer' });
              sequence.push({ type: 'bytes', buffer: Buffer.from(current), offset: 0 });
            }
            const keys = Reflect.ownKeys(current);
            if (profile) profile.ownPropertyCount += keys.length;
            sequence.push({ type: 'write', value: keys.length });
            sequence.push({ type: 'ownKeys', value: current, keys, index: 0 });
            pushSequence(stack, sequence);
          }
        }
      }
    }
    operations += 1;
    if (operations >= 4_096) {
      flushText();
      throwIfAborted(signal);
      onChunk?.({ phase, chunkIndex, operations });
      chunkIndex += 1;
      operations = 0;
      const yieldStarted = profile ? performance.now() : 0;
      await new Promise((resolve) => setImmediate(resolve));
      if (profile) profile.yieldWaitMs += performance.now() - yieldStarted;
      throwIfAborted(signal);
    }
  }
  flushText();
  onChunk?.({ phase, chunkIndex, operations });
  const yieldStarted = profile ? performance.now() : 0;
  await new Promise((resolve) => setImmediate(resolve));
  if (profile) profile.yieldWaitMs += performance.now() - yieldStarted;
  throwIfAborted(signal);
  const digest = hash.digest('hex');
  if (profile) {
    profile.elapsedMs = performance.now() - started;
    profile.activeComputeMs = profile.elapsedMs - profile.yieldWaitMs;
    profile.operationCount = chunkIndex * 4_096 + operations;
    // Notifications include the final remainder, even when it is zero.
    profile.chunkCount = chunkIndex + 1;
    profile.yieldCount = chunkIndex + 1;
    profile.hashInputBytes = profile.textPrefixBytes + profile.textValueUtf8Bytes + profile.binaryHashBytes;
    profile.hashUpdateCallCount = profile.textHashUpdateCallCount + profile.byteTaskCount;
    try {
      const result = options.onFingerprintProfile(profile);
      if (result instanceof Promise) result.catch(() => {});
    } catch {
      // Diagnostics must not affect mutation checks, admission or error precedence.
    }
  }
  return digest;
}

async function captureGraphFingerprintAsync(value, options = {}) {
  const identityState = {
    objectIds: new WeakMap(),
    symbolIds: new Map(),
    nextObjectId: 0,
    nextSymbolId: 0,
  };
  return {
    digest: await graphFingerprintAsync(value, identityState, options),
    identityState,
  };
}

async function graphFingerprintMatchesAsync(value, captured, options = {}) {
  return await graphFingerprintAsync(value, captured.identityState, options) === captured.digest;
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

function invokeReadOnlyMaterializationValidator({
  callback,
  args,
  guardedValues,
  label,
}) {
  let fingerprints;
  try {
    fingerprints = guardedValues.map((value) => captureGraphFingerprint(value));
  } catch (error) {
    throw materializationContractViolation(
      `${label} inputs could not be fingerprinted`,
      error,
      true,
    );
  }
  let callbackRejected = false;
  let callbackError;
  let callbackResult;
  try {
    callbackResult = callback(args);
  } catch (error) {
    callbackRejected = true;
    callbackError = error;
  }
  if (!callbackRejected && callbackResult !== undefined) {
    try {
      if (callbackResult instanceof Promise) callbackResult.catch(() => {});
    } catch {
      // The return value is already a contract violation; suppressing is best-effort only.
    }
    callbackRejected = true;
    callbackError = new Error(`${label} must return undefined synchronously`);
  }
  let inputsUnchanged = false;
  try {
    inputsUnchanged = guardedValues.every((value, index) => (
      graphFingerprintMatches(value, fingerprints[index])
    ));
  } catch (error) {
    throw materializationContractViolation(
      `${label} left inputs unverifiable`,
      callbackRejected ? callbackError : error,
      true,
    );
  }
  if (!inputsUnchanged) {
    throw materializationContractViolation(
      `${label} must not mutate inputs`,
      callbackRejected ? callbackError : undefined,
      callbackRejected,
    );
  }
  if (callbackRejected) {
    throw materializationContractViolation(
      `${label} rejected: ${callbackErrorText(callbackError)}`,
      callbackError,
      true,
    );
  }
}

async function invokeReadOnlyMaterializationValidatorAsync({
  callback,
  args,
  guardedValues,
  label,
  signal,
  onChunk,
  onPhase,
  onFingerprintProfile,
  reusableGuardedValueIndex,
}) {
  const notifyPhase = (phase, state) => {
    try {
      onPhase?.({ phase, state });
    } catch {
      // Profiling hooks are observational and must never affect validation.
    }
  };
  const fingerprints = [];
  notifyPhase('materialized_private_fingerprint_capture', 'start');
  try {
    for (const [index, value] of guardedValues.entries()) {
      fingerprints.push(await captureGraphFingerprintAsync(value, {
        signal,
        onChunk,
        phase: 'materialized_private_validator_capture',
        onFingerprintProfile,
        profileRole: ['private_capture/materialization_context', 'private_capture/indexed_session', 'private_capture/materialized_session'][index],
      }));
    }
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw materializationContractViolation(
      `${label} inputs could not be fingerprinted`,
      error,
      true,
    );
  } finally {
    notifyPhase('materialized_private_fingerprint_capture', 'end');
  }
  let callbackRejected = false;
  let callbackError;
  let callbackResult;
  notifyPhase('materialized_private_callback', 'start');
  try {
    callbackResult = callback(args);
  } catch (error) {
    callbackRejected = true;
    callbackError = error;
  } finally {
    notifyPhase('materialized_private_callback', 'end');
  }
  if (!callbackRejected && callbackResult !== undefined) {
    try {
      if (callbackResult instanceof Promise) callbackResult.catch(() => {});
    } catch {
      // The return value is already a contract violation; suppressing is best-effort only.
    }
    callbackRejected = true;
    callbackError = new Error(`${label} must return undefined synchronously`);
  }
  let inputsUnchanged = false;
  notifyPhase('materialized_private_fingerprint_recheck', 'start');
  try {
    inputsUnchanged = true;
    for (let index = 0; index < guardedValues.length; index += 1) {
      if (!await graphFingerprintMatchesAsync(guardedValues[index], fingerprints[index], {
        signal,
        onChunk,
        phase: 'materialized_private_validator_recheck',
        onFingerprintProfile,
        profileRole: ['private_recheck/materialization_context', 'private_recheck/indexed_session', 'private_recheck/materialized_session'][index],
      })) {
        inputsUnchanged = false;
        break;
      }
    }
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw materializationContractViolation(
      `${label} left inputs unverifiable`,
      callbackRejected ? callbackError : error,
      true,
    );
  } finally {
    notifyPhase('materialized_private_fingerprint_recheck', 'end');
  }
  if (!inputsUnchanged) {
    throw materializationContractViolation(
      `${label} must not mutate inputs`,
      callbackRejected ? callbackError : undefined,
      callbackRejected,
    );
  }
  if (callbackRejected) {
    throw materializationContractViolation(
      `${label} rejected: ${callbackErrorText(callbackError)}`,
      callbackError,
      true,
    );
  }
  if (!Number.isSafeInteger(reusableGuardedValueIndex)
      || reusableGuardedValueIndex < 0
      || reusableGuardedValueIndex >= fingerprints.length) {
    throw new TypeError('Reusable guarded fingerprint index is invalid');
  }
  return fingerprints[reusableGuardedValueIndex];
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

function captureStrictOwnership(index, indexedSession, dependencySet, materializationContext, adapter) {
  const owner = `${adapter.kind} Index`;
  const sessionsById = captureOwnDataProperty(index, 'sessionsById', owner);
  const materializationDependencies = captureOwnDataProperty(
    index,
    'materializationDependencies',
    owner,
  );
  if (!(sessionsById instanceof Map)
      || sessionsById.get(indexedSession.id) !== indexedSession
      || !(materializationDependencies instanceof Map)
      || materializationDependencies.get(dependencySet.id) !== dependencySet) {
    throw strictBoundaryError(`${adapter.kind} Index does not own the selected materialization inputs`);
  }
  return {
    materializationContext,
    adapter,
    sessionsById,
    materializationDependencies,
    materializationContextFingerprint: captureGraphFingerprint(materializationContext),
    indexedSessionFingerprint: captureGraphFingerprint(indexedSession),
    dependencySetFingerprint: captureGraphFingerprint(dependencySet),
  };
}

function strictOwnershipMatches(index, indexedSession, dependencySet, captured) {
  try {
    const owner = `${captured.adapter.kind} Index`;
    return captureOwnDataProperty(index, 'sourceKind', owner)
        === captured.materializationContext.sourceKind
      && captureOwnDataProperty(index, 'repoRoot', owner)
        === captured.materializationContext.repoRoot
      && Object.hasOwn(index, 'projectPathContext') === Object.hasOwn(captured.materializationContext, 'projectPathContext')
      && (!Object.hasOwn(captured.materializationContext, 'projectPathContext')
        || captureOwnDataProperty(index, 'projectPathContext', owner) === captured.materializationContext.projectPathContext)
      && Object.hasOwn(index, 'projectPathScopeRoot') === Object.hasOwn(captured.materializationContext, 'projectPathScopeRoot')
      && (!Object.hasOwn(captured.materializationContext, 'projectPathScopeRoot')
        || captureOwnDataProperty(index, 'projectPathScopeRoot', owner) === captured.materializationContext.projectPathScopeRoot)
      && captured.adapter.materializationContextFields.every((field) => (
        captureOwnDataProperty(index, field, owner) === captured.materializationContext[field]
      ))
      && captureOwnDataProperty(index, 'sessionsById', owner) === captured.sessionsById
      && captured.sessionsById.get(indexedSession.id) === indexedSession
      && captureOwnDataProperty(
        index,
        'materializationDependencies',
        owner,
      ) === captured.materializationDependencies
      && captured.materializationDependencies.get(dependencySet.id) === dependencySet
      && graphFingerprintMatches(
        captured.materializationContext,
        captured.materializationContextFingerprint,
      )
      && graphFingerprintMatches(indexedSession, captured.indexedSessionFingerprint)
      && graphFingerprintMatches(dependencySet, captured.dependencySetFingerprint);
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
    validateMaterializationDescriptor: claude.validateClaudeMaterializationDescriptor,
    validateLegacyRawOwnerIndex: claude.validateClaudeLegacyRawOwnerIndex,
    validateMaterializedPrivateState: claude.validateClaudeMaterializedPrivateState,
    materializationContextFields: ['sourceRoot'],
    materializedPrivateFields: claude.materializedPrivateFields,
    async buildEventDetail(index, session, eventId, layer, options) {
      return buildClaudeEventDetail(session, eventId, layer, options);
    },
    async readRawRecord(index, session, raw, options) {
      return claude.readClaudeRawRecord(index, session, raw, options);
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
  invokeReadOnlyMaterializationValidator({
    callback: () => {
      const extra = adapter.legacyRawSessionFacts(session);
      if (!extra || typeof extra !== 'object' || Array.isArray(extra)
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
    },
    args: undefined,
    guardedValues: [session],
    label: 'Adapter legacy Raw Session facts',
  });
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

async function invokeReadOnlyLegacyRawValidatorForCommit({
  callback, args, guardedValues, signal, onChunk,
}) {
  const label = 'Adapter legacy Raw owner commit validation';
  const fingerprints = [];
  try {
    for (const [index, value] of guardedValues.entries()) {
      fingerprints.push(await captureGraphFingerprintAsync(value, {
        signal, onChunk,
        phase: 'legacy_raw_fingerprint_capture',
        profileRole: `legacy_raw_capture/${index}`,
      }));
    }
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw materializationContractViolation(`${label} inputs could not be fingerprinted`, error, true);
  }
  let callbackRejected = false;
  let callbackError;
  let callbackResult;
  try {
    callbackResult = await callback(args);
  } catch (error) {
    callbackRejected = true;
    callbackError = error;
  }
  if (!callbackRejected && callbackResult !== undefined) {
    callbackRejected = true;
    callbackError = new Error(`${label} must resolve to undefined`);
  }
  try {
    for (let index = 0; index < guardedValues.length; index += 1) {
      if (!await graphFingerprintMatchesAsync(guardedValues[index], fingerprints[index], {
        signal, onChunk,
        phase: 'legacy_raw_fingerprint_recheck',
        profileRole: `legacy_raw_recheck/${index}`,
      })) {
        throw materializationContractViolation(`${label} must not mutate inputs`, callbackError, callbackRejected);
      }
    }
  } catch (error) {
    if (error?.name === 'AbortError' || error?.code === 'MATERIALIZATION_CONTRACT_VIOLATION') throw error;
    throw materializationContractViolation(`${label} left inputs unverifiable`, error, true);
  }
  if (callbackRejected) {
    if (callbackError?.name === 'AbortError') throw callbackError;
    throw materializationContractViolation(`${label} rejected: ${callbackErrorText(callbackError)}`, callbackError, true);
  }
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
  if ((!allowResidentComplete || index.legacyRawOwners !== undefined)
      && !(deferCodexV2Legacy && index.legacyRawOwners?.schemaVersion === 2)) {
    validateCanonicalLegacyRawOwnerIndex(index.legacyRawOwners, indexKind,
      { policy: legacyRawOwnerPolicyForTests });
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
      invokeReadOnlyMaterializationValidator({
        callback: adapter.validateMaterializationDescriptor,
        args: {
          materializationContext,
          indexedSession: session,
          descriptor,
          dependencySet,
        },
        guardedValues: [materializationContext, session, dependencySet],
        label: 'Adapter materialization descriptor validation',
      });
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
    if (!(deferCodexV2Legacy && index.legacyRawOwners?.schemaVersion === 2)) {
      const sessionIds = new Set(index.sessionsById.keys());
      const sessionFacts = createLegacySessionFacts(index,
        legacyRawOwnerPolicyForTests || LEGACY_RAW_PROFILE, adapter);
      invokeReadOnlyMaterializationValidator({
        callback: adapter.validateLegacyRawOwnerIndex,
        args: {
          materializationContext,
          sessionIds,
          sessionFacts,
          policy: legacyRawOwnerPolicyForTests,
          legacyRawOwners: index.legacyRawOwners,
        },
        guardedValues: [materializationContext, sessionIds, sessionFacts, index.legacyRawOwners],
        label: 'Adapter legacy Raw owner validation',
      });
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
    await invokeReadOnlyLegacyRawValidatorForCommit({
      callback: adapter.validateLegacyRawOwnerIndexForCommit || adapter.validateLegacyRawOwnerIndex,
      args: {
        materializationContext, sessionIds, sessionFacts,
        legacyRawOwners: index.legacyRawOwners, signal, onChunk,
        policy: options.legacyRawOwnerPolicyForTests,
      },
      guardedValues: [materializationContext, sessionIds, sessionFacts, index.legacyRawOwners],
      signal, onChunk,
    });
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

async function materializeSessionForIndex(index, indexedSession, options = {}) {
  const indexKind = validateCanonicalIndexFields(index);
  const adapter = requireSourceAdapter(indexKind);
  return materializeSessionWithAdapter(index, indexedSession, adapter, options);
}

async function materializeSessionWithAdapter(index, indexedSession, adapter, options = {}) {
  return withIndexResources(index, () => materializeSessionWithAdapterOwned(index, indexedSession, adapter, options));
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
    let dependencySet;
    let materializationContext;
    let capturedOwnership;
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
      invokeReadOnlyMaterializationValidator({
        callback: adapter.validateMaterializationDescriptor,
        args: {
          materializationContext,
          indexedSession,
          descriptor: indexedSession.materializationDescriptor,
          dependencySet,
        },
        guardedValues: [materializationContext, indexedSession, dependencySet],
        label: 'Adapter materialization descriptor validation',
      });
      let storedProjectionDigest;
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
      capturedOwnership = captureStrictOwnership(
        index,
        indexedSession,
        dependencySet,
        materializationContext,
        adapter,
      );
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
    let materializedFingerprint;
    notifyProjectionPhase(options, 'materialized_private_validation', 'start');
    try {
      materializedFingerprint = await invokeReadOnlyMaterializationValidatorAsync({
        callback: adapter.validateMaterializedPrivateState,
        args: {
          materializationContext,
          indexedSession,
          session: materializedSession,
        },
        guardedValues: [materializationContext, indexedSession, materializedSession],
        label: 'Adapter materialized private-state validation',
        signal: options.signal,
        onChunk: options.onProjectionChunk,
        onPhase: options.onMaterializationPhase || options.onProjectionPhase,
        onFingerprintProfile: options.onFingerprintProfile,
        reusableGuardedValueIndex: 2,
      });
    } finally {
      notifyProjectionPhase(options, 'materialized_private_validation', 'end');
    }
    notifyProjectionPhase(options, 'materialized_fingerprint_reuse', 'start');
    try {
      throwIfAborted(options.signal);
      if (!materializedFingerprint) {
        throw materializationContractViolation(
          'Materialized Session could not be fingerprinted before query projection',
        );
      }
    } finally {
      notifyProjectionPhase(options, 'materialized_fingerprint_reuse', 'end');
    }
    let materializedProjectionDigest;
    let projectionRejected = false;
    let projectionError;
    notifyProjectionPhase(options, 'materialized_projection', 'start');
    try {
      materializedProjectionDigest = await projectQueryProjectionDigestAsync(
        materializedSession,
        adapter.query.projectQueryPresentation,
        { signal: options.signal, onChunk: options.onProjectionChunk },
      );
    } catch (error) {
      projectionRejected = true;
      projectionError = error;
    } finally {
      notifyProjectionPhase(options, 'materialized_projection', 'end');
    }
    let projectionInputsUnchanged = false;
    notifyProjectionPhase(options, 'materialized_fingerprint_recheck', 'start');
    try {
      projectionInputsUnchanged = await graphFingerprintMatchesAsync(
        materializedSession,
        materializedFingerprint,
        {
          signal: options.signal,
          onChunk: options.onProjectionChunk,
          phase: 'materialized_fingerprint_recheck',
          onFingerprintProfile: options.onFingerprintProfile,
          profileRole: 'projection_recheck/materialized_session',
        },
      );
    } catch (fingerprintError) {
      if (fingerprintError?.name === 'AbortError') throw fingerprintError;
      throw materializationContractViolation(
        'Query projection left the Materialized Session unverifiable',
        projectionRejected ? projectionError : fingerprintError,
        true,
      );
    } finally {
      notifyProjectionPhase(options, 'materialized_fingerprint_recheck', 'end');
    }
    if (!projectionInputsUnchanged) {
      throw materializationContractViolation(
        'Query projection must not mutate the Materialized Session',
        projectionRejected ? projectionError : undefined,
        projectionRejected,
      );
    }
    if (projectionRejected) {
      if (projectionError?.name === 'AbortError') throw projectionError;
      throw materializationContractViolation(
        'Materialized Session query projection could not be reconstructed',
        projectionError,
        true,
      );
    }
    notifyProjectionPhase(options, 'materialized_final_admission_check', 'start');
    try {
      throwIfAborted(options.signal);
      if (materializedProjectionDigest !== indexedSession.queryProjectionDigest) {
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
  return withIndexResources(index, () => buildEventDetailForSessionOwned(index, session, eventId, layer, options));
}

async function buildEventDetailForSessionOwned(index, session, eventId, layer, options = {}) {
  const indexKind = requireExplicitSourceKind(index?.sourceKind, 'index');
  const sessionSourceKind = validateCanonicalSessionShape(session, indexKind);
  const requestedLayer = layer === undefined ? 'main' : layer;
  let selectedLogicalEvent = null;
  let rawById;
  if (requestedLayer === 'raw') {
    const raw = session.rawEvents.find((candidate) => candidate.rawId === eventId);
    if (!raw) return null;
    validateCanonicalRawEventShape(raw, sessionSourceKind);
  } else {
    const event = session.logicalEvents.find((candidate) => (
      candidate.id === eventId && candidate.layer === requestedLayer
    ));
    if (!event) return null;
    selectedLogicalEvent = event;
    validateCanonicalLogicalEventShape(event, sessionSourceKind);
    rawById = validateLogicalEventRawReferences(session, event, sessionSourceKind);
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
  const detail = await adapter.buildEventDetail(index, session, eventId, layer, options);
  if (requestedLayer === 'raw') return detailNavigation(session, detail, options.locale);

  const attempts = indexKind === SOURCE_KIND.CODEX && detail ? deferToolAttemptSections(detail) : null;
  const conformed = conformStructuredLogicalDetail(attempts?.body || detail, selectedLogicalEvent, {
    layer: requestedLayer,
  });
  const navigable = collaborationNavigation(
    index, session, conformed, options.indexRevision,
  );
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
  const linked = detailNavigation(session, inspected, options.locale);
  const result = attempts ? attempts.restore(linked) : linked;
  validateStructuredLogicalDetailDto(result);
  return result;
}

function conformStructuredLogicalDetail(detail, selectedLogicalEvent, options = {}) {
  validateLogicalDetailEnvelope(detail, selectedLogicalEvent, {
    layer: options.layer ?? selectedLogicalEvent?.layer,
  });
  validateStructuredLogicalDetailDto(detail);
  const sanitized = sanitizeStructuredLogicalDetailDto(detail, options);
  validateStructuredLogicalDetailDto(sanitized);
  validateLogicalDetailEnvelope(sanitized, selectedLogicalEvent, {
    layer: options.layer ?? selectedLogicalEvent?.layer,
  });
  return sanitized;
}

function validateLogicalEventRawReferences(session, event, expectedSourceKind) {
  const rawById = new Map(session.rawEvents.map((raw) => [raw.rawId, raw]));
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
  return withIndexResources(index, () => readImagePreviewForSessionOwned(index, session, eventId, previewId, options));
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
  return withIndexResources(index, () => readIndexedRawRecordOwned(index, session, rawId, options));
}

async function readIndexedRawRecordOwned(index, session, rawId, options = {}) {
  const raw = session?.rawEvents?.find((candidate) => candidate.rawId === rawId);
  if (!raw) return null;
  const indexKind = requireExplicitSourceKind(index?.sourceKind, 'index');
  const adapter = adapterForSession(session);
  if (adapter.kind !== indexKind) {
    const error = new Error(`Source ownership mismatch: index ${indexKind}, session ${session?.id || '<unknown>'} ${adapter.kind}`);
    error.code = 'SOURCE_OWNERSHIP_MISMATCH';
    throw error;
  }
  validateCanonicalRawEventShape(raw, indexKind);
  return adapter.readRawRecord(index, session, raw, options);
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
  return withIndexResources(index, () => readLegacyRawLineForSessionOwned(index, materializedSession, owner, adapter, options));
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
    await codex.verifyCodexTurnLineageSnapshot(index, session, references, options);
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
