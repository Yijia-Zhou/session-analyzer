'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { zstdCompressSync } = require('node:zlib');
const codex = require('../src/codex');
const { buildEventDetailForSession, materializeSessionForIndex } = require('../src/source-adapters');
const ID = 'aaaaaaaa-0919-4919-8919-aaaaaaaaaaaa';
const realtime = (id, type, fields = {}) => ({ type: 'realtime_item', payload: { id, realtime_session_id: 'realtime/one', type, ...fields } });
const segment = (id, role = 'user', text = 'same text') => realtime(id, 'transcript_segment', { role, text });
const settings = (fields = {}, thread_id = ID) => ({ type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id, thread_settings: { model: 'saved-model', reasoning_effort: 'high', ...fields } } });
const control = (marker = true) => ({ type: 'response_item', payload: { type: 'configuration_update', reasoning: { effort: 'high' } }, metadata: { harness_authored_configuration: marker } });

async function fixture(t, records, compressed = false, header = { id: ID }) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-history-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const repoRoot = path.join(home, 'repo');
  await fs.mkdir(path.join(home, 'sessions'), { recursive: true });
  const rows = [{ type: 'session_meta', payload: { ...header, cwd: repoRoot } }, ...records];
  const text = rows.map(JSON.stringify).join('\n') + '\n';
  const file = path.join(home, 'sessions', `rollout-${ID}.jsonl${compressed ? '.zst' : ''}`);
  await fs.writeFile(file, compressed ? zstdCompressSync(Buffer.from(text)) : text);
  const options = { repoRoot, codexHome: home };
  const index = await codex.buildSourceBackedIndex(options);
  const session = await materializeSessionForIndex(index, index.sessionsById.get(ID));
  return { index, session, options, rows };
}

test('persisted segments are independent messages, never text-classified commands or invented turns', async (t) => {
  const { session, index } = await fixture(t, [
    realtime('start', 'realtime_session_started'),
    segment('opaque/a'), segment('opaque_a'), segment('assistant', 'assistant'),
    segment('directive', 'user', '<environment_context><shell>invented</shell></environment_context>'),
    { type: 'event_msg', payload: { type: 'user_message', message: 'same text' } },
    { type: 'event_msg', payload: { type: 'agent_message', delivery: 'async', message: 'same text' } },
    realtime('end', 'realtime_session_closed', { outcome: 'ended' }),
  ]);
  assert.equal(session.counts.messages, 6);
  assert.equal(session.counts.turns, 0);
  assert.equal(session.counts.toolCalls, 0);
  assert.notEqual(session.shell, 'invented');
  const messages = session.logicalEvents.filter((e) => e.channels.includes('realtime_item') && e.layer === 'main');
  assert.equal(messages.length, 4);
  assert.equal(new Set(messages.map((e) => e.id)).size, 4);
  for (const locale of ['en', 'zh-CN']) {
    const detail = await codex.buildHydratedEventDetail(index, session, messages[0].id, 'main', { locale });
    assert.match(JSON.stringify(detail.timelineSections), /same text/);
    assert.match(JSON.stringify(detail), /opaque\/a/);
  }
});

test('sealed voice frames retain speech identity, observation time and physical evidence', async (t) => {
  const frame = (id, role, text) => realtime(id, 'frame', {
    observed_at_ms: 105, channels: { voice_transcript: { role, text } },
  });
  const { index, session, rows } = await fixture(t, [
    frame('one', 'assistant', 'sealed voice answer'), frame('two', 'user', 'sealed voice question'),
    frame('repeat', 'user', 'conflicting frame'), segment('repeat', 'user', 'older segment'),
    frame('invalid', 'tool', 'invalid voice'), frame('empty', 'user', ''),
    realtime('saved', 'session_input_saved', { reason: 'session_end', input: 'saved context', source_event_ids: ['two'] }),
    realtime('end', 'realtime_session_closed', { outcome: 'ended', final_frame_sequence: 0 }),
  ], true);
  assert.equal(session.counts.messages, 2);
  assert.equal(session.counts.turns, 0);
  assert.equal(session.counts.toolCalls, 0);
  const main = session.logicalEvents.filter((event) => event.layer === 'main');
  assert.deepEqual(main.map((event) => event.kind), ['assistant_message', 'user_message']);
  for (const event of main) {
    assert.equal(event.historyFacts.observedAtMs, 105);
    assert.equal(event.historyFacts.type, 'frame');
    assert.equal(event.turnId || '', '');
    const ref = event.rawRefs[0];
    const raw = session.rawEvents.find((row) => row.rawId === ref.rawId);
    assert.deepEqual((await codex.readIndexedCodexRawRecord(index, session, raw)).parsed, rows[ref.line - 1]);
    const detail = await codex.buildHydratedEventDetail(index, session, event.id, 'main', { locale: 'zh-CN' });
    assert.match(JSON.stringify(detail.timelineSections), /sealed voice/);
  }
  assert.equal(codex.query.getTimeline(index, session, { layer: 'main', q: 'sealed voice' }).searchEventCount, 2);
  assert.equal(session.logicalEvents.filter((event) => event.subtype === 'realtime_identity_conflict').length, 2);
  assert.equal(session.logicalEvents.find((event) => event.historyFacts?.outcome === 'ended').historyFacts.finalFrameSequence, 0);
});

