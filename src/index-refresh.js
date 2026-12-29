'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { normalizeFsPath } = require('./shared/fs-path');
const { accessFailureReason } = require('./source-access');

const SAMPLE_LIMIT = 20;
// The source is still there, so its Sessions are only unavailable. For any
// other reason, the scan could not tell whether a Session was removed.
const ACCESS_REASONS = new Set(['busy', 'permission_denied', 'unreadable']);

// Paths that the scan did not read. An absent source root is an ordinary empty
// source.
function unreadPaths(failures) {
  const paths = new Set();
  for (const failure of failures) {
    if (failure.isRoot && failure.reason === 'missing') continue;
    // Count a shared, unread dependency once, never each readable dependent.
    const target = failure.reason === 'dependency' ? failure.unreadPath : failure.path;
    if (target) paths.add(normalizeFsPath(target));
  }
  return paths;
}

function summarizeSourceAccess(failures) {
  const unreadableCount = unreadPaths(failures).size;
  return { complete: unreadableCount === 0, unreadableCount };
}

// A lost path or failed local copy leaves ownership uncertain even when
// another attempt reports an ordinary source access failure.
function failuresByPath(failures) {
  const byPath = new Map();
  const byParent = new Map();
  const rank = (reason) => ['missing', 'local_copy'].includes(reason) ? 2 : ACCESS_REASONS.has(reason) ? 1 : 0;
  const add = (target, reason, map = byPath) => {
    const key = normalizeFsPath(target);
    if (!map.has(key) || rank(reason) > rank(map.get(key))) map.set(key, reason);
  };
  for (const { path: target, reason, folder, siblings } of failures) {
    add(target, reason);
    if (folder) add(folder, reason);
    if (siblings) add(path.dirname(target), reason, byParent);
  }
  return { byPath, byParent };
}

// A missing Home link can leave its former target readable. Conversely, a
// missing projects folder can expose a fallback layout under a readable Home.
// Check both when changing roots, before treating a matching ID as a move.
async function lostSourceRoot(previousIndex, rootChanged, { byPath }) {
  const root = normalizeFsPath(previousIndex.sourceRoot);
  if (byPath.get(root) === 'missing') return true;
  if (!rootChanged) return false;
  try {
    if (previousIndex.sourceHome) await fsp.stat(previousIndex.sourceHome);
    return !(await fsp.stat(root)).isDirectory();
  } catch (error) {
    if (!accessFailureReason(error)) throw error;
    return true;
  }
}

// The nearest failure at a path or at one of its parent folders.
function failureAt({ byPath, byParent }, target) {
  // DeepSeek generations in a single directory share ownership. Nested
  // directories can hold unrelated Sessions, even from other projects.
  if (target && byParent.has(path.dirname(target))) return byParent.get(path.dirname(target));
  for (let current = target; current;) {
    if (byPath.has(current)) return byPath.get(current);
    const parent = path.dirname(current);
    if (parent === current) return '';
    current = parent;
  }
  return '';
}

function sourcePath(index, file) {
  return index.sourceRoot && file ? normalizeFsPath(path.resolve(index.sourceRoot, file)) : '';
}

// Keep only what a later refresh needs to look for this Session again.
function sessionRecord(index, session) {
  const dependencySet = index.materializationDependencies?.get(session.materializationDescriptor?.dependencySetId);
  const files = (dependencySet?.entries || []).filter(({ policy }) => policy === 'accepted_prefix')
    .map((entry) => ({ entry, path: sourcePath(index, entry.pathIdentity) }));
  const own = sourcePath(index, session.sourceFile);
  const primary = files.find((file) => file.path === own)?.entry;
  return {
    id: session.id,
    sourceSessionId: String(session.sourceSessionId || '').toLowerCase(),
    path: own,
    forkedFrom: session.forkedFromSessionId || '',
    forkStorageMode: session.forkStorageMode || '',
    dependencies: files.filter((file) => file.path !== own).map((file) => file.path),
    identity: primary?.evidence?.fileIdentity || null,
    acceptedBytes: primary?.acceptedBytes || 0,
  };
}

// A fork whose parent was not read looks like an unrelated Session, or counts
// its copied history as its own. Keep an installed link; a fork that returns
// before its parent has none to lose.
function lostForkParent(record, current, { previousIndex, index, byPath, claimedIds }) {
  const parentId = record.forkedFrom;
  if (!parentId || index.sessionsById.has(parentId)
      || (current.forkedFromSessionId === parentId && (current.forkStorageMode || '') === record.forkStorageMode)) return false;
  const parent = previousIndex.sessionsById.get(parentId);
  return Boolean(parent && failureAt(byPath, sourcePath(previousIndex, parent.sourceFile)))
    || claimedIds.has(parentId.slice(parentId.lastIndexOf(':') + 1).toLowerCase());
}

