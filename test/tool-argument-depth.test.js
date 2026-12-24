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
