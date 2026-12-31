'use strict';

// Synthetic read workload for #178. Run serially with other suites paused.
// node scripts/pi-read-profile.js [--self-check]
// Each child owns its query storage and module cache. Only the count child
// wraps reads. The time child uses the normal reader with the same fixture.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const queryPrefix = 'SAY_HELLO';
const full = { presentation: 'full', maxBytes: 500_000 };
const main = { layer: 'main', locale: 'en', offset: 0, limit: 150 };

async function writeFixture(root, messages, leaves) {
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'agent');
  const directory = path.join(home, 'sessions');
  await fs.mkdir(repo);
  await fs.mkdir(directory, { recursive: true });
  const timestamp = '2026-10-23T00:00:00.000Z';
  const rows = [{ type: 'session', version: 3, id: 'pi-read', timestamp, cwd: repo }];
  const message = (id, parentId, content) => rows.push({ id, parentId, type: 'message', timestamp,
    message: { role: 'user', timestamp: Date.parse(timestamp), content } });
  for (let i = 0; i < messages; i++) message('m' + i, i ? 'm' + (i - 1) : null, queryPrefix + '_' + i);
  for (let i = 0; i < leaves; i++) message('l' + i, 'm' + (messages - 1), 'leaf ' + i);
  const data = rows.map(row => JSON.stringify(row) + '\n').join('');
  await fs.writeFile(path.join(directory, 'input.jsonl'), data);
  return { options: { repo, piHome: home, source: 'pi' }, physicalRows: rows.length, physicalBytes: Buffer.byteLength(data) };
}

async function diskBytes(directory) {
  let total = 0;
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    total += entry.isDirectory() ? await diskBytes(file) : (await fs.stat(file)).size;
  }
  return total;
}

function readers(mode, count, counters) {
  const store = require('../src/project-query-store');
  if (mode === 'spill') {
    const create = store.createProjectQueryStoreBuilder;
    store.createProjectQueryStoreBuilder = options => create({ ...options, memoryRows: 0 });
  }
  if (count) {
    const storage = require('../src/pi-storage');
    const read = storage.readPiSnapshot;
    storage.readPiSnapshot = (file, options) => {
      if (options?.acceptedSnapshot) counters.snapshots++;
      return read(file, options);
    };
    const scan = store.scanProjectQueryShard;
    store.scanProjectQueryShard = (store, id, layer, options, visit) =>
      scan(store, id, layer, options, (row, ...args) => {
        if (layer === 'main') counters.mainRows++;
        return visit(row, ...args);
      });
  }
  const adapters = require('../src/source-adapters');
  if (count) {
    const materialize = adapters.materializeSessionForIndex;
    adapters.materializeSessionForIndex = async (...args) => {
      counters.materializations++;
      const session = await materialize(...args);
      for (const field of ['logicalEvents', 'rawEvents']) {
        session[field] = new Proxy(session[field], { get(array, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key)) counters[field]++;
          return Reflect.get(array, key, receiver);
        } });
      }
      return session;
    };
  }
  // History captures the readers at import time.
  const { createHistoryService } = require('../src/history-service');
  return { ...adapters, createHistoryService, query: adapters.getSourceAdapter('pi').query };
}

