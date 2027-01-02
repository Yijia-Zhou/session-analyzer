'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const i18n = require('../src/shared/i18n');
const {
  identityPart,
  antigravityRawRef,
  sanitizeAntigravityValue,
  iso,
  classifyAntigravityTool,
  decodeCompactArgs,
  makeAntigravitySession,
} = require('../src/antigravity-logical');
const { buildAntigravityEventDetail } = require('../src/antigravity-detail');
const {
  validateCanonicalLogicalEventShape,
  validateCanonicalRawEventShape,
  validateCanonicalSessionShape,
} = require('../src/canonical-contract');

function makeDoc(rows, { conversationId = 'conv-1', transcriptVariant = 'full' } = {}) {
  const lines = rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row)));
  const parsedRows = lines.map((raw, index) => {
    let parsed = null;
    let parseError = '';
    try {
      parsed = JSON.parse(raw);
    } catch {
      parseError = 'Malformed JSON';
    }
    return { line: index + 1, raw, parsed, parseError };
  });
  const text = lines.join('\n') + '\n';
  return {
    lines,
    rows: parsedRows,
    acceptedBytes: Buffer.byteLength(text, 'utf8'),
    digest: '0'.repeat(64),
    torn: false,
    fileIdentity: { device: '1', inode: '2' },
    id: conversationId,
    conversationId,
    transcriptVariant,
  };
}

const SOURCE_FILE = 'conv-1/.system_generated/logs/transcript_full.jsonl';
const COMPACT_SOURCE_FILE = 'conv-1/.system_generated/logs/transcript.jsonl';

function detailReader(t, doc, session) {
  t.mock.method(require('../src/antigravity'), 'snapshotForSession', async () => doc);
  return (event, locale = 'en') => buildAntigravityEventDetail({}, session, event.id, event.layer, { locale });
}

test('helpers encode identity, raw refs, timestamps, and tool classifications', () => {
  assert.equal(identityPart('a/b:c-1_2'), 'a%002fb%003ac-1_2');
  assert.equal(iso('2026-12-27T10:00:00Z'), '2026-12-27T10:00:00.000Z');
  assert.equal(iso('not-a-date'), '');
  assert.equal(iso(null), '');

  const expected = [
    ['run_command', 'command'],
    ['read_file', 'read'],
    ['view_file', 'read'],
    ['view_file_outline', 'read'],
    ['view_code_item', 'read'],
    ['list_dir', 'read'],
    ['edit_file', 'patch'],
    ['write_file', 'patch'],
    ['write_to_file', 'patch'],
    ['replace_file_content', 'patch'],
    ['multi_replace_file_content', 'patch'],
    ['update_steps', 'plan_update'],
    ['exit_plan_mode', 'proposed_plan'],
    ['search_web', 'web_search'],
    ['read_url_content', 'web_search'],
    ['invoke_subagent', 'agent_coordination'],
    ['send_message', 'agent_coordination'],
    ['manage_subagents', 'agent_coordination'],
    ['define_subagent', 'agent_coordination'],
    ['swarm', 'agent_coordination'],
    ['ask_question', 'other_tool_call'],
    ['mcp_docs_search', 'mcp_call'],
    ['mcp__server__tool', 'mcp_call'],
    ['grep_search', 'other_tool_call'],
    ['find_by_name', 'other_tool_call'],
    ['unknown_future_tool', 'other_tool_call'],
  ];
  for (const [tool, kind] of expected) {
    assert.equal(classifyAntigravityTool(tool).kind, kind, tool);
  }
  assert.equal(classifyAntigravityTool('ask_question').activity, 'ask_question');

  const ref = antigravityRawRef({
    source: { file: SOURCE_FILE, line: 3 },
    rawId: 'antigravity:conv-1:raw:3',
    sourceLocator: { type: 'jsonl_line', file: SOURCE_FILE, line: 3 },
    recordType: 'PLANNER_RESPONSE',
    payloadType: 'PLANNER_RESPONSE',
  });
  assert.deepEqual(ref, {
    file: SOURCE_FILE,
    line: 3,
    rawId: 'antigravity:conv-1:raw:3',
    sourceLocator: { type: 'jsonl_line', file: SOURCE_FILE, line: 3 },
    sourceRecordType: 'PLANNER_RESPONSE',
    sourceEventType: 'PLANNER_RESPONSE',
  });
});

