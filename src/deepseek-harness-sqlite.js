'use strict';

// DSH dsh-v0.3.0-rc.5, packages/session/session-persistence-sqlite:
// schema/v{2,3}.sql, codec.ts, persistence.ts and cold.ts. No DSH imports:
// opening through the writer could migrate JSONL, restore archives or repair the DB.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { setImmediate: yieldImmediate } = require('node:timers/promises');
const { zstdDecompressSync } = require('node:zlib');
const storage = require('./deepseek-harness-storage');
const { indexedReadError } = require('./source-access');
const { deepSeekSqliteError, sqliteFailureKind } = require('./sqlite-errors');
const { invalidLayout, statFile, databaseRevision, openSnapshot } = require('./deepseek-sqlite-snapshots');

const SOURCE_FILE = '.segments/sessions.sqlite';
const invalid = message => storage.storageError('DeepSeek SQLite: ' + message);
const hash = input => createHash('sha256').update(input).digest('hex');
const route = id => hash(id) + '.json';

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
    return { dir, identity: storage.fileIdentity(stat) };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

// DSH renames routes alongside the damaged database. A new live route
// and an old moved route can coexist after reimport. Never open either.
const directoryCache = new WeakMap();
async function routes(root, owner) {
  const { dir, identity } = await segmentDirectory(root) || {};
  const cached = directoryCache.get(owner);
  if (dir && cached && storage.sameFileIdentity(identity, cached.identity)) return cached;
  const result = { identity, claimed: new Set(), moved: new Set(), database: false };
  if (!dir) return result;
  for (const name of await fs.readdir(dir)) {
    if (name === 'sessions.sqlite') result.database = true;
    const match = /^([a-f0-9]{64}\.json)(\.unreadable-.+)?$/.exec(name);
    if (match) (match[2] ? result.moved : result.claimed).add(match[1]);
  }
  directoryCache.set(owner, result);
  return result;
}

// Restrict degraded reads to actual database or schema failures. In particular,
// the generic STORAGE_INVALID mapping is not evidence of permanent damage.
function isCatalogDamage(error) {
  const kind = sqliteFailureKind(error);
  return kind === 'corrupt' || kind === 'notDatabase'
    || (error.code === 'ERR_SQLITE_ERROR' && error.errcode === 1);
}

function catalogError(error) {
  if (isCatalogDamage(error)) return deepSeekSqliteError(error);
  throw deepSeekSqliteError(error);
}

// Read ownership independently of headers and events. A broken event page
// must not hide the claims or readable histories of other Sessions. Unknown
// schemas can supply positive claims, never proof that an ID is absent.
function ownership(snapshot, signal) {
  if (snapshot.routing) return snapshot.routing;
  const { db } = snapshot;
  const ids = new Set();
  let issue = snapshot.issue;
  if (db) {
    try {
      // Never run a view supplied by an unfamiliar schema as an ID probe.
      const table = db.prepare("PRAGMA main.table_list('sessions')").get();
      if (table?.type !== 'table') issue ||= invalid('missing Sessions table');
      else {
        const select = db.prepare('SELECT session_id FROM main.sessions ORDER BY session_id');
        select.setReadBigInts(true);
        for (const row of select.iterate()) {
          storage.throwIfAborted(signal);
          if (typeof row.session_id === 'string') ids.add(row.session_id);
          else issue ||= invalid('invalid session ID');
        }
      }
    } catch (error) {
      storage.throwIfAborted(signal);
      const failure = catalogError(error);
      issue ||= failure;
    }
  }
  return snapshot.routing = { ids, issue };
}

function collectSqliteSessions(catalog, snapshot, ids, signal, report) {
  const { db, file } = snapshot;
  // Point lookups isolate a failed statement to its Session. An iterator
  // joining every header to events would terminate at the first bad page.
  let select;
  try {
    select = db.prepare(`SELECT session_id, header, inherited_count,
      (SELECT time FROM events WHERE segment_id=n.head_segment_id ORDER BY seq DESC LIMIT 1) AS last_time
      FROM sessions n WHERE session_id=?`);
    select.setReadBigInts(true);
  } catch (error) {
    return catalogError(error);
  }
  let issue;
  for (const id of ids) {
    storage.throwIfAborted(signal);
    let row;
    try { row = select.get(id); }
    catch (error) {
      const failure = catalogError(error);
      issue ||= failure;
      continue;
    }
    try {
      if (!row) throw invalid('missing Session header');
      const header = checkedHeader({ ...row, inherited_count: Number(row.inherited_count) });
      const mtime = row.last_time === null ? header.createdAt : Number(row.last_time);
      catalog.sessions.push({ header, filePath: file, relFile: SOURCE_FILE, snapshot, mtime, bytes: 0 });
    } catch (error) { report(error); }
  }
  return issue;
}

