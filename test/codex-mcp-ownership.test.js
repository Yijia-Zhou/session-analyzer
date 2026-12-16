'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const codex = require('../src/codex');
const { materializeSessionForIndex } = require('../src/source-adapters');
const { initializeIndexRevisionState, materializeSessionWithLease } = require('../src/index-revision-lease');
const { disposeProjectQueryStore } = require('../src/project-query-store');

const id = 'aaaaaaaa-0177-4177-8177-aaaaaaaaaaaa';
const turn = 'first';
const call_id = 'one';
const stamp = { internal_chat_message_metadata_passthrough: { turn_id: turn } };
const event = (payload) => ({ type: 'event_msg', payload });
const response = (payload) => ({ type: 'response_item', payload: { call_id, ...stamp, ...payload } });
const request = (fields = {}) => response({ type: 'function_call', namespace: 'mcp__notes', name: 'echo', arguments: '{}', ...fields });
const flat = request({ namespace: 'functions', name: 'mcp__notes__echo' });
const receipt = response({ type: 'function_call_output', status: 'failed', output: 'error text in a receipt' });
const marker = 'only-in-terminal-177';
const invocation = { server: 'notes', tool: 'echo', arguments: {} };
const typed = (item = {}, fields = {}) => event({ type: 'item_completed', thread_id: id, turn_id: turn,
  item: { type: 'McpToolCall', id: call_id, ...invocation, status: 'failed', error: { message: marker }, ...item }, ...fields });
const success = { status: 'completed', error: null, result: { content: [] } };
const legacy = (result = { Err: marker }, fields = {}) => event({ type: 'mcp_tool_call_end', call_id, turn_id: turn, invocation, result, ...fields });

async function fixture(t, rows, mode, fragment) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-mcp-'));
  await fs.mkdir(path.join(home, 'sessions'));
  const records = [{ type: 'session_meta', payload: { id, cwd: home, history_mode: mode } },
    ...(fragment ? [] : [event({ type: 'task_started', turn_id: turn })]), ...rows].map((row, i) => ({
    timestamp: new Date(Date.UTC(2026, 11, 15, 0, 0, i)).toISOString(), ...(mode === 'paginated' ? { ordinal: i } : {}), ...row,
  }));
  const lines = records.map(JSON.stringify);
  await fs.writeFile(path.join(home, 'sessions', 'rollout-' + id + '.jsonl'), lines.join('\n') + '\n');
  const indexes = [];
  t.after(async () => {
    for (const index of indexes) if (index.projectQueryStore) disposeProjectQueryStore(index.projectQueryStore);
    await fs.rm(home, { recursive: true, force: true });
  });
  return { options: { repoRoot: home, codexHome: home }, indexes, lines };
}

const linesOf = e => e.rawRefs.map(r => r.line);
const mcp = (status, ...lines) => ['mcp_call', status, lines];
const returned = mcp('completed', 3, 5);

async function check(t, rows, expected, { mode = 'paginated', name, inspect, fragment = false } = {}) {
  const { options, indexes, lines } = await fixture(t, rows, mode, fragment);
  const start = fragment ? 2 : 3;
  for (const build of [codex.buildIndex, ...(inspect ? [codex.__testOnly.buildUncompactedIndexForDetailTests,
    codex.buildSourceBackedIndex, codex.buildSourceBackedIndex] : [])]) {
    const warm = indexes.length === 3;
    const index = await build({ ...options, previousIndex: warm ? indexes.at(-1) : null });
    indexes.push(index);
    const item = index.sessionsById.get(id);
    let session = item;
    if (warm) {
      assert.equal(index.totals.reusedFileCount, 1);
      let loads = 0;
      const { revisionLease } = initializeIndexRevisionState({ index });
      const get = () => materializeSessionWithLease(revisionLease, item, null, ({ indexRevision, signal }) => {
        loads++;
        return materializeSessionForIndex(index, item, { indexRevision, signal });
      });
      session = await get();
      assert.equal(await get(), session);
      assert.equal(loads, 1);
      assert.equal(revisionLease.materializedSessionOwner.metrics.hits, 1);
    } else if (build === codex.buildSourceBackedIndex) session = await materializeSessionForIndex(index, item);
    const events = session.logicalEvents.filter(e => linesOf(e).some(n => n >= start));
    const main = events.filter(e => e.layer === 'main');
    assert.deepEqual(main.map(e => [e.kind, e.status, linesOf(e)]), expected);
    assert.equal(session.counts.toolCalls, expected.length);
    if (name) assert.equal(main[0].toolName, name);
    const owned = expected.flatMap(e => e[2]);
    const all = rows.map((_, i) => i + start);
    assert.deepEqual(events.flatMap(linesOf).sort((a, b) => a - b), all);
    assert.deepEqual(events.filter(e => e.layer === 'protocol').map(linesOf), all.filter(n => !owned.includes(n)).map(n => [n]));
    if (!inspect) continue;
    for (const [i, raw] of session.rawEvents.entries()) {
      const read = await codex.readIndexedCodexRawRecord(index, session, raw);
      assert.equal(read.raw, lines[i]);
      assert.deepEqual(read.parsed, JSON.parse(lines[i]));
    }
    await inspect(index, session, main[0]);
  }
}

