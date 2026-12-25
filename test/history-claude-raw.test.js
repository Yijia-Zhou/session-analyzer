'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const adapters = require('../src/source-adapters');

async function fixture(t) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'history-claude-raw-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  const dir = path.join(home, 'projects', 'sample');
  await fsp.mkdir(repo);
  await fsp.mkdir(dir, { recursive: true });
  const files = new Map();
  for (const sessionId of ['first', 'second']) {
    const lines = Array.from({ length: 21 }, (_, i) => JSON.stringify({
      sessionId, cwd: repo, uuid: sessionId + i, type: 'user',
      timestamp: new Date(Date.UTC(2026, 10, 1, 10, 0, i)).toISOString(),
      message: { role: 'user', content: i === 20 ? 'unselected' + 'x'.repeat(131072) : `${sessionId}-item-${i}😀\u2028尾` },
    }));
    const file = path.join(dir, sessionId + '.jsonl');
    const bytes = lines.join('\r\n') + '\r\n';
    await fsp.writeFile(file, bytes);
    files.set(sessionId, { file, bytes, lines });
  }

  // Count just the explicit reopens. Materialization separately checks dependencies.
  const streams = [];
  const materialize = adapters.materializeSessionForIndex;
  let loading = false;
  let afterLoad;
  t.mock.method(adapters, 'materializeSessionForIndex', async (...args) => {
    loading = true;
    try {
      const session = await materialize(...args);
      if (afterLoad) await afterLoad();
      return session;
    } finally { loading = false; }
  });
  const open = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (file, options) => {
    const stream = open(file, options);
    if (!loading && file.endsWith('.jsonl')) streams.push(stream);
    return stream;
  });
  delete require.cache[require.resolve('../src/history-service')];
  const { createHistoryService } = require('../src/history-service');
  const service = await createHistoryService({ source: 'claude-code', repo, claudeHome: home });
  t.after(() => service.close());
  const options = { limit: 20, presentation: 'full', maxBytes: 1048576 };
  async function refs(id, layer = 'raw') {
    const result = await service.execute('search', { ...options, query: id + '-item-', layer });
    assert.equal(result.items.length, 20);
    return result.items.map(item => item.ref);
  }
  async function read(refs, extra = {}) {
    streams.length = 0;
    const result = await service.execute('read', { ...options, refs, parts: ['raw'], ...extra });
    return result.items.map(item => item.parts[0]);
  }
  return { files, refs, read, streams, change(fn) { afterLoad = fn; } };
}

test('History verifies one Claude prefix per selected file and page, preserving order, duplicates and windows', async t => {
  const { files, refs, read, streams } = await fixture(t);
  const first = await refs('first');
  const second = await refs('second');
  const source = files.get('first');
  const full = await read(first);
  assert.equal(full.length, 20);
  assert.deepEqual(streams.map(stream => stream.bytesRead), [Buffer.byteLength(source.bytes)]);
  assert.deepEqual(full.map(part => JSON.parse(part.text).raw).sort(), source.lines.slice(0, 20).sort());
  const budgeted = await read(first, { maxBytes: 12288 });
  assert.equal(streams.length, 1);
  assert.ok(budgeted.length && budgeted.length < first.length);
  for (const [i, part] of budgeted.entries()) {
    assert.equal(part.text, full[i].text.slice(part.offset, part.endOffset));
  }
  const ordered = [first[19], second[0], first[0], second[0], first[19]];
  const mixed = await read(ordered);
  assert.equal(streams.length, 2);
  assert.deepEqual(mixed.map(part => JSON.parse(part.text).parsed.sessionId), ['first', 'second', 'first', 'second', 'first']);
  assert.deepEqual(mixed[0], full[19]);
  assert.deepEqual(mixed[2], full[0]);
  assert.deepEqual(mixed[1], mixed[3]);
  assert.deepEqual(mixed[0], mixed[4]);
  const offset = full[0].text.indexOf('😀') + 1;
  assert.ok(offset > 0);
  for (const range of [{ offset, length: 7 }, { endOffset: offset, length: 7 }]) {
    const page = await read(first.slice(0, 2), range);
    assert.equal(streams.length, 1);
    for (const [i, part] of page.entries()) {
      assert.equal(part.totalLength, full[i].text.length);
      assert.equal(part.text, full[i].text.slice(part.offset, part.endOffset));
      assert.deepEqual(part, (await read([first[i]], range))[0]);
    }
  }
  await read([...first.slice(0, 2), second[0]], { limit: 2 });
  assert.equal(streams.length, 1);
  await read(first.slice(0, 2), { mode: 'auto', parts: undefined });
  assert.equal(streams.length, 0, 'a search-hit projection needs no physical Raw read');
  await read((await refs('first', 'main')).slice(0, 2));
  assert.equal(streams.length, 0, 'logical Raw links need no physical Raw read');
});

test('a Claude Raw batch rejects an equal-length edit to an unrequested line after materialization', async t => {
  const { files, refs, read, streams, change } = await fixture(t);
  const selected = (await refs('first')).slice(0, 2);
  const { file, bytes } = files.get('first');
  await read(selected);
  change(() => fsp.writeFile(file, bytes.replace('unselected', 'alteredXYZ')));
  await assert.rejects(read(selected), { code: 'STALE_REFERENCE' });
  assert.equal(streams.length, 1);
});

test('History rejects a batch whose selected file moves outside the admitted root', async t => {
  const { files, refs, read, streams, change } = await fixture(t);
  const selected = (await refs('first')).slice(0, 2);
  const dir = path.dirname(files.get('first').file);
  change(async () => {
    const archived = path.resolve(dir, '..', '..', 'archived');
    await fsp.rename(dir, archived);
    await fsp.symlink(archived, dir, process.platform === 'win32' ? 'junction' : 'dir');
  });
  await assert.rejects(read(selected), { code: 'STALE_REFERENCE' });
  assert.equal(streams.length, 0);
});