test('receipt Detail links explicit unique frames on their recorded realtime session', async t => {
  const frame = id => realtime(id, 'frame', { channels: { voice_transcript: { role: 'user', text: 'speech' } } });
  const foreign = frame('elsewhere');
  foreign.payload.realtime_session_id = 'other';
  const ids = ['dup', 'missing', 'elsewhere', 'two', 'one', 'two'];
  const stamp = { event_id: 'handoff', realtime_session_id: 'realtime/one', observed_at_ms: 5, source_event_ids: ids };
  const message = { type: 'response_item', payload: { type: 'message', id: 'msg', role: 'user',
    internal_chat_message_metadata_passthrough: { turn_id: 'turn' }, content: [{ type: 'input_text', text: 'handoff input' }] },
    metadata: { realtime_handoff: { ...stamp, mode: 'steer', handoff_id: 'h' } } };
  const { session, index } = await fixture(t, [frame('one'), frame('two'), frame('dup'), frame('dup'), foreign,
    realtime('saved', 'session_input_saved', { reason: 'session_end', input: 'saved', input_item_id: 'saved-input', source_event_ids: ids }),
    message, { ...message, payload: { ...message.payload, id: 'chunk' }, metadata: { realtime_session_input: stamp } },
  ], true);
  for (const line of [7, 8, 9]) {
    const owner = session.logicalEvents.find(e => e.rawRefs.some(ref => ref.line === line));
    const detail = await codex.buildHydratedEventDetail(index, session, owner.id, owner.layer);
    const links = detail.inspectorSections.find(s => s.type === 'event_refs' && s.title === 'Referenced realtime frames');
    assert.deepEqual(links?.items.map(item => item.label), ['two', 'one']);
    for (const item of links.items) {
      const target = await codex.buildHydratedEventDetail(index, session, item.id, item.layer);
      assert.equal(target.rawRefs[0].line, item.label === 'two' ? 3 : 2);
    }
  }
});

test('validated receipt Detail retains link identity and reports the unchecked suffix', async t => {
  const missing = Array.from({ length: 125 }, (_, i) => String(i).padEnd(4000, 'x'));
  const saved = (id, ids) => realtime(id, 'session_input_saved', { reason: 'session_end', input: 'saved',
    input_item_id: id + '-input', source_event_ids: ids });
  const large = saved('large', ['source', ...missing]);
  large.payload.extra_fields = missing;
  const { session, index } = await fixture(t, [
    realtime('source', 'frame', { channels: { voice_transcript: { role: 'user', text: 'frame body' } } }),
    large, saved('late', [...missing.slice(0, 32), 'source']),
    { type: 'response_item', payload: { type: 'message', id: 'copy', role: 'user', content: [{ type: 'input_text', text: 'copied' }] },
      metadata: { inherited_user_message: true, realtime_session_input: { event_id: 'saved', realtime_session_id: 'realtime/one',
        observed_at_ms: 5, source_event_ids: ['source'] } } },
    saved('many', ['source', ...Array(5000).fill('missing')]),
  ], true);
  const owner = line => session.logicalEvents.find(e => e.rawRefs.some(ref => ref.line === line));
  const read = event => buildEventDetailForSession(index, session, event.id, event.layer, { locale: 'en' });
  for (const [line, unchecked] of [[3, 94], [4, 1], [5, undefined], [6, 4969]]) {
    const detail = await read(owner(line));
    assert.deepEqual(detail.rawRefs, owner(line).rawRefs);
    const links = detail.inspectorSections.find(s => s.title === 'Referenced realtime frames');
    if (line === 3 || line === 6) {
      assert.equal(links.items[0].layer, 'main');
      assert.equal(links.items[0].id, owner(2).id);
      assert.deepEqual((await read(links.items[0])).rawRefs, owner(2).rawRefs);
    } else assert.equal(links, undefined);
    const limit = detail.inspectorSections.find(s => s.title === 'Realtime source lookup');
    assert.equal(limit?.entries[0].value, unchecked === undefined ? undefined : String(unchecked));
    if (line === 6) {
      const raw = session.rawEvents.find(r => r.rawId === owner(line).rawRefs[0].rawId);
      assert.equal((await codex.readIndexedCodexRawRecord(index, session, raw)).parsed.payload.source_event_ids.length, 5001);
      assert.equal(detail.inspectorSections.find(s => s.type === 'raw_json').value.source_event_ids.length, 32);
    }
  }
});

test('externalized frame or session IDs cannot establish receipt ownership', async t => {
  const imageA = 'data:image/png;base64,AAAA';
  const imageB = 'data:image/png;base64,BBBB';
  const frame = (id, sessionId) => realtime(id, 'frame', { realtime_session_id: sessionId,
    channels: { voice_transcript: { role: 'user', text: 'speech' } } });
  const receipt = (id, sessionId, ids) => realtime(id, 'session_input_saved', { realtime_session_id: sessionId,
    reason: 'chunk', input: 'saved', input_item_id: id + '-input', source_event_ids: ids });
  const { session, index, rows } = await fixture(t, [
    frame(imageA, 'local'), frame('exact', 'local'), receipt('partial', 'local', [imageB, 'exact']),
    frame('other', 'prefix:' + imageA), receipt('foreign', 'prefix:' + imageB, ['other']),
  ], true);
  for (const [line, expected] of [[4, ['exact']], [6, []]]) {
    const owner = session.logicalEvents.find(event => event.rawRefs.some(ref => ref.line === line));
    const detail = await buildEventDetailForSession(index, session, owner.id, owner.layer);
    const links = detail.inspectorSections.find(section => section.title === 'Referenced realtime frames')?.items || [];
    assert.deepEqual(links.map(link => link.label), expected);
    for (const link of links) {
      const target = await buildEventDetailForSession(index, session, link.id, link.layer);
      assert.equal(target.rawRefs[0].line, 3);
    }
    const raw = session.rawEvents.find(raw => raw.rawId === owner.rawRefs[0].rawId);
    assert.deepEqual((await codex.readIndexedCodexRawRecord(index, session, raw)).parsed, rows[line - 1]);
  }
});