test('maps all record types and enforces empty-reasoning Protocol isolation', () => {
  const doc = makeDoc([
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-27T10:00:00Z', content: 'Hello Antigravity' },
    { step_index: 2, source: 'SYSTEM', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-27T10:00:01Z', content: 'Injected system input' },
    { step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-12-27T10:00:02Z', content: 'System message body' },
    {
      step_index: 4,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-27T10:00:03Z',
      model: 'gemini-test',
      input_tokens: 100,
      cache_read_tokens: 40,
      output_tokens: 20,
      thinking: '',
      signature: 'OPAQUE_SIG',
      content: 'SIBLING_ANSWER',
    },
    {
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-27T10:00:04Z',
      thinking: '  \t\n\u3000  ',
      thinking_signature: 'OPAQUE_SIG_2',
    },
    {
      step_index: 6,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-27T10:00:05Z',
      thinking: 'REAL_THOUGHT',
      content: 'Final reply',
    },
    { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-27T10:00:06Z' },
    '{not valid json',
    { step_index: 9, source: 'VENDOR', type: 'FUTURE_EVENT', status: 'DONE', created_at: '2026-12-27T10:00:07Z', custom_flag: true },
  ]);

  const session = makeAntigravitySession(
    doc,
    SOURCE_FILE,
    { title: '', workspacePaths: ['E:\\repo'], parentConversationId: '' },
    'E:\\repo',
  );
  assert.equal(validateCanonicalSessionShape(session, 'antigravity'), 'antigravity');
  for (const raw of session.rawEvents) assert.equal(validateCanonicalRawEventShape(raw, 'antigravity'), 'antigravity');
  for (const event of session.logicalEvents) assert.equal(validateCanonicalLogicalEventShape(event, 'antigravity'), 'antigravity');

  assert.equal(session.title, 'Hello Antigravity');
  assert.equal(session.counts.userMessages, 1);
  assert.equal(session.counts.assistantMessages, 2);
  assert.equal(session.counts.reasoning, 1);
  assert.equal(session.counts.turns, 1);
  assert.equal(session.logicalEvents[0].turnId, 'turn:1:1');

  assert.ok(session.logicalEvents.some((e) => e.layer === 'protocol' && e.subtype === 'antigravity_system_input'));
  assert.ok(session.logicalEvents.some((e) => e.layer === 'protocol' && e.subtype === 'antigravity_system_message'));
  assert.ok(session.logicalEvents.some((e) => e.layer === 'protocol' && e.subtype === 'antigravity_usage' && !Object.hasOwn(e, 'cacheObservation')));
  assert.ok(session.logicalEvents.some((e) => e.layer === 'protocol' && e.subtype === 'antigravity_empty_response'));
  const malformed = session.logicalEvents.find((e) => e.layer === 'protocol' && e.subtype === 'malformed_json');
  assert.equal(i18n.logicalEventLabel(malformed, 'zh-CN'), '无效的 JSON 记录');
  assert.equal(i18n.rawRecordLabel('malformed_json', 'zh-CN'), 'malformed_json');
  assert.ok(session.logicalEvents.some((e) => e.layer === 'protocol' && e.subtype === 'FUTURE_EVENT'));

  const emptyThoughts = session.logicalEvents.filter((e) => e.kind === 'reasoning' && e.layer === 'protocol');
  assert.equal(emptyThoughts.length, 2);
  for (const empty of emptyThoughts) {
    assert.equal(empty.subtype, 'thinking');
    assert.equal(empty.label, 'Empty reasoning');
    assert.equal(i18n.logicalEventLabel(empty, 'zh-CN'), '空推理');
    assert.equal(empty.hasReadableReasoning, false);
    assert.equal(empty.searchText, '');
    assert.equal(empty.preview, '');
    assert.doesNotMatch(JSON.stringify(empty), /SIBLING_ANSWER|OPAQUE_SIG/);
  }
  const readableThoughts = session.logicalEvents.filter((e) => e.kind === 'reasoning' && e.layer === 'main');
  assert.equal(readableThoughts.length, 1);
  assert.equal(readableThoughts[0].hasReadableReasoning, true);
  assert.equal(i18n.logicalEventLabel(readableThoughts[0], 'zh-CN'), '推理');
  assert.equal(i18n.eventKindLabel('thinking', 'zh-CN'), '推理');
  assert.equal(i18n.rawRecordLabel('thinking', 'zh-CN'), 'thinking');
  assert.equal(readableThoughts[0].searchText, 'REAL_THOUGHT');
});

test('pairs K===1 && M===1 sequentially and keeps K>1 batches uncorrelated with bidirectional event_refs', async (t) => {
  const doc = makeDoc([
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'echo ok' } }],
    },
    { step_index: 2, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', exit_code: 0, content: 'ok' },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'edit_file', args: { Path: '/repo/a.js', Target: 'a', Replacement: 'b' } }],
    },
    { step_index: 4, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', exit_code: 0, content: 'edited' },
    {
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'edit_file', args: { Path: '/repo/b.js', Target: 'x', Replacement: 'y' } }],
    },
    { step_index: 6, source: 'SYSTEM', type: 'GENERIC', status: 'ERROR', exit_code: 1, error: 'conflict', content: '' },
    {
      step_index: 7,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [
        { name: 'run_command', args: { CommandLine: 'cmd1' } },
        { name: 'run_command', args: { CommandLine: 'cmd2' } },
      ],
    },
    { step_index: 8, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', exit_code: 0, content: 'res1' },
    { step_index: 9, source: 'SYSTEM', type: 'GENERIC', status: 'ERROR', exit_code: 2, error: 'boom', content: 'res2' },
    {
      step_index: 10,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'no-result-cmd' } }],
    },
    { step_index: 11, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Next' },
    { step_index: 12, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', content: 'orphan result' },
    {
      step_index: 13,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'multi-generic-cmd' } }],
    },
    { step_index: 14, source: 'SYSTEM', type: 'GENERIC', status: 'RUNNING', content: 'part 1' },
    { step_index: 15, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', content: 'part 2' },
    {
      step_index: 20,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'bad-order-cmd' } }],
    },
    { step_index: 20, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', content: 'same step' },
  ]);

  const session = makeAntigravitySession(doc, SOURCE_FILE, { workspacePaths: ['/repo'] }, '/repo');

  const firstCmd = session.logicalEvents.find((e) => e.preview === 'echo ok');
  assert.equal(firstCmd.antigravity.pairing, 'sequential_unique');
  assert.equal(firstCmd.status, 'success');
  assert.equal(firstCmd.outputStats.exitCode, 0);
  assert.equal(firstCmd.rawRefs.length, 2);

  assert.equal(session.counts.patches, 1);
  assert.deepEqual(session.analysis.patchedFiles, [{ file: '/repo/a.js', count: 1 }]);

  const batchCmd1 = session.logicalEvents.find((e) => e.preview === 'cmd1');
  const batchCmd2 = session.logicalEvents.find((e) => e.preview === 'cmd2');
  const batchResults = session.logicalEvents.filter((e) => e.layer === 'protocol' && e.subtype === 'antigravity_tool_result');
  assert.equal(batchCmd1.antigravity.pairing, 'uncorrelated_batch');
  assert.equal(batchCmd2.antigravity.pairing, 'uncorrelated_batch');
  assert.equal(batchCmd1.status, 'incomplete');
  assert.equal(batchCmd1.rawRefs.length, 1);
  assert.equal(batchResults.length, 2);
  assert.deepEqual(batchCmd1.antigravity.relatedEventIds.map((r) => r.id), batchResults.map((r) => r.id));
  assert.deepEqual(batchResults[0].antigravity.relatedEventIds.map((r) => r.id), [batchCmd1.id, batchCmd2.id]);
  assert.equal(batchResults[1].status, 'failed');
  assert.equal(batchResults[1].outputStats.exitCode, 2);

  const noResultCmd = session.logicalEvents.find((e) => e.preview === 'no-result-cmd');
  assert.equal(noResultCmd.antigravity.pairing, 'no_result');
  assert.equal(noResultCmd.status, 'incomplete');

  const unpairedResults = session.logicalEvents.filter((e) => e.layer === 'protocol' && e.subtype === 'antigravity_unpaired_tool_result');
  assert.equal(unpairedResults.length, 4);
  assert.equal(unpairedResults[0].antigravity.relatedEventIds, undefined);
  assert.equal(unpairedResults[1].status, 'incomplete');
  const multiGenericCmd = session.logicalEvents.find((e) => e.preview === 'multi-generic-cmd');
  assert.equal(multiGenericCmd.antigravity.pairing, 'unpaired_results');
  assert.deepEqual(multiGenericCmd.antigravity.relatedEventIds.map((r) => r.id), [unpairedResults[1].id, unpairedResults[2].id]);
  assert.deepEqual(unpairedResults[1].antigravity.relatedEventIds.map((r) => r.id), [multiGenericCmd.id]);

  const badOrderCmd = session.logicalEvents.find((e) => e.preview === 'bad-order-cmd');
  assert.equal(badOrderCmd.antigravity.pairing, 'unpaired_results');
  assert.equal(badOrderCmd.status, 'incomplete');
  const detail = detailReader(t, doc, session);
  for (const [call, count] of [[badOrderCmd, 1], [multiGenericCmd, 2]]) {
    const en = await detail(call);
    const zh = await detail(call, 'zh-CN');
    assert.equal(en.inspectorSections.find((s) => s.type === 'event_refs').items.length, count);
    assert.equal(en.timelineSections.find((s) => s.type === 'notice').text,
      'No unique match could be established for this call. See Inspector for linked records.');
    assert.equal(zh.timelineSections.find((s) => s.type === 'notice').text,
      '无法将后续结果与此调用唯一配对。请在检查器查看关联记录。');
  }
});

