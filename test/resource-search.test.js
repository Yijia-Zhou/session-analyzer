'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { requireSourceAdapter, materializeSessionForIndex,
  readIndexedRawRecord } = require('../src/source-adapters');
const { createHistoryService } = require('./helpers/full-history-service');
const { createOpenCodeFixture, enableOpenCodePartSchema, insertPart, TIME } = require('./helpers/opencode-fixture');

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const bytes = text => Buffer.from(text).toString('base64');
const resource = (name, mimeType, blob) => ({ type: 'resource', resource: { uri: 'file:///' + name, mimeType, blob } });
const input = {
  attachment: resource('argument.bin', 'application/octet-stream', bytes('input bytes')),
  blob: 'ORDINARY_BLOB_PROSE', note: 'ARGUMENT_NOTE',
  caption: '{"uri":"file:///example","blob":"QUOTED_BLOB_TEXT"}',
  nested: { uri: 'file:///note.txt', blob: { text: 'NESTED_BLOB_TEXT' } },
};
const example = JSON.stringify({ uri: 'file:///note.txt', prefix: 'x'.repeat(300), blob: 'LITERAL_BLOB_NOTE' });
const content = [resource('pixel.png', 'image/png', png), { type: 'text', text: 'RESULT_NOTE' }];
const metadata = { saved: resource('report.pdf', 'application/pdf', bytes('receipt bytes')), note: 'RECEIPT_NOTE' };
const unpaired = [resource('loose.wav', 'audio/wav', bytes('unpaired bytes')), { type: 'text', text: 'UNPAIRED_NOTE' }];
const sessionMetadata = JSON.stringify({ attachment: resource('session.zip', 'application/zip', bytes('session bytes')), note: 'SESSION_NOTE' });
const hidden = [bytes('session bytes'), png.slice(0, 32), bytes('input bytes'), bytes('receipt bytes'), bytes('unpaired bytes')];
const pairedText = ['argument.bin', 'application/octet-stream', 'ORDINARY_BLOB_PROSE', 'ARGUMENT_NOTE',
  'QUOTED_BLOB_TEXT', 'NESTED_BLOB_TEXT', 'LITERAL_BLOB_NOTE',
  'pixel.png', 'image/png', 'RESULT_NOTE', 'report.pdf', 'application/pdf', 'RECEIPT_NOTE'];
const unpairedText = ['loose.wav', 'audio/wav', 'UNPAIRED_NOTE'];

function transcript(source, cwd) {
  const sessionId = 'native-session';
  if (source === 'qoder') {
    const message = (type, uuid, parentUuid, blocks, extra) => ({
      sessionId, cwd, type, uuid, parentUuid, timestamp: new Date(TIME).toISOString(),
      isSidechain: false, message: { role: type, content: blocks }, ...extra,
    });
    return [
      message('user', 'u', null, [{ type: 'text', text: 'Read the saved result' }]),
      message('assistant', 'c', 'u', [{ type: 'tool_use', id: 'call', name: 'inspect', input }]),
      message('user', 'r', 'c', [{ type: 'tool_result', tool_use_id: 'call', content }], { toolUseResult: metadata }),
      message('user', 'x', 'r', [{ type: 'tool_result', tool_use_id: 'other', content: unpaired }]),
      message('assistant', 'c2', 'x', [{ type: 'tool_use', id: 'second', name: 'echo', input: {} }]),
      message('user', 'r2', 'c2', [{ type: 'tool_result', tool_use_id: 'second', content: example }]),
    ];
  }
  const record = (type, id, parentId, fields) => ({ sessionId, cwd, type, id, parentId, timestamp: TIME, ...fields });
  return [
    record('message', 'u', null, { role: 'user', content: [{ type: 'input_text', text: 'Read the saved result' }] }),
    record('function_call', 'c', 'u', { name: 'inspect', callId: 'call', arguments: JSON.stringify(input) }),
    record('function_call_result', 'r', 'c', { name: 'inspect', callId: 'call', status: 'completed',
      output: content, providerData: { toolResult: metadata } }),
    record('function_call_result', 'x', 'r', { name: 'inspect', callId: 'other', status: 'completed', output: unpaired }),
    record('function_call', 'c2', 'x', { name: 'echo', callId: 'second', arguments: '{}' }),
    record('function_call_result', 'r2', 'c2', { name: 'echo', callId: 'second', status: 'completed', output: example }),
  ];
}

