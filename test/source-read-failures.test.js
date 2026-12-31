'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { zstdCompressSync } = require('node:zlib');
const { Readable } = require('node:stream');
const { promisify } = require('node:util');
const { clearSnapshotsForTests } = require('../src/codex-rollout-snapshots');
const { createHistoryServer, publicHistoryError, startHistoryServer } = require('../src/history-server');
const { getSourceAdapter } = require('../src/source-adapters');
const deepseekSqlite = require('./helpers/deepseek-sqlite');
const { createOpenCodeFixture, messageRow, TIME } = require('./helpers/opencode-fixture');
const { blockReads, ids, jsonlProject, jsonlSources, openProject } = require('./helpers/jsonl-project');
const { waitForJob } = require('./helpers/snapshot-reader');

// All that a response may say about a failed read. The tests compare whole
// responses, so a path, native message or record in one of them would fail.
const busy = { status: 503, code: 'INDEXED_SOURCE_UNAVAILABLE', reason: 'busy',
  message: 'The indexed source is in use. Wait a moment, then retry this read.' };
const denied = { status: 403, code: 'INDEXED_SOURCE_UNAVAILABLE', reason: 'permission_denied',
  message: 'Access to the indexed source was denied. Restore read permission, then retry this read.' };
const unavailable = { EBUSY: busy, EACCES: denied, EPERM: denied, EIO: { status: 500 } };
const databaseDenied = { status: 403, code: 'DEEPSEEK_PERMISSION_DENIED',
  message: 'Check read access to DeepSeek SQLite files and write access to the temporary directory.' };
const databaseUnavailable = {
  EBUSY: { status: 503, code: 'DEEPSEEK_SOURCE_BUSY', message: 'DeepSeek SQLite storage is busy. Wait a moment and retry.' },
  EACCES: databaseDenied, EPERM: databaseDenied,
  EIO: { status: 422, code: 'DEEPSEEK_SOURCE_UNREADABLE',
    message: 'Could not read DeepSeek SQLite storage. Check the source and temporary directory and retry.' },
};

// DeepSeek Harness requires the header to be a frame of its own.
const zstd = { pack: (text) => Buffer.concat(text.match(/.+\n/g).map((line) => zstdCompressSync(line))) };
const plain = { pack: (text) => text };
const formats = [
  ...jsonlSources.map((source) => ({ name: source, source, file: (file) => file, ...plain })),
  { name: 'codex zstd', source: 'codex', file: (file) => file + '.zst', ...zstd },
  { name: 'deepseek-harness v4 zstd', source: 'deepseek-harness', file: (file) => file + '.zstd', ...zstd },
  ...[['v0', '', plain], ['v0 zstd', '.zstd', zstd]].map(([name, suffix, codec]) => ({
    name: 'deepseek-harness ' + name, source: 'deepseek-harness',
    file: (file) => path.join(path.dirname(file), 'session.jsonl' + suffix),
    convert: (text) => text.replace('"version":4', '"version":0'), ...codec,
  })),
];

// Sessions A and B in the given storage format. `edit` rewrites a transcript in
// place, so its file identity stays the same where the source allows that.
async function transcripts(t, format) {
  const project = await jsonlProject(t, format.source);
  const file = (name) => format.file(project.file(name));
  const texts = {};
  for (const name of ['A', 'B']) {
    const original = project.file(name);
    texts[name] = (format.convert || String)(await fsp.readFile(original, 'utf8'));
    if (file(name) === original) continue;
    await fsp.unlink(original);
    await fsp.writeFile(file(name), format.pack(texts[name]));
  }
  return { ...project, file,
    async edit(name, from, to) {
      assert.ok(texts[name].includes(from));
      texts[name] = texts[name].replace(from, to);
      await fsp.writeFile(file(name), format.pack(texts[name]));
    },
    // Add a copy of the last record, as a running agent would add its next one.
    async extend(name, text) {
      await project.append(name, text);
      const target = project.file(name);
      if (file(name) === target) return;
      const added = await fsp.readFile(target, 'utf8');
      await fsp.unlink(target);
      await fsp.appendFile(file(name), format.pack(added));
    },
  };
}

async function get(base, route, init) {
  const response = await fetch(base + route, { signal: AbortSignal.timeout(20000), ...init });
  return { status: response.status, retryAfter: response.headers.get('retry-after'), text: await response.text() };
}