test('marks subagent input and populates derived relationship metadata', () => {
  const doc = makeDoc([
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Run child task' },
  ], { conversationId: 'child-1' });
  const session = makeAntigravitySession(
    doc,
    'child-1/.system_generated/logs/transcript_full.jsonl',
    {
      title: 'Child title',
      workspacePaths: ['/repo'],
      parentConversationId: 'parent-1',
      parentSource: 'both',
      agentName: 'researcher',
      nestingDepth: 2,
    },
    '/repo',
  );
  assert.equal(session.title, 'Child title');
  assert.equal(session.parentSessionId, 'antigravity:parent-1');
  assert.equal(session.parentSessionInferred, false);
  assert.equal(session.primarySessionMetaKind, 'subagent');
  assert.equal(session.sourceDerivedId, 'child-1');
  assert.equal(session.agentNickname, 'researcher');
  assert.equal(session.spawnDepth, 2);
  assert.deepEqual(session.derivedRelationship, {
    kind: 'subagent',
    parentConversationId: 'parent-1',
    parentSource: 'both',
    agentName: 'researcher',
  });
  const userEvent = session.logicalEvents.find((e) => e.kind === 'user_message');
  assert.equal(userEvent.label, 'Subagent input');
  assert.equal(userEvent.antigravity.inputScope, 'subagent');
});

