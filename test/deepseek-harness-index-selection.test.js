'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { zstdCompressSync } = require('node:zlib');
const { buildDeepSeekIndex, deepSeekAdapter } = require('../src/deepseek-harness');
const { materializeSessionForIndex, validateIndexOwnershipForCommit } = require('../src/source-adapters');
const { disposeProjectQueryStore } = require('../src/project-query-store');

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
      { type: 'user/message', time: 2, seq: 0, surfaceOp: 'append',
        data: { id: 'u', source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text: body }] } },
    ];
    const buffers = rows.map(row => Buffer.from(JSON.stringify(row) + '\n'));
    fs.writeFileSync(file, Buffer.concat(compressed ? buffers.map(buf => zstdCompressSync(buf)) : buffers));
    return file;
  }
  async function build(onProgress) {
    const index = await buildDeepSeekIndex({ sourceHome, repoRoot, onProgress });
    t.after(() => disposeProjectQueryStore(index.projectQueryStore));
    await validateIndexOwnershipForCommit(index);
    return index;
  }
  write('healthy', 'good', 'independent');
  return { write, build, other };
}

async function verifyHealthy(index) {
  assert.deepEqual(index.sessions.map(s => s.sourceSessionId), ['good']);
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  assert.equal(session.logicalEvents[0].preview, 'independent');
  for (const layer of ['main', 'raw']) {
    const result = await deepSeekAdapter.query.filterSessions(index, { layer, q: 'unselected' });
    assert.equal(result.matchingEventTotal, 0);
  }
}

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

test('DeepSeek isolates all same-project claims to one Session ID before adding query shards', async t => {
  const f = await fixture(t);
  f.write('a', 'duplicate', 'unselected first');
  f.write('b', 'duplicate', 'unselected second', { compressed: true });
  f.write('elsewhere', 'good', 'unselected other project', { cwd: f.other });
  const index = await f.build();
  await verifyHealthy(index);
  assert.deepEqual(index.sourceDiagnostics.counts, { DEEPSEEK_SESSION_ID_AMBIGUOUS: 2 });
  assert.equal(index.totals.indexedFileCount, 1);
  assert.equal(index.totals.skippedFileCount, 3);
  assert.equal(index.totals.candidateFileCount, 3);
  assert.equal(JSON.stringify(index.sourceDiagnostics).includes('unselected'), false);
});
