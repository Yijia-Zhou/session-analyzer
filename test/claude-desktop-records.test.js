'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const source = require('../src/claude-source');
const { createClaudeLogicalBuilder } = require('../src/claude-logical');
const { buildClaudeEventDetail } = require('../src/claude-detail');
const { analyzerSessionId, buildClaudeSourceBackedIndex, readClaudeRawRecord } = require('../src/claude');
const {
  buildEventDetailForSession,
  materializeSessionForIndex,
  queryForIndex,
  readImagePreviewForSession,
  readIndexedRawRecord,
} = require('../src/source-adapters');
const { readClaudeImagePreview } = require('../src/claude-images');
const { historyReadTextParts } = require('../src/history-presentation');
const planFacet = require('../src/shared/plan-facet');

// Synthetic records modeled on 2.1.309-2.1.330 desktop transcripts.
const SESSION_ID = '12121212-3434-4565-8787-909090909090';
const PNG = Buffer.from('89504e470d0a1a0a73796e746865746963', 'hex').toString('base64');
const JPEG = Buffer.from('ffd8ffe073796e746865746963', 'hex').toString('base64');
const PLAN_TOOL = 'mcp__ccd_turn__update_plan';

const image = (data = PNG, mediaType = 'image/png') => ({
  type: 'image', source: { type: 'base64', media_type: mediaType, data },
});
const user = (content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });
const assistant = (content, extra = {}) => ({ type: 'assistant', message: { role: 'assistant', content }, ...extra });
const call = (id, name, input = {}) => assistant([{ type: 'tool_use', id, name, input }]);
const result = (id, content, extra = {}) => user([{ type: 'tool_result', tool_use_id: id, content, ...extra.block }], extra.row);

function rows(records, cwd = undefined) {
  return records.map((record, index) => ({
    version: '2.1.330', sessionId: SESSION_ID, uuid: `row-${index}`, isSidechain: false,
    parentUuid: index ? `row-${index - 1}` : null, ...(cwd ? { cwd } : {}),
    timestamp: new Date(Date.UTC(2026, 10, 2, 0, 0, index)).toISOString(), ...record,
  }));
}

function project(records) {
  const rawEvents = rows(records).map((record, index) => source.makeClaudeRawEvent(
    record, index + 1, 'synthetic.jsonl', analyzerSessionId(SESSION_ID), SESSION_ID,
  ));
  const builder = createClaudeLogicalBuilder({ ...source, rawRef: source.claudeRawRef });
  const session = { rawEvents, logicalEvents: builder.buildLogicalEvents(rawEvents) };
  return {
    session,
    events: session.logicalEvents,
    event: (id) => session.logicalEvents.find((event) => event.callId === id),
    users: () => session.logicalEvents.filter((event) => event.kind === 'user_message'),
    detail: (event, locale = 'en') => buildClaudeEventDetail(session, event.id, event.layer, { locale }),
  };
}