test('handles compact transcript fallback, truncated_fields, secondary-stringified args, and plan counts', () => {
  const decoded = decodeCompactArgs({
    Edits: JSON.stringify([{ Target: 'old', Replacement: 'new' }]),
    CommandLine: 'echo 1',
    NumericText: '123',
  }, 'compact');
  assert.deepEqual(decoded.args.Edits, [{ Target: 'old', Replacement: 'new' }]);
  assert.equal(decoded.args.CommandLine, 'echo 1');
  assert.equal(decoded.args.NumericText, '123');
  assert.deepEqual(decoded.decodedKeys, ['Edits']);

  const doc = makeDoc([
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      truncated_fields: ['tool_calls'],
      tool_calls: [
        { name: 'update_steps', args: { steps: JSON.stringify([{ title: 'Step A', status: 'completed' }, { title: 'Step B', status: 'pending' }]) } },
        { name: 'exit_plan_mode', args: { plan: 'Ship it' } },
      ],
    },
  ], { transcriptVariant: 'compact' });
  const session = makeAntigravitySession(doc, COMPACT_SOURCE_FILE, { workspacePaths: ['/repo'] }, '/repo');

  assert.equal(session.logicalEvents[0].layer, 'protocol');
  assert.equal(session.logicalEvents[0].subtype, 'antigravity_compact_transcript');
  const planUpdate = session.logicalEvents.find((e) => e.kind === 'plan_update');
  assert.equal(planUpdate.preview, '2 steps · 1 completed · 1 pending');
  assert.deepEqual(planUpdate.antigravity.truncatedFields, ['tool_calls']);
  assert.deepEqual(planUpdate.antigravity.decodedArgKeys, ['steps']);
  assert.deepEqual(planUpdate.antigravity.arguments.steps, [
    { title: 'Step A', status: 'completed' },
    { title: 'Step B', status: 'pending' },
  ]);
  // Original raw parsed value stays unmodified.
  assert.equal(typeof session.rawEvents[0].parsed.tool_calls[0].args.steps, 'string');
  assert.equal(session.counts.planEvents, 2);
  assert.equal(session.counts.planArtifacts, 1);
});

