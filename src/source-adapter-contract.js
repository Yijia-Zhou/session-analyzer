'use strict';

const SOURCE_ADAPTER_DESCRIPTOR_KEYS = Object.freeze([
  'kind',
  'label',
  'homeOption',
  'homeLabel',
  'countUnits',
  'sessionLifecycle',
  'legacyRawLookup',
  'defaultHome',
  'sourceRootForHome',
  'query',
  'discoverConfiguredProjects',
  'discoverProjects',
  'buildIndex',
  'historyWarningsForIndex',
  'verifySessionRead',
  'materializeSession',
  'buildEventDetail',
  'readRawRecord',
  'mapRawRecords',
  'readImagePreview',
  'resolveLegacyRaw',
  'readLegacyRaw',
  'validateMaterializationDescriptor',
  'validateLegacyRawOwnerIndex',
  'validateLegacyRawOwnerIndexForCommit',
  'legacyRawSessionFacts',
  'validateMaterializedPrivateState',
  'materializationContextFields',
  'materializedPrivateFields',
]);

const SESSION_LIFECYCLE = Object.freeze({
  RESIDENT_COMPLETE: 'resident-complete-v1',
  INDEXED_MATERIALIZED: 'indexed-materialized-v1',
});

// What an adapter's counters count: the inputs it selects and indexes, and the
// entries that one input can add to the index.
const COUNT_UNITS = Object.freeze({ input: Object.freeze(['file', 'session']), session: Object.freeze(['session', 'branch']) });
const DEFAULT_COUNT_UNITS = Object.freeze({ input: 'file', session: 'session' });

const SESSION_LIFECYCLES = new Set(Object.values(SESSION_LIFECYCLE));
const ASYNC_FUNCTION_PROTOTYPE = Object.getPrototypeOf(async function asyncValidatorPrototype() {});
const GENERATOR_FUNCTION_PROTOTYPE = Object.getPrototypeOf(function* validatorGeneratorPrototype() {});
const ASYNC_GENERATOR_FUNCTION_PROTOTYPE = Object.getPrototypeOf(async function* asyncValidatorGeneratorPrototype() {});

const REQUIRED_QUERY_OPERATIONS = Object.freeze([
  'fileSuggestions',
  'filterSessions',
  'filtersFromSearchParams',
  'getEvent',
  'getFileActivity',
  'getTimeline',
  'getTimelineAsync',
  'indexPresentation',
  'matchTerms',
  'projectFileSuggestions',
  'projectQueryPresentation',
  'projectSessionMetadata',
  'sessionFileSuggestions',
]);

const REQUIRED_ADAPTER_OPERATIONS = Object.freeze([
  'defaultHome',
  'discoverConfiguredProjects',
  'discoverProjects',
  'buildIndex',
  'materializeSession',
  'buildEventDetail',
  'readRawRecord',
]);

const OPTIONAL_ADAPTER_OPERATIONS = Object.freeze([
  'sourceRootForHome',
  'historyWarningsForIndex',
  'verifySessionRead',
  'mapRawRecords',
  'readImagePreview',
  'resolveLegacyRaw',
  'readLegacyRaw',
]);

const ALLOWED_DESCRIPTOR_KEYS = new Set(SOURCE_ADAPTER_DESCRIPTOR_KEYS);

function adapterContractError(message) {
  const error = new Error(message);
  error.code = 'SOURCE_ADAPTER_CONTRACT_VIOLATION';
  return error;
}

