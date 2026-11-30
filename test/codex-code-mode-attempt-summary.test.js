'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const codex = require('../src/codex');
const {
  MAX_CALLS,
  summarizeCodeModeToolAttempts,
} = require('../src/codex-code-mode-attempt-summary');
const { materializeSessionForIndex } = require('../src/source-adapters');
const { disposeIndexResources } = require('../src/index-resources');

function outputRaw(rawId, callId, metadata, payloadType = 'custom_tool_call_output') {
  return {
    rawId,
    callId,
    recordType: 'response_item',
    payloadType,
    parsed: {
      type: 'response_item',
      payload: {
        type: payloadType,
        call_id: callId,
        internal_chat_message_metadata_passthrough: metadata,
      },
    },
  };
}

function phase(kind, callId, rawId) {
  return { kind, callId, outputRef: { rawId } };
}

test('summary keeps operation-wide first-two name counts and separates uncertainty causes', () => {
  const rawById = new Map([
    ['exec-output', outputRaw('exec-output', 'exec', {
      cell_id: 'exec',
      executed_tool_calls: [
        { name: 'tool-a', arguments: { value: 'not retained' } },
        { name: 'tool-b', arguments: {} },
      ],
      tool_calls_complete: true,
    })],
    ['wait-output', outputRaw('wait-output', 'wait', {
      cell_id: 'exec',
      executed_tool_calls: [
        { name: 'tool-c', arguments: {} },
        { name: 'tool-d', arguments: {} },
        { name: 'tool-a', arguments: {} },
      ],
      tool_calls_complete: true,
    }, 'function_call_output')],
  ]);
  const summary = summarizeCodeModeToolAttempts({
    outerCallId: 'exec',
    phases: [phase('exec', 'exec', 'exec-output'), phase('wait', 'wait', 'wait-output')],
  }, rawById);
  assert.deepEqual(summary, {
    count: 5,
    partial: false,
    names: [{ name: 'tool-a', count: 2 }, { name: 'tool-b', count: 1 }],
  });
  assert.doesNotMatch(JSON.stringify(summary), /not retained/u);

  const capped = summarizeCodeModeToolAttempts({
    outerCallId: 'exec',
    phases: [phase('exec', 'exec', 'capped-output')],
  }, new Map([['capped-output', outputRaw('capped-output', 'exec', {
    cell_id: 'exec',
    executed_tool_calls: Array.from({ length: MAX_CALLS + 3 }, (_, index) => ({
      name: `tool-${index}`,
      arguments: {},
    })),
    tool_calls_complete: true,
  })]]));
  assert.equal(capped.count, MAX_CALLS);
  assert.equal(capped.partial, true);
  assert.equal(capped.capped, true);
  assert.equal(capped.invalid, undefined);
  assert.equal(capped.hostOmitted, undefined);
  assert.equal(capped.names.length, 2);

  const uncertain = summarizeCodeModeToolAttempts({
    outerCallId: 'exec',
    phases: [phase('exec', 'exec', 'uncertain-output')],
  }, new Map([['uncertain-output', outputRaw('uncertain-output', 'exec', {
    cell_id: 'exec',
    executed_tool_calls: [
      { name: 'confirmed', arguments: {} },
      { arguments: {} },
      { name: 'host-limited', arguments: {
        _codex_executed_tool_call_truncated: { original_bytes: 40, max_bytes: 20, omitted_calls: 4 },
      } },
    ],
    tool_calls_complete: false,
  })]]));
  assert.deepEqual(uncertain, {
    count: 2,
    partial: true,
    names: [{ name: 'confirmed', count: 1 }, { name: 'host-limited', count: 1 }],
    invalid: true,
    hostOmitted: true,
  });

  const empty = summarizeCodeModeToolAttempts({
    outerCallId: 'exec',
    phases: [phase('exec', 'exec', 'empty-output')],
  }, new Map([['empty-output', outputRaw('empty-output', 'exec', {
    cell_id: 'exec', executed_tool_calls: [], tool_calls_complete: true,
  })]]));
  assert.deepEqual(empty, { count: 0, partial: false, names: [] });

  const completeBatch = outputRaw('complete-batch', 'exec', {
    cell_id: 'exec',
    executed_tool_calls: [{ name: 'confirmed', arguments: {} }],
    tool_calls_complete: true,
  });
  const completeWithMissingOutput = summarizeCodeModeToolAttempts({
    outerCallId: 'exec',
    phases: [phase('exec', 'exec', 'complete-batch'), { kind: 'wait', callId: 'wait', outputRef: null }],
  }, new Map([['complete-batch', completeBatch]]));
  assert.deepEqual(completeWithMissingOutput, {
    count: 1, partial: true, names: [{ name: 'confirmed', count: 1 }],
  });

  const persistedWithoutInventory = outputRaw('persisted-without-inventory', 'wait', {
    cell_id: 'exec', executed_tool_calls: [], tool_calls_complete: false,
  }, 'function_call_output');
  const completeWithUnconfirmedOutput = summarizeCodeModeToolAttempts({
    outerCallId: 'exec',
    phases: [phase('wait', 'wait', 'persisted-without-inventory'), phase('exec', 'exec', 'complete-batch')],
  }, new Map([
    ['persisted-without-inventory', persistedWithoutInventory],
    ['complete-batch', completeBatch],
  ]));
  assert.equal(completeWithUnconfirmedOutput.partial, true);

  const foreignCellOutput = outputRaw('foreign-cell', 'wait', {
    cell_id: 'foreign-exec',
    executed_tool_calls: [{ name: 'foreign', arguments: {} }],
    tool_calls_complete: true,
  }, 'function_call_output');
  const completeWithForeignOutput = summarizeCodeModeToolAttempts({
    outerCallId: 'exec',
    phases: [phase('wait', 'wait', 'foreign-cell'), phase('exec', 'exec', 'complete-batch')],
  }, new Map([
    ['foreign-cell', foreignCellOutput],
    ['complete-batch', completeBatch],
  ]));
  assert.deepEqual(completeWithForeignOutput, {
    count: 1, partial: true, names: [{ name: 'confirmed', count: 1 }],
  });
  assert.equal(summarizeCodeModeToolAttempts({
    outerCallId: 'exec', phases: [{ kind: 'wait', callId: 'wait', outputRef: null }],
  }, new Map()), null);
  assert.equal(summarizeCodeModeToolAttempts({
    outerCallId: 'exec',
    phases: [phase('exec', 'exec', 'wrong-owner')],
  }, new Map([['wrong-owner', outputRaw('wrong-owner', 'exec', {
    cell_id: 'another-exec', executed_tool_calls: [], tool_calls_complete: true,
  })]])), null);
});