test('receipt preview reports clipping even when the filename is the only thread identity', async t => {
  const ids = Array.from({ length: 36 }, (_, i) => 'frame-' + i);
  const { session, index } = await fixture(t, [
    realtime(ids[0], 'frame', { channels: { voice_transcript: { role: 'user', text: 'source' } } }),
    realtime('saved', 'session_input_saved', { reason: 'session_end', input: 'saved', input_item_id: 'm', source_event_ids: ids }),
  ], false, {});
  const owner = session.logicalEvents.find(e => e.rawRefs.some(ref => ref.line === 3));
  const detail = await buildEventDetailForSession(index, session, owner.id, owner.layer);
  assert.ok(!detail.inspectorSections.some(s => ['Referenced realtime frames', 'Realtime source lookup'].includes(s.title)));
  assert.deepEqual(detail.inspectorSections.find(s => s.title === 'Receipt preview').entries, [
    { key: 'Source IDs shown (full list in Raw)', value: '32 / 36' },
  ]);
  assert.deepEqual(detail.inspectorSections.find(s => s.type === 'raw_json').value.source_event_ids, ids.slice(0, 32));
  const raw = session.rawEvents.find(r => r.rawId === owner.rawRefs[0].rawId);
  assert.deepEqual((await codex.readIndexedCodexRawRecord(index, session, raw)).parsed.payload.source_event_ids, ids);
  const rawDetail = await buildEventDetailForSession(index, session, raw.rawId, 'raw');
  const sections = [...rawDetail.timelineSections, ...rawDetail.inspectorSections];
  assert.ok(!sections.some(s => s.title === 'Receipt preview'));
  assert.deepEqual(sections.find(s => s.title === 'Raw JSON').value.payload.source_event_ids, ids);
});

test('remote audio is described as a URL and unmodeled split order remains inspectable', async t => {
  const url = 'https://example.com/recording.mp3';
  const data = 'data:audio/wav;base64,U0VDUkVU';
  const file = { file_id: 'audio-file' };
  const legacy = order => ({ type: 'event_msg', payload: { type: 'user_message', message: '',
    audio: [url], audio_references: [file], audio_order: order } });
  const { session, index } = await fixture(t, [
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [
      { type: 'input_audio', audio_url: url }, { type: 'input_audio', audio_url: data }] } },
    legacy(['file', 'inline']), legacy(['file']),
  ]);
  for (const line of [2, 3, 4]) {
    const event = session.logicalEvents.find(e => e.rawRefs.some(ref => ref.line === line));
    const detail = await buildEventDetailForSession(index, session, event.id, event.layer);
    const fields = detail.inspectorSections;
    const values = fields.find(s => s.title === 'Recorded audio attachments').entries.map(e => e.value);
    assert.ok(values.includes('Remote audio URL · ' + url));
    if (line === 2) assert.ok(values.includes('Inline audio'));
    const residual = fields.find(s => s.title === 'Unmodeled fields');
    assert.deepEqual(residual?.value.audio_order, line === 4 ? ['file'] : undefined);
    assert.equal(fields.some(s => s.title === 'Attachment order'), line === 4);
    assert.doesNotMatch(JSON.stringify(fields), /U0VDUkVU/);
  }
});

test('audio reference previews preserve complete code points at the length limit', async t => {
  const prefix = 'a'.repeat(238);
  const exact = prefix + '🎧';
  const fitsBeforeEllipsis = 'a'.repeat(237) + '🎧';
  const ids = [exact + '.wav', exact, fitsBeforeEllipsis + '.wav'];
  const content = ids.map(file_id => ({ type: 'input_audio', file_id }));
  const { index, session } = await fixture(t, [{ type: 'response_item', payload: { type: 'message', role: 'user', content } }]);
  const owner = session.logicalEvents.find(event => event.rawRefs.some(ref => ref.line === 2));
  const detail = await buildEventDetailForSession(index, session, owner.id, owner.layer);
  const previews = detail.inspectorSections.find(s => s.title === 'Recorded audio attachments').entries;
  assert.deepEqual(previews.map(entry => entry.value), [prefix + '…', exact, fitsBeforeEllipsis + '…'].map(id => 'Audio file reference · ' + id));
  const raw = session.rawEvents.find(event => event.rawId === owner.rawRefs[0].rawId);
  assert.deepEqual((await codex.readIndexedCodexRawRecord(index, session, raw)).parsed.payload.content, content);
});

test('audio extras identify the same source position as their descriptor when the hint moves', async t => {
  const records = [0, 1].map(withHint => ({ type: 'response_item', payload: { type: 'message', role: 'user',
    content: ['A', 'B'].map((file_id, i) => ({ type: 'input_audio', file_id, ...(i === withHint ? { codec_hint: 'wav' } : {}) })) } }));
  const { index, session, rows } = await fixture(t, records);
  for (const i of [0, 1]) {
    const owner = session.logicalEvents.find(e => e.rawRefs.some(ref => ref.line === i + 2));
    const detail = await buildEventDetailForSession(index, session, owner.id, owner.layer);
    const position = `content[${i}]`;
    const descriptor = detail.inspectorSections.find(s => s.title === 'Recorded audio attachments').entries[i];
    assert.deepEqual(descriptor, { key: `${i + 1} · ${position}`, value: `Audio file reference · ${i ? 'B' : 'A'}` });
    const fallback = detail.inspectorSections.find(s => s.title === 'Unmodeled fields').value;
    assert.deepEqual(fallback.content, [{ [position]: { type: 'input_audio', codec_hint: 'wav' } }]);
    const raw = session.rawEvents.find(r => r.rawId === owner.rawRefs[0].rawId);
    assert.deepEqual((await codex.readIndexedCodexRawRecord(index, session, raw)).parsed, rows[i + 1]);
  }
});