async function indexed(t, records) {
  const claudeHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-analyzer-claude-images-'));
  t.after(() => fsp.rm(claudeHome, { recursive: true, force: true }));
  const repoRoot = path.join(claudeHome, 'repo');
  const container = path.join(claudeHome, 'projects', '-images');
  await fsp.mkdir(repoRoot, { recursive: true });
  await fsp.mkdir(container, { recursive: true });
  const file = path.join(container, `${SESSION_ID}.jsonl`);
  const write = (list) => fsp.writeFile(file, `${rows(list, repoRoot).map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  await write(records);
  const options = { repoRoot, claudeHome };
  const index = await buildClaudeSourceBackedIndex(options);
  const session = await materializeSessionForIndex(index, index.sessionsById.get(analyzerSessionId(SESSION_ID)));
  return { index, options, session, write };
}

const previews = (detail) => detail.inspectorSections.find((section) => section.type === 'image_preview');
const find = (session, predicate) => session.logicalEvents.find(predicate);

test('recorded images are previewed only on the events that own them and read from source', async (t) => {
  const readResult = { type: 'image', file: { base64: PNG, type: 'image/png', originalSize: 17 } };
  const fixture = await indexed(t, [
    user([{ type: 'text', text: 'Look at this' }, image(JPEG, 'image/jpeg'), { type: 'text', text: 'and this' }]),
    call('read', 'Read', { file_path: 'picture.png' }),
    result('read', [image()], { row: { toolUseResult: readResult } }),
    call('browser', 'mcp__synthetic__screenshot'),
    result('browser', [{ type: 'text', text: 'before' }, image(), { type: 'text', text: 'between' }, image(JPEG, 'image/jpeg'), image()]),
    assistant([{ type: 'text', text: 'Done' }]),
    { type: 'api-request-blob', hash: 'synthetic', message: { role: 'user', content: [image()] } },
  ]);
  const { index, session } = fixture;
  const detail = (event, locale = 'en') => buildEventDetailForSession(index, session, event.id, event.layer, { locale });
  const read = (event, previewId) => readImagePreviewForSession(index, session, event.id, previewId, {});

  const expected = [
    [find(session, (event) => event.callId === 'read'), [PNG]],
    [find(session, (event) => event.callId === 'browser'), [PNG, JPEG]],
    [find(session, (event) => event.kind === 'user_message' && event.searchText === 'Look at this'), [JPEG]],
    [find(session, (event) => event.layer === 'protocol' && event.subtype === 'user_image'), [JPEG]],
  ];
  for (const [event, payloads] of expected) {
    const value = await detail(event);
    const section = previews(value);
    assert.equal(value.inspectorSections[0], section);
    assert.equal(section.images.length, payloads.length);
    assert.equal(section.notice, '');
    for (const [position, preview] of section.images.entries()) {
      const bytes = await read(event, preview.previewId);
      assert.equal(bytes.bytes.toString('base64'), payloads[position]);
      assert.equal(bytes.mimeType, preview.mimeType);
      assert.equal(preview.estimatedBytes, bytes.bytes.length);
      assert.equal(preview.src, `/api/sessions/${encodeURIComponent(session.id)}/events/${encodeURIComponent(event.id)}/image-previews/${preview.previewId}`);
    }
    for (const payload of [PNG, JPEG]) assert.equal(JSON.stringify(value).includes(payload), false);
  }
  assert.equal(previews(await detail(expected[0][0], 'zh-CN')).title, '图片预览');
  const message = historyReadTextParts(expected[2][0], await detail(expected[2][0])).find(({ part }) => part === 'message');
  assert.equal(message.text.includes('image_preview'), false, 'History message text stays the message');
  const unowned = [
    find(session, (event) => event.searchText === 'and this'),
    find(session, (event) => event.kind === 'assistant_message'),
    find(session, (event) => event.rawRefs[0].sourceRecordType === 'api-request-blob'),
  ];
  for (const event of unowned) assert.equal(previews(await detail(event)), undefined);

  const [readEvent] = expected[0];
  const [browserPreview] = previews(await detail(expected[1][0])).images;
  assert.equal((await read(readEvent, 'image-3-9')).statusCode, 404);
  assert.equal((await read(readEvent, browserPreview.previewId)).statusCode, 404, 'another event owns this image');
  assert.equal(JSON.stringify(session.rawEvents).includes(PNG), false, 'retained rows keep no image payload');
});

test('a changed image row is stale instead of serving different bytes', async (t) => {
  const records = (payload) => [
    user('Request'), call('read', 'Read', { file_path: 'picture.png' }), result('read', [image(payload)]),
  ];
  const { index, session, write } = await indexed(t, records(PNG));
  const event = find(session, (candidate) => candidate.callId === 'read');
  const replacement = Buffer.from('89504e470d0a1a0a6f74686572646174612121', 'hex').toString('base64');
  await write(records(replacement));
  const response = await readImagePreviewForSession(index, session, event.id, 'image-3-0', {});
  assert.deepEqual([response.statusCode, response.code], [409, 'INDEXED_SOURCE_STALE']);
  assert.equal(response.bytes, undefined);
});

test('a changed toolUseResult image copy is still detected on Raw readback', async (t) => {
  const records = (payload) => [user('Request'), call('read', 'Read'), result('read', [image()], {
    row: { toolUseResult: { type: 'image', file: { base64: payload, type: 'image/png' } } },
  })];
  const { index, session, write } = await indexed(t, records(PNG));
  const { rawId, toolUseResult } = session.rawEvents[2];
  assert.match(toolUseResult.file.base64, /externalized.*sha256/);
  assert.ok((await readIndexedRawRecord(index, session, rawId)).raw.includes(PNG), 'Raw readback keeps the exact source');
  await write(records(Buffer.from('89504e470d0a1a0a73796e746865746900', 'hex').toString('base64')));
  await assert.rejects(readIndexedRawRecord(index, session, rawId), { code: 'INDEXED_SOURCE_STALE' });
});

test('preview ownership survives non-object content and oversized payloads are refused', async (t) => {
  const oversized = 'A'.repeat(16 * 1024 * 1024 + 4);
  const large = 'A'.repeat(16 * 1024 * 1024 - 4);
  const { index, session } = await indexed(t, [
    user('Request'),
    assistant([{ type: 'tool_use', id: 'first', name: 'Read', input: {} }, { type: 'tool_use', id: 'second', name: 'Read', input: {} }]),
    user(['stray', { type: 'tool_result', tool_use_id: 'first', content: [image()] },
      { type: 'tool_result', tool_use_id: 'second', content: [image(JPEG, 'image/jpeg')] }]),
    call('encoded', 'Read'), result('encoded', [image(oversized)]),
    call('decoded', 'Read'), result('decoded', [image(large)]),
    call('within', 'Read'), result('within', [image('A'.repeat(1024))]),
  ]);
  const readOnly = async (id) => {
    const event = find(session, (candidate) => candidate.callId === id);
    const [preview] = previews(await buildEventDetailForSession(index, session, event.id, 'main', { locale: 'en' })).images;
    return readImagePreviewForSession(index, session, event.id, preview.previewId, {});
  };
  assert.equal((await readOnly('first')).bytes.toString('base64'), PNG);
  assert.equal((await readOnly('second')).bytes.toString('base64'), JPEG);
  assert.equal((await readOnly('encoded')).statusCode, 413);
  assert.equal((await readOnly('within')).bytes.length, 768);
  // 16 MiB of base64 decodes to just under 12 MiB, so only the encoded limit applies here.
  assert.equal((await readOnly('decoded')).bytes.length, large.length * 3 / 4);

  const event = find(session, (candidate) => candidate.callId === 'first');
  const [preview] = previews(await buildEventDetailForSession(index, session, event.id, 'main', { locale: 'en' })).images;
  const gone = await readClaudeImagePreview(index, session, event.id, preview.previewId, { readRawRecord: async () => null });
  assert.deepEqual([gone.statusCode, gone.code], [409, 'INDEXED_SOURCE_STALE']);
  const aborted = AbortSignal.abort();
  await assert.rejects(readClaudeImagePreview(index, session, event.id, preview.previewId, {
    signal: aborted, readRawRecord: async () => ({ parsed: {} }),
  }), { name: 'AbortError' });

  const received = [];
  await assert.rejects(readClaudeImagePreview(index, session, event.id, preview.previewId, {
    signal: aborted,
    readRawRecord: (...args) => { received.push(args[3]?.signal); return readClaudeRawRecord(...args); },
  }), { name: 'AbortError' });
  assert.deepEqual(received, [aborted], 'the source scan itself observes cancellation');
});

test('unsupported image shapes never become previews and malformed payloads are refused', async (t) => {
  const rejected = [
    { type: 'image', source: { type: 'url', url: 'https://example.invalid/a.png' } },
    { type: 'image', source: { type: 'file', file_id: 'synthetic' } },
    { type: 'image', source: { type: 'base64', media_type: 'image/svg+xml', data: PNG } },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 7 } },
    { type: 'document', source: { type: 'base64', media_type: 'image/png', data: PNG } },
  ];
  const fixture = project([call('read', 'Read'), result('read', rejected)]);
  assert.equal(previews(fixture.detail(fixture.event('read'))), undefined);

  const { index, session } = await indexed(t, [user('Request'), call('bad', 'Read'), result('bad', [image('not base64!!')])]);
  const event = find(session, (candidate) => candidate.callId === 'bad');
  assert.equal((await readImagePreviewForSession(index, session, event.id, 'image-3-0', {})).statusCode, 422);
});

test('identical images collapse and the preview limit is reported', () => {
  const many = Array.from({ length: 10 }, (_, position) => image(Buffer.from(`synthetic-image-${position}`).toString('base64')));
  const fixture = project([call('many', 'Read'), result('many', [...many, many[0]])]);
  const section = previews(fixture.detail(fixture.event('many')));
  assert.equal(section.images.length, 8);
  assert.match(section.notice, /Showing 8 .* 2 additional/);
});

test('image ownership needs one uniquely paired result block', () => {
  const fixture = project([
    call('pair', 'Read'), result('pair', [image()]), result('pair', [image(JPEG, 'image/jpeg')]),
  ]);
  assert.equal(previews(fixture.detail(fixture.event('pair'))), undefined);
  const unmatched = fixture.events.filter((event) => event.subtype === 'unmatched_tool_result');
  assert.deepEqual(unmatched.map((event) => previews(fixture.detail(event)).images.length), [1, 1]);
});

test('an image in a row beyond the display depth is still previewed from source', async (t) => {
  let nested = { value: 'leaf' };
  for (let depth = 0; depth < 40; depth += 1) nested = { nested };
  const { index, session } = await indexed(t, [
    user('Request'), call('deep', 'mcp__synthetic__screenshot'), result('deep', [image()], { row: { toolUseResult: nested } }),
  ]);
  const event = find(session, (candidate) => candidate.callId === 'deep');
  const [preview] = previews(await buildEventDetailForSession(index, session, event.id, 'main', { locale: 'en' })).images;
  assert.equal((await readIndexedRawRecord(index, session, event.resultRef.rawId)).parsed, null);
  const response = await readImagePreviewForSession(index, session, event.id, preview.previewId, {});
  assert.equal(response.bytes.toString('base64'), PNG);
});

test('reasoning shows the duration recorded for its only thinking block', () => {
  const thinking = (text) => ({ type: 'thinking', thinking: text, signature: 'synthetic' });
  const fixture = project([
    assistant([thinking('')], { thinkingDurationMs: 1234 }),
    assistant([thinking('Readable')], { thinkingDurationMs: 5678 }),
    assistant([thinking('One'), thinking('Two')], { thinkingDurationMs: 9 }),
    assistant([thinking('Invalid duration')], { thinkingDurationMs: -1 }),
    assistant([thinking('Zero')], { thinkingDurationMs: 0 }),
  ]);
  const reasoning = fixture.events.filter((event) => event.kind === 'reasoning');
  assert.deepEqual(reasoning.map((event) => [event.layer, event.label, event.hasReadableReasoning, event.outputStats.durationMs]), [
    ['protocol', 'Empty reasoning', false, 1234],
    ['main', 'Reasoning', true, 5678],
    ['main', 'Reasoning', true, undefined],
    ['main', 'Reasoning', true, undefined],
    ['main', 'Reasoning', true, undefined],
    ['main', 'Reasoning', true, 0],
  ]);
  assert.match(JSON.stringify(fixture.detail(reasoning[0]).timelineSections), /No readable reasoning text was recorded\..*Recorded thinking time: 1234 ms/);
  assert.match(JSON.stringify(fixture.detail(reasoning[1], 'zh-CN').timelineSections), /记录的思考时长：5678 毫秒/);
  assert.equal(fixture.detail(reasoning[2]).timelineSections.length, 1);

  const mixed = project([assistant([thinking(''), { type: 'text', text: 'Visible answer' }], { thinkingDurationMs: 5 })]);
  const sections = JSON.stringify(mixed.detail(mixed.events[0]).timelineSections);
  assert.match(sections, /No readable reasoning text was recorded/);
  assert.equal(sections.includes('Visible answer'), false);
});

test('desktop plan updates are Plan Updates that show only what was requested', () => {
  const fixture = project([
    call('items', PLAN_TOOL, { scope: 'first_task', items: [
      { content: 'First', status: 'completed' }, { content: 'Second', status: 'in_progress' }, { content: 'Third', status: 'pending' },
    ] }),
    result('items', [{ type: 'text', text: 'Plan shown (3 steps).' }]),
    call('advance', PLAN_TOOL, { advance: true }), result('advance', [{ type: 'text', text: 'Plan updated.' }]),
    call('steps', PLAN_TOOL, { done: [2, 'x'], start: 3 }), result('steps', [{ type: 'text', text: 'Plan updated.' }]),
    call('wrap', 'mcp__ccd_turn__wrap_up', { recap: 'Synthetic' }), result('wrap', [{ type: 'text', text: 'Shown.' }]),
  ]);
  assert.deepEqual(['items', 'advance', 'steps'].map((id) => {
    const event = fixture.event(id);
    assert.equal(event.kind, 'mcp_call');
    assert.equal(event.label, 'Plan update');
    assert.equal(planFacet.isPlanUpdateEvent(event), true);
    return event.preview;
  }), ['1/3 · Second', 'advance', 'done 2 · start 3']);
  assert.equal(planFacet.isPlanEvent(fixture.event('wrap')), false);

  const section = (id, locale) => fixture.detail(fixture.event(id), locale).timelineSections
    .find((candidate) => candidate.type === 'plan_update');
  assert.deepEqual(section('items').steps.map((step) => step.status), ['completed', 'in_progress', 'pending']);
  assert.match(section('advance').explanationHtml, /Requested: advance to the next step/);
  assert.match(section('steps', 'zh-CN').explanationHtml, /请求：将步骤 2 标记为完成。 请求：开始步骤 3。/);
  assert.deepEqual(section('steps').steps, []);
});

test('a plan update moved to the background shows its outcome instead of the launch receipt', () => {
  const task = 'kplan';
  const receipt = [{ type: 'text', text: `MCP tool "ccd_turn/update_plan" is still running after 1s. It was moved to the background as task ${task} and keeps running; you'll receive a notification with the result when it completes. You can keep working in the meantime. To stop it, use TaskStop with task_id "${task}". Note: it does not survive exiting this session.` }];
  const launch = [
    { ...call('plan', PLAN_TOOL, { items: [{ content: 'Only step', status: 'in_progress' }] }), uuid: 'plan-call' },
    result('plan', receipt, { row: { sourceToolAssistantUUID: 'plan-call', toolUseResult: structuredClone(receipt) } }),
  ];
  const finished = (status) => user(`<task-notification><task-id>${task}</task-id><status>${status}</status><summary>Synthetic summary</summary><result>Synthetic outcome</result></task-notification>`,
    { origin: { kind: 'task-notification' }, promptSource: 'system' });
  for (const [records, status, outcome] of [
    [launch, 'in_progress', false],
    [[...launch, finished('completed')], 'success', true],
    [[...launch, finished('failed')], 'failed', true],
  ]) {
    const fixture = project(records);
    const event = fixture.event('plan');
    assert.equal(event.status, status);
    for (const locale of ['en', 'zh-CN']) {
      const { timelineSections, inspectorSections } = fixture.detail(event, locale);
      assert.equal(timelineSections[0].type, 'plan_update');
      const timeline = JSON.stringify(timelineSections);
      assert.equal(timeline.includes('Synthetic outcome') && timeline.includes('Synthetic summary'), outcome);
      assert.equal(timeline.includes('is still running'), false);
      assert.ok(JSON.stringify(inspectorSections).includes(task), 'the launch stays traceable');
    }
  }
});

