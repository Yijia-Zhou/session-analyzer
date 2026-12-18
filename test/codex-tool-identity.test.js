'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const codex = require('../src/codex');
const { materializeSessionForIndex, buildEventDetailForSession } = require('../src/source-adapters');
const { disposeIndexResources } = require('../src/index-resources');
const { agentCoordinationToolNames } = require('../src/shared/agent-coordination');
const { isPlanUpdateEvent } = require('../src/shared/plan-facet');
const { isUserInputRequestEvent } = require('../src/shared/folding');

const uuid = i => '019b89aa-aaaa-7aaa-8aaa-' + String(i).padStart(12, '0');
const id = uuid(1), child = uuid(2), turn = uuid(3);
const event = payload => ({ type: 'event_msg', payload });
const response = payload => ({ type: 'response_item', payload });
const typed = item => event({ type: 'item_completed', item, thread_id: id, turn_id: turn });
const spec = name => ({ type: 'function', name, description: 'Fixture', inputSchema: { type: 'object' } });
const space = (name, names) => ({ type: 'namespace', name, description: 'Fixture', tools: names.map(spec) });
const request = (call_id, name, namespace, args) => response({
  type: 'function_call', name, namespace, call_id, arguments: JSON.stringify(args), internal_chat_message_metadata_passthrough: { turn_id: turn },
});
const receipt = (call_id, output = 'recorded') => response({ type: 'function_call_output', call_id, output });
const end = (id, tool, namespace, args, fields) => typed({
  type: 'DynamicToolCall', id, tool, namespace, arguments: args, content_items: [], status: 'failed', success: false, ...fields,
});
const refs = e => e.rawRefs.map(r => r.line).sort((a, b) => a - b);
const names = [...agentCoordinationToolNames(), 'stop_agent', 'create_goal', 'get_goal', 'update_goal',
  'exec_command', 'shell_command', 'apply_patch', 'js_repl', 'js_repl_reset', 'write_stdin',
  'request_user_input', 'update_plan', 'view_image', 'image_generation', 'lookup'];
const args = { target: child, message: 'test', objective: 'objective', cmd: 'fixture', command: 'fixture',
  path: 'fixture.png', session_id: 77, chars: '', plan: [{ step: 'A', status: 'pending' }],
  questions: [{ id: 'q', header: 'A', question: 'B?', options: [{ label: 'C', description: 'D' }] }] };

async function fixture(t, mode, catalog, rows, check) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-identity-'));
  const dir = path.join(home, 'sessions');
  const indexes = [];
  t.after(async () => {
    for (const index of indexes.reverse()) await disposeIndexResources(index);
    await fs.rm(home, { recursive: true, force: true });
  });
  await fs.mkdir(dir);
  const header = (thread, data) => ({ type: 'session_meta', payload: {
    id: thread, session_id: id, cwd: home, source: 'cli', history_mode: mode, multi_agent_version: 'v3', ...data,
  } });
  const write = async (thread, list) => {
    const lines = list.map((row, i) => JSON.stringify({
      timestamp: new Date(1797000000000 + i * 1000).toISOString(), ...(mode === 'paginated' ? { ordinal: i } : {}), ...row,
    }));
    await fs.writeFile(path.join(dir, 'rollout-2026-12-11T12-00-00-' + thread + '.jsonl'), lines.join('\n') + '\n');
    return lines;
  };
  const lines = await write(id, [header(id, { dynamic_tools: catalog }), event({ type: 'task_started', turn_id: turn }),
    { type: 'turn_context', payload: { turn_id: turn, cwd: home, multi_agent_version: 'v3' } }, ...rows]);
  await write(child, [header(child, { thread_source: 'subagent', parent_thread_id: id, agent_path: '/root/worker',
    source: { subagent: { thread_spawn: { parent_thread_id: id, agent_path: '/root/worker', depth: 1 } } } }),
  event({ type: 'task_started', turn_id: uuid(4) })]);
  for (const build of [codex.buildIndex, codex.__testOnly.buildUncompactedIndexForDetailTests,
    codex.buildSourceBackedIndex, codex.buildSourceBackedIndex]) {
    const warm = indexes.length === 3;
    const index = await build({ codexHome: home, repoRoot: home, previousIndex: warm ? indexes.at(-1) : null });
    indexes.push(index);
    if (warm) assert.equal(index.totals.reusedFileCount, 2);
    assert.ok(index.sessionsById.has(child));
    const entry = index.sessionsById.get(id);
    const s = entry.logicalEvents ? entry : await materializeSessionForIndex(index, entry);
    assert.deepEqual(s.logicalEvents.flatMap(refs).sort((a, b) => a - b), lines.map((_, i) => i + 1));
    for (const raw of s.rawEvents) {
      assert.equal((await codex.readIndexedCodexRawRecord(index, s, raw)).raw, lines[raw.line - 1]);
    }
    const detail = (e, locale = 'en') => buildEventDetailForSession(index, s, e.id, 'main', { indexRevision: 1, locale });
    const owner = line => s.logicalEvents.find(e => refs(e).includes(line));
    await check({ s, owner, detail, entry, index });
  }
}