// The Web and History readers of a project. Session A is warm: its Timeline,
// Detail and Raw have been read. Session B is cold until something reads it.
async function openReaders(t, project) {
  const { source } = project;
  const web = await openProject(t, source, project);
  const history = await startHistoryServer({ source, repo: project.repo, port: 0,
    [getSourceAdapter(source).homeOption]: project.home });
  t.after(() => history.close());
  const post = (operation, body) => get(history.endpoint, '/api/history/' + operation,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const reference = async (query, layer) => {
    const { items } = JSON.parse((await post('search', { query, layer, presentation: 'full' })).text);
    assert.equal(items.length, 1, layer);
    return items[0].ref;
  };
  const sessions = await web.sessions();
  const root = (name) => '/api/sessions/' + encodeURIComponent(sessions.find((session) => session.name === name).id);
  const { events } = await web.read(root('A') + '/timeline');
  const event = events.find(({ preview }) => preview.includes('Text A'));
  const [raw] = event.rawRefs;
  const [main, record] = [await reference('Text A', 'main'), await reference('Text A', 'raw')];
  const reads = {
    detail: () => get(web.base, `${root('A')}/events/${encodeURIComponent(event.id)}/detail`),
    raw: () => get(web.base, `${root('A')}/raw/${encodeURIComponent(raw.rawId)}`),
    ...(source === 'codex' ? { legacyRaw: () => get(web.base, `/api/raw?file=${encodeURIComponent(raw.file)}&line=${raw.line}`) } : {}),
    read: () => post('read', { refs: [record], parts: ['raw'], presentation: 'full' }),
    message: () => post('read', { refs: [main], parts: ['message'], presentation: 'full' }),
    context: () => post('context', { refs: [main] }),
    open: () => post('open', { refs: [main] }),
  };
  return { web, post, reference, reads, cold: () => get(web.base, root('B') + '/timeline') };
}

const historyReads = new Set(['read', 'message', 'context', 'open']);

function assertFailure(name, response, expected) {
  const { status, code, message, reason } = expected;
  assert.equal(response.status, status, name + ' ' + response.text);
  const body = JSON.parse(response.text);
  if (!historyReads.has(name)) {
    assert.deepEqual(body, { error: message || 'Internal server error', ...(code ? { code } : {}), ...(reason ? { reason } : {}) }, name);
  } else {
    assert.deepEqual(body, {
      producer: 'session-analyzer', operation: 'history.' + (name === 'message' ? 'read' : name), schemaVersion: 1,
      ...(name === 'open' ? { targetVerified: false, viewerReady: false, browserOpenRequested: false } : {}),
      error: { code: code || 'INTERNAL_ERROR', message: message || 'History request failed.', ...(reason ? { reason } : {}) },
    }, name);
  }
  assert.equal(response.retryAfter, status === 503 ? '1' : null, name);
}

async function assertReadable(readers, cold = 'Text B') {
  for (const [name, read] of Object.entries(readers.reads)) {
    const { status, text } = await read();
    assert.equal(status, 200, name + ' ' + text);
    // The response to open names the verified target and does not repeat it.
    if (name !== 'open') assert.ok(text.includes('Text A'), name);
  }
  const { status, text } = await readers.cold();
  assert.equal(status, 200, text);
  assert.ok(text.includes(cold));
}

// `hidden` texts were written after the index. No response may contain them.
async function assertChanged(readers, { hidden = [], resident = [], cold = true } = {}) {
  for (const [name, read] of [...Object.entries(readers.reads), ...(cold ? [['cold', readers.cold]] : [])]) {
    const { status, text } = await read();
    for (const value of hidden) assert.ok(!text.includes(value), name);
    if (resident.includes(name)) {
      assert.equal(status, 200, name);
      continue;
    }
    const body = JSON.parse(text);
    if (historyReads.has(name)) {
      assert.equal(status, 400, name + ' ' + text);
      assert.equal(body.error.code, 'STALE_REFERENCE', name);
    } else {
      assert.equal(status, 409, name + ' ' + text);
      assert.equal(body.code, 'INDEXED_SOURCE_STALE', name);
    }
    assert.doesNotMatch(text, /\.jsonl|\.json\b|\.sqlite|synthetic failure/, name);
  }
}

// Claude Code keeps the message in memory. Its Detail does not read the file.
const residentReads = (source) => source === 'claude-code' ? ['detail'] : [];

// Block every reopened path in turn, then remove the fault. The same index and
// references must work again, because the evidence never changed. A file can
// fail to open, or open and fail to be read.
async function assertFaults(readers, files, targets, expected, resident = []) {
  for (const [code, failure, operations] of Object.entries(expected).flatMap((fault) => [fault, [...fault, ['read']]])) {
    const rules = Object.fromEntries(Object.entries(targets).map(([name, target]) => [name, files.block(target, code, { operations })]));
    for (const [name, read] of [['cold', readers.cold], ...Object.entries(readers.reads)]) {
      const rule = (name === 'cold' && rules.B) || rules.A;
      const before = rule.reads;
      const response = await read();
      if (resident.includes(name)) {
        assert.equal(rule.reads, before, name);
        assert.ok(response.text.includes('Text A'), name);
        continue;
      }
      assert.ok(rule.reads > before, `${name} reopened the source`);
      assertFailure(name, response, failure);
    }
    for (const target of Object.values(targets)) files.unblock(target);
  }
  await assertReadable(readers);
}

for (const format of formats) {
  test(`${format.name}: an unavailable transcript asks for a read retry and recovers without a new index`, async (t) => {
    const project = await transcripts(t, format);
    const files = blockReads(t);
    const readers = await openReaders(t, project);
    const { snapshotId } = await readers.web.state();
    await assertFaults(readers, files, { A: project.file('A'), B: project.file('B') }, unavailable, residentReads(format.source));
    assert.equal((await readers.web.state()).snapshotId, snapshotId);
  });

  test(`${format.name}: changed evidence is stale and never replaced by newer records`, async (t) => {
    const project = await transcripts(t, format);
    const files = blockReads(t);
    const resident = residentReads(format.source);
    const readers = await openReaders(t, project);

    // Rewritten while access was denied. The retry must check the evidence again.
    const rules = ['A', 'B'].map((name) => files.block(project.file(name), 'EACCES'));
    assertFailure('raw', await readers.reads.raw(), denied);
    assertFailure('read', await readers.reads.read(), denied);
    files.unblock(project.file('A'));
    files.unblock(project.file('B'));
    assert.ok(rules[0].reads);
    await project.edit('A', 'Text A', 'Text X');
    await project.edit('B', 'Text B', 'Text Y');
    await assertChanged(readers, { hidden: ['Text X', 'Text Y'], resident });

    // A new index shows the new records. The saved reference stays stale.
    await readers.web.refresh();
    const current = await readers.web.sessions();
    assert.match(await readers.web.text(current.find(({ name }) => name === 'A').id), /Text X/);
    for (const name of historyReads) assert.equal(JSON.parse((await readers.reads[name]()).text).error.code, 'STALE_REFERENCE', name);
    await openHistoryHit(t, project, 'Text X');
  });

  test(`${format.name}: replaced and removed transcripts are stale`, async (t) => {
    const project = await transcripts(t, format);
    const resident = residentReads(format.source);
    const replaced = await openReaders(t, project);
    for (const name of ['A', 'B']) {
      const copy = project.file(name) + '.copy';
      await fsp.copyFile(project.file(name), copy);
      await fsp.rename(copy, project.file(name));
    }
    await assertChanged(replaced, { resident });

    await replaced.web.refresh();
    const removed = await openReaders(t, project);
    await Promise.all(['A', 'B'].map((name) => fsp.unlink(project.file(name))));
    await assertChanged(removed, { resident });
  });
}

test('Claude Raw reports a stale source when its directory now links outside the root', async (t) => {
  const project = await jsonlProject(t, 'claude-code');
  const { reads } = await openReaders(t, project);
  assert.equal((await reads.raw()).status, 200);
  const folder = path.dirname(project.file('A'));
  const archived = path.join(project.home, 'archived');
  await fsp.rename(folder, archived);
  await fsp.symlink(archived, folder, process.platform === 'win32' ? 'junction' : 'dir');
  const result = await reads.raw();
  assert.deepEqual([result.status, JSON.parse(result.text).code], [409, 'INDEXED_SOURCE_STALE']);
  assert.doesNotMatch(result.text, /Text A|archived/);
});

async function openHistoryHit(t, project, text) {
  const history = await startHistoryServer({ source: project.source, repo: project.repo, port: 0,
    [getSourceAdapter(project.source).homeOption]: project.home });
  t.after(() => history.close());
  const post = async (operation, body) => JSON.parse((await get(history.endpoint, '/api/history/' + operation,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).text);
  const { items: [{ ref }] } = await post('search', { query: text, layer: 'main', presentation: 'full' });
  assert.equal((await post('open', { refs: [ref] })).targetVerified, true);
}

for (const format of formats) {
  const strict = format.source === 'deepseek-harness';
  test(`${format.name}: appended records ${strict ? 'need a new index' : 'keep indexed evidence readable'}`, async (t) => {
    const project = await transcripts(t, format);
    const readers = await openReaders(t, project);
    for (const name of ['A', 'B']) await project.extend(name, 'APPENDED');
    if (strict) {
      await assertChanged(readers, { hidden: ['APPENDED'] });
      return;
    }
    await assertReadable(readers);
    for (const [name, read] of [...Object.entries(readers.reads), ['cold', readers.cold]]) {
      assert.ok(!(await read()).text.includes('APPENDED'), name);
    }
  });
}

test('OpenCode reads its own snapshot, whose failures follow the same rules', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'opencode-reads-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const project = { source: 'opencode', repo: path.join(root, 'project-one'), home: path.join(root, 'opencode.db'), ids };
  const row = (name) => messageRow({ id: 'msg_' + name, session_id: ids[name],
    data: JSON.stringify({ time: { created: TIME }, text: 'Text ' + name, files: [] }) });
  const fixture = createOpenCodeFixture({ dbPath: project.home, repoRoot: project.repo, messages: [row('A'), row('B')],
    sessions: ['A', 'B'].map((name) => ({ id: ids[name], directory: project.repo })) });
  t.after(() => fixture.close());
  const files = blockReads(t);
  const readers = await openReaders(t, project);
  // The Web viewer and History keep separate copies of a Session under one name.
  const copy = (name) => new RegExp('session-' + createHash('sha256').update(ids[name]).digest('hex') + '\\.json$', 'i');
  const targets = { A: copy('A'), B: copy('B') };
  await assertFaults(readers, files, targets, unavailable);

  // The database is not evidence after its capture.
  fixture.close();
  await fsp.rename(project.home, project.home + '.away');
  await assertReadable(readers);

  const captured = files.block(/capture-.*session-[a-f0-9]{64}\.json$/i, 'EBUSY');
  for (const read of Object.values(readers.reads)) await read();
  captured.after = Infinity;
  assert.equal(captured.files.size, 2);
  for (const file of captured.files) await fsp.rm(file, { force: true });
  await assertChanged(readers, { cold: false });
});

test('DeepSeek SQLite keeps its own database errors', async (t) => {
  const f = await deepseekSqlite.fixture(t);
  for (const [index, name] of ['A', 'B'].entries()) {
    f.session(ids[name], index + 1);
    f.insert(index + 1, deepseekSqlite.user(0, 'Text ' + name));
  }
  const project = { source: 'deepseek-harness', repo: f.repoRoot, home: f.sourceHome, ids };
  const files = blockReads(t);
  const readers = await openReaders(t, project);
  // Every read checks the write-ahead log, also when the database has not changed.
  await assertFaults(readers, files, { A: f.file + '-wal' }, databaseUnavailable);
  f.db.prepare('UPDATE events SET data=? WHERE segment_id=1').run(JSON.stringify(deepseekSqlite.user(0, 'Text X').data));
  await assertChanged(readers, { hidden: ['Text X'], cold: false });
});

// The other tests replace Node.js functions. The next two use what the operating
// system reports for a file that is really locked or denied.
async function openNative(t) {
  const projects = await Promise.all(jsonlSources.map((source) => jsonlProject(t, source)));
  const all = await Promise.all(projects.map(async (project) => ({ project, ...await openReaders(t, project) })));
  return { all, files: projects.flatMap((project) => [project.file('A'), project.file('B')]) };
}

async function assertUnavailable(all, expected) {
  for (const readers of all) {
    assertFailure('cold', await readers.cold(), expected);
    assertFailure('raw', await readers.reads.raw(), expected);
    assertFailure('read', await readers.reads.read(), expected);
  }
}

test('files locked by another Windows process ask for a read retry', {
  skip: process.platform !== 'win32' && 'other systems do not lock an open file',
}, async (t) => {
  const { all, files } = await openNative(t);
  const script = `$locks = @($input | ForEach-Object { [IO.File]::Open($_, 'Open', 'ReadWrite', 'None') })`
    + `; 'locked'; [Threading.Thread]::Sleep(-1)`;
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
  t.after(() => holder.kill());
  holder.stdin.end(files.join('\n') + '\n');
  const [output] = await once(holder.stdout, 'data');
  assert.match(output.toString(), /locked/);
  await assertUnavailable(all, busy);
  const exited = once(holder, 'exit');
  holder.kill();
  await exited;
  for (const readers of all) await assertReadable(readers);
});

// Windows ignores the read bits of `chmod`. Deny everyone (S-1-1-0) the file data.
const setReadable = (file, readable) => process.platform === 'win32'
  ? promisify(execFile)('icacls', [file, ...(readable ? ['/remove:d', '*S-1-1-0'] : ['/deny', '*S-1-1-0:(RD)'])], { windowsHide: true })
  : fsp.chmod(file, readable ? 0o600 : 0);

test('files with denied access ask for a read retry', {
  skip: process.platform !== 'win32' && process.getuid?.() === 0 && 'root can read every file',
}, async (t) => {
  const { all, files } = await openNative(t);
  await Promise.all(files.map((file) => setReadable(file, false)));
  await assertUnavailable(all, denied);
  await Promise.all(files.map((file) => setReadable(file, true)));
  for (const { project, ...readers } of all) {
    if (project.source !== 'deepseek-harness') {
      await assertReadable(readers);
      continue;
    }
    // A permission change also changes the file identity that DeepSeek records.
    await assertChanged(readers);
    await readers.web.refresh();
    const { status, text } = await readers.cold();
    assert.deepEqual([status, text.includes('Text B')], [200, true]);
    await openHistoryHit(t, project, 'Text A');
  }
});

test('pi navigation and entry references report the same read failures', async (t) => {
  const project = await jsonlProject(t, 'pi');
  const files = blockReads(t);
  const web = await openProject(t, 'pi', project);
  const id = (await web.sessions()).find(({ name }) => name === 'A').id;
  const { indexRevision } = await web.state();
  const route = (name, values) => `/api/pi/${name}?` + new URLSearchParams({ source: 'pi', repoRoot: project.repo, indexRevision, ...values });
  const navigation = route('navigation', { sessionId: id });
  const { events } = await web.read(`/api/sessions/${encodeURIComponent(id)}/timeline`);
  const entry = route('entry-reference', { sessionId: id, eventId: events.at(-1).id, layer: 'main' });
  const { reference } = await web.read(entry);
  const routes = [navigation, entry, route('entry', { reference })];
  for (const [code, failure] of Object.entries({ EBUSY: busy, EACCES: denied })) {
    files.block(project.file('A'), code);
    for (const url of routes) assertFailure(url, await get(web.base, url), failure);
    files.unblock(project.file('A'));
  }
  for (const url of routes) assert.equal((await get(web.base, url)).status, 200, url);
  await fsp.unlink(project.file('A'));
  for (const url of routes) {
    const { status, text } = await get(web.base, url);
    assert.deepEqual([status, JSON.parse(text).code], [409, 'INDEXED_SOURCE_STALE'], url);
  }
});

test('the History viewer says when a busy reference can be resolved again', async (t) => {
  const project = await jsonlProject(t, 'codex');
  const files = blockReads(t);
  const readers = await openReaders(t, project);
  const { url } = JSON.parse((await readers.reads.open()).text);
  const { origin, hash } = new URL(url);
  const resolve = () => get(origin, '/api/history/resolve?ref=' + new URLSearchParams(hash.slice(1)).get('ref'));
  assert.equal((await resolve()).status, 200);
  files.block(project.file('A'), 'EBUSY');
  assertFailure('resolve', await resolve(), busy);
  files.unblock(project.file('A'));
  assert.equal((await resolve()).status, 200);
});

test('a refresh from an old page cannot replace another view', async (t) => {
  const project = await jsonlProject(t, 'pi');
  const web = await openProject(t, 'pi', project);
  const post = (body) => get(web.base, '/api/project', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repoRoot: project.repo, ...body }) });
  const { indexRevision, snapshotId } = await web.state();
  await web.refresh();
  const current = await web.state();
  for (const pins of [{ indexRevision, snapshotId }, { snapshotId }, { indexRevision }, { indexRevision: current.indexRevision, snapshotId: '' }]) {
    const { status, text } = await post(pins);
    assert.deepEqual([status, JSON.parse(text).code], [409, 'INDEX_REVISION_RETIRED'], JSON.stringify(pins));
  }
  assert.equal((await web.state()).snapshotId, current.snapshotId);
  const accepted = await post({ indexRevision: current.indexRevision, snapshotId: current.snapshotId });
  assert.equal(accepted.status, 202, accepted.text);
});

