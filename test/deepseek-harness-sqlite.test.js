'use strict';

// Minimized synthetic equivalents of DSH 42235f12's schema/v{2,3}.sql,
// codec.ts and cold.ts. No DSH runtime or exported Session is needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { appendFileSync, writeFileSync } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { zstdCompressSync } = require('node:zlib');
const { buildDeepSeekIndex, discoverDeepSeekProjects, deepSeekAdapter, readDeepSeekRawRecord } = require('../src/deepseek-harness');
const { buildEventDetailForSession, materializeSessionForIndex, validateIndexOwnershipForCommit } = require('../src/source-adapters');

const sha = value => createHash('sha256').update(value).digest('hex');
const user = (seq, text) => ({
  type: 'user/message', seq, time: 1234 + seq, surfaceOp: 'append',
  data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
});

async function fixture(t, version = 3) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-dsh-db-'));
  const repoRoot = path.join(root, 'repo');
  const sourceHome = path.join(root, 'sessions');
  const dir = path.join(sourceHome, '.segments');
  const file = path.join(dir, 'sessions.sqlite');
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(repoRoot);
  const db = new DatabaseSync(file);
  t.after(async () => {
    if (db.isOpen) db.close();
    await fs.rm(root, { force: true, recursive: true });
  });
  db.exec(`PRAGMA application_id=1146310723; PRAGMA user_version=${version}; PRAGMA journal_mode=WAL;
    CREATE TABLE sessions(session_id TEXT PRIMARY KEY,header TEXT,head_segment_id INTEGER,inherited_count INTEGER);
    CREATE TABLE segments(segment_id INTEGER PRIMARY KEY,segment_uuid TEXT, parent_id INTEGER,base_seq INTEGER);
    CREATE TABLE segment_paths(segment_id INTEGER,member_id INTEGER,end_seq INTEGER);
    CREATE TABLE events(event_no INTEGER PRIMARY KEY, segment_id INTEGER,seq INTEGER,type TEXT,time INTEGER,
      surface_op TEXT,source_seqs TEXT,ignorable INTEGER,codec INTEGER,data ANY) STRICT;
    ${version === 3 ? 'CREATE TABLE cold_segments(segment_id INTEGER,archive TEXT,sha256 TEXT,bytes INTEGER);' : ''}`);
  function session(id, segment, extra = {}, inherited = 0) {
    const header = { version: 4, id, cwd: repoRoot, createdAt: 1234, isSeeded: false, delegationDepth: 0, ...extra };
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(id, JSON.stringify(header), segment, inherited);
    db.prepare('INSERT INTO segments VALUES (?,?,?,?)').run(segment, 'segment-' + segment, inherited ? 1 : null, inherited);
    db.prepare('INSERT INTO segment_paths VALUES (?,?,9007199254740991)').run(segment, segment);
    if (inherited) db.prepare('INSERT INTO segment_paths VALUES (?,1,?)').run(segment, inherited);
    return header;
  }
  function insert(segment, event, codec = 0) {
    const text = JSON.stringify(event.data);
    const surface = event.surfaceOp;
    db.prepare('INSERT INTO events VALUES (NULL,?,?,?,?,?,?,?,?,?)').run(segment, event.seq, event.type, event.time,
      typeof surface === 'object' ? JSON.stringify(surface) : surface ?? null,
      JSON.stringify(event.sourceEventSeqs) ?? null, event.ignorable ? 1 : null, codec,
      codec === 0 ? text : codec === 1 ? zstdCompressSync(text) : Buffer.alloc(0));
  }
  async function legacy(header, text = 'obsolete content') {
    const legacyDir = path.join(sourceHome, 'project', header.id);
    await fs.mkdir(legacyDir, { recursive: true });
    const file = path.join(legacyDir, 'session.v4.jsonl');
    await fs.writeFile(file, [JSON.stringify({ type: 'session', ...header }), JSON.stringify(user(0, text)), ''].join('\n'));
    return file;
  }
  return { db, session, insert, legacy, file, dir, repoRoot, sourceHome };
}

async function contents(dir) {
  return Promise.all((await fs.readdir(dir)).sort().map(async name => [name, sha(await fs.readFile(path.join(dir, name)))]));
}