for (const profile of ['legacy', 'failed', 'request', 'default', 'default-failed', 'mcp']) {
  test('tool identity across the four readers / ' + profile, async t => {
    const neutral = profile === 'legacy' || profile === 'default';
    const bare = profile.startsWith('default');
    const mcp = profile === 'mcp';
    const namespace = bare ? undefined : mcp ? 'mcp__lab' : 'lab';
    const tools = bare ? names.filter(n => !['shell_command', 'exec_command', 'lookup'].includes(n)) : names;
    const rows = [], expected = [];
    for (const name of tools) {
      const call = 'test_' + name;
      const line = rows.length + 4;
      rows.push(request(call, name, namespace, args));
      if (mcp) rows.push(typed({ type: 'McpToolCall', id: call, tool: name, server: 'lab', arguments: args,
        status: 'completed', result: { content: [] } }));
      else if (profile.endsWith('failed')) rows.push(end(call, name, namespace, args));
      if (profile !== 'request') rows.push(receipt(call));
      expected.push({ name, line, size: rows.length + 4 - line });
    }
    const catalog = mcp || ['request', 'default-failed'].includes(profile) ? [] : bare ? tools.map(spec) : [space('lab', names)];
    await fixture(t, neutral ? 'legacy' : 'paginated', catalog, rows, async ({ s, owner, detail, entry }) => {
      const problems = [];
      for (const { name, line, size } of expected) {
        const e = owner(line);
        const d = await detail(e);
        const label = mcp ? 'mcp__lab__' + name : (bare ? 'functions.' : 'lab.') + name;
        const status = mcp ? 'success' : neutral ? 'completed' : profile === 'request' ? 'incomplete' : 'failed';
        const sections = d.timelineSections;
        const bad = sections.some(b => ['collaboration', 'plan_update', 'user_input', 'terminal'].includes(b.type) || b.targetLinks?.length);
        if (e.kind !== (mcp ? 'mcp_call' : 'other_tool_call') || e.toolName !== label || e.status !== status
            || e.outputStats?.exitCode != null || e.layer !== 'main' || bad || isPlanUpdateEvent(e) || isUserInputRequestEvent(e)
            || s.presentationIndexes.backgroundTerminalRequests.has(e.id)
            || (status === 'failed' && (e.severity !== 'error' || d.meta.status !== status))) {
          problems.push([name, e.kind, e.toolName, e.status, sections.map(b => b.type)]);
        }
        assert.deepEqual(refs(e), Array.from({ length: size }, (_, i) => i + line), name);
        assert.deepEqual(refs(d), refs(e));
      }
      assert.deepEqual(problems, []);
      assert.equal(entry.counts.planEvents, 0);
      assert.equal(entry.counts.toolCalls, tools.length);
      assert.equal(s.logicalEvents.filter(e => e.layer === 'main').length, tools.length);
      assert.ok(!s.analysis.toolUsage.some(x => names.includes(x.name)));
    });
  });
}

test('catalog snapshots gate later calls only and declarations confer no failure or success', async t => {
  const change = (tools, thread_id = id) => ({ type: 'dynamic_tools_updated', payload: { thread_id, tools } });
  const plan = [spec('update_plan')];
  const snap = (tools, thread_id = id) => ({ type: 'compacted', payload: { message: 'summary', resume_metadata: { dynamic_tools: { thread_id, tools } } } });
  const rows = [], cases = [];
  function add(native) {
    const call = 'plan' + cases.length;
    cases.push([rows.length + 4, native]);
    rows.push(request(call, 'update_plan', undefined, args), receipt(call));
  }
  add(true);
  rows.push(change(plan, child)); add(true);
  rows.push(change(plan)); add(false);
  rows.push(change([], child)); add(false);
  rows.push(change([])); add(true);
  rows.push(snap(plan)); add(false);
  rows.push(snap([], child)); add(false);
  rows.push(snap([])); add(true);
  rows.push(change(plan), request('pending', 'update_plan', 'functions', args), change([]), receipt('pending'));
  await fixture(t, 'legacy', [], rows, async ({ owner, detail, entry }) => {
    for (const [line, native] of cases) {
      const e = owner(line);
      assert.equal(isPlanUpdateEvent(e), native, 'line ' + line);
      assert.equal((await detail(e)).timelineSections.some(x => x.type === 'plan_update'), native);
    }
    assert.equal(isPlanUpdateEvent(owner(rows.length + 1)), false);
    assert.equal(entry.counts.planEvents, 4);
  });
});

