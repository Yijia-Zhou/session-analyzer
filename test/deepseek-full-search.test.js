'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { zstdCompressSync } = require('node:zlib');
const { buildDeepSeekIndex, deepSeekAdapter } = require('../src/deepseek-harness');
const { disposeProjectQueryStore } = require('../src/project-query-store');
const { materializeSessionForIndex, validateIndexOwnershipForCommit,
  buildEventDetailForSession } = require('../src/source-adapters');

const row = (type, seq, data, extra = {}) => ({ type, seq, time: 1000 + seq, data, ...extra });
const text = value => [{ type: 'text', text: value }];
async function fixture(t, records, version = 4, compressed = false) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-full-search-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'repo');
  const sourceHome = path.join(root, 'sessions');
  const dir = path.join(sourceHome, 'project', 'search');
  await fsp.mkdir(repoRoot);
  await fsp.mkdir(dir, { recursive: true });
  const header = { type: 'session', version, id: 'search', createdAt: 1, cwd: repoRoot,
    delegationDepth: 0, ...(version === 4 ? { isSeeded: false } : {}) };
  const lines = [header, ...records].map(record => Buffer.from(`${JSON.stringify(record)}\n`));
  const file = path.join(dir, `session${version ? `.v${version}` : ''}.jsonl${compressed ? '.zstd' : ''}`);
  await fsp.writeFile(file, Buffer.concat(compressed ? lines.map(line => zstdCompressSync(line)) : lines));
  const index = await buildDeepSeekIndex({ sourceHome, repoRoot });
  t.after(() => disposeProjectQueryStore(index.projectQueryStore));
  await validateIndexOwnershipForCommit(index);
  assert.equal(index.sourceDiagnostics.totalCount, 0);
  assert.equal(index.sessions.length, 1);
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  return { index, session };
}

async function matchBoth(f, needle, layer, count = 1) {
  const project = await deepSeekAdapter.query.filterSessions(f.index, { q: needle, layer });
  const timeline = deepSeekAdapter.query.getTimeline(f.index, f.session, { q: needle, layer });
  assert.equal(project.matchingEventTotal, count, `project ${layer}: ${needle.slice(-60)}`);
  assert.equal(timeline.searchEventCount, count, `session ${layer}: ${needle.slice(-60)}`);
  if (count) {
    assert.ok(timeline.events.some(event => event.id === project.sessions[0].searchMatch.latestEvent.id));
  }
}

// A plugin can supply an opaque environment ID. Both project and session
// Raw search also match previews, independently of the searchText field.
for (const [version, compressed] of [[0, false], [4, false], [4, true]]) {
  test(`DeepSeek v${version} environment previews exclude data URLs while Raw preserves the ID (compressed=${compressed})`, async t => {
    const ids = ['data:text/plain,private-marker', 'data:image/png;base64,U0VDUkVUTUFSS0VS', 'saved-environment'];
    const records = ids.map((id, seq) => row('environment/change', seq, { id }));
    const f = await fixture(t, records, version, compressed);
    for (const layer of ['raw', 'protocol']) {
      await matchBoth(f, 'private-marker', layer, 0);
      await matchBoth(f, 'U0VDUkVUTUFSS0VS', layer, 0);
      await matchBoth(f, 'saved-environment', layer);
    }
    for (const record of records) {
      const raw = f.session.rawEvents[record.seq + 1];
      const expected = record.data.id.startsWith('data:') ? '[data URL omitted]' : record.data.id;
      assert.equal(raw.preview, expected);
      const original = await deepSeekAdapter.readRawRecord(f.index, f.session, raw);
      assert.deepEqual(JSON.parse(original.raw), record);
    }
  });
}

// DSH 0.3.0-rc.5 and 0.4.0-rc.2 store names on individual content blocks.
// A tool may return an image without mentioning its name anywhere else.
function imageBlock(name) {
  return { type: 'image', attachment: {
    attachmentId: 'sha256:' + 'a'.repeat(64), name, mediaType: 'image/png', width: 12, height: 9, bytes: 98,
  } };
}

