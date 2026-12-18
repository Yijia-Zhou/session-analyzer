'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const codex = require('../src/codex');
const { materializeSessionForIndex, buildEventDetailForSession } = require('../src/source-adapters');
const { disposeIndexResources } = require('../src/index-resources');
const { isDeclaredCodeModeTool } = require('../src/shared/code-mode-tools');

// Minimized from isolated 0.174.0 and 0.177.4 writers. Conflict cases are synthetic.
const uuid = n => '019b89aa-aaaa-7aaa-8aaa-' + String(n).padStart(12, '0');
const id = uuid(1), child = uuid(2), turn = uuid(3), next = uuid(4);
const event = (type, fields) => ({ type: 'event_msg', payload: { type, ...fields } });
const response = (type, fields) => ({ type: 'response_item', payload: { type, call_id: 'stop', ...fields } });
const start = (turn_id = turn) => event('task_started', { turn_id });
const context = (multi_agent_version = 'v3', turn_id = turn) => ({
  type: 'turn_context', payload: { turn_id, model: 'fixture', multi_agent_version },
});
const call = (target = 'worker', extra) => response('function_call', {
  namespace: 'collaboration', name: 'stop_agent', arguments: JSON.stringify({ target }), ...extra,
});
const receipt = (output = '', extra) => response('function_call_output', { output, ...extra });
const fields = { kind: 'interrupted', agent_thread_id: child, agent_path: '/root/worker' };
const legacy = extra => event('sub_agent_activity', { event_id: 'stop', ...fields, ...extra });
const typed = (extra, outer) => event('item_completed', {
  thread_id: id, turn_id: turn, item: { type: 'SubAgentActivity', id: 'stop', ...fields, ...extra }, ...outer,
});
const spawn = (agent_path = fields.agent_path, parent_thread_id = id) => ({
  source: { subagent: { thread_spawn: { parent_thread_id, agent_path, depth: 1 } } },
  thread_source: 'subagent', agent_path, parent_thread_id,
});
const refs = e => e.rawRefs.map(r => r.line);

async function read(t, rows, { meta, children = [], mode = 'legacy', backed = false, replacement, addProject } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'stop-agent-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dir = path.join(home, 'sessions');
  await fs.mkdir(dir);
  const file = key => path.join(dir, 'rollout-2026-12-12T00-00-00-' + key + '.jsonl');
  const header = (thread, data) => ({ type: 'session_meta', payload: {
    id: thread, cwd: home, source: 'cli', history_mode: mode, ...data,
  } });
  const encode = (records, offset = 0) => records.map((row, i) => JSON.stringify({
    timestamp: new Date(1790000000000 + (i + offset) * 1000).toISOString(),
    ...(mode === 'paginated' && { ordinal: i + offset }), ...row,
  }) + '\n').join('');
  const prefix = encode([header(id, meta), ...rows, ...(addProject ? [event('session_configured', { cwd: home })] : [])]);
  await fs.writeFile(file(id), prefix);
  for (const [i, data] of children.entries()) {
    const thread = i ? uuid(10 + i) : child;
    await fs.writeFile(file(thread), encode([header(thread, data), start(next)]));
  }
  const options = { repoRoot: home, codexHome: home };
  if (replacement) {
    const history_base = { thread_id: id, end_ordinal_exclusive: rows.length + 1, end_byte_offset: Buffer.byteLength(prefix) };
    const current = file(id + '_' + uuid(15));
    await fs.writeFile(current, encode([header(id, { history_base }), ...replacement], rows.length + 1));
    options.currentRolloutPathsForTests = new Map([[id, current]]);
  }
  const index = await (backed ? codex.buildSourceBackedIndex : codex.buildIndex)(options);
  t.after(() => disposeIndexResources(index));
  const entry = index.sessionsById.get(id);
  const session = backed ? await materializeSessionForIndex(index, entry) : entry;
  const main = session.logicalEvents.filter(e => e.layer === 'main');
  const protocol = session.logicalEvents.filter(e => e.layer === 'protocol').flatMap(refs);
  const detail = (locale = 'en', owner = main[0]) =>
    buildEventDetailForSession(index, session, owner.id, 'main', { locale, indexRevision: 7 });
  if (!replacement) assert.deepEqual(session.logicalEvents.flatMap(refs).sort((a, b) => a - b),
    Array.from({ length: session.rawEvents.length }, (_, i) => i + 1));
  return { session, main, protocol, detail };
}