for (const version of [2, 3]) {
  test(`DSH SQLite v${version} reads live WAL, supersedes retained JSONL, preserves Raw/Detail/search and detects changes`, async t => {
    const f = await fixture(t, version);
    const header = f.session('imported', 1);
    await f.legacy(header);
    const first = user(0, 'sqlite-only needle');
    f.insert(1, first, 1);
    f.insert(1, { type: 'plugin:extension', time: 5000, seq: 1, data: {}, ignorable: true, sourceEventSeqs: [0] });
    const before = await contents(f.dir);
    assert.equal((await discoverDeepSeekProjects(f))[0].sessionCount, 1);
    const index = await buildDeepSeekIndex(f);
    await validateIndexOwnershipForCommit(index);
    assert.equal(index.sourceDiagnostics.totalCount, 0);
    assert.equal(index.sessions.length, 1);
    const indexed = index.sessions[0];
    assert.equal(indexed.sourceFile, '.segments/sessions.sqlite');
    const session = await materializeSessionForIndex(index, indexed);
    assert.equal(session.rawEvents.length, 3);
    assert.deepEqual(session.counts, indexed.counts);
    assert.equal((await deepSeekAdapter.query.filterSessions(index, { q: 'sqlite-only needle' })).matchingEventTotal, 1);
    assert.equal((await deepSeekAdapter.query.filterSessions(index, { q: 'obsolete content' })).matchingEventTotal, 0);
    const raw = session.rawEvents[1];
    assert.equal(raw.sourceLocator.seq, 0);
    assert.equal(raw.sourceLocator.sessionId, session.id);
    assert.deepEqual(JSON.parse((await readDeepSeekRawRecord(index, session, raw)).raw), first);
    const detail = await buildEventDetailForSession(index, session, raw.rawId, 'raw');
    assert.deepEqual(detail.timelineSections[0].value, first);
    assert.deepEqual(await contents(f.dir), before);
    f.insert(1, user(2, 'later'));
    await assert.rejects(readDeepSeekRawRecord(index, session, raw), { code: 'INDEXED_SOURCE_STALE' });
    await assert.rejects(buildEventDetailForSession(index, session, raw.rawId, 'raw'), { code: 'INDEXED_SOURCE_STALE' });
    await assert.rejects(materializeSessionForIndex(index, indexed), { code: 'INDEXED_SOURCE_STALE' });
  });
}

test('DSH SQLite resolves inherited segments at their exact cut and isolates unreadable siblings', async t => {
  const f = await fixture(t);
  f.session('parent', 1);
  f.insert(1, user(0, 'shared'));
  f.insert(1, user(1, 'parent-only'));
  f.session('child', 2, { isSeeded: true, origin: 'side', parentSession: 'parent' }, 1);
  f.insert(2, { type: 'session/end-seed', time: 1500, seq: 1, data: { inherited: true } });
  f.insert(2, user(2, 'child-only'));
  await f.legacy(f.session('broken', 3));
  f.insert(3, user(0, 'unreadable'), 255);
  f.session('wrong-cut', 4, { isSeeded: true }, 1);
  f.insert(4, user(1, 'bad'));
  f.insert(4, { type: 'session/end-seed', time: 1500, seq: 2, data: { inherited: true } });
  f.db.close();
  const before = await contents(f.dir);
  const index = await buildDeepSeekIndex(f);
  await validateIndexOwnershipForCommit(index);
  assert.equal(index.sessions.length, 2);
  assert.equal(index.sourceDiagnostics.counts.DEEPSEEK_STORAGE_INVALID, 2);
  const child = await materializeSessionForIndex(index, index.sessionsById.get('deepseek-harness:child'));
  assert.equal(child.counts.userMessages, 1);
  assert.equal(child.rawEvents.length, 4);
  assert.equal(child.rawEvents[1].forkSegment, 'inherited_context');
  assert.doesNotMatch(JSON.stringify(child), /parent-only/);
  assert.deepEqual(await contents(f.dir), before);
});