for (const tool of ['echo', 'shell_command', 'spawn_agent', 'get_goal', 'exec_command', 'wait']) {
  const call = request({ name: tool });
  const name = 'mcp__notes__' + tool;
  test('ordinary MCP owns ' + tool + ' independently of native tools and other channels', async t => {
    await check(t, [call, typed({ tool }), receipt], [mcp('failed', 3, 4, 5)], { name });
    await check(t, [call, legacy(undefined, { invocation: { ...invocation, tool } }), receipt],
      [mcp('failed', 3, 4, 5)], { name, mode: 'legacy' });
    await check(t, [call, receipt], [mcp('completed', 3, 4)], { name });
    await check(t, [call], [mcp('incomplete', 3)], { name });
  });
}

for (const [label, result, status] of [
  ['Err', { Err: marker }, 'failed'], ['Ok failure', { Ok: { content: [], isError: true } }, 'failed'],
  ['Ok default', { Ok: { content: [] } }, 'success'], ['Ok explicit', { Ok: { content: [], isError: false } }, 'success'],
  ['invalid flag', { Ok: { content: [], isError: 'false' } }], ['no content', { Ok: {} }],
  ['dual tag', { Ok: { content: [] }, Err: marker }], ['bad error', { Err: {} }], ['no result', null],
]) {
  test('Legacy tagged result ' + label, t => check(t, [request(), legacy(result, { status: 'completed' }), receipt],
    [status ? mcp(status, 3, 4, 5) : returned], { mode: 'legacy' }));
}

for (const [label, end] of [
  ['different arguments', typed({ arguments: { n: 1 } })], ['unexpected null', typed({ arguments: null })],
  ['unexpected environment', typed({ environmentId: 'other' })], ['different thread', typed({}, { thread_id: 'other' })],
  ['different turn', typed({}, { turn_id: 'other' })], ['missing status', typed({ status: undefined, error: null })],
  ['Legacy wrong server', legacy(undefined, { invocation: { ...invocation, server: 'elsewhere' } })],
  ['Legacy wrong args', legacy(undefined, { invocation: { ...invocation, arguments: [] } })],
  ['Legacy cross turn', legacy(undefined, { turn_id: 'other' })],
  ['Legacy foreign thread', legacy(undefined, { thread_id: 'other' })],
]) {
  test('flat and ordinary exclude ' + label, async t => {
    for (const call of [flat, request()]) await check(t, [call, end, receipt], [returned], {
      mode: label.startsWith('Legacy') ? 'legacy' : 'paginated', name: 'mcp__notes__echo',
    });
  });
}