test('host-generated prompts stay in Protocol while SDK and human prompts remain messages', () => {
  const prompt = (text, extra) => user(text, extra);
  const fixture = project([
    prompt('host', { turnOrigin: 'host_synthetic', promptSource: 'sdk' }),
    prompt('host object', { turnOrigin: { kind: 'host_synthetic' } }),
    prompt('sdk', { turnOrigin: 'sdk', promptSource: 'sdk' }),
    prompt('human', { turnOrigin: 'human', origin: { kind: 'human' } }),
    prompt('contradictory', { turnOrigin: 'host_synthetic', origin: { kind: 'human' } }),
    prompt('legacy'),
  ]);
  assert.deepEqual(fixture.events.filter((event) => event.kind === 'user_message').map((event) => event.searchText),
    ['sdk', 'human', 'contradictory', 'legacy']);
  assert.deepEqual(fixture.events.filter((event) => event.layer === 'protocol').map((event) => event.searchText), ['host', 'host object']);

  const interrupted = project([
    prompt('host', { turnOrigin: 'host_synthetic', interruptedByShutdown: true }),
    prompt('meta', { isMeta: true, interruptedByShutdown: true }),
  ]);
  assert.deepEqual(interrupted.events.map((event) => [event.layer, event.kind]),
    [['protocol', 'protocol'], ['main', 'abort'], ['protocol', 'protocol']]);
});