test('DSH SQLite reads a verified cold archive without restoring it and refuses damaged archives', async t => {
  const f = await fixture(t);
  const header = f.session('cold', 1);
  const message = user(0, 'from archive');
  f.insert(1, message, 254);
  const archive = 'c8ccae51-fb89-4b7f-a302-cd86a48b983b';
  const body = zstdCompressSync([JSON.stringify(header), JSON.stringify(message), ''].join('\n'));
  await fs.mkdir(f.file + '.cold');
  const coldPath = path.join(f.file + '.cold', archive + '.jsonl.zst');
  await fs.writeFile(coldPath, body);
  f.db.prepare('INSERT INTO cold_segments VALUES(1,?,?,?)').run(archive, sha(body), body.length);
  const index = await buildDeepSeekIndex(f);
  assert.equal(index.sessions[0]?.title, 'from archive');
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  assert.deepEqual(JSON.parse((await readDeepSeekRawRecord(index, session, session.rawEvents[1])).raw), message);
  assert.equal(f.db.prepare('SELECT codec FROM events').get().codec, 254);
  await fs.writeFile(coldPath, Buffer.alloc(body.length));
  await assert.rejects(materializeSessionForIndex(index, index.sessions[0]), { code: 'INDEXED_SOURCE_STALE' });
  const damaged = await buildDeepSeekIndex(f);
  assert.equal(damaged.sessions.length, 0);
  assert.equal(damaged.sourceDiagnostics.counts.DEEPSEEK_STORAGE_INVALID, 1);
});

test('DSH routing markers prevent stale JSONL fallback after a database is lost', async t => {
  const f = await fixture(t);
  const header = f.session('imported', 1);
  await f.legacy(header);
  await f.legacy({ ...header, id: 'unrelated' });
  f.db.close();
  await fs.writeFile(path.join(f.dir, sha(header.id) + '.json'), JSON.stringify({ id: header.id, database: f.file }));
  await fs.unlink(f.file);
  const index = await buildDeepSeekIndex(f);
  assert.deepEqual(index.sessions.map(s => s.sourceSessionId), ['unrelated']);
  assert.ok(index.sourceDiagnostics.totalCount);
});

test('DSH rechecks SQLite claims before indexing JSONL and keeps unrelated live appends', async t => {
  const f = await fixture(t);
  const header = f.session('existing', 1);
  f.insert(1, user(0, 'existing SQLite session'));
  await f.legacy({ ...header, id: 'imported' });
  await f.legacy({ ...header, id: 'routed' });
  const live = await f.legacy({ ...header, id: 'live' }, 'first message');
  const index = await buildDeepSeekIndex({ ...f, onProgress({ phase, sessionId }) {
    if (phase !== 'parsing') return;
    if (sessionId === 'imported') {
      f.session('imported', 2);
      f.insert(2, user(0, 'imported body'));
    } else if (sessionId === 'routed') {
      writeFileSync(path.join(f.dir, sha('routed') + '.json'), '{}');
    } else if (sessionId === 'live') {
      appendFileSync(live, JSON.stringify(user(1, 'live append')) + '\n');
    }
  } });
  await validateIndexOwnershipForCommit(index);
  assert.deepEqual(index.sourceDiagnostics.counts, { DEEPSEEK_SOURCE_BUSY: 2 });
  assert.deepEqual(index.sessions.map(s => s.sourceSessionId).sort(), ['existing', 'live']);
  const session = await materializeSessionForIndex(index, index.sessionsById.get('deepseek-harness:live'));
  assert.deepEqual(session.logicalEvents.map(event => event.preview), ['first message', 'live append']);
  assert.equal((await deepSeekAdapter.query.filterSessions(index, { q: 'obsolete content' })).matchingEventTotal, 0);
});

test('DSH SQLite follows the immutable parent chain, not an inconsistent path index', async t => {
  const f = await fixture(t);
  f.session('parent', 1);
  f.insert(1, user(0, 'actual parent'));
  f.session('child', 2, { isSeeded: true }, 1);
  f.insert(2, { type: 'session/end-seed', time: 1500, seq: 1, data: { inherited: true } });
  f.session('unrelated', 3, { cwd: path.dirname(f.repoRoot) });
  f.insert(3, user(0, 'foreign content'));
  f.db.exec('UPDATE segment_paths SET member_id=3 WHERE segment_id=2 AND member_id=1');
  const index = await buildDeepSeekIndex(f);
  const child = await materializeSessionForIndex(index, index.sessionsById.get('deepseek-harness:child'));
  assert.match(child.rawEvents[1].searchText, /actual parent/);
  assert.doesNotMatch(JSON.stringify(child), /foreign content/);
  f.db.exec('UPDATE segments SET parent_id=2 WHERE segment_id=2');
  await assert.rejects(readDeepSeekRawRecord(index, child, child.rawEvents[1]), { code: 'INDEXED_SOURCE_STALE' });
  const broken = await buildDeepSeekIndex(f);
  assert.equal(broken.sourceDiagnostics.counts.DEEPSEEK_STORAGE_INVALID, 1);
  assert.equal(broken.sessions.length, 1);
});

