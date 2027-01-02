#!/usr/bin/env node
'use strict';

// Use real, explicitly supplied Linux producers. Only they may migrate the
// disposable database. No path to an existing database is accepted.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const http = require('node:http');
const { once } = require('node:events');
const os = require('node:os');
const path = require('node:path');
const { compareVersions } = require('./check-opencode-release');
const { version, isolatedEnv, inspectDatabase, compareApiRows, readApiMessages } = require('./lib/opencode-compatibility');
const { startProducer, stop, verifyIndexedSession, safeCode, until } = require('./opencode-compatibility');
const { buildOpenCodeIndex, opencodeAdapter } = require('../src/opencode');
const { disposeIndexResources } = require('../src/index-resources');

function parseChain(args) {
  assert.ok(args.length >= 4 && args.length % 2 === 0, 'Supply at least two version and executable pairs');
  const chain = [];
  for (let i = 0; i < args.length; i += 2) {
    const v = version(args[i]);
    if (chain.length) assert.ok(compareVersions(v, chain.at(-1).version) > 0, 'Versions must increase');
    assert.ok(args[i + 1], 'Expected a path to an executable');
    chain.push({ version: v, binary: path.resolve(args[i + 1]) });
  }
  assert.notEqual(chain.at(-1).version, '2.0.26', 'End with a readable database');
  return chain;
}