test('ordinary and flat ownership, conflicts and neutral receipts', async t => {
  await check(t, [flat, receipt], [mcp('completed', 3, 4)]);
  await check(t, [flat, typed(success), receipt], [mcp('success', 3, 4, 5)]);
  await check(t, [request(), typed({ ...success, result: { isError: true } })], [mcp('failed', 3, 4)]);
  await check(t, [request(), typed({ status: 'declined', error: null })], [mcp('declined', 3, 4)]);
  await check(t, [request(), typed(), legacy(), receipt], [mcp('failed', 3, 4, 5, 6)]);
  await check(t, [request(), typed(), legacy({ Ok: { content: [] } }), receipt], [mcp('completed', 3, 6)]);
  await check(t, [request(), typed({ server: 'other' }), typed(success), receipt], [mcp('success', 3, 5, 6)]);
  await check(t, [request(), request(), typed(), receipt], [
    ['other_tool_call', 'incomplete', [3]], ['other_tool_call', 'incomplete', [4]],
  ]);
  await check(t, [request({ internal_chat_message_metadata_passthrough: { turn_id: 'other' } }), typed(), receipt],
    [mcp('incomplete', 3)]);
  const dynamic = typed({ type: 'DynamicToolCall', namespace: 'mcp__notes', success: false });
  await check(t, [request(), dynamic, receipt], [['other_tool_call', 'failed', [3, 4, 5]]]);
  await check(t, [request(), dynamic, typed(), receipt], [mcp('completed', 3, 6)]);
  await check(t, [request(), response({ type: 'custom_tool_call', name: 'custom', input: 'text' }),
    typed(), receipt, response({ type: 'custom_tool_call_output', output: 'custom' })],
  [mcp('failed', 3, 5, 6), ['other_tool_call', 'completed', [4, 7]]]);
  await check(t, [request({ namespace: 'functions', name: 'shell_command' }), receipt], [['command', 'failed', [3, 4]]]);
});
async function inspectFailure(index, session, owner, hits = [1, 0, 1]) {
  const search = (layer, status) => codex.getTimeline(index, session, { layer, q: marker, status }).searchEventCount;
  assert.deepEqual(['main', 'protocol', 'raw'].map(layer => search(layer)), hits);
  assert.equal(search('main', 'failed'), hits[0]);
  assert.equal(search('main', 'success'), 0);
  const target = hits[0] ? owner : session.logicalEvents.find(e => linesOf(e).includes(4));
  const detail = await codex.buildHydratedEventDetail(index, session, target.id, target.layer);
  assert.ok(JSON.stringify(detail).includes(marker));
  if (!hits[0]) return;
  const { foldingProfiles, displayStateFromRules } = require('../src/folding');
  for (const profile of foldingProfiles.filter(p => ['narrative', 'debug'].includes(p.id))) {
    assert.equal(displayStateFromRules(owner, profile.rules), 'expanded');
  }
}

test('terminal-only search, filters, folding and exact readback survive compaction and reuse', async t => {
  await check(t, [request(), typed(), receipt], [mcp('failed', 3, 4, 5)], { inspect: inspectFailure });
  await check(t, [flat, legacy(), receipt], [mcp('failed', 3, 4, 5)], { mode: 'legacy', inspect: inspectFailure });
  await check(t, [request(), typed(), typed(success), receipt], [mcp('completed', 3, 6)], {
    inspect: (...args) => inspectFailure(...args, [0, 1, 1]),
  });
});

test('standalone MCP completions retain only their own evidence', async t => {
  await check(t, [typed()], [mcp('failed', 3)]);
  await check(t, [legacy()], [mcp('failed', 3)], { mode: 'legacy' });
  await check(t, [legacy({ Err: marker, Ok: { content: [] } })], [], { mode: 'legacy' });
  await check(t, [typed(), request(), receipt], [mcp('completed', 4, 5)]);
  await check(t, [request({ name: 'shell_command', namespace: 'functions' }), legacy(), receipt],
    [['command', 'failed', [3, 5]]]);
});
const limit = 256 * 1024;
const environmentId = 'synthetic-registration-scope';
const scoped = { namespace: 'mcp__106cd32d0170__notes' };
function sized(bytes, unit = 'x') {
  const q = unit.repeat(Math.floor((bytes - 8) / (Buffer.byteLength(JSON.stringify(unit)) - 2)));
  const value = { q: q + 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify({ q }))) };
  assert.equal(Buffer.byteLength(JSON.stringify(value)), bytes);
  return value;
}
const large = sized(limit + 1);
const encoded = JSON.stringify(large);
const over = request({ arguments: encoded });
const omitted = typed({ arguments: null });

