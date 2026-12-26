'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: delay } = require('node:timers/promises');
const { createServer } = require('../server');
const { fixture, sha, user } = require('./helpers/deepseek-sqlite');

async function projectApi(t, { sourceHome, repoRoot }) {
  const server = createServer(null, 0, { source: 'deepseek-harness', dshHome: sourceHome, sessionPrewarm: false });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  async function request(url, body, expectedStatus = body ? 202 : 200) {
    const options = body ? {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    } : {};
    const response = await fetch(base + url, { ...options, signal: t.signal });
    assert.equal(response.status, expectedStatus, url);
    return response.json();
  }
  async function refresh(target = repoRoot, confirmSqliteLossJobId) {
    const started = await request('/api/project', { repoRoot: target, confirmSqliteLossJobId });
    const url = '/api/project/status?jobId=' + encodeURIComponent(started.job.id);
    for (let attempt = 0; attempt < 3000; attempt++) {
      await delay(5, undefined, { signal: t.signal });
      const result = await request(url);
      if (!['queued', 'running'].includes(result.job.status)) return result;
    }
    assert.fail('Timed out waiting for project refresh ' + started.job.id);
  }
  return { base, refresh, request };
}

async function assertStale(request, url, reason) {
  const stale = await request(url, undefined, 409);
  assert.equal(stale.code, 'INDEXED_SOURCE_STALE', url);
  assert.equal(stale.reason, reason, url);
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
      assert.equal(failed.job.sqliteLossCount, undefined);
      const state = await request('/api/state');
      assert.equal(state.indexRevision, revision);
      assert.equal(state.refreshFailure.errorCode, code);
      assert.equal(state.refreshFailure.dataMayBeStale, true);
      assert.equal(state.refreshFailure.sqliteLossCount, undefined);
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
    assert.equal(failed.job.sqliteLossCount, undefined);
  }
  f.db.exec('DROP TABLE cold_segments');
  const damaged = await refresh();
  assert.equal(damaged.job.errorCode, 'DEEPSEEK_STORAGE_INVALID');
  assert.equal(damaged.job.sqliteLossCount, 1);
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
  assert.equal(failed.job.sqliteLossCount, 1);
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

for (const reimport of [false, true]) {
  const target = reimport ? 'a shorter SQLite reimport' : 'a JSONL fallback';
  test('a healthy replacement requires confirmation for ' + target, async t => {
    const f = await fixture(t);
    const replacement = await fixture(t);
    replacement.session('new', 1, { cwd: f.repoRoot });
    replacement.insert(1, user(0, 'new history'));
    if (reimport) {
      replacement.session('moved', 2, { cwd: f.repoRoot });
      replacement.insert(2, user(0, 'earlier'));
    }
    replacement.db.close();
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
    await fs.copyFile(replacement.file, f.file);
    if (reimport) await fs.writeFile(marker, '{}');
    const failed = await refresh();
    assert.equal(failed.job.errorCode, 'DEEPSEEK_HISTORY_INCOMPLETE');
    assert.equal(failed.job.sqliteLossCount, 1);
    assert.equal(failed.job.retainedIndexRevision, before.state.indexRevision);
    const retained = await request('/api/state');
    assert.equal(retained.totals.sessionCount, 1);
    assert.equal(retained.refreshFailure.sqliteLossCount, 1);
    assert.equal(retained.refreshFailure.jobId, failed.job.id);

    async function checkReplacement(result, get) {
      assert.equal(result.job.status, 'succeeded');
      assert.equal(result.state.refreshFailure, undefined);
      assert.ok(result.state.sourceDiagnostics.counts.DEEPSEEK_HISTORY_INCOMPLETE);
      const { sessions } = await get('/api/sessions');
      assert.equal(sessions.length, 2);
      const moved = sessions.find(s => s.sourceSessionId === 'moved');
      assert.equal(moved.sourceFile.endsWith('.sqlite'), reimport);
      assert.equal(moved.historyMayBeIncomplete, true);
      assert.equal(sessions.find(s => s.sourceSessionId === 'new').historyMayBeIncomplete, undefined);
      const timeline = await get('/api/sessions/deepseek-harness%3Amoved/timeline?layer=main&indexRevision=' + result.state.indexRevision);
      assert.equal(timeline.session.historyMayBeIncomplete, true);
      assert.deepEqual(timeline.events.map(e => e.preview), ['earlier']);
    }

    const fresh = await projectApi(t, f);
    await checkReplacement(await fresh.refresh(), fresh.request);
    const accepted = await refresh(f.repoRoot, failed.job.id);
    await checkReplacement(accepted, request);
    assert.ok(accepted.state.indexRevision > before.state.indexRevision);
    await request('/api/project', { repoRoot: f.repoRoot, confirmSqliteLossJobId: failed.job.id }, 409);
    await checkReplacement(await refresh(), request);
  });
}

