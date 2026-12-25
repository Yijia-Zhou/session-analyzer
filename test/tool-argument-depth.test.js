'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  buildEventDetailForSession,
  materializeSessionForIndex,
  readIndexedRawRecord,
  requireSourceAdapter,
  validateIndexOwnershipForCommit,
} = require('../src/source-adapters');
const { disposeProjectQueryStore } = require('../src/project-query-store');

// Build physical JSON without passing the stress input through the host's
// recursive JSON.stringify. Both shapes include media at the deepest point.
function nested(depth, token, arrays = false) {
  const leaf = JSON.stringify({ deepParameterName: token, signature: 'HIDDEN_SIGNATURE',
    media: { type: 'base64', data: 'HIDDEN_MEDIA' }, url: 'data:text/plain,HIDDEN_URL' });
  return (arrays ? '[' : '{"nested":').repeat(depth) + leaf + (arrays ? ']' : '}').repeat(depth);
}

async function fixture(t, source, rows) {
  const adapter = requireSourceAdapter(source);
  const sourceHome = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-depth-'));
  t.after(() => fs.rm(sourceHome, { recursive: true, force: true }));
  const repoRoot = path.join(sourceHome, 'repo');
  await fs.mkdir(repoRoot);
  const claude = source === 'claude-code';
  async function write(id, records) {
    const dir = path.join(sourceHome, claude ? 'projects/synthetic' : id);
    await fs.mkdir(dir, { recursive: true });
    const lines = records.map(({ body, replacement }, i) => {
      const line = JSON.stringify(claude
        ? { sessionId: id, cwd: repoRoot, uuid: id + i, ...body }
        : { time: i + 2, seq: i, ...body });
      return replacement ? line.replace('"INSERT_JSON"', replacement) : line;
    });
    if (!claude) lines.unshift(JSON.stringify({ type: 'session', version: 4, id, cwd: repoRoot,
      createdAt: 1, delegationDepth: 0, isSeeded: false }));
    await fs.writeFile(path.join(dir, claude ? id + '.jsonl' : 'session.v4.jsonl'), lines.join('\n') + '\n');
    return lines;
  }
  const lines = await write('deep', rows);
  await write('healthy', [{ body: claude
    ? { type: 'user', message: { role: 'user', content: 'independent' } }
    : { type: 'user/message', surfaceOp: 'append', data: { role: 'user', id: 'u',
      source: { kind: 'user' }, content: [{ type: 'text', text: 'independent' }] } } }]);
  const index = await adapter.buildIndex({ repoRoot, sourceHome });
  t.after(() => disposeProjectQueryStore(index.projectQueryStore));
  await validateIndexOwnershipForCommit(index);
  assert.equal(index.sessions.length, 2);
  assert.equal((await adapter.query.filterSessions(index, { q: 'independent', layer: 'main' })).matchingEventTotal, 1);
  const session = await materializeSessionForIndex(index, index.sessions.find(s => s.sourceSessionId === 'deep'));
  async function hits(q, layer, count) {
    const project = await adapter.query.filterSessions(index, { q, layer });
    const timeline = adapter.query.getTimeline(index, session, { q, layer });
    assert.equal(project.matchingEventTotal, count, 'project ' + layer + ' ' + q);
    assert.equal(timeline.searchEventCount, count, 'session ' + layer + ' ' + q);
    return timeline;
  }
  for (const layer of ['main', 'protocol', 'raw']) await hits('HIDDEN_', layer, 0);
  const detail = event => buildEventDetailForSession(index, session, event.id, event.layer);
  async function rawEvidence(ref) {
    const raw = await readIndexedRawRecord(index, session, ref.rawId);
    const ordinal = claude ? ref.sourceLocator.line - 1 : ref.sourceLocator.recordOrdinal;
    assert.equal(raw.raw, lines[ordinal]);
    assert.equal(raw.parsed, null);
    assert.doesNotThrow(() => JSON.stringify(raw));
    const rawDetail = await buildEventDetailForSession(index, session, ref.rawId, 'raw');
    assert.equal(rawDetail.rawRefs[0].rawId, ref.rawId);
    return JSON.stringify(rawDetail);
  }
  return { session, hits, detail, rawEvidence };
}