for (const [label, unit] of [['ASCII', 'x'], ['UTF-8', '界😀'], ['escaped', '\n"\\\u0000']]) {
  for (const delta of [-1, 0, 1]) test('compact MCP bytes ' + label + ' ' + (limit + delta), async t => {
    const text = JSON.stringify(sized(limit + delta, unit));
    for (const registration of [{}, scoped, { name: 'mcp__notes__echo', namespace: 'functions' }]) {
      const end = typed({ arguments: null, ...(registration === scoped ? { environmentId } : {}) });
      await check(t, [request({ ...registration, arguments: text }), end, receipt],
        [delta > 0 ? mcp('failed', 3, 4, 5) : registration === scoped ? ['other_tool_call', 'completed', [3, 5]] : returned]);
    }
  });
}

test('only a unique Paginated typed omission can inherit the request identity', async t => {
  await check(t, [over, typed({ arguments: large }), receipt], [mcp('failed', 3, 4, 5)]);
  await check(t, [over, omitted], [mcp('failed', 3, 4)]);
  await check(t, [over, typed({ ...success, arguments: null }), receipt], [mcp('success', 3, 4, 5)]);
  await check(t, [over, omitted, typed({ ...success, arguments: large }), receipt],
    [mcp('completed', 3, 6)], { inspect: (...args) => inspectFailure(...args, [0, 1, 1]) });
  await check(t, [over, omitted, omitted, receipt], [mcp('completed', 3, 6)]);
  await check(t, [over, over, omitted, receipt], [['other_tool_call', 'incomplete', [3]], ['other_tool_call', 'incomplete', [4]]]);
  await check(t, [omitted, over, receipt], [mcp('completed', 4, 5)]);
  await check(t, [omitted], [mcp('failed', 3)]);
  await check(t, [over, omitted, receipt], [returned], { mode: 'legacy' });
  await check(t, [over, legacy(undefined, { invocation: { ...invocation, arguments: null } }), receipt], [returned], { mode: 'legacy' });
  await check(t, [over, typed({ type: 'DynamicToolCall', namespace: 'mcp__notes', arguments: null }), receipt], [returned]);
  for (const end of [typed({ arguments: null, server: 'other' }), typed({ arguments: null, tool: 'other' }),
    typed({ arguments: null, environmentId }), typed({ arguments: null }, { turn_id: 'other' }),
    typed({ arguments: null }, { thread_id: 'other' }), typed({ arguments: null }, { turn_id: undefined })]) {
    await check(t, [over, end, receipt], [returned]);
  }
  await check(t, [request({ ...scoped, arguments: encoded }), typed({ arguments: null, environmentId: 'wrong' }), receipt],
    [['other_tool_call', 'completed', [3, 5]]]);
  const boundary = event({ type: 'task_complete', turn_id: turn });
  await check(t, [over, boundary, omitted, receipt], [mcp('incomplete', 3)]);
  await check(t, [over, omitted, boundary, receipt], [mcp('failed', 3, 4)]);
});

test('argument size proof rejects lossy and unbounded inputs', async t => {
  for (const text of [' '.repeat(limit) + '{}', '{"q":"' + '\\u0061'.repeat(50000) + '"}',
    encoded.slice(0, -1) + ',"q":"small"}', '{"q":0,' + encoded.slice(1), encoded.slice(0, -1) + ',"n":9007199254740993}',
    encoded.slice(0, -1) + ',"n":1.0}', encoded.slice(0, -1) + ',"n":1e1}', encoded.slice(0, -1) + ',"n":-0}',
    encoded.slice(0, -1) + ',"q2":"\\ud800"}', encoded.slice(0, -1) + ',"img":"data:image/png;base64,AAAA"}',
    '['.repeat(150) + encoded + ']'.repeat(150), JSON.stringify('x'.repeat(1024 * 1024)), 'broken', 123]) {
    await check(t, [request({ arguments: text }), omitted, receipt], [returned]);
  }
});