const links = detail => detail.timelineSections.flatMap(s => s.targetLinks || []).filter(l => l.status === 'resolved');

for (const mode of ['legacy', 'paginated']) {
  test(mode + ' V3 stop preserves request and receipt, appending only the interrupted observation', async t => {
    const activity = mode === 'legacy' ? legacy() : typed();
    const request = call(mode === 'legacy' ? child : 'worker', { internal_chat_message_metadata_passthrough: { turn_id: turn } });
    const options = { mode, children: [spawn()], backed: mode === 'paginated' };
    const { session, main, detail } = await read(t, [start(), context(), request, activity, receipt()], options);
    const [owner] = main;
    assert.equal(main.length, 1);
    assert.equal(session.counts.toolCalls, 1);
    assert.equal(owner.kind, 'agent_coordination');
    assert.equal(owner.status, 'completed');
    assert.equal(owner.toolName, 'stop_agent');
    assert.deepEqual(refs(owner), [4, 6, 5]);
    assert.equal(session.rawEvents[4].callId, '');
    const plain = await read(t, [start(), context(), request, receipt()], options);
    for (const key of ['id', 'timestamp', 'turnId', 'label', 'preview', 'status', 'severity', 'searchText', 'sourceLocator']) {
      assert.deepEqual(owner[key], plain.main[0][key], key);
    }
    assert.deepEqual(links(await plain.detail()), []);
    for (const [locale, title] of [['en', 'Request subagent stop'], ['zh-CN', '请求停止子代理']]) {
      const d = await detail(locale);
      assert.equal(d.title, title);
      const block = d.timelineSections.find(s => s.type === 'collaboration');
      assert.equal(block.title, title);
      assert.equal(block.action, 'control');
      assert.deepEqual(block.targets, [mode === 'legacy' ? child : 'worker']);
      assert.equal(links(d)[0].target.sessionId, child);
      assert.ok(d.inspectorSections.some(s => s.value?.kind === 'interrupted'));
    }
  });
}

test('only direct, currently registered calls get stop semantics and neutral receipts', async t => {
  const spoof = JSON.stringify({ agent_id: child, previous_status: 'completed', nickname: 'fake' });
  for (const output of ['', 'live agent path not found', 'success', spoof, undefined]) {
    const rows = [start(), context(), call(child), ...(output == null ? [] : [receipt(output)])];
    const { main, detail } = await read(t, rows, { children: [spawn()] });
    assert.equal(main[0].status, output == null ? 'incomplete' : 'completed');
    const d = await detail();
    const block = d.timelineSections.find(s => s.type === 'collaboration');
    assert.deepEqual(block.targets, [child]);
    assert.deepEqual(block.statuses, []);
    assert.deepEqual(links(d), []);
    if (output) assert.ok(JSON.stringify(d.inspectorSections).includes(output === spoof ? 'previous_status' : output));
  }
  const dynamic = typed({ type: 'DynamicToolCall', namespace: 'collaboration', tool: 'stop_agent',
    arguments: { target: 'worker' }, status: 'completed', success: true, content_items: [] });
  for (const [rows, meta] of [
    [[context('v2'), call()], { multi_agent_version: 'v3' }],
    [[context('unknown'), call()]], [[context('disabled'), call()]], [[call()], { cli_version: '0.177.4' }],
    [[context(), call('worker', { namespace: 'labteam' })]],
    [[context(), call('worker', { namespace: undefined })]],
    [[context(), call('worker', { name: 'Stop_agent' })]],
    [[context(), call('worker', { thread_id: child })]],
    [[context('v3', next), call()]],
    [[context(), { ...call(), metadata: { thread_id: child } }]],
    [[context(), call()], { dynamic_tools: [{ type: 'namespace', name: 'collaboration', tools: [{ name: 'stop_agent' }] }] }],
    [[context(), call('worker', { internal_chat_message_metadata_passthrough: { turn_id: next } })]],
    [[context(), call()], { dynamic_tools: [{ namespace: 'collaboration', name: 'stop_agent' }] }],
    [[context(), call(), dynamic]],
    [[context(), event('task_complete', { turn_id: turn }), start(next), call()]],
    [[{ type: 'session_meta', payload: { id: child, multi_agent_version: 'v3' } }, context(), call()]],
  ]) {
    const { main, detail, protocol } = await read(t, [start(), ...rows, legacy(), receipt()], { meta });
    assert.equal(main[0].kind, 'other_tool_call', JSON.stringify(rows));
    assert.ok(protocol.includes(rows.length + 3));
    assert.ok(!(await detail()).timelineSections.some(s => s.type === 'collaboration'));
  }
  assert.equal(isDeclaredCodeModeTool('stop_agent'), false);
  const code = response('custom_tool_call', { name: 'exec', input: 'await tools.stop_agent({target:"worker"})' });
  const { main, protocol } = await read(t, [start(), context(), code, legacy(), response('custom_tool_call_output', { output: '' })]);
  assert.deepEqual(main.map(e => e.kind), ['code_mode_operation']);
  assert.ok(protocol.includes(5));
});

