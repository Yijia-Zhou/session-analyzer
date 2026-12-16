'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const codex = require('../src/codex');
const { materializeSessionForIndex } = require('../src/source-adapters');
const { initializeIndexRevisionState, materializeSessionWithLease } = require('../src/index-revision-lease');
const { disposeIndexResources } = require('../src/index-resources');
const { projectTrajectoryEvents, buildTrajectoryNarrativeFromProjected } = require('../src/browser/trajectory-presentation');

// Synthetic rows based on 0.176.0 and 0.177.4 app-server writes in both history modes.
const uuid = n => '019b89aa-aaaa-7aaa-8aaa-' + String(n).padStart(12, '0');
const id = uuid(1), turn = uuid(2), next = uuid(3);
const prompt = { name: 'automation_run', namespace: 'agent', output: 'scheduled-marker' };
const event = (type, turn_id, extra) => ({ type: 'event_msg', payload: { type, turn_id, ...extra } });
const start = event('task_started', turn);
const advance = [event('task_complete', turn), event('task_started', next)];
const delta = (n, fields, metadata) => ({
  type: 'response_item', metadata: { additional_context_tool_output: true, ...metadata },
  payload: { type: 'function_call_output', id: 'fco_' + uuid(n), ...prompt, ...fields },
});
const typed = (n, fields, turnId = turn, thread_id = id) => event('item_completed', turnId, {
  thread_id, item: { type: 'FunctionCallOutput', id: uuid(n), ...prompt, ...fields },
});
const state = (rows, full = false) => ({ type: 'world_state', payload: { full, state: {
  additional_context: Object.fromEntries(Object.entries(rows).map(([key, row]) => [key, row && ['a'.repeat(40), row.payload.id]])),
} } });
const input = delta(4, { internal_chat_message_metadata_passthrough: { turn_id: turn } }, { client_authored: false });
const patch = state({ automation_run: input });
const completed = typed(5);
const lines = e => e.rawRefs.map(r => r.line);
const inputs = session => session.logicalEvents.filter(e => e.kind === 'external_tool_input');

async function fixture(t, mode = 'paginated') {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-automation-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dir = path.join(home, 'sessions');
  await fs.mkdir(dir);
  const header = (thread, fields) => ({ type: 'session_meta', payload: { id: thread, cwd: home, history_mode: mode, ...fields } });
  const file = (thread, suffix = '') => path.join(dir, 'rollout-2026-12-16T01-00-00-' + thread + suffix + '.jsonl');
  const encode = (rows, offset = 0) => rows.map((row, i) => JSON.stringify({
    timestamp: new Date(1790000000000 + (i + offset) * 1000).toISOString(),
    ...(mode === 'paginated' && { ordinal: i + offset }), ...row,
  }) + '\n').join('');
  return { header, file, encode, options: { codexHome: home, repoRoot: home } };
}

test('appending a scheduled mirror preserves its owner, refreshes Detail and keeps the next identical delivery', async t => {
  const { file, header, encode, options } = await fixture(t);
  let previousIndex;
  const rows = [];
  async function append(batch, expected) {
    await fs.appendFile(file(id), encode(batch, rows.length));
    rows.push(...batch);
    const index = await codex.buildSourceBackedIndex({ ...options, previousIndex });
    t.after(() => disposeIndexResources(index));
    previousIndex = index;
    const entry = index.sessionsById.get(id);
    const { revisionLease } = initializeIndexRevisionState({ index });
    const load = () => materializeSessionWithLease(revisionLease, entry, null, ({ indexRevision, signal }) =>
      materializeSessionForIndex(index, entry, { indexRevision, signal }));
    const session = await load();
    assert.equal(await load(), session);
    assert.equal(revisionLease.materializedSessionOwner.metrics.hits, 1);
    assert.deepEqual(inputs(session).map(lines), expected);
    const [owner] = inputs(session);
    assert.equal(owner.id, id + ':logical:external:3');
    assert.equal(owner.role, 'tool');
    assert.equal(owner.status, '');
    assert.deepEqual(owner.channels, expected[0].map(n => rows[n - 1].type));
    for (const key of ['messages', 'toolCalls', 'failedCommands']) assert.equal(entry.counts[key], 0);
    const detail = await codex.buildHydratedEventDetail(index, session, owner.id, 'main');
    assert.equal(owner.turnId, expected[0].length === 2 ? turn : '');
    assert.equal(detail.meta.turnId, owner.turnId);
    assert.deepEqual(lines(detail), expected[0]);
    assert.equal(JSON.stringify(detail.timelineSections).split(prompt.output).length, 2);
    const q = prompt.output;
    assert.equal((await codex.filterSessions(index, { layer: 'main', q })).matchingEventTotal, expected.length);
    assert.deepEqual(['main', 'protocol', 'raw'].map(layer =>
      codex.getTimeline(index, session, { layer, q }).searchEventCount), [expected.length, 0, expected.flat().length]);
    for (const ref of owner.rawRefs) {
      const raw = session.rawEvents.find(r => r.rawId === ref.rawId);
      assert.deepEqual((await codex.readIndexedCodexRawRecord(index, session, raw)).parsed.payload, rows[ref.line - 1].payload);
    }
  }
  await append([header(id), start, input], [[3]]);
  await append([patch, completed], [[3, 5]]);
  await append([...advance, typed(6, {}, next)], [[3, 5], [8]]);
});