test('Claude deep tools preserve each block’s search, result ownership and exact Raw evidence', async t => {
  const call = (id, input) => ({ type: 'tool_use', name: 'Read', id, input });
  const f = await fixture(t, 'claude-code', [
    { body: { type: 'assistant', message: { role: 'assistant', content: [
      call('a', { file_path: 'shallow.txt', extension: 'INSERT_JSON' }), call('b', { file_path: 'other.txt' }),
    ] } }, replacement: nested(6000, 'ARGUMENT_TAIL') },
    { body: { type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'a', content: 'INSERT_JSON' },
    ] } }, replacement: nested(6000, 'RESULT_TAIL', true) },
  ]);
  const [first, second] = f.session.logicalEvents;
  assert.equal(first.status, 'success');
  assert.equal(second.status, 'incomplete');
  assert.equal(first.resultRef.rawId, first.rawRefs[1].rawId);
  assert.equal(first.searchText.match(/ARGUMENT_TAIL/g)?.length, 1);
  assert.doesNotMatch(second.searchText, /ARGUMENT_TAIL|RESULT_TAIL/);
  assert.match(second.searchText, /"file_path": "other\.txt"/);
  for (const layer of ['main', 'raw']) {
    await f.hits('ARGUMENT_TAIL', layer, 1);
    await f.hits('RESULT_TAIL', layer, 1);
    await f.hits('deepParameterName', layer, 1);
  }
  assert.ok(first.searchText.length < 100_000, 'no quadratic indentation');
  const detail = JSON.stringify(await f.detail(first));
  assert.match(detail, /shallow\.txt/);
  assert.match(detail, /nested detail value omitted/);
  assert.doesNotMatch(detail, /HIDDEN_|ARGUMENT_TAIL|RESULT_TAIL/);
  for (const ref of first.rawRefs) assert.match(await f.rawEvidence(ref), /nested detail value omitted/);
});

test('Claude deep tool_use in mixed user content keeps the whole block searchable in Protocol', async t => {
  const f = await fixture(t, 'claude-code', [
    { body: { type: 'user', message: { role: 'user', content: [
      { type: 'text', text: 'user message' },
      { type: 'tool_use', id: 'x', name: 'Read', input: 'INSERT_JSON', extension: 'BLOCK_FIELD' },
    ] } }, replacement: nested(40, 'PROTOCOL_TAIL') },
  ]);
  const protocol = f.session.logicalEvents.find(event => event.layer === 'protocol');
  assert.equal(protocol.subtype, 'user_tool_use');
  assert.doesNotMatch(protocol.searchText, /nested detail value omitted/);
  for (const q of ['PROTOCOL_TAIL', 'deepParameterName', 'BLOCK_FIELD']) {
    await f.hits(q, 'protocol', 1);
    await f.hits(q, 'main', 0);
  }
  await f.hits('PROTOCOL_TAIL', 'raw', 1);
  await f.hits('user message', 'main', 1);
  assert.match(await f.rawEvidence(protocol.rawRefs[0]), /nested detail value omitted/);
});

