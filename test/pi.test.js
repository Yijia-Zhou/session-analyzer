'use strict';

const test = require('node:test');
const { LARGE_VALUE_MARKER } = require('../src/shared/logical-detail-sanitizer');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createServer } = require('../server');
const { piAdapter, buildPiIndex, discoverPiProjects } = require('../src/pi');
const { materializeSessionForIndex, buildEventDetailForSession, readIndexedRawRecord,
  validateIndexOwnershipForCommit, supportedSourceKinds } = require('../src/source-adapters');
const { projectQueryProjectionDigestAsync, disposeProjectQueryStore } = require('../src/project-query-store');
const { createHistoryService } = require('./helpers/full-history-service');

const timestamp = '2026-10-22T12:00:00.000Z';
function entry(id, parentId, type, fields = {}) { return { type, id, parentId, timestamp, ...fields }; }
function message(id, parentId, role, content, fields = {}) {
  return entry(id, parentId, 'message', { message: { role, content, timestamp: Date.parse(timestamp), ...fields } });
}
function branchedRows() {
  return [
    message('u', null, 'user', 'SHARED_ORIGIN inspect the synthetic project'),
    message('call', 'u', 'assistant', [
      { type: 'thinking', thinking: 'Consider the saved evidence', thinkingSignature: 'SECRET_SIGNATURE_MARKER' },
      { type: 'toolCall', id: 'call-id', name: 'bash', arguments: { command: 'printf TOOL_INPUT_MARKER' } },
    ], { provider: 'synthetic', model: 'test-model', stopReason: 'toolUse' }),
    message('result', 'call', 'toolResult', [{ type: 'text', text: 'TOOL_OUTPUT_MARKER' }],
      { toolCallId: 'call-id', toolName: 'bash', isError: false }),
    message('a', 'result', 'user', 'BRANCH_ALPHA_ONLY'),
    message('a2', 'a', 'assistant', [{ type: 'text', text: 'Alpha answer' }], { stopReason: 'stop' }),
    message('b', 'result', 'user', 'BRANCH_BETA_ONLY'),
    message('b2', 'b', 'assistant', [{ type: 'text', text: 'Beta answer' }], { stopReason: 'stop' }),
  ];
}
async function fixture(t, rows = branchedRows(), extra = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'session-analyzer-pi-contract-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const repoRoot = path.join(home, 'actual-project');
  const dir = path.join(home, 'sessions', '--deliberately-not-the-cwd--');
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(repoRoot);
  const file = path.join(dir, 'synthetic.jsonl');
  const header = { type: 'session', version: 3, id: 'native-session', timestamp, cwd: repoRoot, ...extra };
  const text = [header, ...rows].map((row) => JSON.stringify(row)).join('\n') + '\n';
  await fs.writeFile(file, text);
  return { sourceHome: home, repoRoot, file, text, header };
}
async function indexed(t, f) {
  const index = await buildPiIndex(f);
  t.after(() => disposeProjectQueryStore(index.projectQueryStore));
  await validateIndexOwnershipForCommit(index);
  return index;
}
async function history(t, f) {
  const service = await createHistoryService({ repo: f.repoRoot, source: 'pi', piHome: f.sourceHome });
  t.after(() => service.close());
  return service;
}

