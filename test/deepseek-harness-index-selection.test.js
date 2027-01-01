'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { performance } = require('node:perf_hooks');
const { zstdCompressSync } = require('node:zlib');
const { buildDeepSeekIndex, deepSeekAdapter } = require('../src/deepseek-harness');
const { materializeSessionForIndex, validateIndexOwnershipForCommit } = require('../src/source-adapters');
const { disposeProjectQueryStore } = require('../src/project-query-store');

function message(seq, text) {
  return { type: 'user/message', time: seq + 2, seq, surfaceOp: 'append',
    data: { id: `u${seq}`, source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text }] } };
}

function line(row) {
  return Buffer.from(JSON.stringify(row) + '\n');
}

async function fixture(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-dsh-selection-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'project');
  const other = path.join(root, 'other');
  const sourceHome = path.join(root, 'sessions');
  await fsp.mkdir(repoRoot);
  await fsp.mkdir(other);
  function write(dir, id, body, { compressed = false, cwd = repoRoot } = {}) {
    const file = path.join(sourceHome, dir, compressed ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const rows = [
      { type: 'session', id, cwd, version: 4, createdAt: 1, isSeeded: false, delegationDepth: 0 },
      message(0, body),
    ];
    const buffers = rows.map(line);
    fs.writeFileSync(file, Buffer.concat(compressed ? buffers.map(buf => zstdCompressSync(buf)) : buffers));
    return file;
  }
  async function build(onProgress, onDiagnostic) {
    const index = await buildDeepSeekIndex({ sourceHome, repoRoot, onProgress, onDiagnostic });
    t.after(() => disposeProjectQueryStore(index.projectQueryStore));
    await validateIndexOwnershipForCommit(index);
    return index;
  }
  write('healthy', 'good', 'independent');
  return { write, build, other, sourceHome };
}

async function verifyHealthy(index) {
  assert.deepEqual(index.sessions.map(s => s.sourceSessionId), ['good']);
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  assert.equal(session.logicalEvents[0].preview, 'independent');
  for (const layer of ['main', 'raw']) {
    const result = await deepSeekAdapter.query.filterSessions(index, { layer, q: 'unselected' });
    assert.equal(result.matchingEventTotal, 0);
    const healthy = await deepSeekAdapter.query.filterSessions(index, { layer, q: 'independent' });
    assert.equal(healthy.matchingEventTotal, 1);
  }
}

async function verifyLive(index, file, expected) {
  assert.deepEqual(index.sourceDiagnostics.counts, {});
  assert.equal(index.totals.indexedFileCount, 2);
  const indexed = index.sessions.find(s => s.sourceSessionId === 'live');
  assert.ok(indexed);
  assert.equal(indexed.bytes, fs.statSync(file).size);
  const session = await materializeSessionForIndex(index, indexed);
  assert.deepEqual(session.logicalEvents.map(event => event.preview), expected);
  for (const layer of ['main', 'raw']) {
    const result = await deepSeekAdapter.query.filterSessions(index, { layer, q: expected.at(-1) });
    assert.equal(result.matchingEventTotal, 1);
    assert.equal(result.sessions[0].id, indexed.id);
  }
}

test('DeepSeek skips writer staging and deletion folders only at their reserved levels', async t => {
  const f = await fixture(t);
  f.write('.dsh-mkdir-cMduhM/session', 'staged', 'unselected');
  f.write('project/deleted~deleting-0123456789ab/nested', 'removed', 'unselected');
  f.write('project/.dsh-mkdir-live', 'kept', 'valid session ID');
  f.write('project/id~007Edeleting-0123456789ab', 'escaped', 'escaped tilde');
  const index = await f.build();
  assert.deepEqual(index.sessions.map(s => s.sourceSessionId).sort(), ['escaped', 'good', 'kept']);
  assert.equal(index.sourceDiagnostics.totalCount, 0);
  const hits = await deepSeekAdapter.query.filterSessions(index, { layer: 'main', q: 'unselected' });
  assert.equal(hits.matchingEventTotal, 0);
});

test('DeepSeek indexes a complete Zstd frame appended after header selection', async t => {
  const f = await fixture(t);
  const file = f.write('target', 'live', 'selected', { compressed: true });
  const index = await f.build(({ phase, sessionId }) => {
    if (phase === 'parsing' && sessionId === 'live') {
      fs.appendFileSync(file, zstdCompressSync(line(message(1, 'new frame'))));
    }
  });
  await verifyLive(index, file, ['selected', 'new frame']);
});

