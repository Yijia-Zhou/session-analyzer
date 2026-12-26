'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHistoryService } = require('../src/history-service');
const { fixture, sha, user } = require('./helpers/deepseek-sqlite');

async function history(t, f) {
  const service = await createHistoryService({ repo: f.repoRoot, source: 'deepseek-harness', dshHome: f.sourceHome });
  t.after(() => service.close());
  return service;
}

test('History keeps unverified DeepSeek JSONL evidence marked on compact continuations and full targets', async t => {
  const f = await fixture(t, 4); // Unsupported SQLite schema prevents verifying independent JSONL ownership.
  const header = f.session('sqlite', 1);
  f.insert(1, user(0, 'database message'));
  await f.legacy({ ...header, id: 'parent' }, 'legacy needle');
  await f.legacy({ ...header, id: 'child', parentSession: 'parent' }, 'legacy needle ' + '界'.repeat(5000));
  const service = await history(t, f);
  const first = await service.execute('search', { query: 'legacy needle', limit: 1 });
  assert.equal(first.coverage.sourceCoverage, 'incomplete');
  assert.equal(first.scan.matchedEvents, 2);
  const second = await service.execute('search', first.next);
  assert.equal(second.coverage, undefined);
  const hits = [...first.items, ...second.items];
  assert.equal(hits.length, 2);
  for (const hit of hits) assert.equal(hit.historyMayBeIncomplete, true);

  const child = hits.find(hit => hit.sessionId === 'deepseek-harness:child');
  const input = { refs: [child.ref], contextRef: first.contextRef };
  const context = await service.execute('context', input);
  assert.equal(context.items[0].historyMayBeIncomplete, true);
  assert.equal(context.events[0].historyMayBeIncomplete, true);
  assert.equal(context.items[0].relatedSessions[0].historyMayBeIncomplete, true);
  const opened = await service.execute('open', input);
  assert.equal(opened.target.historyMayBeIncomplete, true);
  assert.equal(opened.context.historyMayBeIncomplete, true);
  assert.equal(opened.context.events[0].historyMayBeIncomplete, true);
  const missing = opened.evidenceRef.split('.');
  missing[6] = 'A'.repeat(22);
  await assert.rejects(service.execute('open', { refs: [missing.join('.')] }),
    { code: 'INVALID_REFERENCE', sessionFallback: { sessionId: child.sessionId, layer: 'main', historyMayBeIncomplete: true } });

  const page = await service.execute('read', { ...input, parts: ['projection'], length: 6000, maxBytes: 4096 });
  const next = await service.execute('read', page.items[0].parts[0].next);
  for (const result of [page, next]) {
    assert.equal(result.items[0].historyMayBeIncomplete, true);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 4096);
  }
  const raw = await service.execute('read', { ...input, refs: page.items[0].rawRefs, parts: ['raw'], presentation: 'full' });
  assert.equal(raw.items[0].historyMayBeIncomplete, true);
  assert.match(raw.items[0].parts[0].text, /legacy needle/);

  await fs.writeFile(path.join(f.dir, sha('child') + '.json'), '{}');
  await assert.rejects(service.execute('read', input), { code: 'STALE_REFERENCE' });
});

test('History marks only the affected Session in a mixed DeepSeek snapshot', async t => {
  const f = await fixture(t);
  const header = f.session('sqlite', 1);
  f.insert(1, user(0, 'mixed database'));
  await f.legacy({ ...header, id: 'former' }, 'mixed retained JSONL');
  await f.legacy({ ...header, id: 'legacy', parentSession: 'former' }, 'mixed independent JSONL');
  await fs.writeFile(path.join(f.dir, sha('former') + '.json.unreadable-2026-12-26T01-00-00-000Z'), '{}');
  const service = await history(t, f);
  const search = await service.execute('search', { groups: [{ id: 'mixed', query: 'mixed' }], presentation: 'full' });
  assert.equal(search.coverage.sourceCoverage, 'incomplete');
  const hits = search.groups[0].items;
  assert.equal(hits.length, 3);
  const refs = hits.map(hit => hit.ref);
  const context = await service.execute('context', { refs });
  const read = await service.execute('read', { refs });
  for (const [i, hit] of hits.entries()) {
    const window = context.items[i];
    for (const item of [hit, window, context.events[window.anchorIndexes[0]], read.items[i]]) {
      if (hit.sessionId === 'deepseek-harness:former') assert.equal(item.historyMayBeIncomplete, true);
      else assert.equal(Object.hasOwn(item, 'historyMayBeIncomplete'), false);
    }
    if (hit.sessionId === 'deepseek-harness:legacy') assert.equal(window.relatedSessions[0].historyMayBeIncomplete, true);
  }
});

