'use strict';

// Run the real quiet worker against synthetic homes only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { zstdCompressSync } = require('node:zlib');
const { fixture, thread } = require('./audit-codex-0177-reader');
const { waitCellId } = require(path.resolve(process.env.AUDIT_READER || 'tmp/a177', 'src/codex-code-mode'));

function scan(t, makeRows, mode = 'reader') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'audit177-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'sessions');
  fs.mkdirSync(dir);
  const data = makeRows(home);
  const file = path.join(dir, 'rollout-' + thread + '.jsonl');
  if (Buffer.isBuffer(data)) fs.writeFileSync(file + '.zst', data);
  else fs.writeFileSync(file, data.map((row, i) => JSON.stringify({ ...row, ordinal: i,
    timestamp: new Date(Date.UTC(2026, 11, 12, 12, 0, i)).toISOString() })).join('\n') + '\n');
  return JSON.parse(execFileSync(process.execPath, [require.resolve('./audit-codex-0177-corpus'), mode], {
    env: { ...process.env, CODEX_HOME: home, CODEX_THREAD_ID: '' }, encoding: 'utf8',
  }));
}

test('full scan joins frames across UTF-8, line and skippable boundaries', t => {
  const report = scan(t, home => {
    const rows = fixture(home, 'local').slice(0, 2);
    rows[1].payload.note = '分帧';
    const bytes = Buffer.from(rows.map(x => JSON.stringify(x)).join('\n'));
    const split = bytes.indexOf('分') + 1;
    return Buffer.concat([zstdCompressSync(bytes.subarray(0, split)),
      Buffer.from([0x50, 0x2a, 0x4d, 0x18, 1, 0, 0, 0, 0]), zstdCompressSync(bytes.subarray(split))]);
  }, 'scan');
  const [s] = Object.values(report.scans);
  assert.deepEqual([s.lines, s.valid, s.eof, s.failed], [2, 2, 1, undefined]);
});

test('neither a truncated frame nor a broken tail is successful EOF', t => {
  for (const prefix of [false, true]) {
    const result = scan(t, home => {
      const frame = zstdCompressSync(Buffer.from(JSON.stringify(fixture(home, 'local')[0]) + '\n'));
      const short = frame.subarray(0, -2);
      return prefix ? Buffer.concat([frame, short]) : short;
    }, 'scan');
    const [s] = Object.values(result.scans);
    assert.deepEqual([s.failed, s.eof], [1, undefined]);
  }
});

function repeat(home, change) {
  const rows = fixture(home, 'recovery');
  const [wait, done] = structuredClone(rows.slice(-2));
  rows.at(-1).payload.output = 'Script running with cell ID g2:13\nOutput:\n';
  wait.payload.call_id = done.payload.call_id = 'three';
  change?.(rows);
  return [...rows, wait, done];
}

test('two sequential waits both resolve to the original exec in the pinned reader', t => {
  const r = scan(t, home => repeat(home));
  assert.equal(r.hits['wait.generation'].records, 2);
  assert.equal(r.hits['wait.chain'].records, 2);
  assert.equal(r.hits['wait.repeatChain'].records, 1);
  assert.equal(r.hits['wait.unmatched'], undefined);
  const g = r.reader.results.generation;
  assert.deepEqual([g.physical, g.orderedCandidates, g.sameOwner], [2, 2, 2]);
  assert.deepEqual([g.repeatedCandidates, g.repeatedSameOwner], [1, 1]);
});

test('a third wait can still use the original exec after two pending waits', t => {
  const r = scan(t, home => repeat(home, rows => {
    const again = structuredClone(rows.slice(-2));
    for (const row of again) row.payload.call_id = 'extra';
    rows.push(...again);
  }));
  const g = r.reader.results.generation;
  assert.deepEqual([g.physical, g.sameOwner, g.repeatedSameOwner], [3, 3, 2]);
});

test('competing exec, cross-turn, terminal and wrong-cell receipts cannot continue a chain', t => {
  for (const change of [
    rows => {
      const pair = structuredClone(rows.slice(2, 4));
      for (const row of pair) row.payload.call_id = 'another-exec';
      rows.push(...pair);
    },
    rows => rows.push({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'next' } }),
    rows => { rows.at(-1).payload.output = 'Script completed'; },
    rows => { rows.at(-1).payload.output = 'Script running with cell ID g3:13'; },
  ]) {
    const r = scan(t, home => repeat(home, change), 'scan');
    assert.equal(r.hits['wait.chain'].records, 1);
    assert.equal(r.hits['wait.unmatched'].records, 1);
  }
});