test('compact arguments decode only known tool arrays and preserve JSON-shaped file text in Detail', async (t) => {
  const content = '  {"a":1}\n';
  const edit = { Target: '[]', Replacement: '{}', ['__proto__']: { Path: '/not-recorded' } };
  const calls = [
    { name: 'write_file', args: { Content: content } },
    { name: 'edit_file', args: JSON.stringify(edit) },
    { name: 'multi_replace_file_content', args: { ReplacementChunks: '[{"TargetContent":"[]","ReplacementContent":"{}"}]' } },
    { name: 'ask_question', args: { questions: '[{"question":"Continue?"}]' } },
    { name: 'manage_subagents', args: { ConversationIds: '["child"]' } },
    { name: 'mcp_other', args: { questions: '[]', foo: '{"a":1}' } },
  ];
  const doc = makeDoc([{ type: 'PLANNER_RESPONSE', tool_calls: calls }], { transcriptVariant: 'compact' });
  const session = makeAntigravitySession(doc, COMPACT_SOURCE_FILE);
  const detail = detailReader(t, doc, session);
  const events = session.logicalEvents.filter((e) => e.toolName);
  const [write, change, chunks, , , other] = events;
  assert.deepEqual(events.map((e) => e.antigravity.decodedArgKeys),
    [undefined, undefined, ['ReplacementChunks'], ['questions'], ['ConversationIds'], undefined]);
  assert.deepEqual(change.antigravity.arguments, edit);
  assert.deepEqual(change.touchedFiles, []);
  assert.deepEqual(other.antigravity.arguments, calls[5].args);
  assert.deepEqual(session.rawEvents[0].parsed.tool_calls, calls);
  for (const [event, expected] of [[write, [content]], [change, ['[]', '{}']], [chunks, ['[]', '{}']]]) {
    const { timelineSections } = await detail(event);
    assert.deepEqual(timelineSections.filter((s) => s.type === 'code').map((s) => s.code), expected);
  }
  assert.equal(decodeCompactArgs({ steps: '{}' }, 'compact', 'update_steps').args.steps, '{}');
  assert.equal(decodeCompactArgs({ steps: '[]' }, 'full', 'update_steps').args.steps, '[]');
});

test('compact scalar arguments require consistent per-field encoding, preserving literal and unknown text', () => {
  const decode = (tool, args) => decodeCompactArgs(args, 'compact', tool).args;
  const encode = args => Object.fromEntries(Object.entries(args).map(([key, value]) => [key, JSON.stringify(value)]));
  const file = 'C:\\work\\a b.json';
  const run = { CommandLine: 'printf "one"\nprintf two', Cwd: 'C:\\work', SafeToAutoRun: false, WaitMsBeforeAsync: 0 };
  const edit = { Path: file, Edits: [{ Target: '"old"', Replacement: '{"hello":1}' }] };
  const write = { Path: '/repo/demo', Content: '"hello"', Overwrite: false };
  for (const [name, values] of [
    ['run_command', run], ['view_file', { AbsolutePath: file }], ['read_file', { Path: '/repo/demo' }],
    ['edit_file', edit], ['write_file', write], ['send_message', { Message: 'hi\nthere', Recipient: 'child' }],
  ]) {
    const encoded = encode(values);
    assert.deepEqual(decode(name, encoded), values);
    assert.deepEqual(decode(name, values), values);
    assert.deepEqual(decode(name, JSON.stringify(values)), values);
    assert.deepEqual(decodeCompactArgs(encoded, 'full', name).args, encoded);
    assert.deepEqual(encoded, encode(values), 'the input object stays unchanged');
  }

  const extra = { Unrecognized: '"verbatim"', ['__proto__']: '"not a property setter"' };
  assert.deepEqual(decode('write_file', { ...encode(write), ...extra }), { ...write, ...extra });
  for (const [tool, literal] of [
    ['write_file', { Content: '"hello"' }],
    ['write_file', { Path: '/repo/demo', Content: '"hello"' }],
    ['run_command', { CommandLine: '"my command"' }],
    ['run_command', { CommandLine: '"echo"', Cwd: '/tmp' }],
    ['write_file', { Path: '"/repo/demo"', Content: '"hello"', Overwrite: '"false"' }],
    ['mcp_example', encode(write)],
  ]) assert.deepEqual(decode(tool, literal), literal);
});