for (const error of ['DEEPSEEK_SCHEMA_UNSUPPORTED', 'DEEPSEEK_STORAGE_INVALID']) {
  test('independent JSONL updates remain refreshable throughout ' + error, async t => {
    const f = await fixture(t);
    const file = await f.legacy({
      id: 'standalone', version: 4, cwd: f.repoRoot, createdAt: 1234, isSeeded: false, delegationDepth: 0,
    }, 'earlier');
    if (error === 'DEEPSEEK_SCHEMA_UNSUPPORTED') f.db.exec('PRAGMA user_version=4');
    else {
      f.db.close();
      const bytes = await fs.readFile(f.file);
      bytes[100] = 0;
      await fs.writeFile(f.file, bytes);
    }
    const { refresh, request } = await projectApi(t, f);
    const first = await refresh();
    assert.equal(first.state.totals.eventCount, 1);
    const timeline = '/api/sessions/deepseek-harness%3Astandalone/timeline?layer=main&indexRevision=';
    await fs.appendFile(file, JSON.stringify(user(1, 'new content')) + '\n');
    const stale = await request(timeline + first.state.indexRevision, undefined, 409);
    assert.equal(stale.code, 'INDEXED_SOURCE_STALE');
    for (let i = 0; i < 2; i++) {
      const next = await refresh();
      assert.equal(next.job.status, 'succeeded');
      assert.ok(next.state.sourceDiagnostics.counts[error]);
      const current = await request(timeline + next.state.indexRevision);
      assert.equal(current.session.historyMayBeIncomplete, true);
      assert.deepEqual(current.events.map(e => e.preview), ['earlier', 'new content']);
    }
  });
}

test('confirmed JSONL fallback remembers an import even when the writer never published its marker', async t => {
  const f = await fixture(t);
  const header = f.session('old', 1);
  f.insert(1, user(0, 'first'));
  f.insert(1, user(1, 'second'));
  await f.legacy(header, 'first');
  f.db.close();
  const { refresh, request } = await projectApi(t, f);
  assert.equal((await refresh()).state.totals.eventCount, 2);
  await fs.rename(f.file, f.file + '.unreadable-2026-12-26T01-00-00-000Z');
  const failed = await refresh();
  assert.equal(failed.job.sqliteLossCount, 1);
  for (const confirmation of [failed.job.id, undefined]) {
    const result = await refresh(f.repoRoot, confirmation);
    assert.equal(result.job.status, 'succeeded');
    assert.equal(result.state.totals.eventCount, 1);
    assert.equal((await request('/api/sessions')).sessions[0].historyMayBeIncomplete, true);
  }
});

