'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { createOpenCodeFixture, enableOpenCodePartSchema, insertPart, messageRow, TIME } = require('./opencode-fixture');
const { requireSourceAdapter } = require('../../src/source-adapters');

const id = '11111111-1111-4111-8111-111111111111';
const timestamp = (i) => new Date(TIME + i * 1000).toISOString();
const blank = ' \t\n\u3000';
const thought = (thinking) => ({ type: 'thinking', thinking, signature: 'OPAQUE_TEST_SIGNATURE' });
const answer = { type: 'text', text: 'SIBLING_ANSWER' };
const question = { type: 'text', text: 'Inspect the trace' };
const blocks = [
  [thought(''), answer],
  [thought(blank)],
  [thought('FIRST_BODY')],
  [thought('')],
  [thought(''), thought('SECOND_BODY'), answer],
];
const reasoning = (text) => ({ type: 'reasoning', text });
const asReasoning = (block) => block.type === 'thinking' ? reasoning(block.thinking) : block;

async function reasoningFixture(t, source) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-reasoning-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'project');
  await fs.mkdir(repoRoot);
  let sourceHome = path.join(root, 'source');
  async function write(relative, rows) {
    const file = path.join(sourceHome, relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  }

  if (source === 'claude-code' || source === 'qoder') {
    await write(`projects/container/${id}.jsonl`, [[question], ...blocks].map((content, i) => {
      const type = i ? 'assistant' : 'user';
      return { type, uuid: 'row-' + i, parentUuid: i ? 'row-' + (i - 1) : null, timestamp: timestamp(i),
        cwd: repoRoot, sessionId: id, isSidechain: false, message: { id: 'msg-' + i, role: type, content },
        ...(i === 4 && source === 'claude-code' ? { attributionSkill: 'SKILL_ONLY' } : {}) };
    }));
  } else if (source === 'opencode') {
    sourceHome = path.join(sourceHome, 'opencode.db');
    const messages = [messageRow(), messageRow({ id: 'msg_fixture_assistant', type: 'assistant', seq: 2,
      data: JSON.stringify({ time: { created: TIME, completed: TIME + 10 }, content: blocks[4].map(asReasoning) }) })];
    const fixture = createOpenCodeFixture({ dbPath: sourceHome, repoRoot, messages });
    try {
      enableOpenCodePartSchema(fixture.db);
      blocks.slice(0, 4).flat().forEach((block, ordinal) => insertPart(fixture.db, asReasoning(block), { ordinal }));
    } finally { fixture.close(); }
  } else if (source === 'pi') {
    await write('sessions/--project--/native.jsonl', [
      { type: 'session', id, version: 3, cwd: repoRoot, timestamp: timestamp(0) },
      ...[[question], ...blocks].map((content, i) => ({ type: 'message', id: 'p' + i, parentId: i ? 'p' + (i - 1) : null,
        timestamp: timestamp(i), message: { role: i ? 'assistant' : 'user', content, timestamp: TIME + i } })),
    ]);
  } else if (source === 'deepseek-harness') {
    await write('session/session.v4.jsonl', [
      { type: 'session', version: 4, id: 'session', createdAt: TIME, cwd: repoRoot, isSeeded: false, delegationDepth: 0 },
      { type: 'turn/start', time: TIME, seq: 0, data: { turn: 1 } },
      { type: 'user/message', time: TIME + 1, seq: 1, surfaceOp: 'append',
        data: { turn: 1, step: 1, source: { kind: 'user' }, content: [question] } },
      ...blocks.map((content, i) => ({ type: 'assistant/message', time: TIME + i + 2, seq: i + 2, surfaceOp: 'append',
        data: { turn: 1, step: i + 1, message: { id: 'msg-' + i, content: content.map(asReasoning) } } })),
    ]);
  } else if (source === 'workbuddy') {
    const items = (text) => [{ type: 'reasoning_text', text }];
    await write(`projects/container/${id}.jsonl`, ['', blank, 'FIRST_BODY', blank].map((text, i) => ({
      type: 'reasoning', sessionId: id, cwd: repoRoot, id: 'r' + i, timestamp: TIME + i, content: i === 1 ? text : items(text),
      ...(i === 3 ? { rawContent: items('SECOND_BODY') } : {}),
    })));
  } else if (source === 'codex') {
    await write(`sessions/2026/10/01/rollout-2026-10-01T10-00-00-${id}.jsonl`, [
      { type: 'session_meta', payload: { id, cwd: repoRoot, originator: 'codex_cli' } },
      ...['', blank, 'FIRST_BODY', blank].map((text, i) => ({ type: 'response_item', payload: {
        type: 'reasoning', summary: [{ type: 'summary_text', text }], encrypted_content: 'OPAQUE_TEST_SIGNATURE',
        ...(i === 3 ? { content: [{ type: 'reasoning_text', text: 'SECOND_BODY' }] } : {}),
      } })),
    ].map((row, i) => ({ ...row, timestamp: timestamp(i) })));
  } else if (source === 'antigravity') {
    await write(`brain/${id}/.system_generated/logs/transcript_full.jsonl`, [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: timestamp(0), content: question.text },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: timestamp(1), thinking: '', content: answer.text },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: timestamp(2), thinking: blank },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: timestamp(3), thinking: 'FIRST_BODY' },
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: timestamp(4), thinking: '' },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: timestamp(5), thinking: '' },
      { step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: timestamp(6), thinking: 'SECOND_BODY', content: answer.text },
    ]);
    const db = new DatabaseSync(path.join(sourceHome, 'conversation_summaries.db'));
    db.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT,
      status TEXT, source TEXT, project_id TEXT, group_id TEXT, agent_name TEXT, parent_conversation_id TEXT,
      nesting_depth INTEGER, last_modified_time TEXT);
      CREATE TABLE conversation_parents(conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL) WITHOUT ROWID;`);
    db.prepare(`INSERT INTO conversation_summaries(conversation_id,title,workspace_uris,status,source,project_id,group_id,agent_name,parent_conversation_id,nesting_depth,last_modified_time)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, 'Reasoning fixture', JSON.stringify([pathToFileURL(repoRoot).href]), 'DONE', 'cli', '', '', '', '', 0, timestamp(6));
    db.close();
  }
  const adapter = requireSourceAdapter(source);
  const options = { [adapter.homeOption]: sourceHome, ...(source === 'qoder' ? { qoderDesktopDb: '' } : {}) };
  return { adapter, repoRoot, sourceHome, options };
}

module.exports = { reasoningFixture };
