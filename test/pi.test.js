'use strict';

const test = require('node:test');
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
