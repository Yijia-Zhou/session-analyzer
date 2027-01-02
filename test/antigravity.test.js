'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const {
  ANTIGRAVITY_SOURCE_KIND,
  antigravityAdapter,
  antigravityQuery,
  buildAntigravityIndex,
  defaultAntigravityHome,
  discoverAntigravityProjects,
  materializeAntigravitySession,
  readAntigravityRawRecord,
  validateAntigravityMaterializationDescriptor,
} = require('../src/antigravity');
const { buildAntigravityEventDetail } = require('../src/antigravity-detail');
const { buildEventDetailForSession } = require('../src/source-adapters');
const { historyMessageSource } = require('../src/history-presentation');
const { defineSourceAdapter } = require('../src/source-adapter-contract');
const {
  validateCanonicalDependencySet,
  validateCanonicalIndexFields,
  validateCanonicalIndexedSessionShape,
  validateCanonicalLegacyRawOwnerIndex,
  validateCanonicalLegacyRawOwnerIndexForCommit,
  validateCanonicalMaterializedSessionShape,
} = require('../src/canonical-contract');
const {
  validateLogicalDetailEnvelope,
  validateStructuredLogicalDetailDto,
} = require('../src/shared/logical-detail-contract');
const { validateProjectQueryStore } = require('../src/project-query-store');
const { checkUnchanged } = require('./helpers/materialization-read-only');
const { createServer } = require('../server');

function fileUri(fsPath) {
  return pathToFileURL(fsPath).href;
}