test('pi tool filters preserve viewer substrings and independent exact History pages', async t => {
  const previous = process.env.PI_CODING_AGENT_SESSION_DIR;
  delete process.env.PI_CODING_AGENT_SESSION_DIR;
  t.after(() => { if (previous !== undefined) process.env.PI_CODING_AGENT_SESSION_DIR = previous; });
  const query = 'TOOL_PAGE_MARKER';
  const rows = [1, 2].flatMap(n => [
    message('call' + n, n === 1 ? null : 'result1', 'assistant', [
      { type: 'toolCall', id: 'id' + n, name: 'bash', arguments: { command: 'printf synthetic' } },
    ], { stopReason: 'toolUse' }),
    message('result' + n, 'call' + n, 'toolResult', [{ type: 'text', text: query + '_' + n }],
      { toolCallId: 'id' + n, toolName: 'bash', isError: false }),
  ]);
  const f = await fixture(t, rows);
  const service = await history(t, f);
  const search = input => service.execute('search', { maxBytes: 100000, ...input });
  const index = await indexed(t, f);
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  const api = piAdapter.query;
  const view = params => api.filtersFromSearchParams(new URLSearchParams(params));
  const expected = (await search({ query })).items;
  assert.equal(expected.length, 2);
  assert.ok(expected.every(item => item.tool === 'bash'));

  const cases = [
    ['bash', 2, 2], ['BASH', 2, 2], ['bas', 2, 0], ['as', 2, 0], ['missing', 0, 0], [' BASH ', 0, 2],
  ];
  const groups = cases.map(([tool], i) => ({ id: 'tool-' + i, query, tool, limit: 1 }));
  const batch = await search({ groups });
  const resumes = [];
  for (const [i, [tool, viewerCount, historyCount]] of cases.entries()) {
    const filters = view({ layer: 'main', tool });
    const page = await api.getTimelineAsync(index, session, filters);
    assert.equal(page.total, viewerCount, tool);
    assert.deepEqual(page.events.map(e => e.id), viewerCount ? expected.map(item => item.eventId) : []);
    assert.deepEqual(api.getTimeline(index, session, filters).events.map(e => e.id), page.events.map(e => e.id));
    assert.equal((await api.filterSessions(index, filters)).total, Number(viewerCount > 0));
    const project = await api.filterSessions(index, view({ layer: 'main', q: query, tool }));
    assert.equal(project.matchingEventTotal, viewerCount, tool);
    const single = await search({ tool, query, limit: 1 });
    const group = batch.groups[i];
    assert.equal(single.scan.matchedEvents, historyCount, tool);
    assert.equal(group.scan.matchedEvents, historyCount, tool);
    assert.deepEqual(group.items, single.items);
    assert.equal(group.hasMore, historyCount > 1);
    assert.deepEqual(single.items.map(item => item.ref), historyCount ? [expected[0].ref] : []);
    if (historyCount) {
      assert.ok(single.next && group.nextCursor);
      const next = await search(single.next);
      assert.deepEqual(next.items.map(item => item.ref), [expected[1].ref]);
      assert.equal(next.hasMore, false);
      resumes.push({ ...groups[i], cursor: group.nextCursor });
    } else {
      assert.equal(single.hasMore, false);
      assert.equal(group.state, 'complete');
      assert.equal(group.nextCursor, null);
    }
  }
  const following = await search({ groups: resumes.reverse() });
  assert.deepEqual(following.groups.map(g => g.id), resumes.map(g => g.id));
  for (const group of following.groups) {
    assert.equal(group.queryIdentity, batch.groups.find(g => g.id === group.id).queryIdentity);
    assert.deepEqual(group.items.map(item => item.ref), [expected[1].ref]);
    assert.equal(group.state, 'complete');
    assert.equal(group.hasMore, false);
    assert.equal(group.nextCursor, null);
  }
  await assert.rejects(search({ groups: [{ ...resumes[0], id: 'another' }] }), { code: 'INVALID_CURSOR' });
  await assert.rejects(search({ groups: [{ ...resumes[0], tool: 'bas' }] }), { code: 'INVALID_CURSOR' });

  const branch = { layer: 'protocol', kind: 'pi_branch' };
  const project = await api.filterSessions(index, view(branch));
  const timeline = await api.getTimelineAsync(index, session, view(branch));
  const found = await search(branch);
  assert.deepEqual([project.matchingEventTotal, timeline.total, found.scan.matchedEvents], [1, 1, 1]);
  assert.equal(found.items[0].eventId, timeline.events[0].id);
  assert.equal(project.sessions[0].searchMatch.latestEvent.id, timeline.events[0].id);
  const absent = { ...branch, kind: 'pi_branch_summary' };
  assert.equal((await api.filterSessions(index, view(absent))).matchingEventTotal, 0);
  assert.equal((await api.getTimelineAsync(index, session, view(absent))).total, 0);
  assert.equal((await search(absent)).scan.matchedEvents, 0);
});

test('pi is native indexed-materialized and project discovery follows header cwd', async (t) => {
  assert.ok(supportedSourceKinds().includes('pi'));
  assert.equal(piAdapter.sessionLifecycle, 'indexed-materialized-v1');
  assert.equal(piAdapter.homeOption, 'piHome');
  const f = await fixture(t);
  const projects = await discoverPiProjects({ sourceHome: f.sourceHome });
  assert.equal(projects.length, 1);
  assert.equal(projects[0].repoRoot, f.repoRoot);
  assert.equal(await fs.readFile(f.file, 'utf8'), f.text);
});

test('pi exposes every branch with branch-local history, exact tool ownership and projection parity', async (t) => {
  const f = await fixture(t);
  const index = await indexed(t, f);
  assert.deepEqual(index.sessions.map((s) => s.id).sort(), ['pi:native-session:a2', 'pi:native-session:b2']);
  for (const stored of index.sessions) {
    assert.equal(stored.sourceSessionId, 'native-session');
    assert.ok(stored.title.includes(stored.sourceDerivedId));
    assert.equal(Object.hasOwn(stored, 'logicalEvents'), false, 'indexed session must not retain materialized messages');
    const session = await materializeSessionForIndex(index, stored);
    assert.equal(await projectQueryProjectionDigestAsync(session, piAdapter.query.projectQueryPresentation), stored.queryProjectionDigest);
    const content = session.logicalEvents.filter((e) => e.layer === 'main').map((e) => e.searchText).join('\n');
    assert.match(content, /SHARED_ORIGIN/);
    assert.match(content, stored.sourceDerivedId === 'a2' ? /BRANCH_ALPHA_ONLY/ : /BRANCH_BETA_ONLY/);
    assert.doesNotMatch(content, stored.sourceDerivedId === 'a2' ? /BRANCH_BETA_ONLY/ : /BRANCH_ALPHA_ONLY/);
    assert.equal(session.counts.toolCalls, 1);
    assert.equal(session.counts.reasoning, 1);
    const command = session.logicalEvents.find((e) => e.kind === 'command');
    assert.equal(command.status, 'success');
    assert.equal(command.rawRefs.length, 2);
    const detail = await buildEventDetailForSession(index, session, command.id, 'main');
    assert.match(JSON.stringify(detail), /TOOL_INPUT_MARKER/);
    assert.match(JSON.stringify(detail), /TOOL_OUTPUT_MARKER/);
    for (const ref of command.rawRefs) {
      const raw = await readIndexedRawRecord(index, session, ref.rawId);
      assert.equal(raw.sourceKind, 'pi');
      assert.equal(ref.sourceLocator.type, 'jsonl_line');
      assert.ok(ref.sourceLocator.line >= 3);
    }
  }
  assert.equal(await fs.readFile(f.file, 'utf8'), f.text, 'reading must not invoke writer migration or alter source');
});

