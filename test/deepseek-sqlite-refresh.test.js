'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createServer } = require('../server');
const { fixture, sha, user } = require('./helpers/deepseek-sqlite');

async function projectApi(t, { sourceHome, repoRoot }) {
  const server = createServer(null, 0, { source: 'deepseek-harness', dshHome: sourceHome, sessionPrewarm: false });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  async function request(url, body) {
    const options = body ? {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    } : {};
    const response = await fetch(base + url, { ...options, signal: t.signal });
    assert.equal(response.status, body ? 202 : 200, url);
    return response.json();
  }
  async function refresh(target = repoRoot) {
    const started = await request('/api/project', { repoRoot: target });
    const url = '/api/project/status?jobId=' + encodeURIComponent(started.job.id);
    for (;;) {
      const result = await request(url);
      if (!['queued', 'running'].includes(result.job.status)) return result;
    }
  }
  return { base, refresh, request };
}

function failWalCopies(t, file, independent, append, code) {
  // Invalidate the cached version. For the ownership case allow a stable catalog,
  // then change the WAL again as the independent JSONL header is opened.
  append();
  let inject = !independent;
  let copied = false;
  let faults = 0;
  const { open, copyFile } = fs;
  if (independent) {
    t.mock.method(fs, 'open', (source, ...args) => {
      if (source === independent && copied && !inject) {
        append();
        inject = true;
      }
      return open(source, ...args);
    });
  }
  t.mock.method(fs, 'copyFile', async (source, ...args) => {
    if (source !== file + '-wal') return copyFile(source, ...args);
    if (!inject) {
      await copyFile(source, ...args);
      copied = true;
      return;
    }
    faults++;
    if (code === 'DEEPSEEK_DISK_FULL') throw Object.assign(new Error('No space'), { code: 'ENOSPC' });
    await copyFile(source, ...args);
    append();
  });
  return () => faults;
}

test('busy DSH SQLite discovery keeps the last successful project summary', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  f.session('current', 1);
  f.insert(1, user(0, 'current SQLite message'));
  const { base, request } = await projectApi(t, f);
  const first = await request('/api/projects');
  assert.deepEqual(first.projects.map(p => [p.repoRoot, p.sessionCount]), [[f.repoRoot, 1]]);

  f.session('foreign', 2, { cwd: path.dirname(f.repoRoot) });
  let seq = 0;
  const append = () => f.insert(2, user(seq++, 'other project'));
  const faults = failWalCopies(t, f.file, null, append, 'DEEPSEEK_SOURCE_BUSY');
  const failed = await fetch(base + '/api/projects', { signal: t.signal });
  assert.ok(faults() > 0);
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get('retry-after'), '1');
  assert.equal((await failed.json()).code, 'DEEPSEEK_SOURCE_BUSY');
  const cached = await request('/api/projects?summary=1');
  assert.equal(cached.cached, true);
  assert.deepEqual(cached.projects, first.projects);
  assert.equal(cached.sourceDiagnostics.totalCount, 0);

  t.mock.restoreAll();
  const retry = await request('/api/projects');
  assert.equal(retry.projects.length, 2);
  assert.deepEqual((await request('/api/projects?summary=1')).projects, retry.projects);
});

