'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../server');
const { createHistoryService } = require('./helpers/full-history-service');
const { buildOpenCodeIndex } = require('../src/opencode');
const storage = require('../src/opencode-storage');
const { materializeSessionForIndex } = require('../src/source-adapters');
const { disposeIndexResources } = require('../src/index-resources');
const { createOpenCodeFixture, enableOpenCodePartSchema, insertPart } = require('./helpers/opencode-fixture');

const tick = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
async function fixture(t, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-opencode-lifecycle-'));
  const source = createOpenCodeFixture({ dbPath: path.join(root, 'data', 'opencode.db'),
    repoRoot: path.join(root, 'project'), userText: 'CAPTURED_LIFECYCLE_EVIDENCE', ...overrides });
  const snapshotBase = path.join(root, 'snapshots');
  const indexes = [];
  const servers = [];
  const services = [];
  t.after(async () => {
    for (const server of servers) if (server.listening) await close(server);
    for (const service of services) service.close();
    for (const index of indexes) await disposeIndexResources(index);
    source.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  return { ...source, root, snapshotBase, indexes, servers, services,
    async build(options = {}) {
      const index = await buildOpenCodeIndex({ sourceHome: source.dbPath, repoRoot: source.repoRoot,
        snapshotBase, ...options });
      indexes.push(index);
      return index;
    },
    async service() {
      const service = await createHistoryService({ source: 'opencode', opencodeHome: source.dbPath, repo: source.repoRoot });
      services.push(service);
      return service;
    } };
}
async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}
async function close(server) {
  await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
}
async function request(base, url, body) {
  const response = await fetch(base + url, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}
async function runJob(base, repoRoot) {
  const started = await request(base, '/api/project', { repoRoot });
  assert.equal(started.status, 202);
  const url = '/api/project/status?jobId=' + started.body.job.id;
  for (let i = 0; i < 200; i++) {
    const result = await request(base, url);
    if (!['queued', 'running'].includes(result.body.job.status)) return result.body;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('Project job did not settle within the bounded test wait');
}
async function waitRemoved(directory) {
  for (let i = 0; i < 200; i++) {
    if (!await fs.stat(directory).then(() => true, () => false)) return;
    await tick();
  }
  assert.fail('Retired snapshot directory was not removed');
}

test('split content is searchable in upstream order and Detail links to the exact part row', async (t) => {
  const f = await fixture(t);
  enableOpenCodePartSchema(f.db);
  insertPart(f.db, { type: 'text', text: 'SPLIT_PART_RESULT' }, { ordinal: 4 });
  insertPart(f.db, { type: 'reasoning', text: 'Split reasoning' }, { ordinal: 2 });
  const index = await f.build();
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  assert.deepEqual(session.logicalEvents.filter(event => event.role === 'assistant' && event.layer === 'main')
    .map(event => [event.preview, event.sourceLocator.table, event.sourceLocator.ordinal]), [
    ['Split reasoning', 'session_part', 2],
    ['SPLIT_PART_RESULT', 'session_part', 4],
    ['Synthetic OpenCode answer', 'session_message', undefined],
  ]);
  const service = await f.service();
  const search = await service.execute('search', { query: 'SPLIT_PART_RESULT' });
  assert.equal(search.items.length, 1);
  const read = await service.execute('read', { refs: [search.items[0].ref], parts: ['projection', 'raw'] });
  assert.match(JSON.stringify(read.items), /SPLIT_PART_RESULT/);
  const rawEvent = session.rawEvents.find(raw => raw.sourceLocator.ordinal === 4);
  const viewer = service.createViewerServer(); f.servers.push(viewer);
  const base = await listen(viewer);
  const target = `/api/sessions/${encodeURIComponent(session.id)}/events/${encodeURIComponent(rawEvent.rawId)}/detail?layer=raw`;
  const detail = await request(base, target);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.sourceLocator, rawEvent.sourceLocator);
  const expected = f.db.prepare('SELECT * FROM session_part WHERE ordinal=4').get();
  assert.deepEqual(detail.body.timelineSections[0].value, { ...expected });
});

test('OpenCode History result-only reads include applied diffs and exclude submitted patches', async (t) => {
  const f = await fixture(t);
  enableOpenCodePartSchema(f.db);
  const appliedDiff = '@@ -1 +1 @@\n-old\n+formatted';
  const submittedPatch = '*** Begin Patch\n*** Update File: notes.txt\n@@\n-old\n+submitted\n*** End Patch';
  for (const [ordinal, name, input, receipt] of [
    [0, 'edit', { path: 'notes.txt', oldString: 'old', newString: 'submitted' }, 'EDIT_RESULT_RECEIPT'],
    [1, 'patch', { patchText: submittedPatch }, 'PATCH_RESULT_RECEIPT'],
  ]) {
    insertPart(f.db, { type: 'tool', id: `call_${name}`, name,
      state: { status: 'completed', input, content: [{ type: 'text', text: receipt }],
        metadata: { files: [{ file: 'notes.txt', patch: appliedDiff }] } },
    }, { ordinal });
  }

  const service = await f.service();
  for (const receipt of ['EDIT_RESULT_RECEIPT', 'PATCH_RESULT_RECEIPT']) {
    const search = await service.execute('search', { query: receipt });
    assert.equal(search.items.length, 1);
    const refs = [search.items[0].ref];
    const result = await service.execute('read', { refs, parts: ['result'] });
    const sections = JSON.parse(result.items[0].parts[0].text);
    assert.ok(sections.some(section => section.type === 'terminal' && section.text === receipt));
    assert.ok(sections.some(section => section.language === 'diff' && section.code === appliedDiff));
    assert.doesNotMatch(JSON.stringify(sections), /\+submitted/);

    const textResult = await service.execute('read', { refs, parts: ['result'], textFormat: 'text' });
    assert.match(textResult.items[0].parts[0].text, /\+formatted/);
    const requestResult = await service.execute('read', { refs, parts: ['request'], textFormat: 'text' });
    assert.match(requestResult.items[0].parts[0].text, /submitted/);
    assert.doesNotMatch(requestResult.items[0].parts[0].text, /\+formatted/);
  }
});

test('OpenCode file activity retains different recorded path keys and counts equivalent paths once', async (t) => {
  const f = await fixture(t);
  enableOpenCodePartSchema(f.db);
  for (const [ordinal, input, file, receipt] of [
    [0, 'src/../notes.txt', 'notes.txt', 'TRAVERSAL_EDIT_RECEIPT'],
    [1, path.join(f.repoRoot, 'other.txt'), 'other.txt', 'EQUIVALENT_EDIT_RECEIPT'],
  ]) {
    insertPart(f.db, { type: 'tool', id: `call_edit_${ordinal}`, name: 'edit',
      state: { status: 'completed', input: { path: input }, content: [{ type: 'text', text: receipt }],
        metadata: { files: [{ file }] } },
    }, { ordinal });
  }

  const service = await f.service();
  const viewer = service.createViewerServer(); f.servers.push(viewer);
  const base = await listen(viewer);
  for (const [receipt, spellings] of [
    ['TRAVERSAL_EDIT_RECEIPT', ['src/../notes.txt', 'notes.txt']],
    ['EQUIVALENT_EDIT_RECEIPT', [path.join(f.repoRoot, 'other.txt'), 'other.txt']],
  ]) {
    const { items } = await service.execute('search', { query: receipt });
    assert.equal(items.length, 1);
    const { target } = await service.resolveEvidence({ refs: [items[0].ref] });
    for (const spelling of spellings) {
      const url = `/api/sessions/${encodeURIComponent(target.sessionId)}/file-activity?file=${encodeURIComponent(spelling)}`;
      const { status, body } = await request(base, url);
      assert.equal(status, 200);
      assert.equal(body.total, 1, spelling);
      assert.deepEqual(body.events.map(event => event.id), [target.eventId], spelling);
    }
  }
});

test('OpenCode History rejects earlier mapper references even for unchanged 2.1.4 rows', async (t) => {
  const f = await fixture(t);
  const query = 'CAPTURED_LIFECYCLE_EVIDENCE';
  const read = (service, ref) => service.execute('read', { refs: [ref], parts: ['message'] });
  // Isolate the mapper identity change without embedding an old reader or database.
  const logical = require('../src/opencode-logical');
  const currentVersion = logical.MAPPER_VERSION;
  let previous;
  try {
    logical.MAPPER_VERSION = '1';
    const before = await f.service();
    [previous] = (await before.execute('search', { query })).items;
    assert.match(JSON.stringify(await read(before, previous.ref)), /CAPTURED_LIFECYCLE_EVIDENCE/);
  } finally {
    logical.MAPPER_VERSION = currentVersion;
  }

  const after = await f.service();
  await assert.rejects(read(after, previous.ref), { code: 'STALE_REFERENCE' });
  const [current] = (await after.execute('search', { query })).items;
  assert.equal(current.eventId, previous.eventId);
  assert.notEqual(current.ref, previous.ref);
  assert.match(JSON.stringify(await read(await f.service(), current.ref)), /CAPTURED_LIFECYCLE_EVIDENCE/);
});

for (const firstClose of ['service', 'viewer']) test(`actual OpenCode history/viewer ownership survives closing ${firstClose} first`, async (t) => {
  const f = await fixture(t);
  const service = await f.service();
  const hit = (await service.execute('search', { query: 'CAPTURED_LIFECYCLE_EVIDENCE' })).items[0];
  const resolved = await service.resolveEvidence({ refs: [hit.ref] });
  const viewer = service.createViewerServer(); f.servers.push(viewer);
  const base = await listen(viewer);
  if (firstClose === 'viewer') {
    await close(viewer);
    assert.equal((await service.execute('search', { query: 'CAPTURED_LIFECYCLE_EVIDENCE' })).items.length, 1);
    assert.match(JSON.stringify(await service.execute('read', { refs: [hit.ref], parts: ['message', 'raw'] })),
      /CAPTURED_LIFECYCLE_EVIDENCE/);
  } else {
    service.close();
    await assert.rejects(service.execute('status'), { code: 'CONTEXT_EXPIRED' });
    const sessions = await request(base, '/api/sessions?q=CAPTURED_LIFECYCLE_EVIDENCE&layer=main');
    assert.equal(sessions.status, 200);
    assert.equal(sessions.body.sessions.length, 1);
    const target = `/api/sessions/${encodeURIComponent(resolved.target.sessionId)}/events/${encodeURIComponent(resolved.target.eventId)}/detail?layer=main`;
    const detail = await request(base, target);
    assert.equal(detail.status, 200);
    assert.match(JSON.stringify(detail.body), /CAPTURED_LIFECYCLE_EVIDENCE/);
  }
});

test('history close drains an already running disk search before releasing its query store', async (t) => {
  const f = await fixture(t, { messages: Array.from({ length: 1200 }, (_, n) => ({
    id: `msg_pending_${n}`, seq: n + 1,
    data: JSON.stringify({ text: `PENDING_HISTORY_SEARCH ${n}`, files: [] }),
  })) });
  const service = await f.service();
  const pending = service.execute('search', { query: 'PENDING_HISTORY_SEARCH', limit: 100, maxBytes: 1048576 });
  service.close();
  const result = await pending;
  assert.equal(result.items.length, 100);
  assert.equal(result.scan.matchedSessions, 1);
  await assert.rejects(service.execute('search', { query: 'PENDING_HISTORY_SEARCH' }), { code: 'CONTEXT_EXPIRED' });
});

test('retired HTTP materialization keeps snapshot files until its underlying read settles', { timeout: 10000 }, async (t) => {
  const f = await fixture(t);
  const old = await f.build();
  const fresh = await f.build();
  const started = deferred(); const finish = deferred(); const completed = deferred();
  const originalRead = storage.readOpenCodeSnapshot;
  let held = false;
  storage.readOpenCodeSnapshot = async (...args) => {
    if (args[0] !== old.snapshotRoot || held) return originalRead(...args);
    held = true; started.resolve();
    await finish.promise;
    try { return await originalRead(args[0], args[1]); }
    finally { completed.resolve(); }
  };
  t.after(() => { storage.readOpenCodeSnapshot = originalRead; finish.resolve(); });
  const server = createServer(old, 0, { opencodeHome: f.dbPath, sessionPrewarm: false,
    buildIndex: async () => fresh }); f.servers.push(server);
  const base = await listen(server);
  const pending = request(base, `/api/sessions/${encodeURIComponent(old.sessions[0].id)}/timeline?layer=main&indexRevision=1`);
  await started.promise;
  assert.equal((await runJob(base, f.repoRoot)).job.status, 'succeeded');
  const retired = await pending;
  assert.equal(retired.status, 409);
  assert.equal(retired.body.code, 'INDEX_REVISION_RETIRED');
  assert.equal(await fs.stat(old.snapshotRoot).then(() => true, () => false), true);
  finish.resolve();
  await completed.promise;
  await waitRemoved(old.snapshotRoot);
  assert.equal((await request(base, '/api/sessions?q=CAPTURED_LIFECYCLE_EVIDENCE&layer=main')).status, 200);
});

test('capture, mapping and publication failures preserve a whole old revision and report stale freshness', async (t) => {
  const f = await fixture(t);
  const old = await f.build();
  let stage = 'capture';
  const server = createServer(old, 0, { opencodeHome: f.dbPath, sessionPrewarm: false,
    buildIndex: async (context) => {
      if (stage === 'capture') return f.build({ ...context, limits: { maxMessages: 1 } });
      if (stage === 'mapping') return f.build({ ...context, onProgress(progress) {
        if (progress.phase === 'parsing') throw Object.assign(new Error('Synthetic mapping budget failure'), { code: 'OPENCODE_BUDGET_EXCEEDED' });
      } });
      const candidate = await f.build(context);
      if (stage === 'publication') candidate.sessions[0].materializationDescriptor.payload.fileName = 'invalid.json';
      return candidate;
    } }); f.servers.push(server);
  const base = await listen(server);
  const files = (await fs.readdir(f.snapshotBase)).sort();
  for (stage of ['capture', 'mapping', 'publication']) {
    const result = await runJob(base, f.repoRoot);
    assert.equal(result.job.status, 'failed', stage);
    assert.equal(result.job.retainedIndexRevision, 1, stage);
    assert.equal(result.job.dataMayBeStale, true, stage);
    const state = (await request(base, '/api/state')).body;
    assert.equal(state.indexRevision, 1);
    assert.equal(state.refreshFailure.dataMayBeStale, true);
    assert.equal(state.refreshFailure.errorCode, result.job.errorCode);
    assert.equal(state.totals.sessionCount, 1);
    const materialized = await materializeSessionForIndex(old, old.sessions[0]);
    assert.match(JSON.stringify(materialized.rawEvents), /CAPTURED_LIFECYCLE_EVIDENCE/);
    for (let i = 0; i < 200 && JSON.stringify((await fs.readdir(f.snapshotBase)).sort()) !== JSON.stringify(files); i++) await tick();
    assert.deepEqual((await fs.readdir(f.snapshotBase)).sort(), files, stage + ' failed candidate cleanup');
  }
  stage = 'success';
  assert.equal((await runJob(base, f.repoRoot)).job.status, 'succeeded');
  const state = (await request(base, '/api/state')).body;
  assert.equal(state.indexRevision, 2);
  assert.equal(state.refreshFailure, undefined);
});

test('first build failure publishes no empty project and reports no retained revision', async (t) => {
  const f = await fixture(t);
  const server = createServer(null, 0, { source: 'opencode', opencodeHome: f.dbPath, sessionPrewarm: false,
    buildIndex: (context) => f.build({ ...context, limits: { maxMessages: 1 } }) }); f.servers.push(server);
  const base = await listen(server);
  const result = await runJob(base, f.repoRoot);
  assert.equal(result.job.status, 'failed');
  assert.equal(result.job.errorCode, 'OPENCODE_CAPTURE_LIMIT');
  assert.equal(result.job.retainedIndexRevision, 0);
  assert.equal(result.job.dataMayBeStale, false);
  const state = await request(base, '/api/state');
  assert.equal(state.body.projectSelected, false);
  assert.equal(state.body.totals, undefined);
  assert.equal((await request(base, '/api/sessions')).status, 409);
});

test('a failed different-project selection cannot advertise the old project as its fallback', async (t) => {
  const f = await fixture(t);
  const old = await f.build();
  const server = createServer(old, 0, { opencodeHome: f.dbPath, sessionPrewarm: false,
    buildIndex: () => { throw Object.assign(new Error('Synthetic selected project failure'), { code: 'OPENCODE_PROJECT_INVALID' }); } });
  f.servers.push(server);
  const base = await listen(server);
  const result = await runJob(base, path.join(f.root, 'different-project'));
  assert.equal(result.job.status, 'failed');
  assert.equal(result.job.retainedIndexRevision, 0);
  assert.equal(result.job.dataMayBeStale, false);
  const state = (await request(base, '/api/state')).body;
  assert.equal(state.repoRoot, f.repoRoot);
  assert.equal(state.refreshFailure, undefined);
});