for (const id of ['r', undefined]) {
  test(`pi sibling tool results stay isolated ${id ? 'with' : 'without'} an entry ID`, async (t) => {
    const later = '2026-10-23T00:00:00.000Z';
    const receipt = { ...message(id, 'b', 'toolResult', [{ type: 'text', text: 'SIBLING_OUTPUT' }],
      { toolCallId: 'c', toolName: 'bash', isError: false }), timestamp: later };
    const f = await fixture(t, [
      message('u', null, 'user', 'shared'),
      message('a', 'u', 'assistant', [{ type: 'toolCall', id: 'c', name: 'bash', arguments: { command: 'test' } }]),
      message('b', 'u', 'assistant', 'sibling'),
      receipt,
    ]);
    const index = await indexed(t, f);
    const branch = (leaf) => materializeSessionForIndex(index, index.sessionsById.get(`pi:native-session:${leaf}`));
    const a = await branch('a');
    const b = await branch(id || 'b');
    const command = a.logicalEvents.find((event) => event.kind === 'command');
    assert.equal(command.status, 'incomplete');
    assert.deepEqual(command.rawRefs.map((ref) => ref.line), [3]);
    assert.equal(a.updatedAt, timestamp);
    assert.equal(a.rawEvents.some((raw) => raw.line === 5), false);
    assert.equal(b.updatedAt, id ? later : timestamp);
    assert.equal((await discoverPiProjects(f))[0].updatedAt, b.updatedAt);
    for (const layer of ['main', 'protocol', 'raw']) {
      const hits = await piAdapter.query.filterSessions(index, { layer, q: 'SIBLING_OUTPUT' });
      assert.equal(hits.matchingEventTotal, layer === 'main' ? 0 : 1, layer);
    }
    const fallback = b.logicalEvents.find((event) => event.layer === 'protocol' && event.rawRefs[0].line === 5);
    const detail = await buildEventDetailForSession(index, b, fallback.id, 'protocol');
    assert.match(JSON.stringify(detail), /SIBLING_OUTPUT/);
    assert.equal((await readIndexedRawRecord(index, b, fallback.rawRefs[0].rawId)).raw, JSON.stringify(receipt));
  });
}

test('pi rows without usable entry IDs cannot disrupt branch-owned turns, titles or tool results', async (t) => {
  const call = { type: 'toolCall', id: 'c', name: 'read', arguments: { path: 'file' } };
  const result = { toolCallId: 'c', toolName: 'read', isError: false };
  const f = await fixture(t, [
    message('u', null, 'user', 'branch title'),
    message('a', 'u', 'assistant', [call]),
    message(undefined, 'a', 'user', 'unowned prompt'),
    message('', 'a', 'assistant', [call]),
    message(7, 'a', 'toolResult', 'unowned result', result),
    message('r', 'a', 'toolResult', 'owned result', result),
    entry(undefined, 'r', 'session_info', { name: 'unowned name' }),
  ]);
  const index = await indexed(t, f);
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  assert.match(session.title, /branch title/);
  const command = session.logicalEvents.find((event) => event.kind === 'other_tool_call');
  assert.equal(command.status, 'success');
  assert.deepEqual(command.rawRefs.map((ref) => ref.line), [3, 7]);
  assert.equal(session.rawEvents.find((raw) => raw.entryId === 'r').turnId, 'u');
  assert.equal((await piAdapter.query.filterSessions(index, { layer: 'main', q: 'unowned' })).matchingEventTotal, 0);
  assert.equal((await piAdapter.query.filterSessions(index, { layer: 'protocol', q: 'unowned' })).matchingEventTotal, 3);
});

test('pi keeps unanchored evidence in Protocol and Raw even with no valid leaf', async (t) => {
  const row = message(undefined, 'absent', 'user', 'unanchored evidence');
  const f = await fixture(t, [row]);
  const index = await indexed(t, f);
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  assert.equal(session.sourceDerivedId, 'empty');
  assert.ok(session.logicalEvents.every((event) => event.layer === 'protocol'));
  assert.equal((await readIndexedRawRecord(index, session, session.rawEvents[1].rawId)).raw, JSON.stringify(row));
});

test('pi searches plain command text, outputs and summaries across quotes and line breaks', async (t) => {
  const command = 'run "sample.ts"';
  const output = 'RUN_ONE\nRUN_TWO\nfound "sample.ts"\ncaption data:image/png;base64,QUJDREVGR0hJ';
  const f = await fixture(t, [
    message('a', null, 'bashExecution', undefined, { command, output, exitCode: 0, fullOutputPath: 'path-marker' }),
    message('b', 'a', 'assistant', [{ type: 'toolCall', id: 'c', name: 'bash', arguments: { command } }]),
    message('c', 'b', 'toolResult', [{ type: 'text', text: output }], { toolCallId: 'c', toolName: 'bash', isError: false }),
    entry('d', 'c', 'compaction', { summary: output, firstKeptEntryId: 'kept-marker' }),
    entry('e', 'd', 'branch_summary', { summary: output, fromId: 'c' }),
    message('f', 'e', 'bashExecution', undefined, { command: 'print', output: '{"signature":"literal text"}' }),
  ]);
  const index = await indexed(t, f);
  const service = await history(t, f);
  for (const [query, expected, layer = 'main'] of [
    [command, 2], ['RUN_ONE', 3], ['RUN_ONE RUN_TWO', 3], ['found "sample.ts"', 3],
    ['path-marker', 1], ['kept-marker', 1], ['caption', 3], ['QUJDREVGR0hJ', 0], ['"signature":"literal text"', 1],
    ['RUN_ONE RUN_TWO', 1, 'protocol'], ['found "sample.ts"', 1, 'protocol'],
  ]) {
    const projects = await piAdapter.query.filterSessions(index, { layer, q: query });
    assert.equal(projects.matchingEventTotal, expected, query);
    const found = await service.execute('search', { layer, query });
    assert.equal(found.scan.matchedEvents, expected, query);
    assert.ok(found.items.every((item) => !item.excerpt.text.includes('QUJDREVGR0hJ')));
  }
});