test('a corrupt SQLite event page in another project does not block new local Sessions', async t => {
  const f = await fixture(t);
  const pageSize = f.db.prepare('PRAGMA page_size').get().page_size;
  f.db.exec('CREATE UNIQUE INDEX events_by_segment ON events(segment_id, seq)');
  function add(id, segment, cwd = f.repoRoot) {
    f.session(id, segment, { cwd });
    const text = ('payload for ' + id).padEnd(Math.floor(pageSize * 0.6));
    f.insert(segment, user(0, text));
    return text;
  }
  add('existing', 1);
  const foreign = add('foreign', 2, path.dirname(f.repoRoot));
  const { refresh, request } = await projectApi(t, f);
  assert.equal((await refresh()).state.totals.sessionCount, 1);
  add('new', 3);
  f.db.close();
  const bytes = await fs.readFile(f.file);
  const leaf = Math.floor(bytes.indexOf(foreign) / pageSize) * pageSize;
  assert.ok(leaf > 0);
  assert.equal(bytes[leaf], 0x0d);
  bytes[leaf] = 0;
  await fs.writeFile(f.file, bytes);
  const next = await refresh();
  assert.equal(next.job.status, 'succeeded');
  assert.ok(next.state.sourceDiagnostics.counts.DEEPSEEK_STORAGE_INVALID);
  assert.deepEqual((await request('/api/sessions')).sessions.map(s => s.sourceSessionId).sort(), ['existing', 'new']);
});

test('SQLite loss confirmation is limited to the failed job, project and affected Sessions', async t => {
  const f = await fixture(t);
  const a = f.session('a', 1);
  f.insert(1, user(0, 'first'));
  f.session('b', 2);
  f.insert(2, user(0, 'second'));
  const { refresh, request } = await projectApi(t, f);
  const first = await refresh();
  f.session('c', 3);
  f.insert(3, user(0, 'new'));
  // A different Session replaces the omitted one, so counts alone cannot detect the loss.
  const update = f.db.prepare('UPDATE sessions SET header=? WHERE session_id=?');
  update.run('{', 'a');
  const failed = await refresh();
  assert.equal(failed.job.status, 'failed');
  assert.equal(failed.job.sqliteLossCount, 1);
  await request('/api/project', { repoRoot: path.dirname(f.repoRoot), confirmSqliteLossJobId: failed.job.id }, 409);
  update.run(JSON.stringify(a), 'a');
  update.run('{', 'b');
  const changed = await refresh(f.repoRoot, failed.job.id);
  assert.equal(changed.job.status, 'failed');
  assert.equal(changed.job.sqliteLossCount, 1);
  assert.equal(changed.job.retainedIndexRevision, first.state.indexRevision);
  await request('/api/project', { repoRoot: f.repoRoot, confirmSqliteLossJobId: failed.job.id }, 409);
  assert.equal((await refresh(f.repoRoot, changed.job.id)).job.status, 'succeeded');
  assert.deepEqual((await request('/api/sessions')).sessions.map(s => s.sourceSessionId).sort(), ['a', 'c']);
});

for (const fallback of [false, true]) {
  const source = fallback ? 'JSONL fallback' : 'SQLite';
  test(source + ' confirmation rejects further shrinkage but permits growth below the old count', async t => {
    const f = await fixture(t);
    const header = f.session('shorter', 1);
    for (let i = 0; i < 4; i++) f.insert(1, user(i, 'message ' + i));
    const { refresh, request } = await projectApi(t, f);
    const { state } = await refresh();
    const timeline = '/api/sessions/deepseek-harness%3Ashorter/timeline?layer=main&indexRevision=';
    const file = fallback && await f.legacy(header, 'message 0');
    const append = event => fallback
      ? fs.appendFile(file, JSON.stringify(event) + '\n') : f.insert(1, event);
    if (fallback) {
      f.db.exec('DELETE FROM sessions');
      await append(user(1, 'message 1'));
    } else f.db.exec('DELETE FROM events WHERE seq >= 2');
    const first = await refresh();
    assert.equal(first.job.sqliteLossCount, 1);
    await assertStale(request, timeline + state.indexRevision, 'sqlite_shorter');

    if (fallback) await f.legacy(header, 'message 0');
    else f.db.exec('DELETE FROM events WHERE seq >= 1');
    const worse = await refresh(f.repoRoot, first.job.id);
    assert.equal(worse.job.status, 'failed');
    assert.equal(worse.job.sqliteLossCount, 1);
    assert.equal(worse.job.retainedIndexRevision, state.indexRevision);

    await append(user(1, 'new continuation'));
    const accepted = await refresh(f.repoRoot, worse.job.id);
    assert.equal(accepted.job.status, 'succeeded');
    const current = await request(timeline + accepted.state.indexRevision);
    assert.equal(current.session.sourceFile.endsWith('.jsonl'), fallback);
    assert.deepEqual(current.events.map(e => e.preview), ['message 0', 'new continuation']);
  });
}

