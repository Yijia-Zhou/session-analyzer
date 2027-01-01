'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createSourceAdapterRegistry,
  defineSourceAdapter,
  SESSION_LIFECYCLE,
  unsupportedImagePreview,
  unsupportedLegacyRawRead,
  unsupportedLegacyRawResolver,
} = require('../src/source-adapter-contract');
const { getSourceAdapter } = require('../src/source-adapters');

function queryContract() {
  return {
    fileSuggestions() {},
    filterSessions() {},
    filtersFromSearchParams() {},
    getEvent() {},
    getFileActivity() {},
    getTimeline() {},
    async getTimelineAsync() {},
    indexPresentation() {},
    matchTerms() {},
    projectFileSuggestions() {},
    projectQueryPresentation() {},
    projectSessionMetadata() {},
    sessionFileSuggestions() {},
  };
}

function descriptor(overrides = {}) {
  return {
    kind: 'fixture-source',
    label: 'Fixture Source',
    homeOption: 'fixtureHome',
    homeLabel: 'Fixture home',
    sessionLifecycle: SESSION_LIFECYCLE.RESIDENT_COMPLETE,
    defaultHome() { return 'fixture'; },
    query: queryContract(),
    discoverConfiguredProjects() {},
    discoverProjects() {},
    buildIndex() {},
    async materializeSession({ indexedSession }) { return indexedSession; },
    buildEventDetail() {},
    readRawRecord() {},
    ...overrides,
  };
}

test('registration requires file activity without changing the original adapter', () => {
  const pi = getSourceAdapter('pi');
  for (const badValue of [undefined, null, 7]) {
    const query = { ...pi.query, getFileActivity: badValue };
    if (badValue === undefined) delete query.getFileActivity;
    assert.throws(() => createSourceAdapterRegistry([{ ...pi, query }]),
      (error) => error.code === 'SOURCE_ADAPTER_CONTRACT_VIOLATION'
        && /query\.getFileActivity must be a function/.test(error.message));
  }
  const original = createSourceAdapterRegistry([pi]).get('pi');
  assert.equal(typeof original.query.getFileActivity, 'function');
  assert.equal(original.query.getFileActivity, pi.query.getFileActivity);
});

test('source adapter descriptor fills only the bounded shared unsupported operations', async () => {
  const adapter = defineSourceAdapter(descriptor());

  assert.equal(Object.isFrozen(adapter), true);
  assert.equal(adapter.mapRawRecords, undefined);
  assert.equal(adapter.readImagePreview, unsupportedImagePreview);
  assert.equal(adapter.resolveLegacyRaw, unsupportedLegacyRawResolver);
  assert.equal(adapter.readLegacyRaw, unsupportedLegacyRawRead);
  assert.deepEqual(await adapter.readImagePreview(), {
    statusCode: 404,
    error: 'Image previews are not available for this transcript source',
  });
  assert.equal(adapter.resolveLegacyRaw(), null);
  assert.equal(await adapter.readLegacyRaw(), null);
});

test('source adapters may check current routing without changing the committed Session', () => {
  for (const key of ['historyWarningsForIndex', 'verifySessionRead']) {
    const operation = async () => {};
    assert.equal(defineSourceAdapter(descriptor({ [key]: operation }))[key], operation);
    assert.throws(() => defineSourceAdapter(descriptor({ [key]: true })), new RegExp(key));
  }
});

test('source adapter descriptor accepts explicit paired optional capabilities', () => {
  const resolveLegacyRaw = () => ({ rawId: 'raw-1' });
  const readLegacyRaw = async () => ({ rawId: 'raw-1' });
  const readImagePreview = async () => ({ statusCode: 200 });
  const mapRawRecords = async () => new Map();
  const adapter = defineSourceAdapter(descriptor({ resolveLegacyRaw, readLegacyRaw, readImagePreview, mapRawRecords }));

  assert.equal(adapter.mapRawRecords, mapRawRecords);
  assert.throws(() => defineSourceAdapter(descriptor({ mapRawRecords: true })), /mapRawRecords/);

  assert.equal(adapter.resolveLegacyRaw, resolveLegacyRaw);
  assert.equal(adapter.readLegacyRaw, readLegacyRaw);
  assert.equal(adapter.readImagePreview, readImagePreview);
});

