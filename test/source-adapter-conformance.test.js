'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  buildEventDetailForSession,
  conformStructuredLogicalDetail,
  getSourceAdapter,
  materializeSessionForIndex,
  readIndexedRawRecord,
  supportedSourceKinds,
} = require('../src/source-adapters');
const {
  DETAIL_PURPOSES,
  validateLogicalDetailEnvelope,
  validateStructuredLogicalDetailDto,
} = require('../src/shared/logical-detail-contract');
const { CANONICAL_SCHEMA_VERSION } = require('../src/shared/canonical-schema');
const { disposeIndexResources } = require('../src/index-resources');
const { ids, jsonlProject, openProject } = require('./helpers/jsonl-project');
const { createHistoryService } = require('../src/history-service');
const { createOpenCodeFixture, messageRow, TIME } = require('./helpers/opencode-fixture');
const { DatabaseSync } = require('node:sqlite');
const { pathToFileURL } = require('node:url');

const { checkUnchanged, materializeCheckingReadOnlyCallbacks, validateIndexCheckingReadOnlyCallbacks } = require('./helpers/materialization-read-only');

const CODEX_FIXTURE_HOME = path.join(__dirname, 'fixtures', 'codex-home');
const CODEX_FIXTURE_REPO = 'G:\\vibe\\term-agent';
const DEEPSEEK_FIXTURE_HOME = path.join(__dirname, 'fixtures', 'deepseek-harness', 'sessions');
const DEEPSEEK_FIXTURE_REPO = '/home/joejack/dsh_playground/spike/ws/normal';

function visitSections(sections, visitor) {
  for (const section of sections) {
    visitor(section);
    if (section.type === 'code_mode_tool_projection') {
      visitSections(section.requestSections, visitor);
      visitSections(section.resultSections, visitor);
    }
  }
}

async function buildClaudeFixtureIndex(t) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-analyzer-conformance-claude-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const repoRoot = path.join(home, 'repo');
  const projectDir = path.join(home, 'projects', '-conformance-fixture');
  await fsp.mkdir(repoRoot, { recursive: true });
  await fsp.mkdir(projectDir, { recursive: true });
  for (const fixtureName of ['semantic-lifecycle.jsonl', 'detail-responsibility-archetypes.jsonl']) {
    const source = await fsp.readFile(
      path.join(__dirname, 'fixtures', 'claude', fixtureName),
      'utf8',
    );
    await fsp.writeFile(
      path.join(projectDir, fixtureName),
      source.replaceAll('__REPO_ROOT__', repoRoot.replaceAll('\\', '\\\\')),
      'utf8',
    );
  }
  return getSourceAdapter('claude-code').buildIndex({ repoRoot, sourceHome: home });
}

async function buildPiFixtureIndex(t) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-analyzer-conformance-pi-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const repoRoot = path.join(home, 'repo');
  const directory = path.join(home, 'sessions', '--conformance-fixture--');
  await fsp.mkdir(repoRoot, { recursive: true });
  await fsp.mkdir(directory, { recursive: true });
  const timestamp = '2026-10-22T00:00:00.000Z';
  const assistant = (content, stopReason) => ({
    role: 'assistant', content, api: 'openai-responses', provider: 'synthetic', model: 'fixture',
    usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 7,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason, timestamp: 1792627200000,
  });
  const records = [
    { type: 'session', version: 3, id: 'pi-conformance', cwd: repoRoot, timestamp },
    { type: 'message', id: 'user', parentId: null, timestamp,
      message: { role: 'user', content: [{ type: 'text', text: 'PI_USER_PRIMARY_SENTINEL' }], timestamp: 1792627200000 } },
    { type: 'message', id: 'call', parentId: 'user', timestamp,
      message: assistant([{ type: 'toolCall', id: 'bash-call', name: 'bash', arguments: { command: 'printf pi-conformance', timeout: 15 } }], 'toolUse') },
    { type: 'message', id: 'result', parentId: 'call', timestamp,
      message: { role: 'toolResult', toolCallId: 'bash-call', toolName: 'bash',
        content: [{ type: 'text', text: 'pi-conformance' }], isError: false, timestamp: 1792627200000 } },
    { type: 'message', id: 'answer', parentId: 'result', timestamp,
      message: assistant([{ type: 'text', text: 'PI_ASSISTANT_PRIMARY_SENTINEL' }], 'stop') },
  ];
  await fsp.writeFile(path.join(directory, 'session.jsonl'), records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  return getSourceAdapter('pi').buildIndex({ repoRoot, sourceHome: home });
}

async function buildWorkbuddyFixtureIndex(t) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-analyzer-conformance-workbuddy-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const repoRoot = path.join(home, 'repo');
  const directory = path.join(home, 'projects', 'conformance-fixture');
  await fsp.mkdir(repoRoot, { recursive: true });
  await fsp.mkdir(directory, { recursive: true });
  const shared = { sessionId: 'workbuddy-conformance', cwd: repoRoot };
  const records = [
    { ...shared, type: 'message', id: 'user', timestamp: 1793400000000, role: 'user',
      content: [{ type: 'input_text', text: 'WORKBUDDY_USER_PRIMARY_SENTINEL' }] },
    { ...shared, type: 'function_call', id: 'call', parentId: 'user', timestamp: 1793400001000,
      name: 'Bash', callId: 'bash-call', arguments: JSON.stringify({ command: 'printf workbuddy-conformance', timeout: 15 }) },
    { ...shared, type: 'function_call_result', id: 'result', parentId: 'call', timestamp: 1793400002000,
      name: 'Bash', callId: 'bash-call', status: 'completed', output: { type: 'text', text: 'workbuddy-conformance' } },
    { ...shared, type: 'message', id: 'answer', parentId: 'result', timestamp: 1793400003000,
      role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'WORKBUDDY_ASSISTANT_PRIMARY_SENTINEL' }] },
  ];
  await fsp.writeFile(path.join(directory, 'workbuddy-conformance.jsonl'), records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  return getSourceAdapter('workbuddy').buildIndex({ repoRoot, sourceHome: home });
}