test('a prompt submitted by the desktop app never titles the session', async (t) => {
  const title = async (records) => (await indexed(t, records)).session.title;
  const long = `Resume the\ninterrupted work ${'word '.repeat(60)}`;
  const host = (text) => user(text, { turnOrigin: 'host_synthetic' });
  const lastPrompt = (text) => ({ type: 'last-prompt', lastPrompt: text });
  assert.equal(await title([host('Host resume'), lastPrompt('Host resume')]), SESSION_ID);
  assert.equal(await title([host(long), lastPrompt(`${long.replace(/\s+/g, ' ').slice(0, 200).trim()}…`)]), SESSION_ID);
  assert.equal(await title([host('Host resume'), lastPrompt('Host')]), 'Host', 'only an exact or visibly shortened copy matches');
  assert.equal(await title([host('Host resume'), lastPrompt('/synthetic-command')]), '/synthetic-command');
  assert.equal(await title([lastPrompt('/synthetic-command'), host('Host resume'), lastPrompt('Host resume')]), '/synthetic-command');
  assert.equal(await title([lastPrompt('Fix build'), host('Fix build')]), 'Fix build', 'only an earlier prompt is repeated');
  assert.equal(await title([lastPrompt('Fix build'), host('Host resume'), lastPrompt('…')]), 'Fix build', 'an ellipsis names no prompt');
  for (const content of [{ toString: 1, valueOf: 1 }, null, 5, [null, 'x', { type: 'text' }, { type: 'text', text: null }]]) {
    assert.equal(await title([host(content), lastPrompt('Next step')]), 'Next step', 'malformed content does not stop indexing');
  }
  const withImage = host(`Inspect data:image/png;base64,${PNG}`);
  for (const text of ['Inspect', 'Inspect data', 'Inspect data: rows']) {
    assert.equal(await title([withImage, lastPrompt(text)]), text, 'similar text is not an echo');
  }
  assert.equal(await title([host('Host resume'), user('Human request'), lastPrompt('Host resume')]), 'Human request');
});

