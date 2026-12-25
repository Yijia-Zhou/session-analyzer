'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const streamFs = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { mapClaudeRawRecords } = require('../src/claude');
const {
  mapIndexedRawRecords,
  materializeSessionForIndex,
  readIndexedRawRecord,
  requireSourceAdapter,
  validateIndexOwnershipForCommit,
} = require('../src/source-adapters');
const { disposeProjectQueryStore } = require('../src/project-query-store');

const adapter = requireSourceAdapter('claude-code');
const user = (content, fields = {}) => ({ type: 'user', message: { role: 'user', content }, ...fields });
const assistant = (...content) => ({ type: 'assistant', message: { role: 'assistant', content } });
const bash = (command, id = 'call') => ({ type: 'tool_use', name: 'Bash', id, input: { command } });
const result = (toolUseResult, id = 'call') => user([
  { type: 'tool_result', tool_use_id: id, content: 'result-token' },
], { toolUseResult });

async function fixture(t) {
  const sourceHome = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-integrity-'));
  const repoRoot = path.join(sourceHome, 'project');
  const stores = new Set();
  t.after(async () => {
    for (const store of stores) await disposeProjectQueryStore(store);
    await fs.rm(sourceHome, { force: true, recursive: true });
  });
  await fs.mkdir(repoRoot);
  async function write(id, records, name = id, container = 'synthetic') {
    const folder = path.join(sourceHome, 'projects', container);
    await fs.mkdir(folder, { recursive: true });
    const file = path.join(folder, name + '.jsonl');
    const lines = records.map((record, i) => JSON.stringify({
      sessionId: id, cwd: repoRoot, uuid: id + '-' + i, parentUuid: i ? id + '-' + (i - 1) : null,
      timestamp: new Date(Date.UTC(2026, 9, 1, 0, 0, i)).toISOString(), ...record,
    }));
    await fs.writeFile(file, lines.join('\n') + '\n');
    return fs.realpath(file);
  }
  async function build(options) {
    const index = await adapter.buildIndex({ repoRoot, sourceHome, ...options });
    stores.add(index.projectQueryStore);
    await validateIndexOwnershipForCommit(index);
    return index;
  }
  async function hits(index, q, layer = 'main') {
    return (await adapter.query.filterSessions(index, { q, layer })).matchingEventTotal;
  }
  return { repoRoot, sourceHome, write, build, hits };
}

test('Claude uses physical LF lines for discovery, indexing and exact Raw reads', async t => {
  const f = await fixture(t);
  const file = await f.write('export', []);
  const output = 'out\u2029receipt';
  const lines = [
    JSON.stringify(user('first\u2028afterword', { sessionId: 'native', cwd: f.repoRoot })),
    JSON.stringify(assistant(bash('echo ok'))).replace('{', '{\r'),
    JSON.stringify(user([{ type: 'tool_result', tool_use_id: 'call', content: output }],
      { toolUseResult: { stdout: output, stderr: '', interrupted: false } })),
    JSON.stringify(assistant({ type: 'text', text: 'done\u2028end' })).replace('\u2028', '\\u2028'),
  ];
  // End one chunk inside U+2028 and another between CR and LF.
  const highWaterMark = Buffer.byteLength(lines[0].split('\u2028')[0]) + 1;
  lines[0] += ' '.repeat(highWaterMark - 1 - Buffer.byteLength(lines[0]) % highWaterMark);
  const source = lines[0] + '\r\n \n' + lines[1] + '\n' + lines[2] + '\r\n' + lines[3];
  await fs.writeFile(file, source);
  const open = streamFs.createReadStream;
  t.mock.method(streamFs, 'createReadStream', (target, options) =>
    open(target, target === file ? { ...options, highWaterMark } : options));

  const projects = await adapter.discoverProjects({ sourceHome: f.sourceHome });
  assert.deepEqual(projects.map(project => project.sessionCount), [1]);
  const index = await f.build();
  const [indexed] = index.sessions;
  assert.equal(indexed.sourceSessionId, 'native');
  assert.equal(indexed.lineCount, lines.length);
  const dependency = index.materializationDependencies.get(indexed.materializationDescriptor.dependencySetId);
  assert.equal(dependency.entries[0].digest, createHash('sha256').update(source).digest('hex'));
  for (const layer of ['main', 'raw']) assert.equal(await f.hits(index, 'afterword', layer), 1);

  const append = '\n{"type":"later"}\n';
  await fs.appendFile(file, append);
  const session = await materializeSessionForIndex(index, indexed);
  assert.deepEqual(session.rawEvents.map(raw => raw.sourceLocator.line), [1, 3, 4, 5]);
  const command = session.logicalEvents.find(event => event.kind === 'command');
  assert.equal(command.status, 'success');
  assert.deepEqual(command.rawRefs.map(ref => ref.rawId), session.rawEvents.slice(1, 3).map(raw => raw.rawId));
  for (const [i, raw] of session.rawEvents.entries()) {
    const record = await readIndexedRawRecord(index, session, raw.rawId);
    assert.equal(record.raw, lines[i]);
    assert.deepEqual(record.parsed, JSON.parse(lines[i]));
  }
  await fs.writeFile(file, source.replace('\u2028', '\u2029') + append);
  await assert.rejects(readIndexedRawRecord(index, session, session.rawEvents.at(-1).rawId),
    { code: 'INDEXED_SOURCE_STALE' });
});