async function buildQoderFixtureIndex(t) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-analyzer-conformance-qoder-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const repoRoot = path.join(home, 'repo');
  const directory = path.join(home, 'projects', 'conformance-fixture');
  await fsp.mkdir(repoRoot, { recursive: true });
  await fsp.mkdir(directory, { recursive: true });
  const shared = { sessionId: 'qoder-conformance', cwd: repoRoot, permissionMode: 'default',
    userType: 'external', entrypoint: 'cli', version: '1.1.79-hotfix.19', gitBranch: '', isSidechain: false };
  const records = [
    { ...shared, type: 'user', uuid: 'user', parentUuid: null, timestamp: '2026-11-01T00:00:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'QODER_USER_PRIMARY_SENTINEL' }] } },
    { ...shared, type: 'assistant', uuid: 'answer', parentUuid: 'user', timestamp: '2026-11-01T00:00:01.000Z',
      message: { id: 'answer-message', type: 'message', role: 'assistant', model: 'synthetic', stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'QODER_ASSISTANT_PRIMARY_SENTINEL' }] } },
  ];
  await fsp.writeFile(path.join(directory, 'qoder-conformance.jsonl'), records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  return getSourceAdapter('qoder').buildIndex({ repoRoot, sourceHome: home });
}

async function antigravityProject(t, title, makeRecords) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-analyzer-conformance-antigravity-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const repoRoot = path.join(home, 'repo');
  const sessionId = 'antigravity-conformance';
  const logDir = path.join(home, 'brain', sessionId, '.system_generated', 'logs');
  await fsp.mkdir(repoRoot, { recursive: true });
  await fsp.mkdir(logDir, { recursive: true });
  const ts = (i) => new Date(Date.UTC(2026, 11, 27, 0, 0, i)).toISOString();
  const records = makeRecords(repoRoot, ts);
  await fsp.writeFile(path.join(logDir, 'transcript_full.jsonl'), records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  const db = new DatabaseSync(path.join(home, 'conversation_summaries.db'));
  db.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT,
    status TEXT, source TEXT, project_id TEXT, group_id TEXT, agent_name TEXT, parent_conversation_id TEXT,
    nesting_depth INTEGER, last_modified_time TEXT);
    CREATE TABLE conversation_parents(conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL) WITHOUT ROWID;`);
  db.prepare(`INSERT INTO conversation_summaries(conversation_id,title,workspace_uris,status,source,project_id,group_id,agent_name,parent_conversation_id,nesting_depth,last_modified_time)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .run(sessionId, title, JSON.stringify([pathToFileURL(repoRoot).href]), 'DONE', 'cli', '', '', '', '', 0, records.at(-1).created_at);
  db.close();
  return { home, repo: repoRoot, ids: { A: sessionId } };
}

async function buildAntigravityFixtureIndex(t) {
  const { home, repo } = await antigravityProject(t, 'Antigravity conformance', (repoRoot, ts) => [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: ts(0),
      content: 'ANTIGRAVITY_USER_PRIMARY_SENTINEL' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(1),
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'printf antigravity-conformance', WaitMsBeforeAsync: 5000, toolSummary: 'Conformance command' } }] },
    { step_index: 2, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', created_at: ts(2),
      exit_code: 0, content: 'antigravity-conformance' },
    { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(3),
      tool_calls: [{ name: 'edit_file', args: { Path: path.join(repoRoot, 'synthetic.txt'), Target: 'OLD', Replacement: 'NEW' } }] },
    { step_index: 4, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', created_at: ts(4),
      exit_code: 0, content: 'edited synthetic.txt' },
    { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(5),
      tool_calls: [{ name: 'update_steps', args: { steps: [{ title: 'Inspect', status: 'completed' }, { title: 'Verify', status: 'pending' }] } }] },
    { step_index: 6, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', created_at: ts(6),
      exit_code: 0, content: 'updated steps' },
    { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(7),
      content: 'ANTIGRAVITY_ASSISTANT_PRIMARY_SENTINEL' },
    { step_index: 8, source: 'SYSTEM', type: 'FUTURE_EVENT', status: 'DONE', created_at: ts(8),
      extra_metadata: { note: 'fallback-check' } },
  ]);
  return getSourceAdapter('antigravity').buildIndex({ repoRoot: repo, sourceHome: home });
}

async function buildOpenCodeFixtureIndex(t) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-analyzer-conformance-opencode-'));
  let index;
  t.after(async () => {
    if (index) await disposeIndexResources(index);
    await fsp.rm(home, { recursive: true, force: true });
  });
  const repoRoot = path.join(home, 'repo');
  const dbPath = path.join(home, 'opencode.db');
  const fixture = createOpenCodeFixture({ dbPath, repoRoot, messages: [
    messageRow({ data: JSON.stringify({ time: { created: TIME }, text: 'OPENCODE_USER_PRIMARY_SENTINEL', files: [] }) }),
    messageRow({ id: 'msg_assistant', type: 'assistant', seq: 2, data: JSON.stringify({
      time: { created: TIME + 1, completed: TIME + 5 }, content: [
        { type: 'tool', id: 'shell_conformance', name: 'shell',
          time: { created: TIME + 1, ran: TIME + 2, completed: TIME + 4 },
          state: { status: 'completed', input: { command: 'printf opencode-conformance', timeout: 15 },
            content: [{ type: 'text', text: 'opencode-conformance' }], metadata: { status: 'exited', exit: 0 } } },
        { type: 'text', text: 'OPENCODE_ASSISTANT_PRIMARY_SENTINEL' },
      ],
    }) }),
    messageRow({ id: 'msg_future', type: 'future-message', seq: 3,
      data: JSON.stringify({ time: { created: TIME + 6 }, text: 'OPENCODE_FALLBACK_SENTINEL' }) }),
    messageRow({ id: 'msg_idle', type: 'idle', seq: 4,
      data: JSON.stringify({ time: { created: TIME + 7 }, outcome: 'succeeded' }) }),
  ] });
  fixture.close();
  index = await getSourceAdapter('opencode').buildIndex({ repoRoot, sourceHome: dbPath });
  return index;
}