test('a title taken from the last prompt never shows embedded data', async (t) => {
  const payload = 'U0VDUkVU'.repeat(16);
  const oneLine = (text) => text.replace(/\n/g, ' ');
  const prompts = {
    inline: `Look data:image/png;base64,${payload} then go`,
    wrapped: `Look\ndata:image/png;base64,${payload.match(/.{32}/g).join('\n')}\nthen go`,
    leading: `data:image/png;base64,${payload} then go`,
    text: `Look data:text/plain,${payload} then go`,
  };
  for (const [name, prompt] of Object.entries(prompts)) {
    const flat = oneLine(prompt);
    for (const lastPrompt of [flat, `${flat.slice(0, 80)}…`, `${flat.slice(0, 12)}…`, `${flat.slice(0, 7)}…`]) {
      const { session } = await indexed(t, [user(prompt, { turnOrigin: 'host_synthetic' }), { type: 'last-prompt', lastPrompt }]);
      assert.equal(session.title, SESSION_ID, `${name}: ${lastPrompt.length}`);
      assert.equal(session.analysis.title, SESSION_ID);
    }
    // The same text from a slash command may title the session, without the data.
    const { session } = await indexed(t, [user('meta', { isMeta: true }), { type: 'last-prompt', lastPrompt: flat }]);
    assert.equal(/U0VD|VDUk/.test(session.analysis.title), false, name);
    assert.match(session.title, /embedded data URL omitted/);
  }
});

