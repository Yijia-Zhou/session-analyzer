'use strict';

const path = require('node:path');

// Why a listed source path could not be read. `missing` stays separate from
// the access reasons: a path can disappear because it was renamed, so its
// absence when opened does not prove that its Sessions were removed.
const REASON_BY_CODE = new Map([
  ...['EBUSY', 'INDEXED_SOURCE_STALE'].map((code) => [code, 'busy']),
  ...['EACCES', 'EPERM', 'DEEPSEEK_PERMISSION_DENIED'].map((code) => [code, 'permission_denied']),
  ...['EIO', 'DEEPSEEK_SOURCE_UNREADABLE'].map((code) => [code, 'unreadable']),
  ...['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'SOURCE_ARTIFACT_UNREADABLE'].map((code) => [code, 'missing']),
]);

// Storage readers replace some access errors with a typed error and keep the
// original as `cause`. Unknown codes, including content rejections and
// programming errors, return an empty string so callers never isolate them.
function accessFailureReason(error) {
  if (error?.privateCopy || error?.cause?.privateCopy) return 'local_copy';
  for (const candidate of [error?.cause, error]) {
    const code = typeof candidate?.code === 'string' ? candidate.code : '';
    if (REASON_BY_CODE.has(code)) return REASON_BY_CODE.get(code);
    if (code.endsWith('_SOURCE_BUSY')) return 'busy';
  }
  return '';
}

// Report failed reads separately from source diagnostics. Diagnostics keep a
// bounded sample for display; a refresh must account for every affected path.
// `claimedId` returns the Session ID recorded in a path without opening it.
function createAccessFailureReporter(notify, { root, logicalPath = (value) => value, claimedId = () => '' }) {
  const failures = [];
  // `folder` holds more transcripts that can be read only through this one.
  const sourceRoot = path.resolve(root);
  const add = (target, reason, { directory = false, folder = '', isRoot = false, unreadPath, siblings = false }) => {
    const physicalPath = path.resolve(sourceRoot, target);
    const recordedPath = directory ? physicalPath : logicalPath(physicalPath);
    const failure = { path: recordedPath, physicalPath, directory, folder, reason, isRoot: isRoot || physicalPath === sourceRoot,
      claimedId: reason === 'dependency' ? '' : String(claimedId(recordedPath, directory) || '') };
    if (unreadPath) failure.unreadPath = unreadPath;
    if (siblings) failure.siblings = true;
    failures.push(failure);
    notify?.(failure);
  };
  return Object.assign((error, target, scope = {}) => {
    const reason = accessFailureReason(error);
    if (reason) add(target, reason, scope);
  }, {
    failures,
    // This path is readable, but something its Sessions require was not.
    unverified(target, scope = {}) { add(target, 'dependency', scope); },
  });
}

// A transcript can become unreadable after its inspection. Start again without
// it, so that no history or fork relationship relies on a file that was only
// partly checked. Report only the attempt that decides the outcome.
async function retryWithoutUnreadableFiles(options, buildOnce) {
  const unreadableFiles = new Map();
  for (;;) {
    const reports = [];
    const hold = (notify) => notify && ((value) => reports.push(() => notify(value)));
    let retry = false;
    try {
      return await buildOnce({ ...options, unreadableFiles,
        onDiagnostic: hold(options.onDiagnostic), onAccessFailure: hold(options.onAccessFailure) });
    } catch (error) {
      const file = error?.unreadableFile;
      retry = Boolean(file) && !unreadableFiles.has(file);
      if (!retry) throw error;
      unreadableFiles.set(file, error);
    } finally {
      if (!retry) for (const report of reports) report();
    }
  }
}

function transcriptNameId(file, directory) {
  return directory ? '' : path.basename(file, '.jsonl');
}

const INDEXED_READ_FAILURES = new Map([
  ...['EBUSY', 'CODEX_ROLLOUT_SOURCE_BUSY'].map((code) => [code, 'busy']),
  ...['EACCES', 'EPERM'].map((code) => [code, 'permission_denied']),
  ...['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP'].map((code) => [code, 'missing']),
]);

// Give a failed read of indexed evidence its public error. Evidence that is
// gone has changed. A busy or denied source may still hold the same evidence:
// the next read checks it again, so neither calls for a new index.
function indexedReadError(error) {
  // A copy that this process made is not the source.
  const reason = error?.privateCopy ? undefined : INDEXED_READ_FAILURES.get(error?.code);
  if (!reason) return error;
  const publicError = (message, fields) => Object.assign(new Error(message, { cause: error }), fields);
  if (reason === 'missing') {
    return publicError('Indexed source changed; reindex required', { code: 'INDEXED_SOURCE_STALE', statusCode: 409 });
  }
  return reason === 'busy'
    ? publicError('The indexed source is in use. Wait a moment, then retry this read.',
      { code: 'INDEXED_SOURCE_UNAVAILABLE', reason, statusCode: 503, retryAfterSeconds: 1 })
    : publicError('Access to the indexed source was denied. Restore read permission, then retry this read.',
      { code: 'INDEXED_SOURCE_UNAVAILABLE', reason, statusCode: 403 });
}

// Source errors whose message is written for the reader.
const PUBLIC_SOURCE_ERROR_CODES = new Set([
  'INDEXED_SOURCE_UNAVAILABLE',
  'ANTIGRAVITY_METADATA_BUSY', 'ANTIGRAVITY_METADATA_UNAVAILABLE', 'ANTIGRAVITY_SQLITE_UNAVAILABLE',
  'ANTIGRAVITY_DISK_FULL', 'ANTIGRAVITY_PERMISSION_DENIED',
  'DEEPSEEK_SOURCE_BUSY', 'DEEPSEEK_SQLITE_UNAVAILABLE', 'DEEPSEEK_DISK_FULL',
  'DEEPSEEK_PERMISSION_DENIED', 'DEEPSEEK_SOURCE_UNREADABLE', 'DEEPSEEK_SCHEMA_UNSUPPORTED',
  'OPENCODE_CAPTURE_LIMIT', 'OPENCODE_BUDGET_EXCEEDED', 'OPENCODE_DISK_FULL',
  'OPENCODE_PERMISSION_DENIED', 'OPENCODE_DATABASE_BUSY', 'OPENCODE_DATABASE_INVALID',
  'OPENCODE_DATABASE_NOT_FOUND', 'OPENCODE_SOURCE_UNREADABLE', 'OPENCODE_SOURCE_UNSUPPORTED',
  'OPENCODE_SQLITE_UNAVAILABLE', 'OPENCODE_SCHEMA_UNSUPPORTED', 'OPENCODE_DATA_INVALID',
  'OPENCODE_READONLY_VIOLATION', 'OPENCODE_INVALID_LIMIT', 'OPENCODE_PROJECT_INVALID',
]);
// These codes also come from JSONL readers. Their diagnostic messages can
// contain file paths or record details, so a response uses these instead.
const REPLACED_SOURCE_ERRORS = new Map([
  ['DEEPSEEK_STORAGE_INVALID', { statusCode: 422, message: 'Invalid DeepSeek session storage.' }],
  ['DEEPSEEK_ZSTD_UNAVAILABLE', { statusCode: 501, message: 'DeepSeek compressed data requires built-in Zstandard support.' }],
]);

// What a response may say about a source error, or null when it is not public.
function publicSourceError(error) {
  const { code, message, reason, statusCode = 500, retryAfterSeconds } = error || {};
  if (REPLACED_SOURCE_ERRORS.has(code)) return { code, ...REPLACED_SOURCE_ERRORS.get(code) };
  return PUBLIC_SOURCE_ERROR_CODES.has(code) ? { code, message, reason, statusCode, retryAfterSeconds } : null;
}

module.exports = {
  accessFailureReason, createAccessFailureReporter, indexedReadError, publicSourceError,
  retryWithoutUnreadableFiles, transcriptNameId,
};
