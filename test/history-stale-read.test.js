'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const adapters = require('../src/source-adapters');

const timestamp = '2026-10-20T12:00:00.000Z';
const text = 'original-evidence';
const message = { role: 'user', content: text };

function transcript(source, cwd) {
  if (source === 'claude-code') return ['projects/sample/a.jsonl', [
    { sessionId: 'a', cwd, uuid: 'u', timestamp, type: 'user', message },
  ]];
  if (source === 'pi') return ['sessions/a.jsonl', [
    { type: 'session', version: 3, id: 'a', cwd, timestamp },
    { type: 'message', id: 'u', parentId: null, timestamp, message: { ...message, timestamp: Date.parse(timestamp) } },
  ]];
  return ['a/session.v4.jsonl', [
    { type: 'session', version: 4, id: 'a', cwd, createdAt: 1, isSeeded: false, delegationDepth: 0 },
    { type: 'user/message', time: 2, seq: 0, surfaceOp: 'append',
      data: { role: 'user', id: 'u', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
  ]];
}

for (const source of ['claude-code', 'pi', 'deepseek-harness']) {
  // Claude message Detail is already resident. Its explicit Raw still reopens the file.
  for (const part of source === 'claude-code' ? ['raw'] : ['raw', 'message']) {
    test(`History reports stale ${source} ${part} evidence even after materialization`, async t => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'history-stale-'));
      t.after(() => fs.rm(home, { recursive: true, force: true }));
      const repo = path.join(home, 'repo');
      const [relative, rows] = transcript(source, repo);
      const file = path.join(home, relative);
      const original = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
      await fs.mkdir(repo);
      await fs.mkdir(path.dirname(file), { recursive: true });

      // Change real source bytes at a deterministic boundary without racing a timer.
      const materialize = adapters.materializeSessionForIndex;
      let afterLoad;
      t.mock.method(adapters, 'materializeSessionForIndex', async (...args) => {
        const session = await materialize(...args);
        const change = afterLoad;
        afterLoad = null;
        if (change) await change();
        return session;
      });
      const servicePath = require.resolve('../src/history-service');
      delete require.cache[servicePath];
      const { createHistoryService } = require(servicePath);
      const changes = [
        () => fs.writeFile(file, original.replace(text, 'replaced-evidence')),
        () => fs.truncate(file),
        () => fs.unlink(file),
      ];
      if (source === 'claude-code') changes.push(async () => {
        // The same file is now outside the admitted projects root. The
        // adapter refuses this read with null even though its bytes match.
        const archived = path.join(home, 'archived');
        await fs.rename(path.dirname(file), archived);
        await fs.symlink(archived, path.dirname(file), process.platform === 'win32' ? 'junction' : 'dir');
      });
      for (const change of changes) {
        // Recreate the snapshot for each case. Restoring bytes does not restore file identity.
        await fs.writeFile(file, original);
        const service = await createHistoryService({ source, repo, [adapters.requireSourceAdapter(source).homeOption]: home });
        t.after(() => service.close());
        const { items } = await service.execute('search', { layer: part === 'raw' ? 'raw' : 'main', query: text, presentation: 'full' });
        const read = () => service.execute('read', { refs: [items[0].ref], parts: [part], presentation: 'full' });
        assert.ok((await read()).items[0].parts[0].text.includes(text));

        const aborted = Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' });
        afterLoad = () => { throw aborted; };
        await assert.rejects(read(), error => error === aborted);

        afterLoad = change;
        await assert.rejects(read(), { code: 'STALE_REFERENCE' });
        assert.equal(afterLoad, null, 'source was changed after loading the session');
        await assert.rejects(read(), { code: 'STALE_REFERENCE' });
      }
    });
  }
}
