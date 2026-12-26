'use strict';

// SQLite can update the shared-memory index even in read-only mode. Never
// open the source with SQLite or copy its -shm. Readers share a transaction
// on a private, immutable pair until the last lease on that version ends.
const fs = require('node:fs/promises');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { isDeepStrictEqual } = require('node:util');
const { createHash } = require('node:crypto');
const { loadSqlite, deepSeekSqliteError, sqliteFailureKind } = require('./sqlite-errors');
const { createSnapshotDirectory, removeSnapshotDirectory } = require('./deepseek-snapshot-files');
const storage = require('./deepseek-harness-storage');

const MAX_VIEWS = 4;
const MAX_IDLE_BYTES = 1024 * 1024 * 1024;
const IDLE_MS = 30_000;
const latest = new Map();
const opening = new Map();
const views = new Set();
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function invalidLayout(file, stat) {
  const error = storage.storageError('DeepSeek SQLite: unexpected file type for ' + path.basename(file));
  error.layoutDigest = digest([file, storage.fileIdentity(stat)]);
  return error;
}

async function statFile(file) {
  const stat = await fs.lstat(file, { bigint: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return null;
  if (!stat.isFile()) throw invalidLayout(file, stat);
  return storage.fileIdentity(stat);
}

// After RESTART, new commits can overwrite old allocated frames without a
// change in length or observable timestamps. Probe the last current-cycle
// frame header (including its rolling checksum). Ordinarily it is the final
// frame. Older salts in a retained tail require a binary search. Only SQLite
// determines which frames commit, never this cache invalidation hint.
async function walBoundary(handle, header, size) {
  const pageSize = header.readUInt32BE(8);
  if (pageSize < 512 || pageSize > 65536) return null;
  const step = pageSize + 24;
  let low = 0;
  let high = Math.floor((size - 32) / step);
  const frame = Buffer.alloc(24);
  let last = null;
  let probe = high;
  while (low < high) {
    const { bytesRead } = await handle.read(frame, 0, frame.length, 32 + (probe - 1) * step);
    if (bytesRead !== frame.length) throw storage.busyError();
    if (frame.subarray(8, 16).equals(header.subarray(16, 24))) {
      low = probe;
      last = [probe, frame.toString('hex')];
    } else high = probe - 1;
    probe = Math.ceil((low + high) / 2);
  }
  return last;
}

async function walIdentity(file) {
  const stat = await statFile(file).catch(error => {
    if (error.layoutDigest) throw storage.storageError('DeepSeek SQLite: invalid WAL layout');
    throw error;
  });
  // No complete WAL header yet. Keep the file in the capture and revision
  // checks, and let SQLite decide what is readable on the private copy.
  if (!stat || Number(stat.size) < 32) return stat;
  const handle = await fs.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const header = Buffer.alloc(32);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead !== header.length) throw storage.busyError();
    const boundary = await walBoundary(handle, header, Number(stat.size));
    return { ...stat, header: header.toString('hex'), boundary };
  } finally { await handle.close(); }
}

async function databaseRevision(file) {
  const main = await statFile(file);
  if (!main) return null;
  const wal = await walIdentity(file + '-wal');
  if (Number(main.size) < 100 && !Number(wal?.size)) {
    // No SQLite header and no WAL. Bind this invalid layout separately from
    // a verified catalog. Operational failures never receive such a token.
    const error = storage.storageError('DeepSeek SQLite: file has no database header');
    error.layoutDigest = digest(['no-header', main, wal]);
    throw error;
  }
  return { main, wal, key: digest([main, wal]) };
}

function closeDatabase(view) {
  try { view.db?.close(); } catch { /* Cleanup must not mask a read or cancellation. */ }
  view.db = null;
}

async function dispose(view) {
  if (!views.delete(view)) return;
  clearTimeout(view.timer);
  if (latest.get(view.file) === view) latest.delete(view.file);
  closeDatabase(view);
  if (view.dir) await removeSnapshotDirectory(view.dir);
}

async function release(view, discard = false) {
  if (--view.refs) return;
  if (discard || latest.get(view.file) !== view) return dispose(view);
  view.timer = setTimeout(() => { void dispose(view); }, IDLE_MS).unref();
  // Even a single large current database can serve sequential Detail reads.
  // Evict all other idle views if it alone exceeds the soft byte budget.
  let bytes = view.bytes;
  for (const other of [...latest.values()].reverse()) {
    if (other === view || other.refs || latest.get(other.file) !== other) continue;
    if (bytes + other.bytes > MAX_IDLE_BYTES) await dispose(other);
    else bytes += other.bytes;
  }
}

function lease(view) {
  clearTimeout(view.timer);
  view.refs++;
  return { snapshot: view, release: discard => release(view, discard) };
}

async function reserve(file) {
  if (views.size >= MAX_VIEWS) {
    const oldest = [...latest.values()].find(view => !view.refs);
    if (oldest) await dispose(oldest);
    if (views.size >= MAX_VIEWS) throw deepSeekSqliteError({ code: 'EBUSY' });
  }
  const view = { file, refs: 0 };
  views.add(view);
  return view;
}

async function copyPrivate(source, target) {
  await fs.copyFile(source, target, fs.constants.COPYFILE_FICLONE);
  // copyFile can inherit a read-only backup's mode. Only the private
  // destination must be writable on the next WAL refresh.
  await fs.chmod(target, 0o600);
}