test('typed and legacy audio extras keep payload positions across mixed and split arrays', async t => {
  const url = 'data:audio/wav;base64,U0VDUkVU';
  const typed = { type: 'event_msg', payload: { type: 'item_completed', thread_id: ID, turn_id: 't', item: {
      type: 'UserMessage', id: 'typed', content: [{ type: 'audio', file_id: 'first' }, { type: 'audio', audio_url: url, codec_hint: 'wav' }],
  } } };
  const legacy = { type: 'event_msg', payload: { type: 'user_message', message: '', audio: [url],
    audio_references: [{ file_id: 'file', codec_hint: 'wav' }], audio_order: ['inline', 'file'] } };
  for (const [record, position, value] of [[typed, 'item.content[1]', 'Inline audio'], [legacy, 'audio_references[0]', 'Audio file reference · file']]) {
    const { index, session } = await fixture(t, [record]);
    const owner = session.logicalEvents.find(e => e.rawRefs.some(ref => ref.line === 2));
    const detail = await buildEventDetailForSession(index, session, owner.id, owner.layer);
    const fields = detail.inspectorSections;
    const attachment = fields.find(s => s.title === 'Recorded audio attachments').entries[1];
    assert.deepEqual(attachment, { key: '2 · ' + position, value });
    const fallback = fields.find(s => s.title === 'Unmodeled fields').value;
    const remaining = record === typed ? fallback.item.content : fallback.audio_references;
    assert.equal(remaining[0][position].codec_hint, 'wav');
    assert.doesNotMatch(JSON.stringify(fields), /U0VDUkVU/);
  }
});

test('audio-only Detail budgets descriptors once while retaining unrelated fallback fields and exact Raw', async t => {
  const content = Array.from({ length: 2500 }, (_, i) => ({ type: 'input_audio', file_id: String(i).padEnd(200, 'x') }));
  content[0].codec_hint = 'retained-extra';
  content[32].codec_hint = 'outside-descriptor-list';
  const { index, session, rows } = await fixture(t, [{ type: 'response_item',
    payload: { type: 'message', role: 'user', content, reader_note: 'retained-field' } }]);
  const owner = session.logicalEvents.find(e => e.rawRefs.some(ref => ref.line === 2));
  const detail = await buildEventDetailForSession(index, session, owner.id, owner.layer);
  const audio = detail.inspectorSections.find(s => s.title === 'Recorded audio attachments' && s.type === 'kv');
  assert.equal(audio.entries.length, 32);
  assert.equal(audio.entries[31].value, 'Audio file reference · ' + content[31].file_id);
  const fallback = detail.inspectorSections.find(s => s.type === 'raw_json').value;
  assert.equal(fallback.reader_note, 'retained-field');
  assert.deepEqual(fallback.content, [
    { 'content[0]': { type: 'input_audio', codec_hint: 'retained-extra' } },
    { 'content[32]': { type: 'input_audio', codec_hint: 'outside-descriptor-list' } },
  ]);
  const raw = session.rawEvents.find(r => r.rawId === owner.rawRefs[0].rawId);
  assert.deepEqual((await codex.readIndexedCodexRawRecord(index, session, raw)).parsed, rows[1]);
});

test('user shell Detail retains its frame link or recorded file audio on the original Main owner', async t => {
  const text = { type: 'input_text', text: '<user_shell_command>echo example</user_shell_command>' };
  const input = { type: 'message', id: 'accepted', role: 'user', internal_chat_message_metadata_passthrough: { turn_id: 'turn' }, content: [text] };
  const { session, index } = await fixture(t, [
    realtime('source', 'frame', { channels: { voice_transcript: { role: 'user', text: 'speech' } } }),
    { type: 'response_item', payload: input, metadata: { realtime_handoff: { event_id: 'receipt', realtime_session_id: 'realtime/one',
      observed_at_ms: 5, source_event_ids: ['source'], handoff_id: 'h', mode: 'start' } } },
    { type: 'response_item', payload: { ...input, id: 'audio', content: [text, { type: 'input_audio', file_id: 'file-fixture' }] } },
  ]);
  const commands = session.logicalEvents.filter(e => e.kind === 'user_shell_command' && e.layer === 'main');
  assert.deepEqual(commands.map(e => e.rawRefs.map(ref => ref.line)), [[3], [4]]);
  const [receipt, audio] = await Promise.all(commands.map(e => codex.buildHydratedEventDetail(index, session, e.id, e.layer)));
  const links = receipt.inspectorSections.find(s => s.title === 'Referenced realtime frames');
  assert.equal(links?.items[0].id, session.logicalEvents.find(e => e.rawRefs.some(ref => ref.line === 2)).id);
  assert.deepEqual(audio.inspectorSections.find(s => s.title === 'Recorded audio attachments')?.entries.map(e => e.value),
    ['Audio file reference · file-fixture']);
});

test('mixed audio and image fallback keeps the attribution of each remaining content part', async t => {
  const content = [
    { type: 'input_audio', file_id: 'modeled-audio' },
    { type: 'input_image', image_url: 'https://example.invalid/photo.png' },
    { type: 'input_audio', file_id: 'second-audio', codec_hint: 'retained-extra' },
  ];
  const metadata = { turn_id: 'turn', content_item_kinds: ['user.audio', 'user.image', 'user.audio'],
    content_item_metadata: [{ provenance: { type: 'user' } }, { provenance: { type: 'harness', hook: false } }, { provenance: { type: 'user' } }] };
  const { session, index, rows } = await fixture(t, [{ type: 'response_item', payload: {
    type: 'message', role: 'user', content, internal_chat_message_metadata_passthrough: metadata,
  } }]);
  const owner = session.logicalEvents.find(event => event.rawRefs.some(ref => ref.line === 2));
  const detail = await buildEventDetailForSession(index, session, owner.id, owner.layer);
  const residual = detail.inspectorSections.find(section => section.type === 'raw_json').value;
  assert.deepEqual(residual.content, [content[1], { 'content[2]': { type: 'input_audio', codec_hint: 'retained-extra' } }]);
  assert.deepEqual(residual.internal_chat_message_metadata_passthrough, { turn_id: 'turn',
    content_item_kinds: metadata.content_item_kinds.slice(1), content_item_metadata: metadata.content_item_metadata.slice(1) });
  assert.deepEqual(detail.inspectorSections.find(s => s.title === 'Recorded audio attachments').entries.map(e => e.value),
    ['Audio file reference · modeled-audio', 'Audio file reference · second-audio']);
  const raw = session.rawEvents.find(raw => raw.rawId === owner.rawRefs[0].rawId);
  assert.deepEqual((await codex.readIndexedCodexRawRecord(index, session, raw)).parsed, rows[1]);
});

