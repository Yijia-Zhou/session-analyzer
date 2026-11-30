'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const codex = require('../src/codex');
const { buildEventDetailForSession, materializeSessionForIndex } = require('../src/source-adapters');
const { disposeIndexResources } = require('../src/index-resources');
const { createHistoryService } = require('./helpers/full-history-service');
const { renderInspectorSections } = require('../src/browser/renderers');
const { DEFAULT_STRUCTURE_LIMITS } = require('../src/shared/logical-detail-contract');

const thread = 'eeeeeeee-0000-4000-8000-aaaaaaaaaa01';
const directResult = 'direct budget fixture result';

async function openReceipt(t, payloads) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-attempt-budget-'));
  const root = path.join(home, 'repo');
  const directory = path.join(home, 'sessions');
  const records = [{ type: 'session_meta', payload: { id: thread, cwd: root } },
    ...payloads.map(payload => ({ type: 'response_item', payload }))];
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, `rollout-${thread}.jsonl`), records.map(JSON.stringify).join('\n') + '\n');
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const index = await codex.buildSourceBackedIndex({ codexHome: home, repoRoot: root });
  t.after(() => disposeIndexResources(index));
  const session = await materializeSessionForIndex(index, index.sessionsById.get(thread));
  const event = session.logicalEvents.find(e => e.toolName === 'budget_fixture' || e.kind === 'code_mode_operation'
    || e.subtype === 'tool_search_output');
  return {
    detail: () => buildEventDetailForSession(index, session, event.id, event.layer),
    raw: () => codex.readIndexedCodexRawRecord(index, session,
      session.rawEvents.find(raw => raw.rawId === event.rawRefs.at(-1).rawId)),
    root, home,
  };
}

function withAttempts(calls) {
  return { internal_chat_message_metadata_passthrough: { executed_tool_calls: calls, tool_calls_complete: true } };
}

function denseRequest(size) {
  const rows = Array.from({ length: 5 }, (_, i) =>
    Array.from({ length: Math.floor((size + i) / 5) }, () => ({})));
  return { rows };
}

function directReceipt(request, metadata = {}) {
  return [
    { type: 'function_call', call_id: 'direct', name: 'budget_fixture', arguments: JSON.stringify(request) },
    { type: 'function_call_output', call_id: 'direct', output: directResult, ...metadata },
  ];
}

test('direct Main Detail and History retain the original request and report whole attempts within the DTO node limit', async t => {
  const request = denseRequest(15_500);
  const original = await (await openReceipt(t, directReceipt(request))).detail();
  const requestSection = detail => detail.inspectorSections.find(section => section.title === 'Request');
  assert.deepEqual(requestSection(original).value, request);

  const nested = Array.from({ length: 10 }, () => Array.from({ length: 10 }, () => ({})));
  const calls = Array.from({ length: 32 }, (_, i) => ({
    name: `tool_${i}`, arguments: nested, tool_result_metadata: nested,
  }));
  const fixture = await openReceipt(t, directReceipt(request, withAttempts(calls)));
  const detail = await fixture.detail();
  assert.deepEqual(requestSection(detail), requestSection(original));
  const attempts = detail.inspectorSections.find(section => section.type === 'tool_attempts');
  const shown = attempts.groups[0].calls;
  assert.ok(shown.length > 0 && shown.length < calls.length);
  assert.equal(shown.length + attempts.omittedCalls, calls.length);
  for (const [i, call] of shown.entries()) {
    assert.equal(call.name, calls[i].name);
    assert.deepEqual(call.arguments, nested);
    assert.deepEqual(call.result.metadata, nested);
  }
  const service = await createHistoryService({ source: 'codex', repo: fixture.root, codexHome: fixture.home });
  t.after(() => service.close());
  const search = await service.execute('search', { query: directResult });
  assert.equal(search.items.length, 1);
  const read = await service.execute('read', {
    refs: [search.items[0].ref], parts: ['result'], textFormat: 'text', length: 100000, maxBytes: 200000,
  });
  const text = read.items[0].parts[0].text;
  assert.ok(text.includes(directResult));
  assert.ok(text.includes(`Recorded attempts omitted: ${attempts.omittedCalls}`));
});