test('strict MCP evidence requires explicit matching nonblank turns on request and completion', t => {
  for (const [stamp, expected] of [['present', 1], [undefined, 0], ['   ', 0], [42, 0]]) {
    const r = scan(t, home => {
      const rows = fixture(home, 'local');
      const turn_id = stamp === 'present' ? rows[3].payload.turn_id : stamp;
      rows[2].payload.internal_chat_message_metadata_passthrough = { turn_id };
      rows[3].payload.turn_id = turn_id;
      return rows;
    });
    const m = r.reader.results.mcp;
    assert.equal(m.physical, 1);
    assert.deepEqual([m.corroborated || 0, m.uniqueSplit || 0, m.failedSplit || 0], Array(3).fill(expected));
  }
});

test('otherCell uses a valid different generation, distinct from invalid g1', () => {
  const rows = fixture('synthetic', 'otherCell');
  assert.equal(waitCellId({ parsed: rows[4] }), 'g3:13');
  assert.match(rows[3].payload.output[0].text, /^Script running with cell ID g2:13\n/);
  assert.equal(waitCellId({ parsed: { payload: { arguments: '{"cell_id":"g1:13"}' } } }), '');
});

function mcpScan(t, change) {
  return scan(t, home => {
    const rows = fixture(home, 'local');
    rows[2].payload.internal_chat_message_metadata_passthrough = { turn_id: rows[3].payload.turn_id };
    change(rows);
    return rows;
  });
}

function checkMcp(t, change, expected = 0) {
  const report = mcpScan(t, change);
  const m = report.reader.results.mcp;
  assert.equal(m.physical, 1);
  assert.deepEqual([m.corroborated || 0, m.uniqueSplit || 0, m.failedSplit || 0], Array(3).fill(expected));
}

const marker = (type, turn_id) => ({ type: 'event_msg', payload: { type, turn_id } });

function recoveryPrefix(home) {
  return Buffer.from(fixture(home, 'recovery').map(row => JSON.stringify(row)).join('\n') + '\n');
}

function checkIncomplete(report, reason) {
  const [stats] = Object.values(report.scans);
  assert.equal(stats[reason], 1);
  assert.equal(report.hits['wait.generation'].records, 1, 'keep directly seen waits');
  assert.equal(report.hits['wait.chain'], undefined);
  assert.equal(report.hits['wait.sameTurn'], undefined);
  assert.equal(stats.incomplete, 1);
  assert.equal(report.reader.counts.selected, 0);
}

test('incomplete Zstd tail cannot certify a chain from the first frame', t => {
  const report = scan(t, home => {
    const first = Buffer.concat([recoveryPrefix(home),
      Buffer.from(JSON.stringify({ type: 'event_msg', payload: { type: 'warning', message: 'x'.repeat(65536) } }) + '\n')]);
    const tail = zstdCompressSync(Buffer.from(JSON.stringify(fixture(home, 'recovery').at(-1)) + '\n'));
    return Buffer.concat([zstdCompressSync(first), tail.subarray(0, -2)]);
  });
  checkIncomplete(report, 'failed');
});

test('incomplete inspection of an oversized duplicate cannot establish receipt uniqueness', t => {
  const report = scan(t, home => {
    const prefix = Buffer.from('{"type":"response_item","payload":{"type":"function_call_output","call_id":"two","output":"');
    return zstdCompressSync(Buffer.concat([recoveryPrefix(home), prefix,
      Buffer.alloc(32 * 1024 * 1024, 120), Buffer.from('"}}\n')]));
  });
  assert.equal(Object.values(report.scans)[0].eof, 1);
  checkIncomplete(report, 'long');
});

