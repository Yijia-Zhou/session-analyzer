'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { startHistoryServer } = require('../src/history-server');
const { blockReads, openProject } = require('./helpers/jsonl-project');

const complete = { complete: true, unreadableCount: 0 };
const partial = { complete: false, unreadableCount: 1 };
const message = (content) => JSON.stringify({ step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content }) + '\n';

async function projectWithChild(t) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'antigravity-access-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  const root = path.join(home, 'brain');
  const ids = { parent: 'parent', child: 'child' };
  const file = (id, name = 'transcript_full.jsonl') => path.join(root, id, '.system_generated', 'logs', name);
  await fsp.mkdir(repo);
  for (const id of Object.values(ids)) {
    await fsp.mkdir(path.dirname(file(id)), { recursive: true });
    await fsp.writeFile(file(id), message('Text ' + id));
  }
  const db = new DatabaseSync(path.join(home, 'conversation_summaries.db'));
  try {
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, parent_conversation_id TEXT)');
    const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)');
    insert.run(ids.parent, JSON.stringify([pathToFileURL(repo).href]), '');
    insert.run(ids.child, '', ids.parent);
  } finally { db.close(); }
  return { home, repo, root, ids, file };
}

test('Antigravity counts unread files in discovery and both index passes while retaining SQLite parentage', async (t) => {
  const project = await projectWithChild(t);
  const files = blockReads(t);
  const parent = project.file('parent');
  // A blocked full transcript must not silently select a different variant.
  await fsp.writeFile(project.file('parent', 'transcript.jsonl'), message('Compact'));
  files.block(parent, 'EACCES');
  const reader = await openProject(t, 'antigravity', project);
  assert.deepEqual((await reader.state()).sourceAccess, partial);
  const discovery = await reader.read('/api/projects');
  assert.deepEqual(discovery.sourceAccess, partial);
  assert.deepEqual(discovery.projects.map(({ sessionCount }) => sessionCount), [1]);
  assert.equal(discovery.sourceDiagnostics.counts.EACCES, 1);
  const [child] = await reader.sessions();
  assert.deepEqual(await reader.names(), ['child']);
  assert.equal(child.parentSessionId, 'antigravity:parent');
  assert.match(await reader.text(child.id), /Text child/);

  files.unblock(parent);
  assert.deepEqual((await reader.refresh()).state.sourceAccess, complete);
  assert.deepEqual(await reader.names(), ['child', 'parent']);
  for (const [code, reason, after] of [['EBUSY', 'busy', 0], ['EPERM', 'permission_denied', 1], ['EIO', 'unreadable', 0]]) {
    const blocked = files.block(parent, code, { operations: ['read'], after });
    const { state } = await reader.refresh();
    assert.equal(blocked.reads, after + 1);
    assert.deepEqual(state.sourceAccess, partial);
    assert.deepEqual(state.unavailableSessions.samples, [{ id: 'antigravity:parent', reason }]);
    assert.equal(state.sourceDiagnostics.counts[code], 1);
    assert.deepEqual(await reader.names(), ['child']);
  }
  files.unblock(parent);
  const { state } = await reader.refresh();
  assert.deepEqual(state.sourceAccess, complete);
  assert.equal(state.unavailableSessions, undefined);
  assert.deepEqual(await reader.names(), ['child', 'parent']);
});

test('Antigravity isolates denied directories and keeps the installed index on a root failure or a disappearing file', async (t) => {
  const project = await projectWithChild(t);
  const files = blockReads(t);
  const reader = await openProject(t, 'antigravity', project);
  const child = project.file('child');
  const logs = path.dirname(child);
  for (const dir of [path.join(project.root, 'child'), path.dirname(logs), logs]) {
    files.block(dir, 'EACCES');
    const { state } = await reader.refresh();
    assert.deepEqual(state.sourceAccess, partial);
    assert.deepEqual(state.unavailableSessions.samples, [{ id: 'antigravity:child', reason: 'permission_denied' }]);
    assert.deepEqual(await reader.names(), ['parent']);
    assert.deepEqual((await reader.read('/api/projects')).sourceAccess, partial);
    files.unblock(dir);
  }
  const before = (await reader.refresh()).state;
  assert.deepEqual(before.sourceAccess, complete);
  for (const [target, code, reason, after] of [
    [project.root, 'EBUSY', 'busy', 0],
    [project.root, 'ENOENT', 'ownership_unverified', 0],
    [logs, 'ENOENT', 'ownership_unverified', 0],
    [child, 'ENOENT', 'ownership_unverified', 1],
  ]) {
    files.block(target, code, { after });
    const { job, state } = await reader.refresh('failed');
    assert.equal(job.errorCode, code === 'EBUSY' ? 'REFRESH_SOURCE_UNAVAILABLE' : 'REFRESH_SESSIONS_UNVERIFIED');
    assert.deepEqual(job.unavailableSessions.counts, { [reason]: target === project.root ? 2 : 1 });
    assert.equal(state.snapshotId, before.snapshotId);
    files.unblock(target);
  }
  // A settled removal and an invalid envelope are not access failures.
  await fsp.unlink(child);
  await fsp.writeFile(project.file('parent'), '{}\n');
  const { state } = await reader.refresh();
  assert.deepEqual(state.sourceAccess, complete);
  assert.equal(state.sourceDiagnostics.counts.ANTIGRAVITY_TRANSCRIPT_INVALID, 1);
  assert.equal(state.totals.sessionCount, 0);
});

