'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { appendFileSync, unlinkSync, writeFileSync } = require('node:fs');
const fs = require('node:fs/promises');
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const { zstdCompressSync } = require('node:zlib');
const { buildDeepSeekIndex, discoverDeepSeekProjects, deepSeekAdapter, readDeepSeekRawRecord } = require('../src/deepseek-harness');
const { buildEventDetailForSession, materializeSessionForIndex, validateIndexOwnershipForCommit } = require('../src/source-adapters');
const { createHistoryService } = require('../src/history-service');
const { fixture, sha, user } = require('./helpers/deepseek-sqlite');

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

test('DeepSeek never counts a separate full-text search cache as Session storage', async t => {
  const f = await fixture(t);
  f.session('live', 1);
  f.insert(1, user(0, 'readable'));
  f.db.close();
  // A custom search index path can be inside the sessions root.
  const cache = path.join(f.sourceHome, 'session-search', sha('cache') + '.sqlite');
  await fs.mkdir(path.dirname(cache));
  const db = new DatabaseSync(cache);
  try {
    db.exec('CREATE TABLE sessions(session_key INTEGER PRIMARY KEY, session_id TEXT UNIQUE, cwd TEXT, created_at INTEGER)');
    db.prepare('INSERT INTO sessions VALUES (1, ?, ?, 1)').run('cache-only', f.repoRoot);
  } finally {
    db.close();
  }
  assert.equal((await discoverDeepSeekProjects(f))[0].sessionCount, 1);
  const index = await buildDeepSeekIndex(f);
  assert.deepEqual(index.sessions.map(s => s.sourceSessionId), ['live']);
  assert.equal(index.sourceDiagnostics.totalCount, 0);
});