test('known native tools survive, disputed ends do not own a result or a child link', async t => {
  const r = name => request(name, 'send_message', 'lab', args);
  const fail = name => end(name, 'send_message', 'lab', args);
  const rows = [
    r('a'), fail('a'), fail('a'), receipt('a'),
    r('b'), end('b', 'send_message', 'lab', { target: 'different' }), receipt('b'),
    r('c'), end('c', 'send_message', 'elsewhere', args), receipt('c'),
    r('d'), end('d', 'send_message', 'lab', args, { status: 'completed', success: true }), receipt('d'),
    request('e', 'send_message', 'collaboration', args), receipt('e'),
    request('f', 'send_message', undefined, args), receipt('f'),
    request('g', 'shell_command', undefined, args), receipt('g'),
    request('h', 'update_plan', undefined, args), receipt('h'),
    request('i', 'send_message', 'lab', args), receipt('i', 'echo'),
    request('j', 'send_message', 'lab', args), receipt('j'),
  ];
  rows[22].payload.namespace = 'other';
  await fixture(t, 'paginated', [space('lab', ['send_message'])], rows, async ({ owner, detail }) => {
    for (const [line, status, lines] of [[4, 'completed', [4, 7]], [8, 'completed', [8, 10]],
      [11, 'completed', [11, 13]], [14, 'success', [14, 15, 16]], [25, 'incomplete', [25]], [27, 'completed', [27, 28]]]) {
      const e = owner(line);
      assert.equal(e.status, status, 'line ' + line);
      assert.deepEqual(refs(e), lines);
      for (const locale of ['en', 'zh-CN']) {
        assert.equal((await detail(e, locale)).timelineSections.some(b => b.type === 'collaboration' || b.targetLinks?.length), false);
      }
    }
    for (const line of [5, 6, 9, 12, 26]) assert.equal(owner(line).layer, 'protocol');
    for (const line of [17, 19]) {
      const e = owner(line);
      assert.equal(e.kind, 'agent_coordination');
      assert.ok((await detail(e)).timelineSections.some(b => b.targetLinks?.some(l => l.status === 'resolved')));
    }
    assert.equal(owner(21).kind, 'command');
    assert.equal(isPlanUpdateEvent(owner(23)), true);
  });
});

test('Code Mode declarations share the request-time catalog, including after a clear', async t => {
  const script = (call_id, name) => [
    response({ type: 'custom_tool_call', name: 'exec', call_id,
      input: 'text(await tools.' + name + '({target:"' + child + '",message:"fixture"}))' }),
    response({ type: 'custom_tool_call_output', call_id, output: [
      { type: 'input_text', text: 'Script completed\nWall time: 0.0010 seconds\nOutput:\n' },
      { type: 'input_text', text: 'recorded' },
    ] }),
  ];
  const rows = [...script('first', 'send_message'), ...script('second', 'lab__send_message'),
    { type: 'dynamic_tools_updated', payload: { thread_id: id, tools: [] } }, ...script('third', 'send_message'),
    { type: 'dynamic_tools_updated', payload: { thread_id: id, tools: [spec('send-message')] } }, ...script('alias', 'send_message')];
  await fixture(t, 'legacy', [spec('send_message'), space('lab', ['send_message'])], rows, async ({ s, owner, detail }) => {
    for (const line of [4, 6, 9, 12]) {
      const e = owner(line);
      assert.equal(e.kind, 'code_mode_operation');
      assert.equal(s.presentationIndexes.codeModeDeclaredRequests.has(e.id), line === 9);
      const d = await detail(e);
      const sections = JSON.stringify(d.timelineSections);
      assert.equal(d.timelineSections.some(b => b.type === 'collaboration'), line === 9);
      assert.equal(sections.includes('"targetLinks"') && sections.includes('"resolved"'), line === 9);
    }
  });
});

test('a foreign wire cannot create native sections, observations or a Code Mode operation', async t => {
  const rows = [
    response({ type: 'custom_tool_call', name: 'spawn_agent', call_id: 'a', input: JSON.stringify(args) }),
    event({ type: 'sub_agent_activity', event_id: 'a', kind: 'started', agent_thread_id: child, model: 'fixture' }),
    response({ type: 'custom_tool_call_output', call_id: 'a', output: 'done' }),
    request('b', 'wait', 'lab', { cell_id: '42' }), receipt('b'),
    request('c', 'wait', undefined, { cell_id: '42' }), receipt('c'),
    request('d', 'spawn_agent', 'lab', args),
    event({ type: 'sub_agent_activity', event_id: 'd', kind: 'started', agent_thread_id: child, model: 'fixture' }),
    receipt('d'),
    end('standalone', 'create_goal', undefined, args),
    end('another', 'send_message', undefined, args),
  ];
  await fixture(t, 'paginated', [spec('wait')], rows, async ({ owner, detail }) => {
    for (const line of [4, 7, 9, 11, 14, 15]) {
      const e = owner(line);
      assert.equal(e.kind, 'other_tool_call');
      assert.equal(e.status, line < 14 ? 'completed' : 'failed');
      assert.ok(!(await detail(e)).timelineSections.some(b => b.type === 'collaboration'));
    }
    for (const line of [5, 12]) assert.equal(owner(line).layer, 'protocol');
  });
});