test('unparseable, ambiguous and noncanonical targets cannot claim observations', async t => {
  for (const args of ['{"target":"other","t\\u0061rget":"worker"}', '{"target":"worker","extra":1}',
    '{"target":"worker"', '{}', { target: 'worker' }, '{"target":null}', '{"target":""}', '{"target":" worker"}']) {
    const { main, protocol } = await read(t, [start(), call('worker', { arguments: args }), legacy(), receipt()],
      { meta: { multi_agent_version: 'v3' } });
    assert.equal(main[0].kind, 'agent_coordination');
    assert.ok(protocol.includes(4));
  }
  for (const observation of [typed({ agent_path: '/root/other/worker' }), typed({ agent_thread_id: 'invalid' }),
    typed({ kind: 'completed' }), typed({ thread_id: child }), typed({}, { thread_id: undefined }),
    typed({ turn_id: next }), typed({ event_id: 'conflict' }), { ...legacy(), metadata: { turn_id: next } },
    typed({ turn_attribution: { thread_id: child } }), typed({ internal_chat_message_metadata_passthrough: { turn_id: next } }),
    typed({ metadata: { turn_id: next } }),
    typed({}, { turn_id: undefined }), typed({}, { turn_id: next }), legacy({ thread_id: child }),
    legacy({ agent_thread_id: id }), legacy({ agent_path: '/root/root' })]) {
    const { main, protocol } = await read(t, [start(), context(), call(), observation, receipt()]);
    assert.deepEqual(refs(main[0]), [4, 6]);
    assert.ok(protocol.includes(5));
  }
  const orphan = await read(t, [start(), context(), typed()]);
  assert.equal(orphan.session.counts.toolCalls, 0);
  assert.deepEqual(orphan.main, []);
});

test('same-turn competitors cannot claim a shared receipt or observation', async t => {
  for (const other of [call(), call('worker', { name: 'interrupt_agent' })]) {
    const { main, protocol } = await read(t, [start(), context(), call(), other, legacy(), receipt()]);
    assert.deepEqual(main.map(refs), [[4], [5]]);
    assert.equal(main[0].status, 'incomplete');
    assert.ok(protocol.includes(6) && protocol.includes(7));
  }
  const { main, protocol } = await read(t, [start(), context(), call(), typed(), receipt('wrong', { thread_id: child })]);
  assert.deepEqual(refs(main[0]), [4, 5]);
  assert.equal(main[0].status, 'incomplete');
  assert.ok(protocol.includes(6));
});

test('an unrelated function can reuse the ID on the next turn without an event ID collision', async t => {
  const { main } = await read(t, [start(), context(), call(), typed(), receipt(),
    event('task_complete', { turn_id: turn }), start(next), context('v2', next),
    call('worker', { name: 'interrupt_agent' }), legacy(), receipt('{"previous_status":"running"}')]);
  assert.deepEqual(main.map(e => [e.toolName, e.status, refs(e)]), [
    ['stop_agent', 'completed', [4, 6, 5]], ['interrupt_agent', 'success', [10, 12, 11]],
  ]);
  assert.notEqual(main[0].id, main[1].id);
});

test('rejected receipts cannot leak to the next owner of the same ID', async t => {
  for (const extra of [[receipt('foreign', { thread_id: child })], [receipt('one'), receipt('two')],
    [event('thread_rolled_back', { num_turns: 1 }), receipt('rolled back')]]) {
    const { main, protocol } = await read(t, [start(), context(), call(), legacy(), ...extra,
      event('task_complete', { turn_id: turn }), start(next), context('v2', next),
      call('worker', { name: 'interrupt_agent' })]);
    const other = main.find(e => e.toolName === 'interrupt_agent');
    assert.equal(other.status, 'incomplete');
    assert.deepEqual(refs(other), [9 + extra.length]);
    assert.ok(protocol.includes(5 + extra.length));
  }
});