test('message Detail describes file and inline audio, legacy order and local paths without media bytes', async t => {
  const audio_url = 'data:audio/wav;base64,U0VDUkVU';
  const file = { file_id: 'file-example' };
  const legacy = (message, fields) => ({ type: 'event_msg', payload: { type: 'user_message', message, ...fields } });
  const { session, index } = await fixture(t, [
    legacy('ordered', { audio: [audio_url], audio_references: [file], audio_order: ['file', 'inline'], local_audio: ['demo.wav'] }),
    legacy('older', { audio: [audio_url], audio_references: [file, { audio_url }] }),
    legacy('incomplete', { audio: [audio_url], audio_references: [file], audio_order: ['file'] }),
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_audio', ...file }] } },
    legacy('malformed', { audio: [audio_url], audio_references: [{ audio_url: '' }, file] }),
    legacy('partial repeated recording', { audio: [audio_url, audio_url], audio_references: [file, { audio_url }] }),
  ]);
  for (const [line, expected] of [[2, ['Audio file reference · file-example', 'Inline audio', 'Local audio path · demo.wav']],
    [3, ['Audio file reference · file-example', 'Inline audio']], [4, ['Inline audio', 'Audio file reference · file-example']],
    [5, ['Audio file reference · file-example']], [6, ['Inline audio', 'Audio file reference · file-example']],
    [7, ['Audio file reference · file-example', 'Inline audio', 'Inline audio']]]) {
    const owner = session.logicalEvents.find(e => e.rawRefs.some(ref => ref.line === line));
    const detail = await codex.buildHydratedEventDetail(index, session, owner.id, owner.layer);
    const section = detail.inspectorSections.find(s => s.title === 'Recorded audio attachments');
    assert.deepEqual(section?.entries.map(e => e.value), expected);
    assert.equal(detail.inspectorSections.some(s => s.title === 'Attachment order'), [2, 4, 6, 7].includes(line));
    assert.doesNotMatch(JSON.stringify(section), /U0VDUkVU/);
  }
});

test('paired user rows retain their separately recorded audio references', async t => {
  const text = 'same submitted text';
  const { index, session } = await fixture(t, [
    { type: 'response_item', payload: { type: 'message', id: 'msg', role: 'user',
      content: [{ type: 'input_text', text }, { type: 'input_audio', file_id: 'prepared-file' }] } },
    { type: 'event_msg', payload: { type: 'item_completed', thread_id: ID, turn_id: 'turn', item: {
      type: 'UserMessage', id: 'msg', content: [{ type: 'text', text, text_elements: [] }, { type: 'audio', file_id: 'typed-file' }],
    } } },
  ]);
  const [message] = session.logicalEvents.filter(event => event.kind === 'user_message');
  assert.deepEqual(message.rawRefs.map(ref => ref.line), [2, 3]);
  const detail = await codex.buildHydratedEventDetail(index, session, message.id, 'main');
  const sources = detail.inspectorSections.filter(section => section.title === 'Recorded audio attachments');
  assert.deepEqual(sources.map(s => s.entries.map(e => e.value)), [
    ['2', 'Audio file reference · prepared-file'], ['3', 'Audio file reference · typed-file'],
  ]);
});

test('resident, compact and reused Detail keep frame links and typed audio descriptors', async t => {
  const { index: cold, options } = await fixture(t, [
    realtime('origin', 'frame', { channels: { voice_transcript: { role: 'user', text: 'speech' } } }),
    realtime('accepted', 'turn_input_accepted', { turn_id: 't', handoff_id: 'h', mode: 'start', input: 'text', input_item_id: 'm',
      source_event_ids: ['data:image/png;base64,BBBB', 'origin'] }),
    { type: 'event_msg', payload: { type: 'item_completed', thread_id: ID, turn_id: 't', item: {
      type: 'UserMessage', id: 'audio', content: [{ type: 'audio', file_id: 'ref' }, { type: 'local_audio', path: 'local.wav' }],
    } } },
    realtime('data:image/png;base64,AAAA', 'frame', { channels: { voice_transcript: { role: 'user', text: 'other' } } }),
  ]);
  const warm = await codex.buildSourceBackedIndex({ ...options, previousIndex: cold });
  assert.equal(warm.totals.reusedFileCount, 1);
  const resident = await codex.__testOnly.buildUncompactedIndexForDetailTests(options);
  for (const index of [resident, await codex.buildIndex(options), cold, warm]) {
    const indexed = index.sessionsById.get(ID);
    const session = indexed.logicalEvents ? indexed : await materializeSessionForIndex(index, indexed);
    const detail = async line => {
      const e = session.logicalEvents.find(e => e.rawRefs.some(ref => ref.line === line));
      return index === resident ? codex.buildEventDetail(session, e.id, e.layer) : codex.buildHydratedEventDetail(index, session, e.id, e.layer);
    };
    const link = (await detail(3)).inspectorSections.find(s => s.title === 'Referenced realtime frames');
    assert.deepEqual(link?.items.map(item => item.id), [(await detail(2)).id]);
    const audio = (await detail(4)).inspectorSections.find(s => s.title === 'Recorded audio attachments');
    assert.deepEqual(audio?.entries.map(e => e.value), ['Audio file reference · ref', 'Local audio path · local.wav']);
  }
});