test('pi search omits resource blobs while preserving metadata, ordinary blob prose and exact Raw', async (t) => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const payload = (tag) => Buffer.from(tag).toString('base64');
  const resource = (file, blob, mimeType) => ({ type: 'resource', resource: { uri: `file:///${file}`, mimeType, blob } });
  const args = { icon: resource('pixel.png', png, 'image/png'), blob: 'ordinary prose', note: 'ARG_NOTE' };
  const rows = [
    message('call', null, 'assistant', [{ type: 'toolCall', id: 'c', name: 'inspect', arguments: args }]),
    message('result', 'call', 'toolResult', [
      { type: 'text', text: 'RESULT_NOTE' }, resource('result.pdf', payload('result bytes'), 'application/pdf'),
    ], { toolCallId: 'c', toolName: 'inspect', isError: false,
      details: { doc: resource('detail.bin', payload('detail bytes'), 'application/octet-stream'), note: 'DETAIL_NOTE' } }),
    message('unpaired', 'result', 'toolResult', [resource('unpaired.bin', payload('unpaired bytes'))],
      { toolCallId: 'other', toolName: 'inspect', isError: false }),
  ];
  const f = await fixture(t, rows);
  const index = await indexed(t, f);
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  const service = await history(t, f);
  const hidden = [png.slice(0, 32), payload('result bytes'), payload('detail bytes'), payload('unpaired bytes')];
  for (const event of [...session.logicalEvents, ...session.rawEvents]) {
    for (const bytes of hidden) assert.ok(!event.searchText.includes(bytes) && !event.preview.includes(bytes));
  }
  for (const [layer, readable] of [
    ['main', ['pixel.png', 'image/png', 'ordinary prose', 'ARG_NOTE', 'RESULT_NOTE']],
    ['raw', ['pixel.png', 'image/png', 'ordinary prose', 'ARG_NOTE', 'RESULT_NOTE', 'result.pdf', 'application/pdf',
      'detail.bin', 'application/octet-stream', 'DETAIL_NOTE', 'unpaired.bin']],
    ['protocol', ['unpaired.bin']],
  ]) {
    for (const query of [...hidden, ...readable]) {
      const expected = hidden.includes(query) ? 0 : 1;
      const projects = await piAdapter.query.filterSessions(index, { layer, q: query });
      assert.equal(projects.matchingEventTotal, expected, `${layer} project search for ${query}`);
      const timeline = await piAdapter.query.getTimelineAsync(index, session, { layer, q: query });
      assert.equal(timeline.searchEventCount, expected, `${layer} Timeline search for ${query}`);
      const found = await service.execute('search', { layer, query });
      assert.equal(found.scan.matchedEvents, expected, `${layer} History search for ${query}`);
      for (const bytes of hidden) assert.ok(found.items.every((item) => !item.excerpt.text.includes(bytes)));
    }
  }
  for (const [i, row] of rows.entries()) {
    const raw = await readIndexedRawRecord(index, session, session.rawEvents[i + 1].rawId);
    assert.equal(raw.raw, JSON.stringify(row));
  }
});

test('pi native Bash distinguishes boolean cancellation from command failure', async (t) => {
  const cases = [
    ['false', 0, 'success'], ['true', undefined, 'incomplete'], [false, 7, 'failed'], [true, 0, 'cancelled'],
  ];
  const f = await fixture(t, cases.map(([cancelled, exitCode], i) =>
    message(String(i), i ? String(i - 1) : null, 'bashExecution', undefined, { command: 'test', cancelled, exitCode })));
  const index = await indexed(t, f);
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  const commands = session.logicalEvents.filter((event) => event.kind === 'command');
  assert.deepEqual(commands.map((event) => event.status), cases.map(([, , status]) => status));
  assert.equal(session.counts.failedCommands, 1);
  assert.equal(session.counts.issueEvents, 1);
  for (const [i, event] of commands.entries()) {
    const detail = await buildEventDetailForSession(index, session, event.id, 'main');
    const entries = detail.inspectorSections.flatMap((section) => section.entries || []);
    assert.equal(entries.find((item) => item.key === 'Cancelled').value, String(cases[i][0] === true));
  }
});