for (const compressed of [false, true]) {
  test(`DeepSeek format 4 Raw search finds tool attachment names without changing the result (compressed=${compressed})`, async t => {
    const image = imageBlock('视图 final.png');
    const result = row('tool/result', 1, { turn: 1, step: 1, message: {
      id: 'receipt', role: 'tool', source: { kind: 'tool', callId: 'capture' }, toolCallId: 'capture',
      content: [...text('capture complete'), image, imageBlock('other-name.png')],
    } }, { sourceEventSeqs: [0], surfaceOp: 'append' });
    const f = await fixture(t, [
      row('tool/call', 0, { turn: 1, step: 1, callId: 'capture', name: 'screenshot', arguments: '{}' }),
      result,
    ], 4, compressed);
    for (const name of ['视图 FINAL.png', 'other-name.png']) {
      await matchBoth(f, name, 'raw');
      await matchBoth(f, name, 'main', 0);
      await matchBoth(f, name, 'protocol', 0);
    }
    await matchBoth(f, 'capture complete', 'main');
    await matchBoth(f, 'capture complete', 'raw');
    await matchBoth(f, image.attachment.attachmentId, 'raw', 0);
    await matchBoth(f, 'image/png', 'raw', 0);
    const [operation] = f.session.logicalEvents.filter(e => e.layer === 'main');
    assert.deepEqual(operation.rawRefs.map(ref => ref.sourceLocator.seq), [0, 1]);
    const raw = await deepSeekAdapter.readRawRecord(f.index, f.session, f.session.rawEvents[2]);
    assert.equal(raw.rawId, operation.rawRefs[1].rawId);
    assert.deepEqual(JSON.parse(raw.raw), result);
  });
}

test('DeepSeek Raw search uses only durable attachment names on native format 4 content', async t => {
  const file = { type: 'file', attachment: { name: 'empty-note.txt', bytes: 0, attachmentId: 'sha256:' + 'b'.repeat(64) } };
  const message = { id: 'prompt', role: 'user', source: { kind: 'user' }, content: [...text('caption'), file, imageBlock('upload.png')] };
  const f = await fixture(t, [
    row('agent/inbox/spliced', 0, { target: 'next-turn', start: 0, inserted: [message] }),
    row('user/message', 1, message, { surfaceOp: 'append' }),
    row('tool/ptc-dispatch', 2, { rootCallId: 'outer', parentCallId: 'outer', subCallId: 'child', name: 'read_image',
      arguments: { nested: imageBlock('argument.png') }, isError: false, content: [imageBlock('returned.png')] }),
  ]);
  for (const name of ['empty-note.txt', 'upload.png']) {
    await matchBoth(f, name, 'raw', 2);
    await matchBoth(f, name, 'main', 0);
    await matchBoth(f, name, 'protocol', 0);
  }
  await matchBoth(f, 'returned.png', 'raw');
  await matchBoth(f, 'returned.png', 'protocol', 0);
  await matchBoth(f, 'argument.png', 'raw', 0);
  const v0 = await fixture(t, [row('user/message', 0, message, { surfaceOp: 'append' })], 0);
  await matchBoth(v0, 'upload.png', 'raw', 0);
});

test('DeepSeek Raw search keeps media, malformed references and nested imitations opaque', async t => {
  const content = [
    ...text('visible caption'), imageBlock('data:plot.png'),
    ...[undefined, {}, 'folder/hidden.png', 'folder\\hidden.png', 'data:,hidden', 'DaTa:;base64,hidden', 'hidden\n.png',
      'hidden' + 'x'.repeat(250)].map(imageBlock),
    { type: 'image', data: 'hiddenData', text: 'hiddenText', attachment: { name: 'hiddenIncomplete.png' } },
    { type: 'image', attachment: { ...imageBlock('hiddenInvalid.png').attachment, attachmentId: 'not-a-digest' } },
    { type: 'image', attachment: { ...imageBlock('hiddenSize.png').attachment, width: 0 } },
    { type: 'image', attachment: { ...imageBlock('hiddenNested.png').attachment, type: 'redacted_thinking' } },
    { type: 'file', attachment: { name: 'hidden' + '字'.repeat(84), bytes: 1, attachmentId: 'sha256:' + 'f'.repeat(64) } },
    { type: 'image', attachment: { ...imageBlock('safe.png').attachment, signature: 'hiddenSignature' }, data: 'hiddenBytes' },
    { type: 'audio', attachment: imageBlock('hiddenAudio.png').attachment },
  ];
  const f = await fixture(t, [
    row('user/message', 0, { id: 'u', role: 'user', source: { kind: 'user' }, content }, { surfaceOp: 'append' }),
    row('hook/result', 1, { content: [imageBlock('hiddenHook.png')] }),
    row('tool/call', 2, { turn: 1, step: 1, name: 'read', callId: 'c', arguments: JSON.stringify(imageBlock('hiddenArg.png')) }),
  ]);
  await matchBoth(f, 'visible caption', 'raw');
  await matchBoth(f, 'safe.png', 'raw');
  await matchBoth(f, 'data:plot.png', 'raw');
  for (const layer of ['main', 'protocol', 'raw']) await matchBoth(f, 'hidden', layer, 0);
});

