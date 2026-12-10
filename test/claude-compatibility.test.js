'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  analyzerSessionId,
  buildClaudeIndex,
  buildClaudeSourceBackedIndex,
} = require('../src/claude');
const { buildClaudeEventDetail } = require('../src/claude-detail');
const { buildEventDetailForSession, materializeSessionForIndex } = require('../src/source-adapters');

async function makeClaudeFixture(t, name) {
  const claudeHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-analyzer-claude-compat-'));
  t.after(() => fsp.rm(claudeHome, { recursive: true, force: true }));
  const repoRoot = path.join(claudeHome, 'repo');
  const container = path.join(claudeHome, 'projects', '-compatibility-hardening');
  await fsp.mkdir(repoRoot, { recursive: true });
  const source = await fsp.readFile(path.join(__dirname, 'fixtures', 'claude', name), 'utf8');
  const records = source.trim().split(/\r?\n/u).map((line) => {
    const record = JSON.parse(line);
    if (record.cwd === '__REPO_ROOT__') record.cwd = repoRoot;
    return record;
  });
  const sessionId = records[0].sessionId;
  await fsp.mkdir(container, { recursive: true });
  const file = path.join(container, `${sessionId}.jsonl`);
  await fsp.writeFile(
    file,
    `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8',
  );
  return {
    claudeHome,
    repoRoot,
    sessionId,
    recordCount: records.length,
    file,
    records,
  };
}

async function rewriteClaudeFixture(fixture) {
  await fsp.writeFile(
    fixture.file,
    `${fixture.records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8',
  );
}

const call = (id, name, input) => ({
  type: 'assistant', uuid: id,
  message: { content: [{ type: 'tool_use', id, name, input }] },
});
const result = (id, content, toolUseResult, fields = {}) => ({
  type: 'user', sourceToolAssistantUUID: id,
  message: { content: [{ type: 'tool_result', tool_use_id: id, content, ...fields }] },
  toolUseResult,
});

async function projectRows(t, rows) {
  const fixture = await makeClaudeFixture(t, 'compatibility-hardening-m1.jsonl');
  fixture.records = rows.map((row, i) => ({
    sessionId: fixture.sessionId, cwd: fixture.repoRoot, version: '2.1.330', uuid: `row-${i}`,
    timestamp: new Date(Date.UTC(2026, 10, 2, 0, 0, i)).toISOString(), ...row,
  }));
  await rewriteClaudeFixture(fixture);
  const index = await buildClaudeSourceBackedIndex(fixture);
  const session = await materializeSessionForIndex(index, index.sessionsById.get(analyzerSessionId(fixture.sessionId)));
  const event = (id) => session.logicalEvents.find((item) => item.callId === id);
  const detail = (item, locale = 'en') => buildEventDetailForSession(index, session, item.id, item.layer, { locale });
  return { session, event, detail };
}

test('Claude foreground PowerShell shows the command, error stream and a corroborated exit code', async (t) => {
  const request = { command: 'synthetic-command' };
  const failed = 'Exit code 17\nSynthetic error';
  const { event, detail, session } = await projectRows(t, [
    call('success', 'PowerShell', request),
    result('success', 'Synthetic positive output', { stdout: 'Synthetic positive output', stderr: '' }),
    call('failed', 'PowerShell', request),
    result('failed', failed, 'Error: ' + failed, { is_error: true }),
    call('wrong-echo', 'Bash', request),
    result('wrong-echo', failed, 'Error: a different message', { is_error: true }),
  ]);
  const cmd = event('failed');
  assert.equal(cmd.kind, 'command');
  assert.equal(cmd.label, 'Failed command');
  assert.equal(cmd.status, 'failed');
  assert.equal(cmd.outputStats.exitCode, 17);
  assert.equal(event('success').outputStats.exitCode, null);
  assert.equal(event('wrong-echo').outputStats.exitCode, null);
  assert.equal(session.rawEvents.find((row) => row.uuid === 'failed').commandText, request.command);
  const sections = (await detail(cmd)).timelineSections;
  assert.deepEqual(sections.map(({ type, language, stream, text }) => [type, language, stream, text]), [
    ['code', 'powershell', undefined, undefined],
    ['terminal', 'text', 'stderr', failed],
  ]);
});

test('Claude request mirrors keep Protocol evidence and preserve the conversation tool result', async (t) => {
  const questions = [{ question: 'Which one?', options: [{ label: 'Alpha' }, { label: 'Beta' }] }];
  const answered = result('question', 'Recorded answer', { questions, answers: { 'Which one?': 'Beta' } });
  const asked = call('question', 'AskUserQuestion', { questions });
  const { session, event, detail } = await projectRows(t, [
    asked,
    { ...asked, type: 'api-request-blob', uuid: 'mirrored-call' },
    answered,
    { ...answered, type: 'api-request-blob', uuid: 'mirrored-result' },
  ]);
  const entry = event('question');
  assert.equal(entry.status, 'success');
  assert.equal(entry.rawRefs.length, 2);
  assert.equal(session.logicalEvents.filter((item) => item.layer === 'protocol'
    && item.channels.includes('api-request-blob')).length, 2);
  const card = (await detail(entry)).timelineSections.find((section) => section.type === 'user_input');
  assert.deepEqual(card.questions[0].answers, ['Beta']);
  assert.deepEqual(card.questions[0].options.map((option) => option.selected), [false, true]);
});

test('Claude shell Detail retains distinct result text and PowerShell structured output locations', async (t) => {
  const stub = '<persisted-output>\nFull output at /synthetic/complete.txt\n</persisted-output>';
  const launchReceipt = 'Background launch output is being written to /synthetic/task.output';
  const stdout = 'Synthetic preview';
  const { event, detail } = await projectRows(t, [
    call('persisted', 'PowerShell', { command: 'synthetic-command' }),
    result('persisted', stub, { stdout, stderr: '', persistedOutputPath: '/synthetic/complete.txt', persistedOutputSize: 45_000 }),
    call('combined', 'PowerShell', { command: 'synthetic-command' }),
    result('combined', 'Synthetic stdout\nSynthetic stderr', { stdout: 'Synthetic stdout', stderr: 'Synthetic stderr' }),
    call('background', 'Bash', { command: 'synthetic-command', run_in_background: true }),
    result('background', launchReceipt, { backgroundTaskId: 'synthetic-task', stdout: '', stderr: '' }),
  ]);
  const persisted = await detail(event('persisted'));
  assert.deepEqual(persisted.timelineSections.filter((section) => section.type === 'terminal').map((section) => section.text),
    [stdout, stub]);
  const metadata = persisted.inspectorSections.find((section) => section.title === 'Structured result');
  assert.equal(metadata.value.persistedOutputPath, '/synthetic/complete.txt');
  assert.equal(metadata.value.persistedOutputSize, 45_000);
  const combined = await detail(event('combined'));
  assert.deepEqual(combined.timelineSections.filter((section) => section.type === 'terminal').map((section) => section.text),
    ['Synthetic stdout', 'Synthetic stderr']);
  const background = await detail(event('background'));
  assert.ok(background.timelineSections.some((section) => section.title === 'Launch result' && section.text === launchReceipt));
});

test('Claude duration distinguishes unknown and recorded zero', async (t) => {
  const cases = [
    ['Bash', { stdout: 'Done' }, null],
    ['Glob', { durationMs: 0 }, 0],
    ['Glob', { durationMs: null, duration_ms: 12 }, 12],
    ['Glob', { durationMs: -1, duration_ms: '12' }, null],
    ['WebSearch', { durationSeconds: 6.1234 }, 6123],
    ['WebFetch', { durationSeconds: 60 }, null],
    ['WebSearch', { durationSeconds: 1e306 }, null],
    ['WebSearch', { durationMs: 0, durationSeconds: 7 }, 0],
  ];
  const { session, event } = await projectRows(t, [
    ...cases.flatMap(([tool, metadata], index) => [
      call(`tool-${index}`, tool, { command: 'synthetic' }), result(`tool-${index}`, 'Done', metadata),
    ]),
    call('missing', 'Bash', { command: 'unfinished' }),
  ]);
  assert.deepEqual(cases.map((_, index) => event(`tool-${index}`).outputStats.durationMs), cases.map(([, , expected]) => expected));
  assert.equal(event('missing').outputStats.durationMs, null);
  assert.deepEqual(session.rawEvents.filter((row) => row.toolResults.length).map((row) => row.durationMs),
    [null, 0, 12, null, null, null, null, 0]);
  assert.ok(session.analysis.slowCommands.every((command) => typeof command.durationMs === 'number'));
});

test('Claude multi-block results keep text and other block types readable', async (t) => {
  const { session, event, detail } = await projectRows(t, [
    call('multi', 'mcp__synthetic__run', {}),
    result('multi', [{ type: 'text', text: 'First block' }, { type: 'text', text: 'Second block' }]),
    call('refs', 'ToolSearch', { query: 'synthetic' }),
    result('refs', [{ type: 'tool_reference', tool_name: 'SyntheticTool' }]),
  ]);
  const shown = async (id) => (await detail(event(id))).timelineSections.find((section) => section.type === 'terminal').text;
  assert.equal(await shown('multi'), 'First block\nSecond block');
  assert.match(await shown('refs'), /tool_reference/u);
  assert.equal(event('multi').searchText, 'mcp__synthetic__run\n{}\nFirst block\nSecond block');
  const raw = session.rawEvents.find((row) => row.toolResults[0]?.id === 'multi');
  assert.equal(raw.messageText, 'First block\nSecond block');
  assert.equal(raw.searchText.split('\n').includes('text'), false);
});

test('Claude file-history deduplication uses recorded drive, UNC and POSIX path evidence', async (t) => {
  const cases = [
    ['E:\\Synthetic\\SRC\\a.js', 'src\\A.js', 'e:/synthetic/src', []],
    ['E:\\a.js', 'a.js', 'E:\\', []],
    ['//Server/Share/Folder/A.js', 'folder\\a.js', '\\\\server\\share\\folder', []],
    ['\\\\Server\\Share\\Folder\\A.js', 'folder/a.js', '//server/share/folder', []],
    ['//Server/Other/Folder/A.js', 'folder/a.js', '//server/share/folder', ['folder/a.js']],
    ['/synthetic/src/a.js', 'src/a.js', '/synthetic/src', []],
    ['/synthetic/src/a.js', 'A.js', '/synthetic/src', ['A.js']],
    ['/synthetic/src/a.js', 'a.js', '/synthetic', ['a.js']],
    ['/synthetic/src/b.js', 'src/b.js', '', ['src/b.js']],
    ['/synthetic/src/c.js', 'src/c.js', '/synthetic/src', ['/synthetic/d.js'], '/synthetic/d.js'],
  ];
  const { session, event } = await projectRows(t, cases.flatMap(([file, trackingPath, realParentDir, , otherFile], index) => [
    call(`tool-${index}`, 'Write', { file_path: file, content: 'synthetic' }),
    result(`tool-${index}`, 'Written'),
    { type: 'file-history-delta', messageId: `tool-${index}`, trackingPath, backup: { realParentDir }, filePath: otherFile },
  ]));
  for (const [index, [file, , , extra]] of cases.entries()) {
    const entry = event(`tool-${index}`);
    assert.deepEqual(entry.touchedFiles, [file, ...extra]);
    assert.equal(entry.rawRefs.length, 3);
  }
  assert.equal(session.analysis.patchedFiles.some(({ file }) => file === 'src\\A.js'), false);
});

test('Claude question cards keep notes, ambiguous answers, and extra result blocks', async (t) => {
  const question = (prompt, extra = {}) => ({
    question: prompt, header: 'Choice',
    options: [{ label: 'Alpha', description: 'First option' }, { label: 'Beta, Gamma' }], ...extra,
  });
  const first = question('Which one?');
  const several = question('Which ones?', { multiSelect: true, options: [{ label: 'Alpha' }, { label: 'Beta' }] });
  const commaOptions = question('Which ones?', {
    multiSelect: true, options: ['A, B', 'A', 'B', 'C'].map((label) => ({ label })),
  });
  const uniqueCommaOptions = { ...commaOptions, options: [{ label: 'A, B' }, { label: 'C' }] };
  const alpha = { 'Which one?': 'Alpha' };
  const answerEcho = (answers) => `User has answered your questions: ${Object.entries(answers).map(([key, value]) => `"${key}"="${value}"`).join(', ')}. You can now continue with the user's answers in mind.`;
  const ask = (id, questions, answers, extra = {}) => [
    call(id, 'AskUserQuestion', { questions }),
    result(id, extra.content ?? answerEcho(answers), { questions, answers, ...extra.metadata }, extra.fields),
  ];
  const note = `${answerEcho(alpha)} Notes: keep this sentence.`;
  const { event, detail } = await projectRows(t, [
    ...ask('exact', [first], alpha),
    ...ask('singleBlock', [first], alpha, { content: [{ type: 'text', text: answerEcho(alpha) }] }),
    ...ask('literalComma', [first], { 'Which one?': 'Beta, Gamma' }),
    ...ask('multi', [first, several], { ...alpha, 'Which ones?': 'Alpha, Beta' }),
    ...ask('custom', [several], { 'Which ones?': ' Alpha, or neither ' }),
    ...ask('ambiguousExact', [commaOptions], { 'Which ones?': 'A, B' }),
    ...ask('ambiguousList', [commaOptions], { 'Which ones?': 'A, B, C' }),
    ...ask('uniqueCommaList', [uniqueCommaOptions], { 'Which ones?': 'A, B, C' }),
    ...ask('customSpacing', [several], { 'Which ones?': ' Alpha , Beta ' }),
    ...ask('trailingSeparator', [several], { 'Which ones?': 'Alpha, ' }),
    ...ask('partial', [first, several], alpha),
    ...ask('malformed', [null, { header: 'No prompt' }], {}),
    ...ask('annotated', [first], alpha, { metadata: { annotations: { 'Which one?': { notes: 'A note' } } } }),
    ...ask('emptyAnnotations', [first], alpha, { metadata: { annotations: {} } }),
    ...ask('noteString', [first], alpha, { content: note }),
    ...ask('noteBlock', [first], alpha, { content: [{ type: 'text', text: note }] }),
    ...ask('mixed', [first], alpha, { content: [{ type: 'text', text: answerEcho(alpha) }, { type: 'text', text: 'Extra' }] }),
    ...ask('empty', [question('toString')], {}),
    ...ask('otherAnswer', [first], alpha, { content: answerEcho({ 'Which one?': 'Beta, Gamma' }) }),
    ...ask('error', [first], alpha, { fields: { is_error: true }, content: 'Failed to show the dialog' }),
  ]);
  const state = async (id) => {
    const entry = event(id);
    assert.equal(entry.label, 'User input');
    assert.equal(entry.kind, 'other_tool_call');
    const value = await detail(entry, 'zh-CN');
    const card = value.timelineSections.find((section) => section.type === 'user_input');
    if (card) assert.equal(card.title, '用户输入');
    return {
      answers: card?.questions.map((item) => item.answers),
      selected: card?.questions.flatMap((item) => item.options.filter((option) => option.selected).map((option) => option.label)),
      result: value.timelineSections.find((section) => section.type === 'terminal')?.text,
    };
  };
  assert.deepEqual(await state('exact'), { answers: [['Alpha']], selected: ['Alpha'], result: undefined });
  assert.equal((await state('singleBlock')).result, undefined);
  assert.equal((await state('emptyAnnotations')).result, undefined);
  assert.deepEqual((await state('literalComma')).selected, ['Beta, Gamma']);
  assert.deepEqual(await state('multi'), { answers: [['Alpha'], ['Alpha', 'Beta']], selected: ['Alpha', 'Alpha', 'Beta'], result: undefined });
  assert.deepEqual(await state('custom'), { answers: [[' Alpha, or neither ']], selected: [], result: undefined });
  for (const [id, answer] of [['ambiguousExact', 'A, B'], ['ambiguousList', 'A, B, C'],
    ['customSpacing', ' Alpha , Beta '], ['trailingSeparator', 'Alpha, ']]) {
    assert.deepEqual(await state(id), { answers: [[answer]], selected: [], result: undefined });
  }
  assert.deepEqual(await state('uniqueCommaList'), { answers: [['A, B', 'C']], selected: ['A, B', 'C'], result: undefined });
  assert.equal(event('partial').preview, 'Which one? · Which ones?');
  assert.deepEqual((await state('partial')).answers, [['Alpha'], []]);
  assert.equal((await state('malformed')).answers, undefined);
  assert.deepEqual((await state('empty')).answers, [[]]);
  assert.equal((await state('noteString')).result, note);
  assert.equal((await state('noteBlock')).result, note);
  for (const id of ['partial', 'annotated', 'mixed', 'otherAnswer', 'error']) assert.ok((await state(id)).result, id);
});

test('Claude question cards fall back to the request and result when over budget', async (t) => {
  const cases = [[16, 4], [17, 1], [1, 65], [1, 129], [129, 1], [4, 4, 'x'.repeat(1200)], [1, 1, '', 'x'.repeat(16_001)]];
  const { event, detail } = await projectRows(t, cases.flatMap(([count, choices, description, answer], index) => {
    const questions = Array.from({ length: count }, (_, i) => ({
      question: `Question ${i}`,
      options: Array.from({ length: choices }, (_, j) => ({ label: `Option ${j}`, description })),
    }));
    return [call(`tool-${index}`, 'AskUserQuestion', { questions }), result(`tool-${index}`, 'Recorded reply', {
      answers: answer ? { 'Question 0': answer } : {},
    })];
  }));
  for (const index of cases.keys()) {
    const value = await detail(event(`tool-${index}`));
    assert.deepEqual(value.timelineSections.map((section) => section.type), index === 0
      ? ['user_input', 'terminal'] : ['terminal']);
    assert.ok(value.inspectorSections.some((section) => section.type === 'json' && section.purpose === 'request'));
  }
});

test('Claude slash-command envelopes are tag-order independent and reject mixed or malformed lookalikes', async (t) => {
  const fixture = await makeClaudeFixture(t, 'compatibility-hardening-m1.jsonl');
  const index = await buildClaudeIndex(fixture);
  const session = index.sessionsById.get(analyzerSessionId(fixture.sessionId));
  assert.ok(session);
  assert.equal(session.rawEvents.length, fixture.recordCount);

  const envelopeRawIds = new Set(session.rawEvents.slice(0, 2).map((raw) => raw.rawId));
  const envelopeEvents = session.logicalEvents.filter((event) => (
    event.layer === 'protocol'
    && event.subtype === 'local_command'
    && event.rawRefs.some((ref) => envelopeRawIds.has(ref.rawId))
  ));
  assert.equal(envelopeEvents.length, 2);

  const rejectedRawIds = new Set(session.rawEvents.slice(2).map((raw) => raw.rawId));
  const rejectedEvents = session.logicalEvents.filter((event) => (
    event.kind === 'user_message'
    && event.rawRefs.some((ref) => rejectedRawIds.has(ref.rawId))
  ));
  assert.equal(rejectedEvents.length, rejectedRawIds.size);
  assert.ok(rejectedEvents.some((event) => event.searchText.includes('ordinary text')));
  assert.ok(rejectedEvents.some((event) => event.searchText.includes('command-extra')));
  assert.ok(rejectedEvents.some((event) => event.searchText.includes('goal-status')));

  for (const raw of session.rawEvents) {
    assert.ok(session.logicalEvents.some((event) => (
      event.rawRefs.some((ref) => ref.rawId === raw.rawId)
    )), `Raw row ${raw.line} remains reachable`);
  }
});

test('Claude local Workflow launch extends async lifecycle and fails closed on contradictory terminals', async (t) => {
  const fixture = await makeClaudeFixture(t, 'workflow-lifecycle.jsonl');
  const index = await buildClaudeIndex(fixture);
  const session = index.sessionsById.get(analyzerSessionId(fixture.sessionId));
  assert.ok(session);
  assert.equal(session.rawEvents.length, fixture.recordCount);

  const success = session.logicalEvents.find((event) => event.callId === 'call-workflow-success');
  const failed = session.logicalEvents.find((event) => event.callId === 'call-workflow-failed');
  const ambiguous = session.logicalEvents.find((event) => event.callId === 'call-workflow-ambiguous');
  assert.equal(success.kind, 'other_tool_call');
  assert.equal(success.label, 'Async workflow');
  assert.equal(success.status, 'success');
  assert.equal(success.lifecycle.kind, 'async_workflow');
  assert.equal(success.lifecycle.taskId, 'workflow-success');
  assert.deepEqual(success.lifecycle.workflow, {
    runId: 'run-success',
    workflowName: 'Synthetic success',
    scriptPath: '/synthetic/workflow-success.md',
    transcriptDir: '/synthetic/transcripts/run-success',
    summary: 'Synthetic workflow launch',
  });
  assert.equal(success.lifecycle.notifications.length, 1, 'trusted queue/user mirrors deduplicate semantically');
  assert.deepEqual(success.lifecycle.terminal.usage, {
    agentCount: 3,
    agentsDone: 3,
    agentsError: 0,
    agentsSkipped: 0,
    agentsEmptyResult: 0,
    totalTokens: null,
    subagentTokens: 120,
    toolUses: 3,
    durationMs: 450,
  });
  assert.equal(success.lifecycle.terminal.outputFile, '/synthetic/output/workflow-success.txt');
  assert.equal(success.lifecycle.terminal.recovery, 'Synthetic recovery is not needed.');
  assert.equal(success.outputStats.durationMs, 450);
  assert.equal(success.rawRefs.length, 4, 'call, receipt, and both source notification mirrors remain traceable');
  assert.ok(success.tags.includes('workflow'));
  assert.ok(success.tags.includes('async'));
  const successDetailEn = buildClaudeEventDetail(session, success.id, 'main', { locale: 'en' });
  const successDetailZh = buildClaudeEventDetail(session, success.id, 'main', { locale: 'zh-CN' });
  assert.equal(successDetailEn.title, 'Async workflow');
  assert.equal(successDetailZh.title, '异步工作流');
  assert.match(JSON.stringify(successDetailEn.timelineSections), /Synthetic workflow completed/);
  assert.match(JSON.stringify(successDetailEn.inspectorSections), /Async workflow launched/);
  assert.match(JSON.stringify(successDetailEn.inspectorSections), /workflow-success\.txt/);
  assert.match(JSON.stringify(successDetailEn.inspectorSections), /Synthetic recovery is not needed/);
  assert.match(JSON.stringify(successDetailEn.inspectorSections), /agentCount/);
  assert.match(JSON.stringify(successDetailZh.inspectorSections), /异步工作流已启动/);
  assert.match(JSON.stringify(successDetailZh.inspectorSections), /工作流终态/);

  assert.equal(failed.status, 'failed');
  assert.equal(failed.lifecycle.kind, 'async_workflow');
  assert.equal(failed.lifecycle.terminal.status, 'failed');
  assert.equal(failed.outputStats.durationMs, 300);
  assert.equal(failed.rawRefs.length, 3);

  assert.equal(ambiguous.status, 'in_progress');
  assert.equal(ambiguous.lifecycle.phase, 'async_launched');
  assert.equal(ambiguous.lifecycle.terminal, null);
  assert.deepEqual(ambiguous.lifecycle.notifications, []);
  assert.equal(ambiguous.rawRefs.length, 2, 'contradictory notifications are not absorbed as trusted lifecycle facts');
  const ambiguousFallbacks = session.logicalEvents.filter((event) => (
    event.layer === 'protocol'
    && ['Synthetic ambiguous success', 'Synthetic contradictory failure']
      .some((text) => event.searchText.includes(text))
  ));
  assert.equal(ambiguousFallbacks.length, 2);

  for (const raw of session.rawEvents) {
    assert.ok(session.logicalEvents.some((event) => (
      event.rawRefs.some((ref) => ref.rawId === raw.rawId)
    )), `Raw row ${raw.line} remains reachable`);
  }
});

test('Claude reindex invalidates an async Workflow when exact terminal evidence is appended', async (t) => {
  const fixture = await makeClaudeFixture(t, 'workflow-lifecycle.jsonl');
  const launchRecords = fixture.records.slice(0, 2);
  await fsp.writeFile(
    fixture.file,
    `${launchRecords.map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8',
  );
  const first = await buildClaudeIndex(fixture);
  const firstEvent = first.sessionsById.get(analyzerSessionId(fixture.sessionId)).logicalEvents
    .find((event) => event.callId === 'call-workflow-success');
  assert.equal(firstEvent.status, 'in_progress');
  assert.equal(firstEvent.lifecycle.phase, 'async_launched');

  const unchanged = await buildClaudeIndex({ ...fixture, previousIndex: first });
  assert.equal(unchanged.totals.reusedFileCount, 1);
  await fsp.appendFile(
    fixture.file,
    `${fixture.records.slice(2, 4).map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8',
  );
  const terminal = await buildClaudeIndex({ ...fixture, previousIndex: unchanged });
  const terminalEvent = terminal.sessionsById.get(analyzerSessionId(fixture.sessionId)).logicalEvents
    .find((event) => event.callId === 'call-workflow-success');
  assert.equal(terminal.totals.reusedFileCount, 0);
  assert.equal(terminalEvent.status, 'success');
  assert.equal(terminalEvent.lifecycle.terminal.status, 'completed');
  assert.equal(terminalEvent.rawRefs.length, 4);
  assert.notEqual(terminalEvent, firstEvent);
});

test('Claude local Workflow admission and notification correlation reject incomplete or ambiguous evidence', async (t) => {
  const fixture = await makeClaudeFixture(t, 'workflow-lifecycle-negative.jsonl');
  const index = await buildClaudeIndex(fixture);
  const session = index.sessionsById.get(analyzerSessionId(fixture.sessionId));
  const byCallId = new Map(session.logicalEvents
    .filter((event) => event.callId)
    .map((event) => [event.callId, event]));

  assert.equal(byCallId.get('call-wrong-caller').lifecycle, undefined);
  assert.equal(byCallId.get('call-incomplete-receipt').lifecycle, undefined);
  for (const callId of ['call-mismatch', 'call-noncausal', 'call-invalid-terminal']) {
    const event = byCallId.get(callId);
    assert.equal(event.status, 'in_progress');
    assert.equal(event.lifecycle.phase, 'async_launched');
    assert.equal(event.lifecycle.terminal, null);
    assert.equal(event.rawRefs.length, 2);
  }
  const duplicated = byCallId.get('call-duplicate-notification');
  assert.equal(duplicated.status, 'in_progress');
  assert.equal(duplicated.lifecycle.terminal, null);
  assert.equal(duplicated.rawRefs.length, 2);

  for (const expected of [
    'Synthetic mismatched notification',
    'Synthetic noncausal notification',
    'Synthetic duplicated terminal',
    'Synthetic invalid terminal status',
  ]) {
    assert.ok(session.logicalEvents.some((event) => (
      event.layer === 'protocol' && event.searchText.includes(expected)
    )), `${expected} remains Protocol fallback`);
  }
  assert.equal(
    session.logicalEvents.filter((event) => (
      event.layer === 'protocol' && event.searchText.includes('Synthetic duplicated terminal')
    )).length,
    2,
  );
  for (const raw of session.rawEvents) {
    assert.ok(session.logicalEvents.some((event) => (
      event.rawRefs.some((ref) => ref.rawId === raw.rawId)
    )), `Raw row ${raw.line} remains reachable`);
  }
});

test('Claude Workflow terminal evidence requires exact mirrors and a complete known shape', async (t) => {
  const cases = [
    {
      label: 'non-byte-identical queue/user mirror',
      mutate: (records) => {
        records[3].message.content = records[2].content.replace(
          '<usage>',
          '<usage>\n',
        );
      },
    },
    {
      label: 'unknown terminal tag',
      mutate: (records) => {
        const content = records[2].content.replace(
          '</task-notification>',
          '<extra>unmodeled</extra></task-notification>',
        );
        records[2].content = content;
        records[3].message.content = content;
      },
    },
    {
      label: 'missing usage facts',
      mutate: (records) => {
        const content = records[2].content.replace(/<usage>[\s\S]*<\/usage>/u, '');
        records[2].content = content;
        records[3].message.content = content;
      },
    },
    {
      label: 'malformed usage fact',
      mutate: (records) => {
        const content = records[2].content.replace(
          '<duration_ms>450</duration_ms>',
          '<duration_ms>not-a-number</duration_ms>',
        );
        records[2].content = content;
        records[3].message.content = content;
      },
    },
  ];

  for (const item of cases) {
    const fixture = await makeClaudeFixture(t, 'workflow-lifecycle.jsonl');
    item.mutate(fixture.records);
    await rewriteClaudeFixture(fixture);
    const index = await buildClaudeIndex(fixture);
    const session = index.sessionsById.get(analyzerSessionId(fixture.sessionId));
    const event = session.logicalEvents.find((candidate) => candidate.callId === 'call-workflow-success');
    assert.equal(event.status, 'in_progress', `${item.label}: terminal is not semantic`);
    assert.equal(event.lifecycle.terminal, null, `${item.label}: terminal remains absent`);
    assert.equal(event.rawRefs.length, 2, `${item.label}: only call and receipt are consumed`);
    assert.equal(
      session.logicalEvents.filter((candidate) => (
        candidate.layer === 'protocol'
        && candidate.searchText.includes('Synthetic workflow completed')
      )).length,
      2,
      `${item.label}: both terminal rows remain independently visible`,
    );
  }
});