for (const stage of ['catalog', 'JSONL ownership check']) {
  for (const code of ['DEEPSEEK_SOURCE_BUSY', 'DEEPSEEK_DISK_FULL']) {
    const name = `DSH SQLite ${stage} ${code} preserves the selected project until a successful refresh`;
    test(name, { timeout: 15000 }, async t => {
      const f = await fixture(t);
      const header = f.session('imported', 1);
      f.insert(1, user(0, 'current SQLite message'));
      await f.legacy(header, 'obsolete JSONL message');
      // A committed import may lack a published route marker. Exercise that case on copy failure.
      if (code === 'DEEPSEEK_SOURCE_BUSY') {
        await fs.writeFile(path.join(f.dir, sha(header.id) + '.json'), JSON.stringify({ id: header.id, database: f.file }));
      }
      const independent = stage === 'JSONL ownership check'
        ? await f.legacy({ ...header, id: 'independent' }, 'independent message') : null;
      f.session('foreign', 2, { cwd: path.dirname(f.repoRoot) });
      let seq = 0;
      const append = () => f.insert(2, user(seq++, 'other project'));
      append();

      const { request, refresh } = await projectApi(t, f);
      const first = await refresh();
      assert.equal(first.job.status, 'succeeded');
      const revision = first.state.indexRevision;
      const titles = async () => (await request('/api/sessions')).sessions.map(s => s.title).sort();
      const expected = ['current SQLite message'];
      if (independent) expected.push('independent message');
      assert.deepEqual(await titles(), expected);

      const faults = failWalCopies(t, f.file, independent, append, code);
      const failed = await refresh();
      assert.ok(faults() > 0, 'refresh must attempt a new WAL copy at the requested stage');
      assert.equal(failed.job.status, 'failed');
      assert.equal(failed.job.errorCode, code);
      assert.equal(failed.job.retainedIndexRevision, revision);
      assert.equal(failed.job.dataMayBeStale, true);
      const state = await request('/api/state');
      assert.equal(state.indexRevision, revision);
      assert.equal(state.refreshFailure.errorCode, code);
      assert.equal(state.refreshFailure.dataMayBeStale, true);
      assert.equal(state.totals.sessionCount, expected.length);
      assert.deepEqual(await titles(), expected);

      t.mock.restoreAll();
      const timeline = '/api/sessions/deepseek-harness%3Aimported/timeline?layer=main&indexRevision=';
      const messages = async rev => (await request(timeline + rev)).events.map(event => event.preview);
      assert.deepEqual(await messages(revision), ['current SQLite message']);
      f.insert(1, user(1, 'new SQLite message'));
      const retry = await refresh();
      assert.equal(retry.job.status, 'succeeded');
      assert.ok(retry.state.indexRevision > revision);
      assert.equal(retry.state.refreshFailure, undefined);
      assert.equal(retry.state.sourceDiagnostics.totalCount, 0);
      assert.deepEqual(await titles(), expected);
      assert.deepEqual(await messages(retry.state.indexRevision), ['current SQLite message', 'new SQLite message']);
    });
  }
}

test('DSH refresh compares Windows project keys when retaining the last good index', async t => {
  const f = await fixture(t);
  const header = f.session('current', 1, { cwd: 'C:/Project' });
  f.insert(1, user(0, 'current SQLite message'));
  await f.legacy({ ...header, id: 'independent' }, 'independent message');
  const { refresh, request } = await projectApi(t, f);
  const first = await refresh(header.cwd);
  assert.equal(first.state.totals.sessionCount, 2);
  f.db.exec('PRAGMA user_version=4');
  const failed = await refresh('C:/project');
  assert.equal(failed.job.errorCode, 'DEEPSEEK_SCHEMA_UNSUPPORTED');
  assert.equal(failed.job.retainedIndexRevision, first.state.indexRevision);
  assert.equal((await request('/api/sessions')).sessions.length, 2);
});

test('DSH statement errors while parsing SQLite must not publish a partial refresh', async t => {
  const f = await fixture(t);
  const header = f.session('current', 1);
  f.insert(1, user(0, 'current SQLite message'));
  await f.legacy({ ...header, id: 'independent' }, 'independent message');
  const { refresh, request } = await projectApi(t, f);
  const first = await refresh();
  assert.equal(first.state.totals.sessionCount, 2);
  const { prepare } = DatabaseSync.prototype;
  for (const [errcode, code] of [[10, 'DEEPSEEK_SOURCE_UNREADABLE'], [5, 'DEEPSEEK_SOURCE_BUSY'],
    [23, 'DEEPSEEK_PERMISSION_DENIED'], [13, 'DEEPSEEK_DISK_FULL']]) {
    const mock = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...args) {
      if (sql.includes('FROM cold_segments')) throw Object.assign(new Error('statement failed'), { code: 'ERR_SQLITE_ERROR', errcode });
      return prepare.call(this, sql, ...args);
    });
    const failed = await refresh();
    mock.mock.restore();
    assert.equal(failed.job.errorCode, code);
    assert.equal(failed.job.retainedIndexRevision, first.state.indexRevision);
  }
  f.db.exec('DROP TABLE cold_segments');
  const damaged = await refresh();
  assert.equal(damaged.job.errorCode, 'DEEPSEEK_STORAGE_INVALID');
  assert.equal(damaged.job.retainedIndexRevision, first.state.indexRevision);
  assert.equal((await request('/api/sessions')).sessions.length, 2);
});

