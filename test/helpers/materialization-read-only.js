'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { compileFunction } = require('node:vm');
const {
  getSourceAdapter, materializeSessionWithAdapter, validateIndexOwnershipForCommit,
} = require('../../src/source-adapters');

// Reuse the graph comparison used by resident compatibility dispatch
// without exposing testing APIs on the runtime adapter module.
const source = readFileSync(require.resolve('../../src/source-adapters'), 'utf8');
const start = source.indexOf('function graphFingerprint(');
const end = source.indexOf('function materializationContractViolation(', start);
assert.ok(start >= 0 && end > start);
const { captureGraphFingerprint, graphFingerprintMatches } = compileFunction(
  source.slice(start, end) + '\nreturn { captureGraphFingerprint, graphFingerprintMatches };',
  ['createHash'],
)(createHash);

function checkUnchanged(value, label) {
  const captured = captureGraphFingerprint(value);
  return () => assert.equal(graphFingerprintMatches(value, captured), true, `${label} mutated its inputs`);
}

function callCheckingReadOnly(callback, args, label) {
  const check = checkUnchanged(args, label);
  try {
    return callback(args);
  } finally {
    check();
  }
}

function validateIndexCheckingReadOnlyCallbacks(index, options = {}) {
  const adapter = getSourceAdapter(index.sourceKind);
  const checked = {
    ...adapter,
    validateMaterializationDescriptor(args) {
      const descriptor = { ...args.descriptor, sourceSnapshotId: 'wrong-snapshot-test' };
      const invalid = {
        ...args, descriptor, indexedSession: { ...args.indexedSession, materializationDescriptor: descriptor },
      };
      assert.throws(() => callCheckingReadOnly(
        adapter.validateMaterializationDescriptor, invalid, 'Rejected descriptor validation',
      ), (error) => !(error instanceof assert.AssertionError));
      return callCheckingReadOnly(adapter.validateMaterializationDescriptor, args, 'Descriptor validation');
    },
  };
  if (adapter.legacyRawSessionFacts) {
    checked.legacyRawSessionFacts = (session) => (
      callCheckingReadOnly(adapter.legacyRawSessionFacts, session, 'Legacy Raw Session facts')
    );
  }
  if (adapter.validateLegacyRawOwnerIndexForCommit) {
    checked.validateLegacyRawOwnerIndexForCommit = async (args) => {
      const { signal, onChunk, ...inputs } = args;
      const check = checkUnchanged(inputs, 'Legacy Raw owner commit validation');
      try {
        return await adapter.validateLegacyRawOwnerIndexForCommit(args);
      } finally {
        check();
      }
    };
  }
  if (adapter.validateLegacyRawOwnerIndex) {
    checked.validateLegacyRawOwnerIndex = (args) => (
      callCheckingReadOnly(adapter.validateLegacyRawOwnerIndex, args, 'Legacy Raw owner validation')
    );
  }
  return validateIndexOwnershipForCommit(index, { ...options, adapter: checked });
}

async function materializeCheckingReadOnlyCallbacks(index, indexedSession, options) {
  const adapter = getSourceAdapter(index.sourceKind);
  let checkProjection;
  try {
    return await materializeSessionWithAdapter(index, indexedSession, {
      ...adapter,
      validateMaterializationDescriptor(args) {
        return callCheckingReadOnly(adapter.validateMaterializationDescriptor, args, 'Cold descriptor validation');
      },
      async materializeSession(args) {
        const { materializationContext, indexedSession, dependencySet } = args;
        const check = checkUnchanged({ materializationContext, indexedSession, dependencySet }, 'Materializer');
        try {
          return await adapter.materializeSession(args);
        } finally {
          check();
        }
      },
      validateMaterializedPrivateState(args) {
        const checkPrivateValidator = checkUnchanged(args, 'Private-state validation');
        try {
          return adapter.validateMaterializedPrivateState(args);
        } finally {
          checkPrivateValidator();
          checkProjection = checkUnchanged(args.session, 'Query projection');
        }
      },
    }, options);
  } finally {
    checkProjection?.();
  }
}

module.exports = {
  callCheckingReadOnly, checkUnchanged, materializeCheckingReadOnlyCallbacks, validateIndexCheckingReadOnlyCallbacks,
};
