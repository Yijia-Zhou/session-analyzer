'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const Module = require('node:module');
const path = require('node:path');
const { createServer } = require('../server');
const { buildDeepSeekIndex, deepSeekAdapter, discoverDeepSeekProjects, readDeepSeekRawRecord } = require('../src/deepseek-harness');
const { materializeSessionForIndex } = require('../src/source-adapters');
const { normalizeError: openCodeError } = require('../src/opencode-storage');
const { deepSeekSqliteError, loadSqlite } = require('../src/sqlite-errors');
const { fixture, sha, user } = require('./helpers/deepseek-sqlite');

const failure = props => Object.assign(new Error('PRIVATE_FILE_OR_PAYLOAD'), props);

test('SQLite primary and extended results and OS errors retain source-specific public codes', () => {
  for (const [causes, deepSeek, openCode, status] of [
    [[{ code: 'ENOSPC' }, { code: 'EDQUOT' }, { errcode: 13 }], 'DISK_FULL', 'DISK_FULL', 507],
    [[{ code: 'EACCES', errno: 13 }, { code: 'EPERM' }, { code: 'EROFS' }, { errcode: 3 }, { errcode: 264 },
      { errcode: 23 }], 'PERMISSION_DENIED', 'PERMISSION_DENIED', 403],
    [[{ code: 'EBUSY' }, { errcode: 517 }, { errcode: 262 }, { message: 'database is locked' }],
      'SOURCE_BUSY', 'DATABASE_BUSY', 503],
    [[{ errcode: 11 }, { errcode: 26 }], 'STORAGE_INVALID', 'DATABASE_INVALID', 422],
    [[{ code: 'EIO', errno: 5 }, { errcode: 266 }, { errcode: 14 }],
      'SOURCE_UNREADABLE', 'SOURCE_UNREADABLE', 422],
    [[{ code: 'ERR_UNKNOWN_BUILTIN_MODULE' }], 'SQLITE_UNAVAILABLE', 'SQLITE_UNAVAILABLE', 501],
  ]) {
    for (const fields of causes) {
      const cause = failure(fields);
      for (const [error, code] of [[deepSeekSqliteError(cause), 'DEEPSEEK_' + deepSeek],
        [openCodeError(cause), 'OPENCODE_' + openCode]]) {
        assert.equal(error.code, code);
        assert.equal(error.statusCode, status);
        assert.equal(error.cause, cause);
        assert.doesNotMatch(error.message + JSON.stringify(error), /PRIVATE_FILE_OR_PAYLOAD/);
      }
    }
  }
  assert.equal(openCodeError(failure({ code: 'ENOENT' })).code, 'OPENCODE_DATABASE_NOT_FOUND');
  assert.match(deepSeekSqliteError(failure({ errcode: 11 })).message, /corrupt/);
  assert.match(deepSeekSqliteError(failure({ errcode: 26 })).message, /not a valid database/);
});

test('cancellation, stale reads and adapter errors pass through unchanged', () => {
  for (const fields of [{ name: 'AbortError' }, { code: 'INDEXED_SOURCE_STALE' }]) {
    const cause = failure(fields);
    assert.equal(deepSeekSqliteError(cause), cause);
    assert.equal(openCodeError(cause), cause);
  }
  const dsh = failure({ code: 'DEEPSEEK_STORAGE_INVALID' });
  const openCode = failure({ code: 'OPENCODE_CAPTURE_LIMIT' });
  assert.equal(deepSeekSqliteError(dsh), dsh);
  assert.equal(openCodeError(openCode), openCode);
});