for (const version of [0, 4]) for (const compressed of [false, true]) {
  test(`DeepSeek full text and independent result search (v${version}, compressed=${compressed})`, async t => {
    const user = row('user/message', 0, { id: 'u', role: 'user', source: { kind: 'user' },
      content: text('前🙂'.repeat(9000) + ' HUMAN_TAIL') }, { surfaceOp: 'append' });
    const call = row('tool/call', 1, { turn: 1, step: 1, callId: 'call', name: 'read_file',
      arguments: JSON.stringify({ path: 'x'.repeat(17000) + ' ARGUMENT_TAIL' }) });
    const result = row('tool/result', 2, { turn: 1, step: 1,
      message: version === 4 ? { id: 'tool-message', role: 'tool', source: { kind: 'tool', callId: 'call' },
        toolCallId: 'call', isError: true, content: text('SHORT_ERROR_NEEDLE') }
        : { role: 'user', source: { kind: 'tool', callId: 'call' }, content: [{ type: 'tool-result',
          toolCallId: 'call', isError: true, content: text('SHORT_ERROR_NEEDLE') }] } }, { surfaceOp: 'append' });
    const protocol = row('hook/result', 3, { content: 'p'.repeat(17000) + ' PROTOCOL_TAIL',
      signature: 'SECRET_SIGNATURE_NEEDLE', image: { type: 'image', data: 'SECRET_MEDIA_NEEDLE' },
      opaque: { type: 'redacted_thinking', data: 'SECRET_OPAQUE_NEEDLE' },
      encrypted_content: 'SECRET_ENCRYPTED_NEEDLE',
      encoded: { type: 'base64', data: 'SECRET_BASE64_NEEDLE' } });
    const f = await fixture(t, [user, call, result, protocol], version, compressed);
    for (const needle of ['HUMAN_TAIL', 'ARGUMENT_TAIL', 'SHORT_ERROR_NEEDLE']) {
      await matchBoth(f, needle, 'main');
      await matchBoth(f, needle, 'raw');
    }
    await matchBoth(f, 'PROTOCOL_TAIL', 'protocol');
    await matchBoth(f, 'PROTOCOL_TAIL', 'raw');
    for (const needle of ['SECRET_SIGNATURE_NEEDLE', 'SECRET_MEDIA_NEEDLE', 'SECRET_OPAQUE_NEEDLE',
      'SECRET_ENCRYPTED_NEEDLE', 'SECRET_BASE64_NEEDLE']) {
      await matchBoth(f, needle, 'protocol', 0);
      await matchBoth(f, needle, 'raw', 0);
    }
    assert.ok(f.session.logicalEvents.every(event => event.preview.length <= 240));
  });
}

test('DeepSeek attempts search settled tails outside Detail budgets and exclude replaced deltas', async t => {
  const stream = [
    { type: 'text-chunks', index: 0, texts: ['STALE_DELTA'], time0: 1, dt: [] },
    { type: 'chunk', time: 2, chunk: { type: 'block-end', index: 0,
      block: { type: 'text', text: 'x'.repeat(17000) + ' SETTLED_TAIL' } } },
    { type: 'reasoning-chunks', index: 1, texts: ['r'.repeat(17000), ' REASONING_TAIL'], time0: 3, dt: [1] },
  ];
  const f = await fixture(t, [row('assistant/attempt', 0, { turn: 1, step: 1, stream })]);
  for (const layer of ['protocol', 'raw']) {
    await matchBoth(f, 'SETTLED_TAIL', layer);
    await matchBoth(f, 'REASONING_TAIL', layer);
    await matchBoth(f, 'STALE_DELTA', layer, 0);
  }
  const detail = await buildEventDetailForSession(f.index, f.session, f.session.logicalEvents[0].id, 'protocol');
  assert.doesNotMatch(JSON.stringify(detail.timelineSections), /SETTLED_TAIL|REASONING_TAIL/);
});