test('Claude Raw batches project selected physical lines from one verified prefix per call', async t => {
  const f = await fixture(t);
  const file = await f.write('batch', [user('head\u2028text'), user('unselected'), user('tail')]);
  const realFile = await fs.realpath(file);
  const [first, middle, last] = (await fs.readFile(file, 'utf8')).trimEnd().split('\n');
  const source = [first, '', '{broken', middle, last].join('\r\n');
  await fs.writeFile(file, source);
  const index = await f.build();
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  const [head, malformed, , tail] = session.rawEvents;
  const selected = [tail, head, malformed];
  const append = '\n{"type":"later"}\n';
  await fs.appendFile(file, append);
  const streams = [];
  const open = streamFs.createReadStream;
  t.mock.method(streamFs, 'createReadStream', (target, options) => {
    if (target !== realFile) return open(target, options);
    const stream = open(target, { ...options, highWaterMark: 31 });
    streams.push(stream);
    return stream;
  });
  const project = t.mock.fn(record => [record.line, record.raw, record.parsed?.message.content]);
  const read = () => mapClaudeRawRecords(index, session, selected, project);
  assert.deepEqual(await read(), new Map([
    [tail.rawId, [5, last, 'tail']],
    [head.rawId, [1, first, 'head\u2028text']],
    [malformed.rawId, [3, '{broken', undefined]],
  ]));
  assert.deepEqual(streams.map(stream => stream.bytesRead), [Buffer.byteLength(source)]);
  assert.equal(project.mock.callCount(), selected.length);

  // Even an equal-length rewrite outside the selected lines must reject the
  // entire batch before any projection, including on a warm Session.
  await fs.writeFile(file, source.replace('unselected', 'overwrites') + append);
  await assert.rejects(read(), { code: 'INDEXED_SOURCE_STALE' });
  assert.deepEqual(streams.map(stream => stream.bytesRead), [Buffer.byteLength(source), Buffer.byteLength(source)]);
  assert.equal(project.mock.callCount(), selected.length);
});

test('Claude Raw batches verify each reconstruction and preserve unavailable records', async t => {
  const f = await fixture(t);
  await f.write('verify', [user('head'), user('tail')]);
  const index = await f.build();
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  const [head, tail] = session.rawEvents;
  await assert.rejects(mapIndexedRawRecords(index, session, [head, { ...tail }], JSON.stringify),
    { code: 'SOURCE_OWNERSHIP_MISMATCH' });
  await assert.rejects(mapClaudeRawRecords(index, session, [head, { ...tail, preview: 'wrong' }], JSON.stringify),
    { code: 'INDEXED_SOURCE_STALE' });
  const unsafe = { ...session, sourceFile: '../outside.jsonl' };
  assert.deepEqual(await mapClaudeRawRecords(index, unsafe, session.rawEvents, JSON.stringify),
    new Map([[head.rawId, 'null'], [tail.rawId, 'null']]));
});

test('Claude Raw propagates read errors and cancellation during prefix verification', async t => {
  const f = await fixture(t);
  const file = await f.write('interrupted', [user('head'), user('tail'.repeat(1024))]);
  const realFile = await fs.realpath(file);
  const index = await f.build();
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  const open = streamFs.createReadStream;
  for (const batch of [false, true]) for (const abort of [false, true]) {
    const controller = new AbortController();
    const failure = Object.assign(new Error('synthetic read error'), { code: 'EIO' });
    let stream;
    const mock = t.mock.method(streamFs, 'createReadStream', (target, options) => {
      if (target !== realFile) return open(target, options);
      stream = open(target, { ...options, highWaterMark: 1024 });
      stream.once('data', () => abort ? controller.abort() : stream.destroy(failure));
      return stream;
    });
    const options = { signal: controller.signal };
    const read = batch
      ? mapClaudeRawRecords(index, session, session.rawEvents, assert.fail, options)
      : readIndexedRawRecord(index, session, session.rawEvents[0].rawId, options);
    await assert.rejects(read, abort ? { name: 'AbortError' } : failure);
    assert.ok(stream.destroyed);
    mock.mock.restore();
  }
});