for (const failure of ['damaged catalog', 'unsupported schema']) {
  test(`History warns on unchanged JSONL after a DeepSeek storage change (${failure})`, async t => {
    const f = await fixture(t);
    const header = f.session('current', 1);
    f.insert(1, user(0, 'database message'));
    await f.legacy({ ...header, id: 'legacy' }, 'independent message');
    const service = await history(t, f);
    const healthy = await service.execute('search', { query: 'independent' });
    const input = { refs: [healthy.items[0].ref], contextRef: healthy.contextRef };
    assert.equal(healthy.items[0].historyMayBeIncomplete, undefined);

    if (failure === 'damaged catalog') {
      f.db.close();
      const bytes = await fs.readFile(f.file);
      bytes[100] = 0;
      await fs.writeFile(f.file, bytes);
    } else f.db.exec('PRAGMA user_version=4');

    // The original handle and unmaterialized search hits must independently
    // report the new uncertainty, regardless of which is read first.
    const groups = [{ id: 'first', query: 'independent' }, { id: 'second', query: 'independent message' }];
    const searchGroups = () => service.execute('search', { groups, contextRef: input.contextRef });
    const firstSearch = failure === 'unsupported schema' ? await searchGroups() : null;
    const context = await service.execute('context', input);
    const read = await service.execute('read', input);
    const raw = await service.execute('read', { ...input, refs: read.items[0].rawRefs, parts: ['raw'] });
    const open = await service.execute('open', input);
    const search = firstSearch || await searchGroups();
    assert.equal(search.coverage, undefined);
    for (const item of [context.items[0], context.events[0], read.items[0], raw.items[0], open.target,
      open.context, open.context.events[0], search.groups[0].items[0], search.groups[1].items[0]]) {
      assert.equal(item.historyMayBeIncomplete, true);
    }
    assert.match(raw.items[0].parts[0].text, /independent message/);
    await service.withIndexedSnapshot(index => {
      assert.equal(index.sessionsById.get('deepseek-harness:legacy').historyMayBeIncomplete, undefined);
    });

    if (failure === 'damaged catalog') await fs.writeFile(path.join(f.dir, sha('legacy') + '.json'), '{');
    else f.session('legacy', 2); // Positive claim even without a marker on an unsupported schema.
    for (const operation of ['context', 'read', 'open']) {
      await assert.rejects(service.execute(operation, input), { code: 'STALE_REFERENCE' });
    }
  });
}

test('History warns on reimported SQLite even when a different continuation restores the event count', async t => {
  const f = await fixture(t);
  const header = f.session('continued', 1);
  await f.legacy(header, 'first message');
  f.insert(1, user(0, 'first message'));
  f.insert(1, user(1, 'original continuation'));
  f.db.close();
  const marker = path.join(f.dir, sha('continued') + '.json');
  await fs.writeFile(marker, '{}');
  const before = await history(t, f);
  const original = await before.execute('search', { query: 'original continuation', presentation: 'full' });
  assert.equal(original.items[0].historyMayBeIncomplete, undefined);

  const suffix = '.unreadable-2026-12-26T01-00-00-000Z';
  await fs.rename(f.file, f.file + suffix);
  await fs.rename(marker, marker + suffix);
  const replacement = await fixture(t);
  replacement.session('continued', 1, { cwd: f.repoRoot });
  replacement.insert(1, user(0, 'first message'));
  replacement.insert(1, user(1, 'replacement continuation'));
  replacement.session('new', 2, { cwd: f.repoRoot });
  replacement.insert(2, user(0, 'new session'));
  replacement.db.close();
  await fs.copyFile(replacement.file, f.file);
  await fs.writeFile(marker, '{}');

  const after = await history(t, f);
  const retained = await before.execute('search', { query: 'original continuation' });
  assert.equal(retained.items[0].historyMayBeIncomplete, true);
  const input = { refs: [original.items[0].ref] };
  for (const service of [before, after]) await assert.rejects(service.execute('read', input), { code: 'STALE_REFERENCE' });
  const hits = await after.execute('search', { queries: ['continuation', 'new session'], presentation: 'full' });
  assert.equal(hits.items.length, 2);
  const hit = hits.items.find(s => s.sessionId === 'deepseek-harness:continued');
  assert.equal(hit.historyMayBeIncomplete, true);
  assert.equal(hits.items.find(s => s.sessionId === 'deepseek-harness:new').historyMayBeIncomplete, undefined);
  const opened = await after.execute('open', { refs: [hit.ref] });
  assert.equal(opened.target.historyMayBeIncomplete, true);
  assert.match(opened.excerpt.text, /replacement continuation/);
});
