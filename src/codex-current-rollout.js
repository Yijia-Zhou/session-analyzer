'use strict';

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { setImmediate: yieldImmediate } = require('node:timers/promises');
const { accessFailureReason } = require('./source-access');
const { sqliteFailureKind } = require('./sqlite-errors');

// Pinned rust-v0.162.1 state/src/sqlite.rs and thread-store/src/local/revert_thread.rs.
// Only the current artifact pointer is read. SQLite history projections are not
// transcript evidence, and this reader never initializes or migrates a database.
const STATE_FILE = 'state_5.sqlite';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function abortIfNeeded(signal) {
  if (!signal?.aborted) return;
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  throw error;
}

async function containedPath(root, canonicalRoot, value) {
  if (typeof value !== 'string' || !value || value.length > 32768 || value.includes('\0')) return null;
  // Codex writes absolute paths. A relative or foreign-host path is not rooted
  // against this machine's cwd or silently repaired by its basename.
  if (!path.isAbsolute(value)) return null;
  let absolute;
  try {
    absolute = await fsp.realpath(value);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    // The pointer may name the logical plain sibling of a compressed file.
    // Resolve its parent, retaining the basename for artifact discovery to check.
    absolute = path.join(await fsp.realpath(path.dirname(value)), path.basename(value));
  }
  const relative = path.relative(canonicalRoot, absolute);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return path.join(root, relative);
}

async function pointerEntry(root, canonicalRoot, sessionId, rows, accessFailures) {
  let rolloutPath = null;
  let status = rows.length ? 'invalid' : 'absent';
  if (rows.length === 1) {
    const value = rows[0].rollout_path;
    try {
      rolloutPath = await containedPath(root, canonicalRoot, value);
      if (rolloutPath) status = 'valid';
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      // An inaccessible alias cannot establish containment. Keep the failed
      // path out of pointer evidence and scope it to this row.
      const reason = accessFailureReason(error);
      if (reason && reason !== 'missing') {
        accessFailures.set(sessionId, error.path || value);
        status = 'unavailable';
      }
    }
  }
  return Object.freeze({ sessionId, rolloutPath, status });
}

async function readCurrentRolloutPaths({ codexHome, sessionsRoot, sessionIds = [], signal } = {}) {
  abortIfNeeded(signal);
  const currentPaths = new Map();
  const diagnostics = [];
  const diagnose = (code, message) => {
    if (!diagnostics.some((item) => item.code === code)) diagnostics.push({ code, path: STATE_FILE, message });
  };
  const ids = [...new Set(sessionIds.filter((id) => typeof id === 'string' && UUID_RE.test(id)).map((id) => id.toLowerCase()))].sort();
  const sourceFile = path.join(path.resolve(codexHome), STATE_FILE);
  const root = path.resolve(sessionsRoot || path.join(codexHome, 'sessions'));
  const entries = [];
  let status = ids.length ? 'available' : 'not-needed';
  const accessFailures = new Map();
  let db;
  try {
    if (ids.length) {
      const stat = await fsp.stat(sourceFile);
      if (!stat.isFile()) throw new Error('State pointer source is not a file');
      const canonicalRoot = await fsp.realpath(root);
      abortIfNeeded(signal);
      const { DatabaseSync } = require('node:sqlite');
      db = new DatabaseSync(sourceFile, { readOnly: true, allowExtension: false });
      db.exec('PRAGMA query_only = ON');
      db.exec('PRAGMA busy_timeout = 50');
      db.exec('BEGIN');
      // Parameterized identity lookups keep work bounded by discovered artifacts.
      // length() guards against retaining a corrupt, arbitrarily large text cell.
      const query = db.prepare('SELECT CASE WHEN typeof(rollout_path) = \'text\' AND length(rollout_path) <= 32768 THEN rollout_path ELSE NULL END AS rollout_path FROM threads WHERE id = ? LIMIT 2');
      for (let i = 0; i < ids.length; i += 1) {
        abortIfNeeded(signal);
        const id = ids[i];
        const entry = await pointerEntry(root, canonicalRoot, id, query.all(id), accessFailures);
        entries.push(entry);
        if (entry.rolloutPath) currentPaths.set(id, entry.rolloutPath);
        else if (entry.status === 'unavailable') diagnose('CODEX_CURRENT_ROLLOUT_UNAVAILABLE',
          'A current rollout pointer path could not be verified.');
        else if (entry.status === 'invalid') diagnose('CODEX_CURRENT_ROLLOUT_INVALID',
          'The current rollout pointer is ambiguous, invalid, or outside the selected source root.');
        if ((i + 1) % 128 === 0) await yieldImmediate();
      }
      db.exec('ROLLBACK');
    }
  } catch (error) {
    if (error?.name === 'AbortError' || signal?.aborted) {
      abortIfNeeded(signal);
      throw error;
    }
    currentPaths.clear();
    entries.length = 0;
    status = error?.code === 'ENOENT' ? 'missing' : 'unavailable';
    accessFailures.clear();
    if (['busy', 'permission', 'io'].includes(sqliteFailureKind(error))) {
      for (const id of ids) accessFailures.set(id, error.path === root ? root : sourceFile);
    }
    diagnostics.length = 0;
    diagnose('CODEX_CURRENT_ROLLOUT_UNAVAILABLE', status === 'missing' ? 'The current rollout pointer database is absent.'
      : 'The current rollout pointer database could not be read with the supported schema.');
  } finally {
    if (db) db.close();
  }
  abortIfNeeded(signal);
  const facts = { kind: 'codex-current-rollout-v1', status, sourceFile, entries: Object.freeze(entries) };
  const digest = crypto.createHash('sha256').update(JSON.stringify(facts)).digest('hex');
  return { currentPaths, diagnostics, accessFailures, evidence: Object.freeze({ ...facts, digest }) };
}

module.exports = { readCurrentRolloutPaths };
