'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { zstdCompressSync } = require('node:zlib');
const { createServer } = require('../server');
const { buildDeepSeekIndex } = require('../src/deepseek-harness');
const { materializeSessionForIndex } = require('../src/source-adapters');
const { fixture, sha, user } = require('./helpers/deepseek-sqlite');

const page = 'timeline?layer=main&limit=1&indexRevision=1';
const filler = length => Array.from({ length }, (_, i) => i).join(' ');

async function transcript(t, { zstd, large, torn } = {}) {
  const f = await fixture(t);
  const dir = path.join(f.sourceHome, 'project', 'live');
  const file = path.join(dir, 'session.v4.jsonl' + (zstd ? '.zstd' : ''));
  await fs.mkdir(dir, { recursive: true });
  function encode(row, width = 0) {
    const line = Buffer.from(JSON.stringify(row).padEnd(width) + '\n');
    return zstd ? zstdCompressSync(line) : line;
  }
  const header = encode({ type: 'session', version: 4, id: 'live', createdAt: 1234,
    cwd: f.repoRoot, isSeeded: false, delegationDepth: 0 });
  // Pad with JSON whitespace so the plain artifact exceeds 1 MiB without large previews.
  const count = large ? 40 : 2;
  const messages = Array.from({ length: count }, (_, i) => encode(user(i, 'entry ' + i), large ? 32768 : 0));
  const prefix = Buffer.concat([header, ...messages]);
  await fs.writeFile(file, prefix);
  if (torn) {
    const unfinished = encode(user(count, filler(512)));
    await fs.appendFile(file, unfinished.subarray(0, -1));
  }
  return { ...f, log: file, encode, prefix, count, lastStart: prefix.length - messages.at(-1).length };
}

async function warm(t, f) {
  const index = await buildDeepSeekIndex(f);
  const server = createServer(index, 0, { dshHome: f.sourceHome, sessionPrewarm: false });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/api/sessions/deepseek-harness%3Alive/';
  async function get(route, ...expected) {
    const response = await fetch(base + route, { signal: t.signal });
    const data = await response.json();
    assert.ok((expected.length ? expected : [200]).includes(response.status), route + ': ' + (data.code || response.status));
    if (response.status === 409) assert.equal(data.code, 'INDEXED_SOURCE_STALE');
    return data;
  }
  const first = await get(page);
  assert.equal(first.total, f.count);
  assert.equal(first.events[0].preview, 'entry 0');
  return { index, get, first };
}

function observeReads(t, file, afterRead) {
  let bytes = 0;
  const { open, readFile } = fs;
  t.mock.method(fs, 'readFile', async (target, ...args) => {
    const data = await readFile(target, ...args);
    if (target === file) bytes += Buffer.byteLength(data);
    return data;
  });
  t.mock.method(fs, 'open', async (target, ...args) => {
    const handle = await open(target, ...args);
    if (target !== file) return handle;
    const read = handle.read.bind(handle);
    handle.read = async (...params) => {
      const result = await read(...params);
      bytes += result.bytesRead;
      await afterRead?.();
      return result;
    };
    return handle;
  });
  return () => bytes;
}

