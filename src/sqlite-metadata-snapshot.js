'use strict';

// Copy optional SQLite metadata without opening the live database with SQLite.
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isPathInsideOrSame } = require('./shared/fs-path');
// The writer moved while its files were inspected or copied; a later attempt can succeed.
const SNAPSHOT_CHANGED = 'SQLITE_SNAPSHOT_CHANGED';
const changed = (message) => Object.assign(new Error(message), { code: SNAPSHOT_CHANGED });
const sameFile = (a, b) => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every((key) => a[key] === b[key]);
// Writers remove sidecars at any time. While a file is being deleted, Windows may
// refuse to resolve it or resolve it outside the root; an unsafe sidecar stays put.
async function sidecarMoved(filename, stat) {
  try { return !sameFile(stat, await fs.lstat(filename, { bigint: true })); }
  catch (error) { return error.code === 'ENOENT'; }
}
async function inspectDatabase(filename, root, maxFileBytes) {
  const states = new Map();
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    let stat;
    try { stat = await fs.lstat(filename + suffix, { bigint: true }); }
    catch (error) { if (error.code === 'ENOENT' && suffix) continue; throw error; }
    let unresolved;
    let safe = stat.isFile() && !stat.isSymbolicLink() && stat.size <= BigInt(maxFileBytes);
    if (safe) {
      try { safe = isPathInsideOrSame(await fs.realpath(filename + suffix), root); }
      catch (error) { if (!suffix) throw error; unresolved = error; }
      if ((!safe || unresolved) && suffix && await sidecarMoved(filename + suffix, stat)) throw changed('Desktop database sidecar changed during inspection');
      if (unresolved) throw unresolved;
    }
    if (!safe) throw new Error('Unsafe or oversized desktop metadata');
    if (suffix === '-journal' && stat.size) throw changed('Desktop rollback journal is active');
    if (suffix === '' || suffix === '-wal') states.set(suffix, stat);
  }
  return states;
}
async function copyDatabaseFile(source, destination, expected, signal) {
  let input; let output;
  try {
    try { input = await fs.open(source, constants.O_RDONLY | (constants.O_NOFOLLOW || 0)); }
    catch (error) { throw error.code === 'ENOENT' ? changed('Desktop database file disappeared before copy') : error; }
    if (!sameFile(expected, await input.stat({ bigint: true }))) throw changed('Desktop database changed before copy');
    output = await fs.open(destination, 'wx');
    const buffer = Buffer.allocUnsafe(256 * 1024); let offset = 0;
    while (offset < Number(expected.size)) {
      signal?.throwIfAborted();
      const { bytesRead } = await input.read(buffer, 0, Math.min(buffer.length, Number(expected.size) - offset), offset);
      if (!bytesRead) throw changed('Desktop database truncated during copy');
      let written = 0;
      while (written < bytesRead) {
        const { bytesWritten } = await output.write(buffer, written, bytesRead - written, offset + written);
        if (!bytesWritten) throw new Error('Desktop snapshot write failed');
        written += bytesWritten;
      }
      offset += bytesRead;
    }
    if (!sameFile(expected, await input.stat({ bigint: true }))) throw changed('Desktop database changed during copy');
  } finally { await input?.close(); await output?.close(); }
}

async function copySqliteMetadataSnapshot(filename, { root, signal,
  maxFileBytes = 256 * 1024 * 1024, maxTotalBytes = Number.POSITIVE_INFINITY,
  prefix = 'session-analyzer-sqlite-metadata-', onCleanupError } = {}) {
  signal?.throwIfAborted();
  let directory;
  async function dispose() {
    if (!directory) return;
    try {
      await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch (error) {
      if (!onCleanupError) throw error;
      onCleanupError(directory, error);
    }
  }
  try {
    const before = await inspectDatabase(filename, root, maxFileBytes);
    const bytes = [...before.values()].reduce((sum, stat) => sum + Number(stat.size), 0);
    if (bytes > maxTotalBytes) throw new Error('Desktop metadata snapshot exceeds its byte budget');
    directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    const copied = path.join(directory, 'metadata.sqlite');
    for (const [suffix, stat] of before) await copyDatabaseFile(filename + suffix, copied + suffix, stat, signal);
    const after = await inspectDatabase(filename, root, maxFileBytes);
    if (before.size !== after.size || [...before].some(([suffix, stat]) => !after.has(suffix) || !sameFile(stat, after.get(suffix)))) {
      throw changed('Desktop database changed across copy');
    }
    signal?.throwIfAborted();
    return { filename: copied, bytes, dispose };
  } catch (error) {
    try { await dispose(); } finally { signal?.throwIfAborted(); }
    throw error;
  }
}
module.exports = { SNAPSHOT_CHANGED, copySqliteMetadataSnapshot };