test('MCP detail distinguishes the request from an omitted argument in both locales', async t => {
  async function inspect(index, session, owner) {
    await inspectFailure(index, session, owner);
    for (const locale of ['en', 'zh-CN']) {
      const detail = await codex.buildHydratedEventDetail(index, session, owner.id, owner.layer, { locale });
      for (const sections of [detail.timelineSections, detail.inspectorSections]) {
        const notice = sections.find(s => s.type === 'notice' && s.text.includes('262144'));
        assert.ok(notice);
        assert.match(notice.text, locale === 'en' ? /request.*null| null.*request/ : /请求.*null|null.*请求/);
      }
    }
  }
  await check(t, [over, omitted, receipt], [mcp('failed', 3, 4, 5)], { inspect });
  await check(t, [request({ ...scoped, arguments: encoded }), typed({ arguments: null, environmentId })],
    [mcp('failed', 3, 4)], { inspect });
  for (const [args, end] of [['null', omitted], ['{}', typed({ arguments: undefined })], [encoded, typed({ arguments: large })]]) {
    await check(t, [request({ arguments: args }), end], [mcp('failed', 3, 4)], {
      inspect: async (index, session, owner) => {
        const detail = await codex.buildHydratedEventDetail(index, session, owner.id, owner.layer);
        assert.equal(detail.timelineSections.some(s => s.type === 'notice' && s.text.includes('262144')), false);
      },
    });
  }
});
test('explicit mismatch cannot suppress an independent failure or prove omission', async t => {
  await check(t, [request(), typed({ ...success, arguments: null }), typed(), receipt], [mcp('failed', 3, 5, 6)]);
  await check(t, [request({ arguments: undefined }), omitted, receipt], [returned]);
  await check(t, [request({ arguments: ' '.repeat(limit) + '{}' }), typed({ ...success, arguments: null }), typed(), receipt],
    [mcp('failed', 3, 5, 6)]);
  await check(t, [over, typed({ arguments: null, server: 'other' }), omitted, receipt], [mcp('failed', 3, 5, 6)]);
  await check(t, [over, omitted, typed({ ...success, arguments: null, environmentId }), receipt], [mcp('failed', 3, 4, 6)]);
  const error = { message: 'first\n... MCP error truncated for persistence ...\nlast' };
  await check(t, [request(), typed({ error }), receipt], [mcp('failed', 3, 4, 5)]);
  const result = { content: [{ type: 'text', text: 'start…500 chars truncated…end' }], isError: true };
  await check(t, [request(), typed({ ...success, result }), receipt], [mcp('failed', 3, 4, 5)]);
});
test('orphans cannot acquire an outcome or a receipt by ID alone', async t => {
  const bare = (result, fields) => legacy(result, { invocation: undefined, ...fields });
  await check(t, [bare({ Err: marker })], [mcp('failed', 3)]);
  await check(t, [bare(null)], []);
  await check(t, [bare({ Ok: { content: [] }, Err: marker })], []);
  await check(t, [typed({ ...success, result: { isError: 'true' } })], []);
  await check(t, [typed(success), receipt], [mcp('success', 3)]);
  await check(t, [typed(success), response({ type: 'custom_tool_call_output', status: 'failed', output: 'other' })],
    [mcp('success', 3)]);
  await check(t, [typed(), legacy({ Ok: { content: [] } }), receipt], []);
  await check(t, [bare(null, { tool_name: 'imported', status: 'failed' })], [mcp('failed', 3)]);
  await check(t, [bare([{ type: 'text', text: 'imported' }], { tool_name: 'imported', status: 'success' })],
    [mcp('success', 3)]);
  await check(t, [request(), legacy({ content: [] }, { status: 'completed' }), receipt], [returned], { mode: 'legacy' });
});
test('dynamic transport disputes either MCP format on the same registration only', async t => {
  for (const registration of [{ namespace: 'mcp__notes' }, scoped]) {
    const env = registration === scoped;
    const call = request(registration);
    const dynamic = event({ type: 'dynamic_tool_call_request', call_id, ...registration, tool: 'echo', turnId: turn, arguments: {} });
    const end = legacy({ Ok: { content: [] } }, { invocation: { ...invocation, ...(env ? { environment_id: environmentId } : {}) } });
    const same = typed({ ...success, ...(env ? { environmentId } : {}) });
    const partial = typed({ tool: undefined, ...(env ? { environmentId } : {}) });
    const neutral = lines => [[env ? 'other_tool_call' : 'mcp_call', 'completed', lines]];
    await check(t, [call, dynamic, end, receipt], neutral([3, 6]));
    await check(t, [call, dynamic, same, end, receipt], neutral([3, 7]));
    await check(t, [call, partial, end, receipt], neutral([3, 6]));
    for (const foreign of [{ turnId: 'other' }, { namespace: 'foreign' }]) {
      await check(t, [call, event({ ...dynamic.payload, ...foreign }), end, receipt], [mcp('success', 3, 5, 6)]);
    }
  }
});
test('foreign partials cannot suppress the local typed failure', async t => {
  for (const partial of [{ tool: undefined }, { status: undefined }]) {
    await check(t, [request(), typed({ arguments: null, ...partial }), typed(), receipt], [mcp('failed', 3, 5, 6)]);
  }
  await check(t, [request(scoped), omitted, typed({ environmentId }), receipt], [mcp('failed', 3, 5, 6)]);
  for (const call of [request(), request({ turn_id: turn }),
    request({ turn_id: turn, internal_chat_message_metadata_passthrough: undefined })]) {
    await check(t, [call, typed({ server: 'other' }, { turn_id: 'foreign' }), typed(), receipt],
      [mcp('failed', 2, 4, 5)], { fragment: true });
  }
});
test('unsupported namespace spellings exclude native dispatch without guessing a registration', async t => {
  for (const namespace of ['mcp__notes.app', 'mcp__' + 'x'.repeat(128)]) {
    await check(t, [request({ name: 'shell_command', namespace }), typed({ server: 'notes_app', tool: 'shell_command' }), receipt],
      [returned], { name: namespace + '__shell_command' });
  }
});
test('standalone imports keep MCP classification and require ordered matching lifecycle evidence', async t => {
  for (const tool_name of ['shell_command', 'spawn_agent', 'get_goal', 'apply_patch', 'js_repl']) {
    const imported = legacy(undefined, { tool_name, invocation: undefined });
    await check(t, [imported], [mcp('failed', 3)]);
  }
  const begin = fields => event({ type: 'mcp_tool_call_begin', call_id, turn_id: turn, invocation: { ...invocation, ...fields } });
  await check(t, [begin(), legacy()], [mcp('failed', 3, 4)]);
  await check(t, [begin(), typed(success)], [mcp('success', 3, 4)]);
  await check(t, [legacy(), begin()], [mcp('failed', 3)]);
  for (const fields of [{ tool: 'other' }, { server: 'other' }, { environment_id: environmentId }, { arguments: { n: 1 } }]) {
    await check(t, [begin(fields), legacy()], [mcp('failed', 4)]);
    await check(t, [begin(fields), typed(success)], [mcp('success', 4)]);
  }
});