test('compact clipping keeps partial values visible and never indexes a clipped file path', () => {
  const intact = JSON.stringify('/repo/intact');
  const partial = '"first\\nline\n<truncated 31 bytes>\nlast"';
  const call = (Path, Content) => ({ name: 'write_file', args: { Path, Content } });
  // The last quote is escaped. There is no closing quote in the JSON string.
  const splitEscape = JSON.stringify('/repo/"lost').slice(0, -5);
  assert.ok(splitEscape.endsWith('"'));
  const clippedEdit = { name: 'edit_file', args: { Path: intact, Edits: '[{"Target":"old","Replacement":"lost' } };
  const cases = [
    [clippedEdit, ['tool_calls'], ['/repo/intact']],
    [call(intact, splitEscape), ['tool_calls'], ['/repo/intact']],
    [call(splitEscape, '"data"'), ['tool_calls'], []],
    [call(intact, partial), ['tool_calls'], ['/repo/intact']],
    [call(intact, '"ends in \\u00'), ['tool_calls'], ['/repo/intact']],
    [call(intact, '"ends in \\u00"'), ['tool_calls'], ['/repo/intact']],
    [call('"/repo/<truncated 15 bytes>/x"', '"data"'), ['tool_calls'], []],
    [call('"/repo/unclosed', '"data"'), ['tool_calls'], []],
    [call('/repo/clipped', 'data'), ['tool_calls[0].args.Path'], []],
    [call('/repo/clipped', 'data'), [...Array(64).fill('other'), 'tool_calls[0].args.Path'], []],
  ];
  for (const [tool, fields, expected] of cases) {
    const doc = makeDoc([
      { type: 'PLANNER_RESPONSE', tool_calls: [tool], truncated_fields: fields },
      { type: 'GENERIC', status: 'DONE' },
    ], { transcriptVariant: 'compact' });
    const session = makeAntigravitySession(doc, COMPACT_SOURCE_FILE);
    const event = session.logicalEvents.find(e => e.toolName);
    assert.deepEqual(event.touchedFiles, expected);
    assert.deepEqual(session.analysis.patchedFiles.map(item => item.file), expected);
    assert.deepEqual(event.antigravity.truncatedFields, fields.slice(0, 64));
    const args = { ...tool.args };
    if (expected.length) args.Path = expected[0];
    assert.deepEqual(event.antigravity.arguments, args);
    assert.deepEqual(session.rawEvents[0].parsed.tool_calls, [tool]);
  }
});

test('compact write_to_file never promotes an embedded data URL to a file identity', () => {
  const args = { TargetFile: JSON.stringify('data:text/plain,SECRET_SYNTHETIC'), CodeContent: JSON.stringify('hello') };
  const doc = makeDoc([
    { type: 'PLANNER_RESPONSE', step_index: 1, source: 'MODEL', tool_calls: [{ name: 'write_to_file', args }] },
    { type: 'CODE_ACTION', step_index: 2, source: 'MODEL', status: 'DONE' },
  ], { transcriptVariant: 'compact' });
  const session = makeAntigravitySession(doc, COMPACT_SOURCE_FILE);
  const event = session.logicalEvents.find(e => e.toolName);
  assert.deepEqual(event.touchedFiles, []);
  assert.deepEqual(session.analysis.patchedFiles, []);
  assert.doesNotMatch(JSON.stringify(event), /SECRET_SYNTHETIC/);
  assert.doesNotMatch(session.rawEvents[0].parsed.tool_calls[0].args.TargetFile, /SECRET_SYNTHETIC/);
  assert.deepEqual(JSON.parse(doc.lines[0]).tool_calls[0].args, args);
});