test('DeepSeek nested opaque payloads stay out of Main/Protocol/Raw searches beyond the old prefix', async t => {
  const hidden = ['HIDDEN_BLOB', 'HIDDEN_AUDIO', 'HIDDEN_IMAGE', 'HIDDEN_DOCUMENT', 'HIDDEN_THOUGHT_SIGNATURE'];
  const payload = { text: `${'x'.repeat(20000)} VISIBLE_PAYLOAD_TAIL`, nested: {
    blob: hidden[0], audio: { type: 'audio', data: hidden[1] },
    image: { type: 'output_image', data: hidden[2] }, document: { type: 'document', data: hidden[3] },
    thought_signature: hidden[4],
  } };
  const dispatch = { rootCallId: 'outer', parentCallId: 'outer', subCallId: 'nested',
    name: 'read', arguments: payload };
  const f = await fixture(t, [
    row('tool/call', 0, { turn: 1, step: 1, callId: 'outer', name: 'run_code', arguments: '{"code":"read()"}' }),
    row('tool/ptc-dispatch-start', 1, dispatch),
    row('tool/ptc-dispatch', 2, { ...dispatch, isError: false, content: text('nested complete') }),
    row('tool/result', 3, { turn: 1, step: 1, message: { id: 'outer-result', role: 'tool',
      source: { kind: 'tool', callId: 'outer' }, toolCallId: 'outer', content: text('outer complete') } },
    { surfaceOp: 'append' }),
    row('hook/result', 4, payload),
  ]);
  for (const layer of ['main', 'protocol', 'raw']) {
    for (const needle of hidden) await matchBoth(f, needle, layer, 0);
    await matchBoth(f, 'VISIBLE_PAYLOAD_TAIL', layer, layer === 'raw' ? 3 : 1);
  }
});

for (const version of [0, 4]) for (const compressed of [false, true]) {
  test(`DeepSeek PTC Main search retains safe argument field names (v${version}, compressed=${compressed})`, async t => {
    const prefix = version === 4 ? 'tool/ptc-dispatch' : 'tool/code-dispatch';
    const argumentsValue = {
      text: `${'界'.repeat(17_000)} ARGUMENT_VALUE_TAIL`,
      allowedPtcParameterName: 'visible parameter value',
      nested: { nestedPtcParameterName: 'visible nested value', signature: 'PTC_HIDDEN_SIGNATURE' },
      media: { type: 'image', data: 'PTC_HIDDEN_MEDIA' },
      encrypted_content: 'PTC_HIDDEN_ENCRYPTED',
    };
    const dispatch = { rootCallId: 'outer', parentCallId: 'outer', subCallId: 'nested',
      name: 'read', arguments: argumentsValue };
    const message = version === 4
      ? { id: 'outer-result', role: 'tool', source: { kind: 'tool', callId: 'outer' },
        toolCallId: 'outer', content: text('outer complete') }
      : { role: 'user', source: { kind: 'tool', callId: 'outer' }, content: [{ type: 'tool-result',
        toolCallId: 'outer', content: text('outer complete') }] };
    const f = await fixture(t, [
      row('tool/call', 0, { turn: 1, step: 1, callId: 'outer', name: 'run_code', arguments: '{"code":"read()"}' }),
      row(`${prefix}-start`, 1, dispatch),
      row(prefix, 2, { ...dispatch, isError: false, content: text('nested complete') }),
      row('tool/result', 3, { turn: 1, step: 1, message }, { surfaceOp: 'append' }),
    ], version, compressed);
    const event = f.session.logicalEvents.find(candidate => candidate.id.endsWith(':logical:code-dispatch:nested'));
    assert.ok(event);
    assert.equal(event.status, 'success');
    assert.equal(event.preview, 'nested complete', 'field names cannot match through the display preview');
    assert.deepEqual(event.rawRefs.map(ref => ref.sourceEventType), [`${prefix}-start`, prefix]);
    assert.equal(new Set(event.rawRefs.map(ref => ref.rawId)).size, 2);
    const outer = f.session.logicalEvents.find(candidate => candidate.kind === 'code_mode_operation');
    assert.equal(outer.codeModeOperation.dispatches.length, 1);
    assert.equal(outer.codeModeOperation.dispatches[0].subCallId, 'nested');
    for (const needle of ['allowedPtcParameterName', 'nestedPtcParameterName', 'ARGUMENT_VALUE_TAIL']) {
      await matchBoth(f, needle, 'main');
      await matchBoth(f, needle, 'raw', 2);
      const timeline = deepSeekAdapter.query.getTimeline(f.index, f.session, { q: needle, layer: 'main' });
      assert.deepEqual(timeline.events.filter(candidate => candidate.hasSearchHit).map(candidate => candidate.id), [event.id]);
      assert.equal(timeline.searchMatchCount, 1, 'start/result evidence does not duplicate the Main occurrence');
    }
    for (const needle of ['PTC_HIDDEN_SIGNATURE', 'PTC_HIDDEN_MEDIA', 'PTC_HIDDEN_ENCRYPTED']) {
      for (const layer of ['main', 'protocol', 'raw']) await matchBoth(f, needle, layer, 0);
    }
  });
}