test('no Claude title shows embedded data that message redaction leaves in place', async (t) => {
  const payload = 'U0VDUkVU'.repeat(16);
  const meta = user('meta', { isMeta: true });
  const sources = (text) => [
    [user(text)], [meta, { type: 'last-prompt', lastPrompt: text }],
    [meta, { type: 'ai-title', aiTitle: text }], [meta, { type: 'custom-title', customTitle: text }],
  ];
  for (const text of [
    `Look _data:image/png;base64,${payload}_`, `Look d*ata:image/png;base64,${payload}`,
    `Look data:text/plain; charset=utf-8;base64,${payload}`, `Look data:text/plain; charset = utf-8,${payload}`,
    `Look data:text/plain;name="a, b";base64,${payload}`,
    `Look data:text/plain; flag word,${payload}`, `Look data:text/plain ,${payload}`,
    `Look data: text/plain,${payload}`, `Look data: custom/type; a=1,QUJD ${payload}`,
    // The length of the payload makes no difference.
    `Look data: custom/type,${payload.slice(0, 20)}`, `Look data: custom/type,${payload.slice(0, 47)}`,
    `Look **data:text/plain; charset=utf-8,${payload}**`,
    // Message redaction stops at the first space and leaves the rest.
    `Look data:text/plain,QUJD ${payload}`, `Look data:image/png;base64,${payload} then go`,
  ]) {
    for (const records of sources(text)) {
      const { session } = await indexed(t, records);
      assert.equal(session.title, 'Look [embedded data URL omitted; see raw refs]', text.slice(0, 40));
      assert.equal(session.analysis.title, session.title);
    }
  }
  for (const text of [
    'Fix data: a/b, then c', 'Load metadata: x; y, z', 'Parse data: {"url":"a/b","items":[1,2]}',
    'Mount mydata:/app/data,ro', 'Use pgdata:/a, logs:/b', 'Check metadata:app/version, then',
    'Fix data: a, see src/components/session/timeline/rendering/virtualized-list',
    'Fix data: src/session/timeline/rendering/virtualized-list,src/session/timeline',
  ]) {
    for (const records of sources(text)) assert.equal((await indexed(t, records)).session.title, text);
  }
});

test('the session list and the analysis show the same Claude title', async (t) => {
  const meta = user('meta', { isMeta: true });
  for (const text of ['Mount data:/app/data,ro', 'Compare data:train,test', 'Mount mydata:/app/data,ro', 'Look data: a/b,QUJD']) {
    for (const records of [[user(text)], [meta, { type: 'last-prompt', lastPrompt: text }], [meta, { type: 'ai-title', aiTitle: text }]]) {
      const { index, session } = await indexed(t, records);
      const { sessions } = await queryForIndex(index).filterSessions(index, {});
      assert.equal(sessions.find((item) => item.id === session.id).title, session.analysis.title, text);
    }
  }
});

test('a client-interrupted call has an unknown outcome rather than a denial', () => {
  const denied = (id, kind) => [call(id, 'Bash', { command: 'synthetic' }),
    result(id, 'Error', { block: { is_error: true }, row: { toolUseResult: 'Error: Error', toolDenialKind: kind } })];
  const fixture = project([...denied('cut', 'interrupted'), ...denied('denied', 'permission-rule')]);
  assert.deepEqual(['cut', 'denied'].map((id) => [fixture.event(id).status, fixture.event(id).label]),
    [['incomplete', 'Incomplete command'], ['declined', 'Declined command']]);

  const shared = user(['first', 'second'].map((id) => ({ type: 'tool_result', tool_use_id: id, content: 'ok' })), { toolDenialKind: 'interrupted' });
  const ambiguous = project([call('first', 'Bash', { command: 'a' }), call('second', 'Bash', { command: 'b' }), shared]);
  for (const id of ['first', 'second']) assert.equal(ambiguous.event(id).status, 'success');

  // Recorded edits stand even though the outcome does not; a denied call made none.
  const bashEditDiff = { files: [{ filePath: '/synthetic/a.js', hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }] }],
    changedFiles: ['/synthetic/a.js'], moreFiles: 0 };
  const edited = (id, kind) => [call(id, 'Bash', { command: 'synthetic edit' }), result(id, 'Error', {
    block: { is_error: true }, row: { toolUseResult: { stdout: '', stderr: '', interrupted: true, bashEditDiff }, toolDenialKind: kind } })];
  const edits = project([...edited('cut', 'interrupted'), ...edited('denied', 'permission-rule')]);
  assert.deepEqual(['cut', 'denied'].map((id) => [edits.event(id).touchedFiles, edits.detail(edits.event(id)).timelineSections
    .some((section) => section.type === 'diff')]), [[['/synthetic/a.js'], true], [[], false]]);
});

test('retried API connection failures appear as stream errors', () => {
  const error = (extra) => ({ type: 'system', subtype: 'api_error', level: 'error', ...extra });
  const fixture = project([
    error({ error: { formatted: 'Connection reset', message: 'raw message' }, retryAttempt: 2, maxRetries: 10 }),
    error({ error: { message: 'Only a message' } }),
    error({ error: { connection: {} } }),
  ]);
  assert.deepEqual(fixture.events.map((event) => [event.layer, event.kind, event.severity, event.preview]), [
    ['main', 'error', 'error', 'Connection reset (retry 2/10)'],
    ['main', 'error', 'error', 'Only a message'],
    ['protocol', 'protocol', 'normal', fixture.events[2].preview],
  ]);
  assert.equal(fixture.events[0].label, 'Stream error');
  assert.ok(fixture.detail(fixture.events[0], 'zh-CN'));
});

function queued(prompt, attachment = {}, record = {}) {
  return {
    type: 'attachment', ...record,
    attachment: {
      type: 'queued_command', prompt, source_uuid: 'synthetic-prompt', commandMode: 'prompt',
      origin: { kind: 'human' }, humanTurn: true, ...attachment,
    },
  };
}