test('a qualified stop declaration applies only while present on this thread', async t => {
  const catalog = [space('collaboration', ['stop_agent'])];
  const change = (tools, thread_id = id) => ({ type: 'dynamic_tools_updated', payload: { thread_id, tools } });
  const stop = call => [request(call, 'stop_agent', 'collaboration', { target: 'worker' }), receipt(call, '')];
  const rows = [...stop('a'), change([]), ...stop('b'), change(catalog, child), ...stop('c'),
    change(catalog), ...stop('d'), { type: 'compacted', payload: { message: 'summary',
      resume_metadata: { dynamic_tools: { thread_id: id, tools: [] } } } }, ...stop('e')];
  await fixture(t, 'legacy', catalog, rows, async ({ owner, detail }) => {
    for (const line of [4, 7, 10, 13, 16]) {
      const e = owner(line);
      const native = line !== 4 && line !== 13;
      assert.equal(e.kind, native ? 'agent_coordination' : 'other_tool_call');
      assert.equal(e.status, 'completed');
      assert.equal((await detail(e)).timelineSections.some(b => b.type === 'collaboration'), native);
    }
  });
});

test('a dynamic goal lookalike cannot absorb the adjacent real goal snapshot', async t => {
  const goal = { threadId: id, objective: 'Keep this separate', status: 'active', createdAt: 161, updatedAt: 162 };
  const rows = [
    request('goal', 'create_goal', 'lab', { objective: goal.objective }),
    receipt('goal', JSON.stringify({ goal })),
    event({ type: 'thread_goal_updated', thread_id: id, goal }),
  ];
  await fixture(t, 'legacy', [], rows, async ({ owner }) => {
    assert.deepEqual(refs(owner(4)), [4, 5]);
    assert.equal(owner(4).kind, 'other_tool_call');
    assert.deepEqual(refs(owner(6)), [6]);
    assert.equal(owner(6).kind, 'goal');
  });
});

test('qualified calls need same-scope evidence and an affirmative dynamic outcome', async t => {
  const call = key => request(key, 'send_message', 'lab', args);
  const rows = [
    call('unknown'), end('unknown', 'send_message', 'lab', args, { status: 'completed', success: undefined }),
    call('bad'), end('bad', 'send_message', 'lab', args, { status: 'completed', success: false }),
    call('wait'), event({ type: 'dynamic_tool_call_response', call_id: 'wait', tool: 'send_message',
      namespace: 'lab', arguments: args, success: false, turn_id: turn }), receipt('wait', 'an error'),
    call('past'), { ...receipt('past'), payload: { ...receipt('past').payload, internal_chat_message_metadata_passthrough: { turn_id: uuid(99) } } },
    request('same', 'send_message', 'collaboration', args),
    end('same', 'send_message', 'lab', args), receipt('same'),
    call('partial'), end('partial', 'send_message', 'lab', undefined), receipt('partial'),
  ];
  await fixture(t, 'paginated', [space('lab', ['send_message'])], rows, async ({ owner }) => {
    for (const [line, status, sources] of [[4, 'completed', [4, 5]], [6, 'failed', [6, 7]], [8, 'completed', [8, 10]],
      [11, 'incomplete', [11]], [13, 'success', [13, 15]], [16, 'completed', [16, 18]]]) {
      const e = owner(line);
      assert.equal(e.status, status, 'line ' + line);
      assert.deepEqual(refs(e), sources);
    }
    assert.equal(owner(13).kind, 'agent_coordination');
    for (const n of [9, 12, 14, 17]) assert.equal(owner(n).layer, 'protocol');
  });
});

const goalNames = ['create_goal', 'get_goal', 'update_goal'];
const questionName = 'request_user_input';
const survey = { questions: args.questions };
const surveyOutput = JSON.stringify({ answers: { q: { answers: ['C'] } } });
const answer = (call_id, fields) => ({ type: 'retained_context', payload: {
  type: 'verified_answer', call_id, turn_id: turn, questions: [{ question: 'B?\nC: D', answer: 'C' }], ...fields,
} });
const goalOutput = status => JSON.stringify({ goal: {
  threadId: id, objective: 'Read this objective', status, createdAt: 161, updatedAt: 162,
} });