test('a refresh from an old page does not cancel a project that is still being indexed', async (t) => {
  const project = await jsonlProject(t, 'pi');
  let release;
  const web = await openProject(t, 'pi', project, { buildIndex: async (options) => {
    if (options.repoRoot === project.other) await new Promise((resolve) => { release = resolve; });
    return getSourceAdapter('pi').buildIndex(options);
  } });
  const { indexRevision, snapshotId } = await web.state().then((state) => state.currentState || state);
  const { job } = await web.start(project.other);
  const post = (repoRoot) => get(web.base, '/api/project', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repoRoot, indexRevision, snapshotId }) });
  const { status, text } = await post(project.repo);
  assert.deepEqual([status, JSON.parse(text).code], [409, 'PROJECT_JOB_ACTIVE']);
  release();
  await waitForJob(web.base, job.id);
  assert.equal((await web.state()).repoRoot, project.other);
});

// The transcript is unchanged when this process runs out of a resource.
for (const [name, code, target] of [
  ['decoding into a full disk', 'ENOSPC', 'write'],
  ['too many open files', 'EMFILE', 'source'],
  ['a decoded copy that cannot be opened', 'EMFILE', 'copy'],
  ['a decoded copy that is gone', 'ENOENT', 'copy'],
  // Windows errors without a Node.js name.
  ['an unnamed read error', 'UNKNOWN', 'source'],
  ['an unnamed error on the decoded copy', 'UNKNOWN', 'copy'],
]) {
  test(`codex zstd: ${name} is not reported as a changed source`, async (t) => {
    const project = await transcripts(t, formats.find((format) => format.name === 'codex zstd'));
    const readers = await openReaders(t, project);
    await clearSnapshotsForTests();
    const isCopy = (file) => String(file).includes('session-analyzer-codex-decoded');
    const failure = (file) => Object.assign(new Error(`${code}: synthetic failure '${file}'`), { code, path: String(file), syscall: 'open' });
    const { createReadStream } = fs;
    const { open } = fsp;
    let failures = 0;
    t.mock.method(fsp, 'open', async (file, ...rest) => {
      const handle = await open(file, ...rest);
      if (target === 'write' && isCopy(file)) handle.writeFile = async () => { failures += 1; throw failure(file); };
      return handle;
    });
    t.mock.method(fs, 'createReadStream', (file, ...rest) => {
      if (target === 'source' ? !String(file).endsWith('.zst') : target !== 'copy' || !isCopy(file)) return createReadStream(file, ...rest);
      failures += 1;
      return new Readable({ read() { this.destroy(failure(file)); } });
    });
    for (const [read, run] of [['cold', readers.cold], ['raw', readers.reads.raw], ['read', readers.reads.read]]) {
      const before = failures;
      assertFailure(read, await run(), { status: 500 });
      assert.ok(failures > before, read);
    }
    t.mock.restoreAll();
    await assertReadable(readers);
  });
}