test('confirmation rejects a change of loss type at equal Raw count and allows restored IDs to drop out', async t => {
  const f = await fixture(t);
  const a = f.session('a', 1);
  f.session('b', 2);
  for (const segment of [1, 2]) {
    f.insert(segment, user(0, 'first'));
    f.insert(segment, user(1, 'second'));
  }
  const { refresh, request } = await projectApi(t, f);
  const first = await refresh();
  f.db.exec('DELETE FROM events WHERE seq = 1');
  const shorter = await refresh();
  assert.equal(shorter.job.sqliteLossCount, 2);
  f.db.exec("DELETE FROM sessions WHERE session_id = 'a'");
  await f.legacy(a, 'first');
  const changed = await refresh(f.repoRoot, shorter.job.id);
  assert.equal(changed.job.status, 'failed');
  assert.equal(changed.job.sqliteLossCount, 2);
  assert.equal(changed.job.retainedIndexRevision, first.state.indexRevision);
  f.insert(2, user(1, 'second'));
  const accepted = await refresh(f.repoRoot, changed.job.id);
  assert.equal(accepted.job.status, 'succeeded');
  const { sessions } = await request('/api/sessions');
  assert.deepEqual(sessions.map(s => [s.sourceSessionId, path.extname(s.sourceFile), s.rawEventCount]).sort(),
    [['a', '.jsonl', 2], ['b', '.sqlite', 3]]);
});

test('new marker and SQL claims protect former JSONL Sessions even without prior SQLite history', async t => {
  const f = await fixture(t);
  for (const id of ['warm', 'cold']) {
    await f.legacy({ id, version: 4, cwd: f.repoRoot, createdAt: 1234, isSeeded: false, delegationDepth: 0 }, id);
  }
  const { refresh, request } = await projectApi(t, f);
  const { state } = await refresh();
  const root = id => '/api/sessions/deepseek-harness%3A' + id + '/';
  const timeline = (id, layer = 'main') => root(id) + 'timeline?layer=' + layer + '&indexRevision=' + state.indexRevision;
  const warm = await request(timeline('warm'));
  const raw = await request(timeline('warm', 'raw'));
  const detailUrl = root('warm') + 'events/' + encodeURIComponent(warm.events[0].id) + '/detail?layer=main';
  const rawUrl = root('warm') + 'raw/' + encodeURIComponent(raw.events.at(-1).id);
  await fs.writeFile(path.join(f.dir, sha('warm') + '.json'), '{}');
  f.session('cold', 1);
  f.insert(1, user(0, 'imported cold'));
  f.db.exec('PRAGMA user_version=4');
  await assertStale(request, timeline('warm'));
  const failed = await refresh();
  assert.equal(failed.job.errorCode, 'DEEPSEEK_SCHEMA_UNSUPPORTED');
  assert.equal(failed.job.sqliteLossCount, 2);
  assert.equal(failed.job.retainedIndexRevision, state.indexRevision);
  assert.equal((await request('/api/sessions?q=warm')).sessions[0].sourceSessionId, 'warm');
  for (const url of [timeline('warm'), timeline('cold'), detailUrl, rawUrl]) {
    await assertStale(request, url, 'sqlite_missing_import');
  }
  f.db.exec('PRAGMA user_version=3');
  f.session('warm', 2);
  f.insert(2, user(0, 'imported warm'));
  const recovered = await refresh();
  assert.equal(recovered.job.status, 'succeeded');
  assert.equal(recovered.state.refreshFailure, undefined);
  assert.deepEqual((await request('/api/sessions')).sessions.map(s => s.title).sort(), ['imported cold', 'imported warm']);
});

