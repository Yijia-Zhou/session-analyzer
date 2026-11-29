'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const codex = require('../src/codex');
const { requestHistory } = require('../src/history-cli');
const { createHistoryServer } = require('../src/history-server');
const { createHistoryService } = require('./helpers/full-history-service');
const { disposeIndexResources } = require('../src/index-resources');
const { buildEventDetailForSession, materializeSessionForIndex } = require('../src/source-adapters');
const { renderInspectorSections } = require('../src/browser/renderers');

function transcriptRows(thread, root) {
  const escapedModelMarker = {
    _codex_executed_tool_call_raw: {
      _codex_executed_tool_call_truncated: { original_bytes: 7, max_bytes: 4 },
    },
  };
  return [
    { type: 'session_meta', payload: { id: thread, cwd: root } },
    { type: 'response_item', payload: {
      type: 'function_call', call_id: 'direct-call', name: 'fixture_direct', arguments: '{}',
    } },
    { type: 'response_item', payload: {
      type: 'function_call_output', call_id: 'direct-call', output: 'direct fixture result',
      internal_chat_message_metadata_passthrough: {
        executed_tool_calls: [
          {
            name: 'duplicate_tool', arguments: { query: 'data:text/plain;base64,SECRET' },
            tool_result_sources: [
              { type: 'resource_link', id: ' A  B ' },
              { type: 'parse_failed', id: '' },
              { type: 'resource_link', id: ' A B ' },
            ],
            tool_result_metadata: { isError: false, detail: 'recorded only' },
          },
          { name: 'duplicate_tool', arguments: { query: 'second invocation' } },
          { name: 'argument_truncated', arguments: {
            _codex_executed_tool_call_truncated: { original_bytes: 9000, max_bytes: 4000 },
          } },
          { name: 'empty_result', arguments: {}, tool_result_sources: [], tool_result_metadata: null },
          { name: 'null_result', arguments: {}, tool_result_sources: null, tool_result_metadata: null },
          { name: 'failed_capture', arguments: {}, tool_result_sources: [{ type: 'parse_failed', id: '' }] },
          { name: 'scan  rows', arguments: {}, tool_result_metadata: 'omitted_due_to_size_limit (overage_bytes=19)' },
          { name: 'empty_snapshot', arguments: {}, tool_result_metadata: {} },
          { name: 'legacy_omission', arguments: {}, tool_result_metadata: 'omitted_due_to_size_limit' },
          { name: 'provider_value', arguments: {}, tool_result_metadata: { reason: 'omitted_due_to_size_limit' } },
        ],
        tool_calls_complete: true,
      },
    } },
    { type: 'response_item', payload: {
      type: 'custom_tool_call', call_id: 'exec-call', name: 'exec', turn_id: 'turn-1',
      input: 'const nested = await tools.fixture_direct({ prompt: "prompt-only nested data" }); text(nested); yield_control();',
    } },
    { type: 'response_item', payload: {
      type: 'custom_tool_call_output', call_id: 'exec-call', turn_id: 'turn-1',
      output: 'Script running with cell ID 7\nLive output:\nstarted',
      internal_chat_message_metadata_passthrough: {
        cell_id: 'exec-call',
        executed_tool_calls: [
          { name: 'duplicate_tool', arguments: { first: true } },
          {
            name: 'truncated_tool',
            arguments: { _codex_executed_tool_call_truncated: {
              original_bytes: 9000, max_bytes: 4000,
            } },
          },
          { name: 'escaped_marker_tool', arguments: escapedModelMarker },
          { name: 'partial_name', arguments: {
            _codex_executed_tool_call_truncated: {
              original_bytes: 100, max_bytes: 50, original_name_bytes: 30,
            },
          } },
          { name: 'omitted_tail', arguments: {
            _codex_executed_tool_call_truncated: {
              original_bytes: 2, max_bytes: 100, omitted_calls: 2,
            },
          } },
        ],
        tool_calls_complete: false,
      },
    } },
    { type: 'response_item', payload: {
      type: 'function_call', call_id: 'wait-call', name: 'wait', turn_id: 'turn-1',
      arguments: JSON.stringify({ cell_id: '7', terminate: true }),
    } },
    { type: 'response_item', payload: {
      type: 'function_call_output', call_id: 'wait-call', turn_id: 'turn-1',
      output: 'Script completed\nOutput:\nfinished',
      internal_chat_message_metadata_passthrough: {
        cell_id: 'exec-call', executed_tool_calls: [], tool_calls_complete: true,
      },
    } },
    { type: 'response_item', payload: {
      type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'prompt-only nested data' }],
      internal_chat_message_metadata_passthrough: {
        executed_tool_calls: [{ name: 'phantom_from_prompt', arguments: {} }], tool_calls_complete: true,
      },
    } },
  ].map((record, index) => ({ timestamp: `2026-11-26T00:00:0${index}.000Z`, ...record }));
}