test('a queued human prompt becomes one user message in its turn', () => {
  const fixture = project([
    { type: 'user', promptId: 'turn-1', message: { role: 'user', content: 'First request' } },
    { type: 'queue-operation', operation: 'enqueue', content: 'Also check this' },
    { type: 'assistant', parentUuid: 'row-0', message: { role: 'assistant', content: [{ type: 'text', text: 'Working' }] } },
    queued('Also check this'),
  ]);
  assert.deepEqual(fixture.users().map((event) => event.searchText), ['First request', 'Also check this']);
  const [, message] = fixture.users();
  assert.deepEqual([message.subtype, message.turnId, message.rawRefs.length], ['queued_command', 'turn-1', 1]);
  assert.match(JSON.stringify(fixture.detail(message).timelineSections), /Also check this/);
  assert.equal(fixture.session.logicalEvents.filter((event) => event.layer === 'main'
    && event.searchText.includes('Also check this')).length, 1);
});

test('queued rows without exclusive human evidence stay in Protocol', () => {
  const request = { type: 'user', promptId: 'turn-1', message: { role: 'user', content: 'First request' } };
  const rejected = {
    peer: [request, queued('text', { origin: { kind: 'peer' } })],
    'missing origin': [request, queued('text', { origin: undefined })],
    'not a human turn': [request, queued('text', { humanTurn: undefined })],
    notification: [request, queued('text', { commandMode: 'task-notification' })],
    'notification-shaped text': [request, queued('<task-notification>synthetic</task-notification>')],
    'slash command': [request, queued('<command-name>/synthetic</command-name>')],
    'meta attachment': [request, queued('text', { isMeta: true })],
    'meta record': [request, queued('text', {}, { isMeta: true })],
    sidechain: [request, queued('text', {}, { isSidechain: true })],
    'missing source identity': [request, queued('text', { source_uuid: '' })],
    'blank source identity': [request, queued('text', { source_uuid: ' \t ' })],
    'structured prompt': [request, queued([{ type: 'text', text: 'text' }])],
    'blank prompt': [request, queued('  ')],
    'ordinary user row exists': [{ ...request, uuid: 'synthetic-prompt' }, queued('First request')],
    'duplicate source identity': [request, queued('text'), queued('text')],
    'source shared with a peer': [request, queued('text'), queued('other', { origin: { kind: 'peer' }, humanTurn: undefined })],
    'source shared with a meta row': [request, queued('text', {}, { isMeta: true }), queued('text')],
    'source shared with a notification': [request, queued('text'), queued('other', { commandMode: 'task-notification' })],
  };
  for (const [name, records] of Object.entries(rejected)) {
    const fixture = project(records);
    assert.deepEqual(fixture.users().map((event) => event.searchText), ['First request'], name);
    assert.ok(fixture.session.rawEvents.every((raw) => fixture.session.logicalEvents
      .some((event) => event.rawRefs.some((ref) => ref.rawId === raw.rawId))), name);
  }
});

test('a compaction owns the uninterrupted run of file references after its boundary', () => {
  const boundary = { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } };
  const summary = { type: 'user', isCompactSummary: true, message: { role: 'user', content: 'Synthetic summary' } };
  const reference = (name) => ({ type: 'attachment', attachment: { type: 'compact_file_reference', path: name } });
  const fixture = project([
    boundary, summary, reference('one.md'), reference('two.md'), boundary, summary, reference('three.md'),
  ]);
  const compactions = fixture.session.logicalEvents.filter((event) => event.kind === 'compaction');
  assert.deepEqual(compactions.map((event) => event.rawRefs.map((ref) => ref.sourceLocator.line)), [[1, 2, 3, 4], [5, 6, 7]]);
  assert.equal(fixture.session.logicalEvents.length, 2);

  const empty = project([boundary, boundary, reference('only.md')]);
  assert.deepEqual(empty.session.logicalEvents.map((event) => event.rawRefs.map((ref) => ref.sourceLocator.line)), [[1], [2, 3]]);

  const later = project([
    boundary, summary,
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Continuing' }] } },
    reference('one.md'), reference('two.md'),
    { type: 'user', message: { role: 'user', content: 'Next request' } },
    reference('later.md'),
  ]);
  assert.equal(later.session.logicalEvents.find((event) => event.kind === 'compaction').rawRefs.length, 4);
  assert.ok(later.session.logicalEvents.some((event) => event.layer === 'protocol'
    && event.searchText.includes('later.md')));
});