test('pi distinguishes recorded Bash truncation from viewer clipping and preserves the searchable Raw tail', async (t) => {
  const full = 'x'.repeat(100_000);
  const cases = [[false, full + 'TAIL_TOKEN'], [true, full], [undefined, 'small'], ['false', 'small']];
  const rows = cases.map(([truncated, output], i) => message(String(i), i ? String(i - 1) : null,
    'bashExecution', undefined, { command: 'test', truncated, output, exitCode: 0 }));
  const f = await fixture(t, rows);
  const index = await indexed(t, f);
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  assert.equal((await piAdapter.query.filterSessions(index, { layer: 'main', q: 'TAIL_TOKEN' })).matchingEventTotal, 1);
  for (const [i, event] of session.logicalEvents.filter((event) => event.kind === 'command').entries()) {
    const [truncated, output] = cases[i];
    const detail = await buildEventDetailForSession(index, session, event.id, 'main');
    const entries = detail.inspectorSections.flatMap((section) => section.entries || []);
    const source = typeof truncated === 'boolean' ? truncated : null;
    assert.equal(event.pi.truncated, source);
    assert.equal(entries.find((item) => item.key === 'Truncated by source')?.value, String(source ?? 'unknown'));
    assert.equal(entries.find((item) => item.key === 'Clipped by viewer')?.value, String(output.length > full.length));
    const displayed = output.length > full.length ? full + '\n' + LARGE_VALUE_MARKER : output;
    assert.equal(detail.timelineSections.find((section) => section.type === 'terminal').text, displayed);
    assert.equal(detail.timelineSections.some((section) => section.type === 'notice' && /100,000.*Raw/.test(section.text)),
      output.length > full.length);
    assert.equal((await readIndexedRawRecord(index, session, detail.rawRefs[0].rawId)).raw, JSON.stringify(rows[i]));
  }
});

test('pi handles a clipped command and a Markdown body that fits only as plain text', async (t) => {
  const body = 'x'.repeat(100_000);
  const f = await fixture(t, [
    message('u', null, 'user', body),
    message('a', 'u', 'bashExecution', undefined, { command: 'x'.repeat(99_999) + '🧭', output: 'ok', truncated: false }),
  ]);
  const index = await indexed(t, f);
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  const detail = (kind) => buildEventDetailForSession(index, session, session.logicalEvents.find((e) => e.kind === kind).id, 'main');
  const user = await detail('user_message');
  assert.equal(user.timelineSections.length, 1);
  assert.equal(user.timelineSections[0].code, body);
  const command = await detail('command');
  assert.equal(command.timelineSections[0].code.length, 99_999, 'the cut must not split a surrogate pair');
  assert.ok(command.timelineSections.some((section) => section.type === 'notice' && /100,000.*Raw/.test(section.text)));
});

test('pi flags clipped tool output and Markdown summaries with Raw guidance', async (t) => {
  const text = 'x'.repeat(100_000) + 'HIDDEN_TAIL';
  const f = await fixture(t, [
    message('a', null, 'assistant', [{ type: 'toolCall', id: 'c', name: 'read', arguments: { path: 'file' } }]),
    message('b', 'a', 'toolResult', [{ type: 'text', text }], { toolCallId: 'c', toolName: 'read', isError: false }),
    entry('c', 'b', 'compaction', { summary: text }),
    entry('d', 'c', 'branch_summary', { summary: text }),
  ]);
  const index = await indexed(t, f);
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  for (const event of session.logicalEvents.slice(1)) {
    assert.match(event.searchText, /HIDDEN_TAIL/);
    const detail = await buildEventDetailForSession(index, session, event.id, event.layer);
    assert.ok(detail.timelineSections.some((section) => section.type === 'notice' && /100,000.*Raw/.test(section.text)));
    assert.ok(!JSON.stringify(detail.timelineSections).includes('HIDDEN_TAIL'));
    const raw = await readIndexedRawRecord(index, session, detail.rawRefs.at(-1).rawId);
    assert.match(raw.raw, /HIDDEN_TAIL/);
  }
});

test('pi history search reaches both branches and returns verifiable Detail and Raw evidence', async (t) => {
  const f = await fixture(t);
  const service = await history(t, f);
  const status = await service.execute('status');
  assert.equal(status.coverage.source, 'pi');
  assert.equal(status.coverage.sessionCount, 2);
  const shared = await service.execute('search', { query: 'SHARED_ORIGIN' });
  assert.equal(shared.scan.matchedSessions, 2, 'shared prefix intentionally belongs to each branch');
  assert.equal(shared.scan.matchedEvents, 2);
  for (const [needle, leaf] of [['BRANCH_ALPHA_ONLY', 'a2'], ['BRANCH_BETA_ONLY', 'b2']]) {
    const result = await service.execute('search', { query: needle });
    assert.equal(result.scan.matchedSessions, 1);
    assert.equal(result.items[0].sessionId, `pi:native-session:${leaf}`);
    const detail = await service.execute('read', { refs: [result.items[0].ref], parts: ['message', 'raw'] });
    assert.match(JSON.stringify(detail), new RegExp(needle));
    assert.ok(detail.items[0].rawRefs.length > 0);
    const raw = await service.execute('read', { refs: detail.items[0].rawRefs, parts: ['raw'] });
    assert.match(JSON.stringify(raw), new RegExp(needle));
  }
});