test('Claude fallback search follows the original record or block beyond preview and display depth', async t => {
  const extension = { type: 'future_block', payload: 'INSERT_JSON' };
  const mixed = (type, token) => ({ type, message: { role: type, content: [
    { type: 'text', text: token }, extension, { type: 'other_block', value: type + '_sibling' },
  ] } });
  const cases = [
    ['PROGRESS_TAIL', { type: 'progress', data: 'INSERT_JSON' }],
    ['AGENT_TAIL', { type: 'progress', data: { type: 'agent_progress',
      message: { type: 'assistant', message: { content: [
        { type: 'tool_use', name: 'Read', input: 'INSERT_JSON' },
      ] } } } }],
    ['FUTURE_TAIL', { type: 'future_record', payload: 'INSERT_JSON' }],
    ['USER_ONLY_TAIL', { type: 'user', message: { content: [extension] } }],
    ['USER_MIX_TAIL', mixed('user', 'USER_VISIBLE')],
    ['ASSISTANT_MIX_TAIL', mixed('assistant', 'ASSISTANT_VISIBLE')],
    ['SYNTHETIC_TAIL', { type: 'assistant', message: { model: '<synthetic>', content: [extension] } }],
    ['ERROR_TAIL', { type: 'assistant', isApiErrorMessage: true, error: 'api_error', apiErrorStatus: 503,
      message: { content: [extension] } }],
  ];
  const f = await fixture(t, 'claude-code', cases.map(([token, body], i) => ({
    body: { ...body, metadata: 'HIDDEN_METADATA', parentUuid: 'HIDDEN_PARENT' },
    replacement: JSON.stringify({ prefix: i % 2 ? '' : 'x'.repeat(300),
      media: { data: 'HIDDEN_VIDEO', mime_type: 'video/mp4' }, nested: 'LEAF' })
      .replace('"LEAF"', nested(i === 0 ? 6000 : 40, token, i % 2 === 1)),
  })));
  for (const [i, [token]] of cases.entries()) {
    const raw = f.session.rawEvents[i];
    const layer = raw.isApiErrorMessage ? 'main' : 'protocol';
    const timeline = await f.hits(token, layer, 1);
    await f.hits(token, layer === 'main' ? 'protocol' : 'main', 0);
    assert.equal((await f.hits(token, 'raw', 1)).searchMatchCount, 1);
    const hit = timeline.events.find(e => e.hasSearchHit);
    const event = f.session.logicalEvents.find(e => e.id === hit.id);
    assert.equal(event.rawRefs[0].rawId, raw.rawId);
    assert.ok(raw.searchText.includes(token));
    assert.ok(!raw.preview.includes(token));
    assert.doesNotMatch(event.searchText, /nested detail value omitted/);
    assert.match(await f.rawEvidence(event.rawRefs[0]), /nested detail value omitted/);
    const detail = JSON.stringify(await f.detail(event));
    assert.ok(!detail.includes(token));
    if (raw.isApiErrorMessage) assert.match(detail, /503/);
  }
  for (const role of ['user', 'assistant']) {
    const q = role + '_visible';
    await f.hits(q, 'main', 1);
    await f.hits(q, 'protocol', 0);
    await f.hits(role + '_sibling', 'protocol', 1);
    assert.equal((await f.hits(q, 'raw', 1)).searchMatchCount, 1);
  }
});

test('Claude fallback keeps sibling message fields without indexing normalized content twice', async t => {
  const f = await fixture(t, 'claude-code', [
    { body: { type: 'future_record', message: { id: 'HIDDEN_MESSAGE_ID',
      content: 'visible', error: 'RECEIPT_ERROR', signature: 'HIDDEN_SIGNATURE' } } },
    { body: { type: 'progress', message: { id: 'HIDDEN_PROGRESS_ID',
      content: [{ type: 'text', text: 'BLOCK_TEXT' }], reason: 'INSERT_JSON' } },
    replacement: nested(40, 'DEEP_REASON') },
  ]);
  for (const q of ['visible', 'RECEIPT_ERROR', 'BLOCK_TEXT', 'DEEP_REASON']) {
    for (const layer of ['protocol', 'raw']) assert.equal((await f.hits(q, layer, 1)).searchMatchCount, 1);
    await f.hits(q, 'main', 0);
  }
});