test('the smallest representable omission preserves a full request and its Raw receipt', async t => {
  const original = await (await openReceipt(t, directReceipt(denseRequest(5)))).detail();
  function nodes(value) {
    return value && typeof value === 'object' ? 1 + Object.values(value).reduce((sum, v) => sum + nodes(v), 0) : 0;
  }
  const fixedNodes = nodes(original) - 5;
  const calls = [{ name: 'fixture_attempt', arguments: {} }];
  for (const spare of [6, 2, 0]) {
    const request = denseRequest(DEFAULT_STRUCTURE_LIMITS.maxNodes - fixedNodes - spare);
    const fixture = await openReceipt(t, directReceipt(request, withAttempts(calls)));
    const detail = await fixture.detail();
    const attempts = detail.inspectorSections.find(s => s.type === 'tool_attempts');
    if (spare === 6) {
      assert.equal(attempts.groups[0].calls[0].name, calls[0].name);
      assert.equal(attempts.omittedCalls, undefined);
    } else if (spare === 2) {
      assert.deepEqual(attempts.groups, []);
      assert.equal(attempts.omittedCalls, 1);
      assert.equal(attempts.omittedOutputs, 1);
      assert.doesNotMatch(renderInspectorSections([attempts]), /<h4>[^<]* · 0<\/h4>/u);
    } else {
      assert.equal(attempts, undefined);
    }
    assert.deepEqual(detail.inspectorSections.find(s => s.title === 'Request').value, request);
    const record = JSON.parse((await fixture.raw()).raw);
    assert.deepEqual(record.payload.internal_chat_message_metadata_passthrough.executed_tool_calls, calls);
  }
});

test('Protocol Detail reserves its full residual body before allocating the attempt string budget', async t => {
  const values = Array.from({ length: 6 }, (_, i) => `${i}${'a'.repeat(76_000)} tail ${i}`);
  // The DTO preserves string-valued schema tokens. Objects and arrays under
  // the same keys still charge their ordinary descendant strings.
  const body = { type: values.slice(0, 3), purpose: { texts: values.slice(3) },
    tokens: { type: 's'.repeat(2_000), purpose: 's'.repeat(2_000) } };
  const protocol = metadata => [{ type: 'tool_search_output', call_id: 'search', output: 'protocol budget fixture',
    tools: [], body, ...metadata }];
  const residual = detail => detail.inspectorSections.find(section => section.type === 'raw_json').value;
  const original = await (await openReceipt(t, protocol({}))).detail();
  assert.deepEqual(residual(original).body, body);
  const strings = Array(4).fill('z'.repeat(900));
  const calls = Array.from({ length: 32 }, (_, i) => ({
    name: `tool_${i}`, arguments: strings, tool_result_metadata: strings,
  }));
  const detail = await (await openReceipt(t, protocol(withAttempts(calls)))).detail();
  const attempts = detail.inspectorSections.find(section => section.type === 'tool_attempts');
  assert.deepEqual(residual(detail), residual(original));
  const shown = attempts.groups[0].calls;
  assert.equal(shown.length, 6);
  assert.equal(shown.length + attempts.omittedCalls, calls.length);
  for (const [i, call] of shown.entries()) {
    assert.equal(call.name, calls[i].name);
    assert.deepEqual(call.arguments, strings);
    assert.deepEqual(call.result.metadata, strings);
  }
});

test('Code Mode keeps trace and final output and counts each omitted call once across both display limits', async t => {
  const phases = 6;
  const args = Array(4).fill('z'.repeat(900));
  const calls = Array.from({ length: 32 }, (_, i) => ({ name: `tool_${i}`, arguments: args, tool_result_metadata: args }));
  function operation(includeInventory) {
    const records = [];
    for (let i = 0; i < phases; i++) {
      const call_id = i === 0 ? 'exec-call' : `wait-${i}`;
      const request = i === 0 ? { type: 'custom_tool_call', name: 'exec', input: 'text("fixture");' }
        : { type: 'function_call', name: 'wait', arguments: JSON.stringify({ cell_id: '7' }) };
      records.push({ ...request, call_id, turn_id: 'turn-1' });
      const completed = i === phases - 1;
      const envelope = completed ? 'Script completed\nOutput:' : 'Script running with cell ID 7\nLive output:';
      records.push({ type: request.type + '_output', call_id, turn_id: 'turn-1',
        output: `${envelope}\n${'a'.repeat(76_000)} trace tail ${i}`,
        ...(includeInventory ? { internal_chat_message_metadata_passthrough: {
          cell_id: 'exec-call', executed_tool_calls: calls, tool_calls_complete: completed,
        } } : {}),
      });
    }
    return records;
  }
  const original = await (await openReceipt(t, operation(false))).detail();
  const detail = await (await openReceipt(t, operation(true))).detail();
  const trace = d => d.inspectorSections.find(section => section.type === 'code_mode_trace');
  assert.equal(trace(original).phases.length, phases);
  assert.deepEqual(trace(detail), trace(original));
  assert.deepEqual(detail.timelineSections.filter(s => s.type !== 'tool_attempts'), original.timelineSections);
  const attempts = detail.timelineSections.find(s => s.type === 'tool_attempts');
  assert.equal(attempts.groups.length, phases);
  const shown = attempts.groups.flatMap(group => group.calls);
  assert.ok(shown.length > 0 && shown.length < calls.length);
  assert.equal(shown.length + attempts.omittedCalls, calls.length * phases);
  assert.ok(attempts.groups.every(group => group.shownCount === calls.length));
  assert.deepEqual(shown.at(-1).result.metadata, args);
});