for (const [code, status, reason, message] of [
  ['EBUSY', 503, 'busy', 'The indexed source is in use. Wait a moment, then retry this read.'],
  ['EACCES', 403, 'permission_denied', 'Access to the indexed source was denied. Restore read permission, then retry this read.'],
]) {
  test(`codex zstd: a copy that also fails to close does not hide ${code} of the source`, async (t) => {
    const project = await transcripts(t, formats.find((format) => format.name === 'codex zstd'));
    const readers = await openReaders(t, project);
    await clearSnapshotsForTests();
    const { createReadStream } = fs;
    const { open } = fsp;
    let closes = 0;
    t.mock.method(fsp, 'open', async (file, ...rest) => {
      const handle = await open(file, ...rest);
      if (path.basename(String(file)) === 'snapshot.jsonl') {
        const { close } = handle;
        handle.close = async () => {
          await close.call(handle);
          closes += 1;
          throw Object.assign(new Error('ENOSPC: synthetic failure'), { code: 'ENOSPC', syscall: 'close' });
        };
      }
      return handle;
    });
    t.mock.method(fs, 'createReadStream', (file, ...rest) => String(file).endsWith('.zst')
      ? new Readable({ read() { this.destroy(Object.assign(new Error(code), { code, path: String(file), syscall: 'read' })); } })
      : createReadStream(file, ...rest));
    assertFailure('cold', await readers.cold(), { status, code: 'INDEXED_SOURCE_UNAVAILABLE', reason, message });
    assert.ok(closes);
    t.mock.restoreAll();
    await assertReadable(readers);
  });
}