async function withCatalog(root, signal, onDiagnostic, consume) {
  const file = path.join(root, SOURCE_FILE);
  let markers;
  const catalog = {
    sessions: [],
    owns: id => Boolean(markers?.claimed.size && markers.claimed.has(route(id))),
    moved: id => Boolean(markers?.moved.size && markers.moved.has(route(id))),
  };
  const report = error => {
    storage.throwIfAborted(signal);
    onDiagnostic?.({ code: error.code?.startsWith('DEEPSEEK_') ? error.code : 'DEEPSEEK_STORAGE_INVALID',
      path: file, message: error.code?.startsWith('DEEPSEEK_') ? error.message : 'Invalid DeepSeek SQLite storage' });
  };
  let lease;
  try {
    try {
      markers = await routes(root, catalog);
      if (markers.database) {
        lease = await openSnapshot(file, signal);
        const { snapshot } = lease;
        // A recovery may have moved the markers while we copied the DB.
        markers = await routes(root, catalog);
        const { claimed } = markers;
        const { ids, issue } = ownership(snapshot, signal);
        catalog.routingDigest = snapshot.routingDigest;
        catalog.unverified = Boolean(issue);
        catalog.issue = issue;
        for (const id of ids) claimed.add(route(id));
        if (!snapshot.issue && ids.size) {
          const damage = collectSqliteSessions(catalog, snapshot, ids, signal, report);
          catalog.issue ||= damage;
        }
        if (!issue && claimed.size > ids.size) report(invalid('routing record has no matching Session'));
      } else if (markers.claimed.size) catalog.issue = invalid('routing records exist but the database is missing');
    } catch (error) {
      storage.throwIfAborted(signal);
      // The very first probe descends into the source root, even in a
      // JSONL-only home. Keep access failures operational during refresh.
      if (!markers && sqliteFailureKind(error) === 'permission') {
        try { await fs.access(root, fs.constants.R_OK | fs.constants.X_OK); }
        catch (cause) {
          if (sqliteFailureKind(cause) === 'permission') {
            throw Object.assign(new Error('Cannot read the DeepSeek sessions root. Check access permissions.', { cause }),
              { code: 'SOURCE_ROOT_UNREADABLE', statusCode: 403 });
          }
        }
      }
      if (!error.layoutDigest) throw deepSeekSqliteError(error);
      catalog.routingDigest = error.layoutDigest;
      catalog.unverified = true;
      catalog.issue = error;
    }
    if (catalog.issue) report(catalog.issue);
    if (catalog.unverified) catalog.pendingClaims = new Set();
    if (lease && !catalog.sessions.length) {
      // No reader needs this transaction pinned for parsing. A later WAL
      // revision can refresh the same private main copy immediately.
      await lease.release();
      lease = null;
    }
    const result = await consume(catalog);
    if (catalog.pendingClaims?.size) await verifyPendingClaims(root, file, catalog, signal);
    return result;
  } finally {
    await lease?.release();
  }
}

// A future writer may append or checkpoint between every two JSONL reads.
// Check all unverified admissions once more against one fresh revision. A
// positive claim invalidates the in-progress build, never the last good one.
async function verifyPendingClaims(root, file, { pendingClaims, routingDigest }, signal) {
  let lease;
  try {
    storage.throwIfAborted(signal);
    const { dir } = await segmentDirectory(root) || {};
    if (!dir) return;
    const names = new Set(await fs.readdir(dir));
    for (const id of pendingClaims) if (names.has(route(id))) throw storage.busyError();
    const revision = await databaseRevision(file);
    if (!revision || revision.key === routingDigest) return;
    lease = await openSnapshot(file, signal);
    const { ids } = ownership(lease.snapshot, signal);
    for (const id of pendingClaims) if (ids.has(id)) throw storage.busyError();
  } catch (error) {
    storage.throwIfAborted(signal);
    if (error.layoutDigest === routingDigest && routingDigest) return;
    throw deepSeekSqliteError(error);
  } finally { await lease?.release(); }
}

// A read can discover damage after a healthy index was published. Keep
// that observation with the exact revision's dependency, outside the
// immutable evidence and the materialized-session cache.
const unverifiedReads = new WeakSet();

async function changedClaims(file, routingDigest, signal) {
  const revision = await databaseRevision(file);
  if (!revision || revision.key === routingDigest) return {};
  const lease = await openSnapshot(file, signal);
  try { return ownership(lease.snapshot, signal); }
  finally { await lease.release(); }
}

