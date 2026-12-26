'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { fixture, sha, user } = require('./helpers/deepseek-sqlite');
const { buildDeepSeekIndex, discoverDeepSeekProjects, readDeepSeekRawRecord } = require('../src/deepseek-harness');
const { materializeSessionForIndex, buildEventDetailForSession } = require('../src/source-adapters');
const { openSnapshot } = require('../src/deepseek-sqlite-snapshots');

async function project(t) {
  const f = await fixture(t);
  f.header = f.session('target', 1);
  f.insert(1, user(0, 'current'));
  f.session('foreign', 2, { cwd: path.dirname(f.repoRoot) });
  let seq = 0;
  f.append = () => f.insert(2, user(seq++, 'other project'));
  f.append();
  return f;
}

function observeCopies(t, f, after) {
  const copies = { main: 0, wal: 0 };
  const { copyFile } = fs;
  t.mock.method(fs, 'copyFile', async (src, ...args) => {
    await copyFile(src, ...args);
    if (src !== f.file && src !== f.file + '-wal') return;
    const part = src === f.file ? 'main' : 'wal';
    copies[part]++;
    await after?.(part, copies);
  });
  return copies;
}

test('DSH accepts commits during the main copy and retries only the unstable WAL', async t => {
  const f = await project(t);
  const copies = observeCopies(t, f, (part, counts) => {
    if (part === 'main') f.insert(1, user(1, 'while copying'));
    if (part === 'wal' && counts.wal === 1) f.insert(1, user(2, 'newer commit'));
  });
  const index = await buildDeepSeekIndex(f);
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  assert.deepEqual(session.logicalEvents.map(event => event.preview), ['current', 'while copying', 'newer commit']);
  assert.deepEqual(copies, { main: 1, wal: 2 });
});

test('DSH rejects a main copy crossed by a checkpoint and a new WAL cycle', async t => {
  const f = await project(t);
  const copies = observeCopies(t, f, (part, counts) => {
    if (part !== 'main' || counts.main !== 1) return;
    f.insert(1, user(1, 'checkpointed'));
    f.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    f.insert(1, user(2, 'after restart'));
  });
  const index = await buildDeepSeekIndex(f);
  assert.equal(index.sessions[0].counts.userMessages, 3);
  assert.equal(copies.main, 2);
});

test('DSH coalesces concurrent acquisition and reuses idle snapshots across sequential reads', async t => {
  const f = await project(t);
  const copies = observeCopies(t, f);
  const [index] = await Promise.all([buildDeepSeekIndex(f), discoverDeepSeekProjects(f), buildDeepSeekIndex(f)]);
  const s = await materializeSessionForIndex(index, index.sessions[0]);
  const ev = s.logicalEvents[0];
  const raw = () => readDeepSeekRawRecord(index, s, s.rawEvents[1]);
  const detail = () => buildEventDetailForSession(index, s, ev.id, ev.layer);
  await Promise.all([raw(), detail(), raw(), detail()]);
  await raw();
  await detail();
  assert.deepEqual(copies, { main: 1, wal: 1 });
  f.append();
  await Promise.all([detail(), raw()]);
  assert.deepEqual(copies, { main: 1, wal: 2 });
  f.insert(1, user(1, 'changed target'));
  for (const action of [detail, raw]) await assert.rejects(action(), { code: 'INDEXED_SOURCE_STALE' });
});

test('DSH shares ownership evidence across independent JSONL IDs but rechecks unmarked imports and markers', async t => {
  const f = await project(t);
  for (let i = 0; i < 12; i++) await f.legacy({ ...f.header, id: 'independent-' + i });
  const copies = observeCopies(t, f);
  const index = await buildDeepSeekIndex({ ...f, onProgress({ sessionId }) {
    if (sessionId === 'target') f.append();
  } });
  assert.equal(index.sessions.length, 13);
  assert.ok(copies.main <= 2);
  assert.equal(copies.wal, 2);
  const read = n => materializeSessionForIndex(index, index.sessionsById.get('deepseek-harness:independent-' + n));
  await read(0);
  await read(1);
  assert.equal(copies.wal, 2);
  f.session('independent-1', 3);
  await read(0);
  await assert.rejects(read(1), { code: 'INDEXED_SOURCE_STALE' });
  assert.equal(copies.wal, 3);
  await fs.writeFile(path.join(f.dir, sha('independent-2') + '.json'), '{}');
  await assert.rejects(read(2), { code: 'INDEXED_SOURCE_STALE' });
  assert.equal(copies.wal, 3);
});

test('DSH never treats a failed initial capture as proof that an unmarked import is absent', async t => {
  const f = await project(t);
  await f.legacy(f.header, 'obsolete');
  const { copyFile } = fs;
  t.mock.method(fs, 'copyFile', async (src, ...args) => {
    if (src === f.file) throw Object.assign(new Error('disk unavailable'), { code: 'ENOSPC' });
    return copyFile(src, ...args);
  });
  await assert.rejects(buildDeepSeekIndex(f), { code: 'DEEPSEEK_DISK_FULL' });
  await assert.rejects(discoverDeepSeekProjects(f), { code: 'DEEPSEEK_DISK_FULL' });
  t.mock.restoreAll();
  const index = await buildDeepSeekIndex(f);
  assert.deepEqual(index.sessions.map(s => s.title), ['current']);
});