test('a merge patch may remove an unrelated source while updating the scheduled prompt', async t => {
  const { file, header, encode, options } = await fixture(t);
  const tabs = delta(8, { name: 'browser_tabs', output: 'tabs' });
  const changed = { output: 'changed ' + prompt.output };
  const update = delta(9, changed);
  const rows = [header(id), start, input, tabs, state({ automation_run: input, browser_tabs: tabs }),
    completed, ...advance, update, state({ browser_tabs: null, automation_run: update }), typed(10, changed, next)];
  await fs.writeFile(file(id), encode(rows));
  const index = await codex.buildIndex(options);
  t.after(() => disposeIndexResources(index));
  const session = index.sessionsById.get(id);
  assert.deepEqual(inputs(session).map(lines), [[3, 6], [4], [9, 11]]);
  assert.deepEqual(inputs(session).map(e => e.turnId), [turn, '', next]);
  assert.equal(codex.getTimeline(index, session, { layer: 'main', q: prompt.output }).searchEventCount, 2);
});

test('an intervening Application message needs matching provenance and keeps its own Protocol event', async t => {
  const { file, header, encode, options } = await fixture(t);
  const stamp = { content_item_kinds: ['additional_content.workspace'],
    content_item_metadata: [{ provenance: { type: 'harness', hook: false } }] };
  const app = { type: 'response_item', payload: {
    type: 'message', id: 'msg_' + uuid(11), role: 'developer',
    content: [{ type: 'input_text', text: '<workspace>context</workspace>' }],
    internal_chat_message_metadata_passthrough: stamp,
  } };
  const change = (fields, extra) => ({ ...app, payload: { ...app.payload, ...fields,
    ...(extra && { internal_chat_message_metadata_passthrough: { ...stamp, ...extra } }) } });
  const mapped = state({ automation_run: input, workspace: app });
  for (const [name, msg, world] of [
    ['missing mapping', app, patch],
    ['different key', app, state({ automation_run: input, other: app })],
    ['different id', change({ id: 'msg_' + uuid(12) }), mapped],
    ['user', change({ role: 'user' }), mapped],
    ['text only', change({ internal_chat_message_metadata_passthrough: undefined }), mapped],
    ['wrong turn', change({}, { turn_id: next }), mapped],
    ['hook', change({}, { content_item_metadata: [{ provenance: { type: 'harness', hook: true } }] }), mapped],
    ['foreign provenance', change({}, { content_item_metadata: [{ provenance: { type: 'user', hook: false } }] }), mapped],
    ['unrelated body', change({ content: [{ type: 'input_text', text: 'other' }] }), mapped],
    ['matched', app, mapped],
  ]) {
    await fs.writeFile(file(id), encode([header(id), start, input, msg, world, completed]));
    const index = await codex.buildIndex(options);
    try {
      const session = index.sessionsById.get(id);
      assert.deepEqual(inputs(session).map(lines), name === 'matched' ? [[3, 6]] : [[3], [6]], name);
      if (name === 'matched') assert.deepEqual(session.logicalEvents.filter(e =>
        e.layer === 'protocol' && lines(e)[0] >= 4).map(lines), [[4], [5]]);
    } finally {
      await disposeIndexResources(index);
    }
  }
});

