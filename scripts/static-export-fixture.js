'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { crc32, deflateSync } = require('node:zlib');

const REPO = '/synthetic/static-export';
const START = Date.UTC(2026, 0, 3);
const REPLAY_ROWS = 4;
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const WORDS = [
  'batch', 'boundary', 'branch', 'capture', 'checkpoint', 'compare', 'compile', 'context',
  'document', 'evidence', 'fixture', 'format', 'history', 'index', 'input', 'inspect',
  'materialize', 'method', 'output', 'partial', 'payload', 'position', 'read', 'record',
  'render', 'resolve', 'review', 'sample', 'scope', 'search', 'session', 'source', 'stable',
  'summary', 'synthetic', 'timeline', 'trace', 'update', 'validate', 'window',
];

function random(seed) {
  let state = seed >>> 0;
  return bound => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 4294967296 * bound);
  };
}

function scaleRowCounts() {
  const ordered = [
    ...Array.from({ length: 39 }, (_, i) => Math.round(115 + i * 301 / 38)),
    ...Array.from({ length: 31 }, (_, i) => Math.round(417 + 1320 * (i / 30) ** 2.7)),
    1850, 2000, 2350, 2900, 3700, 5100, 9061,
  ];
  // Spread both large and small transcripts through the parent/child groups.
  return ordered.map((_, i) => ordered[(i * 37 + 76) % ordered.length]);
}

const PROFILES = {
  small: { children: [2, 1], rows: [144, 68, 56, 56, 56] },
  scale: { children: [19, 16, 6, 3, 3, 3, 3, 3, 3, 3, 3, 0], rows: scaleRowCounts() },
};

