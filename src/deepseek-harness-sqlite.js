'use strict';

// DSH dsh-v0.3.0-rc.5, packages/session/session-persistence-sqlite:
// schema/v{2,3}.sql, codec.ts, persistence.ts and cold.ts. No DSH imports:
// opening through the writer could migrate JSONL, restore archives or repair the DB.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { isDeepStrictEqual } = require('node:util');
const { setImmediate: yieldImmediate } = require('node:timers/promises');
const { zstdDecompressSync } = require('node:zlib');
const storage = require('./deepseek-harness-storage');

const SOURCE_FILE = '.segments/sessions.sqlite';
const invalid = message => storage.storageError('DeepSeek SQLite: ' + message);
const hash = input => createHash('sha256').update(input).digest('hex');
const route = id => hash(id) + '.json';

// A malformed path can coexist with independent JSONL Sessions. Bind reads
// to that exact layout without following links or trusting a replacement.
function invalidLayout(file, stat) {
  const error = invalid('unexpected file type for ' + path.basename(file));
  error.layoutDigest = revision([file, storage.fileIdentity(stat)]);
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

const databaseStats = file => Promise.all([statFile(file), statFile(file + '-wal')]);
const revision = stats => hash(JSON.stringify(stats));

// SQLite can create or update -shm even on a read-only WAL connection. Only
// open a private copy of a stable database + WAL pair. Never copy the shm
// index. SQLite rebuilds it from committed WAL frames in the private directory.
async function openSnapshot(file, signal) {
  const { DatabaseSync } = require('node:sqlite');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-dsh-'));
  const copy = path.join(dir, 'sessions.sqlite');
  let db;
  async function close() {
    try { db?.close(); } finally { await fs.rm(dir, { recursive: true, force: true }); }
  }
  const start = performance.now();
  try {
    for (let attempt = 0; attempt < storage.STABLE_READ_MAX_ATTEMPTS; attempt++) {
      if (attempt && performance.now() - start >= storage.STABLE_READ_BUDGET_MS) break;
      storage.throwIfAborted(signal);
      const before = await databaseStats(file);
      if (!before[0]) throw invalid('missing database');
      try {
        await fs.copyFile(file, copy, fs.constants.COPYFILE_FICLONE);
        if (before[1]) await fs.copyFile(file + '-wal', copy + '-wal', fs.constants.COPYFILE_FICLONE);
        else await fs.rm(copy + '-wal', { force: true });
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (!isDeepStrictEqual(await databaseStats(file), before)) continue;
      storage.throwIfAborted(signal);
      db = new DatabaseSync(copy, { readOnly: true, allowExtension: false });
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN');
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (db.prepare('PRAGMA application_id').get().application_id !== 1146310723 || ![2, 3].includes(version)) {
        throw invalid('unsupported database identity or schema (expected Segment schema 2 or 3)');
      }
      return { db, version, file, identity: before[0], routingDigest: revision(before), close };
    }
    throw storage.busyError();
  } catch (error) {
    await close();
    throw error;
  }
}

function logicalHeader(text) {
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.hasOwn(value, 'type')) {
    throw invalid('invalid logical header');
  }
  return storage.parseHeaderText(JSON.stringify({ type: 'session', delegationDepth: 0, ...value }), 4);
}

function checkedHeader(row) {
  const header = logicalHeader(row.header);
  if (header.id !== row.session_id || !Number.isSafeInteger(row.inherited_count) || row.inherited_count < 0
      || (!header.isSeeded && row.inherited_count !== 0)) throw invalid('header identity or inheritance mismatch');
  return header;
}

async function segmentDirectory(root) {
  const dir = path.join(root, '.segments');
  try {
    const stat = await fs.lstat(dir, { bigint: true });
    if (!stat.isDirectory()) throw invalidLayout(dir, stat);
    return dir;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

// Route files are identity claims, never paths to follow. Even a damaged
// imported Session must not resurrect its older JSONL copy.
async function withCatalog(root, signal, onDiagnostic, consume) {
  const file = path.join(root, SOURCE_FILE);
  const claimed = new Set();
  const catalog = { sessions: [], owns: id => claimed.size > 0 && claimed.has(route(id)) };
  const report = error => {
    storage.throwIfAborted(signal);
    onDiagnostic?.({ code: error.code?.startsWith('DEEPSEEK_') ? error.code : 'DEEPSEEK_STORAGE_INVALID',
      path: file, message: error.code?.startsWith('DEEPSEEK_') ? error.message : 'Invalid DeepSeek SQLite storage' });
  };
  let snapshot;
  try {
    try {
      const dir = await segmentDirectory(root);
      if (dir) {
        const names = await fs.readdir(dir);
        for (const name of names) if (/^[a-f0-9]{64}\.json$/.test(name)) claimed.add(name);
        if (names.includes('sessions.sqlite')) {
          // Bind independent JSONL reads to the catalog observed at indexing,
          // even if this database is unreadable and only route markers survive.
          catalog.routingDigest = revision(await databaseStats(file));
          snapshot = await openSnapshot(file, signal);
          catalog.routingDigest = snapshot.routingDigest;
          const rows = snapshot.db.prepare(`SELECT session_id, header, inherited_count,
            (SELECT time FROM events WHERE segment_id=n.head_segment_id ORDER BY seq DESC LIMIT 1) AS last_time
            FROM sessions n ORDER BY session_id`);
          // Reject out-of-range values per Session instead of aborting the iterator.
          rows.setReadBigInts(true);
          for (const row of rows.iterate()) {
            storage.throwIfAborted(signal);
            if (typeof row.session_id !== 'string') { report(invalid('invalid session ID')); continue; }
            claimed.add(route(row.session_id));
            try {
              const header = checkedHeader({ ...row, inherited_count: Number(row.inherited_count) });
              const mtime = row.last_time === null ? header.createdAt : Number(row.last_time);
              catalog.sessions.push({ header, filePath: file, relFile: SOURCE_FILE, snapshot, mtime, bytes: 0 });
            } catch (error) { report(error); }
          }
          if (claimed.size > snapshot.db.prepare('SELECT count(*) AS n FROM sessions').get().n) {
            report(invalid('routing record has no matching Session'));
          }
        } else if (claimed.size) report(invalid('routing records exist but the database is missing'));
      }
    } catch (error) {
      if (error.layoutDigest) catalog.routingDigest = error.layoutDigest;
      report(error);
    }
    return await consume(catalog);
  } finally {
    await snapshot?.close();
  }
}

async function assertNotImported({ sessionsRoot, sessionId, routingDigest }, signal) {
  if (!sessionsRoot || !sessionId) return;
  let snapshot;
  try {
    const dir = await segmentDirectory(sessionsRoot);
    if (!dir) return;
    if (await statFile(path.join(dir, route(sessionId)))) throw storage.indexedSourceStaleError();
    const file = path.join(sessionsRoot, SOURCE_FILE);
    const stats = await databaseStats(file);
    if (!stats[0] || revision(stats) === routingDigest) return;
    snapshot = await openSnapshot(file, signal);
    if (snapshot.db.prepare('SELECT 1 FROM sessions WHERE session_id=?').get(sessionId)) throw storage.indexedSourceStaleError();
  } catch (error) {
    storage.throwIfAborted(signal);
    if (error.code === 'DEEPSEEK_SOURCE_BUSY') throw error;
    if (error.layoutDigest && error.layoutDigest === routingDigest) return;
    throw storage.indexedSourceStaleError();
  } finally { await snapshot?.close(); }
}

function decompress(data, limit) {
  if (!storage.hasBuiltInZstd()) {
    throw storage.storageError('DeepSeek SQLite needs built-in Zstandard support', 'DEEPSEEK_ZSTD_UNAVAILABLE');
  }
  return zstdDecompressSync(data, { maxOutputLength: limit }).toString('utf8');
}

async function readArchive(snapshot, row, header, locator, signal) {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(locator.archive)
      || !Number.isSafeInteger(locator.bytes) || locator.bytes < 1 || locator.bytes > 269484032) {
    throw invalid('invalid cold archive locator');
  }
  const dir = snapshot.file + '.cold';
  const file = path.join(dir, locator.archive + '.jsonl.zst');
  if (!(await fs.lstat(dir)).isDirectory() || (await statFile(file))?.size !== String(locator.bytes)) {
    throw invalid('missing archive or length mismatch');
  }
  const bytes = await fs.readFile(file, { signal });
  if (bytes.length !== locator.bytes || hash(bytes) !== locator.sha256) throw invalid('cold archive checksum mismatch');
  const lines = decompress(bytes, 256 * 1024 * 1024).split('\n');
  if (lines.pop() !== '') throw invalid('incomplete cold archive');
  const { inheritedEventCount = 0, ...meta } = JSON.parse(lines[0]);
  if (inheritedEventCount !== row.inherited_count || !isDeepStrictEqual(logicalHeader(JSON.stringify(meta)), header)) {
    throw invalid('cold archive does not match Session metadata');
  }
  return lines;
}

function eventText(row, archived) {
  const envelope = { type: row.type, seq: row.seq, time: row.time };
  if (row.ignorable !== null) {
    if (row.ignorable !== 1) throw invalid('invalid ignorable flag');
    envelope.ignorable = true;
  }
  if (row.surface_op !== null) envelope.surfaceOp = row.surface_op === 'append' ? 'append' : JSON.parse(row.surface_op);
  if (row.source_seqs !== null) {
    const refs = JSON.parse(row.source_seqs);
    if (!Array.isArray(refs) || refs.some(Array.isArray)) throw invalid('invalid source sequences');
    envelope.sourceEventSeqs = refs;
  }
  if (archived) {
    if (row.codec !== 254 || !(row.data instanceof Uint8Array) || row.data.length) throw invalid('invalid archived payload');
    const text = archived[row.seq + 1];
    const { data, ...stored } = JSON.parse(text);
    if (data === undefined || !isDeepStrictEqual(stored, envelope)) throw invalid('archive event mismatch');
    return text;
  }
  let data;
  if (row.codec === 0 && typeof row.data === 'string') data = row.data;
  else if (row.codec === 1 && row.data instanceof Uint8Array) data = decompress(row.data, 512 * 1024 * 1024);
  else throw invalid('unsupported or unreadable event payload');
  // Keep the stored JSON value verbatim (including large integer literals).
  JSON.parse(data);
  return JSON.stringify(envelope).slice(0, -1) + ',"data":' + data + '}';
}

// Walk the authoritative parent chain, as in SqliteStore.read. The cached
// segment_paths index is not proof of ancestry. Each child's base is the
// exclusive cut in its parent, even when that parent has since appended.
function segmentRanges(db, head, end) {
  const select = db.prepare('SELECT base_seq,parent_id,segment_uuid FROM segments WHERE segment_id=?');
  const visited = new Set();
  const ranges = [];
  for (let id = head; ; ) {
    const segment = select.get(id);
    if (!segment || visited.has(id) || !Number.isSafeInteger(segment.base_seq)
        || segment.base_seq < 0 || segment.base_seq > end) throw invalid('invalid Segment chain');
    visited.add(id);
    ranges.push({ id, uuid: segment.segment_uuid, start: segment.base_seq, end });
    if (segment.parent_id === null) {
      if (segment.base_seq !== 0) throw invalid('missing parent Segment');
      return ranges.reverse();
    }
    end = segment.base_seq;
    id = segment.parent_id;
  }
}

async function readSession(snapshot, id, signal) {
  const { db, identity, version } = snapshot;
  const row = db.prepare(`SELECT n.session_id,n.header,n.inherited_count,n.head_segment_id,h.base_seq,h.segment_uuid,
    COALESCE((SELECT max(seq)+1 FROM events WHERE segment_id=n.head_segment_id), h.base_seq) AS event_count
    FROM sessions n JOIN segments h ON h.segment_id=n.head_segment_id WHERE n.session_id=?`).get(id);
  if (!row) throw invalid('missing Session or head Segment');
  const header = checkedHeader(row);
  const locator = version === 3 && db.prepare('SELECT * FROM cold_segments WHERE segment_id=?').get(row.head_segment_id);
  const archived = locator && await readArchive(snapshot, row, header, locator, signal);
  const ranges = segmentRanges(db, row.head_segment_id, row.event_count);
  const events = db.prepare(`SELECT event_no,seq,type,time,surface_op,source_seqs,ignorable,codec,data
    FROM events WHERE segment_id=? AND seq>=? AND seq<? ORDER BY seq`);
  const recordTexts = [row.header];
  const digest = createHash('sha256').update(JSON.stringify([row, ranges, locator]));
  let committedBytes = Buffer.byteLength(row.header);
  for (const { id, start, end } of ranges) {
    for (const event of events.iterate(id, start, end)) {
      if (recordTexts.length % 256 === 0) await yieldImmediate(undefined, { signal });
      storage.throwIfAborted(signal);
      if (event.seq !== recordTexts.length - 1) throw invalid('non-contiguous Session history');
      const text = eventText(event, archived);
      digest.update(JSON.stringify([event.event_no, event.codec])).update(text);
      committedBytes += Buffer.byteLength(text);
      recordTexts.push(text);
    }
    if (recordTexts.length !== end + 1) throw invalid('incomplete Segment');
  }
  if (archived && archived.length !== recordTexts.length) throw invalid('incomplete cold archive');
  return { prefix: { recordTexts, committedBytes, torn: false }, header, inheritedCount: row.inherited_count,
    digest: digest.digest('base64url'), fileIdentity: identity };
}

async function readSnapshot(file, id, signal, accepted, snapshot) {
  storage.throwIfAborted(signal);
  let owned;
  try {
    if (!snapshot) {
      if (!await segmentDirectory(path.dirname(path.dirname(file)))) throw invalid('missing Segment directory');
      owned = await openSnapshot(file, signal);
    }
    const result = await readSession(snapshot || owned, id, signal);
    if (accepted && (accepted.digest !== result.digest || accepted.acceptedBytes !== result.prefix.committedBytes
        || accepted.fileIdentity.device !== result.fileIdentity.device || accepted.fileIdentity.inode !== result.fileIdentity.inode)) {
      throw storage.indexedSourceStaleError();
    }
    return result;
  } catch (error) {
    storage.throwIfAborted(signal);
    if (error.code === 'DEEPSEEK_SOURCE_BUSY') throw error;
    if (accepted) throw storage.indexedSourceStaleError();
    if (error.code?.startsWith('DEEPSEEK_')) throw error;
    throw invalid('cannot decode Session records');
  } finally { await owned?.close(); }
}

module.exports = { SOURCE_FILE, withCatalog, readSnapshot, assertNotImported };