function assertPlainDataObject(value, owner) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw adapterContractError(`${owner} must be a plain object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw adapterContractError(`${owner} must be a plain object`);
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'symbol') {
      throw adapterContractError(`${owner} must not contain symbol properties`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!Object.hasOwn(descriptor, 'value')) {
      throw adapterContractError(`${owner}.${key} must be a data property`);
    }
    if (!descriptor.enumerable) {
      throw adapterContractError(`${owner}.${key} must be enumerable`);
    }
  }
}

function requireNonEmptyString(value, owner) {
  if (typeof value !== 'string' || !value.trim()) {
    throw adapterContractError(`${owner} must be a non-empty string`);
  }
  if (value !== value.trim()) {
    throw adapterContractError(`${owner} must not contain surrounding whitespace`);
  }
  return value;
}

function validateSourceKind(value) {
  const kind = requireNonEmptyString(value, 'adapter.kind');
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(kind)) {
    throw adapterContractError('adapter.kind must use canonical lowercase kebab-case');
  }
  return kind;
}

function validateSessionLifecycle(value, kind) {
  if (!SESSION_LIFECYCLES.has(value)) {
    throw adapterContractError(
      `adapter ${kind}.sessionLifecycle must be ${[...SESSION_LIFECYCLES].join(' or ')}`,
    );
  }
  return value;
}

function validateMaterializedPrivateFields(value, kind) {
  if (!Array.isArray(value)) {
    throw adapterContractError(`adapter ${kind}.materializedPrivateFields must be an array`);
  }
  const seen = new Set();
  for (const field of value) {
    requireNonEmptyString(field, `adapter ${kind}.materializedPrivateFields entry`);
    if (!field.startsWith('_')) {
      throw adapterContractError(`adapter ${kind}.materializedPrivateFields entries must start with _`);
    }
    if (seen.has(field)) {
      throw adapterContractError(`adapter ${kind}.materializedPrivateFields must not contain duplicates`);
    }
    seen.add(field);
  }
  return Object.freeze([...value]);
}

function validateMaterializationContextFields(value, kind) {
  if (!Array.isArray(value)) {
    throw adapterContractError(`adapter ${kind}.materializationContextFields must be an array`);
  }
  if (value.length > 16) {
    throw adapterContractError(`adapter ${kind}.materializationContextFields must contain at most 16 entries`);
  }
  const reserved = new Set(['sourceKind', 'repoRoot', 'projectPathContext', 'projectPathScopeRoot']);
  const seen = new Set();
  for (const field of value) {
    requireNonEmptyString(field, `adapter ${kind}.materializationContextFields entry`);
    if (!/^[a-z][A-Za-z0-9]*$/.test(field)) {
      throw adapterContractError(`adapter ${kind}.materializationContextFields entries must be lower camel-case identifiers`);
    }
    if (reserved.has(field)) {
      throw adapterContractError(`adapter ${kind}.materializationContextFields must not redeclare ${field}`);
    }
    if (seen.has(field)) {
      throw adapterContractError(`adapter ${kind}.materializationContextFields must not contain duplicates`);
    }
    seen.add(field);
  }
  return Object.freeze([...value]);
}

function validateSynchronousValidator(callback, owner) {
  if (typeof callback !== 'function') {
    throw adapterContractError(`${owner} must be a function`);
  }
  const prototype = Object.getPrototypeOf(callback);
  if (prototype === ASYNC_FUNCTION_PROTOTYPE
    || prototype === GENERATOR_FUNCTION_PROTOTYPE
    || prototype === ASYNC_GENERATOR_FUNCTION_PROTOTYPE) {
    throw adapterContractError(`${owner} must be a synchronous non-generator function`);
  }
}

function validateQuery(query, kind) {
  assertPlainDataObject(query, `adapter ${kind}.query`);
  for (const operation of REQUIRED_QUERY_OPERATIONS) {
    if (typeof query[operation] !== 'function') {
      throw adapterContractError(`adapter ${kind}.query.${operation} must be a function`);
    }
  }
}

function unsupportedImagePreview() {
  return Promise.resolve({
    statusCode: 404,
    error: 'Image previews are not available for this transcript source',
  });
}

function unsupportedLegacyRawResolver() {
  return null;
}

function unsupportedLegacyRawRead() {
  return Promise.resolve(null);
}

function validateCountUnits(value, kind) {
  if (value === undefined) return DEFAULT_COUNT_UNITS;
  assertPlainDataObject(value, `adapter ${kind}.countUnits`);
  const units = { ...DEFAULT_COUNT_UNITS, ...value };
  for (const key of Object.keys(units)) {
    if (!COUNT_UNITS[key]?.includes(units[key])) {
      throw adapterContractError(`adapter ${kind}.countUnits.${key} is not supported`);
    }
  }
  return Object.freeze(units);
}

function defineSourceAdapter(descriptor) {
  assertPlainDataObject(descriptor, 'source adapter descriptor');
  for (const key of Object.keys(descriptor)) {
    if (!ALLOWED_DESCRIPTOR_KEYS.has(key)) {
      throw adapterContractError(`Unknown source adapter descriptor field: ${key}`);
    }
  }

  const kind = validateSourceKind(descriptor.kind);
  const label = requireNonEmptyString(descriptor.label, `adapter ${kind}.label`);
  const homeOption = requireNonEmptyString(descriptor.homeOption, `adapter ${kind}.homeOption`);
  const homeLabel = requireNonEmptyString(descriptor.homeLabel, `adapter ${kind}.homeLabel`);
  const countUnits = validateCountUnits(descriptor.countUnits, kind);
  const sessionLifecycle = validateSessionLifecycle(descriptor.sessionLifecycle, kind);
  const legacyRawLookup = descriptor.legacyRawLookup === undefined ? 'unsupported' : descriptor.legacyRawLookup;
  if (!['indexed', 'unsupported'].includes(legacyRawLookup)) {
    throw adapterContractError(`adapter ${kind}.legacyRawLookup must be indexed or unsupported`);
  }
  if (!/^[a-z][A-Za-z0-9]*$/.test(homeOption)) {
    throw adapterContractError(`adapter ${kind}.homeOption must be a lower camel-case identifier`);
  }
  validateQuery(descriptor.query, kind);
  for (const operation of REQUIRED_ADAPTER_OPERATIONS) {
    if (typeof descriptor[operation] !== 'function') {
      throw adapterContractError(`adapter ${kind}.${operation} must be a function`);
    }
  }
  for (const operation of OPTIONAL_ADAPTER_OPERATIONS) {
    if (descriptor[operation] !== undefined && typeof descriptor[operation] !== 'function') {
      throw adapterContractError(`adapter ${kind}.${operation} must be a function when provided`);
    }
  }
  const hasLegacyResolver = descriptor.resolveLegacyRaw !== undefined;
  const hasLegacyReader = descriptor.readLegacyRaw !== undefined;
  if (hasLegacyResolver !== hasLegacyReader) {
    throw adapterContractError(`adapter ${kind} must provide resolveLegacyRaw and readLegacyRaw together`);
  }
  if (legacyRawLookup === 'indexed' && !hasLegacyResolver) {
    throw adapterContractError(`adapter ${kind}.legacyRawLookup requires legacy resolver and reader`);
  }

  let materializedPrivateFields = Object.freeze([]);
  let materializationContextFields = Object.freeze([]);
  if (sessionLifecycle === SESSION_LIFECYCLE.INDEXED_MATERIALIZED) {
    for (const operation of [
      'validateMaterializationDescriptor',
      'validateMaterializedPrivateState',
    ]) {
      validateSynchronousValidator(
        descriptor[operation],
        `adapter ${kind}.${operation}`,
      );
    }
    materializedPrivateFields = validateMaterializedPrivateFields(
      descriptor.materializedPrivateFields,
      kind,
    );
    materializationContextFields = validateMaterializationContextFields(
      descriptor.materializationContextFields,
      kind,
    );
    if (legacyRawLookup === 'indexed') {
      validateSynchronousValidator(descriptor.validateLegacyRawOwnerIndex, `adapter ${kind}.validateLegacyRawOwnerIndex`);
      if (descriptor.validateLegacyRawOwnerIndexForCommit !== undefined
          && typeof descriptor.validateLegacyRawOwnerIndexForCommit !== 'function') {
        throw adapterContractError(`adapter ${kind}.validateLegacyRawOwnerIndexForCommit must be a function`);
      }
      if (descriptor.legacyRawSessionFacts !== undefined) {
        validateSynchronousValidator(descriptor.legacyRawSessionFacts, `adapter ${kind}.legacyRawSessionFacts`);
      }
    } else if (descriptor.validateLegacyRawOwnerIndex !== undefined
        || descriptor.validateLegacyRawOwnerIndexForCommit !== undefined
        || descriptor.legacyRawSessionFacts !== undefined) {
      throw adapterContractError(`adapter ${kind} legacy Raw validation hooks require indexed lookup`);
    }
  } else {
    for (const operation of [
      'validateMaterializationDescriptor',
      'validateLegacyRawOwnerIndex',
      'validateMaterializedPrivateState',
    ]) {
      if (descriptor[operation] !== undefined) {
        throw adapterContractError(`adapter ${kind}.${operation} is only valid in indexed-materialized-v1`);
      }
    }
    if (descriptor.materializedPrivateFields !== undefined) {
      throw adapterContractError(`adapter ${kind}.materializedPrivateFields is only valid in indexed-materialized-v1`);
    }
    if (descriptor.materializationContextFields !== undefined) {
      throw adapterContractError(`adapter ${kind}.materializationContextFields is only valid in indexed-materialized-v1`);
    }
    if (descriptor.validateLegacyRawOwnerIndexForCommit !== undefined) {
      throw adapterContractError(`adapter ${kind}.validateLegacyRawOwnerIndexForCommit is only valid in indexed-materialized-v1`);
    }
    if (descriptor.legacyRawSessionFacts !== undefined) {
      throw adapterContractError(`adapter ${kind}.legacyRawSessionFacts is only valid in indexed-materialized-v1`);
    }
  }

  return Object.freeze({
    kind,
    label,
    homeOption,
    homeLabel,
    countUnits,
    sessionLifecycle,
    legacyRawLookup,
    defaultHome: descriptor.defaultHome,
    sourceRootForHome: descriptor.sourceRootForHome,
    query: descriptor.query,
    discoverConfiguredProjects: descriptor.discoverConfiguredProjects,
    discoverProjects: descriptor.discoverProjects,
    buildIndex: descriptor.buildIndex,
    historyWarningsForIndex: descriptor.historyWarningsForIndex,
    verifySessionRead: descriptor.verifySessionRead,
    materializeSession: descriptor.materializeSession,
    buildEventDetail: descriptor.buildEventDetail,
    readRawRecord: descriptor.readRawRecord,
    mapRawRecords: descriptor.mapRawRecords,
    readImagePreview: descriptor.readImagePreview || unsupportedImagePreview,
    resolveLegacyRaw: descriptor.resolveLegacyRaw || unsupportedLegacyRawResolver,
    readLegacyRaw: descriptor.readLegacyRaw || unsupportedLegacyRawRead,
    validateMaterializationDescriptor: descriptor.validateMaterializationDescriptor,
    legacyRawSessionFacts: descriptor.legacyRawSessionFacts,
    validateLegacyRawOwnerIndex: descriptor.validateLegacyRawOwnerIndex,
    validateLegacyRawOwnerIndexForCommit: descriptor.validateLegacyRawOwnerIndexForCommit,
    validateMaterializedPrivateState: descriptor.validateMaterializedPrivateState,
    materializationContextFields,
    materializedPrivateFields,
  });
}

function createSourceAdapterRegistry(descriptors) {
  if (!Array.isArray(descriptors) || !descriptors.length) {
    throw adapterContractError('Source adapter registry requires at least one descriptor');
  }
  const registry = new Map();
  for (const candidate of descriptors) {
    const descriptor = defineSourceAdapter(candidate);
    if (registry.has(descriptor.kind)) {
      throw adapterContractError(`Duplicate source adapter kind: ${descriptor.kind}`);
    }
    registry.set(descriptor.kind, descriptor);
  }
  return registry;
}

module.exports = {
  OPTIONAL_ADAPTER_OPERATIONS,
  REQUIRED_ADAPTER_OPERATIONS,
  REQUIRED_QUERY_OPERATIONS,
  SESSION_LIFECYCLE,
  SOURCE_ADAPTER_DESCRIPTOR_KEYS,
  createSourceAdapterRegistry,
  defineSourceAdapter,
  unsupportedImagePreview,
  unsupportedLegacyRawRead,
  unsupportedLegacyRawResolver,
};