// An import alone stays inline even on a split-table producer. Exercise the
// real prompt writer against a deterministic loopback stream as well.
function localReply(text) {
  return http.createServer((request, response) => {
    request.resume();
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = { id: 'chatcmpl-probe', created: 1700000000, model: 'stub', object: 'chat.completion.chunk' };
    for (const [delta, finish_reason] of [[{ role: 'assistant', content: text }, null], [{}, 'stop']]) {
      response.write('data: ' + JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    }
    response.end('data: [DONE]\n\n');
  });
}

async function writeReply(request, project, step, answer) {
  const id = 'ses_upgrade_prompt_' + step;
  await request('/api/session', 'POST', { id, title: 'Local stream', location: { directory: project },
    model: { id: 'stub', providerID: 'localprobe' } });
  await request('/api/session/' + id + '/prompt', 'POST', { text: 'Synthetic input ' + step });
  const messages = await until(async () => {
    const feed = await readApiMessages(request, id);
    if (feed.some(message => message.type === 'idle')) return feed;
  });
  const message = messages.find(item => item.type === 'assistant' && item.content.some(part => part.text === answer));
  assert.ok(message);
  return { id, answer, messageID: message.id };
}

// Check the original message after every migration, even when the API can
// reconstruct identical text from a different physical layout.
function checkReplyStorage(sql, { messageID, answer, writer }) {
  const row = sql.rows.find(item => item.id === messageID && item.type === 'assistant');
  assert.ok(row);
  const hasAnswer = part => part.type === 'text' && part.text === answer;
  const inline = (JSON.parse(row.data).content || []).some(hasAnswer);
  const split = sql.parts.some(part => part.message_id === messageID && hasAnswer(JSON.parse(part.data)));
  assert.notEqual(inline, split, 'expected the answer in exactly one storage location');
  if (writer === '2.2.2') assert.ok(inline, 'expected inline text');
  if (['2.4.6', '2.5.1', '2.6.4', '2.6.5', '2.6.6', '2.6.7', '2.7.0'].includes(writer)) {
    assert.ok(split, 'expected session_part text');
  }
}

const shared = 'ses_upgrade_shell';
async function writeHistory(request, project, marker, step, answer) {
  const main = step === 0
    ? await request('/api/session', 'POST', { id: shared, title: 'Upgrade probe', location: { directory: project } })
    : await request('/api/session/' + shared);
  assert.equal(main.data.id, shared);
  // A cold producer can take more than the default 10 seconds on its first shell request.
  await request('/api/session/' + shared + '/shell', 'POST', {
    id: 'msg_upgrade_shell_' + step, command: 'printf ' + marker,
  }, 45000);
  const id = 'ses_upgrade_import_' + step;
  const messages = [
    { id: 'msg_upgrade_user_' + step, type: 'user', text: 'Question ' + marker, time: { created: 1700000000000 + step * 10 } },
    { id: 'msg_upgrade_answer_' + step, type: 'assistant', agent: 'build', model: { providerID: 'probe', id: 'no-model' },
      content: [{ type: 'text', text: 'Answer ' + marker }], time: { created: 1700000000001 + step * 10, completed: 1700000000002 + step * 10 } },
  ];
  await request('/api/experimental/session/import', 'POST', {
    info: { ...main.data, id, title: 'Imported ' + marker }, messages, location: { directory: project },
  });
  const reply = answer ? await writeReply(request, project, step, answer) : null;
  return { id, marker, messages, reply };
}

async function verifyHistory(request, dbPath, project, snapshots, imports, version) {
  const index = await buildOpenCodeIndex({ sourceHome: dbPath, repoRoot: project, snapshotBase: snapshots });
  try {
    const sql = inspectDatabase(dbPath, shared);
    // Check the original session, not just rows created after the upgrade.
    if (['2.6.7', '2.7.0'].includes(version)) {
      assert.ok([0, 1].includes(sql.session.doorbell), 'expected migrated session_v2.doorbell');
    }
    if (version === '2.7.0') {
      for (const name of ['tool_blob', 'tool_state']) {
        assert.ok(sql.schema.some(table => table.name === name), 'missing migrated ' + name);
      }
    }
    const shell = await readApiMessages(request, shared);
    compareApiRows(shell, sql.rows, sql.parts);
    const commands = shell.filter(message => message.type === 'shell');
    assert.equal(commands.length, imports.length);
    const history = await verifyIndexedSession(index, shared, sql);
    assert.equal(history.logicalEvents.filter(event => event.kind === 'command' && event.status === 'success').length, imports.length);
    let parts = 0;
    for (const [i, { id, marker, messages, reply }] of imports.entries()) {
      assert.equal(commands[i].id, 'msg_upgrade_shell_' + i);
      assert.equal(commands[i].status, 'exited');
      assert.equal(commands[i].exit, 0);
      assert.equal(commands[i].output.output, marker);
      const prior = inspectDatabase(dbPath, id);
      compareApiRows(messages, prior.rows, prior.parts);
      compareApiRows(await readApiMessages(request, id), prior.rows, prior.parts);
      const session = await verifyIndexedSession(index, id, prior);
      assert.ok(session.logicalEvents.some(event => event.kind === 'assistant_message'));
      const hits = await opencodeAdapter.query.filterSessions(index, { layer: 'main', q: 'Answer ' + marker });
      assert.equal(hits.matchingEventTotal, 1);
      if (reply) {
        const streamed = inspectDatabase(dbPath, reply.id);
        compareApiRows(await readApiMessages(request, reply.id), streamed.rows, streamed.parts);
        await verifyIndexedSession(index, reply.id, streamed);
        const found = await opencodeAdapter.query.filterSessions(index, { layer: 'main', q: reply.answer });
        assert.equal(found.matchingEventTotal, 1);
        checkReplyStorage(streamed, reply);
        parts += streamed.parts.length;
      }
    }
    return { commands: commands.length, imports: imports.length, parts };
  } finally { await disposeIndexResources(index); }
}

async function upgrade(chain) {
  assert.equal(process.platform, 'linux');
  await fs.access('/etc/opencode').then(() => assert.fail('Use a clean host'), error => assert.equal(error.code, 'ENOENT'));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-opencode-upgrade-'));
  try {
    for (const item of ['data', 'config/opencode', 'cache', 'state', 'tmp', 'home', 'project', 'snapshots']) {
      await fs.mkdir(path.join(root, item), { recursive: true });
    }
    const project = path.join(root, 'project');
    const imports = [];
    for (const { version: v, binary } of chain) {
      const env = isolatedEnv(root);
      const reported = execFileSync(binary, ['--version'], { cwd: project, env, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
      assert.equal(reported.toString().trim(), 'opencode v' + v);
      const shutdown = new AbortController();
      const marker = 'upgrade-' + v + '-end';
      const answer = compareVersions(v, '2.2.2') >= 0 ? 'Stream ' + marker : null;
      const local = answer ? localReply(answer) : null;
      let child;
      try {
        if (local) {
          local.listen(0, '127.0.0.1');
          await once(local, 'listening');
          env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ providers: { localprobe: {
            name: 'Local test', package: '@opencode/ai/providers/openai-compatible',
            settings: { baseURL: 'http://127.0.0.1:' + local.address().port + '/v1', apiKey: 'local-only' },
            models: { stub: { name: 'stub', limit: { context: 64000, output: 1024 } } },
          } } });
        }
        const producer = await startProducer(binary, env, project, shutdown);
        child = producer.child;
        const { request } = producer;
        const record = await writeHistory(request, project, marker, imports.length, answer);
        if (record.reply) record.reply.writer = v;
        imports.push(record);
        if (v === '2.0.26') {
          await assert.rejects(buildOpenCodeIndex({ sourceHome: env.OPENCODE_DB, repoRoot: project,
            snapshotBase: path.join(root, 'snapshots') }), { code: 'OPENCODE_SCHEMA_UNSUPPORTED' });
          console.log(JSON.stringify({ version: v, expectedRejection: 'OPENCODE_SCHEMA_UNSUPPORTED' }));
          continue;
        }
        const result = await verifyHistory(request, env.OPENCODE_DB, project, path.join(root, 'snapshots'), imports, v);
        console.log(JSON.stringify({ version: v, ...result }));
      } finally {
        local?.close();
        local?.closeAllConnections();
        shutdown.abort();
        await stop(child);
      }
    }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}

if (require.main === module) {
  (async () => upgrade(parseChain(process.argv.slice(2))))().catch(error => {
    console.error('OpenCode upgrade check failed', safeCode(error));
    process.exitCode = 1;
  });
}
module.exports = { parseChain, checkReplyStorage };