test('unrelated dynamic evidence cannot supply a stop outcome or suppress its observation', async t => {
  const transport = { namespace: 'collaboration', tool: 'stop_agent', arguments: { target: 'worker' } };
  for (const row of [
    event('dynamic_tool_call_response', { ...transport, call_id: 'stop', turn_id: next, success: true, content_items: [] }),
    event('dynamic_tool_call_request', { ...transport, callId: 'stop', turnId: turn, thread_id: child }),
    event('dynamic_tool_call_request', { ...transport, callId: 'stop', turnId: next }),
    event('dynamic_tool_call_end', { call_id: 'stop', turn_id: turn, tool_name: 'unrelated.other', arguments: {}, success: true }),
    event('dynamic_tool_call_noise', { call_id: 'stop' }),
    typed({ type: 'DynamicToolCall', tool: 'stop_agent', namespace: 'other', status: 'failed', success: false }),
  ]) {
    const { main, protocol } = await read(t, [start(), context(), call(), row, legacy(), receipt()]);
    assert.deepEqual(main.map(e => [e.kind, e.status, refs(e)]), [['agent_coordination', 'completed', [4, 7, 6]]]);
    assert.ok(protocol.includes(5));
  }
  const dynamic = event('dynamic_tool_call_request', { ...transport, callId: 'stop', turnId: turn });
  const { main, protocol } = await read(t, [start(), context(), call(), dynamic, legacy(), receipt()]);
  assert.equal(main[0].kind, 'other_tool_call');
  assert.ok(protocol.includes(6));
});

test('same ID in separate turns, a rollback or a replacement rollout cannot steal a stop', async t => {
  const { main } = await read(t, [start(), context(), call(), legacy(), receipt(), event('task_complete', { turn_id: turn }),
    start(next), context('v3', next), call(), legacy(), receipt('second')]);
  assert.deepEqual(main.map(refs), [[4, 6, 5], [10, 12, 11]]);
  assert.notEqual(main[0].id, main[1].id);
  for (const tail of [[legacy(), legacy(), receipt()], [receipt(), legacy()], [event('thread_rolled_back', { num_turns: 1 }), legacy()],
    [event('task_complete', { turn_id: turn }), start(next), legacy()]]) {
    const result = await read(t, [start(), context(), call(), ...tail]);
    assert.ok(result.protocol.includes(5 + tail.findIndex(r => r.payload.type === 'sub_agent_activity')));
  }
  const replaced = await read(t, [start(), context(), call()], { mode: 'paginated', backed: true, replacement: [typed()] });
  assert.equal(replaced.main[0].rawRefs.length, 1);
  assert.ok(replaced.protocol.includes(2));
});

test('resolved target requires consistent, unique direct child evidence beyond the observation', async t => {
  for (const children of [[spawn('/root/other')], [spawn(undefined, next)], [spawn(), spawn()],
    [{ ...spawn(), parent_thread_id: next }], [{ ...spawn(), agent_path: '/root/opposite' }]]) {
    const { main, detail } = await read(t, [start(), context(), call(child), legacy(), receipt()], { children });
    assert.deepEqual(refs(main[0]), [4, 6, 5]);
    assert.deepEqual(links(await detail()), []);
  }
});

test('a replay that omits physical session headers still honors a copied header boundary', async t => {
  const copied = { type: 'session_meta', payload: { id: child, history_mode: 'paginated', multi_agent_version: 'v3' } };
  for (const backed of [false, true]) {
    const options = { mode: 'paginated', backed, replacement: [start(next)], children: [spawn()] };
    const split = await read(t, [start(), context(), call(), copied, legacy(), receipt()], options);
    assert.deepEqual(refs(split.main[0]), [4]);
    assert.equal(split.main[0].status, 'incomplete');
    assert.deepEqual(links(await split.detail()), []);
    const foreign = await read(t, [copied, start(), context(), call(), legacy(), receipt()], options);
    assert.equal(foreign.main[0].kind, 'other_tool_call');
  }
});

test('secondary project membership cannot confirm a stop destination', async t => {
  for (const backed of [false, true]) {
    const { detail } = await read(t, [start(), context(), call(), legacy(), receipt()], {
      meta: { cwd: path.join(os.tmpdir(), 'different-stop-project') }, addProject: true, children: [spawn()], backed,
    });
    assert.deepEqual(links(await detail()), []);
  }
});

