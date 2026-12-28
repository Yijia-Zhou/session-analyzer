'use strict';

// Native Antigravity JSONL transcripts and lexical file:// URI helpers.
// Strictly read-only: never follow symlinks, never touch live protobuf blobs,
// and never delegate recorded URI interpretation to url.fileURLToPath.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { isPathInsideOrSame } = require('./shared/fs-path');

const SOURCE_KIND = 'antigravity';
const MAX_ANNOTATION_BYTES = 64 * 1024;
const MAX_TITLE_CHARS = 4096;
const NATIVE_TYPES = new Set(['USER_INPUT', 'PLANNER_RESPONSE', 'GENERIC', 'SYSTEM_MESSAGE']);
const READ_CHUNK_BYTES = 256 * 1024;
const IGNORED_FS_ERRORS = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EIO', 'ELOOP']);
const STALE_FS_ERRORS = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const INVALID_WIN_ROOT_RE = /[\\/<>:"|?*\u0000-\u001f\u007f]/;
const INVALID_PERCENT_RE = /%(?![0-9A-Fa-f]{2})/;
const FORBIDDEN_ENCODED_RE = /%(?:00|2f)/i;

const hash = (value) => createHash('sha256').update(value).digest('hex');
function failure(code, message) { return Object.assign(new Error(message), { code }); }
function stale() { return failure('INDEXED_SOURCE_STALE', 'The indexed Antigravity transcript changed; reindex this project.'); }
function abort(signal) { signal?.throwIfAborted(); }
function identity(stat) { return { device: String(stat.dev), inode: String(stat.ino) }; }
function compareCodePoints(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

function strictPercentDecode(value) {
  if (INVALID_PERCENT_RE.test(value) || FORBIDDEN_ENCODED_RE.test(value)) return null;
  try {
    const decoded = decodeURIComponent(value);
    if (decoded.includes('\0')) return null;
    return decoded;
  } catch {
    return null;
  }
}

// Pure lexical file:// URI decoder independent of host path conventions.
function decodeFileUriToProjectPath(uri) {
  if (typeof uri !== 'string' || !uri) return null;
  if (CONTROL_CHAR_RE.test(uri) || uri.includes('?') || uri.includes('#')) return null;
  const match = /^file:\/\/([^/]*)(\/.*)?$/i.exec(uri);
  if (!match) return null;
  const [, authority, rawPathname = ''] = match;
  if (authority.includes('@') || authority.includes(':') || authority.includes('\\')
      || authority.includes('[') || authority.includes(']') || /\s/.test(authority)) return null;
  if (!rawPathname.startsWith('/')) return null;

  const decodedAuthority = authority ? strictPercentDecode(authority) : '';
  if (decodedAuthority === null) return null;
  const decodedPath = strictPercentDecode(rawPathname);
  if (decodedPath === null) return null;

  if (!decodedAuthority || decodedAuthority.toLowerCase() === 'localhost') {
    const driveMatch = /^\/([A-Za-z]):(?:\/|$)/.exec(decodedPath);
    if (driveMatch) {
      const rest = decodedPath.length > 3 ? decodedPath.slice(4) : '';
      return {
        rawPath: `${driveMatch[1]}:\\${rest.replace(/\//g, '\\')}`,
        semantics: 'windows',
      };
    }
    return { rawPath: decodedPath, semantics: undefined };
  }

  if (decodedAuthority === '.' || decodedAuthority === '..' || INVALID_WIN_ROOT_RE.test(decodedAuthority)) {
    return null;
  }
  const uncMatch = /^\/([^/]+)(?:\/(.*))?$/.exec(decodedPath);
  if (!uncMatch) return null;
  const [, share, rest = ''] = uncMatch;
  if (!share || share === '.' || share === '..' || INVALID_WIN_ROOT_RE.test(share)) return null;
  return {
    rawPath: `\\\\${decodedAuthority}\\${share}\\${rest.replace(/\//g, '\\')}`,
    semantics: 'windows',
  };
}

function unescapeTextprotoString(source, startIndex) {
  const quote = source[startIndex];
  let index = startIndex + 1;
  let result = '';
  let rawBytes = [];
  const flushBytes = () => {
    if (!rawBytes.length) return;
    result += Buffer.from(rawBytes).toString('utf8');
    rawBytes = [];
  };
  while (index < source.length) {
    const ch = source[index];
    if (ch === quote) {
      flushBytes();
      return { value: result, nextIndex: index + 1 };
    }
    if (ch === '\n' || ch === '\r') return null;
    if (ch !== '\\') {
      flushBytes();
      result += ch;
      index += 1;
      continue;
    }
    index += 1;
    if (index >= source.length) return null;
    const esc = source[index];
    if (esc >= '0' && esc <= '7') {
      let digits = esc;
      index += 1;
      while (digits.length < 3 && index < source.length && source[index] >= '0' && source[index] <= '7') {
        digits += source[index];
        index += 1;
      }
      const byte = Number.parseInt(digits, 8);
      if (byte > 0xff) return null;
      rawBytes.push(byte);
      continue;
    }
    if (esc === 'x' || esc === 'X') {
      const hex = source.slice(index + 1, index + 3);
      const match = /^[0-9A-Fa-f]{1,2}/.exec(hex);
      if (!match) return null;
      rawBytes.push(Number.parseInt(match[0], 16));
      index += 1 + match[0].length;
      continue;
    }
    flushBytes();
    if (esc === 'u') {
      const hex = source.slice(index + 1, index + 5);
      if (!/^[0-9A-Fa-f]{4}$/.test(hex)) return null;
      result += String.fromCharCode(Number.parseInt(hex, 16));
      index += 5;
      continue;
    }
    if (esc === 'U') {
      const hex = source.slice(index + 1, index + 9);
      if (!/^[0-9A-Fa-f]{8}$/.test(hex)) return null;
      const codePoint = Number.parseInt(hex, 16);
      if (codePoint > 0x10ffff) return null;
      result += String.fromCodePoint(codePoint);
      index += 9;
      continue;
    }
    const escapes = {
      a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
      '\\': '\\', "'": "'", '"': '"', '?': '?',
    };
    if (!Object.hasOwn(escapes, esc)) return null;
    result += escapes[esc];
    index += 1;
  }
  return null;
}

// Minimal textproto parser that extracts only a single top-level `title: "..."` field.
function parseAnnotationTitle(text) {
  if (typeof text !== 'string' || !text || text.includes('\0')) return '';
  if (Buffer.byteLength(text, 'utf8') > MAX_ANNOTATION_BYTES) return '';
  let index = 0;
  let depth = 0;
  let found = null;
  const skipWhitespaceAndComments = () => {
    while (index < text.length) {
      const ch = text[index];
      if (ch === '#') {
        while (index < text.length && text[index] !== '\n') index += 1;
      } else if (/\s/.test(ch) || ch === ';' || ch === ',') {
        index += 1;
      } else {
        break;
      }
    }
  };
  while (index < text.length) {
    skipWhitespaceAndComments();
    if (index >= text.length) break;
    const ch = text[index];
    if (ch === '"' || ch === "'") {
      const parsed = unescapeTextprotoString(text, index);
      if (!parsed) return '';
      index = parsed.nextIndex;
      continue;
    }
    if (ch === '{' || ch === '<') {
      depth += 1;
      index += 1;
      continue;
    }
    if (ch === '}' || ch === '>') {
      if (depth === 0) return '';
      depth -= 1;
      index += 1;
      continue;
    }
    const keyMatch = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(text.slice(index));
    if (!keyMatch) {
      index += 1;
      continue;
    }
    const key = keyMatch[1];
    index += key.length;
    skipWhitespaceAndComments();
    if (depth === 0 && key === 'title') {
      if (text[index] !== ':') return '';
      index += 1;
      skipWhitespaceAndComments();
      if (text[index] !== '"' && text[index] !== "'") return '';
      let value = '';
      while (index < text.length && (text[index] === '"' || text[index] === "'")) {
        const parsed = unescapeTextprotoString(text, index);
        if (!parsed) return '';
        value += parsed.value;
        index = parsed.nextIndex;
        skipWhitespaceAndComments();
      }
      if (found !== null || value.includes('\0')) return '';
      found = value;
      continue;
    }
    if (text[index] === ':') {
      index += 1;
      skipWhitespaceAndComments();
      if (text[index] === '"' || text[index] === "'") {
        while (index < text.length && (text[index] === '"' || text[index] === "'")) {
          const parsed = unescapeTextprotoString(text, index);
          if (!parsed) return '';
          index = parsed.nextIndex;
          skipWhitespaceAndComments();
        }
      } else if (text[index] !== '{' && text[index] !== '<') {
        while (index < text.length && !/[\s#,;{}<>]/.test(text[index])) index += 1;
      }
    }
  }
  if (depth !== 0 || found === null) return '';
  const trimmed = found.trim();
  if (!trimmed || trimmed.length > MAX_TITLE_CHARS || trimmed.includes('\0')) return '';
  return trimmed;
}

async function ensureNoSymlinkSegments(filePath, sessionsRoot) {
  const resolvedFile = path.resolve(filePath);
  const resolvedRoot = path.resolve(sessionsRoot);
  if (!isPathInsideOrSame(resolvedFile, resolvedRoot)) return;
  if ((await fsp.lstat(resolvedRoot)).isSymbolicLink()) throw stale();
  const relative = path.relative(resolvedRoot, resolvedFile);
  if (!relative) return;
  let current = resolvedRoot;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const stat = await fsp.lstat(current, { bigint: true });
    if (stat.isSymbolicLink()) throw stale();
  }
}

async function readAntigravitySnapshot(filePath, { sessionsRoot, acceptedSnapshot, signal } = {}) {
  abort(signal);
  let handle;
  try {
    const leaf = await fsp.lstat(filePath, { bigint: true });
    if (leaf.isSymbolicLink() || !leaf.isFile()) throw stale();
    if (sessionsRoot) {
      await ensureNoSymlinkSegments(filePath, sessionsRoot);
      const [root, target] = await Promise.all([fsp.realpath(sessionsRoot), fsp.realpath(filePath)]);
      if (!isPathInsideOrSame(target, root)) throw stale();
    }
    handle = await fsp.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) throw stale();
    if (before.dev !== leaf.dev || before.ino !== leaf.ino) {
      throw acceptedSnapshot ? stale() : failure('ANTIGRAVITY_SOURCE_BUSY', 'Antigravity transcript changed during indexing; retry.');
    }
    const acceptedBytes = acceptedSnapshot?.acceptedBytes ?? Number(before.size);
    if (!Number.isSafeInteger(acceptedBytes) || acceptedBytes < 0 || before.size < BigInt(acceptedBytes)) throw stale();
    if (acceptedSnapshot?.fileIdentity && (String(before.dev) !== acceptedSnapshot.fileIdentity.device
        || String(before.ino) !== acceptedSnapshot.fileIdentity.inode)) throw stale();
    const chunks = [];
    let position = 0;
    while (position < acceptedBytes) {
      abort(signal);
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, acceptedBytes - position));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (!bytesRead) throw stale();
      chunks.push(chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (!acceptedSnapshot && (before.size !== after.size || before.mtimeNs !== after.mtimeNs
        || before.ctimeNs !== after.ctimeNs)) {
      throw failure('ANTIGRAVITY_SOURCE_BUSY', 'Antigravity transcript changed during indexing; retry.');
    }
    let buffer = Buffer.concat(chunks);
    // Exclude any trailing unterminated record when indexing; replay reads the admitted prefix verbatim.
    const committedBytes = acceptedSnapshot ? buffer.length : buffer.lastIndexOf(10) + 1;
    const torn = committedBytes !== buffer.length;
    buffer = buffer.subarray(0, committedBytes);
    const digest = hash(buffer);
    if (acceptedSnapshot && digest !== acceptedSnapshot.digest) throw stale();
    abort(signal);
    const lines = buffer.toString('utf8').split('\n');
    lines.pop();
    return { lines, acceptedBytes: committedBytes, digest, torn, fileIdentity: identity(before) };
  } catch (error) {
    abort(signal);
    if (acceptedSnapshot && STALE_FS_ERRORS.has(error.code)) throw stale();
    throw error;
  } finally {
    await handle?.close();
  }
}

function parseAntigravityDocument(snapshot, sourceFile, { conversationId, transcriptVariant } = {}) {
  const rows = [];
  snapshot.lines.forEach((raw, index) => {
    if (!raw.trim()) return;
    let parsed = null;
    let parseError = '';
    try { parsed = JSON.parse(raw); } catch { parseError = 'Malformed JSON'; }
    rows.push({ line: index + 1, raw, parsed, parseError });
  });
  const resolvedId = conversationId || (typeof sourceFile === 'string' ? sourceFile.split('/')[0] : '');
  const resolvedVariant = transcriptVariant
    || (typeof sourceFile === 'string' && sourceFile.endsWith('/transcript.jsonl') ? 'compact' : 'full');
  const native = rows.some(({ parsed: row }) => row && typeof row === 'object' && !Array.isArray(row)
    && typeof row.type === 'string' && NATIVE_TYPES.has(row.type));
  if (!resolvedId || !native) {
    throw failure('ANTIGRAVITY_TRANSCRIPT_INVALID', 'Expected a native Antigravity transcript envelope.');
  }
  return { ...snapshot, rows, id: resolvedId, conversationId: resolvedId, transcriptVariant: resolvedVariant };
}

async function collectAntigravityFiles(sessionsRoot, signal, onDiagnostic) {
  const results = [];
  async function readDirectory(directory, { reportMissing = false } = {}) {
    abort(signal);
    try {
      if (directory === sessionsRoot && (await fsp.lstat(directory)).isSymbolicLink()) {
        onDiagnostic?.({ code: 'SOURCE_ROOT_UNREADABLE', path: directory, message: 'Linked Antigravity sessions root' });
        return [];
      }
      const entries = await fsp.readdir(directory, { withFileTypes: true });
      return entries.sort((a, b) => compareCodePoints(a.name, b.name));
    } catch (error) {
      abort(signal);
      if (!IGNORED_FS_ERRORS.has(error.code)) throw error;
      if (directory === sessionsRoot) {
        onDiagnostic?.({
          code: error.code === 'ENOENT' ? 'SOURCE_ROOT_NOT_FOUND'
            : error.code === 'ENOTDIR' ? 'SOURCE_ROOT_NOT_DIRECTORY' : 'SOURCE_ROOT_UNREADABLE',
          path: directory,
          message: error.message,
        });
      } else if (reportMissing || error.code !== 'ENOENT') {
        onDiagnostic?.({ code: 'SOURCE_ARTIFACT_UNREADABLE', path: directory, message: error.message });
      }
      return [];
    }
  }
  for (const container of await readDirectory(sessionsRoot)) {
    abort(signal);
    if (container.isSymbolicLink() || !container.isDirectory()) continue;
    const conversationId = container.name;
    if (!conversationId || conversationId === '.' || conversationId === '..'
        || /[\\/\0]/.test(conversationId)) continue;
    const conversationDir = path.join(sessionsRoot, conversationId);
    const systemDirEntries = await readDirectory(conversationDir);
    if (!systemDirEntries.some((entry) => entry.name === '.system_generated' && !entry.isSymbolicLink() && entry.isDirectory())) continue;
    const systemDir = path.join(conversationDir, '.system_generated');
    const logDirEntries = await readDirectory(systemDir);
    if (!logDirEntries.some((entry) => entry.name === 'logs' && !entry.isSymbolicLink() && entry.isDirectory())) continue;
    const logsDir = path.join(systemDir, 'logs');
    const logFiles = await readDirectory(logsDir);
    const fullEntry = logFiles.find((entry) => entry.name === 'transcript_full.jsonl' && !entry.isSymbolicLink() && entry.isFile());
    const compactEntry = logFiles.find((entry) => entry.name === 'transcript.jsonl' && !entry.isSymbolicLink() && entry.isFile());
    const chosen = fullEntry || compactEntry;
    if (!chosen) continue;
    results.push({
      filePath: path.join(logsDir, chosen.name),
      sourceFile: `${conversationId}/.system_generated/logs/${chosen.name}`,
      conversationId,
      transcriptVariant: chosen === fullEntry ? 'full' : 'compact',
    });
  }
  return results.sort((a, b) => compareCodePoints(a.sourceFile, b.sourceFile));
}

module.exports = {
  SOURCE_KIND,
  abort,
  collectAntigravityFiles,
  decodeFileUriToProjectPath,
  failure,
  hash,
  parseAnnotationTitle,
  parseAntigravityDocument,
  readAntigravitySnapshot,
  stale,
};