async function buildCodeModeFixtureIndex(t) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-analyzer-conformance-code-mode-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const repoRoot = path.join(home, 'repo');
  const sessionId = '97979797-9797-4797-8797-979797979797';
  const sessionDir = path.join(home, 'sessions', '2026', '07', '15');
  const source = await fsp.readFile(
    path.join(__dirname, 'fixtures', 'code-mode', 'structured-declared-sequential.jsonl'),
    'utf8',
  );
  const meta = JSON.stringify({
    timestamp: '2026-07-15T00:00:00.000Z',
    type: 'session_meta',
    payload: { id: sessionId, cwd: repoRoot, originator: 'codex_cli' },
  });
  await fsp.mkdir(repoRoot, { recursive: true });
  await fsp.mkdir(sessionDir, { recursive: true });
  await fsp.writeFile(
    path.join(sessionDir, `rollout-2026-07-15T00-00-00-${sessionId}.jsonl`),
    `${meta}\n${source}`,
    'utf8',
  );
  return getSourceAdapter('codex').buildIndex({ repoRoot, sourceHome: home });
}

const QUERY_TERM = /[\p{L}\p{N}]{3,}/u;

async function assertMaterializedQueries(index, session, query) {
  const checkUnchangedByQueries = checkUnchanged(session, 'Materialized Session queries');
  const main = session.logicalEvents.filter((event) => event.layer === 'main');
  const hitOffset = main.findIndex((event) => QUERY_TERM.test(event.preview || ''));
  assert.ok(hitOffset >= 0, 'fixture must expose searchable Main text');
  const first = { layer: 'main', offset: 0, limit: 1 };
  const later = { ...first, offset: 1 };
  const hit = { ...first, offset: hitOffset, q: main[hitOffset].preview.match(QUERY_TERM)[0] };
  const miss = { ...first, q: 'ABSENT_CONFORMANCE_SEARCH_08A2' };
  try {
    const [plainPage, laterPage, hitPage, missPage] = await Promise.all(
      [first, later, hit, miss].map((filters) => query.getTimelineAsync(index, session, filters)),
    );
    const mainIds = main.map((event) => event.id);
    assert.equal(plainPage.total, mainIds.length);
    assert.deepEqual(plainPage.events.map((event) => event.id), mainIds.slice(0, 1));
    assert.deepEqual(laterPage.events.map((event) => event.id), mainIds.slice(1, 2));
    assert.ok(hitPage.searchEventCount > 0);
    assert.equal(hitPage.events[0].id, mainIds[hitOffset]);
    assert.equal(hitPage.events[0].hasSearchHit, true);
    assert.ok(hitPage.events[0].snippet);
    assert.equal(missPage.searchEventCount, 0);
    assert.deepEqual(missPage.events, plainPage.events);
    assert.deepEqual(hitPage, query.getTimeline(index, session, hit));
    assert.deepEqual(await query.getTimelineAsync(index, session, first), plainPage);

    for (const layer of ['main', 'protocol', 'raw']) {
      const page = query.getTimeline(index, session, { ...first, layer });
      const event = page.events[0];
      if (event) assert.deepEqual(query.getEvent(index, session, event.id, { layer }), event);
      const suggestions = query.sessionFileSuggestions(index, session, { layer });
      assert.deepEqual(query.sessionFileSuggestions(index, session, { layer }), suggestions);
      if (layer === 'main' && suggestions.length) {
        const file = suggestions[0].file;
        const activity = query.getFileActivity(index, session, file);
        assert.deepEqual(query.getFileActivity(index, session, file), activity);
      }
    }
  } finally {
    checkUnchangedByQueries();
  }
}

async function assertAdapterIndexConforms(index, expectedPurposes) {
  assert.equal(await validateIndexCheckingReadOnlyCallbacks(index), index.sourceKind);
  assert.ok(index.projectQueryStore, `${index.sourceKind} must install the shared project query store`);
  for (const indexedSession of index.sessions) {
    assert.equal(index.sessionsById.get(indexedSession.id), indexedSession);
    assert.deepEqual(Object.keys(indexedSession.summary).sort(), [
      'failedCommandCount',
      'patchedFiles',
      'protocolCount',
      'topTools',
    ]);
  }
  const purposes = new Set();
  const adapter = getSourceAdapter(index.sourceKind);
  const controller = new AbortController();
  const cancellation = new Error('conformance materializer cancellation');
  await assert.rejects(materializeCheckingReadOnlyCallbacks(index, index.sessions[0], {
    signal: controller.signal,
    onMaterializationPhase({ phase, state }) {
      if (phase === 'adapter_materialization' && state === 'start') controller.abort(cancellation);
    },
  }), (error) => error === cancellation || error.name === 'AbortError');
  let checkedPrivateRejection = false;
  let checkedQueries = false;
  let detailCount = 0;
  let fallbackCount = 0;
  let fallbackReadbackVerified = false;

  for (const indexedSession of index.sessions) {
    const session = await materializeCheckingReadOnlyCallbacks(index, indexedSession);
    if (!checkedQueries
        && session.logicalEvents.some((event) => event.layer === 'main' && QUERY_TERM.test(event.preview || ''))) {
      await assertMaterializedQueries(index, session, adapter.query);
      checkedQueries = true;
    }
    if (!checkedPrivateRejection && !indexedSession.forkStorageMode) {
      const invalidPrivateState = {
        codex: { fields: { _shell: null }, error: /shell must be a string/ },
        'deepseek-harness': { fields: { _forkSegmentsByRawId: new Map() }, error: /must not retain fork segments/ },
      }[index.sourceKind];
      if (invalidPrivateState) {
        const args = { indexedSession, session: { ...session, ...invalidPrivateState.fields } };
        const check = checkUnchanged(args, 'Rejected private-state validation');
        try {
          assert.throws(() => adapter.validateMaterializedPrivateState(args), invalidPrivateState.error);
        } finally {
          check();
        }
        checkedPrivateRejection = true;
      }
    }
    assert.equal(indexedSession.rawEventCount, session.rawEvents.length);
    assert.equal(indexedSession.logicalEventCount, session.logicalEvents.length);
    for (const event of session.logicalEvents) {
      const detail = await buildEventDetailForSession(index, session, event.id, event.layer);
      assert.ok(detail, `${index.sourceKind} must hydrate ${event.id}`);
      assert.equal(validateStructuredLogicalDetailDto(detail), detail);
      assert.equal(validateLogicalDetailEnvelope(detail, event), detail);
      assert.deepEqual(detail.rawRefs, event.rawRefs);
      assert.equal(
        detail.timelineSections.some((section) => section.type === 'raw_json'),
        false,
        `${event.id} primary detail must not contain inline fallback JSON`,
      );
      detailCount += 1;
      let detailHasFallback = false;
      visitSections([...detail.timelineSections, ...detail.inspectorSections], (section) => {
        assert.ok(DETAIL_PURPOSES.includes(section.purpose), `${event.id} has purpose ${section.purpose}`);
        purposes.add(section.purpose);
        if (section.purpose === 'fallback') {
          fallbackCount += 1;
          detailHasFallback = true;
        }
        if (section.type === 'raw_json') {
          assert.equal(section.purpose, 'fallback');
          assert.equal(section.expanded, false);
          assert.doesNotMatch(section.title || '', /\braw\b/i);
        }
      });
      if (!fallbackReadbackVerified && detailHasFallback) {
        assert.ok(detail.rawRefs.length > 0, `${event.id} fallback must retain canonical Raw references`);
        for (const rawRef of detail.rawRefs) {
          const fallbackRaw = await readIndexedRawRecord(index, session, rawRef.rawId);
          assert.ok(fallbackRaw, `${event.id} fallback Raw reference ${rawRef.rawId} must remain readable`);
          assert.equal(fallbackRaw.rawId, rawRef.rawId);
          assert.equal(fallbackRaw.sourceKind, index.sourceKind);
        }
        fallbackReadbackVerified = true;
      }
    }

    for (const raw of session.rawEvents.slice(0, 1)) {
      const readback = await readIndexedRawRecord(index, session, raw.rawId);
      assert.ok(readback, `${index.sourceKind} must read back ${raw.rawId}`);
      assert.equal(readback.rawId, raw.rawId);
      assert.equal(readback.sourceKind, index.sourceKind);
    }
  }

  assert.ok(checkedQueries, `${index.sourceKind} fixture must exercise materialized queries`);
  assert.ok(detailCount > 0, `${index.sourceKind} fixture must expose logical details`);
  assert.equal(
    fallbackReadbackVerified,
    fallbackCount > 0,
    `${index.sourceKind} conditional fallback must remain traceable to Raw`,
  );
  assert.deepEqual(
    DETAIL_PURPOSES.filter((purpose) => purposes.has(purpose)),
    expectedPurposes,
  );
}