test('a missing request argument permits one MCP end and corroborated mirrors', async t => {
  const call = request({ arguments: undefined });
  const ok = args => typed({ ...success, arguments: args });
  const mirror = args => legacy({ Ok: { content: [] } }, { invocation: { ...invocation, arguments: args } });
  const joined = [mcp('success', 3, 4, 5, 6)];
  await check(t, [request({ ...scoped, arguments: undefined }), typed({ environmentId, arguments: { n: 1 } }),
    legacy(undefined, { invocation: { ...invocation, environment_id: environmentId, arguments: { n: 2 } } })],
    [['other_tool_call', 'incomplete', [3]]]);
  await check(t, [call, ok({ n: 1 }), receipt], [mcp('success', 3, 4, 5)]);
  await check(t, [call, mirror({ n: 1 }), receipt], [mcp('success', 3, 4, 5)]);
  await check(t, [call, ok({ n: 1 }), mirror(undefined), receipt], joined);
  await check(t, [call, mirror({ n: 1 }), ok(undefined), receipt], joined);
  await check(t, [call, ok({ a: 1, b: [null] }), mirror({ b: [null], a: 1 }), receipt], joined);
  // A proven Paginated omission is compatible with the original arguments on a Legacy mirror.
  await check(t, [over, typed({ ...success, arguments: null }), mirror(large), receipt], joined);
  for (const ends of [[ok({ n: 1 }), mirror({ n: 2 })], [mirror({ n: 2 }), ok({ n: 1 })]]) {
    await check(t, [call, ...ends, receipt], [mcp('completed', 3, 6)]);
  }
});

