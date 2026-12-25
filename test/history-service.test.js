'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createHistoryService } = require('./helpers/full-history-service');
const bodyParts = (parts) => parts.map(({ previous, next, ...part }) => part);
const { requireSourceAdapter } = require('../src/source-adapters');
const { requestHistory } = require('../src/history-cli');
const { createHistoryServer } = require('../src/history-server');
const { scanProjectQueryShard, disposeProjectQueryStore } = require('../src/project-query-store');
const { isDiskStore } = require('../src/project-query-disk');

async function corpus(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'history-service-test-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  const directory = path.join(home, 'sessions', '2026', '09', '01');
  await fs.mkdir(repo, { recursive: true });
  await fs.mkdir(directory, { recursive: true });
  const sourceFile = path.join(directory, 'rollout-2026-09-01T00-00-00-11111111-1111-4111-8111-111111111111.jsonl');
  const rows = [];
  const add = (type, payload) => rows.push({ timestamp: `2026-09-01T00:00:${String(rows.length).padStart(2, '0')}.000Z`, type, payload });
  const message = (role, text) => add('response_item', { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] });
  const command = (id, cmd, output) => {
    add('response_item', { type: 'function_call', name: 'exec_command', call_id: id, arguments: JSON.stringify({ cmd }) });
    add('response_item', { type: 'function_call_output', call_id: id, output });
  };
  add('session_meta', { id: '11111111-1111-4111-8111-111111111111', cwd: repo, originator: 'codex_cli' });
  message('user', 'Earlier independent topic.');
  message('assistant', 'Earlier response.');
  message('user', 'Preserve exact counts when changing queryNeedle. 用户要求保留精确计数。');
  message('assistant', 'I propose splitting existence checking from complete counts.');
  command('inspect', 'cat src/query.js', 'function queryNeedle() { return count; }');
  command('prepare', 'node prepare.js', 'Preparation complete.');
  command('hit', 'node test-queryNeedle.js', Array.from({ length: 12 }, (_, i) => `Unrelated preface ${i}`).join('\n') + '\nline one\nline two\nNEEDLE   MATCH\nline four\nProcess exited with code 1');
  command('gap', 'node hidden-test.js', 'INTERNAL_GAP_EVIDENCE: validation failed.');
  command('gap2', 'node retry.js', 'Still investigating.');
  message('assistant', 'Progress update only; no final acceptance.');
  message('user', 'Reject that optimization. Keep the original count semantics.');
  message('assistant', 'Understood. The proposal was rejected.');
  message('user', 'Next independent topic.');
  message('assistant', `LONG_UNICODE ${'验证😀'.repeat(2500)}`);
  await fs.writeFile(sourceFile, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const options = { repo, source: 'codex', codexHome: home };
  const service = await createHistoryService(options);
  t.after(() => service.close());
  return { service, options, sourceFile, home, repo };
}

async function multilineBudgetCorpus(t) {
  const fixture = await corpus(t);
  const text = Array.from({ length: 7 }, (_, n) => (n === 3 ? 'BUDGET_MIDDLE ' : '') + '检'.repeat(360)).join('\n');
  await fs.appendFile(fixture.sourceFile, JSON.stringify({ timestamp: '2026-09-03T00:00:00Z', type: 'response_item',
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } }) + '\n');
  const service = await createHistoryService(fixture.options);
  t.after(() => service.close());
  return { ...fixture, service };
}

test('real spilled index preserves search, coordinates, grouped pages and retrieval-artifact policies', async (t) => {
  const { options, sourceFile, repo } = await corpus(t);
  const giant = 'x'.repeat(262140) + 'CROSS_BLOCK' + ' \t\n'.repeat(120000) + 'PHRASE\n'
    + 'y'.repeat(4 * 1024 * 1024) + '\n😀 İSTANBUL ΟΣ TAIL_SPILL';
  const rows = [
    { type: 'event_msg', payload: { type: 'user_message', message: 'REAL_SPILL_NEEDLE: preserve exact counts.' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: giant }] } },
    { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'spill-echo', arguments: JSON.stringify({ cmd: 'session-analyzer history search --query SPILL_ECHO' }) } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'spill-echo', output: 'SPILL_ECHO returned evidence.' } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'SPILL_ECHO documentation remains independent.' } },
  ];
  await fs.appendFile(sourceFile, rows.map((row) => JSON.stringify({ timestamp: '2026-09-03T00:00:00Z', ...row })).join('\n') + '\n');
  for (const n of [2, 3]) {
    await fs.writeFile(path.join(path.dirname(sourceFile), `rollout-2026-09-0${n}T00-00-00-spill-${n}.jsonl`), [
      { type: 'session_meta', payload: { id: `spill-session-${n}`, cwd: repo } },
      ...[1, 2].map((i) => ({ type: 'event_msg', payload: { type: 'user_message', message: `REAL_SPILL_NEEDLE session ${n} message ${i}` } })),
    ].map((row) => JSON.stringify({ timestamp: `2026-09-0${n}T00:00:00Z`, ...row })).join('\n') + '\n');
  }
  // Prove the ordinary adapter/index path actually spills and that the phrase
  // cannot be found inside any single decoded storage part. No mock store.
  const index = await requireSourceAdapter('codex').buildIndex({ repoRoot: repo, sourceHome: options.codexHome });
  try {
    assert.equal(isDiskStore(index.projectQueryStore), true);
    let checked = false;
    for (const session of index.sessions) {
      await scanProjectQueryShard(index.projectQueryStore, session.id, 'main', { includeText: true }, (row) => {
        if (row.searchText.byteLength < 4 * 1024 * 1024) return;
        checked = true;
        const parts = [...row.searchText.parts()];
        assert.equal(parts.some((part) => part.includes('CROSS_BLOCK')), false);
        assert.equal(parts.join(''), giant);
      });
    }
    assert.equal(checked, true);
  } finally { disposeProjectQueryStore(index.projectQueryStore); }
  const service = await createHistoryService(options);
  t.after(() => service.close());
  assert.equal((await service.execute('status')).coverage.sessionCount, 3);
  const query = { query: 'REAL_SPILL_NEEDLE', kind: 'user_message', limit: 2 };
  const first = await service.execute('search', query);
  assert.equal(first.scan.matchedEvents, 5);
  assert.equal(first.scan.matchedSessions, 3);
  assert.equal(new Set(first.items.map((item) => item.sessionId)).size, 2);
  const all = [...first.items];
  let page = first;
  while (page.hasMore) {
    page = await service.execute('search', { ...query, cursor: page.nextCursor, limit: 1 });
    all.push(...page.items);
  }
  assert.equal(all.length, 5);
  assert.equal(new Set(all.map((item) => item.ref)).size, 5);
  assert.ok(all.every((item) => item.excerpt.text.includes('REAL_SPILL_NEEDLE') && !item.excerpt.truncated));
  assert.equal((await service.execute('search', { query: '[object Object]', kind: 'user_message' })).scan.matchedEvents, 0);
  assert.ok((await service.execute('search', { limit: 2 })).items.length > 0);
  const crossed = await service.execute('search', { queries: ['cross_block phrase', 'TAIL_SPILL', 'absent'], kind: 'assistant_message' });
  assert.equal(crossed.items.length, 1);
  const hit = crossed.items[0];
  assert.deepEqual(hit.match.terms, ['cross_block phrase', 'TAIL_SPILL']);
  assert.equal(hit.excerpt.hitOffset, giant.indexOf('CROSS_BLOCK'));
  assert.equal(hit.excerpt.startLine, 1);
  assert.equal(hit.excerpt.endLine, 4);
  assert.equal(hit.excerpt.truncated, true);
  assert.match(hit.excerpt.text, /CROSS_BLOCK/);
  assert.ok(hit.excerpt.text.length < 2600);
  assert.equal((await service.execute('search', { query: 'cross_block phrase', exclude: ['tail_spill'] })).items.length, 0);
  const unicode = (await service.execute('search', { query: 'i\u0307stanbul ος' })).items[0];
  assert.equal(unicode.excerpt.hitOffset, giant.indexOf('İSTANBUL'));
  assert.equal(unicode.excerpt.endLine, giant.split('\n').length);
  assert.ok(unicode.excerpt.text.includes('İSTANBUL ΟΣ'));
  const read = await service.execute('read', { refs: [unicode.ref], parts: ['projection'], offset: unicode.excerpt.hitOffset, length: 11 });
  assert.equal(read.items[0].parts[0].text, 'İSTANBUL ΟΣ');
  const context = await service.execute('context', { refs: [unicode.ref] });
  assert.equal(context.items[0].events.find((event) => event.anchor).excerpt.hitOffset, unicode.excerpt.hitOffset);
  const groups = [{ id: 'short', ...query, limit: 1 }, { id: 'tail', query: 'TAIL_SPILL', limit: 1 }, { id: 'missing', query: '[object Object]' }];
  const grouped = await service.execute('search', { groups });
  assert.deepEqual(grouped.groups.map((group) => group.scan.matchedEvents), [5, 1, 0]);
  const next = await service.execute('search', { groups: [{ ...groups[0], cursor: grouped.groups[0].nextCursor }] });
  assert.notEqual(next.groups[0].items[0].ref, grouped.groups[0].items[0].ref);
  assert.equal(next.groups[0].queryIdentity, grouped.groups[0].queryIdentity);
  for (const [retrievalArtifacts, count] of [['exclude', 1], ['include', 2], ['only', 1]]) {
    const result = await service.execute('search', { query: 'SPILL_ECHO', retrievalArtifacts });
    assert.equal(result.scan.matchedEvents, count);
    assert.equal(result.scan.retrievalArtifacts.recognized, 1);
    if (retrievalArtifacts === 'exclude') assert.match(result.items[0].excerpt.text, /documentation/);
  }
});