test('DeepSeek indexes the latest stable rows after repeated appends to a 12 MiB log', async t => {
  const f = await fixture(t);
  const file = f.write('target', 'live', 'selected');
  const large = message(1, 'attachment');
  large.data.content.push({ type: 'image', data: 'A'.repeat(12 * 1024 * 1024) });
  fs.appendFileSync(file, line(large));
  // Append after two real reads but before their closing stats, without racing the retry clock.
  const readFile = fsp.readFile;
  let reads = 0;
  t.mock.method(performance, 'now', () => 0);
  t.mock.method(fsp, 'readFile', async (target, options) => {
    const bytes = await readFile(target, options);
    if (target !== file) return bytes;
    reads += 1;
    if (reads <= 2) fs.appendFileSync(file, line(message(2 + reads, `retry ${reads}`)));
    return bytes;
  });
  const index = await f.build(({ phase, sessionId }) => {
    if (phase === 'parsing' && sessionId === 'live') {
      fs.appendFileSync(file, line(message(2, 'after selection')));
    }
  });
  assert.equal(reads, 3);
  await verifyLive(index, file, ['selected', 'attachment', 'after selection', 'retry 1', 'retry 2']);
});

for (const change of ['project', 'identity', 'same-header', 'successor', 'directory', 'loop', 'symlink']) {
  test(`DeepSeek revalidates the selected artifact before indexing a changed ${change}`, async t => {
    const f = await fixture(t);
    const compressed = change === 'project';
    const file = f.write('target', 'initial', 'selected', { compressed });
    const replacement = file + '.tmp';
    if (change === 'loop' || change === 'symlink') {
      const target = change === 'loop' ? file : f.write('foreign', 'foreign', 'unselected', { cwd: f.other });
      try {
        fs.symlinkSync(target, replacement, 'file');
      } catch (error) {
        if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('File symlinks unavailable');
        throw error;
      }
    }
    let changed = false;
    const index = await f.build(({ phase, sessionId }) => {
      if (phase !== 'parsing' || sessionId !== 'initial' || changed) return;
      changed = true;
      if (change === 'successor') {
        fs.copyFileSync(file, path.join(path.dirname(file), 'session.v5.jsonl'));
      } else if (change === 'directory' || change === 'loop' || change === 'symlink') {
        fs.renameSync(file, file + '.backup');
        if (change === 'directory') fs.mkdirSync(file);
        else fs.renameSync(replacement, file);
      } else {
        if (change === 'same-header') fs.renameSync(file, file + '.backup');
        f.write('target', change === 'identity' ? 'new-id' : 'initial', 'unselected', {
          compressed, ...(change === 'project' ? { cwd: f.other } : {}),
        });
      }
    });
    assert.equal(changed, true);
    await verifyHealthy(index);
    assert.equal(index.totals.skippedFileCount, change === 'symlink' ? 2 : 1);
    assert.deepEqual(index.sourceDiagnostics.counts, ['directory', 'loop', 'symlink'].includes(change)
      ? { SOURCE_ARTIFACT_UNREADABLE: 1 } : { DEEPSEEK_SOURCE_BUSY: 1 });
  });
}

test('DeepSeek isolates a busy header in another project during discovery and indexing', async t => {
  const f = await fixture(t);
  const file = f.write('foreign', 'other', 'unselected', { cwd: f.other });
  const open = fsp.open;
  const busy = t.mock.method(fsp, 'open', async (target, ...args) => {
    if (target === file) throw Object.assign(new Error('Busy artifact'), { code: 'EBUSY' });
    return open(target, ...args);
  });
  const diagnostics = [];
  const onDiagnostic = value => diagnostics.push(value);
  const expected = { code: 'SOURCE_ARTIFACT_UNREADABLE', path: file, message: 'Busy artifact' };
  const discover = () => deepSeekAdapter.discoverProjects({ sourceHome: f.sourceHome, onDiagnostic });
  const projects = await discover();
  assert.equal(projects.length, 1);
  assert.equal(projects[0].sessionCount, 1);
  assert.deepEqual(diagnostics, [expected]);
  const index = await f.build(undefined, onDiagnostic);
  await verifyHealthy(index);
  assert.equal(index.totals.skippedFileCount, 1);
  assert.deepEqual(index.sourceDiagnostics.samples, [expected]);
  assert.deepEqual(diagnostics, [expected, expected]);
  busy.mock.restore();
  assert.equal((await discover()).length, 2);
  assert.equal((await f.build()).sourceDiagnostics.totalCount, 0);
});

