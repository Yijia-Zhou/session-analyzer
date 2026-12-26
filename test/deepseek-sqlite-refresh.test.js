'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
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
  async function refresh() {
    const started = await request('/api/project', { repoRoot });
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