// A renamed transcript can be unreadable at its new path. Look for the recorded
// Session ID or the same physical file among the paths that were not failing
// when the previous index was built. The others existed next to the old path.
function createMoveDetector(failures, knownPaths) {
  const recent = failures.filter(({ path: target, reason }) => reason !== 'dependency' && !knownPaths.has(normalizeFsPath(target)));
  const byClaimedId = new Map(recent.filter(({ claimedId }) => claimedId)
    .map((failure) => [failure.claimedId.toLowerCase(), failure]));
  let physicalFiles;
  return async ({ sourceSessionId, identity, acceptedBytes }) => {
    if (sourceSessionId && byClaimedId.has(sourceSessionId)) return byClaimedId.get(sourceSessionId);
    if (!identity?.inode || identity.inode === '0') return null;
    physicalFiles ||= Promise.all(recent.filter(({ directory }) => !directory).map(async (failure) => {
      try { return { failure, stat: await fsp.stat(failure.physicalPath, { bigint: true }) }; } catch { return null; }
    }));
    return (await physicalFiles).find((file) => file && String(file.stat.dev) === identity.device
      && String(file.stat.ino) === identity.inode
      && (identity.compression === 'zstd' || Number(file.stat.size) >= acceptedBytes))?.failure || null;
  };
}

function refreshError(code, message, unavailableSessions) {
  return Object.assign(new Error(message), { code, unavailableSessions });
}

// A refresh replaces the whole index, so every Session that it would drop needs
// an explanation. If its file is blocked, install the new index and name the
// Session. If its fate or its dependencies are in doubt, keep the current index.
// Without a related access failure, the Session counts as removed.
async function reconcileIndexRefresh({ previousIndex, previousScan, index, failures = [] }) {
  const unavailableSessions = [];
  const scan = { sourceAccess: summarizeSourceAccess(failures), unreadPaths: unreadPaths(failures), unavailableSessions };
  const rootChanged = Boolean(previousIndex?.sourceRoot && index.sourceRoot)
    && normalizeFsPath(previousIndex.sourceRoot) !== normalizeFsPath(index.sourceRoot);
  if (!previousIndex || (!failures.length && !rootChanged)) return scan;

  const byPath = failuresByPath(failures);
  const rootLost = await lostSourceRoot(previousIndex, rootChanged, byPath);
  const claimedIds = new Set(failures.map(({ claimedId }) => claimedId.toLowerCase()));
  const findMovedFile = createMoveDetector(failures, previousScan?.unreadPaths || new Set());
  let unverified = false;
  const account = async (record, installed) => {
    const own = failureAt(byPath, record.path);
    const current = index.sessionsById.get(record.id);
    let reason = '';
    if (rootLost) reason = 'ownership_unverified';
    else if (own === 'local_copy') reason = 'dependency_unverified';
    else if (current) {
      // If the old file was listed but vanished before open, another file
      // with its ID might be a conflicting copy. A settled move has no failure.
      if (own && sourcePath(index, current.sourceFile) !== record.path) reason = 'ownership_unverified';
      else if (installed && lostForkParent(record, current, { previousIndex, index, byPath, claimedIds })) reason = 'dependency_unverified';
    } else if (ACCESS_REASONS.has(own)) reason = own;
    else if (own === 'dependency' || record.dependencies.some((file) => failureAt(byPath, file))) reason = 'dependency_unverified';
    else if (own === 'missing') reason = 'ownership_unverified';
    else {
      const movedTo = await findMovedFile(record);
      if (movedTo) {
        reason = 'ownership_unverified';
        record = { ...record, path: normalizeFsPath(movedTo.path) };
      }
    }
    if (!reason) return;
    unavailableSessions.push({ ...record, reason });
    if (!ACCESS_REASONS.has(reason) && (installed || current)) unverified = true;
  };
  for (const session of previousIndex.sessions || []) await account(sessionRecord(previousIndex, session), true);
  // An earlier partial refresh already left these out. They stay listed until
  // they are readable again or their source is gone.
  for (const record of previousScan?.unavailableSessions || []) await account(record, false);

  if (unverified) {
    throw refreshError('REFRESH_SESSIONS_UNVERIFIED',
      'Some Sessions could not be confirmed as removed or unavailable. The previous index was kept.', unavailableSessions);
  }
  if (unavailableSessions.length && !index.sessionsById.size) {
    throw refreshError('REFRESH_SOURCE_UNAVAILABLE',
      'None of the project\'s Sessions could be read. The previous index was kept.', unavailableSessions);
  }
  return scan;
}

// Expose Session IDs and reasons only. Paths and system messages stay private.
const publicSession = ({ id, reason }) => ({ id, reason });

function unavailableSessionsSummary(sessions) {
  if (!sessions?.length) return null;
  const counts = {};
  for (const { reason } of sessions) counts[reason] = (counts[reason] || 0) + 1;
  const samples = sessions.slice(0, SAMPLE_LIMIT).map(publicSession);
  return { totalCount: sessions.length, counts, samples, truncatedCount: sessions.length - samples.length };
}

function unavailableSessionsPage(sessions = [], { offset, limit, sessionId = '' }) {
  const matches = sessionId ? sessions.filter(({ id }) => id === sessionId) : sessions;
  const items = matches.slice(offset, offset + limit).map(publicSession);
  const end = offset + items.length;
  return { totalCount: matches.length, offset, items, nextOffset: end < matches.length ? end : null };
}

module.exports = { reconcileIndexRefresh, summarizeSourceAccess, unavailableSessionsPage, unavailableSessionsSummary };