test('verified completions supply turn IDs before replies in Timeline, Detail and Trajectory', async t => {
  const { file, header, encode, options } = await fixture(t);
  const reply = (n, turnId) => event('item_completed', turnId, { thread_id: id,
    item: { type: 'AgentMessage', id: uuid(n), content: [{ type: 'Text', text: 'Done' }] } });
  const unstamped = delta(9);
  await fs.writeFile(file(id), encode([header(id), start, input, patch, completed, reply(6, turn),
    ...advance, unstamped, state({ automation_run: unstamped }), typed(10, {}, next), reply(11, next)]));
  const index = await codex.buildSourceBackedIndex(options);
  t.after(() => disposeIndexResources(index));
  const session = await materializeSessionForIndex(index, index.sessionsById.get(id));
  const timeline = codex.getTimeline(index, session, { layer: 'main' }).events;
  assert.deepEqual(inputs(session).map(lines), [[3, 5], [9, 11]]);
  assert.deepEqual(inputs(session).map(e => e.turnId), [turn, next]);
  for (const owner of inputs(session)) {
    assert.equal(timeline.find(e => e.id === owner.id).turnId, owner.turnId);
    const detail = await codex.buildHydratedEventDetail(index, session, owner.id, 'main');
    assert.equal(detail.meta.turnId, owner.turnId);
  }
  const narrative = buildTrajectoryNarrativeFromProjected(projectTrajectoryEvents(timeline));
  assert.deepEqual(narrative.filter(item => item.kind === 'turn-boundary').map(item =>
    timeline[item.sequenceIndex].id), inputs(session).map(e => e.id));
});

test('only the source key identifies an automation delta, including a changed peer with the same name and text', async t => {
  const alias = delta(7);
  const tabs = delta(8, { name: 'browser_tabs' });
  for (const mode of ['legacy', 'paginated']) {
    const { file, header, encode, options } = await fixture(t, mode);
    const second = mode === 'legacy' ? state({ other_source: alias }) : state({ automation_run: input, other_source: alias }, true);
    await fs.writeFile(file(id), encode([header(id), start, input, tabs, state({ automation_run: input, browser_tabs: tabs }),
      completed, ...advance, alias, second, typed(9, {}, next)]));
    for (const build of [codex.buildIndex, codex.__testOnly.buildUncompactedIndexForDetailTests, codex.buildSourceBackedIndex]) {
      const index = await build(options);
      t.after(() => disposeIndexResources(index));
      const entry = index.sessionsById.get(id);
      const session = entry.logicalEvents ? entry : await materializeSessionForIndex(index, entry);
      assert.deepEqual(inputs(session).map(lines), [[3, 6], [4], [9], [11]]);
      assert.deepEqual(session.logicalEvents.filter(e => e.layer === 'protocol' && [5, 10].includes(lines(e)[0])).map(lines), [[5], [10]]);
    }
  }
});