test('incomplete files at EOF cannot enter the witness or the response registry', t => {
  for (const [reason, bad] of [['invalidJson', '{'], ['invalidShape', '{}'], ['invalidUtf8', Buffer.from([255])]]) {
    const report = scan(t, home => zstdCompressSync(Buffer.concat([recoveryPrefix(home),
      Buffer.from('{"type":"token_usage_record","payload":{"response_id":"partial"}}\n'),
      Buffer.from(bad), Buffer.from('\n')])));
    checkIncomplete(report, reason);
    assert.equal(report.overlap.samplingIds, undefined);
    assert.equal(report.hits['usage.noTurn'], undefined);
  }
});

test('incomplete candidate lists also drop chains selected during finalization', t => {
  const report = scan(t, home => zstdCompressSync(Buffer.concat([recoveryPrefix(home),
    // The exec manifest fills one slot. Selecting its wait would exceed 8192.
    Buffer.from('{"type":"unknown","payload":{}}\n'.repeat(8191))])));
  checkIncomplete(report, 'caseCap');
});

test('incomplete scans at the physical line cap retain coverage only', t => {
  const report = scan(t, home => zstdCompressSync(Buffer.concat([recoveryPrefix(home),
    Buffer.from('{"type":"world_state","payload":{}}\n'.repeat(250000))])));
  checkIncomplete(report, 'cap');
  assert.equal(Object.values(report.scans)[0].eof, undefined);
});

test('MCP competitors use either call ID spelling and isolate explicitly foreign transport turns', t => {
  for (const [key, foreign] of [['callId', false], ['call_id', false], ['callId', true]]) {
    const report = mcpScan(t, r => r.splice(3, 0, { type: 'event_msg', payload: {
      type: 'dynamic_tool_call_request', [key]: 'one', turnId: foreign ? 'previous' : r[1].payload.turn_id,
      namespace: 'mcp__notes', tool: 'echo', arguments: { data: 'abc' },
    } }));
    const m = report.reader.results.mcp;
    assert.deepEqual([m.uniqueSplit || 0, m.failedSplit || 0], foreign ? [1, 1] : [0, 0]);
  }
});

test('MCP duplicate outputs and conflicting call ID aliases cannot attest a split', t => {
  checkMcp(t, r => r.push({ type: 'response_item', payload: {
    type: 'function_call_output', callId: 'one', output: 'duplicate',
  } }));
  for (const i of [2, 4]) checkMcp(t, r => { r[i].payload.callId = 'conflicting'; });
  checkMcp(t, r => {
    for (const i of [2, 4]) {
      r[i].payload.callId = r[i].payload.call_id;
      delete r[i].payload.call_id;
    }
  }, 1);
});

test('MCP strict completion call aliases must agree with the typed item ID', t => {
  for (const change of [
    { call_id: 'one', callId: 'other' },
    { call_id: 'other', callId: 'one' },
    { callId: 'other' },
    { call_id: 'other', callId: 'other' },
  ]) checkMcp(t, r => Object.assign(r[3].payload, change));
  checkMcp(t, r => { r[3].payload.item.call_id = 'other'; });
});

test('MCP strict receipt turn aliases must agree with the recorded turn', t => {
  for (const change of [
    (p, turn) => { p.turn_id = turn; p.turnId = 'other'; },
    p => { p.turnId = 'other'; },
    (p, turn) => { p.internal_chat_message_metadata_passthrough = { turn_id: turn, turnId: 'other' }; },
    (p, turn) => { p.turnId = turn; p.turn_id = 'other'; },
  ]) checkMcp(t, r => change(r[4].payload, r[3].payload.turn_id));
});

test('MCP strict turn checks reject non-string IDs before reader normalization', t => {
  for (const value of [42, false, [], {}]) {
    checkMcp(t, r => { r[4].payload.turn_id = value; });
    checkMcp(t, r => { r[4].payload.turnId = value; });
  }
  checkMcp(t, r => { r[2].payload.turn_id = 0; });
  checkMcp(t, r => { r[3].payload.turnId = 42; });
});

test('MCP strict turn aliases cannot contradict or replace required evidence', t => {
  checkMcp(t, r => { r[3].payload.turnId = 'other'; });
  checkMcp(t, r => { r[3].payload.item.turn_id = 'other'; });
  checkMcp(t, r => { r[2].payload.internal_chat_message_metadata_passthrough.turnId = 'other'; });
  checkMcp(t, r => { r[2].payload.turnId = 'other'; });
  for (const i of [2, 3]) checkMcp(t, r => {
    const stamp = i === 2 ? r[i].payload.internal_chat_message_metadata_passthrough : r[i].payload;
    stamp.turnId = stamp.turn_id;
    delete stamp.turn_id;
  });
});