test('legacy compact results require an adjacent, unique, type-matched MODEL pair with increasing steps', () => {
  const run = { name: 'run_command', args: { CommandLine: 'echo hi' } };
  const plan = { type: 'PLANNER_RESPONSE', step_index: 2, source: 'MODEL', tool_calls: [run] };
  const result = { type: 'RUN_COMMAND', step_index: 3, source: 'MODEL', content: 'hi', status: 'DONE' };
  const quoted = { ...run, args: { CommandLine: JSON.stringify('npm test') } };
  const single = makeDoc([{ ...plan, tool_calls: [quoted] }, result], { transcriptVariant: 'compact' });
  const session = makeAntigravitySession(single, COMPACT_SOURCE_FILE);
  assert.equal(session.logicalEvents.find(e => e.toolName).preview, 'npm test');
  const generic = { ...result, type: 'GENERIC' };
  const wrongKind = { ...result, type: 'CODE_ACTION' };
  for (const [first, rest, transcriptVariant = 'compact'] of [
    [plan, [result], 'full'],
    [plan, [wrongKind]],
    [plan, [{ ...result, source: 'SYSTEM' }]],
    [{ ...plan, source: 'SYSTEM' }, [result]],
    [plan, [{ ...result, step_index: 2 }]],
    [plan, [{ ...result, step_index: 1 }]],
    [plan, [{ ...result, step_index: undefined }]],
    [plan, [{ ...result, call_id: 'different-call' }]],
    [plan, [{ type: 'CHECKPOINT' }, result]],
    [plan, [result, result]],
    [plan, [generic, result]],
    [plan, [result, generic]],
    [{ ...plan, tool_calls: [run, run] }, [result, result]],
    [{ ...plan, tool_calls: [run, run] }, [generic, generic]],
  ]) {
    const doc = makeDoc([first, ...rest], { transcriptVariant });
    const session = makeAntigravitySession(doc, transcriptVariant === 'compact' ? COMPACT_SOURCE_FILE : SOURCE_FILE);
    const calls = session.logicalEvents.filter(e => e.toolName);
    assert.equal(calls.length, first.tool_calls.length);
    for (const event of calls) {
      assert.equal(event.status, 'incomplete');
      assert.equal(event.rawRefs.length, 1);
      assert.equal(event.antigravity.hasPairedResult, false);
    }
    const protocol = session.logicalEvents.filter(e => e.layer === 'protocol' && e.subtype !== 'antigravity_compact_transcript');
    assert.equal(protocol.length, rest.length);
  }
});

test('structured compact results are sanitized before being turned into terminal text', async (t) => {
  const content = { message: 'public status', signature: 'OPAQUE_SIG', encrypted_content: 'ENCRYPTED_TEXT',
    nested: { type: 'image', data: 'IMAGE_BYTES' } };
  const doc = makeDoc([
    { type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 1, tool_calls: [{ name: 'run_command', args: {} }] },
    { type: 'RUN_COMMAND', source: 'MODEL', status: 'DONE', step_index: 2, content },
  ], { transcriptVariant: 'compact' });
  const session = makeAntigravitySession(doc, COMPACT_SOURCE_FILE);
  const command = session.logicalEvents.find(e => e.toolName);
  const detail = await detailReader(t, doc, session)(command);
  assert.match(detail.timelineSections.find(section => section.type === 'terminal').text, /public status/);
  assert.doesNotMatch(JSON.stringify([command, detail]), /OPAQUE_SIG|ENCRYPTED_TEXT|IMAGE_BYTES/);
  assert.deepEqual(JSON.parse(doc.lines[1]).content, content);
});