test('a corrupt database header counts both SQLite and newly routed JSONL disappearances', async t => {
  const f = await fixture(t);
  const header = f.session('prior', 1);
  f.insert(1, user(0, 'prior'));
  for (const id of ['a', 'b', 'independent']) await f.legacy({ ...header, id }, id);
  f.db.close();
  const { refresh, request } = await projectApi(t, f);
  const { state } = await refresh();
  const timeline = id => '/api/sessions/deepseek-harness%3A' + id + '/timeline?layer=main';
  for (const id of ['a', 'b']) await fs.writeFile(path.join(f.dir, sha(id) + '.json'), '{');
  const damaged = await fs.readFile(f.file);
  damaged.fill(0, 0, 16);
  await fs.writeFile(f.file, damaged);
  await assertStale(request, timeline('prior'));
  const { job } = await refresh();
  assert.equal(job.sqliteLossCount, 3);
  assert.equal(job.retainedIndexRevision, state.indexRevision);
  await assertStale(request, timeline('prior'), 'sqlite_missing');
  await assertStale(request, timeline('a'), 'sqlite_missing_import');
  const accepted = await refresh(f.repoRoot, job.id);
  assert.equal(accepted.job.status, 'succeeded');
  assert.equal(state.totals.sessionCount - accepted.state.totals.sessionCount, job.sqliteLossCount);
  assert.deepEqual((await request('/api/sessions')).sessions.map(s => s.sourceSessionId), ['independent']);
});

test('a blocked mixed refresh reports losses and stale reasons for the affected Sessions only', async t => {
  const f = await fixture(t);
  const header = f.session('missing', 1);
  f.insert(1, user(0, 'first'));
  f.session('growing', 2);
  f.insert(2, user(0, 'second'));
  for (const id of ['broken', 'migrated', 'edited']) await f.legacy({ ...header, id }, id);
  const partial = await f.legacy({ ...header, id: 'partial' }, 'original');
  await fs.appendFile(partial, JSON.stringify(user(1, 'missing continuation')) + '\n');
  const deleted = await f.legacy({ ...header, id: 'deleted' });
  const { refresh, request } = await projectApi(t, f);
  const { state } = await refresh();
  const timeline = (id, revision = state.indexRevision) =>
    '/api/sessions/deepseek-harness%3A' + id + '/timeline?layer=main&indexRevision=' + revision;
  await request(timeline('migrated'));
  f.db.exec("DELETE FROM sessions WHERE session_id = 'missing'");
  f.insert(2, user(1, 'continued'));
  f.session('broken', 3);
  f.insert(3, user(0, 'unreadable'), 2); // Valid SQL header but the event cannot be decoded.
  f.session('migrated', 4);
  f.insert(4, user(0, 'imported'));
  f.session('partial', 5);
  f.insert(5, user(0, 'original'));
  await fs.unlink(deleted);
  await f.legacy({ ...header, id: 'edited' }, 'rewritten');
  await assertStale(request, timeline('migrated'));
  const failed = await refresh();
  assert.equal(failed.job.status, 'failed');
  assert.equal(failed.job.sqliteLossCount, 3);
  assert.equal(failed.job.sqliteLosses, undefined);
  assert.equal(failed.job.sqliteCandidates, undefined);
  const retained = await request('/api/state');
  assert.equal(retained.indexRevision, state.indexRevision);
  assert.equal(retained.refreshFailure.sqliteLossCount, 3);
  assert.equal(retained.totals.sessionCount, 7);
  await assertStale(request, timeline('missing'), 'sqlite_missing');
  await assertStale(request, timeline('broken'), 'sqlite_missing_import');
  await assertStale(request, timeline('partial'), 'sqlite_shorter');
  await assertStale(request, timeline('migrated'), 'sqlite_pending');
  await assertStale(request, timeline('growing'), 'sqlite_pending');
  await assertStale(request, timeline('deleted'));
  await assertStale(request, timeline('edited'));
  const accepted = await refresh(f.repoRoot, failed.job.id);
  assert.equal(accepted.job.status, 'succeeded');
  assert.deepEqual((await request('/api/sessions')).sessions.map(s => s.sourceSessionId).sort(),
    ['edited', 'growing', 'migrated', 'partial']);
  f.insert(5, user(1, 'new continuation'));
  await assertStale(request, timeline('partial', accepted.state.indexRevision));
});