test('MCP strict checks preserve native, absent and agreeing optional identities', t => {
  checkMcp(t, () => {}, 1);
  checkMcp(t, r => {
    r[4].payload.internal_chat_message_metadata_passthrough = { turn_id: '' };
  }, 1);
  checkMcp(t, r => {
    const { turn_id, item } = r[3].payload;
    for (const p of [r[2].payload, r[3].payload, item, r[4].payload]) {
      Object.assign(p, { call_id: item.id, callId: item.id, turn_id, turnId: turn_id });
    }
    r[2].payload.id = 'request-wire-id';
    r[4].payload.id = 'receipt-wire-id';
    for (const i of [2, 4]) r[i].payload.internal_chat_message_metadata_passthrough = { turn_id, turnId: turn_id };
  }, 1);
  checkMcp(t, r => {
    r[3].payload.callId = r[3].payload.item.id;
    r[4].payload.turnId = r[3].payload.turn_id;
    r[4].payload.internal_chat_message_metadata_passthrough = { turn_id: null };
  }, 1);
});

test('MCP environment aliases agree on scope and both require the registered digest', t => {
  for (const keys of [['environment_id'], ['environmentId'], ['environmentId', 'environment_id']]) {
    for (const registered of [false, true]) {
      const report = mcpScan(t, r => {
        for (const key of keys) r[3].payload.item[key] = 'synthetic-registration-scope';
        if (registered) r[2].payload.namespace = 'mcp__106cd32d0170__notes';
      });
      const m = report.reader.results.scopedMcp;
      assert.equal(m.sameServerNoDigest || 0, Number(!registered));
      assert.equal(m.corroborated || 0, Number(registered));
      if (!registered) assert.deepEqual([m.uniqueSplit, m.failedSplit], [undefined, undefined]);
    }
  }
});

test('MCP conflicting or malformed environment evidence cannot become a plain registration', t => {
  for (const fields of [{ environmentId: 'synthetic-registration-scope', environment_id: 'other' },
    { environmentId: '' }, { environment_id: 123 }]) {
    const report = mcpScan(t, r => Object.assign(r[3].payload.item, fields));
    assert.equal(report.hits['mcp.invalidScope'].records, 1);
    assert.equal(report.reader.results.mcp?.uniqueSplit, undefined);
    assert.equal(report.reader.results.scopedMcp?.uniqueSplit, undefined);
  }
});

test('orphan pending receipts from another turn cannot displace an active cell', t => {
  for (const [stamp, index, expected] of [['old', 4, 1], ['old', 2, 1], ['current', 4, 0], [null, 4, 0]]) {
    const report = scan(t, home => {
      const rows = fixture(home, 'recovery');
      const orphan = structuredClone(rows[3]);
      orphan.payload.call_id = 'orphan';
      if (stamp) orphan.payload.internal_chat_message_metadata_passthrough = {
        turn_id: stamp === 'old' ? 'previous' : rows[1].payload.turn_id,
      };
      rows.splice(index, 0, orphan);
      return rows;
    });
    assert.equal(report.hits['receipt.noCall'].records, 1);
    assert.equal(report.hits['wait.chain']?.records || 0, expected);
    assert.equal(report.hits['wait.unmatched']?.records || 0, 1 - expected);
    if (expected) assert.equal(report.reader.results.generation.sameOwner, 1);
  }
});

test('an early orphan in a fragment without turn markers competes only with compatible stamps', t => {
  for (const [stamps, expected] of [[['old'], 1], [['old', 'current'], 0], [['old', null], 0]]) {
    const report = scan(t, home => {
      const [header, , exec, pending, wait, done] = fixture(home, 'recovery');
      const orphans = stamps.map((stamp, i) => {
        const row = structuredClone(pending);
        row.payload.call_id = 'orphan-' + i;
        if (stamp) row.payload.internal_chat_message_metadata_passthrough = { turn_id: stamp };
        return row;
      });
      for (const row of [exec, pending, wait, done]) {
        row.payload.internal_chat_message_metadata_passthrough = { turn_id: 'current' };
      }
      return [header, exec, ...orphans, pending, wait, done];
    });
    assert.equal(report.hits['receipt.noCall'].records, stamps.length);
    assert.equal(report.hits['wait.chain']?.records || 0, expected);
    assert.equal(report.hits['wait.unmatched']?.records || 0, 1 - expected);
    if (expected) assert.equal(report.reader.results.generation.sameOwner, 1);
  }
});