test('an unverified embedded header cannot clear a qualified native conflict', async t => {
  const catalog = [space('goals', goalNames), space('message_user', [questionName])];
  const rows = [
    { type: 'session_meta', payload: { id: uuid(90), source: 'cli', dynamic_tools: [] } },
    event({ type: 'task_started', turn_id: turn }),
    ...goalNames.flatMap(name => [request(name, name, 'goals', args), receipt(name, goalOutput('active'))]),
    request('q', questionName, 'message_user', survey), receipt('q', surveyOutput),
  ];
  await fixture(t, 'legacy', catalog, rows, async ({ owner, detail }) => {
    for (const [i, name] of [...goalNames.map(x => 'goals.' + x), 'message_user.' + questionName].entries()) {
      const line = 6 + i * 2;
      const call = owner(line);
      assert.equal(call.toolName, name);
      assert.equal(call.kind, 'other_tool_call');
      assert.deepEqual(refs(call), [line, line + 1]);
      assert.deepEqual((await detail(call)).timelineSections.map(s => s.type), ['code', 'code']);
    }
  });
});

for (const mode of ['legacy', 'paginated']) {
  for (const catalog of [undefined, [...goalNames, questionName].map(spec), [space('lab', [...goalNames, questionName])]]) {
    test('0.177.4 exact native slots / ' + mode + ' / ' + (catalog?.[0].name || 'none'), async t => {
      const rows = goalNames.flatMap((name, i) => [
        request(name, name, 'goals', i === 0 ? { objective: 'Read this objective' } : i === 1 ? {} : { status: 'complete' }),
        receipt(name, goalOutput(i === 2 ? 'complete' : 'active')),
      ]);
      rows.push(request('ask', questionName, 'message_user', survey), answer('ask'), receipt('ask', surveyOutput));
      await fixture(t, mode, catalog, rows, async ({ owner, detail }) => {
        for (const locale of ['en', 'zh-CN']) {
          for (const [i, name] of goalNames.entries()) {
            const e = owner(4 + i * 2);
            assert.equal(e.kind, 'goal');
            assert.equal(e.toolName, name);
            assert.equal(e.status, i === 2 ? 'complete' : 'active');
            assert.deepEqual(refs(e), [4 + i * 2, 5 + i * 2]);
            const d = await detail(e, locale);
            assert.ok(d.timelineSections.some(s => s.type === 'markdown' && JSON.stringify(s).includes('Read this objective')));
          }
          const e = owner(10);
          assert.ok(isUserInputRequestEvent(e));
          assert.deepEqual(refs(e), [10, 11, 12]);
          const d = await detail(e, locale);
          assert.deepEqual(refs(d), refs(e));
          const q = d.timelineSections.find(s => s.type === 'user_input').questions[0];
          assert.deepEqual(q.answers, ['C']);
          assert.equal(q.options[0].selected, true);
        }
      });
    });
  }

  test('same-slot evidence stays distinct from function names and output shapes / ' + mode, async t => {
    const catalog = [space('goals', ['create_goal']), space('message_user', [questionName])];
    const rows = [
      request('create', 'create_goal', 'goals', args), receipt('create', goalOutput('active')),
      request('get', 'get_goal', 'goals', {}), receipt('get', goalOutput('active')),
      request('ask', questionName, 'message_user', survey), receipt('ask', surveyOutput),
      request('verified', questionName, 'message_user', survey), answer('verified'), receipt('verified', surveyOutput),
      request('wrong', questionName, 'goals', survey), answer('wrong'), receipt('wrong', surveyOutput),
      request('swap', 'create_goal', 'message_user', args), receipt('swap', goalOutput('active')),
      request('dynamic', 'get_goal', 'goals', {}), end('dynamic', 'get_goal', 'goals', {}), receipt('dynamic', goalOutput('active')),
      request('other', questionName, 'message_user', survey), answer('other'),
      end('other', questionName, 'message_user', survey), receipt('other', surveyOutput),
      response({ type: 'custom_tool_call', name: 'update_goal', namespace: 'goals', call_id: 'custom', input: '{}' }),
      response({ type: 'custom_tool_call_output', call_id: 'custom', output: goalOutput('complete') }),
    ];
    await fixture(t, mode, catalog, rows, async ({ owner, detail }) => {
      assert.equal(owner(6).kind, 'goal');
      assert.ok(isUserInputRequestEvent(owner(10)));
      assert.deepEqual(refs(owner(10)), [10, 11, 12]);
      assert.ok((await detail(owner(10))).timelineSections.some(s => s.type === 'user_input'));
      for (const line of [4, 8, 13, 16, 18, 21, 25]) {
        const e = owner(line);
        assert.equal(e.kind, 'other_tool_call', String(line));
        assert.ok(!isUserInputRequestEvent(e));
        assert.ok(!(await detail(e)).timelineSections.some(s => s.type === 'user_input'));
      }
      assert.equal(owner(18).status, 'failed');
      assert.equal(owner(21).status, 'failed');
      assert.equal(owner(14).layer, 'protocol');
      assert.equal(owner(22).layer, 'protocol');
    });
  });
}