test('unreadable SQLite storage does not make independent JSONL Sessions unreadable', async t => {
  const f = await fixture(t);
  await f.legacy({ version: 4, id: 'jsonl', cwd: f.repoRoot, createdAt: 1234, isSeeded: false, delegationDepth: 0 });
  f.db.close();
  await fs.writeFile(f.file, 'unreadable');
  const index = await buildDeepSeekIndex(f);
  assert.equal(index.sourceDiagnostics.counts.DEEPSEEK_STORAGE_INVALID, 1);
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  assert.equal(session.title, 'obsolete content');
  await fs.writeFile(path.join(f.dir, sha('jsonl') + '.json'), '{}');
  await assert.rejects(readDeepSeekRawRecord(index, session, session.rawEvents[1]), { code: 'INDEXED_SOURCE_STALE' });
});

test('SQLite discovery isolates unsafe counts, uses the last event time and does not invent line numbers', async t => {
  const f = await fixture(t);
  f.session('bad', 1);
  f.db.exec('UPDATE sessions SET inherited_count=9007199254740993');
  f.session('good', 2);
  f.insert(2, { ...user(0, 'newer'), time: 9999 });
  const projects = await discoverDeepSeekProjects(f);
  assert.equal(projects.length, 1);
  assert.equal(projects[0].updatedAt, new Date(9999).toISOString());
  const index = await buildDeepSeekIndex(f);
  assert.equal(index.sourceDiagnostics.totalCount, 1);
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  assert.equal(session.logicalEvents[0].rawRefs[0].line, null);
  assert.equal(session.logicalEvents[0].rawRefs[0].sourceLocator.seq, 0);
});

test('SQLite import can retain v3 JSONL without making unrelated v3 Sessions readable', async t => {
  const f = await fixture(t);
  const header = f.session('imported', 1);
  f.insert(1, user(0, 'imported body'));
  const writeV3 = async id => {
    const dir = path.join(f.sourceHome, 'project', id);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'session.v3.jsonl'), JSON.stringify({ type: 'session', ...header, id, version: 3 }) + '\n');
  };
  await writeV3('imported');
  const reports = [];
  const projects = await discoverDeepSeekProjects({ ...f, onDiagnostic: item => reports.push(item) });
  assert.equal(projects[0].sessionCount, 1);
  assert.deepEqual(reports, []);
  assert.equal((await buildDeepSeekIndex(f)).sourceDiagnostics.totalCount, 0);
  await writeV3('standalone');
  const index = await buildDeepSeekIndex(f);
  assert.equal(index.sessions.length, 1);
  assert.equal(index.sessions[0].title, 'imported body');
  assert.equal(index.sourceDiagnostics.counts.DEEPSEEK_FORMAT_VERSION_UNSUPPORTED, 1);
});

test('invalid Segment layout is diagnosed without blocking unrelated JSONL reads', async t => {
  const f = await fixture(t);
  await f.legacy({ version: 4, id: 'jsonl', cwd: f.repoRoot, createdAt: 1234, isSeeded: false, delegationDepth: 0 });
  f.session('jsonl', 1);
  f.db.close();
  await fs.rename(f.file, f.file + '.saved');
  await fs.mkdir(f.file);
  const verify = async () => {
    const index = await buildDeepSeekIndex(f);
    assert.equal(index.sourceDiagnostics.counts.DEEPSEEK_STORAGE_INVALID, 1);
    const session = await materializeSessionForIndex(index, index.sessions[0]);
    assert.equal(session.title, 'obsolete content');
    return () => readDeepSeekRawRecord(index, session, session.rawEvents[1]);
  };
  const read = await verify();
  await fs.rename(f.dir, f.dir + '.saved');
  await fs.writeFile(f.dir, 'not a directory');
  const reread = await verify();
  await fs.unlink(f.dir);
  await fs.rename(f.dir + '.saved', f.dir);
  await fs.rmdir(f.file);
  await fs.rename(f.file + '.saved', f.file);
  for (const action of [read, reread]) await assert.rejects(action, { code: 'INDEXED_SOURCE_STALE' });
});