async function profile(mode, phase, messages, leaves) {
  // This child reads only its fixture. A session override wins over piHome.
  delete process.env.PI_CODING_AGENT_SESSION_DIR;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-read-'));
  const temp = path.join(root, 'query');
  let service;
  const counters = {};
  const count = phase === 'count';
  const stages = [];
  let peakHeap = 0;
  const sample = () => { peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed); };
  const measure = async (name, run) => {
    Object.assign(counters, { logicalEvents: 0, rawEvents: 0, mainRows: 0, snapshots: 0, materializations: 0 });
    const start = performance.now();
    const value = await run();
    stages.push({ name, ...(count ? counters : { ms: performance.now() - start }) });
    sample();
    return value;
  };
  try {
    await fs.mkdir(temp);
    for (const key of ['TMPDIR', 'TMP', 'TEMP']) process.env[key] = temp;
    const { options, physicalRows, physicalBytes } = await writeFixture(root, messages, leaves);
    const { createHistoryService, materializeSessionForIndex, buildEventDetailForSession, query } = readers(mode, count, counters);
    service = await measure('index', () => createHistoryService(options));
    const result = await service.withIndexedSnapshot(async index => {
      const store = index.projectQueryStore;
      assert.equal(require('../src/project-query-disk').isDiskStore(store), mode === 'spill');
      const bytes = await diskBytes(temp);
      assert.equal(bytes > 0, mode === 'spill');
      const session = await measure('materialize', () => materializeSessionForIndex(index, index.sessions[0]));
      const projectedRows = index.sessions.reduce((n, s) => n + s.rawEventCount, 0);
      const queryRows = {};
      for (const layer of require('../src/project-query-store').PROJECT_QUERY_LAYERS) {
        queryRows[layer] = Array.from(store.shardsBySessionId.values()).reduce((n, shards) => n + shards[layer].rowCount, 0);
      }
      const facts = { physicalRows, physicalBytes, sessions: index.sessions.length, projectedRows, queryRows,
        selectedRows: session.rawEvents.length, accountedBytes: store.accountedBytes, tempBytes: bytes };
      assert.equal(facts.sessions, leaves || 1);
      assert.equal(facts.selectedRows, messages + (leaves ? 2 : 1));
      assert.equal(projectedRows, facts.selectedRows * facts.sessions);
      assert.equal(queryRows.raw, projectedRows);
      assert.equal(queryRows.main, (messages + Number(leaves > 0)) * facts.sessions);
      if (leaves) return facts;
      const events = session.logicalEvents.filter(event => event.layer === 'main');
      assert.equal(events.length, messages);
      for (const filter of ['', queryPrefix + '_1']) {
        for (let offset = 0; offset < messages; offset += main.limit) {
          const page = await measure((filter ? 'find-' : 'page-') + offset,
            () => query.getTimelineAsync(index, session, { ...main, offset, q: filter }));
          assert.equal(page.total, messages);
          assert.deepEqual(page.events.map(e => e.id), events.slice(offset, offset + main.limit).map(e => e.id));
          if (filter) assert.equal(page.searchMatchCount, events.filter(e => e.searchText.includes(filter)).length);
        }
      }
      const first = await measure('lookup', () => query.getEvent(index, session, events[0].id, main));
      assert.equal(first.id, events[0].id);
      const activity = await measure('file', () => query.getFileActivity(index, session, 'absent.txt'));
      assert.equal(activity.total, 0);
      const controller = new AbortController();
      const reason = new Error('profile cancellation');
      const rejection = await measure('cancel', async () => {
        let aborted;
        setImmediate(() => { aborted = performance.now(); controller.abort(reason); });
        try {
          await query.getTimelineAsync(index, session, { ...main, q: queryPrefix }, { signal: controller.signal });
        } catch (error) {
          if (!count) facts.abortToRejectionMs = performance.now() - aborted;
          return error;
        }
      });
      assert.equal(rejection, reason);
      if (!count) assert.ok(Number.isFinite(facts.abortToRejectionMs));
      if (messages !== 600) return facts;
      await measure('details-10', async () => {
        for (const event of events.slice(0, 10)) {
          const detail = await buildEventDetailForSession(index, session, event.id, 'main');
          assert.equal(detail.id, event.id);
        }
      });
      const search = input => service.execute('search', { ...full, ...input });
      const page = await measure('search-first', () => search({ query: queryPrefix, limit: 1 }));
      const next = await measure('search-next', () => search(page.next));
      assert.equal(page.scan.scannedEvents, messages);
      assert.equal(page.scan.matchedEvents, messages);
      assert.equal(next.scan.matchedEvents, messages);
      assert.notEqual(page.items[0].ref, next.items[0].ref);
      const groups = Array.from({ length: 8 }, (_, n) => ({ id: 'g' + n, query: queryPrefix + '_' + n, limit: 1 }));
      const batch = await measure('groups-8', () => search({ groups }));
      assert.equal(batch.scan.executedGroups, groups.length);
      for (const [i, group] of batch.groups.entries()) {
        assert.equal(group.scan.matchedEvents, events.filter(e => e.searchText.includes(groups[i].query)).length);
      }
      const refs = (await search({ query: queryPrefix, limit: 20 })).items.map(item => item.ref);
      assert.equal(new Set(refs).size, 20);
      assert.deepEqual(refs.slice(0, 2), [page.items[0].ref, next.items[0].ref]);
      for (const limit of [1, 10, 20]) {
        const selected = refs.slice(0, limit);
        const read = await measure('read-' + limit, () => service.execute('read', {
          ...full, refs: selected, limit, parts: ['message'], textFormat: 'text',
        }));
        assert.deepEqual(read.items.map(item => item.ref), selected);
        assert.equal(read.contentTruncated, false);
        assert.ok(read.items.every(item => item.parts[0].text.includes(queryPrefix)));
        assert.ok(Buffer.byteLength(JSON.stringify(read)) <= full.maxBytes);
      }
      const contexts = await measure('contexts-4', () => Promise.all(Array.from({ length: 4 },
        () => service.execute('context', { ...full, refs: [refs[0]] }))));
      assert.equal(contexts[0].items.length, 1);
      assert.equal(contexts[0].items[0].ref, refs[0]);
      assert.deepEqual(contexts[0].items[0].events.filter(e => e.anchor).map(e => e.ref), [refs[0]]);
      for (const context of contexts) assert.deepEqual(context.items, contexts[0].items);
      return facts;
    });
    service.close();
    assert.equal(await diskBytes(temp), 0);
    // Detect disconnected probes without requiring an inefficient algorithm.
    if (count) {
      assert.ok(stages.find(s => s.name === 'materialize').snapshots > 0);
      if (messages === 600) {
        for (const [name, field] of [['page-0', 'logicalEvents'], ['details-10', 'rawEvents'],
          ['search-first', 'mainRows'], ['read-10', 'materializations']]) {
          assert.ok(stages.find(s => s.name === name)[field] > 0, name + ' missing ' + field);
        }
      }
    }
    return { mode, phase, messages, leaves, ...result, stages,
      ...(!count && { sampledHeapUsedBytes: peakHeap, processMaxRSSKiB: process.resourceUsage().maxRSS }) };
  } finally {
    service?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function mainProfile() {
  const args = process.argv.slice(2);
  if (args[0] === '--child') {
    const [, mode, phase, messages, leaves] = args;
    assert.ok(['memory', 'spill'].includes(mode) && ['count', 'time'].includes(phase));
    assert.ok(['600:0', '2400:0', '80:1', '80:8', '80:24'].includes(messages + ':' + leaves));
    console.log(JSON.stringify(await profile(mode, phase, Number(messages), Number(leaves))));
    return;
  }
  assert.ok(!args.length || (args.length === 1 && args[0] === '--self-check'), 'Use --self-check or no arguments');
  const cases = [];
  for (const [messages, leaves] of [[600, 0], [2400, 0], [80, 1], [80, 8], [80, 24]]) {
    let expected;
    for (const mode of ['memory', 'spill']) {
      const phases = args.length ? ['count'] : ['count', 'time', 'time', 'time'];
      for (const phase of phases) {
        const result = JSON.parse(execFileSync(process.execPath, [__filename, '--child', mode, phase, messages, leaves], { encoding: 'utf8' }));
        const shape = [result.physicalRows, result.sessions, result.queryRows, result.selectedRows, result.stages.map(s => s.name)];
        expected ??= shape;
        assert.deepEqual(shape, expected);
        cases.push(result);
      }
    }
  }
  console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, cases }, null, 2));
}

mainProfile().catch(error => { console.error(error); process.exitCode = 1; });