test('Claude warm HTTP Raw verifies original bytes and ignores growth after the accepted prefix', async t => {
  const f = await fixture(t);
  const file = await f.write('media', [user('image data:image/png;base64,QUJD')]);
  const original = (await fs.readFile(file, 'utf8')).trimEnd();
  await fs.writeFile(file, original); // An accepted last line need not have a newline.
  const index = await f.build();
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  const { createServer } = require('../server');
  const server = createServer(index, 1, {
    source: 'claude-code', claudeHome: f.sourceHome, sessionPrewarm: false,
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/sessions/'
    + encodeURIComponent(session.id) + '/raw/' + encodeURIComponent(session.rawEvents[0].rawId);
  assert.equal((await (await fetch(url)).json()).raw, original);
  await fs.appendFile(file, '\n{"type":"later"}\n');
  assert.equal((await (await fetch(url)).json()).raw, original);
  await fs.rename(file, file + '.moved');
  await assert.rejects(materializeSessionForIndex(index, index.sessions[0]), { code: 'INDEXED_SOURCE_STALE' });
  const missing = await fetch(url);
  assert.equal(missing.status, 409);
  assert.equal((await missing.json()).code, 'INDEXED_SOURCE_STALE');
  await fs.rename(file + '.moved', file);
  await fs.writeFile(file, original.replace('QUJD', 'REVG'));
  await assert.rejects(materializeSessionForIndex(index, index.sessions[0]), { code: 'INDEXED_SOURCE_STALE' });
  const response = await fetch(url);
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.code, 'INDEXED_SOURCE_STALE');
  assert.doesNotMatch(JSON.stringify(body), /REVG/);
});

for (const field of ['dev', 'ino']) test('Claude preserves BigInt ' + field + ' across indexing and Raw reads', async t => {
  const f = await fixture(t);
  const file = await f.write('same', [user('unchanged')]);
  const originalStat = fs.stat;
  let identity = 9007199254740992n;
  t.mock.method(fs, 'stat', async (target, options) => {
    const stat = await originalStat(target, options);
    if (target === file) stat[field] = options?.bigint ? identity : Number(identity);
    return stat;
  });
  const index = await f.build();
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  const read = () => readIndexedRawRecord(index, session, session.rawEvents[0].rawId);
  assert.match((await read()).raw, /unchanged/);
  identity += 1n;
  await assert.rejects(materializeSessionForIndex(index, index.sessions[0]), { code: 'INDEXED_SOURCE_STALE' });
  await assert.rejects(read(), { code: 'INDEXED_SOURCE_STALE' });
  const refreshed = await f.build({ previousIndex: index });
  assert.equal(refreshed.totals.reusedFileCount, 0);
  await materializeSessionForIndex(refreshed, refreshed.sessions[0]);
});

for (const name of ['Agent', 'Bash']) for (const length of [15999, 16000]) {
  test('Claude ' + name + ' distinguishes full stop evidence with a shared prefix of ' + length, async t => {
    const f = await fixture(t);
    const launch = name === 'Agent'
      ? { isAsync: true, status: 'async_launched', agentId: 'run' }
      : { backgroundTaskId: 'run', timedOutAfterMs: 1000 };
    const notify = (status, text) => user('<task-notification><task-id>run</task-id>'
      + '<tool-use-id>call</tool-use-id><status>' + status + '</status><summary>Test</summary>'
      + '<result>' + text + '</result></task-notification>',
    { origin: { kind: 'task-notification' }, promptSource: 'system' });
    const prefix = 'x'.repeat(length);
    const final = notify('completed', prefix + 'Z-final');
    await f.write('notices', [
      assistant({ ...bash('example'), name }), result(launch),
      notify('completed', prefix + 'A-first'), notify('failed', 'intermediate'),
      { type: 'queue-operation', operation: 'enqueue', content: final.message.content },
      final,
    ]);
    const index = await f.build();
    const session = await materializeSessionForIndex(index, index.sessions[0]);
    const [event] = session.logicalEvents;
    assert.equal(event.status, 'success');
    assert.equal(event.rawRefs.length, 6);
    assert.equal(event.lifecycle.notifications.length, 3);
    assert.equal(event.lifecycle.terminal.result.length, 16000);
    assert.equal(index.sessions[0].counts.failedCommands, 0);
    assert.equal(await f.hits(index, 'Z-final'), 1);
    assert.equal(await f.hits(index, 'Z-final', 'raw'), 2);
    assert.equal(adapter.query.getTimeline(index, session, { layer: 'main', q: 'Z-final' }).searchMatchCount, 1);
  });
}

test('Claude distinguishes redacted stops but merges semantic Bash mirrors without exposing media', async t => {
  const f = await fixture(t);
  const notice = (status, content) => '<task-notification><task-id>run</task-id>'
    + '<tool-use-id>call</tool-use-id><status>' + status + '</status><summary>Test</summary>'
    + '<result>' + content + '</result></task-notification>';
  const trusted = text => user(text, { origin: { kind: 'task-notification' }, promptSource: 'system' });
  const prefix = 'x'.repeat(16000) + ' data:image/png;base64,';
  const final = notice('completed', prefix + 'REVG');
  await f.write('stops', [
    assistant(bash('example')), result({ backgroundTaskId: 'run', timedOutAfterMs: 1000 }),
    trusted(notice('completed', prefix + 'QUJD')), trusted(notice('failed', 'intermediate')),
    { type: 'queue-operation', operation: 'enqueue', content: final.replace('<result>', '\n<result> ') },
    trusted(final),
  ]);
  const index = await f.build();
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  const [event] = session.logicalEvents;
  assert.equal(event.status, 'success');
  assert.equal(index.sessions[0].counts.failedCommands, 0);
  assert.deepEqual(event.lifecycle.notifications.map(stop => stop.status), ['completed', 'failed', 'completed']);
  assert.equal(event.rawRefs.length, 6);
  const detail = await adapter.buildEventDetail(index, session, event.id, event.layer);
  assert.doesNotMatch(JSON.stringify([session, detail]), /QUJD|REVG|_exactNotificationEvidence/);
  for (const layer of ['main', 'protocol', 'raw']) assert.equal(await f.hits(index, 'REVG', layer), 0);
  assert.match((await readIndexedRawRecord(index, session, event.rawRefs.at(-1).rawId)).raw, /REVG/);
});

test('Claude Monitor accepts only exact source mirrors when redaction hides a difference', async t => {
  const f = await fixture(t);
  const notice = data => '<task-notification><task-id>run</task-id><tool-use-id>call</tool-use-id>'
    + '<status>completed</status><summary>Test</summary><event>data:image/png;base64,'
    + data + '</event></task-notification>';
  for (const [id, data] of [['exact', 'QUJD'], ['conflict', 'REVG']]) {
    await f.write(id, [
      assistant({ ...bash('watch'), name: 'Monitor' }), result({ taskId: 'run', timeoutMs: 1000, persistent: false }),
      { type: 'queue-operation', operation: 'enqueue', content: notice('QUJD') },
      user(notice(data), { origin: { kind: 'task-notification' }, promptSource: 'system' }),
    ]);
  }
  const index = await f.build();
  for (const id of ['exact', 'conflict']) {
    const session = await materializeSessionForIndex(index, index.sessionsById.get('claude-code:' + id));
    const [event] = session.logicalEvents;
    assert.equal(event.status, id === 'exact' ? 'success' : 'in_progress');
    assert.equal(event.rawRefs.length, id === 'exact' ? 4 : 2);
    assert.equal(session.logicalEvents.filter(item => item.layer === 'protocol').length, id === 'exact' ? 0 : 2);
    assert.doesNotMatch(JSON.stringify(session), /QUJD|REVG|_exactNotificationEvidence/);
  }
});

test('Claude only hides inherited history while its materialized parent is retained', async t => {
  const f = await fixture(t);
  const copied = user('inherited-token', { cwd: undefined, uuid: 'same-uuid' });
  await f.write('parent', [copied]);
  await f.write('child', [{ ...copied, session_id: 'parent' }, user('continuation', { parentUuid: 'same-uuid' })]);
  const retained = await f.build();
  const childId = 'claude-code:child';
  assert.equal(retained.sessionsById.get(childId).forkStorageMode, 'materialized');
  assert.equal(retained.sessionsById.get(childId).counts.userMessages, 1);
  await f.write('outside', [user('other', { cwd: path.join(f.sourceHome, 'outside') })]);
  const ambiguous = await f.build({ previousIndex: retained });
  assert.equal(ambiguous.sessions.length, 1);
  const child = await materializeSessionForIndex(ambiguous, ambiguous.sessionsById.get(childId));
  assert.equal(child.forkStorageMode, '');
  assert.equal(child.forkedFromSessionId, '');
  assert.equal(child.forkEvidence, null);
  assert.equal(child.counts.userMessages, 2);
  assert.equal(child.startedAt, child.rawEvents[0].timestamp);
  assert.equal(await f.hits(ambiguous, 'inherited-token'), 1);
  assert.equal(retained.sessionsById.get(childId).forkStorageMode, 'materialized');
});

test('Claude incomplete siblings retain their own request blocks in Detail', async t => {
  const f = await fixture(t);
  await f.write('same', [assistant(bash('first'), bash('second'), bash('third', ''), bash('fourth', '')),
    result({ exitCode: 5 })]);
  const index = await f.build();
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  const commands = session.logicalEvents.filter(event => event.kind === 'command');
  assert.equal(commands.length, 4);
  for (const event of commands) {
    assert.equal(event.status, 'incomplete');
    const detail = await adapter.buildEventDetail(index, session, event.id, event.layer);
    assert.equal(detail.timelineSections.find(section => section.purpose === 'request').code, event.preview);
    assert.equal(detail.timelineSections.some(section => section.purpose === 'result'), false);
  }
  assert.equal(await f.hits(index, 'result-token', 'protocol'), 1);
});

test('Claude Detail only uses the correlated tool result block on a shared assistant row', async t => {
  const f = await fixture(t);
  await f.write('same', [assistant(
    bash('one'), bash('two'), { type: 'tool_result', tool_use_id: 'call', content: 'wrong-proof' },
    bash('three', 'unique'), { type: 'tool_result', tool_use_id: 'unique', content: 'right-proof' },
  )]);
  const index = await f.build();
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  const commands = session.logicalEvents.filter(event => event.kind === 'command');
  assert.equal(commands.length, 3);
  for (const event of commands) {
    const matched = event.callId === 'unique';
    assert.equal(event.status, matched ? 'success' : 'incomplete');
    const detail = await adapter.buildEventDetail(index, session, event.id, event.layer);
    assert.equal(detail.timelineSections.find(section => section.purpose === 'request').code, event.preview);
    assert.doesNotMatch(JSON.stringify(detail), /wrong-proof/);
    assert.equal(JSON.stringify(detail).includes('right-proof'), matched);
  }
  assert.equal(await f.hits(index, 'wrong-proof', 'protocol'), 1);
});

test('Claude invalid tool IDs cannot impersonate strings or consume an unmatched result', async t => {
  const f = await fixture(t);
  const pairs = [
    ['call', ['call']], [['call'], 'call'], [7, '7'], ['7', 7],
    [{}, '[object Object]'], [' ', ' '], ['data:text/plain,a', 'data:text/plain,b'],
  ];
  for (const [i, [requestId, responseId]] of pairs.entries()) {
    await f.write('invalid-' + i, [assistant(bash('sample', requestId)), result({ exitCode: 5 }, responseId)]);
  }
  const index = await f.build();
  assert.equal(index.sessions.length, pairs.length);
  for (const indexed of index.sessions) {
    const session = await materializeSessionForIndex(index, indexed);
    const [command, fallback] = session.logicalEvents;
    assert.equal(command.status, 'incomplete', indexed.id);
    assert.equal(command.rawRefs.length, 1);
    assert.equal(fallback.subtype, 'unmatched_tool_result');
  }
  assert.equal(await f.hits(index, 'result-token', 'protocol'), pairs.length);
});

test('Claude exit codes validate scalar values before applying aliases', async t => {
  const f = await fixture(t);
  const cases = [
    [{ exitCode: null, exit_code: 7 }, 7], [{ exitCode: 0 }, 0],
    [{ exitCode: '9' }, 9], [{ exitCode: false, exit_code: -2 }, -2],
    [{ exitCode: [0], exit_code: '3' }, 3], [{ exitCode: 2.5 }, null],
    [{ exitCode: false }, null], [{ exitCode: ' ' }, null], [{ exitCode: null }, null],
    [{ exitCode: { toString: 1 } }, null], [{ exitCode: Number.MAX_SAFE_INTEGER + 1 }, null],
  ];
  await f.write('codes', cases.flatMap(([fields], i) => [
    assistant(bash('example', 'call-' + i)), result(fields, 'call-' + i),
  ]));
  const index = await f.build();
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  assert.equal(session.counts.failedCommands, 4);
  for (const [i, [, code]] of cases.entries()) {
    const event = session.logicalEvents[i];
    assert.equal(event.outputStats.exitCode, code);
    assert.equal(event.status, code ? 'failed' : 'success');
    const detail = await adapter.buildEventDetail(index, session, event.id, event.layer);
    assert.equal(detail.meta.outputStats.exitCode, code);
  }
});