test('a History source locator survives a missing private copy of its compressed ancestor', async (t) => {
  const project = await jsonlProject(t, 'codex');
  const parent = project.file('A');
  const child = project.file('B');
  const rows = (await fsp.readFile(parent, 'utf8')).trim().split('\n')
    .map((row, ordinal) => ({ ...JSON.parse(row), ordinal }));
  Object.assign(rows[0].payload, { cli_version: '0.162.1', history_mode: 'paginated' });
  const text = rows.map((row) => JSON.stringify(row) + '\n').join('');
  const history_base = { thread_id: ids.A, end_ordinal_exclusive: rows.length, end_byte_offset: Buffer.byteLength(text) };
  await fsp.writeFile(parent + '.zst', zstdCompressSync(text));
  await fsp.unlink(parent);
  await fsp.writeFile(child, JSON.stringify({ ...rows[0], ordinal: rows.length,
    payload: { ...rows[0].payload, id: ids.B, forked_from_id: ids.A, history_base } }) + '\n');
  const history = await startHistoryServer({ source: 'codex', repo: project.repo, codexHome: project.home, port: 0 });
  t.after(() => history.close());
  const read = () => get(history.endpoint, '/api/history/read', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: { sourcePath: child, locator: { type: 'jsonl-line', line: 1 } } }) });
  assert.equal((await read()).status, 200);

  const files = blockReads(t);
  const copy = /session-analyzer-codex-decoded-.*snapshot\.jsonl$/;
  const blocked = files.block(copy, 'ENOENT');
  assertFailure('read', await read(), { status: 500 });
  assert.ok(blocked.reads);
  files.unblock(copy);
  assert.equal((await read()).status, 200);
  await fsp.unlink(parent + '.zst');
  const stale = await read();
  assert.deepEqual([stale.status, JSON.parse(stale.text).error.code], [400, 'STALE_REFERENCE']);
});