test('MCP mirrors compare physical integers and images within the existing identity budget', async t => {
  const wide = JSON.rawJSON('9007199254740993');
  const image = 'data:image/png;base64,AAAA';
  for (const [a, b, match, padding] of [
    [wide, wide, true], [wide, JSON.rawJSON('9007199254740992'), false],
    [image, image, true], [image, 'data:image/png;base64,BBBB', false],
    [image, image, false, 'x'.repeat(64 * 1024)], [wide, wide, false, 'x'.repeat(64 * 1024)],
  ]) {
    const end = legacy(undefined, { invocation: { ...invocation, arguments: { value: b } }, padding });
    await check(t, [request({ arguments: undefined }), typed({ arguments: { value: a } }), end, receipt],
      [match ? mcp('failed', 3, 4, 5, 6) : mcp('completed', 3, 6)]);
  }
});

test('Legacy and typed dynamic ends use the same MCP competition evidence', async t => {
  for (const registration of [{ namespace: 'mcp__notes' }, scoped]) {
    const { namespace } = registration;
    const call = request(registration);
    const failure = fields => typed({ ...(registration === scoped ? { environmentId } : {}), ...fields });
    const neutral = [[registration === scoped ? 'other_tool_call' : 'mcp_call', 'completed', [3, 6]]];
    const dynamic = [
      event({ type: 'dynamic_tool_call_end', call_id, turn_id: turn, tool_name: namespace + '.echo', arguments: {}, success: true }),
      typed({ type: 'DynamicToolCall', namespace, status: 'completed', success: true, error: null }),
    ];
    for (const end of dynamic) {
      await check(t, [call, end, receipt], [['other_tool_call', 'success', [3, 4, 5]]]);
      await check(t, [call, end, failure({ server: 'other' }), receipt], [['other_tool_call', 'success', [3, 4, 6]]]);
      await check(t, [call, end, failure({}), receipt], neutral);
      const partial = failure({ tool: undefined });
      await check(t, [call, end, partial, receipt], neutral);
      await check(t, [call, partial, end, receipt], neutral);
    }
    await check(t, [call, ...dynamic, receipt], [['other_tool_call', 'success', [3, 4, 5, 6]]]);
  }
});

test('independent MCP failures survive a detached receipt and explicit foreign thread', async t => {
  const complete = event({ type: 'task_complete', turn_id: turn });
  const alone = [mcp('failed', 3)];
  await check(t, [typed(), typed(success)], []);
  await check(t, [typed(), typed({ ...success, tool: undefined })], []);
  await check(t, [legacy(), complete, receipt], alone);
  await check(t, [typed(), complete, receipt], alone, { inspect: inspectFailure });
  const foreign = typed(success, { thread_id: 'elsewhere' });
  await check(t, [typed(), foreign], alone, { inspect: inspectFailure });
  await check(t, [foreign, typed(), receipt], [mcp('failed', 4)]);
  await check(t, [typed(), legacy({ Ok: { content: [] } }, { thread_id: 'elsewhere' })], alone);
});
test('a dynamic end without a request can only compete in the local thread', async t => {
  const dynamic = event({ type: 'dynamic_tool_call_end', call_id, turn_id: turn, tool_name: 'mcp__notes.echo',
    arguments: {}, success: true });
  const foreign = event({ ...dynamic.payload, thread_id: 'elsewhere' });
  await check(t, [typed(), foreign, receipt], [mcp('failed', 3)], { inspect: inspectFailure });
  await check(t, [typed(), dynamic, receipt], []);
  await check(t, [typed(), typed({ type: 'DynamicToolCall', namespace: 'mcp__notes', ...success, success: true }), receipt], []);
});
test('an MCP begin must precede and agree with its confirmed terminal', async t => {
  const call = request({ arguments: undefined });
  const begin = event({ type: 'mcp_tool_call_begin', call_id, turn_id: turn,
    invocation: { ...invocation, arguments: { n: 1 } } });
  const end = args => legacy({ Ok: { content: [] } }, { invocation: { ...invocation, arguments: args } });
  await check(t, [call, begin, end({ n: 1 }), receipt], [mcp('success', 3, 4, 5, 6)]);
  await check(t, [call, begin, end({ n: 2 }), receipt], [mcp('success', 3, 5, 6)]);
  await check(t, [call, begin, typed({ arguments: { n: 2 } }), receipt], [mcp('failed', 3, 5, 6)]);
  await check(t, [request(), legacy(), event({ ...begin.payload, invocation }), receipt], [mcp('failed', 3, 4, 6)]);
});