test('only a matched materialized fork can resume the owner catalog and stop context', async t => {
  const parent = uuid(60);
  const catalog = [{ type: 'namespace', name: 'collaboration', tools: [{ type: 'function', name: 'stop_agent' }] }];
  for (const variant of ['verified', 'missing', 'changed', 'new-header', 'no-turn', 'owner-declares', 'owner-clears']) {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'stop-fork-'));
    const dir = path.join(home, 'sessions');
    await fs.mkdir(dir);
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const header = (thread, extra) => ({ type: 'session_meta', payload: {
      id: thread, session_id: thread, source: 'cli', cwd: home, history_mode: 'legacy', multi_agent_version: 'v3', ...extra,
    } });
    const write = async (thread, rows) => {
      const lines = rows.map((row, i) => JSON.stringify({ timestamp: new Date(1790000000000 + i * 1000).toISOString(), ...row }));
      await fs.writeFile(path.join(dir, 'rollout-2026-12-12T00-00-00-' + thread + '.jsonl'), lines.join('\n') + '\n');
      return lines;
    };
    const prefix = [header(parent, { dynamic_tools: catalog }), start(next), context('v3', next),
      event('user_message', { message: 'Earlier task' }), event('task_complete', { turn_id: next })];
    if (variant !== 'missing') await write(parent, variant === 'changed' ? [header(parent), ...prefix.slice(1)] : prefix);
    await write(child, [header(child, { ...spawn(), session_id: id }), start(next)]);
    const rows = [header(id, { forked_from_id: parent, dynamic_tools: variant.startsWith('owner-') ? catalog : [] }),
      ...prefix, event('thread_settings_applied', { thread_id: id, thread_settings: {} })];
    if (variant === 'new-header') rows.push(header(uuid(70)));
    if (variant === 'owner-clears') rows.push({ type: 'dynamic_tools_updated', payload: { thread_id: id, tools: [] } });
    if (variant !== 'no-turn') rows.push(start(), context());
    const n = rows.length + 1;
    const lines = await write(id, [...rows, call(), legacy(), receipt()]);
    const native = variant === 'verified' || variant === 'owner-clears';
    let previousIndex;
    let resident;
    for (const build of [codex.buildIndex, codex.__testOnly.buildUncompactedIndexForDetailTests,
      codex.buildSourceBackedIndex, codex.buildSourceBackedIndex]) {
      const index = await build({ codexHome: home, repoRoot: home, previousIndex });
      t.after(() => disposeIndexResources(index));
      if (previousIndex) assert.equal(index.totals.reusedFileCount, index.sessions.length);
      if (build === codex.buildIndex) resident = index;
      if (build === codex.buildSourceBackedIndex) previousIndex = index;
      const entry = index.sessionsById.get(id);
      const session = entry.logicalEvents ? entry : await materializeSessionForIndex(index, entry);
      const matched = !['missing', 'changed'].includes(variant);
      assert.equal(session.forkStorageMode === 'materialized', matched, variant);
      if (matched) {
        assert.equal(session.forkEvidence.matchedParentRawCount, prefix.length);
        assert.equal(session.inheritedContext.rawRecordCount, prefix.length);
        assert.ok(session.logicalEvents.flatMap(refs).every(line => line === 1 || line > prefix.length + 1));
      }
      const owners = session.logicalEvents.filter(e => refs(e).includes(n));
      assert.equal(owners.length, 1);
      const [owner] = owners;
      assert.equal(owner.kind, native ? 'agent_coordination' : 'other_tool_call', variant);
      assert.deepEqual(refs(owner), native ? [n, n + 2, n + 1] : [n, n + 2], variant);
      const detail = await buildEventDetailForSession(index, session, owner.id, 'main', { locale: 'en', indexRevision: 3 });
      assert.deepEqual(links(detail).map(l => l.target.sessionId), native ? [child] : [], variant);
      for (let line = n; line <= n + 2; ++line) {
        assert.equal(session.logicalEvents.flatMap(refs).filter(i => i === line).length, 1);
        assert.equal((await codex.readIndexedCodexRawRecord(index, session, session.rawEvents[line - 1])).raw, lines[line - 1]);
      }
    }
    if (variant === 'verified') {
      const refresh = async (prior, kind) => {
        const index = await codex.buildIndex({ codexHome: home, repoRoot: home, previousIndex: prior });
        t.after(() => disposeIndexResources(index));
        const session = index.sessionsById.get(id);
        assert.equal(session.logicalEvents.find(e => refs(e).includes(n)).kind, kind);
        return index;
      };
      const warm = await refresh(resident, 'agent_coordination');
      await write(parent, [header(parent), ...prefix.slice(1)]);
      const withdrawn = await refresh(warm, 'other_tool_call');
      await write(parent, prefix);
      await refresh(withdrawn, 'agent_coordination');
    }
  }
});

