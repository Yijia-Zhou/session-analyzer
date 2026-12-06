'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { compileFunction } = require('node:vm');
const {
  getSourceAdapter, materializeSessionWithAdapter,
} = require('../../src/source-adapters');

// Reuse the sync graph comparison used by the remaining ownership checks
// without exposing testing APIs on the runtime adapter module.
const source = readFileSync(require.resolve('../../src/source-adapters'), 'utf8');
const start = source.indexOf('function graphFingerprint(');
const end = source.indexOf('async function graphFingerprintAsync(', start);
assert.ok(start >= 0 && end > start);
const { captureGraphFingerprint, graphFingerprintMatches } = compileFunction(
  source.slice(start, end) + '\nreturn { captureGraphFingerprint, graphFingerprintMatches };',
  ['createHash'],
)(createHash);

function checkUnchanged(value, label) {
  const captured = captureGraphFingerprint(value);
  return () => assert.equal(graphFingerprintMatches(value, captured), true, `${label} mutated its inputs`);
}

async function materializeCheckingReadOnlyCallbacks(index, indexedSession) {
  const adapter = getSourceAdapter(index.sourceKind);
  let checkProjection;
  try {
    return await materializeSessionWithAdapter(index, indexedSession, {
      ...adapter,
      validateMaterializedPrivateState(args) {
        const checkPrivateValidator = checkUnchanged(args, 'Private-state validation');
        try {
          return adapter.validateMaterializedPrivateState(args);
        } finally {
          checkPrivateValidator();
          checkProjection = checkUnchanged(args.session, 'Query projection');
        }
      },
    });
  } finally {
    checkProjection?.();
  }
}

module.exports = { checkUnchanged, materializeCheckingReadOnlyCallbacks };