test('an unreadable replacement variant claims its Antigravity conversation ID', async (t) => {
  const project = await projectWithChild(t);
  const files = blockReads(t);
  const reader = await openProject(t, 'antigravity', project);
  const compact = project.file('child', 'transcript.jsonl');
  await fsp.writeFile(compact, message('Compact'));
  await fsp.unlink(project.file('child'));
  files.block(compact, 'EPERM');
  const { job } = await reader.refresh('failed');
  assert.equal(job.errorCode, 'REFRESH_SESSIONS_UNVERIFIED');
  assert.deepEqual(job.unavailableSessions.samples, [{ id: 'antigravity:child', reason: 'ownership_unverified' }]);
  files.unblock(compact);
  assert.deepEqual((await reader.refresh()).state.sourceAccess, complete);
  assert.match(await reader.text('antigravity:child'), /Compact/);
});

test('Antigravity retries denied or busy reads in place and rechecks the indexed evidence', async (t) => {
  const project = await projectWithChild(t);
  const files = blockReads(t);
  const reader = await openProject(t, 'antigravity', project);
  const { snapshotId } = await reader.state();
  const url = (name) => '/api/sessions/' + encodeURIComponent('antigravity:' + name);
  const { events: [event] } = await reader.read(url('parent') + '/timeline');
  const detail = url('parent') + '/events/' + encodeURIComponent(event.id) + '/detail';
  const raw = url('parent') + '/raw/' + encodeURIComponent(event.rawRefs[0].rawId);
  const cold = url('child') + '/timeline';
  for (const [code, status, reason, operation] of [
    ['EACCES', 403, 'permission_denied', 'open'],
    ['EPERM', 403, 'permission_denied', 'read'],
    ['EBUSY', 503, 'busy', 'open'],
  ]) {
    for (const id of Object.values(project.ids)) files.block(project.file(id), code, { operations: [operation] });
    for (const route of [cold, detail, raw]) {
      const response = await fetch(reader.base + route);
      const body = await response.json();
      assert.deepEqual([response.status, body.code, body.reason], [status, 'INDEXED_SOURCE_UNAVAILABLE', reason]);
      assert.equal(response.headers.get('retry-after'), status === 503 ? '1' : null);
      assert.doesNotMatch(body.error, /synthetic failure|\.jsonl/);
    }
  }
  for (const id of Object.values(project.ids)) files.unblock(project.file(id));
  assert.match(await reader.text('antigravity:child'), /Text child/);
  for (const route of [detail, raw]) assert.match(JSON.stringify(await reader.read(route)), /Text parent/);
  assert.equal((await reader.state()).snapshotId, snapshotId);

  await fsp.writeFile(project.file('parent'), message('Changed now'));
  for (const route of [detail, raw]) {
    const response = await fetch(reader.base + route);
    assert.deepEqual([response.status, (await response.json()).code], [409, 'INDEXED_SOURCE_STALE']);
  }
});

test('Antigravity History retries the same reference and rejects a linked parent before inspecting the target', async (t) => {
  const project = await projectWithChild(t);
  const files = blockReads(t);
  const history = await startHistoryServer({ source: 'antigravity', repo: project.repo, antigravityHome: project.home, port: 0 });
  t.after(() => history.close());
  const post = async (operation, body) => {
    const response = await fetch(history.endpoint + '/api/history/' + operation, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const search = await post('search', { query: 'Text parent', layer: 'raw', presentation: 'full' });
  const read = () => post('read', { refs: [search.body.items[0].ref], parts: ['raw'], presentation: 'full' });
  const leaf = project.file('parent');
  files.block(leaf, 'EACCES');
  const denied = await read();
  assert.deepEqual([denied.status, denied.body.error.code, denied.body.error.reason],
    [403, 'INDEXED_SOURCE_UNAVAILABLE', 'permission_denied']);
  files.unblock(leaf);
  assert.match(JSON.stringify((await read()).body), /Text parent/);

  const dir = path.join(project.root, 'parent');
  const outside = path.join(project.home, 'outside');
  await fsp.rename(dir, outside);
  await fsp.symlink(outside, dir, process.platform === 'win32' ? 'junction' : 'dir');
  const original = fsp.lstat;
  t.mock.method(fsp, 'lstat', async (target, ...args) => {
    if (target === leaf) throw Object.assign(new Error('Inaccessible linked target'), { code: 'EACCES' });
    return original(target, ...args);
  });
  const stale = await read();
  assert.deepEqual([stale.status, stale.body.error.code], [400, 'STALE_REFERENCE']);
});