test('a confirmed SQLite loss never bypasses a new operational failure', async t => {
  const f = await fixture(t);
  const h = f.session('existing', 1);
  f.insert(1, user(0, 'first'));
  f.session('second', 2);
  f.insert(2, user(0, 'second'));
  await f.legacy({ ...h, id: 'legacy' });
  const { refresh, request } = await projectApi(t, f);
  const first = await refresh();
  f.db.exec('PRAGMA user_version=4');
  const loss = await refresh();
  assert.equal(loss.job.sqliteLossCount, 2);
  assert.equal((await request('/api/state')).refreshFailure.sqliteLossCount, 2);
  const faults = failWalCopies(t, f.file, null, () => f.insert(1, user(1, 'new')), 'DEEPSEEK_DISK_FULL');
  const retry = await refresh(f.repoRoot, loss.job.id);
  assert.ok(faults() > 0);
  assert.equal(retry.job.errorCode, 'DEEPSEEK_DISK_FULL');
  assert.equal(retry.job.retainedIndexRevision, first.state.indexRevision);
  assert.equal(retry.job.sqliteLossCount, undefined);
  await request('/api/project', { repoRoot: f.repoRoot, confirmSqliteLossJobId: retry.job.id }, 409);
  t.mock.restoreAll();
  f.db.exec("PRAGMA user_version=3; DELETE FROM sessions WHERE session_id = 'existing'");
  await assertStale(request, '/api/sessions/deepseek-harness%3Aexisting/timeline?layer=main');
});

