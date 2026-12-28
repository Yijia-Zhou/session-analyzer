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

module.exports = { accessFailureReason, createAccessFailureReporter, retryWithoutUnreadableFiles, transcriptNameId };