for (const codec of [0, 1]) {
  test(`DSH SQLite schema 3 History locates a format 4 file by its Raw attachment name (codec=${codec})`, async t => {
    const f = await fixture(t);
    f.session('named', 1);
    const record = user(0, 'see attached');
    const name = '笔记-note.txt';
    record.data.content.push({ type: 'file', attachment: { name, bytes: 10, attachmentId: 'sha256:' + sha('attachment') } });
    f.insert(1, record, codec);
    f.db.close();
    const before = await contents(f.dir);
    const service = await createHistoryService({ source: 'deepseek-harness', repo: f.repoRoot, dshHome: f.sourceHome });
    t.after(() => service.close());
    const hits = await service.execute('search', { query: name, layer: 'raw', kind: record.type, presentation: 'full' });
    assert.equal(hits.items.length, 1);
    const read = await service.execute('read', { refs: [hits.items[0].ref], parts: ['raw'], presentation: 'full' });
    const raw = JSON.parse(read.items[0].parts[0].text);
    assert.equal(raw.sourceLocator.seq, 0);
    assert.deepEqual(JSON.parse(raw.raw), record);
    assert.deepEqual(await contents(f.dir), before);
  });

  test(`DSH SQLite schema 3 keeps the format 4 environment ID searchable across a fork (codec=${codec})`, async t => {
    const f = await fixture(t);
    const id = 'saved-env-rc2';
    const change = { type: 'environment/change', seq: 1, time: 1235, data: { id } };
    await f.legacy(f.session('parent', 1));
    f.insert(1, user(0, 'before'), codec);
    f.insert(1, change, codec);
    f.insert(1, user(2, 'after'), codec);
    f.session('child', 2, { isSeeded: true, parentSession: 'parent' }, 2);
    f.insert(2, { type: 'session/end-seed', time: 1237, seq: 2, data: { inherited: true } }, codec);
    f.insert(2, user(3, 'child'), codec);
    f.db.close();
    const before = await contents(f.dir);
    const index = await buildDeepSeekIndex(f);
    assert.equal(index.sourceDiagnostics.totalCount, 0);
    assert.equal(index.sessions.length, 2);
    for (const indexed of index.sessions) {
      const session = await materializeSessionForIndex(index, indexed);
      const raw = session.rawEvents[2];
      assert.equal(session.projectAssociation, f.repoRoot);
      assert.deepEqual(JSON.parse((await readDeepSeekRawRecord(index, session, raw)).raw), change);
      const event = session.logicalEvents.find(item => item.subtype === change.type);
      if (session.id === 'deepseek-harness:child') {
        assert.equal(raw.forkSegment, 'inherited_context');
        assert.equal(session.inheritedContext.protocolEventCount, 1);
        assert.equal(event, undefined);
      } else {
        assert.equal(event.layer, 'protocol');
        assert.equal(event.severity, 'normal');
        assert.deepEqual(event.sourceLocator, raw.sourceLocator);
      }
    }
    const service = await createHistoryService({ source: 'deepseek-harness', repo: f.repoRoot, dshHome: f.sourceHome });
    t.after(() => service.close());
    const hits = await service.execute('search', { query: id, layer: 'protocol', kind: change.type, presentation: 'full' });
    assert.equal(hits.items.length, 1);
    assert.equal(hits.items[0].sessionId, 'deepseek-harness:parent');
    const read = await service.execute('read', { refs: [hits.items[0].ref], parts: ['raw'], presentation: 'full' });
    const raw = await service.execute('read', { refs: read.items[0].rawRefs, parts: ['raw'], presentation: 'full' });
    assert.match(raw.items[0].parts[0].text, /saved-env-rc2/);
    assert.deepEqual(await contents(f.dir), before);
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

async function coldSession(f) {
  const header = f.session('cold', 1);
  // rc.5 serializes data before the optional envelope fields in cold.ts.
  const { surfaceOp, ...event } = user(0, 'from archive');
  const message = { ...event, surfaceOp };
  f.insert(1, message, 254);
  const archive = 'c8ccae51-fb89-4b7f-a302-cd86a48b983b';
  const body = zstdCompressSync([JSON.stringify(header), JSON.stringify(message), ''].join('\n'));
  await fs.mkdir(f.file + '.cold');
  const coldPath = path.join(f.file + '.cold', archive + '.jsonl.zst');
  await fs.writeFile(coldPath, body);
  f.db.prepare('INSERT INTO cold_segments VALUES(1,?,?,?)').run(archive, sha(body), body.length);
  function restore() {
    f.db.exec('BEGIN');
    f.db.prepare('UPDATE events SET codec=0, data=? WHERE segment_id=1').run(JSON.stringify(message.data));
    f.db.exec('DELETE FROM cold_segments WHERE segment_id=1; COMMIT');
    unlinkSync(coldPath);
  }
  return { coldPath, message, body, restore };
}

test('DSH SQLite reads a verified cold archive without restoring it and refuses damaged archives', async t => {
  const f = await fixture(t);
  const { coldPath, message, body } = await coldSession(f);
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

test('History can still resolve a cold event after DSH moves it inline', async t => {
  const f = await fixture(t);
  const { restore } = await coldSession(f);
  const options = { source: 'deepseek-harness', repo: f.repoRoot, dshHome: f.sourceHome };
  const cold = await createHistoryService(options);
  t.after(() => cold.close());
  const [{ ref }] = (await cold.execute('search', { query: 'from archive', presentation: 'full' })).items;
  restore();
  assert.equal((await cold.execute('read', { refs: [ref], parts: ['raw'] })).items.length, 1);
  const warm = await createHistoryService(options);
  t.after(() => warm.close());
  assert.equal((await warm.execute('read', { refs: [ref] })).items.length, 1);

  f.db.prepare('UPDATE events SET data=?').run(JSON.stringify(user(0, 'changed text').data));
  const changed = await createHistoryService(options);
  t.after(() => changed.close());
  await assert.rejects(changed.execute('read', { refs: [ref] }), { code: 'STALE_REFERENCE' });
});

for (const refresh of [false, true]) {
  test('DSH SQLite retries only the Session restored during ' + (refresh ? 'refresh' : 'first index'), async t => {
    const f = await fixture(t);
    const { coldPath, restore } = await coldSession(f);
    f.session('other', 2);
    f.insert(2, user(0, 'other'));
    const previousIndex = refresh ? await buildDeepSeekIndex(f) : undefined;
    function warm() {
      restore();
      f.insert(1, user(1, 'new after restore'));
      f.insert(2, user(1, 'outside the pinned snapshot'));
    }
    // Exercise both disappearance before stat and unlink between stat and open.
    if (refresh) {
      const read = fs.readFile;
      t.mock.method(fs, 'readFile', (file, ...args) => {
        if (file === coldPath) warm();
        return read(file, ...args);
      });
    }
    const index = await buildDeepSeekIndex({ ...f, previousIndex, onProgress({ phase, sessionId }) {
      if (!refresh && phase === 'parsing' && sessionId === 'cold') warm();
    } });
    assert.equal(index.sourceDiagnostics.totalCount, 0);
    assert.equal(index.sessionsById.get('deepseek-harness:other').rawEventCount, 2);
    const session = await materializeSessionForIndex(index, index.sessionsById.get('deepseek-harness:cold'));
    assert.deepEqual(session.logicalEvents.map(event => event.preview), ['from archive', 'new after restore']);
  });
}

test('a missing SQLite archive stays isolated during unrelated writes and cannot switch projects', async t => {
  const f = await fixture(t);
  const { coldPath } = await coldSession(f);
  await fs.unlink(coldPath);
  f.session('healthy', 2);
  f.insert(2, user(0, 'healthy'));
  const previousIndex = await buildDeepSeekIndex(f);
  for (const changeProject of [false, true]) {
    const index = await buildDeepSeekIndex({ ...f, previousIndex, onProgress({ phase, sessionId }) {
      if (phase !== 'parsing' || sessionId !== 'cold') return;
      f.insert(2, user(changeProject ? 2 : 1, 'unrelated write'));
      if (changeProject) {
        f.db.exec("DELETE FROM cold_segments; UPDATE sessions SET header=json_set(header,'$.cwd','/elsewhere') WHERE session_id='cold'");
        f.db.prepare('UPDATE events SET codec=0, data=? WHERE segment_id=1').run(JSON.stringify(user(0, 'foreign').data));
      }
    } });
    assert.deepEqual(index.sessions.map(s => s.sourceSessionId), ['healthy']);
    assert.deepEqual(index.sourceDiagnostics.counts, { DEEPSEEK_STORAGE_INVALID: 1 });
  }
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

for (const claim of ['route', 'SQL ID', 'route moved aside']) {
  test('confirmation cannot hide a JSONL claimed during parsing by a new ' + claim, async t => {
    const f = await fixture(t);
    const header = f.session('prior', 1);
    f.insert(1, user(0, 'prior'));
    await f.legacy({ ...header, id: 'live' });
    const previousIndex = await buildDeepSeekIndex(f);
    f.db.exec('DELETE FROM sessions');
    let confirmedSqliteLosses;
    await assert.rejects(buildDeepSeekIndex({ ...f, previousIndex }), error => {
      confirmedSqliteLosses = error.sqliteLosses;
      assert.deepEqual([...confirmedSqliteLosses.keys()], ['deepseek-harness:prior']);
      return true;
    });
    const options = { ...f, previousIndex, confirmedSqliteLosses };
    const marker = path.join(f.dir, sha('live') + '.json');
    if (claim === 'route moved aside') {
      // DSH can retire a route after the admission check but before publication.
      const lstat = fs.lstat;
      t.mock.method(fs, 'lstat', async (target, ...args) => {
        const stat = await lstat(target, ...args);
        if (target === marker) await fs.rename(marker, marker + '.unreadable-1234');
        return stat;
      });
    }
    await assert.rejects(buildDeepSeekIndex({ ...options, onProgress({ phase, sessionId }) {
      if (phase !== 'parsing' || sessionId !== 'live') return;
      if (claim !== 'SQL ID') writeFileSync(marker, '{');
      else {
        f.session('live', 2);
        f.insert(2, user(0, 'imported'));
      }
    } }), { code: 'DEEPSEEK_SOURCE_BUSY' });
    await assert.rejects(buildDeepSeekIndex({ ...f, previousIndex }), error => {
      assert.equal(error.sqliteLosses.size, claim === 'route' ? 2 : 1);
      assert.equal(error.sqliteCandidates.has('deepseek-harness:live'), claim === 'SQL ID');
      return true;
    });
  });
}

for (const removed of [false, true]) {
  test('refresh rechecks a late claim for ' + (removed ? 'a removed JSONL' : 'an already parsed JSONL'), async t => {
    const f = await fixture(t);
    const header = { version: 4, cwd: f.repoRoot, createdAt: 1234, isSeeded: false, delegationDepth: 0 };
    const a = await f.legacy({ ...header, id: 'a' });
    await f.legacy({ ...header, id: 'b' });
    const previousIndex = await buildDeepSeekIndex(f);
    let first;
    if (removed) {
      await fs.unlink(a);
      first = 'a';
    }
    await assert.rejects(buildDeepSeekIndex({ ...f, previousIndex, onProgress({ phase, sessionId }) {
      if (phase !== 'parsing') return;
      if (!first) first = sessionId;
      else writeFileSync(path.join(f.dir, sha(first) + '.json'), '{}');
    } }), { code: 'DEEPSEEK_SOURCE_BUSY' });
  });
}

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