test('a damaged catalog preserves the active project, checks retained JSONL bytes and admits a different project', { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const h = f.session('imported', 1);
  f.insert(1, user(0, 'SQLite history'));
  await f.legacy(h, 'old copy');
  await f.legacy({ ...h, id: 'independent' }, 'independent history');
  const changed = await f.legacy({ ...h, id: 'changed' }, 'later changed');
  await f.legacy({ ...h, id: 'routed' }, 'later imported');
  const otherRepo = path.join(f.dir, 'other');
  await f.legacy({ ...h, cwd: otherRepo, id: 'other' }, 'other history');
  f.db.close();
  const { base, request, refresh } = await projectApi(t, f);
  const initial = await refresh();
  assert.equal(initial.job.status, 'succeeded');
  const revision = initial.state.indexRevision;
  const original = await fs.readFile(f.file);
  const broken = Buffer.from(original);
  broken[100] = 0;
  await fs.writeFile(f.file, broken);
  const failed = await refresh();
  assert.equal(failed.job.status, 'failed');
  assert.equal(failed.job.errorCode, 'DEEPSEEK_STORAGE_INVALID');
  assert.equal(failed.job.retainedIndexRevision, revision);
  assert.equal(failed.job.historyMayBeIncomplete, true);
  assert.equal((await request('/api/state')).refreshFailure.historyMayBeIncomplete, true);
  const prior = await request('/api/sessions');
  assert.equal(prior.indexRevision, revision);
  assert.equal(prior.sessions.length, 4);
  assert.equal(prior.sessions.filter(s => s.historyMayBeIncomplete).length, 3);
  assert.ok(prior.sessions.some(s => s.title === 'SQLite history' && !s.historyMayBeIncomplete));
  assert.ok(!prior.sessions.some(s => s.title === 'old copy'));

  const timeline = id => '/api/sessions/deepseek-harness%3A' + id + '/timeline?layer=main&indexRevision=' + revision;
  assert.equal((await request(timeline('independent'))).events[0].preview, 'independent history');
  const raw = await request('/api/sessions/deepseek-harness%3Aindependent/timeline?layer=raw&indexRevision=' + revision);
  const rawUrl = '/api/sessions/deepseek-harness%3Aindependent/raw/' + encodeURIComponent(raw.events.at(-1).id);
  assert.match((await request(rawUrl)).raw, /independent history/);
  await fs.appendFile(changed, JSON.stringify(user(1, 'new bytes')) + '\n');
  await fs.writeFile(path.join(f.dir, sha('routed') + '.json'), '{');
  for (const id of ['changed', 'routed']) {
    const denied = await fetch(base + timeline(id));
    assert.equal(denied.status, 409);
    assert.equal((await denied.json()).code, 'INDEXED_SOURCE_STALE');
  }

  const next = await refresh(otherRepo);
  assert.equal(next.job.status, 'succeeded');
  assert.ok(next.state.indexRevision > revision);
  assert.equal(next.state.refreshFailure, undefined);
  const [other] = (await request('/api/sessions')).sessions;
  assert.equal(other.title, 'other history');
  assert.equal(other.historyMayBeIncomplete, true);
  await fs.writeFile(f.file, original);
  const restored = await refresh(otherRepo);
  assert.equal(restored.job.status, 'succeeded');
  assert.equal((await request('/api/sessions')).sessions[0].historyMayBeIncomplete, undefined);
});

test('a healthy replacement cannot silently shorten a previously indexed SQLite Session', async t => {
  const f = await fixture(t);
  const empty = await fixture(t);
  empty.db.close();
  const header = f.session('moved', 1);
  await f.legacy(header, 'earlier');
  f.insert(1, user(0, 'earlier'));
  f.insert(1, user(1, 'continuation'));
  f.db.close();
  const marker = path.join(f.dir, sha('moved') + '.json');
  await fs.writeFile(marker, '{}');
  const { refresh, request } = await projectApi(t, f);
  const before = await refresh();
  assert.equal(before.state.totals.eventCount, 2);
  const suffix = '.unreadable-2026-12-26T01-00-00-000Z';
  await fs.rename(f.file, f.file + suffix);
  await fs.rename(marker, marker + suffix);
  await fs.copyFile(empty.file, f.file);
  const failed = await refresh();
  assert.equal(failed.job.errorCode, 'DEEPSEEK_HISTORY_INCOMPLETE');
  assert.equal(failed.job.retainedIndexRevision, before.state.indexRevision);
  assert.equal((await request('/api/state')).totals.eventCount, 2);

  const fresh = await projectApi(t, f);
  const initial = await fresh.refresh();
  assert.equal(initial.state.totals.eventCount, 1);
  assert.equal((await fresh.request('/api/sessions')).sessions[0].historyMayBeIncomplete, true);
});
