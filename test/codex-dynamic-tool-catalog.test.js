'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const codex = require('../src/codex');
const { disposeIndexResources } = require('../src/index-resources');
const { materializeSessionForIndex } = require('../src/source-adapters');

test('a recorded dynamic tool catalog and its empty reset retain separate Protocol and Raw evidence', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-catalog-'));
  const root = path.join(home, 'sessions');
  const thread = 'aaaaaaaa-0172-4172-8172-aaaaaaaaaaaa';
  const marker = 'catalog-fixture-lookup';
  const records = [
    { type: 'session_meta', payload: { id: thread, cwd: home } },
    { type: 'dynamic_tools_updated', payload: { thread_id: thread, tools: [
      { type: 'function', name: marker, description: 'Synthetic lookup', inputSchema: { type: 'object' } },
    ] } },
    { type: 'dynamic_tools_updated', payload: { thread_id: thread, tools: [] } },
    { type: 'dynamic_tools_updated', payload: { thread_id: thread } },
    { type: 'dynamic_tools_updated', payload: { thread_id: thread, tools: 'invalid' } },
    { type: 'dynamic_tools_updated', payload: { thread_id: 'other', tools: [] } },
    { type: 'dynamic_tools_updated', payload: { thread_id: thread, tools: Array.from({ length: 9 }, (_, i) => ({
      type: 'namespace', name: 'space-' + i, description: 'Synthetic namespace', tools: [],
    })) } },
  ];
  const definitions = records.at(-1).payload.tools.slice(0, 8);
  for (const tools of [[...definitions, null], [null, ...definitions]]) {
    records.push({ type: 'dynamic_tools_updated', payload: { thread_id: thread, tools } });
  }
  const indexes = [];
  t.after(async () => {
    for (const index of indexes.reverse()) await disposeIndexResources(index);
    await fs.rm(home, { recursive: true, force: true });
  });
  await fs.mkdir(root);
  const file = path.join(root, 'rollout-' + thread + '.jsonl');
  const rows = records.map((record, i) => ({ timestamp: new Date(Date.UTC(2026, 10, 24, 0, 0, i)).toISOString(), ...record }));
  await fs.writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');

  const options = { repoRoot: home, codexHome: home };
  for (const [mode, build] of [
    ['resident', codex.__testOnly.buildUncompactedIndexForDetailTests], ['compact', codex.buildIndex],
    ['cold', codex.buildSourceBackedIndex], ['warm', codex.buildSourceBackedIndex],
  ]) {
    const index = await build({ ...options, previousIndex: mode === 'warm' ? indexes.at(-1) : null });
    indexes.push(index);
    if (mode === 'warm') assert.equal(index.totals.reusedFileCount, 1);
    const indexed = index.sessionsById.get(thread);
    assert.equal(indexed.counts.toolCalls, 0, mode);
    const session = indexed.logicalEvents ? indexed : await materializeSessionForIndex(index, indexed);
    const hits = layer => codex.getTimeline(index, session, { layer, q: marker }).searchEventCount;
    assert.deepEqual([hits('main'), hits('protocol'), hits('raw')], [0, 1, 1], mode);
    for (let line = 2; line <= rows.length; line++) {
      const owners = session.logicalEvents.filter(event => event.rawRefs.some(ref => ref.line === line));
      assert.equal(owners.length, 1, mode);
      const [owner] = owners;
      assert.equal(owner.layer, 'protocol', mode);
      assert.deepEqual(owner.rawRefs.map(ref => ref.line), [line], mode);
      const detail = await codex.buildHydratedEventDetail(index, session, owner.id, 'protocol');
      const catalog = detail.timelineSections.find(section => ['Recorded tool catalog replacement', 'Tool catalog cleared'].includes(section.title));
      if (line === 2 || line === 7) {
        assert.equal(catalog?.title, 'Recorded tool catalog replacement', mode);
        assert.equal(catalog.entries[1].value, line === 2 ? marker : Array.from({ length: 8 }, (_, i) => 'space-' + i).join('\n'));
        if (line === 7) assert.equal(catalog.entries[2].value, '1');
      } else if (line === 3) {
        assert.equal(catalog?.title, 'Tool catalog cleared', mode);
        assert.equal(catalog.entries[0].value, '0');
      } else {
        assert.equal(catalog, undefined, mode);
      }
      const raw = session.rawEvents.find(row => row.rawId === owner.rawRefs[0].rawId);
      assert.equal(raw.source.file, path.basename(file), mode);
      assert.equal(raw.source.line, line, mode);
      const evidence = await codex.readIndexedCodexRawRecord(index, session, raw);
      assert.deepEqual(evidence.parsed, rows[line - 1], mode);
    }
  }
});