test('MCP registration needs nonblank strings before any exact or strict match', t => {
  for (const change of [
    (p, item) => { delete p.name; delete item.tool; },
    (p, item) => { p.name = item.tool = ' '; },
    (p, item) => { p.name = item.tool = 7; },
    (p, item) => { p.namespace = 'mcp__42'; item.server = 42; },
    (p, item) => { p.namespace = 'mcp__undefined'; delete item.server; },
    (p, item) => { p.namespace = 'mcp__'; item.server = ''; },
  ]) {
    const report = mcpScan(t, r => change(r[2].payload, r[3].payload.item));
    const m = report.reader.results.mcp;
    assert.equal(m.physical, 1);
    assert.equal(m.exact, undefined);
    assert.equal(m.corroborated, undefined);
    assert.equal(m.uniqueSplit, undefined);
    assert.equal(m.failedSplit, undefined);
    assert.equal(report.hits['mcp.matchedShape'], undefined);
  }
});

test('MCP strict thread evidence covers the request, envelope, typed item and receipt', t => {
  for (const get of [r => r[3].payload.item, r => r[2].payload, r => r[4].payload,
    r => r[3].payload, r => r[2].payload.internal_chat_message_metadata_passthrough]) {
    checkMcp(t, r => { get(r).thread_id = 'foreign'; });
  }
  checkMcp(t, r => { r[3].payload.item.threadId = 'foreign'; });
  checkMcp(t, r => {
    r[2].payload.threadId = r[3].payload.item.thread_id = r[4].payload.thread_id = thread;
  }, 1);
});

function guardianPair(t, change) {
  return scan(t, home => {
    const rows = fixture(home, 'usage');
    const sample = rows.find(r => r.type === 'token_usage_record');
    const review = rows.find(r => r.payload.guardian);
    const owner = 'cccccccc-0177-4177-8177-cccccccccccc';
    const header = structuredClone(rows[0]);
    header.payload.id = sample.payload.thread_id = owner;
    sample.payload.response_id = review.payload.response_id;
    sample.payload.model = review.payload.guardian.model;
    sample.payload.usage = structuredClone(review.payload.token_usage);
    const sampling = [header, sample];
    change({ header: header.payload, sample: sample.payload, review: review.payload, sampling });
    fs.writeFileSync(path.join(home, 'sessions', 'rollout-' + owner + '.jsonl'),
      sampling.map(row => JSON.stringify(row)).join('\n') + '\n');
    return [rows[0], rows[1], review];
  }, 'scan').overlap;
}

test('Guardian overlaps require known distinct owners and explicit matching models', t => {
  for (const change of [
    ({ sample }) => { sample.thread_id = thread; },
    ({ header }) => { delete header.id; },
    ({ sample }) => { delete sample.thread_id; },
    ({ header, sample }) => { header.id = sample.thread_id = thread; },
    ({ review }) => { review.thread_id = 'foreign'; },
    ({ sample, review }) => { delete sample.model; delete review.guardian.model; },
    ({ sample, review }) => { sample.model = review.guardian.model = ' '; },
    ({ sample, review }) => { sample.model = review.guardian.model = 42; },
    ({ sampling }) => { sampling.splice(1, 0, { type: 'session_meta', payload: { id: thread } }); },
  ]) {
    const result = guardianPair(t, change);
    assert.deepEqual([result.samplingIds, result.reviewIds, result.both], [1, 1, 1]);
    assert.equal(result.sameModelDifferentOwner, undefined);
    assert.equal(result.sameModelAndUsage, undefined);
  }
  const valid = guardianPair(t, () => {});
  assert.deepEqual([valid.sameModelDifferentOwner, valid.sameModelAndUsage], [1, 1]);
  const different = guardianPair(t, ({ sample }) => { sample.usage.input_tokens++; });
  assert.deepEqual([different.sameModelDifferentOwner, different.sameModelAndUsage], [1, undefined]);
});

