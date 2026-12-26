'use strict';

// Keep SQLite optional for sources that do not use it. Older Node releases
// may expose DatabaseSync but lack the statement APIs required by the readers.
function loadSqlite({ readBigInts = false } = {}) {
  try {
    const { DatabaseSync, StatementSync } = require('node:sqlite');
    if (typeof DatabaseSync !== 'function' || typeof StatementSync?.prototype?.iterate !== 'function'
        || (readBigInts && typeof StatementSync.prototype.setReadBigInts !== 'function')) {
      throw new Error('Required SQLite statement APIs unavailable');
    }
    return DatabaseSync;
  } catch (cause) {
    throw Object.assign(new Error('Use a supported Node.js release with built-in node:sqlite enabled.', { cause }),
      { code: 'SQLITE_UNAVAILABLE' });
  }
}

// Only classify low-level failures here. The adapters own their public codes
// and decide whether a missing file invalidates an accepted source.
function sqliteFailureKind(cause) {
  const code = cause?.code;
  // SQLite extended result codes store the primary code in the low byte.
  // A filesystem errno can collide with SQLite even before masking (for
  // example POSIX EACCES and SQLITE_FULL are both 13).
  const result = cause?.errcode ?? (!code || code === 'ERR_SQLITE_ERROR' ? cause?.errno : 0);
  const primary = result > 0 ? result & 255 : 0;
  if (code === 'SQLITE_UNAVAILABLE' || code === 'ERR_UNKNOWN_BUILTIN_MODULE') return 'unavailable';
  if (code === 'ENOSPC' || code === 'EDQUOT' || primary === 13) return 'full';
  if (['EACCES', 'EPERM', 'EROFS', 'ERR_ACCESS_DENIED'].includes(code) || [3, 8, 23].includes(primary)) return 'permission';
  if (code === 'EBUSY' || primary === 5 || primary === 6
      || /^database(?: table| schema)? (?:is )?(?:locked|busy)\b/i.test(cause?.message || '')) return 'busy';
  if (primary === 11) return 'corrupt';
  if (primary === 26) return 'notDatabase';
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
  if (primary === 10 || primary === 14 || cause?.syscall || code === 'EIO') return 'io';
  return 'invalid';
}

function deepSeekSqliteError(cause) {
  if (cause?.name === 'AbortError' || cause?.code === 'INDEXED_SOURCE_STALE'
      || /^DEEPSEEK_/.test(cause?.code || '')) return cause;
  const error = (code, statusCode, message) => Object.assign(new Error(message, { cause }), { code, statusCode });
  switch (sqliteFailureKind(cause)) {
    case 'unavailable':
      return error('DEEPSEEK_SQLITE_UNAVAILABLE', 501, 'DeepSeek SQLite requires a supported Node.js release with built-in node:sqlite enabled.');
    case 'full':
      return error('DEEPSEEK_DISK_FULL', 507, 'Insufficient disk space for the DeepSeek SQLite snapshot. Free space in the temporary directory and retry.');
    case 'permission':
      return error('DEEPSEEK_PERMISSION_DENIED', 403, 'Check read access to DeepSeek SQLite files and write access to the temporary directory.');
    case 'busy':
      return Object.assign(error('DEEPSEEK_SOURCE_BUSY', 503, 'DeepSeek SQLite storage is busy. Wait a moment and retry.'), { retryAfterSeconds: 1 });
    case 'corrupt':
      return error('DEEPSEEK_STORAGE_INVALID', 422, 'The DeepSeek SQLite database or WAL is corrupt.');
    case 'notDatabase':
      return error('DEEPSEEK_STORAGE_INVALID', 422, 'The DeepSeek SQLite file is not a valid database.');
    case 'missing':
    case 'io':
      return error('DEEPSEEK_SOURCE_UNREADABLE', 422, 'Could not read DeepSeek SQLite storage. Check the source and temporary directory and retry.');
    default:
      return error('DEEPSEEK_STORAGE_INVALID', 422, 'Invalid DeepSeek SQLite storage.');
  }
}

module.exports = { loadSqlite, sqliteFailureKind, deepSeekSqliteError };