test('handles deeply nested JSON without stack overflow while keeping inner text searchable', () => {
  let deep = { leaf: 'DEEP_NEEDLE_9482' };
  for (let i = 0; i < 400; i += 1) deep = { nested: deep };
  const doc = makeDoc([
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'mcp_deep_tool', args: deep }],
    },
  ]);
  const session = makeAntigravitySession(doc, SOURCE_FILE, { workspacePaths: ['/repo'] }, '/repo');
  const event = session.logicalEvents.find((e) => e.kind === 'mcp_call');
  assert.ok(event.searchText.includes('DEEP_NEEDLE_9482'));
  assert.ok(session.rawEvents[0].searchText.includes('DEEP_NEEDLE_9482'));
  assert.doesNotThrow(() => sanitizeAntigravityValue(deep));
  assert.match(JSON.stringify(event.antigravity.arguments), /nested detail value omitted/);
});

test('only generated planner fallback text is localized, even when recorded text is identical', async (t) => {
  const failure = 'The recorded model response reports failure without an error message.';
  const empty = 'Empty recorded planner response';
  const doc = makeDoc([
    { type: 'PLANNER_RESPONSE', status: 'ERROR' },
    { type: 'PLANNER_RESPONSE', status: 'DONE' },
    { type: 'PLANNER_RESPONSE', status: 'ERROR', error: failure },
    { type: 'PLANNER_RESPONSE', status: 'DONE', content: empty },
  ]);
  const session = makeAntigravitySession(doc, SOURCE_FILE);
  const detail = detailReader(t, doc, session);
  const expected = [
    [failure, '记录显示模型响应失败，但未提供错误信息。'],
    [empty, '记录的规划器响应为空。'],
    [failure, failure],
    [empty, empty],
  ];
  for (const [index, [en, zh]] of expected.entries()) {
    const event = session.logicalEvents[index];
    assert.ok((await detail(event)).timelineSections[0].html.includes(en));
    assert.ok((await detail(event, 'zh-CN')).timelineSections[0].html.includes(zh));
  }
});

test('a failed model response adds one Main error with its reason and keeps recorded content', () => {
  const failed = { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'ERROR' };
  const session = makeAntigravitySession(makeDoc([
    { step_index: 1, ...failed, error: 'QUOTA' },
    { step_index: 2, ...failed, error: 'STREAM_CUT', content: 'partial answer' },
    { step_index: 3, ...failed, error: 'CALL_FAILED', tool_calls: [{ name: 'run_command', args: { CommandLine: 'x' } }] },
    { step_index: 4, ...failed },
    { step_index: 5, ...failed, status: 'DONE', error: 'LATE_ERROR', content: 'answer' },
    { step_index: 6, ...failed, status: 'DONE', content: 'fine' },
    { step_index: 7, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'ERROR', error: 'SYS', content: '' },
    { step_index: 8, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'notice' },
  ]), SOURCE_FILE, { workspacePaths: ['/repo'] }, '/repo');
  for (const event of session.logicalEvents) assert.equal(validateCanonicalLogicalEventShape(event, 'antigravity'), 'antigravity');

  const errors = session.logicalEvents.filter((event) => event.kind === 'error');
  assert.deepEqual(errors.map((event) => event.source.line), [1, 2, 3, 4, 5]);
  assert.deepEqual(errors.map((event) => event.searchText).filter((value) => /^[A-Z_]+$/.test(value)), ['QUOTA', 'STREAM_CUT', 'CALL_FAILED', 'LATE_ERROR']);
  assert.match(errors[3].preview, /without an error message/);
  for (const event of errors) {
    assert.deepEqual([event.layer, event.status, event.severity, event.subtype], ['main', 'failed', 'error', 'antigravity_assistant_error']);
  }
  assert.equal(session.counts.errors, 5);
  assert.equal(session.counts.assistantMessages, 3);
  assert.equal(session.logicalEvents.find((event) => event.toolName === 'run_command').status, 'failed');
  assert.ok(!session.logicalEvents.some((event) => event.subtype === 'antigravity_empty_response'));

  const [failedSystem, plainSystem] = session.logicalEvents.filter((event) => event.subtype === 'antigravity_system_message');
  assert.deepEqual([failedSystem.status, failedSystem.severity, failedSystem.preview], ['failed', 'error', 'SYS']);
  assert.deepEqual([plainSystem.status, plainSystem.severity, plainSystem.preview], ['', 'normal', 'notice']);
});