test('History describes only errors that it knows', async (t) => {
  let calls = 0;
  const secret = Object.assign(new Error('EWEIRD: C:\\\\private\\\\record.jsonl'), { code: 'EWEIRD', statusCode: 418 });
  const server = createHistoryServer({ execute: () => { calls += 1; throw secret; } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const response = await get('http://127.0.0.1:' + server.address().port, '/api/history/status',
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.deepEqual([calls, response.status], [1, 500]);
  assert.doesNotMatch(response.text, /EWEIRD|private|record/);
  assert.deepEqual(JSON.parse(response.text).error, { code: 'INTERNAL_ERROR', message: 'History request failed.' });
});

test('every History request error is known to the public boundary', () => {
  // Both stop the service before it accepts requests.
  const startup = new Set(['INVALID_PROJECT_PATH_POLICY', 'PROJECT_PATH_SCOPE_MISMATCH']);
  const folder = path.join(__dirname, '..', 'src');
  const codes = fs.readdirSync(folder).filter((file) => /^history-(?!cli|browser-open).*\.js$/.test(file))
    .flatMap((file) => [...fs.readFileSync(path.join(folder, file), 'utf8').matchAll(/\b(?:fail|historyError)\(\s*'([A-Z_]+)'/g)].map(([, code]) => code));
  assert.ok(codes.length > 20);
  assert.deepEqual([...new Set(codes)].filter((code) => !startup.has(code) && !publicHistoryError({ code, message: '' })), []);
});