const RESPONSIBILITY_ARCHETYPES = Object.freeze([
  {
    id: 'readable-user-message',
    label: 'readable user message',
    matchEvent: (event) => event.kind === 'user_message' && Boolean(String(event.preview || '').trim()),
    primaryAll: ['content'],
    supplementalNone: ['content', 'fallback'],
  },
  {
    id: 'readable-assistant-message',
    label: 'readable assistant message',
    matchEvent: (event) => event.kind === 'assistant_message' && Boolean(String(event.preview || '').trim()),
    primaryAll: ['content'],
    supplementalNone: ['content', 'fallback'],
  },
  {
    id: 'completed-command',
    label: 'completed command',
    matchEvent: (event) => event.kind === 'command'
      && ['success', 'failed', 'completed'].includes(event.status),
    primaryAll: ['request', 'result'],
    primaryNone: ['context', 'traceability', 'fallback'],
    supplementalAll: ['request', 'context'],
  },
  {
    id: 'modeled-file-change',
    label: 'modeled file change',
    matchEvent: (event) => event.kind === 'patch'
      && ['success', 'failed', 'completed'].includes(event.status),
    primaryAny: ['request', 'result'],
    supplementalAny: ['request', 'context'],
    allNone: ['fallback'],
  },
  {
    id: 'mcp-operation',
    label: 'MCP operation',
    matchEvent: (event) => event.kind === 'mcp_call',
    primaryAny: ['request', 'result'],
    supplementalAll: ['request'],
    allNone: ['fallback'],
  },
  {
    id: 'completed-web-operation',
    label: 'completed web operation',
    matchEvent: (event) => event.kind === 'web_search'
      && ['success', 'failed', 'completed'].includes(event.status),
    supplementalAll: ['result'],
    allNone: ['fallback'],
  },
  {
    id: 'readable-plan-update',
    label: 'readable plan update',
    matchEvent: (event) => event.kind === 'plan_update' && Boolean(String(event.preview || '').trim()),
    primaryAll: ['content'],
    supplementalNone: ['content', 'fallback'],
  },
]);

const ARCHETYPE_BY_ID = new Map(RESPONSIBILITY_ARCHETYPES.map((archetype) => [archetype.id, archetype]));

function findArchetypeOwners(index, archetype) {
  const owners = [];
  for (const session of index.sessions) {
    for (const event of session.logicalEvents) {
      if (archetype.matchEvent(event)) owners.push({ session, event });
    }
  }
  return owners;
}

function assertPurposeRule(actual, required, mode, message) {
  const expected = Array.isArray(required) ? required : [];
  if (!expected.length) return;
  if (mode === 'all') {
    assert.ok(expected.every((purpose) => actual.has(purpose)), message);
  } else if (mode === 'any') {
    assert.ok(expected.some((purpose) => actual.has(purpose)), message);
  } else {
    assert.ok(expected.every((purpose) => !actual.has(purpose)), message);
  }
}

async function detailForFixtureOwner(fixture, owner) {
  if (fixture.buildDetail) return fixture.buildDetail(owner);
  return buildEventDetailForSession(
    fixture.index,
    owner.session,
    owner.event.id,
    owner.event.layer,
  );
}

function assertResponsibilityArchetype(detail, fixture, archetype, owner) {
  const primaryPurposes = new Set(detail.timelineSections.map((section) => section.purpose));
  const supplementalPurposes = new Set(detail.inspectorSections.map((section) => section.purpose));
  const allPurposes = new Set([...primaryPurposes, ...supplementalPurposes]);
  const context = `${fixture.kind} ${archetype.label} ${owner.event.id}`;

  assertPurposeRule(primaryPurposes, archetype.primaryAll, 'all', `${context} must keep required purposes primary`);
  assertPurposeRule(primaryPurposes, archetype.primaryAny, 'any', `${context} must keep one readable purpose primary`);
  assertPurposeRule(primaryPurposes, archetype.primaryNone, 'none', `${context} must not promote supplemental purposes`);
  assertPurposeRule(supplementalPurposes, archetype.supplementalAll, 'all', `${context} must keep required purposes supplemental`);
  assertPurposeRule(supplementalPurposes, archetype.supplementalAny, 'any', `${context} must keep one inspection purpose supplemental`);
  assertPurposeRule(supplementalPurposes, archetype.supplementalNone, 'none', `${context} must not duplicate primary purposes into supplemental detail`);
  assertPurposeRule(allPurposes, archetype.allNone, 'none', `${context} must not use modeled fallback`);
}