async function forked(t, parentRecords, childRecords) {
  const claudeHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-analyzer-claude-fork-'));
  t.after(() => fsp.rm(claudeHome, { recursive: true, force: true }));
  const repoRoot = path.join(claudeHome, 'repo');
  const container = path.join(claudeHome, 'projects', '-fork');
  await fsp.mkdir(repoRoot, { recursive: true });
  await fsp.mkdir(container, { recursive: true });
  const childId = '34343434-5656-4787-8909-121212121212';
  const parent = rows(parentRecords, repoRoot);
  const own = rows(childRecords, repoRoot).map((row, index) => ({ ...row, sessionId: childId, uuid: `child-${index}` }));
  const write = (id, list) => fsp.writeFile(path.join(container, `${id}.jsonl`), `${list.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  // Rows that name their own session are not copies.
  await write(SESSION_ID, parent.map((row) => (row.type === 'system' ? { ...row, session_id: SESSION_ID } : row)));
  await write(childId, [...parent.map((row) => ({ ...row, sessionId: childId, session_id: SESSION_ID })), ...own]);
  const index = await buildClaudeSourceBackedIndex({ repoRoot, claudeHome });
  const read = (id) => materializeSessionForIndex(index, index.sessionsById.get(analyzerSessionId(id)));
  const child = await read(childId);
  assert.equal(child.forkStorageMode, 'materialized');
  assert.equal(child.forkedFromSessionId, analyzerSessionId(SESSION_ID));
  assert.equal(index.sessionsById.get(child.id).title, child.title);
  const next = await buildClaudeSourceBackedIndex({ repoRoot, claudeHome, previousIndex: index });
  assert.equal(next.sessionsById.get(child.id).title, child.title);
  return { child, parent: await read(SESSION_ID) };
}

test('a compaction stays whole when its rows name the session in different fields', () => {
  const only = (record) => ({ ...record, sessionId: undefined, session_id: SESSION_ID });
  const records = [
    { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } },
    user('Synthetic summary', { isCompactSummary: true }),
    { type: 'attachment', attachment: { type: 'compact_file_reference', path: 'one.md' } },
  ];
  for (let mask = 0; mask < 8; mask += 1) {
    const { events } = project(records.map((record, index) => (mask & (1 << index) ? only(record) : record)));
    assert.deepEqual(events.map((event) => [event.kind, event.rawRefs.length]), [['compaction', 3]], `mask ${mask}`);
  }
});

test('a compaction never spans a fork point', async (t) => {
  const reference = (name) => ({ type: 'attachment', attachment: { type: 'compact_file_reference', path: name } });
  const boundary = { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } };
  const summary = user('Synthetic summary', { isCompactSummary: true });
  const history = [user('Parent request'), assistant([{ type: 'text', text: 'Parent answer' }]), boundary];
  const ownRequest = user('Child request');
  const compactionLines = (session) => session.logicalEvents.find((event) => event.kind === 'compaction').rawRefs
    .map((ref) => ref.sourceLocator.line);

  const references = await forked(t, [...history, summary, reference('one.md'), reference('two.md')],
    [reference('three.md'), reference('four.md'), ownRequest]);
  assert.equal(references.child.counts.userMessages, 1, 'the parent history is not counted again');
  assert.deepEqual(references.child.logicalEvents.map((event) => [event.layer, event.subtype]),
    [['protocol', 'compact_file_reference'], ['protocol', 'compact_file_reference'], ['main', 'text']]);
  assert.deepEqual(compactionLines(references.parent), [3, 4, 5, 6]);

  const summaries = await forked(t, history, [summary, reference('one.md'), ownRequest]);
  assert.equal(summaries.child.counts.userMessages, 1);
  assert.deepEqual(summaries.child.logicalEvents.map((event) => event.layer), ['protocol', 'protocol', 'main']);
  assert.deepEqual(compactionLines(summaries.parent), [3]);
});

test('a host prompt copied from the parent does not affect the title of a fork', async (t) => {
  const host = user('Continue the work', { turnOrigin: 'host_synthetic' });
  const answer = assistant([{ type: 'text', text: 'Synthetic answer' }]);
  const lastPrompt = { type: 'last-prompt', lastPrompt: 'Continue…' };
  const copied = await forked(t, [user('Parent request'), host, answer], [lastPrompt, answer]);
  assert.equal(copied.child.title, 'Continue…');
  const own = await forked(t, [user('Parent request'), answer], [host, lastPrompt, answer]);
  assert.equal(own.child.title, '34343434-5656-4787-8909-121212121212');
});

test('a failed background command reports the exit code its notification states', () => {
  const launch = (id) => {
    const [request, receipt] = [call(id, 'Bash', { command: `synthetic ${id}`, run_in_background: true }), result(id, 'Started')];
    return [{ ...request, uuid: `${id}-call` },
      { ...receipt, sourceToolAssistantUUID: `${id}-call`, toolUseResult: { backgroundTaskId: `task-${id}` } }];
  };
  const notified = (id, status, summary) => ({
    type: 'queue-operation', operation: 'enqueue',
    content: `<task-notification>\n<task-id>task-${id}</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>`,
  });
  const fixture = project([
    ...launch('bad'), notified('bad', 'failed', 'Background command "bad" failed with exit code 3'),
    ...launch('text'), notified('text', 'completed', 'Earlier step failed with exit code 9'),
  ]);
  assert.deepEqual(['bad', 'text'].map((id) => [fixture.event(id).status, fixture.event(id).outputStats.exitCode]),
    [['failed', 3], ['success', null]]);
});

test('Raw detail shows PowerShell requests as PowerShell code', () => {
  const fixture = project([call('ps', 'PowerShell', { command: 'Get-Item synthetic' })]);
  const detail = buildClaudeEventDetail(fixture.session, fixture.session.rawEvents[0].rawId, 'raw', { locale: 'en' });
  assert.deepEqual(detail.timelineSections.map(({ type, language }) => [type, language]), [['code', 'powershell']]);
});