async function assertNotImported({
  sessionsRoot, sessionId, routingDigest, historyMayBeIncomplete, pendingClaims, dependencySet,
}, signal) {
  if (!sessionsRoot || !sessionId) return;
  try {
    const { dir } = await segmentDirectory(sessionsRoot) || {};
    if (!dir) return;
    const marker = await fs.lstat(path.join(dir, route(sessionId))).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (marker) throw storage.indexedSourceStaleError();
    if (pendingClaims) {
      pendingClaims.add(sessionId);
      return;
    }
    const file = path.join(sessionsRoot, SOURCE_FILE);
    // If SQLite was unavailable during admission, a newly available runtime
    // may detect a claim even though the files have not changed.
    const { ids, issue } = await changedClaims(file, historyMayBeIncomplete ? undefined : routingDigest, signal);
    if (ids?.has(sessionId)) throw storage.indexedSourceStaleError();
    if (issue && dependencySet) unverifiedReads.add(dependencySet);
    else if (issue && !historyMayBeIncomplete) throw issue;
  } catch (error) {
    storage.throwIfAborted(signal);
    if (error.layoutDigest) {
      if (dependencySet) unverifiedReads.add(dependencySet);
      if (error.layoutDigest === routingDigest || historyMayBeIncomplete || dependencySet) return;
      throw storage.indexedSourceStaleError();
    }
    if (error.code === 'INDEXED_SOURCE_STALE') throw error;
    // Never report a shared routing failure as one bad JSONL artifact or
    // mutate the failure cached with this revision.
    const failure = deepSeekSqliteError(error);
    throw Object.assign(new Error(failure.message, { cause: failure }), {
      code: failure.code, statusCode: failure.statusCode, retryAfterSeconds: failure.retryAfterSeconds, sharedDatabase: true,
    });
  }
}

// Search is over the committed index. Probe current routing once per
// response, without materializing every matching transcript or requiring
// that the live source be online to search the last good index.
async function historyWarningsForIndex(index, signal) {
  const first = index.sessions.find(s => s.sourceFile !== SOURCE_FILE);
  const evidence = first && storage.materializationEvidenceForSession(index, first).acceptedSnapshot;
  let markers, ids, issue;
  try {
    markers = await routes(index.sessionsRoot, index);
    if (evidence && markers.database) {
      ({ ids, issue } = await changedClaims(path.join(index.sessionsRoot, SOURCE_FILE),
        evidence.historyMayBeIncomplete ? undefined : evidence.routingDigest, signal));
    }
  } catch (error) {
    storage.throwIfAborted(signal);
    issue = error;
  }
  return session => {
    if (!session) return false;
    if (session.historyMayBeIncomplete || markers?.moved.has(route(session.sourceSessionId))) return true;
    if (session.sourceFile === SOURCE_FILE) return false;
    const dependency = index.materializationDependencies.get(session.materializationDescriptor.dependencySetId);
    return Boolean(issue || unverifiedReads.has(dependency) || ids?.has(session.sourceSessionId)
      || markers?.claimed.has(route(session.sourceSessionId)));
  };
}

