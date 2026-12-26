'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const nodeFs = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { zstdCompressSync } = require('node:zlib');
const { buildDeepSeekIndex } = require('../src/deepseek-harness');
const { disposeProjectQueryStore } = require('../src/project-query-store');
const { materializeSessionForIndex, validateIndexOwnershipForCommit } = require('../src/source-adapters');
const { fixture, user } = require('./helpers/deepseek-sqlite');

// DSH 42235f12, session-format-v1-to-v2/src/migration.ts folds the old
// stream records into the assistant message before inserting v4 rows.
async function legacyImport(t, compressed) {
  const f = await fixture(t);
  const dir = path.join(f.sourceHome, 'project', 'alpha');
  const file = path.join(dir, compressed ? 'session.jsonl.zstd' : 'session.jsonl');
  const encode = row => {
    const line = Buffer.from(JSON.stringify(row) + '\n');
    return compressed ? zstdCompressSync(line) : line;
  };
  const header = { type: 'session', version: 0, id: 'alpha', cwd: f.repoRoot, createdAt: 1234, delegationDepth: 0 };
  const answer = { id: 'a', role: 'assistant', source: { kind: 'model', provider: 'mock', model: 'mock' },
    content: [{ type: 'text', text: 'ok' }] };
  const chunks = [{ type: 'block-end', index: 0, block: answer.content[0] }, { type: 'finish', reason: { kind: 'stop' } }]
    .map((chunk, i) => ({ type: 'assistant/chunk', seq: i + 1, time: 1235 + i, data: { turn: 1, step: 1, chunk } }));
  const message = { type: 'assistant/message', seq: 3, time: 1237, surfaceOp: 'append',
    data: { turn: 1, step: 1, message: answer } };
  const question = user(0, 'hello');
  const rows = [header, question, ...chunks, { ...message, sourceEventSeqs: [1, 2] }];
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, Buffer.concat(rows.map(encode)));
  const previousIndex = await buildDeepSeekIndex(f);
  t.after(() => disposeProjectQueryStore(previousIndex.projectQueryStore));
  await validateIndexOwnershipForCommit(previousIndex);
  assert.equal(previousIndex.sessions[0].rawEventCount, 5);
  f.session(header.id, 1);
  f.insert(1, question);
  const stream = chunks.map(event => ({ type: 'chunk', time: event.time, chunk: event.data.chunk }));
  f.insert(1, { ...message, seq: 1, data: { ...message.data, stream } });
  return { f, file, encode, rows, previousIndex };
}

for (const compressed of [false, true]) {
  const encoding = compressed ? 'Zstd' : 'plain';
  for (const change of ['unchanged', 'touched', 'appended']) {
    test('full v0 import accepts a retained ' + encoding + ' prefix (' + change + ')', async t => {
      const { f, file, encode, previousIndex } = await legacyImport(t, compressed);
      if (change === 'touched') await fs.utimes(file, 1, 1);
      if (change === 'appended') {
        await fs.appendFile(file, encode(user(4, 'again')));
        f.insert(1, user(2, 'again'));
      }
      const index = await buildDeepSeekIndex({ ...f, previousIndex });
      t.after(() => disposeProjectQueryStore(index.projectQueryStore));
      await validateIndexOwnershipForCommit(index);
      const session = await materializeSessionForIndex(index, index.sessions[0]);
      assert.equal(session.sourceFile, '.segments/sessions.sqlite');
      assert.equal(session.rawEvents.length, change === 'appended' ? 4 : 3);
      assert.equal(session.counts.messages, change === 'appended' ? 3 : 2);
    });
  }

  for (const change of ['missing', 'shorter', 'rewritten', 'permission denied']) {
    test('short v0 import still requires confirmation for a ' + change + ' ' + encoding + ' prefix', async t => {
      const { f, file, encode, rows, previousIndex } = await legacyImport(t, compressed);
      f.db.exec('DELETE FROM events WHERE seq = 1');
      if (change === 'missing') await fs.unlink(file);
      if (change === 'shorter') await fs.writeFile(file, Buffer.concat(rows.slice(0, 2).map(encode)));
      if (change === 'permission denied') {
        const { createReadStream } = nodeFs;
        t.mock.method(nodeFs, 'createReadStream', (target, options) => {
          if (target === file) throw Object.assign(new Error('Denied'), { code: 'EACCES' });
          return createReadStream(target, options);
        });
      }
      if (change === 'rewritten') {
        await fs.writeFile(file, Buffer.concat([rows[0], user(0, 'other'), ...rows.slice(2), user(4, 'again')].map(encode)));
        assert.ok((await fs.stat(file)).size > previousIndex.sessions[0].bytes);
      }
      await assert.rejects(buildDeepSeekIndex({ ...f, previousIndex }), error => {
        assert.equal(error.code, 'DEEPSEEK_HISTORY_INCOMPLETE');
        assert.deepEqual([...error.sqliteLosses], [['deepseek-harness:alpha', { kind: 'sqlite', count: 2 }]]);
        return true;
      });
    });
  }
}

test('v0 import checks only the accepted bytes and propagates cancellation during verification', async t => {
  const { f, file, previousIndex } = await legacyImport(t, false);
  await fs.appendFile(file, 'incomplete');
  const controller = new AbortController();
  const { createReadStream } = nodeFs;
  t.mock.method(nodeFs, 'createReadStream', (target, options) => {
    const stream = createReadStream(target, options);
    if (target === file) {
      assert.equal(options.end + 1, previousIndex.sessions[0].bytes);
      stream.once('open', () => controller.abort());
    }
    return stream;
  });
  await assert.rejects(buildDeepSeekIndex({ ...f, previousIndex, signal: controller.signal }), { name: 'AbortError' });
});