test('voice frame detail bounds rendering, retains the searchable tail and counts sealed whitespace', async (t) => {
  const voice = (id, text) => realtime(id, 'frame', { channels: { voice_transcript: { role: 'assistant', text } } });
  const { index, session } = await fixture(t, [
    voice('medium', 'a'.repeat(16000) + 'medium-tail'),
    voice('large', 'a'.repeat(16000) + 'only-in-middle' + 'b'.repeat(16000) + 'large-tail'),
    voice('whitespace', ' \t\n'),
    voice('media', 'a'.repeat(18000) + ' data:audio/wav;base64,' + 'ABCD'.repeat(9000) + 'PRIVATEBLOCK end'),
    voice('unicode', 'a'.repeat(15999) + '😀' + 'middle' + '😀' + 'b'.repeat(15999)),
  ]);
  const main = session.logicalEvents.filter(e => e.layer === 'main');
  assert.equal(main.length, 5);
  for (const [i, tail] of ['medium-tail', 'large-tail'].entries()) {
    const detail = await codex.buildHydratedEventDetail(index, session, main[i].id, 'main', { locale: 'en' });
    const rendered = JSON.stringify(detail.timelineSections);
    assert.ok(rendered.includes(tail));
    assert.equal(rendered.includes('Speech is shortened'), i === 1);
    assert.ok(!rendered.includes('only-in-middle'));
  }
  assert.equal(codex.query.getTimeline(index, session, { layer: 'main', q: 'only-in-middle' }).searchEventCount, 1);
  const physical = session.rawEvents.find(r => r.rawId === main[1].rawRefs[0].rawId);
  assert.match((await codex.readIndexedCodexRawRecord(index, session, physical)).raw, /only-in-middle/);
  const media = await codex.buildHydratedEventDetail(index, session, main[3].id, 'main');
  assert.doesNotMatch(JSON.stringify(media.timelineSections), /PRIVATEBLOCK|ABCDABCD/);
  const unicode = await codex.buildHydratedEventDetail(index, session, main[4].id, 'main');
  const body = unicode.timelineSections.find(section => section.type === 'markdown');
  assert.ok(body.html.isWellFormed());
});

test('settings, recorded context and positional controls stay separate Protocol evidence', async (t) => {
  const { index, session } = await fixture(t, [settings({ service_tier: null }), settings(), settings({}, 'foreign'),
    { type: 'turn_context', payload: { turn_id: 'turn-1', model: 'captured-model', effort: 'low', summary: 'auto', realtime_active: true } },
    control(), control(false), control('true'),
  ]);
  assert.equal(session.counts.messages, 0);
  assert.equal(session.counts.toolCalls, 0);
  assert.equal(session.counts.turns, 1);
  for (const event of session.logicalEvents.filter((e) => e.subtype === 'configuration_update')) {
    assert.equal(event.turnId, '');
    const detail = await codex.buildHydratedEventDetail(index, session, event.id, 'protocol', { locale: 'en' });
    assert.match(JSON.stringify(detail), /Positional|positional/);
  }
  const snapshot = session.logicalEvents.find((e) => e.subtype === 'thread_settings_applied');
  assert.ok(snapshot);
  const detail = await codex.buildHydratedEventDetail(index, session, snapshot.id, 'protocol', { locale: 'en' });
  assert.match(JSON.stringify(detail), /saved-model/);
  assert.match(JSON.stringify(detail), /Applied thread settings/);
});

for (const compressed of [false, true]) {
  test(`persisted configuration searches complete admitted facts beyond previews (compressed=${compressed})`, async t => {
    const { index, session } = await fixture(t, [
      settings({ model: `${'model-'.repeat(50)}MODEL_TAIL`, model_provider_id: 'PROVIDER_TAIL',
        reasoning_effort: 'xhigh', unmodeled: 'UNADMITTED_SEARCH_SECRET' }),
      { type: 'response_item', payload: { type: 'configuration_update',
        reasoning: { effort: `${'future-'.repeat(50)}CONTROL_TAIL` } } },
    ], compressed);
    const snapshot = session.logicalEvents.find(event => event.subtype === 'thread_settings_applied');
    assert.ok(snapshot.preview.length <= 240);
    assert.doesNotMatch(snapshot.preview, /MODEL_TAIL|PROVIDER_TAIL|xhigh/);
    for (const layer of ['protocol', 'raw']) {
      for (const q of ['MODEL_TAIL', 'PROVIDER_TAIL', 'xhigh', 'CONTROL_TAIL']) {
        const project = await codex.query.filterSessions(index, { q, layer });
        const timeline = await codex.query.getTimelineAsync(index, session, { q, layer });
        assert.equal(project.matchingEventTotal, 1, `${layer}/${q} project`);
        assert.equal(timeline.searchEventCount, 1, `${layer}/${q} session`);
        assert.equal(timeline.searchMatchCount, 1, `${layer}/${q} occurrences`);
      }
      assert.equal((await codex.query.filterSessions(index, { q: 'UNADMITTED_SEARCH_SECRET', layer })).total, 0);
    }
    const raw = session.rawEvents.find(event => event.payloadType === 'thread_settings_applied');
    const source = await codex.readIndexedCodexRawRecord(index, session, raw);
    assert.equal(source.parsed.payload.thread_settings.unmodeled, 'UNADMITTED_SEARCH_SECRET');
  });
}