test('a cell-wide completion claim only covers owned deltas and preserves evidence gaps', () => {
  function summarize(delta, claim = {}, extraPhases = [], state = 'terminal') {
    const exec = phase('exec', 'exec', 'out');
    const wait = { ...phase('wait', 'wait', 'end'), observationState: state };
    const records = new Map([
      ['out', outputRaw('out', 'exec', { cell_id: 'exec', executed_tool_calls: [{ name: 'one', arguments: {} }], ...delta })],
      ['end', outputRaw('end', 'wait', { cell_id: 'exec', executed_tool_calls: [], tool_calls_complete: true, ...claim }, 'function_call_output')],
    ]);
    return summarizeCodeModeToolAttempts({ outerCallId: 'exec', phases: [exec, ...extraPhases, wait] }, records);
  }
  assert.equal(summarize({}).partial, false);
  assert.equal(summarize({ cell_id: undefined }).partial, true);
  assert.equal(summarize({}, { cell_id: undefined }).partial, true);
  assert.equal(summarize({}, { cell_id: 'other' }).partial, true);
  assert.equal(summarize({ tool_calls_complete: false }).partial, true);
  assert.equal(summarize({}, {}, [phase('wait', 'middle', 'missing')]).partial, true);
  assert.equal(summarize({}, {}, [], 'pending').partial, true);
  assert.equal(summarize({ executed_tool_calls: [{ arguments: {} }] }).invalid, true);
  assert.equal(summarize({ executed_tool_calls: [{ name: 'last', arguments: {
    _codex_executed_tool_call_truncated: { original_bytes: 10, max_bytes: 2, omitted_calls: 4 },
  } }] }).hostOmitted, true);
});