function createSummaryDb(dbPath, summaries = [], parents = []) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        workspace_uris TEXT,
        status TEXT,
        source TEXT,
        project_id TEXT,
        agent_name TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        group_id TEXT,
        last_modified_time TEXT
      );
      CREATE TABLE conversation_parents (
        conversation_id TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL
      ) WITHOUT ROWID;
    `);
    const insertSummary = db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, workspace_uris, status, source, project_id,
        agent_name, parent_conversation_id, nesting_depth, group_id, last_modified_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const row of summaries) {
      insertSummary.run(
        row.conversation_id,
        row.title ?? '',
        row.workspace_uris ?? '',
        row.status ?? 'IDLE',
        row.source ?? 'cli',
        row.project_id ?? '',
        row.agent_name ?? '',
        row.parent_conversation_id ?? '',
        row.nesting_depth ?? 0,
        row.group_id ?? '',
        row.last_modified_time ?? '2026-12-27T10:00:00Z',
      );
    }
    const insertParent = db.prepare('INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)');
    for (const row of parents) insertParent.run(row.conversation_id, row.parent_id);
  } finally {
    db.close();
  }
}

async function writeTranscript(home, conversationId, rows, filename = 'transcript_full.jsonl') {
  const dir = path.join(home, 'brain', conversationId, '.system_generated', 'logs');
  await fsp.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, filename);
  await fsp.writeFile(filePath, rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).join('\n') + '\n', 'utf8');
  return filePath;
}

test('antigravityAdapter satisfies source-adapter contract without legacyRawLookup hooks', () => {
  const defined = defineSourceAdapter(antigravityAdapter);
  assert.equal(defined.kind, 'antigravity');
  assert.equal(defined.legacyRawLookup, 'unsupported');
  assert.equal(defined.validateLegacyRawOwnerIndex, undefined);
  assert.equal(defined.validateLegacyRawOwnerIndexForCommit, undefined);
  assert.equal(defined.legacyRawSessionFacts, undefined);
  assert.deepEqual(defined.materializationContextFields, ['sessionsRoot']);
  assert.deepEqual(defined.materializedPrivateFields, []);
  assert.ok(defaultAntigravityHome().endsWith(path.join('.gemini', 'antigravity-cli')));
});

test('end-to-end discover, index, validate, materialize, detail, raw, query store, tamper rejection, and live DB isolation', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-antigravity-int-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'antigravity-home');
  const repoA = path.join(root, 'repo-a');
  const repoB = path.join(root, 'repo-b');
  await fsp.mkdir(home, { recursive: true });
  await fsp.mkdir(repoA, { recursive: true });
  await fsp.mkdir(repoB, { recursive: true });

  const parentId = 'parent-conv';
  const childId = 'child-conv';
  const siblingId = 'unrelated-conv';
  const dupId = 'dup-conv';
  const unknownId = 'unknown-ws-conv';
  const compactId = 'compact-conv';

  createSummaryDb(
    path.join(home, 'conversation_summaries.db'),
    [
      { conversation_id: parentId, title: 'Parent DB Title', workspace_uris: JSON.stringify([fileUri(repoA), fileUri(repoB)]) },
      { conversation_id: childId, title: 'Child DB Title', workspace_uris: '', parent_conversation_id: parentId, agent_name: 'worker', nesting_depth: 1 },
      { conversation_id: siblingId, title: 'Unrelated Conv', workspace_uris: JSON.stringify([fileUri(repoA)]) },
      { conversation_id: dupId, title: 'Dup Conv', workspace_uris: JSON.stringify([fileUri(repoA)]) },
      { conversation_id: unknownId, title: 'Unknown WS', workspace_uris: '' },
      { conversation_id: compactId, title: 'Compact Conv', workspace_uris: JSON.stringify([fileUri(repoA)]) },
    ],
    [{ conversation_id: childId, parent_id: parentId }],
  );

  await writeTranscript(home, parentId, [
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-27T10:00:00Z', content: 'Build feature' },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-27T10:00:01Z',
      input_tokens: 120,
      cache_read_tokens: 30,
      output_tokens: 45,
      thinking: '',
      signature: 'PARENT_SIG',
      content: 'Starting work',
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-27T10:00:02Z',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test', WaitMsBeforeAsync: 5000 } }],
    },
    { step_index: 4, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', created_at: '2026-12-27T10:00:03Z', exit_code: 0, content: 'pass 1' },
    {
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-27T10:00:04Z',
      tool_calls: [{ name: 'invoke_subagent', args: { Role: 'worker', Prompt: 'Check tests' } }],
    },
    { step_index: 6, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', created_at: '2026-12-27T10:00:05Z', content: JSON.stringify({ conversationId: childId }) },
    {
      step_index: 7,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-27T10:00:06Z',
      tool_calls: [{
        name: 'manage_subagents',
        args: { Action: 'list', ConversationIds: [childId, 'nonexistent-id', siblingId, dupId] },
      }],
    },
    { step_index: 8, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', created_at: '2026-12-27T10:00:07Z', content: 'listed' },
    {
      step_index: 9,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-27T10:00:08Z',
      tool_calls: [{ name: 'ask_question', args: { questions: [{ id: 'q1', title: 'Choice', question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }] } }],
    },
    { step_index: 10, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', created_at: '2026-12-27T10:00:09Z', content: JSON.stringify({ q1: 'Yes' }) },
    {
      step_index: 11,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-27T10:00:10Z',
      tool_calls: [{ name: 'update_steps', args: { steps: [{ title: 'Implement', status: 'completed' }] } }],
    },
    { step_index: 12, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', created_at: '2026-12-27T10:00:11Z', content: 'ok' },
    {
      step_index: 13,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-27T10:00:12Z',
      tool_calls: [{ name: 'read_file', args: { Path: path.join(repoA, 'index.js'), StartLine: 1, EndLine: 10 } }],
    },
    { step_index: 14, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', created_at: '2026-12-27T10:00:13Z', content: 'module.exports = {};' },
  ]);

  await writeTranscript(home, childId, [
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-27T10:00:05Z', content: 'Check tests' },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-27T10:00:06Z',
      tool_calls: [{ name: 'send_message', args: { Recipient: parentId, Message: 'All green' } }],
    },
  ]);

  await writeTranscript(home, siblingId, [
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-27T09:00:00Z', content: 'Other work' },
  ]);
  await writeTranscript(home, dupId, [
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-27T09:01:00Z', content: 'Dup work' },
  ]);
  await writeTranscript(home, unknownId, [
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-27T09:02:00Z', content: 'No workspace' },
  ]);
  await writeTranscript(home, compactId, [
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-27T09:03:00Z', content: 'Compact line', truncated_fields: ['content'] },
  ], 'transcript.jsonl');

  const projects = await discoverAntigravityProjects({ sourceHome: home });
  assert.equal(projects.length, 2);
  const projectA = projects.find((p) => path.resolve(p.repoRoot).toLowerCase() === path.resolve(repoA).toLowerCase());
  const projectB = projects.find((p) => path.resolve(p.repoRoot).toLowerCase() === path.resolve(repoB).toLowerCase());
  assert.ok(projectA && projectB);
  assert.equal(projectA.sessionCount, 5); // parent + inherited child + sibling + dup + compact
  assert.equal(projectB.sessionCount, 2); // parent + inherited child

  const diagnosticsSeen = [];
  const index = await buildAntigravityIndex({
    repoRoot: repoA,
    sourceHome: home,
    onDiagnostic: (diag) => diagnosticsSeen.push(diag),
  });
  assert.equal(validateCanonicalIndexFields(index), ANTIGRAVITY_SOURCE_KIND);
  assert.equal(index.totals.unknownFileCount, 1);
  assert.equal(index.sessions.length, 5);
  assert.equal(index.sourceDiagnostics.totalCount, diagnosticsSeen.length);
  validateCanonicalLegacyRawOwnerIndex(index.legacyRawOwners, ANTIGRAVITY_SOURCE_KIND, { requireEmpty: true });
  await validateCanonicalLegacyRawOwnerIndexForCommit(index.legacyRawOwners, ANTIGRAVITY_SOURCE_KIND, { requireEmpty: true });
  validateProjectQueryStore(index.projectQueryStore, index.sessions.map((s) => s.id));

  const indexedParent = index.sessionsById.get(`antigravity:${parentId}`);
  const indexedChild = index.sessionsById.get(`antigravity:${childId}`);
  assert.ok(indexedParent && indexedChild);
  assert.equal(indexedParent.cwdSet.length, 2);
  assert.equal(indexedChild.parentSessionId, indexedParent.id);
  assert.equal(indexedChild.parentSessionInferred, false);
  assert.equal(indexedChild.primarySessionMetaKind, 'subagent');

  // Verify descriptors & dependencies are strictly read-only.
  const materializationContext = {
    sourceKind: ANTIGRAVITY_SOURCE_KIND,
    repoRoot: index.repoRoot,
    sessionsRoot: index.sessionsRoot,
  };
  for (const indexedSession of index.sessions) {
    validateCanonicalIndexedSessionShape(indexedSession, ANTIGRAVITY_SOURCE_KIND);
    const depSet = index.materializationDependencies.get(indexedSession.materializationDescriptor.dependencySetId);
    assert.equal(depSet.entries.length, 2);
    validateCanonicalDependencySet(depSet, ANTIGRAVITY_SOURCE_KIND, depSet.id);
    const args = { materializationContext, indexedSession, descriptor: indexedSession.materializationDescriptor, dependencySet: depSet };
    const unchanged = checkUnchanged(args, 'validateAntigravityMaterializationDescriptor');
    try {
      assert.equal(validateAntigravityMaterializationDescriptor(args), undefined);
    } finally {
      unchanged();
    }
  }

  // Tamper rejection on descriptor payload.
  const parentDep = index.materializationDependencies.get(indexedParent.materializationDescriptor.dependencySetId);
  assert.throws(() => validateAntigravityMaterializationDescriptor({
    materializationContext,
    indexedSession: indexedParent,
    descriptor: {
      ...indexedParent.materializationDescriptor,
      payload: { ...indexedParent.materializationDescriptor.payload, parentConversationId: 'tampered' },
    },
    dependencySet: parentDep,
  }));

  // Mutate the live SQLite DB after indexing: materialized accepted revision MUST keep old title.
  const liveDb = new DatabaseSync(path.join(home, 'conversation_summaries.db'));
  try {
    liveDb.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?').run('MUTATED LIVE TITLE', parentId);
  } finally {
    liveDb.close();
  }

  const parentSession = await materializeAntigravitySession({
    materializationContext,
    indexedSession: indexedParent,
    dependencySet: parentDep,
  });
  validateCanonicalMaterializedSessionShape(indexedParent, parentSession, ANTIGRAVITY_SOURCE_KIND);
  assert.equal(parentSession.title, 'Parent DB Title');

  // Verify ProjectQueryStore search consistency on materialized parent.
  const qResult = await antigravityQuery.getTimelineAsync(index, parentSession, { layer: 'main', q: 'Starting', offset: 0, limit: 10 });
  assert.ok(qResult.searchEventCount >= 1);

  // Validate detail DTOs across all parent events + empty reasoning isolation.
  for (const event of parentSession.logicalEvents) {
    const detail = await buildAntigravityEventDetail(index, parentSession, event.id, event.layer, { indexRevision: 3 });
    assert.ok(detail);
    validateStructuredLogicalDetailDto(detail);
    validateLogicalDetailEnvelope(detail, event);
    if (event.kind === 'reasoning' && !event.hasReadableReasoning) {
      assert.doesNotMatch(JSON.stringify(detail.inspectorSections), /Starting work|PARENT_SIG/);
    }
  }

  // Verify token_usage section on antigravity_usage.
  const usageEvent = parentSession.logicalEvents.find((e) => e.subtype === 'antigravity_usage');
  const usageDetail = await buildAntigravityEventDetail(index, parentSession, usageEvent.id, 'protocol');
  assert.equal(usageDetail.timelineSections[0].type, 'token_usage');
  assert.equal(usageDetail.timelineSections[0].items.length, 3);

  // Verify collaboration targetLinks all 4 states: resolved / missing / ambiguous / unconfirmed.
  const dupSessionA = { ...index.sessionsById.get(`antigravity:${dupId}`), id: `antigravity:${dupId}-copy`, sourceSessionId: dupId };
  const indexWithDup = { ...index, sessions: [...index.sessions, dupSessionA] };
  const manageEvent = parentSession.logicalEvents.find((e) => e.toolName === 'manage_subagents');
  const manageDetail = await buildAntigravityEventDetail(indexWithDup, parentSession, manageEvent.id, 'main', { indexRevision: 7 });
  const collab = manageDetail.timelineSections.find((s) => s.type === 'collaboration');
  assert.ok(collab);
  assert.deepEqual(collab.targetLinks.map((l) => [l.label, l.status]), [
    [childId, 'resolved'],
    ['nonexistent-id', 'missing'],
    [siblingId, 'unconfirmed'],
    [dupId, 'ambiguous'],
  ]);
  assert.deepEqual(collab.targetLinks[0].target, {
    sourceKind: 'antigravity',
    repoRoot: index.repoRoot,
    indexRevision: 7,
    sessionId: indexedChild.id,
    layer: 'main',
  });
  assert.ok(manageDetail.inspectorSections.some((s) => s.type === 'collaboration' && s.purpose === 'traceability'));

  // Verify invoke_subagent resolves child via JSON result.content.
  const invokeEvent = parentSession.logicalEvents.find((e) => e.toolName === 'invoke_subagent');
  const invokeDetail = await buildAntigravityEventDetail(index, parentSession, invokeEvent.id, 'main', { indexRevision: 2 });
  assert.equal(invokeDetail.timelineSections[0].targetLinks[0].status, 'resolved');

  // Verify child send_message resolves parent bidirectionally.
  const childDep = index.materializationDependencies.get(indexedChild.materializationDescriptor.dependencySetId);
  const childSession = await materializeAntigravitySession({
    materializationContext,
    indexedSession: indexedChild,
    dependencySet: childDep,
  });
  const sendEvent = childSession.logicalEvents.find((e) => e.toolName === 'send_message');
  const sendDetail = await buildAntigravityEventDetail(index, childSession, sendEvent.id, 'main', { indexRevision: 2 });
  assert.equal(sendDetail.timelineSections[0].targetLinks[0].status, 'resolved');
  assert.equal(sendDetail.timelineSections[0].targetLinks[0].target.sessionId, indexedParent.id);

  // Verify compact transcript truncation notice.
  const indexedCompact = index.sessionsById.get(`antigravity:${compactId}`);
  const compactDep = index.materializationDependencies.get(indexedCompact.materializationDescriptor.dependencySetId);
  const compactSession = await materializeAntigravitySession({
    materializationContext,
    indexedSession: indexedCompact,
    dependencySet: compactDep,
  });
  const compactUser = compactSession.logicalEvents.find((e) => e.kind === 'user_message');
  const compactDetail = await buildAntigravityEventDetail(index, compactSession, compactUser.id, 'main');
  assert.ok(compactDetail.inspectorSections.some((s) => s.type === 'notice' && /truncated fields: content/i.test(s.text)));
  const compactZh = await buildEventDetailForSession(index, compactSession, compactUser.id, 'main', { locale: 'zh-CN' });
  assert.ok(compactZh.inspectorSections.some((s) => s.text === '紧凑版转录截断了以下字段：content。'));
  const childInput = childSession.logicalEvents.find((event) => event.kind === 'user_message');
  const childZh = await buildEventDetailForSession(index, childSession, childInput.id, 'main', { locale: 'zh-CN' });
  assert.equal(childZh.title, '子代理输入');
  assert.match(childZh.inspectorSections[0].text, /子代理收到的输入/);

  // Verify exact physical Raw record readback & Raw layer detail.
  const firstRaw = parentSession.rawEvents[0];
  const rawRecord = await readAntigravityRawRecord(index, parentSession, firstRaw);
  assert.equal(rawRecord.sourceKind, ANTIGRAVITY_SOURCE_KIND);
  assert.equal(JSON.parse(rawRecord.raw).content, 'Build feature');
  assert.equal(rawRecord.parsed.content, 'Build feature');
  const rawDetail = await buildAntigravityEventDetail(index, parentSession, firstRaw.rawId, 'raw');
  assert.equal(rawDetail.layer, 'raw');
  assert.equal(rawDetail.timelineSections[0].type, 'raw_json');
  assert.equal(rawDetail.timelineSections[0].expanded, true);

  // Verify ask_question renders native user_input.
  const askEvent = parentSession.logicalEvents.find((e) => e.toolName === 'ask_question');
  const askDetail = await buildAntigravityEventDetail(index, parentSession, askEvent.id, 'main');
  assert.equal(askDetail.timelineSections[0].type, 'user_input');
  assert.deepEqual(askDetail.timelineSections[0].questions[0].answers, ['Yes']);
});

test('Antigravity localizes Detail and Raw labels while preserving recorded names, paths, text and Unicode boundaries', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-antigravity-locale-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  createSummaryDb(path.join(root, 'conversation_summaries.db'), [{ conversation_id: 'c1', workspace_uris: JSON.stringify([fileUri(repo)]) }]);
  // Both display limits land in the middle of a pair. The indexed and physical evidence stays complete.
  const content = 'a'.repeat(239) + '😀' + 'b'.repeat(31999 - 241) + '😀end';
  await writeTranscript(root, 'c1', [
    { type: 'USER_INPUT', source: 'USER_EXPLICIT', content },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: 'Command' } }] },
    { type: 'GENERIC', status: 'DONE', content: 'Recorded context' },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'Command', args: {} }, { name: 'run_command', args: {} }] },
    { type: 'GENERIC', status: 'ERROR', error: 'Command' },
    { type: 'SYSTEM_MESSAGE', content: 'No text result was recorded.' },
  ]);
  const index = await buildAntigravityIndex({ repoRoot: repo, sourceHome: root });
  const [indexedSession] = index.sessions;
  const session = await materializeAntigravitySession({
    materializationContext: { sourceKind: ANTIGRAVITY_SOURCE_KIND, repoRoot: index.repoRoot, sessionsRoot: index.sessionsRoot },
    indexedSession,
    dependencySet: index.materializationDependencies.get(indexedSession.materializationDescriptor.dependencySetId),
  });
  const [input, read, tool, , result, system] = session.logicalEvents;
  const detail = (event, locale = 'zh-CN') => buildEventDetailForSession(index, session, event.id, event.layer, { locale });
  assert.equal(input.preview, 'a'.repeat(239));
  assert.equal(historyMessageSource(input, await detail(input)), content.slice(0, 31999));
  assert.equal(input.searchText, content);
  assert.equal((await readAntigravityRawRecord(index, session, session.rawEvents[0])).parsed.content, content);
  const file = await detail(read);
  assert.equal(file.timelineSections[0].title, '请求的文件操作');
  assert.equal(file.timelineSections[1].code, 'Recorded context');
  assert.equal(file.inspectorSections.find((s) => s.title === '已记录路径').entries[0].key, 'Command');
  const call = await detail(tool);
  assert.equal(call.title, 'Command');
  assert.equal(call.inspectorSections.find((s) => s.type === 'event_refs').items[0].label, '批量工具结果（第 5 行）');
  const receipt = await detail(result);
  assert.equal(receipt.timelineSections[0].text, '记录的错误：Command');
  assert.equal(receipt.inspectorSections.find((s) => s.type === 'event_refs').items[0].label, 'Command');
  assert.match((await detail(system)).timelineSections[0].html, /No text result was recorded\./);

  for (const [locale, label, heading] of [['en', 'PLANNER_RESPONSE', 'Physical Antigravity JSONL record'], ['zh-CN', '规划器响应', '原始 JSONL 记录']]) {
    const raw = await antigravityQuery.getTimelineAsync(index, session, { layer: 'raw', locale });
    const event = raw.events[1];
    assert.equal(event.payloadType, 'PLANNER_RESPONSE');
    assert.equal(event.label, label);
    assert.equal(raw.eventKinds.raw.find((option) => option.value === event.payloadType).label, label);
    const physical = await detail(event, locale);
    assert.equal(physical.title, label);
    assert.equal(physical.timelineSections[0].title, heading);
    assert.equal(physical.timelineSections[0].value.type, event.payloadType);
    assert.equal(physical.timelineSections[0].value.tool_calls[0].args.Path, 'Command');
  }
});

test('Detail shows the recorded reason for failed responses, collaboration tools, and plan updates', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-antigravity-err-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  await fsp.mkdir(repo);
  createSummaryDb(path.join(root, 'conversation_summaries.db'), [{ conversation_id: 'c1', workspace_uris: JSON.stringify([fileUri(repo)]) }]);
  const calls = [
    ['invoke_subagent', { Role: 'worker', Prompt: 'p' }],
    ['define_subagent', { name: 'x' }],
    ['send_message', { Recipient: 'other', Message: 'm' }],
    ['manage_subagents', { Action: 'list' }],
    ['update_steps', { steps: [{ title: 'Step', status: 'pending' }] }],
    ['update_steps', { steps: 'unstructured' }],
  ];
  const rows = [
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Go' },
    { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'ERROR', error: 'RESPONSE_REASON' },
    { step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'ERROR', error: 'SYSTEM_REASON', content: 'System text' },
  ];
  for (const [name, args] of calls) {
    rows.push({ step_index: rows.length + 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name, args }] });
    rows.push({ step_index: rows.length + 1, source: 'SYSTEM', type: 'GENERIC', status: 'ERROR', error: 'TOOL_REASON', content: 'TOOL_OUTPUT' });
  }
  await writeTranscript(root, 'c1', rows);
  const index = await buildAntigravityIndex({ repoRoot: repo, sourceHome: root });
  const [indexedSession] = index.sessions;
  const session = await materializeAntigravitySession({
    materializationContext: { sourceKind: ANTIGRAVITY_SOURCE_KIND, repoRoot: index.repoRoot, sessionsRoot: index.sessionsRoot },
    indexedSession,
    dependencySet: index.materializationDependencies.get(indexedSession.materializationDescriptor.dependencySetId),
  });
  const timeline = async (event) => {
    const detail = await buildAntigravityEventDetail(index, session, event.id, event.layer, { indexRevision: 1 });
    validateStructuredLogicalDetailDto(detail);
    validateLogicalDetailEnvelope(detail, event);
    return JSON.stringify(detail.timelineSections);
  };
  const tools = session.logicalEvents.filter((event) => event.toolName);
  assert.equal(tools.length, calls.length);
  for (const event of tools) {
    const shown = await timeline(event);
    assert.equal(event.status, 'failed', event.toolName);
    assert.match(shown, /TOOL_OUTPUT/, event.toolName);
    assert.equal(shown.split('Recorded error: TOOL_REASON').length, 2, event.toolName);
  }
  assert.match(await timeline(session.logicalEvents.find((event) => event.kind === 'error')), /RESPONSE_REASON/);
  const system = await timeline(session.logicalEvents.find((event) => event.subtype === 'antigravity_system_message'));
  assert.match(system, /System text/);
  assert.match(system, /Recorded error: SYSTEM_REASON/);
});

test('a refresh that cannot capture conversation metadata fails and keeps the previous revision', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-antigravity-busy-'));
  const server = createServer(null, 0, { source: 'antigravity', antigravityHome: root });
  t.after(async () => {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    await fsp.rm(root, { recursive: true, force: true });
  });
  const repo = path.join(root, 'repo');
  const dbPath = path.join(root, 'conversation_summaries.db');
  await fsp.mkdir(repo);
  createSummaryDb(dbPath, [{ conversation_id: 'c1', title: 'Kept', workspace_uris: JSON.stringify([fileUri(repo)]) }]);
  await writeTranscript(root, 'c1', [{ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Go' }]);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const refresh = async () => {
    const started = await (await fetch(`${base}/api/project`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repoRoot: repo }),
    })).json();
    for (;;) {
      const { job } = await (await fetch(`${base}/api/project/status?jobId=${started.job.id}`)).json();
      if (['succeeded', 'failed', 'cancelled'].includes(job.status)) return job;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const titles = async () => (await (await fetch(`${base}/api/sessions`)).json()).sessions.map((session) => session.title);

  assert.equal((await refresh()).status, 'succeeded');
  assert.deepEqual(await titles(), ['Kept']);

  await fsp.writeFile(`${dbPath}-journal`, 'active rollback journal');
  const busy = await refresh();
  assert.deepEqual([busy.status, busy.errorCode, busy.retainedIndexRevision, busy.dataMayBeStale], ['failed', 'ANTIGRAVITY_METADATA_BUSY', 1, true]);
  assert.deepEqual(await titles(), ['Kept']);
  const discovery = await fetch(`${base}/api/projects`);
  assert.equal(discovery.status, 503);
  assert.equal((await discovery.json()).code, 'ANTIGRAVITY_METADATA_BUSY');
  await fsp.rm(`${dbPath}-journal`);

  await fsp.rename(dbPath, `${dbPath}.moved`);
  const missing = await refresh();
  assert.deepEqual([missing.status, missing.errorCode, missing.retainedIndexRevision], ['failed', 'ANTIGRAVITY_METADATA_UNAVAILABLE', 1]);
  assert.deepEqual(await titles(), ['Kept']);
  const unsupported = new DatabaseSync(dbPath);
  try {
    unsupported.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT)");
    unsupported.exec("INSERT INTO conversation_summaries VALUES ('c1', 'Kept')");
  } finally {
    unsupported.close();
  }
  const withoutWorkspaces = await refresh();
  assert.deepEqual([withoutWorkspaces.status, withoutWorkspaces.errorCode, withoutWorkspaces.retainedIndexRevision],
    ['failed', 'ANTIGRAVITY_METADATA_UNAVAILABLE', 1]);
  assert.deepEqual(await titles(), ['Kept']);
  const unavailable = await fetch(`${base}/api/projects`);
  assert.equal(unavailable.status, 422);
  assert.equal((await unavailable.json()).code, 'ANTIGRAVITY_METADATA_UNAVAILABLE');
  await fsp.rm(dbPath);
  await fsp.rename(`${dbPath}.moved`, dbPath);

  assert.equal((await refresh()).status, 'succeeded');
  assert.deepEqual(await titles(), ['Kept']);
});

test('Detail stays contract-valid with large HTML-expanded collaboration payloads, >128 target IDs, and large extra fields', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-antigravity-detail-bounds-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  await fsp.mkdir(repo);
  const uri = JSON.stringify([fileUri(repo)]);
  createSummaryDb(path.join(root, 'conversation_summaries.db'), [
    { conversation_id: 'parent-conv', title: 'Parent', workspace_uris: uri },
    { conversation_id: 'child-conv', title: 'Child', workspace_uris: uri, parent_conversation_id: 'parent-conv', nesting_depth: 1 },
  ]);
  const mathPayload = Array.from({ length: 300 }, (_, i) => `$x_{${i}} + y_{${i}}$`).join(' ');
  const manyIds = ['child-conv', ...Array.from({ length: 140 }, (_, i) => `target-${i}`)];
  await writeTranscript(root, 'child-conv', [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Child prompt' },
  ]);
  await writeTranscript(root, 'parent-conv', [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      content: 'Start',
      future_blob: 'Z'.repeat(180_000),
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Math Worker', Prompt: mathPayload } }],
    },
    {
      step_index: 2,
      source: 'SYSTEM',
      type: 'GENERIC',
      status: 'DONE',
      conversation_id: 'child-conv',
      content: mathPayload,
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'manage_subagents', args: { Action: 'kill', ConversationIds: manyIds } }],
    },
    {
      step_index: 4,
      source: 'SYSTEM',
      type: 'GENERIC',
      status: 'DONE',
      content: 'Done',
    },
  ]);

  const index = await buildAntigravityIndex({ repoRoot: repo, sourceHome: root });
  const parentIndexed = index.sessions.find((s) => s.sourceSessionId === 'parent-conv');
  const session = await materializeAntigravitySession({
    materializationContext: { sourceKind: ANTIGRAVITY_SOURCE_KIND, repoRoot: index.repoRoot, sessionsRoot: index.sessionsRoot },
    indexedSession: parentIndexed,
    dependencySet: index.materializationDependencies.get(parentIndexed.materializationDescriptor.dependencySetId),
  });

  const userEvent = session.logicalEvents.find((e) => e.kind === 'user_message');
  const userDetail = await buildEventDetailForSession(index, session, userEvent.id, 'main', { indexRevision: 1 });
  const extraSection = userDetail.inspectorSections.find((s) => s.type === 'raw_json' && s.title === 'Additional recorded fields');
  assert.ok(extraSection);
  assert.equal(extraSection.expanded, false);

  const invokeEvent = session.logicalEvents.find((e) => e.toolName === 'invoke_subagent');
  const invokeDetail = await buildEventDetailForSession(index, session, invokeEvent.id, 'main', { indexRevision: 1 });
  const invokeCollab = invokeDetail.timelineSections.find((s) => s.type === 'collaboration');
  assert.ok(invokeCollab);
  assert.equal(invokeCollab.targetLinks.length, 1);
  assert.equal(invokeCollab.targetLinks[0].status, 'resolved');
  assert.equal(invokeCollab.targetLinks[0].target.layer, 'main');
  assert.equal(invokeCollab.targetLinks[0].target.sessionId, 'antigravity:child-conv');

  const manageEvent = session.logicalEvents.find((e) => e.toolName === 'manage_subagents');
  const manageDetail = await buildEventDetailForSession(index, session, manageEvent.id, 'main', { indexRevision: 1 });
  const manageCollab = manageDetail.timelineSections.find((s) => s.type === 'collaboration');
  assert.ok(manageCollab);
  assert.equal(manageCollab.targets.length, 64);
  assert.equal(manageCollab.targetLinks.length, 64);
  assert.equal(manageCollab.targets.some((id) => /see raw refs/i.test(id)), false);
  assert.equal(manageCollab.targetLinks[0].status, 'resolved');
  assert.ok(manageDetail.inspectorSections.some((s) => s.type === 'notice' && /first 64 collaboration targets/i.test(s.text)));
});