async function assertConditionalResponsibilityArchetypes(fixture) {
  for (const archetype of RESPONSIBILITY_ARCHETYPES) {
    const owners = findArchetypeOwners(fixture.index, archetype);
    for (const owner of owners) {
      const detail = await detailForFixtureOwner(fixture, owner);
      assert.ok(detail, `${fixture.kind} must hydrate ${owner.event.id}`);
      assertResponsibilityArchetype(detail, fixture, archetype, owner);
    }
  }
}

function expectedArchetypeOwner(fixture, archetype, binding) {
  const owners = [];
  for (const session of fixture.index.sessions) {
    for (const event of session.logicalEvents) {
      const owner = { session, event };
      if (binding.eventId ? event.id === binding.eventId : binding.matchOwner?.(owner)) owners.push(owner);
    }
  }
  assert.equal(owners.length, 1, `${fixture.kind} fixture coverage ${archetype.id} must resolve exactly one event`);
  assert.equal(
    archetype.matchEvent(owners[0].event),
    true,
    `${fixture.kind} fixture coverage ${archetype.id} must bind an event in that shared scenario`,
  );
  return owners[0];
}

async function assertExpectedArchetypeCoverage(fixture) {
  // expectedArchetypes describes fixture coverage, not source capabilities.
  for (const [archetypeId, binding] of Object.entries(fixture.expectedArchetypes || {})) {
    const archetype = ARCHETYPE_BY_ID.get(archetypeId);
    assert.ok(archetype, `${fixture.kind} fixture declares unknown archetype ${archetypeId}`);
    const owner = expectedArchetypeOwner(fixture, archetype, binding);
    const detail = await detailForFixtureOwner(fixture, owner);
    assert.ok(detail, `${fixture.kind} fixture coverage must hydrate ${owner.event.id}`);
    assertResponsibilityArchetype(detail, fixture, archetype, owner);

    const evidencePredicate = binding.fullRequestEvidence;
    if (evidencePredicate) {
      assert.equal(
        detail.timelineSections.some(evidencePredicate),
        false,
        `${fixture.kind} ${archetype.label} full request evidence must not be primary`,
      );
      assert.equal(
        detail.inspectorSections.some(evidencePredicate),
        true,
        `${fixture.kind} ${archetype.label} full request evidence must be supplemental`,
      );
    }
  }
}

async function assertResponsibilityFixture(fixture) {
  let materializedFixture = fixture;
  if (!fixture.buildDetail) {
    const sessions = [];
    for (const indexedSession of fixture.index.sessions) {
      sessions.push(await materializeSessionForIndex(fixture.index, indexedSession));
    }
    materializedFixture = {
      ...fixture,
      // Scan materialized events while preserving the accepted index that owns
      // each descriptor and dependency snapshot during lazy detail reads.
      buildDetail: (owner) => buildEventDetailForSession(
        fixture.index, owner.session, owner.event.id, owner.event.layer,
      ),
      index: {
        ...fixture.index,
        sessions,
        sessionsById: new Map(sessions.map((session) => [session.id, session])),
      },
    };
  }
  await assertConditionalResponsibilityArchetypes(materializedFixture);
  await assertExpectedArchetypeCoverage(materializedFixture);
}

// Use the production project job and each source's own tool shape. A plain
// user message supplies a stable cross-check for Detail, Raw and History.
async function fileActivityProject(t, source, file) {
  if (source === 'antigravity') {
    const project = await antigravityProject(t, 'A', (repo, ts) => [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: ts(0), content: 'Text A' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(1),
        tool_calls: [{ name: 'view_file', args: { AbsolutePath: path.join(repo, file) } }] },
      { step_index: 2, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', created_at: ts(2), exit_code: 0, content: 'ok' },
    ]);
    return { ...project, recordedFile: path.join(project.repo, file) };
  }
  if (source === 'opencode') {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'opencode-activity-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const project = { home: path.join(root, 'opencode.db'), repo: path.join(root, 'repo'), ids: { A: 'ses_fixture' } };
    await fsp.mkdir(project.repo);
    const fixture = createOpenCodeFixture({ dbPath: project.home, repoRoot: project.repo, messages: [
      messageRow({ data: JSON.stringify({ time: { created: TIME }, text: 'Text A', files: [] }) }),
      messageRow({ id: 'msg_read', type: 'assistant', seq: 2, data: JSON.stringify({
        time: { created: TIME + 1, completed: TIME + 4 }, content: [
          { type: 'tool', name: 'read', id: 'read', time: { created: TIME + 1, ran: TIME + 2, completed: TIME + 3 },
            state: { status: 'completed', input: { path: file }, content: [{ type: 'text', text: 'ok' }], metadata: {} } },
        ],
      }) }),
    ] });
    fixture.close();
    return project;
  }
  const project = await jsonlProject(t, source);
  const timestamp = new Date(1790000002000).toISOString();
  const patch = '*** Begin Patch\n*** Update File: ' + file + '\n@@\n-before\n+after\n*** End Patch';
  const assistant = { type: 'assistant', timestamp, sessionId: ids.A, cwd: project.repo, uuid: 'row-2',
    parentUuid: 'row-1', isSidechain: false, message: { id: 'm2', role: 'assistant',
      content: [{ type: 'tool_use', id: 'read', name: 'Read', input: { file_path: file } }] } };
  const records = {
    'claude-code': assistant,
    qoder: assistant,
    workbuddy: { type: 'function_call', id: 'c', parentId: 'm1', callId: 'read', timestamp: Date.parse(timestamp),
      sessionId: ids.A, cwd: project.repo, name: 'Read', arguments: JSON.stringify({ file_path: file }) },
    pi: { type: 'message', id: 'm2', parentId: 'm1', timestamp, message: { role: 'assistant',
      content: [{ type: 'toolCall', id: 'read', name: 'read', arguments: { path: file } }] } },
    codex: { timestamp, type: 'response_item',
      payload: { type: 'custom_tool_call', call_id: 'patch', name: 'apply_patch', input: patch } },
    'deepseek-harness': { type: 'tool/call', seq: 1, time: 3, data: {
      turn: 1, step: 1, callId: 'patch', name: 'apply_patch', arguments: JSON.stringify({ input: patch }) } },
  };
  const rows = [records[source]];
  if (source === 'deepseek-harness') {
    rows.push({ type: 'tool/result', seq: 2, time: 4, surfaceOp: 'append', data: { turn: 1, step: 1,
      message: { id: 'result', role: 'tool', source: { kind: 'tool', callId: 'patch' }, toolCallId: 'patch',
        isError: false, content: [{ type: 'text', text: 'ok' }] },
      meta: { stopped: false, diffs: [{ path: file, oldText: 'before', newText: 'after' }] },
    } });
  }
  await fsp.appendFile(project.file('A'), rows.map(row => JSON.stringify(row) + '\n').join(''));
  return project;
}