for (const condition of ['damaged page', 'truncated file', 'unsupported schema']) {
  test('JSONL reads warn before any refresh on SQLite ' + condition, async t => {
    const f = await fixture(t);
    const h = f.session('sqlite', 1);
    f.insert(1, user(0, 'database'));
    for (const id of ['cold', 'warm', 'imported']) await f.legacy({ ...h, id }, id + ' message');
    const changed = await f.legacy({ ...h, id: 'changed' }, 'original');
    const { refresh, request } = await projectApi(t, f);
    const { state } = await refresh();
    const root = id => '/api/sessions/deepseek-harness%3A' + id + '/';
    const timeline = (id, layer = 'main') => root(id) + 'timeline?layer=' + layer + '&indexRevision=' + state.indexRevision;
    assert.equal((await request(timeline('warm'))).session.historyMayBeIncomplete, undefined);
    if (condition === 'unsupported schema') {
      f.db.exec('PRAGMA user_version=4');
      f.session('imported', 2); // New positive claim, even without a published route.
    } else {
      f.db.close();
      const bytes = await fs.readFile(f.file);
      bytes[100] = 0;
      await fs.writeFile(f.file, condition === 'truncated file' ? bytes.subarray(0, 10) : bytes);
    }

    for (const id of ['warm', 'cold']) {
      const main = await request(timeline(id));
      assert.equal(main.historyMayBeIncomplete, true);
      assert.equal(main.session.historyMayBeIncomplete, true);
      assert.equal(main.events[0].preview, id + ' message');
      const detail = await request(root(id) + 'events/' + encodeURIComponent(main.events[0].id) + '/detail?layer=main');
      assert.equal(detail.historyMayBeIncomplete, true);
      const raw = await request(timeline(id, 'raw'));
      assert.equal(raw.historyMayBeIncomplete, true);
      const record = await request(root(id) + 'raw/' + encodeURIComponent(raw.events.at(-1).id));
      assert.equal(record.historyMayBeIncomplete, true);
      assert.deepEqual(JSON.parse(record.raw), user(0, id + ' message'));
    }
    const list = await request('/api/sessions');
    assert.equal(list.indexRevision, state.indexRevision);
    assert.equal(list.sessions.find(s => s.sourceSessionId === 'warm').historyMayBeIncomplete, true);
    assert.equal(list.sessions.find(s => s.sourceSessionId === 'sqlite').historyMayBeIncomplete, undefined);
    assert.equal((await request('/api/sessions?q=cold')).sessions[0].historyMayBeIncomplete, true);
    assert.equal((await request('/api/state')).refreshFailure, undefined);

    await fs.writeFile(path.join(f.dir, sha('warm') + '.json'), '{');
    await fs.appendFile(changed, JSON.stringify(user(1, 'new content')) + '\n');
    const blocked = condition === 'unsupported schema' ? ['warm', 'imported', 'changed'] : ['warm', 'changed'];
    for (const id of blocked) {
      const stale = await request(timeline(id), undefined, 409);
      assert.equal(stale.code, 'INDEXED_SOURCE_STALE');
    }
  });
}

test('loss confirmation from an earlier server instance cannot authorize different losses', async t => {
  const f = await fixture(t);
  for (const [name, segment] of [['first', 1], ['second', 2]]) {
    f.session(name, segment);
    f.insert(segment, user(0, name));
    f.insert(segment, user(1, 'continuation'));
  }
  const old = await projectApi(t, f);
  await old.refresh();
  f.db.exec('DELETE FROM events WHERE seq=1 AND segment_id=1');
  const earlier = await old.refresh();
  assert.equal(earlier.job.sqliteLossCount, 1);

  f.insert(1, user(1, 'continuation'));
  const current = await projectApi(t, f);
  await current.refresh();
  f.db.exec('DELETE FROM events WHERE seq=1 AND segment_id=2');
  const later = await current.refresh();
  assert.equal(later.job.sqliteLossCount, 1);
  const rejected = await current.request('/api/project', { repoRoot: f.repoRoot, confirmSqliteLossJobId: earlier.job.id }, 409);
  assert.equal(rejected.code, 'INDEX_REVISION_RETIRED');
  assert.equal((await current.refresh(f.repoRoot, later.job.id)).job.status, 'succeeded');
});

test('a denied root probe reports root permissions and preserves the current project', async t => {
  const f = await fixture(t);
  f.session('kept', 1);
  f.insert(1, user(0, 'still listed'));
  const { refresh, request } = await projectApi(t, f);
  const first = await refresh();
  const { lstat, access } = fs;
  const denied = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
  t.mock.method(fs, 'lstat', (target, ...args) => target === f.dir ? denied() : lstat(target, ...args));
  assert.equal((await refresh()).job.errorCode, 'DEEPSEEK_PERMISSION_DENIED');
  t.mock.method(fs, 'access', (target, ...args) => target === f.sourceHome ? denied() : access(target, ...args));
  const failed = await refresh();
  assert.equal(failed.job.status, 'failed');
  assert.equal(failed.job.errorCode, 'SOURCE_ROOT_UNREADABLE');
  assert.equal((await request('/api/sessions')).indexRevision, first.state.indexRevision);
});