test('DeepSeek JSON string arguments and early previews share opaque exclusions without changing plain arguments', async t => {
  const hidden = ['EARLY_SIGNATURE', 'EARLY_IMAGE', 'EARLY_AUDIO', 'EARLY_BLOB', 'EARLY_ENCRYPTED'];
  const payload = { signature: hidden[0],
    nested: [{ type: 'image', text: hidden[1] }, { type: 'audio', data: hidden[2] }],
    blob: hidden[3], encrypted_content: hidden[4],
    allowedSyntaxKey: 'VISIBLE_ARGUMENT_VALUE' };
  const f = await fixture(t, [
    row('tool/call', 0, { turn: 1, step: 1, callId: 'json', name: 'read', arguments: JSON.stringify(payload) }),
    row('tool/call', 1, { turn: 1, step: 1, callId: 'plain', name: 'read', arguments: 'PLAIN_ARGUMENT { incomplete' }),
    row('hook/result', 2, payload),
    row('hook/result', 3, { arguments: JSON.stringify(payload) }),
  ]);
  for (const layer of ['main', 'protocol', 'raw']) {
    for (const needle of hidden) await matchBoth(f, needle, layer, 0);
    for (const event of [...f.session.logicalEvents, ...f.session.rawEvents]) {
      for (const needle of hidden) assert.equal(event.preview.includes(needle), false, `preview ${needle}`);
    }
  }
  for (const layer of ['main', 'raw']) {
    await matchBoth(f, 'PLAIN_ARGUMENT { incomplete', layer);
  }
  await matchBoth(f, 'allowedSyntaxKey', 'main');
  await matchBoth(f, 'allowedSyntaxKey', 'protocol');
  await matchBoth(f, 'allowedSyntaxKey', 'raw', 2);
  await matchBoth(f, 'VISIBLE_ARGUMENT_VALUE', 'main');
  await matchBoth(f, 'VISIBLE_ARGUMENT_VALUE', 'protocol', 2);
});

for (const opaque of [false, true]) {
  test(`DeepSeek 6000-level JSON string arguments remain searchable without recursive encoding (opaque=${opaque})`, async t => {
    const leaf = JSON.stringify({ allowedSyntaxKey: 'DEEP_ALLOWED_TAIL',
      ...(opaque ? { signature: 'DEEP_HIDDEN_SIGNATURE' } : {}) });
    const args = `${'{"nested":'.repeat(6000)}${leaf}${'}'.repeat(6000)}`;
    assert.doesNotThrow(() => JSON.parse(args));
    const f = await fixture(t, [row('tool/call', 0, {
      turn: 1, step: 1, callId: 'deep', name: 'read', arguments: args,
    })]);
    for (const layer of ['main', 'raw']) {
      await matchBoth(f, 'DEEP_ALLOWED_TAIL', layer);
      await matchBoth(f, 'allowedSyntaxKey', layer);
      await matchBoth(f, 'DEEP_HIDDEN_SIGNATURE', layer, 0);
    }
    await matchBoth(f, 'DEEP_HIDDEN_SIGNATURE', 'protocol', 0);
    const event = f.session.logicalEvents[0];
    assert.ok(event.searchText.length < args.length + 100, 'nesting does not amplify output with indentation');
  });
}

test('DeepSeek >4 MiB event searches tail and a physical chunk boundary without changing identity', async t => {
  const body = 'a'.repeat(4 * 1024 * 1024 - 5) + 'CROSS_BOUNDARY_NEEDLE' + 'b'.repeat(1000000) + ' HUGE_TAIL';
  const f = await fixture(t, [row('user/message', 0, { id: 'large', role: 'user',
    source: { kind: 'user' }, content: text(body) }, { surfaceOp: 'append' })]);
  assert.equal(f.session.logicalEvents.length, 1);
  assert.equal(f.session.rawEvents.length, 2);
  for (const needle of ['HUGE_TAIL', 'CROSS_BOUNDARY_NEEDLE']) {
    await matchBoth(f, needle, 'main');
    await matchBoth(f, needle, 'raw');
  }
});