test('Claude agent progress keeps embedded message content and omits envelope IDs', async t => {
  const input = { mimeType: 'text/plain', data: 'NESTED_TEXT', signature: 'HIDDEN_SIGNATURE',
    plain: { mediaType: ' Text/Plain ; charset=UTF-8', data: 'NESTED_UTF8' },
    encoded: { type: 'base64', mimeType: 'text/plain', data: 'HIDDEN_ENCODED' },
    encodedText: { encoding: 'base64', mimeType: 'text/plain', data: 'HIDDEN_ENCODED_TEXT' },
    encodedMime: { mime_type: 'text/plain; charset=UTF-8; BASE64', data: 'HIDDEN_ENCODED_MIME' },
    binary: { mimeType: 'application/octet-stream', data: 'HIDDEN_BINARY' } };
  const f = await fixture(t, 'claude-code', [
    { body: { type: 'progress', data: { type: 'agent_progress', message: {
      type: 'assistant', uuid: 'HIDDEN_OUTER_ID', message: { id: 'HIDDEN_INNER_ID', content: [
        { type: 'text', text: 'x'.repeat(300) + 'MESSAGE_TAIL' },
        { type: 'tool_use', name: 'FutureTool', input },
      ] },
    } } } },
  ]);
  for (const q of ['MESSAGE_TAIL', 'NESTED_TEXT', 'NESTED_UTF8']) {
    for (const layer of ['protocol', 'raw']) assert.equal((await f.hits(q, layer, 1)).searchMatchCount, 1);
    await f.hits(q, 'main', 0);
  }
});

test('Claude fallback search omits opaque payloads and keeps shallow text beyond the preview', async t => {
  const payload = { prefix: 'x'.repeat(300), textAfterPrefix: 'SHALLOW_TAIL',
    plain: { mimeType: 'text/plain; charset=utf-8', data: 'PAYLOAD_UTF8' },
    markdown: { media_type: 'Text/Markdown; charset=UTF-8', data: 'PAYLOAD_MARKDOWN' },
    json: { mimeType: 'application/json', data: '{"message":"PAYLOAD_JSON"}' },
    problem: { mime_type: 'application/problem+json; charset=utf-8', data: '{"detail":"PAYLOAD_PROBLEM"}' },
    encoded: { media_type: 'text/plain;base64', data: 'HIDDEN_BASE64_DATA' },
    image: { mimeType: 'image/png; name=picture.png', data: 'HIDDEN_IMAGE_DATA' },
    audio: { media_type: 'audio/wav', data: 'HIDDEN_AUDIO_DATA' },
    encryptedContent: 'HIDDEN_ENCRYPTED', redacted: { type: 'redacted_thinking', data: 'HIDDEN_REASONING' } };
  const f = await fixture(t, 'claude-code', [
    { body: { type: 'progress', data: payload } },
    { body: { type: 'future_record', data: payload, message: { id: 'HIDDEN_MESSAGE_ID' },
      error: 'VISIBLE_ERROR', description: 'VISIBLE_DESCRIPTION', stdout: 'VISIBLE_OUTPUT' } },
    { body: { type: 'assistant', message: { content: [{ type: 'extension', payload }] } } },
    { body: { type: 'image', data: 'HIDDEN_IMAGE' } },
    { body: { type: 'Base64', data: 'HIDDEN_BASE64' } },
    { body: { type: 'future_record', mimeType: 'image/png', data: 'HIDDEN_MIME' } },
    { body: { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'call',
      name: 'FutureTool', input: { mimeType: 'text/plain', data: 'TOOL_TEXT' } }] } } },
  ]);
  for (const layer of ['protocol', 'raw']) {
    for (const q of ['VISIBLE_ERROR', 'VISIBLE_DESCRIPTION', 'VISIBLE_OUTPUT']) await f.hits(q, layer, 1);
    await f.hits('SHALLOW_TAIL', layer, 3);
    for (const q of ['PAYLOAD_UTF8', 'PAYLOAD_MARKDOWN', 'PAYLOAD_JSON', 'PAYLOAD_PROBLEM']) await f.hits(q, layer, 3);
  }
  for (const layer of ['main', 'raw']) await f.hits('TOOL_TEXT', layer, 1);
  await f.hits('SHALLOW_TAIL', 'main', 0);
});