// Even an unreadable database has a stable file revision. Keep its failure
// with the private pair so a WAL update can reuse the same main copy. Never
// cache a copy, permission, lock or I/O failure as a database property.
function openPrivate(view, DatabaseSync, copy) {
  try {
    const db = view.db = new DatabaseSync(copy, { readOnly: true, allowExtension: false });
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN');
    if (db.prepare('PRAGMA application_id').get().application_id !== 1146310723) {
      closeDatabase(view);
      return storage.storageError('DeepSeek SQLite: unexpected database identity');
    }
    view.version = db.prepare('PRAGMA user_version').get().user_version;
    if (![2, 3].includes(view.version)) {
      // Keep the connection for positive ID claims only. Never decode rows.
      return Object.assign(storage.storageError('Unsupported DeepSeek SQLite schema (expected Segment schema 2 or 3).',
        'DEEPSEEK_SCHEMA_UNSUPPORTED'), { statusCode: 422 });
    }
  } catch (error) {
    if (!['corrupt', 'notDatabase'].includes(sqliteFailureKind(error))) throw error;
    closeDatabase(view);
    return deepSeekSqliteError(error);
  }
  return null;
}

let exitRegistered = false;
async function capture(view, current, signal) {
  const { file } = view;
  view.routing = null;
  view.version = null;
  if (view.db) closeDatabase(view);
  let DatabaseSync;
  try { DatabaseSync = loadSqlite({ readBigInts: true }); }
  catch (error) {
    if (error.code !== 'SQLITE_UNAVAILABLE') throw error;
    view.issue = deepSeekSqliteError(error);
    view.routingDigest = current.key;
    view.bytes = view.bytes || 0;
    return;
  }
  if (!view.dir) view.dir = await createSnapshotDirectory();
  if (!exitRegistered) {
    exitRegistered = true;
    process.prependOnceListener('exit', () => { for (const item of views) closeDatabase(item); });
  }
  const copy = path.join(view.dir, 'sessions.sqlite');
  if (view.identity) await fs.rm(copy + '-shm', { force: true });
  const start = performance.now();
  for (let attempt = 0; attempt < storage.STABLE_READ_MAX_ATTEMPTS; attempt++) {
    if (attempt && performance.now() - start >= storage.STABLE_READ_BUDGET_MS) break;
    if (attempt) await delay(10 * (2 ** (attempt - 1)), undefined, { signal });
    storage.throwIfAborted(signal);
    try {
      const before = attempt ? await databaseRevision(file) : current;
      if (!before) continue;
      const { main } = before;
      if (!isDeepStrictEqual(view.identity, main) || view.cycle !== before.wal?.header) {
        view.identity = null;
        await copyPrivate(file, copy);
        view.identity = main;
        view.cycle = before.wal?.header;
      }
      // A WAL commit during the (potentially long) main copy is fine. The
      // *entire* WAL must be stable over its own copy. A checkpoint changing
      // the main file invalidates the pair, even if the WAL only grew.
      storage.throwIfAborted(signal);
      const wal = await walIdentity(file + '-wal');
      if (view.cycle !== wal?.header) continue;
      if (wal) await copyPrivate(file + '-wal', copy + '-wal');
      else await fs.rm(copy + '-wal', { force: true });
      if (!isDeepStrictEqual(wal, await walIdentity(file + '-wal'))
          || !isDeepStrictEqual(main, await statFile(file))) continue;
      storage.throwIfAborted(signal);
      view.issue = openPrivate(view, DatabaseSync, copy);
      view.routingDigest = digest([main, wal]);
      view.bytes = Number(main.size) + Number(wal?.size || 0);
      return;
    } catch (error) {
      if (error.code === 'DEEPSEEK_SOURCE_BUSY') continue;
      if (error.code !== 'ENOENT') throw error;
      view.identity = null;
    }
  }
  throw storage.busyError();
}

async function acquire(file, signal) {
  storage.throwIfAborted(signal);
  const current = await databaseRevision(file);
  if (!current) throw storage.busyError();
  storage.throwIfAborted(signal);
  const previous = latest.get(file);
  if (previous?.routingDigest === current.key && previous.issue?.code !== 'DEEPSEEK_SQLITE_UNAVAILABLE') {
    return lease(previous);
  }
  // A WAL-only change can reuse the previous main copy, but never replace
  // the side files underneath a reader still using the old transaction.
  let view;
  if (previous && !previous.refs) {
    clearTimeout(previous.timer);
    latest.delete(file);
    view = previous;
  } else view = await reserve(file);
  try {
    await capture(view, current, signal);
    if (previous && previous !== view && !previous.refs) await dispose(previous);
    storage.throwIfAborted(signal);
    latest.set(file, view);
    return lease(view);
  } catch (error) {
    await dispose(view);
    throw error;
  }
}

// Serialize acquisition per source, not the reads. A waiter always checks
// its own signal and re-stats the source after a different reader finishes.
async function waitForReader(pending, signal) {
  if (!signal) return pending;
  let cancel;
  try {
    await Promise.race([pending, new Promise((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
    })]);
  } finally { signal.removeEventListener('abort', cancel); }
}

async function openSnapshot(file, signal) {
  while (opening.has(file)) {
    storage.throwIfAborted(signal);
    await waitForReader(opening.get(file), signal);
  }
  const work = acquire(file, signal);
  const settled = work.then(() => {}, () => {});
  opening.set(file, settled);
  try { return await work; }
  finally { opening.delete(file); }
}

module.exports = { statFile, invalidLayout, databaseRevision, openSnapshot };