async function makeFixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-execution-inventory-'));
  const root = path.join(home, 'repo');
  const thread = 'eeeeeeee-0172-4172-8172-eeeeeeeeeeee';
  const file = path.join(home, 'sessions', `rollout-${thread}.jsonl`);
  const rows = transcriptRows(thread, root);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, rows.map(JSON.stringify).join('\n') + '\n', 'utf8');
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return { home, root, thread, file, rows, options: { repoRoot: root, codexHome: home } };
}

async function startHistoryFixture(t, fixture) {
  const service = await createHistoryService({ source: 'codex', repo: fixture.root, codexHome: fixture.home });
  const server = createHistoryServer(service);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await service.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('Code Mode and direct receipts expose bounded persisted attempts without adding events', async t => {
  const fixture = await makeFixture(t);
  const indexes = [];
  t.after(async () => {
    for (const index of indexes.reverse()) await disposeIndexResources(index);
  });
  const builds = [
    ['resident', codex.__testOnly.buildUncompactedIndexForDetailTests],
    ['compact', codex.buildIndex],
    ['cold', codex.buildSourceBackedIndex],
    ['warm', codex.buildSourceBackedIndex],
  ];

  for (const [mode, build] of builds) {
    const index = await build({
      ...fixture.options,
      previousIndex: mode === 'warm' ? indexes.at(-1) : null,
    });
    indexes.push(index);
    if (mode === 'warm') assert.equal(index.totals.reusedFileCount, 1);
    const indexed = index.sessionsById.get(fixture.thread);
    const session = indexed.logicalEvents ? indexed : await materializeSessionForIndex(index, indexed);
    assert.equal(session.counts.toolCalls, 2, mode);

    const operation = session.logicalEvents.find((event) => event.kind === 'code_mode_operation');
    const direct = session.logicalEvents.find((event) => event.kind === 'other_tool_call' && event.toolName === 'fixture_direct');
    assert.ok(operation, mode);
    assert.ok(direct, mode);

    const detail = mode === 'resident'
      ? codex.buildEventDetail(session, operation.id, 'main')
      : await codex.buildHydratedEventDetail(index, session, operation.id, 'main');
    const chinese = mode === 'resident'
      ? codex.buildEventDetail(session, operation.id, 'main', { locale: 'zh-CN' })
      : await codex.buildHydratedEventDetail(index, session, operation.id, 'main', { locale: 'zh-CN' });
    const inventory = detail.timelineSections.find((section) => section.type === 'tool_attempts');
    assert.ok(inventory, mode);
    assert.equal(inventory.purpose, 'result', mode);
    assert.equal(inventory.groups.length, 2, mode);
    assert.ok(inventory.groups[0].calls.some((call) => call.name === 'truncated_tool'
      && call.argumentCompleteness === 'truncated'
      && call.arguments.maxBytes === 4000 && call.arguments.originalBytes === 9000), mode);
    assert.equal(inventory.groups[0].calls.find((call) => call.name === 'duplicate_tool').result, undefined, mode);
    if (mode === 'resident') {
      const html = renderInspectorSections([inventory]);
      assert.match(html, /Tool attempts/u, mode);
      assert.match(html, /originally 9,000 bytes/u, mode);
      assert.match(html, /No separate result was recorded/u, mode);
    }
    assert.equal(inventory.groups.length, 2, mode);
    assert.equal(inventory.groups[0].availability, 'partial', mode);
    assert.equal(inventory.groups[0].calls.length, 5, mode);
    assert.deepEqual(inventory.groups[0].calls.map((call) => call.name), [
      'duplicate_tool', 'truncated_tool', 'escaped_marker_tool', 'partial_name', 'omitted_tail',
    ], mode);
    assert.equal(inventory.groups[0].listCompleteness, 'partial', mode);
    assert.equal(inventory.groups[0].nameCompleteness, 'partial', mode);
    assert.equal(inventory.groups[0].calls[0].argumentCompleteness, 'complete', mode);
    assert.equal(inventory.groups[0].calls[1].argumentCompleteness, 'truncated', mode);
    assert.deepEqual(inventory.groups[0].calls[1].arguments, {
      originalBytes: 9000, maxBytes: 4000,
    });
    assert.equal(inventory.groups[0].calls[2].argumentCompleteness, 'complete', mode);
    assert.deepEqual(inventory.groups[0].calls[2].arguments, {
      _codex_executed_tool_call_raw: {
        _codex_executed_tool_call_truncated: { original_bytes: 7, max_bytes: 4 },
      },
    });
    assert.equal(inventory.groups[0].calls[3].nameCompleteness, 'truncated', mode);
    assert.equal(inventory.groups[0].calls[3].argumentCompleteness, 'truncated', mode);
    assert.equal(inventory.groups[0].calls[4].argumentCompleteness, 'truncated', mode);
    assert.equal(inventory.groups[0].calls[4].arguments.omittedCalls, 2, mode);
    assert.equal(inventory.groups[0].hostOmittedCalls, 2, mode);
    assert.deepEqual(inventory.groups[1].calls, [], mode);
    assert.equal(inventory.groups[1].availability, 'complete', mode);
    assert.equal(detail.inspectorSections.some((section) => section.type === 'tool_attempts'), false, mode);
    assert.equal(detail.timelineSections.some((section) => section.type === 'tool_attempts'), true, mode);
    assert.equal(chinese.timelineSections.some((section) => section.title === '工具尝试'), true, mode);

    const directDetail = mode === 'resident'
      ? codex.buildEventDetail(session, direct.id, 'main')
      : await codex.buildHydratedEventDetail(index, session, direct.id, 'main');
    const directInventory = directDetail.inspectorSections.find((section) => section.type === 'tool_attempts');
    assert.ok(directInventory, mode);
    assert.equal(directInventory.groups.length, 1, mode);
    assert.equal(directInventory.groups[0].availability, 'complete', mode);
    assert.deepEqual(directInventory.groups[0].calls.map((call) => call.name), [
      'duplicate_tool', 'duplicate_tool', 'argument_truncated', 'empty_result', 'null_result', 'failed_capture',
      'scan  rows', 'empty_snapshot', 'legacy_omission', 'provider_value',
    ], mode);
    assert.equal(directInventory.groups[0].listCompleteness, 'complete', mode);
    assert.equal(directInventory.groups[0].nameCompleteness, 'complete', mode);
    assert.equal(directInventory.groups[0].calls[2].argumentCompleteness, 'truncated', mode);
    assert.deepEqual(directInventory.groups[0].calls[0].result.sources, [
      { type: 'resource_link', id: ' A  B ' }, { type: 'resource_link', id: ' A B ' },
    ], mode);
    assert.equal(directInventory.groups[0].calls[0].result.sourcesOmitted, undefined, mode);
    assert.equal(directInventory.groups[0].calls[0].result.metadata.isError, false, mode);
    assert.equal(Object.hasOwn(directInventory.groups[0].calls[3], 'result'), false, mode);
    assert.equal(Object.hasOwn(directInventory.groups[0].calls[4], 'result'), false, mode);
    assert.equal(Object.hasOwn(directInventory.groups[0].calls[5], 'result'), false, mode);
    const [limited, empty, legacy, provider] = directInventory.groups[0].calls.slice(6);
    assert.equal(limited.nameCompleteness, 'complete', mode);
    assert.deepEqual(limited.result, { metadataOmitted: true }, mode);
    assert.deepEqual(legacy.result, limited.result, mode);
    assert.deepEqual(empty.result, { metadata: {} }, mode);
    assert.deepEqual(provider.result.metadata, { reason: 'omitted_due_to_size_limit' }, mode);
    assert.equal(JSON.stringify(directInventory).includes('SECRET'), false, mode);
    assert.equal(JSON.stringify(detail).includes('phantom_from_prompt'), false, mode);

    const raw = session.rawEvents.find((candidate) => candidate.source.line === 5);
    assert.ok(raw, mode);
    const rawDetail = mode === 'resident'
      ? codex.buildEventDetail(session, raw.rawId, 'raw')
      : await codex.buildHydratedEventDetail(index, session, raw.rawId, 'raw');
    const rawInventory = rawDetail.inspectorSections.find((section) => section.type === 'tool_attempts');
    assert.ok(rawInventory, mode);
    assert.equal(rawInventory.groups.length, 1, mode);
    assert.equal(rawDetail.timelineSections.some((section) => section.type === 'tool_attempts'), false, mode);

    const originalPhases = operation.codeModeOperation.phases;
    try {
      operation.codeModeOperation.phases = [
        originalPhases[0],
        { ...originalPhases[1], callId: 'unobserved-wait', outputRef: null },
        originalPhases[1],
      ];
      const gappedDetail = mode === 'resident'
        ? codex.buildEventDetail(session, operation.id, 'main')
        : await codex.buildHydratedEventDetail(index, session, operation.id, 'main');
      const gappedReadable = gappedDetail.timelineSections.find((section) => section.type === 'tool_attempts');
      assert.ok(gappedReadable, mode);
      assert.equal(gappedReadable.groups.some((group) => group.phase === 'wait' && group.waitIndex === 1), false, mode);
      assert.ok(gappedReadable.groups.some((group) => group.phase === 'wait' && group.waitIndex === 2), mode);
      assert.equal(gappedReadable.phasesWithoutInventory, 1, mode);

      operation.codeModeOperation.phases = Array.from({ length: 258 }, (_, phaseIndex) => ({
        ...originalPhases[0],
        kind: phaseIndex === 0 ? 'exec' : 'wait',
        callId: phaseIndex === 0 ? originalPhases[0].callId : `uninspected-phase-${phaseIndex}`,
        outputRef: phaseIndex === 0 ? originalPhases[0].outputRef : null,
      }));
      const boundedDetail = mode === 'resident'
        ? codex.buildEventDetail(session, operation.id, 'main')
        : await codex.buildHydratedEventDetail(index, session, operation.id, 'main');
      const boundedInventory = boundedDetail.timelineSections.find((section) => section.type === 'tool_attempts');
      assert.ok(boundedInventory, mode);
      assert.equal(boundedInventory.groups.length, 1, mode);
      assert.equal(Object.hasOwn(boundedInventory, 'omittedOutputs'), false, mode);
      assert.equal(boundedInventory.uninspectedPhases, 2, mode);
      assert.equal(boundedInventory.phasesWithoutInventory, 255, mode);
      const boundedReadable = boundedInventory;
      assert.ok(boundedReadable, mode);
      assert.equal(boundedReadable.groups[0].phase, 'exec', mode);

      operation.codeModeOperation.phases = Array.from({ length: 17 }, (_, phaseIndex) => ({
        ...originalPhases[0],
        kind: 'exec',
        callId: originalPhases[0].callId,
        outputRef: originalPhases[0].outputRef,
      }));
      const dualBoundDetail = mode === 'resident'
        ? codex.buildEventDetail(session, operation.id, 'main')
        : await codex.buildHydratedEventDetail(index, session, operation.id, 'main');
      const dualBoundReadable = dualBoundDetail.timelineSections.find((section) => section.type === 'tool_attempts');
      assert.ok(dualBoundReadable, mode);
      assert.equal(dualBoundReadable.omittedOutputs, 1, mode);
      assert.equal(dualBoundReadable.groups.length, 16, mode);
      assert.equal(Object.hasOwn(dualBoundReadable, 'omittedCalls'), false, mode);
      operation.codeModeOperation.phases = operation.codeModeOperation.phases.slice(0, 16);
      for (const [locale, title] of [
        ['en', 'Tool attempts'],
        ['zh-CN', '工具尝试'],
      ]) {
        const attemptsOnly = mode === 'resident'
          ? codex.buildEventDetail(session, operation.id, 'main', { locale })
          : await codex.buildHydratedEventDetail(index, session, operation.id, 'main', { locale });
        const section = attemptsOnly.timelineSections.find((candidate) => candidate.title === title);
        assert.ok(section, mode);
        assert.equal(section.groups.length, 16, mode);
      }
    } finally {
      operation.codeModeOperation.phases = originalPhases;
    }
  }
});

test('omitted output groups are counted without projecting arguments or result evidence', async t => {
  const fixture = await makeFixture(t);
  const index = await codex.__testOnly.buildUncompactedIndexForDetailTests(fixture.options);
  t.after(() => disposeIndexResources(index));
  const session = index.sessionsById.get(fixture.thread);
  const event = session.logicalEvents.find(e => e.kind === 'code_mode_operation');
  const [exec, wait] = event.codeModeOperation.phases;
  event.codeModeOperation.phases = [...Array(16).fill(exec), wait];
  const raw = session.rawEvents.find(r => r.rawId === wait.outputRef.rawId);
  const metadata = raw.parsed.payload.internal_chat_message_metadata_passthrough;
  const hidden = {
    name: 'overflow',
    arguments: { get value() { assert.fail('projected omitted arguments'); } },
    get tool_result_metadata() { assert.fail('projected omitted result metadata'); },
    get tool_result_sources() { assert.fail('projected omitted result sources'); },
  };
  for (const [calls, complete, omitted] of [
    [[hidden], false, 1],
    [[], true, 1],
    [[{ name: '', arguments: { _codex_executed_tool_call_truncated: {
      original_bytes: 90, max_bytes: 40, original_name_bytes: 10,
    } } }], false, 1],
    [[...Array(32).fill(null), hidden], false, 0],
  ]) {
    metadata.executed_tool_calls = calls;
    metadata.tool_calls_complete = complete;
    const detail = codex.buildEventDetail(session, event.id, 'main');
    const inventory = detail.timelineSections.find(section => section.type === 'tool_attempts');
    assert.equal(inventory.groups.length, 16);
    assert.equal(inventory.omittedOutputs || 0, omitted);
    assert.equal(inventory.phasesWithoutInventory || 0, 1 - omitted);
  }
});

test('the final wait confirms the cell delta in both the folded and expanded operation', async t => {
  const fixture = await makeFixture(t);
  fixture.rows[4].payload.internal_chat_message_metadata_passthrough = {
    cell_id: 'exec-call', executed_tool_calls: [{ name: 'early_tool', arguments: {} }],
  };
  await fs.writeFile(fixture.file, fixture.rows.map(JSON.stringify).join('\n') + '\n');
  const index = await codex.buildSourceBackedIndex(fixture.options);
  t.after(() => disposeIndexResources(index));
  const session = await materializeSessionForIndex(index, index.sessionsById.get(fixture.thread));
  const operation = codex.getTimeline(index, session, { layer: 'main' }).events.find(e => e.kind === 'code_mode_operation');
  assert.deepEqual(operation.presentationFacts.toolAttempts, {
    count: 1, partial: false, names: [{ name: 'early_tool', count: 1 }],
  });
  const detail = await buildEventDetailForSession(index, session, operation.id, 'main');
  const inventory = detail.timelineSections.find(s => s.type === 'tool_attempts');
  assert.deepEqual(inventory.groups.map(g => [g.phase, g.availability, g.calls.length]),
    [['exec', 'complete', 1], ['wait', 'complete', 0]]);
});

test('adding inventory keeps the body of a generic physical receipt readable', async t => {
  const fixture = await makeFixture(t);
  const index = await codex.buildSourceBackedIndex(fixture.options);
  t.after(() => disposeIndexResources(index));
  const session = await materializeSessionForIndex(index, index.sessionsById.get(fixture.thread));
  const raw = session.rawEvents.find(row => row.source.line === 3);
  const detail = await codex.buildHydratedEventDetail(index, session, raw.rawId, 'raw');
  assert.ok(detail.timelineSections.some(s => s.title === 'Payload' && JSON.stringify(s).includes('direct fixture result')));
  assert.equal(detail.inspectorSections.filter(s => s.type === 'tool_attempts').length, 1);
});

test('a disputed function or custom receipt keeps its attempts in Protocol and Raw', async t => {
  const fixture = await makeFixture(t);
  const rows = [fixture.rows[0]];
  for (const type of ['function_call', 'custom_tool_call']) {
    rows.push({ type: 'response_item', payload: { type, name: 'local', namespace: 'mcp__106cd32d0170__notes',
      call_id: type, ...(type === 'function_call' ? { arguments: '{}' } : { input: 'fixture' }) } });
    rows.push({ type: 'response_item', payload: { type: type + '_output', call_id: type,
      name: 'foreign', output: 'detached output', internal_chat_message_metadata_passthrough: {
        executed_tool_calls: [{ name: 'detached_attempt', arguments: {} }], tool_calls_complete: true,
      } } });
  }
  await fs.writeFile(fixture.file, rows.map(JSON.stringify).join('\n') + '\n');
  const index = await codex.buildSourceBackedIndex(fixture.options);
  t.after(() => disposeIndexResources(index));
  const session = await materializeSessionForIndex(index, index.sessionsById.get(fixture.thread));
  for (const line of [3, 5]) {
    const main = session.logicalEvents.find(e => e.rawRefs[0].line === line - 1);
    assert.deepEqual([main.layer, main.status, main.rawRefs.length], ['main', 'incomplete', 1]);
    const mainDetail = await buildEventDetailForSession(index, session, main.id, 'main');
    assert.doesNotMatch(JSON.stringify(mainDetail), /detached_attempt/u);
    const owner = session.logicalEvents.find(e => e.rawRefs[0].line === line);
    assert.deepEqual([owner.layer, owner.rawRefs.length], ['protocol', 1]);
    for (const [id, layer] of [[owner.id, 'protocol'], [owner.rawRefs[0].rawId, 'raw']]) {
      const detail = await buildEventDetailForSession(index, session, id, layer);
      const lists = detail.inspectorSections.filter(s => s.type === 'tool_attempts');
      assert.deepEqual(lists.map(s => s.groups[0].calls[0].name), ['detached_attempt']);
    }
  }
});

test('tool search keeps unmodeled fields and reads a dense inventory within the Protocol detail budget', async t => {
  const fixture = await makeFixture(t);
  const calls = Array.from({ length: 32 }, () => ({ name: 'dense', arguments: Array.from({ length: 615 }, () => ({})) }));
  const receipt = { type: 'response_item', payload: {
    type: 'tool_search_output', call_id: 'search', tools: [], output: 'search body',
    internal_chat_message_metadata_passthrough: {
      executed_tool_calls: calls, tool_calls_complete: true, additional_field: 'keep this',
    },
  } };
  await fs.appendFile(fixture.file, JSON.stringify(receipt) + '\n');
  const index = await codex.buildSourceBackedIndex(fixture.options);
  t.after(() => disposeIndexResources(index));
  const session = await materializeSessionForIndex(index, index.sessionsById.get(fixture.thread));
  const owner = session.logicalEvents.find(e => e.subtype === 'tool_search_output');
  const detail = await buildEventDetailForSession(index, session, owner.id, 'protocol');
  assert.ok(detail.inspectorSections.some(s => s.type === 'tool_attempts'));
  const residual = detail.inspectorSections.find(s => s.title === 'Unmodeled protocol fields');
  assert.deepEqual(residual.value.internal_chat_message_metadata_passthrough, { additional_field: 'keep this' });
  assert.equal(residual.value.output, 'search body');
  assert.equal(owner.rawRefs.length, 1);
  const raw = session.rawEvents.find(row => row.rawId === owner.rawRefs[0].rawId);
  const exact = await codex.readIndexedCodexRawRecord(index, session, raw);
  assert.equal(exact.raw, JSON.stringify(receipt));
});

test('partial or malformed persisted inventory never becomes a phantom tool or outcome', async t => {
  const fixture = await makeFixture(t);
  const extra = {
    type: 'response_item',
    payload: {
      type: 'function_call', call_id: 'malformed-call', name: 'fixture_malformed', arguments: '{}',
    },
  };
  const output = {
    type: 'response_item',
    payload: {
      type: 'function_call_output', call_id: 'malformed-call', output: 'malformed',
      internal_chat_message_metadata_passthrough: {
        executed_tool_calls: [{ arguments: {} }, { name: 'missing_arguments' }],
        tool_calls_complete: true,
      },
    },
  };
  await fs.appendFile(fixture.file, `${JSON.stringify({ timestamp: '2026-11-26T00:01:00.000Z', ...extra })}\n${JSON.stringify({ timestamp: '2026-11-26T00:01:01.000Z', ...output })}\n`);
  const index = await codex.buildSourceBackedIndex(fixture.options);
  const indexed = index.sessionsById.get(fixture.thread);
  const session = await materializeSessionForIndex(index, indexed);
  const malformed = session.logicalEvents.find((event) => event.toolName === 'fixture_malformed');
  assert.ok(malformed);
  assert.equal(malformed.status, 'completed');
  assert.equal(session.counts.toolCalls, 3);
  const detail = await codex.buildHydratedEventDetail(index, session, malformed.id, 'main');
  const inventory = detail.inspectorSections.find((section) => section.type === 'tool_attempts');
  assert.ok(inventory);
  assert.deepEqual(inventory.groups[0].calls, []);
  const readable = inventory;
  assert.ok(readable);
  assert.equal(readable.groups[0].shownCount, 0);
  assert.equal(readable.groups[0].recordedCount, 2);
  assert.equal(readable.groups[0].invalidEntries, 2);
  assert.equal(readable.groups[0].listCompleteness, 'partial');
  const chineseDetail = await codex.buildHydratedEventDetail(index, session, malformed.id, 'main', { locale: 'zh-CN' });
  const chineseReadable = chineseDetail.inspectorSections.find((section) => section.type === 'tool_attempts');
  assert.ok(chineseReadable);
  assert.equal(chineseReadable.title, '工具尝试');
  assert.equal(chineseReadable.groups[0].invalidEntries, 2);
  await disposeIndexResources(index);
});

async function verifyAttemptDisplayBudget(t, largeValue) {
  const fixture = await makeFixture(t);
  fixture.rows[4].payload.internal_chat_message_metadata_passthrough = {
    cell_id: 'exec-call',
    executed_tool_calls: Array.from({ length: 12 }, (_, index) => ({
      name: `bounded_attempt_${index}`,
      arguments: largeValue,
      tool_result_metadata: largeValue,
    })),
    tool_calls_complete: true,
  };
  await fs.writeFile(fixture.file, `${fixture.rows.map(JSON.stringify).join('\n')}\n`, 'utf8');
  const index = await codex.buildSourceBackedIndex(fixture.options);
  t.after(() => disposeIndexResources(index));
  const indexed = index.sessionsById.get(fixture.thread);
  const session = await materializeSessionForIndex(index, indexed);
  const operation = session.logicalEvents.find((event) => event.kind === 'code_mode_operation');
  const originalPhases = operation.codeModeOperation.phases;
  operation.codeModeOperation.phases = Array.from({ length: 8 }, () => ({
    ...originalPhases[0],
    kind: 'exec',
    callId: originalPhases[0].callId,
    outputRef: originalPhases[0].outputRef,
  }));
  try {
    const detail = await buildEventDetailForSession(index, session, operation.id, 'main');
    const attempts = detail.timelineSections.find((section) => section.type === 'tool_attempts');
    assert.ok(attempts);
    assert.equal(attempts.groups.length, 8);
    assert.ok(attempts.omittedCalls > 0);
    const displayed = attempts.groups.reduce((total, group) => total + group.calls.length, 0);
    assert.equal(displayed + attempts.omittedCalls, 96);
    assert.ok(attempts.groups.every((group) => group.shownCount === 12));
  } finally {
    operation.codeModeOperation.phases = originalPhases;
  }
}

test('adapter detail bounds nested containers and strings across recorded attempts', async t => {
  const fields = Object.fromEntries(Array.from({ length: 4 }, (_, index) => [String(index + 1), 'x'.repeat(900)]));
  const nested = Array.from({ length: 12 }, () => Array.from({ length: 12 }, () => ({})));
  await verifyAttemptDisplayBudget(t, { ...fields, nested });
});

test('adapter detail bounds long JSON keys across recorded attempts', async t => {
  const longKeys = Object.fromEntries(Array.from({ length: 4 }, (_, index) => [String(index) + 'k'.repeat(900), 0]));
  await verifyAttemptDisplayBudget(t, longKeys);
});

test('History CLI result read exposes the concise attempt list', async t => {
  const fixture = await makeFixture(t);
  const endpoint = await startHistoryFixture(t, fixture);
  const search = await requestHistory(endpoint, 'search', { query: 'fixture_direct', presentation: 'full' });
  assert.equal(search.items.length, 1);
  const read = await requestHistory(endpoint, 'read', {
    refs: [search.items[0].ref], parts: ['result'], textFormat: 'text', presentation: 'full',
  });
  assert.equal(read.items.length, 1);
  const text = read.items[0].parts.map((part) => part.text || '').join('\n');
  assert.match(text, /Tool attempts/u);
  assert.match(text, /duplicate_tool/u);
  assert.match(text, /Arguments:/u);
  assert.match(text, /No separate result was recorded/u);
  assert.doesNotMatch(text, /cellId|rawId|inventoryCompleteness/u);
  const direct = await requestHistory(endpoint, 'search', { query: 'direct fixture result', presentation: 'full' });
  assert.equal(direct.items.length, 1);
  const receipt = await requestHistory(endpoint, 'read', {
    refs: [direct.items[0].ref], parts: ['result'], textFormat: 'text', presentation: 'full',
  });
  const receiptText = receipt.items[0].parts.map(part => part.text || '').join('\n');
  assert.match(receiptText, /Result evidence: resource_link, resource_link/u);
  assert.match(receiptText, /failed_capture\nArguments: \{\}\nNo separately attributable result evidence/u);
  assert.match(receiptText, /scan  rows\nArguments: \{\}\nResult metadata omitted by the recorded size limit\./u);
  assert.match(receiptText, /empty_snapshot\nArguments: \{\}\nResult evidence recorded\.\nResult metadata recorded\./u);
  assert.doesNotMatch(receiptText, /parse_failed/u);
});

test('native custom patch and JS receipts, plus ToolSearchOutput, keep inventory on their owning details', async t => {
  const fixture = await makeFixture(t);
  const extraRows = [
    { type: 'response_item', payload: {
      type: 'custom_tool_call', call_id: 'native-patch', name: 'apply_patch',
      input: '*** Begin Patch\n*** Add File: inventory-fixture.txt\n+patch body\n*** End Patch',
    } },
    { type: 'response_item', payload: {
      type: 'custom_tool_call_output', call_id: 'native-patch', output: 'native_patch_receipt',
      internal_chat_message_metadata_passthrough: {
        executed_tool_calls: [
          { name: 'patch_inner', arguments: { path: 'inventory-fixture.txt' } },
          { name: 'patch_inner', arguments: { path: 'inventory-fixture-2.txt' }, tool_result_sources: [{ type: 'file', id: 'fixture-2' }] },
        ],
        tool_calls_complete: true,
      },
    } },
    { type: 'response_item', payload: {
      type: 'custom_tool_call', call_id: 'native-js', name: 'js_repl', input: 'text("native js fixture");',
    } },
    { type: 'response_item', payload: {
      type: 'custom_tool_call_output', call_id: 'native-js', output: 'native_js_receipt',
      internal_chat_message_metadata_passthrough: {
        executed_tool_calls: [{ name: 'js_inner', arguments: { value: 1 } }],
        tool_calls_complete: true,
      },
    } },
    { type: 'response_item', payload: {
      type: 'tool_search_output', call_id: 'search-output', output: 'tool_search_fixture', tools: [],
      internal_chat_message_metadata_passthrough: {
        executed_tool_calls: [{ name: 'searched_inner', arguments: { query: 'fixture' } }],
        tool_calls_complete: true,
      },
    } },
  ].map((record, index) => ({ timestamp: `2026-11-26T00:02:0${index}.000Z`, ...record }));
  await fs.appendFile(fixture.file, `${extraRows.map(JSON.stringify).join('\n')}\n`, 'utf8');

  const index = await codex.buildSourceBackedIndex(fixture.options);
  t.after(() => disposeIndexResources(index));
  const session = await materializeSessionForIndex(index, index.sessionsById.get(fixture.thread));
  const mainCount = session.logicalEvents.filter((event) => event.layer === 'main').length;
  const patch = session.logicalEvents.find((event) => event.kind === 'patch' && event.toolName === 'apply_patch');
  const js = session.logicalEvents.find((event) => event.kind === 'js_repl' && event.toolName === 'js_repl');
  const protocol = session.logicalEvents.find((event) => event.kind === 'protocol' && event.subtype === 'tool_search_output');
  assert.ok(patch);
  assert.ok(js);
  assert.ok(protocol);
  assert.equal(session.logicalEvents.some((event) => event.kind === 'other_tool_call' && event.toolName === 'searched_inner'), false);

  const detail = async (event, options = {}) => codex.buildHydratedEventDetail(
    index, session, event.id, event.layer || 'main', options,
  );
  const patchDetail = await detail(patch);
  const jsDetail = await detail(js);
  const protocolDetail = await detail(protocol);
  for (const [name, current, expectedTool] of [
    ['patch', patchDetail, 'patch_inner'], ['js', jsDetail, 'js_inner'], ['protocol', protocolDetail, 'searched_inner'],
  ]) {
    const attempts = current.inspectorSections.filter((section) => section.type === 'tool_attempts');
    assert.equal(attempts.length, 1, name);
    assert.ok(attempts[0].groups[0].calls.some((call) => call.name === expectedTool), name);
    assert.equal(attempts[0].groups[0].shownCount, expectedTool === 'patch_inner' ? 2 : 1, name);
    assert.equal(current.timelineSections.filter((section) => section.type === 'tool_attempts').length, 0, name);
  }
  assert.ok(patchDetail.timelineSections.some((section) => section.title === 'Patch' || section.type === 'diff'));
  assert.ok(jsDetail.timelineSections.some((section) => section.title === 'JavaScript' || section.type === 'code'));
  assert.equal(session.logicalEvents.filter((event) => event.layer === 'main').length, mainCount);

  const chinesePatch = await detail(patch, { locale: 'zh-CN' });
  const chineseAttempted = chinesePatch.inspectorSections.find((section) => section.type === 'tool_attempts');
  assert.ok(chineseAttempted);
  assert.equal(chineseAttempted.title, '工具尝试');
  assert.equal(chineseAttempted.groups[0].calls[0].argumentCompleteness, 'complete');

  const patchOutputRaw = session.rawEvents.find((raw) => raw.callId === 'native-patch' && raw.payloadType === 'custom_tool_call_output');
  const searchOutputRaw = session.rawEvents.find((raw) => raw.callId === 'search-output' && raw.payloadType === 'tool_search_output');
  assert.ok(patchOutputRaw);
  assert.ok(searchOutputRaw);
  const patchRawDetail = await codex.buildHydratedEventDetail(index, session, patchOutputRaw.rawId, 'raw');
  const searchRawDetail = await codex.buildHydratedEventDetail(index, session, searchOutputRaw.rawId, 'raw');
  assert.equal(patchRawDetail.inspectorSections.filter((section) => section.type === 'tool_attempts').length, 1);
  assert.equal(searchRawDetail.inspectorSections.filter((section) => section.type === 'tool_attempts').length, 1);

  const endpoint = await startHistoryFixture(t, fixture);
  for (const query of ['native_patch_receipt', 'native_js_receipt']) {
    const search = await requestHistory(endpoint, 'search', { query, presentation: 'full' });
    assert.equal(search.items.length, 1, query);
    const read = await requestHistory(endpoint, 'read', {
      refs: [search.items[0].ref], parts: ['result'], textFormat: 'text', presentation: 'full',
    });
    const text = read.items[0].parts.map((part) => part.text || '').join('\n');
    assert.match(text, /Tool attempts/u, query);
    assert.match(text, /inner/u, query);
    assert.doesNotMatch(text, /cellId|rawId|inventoryCompleteness/u, query);
  }
});