test('source adapter descriptor discriminates resident and indexed materialization modes', () => {
  const resident = defineSourceAdapter(descriptor());
  assert.equal(resident.sessionLifecycle, SESSION_LIFECYCLE.RESIDENT_COMPLETE);
  assert.deepEqual(resident.materializationContextFields, []);
  assert.deepEqual(resident.materializedPrivateFields, []);

  const strict = defineSourceAdapter(descriptor({
    sessionLifecycle: SESSION_LIFECYCLE.INDEXED_MATERIALIZED,
    validateMaterializationDescriptor() {},
    validateMaterializedPrivateState() {},
    materializationContextFields: ['fixtureRoot'],
    materializedPrivateFields: ['_fixtureIndex'],
  }));
  assert.equal(strict.sessionLifecycle, SESSION_LIFECYCLE.INDEXED_MATERIALIZED);
  assert.deepEqual(strict.materializationContextFields, ['fixtureRoot']);
  assert.equal(Object.isFrozen(strict.materializationContextFields), true);
  assert.deepEqual(strict.materializedPrivateFields, ['_fixtureIndex']);
  assert.equal(Object.isFrozen(strict.materializedPrivateFields), true);
});

test('source adapter descriptor rejects unknown fields and missing operations', () => {
  assert.throws(
    () => defineSourceAdapter(descriptor({ capabilities: {} })),
    (error) => error.code === 'SOURCE_ADAPTER_CONTRACT_VIOLATION'
      && /Unknown source adapter descriptor field: capabilities/.test(error.message),
  );
  assert.throws(
    () => defineSourceAdapter(descriptor({ buildEventDetail: undefined })),
    (error) => error.code === 'SOURCE_ADAPTER_CONTRACT_VIOLATION'
      && /buildEventDetail must be a function/.test(error.message),
  );
  assert.throws(
    () => defineSourceAdapter(descriptor({ materializeSession: undefined })),
    (error) => error.code === 'SOURCE_ADAPTER_CONTRACT_VIOLATION'
      && /materializeSession must be a function/.test(error.message),
  );
  assert.throws(
    () => defineSourceAdapter(descriptor({ sessionLifecycle: 'future-mode' })),
    (error) => error.code === 'SOURCE_ADAPTER_CONTRACT_VIOLATION'
      && /sessionLifecycle must be/.test(error.message),
  );
  assert.throws(
    () => defineSourceAdapter(descriptor({ query: { ...queryContract(), getTimeline: null } })),
    (error) => error.code === 'SOURCE_ADAPTER_CONTRACT_VIOLATION'
      && /query.getTimeline must be a function/.test(error.message),
  );
  const synchronousOnlyQuery = queryContract();
  delete synchronousOnlyQuery.getTimelineAsync;
  assert.throws(
    () => defineSourceAdapter(descriptor({ query: synchronousOnlyQuery })),
    (error) => error.code === 'SOURCE_ADAPTER_CONTRACT_VIOLATION'
      && /query.getTimelineAsync must be a function/.test(error.message),
    'HTTP adapters must provide the asynchronous scanner instead of falling back to blocking search',
  );
  const hidden = descriptor();
  Object.defineProperty(hidden, 'hiddenCapability', { value: () => {} });
  assert.throws(
    () => defineSourceAdapter(hidden),
    (error) => error.code === 'SOURCE_ADAPTER_CONTRACT_VIOLATION'
      && /must be enumerable/.test(error.message),
  );
  const symbolKeyed = descriptor();
  symbolKeyed[Symbol('capability')] = () => {};
  assert.throws(
    () => defineSourceAdapter(symbolKeyed),
    (error) => error.code === 'SOURCE_ADAPTER_CONTRACT_VIOLATION'
      && /must not contain symbol properties/.test(error.message),
  );
});