test('a retained answer needs its own unique owner and turn before it can disambiguate a questionnaire', async t => {
  const rows = [], entries = [];
  const add = (id, middle, before = [], after = []) => {
    const first = rows.length + 4;
    rows.push(...before, request(id, questionName, 'message_user', survey), ...middle, receipt(id, surveyOutput), ...after);
    entries.push([first + before.length, first, rows.length + 3]);
  };
  add('duplicate', [answer('duplicate'), answer('duplicate')]);
  add('thread', [answer('thread', { thread_id: child })]);
  add('foreign', [answer('foreign', { turn_id: uuid(8) })]);
  add('unstamped', [answer('unstamped', { turn_id: undefined })]);
  add('empty', [answer('empty', { questions: [] })]);
  add('early', [], [answer('early')]);
  add('late', [], [], [answer('late')]);
  add('alias', [answer('alias', { callId: 'unrelated' })]);
  add('metadata', [{ ...answer('metadata'), metadata: { thread_id: child } }]);
  add('stamp', [answer('stamp', { turn_attribution: { turn_id: uuid(9) } })]);
  add('rollback', [event({ type: 'thread_rolled_back', num_turns: 1 }), answer('rollback')]);
  add('fake', [event(answer('fake').payload)]);
  add('reused', [answer('reused')], [request('reused', questionName, 'message_user', survey)]);
  add('later', [event({ type: 'task_complete', turn_id: turn }), event({ type: 'task_started', turn_id: turn }), answer('later')]);
  await fixture(t, 'legacy', [space('message_user', [questionName])], rows, async ({ owner }) => {
    for (const [line, start, last] of entries) {
      assert.ok(!isUserInputRequestEvent(owner(line)), String(line));
      for (let i = start; i <= last; ++i) {
        if (rows[i - 4].payload.type === 'verified_answer') assert.equal(owner(i).layer, 'protocol', String(i));
      }
    }
  });
});

test('qualified native calls keep bounded receipts, answers, and neighbouring goal snapshots', async t => {
  const goal = JSON.parse(goalOutput('active')).goal;
  const rows = [
    request('create', 'create_goal', 'goals', { objective: goal.objective }), receipt('create', goalOutput('active')),
    event({ type: 'thread_goal_updated', thread_id: id, goal }),
    request('no-answer', questionName, 'message_user', survey), receipt('no-answer', 'Tool unavailable'),
    request('verified', questionName, 'message_user', survey), answer('verified'), receipt('verified', surveyOutput),
    request('old', questionName, undefined, survey), answer('old'), receipt('old', surveyOutput),
    request('get', 'get_goal', 'goals', {}), response({ ...receipt('get', goalOutput('active')).payload, namespace: 'lab' }),
    request('open', questionName, 'message_user', survey),
    event({ type: 'task_complete', turn_id: turn }), event({ type: 'task_started', turn_id: uuid(5) }),
    receipt('open', surveyOutput),
  ];
  await fixture(t, 'legacy', [], rows, async ({ owner, detail }) => {
    assert.deepEqual(refs(owner(4)), [4, 5, 6]);
    assert.equal(owner(7).status, 'completed');
    assert.ok(isUserInputRequestEvent(owner(7)));
    assert.equal(owner(9).status, 'success');
    assert.deepEqual(refs(owner(12)), [12, 13, 14]);
    assert.equal(owner(15).status, 'incomplete');
    assert.equal(owner(16).layer, 'protocol');
    assert.equal(owner(17).status, 'incomplete');
    assert.equal(owner(20).layer, 'protocol');
    const q = (await detail(owner(17))).timelineSections.find(s => s.type === 'user_input').questions[0];
    assert.deepEqual(q.answers, []);
  });
});