test('a second materialized fork inherits both the earlier task and the replayed stop', async t => {
  // Minimized from two consecutive 0.177.4 Legacy thread/fork requests.
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'stop-fork-chain-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dir = path.join(home, 'sessions');
  await fs.mkdir(dir);
  const first = uuid(60), last = uuid(61);
  const header = (thread, forked_from_id) => ({ type: 'session_meta', payload: {
    id: thread, session_id: thread, source: 'cli', cwd: home, history_mode: 'legacy', forked_from_id,
  } });
  const write = async (thread, rows) => {
    const lines = rows.map((row, i) => JSON.stringify({ timestamp: new Date(1790000000000 + i * 1000).toISOString(), ...row }));
    await fs.writeFile(path.join(dir, 'rollout-2026-12-12T00-00-00-' + thread + '.jsonl'), lines.join('\n') + '\n');
  };
  const earlier = [header(first), start(next), context('v3', next), event('user_message', { message: 'Earlier task' }),
    event('task_complete', { turn_id: next })];
  const middle = [header(id, first), ...earlier, event('thread_settings_applied', { thread_id: id, thread_settings: {} }),
    start(), context(), call(), legacy(), receipt(), event('task_complete', { turn_id: turn })];
  await write(first, earlier);
  await write(id, middle);
  await write(last, [header(last, id), ...middle, start(uuid(62)), event('user_message', { message: 'New task' })]);
  let expected;
  for (const build of [codex.buildIndex, codex.__testOnly.buildUncompactedIndexForDetailTests, codex.buildSourceBackedIndex]) {
    let previousIndex;
    for (const warm of [false, true]) {
      const index = await build({ codexHome: home, repoRoot: home, previousIndex });
      t.after(() => disposeIndexResources(index));
      if (warm && build !== codex.__testOnly.buildUncompactedIndexForDetailTests) assert.equal(index.totals.reusedFileCount, 3);
      previousIndex = index;
      const entry = index.sessionsById.get(last);
      const session = entry.logicalEvents ? entry : await materializeSessionForIndex(index, entry);
      const inherited = session.inheritedContext;
      assert.equal(inherited.rawRecordCount, middle.length);
      assert.deepEqual(inherited.previewEvents.map(e => e.kind), ['user_message', 'agent_coordination']);
      assert.equal(inherited.previewEvents[1].subtype, 'stop_agent');
      assert.equal(inherited.forkPointTarget.eventId, inherited.previewEvents[1].sourceEventId);
      assert.equal(inherited.mainEventCount, 2);
      assert.equal(inherited.protocolEventCount, 9);
      if (expected) assert.deepEqual(inherited, expected);
      expected = inherited;
    }
  }
});

test('explicit conflicting roots veto only a stop link, even for nested subagents', async t => {
  const root = uuid(80), other = uuid(81);
  for (const mode of ['legacy', 'paginated']) {
    for (const nested of [false, true]) {
      const parent = nested ? { ...spawn('/root/manager', root) } : {};
      const path = nested ? '/root/manager/worker' : '/root/worker';
      const worker = spawn(path);
      worker.source.subagent.thread_spawn.depth = nested ? 2 : 1;
      const activity = mode === 'legacy' ? legacy({ agent_path: path }) : typed({ agent_path: path });
      const rootId = nested ? root : id;
      for (const [a, b, resolved] of [[rootId, rootId, true], [rootId, rootId.replaceAll('-', '').toUpperCase(), true],
        [rootId, other, false], [undefined, rootId, true], [rootId, undefined, true]]) {
        const { main, detail } = await read(t, [start(), context(), call(), activity, receipt()], {
          meta: { ...parent, session_id: a }, children: [{ ...worker, session_id: b }], mode, backed: mode === 'paginated',
        });
        assert.equal(main[0].kind, 'agent_coordination');
        assert.equal(main[0].status, 'completed');
        assert.deepEqual(refs(main[0]), [4, 6, 5]);
        assert.deepEqual(links(await detail()).map(link => link.target.sessionId), resolved ? [child] : []);
      }
    }
  }
});