test('indexed materialization mode requires its closed validation hooks', () => {
  assert.throws(
    () => defineSourceAdapter(descriptor({
      sessionLifecycle: SESSION_LIFECYCLE.INDEXED_MATERIALIZED,
    })),
    (error) => error.code === 'SOURCE_ADAPTER_CONTRACT_VIOLATION'
      && /validateMaterializationDescriptor must be a function/.test(error.message),
  );
  assert.throws(
    () => defineSourceAdapter(descriptor({
      materializedPrivateFields: [],
    })),
    (error) => error.code === 'SOURCE_ADAPTER_CONTRACT_VIOLATION'
      && /only valid in indexed-materialized-v1/.test(error.message),
  );
  assert.throws(
    () => defineSourceAdapter(descriptor({
      materializationContextFields: [],
    })),
    (error) => error.code === 'SOURCE_ADAPTER_CONTRACT_VIOLATION'
      && /only valid in indexed-materialized-v1/.test(error.message),
  );
  for (const materializationContextFields of [
    ['repoRoot'],
    ['sourceKind'],
    ['not-kebab-case'],
    ['fixtureRoot', 'fixtureRoot'],
    Array.from({ length: 17 }, (_, index) => `field${index}`),
  ]) {
    assert.throws(
      () => defineSourceAdapter(descriptor({
        sessionLifecycle: SESSION_LIFECYCLE.INDEXED_MATERIALIZED,
        validateMaterializationDescriptor() {},
        validateMaterializedPrivateState() {},
        materializationContextFields,
        materializedPrivateFields: [],
      })),
      { code: 'SOURCE_ADAPTER_CONTRACT_VIOLATION' },
    );
  }
  for (const operation of [
    'validateMaterializationDescriptor',
    'validateLegacyRawOwnerIndex',
    'validateMaterializedPrivateState',
    'legacyRawSessionFacts',
  ]) {
    const strict = {
      sessionLifecycle: SESSION_LIFECYCLE.INDEXED_MATERIALIZED,
      legacyRawLookup: 'indexed',
      resolveLegacyRaw() {},
      readLegacyRaw() {},
      validateMaterializationDescriptor() {},
      validateLegacyRawOwnerIndex() {},
      validateMaterializedPrivateState() {},
      materializationContextFields: [],
      materializedPrivateFields: [],
    };
    strict[operation] = async function asyncValidator() {};
    assert.throws(
      () => defineSourceAdapter(descriptor(strict)),
      (error) => error.code === 'SOURCE_ADAPTER_CONTRACT_VIOLATION'
        && new RegExp(`${operation} must be a synchronous non-generator function`).test(error.message),
    );
  }
});

test('only strict adapters with indexed legacy lookup register owner or fact validators', () => {
  assert.throws(() => defineSourceAdapter(descriptor({ legacyRawSessionFacts() { return {}; } })),
    { code: 'SOURCE_ADAPTER_CONTRACT_VIOLATION' });
  const hook = () => ({});
  const strict = {
    sessionLifecycle: SESSION_LIFECYCLE.INDEXED_MATERIALIZED,
    validateMaterializationDescriptor() {}, validateMaterializedPrivateState() {},
    materializationContextFields: [], materializedPrivateFields: [],
  };
  const lookup = { legacyRawLookup: 'indexed', resolveLegacyRaw() {}, readLegacyRaw() {} };
  assert.throws(() => defineSourceAdapter(descriptor({ ...strict, ...lookup })),
    /validateLegacyRawOwnerIndex must be a function/);
  assert.throws(() => defineSourceAdapter(descriptor({ ...strict, legacyRawSessionFacts: hook })),
    /legacy Raw validation hooks require indexed lookup/);
  const adapter = defineSourceAdapter(descriptor({
    ...strict, ...lookup, validateLegacyRawOwnerIndex() {}, legacyRawSessionFacts: hook,
  }));
  assert.equal(adapter.legacyRawSessionFacts, hook);
});

test('source adapter descriptor requires canonical identity and paired legacy operations', () => {
  assert.throws(
    () => defineSourceAdapter(descriptor({ kind: ' Fixture_Source ' })),
    (error) => error.code === 'SOURCE_ADAPTER_CONTRACT_VIOLATION'
      && /surrounding whitespace/.test(error.message),
  );
  assert.throws(
    () => defineSourceAdapter(descriptor({ resolveLegacyRaw() { return null; } })),
    (error) => error.code === 'SOURCE_ADAPTER_CONTRACT_VIOLATION'
      && /provide resolveLegacyRaw and readLegacyRaw together/.test(error.message),
  );
});

test('static source adapter registry rejects duplicate canonical kinds', () => {
  assert.throws(
    () => createSourceAdapterRegistry([descriptor(), descriptor()]),
    (error) => error.code === 'SOURCE_ADAPTER_CONTRACT_VIOLATION'
      && /Duplicate source adapter kind: fixture-source/.test(error.message),
  );
});