test('DSH pinned reader keeps its own transaction when the WAL changes', async t => {
  const f = await project(t);
  const first = await openSnapshot(f.file);
  try {
    f.insert(1, user(1, 'next version'));
    const second = await openSnapshot(f.file);
    const count = view => view.snapshot.db.prepare('SELECT count(*) AS n FROM events WHERE segment_id=1').get().n;
    try {
      assert.equal(count(first), 1);
      assert.equal(count(second), 2);
    } finally { await second.release(); }
    assert.equal(count(first), 1);
  } finally { await first.release(); }
  assert.equal(first.snapshot.db, null);
});

test('DSH aborting a waiting reader does not cancel the private snapshot being constructed', async t => {
  const f = await project(t);
  const held = Promise.withResolvers();
  const started = Promise.withResolvers();
  const copies = observeCopies(t, f, async part => {
    if (part === 'main') { started.resolve(); await held.promise; }
  });
  const owner = buildDeepSeekIndex(f);
  await started.promise;
  try {
    const controller = new AbortController();
    const waiting = openSnapshot(f.file, controller.signal);
    controller.abort();
    await assert.rejects(waiting, { name: 'AbortError' });
  } finally { held.resolve(); }
  assert.equal((await owner).sessions.length, 1);
  assert.deepEqual(copies, { main: 1, wal: 1 });
});

test('DSH reports a temporary disk failure for SQLite and JSONL reads without invalidating the index', async t => {
  const f = await project(t);
  await f.legacy({ ...f.header, id: 'independent' });
  const index = await buildDeepSeekIndex(f);
  const sessions = await Promise.all(index.sessions.map(s => materializeSessionForIndex(index, s)));
  assert.equal(sessions.length, 2);
  f.append();
  const { copyFile } = fs;
  t.mock.method(fs, 'copyFile', (source, ...args) => {
    if (source === f.file + '-wal') throw Object.assign(new Error('copy failed'), { code: 'ENOSPC' });
    return copyFile(source, ...args);
  });
  const actions = sessions.flatMap(s => [
    () => materializeSessionForIndex(index, index.sessionsById.get(s.id)),
    () => readDeepSeekRawRecord(index, s, s.rawEvents[1]),
    () => buildEventDetailForSession(index, s, s.logicalEvents[0].id, 'main'),
  ]);
  for (const read of actions) await assert.rejects(read(), { code: 'DEEPSEEK_DISK_FULL', statusCode: 507 });
  t.mock.restoreAll();
  for (const read of actions) assert.ok(await read());
});

test('DSH bounds distinct private views without evicting active transactions', async t => {
  const f = await project(t);
  const leases = [];
  try {
    for (let i = 0; i < 4; i++) {
      leases.push(await openSnapshot(f.file));
      f.append();
    }
    await assert.rejects(openSnapshot(f.file), { code: 'DEEPSEEK_SOURCE_BUSY', statusCode: 503 });
    for (const { snapshot } of leases) assert.equal(snapshot.db.isOpen, true);
    await leases.shift().release();
    leases.push(await openSnapshot(f.file));
    assert.equal(leases.at(-1).snapshot.db.prepare('SELECT count(*) AS n FROM events WHERE segment_id = 2').get().n, 5);
  } finally { await Promise.all(leases.map(item => item.release(true))); }
});

test('DSH can refresh copies that inherited read-only file permissions', async t => {
  const f = await project(t);
  const { copyFile } = fs;
  const targets = new Set();
  t.mock.method(fs, 'copyFile', async (src, dest, flags) => {
    await copyFile(src, dest, flags);
    // Simulate a read-only backup without changing the open writer's files.
    await fs.chmod(dest, 0o444);
    targets.add(dest);
  });
  await buildDeepSeekIndex(f);
  assert.equal(targets.size, 2);
  for (const target of targets) assert.ok((await fs.stat(target)).mode & 0o200);
  f.insert(1, user(1, 'after backup'));
  assert.equal((await buildDeepSeekIndex(f)).sessions[0].counts.userMessages, 2);
});

test('DSH detects commits within recycled WAL space even if timestamps are deferred', async t => {
  const f = await project(t);
  for (let i = 0; i < 20; i++) f.append();
  f.db.exec('PRAGMA wal_checkpoint(RESTART)');
  f.insert(1, user(1, 'first commit of the new cycle'));
  const wal = f.file + '-wal';
  const { lstat } = fs;
  const prior = await lstat(wal, { bigint: true });
  t.mock.method(fs, 'lstat', async (file, options) => {
    const stat = await lstat(file, options);
    if (file === wal && options?.bigint) {
      stat.mtimeNs = prior.mtimeNs;
      stat.ctimeNs = prior.ctimeNs;
    }
    return stat;
  });
  const old = await buildDeepSeekIndex(f);
  assert.equal(old.sessions[0].counts.userMessages, 2);
  f.insert(1, user(2, 'same cycle, same file length'));
  assert.equal((await lstat(wal, { bigint: true })).size, prior.size);
  await assert.rejects(materializeSessionForIndex(old, old.sessions[0]), { code: 'INDEXED_SOURCE_STALE' });
  assert.equal((await buildDeepSeekIndex(f)).sessions[0].counts.userMessages, 3);
});