test('an explicit sampling owner needs no reconstructed history in a single-header file', t => {
  for (const foreign of [false, true]) {
    const overlap = guardianPair(t, ({ header, sample, sampling }) => {
      header.parent_thread_id = thread;
      header.subagent_history_start_ordinal = 3;
      sampling.splice(1, 0, { type: 'turn_context', payload: {} });
      sampling.forEach((row, i) => { row.ordinal = i; });
      if (foreign) sample.thread_id = thread;
    });
    assert.equal(overlap.both, 1);
    assert.equal(overlap.sameModelAndUsage, foreign ? undefined : 1);
  }
});

test('Guardian recognizes child-owned sampling after a proven embedded parent prefix only', t => {
  function child(change) {
    return guardianPair(t, ({ header, sampling }) => {
      header.parent_thread_id = header.forked_from_id = thread;
      header.subagent_history_start_ordinal = 2;
      sampling.splice(1, 0, { type: 'session_meta', payload: { id: thread } });
      sampling.forEach((row, i) => { row.ordinal = i; });
      change(header, sampling);
    });
  }
  assert.equal(child(() => {}).sameModelAndUsage, 1);
  for (const change of [
    header => { header.subagent_history_start_ordinal = 3; },
    header => { header.forked_from_id = header.id; },
    (_, rows) => { rows[1].payload.id = 'another'; },
    (_, rows) => { rows.push({ type: 'turn_context', payload: {}, ordinal: 4 }); },
    (_, rows) => {
      rows.splice(2, 0, { type: 'session_meta', payload: { id: 'unknown' }, ordinal: 2 });
      rows[3].ordinal = 3;
    },
  ]) {
    const overlap = child(change);
    assert.equal(overlap.both, 1);
    assert.equal(overlap.sameModelDifferentOwner, undefined);
    assert.equal(overlap.sameModelAndUsage, undefined);
  }
});

test('command evidence sees peers in both call ID spellings', t => {
  for (const status of ['failed', 'declined']) {
    for (const camel of [true, false]) {
      const report = mcpScan(t, r => {
        r[3].payload.item = { type: 'CommandExecution', id: 'one', command: ['echo', 'fail'], status, exit_code: 9 };
        if (camel) for (const i of [2, 4]) {
          r[i].payload.callId = r[i].payload.call_id;
          delete r[i].payload.call_id;
        }
      });
      const command = report.reader.results['command' + status];
      assert.equal(command.protocol, 1);
      assert.equal(command.protocolWithPeers, 1);
      assert.equal(command.protocolAlone, undefined);
    }
  }
});

test('MCP peers must share the turn boundary epoch even when stamps agree', t => {
  checkMcp(t, r => r.splice(4, 0, marker('task_complete', r[1].payload.turn_id), marker('task_started', 'next')));
  checkMcp(t, r => r.splice(3, 0, marker('turn_complete', r[1].payload.turn_id),
    marker('turn_started', r[1].payload.turn_id)));
  checkMcp(t, r => { r[4].payload.internal_chat_message_metadata_passthrough = { turn_id: 'another' }; });
  checkMcp(t, r => { r[1].payload.turn_id = 'another'; });
});

test('MCP corroboration requires a function request and compatible optional receipt identity', t => {
  checkMcp(t, r => { r[4].payload.name = 'write'; });
  checkMcp(t, r => { r[4].payload.namespace = 'mcp__other'; });
  checkMcp(t, r => { r[2].payload.type = 'custom_tool_call'; });
  checkMcp(t, r => Object.assign(r[4].payload, { name: 'echo', namespace: 'mcp__notes' }), 1);
});

test('MCP arguments are compared before display redaction, within the evidence limit', t => {
  const image = byte => 'data:image/png;base64,' +
    Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(128, byte)]).toString('base64');
  const pair = (byte, padding = '') => r => {
    r[2].payload.arguments = JSON.stringify({ data: image(1), padding });
    r[3].payload.item.arguments = { padding, data: image(byte) };
  };
  checkMcp(t, pair(2));
  checkMcp(t, pair(1), 1);
  checkMcp(t, pair(1, 'x'.repeat(65536)));
  // A large request and terminal can also collapse to the same JS number.
  checkMcp(t, r => {
    r[2].payload.arguments = '{"value":9007199254740993}';
    r[3].payload.item.arguments = { value: 9007199254740992 };
  });
});