function openCodeRows(dbPath, repoRoot, split) {
  const fixture = createOpenCodeFixture({ dbPath, repoRoot });
  try {
    const block = { type: 'tool', name: 'inspect', id: 'call', state: { status: 'completed', input, content, metadata } };
    const { db } = fixture;
    db.prepare('UPDATE session_v2 SET metadata=?').run(sessionMetadata);
    const text = { type: split ? 'reasoning' : 'text', text: example };
    const data = { time: { created: TIME, completed: TIME + 10 }, content: split ? [] : [block, text] };
    db.prepare('UPDATE session_message SET data=? WHERE id=?').run(JSON.stringify(data), 'msg_fixture_assistant');
    if (split) {
      enableOpenCodePartSchema(db);
      insertPart(db, block);
      insertPart(db, text, { ordinal: 1 });
    }
    const row = split ? db.prepare('SELECT * FROM session_part WHERE ordinal=0').get()
      : db.prepare('SELECT * FROM session_message WHERE id=?').get('msg_fixture_assistant');
    return { ...row };
  } finally {
    fixture.close();
  }
}

async function verifySearch(adapter, index, session, history, layer, visible) {
  for (const q of [...visible, ...hidden]) {
    const filters = { q, layer };
    const projects = await adapter.query.filterSessions(index, filters);
    const timeline = await adapter.query.getTimelineAsync(index, session, filters);
    const result = await history.execute('search', { query: q, layer });
    const matches = visible.includes(q) ? 1 : 0;
    assert.deepEqual([projects.matchingEventTotal, timeline.searchEventCount, result.scan.matchedEvents],
      [matches, matches, matches], layer + ' project, Timeline and History for ' + q);
    for (const payload of hidden) {
      assert.ok(!JSON.stringify(projects).includes(payload), layer + ' project excerpt for ' + q);
      assert.ok(timeline.events.every(event => !(event.preview + event.snippet).includes(payload)));
      assert.ok(result.items.every(item => !item.excerpt.text.includes(payload)));
    }
  }
}

for (const [source, split] of [['qoder'], ['workbuddy'], ['opencode', false], ['opencode', true]]) {
  const table = source === 'opencode' ? (split ? 'session_part' : 'session_message') : '';
  test(source + ' ' + (table || 'JSONL') + ' excludes resource bytes from search and retains explicit Raw', async t => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-resource-search-'));
    const repo = path.join(home, 'project');
    let history;
    t.after(async () => {
      history?.close();
      await fs.rm(home, { recursive: true, force: true });
    });
    const sourceHome = table ? path.join(home, 'opencode.db') : home;
    let expected;
    if (table) {
      expected = openCodeRows(sourceHome, repo, split);
    } else {
      const folder = path.join(home, 'projects', 'container');
      await fs.mkdir(repo);
      await fs.mkdir(folder, { recursive: true });
      expected = transcript(source, repo).map(row => JSON.stringify(row));
      await fs.writeFile(path.join(folder, 'native-session.jsonl'), expected.join('\n') + '\n');
    }

    const adapter = requireSourceAdapter(source);
    history = await createHistoryService({ source, repo, [adapter.homeOption]: sourceHome,
      ...(source === 'qoder' ? { qoderDesktopDb: '' } : {}) });
    await history.withIndexedSnapshot(async index => {
      assert.equal(index.sessions.length, 1);
      const session = await materializeSessionForIndex(index, index.sessions[0]);
      const calls = session.logicalEvents.filter(e => e.layer === 'main' && e.toolName === 'inspect');
      assert.equal(calls.length, 1);
      const [call] = calls;
      assert.equal(call.status, 'success');
      if (table) {
        assert.equal(call.sourceLocator.table, table);
        const header = await readIndexedRawRecord(index, session, session.rawEvents[0].rawId);
        assert.equal(JSON.parse(header.raw).metadata, sessionMetadata);
        const raw = await readIndexedRawRecord(index, session, call.rawRefs[0].rawId);
        assert.deepEqual(JSON.parse(raw.raw), expected);
      } else {
        assert.deepEqual(call.rawRefs.map(ref => ref.rawId), session.rawEvents.slice(1, 3).map(e => e.rawId));
        const loose = session.logicalEvents.find(e => e.layer === 'protocol' && e.searchText.includes('UNPAIRED_NOTE'));
        assert.deepEqual(loose.rawRefs.map(ref => ref.rawId), [session.rawEvents[3].rawId]);
        for (const [i, line] of expected.entries()) {
          const raw = await readIndexedRawRecord(index, session, session.rawEvents[i].rawId);
          assert.equal(raw.raw, line);
        }
      }
      for (const event of [...session.logicalEvents, ...session.rawEvents]) {
        for (const payload of hidden) {
          assert.ok(!(event.searchText + event.preview).includes(payload), event.id || event.rawId);
        }
      }
      await verifySearch(adapter, index, session, history, 'main', pairedText);
      const otherText = table ? ['session.zip', 'application/zip', 'SESSION_NOTE'] : unpairedText;
      await verifySearch(adapter, index, session, history, 'protocol', otherText);
      await verifySearch(adapter, index, session, history, 'raw', [...pairedText, ...otherText]);
    });
  });
}