async function makeFixture(t, operationCount = 1) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-attempt-summary-'));
  const root = path.join(home, 'repo');
  const id = 'eeeeeeee-0172-4172-8172-eeeeeeeeeeee';
  const dir = path.join(home, 'sessions', '2026', '11', '29');
  await fs.mkdir(dir, { recursive: true });
  const records = [{
    type: 'session_meta',
    timestamp: '2026-11-29T00:00:00.000Z',
    payload: { id, cwd: root },
  }];
  for (let operation = 0; operation < operationCount; operation += 1) {
    const callId = `exec-${operation}`;
    records.push({
      type: 'response_item',
      timestamp: `2026-11-29T00:${String(operation % 60).padStart(2, '0')}:01.000Z`,
      payload: {
        type: 'custom_tool_call',
        name: 'exec',
        call_id: callId,
        input: 'const result = await tools.fixture_tool({ value: "source-only" }); text(result);',
      },
    });
    records.push({
      type: 'response_item',
      timestamp: `2026-11-29T00:${String(operation % 60).padStart(2, '0')}:02.000Z`,
      payload: {
        type: 'custom_tool_call_output',
        call_id: callId,
        output: `Script completed ${operation}`,
        internal_chat_message_metadata_passthrough: {
          cell_id: callId,
          executed_tool_calls: Array.from({ length: operationCount > 1 ? MAX_CALLS + 3 : 3 }, (_, index) => ({
            name: index % 2 === 0 ? 'fixture_tool' : 'fixture_other',
            arguments: { secret: `argument-${operation}-${index}` },
          })),
          tool_calls_complete: true,
        },
      },
    });
  }
  const file = path.join(dir, `rollout-${id}.jsonl`);
  await fs.writeFile(file, `${records.map(JSON.stringify).join('\n')}\n`, 'utf8');
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return { home, root, id, options: { repoRoot: root, codexHome: home } };
}

function timelineFor(index, session) {
  return codex.getTimeline(index, session, {
    layer: 'main', offset: 0, limit: 200, locale: 'en',
  });
}

test('cold and warm source-backed materialization expose the same compact Timeline fact', async (t) => {
  const fixture = await makeFixture(t);
  const indexes = [];
  t.after(async () => {
    for (const index of indexes.reverse()) await disposeIndexResources(index);
  });
  const cold = await codex.buildSourceBackedIndex(fixture.options);
  indexes.push(cold);
  const coldSession = await materializeSessionForIndex(cold, cold.sessionsById.get(fixture.id));
  const coldEvent = timelineFor(cold, coldSession).events.find((event) => event.kind === 'code_mode_operation');
  assert.deepEqual(coldEvent.presentationFacts.toolAttempts, {
    count: 3,
    partial: false,
    names: [{ name: 'fixture_tool', count: 2 }, { name: 'fixture_other', count: 1 }],
  });
  assert.doesNotMatch(JSON.stringify(coldSession.presentationIndexes), /argument-0-0|source-only/u);

  const warm = await codex.buildSourceBackedIndex({ ...fixture.options, previousIndex: cold });
  indexes.push(warm);
  const warmSession = await materializeSessionForIndex(warm, warm.sessionsById.get(fixture.id));
  const warmEvent = timelineFor(warm, warmSession).events.find((event) => event.kind === 'code_mode_operation');
  assert.deepEqual(warmEvent.presentationFacts.toolAttempts, coldEvent.presentationFacts.toolAttempts);
});

test('larger source keeps Timeline summaries bounded without per-card payload retention', async (t) => {
  const fixture = await makeFixture(t, 24);
  const index = await codex.buildSourceBackedIndex(fixture.options);
  t.after(() => disposeIndexResources(index));
  const session = await materializeSessionForIndex(index, index.sessionsById.get(fixture.id));
  const timeline = timelineFor(index, session);
  const operations = timeline.events.filter((event) => event.kind === 'code_mode_operation');
  assert.equal(operations.length, 24);
  assert.ok(operations.every((event) => event.presentationFacts?.toolAttempts?.count === MAX_CALLS));
  assert.ok(operations.every((event) => event.presentationFacts.toolAttempts.partial === true));
  assert.ok(operations.every((event) => event.presentationFacts.toolAttempts.capped === true));
  assert.ok(operations.every((event) => event.presentationFacts.toolAttempts.names.length === 2));
  assert.doesNotMatch(JSON.stringify(operations.map((event) => event.presentationFacts.toolAttempts)), /argument-\d+-\d+/u);
});