for (const source of supportedSourceKinds()) {
  test(source + ': file activity and evidence use a committed index', async t => {
    const file = 'activity.txt';
    const project = await fileActivityProject(t, source, file);
    const adapter = getSourceAdapter(source);
    const projects = await adapter.discoverProjects({ sourceHome: project.home });
    const web = await openProject(t, source, project);
    const state = await web.state();
    assert.ok(projects.some(item => item.projectPath.key === state.projectPath.key));
    const session = (await web.sessions()).find(item => item.name === 'A');
    assert.ok(session);
    const route = '/api/sessions/' + encodeURIComponent(session.id);
    const { events } = await web.read(route + '/timeline?layer=main');
    const message = events.find(event => event.preview.includes('Text A'));
    assert.ok(message);
    const activity = await web.read(route + '/file-activity?file=' + file);
    assert.equal(activity.total, 1);
    assert.deepEqual(activity.events.map(event => event.id),
      events.filter(event => event.touchedFiles.includes(project.recordedFile ?? file)).map(event => event.id));
    const miss = await web.read(route + '/file-activity?file=unrelated.txt');
    assert.equal(miss.total, 0);
    assert.deepEqual(miss.events, []);
    const detail = await web.read(route + '/events/' + encodeURIComponent(message.id) + '/detail');
    assert.deepEqual(detail.rawRefs, message.rawRefs);
    const [ref] = message.rawRefs;
    const raw = await web.read(route + '/raw/' + encodeURIComponent(ref.rawId));
    assert.match(raw.raw, /Text A/);
    const legacy = '/api/raw?file=' + encodeURIComponent(ref.file) + '&line=' + (ref.line || 1);
    if (source === 'codex') {
      const line = await web.read(legacy);
      assert.equal(line.file, ref.file);
      assert.equal(line.line, ref.line);
      assert.equal(line.raw, raw.raw);
    } else {
      assert.equal(state.capabilities.legacyRawLookup.status, 'unsupported');
      const response = await fetch(web.base + legacy);
      assert.equal(response.status, 404);
      await response.text();
    }
    const history = await createHistoryService({ source, repo: project.repo, [adapter.homeOption]: project.home });
    t.after(() => history.close());
    const { items } = await history.execute('search', { query: 'Text A', layer: 'main', presentation: 'full' });
    assert.equal(items.length, 1);
    const read = await history.execute('read', { refs: [items[0].ref], parts: ['message'], presentation: 'full', textFormat: 'text' });
    assert.equal(read.items[0].parts[0].text.split('\n').at(-1), 'Text A');
  });
}