// Minimized from 0.172.0-alpha.2 Legacy forks. A copied header cannot
// erase evidence against a native interpretation, even if the parent is gone.
test('a copied header retains namesake conflicts without granting native or dynamic success', async t => {
  const tools = [spec('update_plan'), spec('create_goal'), space('collaboration', ['send_message'])];
  for (const [outer, inner] of [[tools, []], [[], tools], [tools, tools]]) {
    const rows = [
      { type: 'session_meta', payload: { id: uuid(90), source: 'cli', dynamic_tools: inner } },
      event({ type: 'task_started', turn_id: turn }),
      request('plan', 'update_plan', undefined, args), receipt('plan', 'negative receipt'),
      request('goal', 'create_goal', undefined, args), receipt('goal', 'negative receipt'),
      request('send', 'send_message', 'collaboration', args), receipt('send', 'negative receipt'),
      request('native', 'get_goal', undefined, {}), receipt('native', goalOutput('active')),
    ];
    await fixture(t, 'legacy', outer, rows, async ({ entry, owner, detail }) => {
      assert.equal(entry.counts.planEvents, 0);
      for (const [line, name] of [[6, 'functions.update_plan'], [8, 'functions.create_goal'], [10, 'collaboration.send_message']]) {
        const e = owner(line);
        assert.deepEqual([e.toolName, e.kind, e.status], [name, 'other_tool_call', 'completed']);
        assert.deepEqual(refs(e), [line, line + 1]);
        assert.deepEqual((await detail(e)).timelineSections.map(b => b.type), ['code', 'code']);
      }
      assert.equal(owner(12).kind, 'goal');
    });
  }
});

test('unverified catalog snapshots can add conflicts but cannot clear them or let a script bypass them', async t => {
  const embedded = uuid(90);
  const change = (thread_id, tools) => ({ type: 'dynamic_tools_updated', payload: { thread_id, tools } });
  const rows = [
    { type: 'session_meta', payload: { id: embedded, source: 'cli', dynamic_tools: [] } },
    event({ type: 'task_started', turn_id: turn }),
    request('before', 'update_plan', undefined, args), receipt('before'),
    change(embedded, [spec('update_plan'), spec('send-message')]), change(embedded, []),
    request('after', 'update_plan', undefined, args), receipt('after'),
    response({ type: 'custom_tool_call', name: 'exec', call_id: 'script',
      input: 'text(await tools.send_message({target:"worker",message:"fixture"}))' }),
    response({ type: 'custom_tool_call_output', call_id: 'script', output: 'recorded' }),
  ];
  await fixture(t, 'legacy', [], rows, async ({ s, owner, entry }) => {
    assert.equal(entry.counts.planEvents, 1);
    assert.equal(isPlanUpdateEvent(owner(6)), true);
    assert.equal(owner(10).toolName, 'functions.update_plan');
    assert.equal(owner(12).subtype, 'unresolved_declaration');
    assert.equal(s.presentationIndexes.codeModeDeclaredRequests.has(owner(12).id), false);
  });
});

test('a deeper copied header keeps later catalog conflicts from the intermediate thread', async t => {
  const middle = uuid(90), ancestor = uuid(91);
  const header = id => ({ type: 'session_meta', payload: { id, source: 'cli' } });
  const snapshot = thread_id => ({ thread_id, tools: [spec('update_plan')] });
  for (const change of [
    { type: 'dynamic_tools_updated', payload: snapshot(middle) },
    { type: 'compacted', payload: { message: 'summary', resume_metadata: { dynamic_tools: snapshot(middle) } } },
  ]) {
    const rows = [
      header(middle), header(ancestor), event({ type: 'task_started', turn_id: turn }),
      { type: 'dynamic_tools_updated', payload: snapshot(uuid(92)) },
      request('before', 'update_plan', undefined, args), receipt('before'),
      change, { type: 'dynamic_tools_updated', payload: { thread_id: middle, tools: [] } },
      request('after', 'update_plan', undefined, args), receipt('after', 'negative receipt'),
    ];
    await fixture(t, 'legacy', [], rows, async ({ owner, entry, detail }) => {
      assert.equal(isPlanUpdateEvent(owner(8)), true);
      const call = owner(12);
      assert.equal(call.toolName, 'functions.update_plan');
      assert.equal(call.status, 'completed');
      assert.deepEqual(refs(call), [12, 13]);
      assert.deepEqual((await detail(call)).timelineSections.map(s => s.type), ['code', 'code']);
      assert.equal(entry.counts.planEvents, 1);
    });
  }
});