test('a new turn may independently own a previously closed cell', t => {
  const result = scan(t, home => {
    const r = fixture(home, 'recovery'), next = structuredClone(r.slice(2));
    for (const row of next) row.payload.call_id += '-next';
    return [...r, marker('task_complete', r[1].payload.turn_id), marker('task_started', 'next'), ...next];
  });
  assert.equal(result.hits['wait.chain'].records, 2);
  assert.equal(result.hits['wait.unmatched'], undefined);
  assert.equal(result.reader.results.generation.sameOwner, 2);
});

test('late stamped waits and pending outputs cannot revive a closed cell', t => {
  for (const [position, type] of [[4, 'task_complete'], [3, 'turn_aborted'], [4, 'turn_started'], [4, 'turn_complete']]) {
    const result = scan(t, home => {
      const r = fixture(home, 'recovery'), turn_id = r[1].payload.turn_id;
      for (const row of r.slice(2)) row.payload.internal_chat_message_metadata_passthrough = { turn_id };
      r.splice(position, 0, marker(type, turn_id));
      return r;
    }, 'scan');
    assert.equal(result.hits['wait.chain'], undefined, type);
    assert.equal(result.hits['wait.unmatched'].records, 1);
  }
});

test('a closed turn cannot complete a wait across a boundary or poison the next exec', t => {
  const ended = scan(t, home => {
    const r = fixture(home, 'recovery'), turn_id = r[1].payload.turn_id;
    r[5].payload.internal_chat_message_metadata_passthrough = { turn_id };
    r.splice(5, 0, marker('task_complete', turn_id));
    return r;
  }, 'scan');
  assert.equal(ended.hits['wait.chain'], undefined);
  const late = scan(t, home => {
    const r = fixture(home, 'recovery'), old = structuredClone(r.slice(2, 4));
    for (const row of old) row.payload.call_id = 'previous';
    return [...r.slice(0, 2), old[0], marker('turn_aborted', r[1].payload.turn_id),
      marker('turn_started', 'next'), r[2], r[3], old[1], r[4], r[5]];
  }, 'scan');
  assert.equal(late.hits['wait.chain'].records, 1);
});

test('positional turn changes close a cell, transport and same-turn steering do not', t => {
  for (const [type, valid] of [['user_message', false], ['dynamic_tool_call_response', true]]) {
    const result = scan(t, home => {
      const r = fixture(home, 'recovery'), turn = r[1].payload.turn_id;
      r.splice(4, 0, marker(type, 'foreign'), marker('user_message', turn));
      return r;
    }, 'scan');
    assert.equal(result.hits['wait.chain']?.records || 0, Number(valid));
  }
  const changed = scan(t, home => {
    const r = fixture(home, 'recovery');
    for (const row of r.slice(2)) row.payload.turn_id = 'next';
    return r;
  }, 'scan');
  assert.equal(changed.hits['wait.chain'].records, 1);
});

test('pending receipts and waits validate both native ID components and keep historical decimals', t => {
  const bad = ['g1:13', 'g02:13', 'g2:0', 'g2:013', 'g18446744073709551616:1', 'g2:18446744073709551615'];
  const valid = ['g2:13', 'g18446744073709551615:18446744073709551614', '0013'];
  const report = scan(t, home => {
    const src = fixture(home, 'recovery');
    const rows = src.slice(0, 2);
    for (const [i, cell] of [...bad, ...valid].entries()) {
      const group = structuredClone(src.slice(2));
      for (const row of group) row.payload.call_id += '-' + i;
      group[1].payload.output[0].text = 'Script running with cell ID ' + cell + '\nOutput:\n';
      group[2].payload.arguments = JSON.stringify({ cell_id: cell });
      rows.push(...group);
    }
    return rows;
  }, 'scan');
  assert.equal(report.hits['wait.generation'].records, 2);
  assert.equal(report.hits['wait.chain'].records, 2);
  assert.equal(report.hits['wait.sameTurn'].records, 3);
  assert.equal(report.hits['wait.invalidId'].records, bad.length);
  assert.equal(report.hits['pending.invalidId'].records, bad.length);
});
