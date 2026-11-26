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
const { materializeSessionForIndex } = require('../src/source-adapters');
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
            tool_result_sources: [{ type: 'resource_link', id: 'resource-1' }],
            tool_result_metadata: { isError: false, detail: 'recorded only' },
          },
          { name: 'duplicate_tool', arguments: { query: 'second invocation' } },
          { name: 'argument_truncated', arguments: {
            _codex_executed_tool_call_truncated: { original_bytes: 9000, max_bytes: 4000 },
          } },
          { name: 'empty_result', arguments: {}, tool_result_sources: [], tool_result_metadata: null },
          { name: 'null_result', arguments: {}, tool_result_sources: null, tool_result_metadata: null },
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
    const inventory = detail.inspectorSections.find((section) => section.title === 'Recorded tool attempts');
    assert.ok(inventory, mode);
    const readable = detail.inspectorSections.find((section) => section.title === 'Attempted tools');
    assert.ok(readable, mode);
    assert.equal(readable.purpose, 'result', mode);
    assert.ok(readable.entries.some((entry) => entry.key === '2. truncated_tool'
      && /arguments limited to 4000 bytes \(original 9000 bytes\)/u.test(entry.value)), mode);
    assert.ok(readable.entries.some((entry) => entry.key === '1. duplicate_tool'
      && /no separately attributable result evidence/u.test(entry.value)), mode);
    if (mode === 'resident') {
      const html = renderInspectorSections([readable, inventory]);
      assert.match(html, /Attempted tools/u, mode);
      assert.match(html, /arguments limited to 4000 bytes/u, mode);
      assert.match(html, /no separately attributable result evidence/u, mode);
      assert.ok(html.indexOf('Attempted tools') < html.indexOf('Recorded tool attempts'), mode);
    }
    assert.equal(inventory.value.outputs.length, 2, mode);
    assert.equal(inventory.value.outputs[0].inventoryCompleteness, 'partial', mode);
    assert.equal(inventory.value.outputs[0].calls.length, 5, mode);
    assert.deepEqual(inventory.value.outputs[0].calls.map((call) => call.name), [
      'duplicate_tool', 'truncated_tool', 'escaped_marker_tool', 'partial_name', 'omitted_tail',
    ], mode);
    assert.equal(inventory.value.outputs[0].listCompleteness, 'partial', mode);
    assert.equal(inventory.value.outputs[0].nameCompleteness, 'partial', mode);
    assert.equal(inventory.value.outputs[0].calls[0].argumentCompleteness, 'complete', mode);
    assert.equal(inventory.value.outputs[0].calls[1].argumentCompleteness, 'truncated', mode);
    assert.deepEqual(inventory.value.outputs[0].calls[1].arguments, {
      originalBytes: 9000, maxBytes: 4000,
    });
    assert.equal(inventory.value.outputs[0].calls[2].argumentCompleteness, 'complete', mode);
    assert.deepEqual(inventory.value.outputs[0].calls[2].arguments, {
      _codex_executed_tool_call_raw: {
        _codex_executed_tool_call_truncated: { original_bytes: 7, max_bytes: 4 },
      },
    });
    assert.equal(inventory.value.outputs[0].calls[3].nameCompleteness, 'truncated', mode);
    assert.equal(inventory.value.outputs[0].calls[3].argumentCompleteness, 'truncated', mode);
    assert.equal(inventory.value.outputs[0].calls[4].argumentCompleteness, 'truncated', mode);
    assert.equal(inventory.value.outputs[0].calls[4].arguments.omittedCalls, 2, mode);
    assert.equal(inventory.value.outputs[0].hostOmittedCalls, 2, mode);
    assert.ok(readable.entries.some((entry) => entry.key === '5. omitted_tail'
      && /arguments omitted under whole-list limit \(100 bytes; original 2 bytes\).*2 attempts omitted by recorded limit/u.test(entry.value)), mode);
    assert.deepEqual(inventory.value.outputs[1].calls, [], mode);
    assert.equal(inventory.value.outputs[1].inventoryCompleteness, 'complete', mode);
    assert.equal(detail.timelineSections.some((section) => section.title === 'Recorded tool attempts'), false, mode);
    assert.equal(detail.timelineSections.some((section) => section.title === 'Attempted tools'), false, mode);
    assert.equal(chinese.inspectorSections.some((section) => section.title === '已记录的工具尝试'), true, mode);
    const chineseReadable = chinese.inspectorSections.find((section) => section.title === '尝试的工具');
    assert.ok(chineseReadable, mode);
    assert.ok(chineseReadable.entries.some((entry) => /参数限于 4000 字节/u.test(entry.value)), mode);
    assert.ok(chineseReadable.entries.some((entry) => /没有可单独归属的结果证据/u.test(entry.value)), mode);

    const directDetail = mode === 'resident'
      ? codex.buildEventDetail(session, direct.id, 'main')
      : await codex.buildHydratedEventDetail(index, session, direct.id, 'main');
    const directInventory = directDetail.inspectorSections.find((section) => section.title === 'Recorded tool attempts');
    assert.ok(directInventory, mode);
    assert.equal(directInventory.value.inventoryCompleteness, 'complete', mode);
    assert.deepEqual(directInventory.value.calls.map((call) => call.name), [
      'duplicate_tool', 'duplicate_tool', 'argument_truncated', 'empty_result', 'null_result',
    ], mode);
    assert.equal(directInventory.value.listCompleteness, 'complete', mode);
    assert.equal(directInventory.value.nameCompleteness, 'complete', mode);
    assert.equal(directInventory.value.calls[2].argumentCompleteness, 'truncated', mode);
    assert.equal(directInventory.value.calls[0].result.sources[0].id, 'resource-1', mode);
    assert.equal(directInventory.value.calls[0].result.metadata.isError, false, mode);
    assert.equal(Object.hasOwn(directInventory.value.calls[3], 'result'), false, mode);
    assert.equal(Object.hasOwn(directInventory.value.calls[4], 'result'), false, mode);
    assert.equal(JSON.stringify(directInventory).includes('SECRET'), false, mode);
    assert.equal(JSON.stringify(detail).includes('phantom_from_prompt'), false, mode);

    const raw = session.rawEvents.find((candidate) => candidate.source.line === 5);
    assert.ok(raw, mode);
    const rawDetail = mode === 'resident'
      ? codex.buildEventDetail(session, raw.rawId, 'raw')
      : await codex.buildHydratedEventDetail(index, session, raw.rawId, 'raw');
    const rawInventory = rawDetail.inspectorSections.find((section) => section.title === 'Recorded tool attempts');
    assert.ok(rawInventory, mode);
    assert.equal(rawInventory.value.outputs ? rawInventory.value.outputs.length : 1, 1, mode);
    assert.ok(rawDetail.inspectorSections.some((section) => section.title === 'Attempted tools'), mode);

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
      const gappedReadable = gappedDetail.inspectorSections.find((section) => section.title === 'Attempted tools');
      assert.ok(gappedReadable, mode);
      assert.equal(gappedReadable.entries.some((entry) => entry.key === 'Wait output 1'), false, mode);
      assert.ok(gappedReadable.entries.some((entry) => entry.key === 'Wait output 2'), mode);

      operation.codeModeOperation.phases = Array.from({ length: 258 }, (_, phaseIndex) => ({
        ...originalPhases[0],
        kind: phaseIndex === 0 ? 'exec' : 'wait',
        callId: `uninspected-phase-${phaseIndex}`,
        outputRef: phaseIndex === 0 ? originalPhases[0].outputRef : null,
      }));
      const boundedDetail = mode === 'resident'
        ? codex.buildEventDetail(session, operation.id, 'main')
        : await codex.buildHydratedEventDetail(index, session, operation.id, 'main');
      const boundedInventory = boundedDetail.inspectorSections.find((section) => section.title === 'Recorded tool attempts');
      assert.ok(boundedInventory, mode);
      assert.equal(boundedInventory.value.outputs.length, 1, mode);
      assert.equal(Object.hasOwn(boundedInventory.value, 'outputsOmitted'), false, mode);
      const boundedReadable = boundedDetail.inspectorSections.find((section) => section.title === 'Attempted tools');
      assert.ok(boundedReadable, mode);
      assert.doesNotMatch(boundedReadable.entries.map((entry) => `${entry.key}: ${entry.value}`).join(' | '), /Recorded outputs omitted/u, mode);

      operation.codeModeOperation.phases = Array.from({ length: 17 }, (_, phaseIndex) => ({
        ...originalPhases[0],
        kind: 'exec',
        callId: `bounded-output-${phaseIndex}`,
        outputRef: originalPhases[0].outputRef,
      }));
      const dualBoundDetail = mode === 'resident'
        ? codex.buildEventDetail(session, operation.id, 'main')
        : await codex.buildHydratedEventDetail(index, session, operation.id, 'main');
      const dualBoundReadable = dualBoundDetail.inspectorSections.find((section) => section.title === 'Attempted tools');
      assert.ok(dualBoundReadable, mode);
      const dualBoundText = dualBoundReadable.entries.map((entry) => `${entry.key}: ${entry.value}`).join(' | ');
      assert.match(dualBoundText, /Detail display limit/u, mode);
      assert.match(dualBoundText, /1 recorded output omitted/u, mode);
      assert.match(dualBoundText, /1 recorded attempt omitted/u, mode);
      assert.doesNotMatch(dualBoundText, /\{count\}/u, mode);
      operation.codeModeOperation.phases = operation.codeModeOperation.phases.slice(0, 16);
      for (const [locale, title, key, value] of [
        ['en', 'Attempted tools', 'Detail display limit', '1 recorded attempt omitted'],
        ['zh-CN', '尝试的工具', '详情显示上限', '已省略 1 个已记录尝试'],
      ]) {
        const attemptsOnly = mode === 'resident'
          ? codex.buildEventDetail(session, operation.id, 'main', { locale })
          : await codex.buildHydratedEventDetail(index, session, operation.id, 'main', { locale });
        const footer = attemptsOnly.inspectorSections.find((section) => section.title === title).entries.at(-1);
        assert.deepEqual(footer, { key, value }, mode);
      }
    } finally {
      operation.codeModeOperation.phases = originalPhases;
    }
  }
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
  const inventory = detail.inspectorSections.find((section) => section.title === 'Recorded tool attempts');
  assert.ok(inventory);
  assert.deepEqual(inventory.value.calls, []);
  const readable = detail.inspectorSections.find((section) => section.title === 'Attempted tools');
  assert.ok(readable);
  const readableText = readable.entries.map((entry) => `${entry.key}: ${entry.value}`).join(' | ');
  assert.match(readableText, /no valid attempts confirmed.*2 recorded entries.*2 malformed attempts omitted/u);
  assert.doesNotMatch(readableText, /2 recorded attempts/u);
  const chineseDetail = await codex.buildHydratedEventDetail(index, session, malformed.id, 'main', { locale: 'zh-CN' });
  const chineseReadable = chineseDetail.inspectorSections.find((section) => section.title === '尝试的工具');
  assert.ok(chineseReadable);
  const chineseReadableText = chineseReadable.entries.map((entry) => `${entry.key}: ${entry.value}`).join(' | ');
  assert.match(chineseReadableText, /未确认有效尝试.*已记录 2 条条目.*已省略 2 个格式错误的尝试/u);
  assert.doesNotMatch(chineseReadableText, /已记录 2 次尝试/u);
  await disposeIndexResources(index);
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
  assert.match(text, /Attempted tools/u);
  assert.match(text, /duplicate_tool/u);
  assert.match(text, /arguments recorded/u);
  assert.match(text, /no separately attributable result evidence/u);
  assert.doesNotMatch(text, /cellId|rawId|inventoryCompleteness/u);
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
    const readable = current.inspectorSections.filter((section) => section.title === 'Attempted tools');
    const rawInventory = current.inspectorSections.filter((section) => section.title === 'Recorded tool attempts');
    assert.equal(readable.length, 1, name);
    assert.equal(rawInventory.length, 1, name);
    const readableText = readable[0].entries.map((entry) => `${entry.key}: ${entry.value}`).join(' | ');
    assert.match(readableText, new RegExp(expectedTool, 'u'), name);
    assert.match(readableText, expectedTool === 'patch_inner' ? /2 valid attempts/u : /1 valid attempt/u, name);
    assert.doesNotMatch(readableText, /1 valid attempts/u, name);
  }
  assert.ok(patchDetail.timelineSections.some((section) => section.title === 'Patch' || section.type === 'diff'));
  assert.ok(jsDetail.timelineSections.some((section) => section.title === 'JavaScript' || section.type === 'code'));
  assert.equal(session.logicalEvents.filter((event) => event.layer === 'main').length, mainCount);

  const chinesePatch = await detail(patch, { locale: 'zh-CN' });
  const chineseAttempted = chinesePatch.inspectorSections.find((section) => section.title === '尝试的工具');
  assert.ok(chineseAttempted);
  assert.match(chineseAttempted.entries.map((entry) => `${entry.key}: ${entry.value}`).join(' | '), /已记录参数/u);

  const patchOutputRaw = session.rawEvents.find((raw) => raw.callId === 'native-patch' && raw.payloadType === 'custom_tool_call_output');
  const searchOutputRaw = session.rawEvents.find((raw) => raw.callId === 'search-output' && raw.payloadType === 'tool_search_output');
  assert.ok(patchOutputRaw);
  assert.ok(searchOutputRaw);
  const patchRawDetail = await codex.buildHydratedEventDetail(index, session, patchOutputRaw.rawId, 'raw');
  const searchRawDetail = await codex.buildHydratedEventDetail(index, session, searchOutputRaw.rawId, 'raw');
  assert.equal(patchRawDetail.inspectorSections.filter((section) => section.title === 'Recorded tool attempts').length, 1);
  assert.equal(searchRawDetail.inspectorSections.filter((section) => section.title === 'Recorded tool attempts').length, 1);

  const endpoint = await startHistoryFixture(t, fixture);
  for (const query of ['native_patch_receipt', 'native_js_receipt']) {
    const search = await requestHistory(endpoint, 'search', { query, presentation: 'full' });
    assert.equal(search.items.length, 1, query);
    const read = await requestHistory(endpoint, 'read', {
      refs: [search.items[0].ref], parts: ['result'], textFormat: 'text', presentation: 'full',
    });
    const text = read.items[0].parts.map((part) => part.text || '').join('\n');
    assert.match(text, /Attempted tools/u, query);
    assert.match(text, /inner/u, query);
    assert.doesNotMatch(text, /cellId|rawId|inventoryCompleteness/u, query);
  }
});