test('pi context/configuration/extension records preserve searchable history without rewriting earlier messages', async (t) => {
  const rows = [
    message('u', null, 'user', 'ORIGINAL_CONTEXT_TEXT'),
    entry('m', 'u', 'model_change', { provider: 'synthetic-provider', modelId: 'synthetic-model' }),
    entry('think', 'm', 'thinking_level_change', { thinkingLevel: 'high' }),
    entry('usage', 'think', 'usage', { kind: 'cache_warm', provider: 'synthetic-provider', model: 'synthetic-model', usage: { input: 10, output: 0 } }),
    entry('custom', 'usage', 'custom', { customType: 'synthetic-extension', data: { note: 'EXTENSION_EVIDENCE' } }),
    entry('custommsg', 'custom', 'custom_message', { customType: 'note', content: 'CUSTOM_MESSAGE_EVIDENCE', display: false }),
    entry('summary', 'custommsg', 'branch_summary', { fromId: 'u', summary: 'BRANCH_SUMMARY_EVIDENCE' }),
    entry('edit', 'summary', 'context_edit', { targetId: 'u', replacement: null }),
    entry('compact', 'edit', 'compaction', { summary: 'COMPACTION_EVIDENCE', firstKeptEntryId: 'u', tokensBefore: 10 }),
    entry('label', 'compact', 'label', { targetId: 'u', label: 'saved point' }),
    entry('name', 'label', 'session_info', { name: 'Synthetic named branch' }),
  ];
  const f = await fixture(t, rows);
  const index = await indexed(t, f);
  assert.match(index.sessions[0].title, /Synthetic named branch/);
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  assert.ok(session.logicalEvents.some((e) => e.kind === 'user_message' && e.searchText === 'ORIGINAL_CONTEXT_TEXT'));
  for (const type of ['model_change', 'thinking_level_change', 'usage', 'custom', 'custom_message', 'branch_summary', 'context_edit', 'label', 'session_info']) {
    const raw = session.rawEvents.find((e) => e.recordType === type);
    assert.ok(raw, type);
    assert.ok(session.logicalEvents.some((e) => e.layer === 'protocol' && e.rawRefs.some((r) => r.rawId === raw.rawId)), `${type} must retain Protocol evidence`);
  }
  assert.ok(session.logicalEvents.some((e) => e.kind === 'compaction'));
  assert.equal(await fs.readFile(f.file, 'utf8'), f.text);
});

test('pi textual search excludes image payloads and signatures across Main, Protocol and Raw', async (t) => {
  const f = await fixture(t, [
    message('u', null, 'user', [{ type: 'text', text: 'Visible image caption' }, { type: 'image', mimeType: 'image/png', data: 'IMAGE_BYTES_SENTINEL' }]),
    message('a', 'u', 'assistant', [{ type: 'thinking', thinking: 'Visible thought', thinkingSignature: 'SIGNATURE_BYTES_SENTINEL' }]),
  ]);
  const service = await history(t, f);
  for (const layer of ['main', 'protocol', 'raw']) {
    for (const query of ['IMAGE_BYTES_SENTINEL', 'SIGNATURE_BYTES_SENTINEL']) {
      const result = await service.execute('search', { layer, query });
      assert.equal(result.scan.matchedEvents, 0, `${layer}: ${query}`);
    }
  }
  assert.equal((await service.execute('search', { query: 'Visible image caption' })).scan.matchedEvents, 1);
});

for (const source of ['custom base64 data', 'tool argument error']) {
  test(`pi excludes ${source} payloads from search and excerpts while retaining adjacent text and exact Raw`, async (t) => {
    const payload = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=';
    const custom = source === 'custom base64 data';
    const row = custom
      ? entry('a', null, 'custom', { customType: 'asset', data: {
        image: { type: 'base64', media_type: 'image/png', data: payload, title: 'adjacent marker' },
        other: { type: 'Base64', data: payload },
      } })
      : message('a', null, 'assistant', [{ type: 'toolCall', id: 'c', name: 'bash', arguments: { command: 'echo' },
        argumentsError: `adjacent marker data:image/png;base64,${payload}` }]);
    const f = await fixture(t, [row]);
    const index = await indexed(t, f);
    const session = await materializeSessionForIndex(index, index.sessions[0]);
    const service = await history(t, f);
    for (const layer of [custom ? 'protocol' : 'main', 'raw']) {
      for (const [query, expected] of [['adjacent marker', 1], [payload, 0]]) {
        const project = await piAdapter.query.filterSessions(index, { layer, q: query });
        assert.equal(project.matchingEventTotal, expected, layer);
        const found = await service.execute('search', { layer, query });
        assert.equal(found.scan.matchedEvents, expected, layer);
        if (expected) {
          assert.ok(!JSON.stringify(project).includes(payload));
          assert.match(found.items[0].excerpt.text, /adjacent marker/);
          assert.ok(!found.items[0].excerpt.text.includes(payload));
        }
      }
    }
    const raw = session.rawEvents[1];
    assert.equal((await readIndexedRawRecord(index, session, raw.rawId)).raw, JSON.stringify(row));
    for (const event of [raw, session.logicalEvents[1]]) assert.ok(!(event.preview + event.searchText).includes(payload));
  });
}

test('pi unsupported versions produce diagnostics and never trigger migration', async (t) => {
  const f = await fixture(t, [message('u', null, 'user', 'not admitted')], { version: 2 });
  const diagnostics = [];
  const index = await buildPiIndex({ ...f, onDiagnostic: (d) => diagnostics.push(d) });
  t.after(() => disposeProjectQueryStore(index.projectQueryStore));
  assert.equal(index.sessions.length, 0);
  assert.ok(diagnostics.some((d) => d.code === 'PI_SESSION_VERSION_UNSUPPORTED'));
  assert.equal(await fs.readFile(f.file, 'utf8'), f.text);
});

