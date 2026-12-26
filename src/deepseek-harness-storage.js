'use strict';

const { hashPlainValue } = require('./plain-value-stream');

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { zstdDecompressSync, createZstdDecompress } = require('node:zlib');
const { Readable } = require('node:stream');
const { StringDecoder } = require('node:string_decoder');
const { constants: bufferConstants } = require('node:buffer');
const { isPathInsideOrSame } = require('./shared/fs-path');

const DEEPSEEK_SOURCE_KIND = 'deepseek-harness';
const DEEPSEEK_FORMAT_VERSION = 4;
const DEEPSEEK_SUPPORTED_FORMAT_VERSIONS = Object.freeze([0, 4]);
const DEEPSEEK_STORAGE_LOCATOR_TYPE = 'dsh-storage-record';
const ZSTD_MAGIC = 0xFD2FB528;
const FIRST_FRAME_READ_CHUNK = 64 * 1024;
const FIRST_LINE_READ_CHUNK = 64 * 1024;
const STABLE_READ_MAX_ATTEMPTS = 4;
const STABLE_READ_BUDGET_MS = 2000;
// Do not follow a symlink or wait on a FIFO swapped in between lstat and open
// on platforms that support these flags.
const ARTIFACT_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}

function storageError(message, code = 'DEEPSEEK_STORAGE_INVALID', cause = undefined) {
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function indexedSourceStaleError() {
  const error = new Error('Indexed source changed; reindex required');
  error.code = 'INDEXED_SOURCE_STALE';
  error.statusCode = 409;
  return error;
}

function hasBuiltInZstd() {
  return typeof zstdDecompressSync === 'function';
}

function requireBuiltInZstd(pathForError = '') {
  if (hasBuiltInZstd()) return;
  throw storageError(
    `DeepSeek Harness Zstandard artifacts require Node's built-in node:zlib zstd support, `
    + `which is unavailable on this Node ${process.version} runtime${pathForError ? ` (while reading ${pathForError})` : ''}. `
    + 'Upgrade to Node 22.15.0 or newer with built-in Zstd support. Uncompressed session.jsonl artifacts remain readable.',
    'DEEPSEEK_ZSTD_UNAVAILABLE',
  );
}

function safeIso(value) {
  if (value == null || value === '') return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function truncate(value, limit = 240) {
  const text = String(value ?? '').trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

function flattenBounded(value, budget = 12_000) {
  if (budget <= 0 || value == null) return '';
  if (typeof value === 'string') return value.slice(0, budget);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const parts = [];
    let remaining = budget;
    for (const item of value) {
      const text = flattenBounded(item, remaining);
      if (!text) continue;
      parts.push(text);
      remaining -= text.length;
      if (remaining <= 0) break;
    }
    return parts.join('\n').slice(0, budget);
  }
  if (typeof value !== 'object') return '';
  const preferredKeys = [
    'text', 'content', 'message', 'title', 'name', 'provider', 'model',
    'command', 'stdout', 'stderr', 'error', 'reason', 'policy', 'mode',
    'preset', 'turn', 'step', 'kind', 'callId', 'id',
  ];
  const keys = [
    ...preferredKeys.filter((key) => Object.hasOwn(value, key)),
    ...Object.keys(value).filter((key) => !preferredKeys.includes(key)),
  ];
  const parts = [];
  let remaining = budget;
  for (const key of keys) {
    if (key === 'signature') continue;
    const text = flattenBounded(value[key], remaining);
    if (!text) continue;
    parts.push(text);
    remaining -= text.length;
    if (remaining <= 0) break;
  }
  return parts.join('\n').slice(0, budget);
}

// Match only durable canonical generation names, including future versions so
// discovery cannot silently fall back to an obsolete predecessor.
function parseSessionArtifactName(filePath) {
  const match = /^session(?:\.v([1-9][0-9]*))?\.jsonl(\.zstd)?$/.exec(path.basename(filePath));
  if (!match) return null;
  const version = match[1] === undefined ? 0 : Number(match[1]);
  if (!Number.isSafeInteger(version)) return null;
  return { version, compression: match[2] ? 'zstd' : 'none' };
}

function compressionForArtifact(filePath) {
  const artifact = parseSessionArtifactName(filePath);
  if (artifact) return artifact.compression;
  throw storageError(`unsupported DeepSeek session artifact name: ${path.basename(filePath)}`);
}

function hashBuffer(buffer) {
  return createHash('sha256').update(buffer).digest('base64url');
}

function dependencySetId(entries) {
  return `dsh-dependency:${hashPlainValue(entries)}`;
}

function materializationSnapshotId(dependencySet, descriptorPayload) {
  // History refs bind to this Session. The full dependency ID still checks
  // the live routing revision, warning flags and capture metadata separately.
  const [entry] = dependencySet.entries;
  const { compression, fileIdentity, sessionId, torn } = entry.evidence;
  const evidence = compression === 'per-row'
    ? { compression, sessionId, torn, fileIdentity: { device: fileIdentity.device, inode: fileIdentity.inode } }
    : { compression, torn, fileIdentity };
  const entries = [{ ...entry, evidence }];
  return `dsh-snapshot:${hashPlainValue({
    dependencySet: { ...dependencySet, id: dependencySetId(entries), entries },
    payload: descriptorPayload,
  })}`;
}

function fileIdentity(stat) {
  return {
    device: String(stat.dev),
    inode: String(stat.ino),
    size: String(stat.size),
    mtimeNs: String(stat.mtimeNs),
    ctimeNs: String(stat.ctimeNs),
  };
}

function sameFileIdentity(left, right) {
  return Boolean(left && right
    && left.device === right.device
    && left.inode === right.inode
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs);
}

async function statRegularArtifact(filePath, options) {
  const stat = await fsp.lstat(filePath, options);
  if (!stat.isFile()) {
    throw storageError('Selected DeepSeek artifact is no longer a regular file.', 'SOURCE_ARTIFACT_UNREADABLE');
  }
  return stat;
}

function busyError() {
  const error = storageError(
    'DeepSeek session artifact changed repeatedly while reading. Retry when the session has paused writing.',
    'DEEPSEEK_SOURCE_BUSY',
  );
  error.statusCode = 503;
  error.retryAfterSeconds = 1;
  return error;
}

async function readStableFile(filePath, signal) {
  const startedAt = performance.now();
  try {
    for (let attempt = 0; attempt < STABLE_READ_MAX_ATTEMPTS; attempt += 1) {
      throwIfAborted(signal);
      // The budget limits retries, not the duration of an individual read.
      if (attempt > 0 && performance.now() - startedAt >= STABLE_READ_BUDGET_MS) break;
      const before = await statRegularArtifact(filePath, { bigint: true });
      throwIfAborted(signal);
      const buffer = await fsp.readFile(filePath, { signal, flag: ARTIFACT_READ_FLAGS });
      throwIfAborted(signal);
      const after = await statRegularArtifact(filePath, { bigint: true });
      throwIfAborted(signal);
      if (sameFileIdentity(fileIdentity(before), fileIdentity(after))) {
        return { buffer, identity: fileIdentity(after) };
      }
    }
    throw busyError();
  } catch (error) {
    throwIfAborted(signal);
    throw error;
  }
}

// A v0 import folds stream records into messages, so a smaller Raw count
// alone cannot establish loss. Check only the accepted physical bytes of
// the retired JSONL (including compressed frames), without reopening it
// as an active source or requiring its timestamps to match.
async function retainedLegacyPrefixMatches(index, session, signal) {
  if (parseSessionArtifactName(session.sourceFile)?.version !== 0) return false;
  const evidence = materializationEvidenceForSession(index, session);
  if (!evidence) return false;
  const { target, acceptedSnapshot: { acceptedBytes, digest } } = evidence;
  throwIfAborted(signal);
  try {
    const stat = await statRegularArtifact(target);
    throwIfAborted(signal);
    if (stat.size < acceptedBytes) return false;
    const hash = createHash('sha256');
    const stream = fs.createReadStream(target, {
      flags: ARTIFACT_READ_FLAGS, start: 0, end: acceptedBytes - 1, signal: signal ?? undefined,
    });
    let length = 0;
    for await (const chunk of stream) {
      hash.update(chunk);
      length += chunk.length;
    }
    throwIfAborted(signal);
    return length === acceptedBytes && hash.digest('base64url') === digest;
  } catch (error) {
    throwIfAborted(signal);
    if (['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'EACCES', 'EPERM', 'SOURCE_ARTIFACT_UNREADABLE'].includes(error.code)) {
      return false;
    }
    throw error;
  }
}

// Structural Zstandard frame scanning, copied from the writer's own reader
// semantics. It finds complete frames without decompressing blocks and returns
// the start of an incomplete final frame.
function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw storageError(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`);
    }
    offset += 4;
    if (offset === buffer.length) return { frames, tornStart: start };
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 0x18) !== 0) {
      throw storageError(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`);
    }
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
    offset += remainingHeaderBytes;
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) {
        throw storageError(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`);
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start, end: offset });
    if (frames.length === maxFrames) return { frames };
  }
  return { frames };
}

function decompressFrame(buffer, start, end) {
  requireBuiltInZstd();
  try {
    return zstdDecompressSync(buffer.subarray(start, end));
  } catch (error) {
    throw storageError(
      `corrupt Zstandard session log: frame at byte ${start} failed validation`,
      'DEEPSEEK_STORAGE_INVALID',
      error,
    );
  }
}

// Parse the immutable header record. Future versions fail explicitly before
// any event interpretation is attempted.
function parseHeaderLine(text, expectedVersion, skipSession) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw storageError('corrupt session log: header line is not valid JSON', 'DEEPSEEK_STORAGE_INVALID', error);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.type !== 'session') {
    throw storageError('corrupt session log: first line is not a session header');
  }
  // DSH retains the original generation (including v3) on SQLite import.
  // Only check the version of the artifact that still owns this Session.
  if (typeof parsed.id === 'string' && skipSession?.(parsed.id)) return null;
  if (typeof parsed.version !== 'number' || !Number.isSafeInteger(parsed.version)) {
    throw storageError('corrupt session log: header version is invalid');
  }
  if (!DEEPSEEK_SUPPORTED_FORMAT_VERSIONS.includes(parsed.version)) {
    throw storageError(
      `DeepSeek session format version ${parsed.version} is unsupported; supported versions are ${DEEPSEEK_SUPPORTED_FORMAT_VERSIONS.join(', ')}`,
      'DEEPSEEK_FORMAT_VERSION_UNSUPPORTED',
    );
  }
  if (expectedVersion !== undefined && parsed.version !== expectedVersion) {
    throw storageError(`corrupt session log: header version ${parsed.version} does not match artifact version ${expectedVersion}`);
  }
  if (parsed.version === 4) {
    const keys = new Set(['type', 'version', 'id', 'createdAt', 'isSeeded', 'delegationDepth',
      'cwd', 'parentSession', 'origin', 'agentPreset']);
    if (Object.keys(parsed).some((key) => !keys.has(key))) {
      throw storageError('corrupt session log: format 4 header contains unexpected fields');
    }
    if (typeof parsed.isSeeded !== 'boolean') {
      throw storageError('corrupt session log: header isSeeded must be boolean');
    }
    if (Object.hasOwn(parsed, 'cwd') && (typeof parsed.cwd !== 'string'
        || (!path.posix.isAbsolute(parsed.cwd) && !path.win32.isAbsolute(parsed.cwd)))) {
      throw storageError('corrupt session log: format 4 header cwd must be absolute');
    }
  }
  if (typeof parsed.id !== 'string' || !parsed.id.trim()) {
    throw storageError('corrupt session log: header id is invalid');
  }
  if (!Number.isSafeInteger(parsed.createdAt) || parsed.createdAt < 0 || Object.is(parsed.createdAt, -0)) {
    throw storageError('corrupt session log: header createdAt is invalid');
  }
  if (Object.hasOwn(parsed, 'cwd') && typeof parsed.cwd !== 'string') {
    throw storageError('corrupt session log: header cwd is invalid');
  }
  if (Object.hasOwn(parsed, 'parentSession')
      && (typeof parsed.parentSession !== 'string' || !parsed.parentSession.trim())) {
    throw storageError('corrupt session log: header parentSession is invalid');
  }
  if (Object.hasOwn(parsed, 'seedLength')
      && (!Number.isSafeInteger(parsed.seedLength) || parsed.seedLength < 0 || Object.is(parsed.seedLength, -0))) {
    throw storageError('corrupt session log: header seedLength is invalid');
  }
  if (Object.hasOwn(parsed, 'origin') && parsed.origin !== 'subagent'
      && !(parsed.version === 4 && (parsed.origin === 'side' || parsed.origin === 'rewind'))) {
    throw storageError('corrupt session log: header origin is invalid');
  }
  if (Object.hasOwn(parsed, 'agentPreset')
      && (typeof parsed.agentPreset !== 'string' || !parsed.agentPreset.trim())) {
    throw storageError('corrupt session log: header agentPreset is invalid');
  }
  if (!Number.isSafeInteger(parsed.delegationDepth)
      || parsed.delegationDepth < 0
      || Object.is(parsed.delegationDepth, -0)) {
    throw storageError('corrupt session log: header delegationDepth is invalid');
  }
  return {
    version: parsed.version,
    id: parsed.id,
    createdAt: parsed.createdAt,
    ...(typeof parsed.cwd === 'string' ? { cwd: parsed.cwd } : {}),
    ...(typeof parsed.parentSession === 'string' ? { parentSession: parsed.parentSession } : {}),
    ...(Number.isSafeInteger(parsed.seedLength) ? { seedLength: parsed.seedLength } : {}),
    ...(parsed.version === 4 ? { isSeeded: parsed.isSeeded } : {}),
    ...(Object.hasOwn(parsed, 'origin') ? { origin: parsed.origin } : {}),
    delegationDepth: parsed.delegationDepth,
    ...(typeof parsed.agentPreset === 'string' ? { agentPreset: parsed.agentPreset } : {}),
  };
}

function parseHeaderText(text, expectedVersion) {
  const line = String(text || '').replace(/\r?\n$/, '');
  return parseHeaderLine(line, expectedVersion);
}

// Split decoded physical records. Every complete record is newline-terminated,
// so the splitter removes the trailing empty element and rejects a complete
// frame that contains a partial JSONL record.
function physicalRecordTexts(text, { requireNewlineTerminated = true } = {}) {
  if (!text) return [];
  const lines = text.split('\n');
  if (requireNewlineTerminated && lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop();
  } else if (requireNewlineTerminated && lines.length > 0 && lines[lines.length - 1] !== '') {
    throw storageError('corrupt DeepSeek session log: complete frame contains a torn JSONL record');
  }
  return lines.filter((line) => line.trim().length > 0);
}

function committedArtifactPrefix(buffer, compression) {
  if (compression === 'zstd') {
    requireBuiltInZstd();
    const { frames, tornStart } = scanZstdFrames(buffer);
    if (frames.length === 0) throw storageError('empty or header-less Zstandard session log');
    const plaintexts = [];
    for (const frame of frames) {
      plaintexts.push(decompressFrame(buffer, frame.start, frame.end));
    }
    const first = plaintexts[0].toString('utf8');
    if (!first.endsWith('\n') || first.indexOf('\n') !== first.length - 1) {
      throw storageError('corrupt Zstandard session log: first frame is not exactly one header line');
    }
    const content = plaintexts.map((part) => part.toString('utf8')).join('');
    const recordTexts = physicalRecordTexts(content);
    const committedBytes = frames[frames.length - 1].end;
    return {
      compression,
      recordTexts,
      committedBytes,
      torn: tornStart !== undefined,
      tornStart,
    };
  }
  if (compression === 'none') {
    let lastNewline = -1;
    for (let offset = buffer.length - 1; offset >= 0; offset -= 1) {
      if (buffer[offset] === 0x0A) {
        lastNewline = offset;
        break;
      }
    }
    if (lastNewline < 0) return { compression, recordTexts: [], committedBytes: 0, torn: buffer.length > 0 };
    const committedBytes = lastNewline + 1;
    const recordTexts = physicalRecordTexts(buffer.subarray(0, committedBytes).toString('utf8'));
    return {
      compression,
      recordTexts,
      committedBytes,
      torn: committedBytes < buffer.length,
    };
  }
  throw storageError(`unsupported DeepSeek compression: ${compression}`);
}

function incompleteHeaderError(bytes, compression) {
  return storageError(bytes === 0
    ? `empty ${compression} session log`
    : `session header has not been committed: incomplete first ${compression === 'zstd' ? 'Zstandard frame' : 'JSONL line'}`,
  bytes === 0 ? 'DEEPSEEK_STORAGE_EMPTY' : 'DEEPSEEK_HEADER_UNCOMMITTED');
}

function headerResourceError(cause) {
  return storageError(
    'DeepSeek header exceeds available JSON string memory; this artifact was not read. Retry with sufficient resources or a smaller header.',
    'DEEPSEEK_HEADER_RESOURCE_EXHAUSTED', cause,
  );
}

// JSON.parse requires one complete string. Bound that representation by the
// runtime string capacity, not an arbitrary encoded/compressed byte budget.
// Compressed input is never accumulated and decoding honors backpressure.
async function collectHeaderText(chunks, signal, maxChars) {
  const decoder = new StringDecoder('utf8');
  const parts = [];
  let chars = 0;
  const append = (text) => {
    chars += text.length;
    if (chars > maxChars) throw headerResourceError();
    if (text) parts.push(text);
  };
  for await (const chunk of chunks) {
    throwIfAborted(signal);
    append(decoder.write(chunk));
  }
  throwIfAborted(signal);
  append(decoder.end());
  return parts.join('');
}

async function* firstLineChunks(handle, signal) {
  let offset = 0;
  for (;;) {
    throwIfAborted(signal);
    const buffer = Buffer.alloc(FIRST_LINE_READ_CHUNK);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    throwIfAborted(signal);
    if (bytesRead === 0) throw incompleteHeaderError(offset, 'plain');
    const chunk = buffer.subarray(0, bytesRead);
    const newline = chunk.indexOf(0x0A);
    yield newline < 0 ? chunk : chunk.subarray(0, newline + 1);
    if (newline >= 0) return;
    offset += bytesRead;
  }
}

// Scan exactly the first frame progressively. Fixed-size headers and at most
// 64 KiB payload pieces replace repeated concatenation/rescanning of the prefix.
async function* firstFrameChunks(handle, signal) {
  let offset = 0;
  const read = async (length) => {
    const buffer = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      throwIfAborted(signal);
      const { bytesRead } = await handle.read(buffer, filled, length - filled, offset);
      throwIfAborted(signal);
      if (!bytesRead) throw incompleteHeaderError(offset, 'zstd');
      offset += bytesRead;
      filled += bytesRead;
    }
    return buffer;
  };
  const magic = await read(4);
  if (magic.readUInt32LE() !== ZSTD_MAGIC) {
    throw storageError('corrupt Zstandard session log: invalid frame magic at byte 0');
  }
  yield magic;
  const descriptorBytes = await read(1);
  const descriptor = descriptorBytes[0];
  if ((descriptor & 0x18) !== 0) throw storageError('corrupt Zstandard session log: reserved frame-header bit');
  yield descriptorBytes;
  const sizeFlag = descriptor >>> 6;
  const singleSegment = (descriptor & 0x20) !== 0;
  const dictionaryFlag = descriptor & 0x03;
  const headerBytes = (singleSegment ? 0 : 1) + (dictionaryFlag === 3 ? 4 : dictionaryFlag)
    + (sizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << sizeFlag);
  if (headerBytes) yield await read(headerBytes);
  for (;;) {
    const block = await read(3);
    const blockHeader = block.readUIntLE(0, 3);
    const type = (blockHeader >>> 1) & 3;
    if (type === 3) throw storageError('corrupt Zstandard session log: reserved block type');
    yield block;
    let remaining = type === 1 ? 1 : blockHeader >>> 3;
    while (remaining) {
      const length = Math.min(remaining, FIRST_FRAME_READ_CHUNK);
      yield await read(length);
      remaining -= length;
    }
    if (blockHeader & 1) break;
  }
  if (descriptor & 4) yield await read(4);
}

// Header-only discovery reads through the committed newline/first frame, with
// separate plain/compressed/decoded processing and cancellable I/O. maxChars is
// a test seam for the runtime JSON-string capacity, never a byte budget.
async function readSessionHeader(filePath, compression = compressionForArtifact(filePath), signal,
  { maxChars = bufferConstants.MAX_STRING_LENGTH, skipSession } = {}) {
  throwIfAborted(signal);
  const expectedVersion = parseSessionArtifactName(filePath)?.version;
  if (!['none', 'zstd'].includes(compression)) {
    throw storageError(`unsupported DeepSeek compression: ${compression}`);
  }
  if (compression === 'zstd') requireBuiltInZstd(filePath);
  const handle = await fsp.open(filePath, ARTIFACT_READ_FLAGS);
  let input;
  let decoded;
  let decoding;
  try {
    let text;
    if (compression === 'zstd') {
      input = Readable.from(firstFrameChunks(handle, signal));
      decoded = createZstdDecompress();
      // Forward source errors without relabeling an uncommitted frame as
      // decoder corruption; close both ends on cancellation or failure.
      const { pipeline } = require('node:stream/promises');
      decoding = pipeline(input, decoded, { signal });
      decoding.catch(() => {});
      text = await collectHeaderText(decoded, signal, maxChars);
      await decoding;
      if (!text.endsWith('\n') || text.indexOf('\n') !== text.length - 1) {
        throw storageError('corrupt Zstandard session log: first frame is not exactly one header line');
      }
    } else {
      text = await collectHeaderText(firstLineChunks(handle, signal), signal, maxChars);
    }
    throwIfAborted(signal);
    return parseHeaderLine(text, expectedVersion, skipSession);
  } catch (error) {
    throwIfAborted(signal);
    if (['ERR_STRING_TOO_LONG', 'ERR_BUFFER_TOO_LARGE', 'ENOMEM', 'ZSTD_error_memory_allocation'].includes(error?.code)
        || (error instanceof RangeError && error.message === 'Invalid string length')) {
      throw headerResourceError(error);
    }
    if (error?.code?.startsWith('ZSTD_') || error?.code?.startsWith('Z_')) {
      throw storageError('corrupt Zstandard session log: first frame failed validation', 'DEEPSEEK_STORAGE_INVALID', error);
    }
    throw error;
  } finally {
    input?.destroy();
    decoded?.destroy();
    if (decoding) await decoding.catch(() => {});
    await handle.close();
  }
}

// A successor or a SQLite import can supersede unchanged JSONL bytes.
// During admission a changed selection is busy, on readback it is stale.
async function isSelectedGeneration(filePath, signal, candidate) {
  let siblings;
  try {
    if (candidate) {
      await require('./deepseek-harness-sqlite').assertNotImported({
        sessionsRoot: candidate.sessionsRoot,
        sessionId: candidate.header.id,
        routingDigest: candidate.routingDigest,
        historyMayBeIncomplete: candidate.historyMayBeIncomplete,
        pendingClaims: candidate.pendingClaims,
      }, signal);
    }
    siblings = await fsp.readdir(path.dirname(filePath), { withFileTypes: true });
  } catch (error) {
    throwIfAborted(signal);
    // A route observed during admission can be moved aside again before
    // the final batch check. Never publish that omission as a deletion.
    if (candidate?.previouslyIndexedJsonl && error?.code === 'INDEXED_SOURCE_STALE') {
      throw Object.assign(busyError(), { sharedDatabase: true });
    }
    if (['ENOENT', 'ENOTDIR', 'INDEXED_SOURCE_STALE'].includes(error?.code)) return false;
    throw error;
  }
  throwIfAborted(signal);
  const candidates = siblings.filter((entry) => entry.isFile())
    .map((entry) => ({ name: entry.name, artifact: parseSessionArtifactName(entry.name) }))
    .filter((entry) => entry.artifact);
  const highestVersion = candidates.reduce((highest, entry) => Math.max(highest, entry.artifact.version), -1);
  const selected = candidates.filter((entry) => entry.artifact.version === highestVersion);
  return selected.length === 1 && selected[0].name === path.basename(filePath);
}

// A warm logical page can keep using the original Session after an append.
// Only a fully verified read can seed this per-revision check. Retain a
// digest, never transcript bytes or a reference to the source buffer.
const TAIL_BYTES = 4096;
const acceptedTails = new WeakMap();

function coversAcceptedBytes(stat, snapshot) {
  return stat.isFile() && String(stat.dev) === snapshot.fileIdentity.device
    && String(stat.ino) === snapshot.fileIdentity.inode
    && stat.size >= BigInt(snapshot.acceptedBytes);
}

async function verifyCachedArtifact(filePath, snapshot, signal) {
  throwIfAborted(signal);
  const { dependencySet, acceptedBytes } = snapshot;
  const before = await statRegularArtifact(filePath, { bigint: true });
  if (!coversAcceptedBytes(before, snapshot)) throw indexedSourceStaleError();
  const identity = fileIdentity(before);
  const tail = acceptedTails.get(dependencySet);
  if (sameFileIdentity(identity, snapshot.fileIdentity) || sameFileIdentity(identity, tail?.verified)) return;
  if (!tail) throw indexedSourceStaleError();

  // DSH can discard an uncommitted suffix before appending. Check the end
  // of the accepted prefix, not the current EOF. This catches rollbacks
  // affecting the tail without scanning a growing transcript on every page.
  const length = Math.min(acceptedBytes, TAIL_BYTES);
  const bytes = Buffer.allocUnsafe(length);
  const handle = await fsp.open(filePath, ARTIFACT_READ_FLAGS);
  try {
    if (!coversAcceptedBytes(await handle.stat({ bigint: true }), snapshot)) throw indexedSourceStaleError();
    for (let offset = 0; offset < length;) {
      throwIfAborted(signal);
      const { bytesRead } = await handle.read(bytes, offset, length - offset, acceptedBytes - length + offset);
      if (!bytesRead) throw indexedSourceStaleError();
      offset += bytesRead;
    }
  } finally { await handle.close(); }
  throwIfAborted(signal);
  if (hashBuffer(bytes) !== tail.digest) throw indexedSourceStaleError();
  const after = await statRegularArtifact(filePath, { bigint: true });
  if (!coversAcceptedBytes(after, snapshot)) throw indexedSourceStaleError();
  // Never certify a newer file state observed only after the read.
  if (sameFileIdentity(identity, fileIdentity(after))) tail.verified = identity;
}

// DeepSeek-owned accepted-snapshot read boundary. Indexing reads the current
// stable artifact without an accepted snapshot; every request-time read of an
// already Indexed/Materialized Session must pass the committed dependency
// evidence (file identity, accepted byte length, and accepted-prefix digest)
// before any physical record is exposed.
async function readCommittedArtifactPrefix(filePath, compression, signal, acceptedSnapshot = null) {
  throwIfAborted(signal);
  if (compression === 'per-row' && acceptedSnapshot?.sessionId) {
    return require('./deepseek-harness-sqlite').readSnapshot(filePath, acceptedSnapshot.sessionId, signal, acceptedSnapshot);
  }
  let stable;
  try {
    stable = await readStableFile(filePath, signal);
  } catch (error) {
    throwIfAborted(signal);
    if (acceptedSnapshot && ['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'SOURCE_ARTIFACT_UNREADABLE'].includes(error?.code)) {
      throw indexedSourceStaleError();
    }
    throw error;
  }
  let buffer = stable.buffer;
  if (acceptedSnapshot) {
    await require('./deepseek-harness-sqlite').assertNotImported(acceptedSnapshot, signal);
    const expectedIdentity = acceptedSnapshot.fileIdentity;
    const acceptedBytes = acceptedSnapshot.acceptedBytes;
    const digest = acceptedSnapshot.digest;
    if (!Number.isSafeInteger(acceptedBytes)
        || acceptedBytes < 0
        || typeof digest !== 'string'
        || !sameFileIdentity(expectedIdentity, stable.identity)
        || stable.buffer.length < acceptedBytes
        || hashBuffer(stable.buffer.subarray(0, acceptedBytes)) !== digest) {
      throw indexedSourceStaleError();
    }
    buffer = stable.buffer.subarray(0, acceptedBytes);
    if (!await isSelectedGeneration(filePath, signal)) throw indexedSourceStaleError();
    const { dependencySet } = acceptedSnapshot;
    if (dependencySet && !acceptedTails.has(dependencySet)) {
      acceptedTails.set(dependencySet, { digest: hashBuffer(buffer.subarray(-TAIL_BYTES)) });
    }
  }
  const prefix = committedArtifactPrefix(buffer, compression);
  return {
    prefix,
    buffer,
    fileIdentity: stable.identity,
    fullLength: stable.buffer.length,
  };
}

async function readPhysicalRecordText(filePath, compression, recordOrdinal, signal, acceptedSnapshot = null) {
  if (!Number.isSafeInteger(recordOrdinal) || recordOrdinal < 0) {
    throw storageError(`invalid DeepSeek storage record ordinal: ${recordOrdinal}`);
  }
  const { prefix } = await readCommittedArtifactPrefix(
    filePath,
    compression,
    signal,
    acceptedSnapshot,
  );
  const recordText = prefix.recordTexts[recordOrdinal];
  if (recordText === undefined) {
    throw storageError(`DeepSeek storage record ${recordOrdinal} is outside the committed prefix`);
  }
  return {
    recordText,
    committedBytes: prefix.committedBytes,
    torn: prefix.torn,
  };
}

// Structural packed-row reader. It validates the exact storage envelope and
// returns only scalar/range facts plus a reference to the existing member
// array; it never allocates one object per packed member. Indexing uses this
// path so packed rows stay packed.
function decodePackedStorageRecordFacts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const tag = value.type;
  if (tag !== 'text-chunks' && tag !== 'reasoning-chunks' && tag !== 'tool-call-chunks') {
    return null;
  }
  const malformed = (message) => storageError(`malformed ${tag} storage row: ${message}`);
  const exactKeys = (candidate, keys) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
    const own = Object.keys(candidate);
    return own.length === keys.length && keys.every((key) => Object.hasOwn(candidate, key));
  };
  if (!exactKeys(value, ['type', 'seq0', 'time0', 'data'])
      || !Number.isSafeInteger(value.seq0) || value.seq0 < 0
      || !Number.isSafeInteger(value.time0)) {
    throw malformed('envelope must be exactly {type, seq0, time0, data} with safe integers');
  }
  const data = value.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw malformed('data must be an object');
  const tool = tag === 'tool-call-chunks';
  const withName = tool && exactKeys(data, ['turn', 'step', 'index', 'id', 'name', 'dt', 'args']);
  const requiredDataKeys = tool
    ? ['turn', 'step', 'index', 'id', 'dt', 'args']
    : ['turn', 'step', 'index', 'dt', 'texts'];
  if (!exactKeys(data, requiredDataKeys) && !withName) {
    throw malformed(`data must be exactly {${requiredDataKeys.join(', ')}}${tool ? ' with optional name' : ''}`);
  }
  if (typeof data.turn !== 'number' || typeof data.step !== 'number' || typeof data.index !== 'number') {
    throw malformed('turn/step/index must be numbers');
  }
  const payloadKey = tool ? 'args' : 'texts';
  const members = data[payloadKey];
  if (!Array.isArray(members) || members.length === 0
      || members.some((entry) => typeof entry !== 'string')) {
    throw malformed(`${payloadKey} must be a non-empty string array`);
  }
  if (!Array.isArray(data.dt) || data.dt.length !== members.length - 1
      || data.dt.some((gap) => !Number.isSafeInteger(gap))) {
    throw malformed(`dt must contain exactly ${members.length - 1} safe integers`);
  }
  if (!Number.isSafeInteger(value.seq0 + members.length - 1)) {
    throw malformed('member seqs must stay safe integers');
  }
  let finalTime = value.time0;
  for (const gap of data.dt) {
    finalTime += gap;
    if (!Number.isSafeInteger(finalTime)) throw malformed('member times must stay safe integers');
  }
  return {
    type: tag,
    seq0: value.seq0,
    seqEnd: value.seq0 + members.length - 1,
    time0: value.time0,
    finalTime,
    memberCount: members.length,
    turn: data.turn,
    step: data.step,
    index: data.index,
    chunkKind: tag === 'text-chunks'
      ? 'text-delta'
      : (tag === 'reasoning-chunks' ? 'reasoning-delta' : 'tool-call-delta'),
    members,
    tool,
  };
}

// Lossless per-member decoder for targeted inspection paths only. Ordinary
// indexing/materialization must use decodePackedStorageRecordFacts instead so
// a packed row is never expanded into per-member SessionEvent objects.
function decodeStorageRecord(value, formatVersion = 0) {
  if (formatVersion !== 0) return [decodeSessionEventRecord(value, formatVersion)];
  const packed = decodePackedStorageRecordFacts(value);
  if (!packed) return [value];
  const { members, tool } = packed;
  const data = value.data;
  const events = [];
  let memberTime = packed.time0;
  for (let index = 0; index < members.length; index += 1) {
    if (index > 0) memberTime += data.dt[index - 1];
    const chunk = tool
      ? {
        type: 'tool-call-delta',
        index: data.index,
        id: data.id,
        ...(Object.hasOwn(data, 'name') ? { name: data.name } : {}),
        argumentsDelta: members[index],
      }
      : {
        type: packed.chunkKind,
        index: data.index,
        text: members[index],
      };
    events.push({
      type: 'assistant/chunk',
      seq: packed.seq0 + index,
      time: memberTime,
      data: { turn: data.turn, step: data.step, chunk },
    });
  }
  return events;
}

// The v4 codec retains one event per physical row. Decode only the compact
// source references; keep the physical object untouched for Raw traceability.
function assertNativeFormat4Syntax(event) {
  const invalid = (message) => storageError(`malformed format 4 event: ${message}`);
  const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
  const assertContent = (content) => {
    if (Array.isArray(content) && content.some((block) => object(block) && block.type === 'tool-result')) {
      throw invalid('content contains a retired tool-result wrapper');
    }
  };
  if (['tool/code-dispatch-start', 'tool/code-dispatch'].includes(event.type) && event.ignorable !== true) {
    throw invalid(`retired event type ${event.type}`);
  }
  const data = event.data;
  if (event.type === 'request/header') {
    if (!object(data) || !object(data.header) || Object.hasOwn(data.header, 'system')) {
      throw invalid('request/header requires a native header without retired header.system');
    }
  }
  if (!object(data)) {
    if (event.type === 'tool/result') throw invalid('tool/result requires message data');
    return;
  }
  // Visit declared message slots only. Tool arguments, metadata and arbitrary
  // extension payloads may legitimately contain historical-looking JSON.
  const messages = event.type === 'user/message' ? [data]
    : ['system/message', 'developer/message', 'assistant/message', 'tool/result'].includes(event.type) ? [data.message]
      : event.type === 'agent/inbox/spliced' ? data.inserted
        : event.type === 'session/title-llm-request' ? data.messages : [];
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (!object(message)) continue;
      if (message.source?.kind === 'plugin') throw invalid('message uses a retired plugin source wrapper');
      assertContent(message.content);
    }
  }
  if (event.type === 'team/message/queued') assertContent(data.message?.content);
  if (event.type === 'compaction/summary') {
    assertContent(data.summary);
    assertContent(data.rawOutput);
  }
  if (event.type === 'tool/ptc-dispatch') assertContent(data.content);
  if (['assistant/message', 'assistant/attempt'].includes(event.type) && Array.isArray(data.stream)) {
    for (const entry of data.stream) {
      if (entry?.type !== 'chunk') continue;
      if (entry.chunk?.type === 'block-end') assertContent([entry.chunk.block]);
      if (entry.chunk?.type === 'block-start' && entry.chunk.blockType === 'tool-result') {
        throw invalid('assistant stream uses a retired tool-result block');
      }
    }
  }
  if (event.type === 'tool/result') {
    const message = data.message;
    if (!object(message) || message.role !== 'tool'
        || typeof message.id !== 'string' || !message.id
        || typeof message.toolCallId !== 'string' || !message.toolCallId
        || message.source?.kind !== 'tool' || message.source.callId !== message.toolCallId
        || !Array.isArray(message.content)
        || (Object.hasOwn(message, 'isError') && typeof message.isError !== 'boolean')
        || (Object.hasOwn(data, 'error') && message.isError !== true)) {
      throw invalid('tool/result requires a native tool-role message with matching call identity and error state');
    }
  }
}

function decodeSessionEventRecord(value, formatVersion = 0) {
  if (formatVersion === 0) return value;
  if (formatVersion !== 4) {
    throw storageError(`DeepSeek session format version ${formatVersion} is unsupported`,
      'DEEPSEEK_FORMAT_VERSION_UNSUPPORTED');
  }
  const invalid = (message) => storageError(`malformed format 4 event: ${message}`);
  const count = (number) => Number.isSafeInteger(number) && number >= 0 && !Object.is(number, -0);
  const required = ['type', 'seq', 'time', 'data'];
  const keys = new Set([...required, 'ignorable', 'sourceEventSeqs', 'surfaceOp']);
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || required.some((key) => !Object.hasOwn(value, key))
      || Object.keys(value).some((key) => !keys.has(key))
      || typeof value.type !== 'string' || !count(value.seq) || !Number.isSafeInteger(value.time)
      || (Object.hasOwn(value, 'ignorable') && value.ignorable !== true)) {
    throw invalid('invalid physical envelope');
  }
  if (value.type === 'assistant/chunk') throw invalid('retired assistant/chunk row');
  if (Object.hasOwn(value, 'surfaceOp') && value.surfaceOp !== 'append') {
    const op = value.surfaceOp;
    if (!op || typeof op !== 'object' || Array.isArray(op)
        || Object.keys(op).length !== 3 || op.op !== 'replace'
        || !count(op.startSeq) || !count(op.endSeq)
        || op.startSeq >= value.seq || op.endSeq >= value.seq) {
      throw invalid('surface replacement requires earlier startSeq/endSeq bounds');
    }
  }
  assertNativeFormat4Syntax(value);
  if (!Object.hasOwn(value, 'sourceEventSeqs')) return value;
  if (!Array.isArray(value.sourceEventSeqs)) throw invalid('sourceEventSeqs must be an array');
  const hasRange = value.sourceEventSeqs.some(Array.isArray);
  const seen = hasRange ? null : new Set();
  let cardinality = 0;
  let previousEnd = -1;
  for (const entry of value.sourceEventSeqs) {
    let start;
    let end;
    if (!Array.isArray(entry)) {
      if (!count(entry) || entry >= value.seq) throw invalid('sourceEventSeqs must refer to earlier events');
      start = end = entry;
    } else {
      if (entry.length !== 2 || !entry.every(count)) throw invalid('sourceEventSeqs range must be a [start, end] pair');
      [start, end] = entry;
      if (start > end || end >= value.seq || end - start + 1 > value.seq - cardinality) {
        throw invalid('sourceEventSeqs range exceeds its event seq');
      }
    }
    if (hasRange && start <= previousEnd) throw invalid('sourceEventSeqs ranges must be strictly increasing');
    if (seen?.has(start)) throw invalid('sourceEventSeqs must contain unique earlier seqs');
    seen?.add(start);
    previousEnd = end;
    cardinality += end - start + 1;
  }
  // Keep the physical scalar/range representation. Admission and consumers
  // must scale with encoded entries, never allocate by range cardinality.
  return value;
}

// Exact set equality for already validated references. Scalar-only lists keep
// their original order (including v0); lists containing ranges are increasing.
// Cost is O(m + k log m) for m encoded entries and k expected references.
function sourceEventSeqsMatch(sourceEventSeqs, expected) {
  if (!Array.isArray(sourceEventSeqs) || !Array.isArray(expected)) return false;
  let size = 0;
  let hasRange = false;
  for (const entry of sourceEventSeqs) {
    if (Array.isArray(entry)) {
      size += entry[1] - entry[0] + 1;
      hasRange = true;
    } else size += 1;
  }
  if (size !== expected.length || new Set(expected).size !== expected.length) return false;
  if (!hasRange) {
    const sources = new Set(sourceEventSeqs);
    return expected.every(seq => sources.has(seq));
  }
  return expected.every(seq => {
    if (!Number.isSafeInteger(seq) || seq < 0 || Object.is(seq, -0)) return false;
    let low = 0;
    let high = sourceEventSeqs.length - 1;
    while (low <= high) {
      const middle = low + Math.floor((high - low) / 2);
      const entry = sourceEventSeqs[middle];
      const start = Array.isArray(entry) ? entry[0] : entry;
      const end = Array.isArray(entry) ? entry[1] : entry;
      if (seq < start) high = middle - 1;
      else if (seq > end) low = middle + 1;
      else return true;
    }
    return false;
  });
}

// Native v4 append results cite exactly the call's seq (DSH 687f282e,
// core/agent-loop/src/tool-calls.ts and core/session/src/repair.ts). Older
// records may omit coordinates or references. Compare only admitted rows.
function matchesFormat4ToolResult(callSeq, call, result) {
  const data = result.data;
  const sources = result.sourceEventSeqs;
  return callSeq < result.seq && result.surfaceOp === 'append'
    && data.error?.code !== 'TOOL_NOT_STARTED'
    && data.message.toolCallId === call.callId
    && (call.turn === undefined || data.turn === undefined || call.turn === data.turn)
    && (call.step === undefined || data.step === undefined || call.step === data.step)
    && (sources === undefined || (sources.length === 1 && sourceEventSeqsMatch(sources, [callSeq])));
}

// Only a competing call or receipt for the same instance makes an
// otherwise matched result ambiguous. Detail and native outcomes must agree.
function uniqueFormat4ToolResult(callSeq, call, result, records, boundary = 0) {
  if (!call?.callId || !matchesFormat4ToolResult(callSeq, call, result)) return false;
  for (const record of records) {
    if (record.seq < boundary) continue;
    if (record.type === 'tool/call' && record.seq !== callSeq && record.data
        && matchesFormat4ToolResult(record.seq, record.data, result)) return false;
    if (record.type === 'tool/result' && record.seq !== result.seq
        && matchesFormat4ToolResult(callSeq, call, record)) return false;
  }
  return true;
}

function inferDescriptorPayload(session) {
  const sourceFile = session?.sourceFile || '';
  const compression = sourceFile === require('./deepseek-harness-sqlite').SOURCE_FILE ? 'per-row'
    : String(sourceFile).endsWith('.jsonl.zstd')
    ? 'zstd'
    : (String(sourceFile).endsWith('.jsonl') ? 'none' : '');
  if (!sourceFile
      || !['zstd', 'none', 'per-row'].includes(compression)
      || !Number.isSafeInteger(session?.lineCount)
      || !Number.isSafeInteger(session?.bytes)) {
    return null;
  }
  return {
    sourceFile,
    compression,
    storageRecordCount: session.lineCount,
    acceptedBytes: session.bytes,
  };
}

function dependencyEvidenceForSession(index, session) {
  const indexedSession = index?.sessionsById?.get(session?.id);
  const descriptor = indexedSession?.materializationDescriptor;
  const dependencies = index?.materializationDependencies;
  if (descriptor?.payload && dependencies instanceof Map) {
    const dependencySet = dependencies.get(descriptor.dependencySetId);
    if (dependencySet) return { payload: descriptor.payload, dependencySet };
  }
  // Adapter-local recovery for the existing shared conformance runner, which
  // replaces Indexed Session identities with Materialized Session identities.
  // The materialization snapshot ID still binds the carried payload facts to
  // exactly one committed dependency set; no unverified current-artifact
  // fallback remains.
  const payload = inferDescriptorPayload(session);
  if (!payload || typeof session?.materializationSnapshotId !== 'string') return null;
  for (const candidate of dependencies instanceof Map ? dependencies.values() : []) {
    if (materializationSnapshotId(candidate, payload) === session.materializationSnapshotId) {
      return { payload, dependencySet: candidate };
    }
  }
  return null;
}

function acceptedEvidence(sessionsRoot, sessionId, dependencySet) {
  const entry = dependencySet.entries[0];
  return {
    sessionsRoot, sessionId, routingDigest: entry.evidence.routingDigest,
    historyMayBeIncomplete: entry.evidence.historyMayBeIncomplete,
    dependencySet,
    acceptedBytes: entry.acceptedBytes, digest: entry.digest, fileIdentity: entry.evidence.fileIdentity,
  };
}

// Resolve the one accepted-source snapshot that owns a Detail or Raw read.
// Callers feed the returned acceptedSnapshot back through
// readCommittedArtifactPrefix/readPhysicalRecordText; they never read the
// current artifact directly.
function materializationEvidenceForSession(index, session) {
  const resolved = dependencyEvidenceForSession(index, session);
  if (!resolved) return null;
  const { payload, dependencySet } = resolved;
  const entry = dependencySet?.entries?.[0];
  if (!entry
      || entry.role !== 'primary_transcript'
      || entry.kind !== 'file'
      || !entry.evidence?.fileIdentity) {
    return null;
  }
  const sessionsRoot = index?.sessionsRoot;
  if (typeof sessionsRoot !== 'string' || !sessionsRoot) return null;
  const target = path.resolve(sessionsRoot, payload.sourceFile);
  if (!isPathInsideOrSame(target, sessionsRoot)) throw indexedSourceStaleError();
  return {
    target,
    sourceFile: payload.sourceFile,
    compression: payload.compression,
    acceptedSnapshot: acceptedEvidence(sessionsRoot, session.sourceSessionId, dependencySet),
  };
}

module.exports = {
  verifyCachedArtifact,
  acceptedEvidence,
  DEEPSEEK_FORMAT_VERSION,
  DEEPSEEK_SUPPORTED_FORMAT_VERSIONS,
  DEEPSEEK_SOURCE_KIND,
  DEEPSEEK_STORAGE_LOCATOR_TYPE,
  STABLE_READ_MAX_ATTEMPTS,
  STABLE_READ_BUDGET_MS,
  busyError,
  committedArtifactPrefix,
  compressionForArtifact,
  decodePackedStorageRecordFacts,
  decodeSessionEventRecord,
  decodeStorageRecord,
  dependencySetId,
  fileIdentity,
  flattenBounded,
  hasBuiltInZstd,
  hashBuffer,
  hashPlainValue,
  indexedSourceStaleError,
  isSelectedGeneration,
  matchesFormat4ToolResult,
  uniqueFormat4ToolResult,
  materializationEvidenceForSession,
  materializationSnapshotId,
  parseHeaderLine,
  parseHeaderText,
  parseSessionArtifactName,
  readCommittedArtifactPrefix,
  readPhysicalRecordText,
  readSessionHeader,
  readStableFile,
  retainedLegacyPrefixMatches,
  safeIso,
  sameFileIdentity,
  scanZstdFrames,
  sourceEventSeqsMatch,
  statRegularArtifact,
  storageError,
  throwIfAborted,
  truncate,
};