test('DeepSeek isolates a busy body after admission without retrying duplicate ID claims', async t => {
  const f = await fixture(t);
  const file = f.write('busy', 'live', 'unselected');
  const first = f.write('a', 'duplicate', 'unselected first');
  const second = f.write('b', 'duplicate', 'unselected second');
  const readFile = fsp.readFile;
  const busy = t.mock.method(fsp, 'readFile', async (target, options) => {
    if (target === file || target === first) throw Object.assign(new Error('Busy artifact'), { code: 'EBUSY' });
    return readFile(target, options);
  });
  const index = await f.build();
  await verifyHealthy(index);
  assert.equal(index.totals.candidateFileCount, 4);
  assert.equal(index.totals.skippedFileCount, 3);
  assert.deepEqual(index.sourceDiagnostics.counts, { DEEPSEEK_SESSION_ID_AMBIGUOUS: 2, SOURCE_ARTIFACT_UNREADABLE: 1 });
  assert.deepEqual(index.sourceDiagnostics.samples.map(sample => sample.path).sort(), [first, second, file].sort());
  busy.mock.restore();
  const restored = await f.build();
  assert.deepEqual(restored.sourceDiagnostics.counts, { DEEPSEEK_SESSION_ID_AMBIGUOUS: 2 });
  assert.deepEqual(restored.sessions.map(s => s.sourceSessionId).sort(), ['good', 'live']);
});

for (const code of ['EISDIR', 'ELOOP']) {
  test(`DeepSeek isolates ${code} when an artifact changes during the stable read`, async t => {
    const f = await fixture(t);
    const file = f.write('target', 'initial', 'selected');
    const readFile = fsp.readFile;
    t.mock.method(fsp, 'readFile', async (target, options) => {
      if (target === file) throw Object.assign(new Error('Changed artifact'), { code });
      return readFile(target, options);
    });
    const index = await f.build();
    await verifyHealthy(index);
    assert.equal(index.totals.skippedFileCount, 1);
    assert.deepEqual(index.sourceDiagnostics.counts, { SOURCE_ARTIFACT_UNREADABLE: 1 });
  });
}

for (const [body, suffix] of [
  ['valid body', ''],
  ['malformed committed row', '{unselected\n'],
  ['sequence gap', line(message(2, 'unselected gap'))],
]) {
  test(`DeepSeek isolates both same-project Session ID claims when one has a ${body}`, async t => {
    const f = await fixture(t);
    const first = f.write('a', 'duplicate', 'unselected first');
    if (suffix) fs.appendFileSync(first, suffix);
    const second = f.write('b', 'duplicate', 'unselected second', { compressed: true });
    f.write('elsewhere', 'good', 'unselected other project', { cwd: f.other });
    const index = await f.build();
    await verifyHealthy(index);
    assert.deepEqual(index.sourceDiagnostics.counts, { DEEPSEEK_SESSION_ID_AMBIGUOUS: 2 });
    assert.deepEqual(index.sourceDiagnostics.samples.map(sample => sample.path).sort(), [first, second].sort());
    assert.equal(index.totals.indexedFileCount, 1);
    assert.equal(index.totals.skippedFileCount, 3);
    assert.equal(index.totals.candidateFileCount, 3);
    assert.equal(JSON.stringify(index.sourceDiagnostics).includes('unselected'), false);
  });
}

test('DeepSeek isolates a bad header claiming a valid ID and a corrupt body with a different ID', async t => {
  const f = await fixture(t);
  f.write('bad-header', 'good', 'unselected header', { cwd: 'relative' });
  const file = f.write('bad-body', 'other-id', 'unselected body');
  fs.appendFileSync(file, '{unselected\n');
  const index = await f.build();
  await verifyHealthy(index);
  assert.deepEqual(index.sourceDiagnostics.counts, { DEEPSEEK_STORAGE_INVALID: 2 });
  assert.equal(index.totals.candidateFileCount, 2);
  assert.equal(index.totals.skippedFileCount, 2);
});