test('Claude keeps deep result metadata with its owner and an unmatched result in Protocol', async t => {
  const receipt = (id, content) => ({ type: 'user', message: { role: 'user',
    content: [{ type: 'tool_result', tool_use_id: id, content }] } });
  const f = await fixture(t, 'claude-code', [
    { body: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'a', name: 'Read', input: {} },
    ] } } },
    { body: { ...receipt('a', 'ok'), toolUseResult: { extension: 'INSERT_JSON' } },
      replacement: nested(40, 'METADATA_TAIL') },
    { body: receipt('unknown', 'INSERT_JSON'), replacement: nested(40, 'ORPHAN_TAIL') },
  ]);
  await f.hits('METADATA_TAIL', 'main', 1);
  await f.hits('METADATA_TAIL', 'protocol', 0);
  await f.hits('ORPHAN_TAIL', 'protocol', 1);
  await f.hits('ORPHAN_TAIL', 'main', 0);
  await f.hits('ORPHAN_TAIL', 'raw', 1);
});

const tool = (name, args) => ({ body: { type: 'tool/call', data: {
  callId: 'outer', turn: 1, step: 1, name, arguments: args,
} } });
const result = { body: { type: 'tool/result', surfaceOp: 'append', data: {
  turn: 1, step: 1, message: { role: 'tool', id: 'receipt', toolCallId: 'outer',
    source: { kind: 'tool', callId: 'outer' }, content: [{ type: 'text', text: 'ok' }] },
} } };

test('DeepSeek JSON string tool requests have bounded Main and inspector Detail with complete search', async t => {
  const f = await fixture(t, 'deepseek-harness', [
    tool('read', '{"file_path":"shallow.txt","extension":' + nested(9000, 'ARGUMENT_TAIL') + '}'), result,
  ]);
  const event = f.session.logicalEvents.find(e => e.kind === 'other_tool_call');
  assert.equal(event.status, 'success');
  for (const layer of ['main', 'raw']) await f.hits('ARGUMENT_TAIL', layer, 1);
  const detail = await f.detail(event);
  for (const sections of [detail.timelineSections, detail.inspectorSections]) {
    const code = sections.find(s => s.type === 'code').code;
    assert.match(code, /shallow\.txt/);
    assert.match(code, /nested detail value omitted/);
    assert.doesNotMatch(code, /HIDDEN_|ARGUMENT_TAIL/);
  }
  await f.rawEvidence(event.rawRefs[0]);
});

for (const conflict of [false, true]) {
  test(`DeepSeek PTC compares full nested arguments before display clipping (conflict=${conflict})`, async t => {
    const dispatch = { rootCallId: 'outer', parentCallId: 'outer', subCallId: 'nested',
      name: 'read', arguments: 'INSERT_JSON' };
    const f = await fixture(t, 'deepseek-harness', [
      tool('run_code', '{"code":"read()"}'),
      { body: { type: 'tool/ptc-dispatch-start', data: dispatch }, replacement: nested(9000, 'ARGUMENT_TAIL') },
      { body: { type: 'tool/ptc-dispatch', data: { ...dispatch, isError: false,
        content: [{ type: 'text', text: 'nested complete' }] } },
      replacement: nested(9000, conflict ? 'OTHER_TAIL' : 'ARGUMENT_TAIL') },
      result,
    ]);
    const event = f.session.logicalEvents.find(e => e.kind === 'other_tool_call');
    await f.hits('ARGUMENT_TAIL', 'main', conflict ? 0 : 1);
    await f.hits('ARGUMENT_TAIL', 'raw', conflict ? 1 : 2);
    if (conflict) {
      assert.equal(event, undefined);
      for (const q of ['ARGUMENT_TAIL', 'OTHER_TAIL']) await f.hits(q, 'protocol', 1);
      return;
    }
    assert.equal(event.status, 'success');
    assert.match(JSON.stringify(await f.detail(event)), /nested detail value omitted/);
    for (const ref of event.rawRefs) assert.match(await f.rawEvidence(ref), /nested detail value omitted/);
  });
}