test('complete nested copies preserve verified ancestor goals and count each snapshot only once', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-fork-goal-'));
  const dir = path.join(home, 'sessions');
  await fs.mkdir(dir);
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const header = (thread, parent) => ({ type: 'session_meta', payload: {
    id: thread, cwd: home, source: 'cli', history_mode: 'legacy', forked_from_id: parent,
  } });
  const write = async (thread, rows) => {
    const file = path.join(dir, 'rollout-2026-12-11T12-00-00-' + thread + '.jsonl');
    await fs.writeFile(file, rows.map((row, i) => JSON.stringify({
      timestamp: new Date(1797000000000 + i * 1000).toISOString(), ...row,
    })).join('\n') + '\n');
  };
  const goal = JSON.parse(goalOutput('active')).goal;
  const root = [header(id), event({ type: 'task_started', turn_id: turn }),
    request('create', 'create_goal', 'goals', { objective: goal.objective }), receipt('create', goalOutput('active')),
    event({ type: 'thread_goal_updated', thread_id: id, goal }), event({ type: 'task_complete', turn_id: turn })];
  const tail = i => [event({ type: 'task_started', turn_id: uuid(i) }),
    event({ type: 'user_message', message: 'New task ' + i }), event({ type: 'task_complete', turn_id: uuid(i) })];
  for (const tools of [false, true]) {
    const continuation = tail(5);
    if (tools) {
      const get = request('get', 'get_goal', 'goals', {});
      get.payload.internal_chat_message_metadata_passthrough.turn_id = uuid(5);
      continuation.splice(2, 0, get, receipt('get', goalOutput('active')));
    }
    const middle = [header(child, id), ...root, ...continuation];
    const third = [header(uuid(6), child), ...middle, ...tail(7)];
    // File order and depth must not affect propagation through a message-only continuation.
    await write(uuid(8), [header(uuid(8), uuid(6)), ...third, ...tail(9)]);
    await write(uuid(6), third);
    await write(child, middle);
    await write(id, root);
    for (const build of [codex.buildIndex, codex.__testOnly.buildUncompactedIndexForDetailTests, codex.buildSourceBackedIndex]) {
      let previousIndex;
      for (let i = 0; i < 2; i++) {
        const index = await build({ codexHome: home, repoRoot: home, previousIndex });
        t.after(() => disposeIndexResources(index));
        previousIndex = index;
        const contexts = [child, uuid(6), uuid(8)].map(k => index.sessionsById.get(k).inheritedContext);
        const initial = contexts[0].previewEvents[0];
        assert.equal(initial.kind, 'goal');
        assert.equal(contexts[0].mainEventCount, 1);
        for (const [depth, ctx] of contexts.entries()) {
          assert.equal(ctx.mainEventCount, 1 + depth + Number(tools && depth > 0));
          assert.equal(ctx.previewEvents.length, ctx.mainEventCount);
          assert.deepEqual(ctx.previewEvents[0], initial);
          assert.equal(ctx.previewEvents.filter(e => e.subtype === 'create_goal').length, 1);
          assert.ok(ctx.forkPointTarget.eventId.startsWith(ctx.sourceSessionId + ':'));
        }
      }
    }
  }
});

test('partial and complete forks of one parent share neither a preview tail nor a jump target', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-fork-limit-'));
  const dir = path.join(home, 'sessions');
  await fs.mkdir(dir);
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const header = (thread, parent) => ({ type: 'session_meta', payload: {
    id: thread, cwd: home, source: 'cli', history_mode: 'legacy', forked_from_id: parent,
  } });
  const write = async (thread, rows) => {
    await fs.writeFile(path.join(dir, 'rollout-2026-12-11T12-00-00-' + thread + '.jsonl'),
      rows.map((row, i) => JSON.stringify({ timestamp: new Date(1797000000000 + i * 1000).toISOString(), ...row })).join('\n') + '\n');
  };
  const start = turn_id => event({ type: 'task_started', turn_id });
  const user = message => event({ type: 'user_message', message });
  const root = [header(id), start(uuid(20)), ...Array.from({ length: 15 }, (_, i) => user('Prompt ' + i)),
    event({ type: 'task_complete', turn_id: uuid(20) })];
  const middle = [header(child, id), ...root, start(turn), user('Later task'),
    request('get', 'get_goal', 'goals', {}), receipt('get', goalOutput('active')), event({ type: 'task_complete', turn_id: turn })];
  await write(id, root);
  await write(child, middle);
  await write(uuid(40), [header(uuid(40), child), ...middle.slice(0, 6), start(uuid(41)), user('Short')]);
  await write(uuid(50), [header(uuid(50), child), ...middle, start(uuid(51)), user('Full')]);
  for (const build of [codex.buildIndex, codex.__testOnly.buildUncompactedIndexForDetailTests, codex.buildSourceBackedIndex]) {
    const index = await build({ codexHome: home, repoRoot: home });
    t.after(() => disposeIndexResources(index));
    const partial = index.sessionsById.get(uuid(40)).inheritedContext;
    const full = index.sessionsById.get(uuid(50)).inheritedContext;
    assert.equal(partial.mainEventCount, 3);
    assert.deepEqual(partial.previewEvents.map(e => e.preview), ['Prompt 0', 'Prompt 1', 'Prompt 2']);
    assert.equal(partial.forkPointTarget.layer, 'raw');
    assert.equal(full.mainEventCount, 17);
    assert.equal(full.previewEvents.length, 12);
    assert.equal(full.omittedPreviewEventCount, 5);
    assert.equal(full.previewEvents[0].preview, 'Prompt 5');
    assert.equal(full.forkPointTarget.layer, 'main');
    assert.equal(full.forkPointTarget.eventId, full.previewEvents.at(-1).sourceEventId);
  }
});
