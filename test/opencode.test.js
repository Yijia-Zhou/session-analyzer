'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createOpenCodeFixture, insertSession, insertMessage, messageRow, enableOpenCodePartSchema,
  insertPart, TIME } = require('./helpers/opencode-fixture');
const { buildOpenCodeIndex, opencodeAdapter, discoverOpenCodeProjects } = require('../src/opencode');
const { validateIndexOwnershipForCommit, materializeSessionForIndex, readIndexedRawRecord,
  buildEventDetailForSession, supportedSourceKinds } = require('../src/source-adapters');
const { disposeIndexResources } = require('../src/index-resources');
const { projectQueryProjectionDigestAsync } = require('../src/project-query-store');
const { createHistoryService } = require('./helpers/full-history-service');
const storage = require('../src/opencode-storage');

async function fixture(t, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-opencode-integration-'));
  const value = createOpenCodeFixture({ dbPath: path.join(root, 'source', 'opencode.db'),
    repoRoot: path.join(root, 'project'), ...overrides });
  const indexes = [];
  t.after(async () => {
    for (const index of indexes) await disposeIndexResources(index);
    value.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  return { ...value, root, sourceHome: value.dbPath, indexes,
    snapshotBase: path.join(root, 'snapshots') };
}
async function indexFor(f, options = {}) {
  const index = await buildOpenCodeIndex({ sourceHome: f.sourceHome, repoRoot: f.repoRoot,
    snapshotBase: f.snapshotBase, ...options });
  f.indexes.push(index);
  await validateIndexOwnershipForCommit(index);
  return index;
}
async function userEvidence(index) {
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  const event = session.logicalEvents.find((item) => item.kind === 'user_message');
  const raw = await readIndexedRawRecord(index, session, event.rawRefs[0].rawId);
  return { session, event, raw };
}

test('OpenCode is a native source; canonical indexes retain descriptors instead of transcript payloads', async (t) => {
  const f = await fixture(t);
  assert.ok(supportedSourceKinds().includes('opencode'));
  assert.equal(opencodeAdapter.sessionLifecycle, 'indexed-materialized-v1');
  const projects = await discoverOpenCodeProjects({ sourceHome: f.sourceHome });
  assert.equal(projects.length, 1);
  assert.equal(projects[0].repoRoot, f.repoRoot);
  const index = await indexFor(f);
  const indexed = index.sessions[0];
  assert.equal(indexed.lineCount, 0, 'SQLite rows must not be represented as file lines');
  assert.equal(Object.hasOwn(indexed, 'rawEvents'), false);
  assert.equal(Object.hasOwn(indexed, 'logicalEvents'), false);
  const { session, event, raw } = await userEvidence(index);
  assert.equal(await projectQueryProjectionDigestAsync(session, opencodeAdapter.query.projectQueryPresentation),
    indexed.queryProjectionDigest);
  assert.equal(raw.sourceLocator.type, 'sqlite_row');
  assert.equal(raw.sourceLocator.table, 'session_message');
  assert.equal(raw.sourceLocator.messageID, f.messageId);
  assert.equal(raw.sourceLocator.snapshotId, indexed.materializationDescriptor.sourceSnapshotId);
  const expected = { ...f.db.prepare('SELECT * FROM session_message WHERE id=?').get(f.messageId) };
  assert.deepEqual(JSON.parse(raw.raw), expected, 'Raw returns the original relational row including data text');
  const detail = await buildEventDetailForSession(index, session, event.id, 'main');
  assert.match(JSON.stringify(detail), /OpenCode fixture question/);
});

test('OpenCode Index retains the capture boundary canonical project identity for UNC input', async (t) => {
  const f = await fixture(t);
  const canonicalRoot = '\\\\server\\share\\project';
  // Exercise the adapter's producer/consumer boundary on every host. Storage
  // tests separately cover accepting native paths and rejecting foreign paths.
  t.mock.method(storage, 'captureOpenCodeProject', async () => ({
    source: { databasePath: f.sourceHome }, manifest: { repoRoot: canonicalRoot },
    sessions: [], snapshotRoot: f.snapshotBase, dispose: async () => {},
  }));
  const index = await buildOpenCodeIndex({ sourceHome: f.sourceHome, repoRoot: '//server/share/project' });
  f.indexes.push(index);
  assert.equal(index.repoRoot, canonicalRoot);
});

test('same-ID updates do not alter old search, Detail or Raw; a rebuild captures new content', async (t) => {
  const f = await fixture(t, { userText: 'OLD_SNAPSHOT_MARKER' });
  const old = await indexFor(f);
  const original = await userEvidence(old);
  const before = { ...f.db.prepare('SELECT seq,time_updated FROM session_message WHERE id=?').get(f.messageId) };
  const data = JSON.parse(original.raw.parsed.data);
  data.text = 'NEW_SNAPSHOT_MARKER';
  f.db.prepare('UPDATE session_message SET data=? WHERE id=?').run(JSON.stringify(data), f.messageId);
  assert.deepEqual({ ...f.db.prepare('SELECT seq,time_updated FROM session_message WHERE id=?').get(f.messageId) }, before);
  const fresh = await indexFor(f);
  const updated = await userEvidence(fresh);
  assert.equal(fresh.sessions[0].id, old.sessions[0].id);
  assert.notEqual(fresh.sessions[0].materializationDescriptor.sourceSnapshotId,
    old.sessions[0].materializationDescriptor.sourceSnapshotId);
  assert.match(updated.raw.raw, /NEW_SNAPSHOT_MARKER/);
  assert.match((await readIndexedRawRecord(old, original.session, original.event.rawRefs[0].rawId)).raw, /OLD_SNAPSHOT_MARKER/);
  assert.match(JSON.stringify(await buildEventDetailForSession(old, original.session, original.event.id, 'main')),
    /OLD_SNAPSHOT_MARKER/);
  await assert.rejects(buildEventDetailForSession(fresh, original.session, original.event.id, 'main'),
    { code: 'INDEXED_SOURCE_STALE' });
});

test('doorbell changes Raw and snapshot identity while preserving project and mixed assistant order', async t => {
  const f = await fixture(t);
  enableOpenCodePartSchema(f.db);
  insertPart(f.db, { type: 'text', text: 'Second' }, { ordinal: 1 });
  insertPart(f.db, { type: 'text', text: 'First' }, { ordinal: 0 });
  f.db.exec('ALTER TABLE session_v2 ADD doorbell INTEGER DEFAULT false NOT NULL');
  const idle = await indexFor(f);
  f.db.exec('UPDATE session_v2 SET doorbell = 1');
  const active = await indexFor(f);
  assert.notEqual(idle.sessions[0].materializationDescriptor.sourceSnapshotId,
    active.sessions[0].materializationDescriptor.sourceSnapshotId);
  for (const [index, doorbell] of [[active, 1], [idle, 0]]) {
    assert.equal(index.repoRoot, f.repoRoot);
    assert.deepEqual(index.sessions.map(s => s.sourceSessionId), [f.sessionId]);
    const session = await materializeSessionForIndex(index, index.sessions[0]);
    const metadata = session.rawEvents.find(row => row.sourceLocator.table === 'session_v2');
    const raw = await readIndexedRawRecord(index, session, metadata.rawId);
    assert.equal(JSON.parse(raw.raw).doorbell, doorbell);
    assert.deepEqual(session.logicalEvents.filter(e => e.kind === 'assistant_message').map(e => e.preview),
      ['First', 'Second', 'Synthetic OpenCode answer']);
  }
});

test('metadata-only changes and deletion create new captures without rewriting surviving old evidence', async (t) => {
  const f = await fixture(t);
  const old = await indexFor(f);
  const original = await userEvidence(old);
  f.db.prepare('UPDATE session_v2 SET title=? WHERE id=?').run('METADATA_CHANGED', f.sessionId);
  const renamed = await indexFor(f);
  assert.equal(renamed.sessions[0].title, 'METADATA_CHANGED');
  assert.notEqual(renamed.sessions[0].materializationDescriptor.sourceSnapshotId,
    old.sessions[0].materializationDescriptor.sourceSnapshotId);
  f.db.prepare('DELETE FROM session_message WHERE seq>=2').run();
  const reverted = await indexFor(f);
  assert.equal(reverted.sessions[0].rawEventCount, 2, 'one metadata row and one surviving message');
  f.db.prepare('DELETE FROM session_message').run();
  f.db.prepare('DELETE FROM session_v2').run();
  const removed = await indexFor(f);
  assert.equal(removed.sessions.length, 0);
  assert.match((await readIndexedRawRecord(old, original.session, original.event.rawRefs[0].rawId)).raw,
    /OpenCode fixture question/);
});

test('parent/subagent sessions are discovered and fork histories retain their separate identity', async (t) => {
  const f = await fixture(t);
  insertSession(f.db, { id: 'ses_child', parent_id: f.sessionId, directory: f.repoRoot, title: 'Child' });
  insertMessage(f.db, { id: 'msg_child', session_id: 'ses_child' });
  insertSession(f.db, { id: 'ses_fork', fork_session_id: f.sessionId, directory: f.repoRoot, title: 'Fork',
    cost: 0, tokens_input: 0, tokens_output: 0 });
  insertMessage(f.db, { id: 'msg_fork', session_id: 'ses_fork' });
  const index = await indexFor(f);
  assert.equal(index.sessions.length, 3);
  const byNative = new Map(index.sessions.map((s) => [s.sourceSessionId, s]));
  assert.equal(byNative.get('ses_child').parentSessionId, byNative.get(f.sessionId).id);
  assert.equal(byNative.get('ses_fork').parentSessionId, '');
  assert.equal(byNative.get('ses_fork').forkedFromSessionId, byNative.get(f.sessionId).id);
});

// Synthetic projections of OpenCode 2.7.0's project resolution and side-thread writes.
// Only the producer performs these mutations in the real upgrade and fork probes.
test('OpenCode refresh follows a project reassignment even when the session timestamp is unchanged', async t => {
  const f = await fixture(t);
  enableOpenCodePartSchema(f.db);
  f.db.exec('ALTER TABLE session_v2 ADD doorbell INTEGER DEFAULT false NOT NULL');
  const clone = path.join(f.root, 'other-clone');
  await fs.mkdir(clone);
  f.db.prepare('INSERT INTO project(id,worktree,vcs,time_created,time_updated,sandboxes) VALUES(?,?,?,?,?,?)')
    .run('legacy', clone, 'git', TIME, TIME, '[]');
  insertSession(f.db, { id: 'ses_clone', project_id: 'legacy', directory: clone, version: '2.6.7' });
  insertMessage(f.db, { id: 'msg_clone', session_id: 'ses_clone', data: JSON.stringify({ text: 'CloneMarker' }) });
  const discover = async () => new Map((await discoverOpenCodeProjects({ sourceHome: f.sourceHome }))
    .map(p => [p.repoRoot, p.sessionCount]));
  assert.deepEqual(await discover(), new Map([[f.repoRoot, 1], [clone, 1]]));
  const before = await indexFor(f, { repoRoot: clone });
  f.db.prepare('UPDATE session_v2 SET project_id=? WHERE id=?').run('project_fixture', 'ses_clone');
  assert.deepEqual(await discover(), new Map([[f.repoRoot, 2]]));
  const canonical = await indexFor(f);
  assert.deepEqual(canonical.sessions.map(s => s.sourceSessionId).sort(), ['ses_clone', f.sessionId]);
  const after = await indexFor(f, { repoRoot: clone });
  assert.notEqual(after.sessions[0].materializationDescriptor.sourceSnapshotId,
    before.sessions[0].materializationDescriptor.sourceSnapshotId);
  for (const [index, project] of [[before, 'legacy'], [after, 'project_fixture']]) {
    assert.deepEqual(index.sessions.map(s => s.sourceSessionId), ['ses_clone']);
    const session = await materializeSessionForIndex(index, index.sessions[0]);
    const header = session.rawEvents.find(row => row.sourceLocator.table === 'session_v2');
    const row = JSON.parse((await readIndexedRawRecord(index, session, header.rawId)).raw);
    assert.equal(row.project_id, project);
    assert.equal(row.time_updated, TIME + 1000);
    assert.equal((await opencodeAdapter.query.filterSessions(index, { layer: 'main', q: 'CloneMarker' })).matchingEventTotal, 1);
  }
});

test('OpenCode /btw search and detail stay within the saved fork context and new side messages', async t => {
  const f = await fixture(t, { messages: [] });
  enableOpenCodePartSchema(f.db);
  f.db.exec('ALTER TABLE session_v2 ADD doorbell INTEGER DEFAULT false NOT NULL');
  f.db.prepare('UPDATE session_v2 SET version=? WHERE id=?').run('2.7.0', f.sessionId);
  const side = 'ses_side';
  const add = (session_id, seq, type, data) => insertMessage(f.db, {
    session_id, id: 'msg_' + session_id + '_' + seq, seq, type, data: JSON.stringify(data),
  });
  const boundary = { type: 'through', messageID: 'msg_' + f.sessionId + '_9' };
  insertSession(f.db, { id: side, version: '2.7.0', directory: f.repoRoot, fork_session_id: f.sessionId,
    fork_boundary: JSON.stringify(boundary), metadata: JSON.stringify({ $opencode_experimental_side: true }) });
  add(f.sessionId, 1, 'user', { text: 'BeforeKeptHistory' });
  for (const id of [f.sessionId, side]) {
    add(id, 4, 'user', { text: 'KeptQuestion' });
    add(id, 7, 'compaction', { status: 'completed', summary: 'RetainedSummary', metadata: { keepID: 'msg_' + id + '_4' } });
    add(id, 9, 'idle', { outcome: 'succeeded' });
  }
  add(side, 10, 'synthetic', { description: '/btw side thread', metadata: { notice: 'side-thread' } });
  add(side, 11, 'user', { text: 'SideQuestion' });
  const index = await indexFor(f);
  const byId = new Map(index.sessions.map(s => [s.sourceSessionId, s]));
  const session = await materializeSessionForIndex(index, byId.get(side));
  assert.equal(session.forkedFromSessionId, byId.get(f.sessionId).id);
  assert.equal(session.parentSessionId, '');
  assert.deepEqual(session.forkEvidence.boundary, boundary);
  assert.deepEqual(session.logicalEvents.filter(e => e.layer === 'main').map(e => e.preview),
    ['KeptQuestion', 'RetainedSummary', 'SideQuestion']);
  const notice = session.logicalEvents.find(e => e.subtype === 'opencode_synthetic');
  assert.equal(notice.layer, 'protocol');
  const detail = await buildEventDetailForSession(index, session, notice.id, notice.layer);
  assert.match(JSON.stringify(detail), /side-thread/);
  const summary = session.logicalEvents.find(e => e.kind === 'compaction');
  const raw = await readIndexedRawRecord(index, session, summary.rawRefs[0].rawId);
  assert.equal(JSON.parse(JSON.parse(raw.raw).data).metadata.keepID, 'msg_ses_side_4');
  for (const [q, expected] of [['BeforeKeptHistory', [f.sessionId]], ['SideQuestion', [side]],
    ['RetainedSummary', [f.sessionId, side]]]) {
    const result = await opencodeAdapter.query.filterSessions(index, { layer: 'main', q });
    assert.deepEqual(result.sessions.map(s => s.id).sort(), expected.map(id => byId.get(id).id).sort());
  }
});

test('snapshot tampering fails both warm detail and Raw without a live-database fallback', async (t) => {
  const f = await fixture(t);
  const index = await indexFor(f);
  const { session, event } = await userEvidence(index);
  const file = path.join(index.snapshotRoot, index.sessions[0].materializationDescriptor.payload.fileName);
  const data = await fs.readFile(file, 'utf8');
  await fs.chmod(file, 0o600);
  await fs.writeFile(file, data.replace('OpenCode fixture question', 'TAMPERED fixture content'));
  await assert.rejects(readIndexedRawRecord(index, session, event.rawRefs[0].rawId), { code: 'INDEXED_SOURCE_STALE' });
  await assert.rejects(buildEventDetailForSession(index, session, event.id, 'main'), { code: 'INDEXED_SOURCE_STALE' });
});

test('capture and build failures clean candidates while the previous captured revision remains readable', async (t) => {
  const f = await fixture(t);
  const index = await indexFor(f);
  const { session, event } = await userEvidence(index);
  const before = (await fs.readdir(f.snapshotBase)).sort();
  await assert.rejects(buildOpenCodeIndex({ sourceHome: f.sourceHome, repoRoot: f.repoRoot,
    snapshotBase: f.snapshotBase, limits: { maxMessages: 1 } }), { code: 'OPENCODE_CAPTURE_LIMIT' });
  await assert.rejects(buildOpenCodeIndex({ sourceHome: f.sourceHome, repoRoot: f.repoRoot,
    snapshotBase: f.snapshotBase, limits: { maxQueryBytes: 1 } }), { code: 'OPENCODE_BUDGET_EXCEEDED' });
  await assert.rejects(buildOpenCodeIndex({ sourceHome: f.sourceHome, repoRoot: f.repoRoot,
    snapshotBase: f.snapshotBase, onProgress(progress) {
      if (progress.phase === 'parsing') throw Object.assign(new Error('Synthetic build failure'), { code: 'TEST_BUILD_FAILURE' });
    } }), { code: 'TEST_BUILD_FAILURE' });
  assert.deepEqual((await fs.readdir(f.snapshotBase)).sort(), before);
  assert.match((await readIndexedRawRecord(index, session, event.rawRefs[0].rawId)).raw, /OpenCode fixture question/);
});

test('history search and evidence refs read the captured OpenCode source without its executable', async (t) => {
  const f = await fixture(t, { userText: 'HISTORY_OPENCODE_MARKER' });
  const service = await createHistoryService({ repo: f.repoRoot, source: 'opencode', opencodeHome: f.sourceHome });
  try {
    const status = await service.execute('status');
    assert.equal(status.coverage.source, 'opencode');
    assert.equal(status.coverage.sessionCount, 1);
    const result = await service.execute('search', { query: 'HISTORY_OPENCODE_MARKER' });
    assert.equal(result.scan.matchedSessions, 1);
    const detail = await service.execute('read', { refs: [result.items[0].ref], parts: ['message', 'raw'] });
    assert.ok(detail.items[0].rawRefs.length);
    const raw = await service.execute('read', { refs: detail.items[0].rawRefs, parts: ['raw'] });
    assert.match(JSON.stringify(raw), /HISTORY_OPENCODE_MARKER/);
  } finally { await service.close(); }
});

test('history read exposes readable OpenCode reasoning and marks empty reasoning unavailable', async (t) => {
  const messages = [
    messageRow({ data: JSON.stringify({ time: { created: TIME }, text: 'Exercise OpenCode reasoning', files: [] }) }),
    messageRow({ id: 'msg_fixture_assistant', type: 'assistant', seq: 2, time_created: TIME + 10, time_updated: TIME + 900,
      data: JSON.stringify({
        time: { created: TIME + 10, completed: TIME + 900 },
        content: [
          { type: 'reasoning', text: 'OPENCODE_READABLE_THOUGHT' },
          { type: 'reasoning', text: '' },
          { type: 'text', text: 'OPENCODE_VISIBLE_ANSWER' },
        ],
        agent: 'build', model: { id: 'synthetic-model', providerID: 'synthetic' }, cost: 0,
        tokens: { input: 7, output: 4, reasoning: 2, cache: { read: 0, write: 0 } },
      }) }),
    messageRow({ id: 'msg_fixture_idle', type: 'idle', seq: 3, time_created: TIME + 1000, time_updated: TIME + 1000,
      data: JSON.stringify({ time: { created: TIME + 1000 }, outcome: 'succeeded' }) }),
  ];
  const f = await fixture(t, { messages });
  const service = await createHistoryService({ repo: f.repoRoot, source: 'opencode', opencodeHome: f.sourceHome });
  t.after(() => service.close());
  const search = (layer) => service.execute('search', { layer, kind: 'reasoning', limit: 10, retrievalArtifacts: 'include' });
  const { items: main } = await search('main');
  const { items: protocol } = await search('protocol');
  assert.equal(main.length, 1);
  assert.equal(protocol.length, 1);
  const [readable] = main;
  const [empty] = protocol;
  assert.ok(readable.eventId.endsWith(':content:0'));
  assert.ok(empty.eventId.endsWith(':content:1'));
  for (const extra of [{ textFormat: 'text' }, {}]) {
    const read = await service.execute('read', { refs: [readable.ref, empty.ref], parts: ['message'], ...extra });
    assert.equal(read.items[0].parts[0].available, true);
    assert.match(read.items[0].parts[0].text, /OPENCODE_READABLE_THOUGHT/u);
    assert.deepEqual(read.items[1].parts[0], { part: 'message', available: false });
  }
  const answer = await service.execute('search', { query: 'OPENCODE_VISIBLE_ANSWER', layer: 'main', kind: 'assistant_message' });
  assert.equal(answer.items.length, 1);
  const answerRead = await service.execute('read', { refs: [answer.items[0].ref], parts: ['message'], textFormat: 'text' });
  assert.equal(answerRead.items[0].parts[0].available, true);
  assert.match(answerRead.items[0].parts[0].text, /OPENCODE_VISIBLE_ANSWER/u);
});