test('pi discovers, indexes and reads the explicit native session directory', async (t) => {
  const f = await fixture(t);
  const sessionDir = path.join(f.sourceHome, 'custom transcript dir');
  await fs.mkdir(sessionDir);
  const customFile = path.join(sessionDir, 'custom.jsonl');
  await fs.copyFile(f.file, customFile);
  const other = await fixture(t, branchedRows(), { id: 'not-in-custom-directory' });
  await fs.copyFile(other.file, path.join(path.dirname(f.file), 'default-only.jsonl'));
  const variable = 'PI_CODING_AGENT_SESSION_DIR';
  const previous = process.env[variable];
  t.after(() => { if (previous === undefined) delete process.env[variable]; else process.env[variable] = previous; });
  process.env[variable] = pathToFileURL(sessionDir).href;
  const projects = await discoverPiProjects({ sourceHome: f.sourceHome });
  assert.deepEqual(projects.map((project) => project.repoRoot), [f.repoRoot]);
  const index = await indexed(t, f);
  assert.equal(index.sourceRoot, sessionDir);
  assert.equal(index.totals.fileCount, 1);
  assert.equal(index.totals.sessionCount, 2);
  assert.equal(index.sessions[0].sourceFile, 'custom.jsonl');
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  const raw = await readIndexedRawRecord(index, session, session.rawEvents[0].rawId);
  assert.equal(raw.raw, f.text.split('\n')[0]);
  const service = await history(t, f);
  const { coverage } = await service.execute('status');
  assert.equal(coverage.sourceRoot, sessionDir);
  assert.equal(coverage.sessionCount, 2);

  const server = createServer(index, 0, { source: 'pi', piHome: f.sourceHome, sessionPrewarm: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const endpoint of ['/api/projects', '/api/state']) {
    const { status, body } = await json(base, endpoint);
    assert.equal(status, 200);
    assert.equal(body.sourceHome, f.sourceHome);
    assert.equal(body.sourceRoot, sessionDir);
  }

  const { items: [hit] } = await service.execute('search', { query: 'BRANCH_ALPHA_ONLY' });
  const otherRoot = path.join(f.sourceHome, 'other transcript dir');
  await fs.mkdir(otherRoot);
  // Both indexes see the same file identity and bytes at the same relative path.
  await fs.link(customFile, path.join(otherRoot, 'custom.jsonl'));
  process.env[variable] = otherRoot;
  const otherService = await history(t, f);
  assert.equal((await otherService.execute('status')).coverage.sourceRoot, otherRoot);
  await assert.rejects(otherService.execute('read', { refs: [hit.ref], parts: ['message'] }), { code: 'REFERENCE_SCOPE_MISMATCH' });
});

test('pi exposes assistant response metadata and independent extension usage receipts', async (t) => {
  const f = await fixture(t, [
    message('u', null, 'user', 'Inspect recent files', { rawStopReason: 'user_metadata' }),
    message('a', 'u', 'assistant', [{ type: 'text', text: 'Files inspected.' }], {
      provider: 'openrouter', model: 'free-model', responseModel: 'resolved-model', responseId: 'synthetic-response',
      stopReason: 'stop', rawStopReason: 'stop.END_TURN', thinkingLevel: 'low', providerThinkingLevel: 'minimal', durationMs: 120,
      usage: { output: 12, imageOutput: 4, totalTokens: 15, cost: { total: 0, totalFromProvider: true } },
    }),
    entry('usage', 'a', 'usage', { kind: 'synthetic-audit', note: 'AUDIT_USAGE_NOTE', provider: 'local', model: 'second-model',
      usage: { input: 23, totalTokens: 23, cost: { total: 0.01 } }, futureField: 'residual evidence' }),
  ]);
  const index = await indexed(t, f);
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  const detailOf = (event) => buildEventDetailForSession(index, session, event.id, event.layer);
  const context = (detail) => Object.fromEntries(detail.inspectorSections.flatMap((section) => section.type === 'kv'
    ? section.entries.map(({ key, value }) => [key, value]) : []));
  const assistant = await detailOf(session.logicalEvents.find((event) => event.kind === 'assistant_message'));
  assert.equal(context(assistant)['Stop reason'], 'stop');
  assert.equal(context(assistant)['Raw stop reason'], 'stop.END_TURN');
  assert.equal(context(assistant)['Provider response ID'], 'synthetic-response');
  assert.equal(context(assistant)['Requested thinking level'], 'low');
  assert.equal(context(assistant)['Provider thinking level'], 'minimal');
  assert.equal(context(assistant)['Response duration (ms)'], '120');
  assert.equal(context(assistant)['Last assistant response model'], 'resolved-model');
  const user = await detailOf(session.logicalEvents.find((event) => event.kind === 'user_message'));
  assert.equal(context(user)['Raw stop reason'], undefined);
  assert.match(JSON.stringify(user), /user_metadata/);
  const timeline = piAdapter.query.getTimeline(index, session, { layer: 'protocol' });
  const [response, operation] = timeline.events.filter((event) => event.subtype === 'pi_usage');
  assert.equal(response.label, 'Recorded usage');
  assert.equal(operation.label, 'Recorded usage');
  const billing = await detailOf(response);
  assert.equal(context(billing)['Usage category'], 'Assistant responses');
  assert.equal(context(billing)['Total cost basis'], 'Provider-reported billed cost');
  assert.equal(context(billing)['Image tokens (output subset)'], '4');
  assert.equal(context(billing)['Total tokens'], '15');
  const audit = await detailOf(operation);
  assert.equal(context(audit)['Usage category'], 'Standalone usage records');
  assert.equal(context(audit)['Usage note'], 'AUDIT_USAGE_NOTE');
  assert.equal(context(audit)['Recorded usage kind'], 'synthetic-audit');
  assert.equal(context(audit)['Usage record provider'], 'local');
  assert.equal(context(audit)['Usage record model'], 'second-model');
  assert.equal(context(audit)['Total cost basis'], 'Catalog estimate');
  assert.equal(context(audit)['Total tokens'], '23');
  assert.match(JSON.stringify(audit), /residual evidence/);
  const service = await history(t, f);
  const found = await service.execute('search', { layer: 'protocol', query: 'AUDIT_USAGE_NOTE' });
  assert.ok(found.items.some((item) => item.eventId === operation.id));
});

test('pi keeps a Bash output save failure distinct from the recorded exit status', async (t) => {
  const shell = (id, parentId, fields) => message(id, parentId, 'bashExecution', undefined, {
    command: 'report', output: 'retained tail', exitCode: 0, truncated: true, ...fields,
  });
  const f = await fixture(t, [
    shell('lost', null, { fullOutputError: 'ENOENT: synthetic spill file' }),
    shell('saved', 'lost', { fullOutputPath: '/reference/only.log' }),
  ]);
  const index = await indexed(t, f);
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  const [lost, saved] = session.logicalEvents.filter((event) => event.kind === 'command');
  assert.equal(lost.status, 'success');
  assert.equal(session.counts.failedCommands, 0);
  const detail = await buildEventDetailForSession(index, session, lost.id, 'main');
  assert.match(detail.timelineSections.find((section) => section.type === 'notice').text, /could not save the full output/);
  assert.equal(detail.timelineSections.find((section) => section.type === 'terminal').text, 'retained tail');
  assert.match(JSON.stringify(detail.inspectorSections), /ENOENT: synthetic spill file/);
  const raw = await readIndexedRawRecord(index, session, lost.rawRefs[0].rawId);
  assert.equal(raw.raw, f.text.split('\n')[1]);
  const savedDetail = await buildEventDetailForSession(index, session, saved.id, 'main');
  assert.ok(!savedDetail.timelineSections.some((section) => section.type === 'notice'));
  assert.match(JSON.stringify(savedDetail.inspectorSections), /reference\/only.log/);
});

test('pi localizes timelines while preserving exact unknown Raw filter keys', async (t) => {
  const f = await fixture(t, [
    message('u', null, 'user', 'Hello'),
    entry('future', 'u', 'constructor'),
    entry('ordinary', 'future', 'future_type'),
    entry('spaced', 'ordinary', 'future_type '),
  ]);
  const index = await indexed(t, f);
  const session = await materializeSessionForIndex(index, index.sessions[0]);
  const timeline = piAdapter.query.getTimeline(index, session, { layer: 'main', locale: 'zh-CN' });
  assert.equal(timeline.events[0].label, '用户消息');
  assert.ok(timeline.eventKinds.raw.some((option) => option.value === 'constructor' && option.label === 'constructor'));
  for (const value of ['future_type', 'future_type ']) {
    const option = timeline.eventKinds.raw.find((item) => item.value === value);
    assert.equal(option?.label, value);
    assert.equal(option.count, 1);
    const filtered = piAdapter.query.getTimeline(index, session, { layer: 'raw', kind: option.value, locale: 'zh-CN' });
    assert.deepEqual(filtered.events.map((event) => event.payloadType), [value]);
  }
  const raw = session.rawEvents.find((event) => event.payloadType === 'constructor');
  const detail = await buildEventDetailForSession(index, session, raw.rawId, 'raw', { locale: 'zh-CN' });
  assert.equal(detail.title, 'constructor');
});

async function json(base, endpoint, options = {}) {
  const response = await fetch(base + endpoint, { ...options, headers: { 'content-type': 'application/json' } });
  return { status: response.status, body: await response.json() };
}
test('pi uses source-neutral HTTP project, timeline, Detail and Raw routes', async (t) => {
  const f = await fixture(t);
  const server = createServer(null, 0, { source: 'pi', piHome: f.sourceHome });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const projects = await json(base, '/api/projects');
  assert.equal(projects.status, 200);
  assert.equal(projects.body.sourceKind, 'pi');
  assert.ok(projects.body.projects.some((p) => p.repoRoot === f.repoRoot));
  const start = await json(base, '/api/project', { method: 'POST', body: JSON.stringify({ repoRoot: f.repoRoot }) });
  assert.equal(start.status, 202);
  let state;
  for (let n = 0; n < 200; n++) {
    state = (await json(base, `/api/project/status?jobId=${encodeURIComponent(start.body.job.id)}`)).body;
    if (['succeeded', 'failed'].includes(state.job?.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(state.job.status, 'succeeded');
  assert.equal(state.state.totals.sessionCount, 2);
  for (const leaf of ['a2', 'b2']) {
    const id = encodeURIComponent(`pi:native-session:${leaf}`);
    const timeline = await json(base, `/api/sessions/${id}/timeline?layer=main&limit=30`);
    assert.equal(timeline.status, 200);
    const event = timeline.body.events.find((e) => e.kind === 'command');
    assert.ok(event);
    const detail = await json(base, `/api/sessions/${id}/events/${encodeURIComponent(event.id)}/detail?layer=main`);
    assert.equal(detail.status, 200);
    assert.match(JSON.stringify(detail.body), /TOOL_OUTPUT_MARKER/);
    const raw = await json(base, `/api/sessions/${id}/raw/${encodeURIComponent(`pi:native-session:${leaf}:raw:4`)}`);
    assert.equal(raw.status, 200);
    assert.equal(raw.body.sourceKind, 'pi');
  }
});