test('all registered adapters satisfy one source-neutral detail and Raw readback suite', async (t) => {
  assert.deepEqual(supportedSourceKinds(), ['codex', 'claude-code', 'deepseek-harness', 'pi', 'opencode', 'workbuddy', 'qoder', 'antigravity']);
  const fixtures = [
    {
      kind: 'antigravity',
      index: await buildAntigravityFixtureIndex(t),
      expectedPurposes: ['content', 'request', 'result', 'context', 'fallback'],
      expectedArchetypes: {
        'readable-user-message': {
          matchOwner: ({ event }) => event.preview === 'ANTIGRAVITY_USER_PRIMARY_SENTINEL',
        },
        'readable-assistant-message': {
          matchOwner: ({ event }) => event.preview === 'ANTIGRAVITY_ASSISTANT_PRIMARY_SENTINEL',
        },
        'completed-command': {
          matchOwner: ({ event }) => event.kind === 'command' && event.preview === 'printf antigravity-conformance',
          fullRequestEvidence: (section) => section?.value?.WaitMsBeforeAsync === 5000,
        },
        'modeled-file-change': {
          matchOwner: ({ event }) => event.kind === 'patch' && event.toolName === 'edit_file',
        },
        'readable-plan-update': {
          matchOwner: ({ event }) => event.kind === 'plan_update' && event.preview === '2 steps · 1 completed · 1 pending',
        },
      },
    },
    {
      kind: 'qoder',
      index: await buildQoderFixtureIndex(t),
      expectedPurposes: ['content', 'context', 'fallback'],
      expectedArchetypes: {
        'readable-user-message': {
          matchOwner: ({ event }) => event.preview === 'QODER_USER_PRIMARY_SENTINEL',
        },
        'readable-assistant-message': {
          matchOwner: ({ event }) => event.preview === 'QODER_ASSISTANT_PRIMARY_SENTINEL',
        },
      },
    },
    {
      kind: 'workbuddy',
      index: await buildWorkbuddyFixtureIndex(t),
      expectedPurposes: ['content', 'request', 'result', 'context', 'fallback'],
      expectedArchetypes: {
        'readable-user-message': {
          matchOwner: ({ event }) => event.preview === 'WORKBUDDY_USER_PRIMARY_SENTINEL',
        },
        'readable-assistant-message': {
          matchOwner: ({ event }) => event.preview === 'WORKBUDDY_ASSISTANT_PRIMARY_SENTINEL',
        },
        'completed-command': {
          matchOwner: ({ event }) => event.kind === 'command' && event.preview === 'printf workbuddy-conformance',
          fullRequestEvidence: (section) => section?.value?.timeout === 15
            || (section?.type === 'code' && /"timeout"\s*:\s*15/.test(section.code || '')),
        },
      },
    },
    {
      kind: 'opencode',
      index: await buildOpenCodeFixtureIndex(t),
      expectedPurposes: ['content', 'request', 'result', 'context', 'fallback'],
      expectedArchetypes: {
        'readable-user-message': {
          matchOwner: ({ event }) => event.preview === 'OPENCODE_USER_PRIMARY_SENTINEL',
        },
        'readable-assistant-message': {
          matchOwner: ({ event }) => event.preview === 'OPENCODE_ASSISTANT_PRIMARY_SENTINEL',
        },
        'completed-command': {
          matchOwner: ({ event }) => event.kind === 'command' && event.preview === 'printf opencode-conformance',
          fullRequestEvidence: (section) => section?.value?.timeout === 15,
        },
      },
    },
    {
      kind: 'pi',
      index: await buildPiFixtureIndex(t),
      expectedPurposes: ['content', 'request', 'result', 'context'],
      expectedArchetypes: {
        'readable-user-message': {
          matchOwner: ({ event }) => event.preview === 'PI_USER_PRIMARY_SENTINEL',
        },
        'readable-assistant-message': {
          matchOwner: ({ event }) => event.preview === 'PI_ASSISTANT_PRIMARY_SENTINEL',
        },
        'completed-command': {
          matchOwner: ({ event }) => event.kind === 'command' && event.preview === 'printf pi-conformance',
          fullRequestEvidence: (section) => section?.value?.timeout === 15
            || (section?.type === 'code' && /"timeout"\s*:\s*15/.test(section.code || '')),
        },
      },
    },
    {
      kind: 'codex',
      index: await getSourceAdapter('codex').buildIndex({
        repoRoot: CODEX_FIXTURE_REPO,
        sourceHome: CODEX_FIXTURE_HOME,
      }),
      expectedArchetypes: {
        'readable-user-message': {
          eventId: '11111111-1111-1111-1111-111111111111:logical:user:7',
        },
        'readable-assistant-message': {
          eventId: '11111111-1111-1111-1111-111111111111:logical:assistant:12',
        },
        'completed-command': {
          eventId: '11111111-1111-1111-1111-111111111111:logical:call:call-shell-1',
          fullRequestEvidence: (section) => section?.value?.timeout_ms === 1000,
        },
        'modeled-file-change': {
          eventId: '11111111-1111-1111-1111-111111111111:logical:call:call-patch-new',
        },
        'mcp-operation': {
          eventId: '11111111-1111-1111-1111-111111111111:logical:call:call-mcp-begin-only',
          fullRequestEvidence: (section) => section?.value?.arguments?.query === 'fixture',
        },
        'completed-web-operation': {
          matchOwner: ({ event }) => event.id.includes(':logical:web_search:')
            && String(event.preview || '').includes('ws-fixture-1'),
        },
        'readable-plan-update': {
          matchOwner: ({ event }) => event.kind === 'plan_update'
            && event.subtype === 'plan_update'
            && event.preview === 'Protocol plan update fixture',
        },
      },
    },
    {
      kind: 'deepseek-harness',
      index: await getSourceAdapter('deepseek-harness').buildIndex({
        repoRoot: DEEPSEEK_FIXTURE_REPO,
        sourceHome: DEEPSEEK_FIXTURE_HOME,
      }),
      expectedArchetypes: {
        'readable-user-message': {
          eventId: 'deepseek-harness:session-695bc3a2-78cb-4585-8acc-e637c327efa1:logical:user_message:7',
        },
        'readable-assistant-message': {
          eventId: 'deepseek-harness:session-695bc3a2-78cb-4585-8acc-e637c327efa1:logical:assistant_message:117',
        },
        'completed-command': {
          eventId: 'deepseek-harness:session-695bc3a2-78cb-4585-8acc-e637c327efa1:logical:tool:call_00_UDYo7TZyac4i2atwrd6S1907',
          fullRequestEvidence: (section) => section?.type === 'code'
            && section.purpose === 'request'
            && /"description"/.test(section.code || ''),
        },
      },
    },
    {
      kind: 'claude-code',
      index: await buildClaudeFixtureIndex(t),
      expectedArchetypes: {
        'readable-user-message': {
          matchOwner: ({ event }) => event.preview === 'CONVERSATION_PRIMARY_SENTINEL',
        },
        'readable-assistant-message': {
          matchOwner: ({ event }) => event.preview === 'ASSISTANT_PRIMARY_SENTINEL',
        },
        'completed-command': {
          matchOwner: ({ event }) => event.kind === 'command'
            && event.subtype === 'Bash'
            && event.preview === 'npm test',
          fullRequestEvidence: (section) => section?.value?.description === 'Run tests',
        },
        'modeled-file-change': {
          matchOwner: ({ event }) => event.id.endsWith(':call-responsibility-patch'),
        },
        'mcp-operation': {
          matchOwner: ({ event }) => event.id.endsWith(':call-responsibility-mcp'),
          fullRequestEvidence: (section) => section?.value?.query === 'MCP_SUPPLEMENTAL_SENTINEL',
        },
        'completed-web-operation': {
          matchOwner: ({ event }) => event.id.endsWith(':call-responsibility-web'),
        },
        'readable-plan-update': {
          matchOwner: ({ event }) => event.kind === 'plan_update'
            && event.preview === '2 tasks · 1 completed · 1 pending',
        },
      },
    },
  ];

  for (const fixture of fixtures) {
    await t.test(fixture.kind, () => assertAdapterIndexConforms(
      fixture.index,
      fixture.expectedPurposes || (fixture.kind === 'codex'
        ? ['content', 'request', 'result', 'context', 'traceability', 'fallback']
        : (fixture.kind === 'deepseek-harness'
          ? ['content', 'request', 'result', 'context', 'traceability']
          : ['content', 'request', 'result', 'context'])),
    ));
    await t.test(`${fixture.kind} conditional responsibility scenarios`, () => (
      assertResponsibilityFixture(fixture)
    ));
  }
});

function syntheticResponsibilityFixture({ expectedArchetypes = {}, events = [], details = {} } = {}) {
  return {
    kind: 'synthetic-future-source',
    index: {
      sourceKind: 'synthetic-future-source',
      sessions: [{ id: 'synthetic-session', logicalEvents: events }],
    },
    expectedArchetypes,
    buildDetail: async ({ event }) => details[event.id],
  };
}