test('unavailable SQLite reports degraded history and preserves independent JSONL reads', async t => {
  const f = await fixture(t);
  const header = f.session('imported', 1);
  await f.legacy(header);
  await fs.writeFile(path.join(f.dir, sha(header.id) + '.json'), 'unreadable marker');
  await f.legacy({ ...header, id: 'independent' }, 'available message');
  const original = Module._load;
  t.mock.method(Module, '_load', function (id, ...args) {
    if (id === 'node:sqlite') throw failure({ code: 'ERR_UNKNOWN_BUILTIN_MODULE' });
    return original.call(this, id, ...args);
  });
  const reports = [];
  const projects = await discoverDeepSeekProjects({ ...f, onDiagnostic: report => reports.push(report) });
  assert.deepEqual(projects.map(p => [p.repoRoot, p.sessionCount]), [[f.repoRoot, 1]]);
  assert.ok(reports.some(r => r.code === 'DEEPSEEK_SQLITE_UNAVAILABLE'));
  const index = await buildDeepSeekIndex(f);
  assert.ok(index.sourceDiagnostics.counts.DEEPSEEK_SQLITE_UNAVAILABLE);
  assert.doesNotMatch(JSON.stringify([reports, index.sourceDiagnostics]), /PRIVATE_FILE_OR_PAYLOAD/);
  assert.deepEqual(index.sessions.map(s => s.sourceSessionId), ['independent']);
  assert.equal(index.sessions[0].historyMayBeIncomplete, true);
  assert.equal((await deepSeekAdapter.query.filterSessions(index, { q: 'available message' })).matchingEventTotal, 1);
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  const raw = await readDeepSeekRawRecord(index, session, session.rawEvents[1]);
  assert.deepEqual(JSON.parse(raw.raw), user(0, 'available message'));
  const plain = await buildDeepSeekIndex({ repoRoot: f.repoRoot, sourceHome: path.join(f.sourceHome, 'project') });
  assert.equal(plain.sessions.length, 2);
  assert.ok(plain.sessions.every(s => !Object.hasOwn(s, 'historyMayBeIncomplete')));
});

test('missing statement capabilities fail before opening a database', t => {
  const original = Module._load;
  const sqlite = { DatabaseSync: class {}, StatementSync: class {} };
  t.mock.method(Module, '_load', function (id, ...args) {
    return id === 'node:sqlite' ? sqlite : original.call(this, id, ...args);
  });
  assert.throws(() => loadSqlite(), { code: 'SQLITE_UNAVAILABLE' });
  sqlite.StatementSync.prototype.iterate = () => {};
  assert.equal(loadSqlite(), sqlite.DatabaseSync);
  assert.throws(() => loadSqlite({ readBigInts: true }), { code: 'SQLITE_UNAVAILABLE' });
});

test('HTTP reads expose actionable SQLite failures without leaking causes or unknown server errors', async t => {
  const f = await fixture(t);
  f.session('read', 1);
  f.insert(1, user(0, 'synthetic event'));
  const index = await buildDeepSeekIndex(f);
  let error;
  const server = createServer(index, 0, { sessionPrewarm: false, materializeSession: async () => { throw error; } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/sessions/' + encodeURIComponent(index.sessions[0].id) + '/timeline';
  for (const [cause, status, code] of [
    [{ code: 'ENOSPC' }, 507, 'DEEPSEEK_DISK_FULL'],
    [{ code: 'EROFS' }, 403, 'DEEPSEEK_PERMISSION_DENIED'],
    [{ code: 'ERR_UNKNOWN_BUILTIN_MODULE' }, 501, 'DEEPSEEK_SQLITE_UNAVAILABLE'],
    [{ errcode: 5 }, 503, 'DEEPSEEK_SOURCE_BUSY'],
    [{ errcode: 10 }, 422, 'DEEPSEEK_SOURCE_UNREADABLE'],
    [{ code: 'DEEPSEEK_STORAGE_INVALID' }, 422, 'DEEPSEEK_STORAGE_INVALID'],
    [{ code: 'DEEPSEEK_ZSTD_UNAVAILABLE' }, 501, 'DEEPSEEK_ZSTD_UNAVAILABLE'],
    [{ code: 'DEEPSEEK_PRIVATE_FAILURE' }, 500, undefined],
  ]) {
    error = code ? deepSeekSqliteError(failure(cause)) : failure(cause);
    const response = await fetch(url);
    const body = await response.json();
    assert.equal(response.status, status);
    assert.equal(response.headers.get('retry-after'), status === 503 ? '1' : null);
    assert.equal(body.code, code);
    assert.equal(body.error === 'Internal server error', !code);
    assert.doesNotMatch(JSON.stringify(body), /PRIVATE_FILE_OR_PAYLOAD/);
  }
});