test('configuration provenance uses only the exact root boolean; context snapshots retain distinct evidence', async (t) => {
  const records = [control(true), control(false), control('true'), control(null),
    { type: 'response_item', payload: { type: 'configuration_update', reasoning: { effort: 'future-effort' }, metadata: { harness_authored_configuration: true } } },
    { type: 'response_item', payload: { type: 'configuration_update', reasoning: { effort: 'low' } } },
    settings({ reasoning_effort: null, reasoning_summary: null, service_tier: null }),
    settings({}, undefined),
    { type: 'turn_context', payload: { model: 'captured', effort: 'low', root_turn_id: 'attribution-only', realtime_active: true, summary: 'auto' } },
    { type: 'turn_context', payload: { turn_id: 'same-turn', model: 'captured', effort: 'medium' } },
    { type: 'compacted', payload: { message: 'compaction' } },
    { type: 'turn_context', payload: { turn_id: 'same-turn', model: 'captured-after', effort: 'high' } },
  ];
  delete records[7].payload.thread_id;
  const { session, index } = await fixture(t, records);
  const controls = session.logicalEvents.filter((e) => e.subtype === 'configuration_update');
  assert.deepEqual(controls.map((e) => e.historyFacts.harnessAuthored), [true, false, false, false, false, false]);
  assert.equal(controls[4].historyFacts.effort, 'future-effort');
  assert.equal(session.counts.turns, 1);
  assert.equal(session.counts.messages, 0);
  const contexts = session.logicalEvents.filter((e) => e.subtype === 'turn_context');
  assert.equal(contexts.length, 3);
  assert.equal(contexts[0].turnId, '');
  assert.equal(new Set(contexts.map((e) => e.id)).size, 3);
  const snapshots = session.logicalEvents.filter((e) => e.subtype === 'thread_settings_applied');
  assert.equal(snapshots[0].historyFacts.values.reasoning_effort, null);
  assert.equal(Object.hasOwn(snapshots[1].historyFacts, 'threadId'), false);
  const detail = await codex.buildHydratedEventDetail(index, session, contexts[0].id, 'protocol');
  assert.match(JSON.stringify(detail), /compatibility-only/);
  assert.match(JSON.stringify(detail), /attribution-only/);
});

test('captured realtime transport remains Raw-only text evidence and nested settings stay bounded', async (t) => {
  const records = [segment('committed', 'assistant', 'committed response'),
    ...['realtime_conversation_realtime', 'realtime_conversation_sdp'].map((type) => ({ type: 'event_msg', payload: {
      type, payload: { HistoryTranscriptDelta: { item_id: 'committed', delta: 'TRANSIENT_SECRET' } }, sdp: 'SDP_SECRET',
    } })),
    settings({ collaboration_mode: { mode: 'plan', settings: { model: 'nested-selection', developer_instructions: 'private instructions'.repeat(2000) } },
      permission_profile: { type: 'managed', file_system: { type: 'restricted', entries: Array(100).fill({ path: 'unmodeled-path' }) }, network: 'enabled' },
      approval_policy: 'on-request', approvals_reviewer: 'guardian', disabled_plugin_ids: ['plugin-evidence'] }),
  ];
  const { session, index } = await fixture(t, records);
  assert.equal(session.counts.assistantMessages, 1);
  const transient = session.rawEvents.filter((r) => r.payloadType.startsWith('realtime_conversation_'));
  assert.equal(transient.length, 2);
  assert.ok(transient.every((r) => r.messageText === '' && r.searchText === ''));
  assert.equal(session.logicalEvents.some((e) => e.searchText.includes('TRANSIENT_SECRET')), false);
  const snapshot = session.logicalEvents.find((e) => e.subtype === 'thread_settings_applied');
  assert.equal(snapshot.historyFacts.values.collaboration_mode, 'plan');
  assert.equal(snapshot.historyFacts.values.permission_profile, 'managed');
  assert.ok(JSON.stringify(snapshot.historyFacts).length < 1000);
  assert.equal(snapshot.preview.includes('unmodeled-path'), false);
  const read = await codex.readIndexedCodexRawRecord(index, session, transient[0]);
  assert.match(read.raw, /TRANSIENT_SECRET/);
});

test('accepted inherited history stays parent-owned and cannot satisfy a child promotion', async (t) => {
  const { options, rows: parent } = await fixture(t, [segment('parent'), settings(),
    { type: 'event_msg', payload: { type: 'item_completed', thread_id: ID, turn_id: 'parent-turn', item: { type: 'FutureItem', id: 'parent-item' } } },
  ]);
  const childId = 'bbbbbbbb-0919-4919-8919-bbbbbbbbbbbb';
  const child = [{ type: 'session_meta', timestamp: '2026-09-19T12:00:00Z', payload: { id: childId, cwd: options.repoRoot, forked_from_id: ID } },
    ...parent, segment('child', 'user', 'child-owned'),
    realtime('child-promotion', 'bem_item_promoted', { turn_id: 'parent-turn', item_id: 'parent-item', presentation: { type: 'whole_item' } }), settings({}, ID),
  ];
  await fs.writeFile(path.join(options.codexHome, 'sessions', `rollout-${childId}.jsonl`), child.map(JSON.stringify).join('\n') + '\n');
  const index = await codex.buildSourceBackedIndex(options);
  const session = await materializeSessionForIndex(index, index.sessionsById.get(childId));
  assert.equal(session.forkStorageMode, 'materialized');
  assert.equal(session.counts.userMessages, 1);
  assert.equal(session.logicalEvents.some((e) => e.historyFacts?.itemId === 'parent'), false);
  const promotion = session.logicalEvents.find((e) => e.subtype === 'bem_item_promoted');
  const detail = await codex.buildHydratedEventDetail(index, session, promotion.id, 'protocol');
  assert.equal(detail.inspectorSections.some((s) => s.type === 'event_refs'), false);
  const snapshot = session.logicalEvents.find((e) => e.subtype === 'thread_settings_applied');
  const settingsDetail = await codex.buildHydratedEventDetail(index, session, snapshot.id, 'protocol');
  assert.match(JSON.stringify(settingsDetail), /Foreign logical thread/);
});