test('scheduled ownership needs one ordered batch, original identities, matching stamps and exact text', async t => {
  const { file, header, encode, options } = await fixture(t);
  const long = 'x'.repeat(17000);
  const opaque = '[embedded image payload externalized; open raw refs for source]';
  const pair = (fields, item = fields, metadata) => [delta(4, fields, metadata), patch, typed(5, item)];
  const split = [[3], [5]];
  const removal = state({ automation_run: input, browser_tabs: null });
  const cases = [
    ['snapshot with deletion', [input, state({ automation_run: input, browser_tabs: null }, true), completed], split],
    ['deleted target', [input, state({ automation_run: null }), completed], split],
    ['deleted peer still present', [input, delta(8, { name: 'browser_tabs' }), removal, completed], [[3], [4], [6]]],
    ['duplicate id and deletion', [input, state({ automation_run: input, other: input, browser_tabs: null }), completed], split],
    ['long', pair({ output: long }), [[3, 5]]],
    ['only typed', [completed], [[3]]],
    ['same id', [input, typed(7, { id: input.payload.id })], [[3, 4]]],
    ['different tail', pair({ output: long }, { output: long + ' ' }), split],
    ['media', pair({ output: opaque }), split],
    ['structured', pair({ output: [{ type: 'input_text', text: 'same' }] }), split],
    ['client', pair({}, {}, { client_authored: true }), split],
    ['flag', pair({}, {}, { additional_context_tool_output: 1 }), split],
    ['client alias', pair({}, {}, { clientAuthored: true }), split],
    ['projected call alias', pair({}, { callId: 'call' }), [[3]]],
    ['receipt alias', pair({ callId: 'call' }, {}), [[5]]],
    ['invalid completion id', pair({}, { id: 'other' }), split],
    ['response-shaped completion id', pair({}, { id: uuid(4) }), split],
    ['nested stamp', pair({ internal_chat_message_metadata_passthrough: { turn_id: next } }, {}), split],
    ['typed stamp', pair({}, { turn_id: next }), split],
    ['typed receipt', pair({}, { call_id: 'call' }), split],
    ['receipt', pair({ call_id: 'call' }, {}), [[5]]],
    ['missing key', [input, { type: 'world_state', payload: {} }, completed], split],
    ['missing payload', [input, { type: 'world_state' }, completed], split],
    ['alias', [input, state({ automation_run: input, other_source: input }), completed], split],
    ['old id', [input, state({ automation_run: delta(7) }), completed], split],
    ['foreign', [input, patch, typed(5, {}, turn, uuid(10))], [[3]]],
    ['same id wins', [input, patch, completed, typed(7, { id: input.payload.id })], [[3, 6], [5]]],
    ['another completion', [input, patch, completed, typed(7)], [[3], [5], [6]]],
    ['duplicate completion identity', [input, patch, completed, typed(7), typed(7)], split],
    ['reused response id', [input, patch, completed, ...advance, input], [[3], [5], [8]]],
    ['another delta', [delta(7), input, patch, completed], [[3], [4], [6]]],
    ['reversed', [completed, input, patch], [[3], [4]]],
    ['abort', [input, patch, event('turn_aborted', turn), completed], [[3], [6]]],
    ['turn reuse', [input, patch, event('task_complete', turn), start, completed], [[3], [7]]],
    ['redacted turn', [event('task_started', opaque), delta(4), patch, typed(5, {}, opaque)], [[4], [6]]],
    ['blank turn', [event('task_started', ' '), delta(4), patch, typed(5, {}, ' ')], [[4], [6]]],
    ['false start', [event('task_complete', turn), { ...start, type: 'response_item' }, input, patch, completed], [[5], [7]]],
    ['intervening input', [input, event('user_message', turn, { message: 'unrelated' }), patch, completed], [[3], [6]]],
    ['ordinal gap', [input, { ...patch, ordinal: 30 }, completed], split],
    ['intervening side boundary', [input, { type: 'response_item', payload: { type: 'message', role: 'user',
      content: [{ type: 'input_text', text: 'Side conversation boundary.\n\nOriginal context.' }] } }, patch, completed], [[3], [6]]],
  ];
  for (const [name, rows, expected] of cases) {
    await fs.writeFile(file(id), encode([header(id), start, ...rows]));
    const index = await codex.buildIndex(options);
    try {
      const visible = inputs(index.sessionsById.get(id));
      assert.deepEqual(visible.map(lines), expected, name);
      if (name === 'same id' || name === 'same id wins') assert.equal(visible[0].turnId, '');
    } finally {
      await disposeIndexResources(index);
    }
  }
});

test('a copied fork prefix cannot own a continuation, and a replacement rollout cannot complete an old batch', async t => {
  for (const mode of ['legacy', 'paginated']) {
    const { file, header, encode, options } = await fixture(t, mode);
    const child = uuid(10);
    const prefix = encode([header(id), start, input, patch]);
    await fs.writeFile(file(id), prefix);
    if (mode === 'legacy') {
      await fs.writeFile(file(child), encode([header(child, { forked_from_id: id })]) + prefix + encode([typed(5, {}, turn, child)], 5));
    } else {
      const replacement = file(id, '_' + child);
      const history_base = { thread_id: id, end_ordinal_exclusive: 4, end_byte_offset: Buffer.byteLength(prefix) };
      await fs.writeFile(replacement, encode([header(id, { history_base }), completed], 4));
      options.currentRolloutPathsForTests = new Map([[id, replacement]]);
    }
    const index = await codex.buildSourceBackedIndex(options);
    t.after(() => disposeIndexResources(index));
    const entry = index.sessionsById.get(mode === 'legacy' ? child : id);
    const session = await materializeSessionForIndex(index, entry);
    if (mode === 'legacy') {
      assert.equal(entry.forkStorageMode, 'materialized');
      assert.deepEqual(inputs(session).map(lines), [[6]]);
    } else {
      assert.deepEqual(inputs(session).map(lines), [[3], [2]]);
    }
  }
});