function sessionId(index) {
  return `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
}

function sessionPlan(profile) {
  const { children, rows } = PROFILES[profile];
  const scopes = [...children.map(() => null), ...children.flatMap((count, parent) => Array(count).fill(parent))];
  return scopes.map((parent, index) => {
    const id = sessionId(index);
    return {
      id, index, parent, title: `Synthetic ${parent === null ? 'primary' : 'agent'} session ${index + 1}`,
      relativeFile: `sessions/2026/01/03/rollout-2026-01-03T00-00-00-${id}.jsonl`,
      rowCount: rows[index],
      start: START + (profile === 'small' && index === 1 ? 0 : index * 60_000),
    };
  });
}

function pngChunk(type, data) {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, data.length + 8)), data.length + 8);
  return chunk;
}

function fixturePng(width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  // Grayscale tiles, with a zero filter byte at the start of each scanline.
  const samples = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      samples[y * (width + 1) + x + 1] = ((x >>> 3) + (y >>> 3)) % 2 === 0 ? 84 : 169;
    }
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(samples, { level: 0 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function fixtureImages(profile) {
  const dimensions = profile === 'small'
    ? [[16, 16]]
    : [[128, 256], [192, 256], [256, 256], [320, 256], [384, 256], [512, 256], [1100, 190], [470, 500]];
  return dimensions.map(([width, height]) => {
    const bytes = fixturePng(width, height);
    return { bytes: bytes.length, url: `data:image/png;base64,${bytes.toString('base64')}` };
  });
}

function imageForSession(images, profile, index) {
  if (profile === 'small') return index === 0 ? images[0] : null;
  if (index >= 35) return null;
  if (index >= 33) return images[index - 27];
  return images[index % 6];
}

const response = (type, fields) => ({ type: 'response_item', payload: { type, ...fields } });
const event = (type, fields) => ({ type: 'event_msg', payload: { type, ...fields } });
const typed = (item, thread_id, turn_id) => event('item_completed', { thread_id, turn_id, item });
const textBlock = (text, role) => ({ type: role === 'assistant' ? 'output_text' : 'input_text', text });
const message = (role, text) => response('message', { role, content: [textBlock(text, role)] });

function sessionMeta(session, profile) {
  const { id, index, parent } = session;
  const payload = {
    id, cwd: REPO, originator: 'Codex Desktop', source: 'vscode', history_mode: 'paginated',
    cli_version: (profile === 'scale' && index >= 69) || (profile === 'small' && index === 4)
      ? '0.172.0' : '0.171.0-alpha.13.2',
    model_provider: 'synthetic', multi_agent_version: 'v2',
    account_id: '[已脱敏]',
  };
  if (parent !== null) {
    const parentId = sessionId(parent);
    const nickname = `agent-${index + 1}`;
    Object.assign(payload, {
      thread_source: 'subagent', parent_thread_id: parentId, forked_from_id: parentId,
      subagent_history_start_ordinal: REPLAY_ROWS + 1, agent_nickname: nickname, agent_path: `/root/${nickname}`,
      source: { subagent: { thread_spawn: { parent_thread_id: parentId, depth: 1, agent_nickname: nickname } } },
    });
  }
  return { type: 'session_meta', payload };
}

function tokenRecords(thread, turn, position) {
  const usage = { input_tokens: 512 + position, cached_input_tokens: Math.floor(position / 128) * 128,
    output_tokens: 32, reasoning_output_tokens: 8, total_tokens: 544 + position };
  return [
    event('token_count', { info: { last_token_usage: usage, total_token_usage: usage, model_context_window: 64000 } }),
    { type: 'token_usage_record', payload: { thread_id: thread, turn_id: turn, root_turn_id: turn, usage,
      turn_token_usage: usage, thread_token_usage: usage } },
  ];
}

function commandRecords(context) {
  const { activityId, thread, turn, position, file } = context;
  const command = `rg -n common-term ${file}`;
  const failed = position % 11 === 0;
  const status = failed ? 'failed' : 'completed';
  const exitCode = failed ? 1 : 0;
  const responseText = 'Synthetic inspected text from [本机路径] Files\\PowerShell\\7\\pwsh.exe in [私有目录].';
  return [
    response('custom_tool_call', { name: 'exec', call_id: activityId, turn_id: turn,
      input: `const result = await tools.exec_command({cmd: ${JSON.stringify(command)}}); text(result);` }),
    response('custom_tool_call_output', { call_id: activityId, turn_id: turn,
      output: `Script completed\nWall time 0.01 seconds\nOutput:\n${responseText}` }),
    typed({ type: 'CommandExecution', id: `${activityId}-command`, command: ['rg', '-n', 'common-term', file],
      cwd: '[链接已脱敏]', status, exit_code: exitCode, aggregated_output: responseText }, thread, turn),
  ];
}

function functionRecords(context) {
  const { activityId, thread, turn, position, file } = context;
  const isPatch = position % 4 === 0;
  if (isPatch) {
    const patch = `*** Begin Patch\n*** Add File: ${file}\n+common-term synthetic patch\n*** End Patch`;
    return [
      response('function_call', { name: 'apply_patch', call_id: activityId, turn_id: turn, arguments: patch }),
      response('function_call_output', { call_id: activityId, turn_id: turn, output: `Success. Updated files:\nA ${file}` }),
      typed({ type: 'FileChange', id: activityId, status: 'completed', changes: { [file]: { type: 'add', content: 'common-term synthetic patch\n' } } }, thread, turn),
    ];
  }
  return [
    response('function_call', { name: 'shell_command', call_id: activityId, turn_id: turn,
      arguments: JSON.stringify({ command: `cat ${file}`, workdir: REPO }) }),
    response('function_call_output', { call_id: activityId, turn_id: turn,
      output: 'Exit code: 0\nWall time: 0.01 seconds\nOutput:\nSynthetic shell result and common-term.' }),
  ];
}

function reasoningRecords({ activityId, thread, turn }) {
  const summary = 'Synthetic reasoning checks evidence paths before choosing the next step.';
  return [
    response('reasoning', { id: activityId, turn_id: turn, summary: [{ type: 'summary_text', text: summary }], encrypted_content: '[已脱敏]' }),
    typed({ type: 'Reasoning', id: `${activityId}-summary`, summary_text: [summary] }, thread, turn),
  ];
}

function communicationRecords({ session, activityId, thread, turn }) {
  const sender = session.parent === null ? '/root' : `/root/agent-${session.index + 1}`;
  const recipient = session.parent === null ? '/root/fixture-peer' : '/root';
  return [
    typed({ type: 'SubAgentActivity', id: activityId, kind: 'interacted', agent_thread_id: thread,
      agent_path: sender }, thread, turn),
    { type: 'inter_agent_communication_metadata', payload: { thread_id: thread, turn_id: turn,
      author: sender, recipient, trigger_turn: false } },
  ];
}

function assistantRecords({ activityId, thread, turn, position }) {
  if (position % 6 === 0) {
    const text = '共同检索 common-term. Synthetic answer with [邮箱已脱敏] and [链接已脱敏].';
    return [message('assistant', text), typed({ type: 'AgentMessage', id: activityId,
      content: [{ type: 'Text', text }], phase: 'final_answer' }, thread, turn)];
  }
  return [response('agent_message', { turn_id: turn, encrypted_content: '[已脱敏]' })];
}

function miscellaneousRecords({ activityId, thread, turn, position }) {
  switch (position % 4) {
    case 0:
      return [typed({ type: 'McpToolCall', id: activityId, server: 'fixture', tool: 'echo', status: 'completed',
        arguments: {}, result: { content: [{ type: 'text', text: 'Synthetic MCP result' }] } }, thread, turn)];
    case 1:
      return [typed({ type: 'Extension', id: activityId, kind: 'clock.sleep', durationMs: 100 }, thread, turn)];
    case 2:
      return [typed({ type: 'CollabAgentToolCall', id: activityId, tool: 'send_input', status: 'completed' }, thread, turn)];
    default:
      return [{ type: 'world_state', payload: { thread_id: thread, turn_id: turn, environments: [{ cwd: REPO }] } }];
  }
}

function activityRecords(roll, context) {
  if (roll < 25) return commandRecords(context);
  if (roll < 35) return functionRecords(context);
  if (roll < 60) return reasoningRecords(context);
  if (roll < 87) return tokenRecords(context.thread, context.turn, context.position);
  if (roll < 92) return communicationRecords(context);
  if (roll < 97) return assistantRecords(context);
  return miscellaneousRecords(context);
}

function coverageRows(session, turn, image, profile) {
  const { index, id: thread } = session;
  const rows = [];
  if (session.parent !== null) {
    rows.push(event('thread_settings_applied', { thread_id: thread, thread_settings: { model: 'synthetic-model', cwd: REPO } }));
  }
  if (index % 5 === 0) {
    rows.push({ type: 'compacted', payload: { message: 'Synthetic context compaction summary.', replacement_history: [] } });
    rows.push(typed({ type: 'ContextCompaction', id: `${thread}-compacted` }, thread, turn));
  }
  if (image) {
    const callId = `${thread}-image`;
    rows.push(response('function_call', { name: 'view_image', call_id: callId, turn_id: turn,
      arguments: { path: '[本机路径] synthetic.png' } }));
    rows.push(response('function_call_output', { call_id: callId, turn_id: turn,
      output: [{ type: 'input_image', image_url: image.url }] }));
    if (index % 3 === 0) rows.push(typed({ type: 'ImageView', id: `${thread}-image-view`, path: '[本机路径]' }, thread, turn));
  }
  if (index === 0) {
    rows.push(event('dynamic_tools_updated', { thread_id: thread, tools: [{
      type: 'function', name: 'fixture-protocol-only-needle', description: 'Synthetic catalog entry', inputSchema: { type: 'object' },
    }] }));
    rows.push(response('configuration_update', { cwd: REPO, environments: [{ cwd: REPO }] }));
    rows.push(response('additional_tools', { tools: [{ name: 'fixture_read', description: 'Synthetic read tool' }] }));
    const callId = `${thread}-truncated`;
    rows.push(response('custom_tool_call', { name: 'fixture_read', input: 'Synthetic request', call_id: callId, turn_id: turn }));
    rows.push(response('custom_tool_call_output', { call_id: callId, turn_id: turn,
      output: '{"content":"Synthetic rare-static-needle [已移除：目录列表（17 行）]\n[已移除：说明（340 字符）]\n[第三方原文已截短：合成示例]' }));
    rows.push(...functionRecords({ activityId: `${thread}-patch`, thread, turn, position: 0, file: 'src/synthetic.js' }));
    if (profile === 'small') rows.push(message('assistant', 'Synthetic completion and 证据检索.'));
  }
  return rows;
}

function buildRows(session, profile, parentRows, image) {
  const rng = random(session.index + 111);
  const rows = [];
  const push = row => rows.push({
    timestamp: row.timestamp || new Date(session.start + rows.length * 25).toISOString(),
    ordinal: rows.length, type: row.type, payload: row.payload,
  });
  push(sessionMeta(session, profile));
  if (parentRows) for (const row of parentRows) push(row);
  const turns = profile === 'scale' && session.index < 37 ? 3 : 2;
  const headerRows = rows.length;
  const thread = session.id;
  for (let turnIndex = 0; turnIndex < turns; turnIndex += 1) {
    const turn = `${thread}-turn-${turnIndex + 1}`;
    const begin = headerRows + Math.floor((session.rowCount - headerRows) * turnIndex / turns);
    const end = headerRows + Math.floor((session.rowCount - headerRows) * (turnIndex + 1) / turns);
    const lineage = turnIndex === 0 ? { root_turn_id: turn } : { root_turn_id: `${thread}-turn-1`, parent_turn_id: `${thread}-turn-${turnIndex}` };
    push(event('task_started', { turn_id: turn, ...lineage, turn_attribution: { turn_id: turn, ...lineage } }));
    push({ type: 'turn_context', payload: { turn_id: turn, cwd: REPO, model: 'synthetic-model', ...lineage } });
    const equalLatest = profile === 'small' && session.index < 2 && turnIndex === 0 ? ' fixture equal-latest needle.' : '';
    push(message('user', `共同检索 common-term. Synthetic work in ${session.title}, turn ${turnIndex + 1}.${equalLatest}`));
    if (turnIndex === 0) for (const row of coverageRows(session, turn, image, profile)) push(row);
    while (rows.length < end - 1) {
      const position = rows.length;
      const activityId = `${thread}-${position}`;
      const file = `src/synthetic-${(position - begin) % 17}.js`;
      const block = activityRecords(rng(100), { session, thread, turn, position, activityId, file });
      if (rows.length + block.length < end) {
        for (const row of block) push(row);
      } else {
        push(tokenRecords(thread, turn, position)[0]);
      }
    }
    const abort = turnIndex === turns - 1 && (profile === 'small' ? session.index === 1 : session.index < 64);
    push(event(abort ? 'turn_aborted' : 'task_complete', { turn_id: turn, ...lineage,
      ...(abort ? { reason: 'interrupted' } : {}) }));
  }
  return rows;
}

function padding(rng, size) {
  let text = '';
  while (text.length < size) text += ` ${WORDS[rng(WORDS.length)]}`;
  return text.slice(0, size);
}

function isToolOutput(record) {
  return record.type === 'response_item' && typeof record.payload.output === 'string'
    && ['function_call_output', 'custom_tool_call_output'].includes(record.payload.type);
}

function outputPadding(rowCount) {
  if (rowCount > 9000) return 0;
  if (rowCount > 5000) return 620;
  if (rowCount >= 1450 && rowCount <= 2400) return 4250;
  if (rowCount >= 300 && rowCount <= 700) return 2850;
  return 1800;
}

function serializeRows(rows, session, profile) {
  const rng = random(session.index + 17_919);
  let outputCount = 0;
  return rows.map((row, index) => {
    const source = JSON.stringify(row);
    if (index < REPLAY_ROWS + (session.parent === null ? 0 : 1)) return source;
    const bytes = Buffer.byteLength(source);
    const output = isToolOutput(row);
    let target = profile === 'scale' ? 660 + rng(340) : 440 + rng(260);
    if (output) {
      outputCount += 1;
      if (profile === 'small') {
        target = session.index === 0 && outputCount === 1 ? 42_000 : 800 + rng(600);
      } else if (session.index === 0 && outputCount === 1) {
        target = 323_000;
      } else if (session.index > 0 && session.index < 7 && outputCount === 2) {
        target = 102_000 + rng(20_000);
      } else if ((outputCount + session.index) % 16 === 0) {
        target = 12_950 + rng(1_300);
      } else {
        target += outputPadding(session.rowCount) + rng(1_300);
      }
    }
    if (target <= bytes + 20) return source;
    if (output) return JSON.stringify({ ...row, payload: { ...row.payload, output: row.payload.output + padding(rng, target - bytes) } });
    return JSON.stringify({ ...row, fixture_context: padding(rng, target - bytes - 21) });
  });
}

function recordType(row) {
  const subtype = ['event_msg', 'response_item'].includes(row.type) ? row.payload.type : null;
  const item = subtype === 'item_completed' ? row.payload.item.type : null;
  return [row.type, subtype, item].filter(Boolean).join('/');
}

function nearestRank(sortedValues, percentile) {
  return sortedValues[Math.ceil(sortedValues.length * percentile / 100) - 1];
}

function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: nearestRank(sorted, 50), p90: nearestRank(sorted, 90),
    p99: nearestRank(sorted, 99), max: sorted.at(-1),
  };
}

async function createStaticExportFixture({ profile = 'small', baseDirectory = os.tmpdir() } = {}) {
  if (!Object.hasOwn(PROFILES, profile)) throw new Error(`Unknown static export fixture profile: ${profile}`);
  const directory = await fs.mkdtemp(path.join(path.resolve(baseDirectory), 'static-export-fixture-'));
  const codexHome = path.join(directory, 'codex-home');
  try {
    await fs.mkdir(path.join(codexHome, 'sessions', '2026', '01', '03'), { recursive: true });
    const sessions = sessionPlan(profile);
    const images = fixtureImages(profile);
    const prefixes = new Map();
    const byType = {};
    const lineLengths = [];
    let imageCount = 0;
    let imageBytes = 0;
    for (const session of sessions) {
      const image = imageForSession(images, profile, session.index);
      if (image) {
        imageCount += 1;
        imageBytes += image.bytes;
      }
      const parentRows = prefixes.get(session.parent);
      const rows = buildRows(session, profile, parentRows, image);
      if (session.parent === null) prefixes.set(session.index, rows.slice(0, REPLAY_ROWS));
      const lines = serializeRows(rows, session, profile);
      for (let i = 0; i < rows.length; i += 1) {
        const type = recordType(rows[i]);
        byType[type] = (byType[type] || 0) + 1;
        lineLengths.push(Buffer.byteLength(lines[i]));
      }
      const text = `${lines.join('\n')}\n`;
      session.bytes = Buffer.byteLength(text);
      session.updatedAt = rows.at(-1).timestamp;
      await fs.writeFile(path.join(codexHome, session.relativeFile), text, 'utf8');
    }
    const index = sessions.map(({ id, title, updatedAt }) => JSON.stringify({ id, thread_name: title, updated_at: updatedAt }));
    await fs.writeFile(path.join(codexHome, 'session_index.jsonl'), `${index.join('\n')}\n`, 'utf8');
    const parentCount = PROFILES[profile].children.length;
    const stats = {
      profile, sessionCount: sessions.length, parentCount, childCount: sessions.length - parentCount,
      records: lineLengths.length, transcriptBytes: sessions.reduce((sum, { bytes }) => sum + bytes, 0),
      lineBytes: distribution(lineLengths), sessionBytes: distribution(sessions.map(({ bytes }) => bytes)),
      sessionRows: distribution(sessions.map(({ rowCount }) => rowCount)),
      linesOver100k: lineLengths.filter(bytes => bytes > 100_000).length,
      imageCount, imageBytes, byType,
    };
    return { directory, codexHome, repo: REPO, sessions, stats };
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

if (require.main === module) {
  async function main() {
    const { values } = parseArgs({ options: {
      profile: { type: 'string' }, 'base-directory': { type: 'string' }, help: { type: 'boolean' },
    } });
    if (values.help) {
      console.log('Usage: node scripts/static-export-fixture.js [--profile small|scale] [--base-directory <dir>]');
      return;
    }
    const fixture = await createStaticExportFixture({ profile: values.profile, baseDirectory: values['base-directory'] });
    console.log(JSON.stringify(fixture, null, 2));
  }
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { createStaticExportFixture };