// Even a cached timeline must not bypass a newly committed import.
// An uncertain owner warrants a warning, not a different append policy.
async function verifySessionRead(index, session, signal) {
  const { target, acceptedSnapshot } = storage.materializationEvidenceForSession(index, session);
  if (session.sourceFile !== SOURCE_FILE) {
    try {
      await storage.verifyCachedArtifact(target, acceptedSnapshot, signal);
      if (!await storage.isSelectedGeneration(target, signal)) throw storage.indexedSourceStaleError();
    } catch (error) {
      storage.throwIfAborted(signal);
      if (error.code === 'SOURCE_ARTIFACT_UNREADABLE') throw storage.indexedSourceStaleError();
      // This Session is a JSONL file, so advice about the database would not help.
      throw indexedReadError(error);
    }
    await assertNotImported(acceptedSnapshot, signal);
  }
  if (session.historyMayBeIncomplete || unverifiedReads.has(acceptedSnapshot.dependencySet)) return true;
  try {
    const markers = await routes(index.sessionsRoot, index);
    return markers.moved.has(route(session.sourceSessionId));
  } catch (error) {
    storage.throwIfAborted(signal);
    if (error.layoutDigest) return true;
    throw deepSeekSqliteError(error);
  }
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
  let bytes;
  try {
    if (!(await fs.lstat(dir)).isDirectory()) throw invalid('invalid archive directory');
    const stat = await statFile(file);
    if (!stat) return null;
    if (stat.size !== String(locator.bytes)) throw invalid('cold archive length mismatch');
    bytes = await fs.readFile(file, { signal });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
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
    const parsed = JSON.parse(text);
    const { data, ...stored } = parsed;
    if (data === undefined || !isDeepStrictEqual(stored, envelope)) throw invalid('archive event mismatch');
    // rc.5 puts data before optional envelope fields in an archive. Rebuild
    // the same row as the inline reader, only for lossless round trips.
    return JSON.stringify(parsed) === text ? JSON.stringify({ ...envelope, data }) : text;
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

// DSH restores inline events and deletes their locator in one commit, then
// unlinks the archive. Retry only that Session, never the rest of the catalog.
async function readRestoredSession({ file, identity }, row, signal) {
  storage.throwIfAborted(signal);
  if (!await segmentDirectory(path.dirname(path.dirname(file)))) throw invalid('missing cold archive');
  const lease = await openSnapshot(file, signal);
  try {
    const { snapshot } = lease;
    if (snapshot.issue || snapshot.version !== 3 || snapshot.identity.device !== identity.device
        || snapshot.identity.inode !== identity.inode) throw invalid('missing cold archive');
    return await readSession(snapshot, row.session_id, signal, row);
  } finally { await lease.release(); }
}

async function readSession(snapshot, id, signal, coldRow) {
  const { db, identity, version } = snapshot;
  const row = db.prepare(`SELECT n.session_id,n.header,n.inherited_count,n.head_segment_id,h.base_seq,h.segment_uuid,
    COALESCE((SELECT max(seq)+1 FROM events WHERE segment_id=n.head_segment_id), h.base_seq) AS event_count
    FROM sessions n JOIN segments h ON h.segment_id=n.head_segment_id WHERE n.session_id=?`).get(id);
  if (!row) throw invalid('missing Session or head Segment');
  const header = checkedHeader(row);
  const locator = version === 3 && db.prepare('SELECT * FROM cold_segments WHERE segment_id=?').get(row.head_segment_id);
  // A different Session must not inherit the original project selection.
  // A locator still present after the retry means the archive really is missing.
  if (coldRow && (locator || row.header !== coldRow.header || row.inherited_count !== coldRow.inherited_count
      || row.head_segment_id !== coldRow.head_segment_id || row.segment_uuid !== coldRow.segment_uuid
      || row.base_seq !== coldRow.base_seq || row.event_count < coldRow.event_count)) {
    throw invalid('missing cold archive or changed Session');
  }
  const archived = locator && await readArchive(snapshot, row, header, locator, signal);
  if (locator && !archived) return readRestoredSession(snapshot, row, signal);
  const ranges = segmentRanges(db, row.head_segment_id, row.event_count);
  const events = db.prepare(`SELECT event_no,seq,type,time,surface_op,source_seqs,ignorable,codec,data
    FROM events WHERE segment_id=? AND seq>=? AND seq<? ORDER BY seq`);
  const recordTexts = [row.header];
  // The archive locator and codec can change without changing the event.
  // Keep the actual header, segment lineage, event identities and contents.
  const digest = createHash('sha256').update(JSON.stringify([row, ranges]));
  let committedBytes = Buffer.byteLength(row.header);
  for (const { id, start, end } of ranges) {
    for (const event of events.iterate(id, start, end)) {
      if (recordTexts.length % 256 === 0) await yieldImmediate(undefined, { signal });
      storage.throwIfAborted(signal);
      if (event.seq !== recordTexts.length - 1) throw invalid('non-contiguous Session history');
      const text = eventText(event, archived);
      digest.update(JSON.stringify(event.event_no)).update(text);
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
  let lease;
  try {
    if (!snapshot) {
      if (!await segmentDirectory(path.dirname(path.dirname(file))) || !await statFile(file)) {
        throw storage.indexedSourceStaleError();
      }
      lease = await openSnapshot(file, signal);
      if (lease.snapshot.issue) throw lease.snapshot.issue;
    }
    const result = await readSession(snapshot || lease.snapshot, id, signal);
    if (accepted && (accepted.digest !== result.digest || accepted.acceptedBytes !== result.prefix.committedBytes
        || accepted.fileIdentity.device !== result.fileIdentity.device || accepted.fileIdentity.inode !== result.fileIdentity.inode)) {
      throw storage.indexedSourceStaleError();
    }
    return result;
  } catch (error) {
    storage.throwIfAborted(signal);
    const failure = deepSeekSqliteError(error);
    // SQL statements share the catalog snapshot. An operational failure
    // there affects the scan, unlike a missing individual archive file.
    if (snapshot && isCatalogDamage(error)) failure.databaseDamage = true;
    else if (snapshot && (error.code === 'ERR_SQLITE_ERROR'
        || ['busy', 'permission', 'io', 'full'].includes(sqliteFailureKind(error)))) failure.sharedDatabase = true;
    if (accepted && (error.layoutDigest || (lease && (failure.code === 'DEEPSEEK_STORAGE_INVALID'
        || error.code === 'ENOENT' || error.code === 'ENOTDIR')))) throw storage.indexedSourceStaleError();
    throw failure;
  } finally { await lease?.release(); }
}

module.exports = { SOURCE_FILE, withCatalog, readSnapshot, assertNotImported, historyWarningsForIndex, verifySessionRead };
