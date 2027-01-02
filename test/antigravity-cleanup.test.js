'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const { discoverProjectsForSource } = require('../server');
const { SNAPSHOT_CLEANUP_FAILED } = require('../src/antigravity-metadata');
const { requestHistory, runHistoryCli } = require('../src/history-cli');
const { reasoningFixture } = require('./helpers/reasoning-fixture');

function lockSnapshots(t, onRemove) {
  const { rm } = fs;
  const directories = [];
  t.mock.method(fs, 'rm', async (file, options) => {
    if (!path.basename(file).startsWith('session-analyzer-antigravity-meta-')) return rm(file, options);
    directories.push(file);
    onRemove?.();
    throw Object.assign(new Error('Synthetic lock'), { code: 'EBUSY' });
  });
  t.after(() => Promise.all(directories.map((dir) => rm(dir, { recursive: true, force: true }))));
  return directories;
}

for (const cancel of [true, false]) {
  test(`Antigravity warns about the retained snapshot when discovery ${cancel ? 'is cancelled' : 'fails'}`, async (t) => {
    const { adapter, sourceHome } = await reasoningFixture(t, 'antigravity');
    const controller = new AbortController();
    if (!cancel) await fs.writeFile(path.join(sourceHome, 'conversation_summaries.db'), 'invalid database');
    const directories = lockSnapshots(t, cancel ? () => controller.abort() : undefined);
    const warnings = [];
    const state = { adapter, sourceHome, sourceKind: 'antigravity', warn: (message) => warnings.push(message) };
    await assert.rejects(discoverProjectsForSource(state, 'full', { signal: controller.signal }),
      cancel ? { name: 'AbortError' } : { code: 'ANTIGRAVITY_METADATA_UNAVAILABLE' });
    assert.equal(directories.length, 1);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].startsWith(`${SNAPSHOT_CLEANUP_FAILED}: ${directories[0]}: `));
    assert.match(warnings[0], /EBUSY/);
  });
}

test('history serve reports every retained Antigravity snapshot after readiness and only counts them in status', async (t) => {
  const { sourceHome, repoRoot } = await reasoningFixture(t, 'antigravity');
  const directories = lockSnapshots(t);
  const { open } = fs;
  t.mock.method(fs, 'open', async (file, ...args) => {
    // Model a replacement between inspection and the first copy, forcing one retry.
    if (file === path.join(sourceHome, 'conversation_summaries.db') && !directories.length) {
      throw Object.assign(new Error('Synthetic replace race'), { code: 'ENOENT' });
    }
    return open(file, ...args);
  });
  const { listen } = http.Server.prototype;
  t.mock.method(http.Server.prototype, 'listen', function (_port, ...args) {
    t.after(() => new Promise((resolve) => { this.close(resolve); this.closeAllConnections(); }));
    return listen.call(this, 0, ...args);
  });
  let stderr = '';
  let stdout = '';
  assert.equal(await runHistoryCli(['serve', '--source', 'antigravity', '--repo', repoRoot, '--antigravity-home', sourceHome], {
    stderr: { write: (text) => { stderr += text; } }, stdout: { write: (text) => { stdout += text; } },
  }), 0);
  assert.equal(stdout, '');
  const [ready, ...warnings] = stderr.trim().split('\n').map(JSON.parse);
  assert.equal(ready.operation, 'history.serve');
  assert.equal(directories.length, 2);
  assert.deepEqual(warnings.map((item) => item.path), directories);
  for (const item of warnings) {
    assert.equal(item.operation, 'history.diagnostic');
    assert.equal(item.code, SNAPSHOT_CLEANUP_FAILED);
    assert.match(item.message, /EBUSY/);
  }
  const status = await requestHistory(ready.endpoint, 'status', {});
  assert.deepEqual(status.coverage.diagnostics, { totalCount: 2, counts: { [SNAPSHOT_CLEANUP_FAILED]: 2 } });
  assert.doesNotMatch(JSON.stringify(status), /session-analyzer-antigravity-meta-/);
});