test('unknown and malformed history stays inspectable; repeated identities never choose conflicting content', async (t) => {
  const malformed = [
    realtime('future', 'future_variant', { secret: 'future-data' }),
    segment('role', 'system'), realtime('close', 'realtime_session_closed', { outcome: 'future' }),
    realtime('promotion', 'bem_item_promoted', { turn_id: 'target-turn', item_id: 'target-item', presentation: { type: 'future' } }),
    segment('', 'user'), segment(42, 'user'), segment('conflict'), segment('conflict', 'assistant', 'other text'),
    segment('mirror'), segment('mirror'),
    { type: 'event_msg', payload: { type: 'thread_settings_applied', model: 'flat-unproven' } },
    { type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings: [] } },
    { type: 'response_item', payload: { type: 'configuration_update', reasoning: 'high' } },
    { type: 'future_root', payload: { value: 42 } },
  ];
  const { index, session } = await fixture(t, malformed);
  assert.equal(session.counts.messages, 0);
  assert.equal(session.counts.turns, 0);
  assert.equal(session.logicalEvents.length, malformed.length + 1);
  for (const raw of session.rawEvents.slice(1)) {
    const read = await codex.readIndexedCodexRawRecord(index, session, raw);
    assert.equal(read.raw, JSON.stringify(malformed[raw.line - 2]));
  }
});

test('promotion resolves exact later targets, retains presentations and never steals Raw ownership', async (t) => {
  const promotion = (id, presentation, item_id = 'agent-item') => realtime(id, 'bem_item_promoted', { turn_id: 'agent-turn', item_id, presentation });
  const target = (itemId, threadId = ID, type = 'AgentMessage') => ({ type: 'event_msg', payload: {
    type: 'item_completed', thread_id: threadId, turn_id: 'agent-turn', item: {
      type, id: itemId, delivery: 'async', content: [{ type: 'Text', text: 'Backing answer' }],
    },
  } });
  const records = [segment('before'),
    ...[{ type: 'whole_item' }, { type: 'inline_markdown' }, { type: 'inline_visualization', index: 0 }, { type: 'inline_visualization', index: 1 }].map((p, i) => promotion(`p${i}`, p)),
    segment('after', 'assistant'), target('agent-item'),
    promotion('missing', { type: 'whole_item' }, 'missing'),
    promotion('foreign', { type: 'whole_item' }, 'foreign'), target('foreign', 'foreign-thread'),
    promotion('ambiguous', { type: 'whole_item' }, 'duplicate'), target('duplicate'), target('duplicate'),
    promotion('raw', { type: 'whole_item' }, 'raw-target'), target('raw-target', ID, 'FutureItem'),
  ];
  const { index, session } = await fixture(t, records);
  const promotions = session.logicalEvents.filter((e) => e.subtype === 'bem_item_promoted');
  assert.equal(promotions.length, 8);
  assert.equal(session.counts.toolCalls, 0);
  for (const event of promotions) {
    assert.equal(event.turnId, '');
    assert.equal(event.rawRefs.length, 1);
    const detail = await codex.buildHydratedEventDetail(index, session, event.id, 'protocol', { locale: 'en' });
    const refs = detail.inspectorSections.find((s) => s.type === 'event_refs');
    if (['missing', 'foreign', 'ambiguous'].includes(event.historyFacts.itemId)) {
      assert.equal(refs, undefined);
      assert.match(JSON.stringify(detail), /Unresolved reference/);
    } else {
      assert.equal(refs.items.length, 1);
      assert.equal(refs.items[0].layer, event.historyFacts.itemId === 'raw' ? 'raw' : 'main');
    }
  }
});

for (const compressed of [false, true]) test(`history source lifecycle and exact readback (${compressed ? 'zstd' : 'jsonl'})`, async (t) => {
  const records = [
    { ...segment('first', 'user', 'searchable 你好'), ordinal: 12, timestamp: '2026-09-19T10:02:00Z' },
    { ...control(), ordinal: 30, timestamp: '2026-09-19T10:01:00Z' },
    { ...segment('second', 'assistant', 'searchable answer'), ordinal: 33, timestamp: '2026-09-19T10:01:00Z' },
    settings({ service_tier: null, collaboration_mode: { mode: 'plan', settings: { model: 'not-effective' } } }),
    { ...segment('third'), payload: { ...segment('third').payload, realtime_session_id: 'realtime/two' } },
    realtime('failed', 'realtime_session_closed', { outcome: 'failed' }),
  ];
  let { index, session, options, rows } = await fixture(t, records, compressed);
  for (let pass = 0; pass < 2; pass += 1) {
    assert.equal(session.counts.messages, 3);
    assert.equal(session.counts.errors, 0);
    assert.equal(session.counts.turns, 0);
    assert.deepEqual(session.logicalEvents.map((e) => e.rawRefs[0].line), [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(index.sessionsById.get(ID).rawEvents, undefined);
    assert.ok(session.rawEvents.every((r) => !Object.hasOwn(r, 'parsed') && !Object.hasOwn(r, 'payload')));
    for (const raw of session.rawEvents) {
      const record = await codex.readIndexedCodexRawRecord(index, session, raw);
      assert.equal(record.raw, JSON.stringify(rows[raw.line - 1]));
    }
    for (const locale of ['en', 'zh-CN']) for (const event of session.logicalEvents.slice(1)) {
      const detail = await codex.buildHydratedEventDetail(index, session, event.id, event.layer, { locale });
      assert.ok(detail.timelineSections.length + detail.inspectorSections.length > 0);
      if (event.subtype === 'thread_settings_applied') assert.match(JSON.stringify(detail), locale === 'en' ? /Applied thread settings/ : /已应用的线程设置/);
    }
    const timeline = codex.getTimeline(index, session, { layer: 'main', q: 'searchable', locale: 'en', offset: 0, limit: 100 });
    assert.equal(timeline.searchEventCount, 2);
    const matches = await codex.filterSessions(index, { q: 'searchable', layer: 'main', locale: 'en', offset: 0, limit: 100 });
    assert.ok(JSON.stringify(matches).includes(ID));
    index = await codex.buildSourceBackedIndex({ ...options, previousIndex: index });
    assert.equal(index.totals.reusedFileCount, 1);
    session = await materializeSessionForIndex(index, index.sessionsById.get(ID));
  }
});