for (const zstd of [false, true]) {
  const format = zstd ? 'Zstd' : 'plain';
  test(`cached ${format} JSONL reads check at most 4 KiB per append and preserve SQLite warnings`, async t => {
    const f = await transcript(t, { zstd, large: true });
    assert.ok(f.prefix.length > (zstd ? 4096 : 1024 * 1024));
    const { index, get, first } = await warm(t, f);
    const event = 'events/' + encodeURIComponent(first.events[0].id);
    const raw = await get('timeline?layer=raw&indexRevision=1');
    const bytes = observeReads(t, f.log);
    await get(page);
    assert.equal(bytes(), 0);
    let seq = f.count;
    for (const uncertain of [false, true]) {
      if (uncertain) {
        f.db.close();
        await fs.writeFile(f.file, 'damaged SQLite');
      }
      for (const route of [page + '&offset=1', event, 'analysis']) {
        await fs.appendFile(f.log, f.encode(user(seq++, 'new message')));
        const before = bytes();
        const data = await get(route);
        assert.equal(bytes() - before, 4096, route);
        assert.equal(Boolean(data.historyMayBeIncomplete), uncertain);
        if (route === event) assert.equal(data.preview, 'entry 0');
        else if (route === 'analysis') assert.equal(data.counts.userMessages, f.count);
        else {
          assert.equal(data.total, f.count);
          assert.equal(data.events[0].preview, 'entry 1');
          assert.equal(Boolean(data.session.historyMayBeIncomplete), uncertain);
        }
        assert.deepEqual(await get(route), data);
        assert.equal(bytes() - before, 4096, 'stable file should reuse the verification');
      }
    }
    await get(event + '/detail', 409);
    await get('raw/' + encodeURIComponent(raw.events.at(-1).id), 409);
    await assert.rejects(materializeSessionForIndex(index, index.sessions[0]), { code: 'INDEXED_SOURCE_STALE' });
  });

  test(`cached ${format} JSONL tolerates a discarded partial tail but rejects rollback and replacement`, async t => {
    const f = await transcript(t, { zstd, torn: true });
    f.db.exec('PRAGMA user_version=4');
    const { get } = await warm(t, f);
    const originalSize = (await fs.stat(f.log)).size;
    await fs.truncate(f.log, f.prefix.length);
    assert.equal((await get(page)).total, f.count);
    await fs.appendFile(f.log, f.encode(user(2, 'new')));
    assert.ok((await fs.stat(f.log)).size < originalSize);
    const next = await get(page + '&offset=1');
    assert.equal(next.historyMayBeIncomplete, true);
    assert.equal(next.events[0].preview, 'entry 1');
    await fs.truncate(f.log, f.lastStart);
    await get(page, 409);
    await fs.appendFile(f.log, f.encode(user(1, filler(1024))));
    assert.ok((await fs.stat(f.log)).size > originalSize);
    await get(page, 409);
  });
}

for (const change of ['live marker', 'SQL claim', 'successor', 'file replacement', 'equal-size rewrite']) {
  test('a verified JSONL append cannot bypass a later ' + change, async t => {
    const f = await transcript(t, { large: change === 'equal-size rewrite' });
    const { get } = await warm(t, f);
    await fs.appendFile(f.log, f.encode(user(f.count, 'new')));
    await get(page);
    switch (change) {
      case 'live marker': await fs.writeFile(path.join(f.dir, sha('live') + '.json'), '{'); break;
      case 'SQL claim': f.session('live', 1); break;
      case 'successor': await fs.writeFile(path.join(path.dirname(f.log), 'session.v5.jsonl'), ''); break;
      case 'file replacement':
        await fs.rename(f.log, f.log + '.old');
        await fs.copyFile(f.log + '.old', f.log);
        break;
      case 'equal-size rewrite': {
        const bytes = await fs.readFile(f.log);
        // Change only the first byte of the accepted 4 KiB window, keeping valid JSON.
        bytes[f.prefix.length - 4096] = 0x09;
        await fs.writeFile(f.log, bytes);
        await fs.utimes(f.log, 100, 100);
        break;
      }
    }
    await get(page, 409);
  });
}

test('a write during the tail read cannot mark the later file state as verified', async t => {
  const f = await transcript(t);
  const { get } = await warm(t, f);
  await fs.appendFile(f.log, f.encode(user(2, 'new')));
  let changed = false;
  observeReads(t, f.log, async () => {
    if (changed) return;
    changed = true;
    await fs.writeFile(f.log, Buffer.concat([
      f.prefix.subarray(0, f.lastStart), f.encode(user(1, 'changed')), f.encode(user(2, 'longer append')),
    ]));
  });
  await get(page, 200, 409);
  assert.equal(changed, true);
  await get(page, 409);
});