test('single and grouped History kind filters match Protocol subtypes and respect status', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'history-kind-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  const dshHome = path.join(home, 'sessions');
  const directory = path.join(dshHome, 'session');
  await fs.mkdir(repo);
  await fs.mkdir(directory, { recursive: true });
  const rows = [
    { type: 'session', version: 4, id: 'session', createdAt: 1, cwd: repo, isSeeded: false, delegationDepth: 0 },
    { type: 'working-directory/change', seq: 0, time: 1000, data: { cwd: '/synthetic/history-kind-marker' } },
    // An approval outside a turn is incomplete.
    { type: 'approval/asked', seq: 1, time: 1001, data: { id: 'approval', toolName: 'read', reason: 'history-kind-marker' } },
  ];
  await fs.writeFile(path.join(directory, 'session.v4.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const service = await createHistoryService({ repo, source: 'deepseek-harness', dshHome });
  t.after(() => service.close());
  const queries = [
    {}, { kind: 'protocol' }, { kind: 'working-directory/change' },
    { kind: 'approval/asked', status: 'incomplete' }, { kind: 'working-directory/change', status: 'incomplete' },
    { kind: 'protocol', status: 'incomplete' }, { kind: 'working-directory' },
  ].map(filters => ({ query: 'history-kind-marker', layer: 'protocol', ...filters }));
  const single = [];
  for (const query of queries) single.push(await service.execute('search', query));
  const grouped = await service.execute('search', { groups: queries.map((query, i) => ({ id: 'g' + i, ...query })) });
  for (const results of [single, grouped.groups]) {
    assert.deepEqual(results.map(result => result.scan.matchedEvents), [2, 2, 1, 1, 0, 1, 0]);
    const ids = results.map(result => result.items.map(item => item.eventId).sort());
    assert.deepEqual(ids[1], ids[0]);
    assert.deepEqual([...ids[2], ...ids[3]].sort(), ids[0]);
    assert.deepEqual(ids[5], ids[3]);
  }
});

test('grouped queries retain independent counts, pagination and query identities', async (t) => {
  const { service } = await corpus(t);
  const groups = [{ id: 'specific', query: 'queryNeedle', limit: 1 }, { id: 'broad', query: 'the', limit: 2 }, { id: 'empty', query: 'no_such_token' }];
  const result = await service.execute('search', { groups });
  assert.equal(result.items.length, 0);
  assert.deepEqual(result.groups.map((g) => g.id), ['specific', 'broad', 'empty']);
  for (let i = 0; i < groups.length; i += 1) {
    const { id, ...query } = groups[i];
    const single = await service.execute('search', query);
    assert.equal(result.groups[i].scan.matchedEvents, single.scan.matchedEvents);
    assert.deepEqual(result.groups[i].items, single.items);
  }
  assert.equal(result.groups[2].state, 'complete');
  assert.equal(result.groups[2].scan.matchedEvents, 0);
  const first = result.groups[0];
  const second = await service.execute('search', { groups: [{ ...groups[0], cursor: first.nextCursor, limit: 2 }] });
  assert.equal(second.groups[0].queryIdentity, first.queryIdentity);
  assert.ok(second.groups[0].items.every((item) => item.ref !== first.items[0].ref));
  await assert.rejects(service.execute('search', { groups: [{ ...groups[0], id: 'changed', cursor: first.nextCursor }] }), { code: 'INVALID_CURSOR' });
  await assert.rejects(service.execute('search', { query: 'x', groups }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(service.execute('search', { groups: [groups[0], groups[0]] }), { code: 'INVALID_ARGUMENT' });
});

test('grouped response budgets distinguish omitted, unexecuted and zero-hit groups', async (t) => {
  const { service } = await corpus(t);
  const groups = Array.from({ length: 8 }, (_, n) => ({ id: `g${n}`, query: 'queryNeedle', limit: 100, maxBytes: 24000 }));
  // Complete retry inputs for all eight groups also count toward the envelope.
  const result = await service.execute('search', { groups, maxBytes: 6000 });
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 6000);
  assert.ok(result.groups.some((g) => g.state === 'results_omitted'));
  assert.ok(result.groups.some((g) => g.state === 'not_executed'));
  for (const invalid of [{ order: 'invalid' }, { from: 'not-a-date' }, { session: 'not-indexed' }, { kind: 42 }, { cursor: 'invalid' }]) {
    const badGroups = groups.map((g, i) => i === 7 ? { ...g, ...invalid } : g);
    await assert.rejects(service.execute('search', { groups: badGroups, maxBytes: 4096 }), { code: /INVALID_ARGUMENT|UNKNOWN_SESSION|INVALID_CURSOR/ });
  }
  for (const group of result.groups) {
    if (group.state === 'results_omitted') {
      assert.ok(group.scan.matchedEvents > 0);
      assert.equal(group.resumeCursor, null);
      assert.equal(group.items.length, 0);
      const retry = await service.execute('search', { groups: [groups.find((g) => g.id === group.id)] });
      assert.ok(retry.groups[0].items.length > 0);
    } else if (group.state === 'not_executed') {
      assert.equal(group.scan.complete, false);
      assert.equal(group.scan.matchedEvents, undefined);
    }
  }
});

test('omitted grouped continuation retries the same page with its original group id', async (t) => {
  const { service } = await corpus(t);
  const query = { id: 'resume', query: 'e', limit: 1 };
  const first = (await service.execute('search', { groups: [query] })).groups[0];
  assert.ok(first.nextCursor);
  const next = { ...query, limit: 100, maxBytes: 24000, cursor: first.nextCursor };
  const groups = [next, ...Array.from({ length: 7 }, (_, n) => ({ ...query, id: `other${n}` }))];
  const omitted = (await service.execute('search', { groups, maxBytes: 6000 })).groups[0];
  assert.equal(omitted.state, 'results_omitted');
  assert.equal(omitted.resumeCursor, first.nextCursor);
  const retry = (await service.execute('search', { groups: [{ ...next, cursor: omitted.resumeCursor }] })).groups[0];
  const all = await service.execute('search', { query: query.query, limit: 100 });
  assert.deepEqual(retry.items.map((item) => item.ref), all.items.slice(1).map((item) => item.ref));
  await assert.rejects(service.execute('search', { query: query.query, cursor: omitted.resumeCursor }), { code: 'INVALID_CURSOR' });
});

test('literal OR warning survives compact coverage reuse without rewriting queries', async (t) => {
  const { service } = await corpus(t);
  const { contextRef } = await service.execute('status');
  const result = await service.execute('search', { query: 'queryNeedle OR count', presentation: 'compact', contextRef });
  assert.equal(result.scan.matchedEvents, 0);
  assert.match(result.queryWarnings[0], /OR is not an operator/u);
  const grouped = await service.execute('search', { groups: [{ id: 'literal', query: 'queryNeedle OR count' }], presentation: 'compact', contextRef });
  assert.equal(grouped.groups[0].scan.matchedEvents, 0);
  assert.match(grouped.groups[0].queryWarnings[0], /literal/u);
});

test('locator read returns raw evidence, explicit links and persistent source identity', async (t) => {
  const { service, sourceFile, options } = await corpus(t);
  const source = { sourcePath: sourceFile, locator: { type: 'jsonl-line', line: 4 } };
  const result = await service.execute('read', { source });
  assert.equal(result.source.verification, 'unverified_legacy_locator');
  assert.match(result.source.sourceRef, /^sr1\./u);
  assert.match(result.items[0].parts[0].text, /Preserve exact counts/u);
  assert.equal(result.items[0].parts[0].representation, 'raw_record_json');
  assert.ok(result.items[0].logicalRefs.length > 0);
  const restarted = await createHistoryService(options);
  t.after(() => restarted.close());
  const reread = await restarted.execute('read', { source: { sourceRef: result.source.sourceRef, locator: source.locator }, presentation: 'compact' });
  assert.equal(reread.source.verification, 'source_snapshot_verified');
  assert.equal(reread.items[0].evidenceRef, result.items[0].ref);
  assert.equal(reread.source.sourceRef, result.source.sourceRef);
  const next = await restarted.execute('read', { refs: [reread.items[0].logicalRefs[0].ref], contextRef: reread.contextRef, parts: ['projection'] });
  assert.ok(next.items[0].parts[0].text);
  await assert.rejects(service.execute('read', { source, refs: [result.items[0].ref] }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(service.execute('read', { source: { ...source, sourcePath: path.join(options.repo, 'arbitrary.jsonl') } }), { code: 'UNKNOWN_SOURCE' });
});

test('blank source locations still validate read options and return honest empty matches', async (t) => {
  const { sourceFile, options } = await corpus(t);
  const lines = (await fs.readFile(sourceFile, 'utf8')).split('\n');
  lines.splice(3, 0, '');
  await fs.writeFile(sourceFile, lines.join('\n'));
  const service = await createHistoryService(options);
  t.after(() => service.close());
  const source = { sourcePath: sourceFile, locator: { type: 'jsonl-line', line: 4 } };
  const empty = await service.execute('read', { source });
  assert.equal(empty.source.matchedRawRecords, 0);
  assert.deepEqual(empty.items, []);
  for (const invalid of [{ parts: ['unsupported'] }, { offset: -1 }, { length: 0 }]) {
    await assert.rejects(service.execute('read', { source, ...invalid }), { code: 'INVALID_ARGUMENT' });
  }
  await assert.rejects(service.execute('read', { source: { ...source, logicalOffset: -1 } }), { code: 'INVALID_ARGUMENT' });
});

test('source read continues logical associations of the same Raw independently of batch pages', async (t) => {
  const { sourceFile, options } = await corpus(t);
  const vm = require('node:vm');
  const { createRequire } = require('node:module');
  const serviceFile = require.resolve('../src/history-service');
  const serviceRequire = createRequire(serviceFile);
  const realLocator = serviceRequire('./history-source-locator');
  const sourceCode = await fs.readFile(serviceFile, 'utf8');
  const serviceModule = { exports: {} };
  // At the locator boundary, project two distinct canonical Raw Records onto
  // the same physical line and give each multiple explicit logical owners.
  // The real locator still enumerates matches and the service reads the
  // original canonical records from the synthetic index.
  const locatorModule = { ...realLocator, createHistorySourceLocator(config) {
    return realLocator.createHistorySourceLocator({ ...config, async materialize(owner) {
      const session = await config.materialize(owner);
      const [first, second] = [2, 3].map((line) => session.rawEvents.find((raw) => raw.sourceLocator?.line === line));
      assert.ok(first && second && first.rawId !== second.rawId);
      const extra = session.logicalEvents.filter((event) => event.layer === 'main').slice(-4);
      assert.equal(extra.length, 4);
      return { ...session,
        rawEvents: session.rawEvents.map((raw) => raw === second ? { ...raw, sourceLocator: first.sourceLocator } : raw),
        logicalEvents: session.logicalEvents.map((event) => {
          const i = extra.indexOf(event);
          return i < 0 ? event : { ...event, rawRefs: [...event.rawRefs, i < 2 ? first : second] };
        }),
      };
    } });
  } };
  vm.runInNewContext(sourceCode, { module: serviceModule, exports: serviceModule.exports,
    require: (id) => id === './history-source-locator' ? locatorModule : serviceRequire(id), Buffer },
  { filename: serviceFile });
  const service = await serviceModule.exports.createHistoryService(options);
  t.after(() => service.close());
  const source = { sourcePath: sourceFile, locator: { type: 'jsonl-line', line: 2 } };
  const all = await service.execute('read', { source, limit: 100, maxBytes: 100000 });
  const expected = all.items[0].logicalRefs.map((link) => link.eventId);
  assert.ok(expected.length > 1, 'fixture must expose multiple canonical owners of the same Raw Record');
  const actual = [];
  let logicalOffset = 0;
  do {
    const page = await service.execute('read', { source: { ...source, logicalOffset }, limit: 1, presentation: 'compact' });
    const item = page.items[0];
    assert.equal(item.logicalRefs.length, 1);
    actual.push(item.logicalRefs[0].eventId);
    const detail = await service.execute('read', { refs: [item.logicalRefs[0].ref], contextRef: page.contextRef, parts: ['projection'] });
    assert.equal(detail.items.length, 1);
    logicalOffset = item.logicalRefsNextOffset;
    if (logicalOffset !== null) assert.equal(page.contentTruncated, true);
  } while (logicalOffset !== null);
  assert.deepEqual(actual, expected);
  assert.equal(new Set(actual).size, actual.length);
  const tail = await service.execute('read', { source, limit: 1, presentation: 'compact', endOffset: 120, length: 17 });
  const firstItem = tail.items[0];
  const continuation = firstItem.logicalRefsNext;
  assert.equal(continuation.endOffset, 120);
  assert.equal(continuation.offset, undefined);
  const continued = await service.execute('read', JSON.parse(JSON.stringify(continuation)));
  const nextItem = continued.items[0];
  assert.notEqual(nextItem.logicalRefs[0].eventId, firstItem.logicalRefs[0].eventId);
  assert.equal(nextItem.parts[0].offset, firstItem.parts[0].offset);
  assert.equal(nextItem.parts[0].endOffset, firstItem.parts[0].endOffset);
  assert.equal(nextItem.parts[0].text, firstItem.parts[0].text);

  const server = createHistoryServer(service);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const read = (input) => requestHistory(`http://127.0.0.1:${server.address().port}`, 'read', input);
  assert.equal(all.source.matchedRawRecords, 2);
  const firstRaw = await read({ source, limit: 1 });
  assert.equal(firstRaw.items[0].evidenceRef, all.items[0].evidenceRef);
  assert.ok(firstRaw.next, 'the physical location has a second Raw');
  const secondRaw = await read(firstRaw.next);
  const secondItem = secondRaw.items[0];
  assert.equal(secondItem.evidenceRef, all.items[1].evidenceRef);
  assert.equal(secondRaw.next, null);
  const expectedLinks = all.items[1].logicalRefs.map((link) => link.eventId);
  assert.ok(expectedLinks.length >= 2);
  const actualLinks = secondItem.logicalRefs.map((link) => link.eventId);
  for (let next = secondItem.logicalRefsNext; next;) {
    const continued = await read(next);
    assert.ifError(continued.error);
    assert.equal(continued.items.length, 1);
    const item = continued.items[0];
    assert.equal(item.evidenceRef, secondItem.evidenceRef, 'association continuation must keep the second Raw');
    assert.equal(continued.next, null, 'association continuation is not a Raw batch page');
    actualLinks.push(...item.logicalRefs.map((link) => link.eventId));
    assert.ok(actualLinks.length <= expectedLinks.length);
    next = item.logicalRefsNext;
  }
  assert.deepEqual(actualLinks, expectedLinks);
  assert.equal(new Set(actualLinks).size, expectedLinks.length);
  const resume = secondItem.logicalRefsNext;
  for (const source of [{ ...resume.source, locator: { type: 'jsonl-line', line: 4 } }, { ...resume.source, rawRef: 'unresolvable' }]) {
    assert.equal((await read({ ...resume, source })).error?.code, 'INVALID_REFERENCE');
  }
});

test('compact handles bind to their service, export durable evidence and retain source checks', async (t) => {
  const { service, options, sourceFile } = await corpus(t);
  const first = await service.execute('search', { query: 'NEEDLE MATCH', presentation: 'compact' });
  assert.ok(first.coverage);
  assert.ok(first.warnings.length);
  assert.match(first.items[0].ref, /^hr1\./u);
  const input = { refs: [first.items[0].ref], contextRef: first.contextRef, presentation: 'compact', parts: ['projection'] };
  await assert.rejects(service.execute('read', { ...input, contextRef: undefined }), { code: 'CONTEXT_REQUIRED' });
  const read = await service.execute('read', input);
  assert.equal(read.coverage, undefined);
  assert.equal(read.warnings, undefined);
  assert.equal(read.coverageRef, first.contextRef);
  assert.match(read.items[0].evidenceRef, /^er2\./u);
  assert.match(read.items[0].parts[0].text, /NEEDLE   MATCH/u);
  const restarted = await createHistoryService(options);
  t.after(() => restarted.close());
  const status = await restarted.execute('status', { presentation: 'compact' });
  assert.ok(status.coverage);
  await assert.rejects(restarted.execute('read', { ...input, contextRef: status.contextRef }), { code: 'INVALID_REFERENCE' });
  await assert.rejects(restarted.execute('read', input), { code: 'CONTEXT_EXPIRED' });
  assert.ok((await restarted.execute('read', { refs: [read.items[0].evidenceRef], parts: ['projection'] })).items.length);
  const original = await fs.readFile(sourceFile, 'utf8');
  await fs.writeFile(sourceFile, original.replace('NEEDLE', 'BROKEN'));
  await assert.rejects(service.execute('read', input), { code: 'STALE_REFERENCE' });
});

test('compact batch context shares repeated events without erasing anchors or different excerpts', async (t) => {
  const { service } = await corpus(t);
  const search = await service.execute('search', { query: 'NEEDLE MATCH' });
  const refs = [search.items[0].ref, search.items[0].ref];
  const original = await service.execute('context', { refs });
  const compact = await service.execute('context', { refs, presentation: 'compact', contextRef: search.contextRef });
  assert.equal(compact.items.length, 2);
  assert.equal(compact.events.length, original.items[0].events.length);
  assert.deepEqual(compact.items[0].eventIndexes, compact.items[1].eventIndexes);
  assert.deepEqual(compact.items[0].anchorIndexes, compact.items[1].anchorIndexes);
  assert.equal(compact.items[0].events, undefined);
  for (const item of compact.items) {
    const evidence = item.eventIndexes.map((n) => compact.events[n]);
    assert.deepEqual(evidence.map((e) => e.eventId), original.items[0].events.map((e) => e.eventId));
    assert.equal(item.anchorIndexes.length, 1);
    const gaps = await service.execute('context', { refs: item.gaps.map((g) => g.ref), contextRef: search.contextRef, presentation: 'compact' });
    assert.ok(gaps.events.some((e) => e.excerpt.text.includes('INTERNAL_GAP_EVIDENCE')));
  }
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) < Buffer.byteLength(JSON.stringify(original)));
});

test('full context pages a session from its beginning and exposes projection continuation', async (t) => {
  const { service } = await corpus(t);
  const search = await service.execute('search', { query: 'NEEDLE MATCH' });
  let pending = search.items[0].ref;
  const ids = [];
  let pages = 0;
  do {
    const result = await service.execute('context', { refs: [pending], view: 'full', limit: 3, length: 30,
      presentation: 'compact', contextRef: search.contextRef });
    const window = result.items[0];
    const events = window.eventIndexes.map((n) => result.events[n]);
    if (!pages) {
      assert.equal(window.boundaries.mode, 'session_start');
      assert.equal(window.boundaries.anchor, 'outside_page');
      assert.match(events[0].excerpt.text, /Earlier independent topic/u);
    }
    for (const e of events) {
      ids.push(e.eventId);
      if (e.excerpt.nextOffset !== null) {
        const more = await service.execute('read', { refs: [e.ref], contextRef: search.contextRef, parts: ['projection'], offset: e.excerpt.nextOffset, length: 30 });
        assert.equal(more.items[0].parts[0].offset, 30);
      }
    }
    pending = window.next;
    assert.ok(++pages < 20);
  } while (pending);
  const all = await service.execute('search', { limit: 100, retrievalArtifacts: 'include' });
  assert.deepEqual(ids, all.items.map((item) => item.eventId));
  assert.equal(new Set(ids).size, ids.length);
  await assert.rejects(service.execute('context', { refs: [search.items[0].ref], length: 30 }), { code: 'INVALID_ARGUMENT' });
});

test('text reads remove duplicate detail renderings, preserve continuation and bind its cursor', async (t) => {
  const { service } = await corpus(t);
  const search = await service.execute('search', { query: 'node hidden-test.js' });
  const ref = search.items[0].ref;
  const structured = await service.execute('read', { refs: [ref], parts: ['result'] });
  const text = await service.execute('read', { refs: [ref], parts: ['result'], textFormat: 'text' });
  assert.equal(text.items[0].parts[0].representation, 'detail_text');
  assert.match(text.items[0].parts[0].text, /\[Output; stream=output\]\nINTERNAL_GAP_EVIDENCE: validation failed\./u);
  assert.equal(text.items[0].parts[0].text.match(/INTERNAL_GAP_EVIDENCE/gu).length, 1);
  assert.ok(text.items[0].parts[0].text.length < structured.items[0].parts[0].text.length);
  const paged = await service.execute('read', { refs: [ref, ref], parts: ['result'], textFormat: 'text', limit: 1, length: 5 });
  assert.ok(paged.nextCursor);
  await assert.rejects(service.execute('read', { refs: [ref, ref], parts: ['result'], limit: 1, length: 5, cursor: paged.nextCursor }), { code: 'INVALID_CURSOR' });
  const rest = await service.execute('read', { refs: [ref], parts: ['result'], textFormat: 'text', offset: 5 });
  assert.equal(paged.items[0].parts[0].text + rest.items[0].parts[0].text, text.items[0].parts[0].text);
});

test('compact budgets account for actual serialized projection and fail unsupported modes', async (t) => {
  const { service } = await corpus(t);
  const status = await service.execute('status');
  const result = await service.execute('search', { presentation: 'compact', contextRef: status.contextRef, limit: 100, maxBytes: 4096 });
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 4096);
  assert.ok(result.hasMore);
  const next = await service.execute('search', { presentation: 'compact', contextRef: status.contextRef, limit: 100, maxBytes: 4096, cursor: result.nextCursor });
  assert.notEqual(next.items[0].ref, result.items[0].ref);
  for (const presentation of ['unknown', null, {}]) await assert.rejects(service.execute('status', { presentation }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(service.execute('search', { textFormat: 'text' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(service.execute('read', { refs: [result.items[0].ref], contextRef: status.contextRef, textFormat: 'html' }), { code: 'INVALID_ARGUMENT' });
});

test('history search uses literal OR, exclusions, stable filters, complete coverage and query-bound cursors', async (t) => {
  const { service } = await corpus(t);
  const status = await service.execute('status');
  assert.equal(status.coverage.sessionCount, 1);
  assert.equal(status.coverage.source, 'codex');
  assert.equal(status.scan.complete, true);
  const found = await service.execute('search', { queries: ['needle match', 'queryNeedle'], retrievalArtifacts: 'include', limit: 1 });
  assert.ok(found.scan.matchedEvents >= 3);
  assert.equal(found.items.length, 1);
  assert.equal(found.hasMore, true);
  assert.ok(found.nextCursor);
  const next = await service.execute('search', { queries: ['needle match', 'queryNeedle'], retrievalArtifacts: 'include', limit: 1, cursor: found.nextCursor });
  assert.notEqual(next.items[0].ref, found.items[0].ref);
  await assert.rejects(service.execute('search', { queries: ['different'], retrievalArtifacts: 'include', cursor: found.nextCursor }), { code: 'INVALID_CURSOR' });
  const excluded = await service.execute('search', { queries: ['queryNeedle'], exclude: ['Preserve exact'], retrievalArtifacts: 'include' });
  assert.ok(excluded.items.length > 0);
  assert.ok(excluded.items.every((item) => item.kind !== 'user_message'));
  const user = await service.execute('search', { queries: ['queryNeedle'], kind: 'user_message' });
  assert.equal(user.items.length, 1);
  assert.equal((await service.execute('search', { queries: ['needle match'], status: 'does-not-exist' })).items.length, 0);
  assert.equal((await service.execute('search', { queries: ['needle match'], file: 'rollout-2026-09-01' })).items.length, 1);
  assert.equal((await service.execute('search', { queries: ['needle match'], file: 'unrelated-source' })).items.length, 0);
  assert.equal((await service.execute('search', { queries: ['status:failed'] })).items.length, 0);
  assert.equal((await service.execute('search', { queries: ['queryNeedle'], from: '2027-01-01' })).items.length, 0);
  const multiline = await service.execute('search', { queries: ['line two needle match'] });
  assert.equal(multiline.items.length, 1);
  assert.match(multiline.items[0].excerpt.text, /NEEDLE   MATCH/);
  assert.ok(multiline.items[0].excerpt.startLine > 1);
  const window = (await service.execute('context', { refs: [multiline.items[0].ref] })).items[0];
  assert.match(window.events.find((event) => event.anchor).excerpt.text, /NEEDLE   MATCH/);
  await assert.rejects(service.execute('search', { query: 'one', queries: ['two'] }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(service.execute('read', { refs: [user.items[0].ref], kind: 'user_message' }), { code: 'INVALID_ARGUMENT' });
  const invalidSignature = found.nextCursor.split('.').slice(0, 2).join('.') + '.' + '界'.repeat(43);
  await assert.rejects(service.execute('search', { cursor: invalidSignature }), { code: 'INVALID_CURSOR' });
});

test('Unicode-normalized hits preserve original projection offsets through context and read', async (t) => {
  const { options, sourceFile } = await corpus(t);
  const message = ' \t\n' + Array.from({ length: 12 }, (_, n) => `preface ${n}`).join('\n') + '\n😀 İSTANBUL\t\n  ΟΣ  ';
  await fs.appendFile(sourceFile, JSON.stringify({ timestamp: '2026-09-03T00:00:00Z', type: 'event_msg',
    payload: { type: 'user_message', message } }) + '\n');
  const service = await createHistoryService(options);
  t.after(() => service.close());
  for (const [query, expected] of [['i', 'İSTANBUL'], ['i\u0307stanbul', 'İSTANBUL'], ['i\u0307stanbul ος', 'İSTANBUL'], ['ος', 'ΟΣ']]) {
    const search = await service.execute('search', { queries: [query], kind: 'user_message' });
    const hit = search.items.find((item) => item.excerpt.text.includes(expected));
    assert.ok(hit, query);
    const full = (await service.execute('read', { refs: [hit.ref], parts: ['projection'], length: 10000 })).items[0].parts[0].text;
    assert.equal(hit.excerpt.hitOffset, full.indexOf(expected), query);
    const window = (await service.execute('context', { refs: [hit.ref] })).items[0];
    assert.equal(window.events.find((item) => item.anchor).excerpt.hitOffset, hit.excerpt.hitOffset);
    const focused = await service.execute('read', { refs: [hit.ref], parts: ['projection'], offset: hit.excerpt.hitOffset, length: expected.length });
    assert.equal(focused.items[0].parts[0].text, expected);
  }
});

test('unrelated stale source does not block matching evidence under any artifact policy', async (t) => {
  const { options, sourceFile, repo } = await corpus(t);
  const unrelated = path.join(path.dirname(sourceFile), 'rollout-2026-09-02T00-00-00-22222222-2222-4222-8222-222222222222.jsonl');
  await fs.writeFile(unrelated, [
    { timestamp: '2026-09-02T00:00:00Z', type: 'session_meta', payload: { id: '22222222-2222-4222-8222-222222222222', cwd: repo } },
    { timestamp: '2026-09-02T00:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: 'Unrelated session-analyzer documentation' } },
  ].map(JSON.stringify).join('\n') + '\n');
  const service = await createHistoryService(options);
  t.after(() => service.close());
  const before = await service.execute('search', { queries: ['queryNeedle'] });
  await fs.unlink(unrelated);
  for (const retrievalArtifacts of ['exclude', 'include', 'only']) {
    const after = await service.execute('search', { queries: ['queryNeedle'], retrievalArtifacts });
    assert.equal(after.scan.complete, true);
    assert.equal(after.scan.scannedEvents, before.scan.scannedEvents);
    assert.equal(after.scan.matchedEvents, retrievalArtifacts === 'only' ? 0 : before.scan.matchedEvents);
    assert.equal(after.scan.retrievalArtifacts.recognized, 0);
  }
});

test('batched pagination validates only requested items, leaving later refs for their own page', async (t) => {
  const { service } = await corpus(t);
  const found = await service.execute('search', { queries: ['Earlier independent'] });
  const refs = [found.items[0].ref, 'invalid-later-ref'];
  for (const operation of ['context', 'read']) {
    const first = await service.execute(operation, { refs, limit: 1 });
    assert.equal(first.items.length, 1);
    assert.equal(first.hasMore, true);
    await assert.rejects(service.execute(operation, { refs, limit: 1, cursor: first.nextCursor }), { code: 'INVALID_REFERENCE' });
  }
});

test('compact evidence remains durable and legacy evidence remains readable', async (t) => {
  const { service, options } = await corpus(t);
  const hit = (await service.execute('search', { queries: ['Earlier independent'] })).items[0];
  assert.ok(hit.ref.length < 130);
  const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('base64url');
  const index = await requireSourceAdapter('codex').buildIndex({ repoRoot: options.repo, sourceHome: options.codexHome });
  const session = index.sessionsById.get(hit.sessionId);
  const old = 'er1.' + Buffer.from(JSON.stringify({
    p: hash([index.repoRoot, 'codex', path.resolve(options.codexHome)]), s: session.id,
    v: hash([session.materializationDescriptor.sourceSnapshotId, session.queryProjectionDigest]), l: 'main', e: hit.eventId, h: hit.excerpt.hitOffset,
  })).toString('base64url');
  const read = await service.execute('read', { refs: [old], parts: ['message'] });
  assert.match(read.items[0].parts[0].text, /Earlier independent/);
  const aroundHit = { before: 2, after: 4 };
  assert.deepEqual(bodyParts((await service.execute('read', { refs: [old], aroundHit })).items[0].parts),
    bodyParts((await service.execute('read', { refs: [hit.ref], aroundHit })).items[0].parts));
  const restarted = await createHistoryService(options);
  t.after(() => restarted.close());
  assert.equal((await restarted.execute('read', { refs: [hit.ref] })).items[0].ref, hit.ref);
});

test('backward navigation with a smaller limit does not skip unread events', async (t) => {
  const { service } = await corpus(t);
  const all = (await service.execute('search', { layer: 'raw', limit: 100, maxBytes: 100000 })).items;
  const last = (await service.execute('context', { refs: [all.at(-1).ref], limit: 8 })).items[0];
  const firstVisible = all.findIndex((event) => event.eventId === last.events[0].eventId);
  const visited = [];
  let previous = last.previous;
  while (previous) {
    const page = (await service.execute('context', { refs: [previous], limit: 1 })).items[0];
    visited.push(page.events[0].eventId);
    previous = page.previous;
  }
  assert.deepEqual(visited, all.slice(0, firstVisible).reverse().map((event) => event.eventId));
});

test('consecutive message and layer-local boundaries are explicit and deduplicated', async (t) => {
  const { options, sourceFile } = await corpus(t);
  for (const message of ['boundaryAlpha', 'boundaryBeta']) {
    await fs.appendFile(sourceFile, JSON.stringify({ timestamp: '2026-09-02T00:00:00Z', type: 'event_msg', payload: { type: 'user_message', message } }) + '\n');
  }
  const service = await createHistoryService(options);
  t.after(() => service.close());
  const hit = (await service.execute('search', { queries: ['boundaryBeta'] })).items[0];
  const window = (await service.execute('context', { refs: [hit.ref] })).items[0];
  assert.equal(window.events.filter((event) => event.anchor).length, 1);
  assert.equal(window.events.length, 2);
  assert.equal(window.boundaries.previousAssistant, 'absent');
  assert.equal(window.boundaries.nextAssistant, 'absent');
  assert.equal(window.boundaries.nextUser, 'absent');
  const raw = (await service.execute('search', { queries: ['boundaryBeta'], layer: 'raw' })).items[0];
  const local = (await service.execute('context', { refs: [raw.ref] })).items[0];
  assert.equal(local.boundaries.mode, 'layer_local');
  assert.equal(local.boundaries.messageAnchors, 'not_available_on_this_layer');
});

test('artifact filtering happens before top K and preserves documentation and mixed commands', async (t) => {
  const { options, sourceFile } = await corpus(t);
  const rows = [];
  const add = (payload) => rows.push({ timestamp: '2026-09-02T00:00:00.000Z', type: 'response_item', payload });
  const command = (call_id, cmd) => {
    add({ type: 'function_call', name: 'exec_command', call_id, arguments: JSON.stringify({ cmd }) });
    add({ type: 'function_call_output', call_id, output: 'ECHO_TARGET in returned evidence.' });
  };
  command('retrieval-1', 'session-analyzer history search --query ECHO_TARGET');
  command('retrieval-2', 'npx --yes session-analyzer history read --ref fake');
  add({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Documentation ECHO_TARGET: session-analyzer history search --query ECHO_TARGET' }] });
  command('mixed-retrieval', 'session-analyzer history search --query ECHO_TARGET && node important-test.js');
  await fs.appendFile(sourceFile, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const service = await createHistoryService(options);
  t.after(() => service.close());
  const excluded = await service.execute('search', { queries: ['ECHO_TARGET'], limit: 1 });
  assert.equal(excluded.items.length, 1);
  assert.match(excluded.items[0].excerpt.text, /Documentation|important-test/);
  assert.equal(excluded.scan.retrievalArtifacts.excluded, 2);
  assert.equal(excluded.scan.matchedEvents, 2);
  const include = await service.execute('search', { queries: ['ECHO_TARGET'], retrievalArtifacts: 'include' });
  assert.equal(include.items.length, 4);
  const only = await service.execute('search', { queries: ['ECHO_TARGET'], retrievalArtifacts: 'only' });
  assert.equal(only.items.length, 2);
  assert.ok(only.items.every((item) => item.retrievalArtifact));
  const raw = await service.execute('search', { queries: ['ECHO_TARGET'], layer: 'raw', retrievalArtifacts: 'only' });
  assert.ok(raw.items.length >= 2);
});

test('context expands unfiltered message boundaries, exposes internal gaps and supports monotone range navigation', async (t) => {
  const { service } = await corpus(t);
  const found = await service.execute('search', { queries: ['needle match'], tool: 'exec_command' });
  assert.equal(found.items.length, 1);
  const result = await service.execute('context', { refs: [found.items[0].ref], maxBytes: 20000 });
  const window = result.items[0];
  assert.deepEqual(window.events.map((event) => event.kind), ['user_message', 'assistant_message', 'command', 'assistant_message', 'user_message']);
  assert.match(window.events[0].excerpt.text, /Preserve exact/);
  assert.match(window.events.at(-1).excerpt.text, /Reject that optimization/);
  assert.equal(window.relation, 'adjacent_in_session');
  assert.equal(window.gaps.length, 2);
  const gapItems = [];
  for (const gap of window.gaps) {
    let ref = gap.ref;
    let remaining = gap.count;
    while (remaining > 0) {
      const page = (await service.execute('context', { refs: [ref], limit: 1 })).items[0];
      assert.equal(page.events.length, 1);
      gapItems.push(page.events[0]);
      remaining -= 1;
      if (remaining) { assert.ok(page.next); assert.notEqual(page.next, ref); ref = page.next; }
    }
  }
  assert.ok(gapItems.some((event) => event.excerpt.text.includes('INTERNAL_GAP_EVIDENCE')));
  assert.equal(new Set(gapItems.map((event) => event.ref)).size, gapItems.length);
  for (const navigation of ['previous', 'next']) {
    assert.ok(window[navigation]);
    const page = await service.execute('context', { refs: [window[navigation]] });
    assert.ok(page.items[0].events.length);
  }
  const user = await service.execute('search', { queries: ['Earlier independent topic'], kind: 'user_message' });
  const first = (await service.execute('context', { refs: [user.items[0].ref] })).items[0];
  assert.equal(first.boundaries.previousUser, 'absent');
  assert.equal(new Set(first.events.map((event) => event.ref)).size, first.events.length);
});

test('context exposes canonical layer positions and exact returned-event gap endpoints in full and compact output', async (t) => {
  const { service } = await corpus(t);
  const hit = (await service.execute('search', { queries: ['needle match'], tool: 'exec_command' })).items[0];
  const window = (await service.execute('context', { refs: [hit.ref] })).items[0];
  assert.deepEqual(window.events.map((event) => event.timelineIndex), [2, 3, 6, 9, 10]);
  assert.deepEqual(window.gaps.map(({ beforeEventId, afterEventId, count }) => ({ beforeEventId, afterEventId, count })), [
    { beforeEventId: window.events[1].eventId, afterEventId: window.events[2].eventId, count: 2 },
    { beforeEventId: window.events[2].eventId, afterEventId: window.events[3].eventId, count: 2 },
  ]);
  for (const gap of window.gaps) {
    const before = window.events.find((event) => event.eventId === gap.beforeEventId);
    const after = window.events.find((event) => event.eventId === gap.afterEventId);
    const expanded = (await service.execute('context', { refs: [gap.ref] })).items[0];
    assert.deepEqual(expanded.events.map((event) => event.timelineIndex),
      Array.from({ length: gap.count }, (_, n) => before.timelineIndex + n + 1));
    assert.equal(after.timelineIndex - before.timelineIndex - 1, gap.count);
    assert.deepEqual(expanded.gaps, []);
  }
  const compact = await service.execute('context', { refs: [hit.ref], presentation: 'compact' });
  const compactWindow = compact.items[0];
  const compactEvents = compactWindow.eventIndexes.map((index) => compact.events[index]);
  assert.deepEqual(compactEvents.map(({ eventId, timelineIndex }) => ({ eventId, timelineIndex })),
    window.events.map(({ eventId, timelineIndex }) => ({ eventId, timelineIndex })));
  assert.deepEqual(compactWindow.gaps.map(({ beforeEventId, afterEventId, count }) => ({ beforeEventId, afterEventId, count })),
    window.gaps.map(({ beforeEventId, afterEventId, count }) => ({ beforeEventId, afterEventId, count })));
  // Compact response-local eventIndexes are distinct from canonical timelineIndex;
  // their gap handles still expand to the same admitted records.
  assert.equal(compactEvents[0].timelineIndex, 2);
  assert.equal(compactWindow.eventIndexes[0], 0);
  const compactGap = (await service.execute('context', {
    refs: [compactWindow.gaps[0].ref], contextRef: compact.contextRef,
  })).items[0];
  assert.deepEqual(compactGap.events.map((event) => event.timelineIndex), [4, 5]);
  const adjacent = (await service.execute('context', { refs: [window.events[0].ref], view: 'full', limit: 4, length: 50 })).items[0];
  assert.deepEqual(adjacent.events.map((event) => event.timelineIndex), [0, 1, 2, 3]);
  assert.deepEqual(adjacent.gaps, []);
  assert.deepEqual((await service.execute('open', { refs: [hit.ref] })).context, window);
  assert.deepEqual((await service.resolveEvidence({ refs: [hit.ref] })).context, window);
});

test('Protocol and Raw context positions are zero-based within their own unfiltered layer', async (t) => {
  const { service } = await corpus(t);
  for (const layer of ['protocol', 'raw']) {
    const all = (await service.execute('search', { layer, retrievalArtifacts: 'include', limit: 100, maxBytes: 100000 })).items;
    assert.ok(all.length > 0, layer);
    const anchorIndex = Math.floor(all.length / 2);
    const window = (await service.execute('context', { refs: [all[anchorIndex].ref] })).items[0];
    const start = Math.max(0, anchorIndex - 2);
    const expected = all.slice(start, anchorIndex + 3);
    assert.deepEqual(window.events.map((event) => event.eventId), expected.map((event) => event.eventId));
    assert.deepEqual(window.events.map((event) => event.timelineIndex), expected.map((event, n) => start + n));
    assert.equal(window.events.find((event) => event.anchor).timelineIndex, anchorIndex);
    assert.ok(window.events.every((event) => event.layer === layer));
    assert.deepEqual(window.gaps, []);
    const full = (await service.execute('context', { refs: [all[0].ref], view: 'full', limit: 2, length: 50 })).items[0];
    assert.equal(full.events[0].timelineIndex, 0);
  }
});

test('batch precise read, raw evidence and content continuation retain verifiable content', async (t) => {
  const { service } = await corpus(t);
  const messages = await service.execute('search', { queries: ['queryNeedle', 'needle match'], limit: 8 });
  const refs = messages.items.map((item) => item.ref);
  const read = await service.execute('read', { refs, parts: ['message', 'request', 'result', 'raw'], length: 1000 });
  assert.equal(read.items.length, refs.length);
  assert.ok(read.items.every((item) => item.rawRefs.length));
  const tool = read.items.find((item) => item.parts.some((part) => part.part === 'request' && part.available));
  assert.ok(tool);
  assert.ok(tool.parts.some((part) => part.part === 'result' && part.available));
  const raw = await service.execute('read', { refs: [tool.rawRefs[0]], parts: ['raw'], length: 10000 });
  assert.ok(JSON.parse(raw.items[0].parts[0].text).rawId);
  const long = (await service.execute('search', { queries: ['LONG_UNICODE'] })).items[0];
  let offset = 0;
  let combined = '';
  do {
    const page = await service.execute('read', { refs: [long.ref], parts: ['projection'], offset, length: 101 });
    const part = page.items[0].parts[0];
    combined += part.text;
    offset = part.nextOffset;
  } while (offset !== null);
  const complete = await service.execute('read', { refs: [long.ref], parts: ['projection'], length: 20000, maxBytes: 100000 });
  assert.equal(combined, complete.items[0].parts[0].text);
  assert.match(combined, /验证😀/);
  const paged = await service.execute('read', { refs, parts: ['projection'], limit: 1 });
  assert.equal(paged.hasMore, true);
  const nextPage = await service.execute('read', { refs, parts: ['projection'], limit: 1, cursor: paged.nextCursor });
  assert.equal(nextPage.items[0].ref, refs[1]);
  await assert.rejects(service.execute('read', { refs, parts: ['raw'], cursor: paged.nextCursor }), { code: 'INVALID_CURSOR' });
});

test('duplicate part selectors preserve raw-link continuation and equivalent batch cursors', async (t) => {
  const { service } = await corpus(t);
  const hits = await service.execute('search', { queries: ['node hidden-test.js', 'node retry.js'] });
  const refs = hits.items.map((item) => item.ref);
  assert.equal(refs.length, 2);
  const first = await service.execute('read', { refs: [refs[0]], parts: ['raw', 'raw'], limit: 1 });
  assert.equal(first.items[0].parts.length, 1);
  assert.equal(first.items[0].rawRefsNextOffset, 1);
  const next = await service.execute('read', { refs: [refs[0]], parts: ['raw', 'raw'], limit: 1,
    rawOffset: first.items[0].rawRefsNextOffset });
  assert.equal(next.items[0].rawRefsOffset, 1);
  assert.notEqual(next.items[0].rawRefs[0], first.items[0].rawRefs[0]);
  assert.equal(next.items[0].rawRefsNextOffset, null);
  const batch = await service.execute('read', { refs, parts: ['projection', 'projection'], limit: 1 });
  assert.equal(batch.items[0].parts.length, 1);
  const remainder = await service.execute('read', { refs, parts: ['projection'], limit: 1, cursor: batch.nextCursor });
  assert.equal(remainder.items[0].ref, refs[1]);
  assert.equal(remainder.hasMore, false);
});

test('persistent refs survive restart while contexts and cursors expire; source/scope changes reject', async (t) => {
  const { service, options, sourceFile, home } = await corpus(t);
  const found = await service.execute('search', { queries: ['queryNeedle'], limit: 1 });
  const ref = found.items[0].ref;
  const restarted = await createHistoryService(options);
  t.after(() => restarted.close());
  assert.equal((await restarted.execute('read', { refs: [ref] })).items[0].ref, ref);
  const focusedInput = { refs: [ref], aroundHit: { before: 20, after: 40 } };
  const focused = await service.execute('read', focusedInput);
  assert.deepEqual(bodyParts((await restarted.execute('read', focusedInput)).items[0].parts), bodyParts(focused.items[0].parts));
  await assert.rejects(restarted.execute('read', { refs: [ref], contextRef: found.contextRef }), { code: 'CONTEXT_EXPIRED' });
  await assert.rejects(restarted.execute('search', { queries: ['queryNeedle'], cursor: found.nextCursor }), { code: 'INVALID_CURSOR' });
  const otherRepo = path.join(home, 'other-repo');
  await fs.mkdir(otherRepo);
  const other = await createHistoryService({ ...options, repo: otherRepo });
  t.after(() => other.close());
  await assert.rejects(other.execute('read', { refs: [ref] }), { code: 'REFERENCE_SCOPE_MISMATCH' });
  await fs.appendFile(sourceFile, JSON.stringify({ timestamp: '2026-09-02T00:00:00.000Z', type: 'event_msg', payload: { type: 'agent_message', message: 'New source content.' } }) + '\n');
  const preserved = await service.execute('read', { refs: [ref], parts: ['message'] });
  assert.match(preserved.items[0].parts[0].text, /Preserve exact counts/);
  assert.deepEqual((await service.execute('read', focusedInput)).items[0].parts, focused.items[0].parts);
  const changed = await createHistoryService(options);
  t.after(() => changed.close());
  await assert.rejects(changed.execute('read', { refs: [ref] }), { code: 'STALE_REFERENCE' });
  await assert.rejects(changed.execute('read', focusedInput), { code: 'STALE_REFERENCE' });
  const source = await fs.readFile(sourceFile, 'utf8');
  await fs.writeFile(sourceFile, source.replace('Preserve exact counts', 'Preserve wrong counts'));
  await assert.rejects(service.execute('read', { refs: [ref] }), { code: 'STALE_REFERENCE' });
  await assert.rejects(service.execute('read', focusedInput), { code: 'STALE_REFERENCE' });
  await fs.unlink(sourceFile);
  await assert.rejects(restarted.execute('read', { refs: [ref] }), { code: 'STALE_REFERENCE' });
  await assert.rejects(restarted.execute('read', focusedInput), { code: 'STALE_REFERENCE' });
});

test('UTF-8 output budgets are enforced for multibyte text and resume without losing candidates', async (t) => {
  const { service } = await corpus(t);
  const search = await service.execute('search', { maxBytes: 6000, limit: 100 });
  assert.ok(Buffer.byteLength(JSON.stringify(search)) <= 6000);
  assert.equal(search.truncated, true);
  const allRefs = [...search.items.map((item) => item.ref)];
  let cursor = search.nextCursor;
  while (cursor) {
    const page = await service.execute('search', { maxBytes: 6000, limit: 100, cursor });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 6000);
    allRefs.push(...page.items.map((item) => item.ref));
    cursor = page.nextCursor;
  }
  assert.equal(new Set(allRefs).size, allRefs.length);
  assert.equal(allRefs.length, search.scan.matchedEvents);
  const long = (await service.execute('search', { queries: ['LONG_UNICODE'] })).items[0];
  const fitted = await service.execute('read', { refs: [long.ref], parts: ['projection'], length: 20000, maxBytes: 4096 });
  assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= 4096);
  assert.equal(fitted.contentTruncated, true);
  assert.ok(fitted.items[0].parts[0].next);
});

test('context length rejection explains nearby versus session-start recovery in either presentation', async (t) => {
  const { service } = await corpus(t);
  const hit = (await service.execute('search', { query: 'NEEDLE MATCH' })).items[0];
  for (const presentation of ['full', 'compact']) {
    await assert.rejects(service.execute('context', { refs: [hit.ref], length: 30, presentation }), (error) => {
      assert.equal(error.code, 'INVALID_ARGUMENT');
      assert.match(error.message, /Remove length.*nearby outline/u);
      assert.match(error.message, /view=full.*session beginning/u);
      assert.match(error.message, /presentation=full.*response shape/u);
      return true;
    });
    const nearby = await service.execute('context', { refs: [hit.ref], presentation });
    assert.notEqual(nearby.items[0].boundaries.mode, 'session_start');
    const full = await service.execute('context', { refs: [hit.ref], view: 'full', length: 30, limit: 2, presentation });
    assert.equal(full.items[0].boundaries.mode, 'session_start');
    assert.equal(full.items[0].boundaries.anchor, 'outside_page');
    const first = (full.events || full.items[0].events)[0];
    assert.equal(first.timelineIndex, 0);
    assert.ok(first.excerpt.text.length <= 30);
  }
});

test('read budgets fit ordinary text, aroundHit, Raw text and source locators', async (t) => {
  const { service, sourceFile } = await corpus(t);
  const hit = (await service.execute('search', { query: 'LONG_UNICODE' })).items[0];
  const cases = [
    [{ refs: [hit.ref], parts: ['projection'], length: 20000 },
      { refs: [hit.ref], parts: ['projection'], length: 80 }, /reduce length/u],
    [{ refs: [hit.ref], aroundHit: { before: 1000, after: 15000 } },
      { refs: [hit.ref], aroundHit: { before: 0, after: 79 } }, /reduce aroundHit.before\/after/u],
  ];
  const rawRef = (await service.execute('read', { refs: [hit.ref], parts: ['raw'] })).items[0].rawRefs[0];
  cases.push([{ refs: [rawRef], parts: ['raw'], length: 20000 },
    { refs: [rawRef], parts: ['raw'], length: 80 }, /length when reading Raw-record text/u]);
  const rows = (await fs.readFile(sourceFile, 'utf8')).trim().split('\n');
  const source = { sourcePath: sourceFile, locator: { type: 'jsonl-line', line: rows.length } };
  cases.push([{ source, length: 20000 }, { source, length: 80 }, /length for selected text.*limit.*logicalRefs/u]);
  for (const [input, repair] of cases) {
    const fitted = await service.execute('read', { ...input, maxBytes: 4096 });
    assert.equal(fitted.items.length, 1);
    assert.equal(fitted.contentTruncated, true);
    assert.ok(fitted.items[0].parts[0].text.length > 0);
    assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= 4096);
    const result = await service.execute('read', { ...repair, maxBytes: 4096 });
    assert.equal(result.items.length, 1);
    assert.ok(result.items[0].parts[0].text.length <= 80);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 4096);
  }
});

test('context budget repairs respect the event-neighborhood and full-view limits', async (t) => {
  const { service } = await multilineBudgetCorpus(t);
  const hit = (await service.execute('search', { query: 'BUDGET_MIDDLE' })).items[0];
  await assert.rejects(service.execute('context', { refs: [hit.ref], maxBytes: 4096 }), (error) => {
    assert.equal(error.code, 'OUTPUT_BUDGET_TOO_SMALL');
    assert.match(error.message, /for a range ref reduce limit; for an event ref use read/u);
    assert.doesNotMatch(error.message, /reduce length/u);
    return true;
  });
  assert.equal((await service.execute('read', { refs: [hit.ref], length: 80, maxBytes: 4096 })).items.length, 1);
  const overview = await service.execute('context', { refs: [hit.ref], view: 'full', length: 1, limit: 100, maxBytes: 100000 });
  const range = hit.ref.split('.').slice(0, 5).concat(['f', '0', String(overview.items[0].events.at(-1).timelineIndex)]).join('.');
  await assert.rejects(service.execute('context', { refs: [range], view: 'full', length: 20000, limit: 100, maxBytes: 4096 }), (error) => {
    assert.equal(error.code, 'OUTPUT_BUDGET_TOO_SMALL');
    assert.match(error.message, /reduce length for event text and limit for events per window/u);
    return true;
  });
  const retry = await service.execute('context', { refs: [range], view: 'full', length: 30, limit: 1, maxBytes: 4096 });
  assert.equal(retry.items[0].events.length, 1);
  assert.ok(retry.items[0].next);
});

test('duplicate Raw selectors recover a large linked-record item by reducing limit', async (t) => {
  const { options, sourceFile } = await corpus(t);
  const rows = [
    { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'many-raw',
      arguments: JSON.stringify({ cmd: 'RAW_LINK_BUDGET' }) } },
    ...Array.from({ length: 60 }, (_, n) => ({ type: 'response_item',
      payload: { type: 'function_call_output', call_id: 'many-raw', output: `Synthetic fragment ${n}` } })),
  ];
  await fs.appendFile(sourceFile, rows.map((row) => JSON.stringify({ timestamp: '2026-09-03T00:00:00Z', ...row })).join('\n') + '\n');
  const service = await createHistoryService(options);
  t.after(() => service.close());
  const ref = (await service.execute('search', { query: 'RAW_LINK_BUDGET' })).items[0].ref;
  const input = { refs: [ref], parts: ['raw', 'raw'], maxBytes: 4096 };
  await assert.rejects(service.execute('read', { ...input, limit: 100 }), (error) => {
    assert.equal(error.code, 'OUTPUT_BUDGET_TOO_SMALL');
    assert.match(error.message, /reduce limit for Raw-reference links/u);
    assert.doesNotMatch(error.message, /select fewer parts|reduce length/u);
    return true;
  });
  const first = await service.execute('read', { ...input, limit: 1 });
  assert.equal(first.items[0].parts.length, 1);
  assert.equal(first.items[0].rawRefsNextOffset, 1);
  const next = await service.execute('read', { ...input, limit: 1, rawOffset: first.items[0].rawRefsNextOffset });
  assert.notEqual(next.items[0].rawRefs[0], first.items[0].rawRefs[0]);
  assert.equal(next.items[0].rawRefsNextOffset, 2);
});

test('search budget repairs name flat versus grouped budgets without unsupported length', async (t) => {
  const { service } = await multilineBudgetCorpus(t);
  for (const grouped of [false, true]) {
    const query = { query: 'BUDGET_MIDDLE', maxBytes: 4096 };
    const input = grouped ? { groups: [{ id: 'long', ...query }] } : query;
    await assert.rejects(service.execute('search', input), (error) => {
      assert.equal(error.code, 'OUTPUT_BUDGET_TOO_SMALL');
      assert.match(error.message, grouped ? /Increase this group's maxBytes \(group long\)/u : /Increase maxBytes/u);
      assert.doesNotMatch(error.message, /reduce length/u);
      return true;
    });
    const repaired = grouped ? { groups: [{ id: 'long', ...query, maxBytes: 12000 }] } : { ...query, maxBytes: 12000 };
    const result = await service.execute('search', repaired);
    assert.equal((grouped ? result.groups[0] : result).items.length, 1);
  }
});

test('metadata-only budget errors do not suggest reducing text and compact reuse repairs them', async (t) => {
  const { options, sourceFile, home } = await corpus(t);
  // Project identity is metadata; the repository path need not exist for history retrieval.
  const repo = path.join(home, ...Array(600).fill('virtual'));
  const rows = (await fs.readFile(sourceFile, 'utf8')).trim().split('\n').map(JSON.parse);
  rows[0].payload.cwd = repo;
  await fs.writeFile(sourceFile, rows.map(JSON.stringify).join('\n\n') + '\n');
  const service = await createHistoryService({ ...options, repo });
  t.after(() => service.close());
  const status = await service.execute('status');
  const hit = (await service.execute('search', { query: 'Earlier independent' })).items[0];
  for (const [operation, input] of [['status', {}], ['search', { query: 'absent' }],
    ['search', { query: 'Earlier independent' }], ['read', { refs: [hit.ref], length: 1 }],
    ['read', { source: { sourcePath: sourceFile, locator: { type: 'jsonl-line', line: 2 } }, length: 1 }]]) {
    await assert.rejects(service.execute(operation, { ...input, maxBytes: 4096 }), (error) => {
      assert.equal(error.code, 'OUTPUT_BUDGET_TOO_SMALL');
      assert.match(error.message, /metadata alone exceeds maxBytes/u);
      assert.doesNotMatch(error.message, /reduce length|aroundHit|reduce limit/u);
      return true;
    });
    const retry = await service.execute(operation, { ...input, maxBytes: 12000 });
    assert.ok(retry.coverage);
    if (operation !== 'status') {
      const compact = await service.execute(operation, { ...input, maxBytes: 4096, presentation: 'compact', contextRef: status.contextRef });
      assert.equal(compact.coverageRef, status.contextRef);
      assert.ok(Buffer.byteLength(JSON.stringify(compact)) <= 4096);
    }
  }
  const groups = Array.from({ length: 8 }, (_, n) => ({ id: 'g'.repeat(60) + n, query: 'absent' }));
  await assert.rejects(service.execute('search', { groups, maxBytes: 4096 }), (error) => {
    assert.equal(error.code, 'OUTPUT_BUDGET_TOO_SMALL');
    assert.match(error.message, /Group metadata exceeds top-level maxBytes/u);
    assert.doesNotMatch(error.message, /length/u);
    return true;
  });
  const groupedRetry = await service.execute('search', { groups: [groups[0]], maxBytes: 4096, presentation: 'compact', contextRef: status.contextRef });
  assert.equal(groupedRetry.groups[0].state, 'complete');
  assert.equal(groupedRetry.groups[0].scan.matchedEvents, 0);
});

test('around-hit reads preserve middle/tail UTF-16 positions and exact adjacent ranges', async (t) => {
  const { options, sourceFile } = await corpus(t);
  const texts = [
    'prefix 验证😀 '.repeat(900) + 'İSTANBUL_MIDDLE' + ' suffix😀'.repeat(700),
    'tail prefix😀'.repeat(900) + 'TAIL_TARGET',
  ];
  await fs.appendFile(sourceFile, texts.map((text) => JSON.stringify({ timestamp: '2026-09-03T00:00:00Z',
    type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } })).join('\n') + '\n');
  const service = await createHistoryService(options);
  t.after(() => service.close());
  const hits = (await service.execute('search', { queries: ['i\u0307stanbul_middle', 'TAIL_TARGET'] })).items;
  assert.equal(hits.length, 2);
  const aroundHit = { before: 50, after: 60 };
  const batch = await service.execute('read', { refs: hits.map((hit) => hit.ref), aroundHit });
  assert.notEqual(batch.items[0].parts[0].offset, batch.items[1].parts[0].offset);
  for (let i = 0; i < hits.length; i += 1) {
    const hit = hits[i];
    const full = (await service.execute('read', { refs: [hit.ref], parts: ['projection'], length: 100000, maxBytes: 100000 })).items[0].parts[0].text;
    const part = batch.items[i].parts[0];
    assert.equal(part.representation, 'search_projection');
    assert.equal(part.hitOffset, hit.excerpt.hitOffset);
    assert.ok(part.hitOffset > 10000);
    assert.equal(part.offset, part.hitOffset - 50);
    assert.equal(part.endOffset, Math.min(full.length, part.hitOffset + 61));
    assert.equal(part.text, full.slice(part.offset, part.endOffset));
    assert.equal(part.totalLength, full.length);
    assert.equal(part.nextOffset, part.endOffset < full.length ? part.endOffset : null);
    for (const [direction, range] of [['previous', part.previous], ['next', part.next]]) {
      if (!range) { assert.equal(direction, 'next'); assert.equal(part.endOffset, full.length); continue; }
      const continuation = (await service.execute('read', range)).items[0].parts[0];
      assert.equal(continuation.text, full.slice(continuation.offset, continuation.endOffset));
      if (direction === 'previous') assert.equal(continuation.endOffset, part.offset);
      else assert.equal(range.offset, part.endOffset);
    }
    const compact = await service.execute('read', { refs: [hit.ref], aroundHit, presentation: 'compact', contextRef: batch.contextRef });
    assert.equal(compact.items[0].evidenceRef, hit.ref);
    assert.deepEqual(bodyParts(compact.items[0].parts), bodyParts([part]));
    const fromHandle = await service.execute('read', { refs: [compact.items[0].ref], contextRef: compact.contextRef, aroundHit });
    assert.deepEqual(bodyParts(fromHandle.items[0].parts), bodyParts([part]));
  }
  const zero = (await service.execute('search', { query: 'LONG_UNICODE' })).items[0];
  const part = (await service.execute('read', { refs: [zero.ref], aroundHit: { before: 50, after: 0 } })).items[0].parts[0];
  assert.equal(part.hitOffset, 0);
  assert.equal(part.offset, 0);
  assert.equal(part.endOffset, 1);
  assert.equal(part.text, 'L');
  assert.equal(part.previous, null);
  assert.equal(part.next.offset, 1);
  assert.equal(part.next.length, 51);
  assert.equal((await service.execute('read', part.next)).items[0].parts[0].offset, 1);
});

test('around-hit options never infer offsets or cross representation coordinates', async (t) => {
  const { service } = await corpus(t);
  const hit = (await service.execute('search', { query: 'NEEDLE MATCH' })).items[0];
  const aroundHit = { before: 3, after: 20 };
  for (const invalid of [null, false, [], {}, { before: 1 }, { before: 0, after: -1 },
    { before: 0.5, after: 0 }, { before: 0, after: Number.MAX_SAFE_INTEGER },
    { before: 50000, after: 50000 }, { before: 0, after: 0, offset: 0 }]) {
    await assert.rejects(service.execute('read', { refs: [hit.ref], aroundHit: invalid }), { code: 'INVALID_ARGUMENT' });
  }
  for (const extra of [{ offset: 0 }, { length: 10 }, { textFormat: 'text' },
    { parts: ['message'] }, { parts: ['raw'] }, { parts: ['projection', 'result'] }, { parts: [] },
    { source: { sourcePath: 'unused', locator: { type: 'jsonl-line', line: 1 } } }]) {
    await assert.rejects(service.execute('read', { refs: [hit.ref], aroundHit, ...extra }), { code: 'INVALID_ARGUMENT' });
  }
  await assert.rejects(service.execute('context', { refs: [hit.ref], aroundHit }), { code: 'INVALID_ARGUMENT' });
  const noHit = hit.ref.split('.').slice(0, 7).join('.');
  await assert.rejects(service.execute('read', { refs: [noHit], aroundHit }), { code: 'HIT_OFFSET_UNAVAILABLE' });
  assert.ok((await service.execute('read', { refs: [noHit] })).items.length);
  const outside = noHit + '.99999999';
  await assert.rejects(service.execute('read', { refs: [outside], aroundHit }), { code: 'INVALID_REFERENCE' });
  const range = (await service.execute('context', { refs: [hit.ref] })).items[0].previous;
  assert.ok(range);
  await assert.rejects(service.execute('read', { refs: [range], aroundHit }), { code: 'INVALID_REFERENCE' });
});

test('around-hit item cursors bind windows and preserve selected-page and byte-budget behavior', async (t) => {
  const { service } = await corpus(t);
  const hit = (await service.execute('search', { query: 'LONG_UNICODE' })).items[0];
  const aroundHit = { before: 100, after: 200 };
  const refs = [hit.ref, hit.ref];
  const first = await service.execute('read', { refs, aroundHit, limit: 1, parts: ['projection', 'projection'] });
  assert.equal(first.hasMore, true);
  const next = await service.execute('read', { refs, aroundHit, limit: 2, maxBytes: 10000, cursor: first.nextCursor });
  assert.deepEqual(bodyParts(next.items[0].parts), bodyParts(first.items[0].parts));
  assert.equal(next.hasMore, false);
  for (const input of [{ parts: ['projection'] }, { aroundHit: { before: 99, after: 200 } }]) {
    await assert.rejects(service.execute('read', { refs, ...input, cursor: first.nextCursor }), { code: 'INVALID_CURSOR' });
  }
  const selectedRefs = [hit.ref, hit.ref.split('.').slice(0, 7).join('.')];
  const selected = await service.execute('read', { refs: selectedRefs, aroundHit, limit: 1 });
  assert.equal(selected.items.length, 1);
  await assert.rejects(service.execute('read', { refs: selectedRefs, aroundHit, limit: 1, cursor: selected.nextCursor }), { code: 'HIT_OFFSET_UNAVAILABLE' });
  const manyRefs = Array(20).fill(hit.ref);
  let cursor;
  let count = 0;
  do {
    // The submit-ready batch continuation repeats all input refs. Its metadata
    // also belongs to the budget; leave space for that twenty-reference request.
    const page = await service.execute('read', { refs: manyRefs, aroundHit, limit: 20, maxBytes: 8192, cursor });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 8192);
    count += page.items.length;
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(count, manyRefs.length);
  const fitted = await service.execute('read', { refs: [hit.ref], aroundHit: { before: 0, after: 20000 }, maxBytes: 4096 });
  assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= 4096);
  assert.equal(fitted.items[0].parts[0].hitOffset, 0);
  assert.ok(fitted.items[0].parts[0].next);
});

test('existing Codex, Claude Code and DeepSeek sources support history search/context/read', async (t) => {
  const { home, repo } = await corpus(t);
  const claudeHome = path.join(home, 'claude');
  const project = path.join(claudeHome, 'projects', '-history-test');
  await fs.mkdir(project, { recursive: true });
  const content = await fs.readFile(path.join(__dirname, 'fixtures', 'claude', 'semantic-lifecycle.jsonl'), 'utf8');
  await fs.writeFile(path.join(project, 'semantic-lifecycle.jsonl'), content.replaceAll('__REPO_ROOT__', repo.replaceAll('\\', '\\\\')));
  for (const options of [
    { source: 'codex', repo: 'G:\\vibe\\term-agent', codexHome: path.join(__dirname, 'fixtures', 'codex-home') },
    { source: 'claude-code', repo, claudeHome },
    { source: 'deepseek-harness', repo: '/home/joejack/dsh_playground/spike/ws/normal', dshHome: path.join(__dirname, 'fixtures', 'deepseek-harness-uncompressed', 'sessions') },
  ]) {
    const service = await createHistoryService(options);
    t.after(() => service.close());
    const found = await service.execute('search', { limit: 1, retrievalArtifacts: 'include' });
    assert.ok(found.coverage.sessionCount > 0, options.source);
    assert.equal(found.items.length, 1, options.source);
    assert.equal((await service.execute('context', { refs: [found.items[0].ref], maxBytes: 100000 })).items.length, 1);
    const read = await service.execute('read', { refs: [found.items[0].ref], parts: ['projection', 'raw'] });
    assert.equal(read.items[0].parts[0].available, true);
    assert.ok(read.items[0].rawRefs.length);
    for (const layer of ['main', 'protocol', 'raw']) {
      const candidates = await service.execute('search', { layer, limit: 1, retrievalArtifacts: 'include' });
      // Some sources have no Protocol events; require their admitted layer's
      // query projection rather than inventing an event or a hit position.
      if (!candidates.items.length) { assert.equal(layer, 'protocol', options.source); continue; }
      const text = (await service.execute('read', { refs: [candidates.items[0].ref], parts: ['projection'], length: 100000, maxBytes: 1048576 })).items[0].parts[0].text;
      const queryStart = Math.min(8, text.trim().length - 1);
      const query = text.trim().slice(queryStart, queryStart + 32);
      assert.ok(query, `${options.source}/${layer}`);
      const queried = await service.execute('search', { query, layer, limit: 1, retrievalArtifacts: 'include' });
      assert.equal(queried.items.length, 1, `${options.source}/${layer}`);
      const hit = queried.items[0];
      const aroundHit = { before: 5, after: 40 };
      const focused = (await service.execute('read', { refs: [hit.ref], aroundHit })).items[0].parts[0];
      const absolute = (await service.execute('read', { refs: [hit.ref], parts: ['projection'],
        offset: focused.offset, length: focused.endOffset - focused.offset })).items[0].parts[0];
      assert.equal(focused.hitOffset, hit.excerpt.hitOffset, `${options.source}/${layer}`);
      assert.equal(focused.text, absolute.text, `${options.source}/${layer}`);
      assert.ok(focused.hitOffset >= focused.offset && focused.hitOffset < focused.endOffset);
    }
  }
});

test('Claude Code empty thinking blocks never leak sibling answers or attributionSkill into history read', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'history-claude-empty-thinking-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  const claudeHome = path.join(home, 'claude');
  const project = path.join(claudeHome, 'projects', '-empty-thinking');
  await fs.mkdir(repo, { recursive: true });
  await fs.mkdir(project, { recursive: true });
  const sessionId = '91919191-9191-4191-8191-919191919191';
  const rows = [
    { type: 'user', sessionId, cwd: repo, uuid: 'u-1', timestamp: '2026-08-11T10:00:00.000Z',
      message: { role: 'user', content: 'Exercise Claude empty thinking cases.' } },
    { type: 'assistant', sessionId, cwd: repo, uuid: 'a-normal', parentUuid: 'u-1', timestamp: '2026-08-11T10:00:01.000Z',
      message: { id: 'm-normal', role: 'assistant', content: [
        { type: 'thinking', thinking: 'Readable thinking body.', signature: 'sig-normal' },
        { type: 'text', text: 'Visible answer after normal thinking.' },
      ] } },
    { type: 'assistant', sessionId, cwd: repo, uuid: 'a-empty-answer', parentUuid: 'a-normal', timestamp: '2026-08-11T10:00:02.000Z',
      message: { id: 'm-empty-answer', role: 'assistant', content: [
        { type: 'thinking', thinking: '', signature: 'synthetic-signature' },
        { type: 'text', text: 'Visible assistant response must not leak.' },
      ] } },
    { type: 'assistant', sessionId, cwd: repo, uuid: 'a-empty-skill', parentUuid: 'a-empty-answer', timestamp: '2026-08-11T10:00:03.000Z',
      attributionSkill: 'synthetic-reasoning-skill',
      message: { id: 'm-empty-skill', role: 'assistant', content: [
        { type: 'thinking', thinking: '', signature: 'sig-skill' },
      ] } },
    { type: 'assistant', sessionId, cwd: repo, uuid: 'a-mixed', parentUuid: 'a-empty-skill', timestamp: '2026-08-11T10:00:04.000Z',
      message: { id: 'm-mixed', role: 'assistant', content: [
        { type: 'thinking', thinking: '', signature: 'sig-mixed-empty' },
        { type: 'thinking', thinking: 'Sibling readable thinking.', signature: 'sig-mixed-readable' },
        { type: 'text', text: 'Sibling visible answer.' },
      ] } },
    { type: 'assistant', sessionId, cwd: repo, uuid: 'a-standalone', parentUuid: 'a-mixed', timestamp: '2026-08-11T10:00:05.000Z',
      message: { id: 'm-standalone', role: 'assistant', content: [
        { type: 'thinking', thinking: '', signature: 'sig-standalone' },
      ] } },
  ];
  await fs.writeFile(path.join(project, `${sessionId}.jsonl`), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

  const service = await createHistoryService({ source: 'claude-code', repo, claudeHome });
  t.after(() => service.close());

  const search = (layer) => service.execute('search', { layer, kind: 'reasoning', limit: 20, retrievalArtifacts: 'include' });
  const { items: main } = await search('main');
  const { items: protocol } = await search('protocol');
  const keyOf = (item) => item.eventId.split(':logical:reasoning:')[1];
  assert.deepEqual(main.map(keyOf).sort(), ['2:0', '5:1']);
  assert.deepEqual(protocol.map(keyOf).sort(), ['3:0', '4:0', '5:0', '6:0']);
  const bySuffix = new Map([...main, ...protocol].map((item) => [keyOf(item), item]));
  const orderedKeys = [...bySuffix.keys()];
  const refs = orderedKeys.map((key) => bySuffix.get(key).ref);
  const readText = await service.execute('read', { refs, parts: ['message'], textFormat: 'text' });
  const readStructured = await service.execute('read', { refs, parts: ['message'] });
  const textByKey = new Map(orderedKeys.map((key, index) => [key, readText.items[index].parts[0]]));
  const structuredByKey = new Map(orderedKeys.map((key, index) => [key, readStructured.items[index].parts[0]]));

  assert.equal(textByKey.get('2:0').available, true);
  assert.equal(textByKey.get('2:0').text, '[Reasoning]\nReadable thinking body.');
  assert.equal(structuredByKey.get('2:0').available, true);
  assert.match(structuredByKey.get('2:0').text, /Readable thinking body\./u);
  assert.doesNotMatch(structuredByKey.get('2:0').text, /Visible answer after normal thinking\./u);

  assert.equal(textByKey.get('5:1').available, true);
  assert.equal(textByKey.get('5:1').text, '[Reasoning]\nSibling readable thinking.');
  assert.equal(structuredByKey.get('5:1').available, true);
  assert.match(structuredByKey.get('5:1').text, /Sibling readable thinking\./u);
  assert.doesNotMatch(structuredByKey.get('5:1').text, /Sibling visible answer\./u);

  for (const emptyKey of ['3:0', '4:0', '5:0', '6:0']) {
    assert.deepEqual(textByKey.get(emptyKey), { part: 'message', available: false }, `text ${emptyKey}`);
    assert.deepEqual(structuredByKey.get(emptyKey), { part: 'message', available: false }, `structured ${emptyKey}`);
  }

  const answerHit = await service.execute('search', { query: 'Visible assistant response must not leak.', layer: 'main', kind: 'assistant_message' });
  assert.equal(answerHit.items.length, 1);
  const answerRead = await service.execute('read', { refs: [answerHit.items[0].ref], parts: ['message'], textFormat: 'text' });
  assert.equal(answerRead.items[0].parts[0].available, true);
  assert.match(answerRead.items[0].parts[0].text, /Visible assistant response must not leak\./u);
});