test('responsibility conformance separates conditional semantics from fixture coverage', async (t) => {
  const readableUserEvent = {
    id: 'synthetic-user',
    kind: 'user_message',
    layer: 'main',
    preview: 'Synthetic readable user message',
  };
  const readableUserDetail = {
    timelineSections: [{ purpose: 'content', type: 'markdown', text: 'Synthetic readable user message' }],
    inspectorSections: [],
  };
  const sparseFixture = syntheticResponsibilityFixture({
    events: [readableUserEvent],
    details: { [readableUserEvent.id]: readableUserDetail },
    expectedArchetypes: {
      'readable-user-message': { eventId: readableUserEvent.id },
    },
  });

  await t.test('a sparse future-source fixture need not expose MCP or plan updates', () => (
    assertResponsibilityFixture(sparseFixture)
  ));

  await t.test('declared fixture coverage fails when its MCP scenario is absent', async () => {
    const missingCoverage = {
      ...sparseFixture,
      expectedArchetypes: {
        ...sparseFixture.expectedArchetypes,
        'mcp-operation': { eventId: 'missing-mcp' },
      },
    };
    await assert.rejects(
      assertResponsibilityFixture(missingCoverage),
      /fixture coverage mcp-operation must resolve exactly one event/,
    );
  });

  await t.test('an undeclared but present MCP scenario still enforces shared responsibility', async () => {
    const mcpEvent = {
      id: 'synthetic-mcp',
      kind: 'mcp_call',
      layer: 'main',
      preview: 'Synthetic MCP request',
    };
    const invalidMcp = syntheticResponsibilityFixture({
      events: [readableUserEvent, mcpEvent],
      details: {
        [readableUserEvent.id]: readableUserDetail,
        [mcpEvent.id]: {
          timelineSections: [{ purpose: 'context', type: 'notice', message: 'Wrong responsibility' }],
          inspectorSections: [],
        },
      },
      expectedArchetypes: sparseFixture.expectedArchetypes,
    });
    await assert.rejects(
      assertResponsibilityFixture(invalidMcp),
      /must keep one readable purpose primary/,
    );
  });
});

test('Code Mode composites carry outer content and renderer-local request/result/traceability purposes', async (t) => {
  const index = await buildCodeModeFixtureIndex(t);
  const indexed = index.sessions[0];
  const session = await materializeCheckingReadOnlyCallbacks(index, indexed);
  const event = session.logicalEvents.find((candidate) => candidate.kind === 'code_mode_operation');
  assert.ok(event);
  const detail = await buildEventDetailForSession(index, session, event.id, event.layer);
  const purposes = new Set();
  const composites = [];
  visitSections([...detail.timelineSections, ...detail.inspectorSections], (section) => {
    purposes.add(section.purpose);
    if (section.type === 'code_mode_tool_projection') composites.push(section);
  });

  assert.ok(composites.length >= 2);
  assert.ok(composites.every((section) => section.purpose === 'content'));
  assert.ok(composites.every((section) => section.requestSections.every((child) => child.purpose === 'request')));
  assert.ok(composites.every((section) => section.resultSections.every((child) => child.purpose === 'result')));
  assert.equal(purposes.has('traceability'), true);
});

function eventFixture() {
  return {
    id: 'fixture-event',
    schemaVersion: CANONICAL_SCHEMA_VERSION,
    sourceKind: 'fixture-source',
    kind: 'other_tool_call',
    subtype: 'fixture',
    layer: 'main',
    sourceLocator: { storage: 'fixture', cursor: 'event' },
    rawRefs: [
      { rawId: 'raw-1', sourceKind: 'fixture-source' },
      { rawId: 'raw-2', sourceKind: 'fixture-source' },
    ],
  };
}

function detailFixture(event = eventFixture()) {
  return {
    id: event.id,
    schemaVersion: event.schemaVersion,
    sourceKind: event.sourceKind,
    kind: event.kind,
    subtype: event.subtype,
    layer: event.layer,
    title: 'Fixture',
    sourceLocator: event.sourceLocator,
    meta: {},
    rawRefs: event.rawRefs,
    timelineSections: [{ purpose: 'request', type: 'code', code: 'echo ok' }],
    inspectorSections: [{ purpose: 'result', type: 'terminal', text: 'ok' }],
  };
}

test('shared adapter boundary rejects envelope drift and malformed structured renderer payloads', () => {
  const event = eventFixture();
  const invalidDetails = [
    { mutate(detail) { detail.id = 'other'; }, path: 'detail.id' },
    { mutate(detail) { detail.sourceLocator = { storage: 'other' }; }, path: 'detail.sourceLocator' },
    { mutate(detail) { detail.rawRefs = [...detail.rawRefs].reverse(); }, path: 'detail.rawRefs' },
    { mutate(detail) { delete detail.timelineSections[0].purpose; }, path: 'purpose' },
    { mutate(detail) { detail.timelineSections[0].type = 'unknown_renderer'; }, path: 'type' },
    { mutate(detail) { detail.timelineSections[0].payload = {}; }, path: 'payload' },
  ];

  for (const invalid of invalidDetails) {
    const detail = detailFixture(event);
    invalid.mutate(detail);
    assert.throws(
      () => conformStructuredLogicalDetail(detail, event),
      (error) => error.code === 'LOGICAL_DETAIL_CONTRACT_VIOLATION'
        && error.message.includes(invalid.path),
    );
  }

  const accessor = detailFixture(event);
  Object.defineProperty(accessor.meta, 'unsafe', { enumerable: true, get() { return 'secret'; } });
  assert.throws(
    () => conformStructuredLogicalDetail(accessor, event),
    (error) => error.code === 'LOGICAL_DETAIL_CONTRACT_VIOLATION'
      && /must be a data property/.test(error.message),
  );
});

test('shared adapter checks the envelope before structure and rejects accessors without reading them', () => {
  const event = eventFixture();
  const detail = detailFixture(event);
  Object.defineProperty(detail.meta, 'unsafe', { enumerable: true, get() { assert.fail('read an accessor'); } });
  detail.rawRefs = [];
  assert.throws(() => conformStructuredLogicalDetail(detail, event), {
    code: 'LOGICAL_DETAIL_CONTRACT_VIOLATION',
    path: 'detail.rawRefs',
  });
  detail.rawRefs = event.rawRefs;
  assert.throws(() => conformStructuredLogicalDetail(detail, event), {
    code: 'LOGICAL_DETAIL_CONTRACT_VIOLATION',
    path: 'detail.meta',
    message: /must be a data property/,
  });
});
