#!/usr/bin/env node
'use strict';

const childProcess = require('node:child_process');
const assert = require('node:assert/strict');
const { zstdCompressSync } = require('node:zlib');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const packageMetadata = require('../package.json');
const { createOpenCodeFixture } = require('../test/helpers/opencode-fixture');

const repoRoot = path.join(__dirname, '..');
const packageRegistry = packageMetadata.publishConfig?.registry;
if (!packageRegistry) {
  throw new Error('package publishConfig.registry is required for package smoke');
}
const npmCommand = process.platform === 'win32'
  ? { command: process.env.ComSpec || 'cmd.exe', prefixArgs: ['/d', '/s', '/c', 'npm'] }
  : { command: 'npm', prefixArgs: [] };

function verifyPackagedHistorySkill(packageRoot) {
  const skillRoot = path.join(packageRoot, 'skills', 'history-retrieval');
  const pending = [path.join(skillRoot, 'SKILL.md')];
  const files = new Set();
  while (pending.length) {
    const file = pending.pop();
    const relative = path.relative(packageRoot, file).split(path.sep).join('/');
    if (files.has(relative)) continue;
    assert.ok(fs.statSync(file).isFile(), 'Missing packaged skill file: ' + relative);
    const content = fs.readFileSync(file, 'utf8');
    assert.ok(content.trim(), 'Empty packaged skill file: ' + relative);
    files.add(relative);
    for (const match of content.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const target = match[1].split('#')[0];
      if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      const resolved = path.resolve(path.dirname(file), target);
      const skillRelative = path.relative(skillRoot, resolved);
      assert.ok(skillRelative && !skillRelative.startsWith('..') && !path.isAbsolute(skillRelative),
        'Skill reference must be self-contained: ' + target);
      pending.push(resolved);
    }
  }
  return [...files].sort();
}

function run(command, args, options = {}) {
  const result = childProcess.spawnSync(command, args, {
    cwd: options.cwd || repoRoot,
    encoding: 'utf8',
    stdio: options.stdio || 'pipe',
    shell: options.shell || false,
    env: {
      ...process.env,
      ...options.env,
    },
  });
  if (result.status !== 0) {
    throw new Error([
      `${command} ${args.join(' ')} failed with exit code ${result.status}`,
      result.error ? result.error.stack || result.error.message : '',
      result.signal ? `signal: ${result.signal}` : '',
      result.stdout,
      result.stderr,
    ].filter(Boolean).join('\n'));
  }
  return result;
}

function normalizePackManifest(manifest) {
  const entries = Array.isArray(manifest)
    ? manifest
    : manifest && typeof manifest === 'object'
      ? Object.values(manifest)
      : [];
  if (entries.length !== 1 || !entries[0] || typeof entries[0].filename !== 'string') {
    throw new TypeError('npm pack --json must describe exactly one package artifact');
  }
  return entries[0];
}

function binCommand(bin, args) {
  if (process.platform !== 'win32') {
    return { command: bin, args, options: {} };
  }
  const quotePowerShellArg = (value) => `'${String(value).replace(/'/g, "''")}'`;
  const commandLine = ['&', quotePowerShellArg(bin), ...args.map(quotePowerShellArg)].join(' ');
  return {
    command: 'powershell.exe',
    args: [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      commandLine,
    ],
    options: {},
  };
}

async function removeTree(target) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await fsp.rm(target, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!['EBUSY', 'ENOTEMPTY', 'EPERM'].includes(error.code) || attempt === 19) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

async function stopChild(child) {
  if (!child) return;
  if (process.platform === 'win32') {
    childProcess.spawnSync('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  } else {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timeout = setTimeout(resolve, 3000);
    child.once('exit', () => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

async function launchPackagedServer(packagedServer, smokeRoot, serverArgs) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const port = await freePort();
    const child = childProcess.spawn(process.execPath, [
      packagedServer,
      ...serverArgs,
      '--port', String(port),
    ], {
      cwd: smokeRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => process.stdout.write(chunk));
    child.stderr.on('data', (chunk) => process.stderr.write(chunk));

    try {
      await waitForHttp(`http://127.0.0.1:${port}/`);
      return { child, port };
    } catch (error) {
      lastError = error;
      await stopChild(child);
    }
  }
  throw lastError;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function waitForHttp(url, timeoutMs = 10000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.get(url, (res) => {
        res.resume();
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 500) {
          resolve();
          return;
        }
        retry();
      });
      req.setTimeout(1000, () => {
        req.destroy(new Error('request timed out'));
      });
      req.on('error', retry);
    };

    const retry = () => {
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`Timed out waiting for ${url}`));
        return;
      }
      setTimeout(attempt, 250);
    };

    attempt();
  });
}

function requestText(url, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timed out requesting ${url}`));
    });
    req.on('error', reject);
  });
}

async function requestJson(url) {
  const response = await requestText(url);
  return {
    ...response,
    json: JSON.parse(response.body),
  };
}

function isPackageStatePayload(response) {
  const sourceKind = response?.json?.sourceKind;
  const sourcePresentationShape = sourceKind === 'codex'
    ? Array.isArray(response.json.codeModeRequests)
    : (sourceKind === 'claude-code' || sourceKind === 'deepseek-harness' || sourceKind === 'pi' || sourceKind === 'opencode' || sourceKind === 'workbuddy' || sourceKind === 'qoder' || sourceKind === 'antigravity')
      && !Object.hasOwn(response.json, 'codeModeRequests');
  return response.statusCode === 200
    && response.json
    && ['codex', 'claude-code', 'deepseek-harness', 'pi', 'opencode', 'workbuddy', 'qoder', 'antigravity'].includes(sourceKind)
    && response.json.totals
    && Array.isArray(response.json.supportedLocales)
    && response.json.eventKinds
    && sourcePresentationShape
    && response.json.projectSelected === true;
}

function summarizeResponse(response) {
  if (!response) return 'no response';
  const body = response.body || JSON.stringify(response.json || {});
  return `${response.statusCode} ${body.slice(0, 500)}`;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForPackageState(baseUrl, options = {}) {
  const timeoutMs = options.timeoutMs || 15000;
  const pollIntervalMs = options.pollIntervalMs || 100;
  const requestJsonImpl = options.requestJson || requestJson;
  const started = Date.now();
  let lastState = null;
  let jobId = '';

  while (Date.now() - started <= timeoutMs) {
    lastState = await requestJsonImpl(`${baseUrl}/api/state`);
    if (isPackageStatePayload(lastState)) return lastState;

    const job = lastState.json?.job;
    if (lastState.statusCode === 202 && job && typeof job.id === 'string') {
      jobId = job.id;
      if (job.status === 'failed') {
        throw new Error(`Indexing job failed during package smoke: ${job.error || 'unknown error'}`);
      }
      if (job.status === 'cancelled') {
        throw new Error(`Indexing job was cancelled during package smoke: ${job.error || 'cancelled'}`);
      }
    } else if (jobId) {
      const status = await requestJsonImpl(`${baseUrl}/api/project/status?jobId=${encodeURIComponent(jobId)}`);
      const statusJob = status.json?.job;
      if (statusJob?.status === 'failed') {
        throw new Error(`Indexing job failed during package smoke: ${statusJob.error || 'unknown error'}`);
      }
      if (statusJob?.status === 'cancelled') {
        throw new Error(`Indexing job was cancelled during package smoke: ${statusJob.error || 'cancelled'}`);
      }
      if (statusJob?.status === 'succeeded' && status.json.state) {
        const stateResponse = {
          statusCode: 200,
          headers: status.headers,
          body: JSON.stringify(status.json.state),
          json: status.json.state,
        };
        if (isPackageStatePayload(stateResponse)) return stateResponse;
      }
    }

    await wait(pollIntervalMs);
  }

  throw new Error(`/api/state did not reach the expected package smoke JSON shape within ${timeoutMs}ms; last response: ${summarizeResponse(lastState)}`);
}

// Verify the installed artifact through the same lazy-reading HTTP boundaries as the UI.
async function verifyPackageReading(baseUrl, state, expected) {
  assert.equal(state.sourceKind, expected.sourceKind);
  assert.equal(state.repoRoot, expected.repoRoot);
  assert.equal(state.sourceHome, expected.sourceHome);
  assert.equal(state.totals.sessionCount, expected.sessions.length);
  assert.deepEqual(state.sourceDiagnostics, {
    totalCount: 0, counts: {}, samples: [], truncatedCount: 0,
  });
  const get = async (route) => {
    const response = await requestJson(baseUrl + route);
    assert.equal(response.statusCode, 200, route + ': ' + summarizeResponse(response));
    return response.json;
  };
  const listed = await get('/api/sessions');
  assert.equal(listed.sessions.length, expected.sessions.length);
  for (const fixture of expected.sessions) {
    const session = listed.sessions.find((item) => item.sourceSessionId === fixture.id);
    assert.ok(session, 'Missing installed fixture Session: ' + fixture.id);
    assert.equal(session.sourceKind, expected.sourceKind);
    const prefix = '/api/sessions/' + encodeURIComponent(session.id);
    const timeline = await get(prefix + '/timeline?layer=main&limit=20');
    const event = timeline.events.find((item) => item.kind === 'user_message');
    assert.ok(event, 'Missing user message for ' + fixture.id);
    assert.ok(event.preview.includes(fixture.text), 'Timeline content for ' + fixture.id);
    const detail = await get(prefix + '/events/' + encodeURIComponent(event.id) + '/detail?layer=main');
    assert.equal(detail.id, event.id);
    assert.equal(detail.sourceKind, expected.sourceKind);
    assert.ok(JSON.stringify(detail.timelineSections).includes(fixture.text), 'Detail content for ' + fixture.id);
    assert.ok(event.rawRefs.length > 0);
    assert.deepEqual(detail.rawRefs, event.rawRefs);
    let matchedRecord = false;
    for (const ref of detail.rawRefs) {
      assert.ok(ref.rawId);
      const raw = await get(prefix + '/raw/' + encodeURIComponent(ref.rawId));
      assert.equal(raw.rawId, ref.rawId);
      assert.equal(raw.sourceKind, expected.sourceKind);
      assert.deepEqual(raw.sourceLocator, ref.sourceLocator);
      const record = JSON.parse(raw.raw);
      if (raw.raw.includes(fixture.text)) {
        assert.deepEqual(record, fixture.record);
        matchedRecord = true;
      }
    }
    assert.ok(matchedRecord, 'Raw content for ' + fixture.id);
    console.log(expected.sourceKind + ' ' + fixture.id + ': Timeline -> Detail -> Raw passed.');
  }
}

async function main() {
  let cacheDir = null;
  let smokeRoot = null;
  let tarballPath = null;
  let child = null;

  try {
    cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-analyzer-npm-cache-'));
    smokeRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'session analyzer package smoke-'));

    const pack = run(npmCommand.command, [...npmCommand.prefixArgs, 'pack', '--json'], {
      env: {
        npm_config_cache: cacheDir,
        npm_config_dry_run: 'false',
        npm_config_registry: packageRegistry,
      },
    });
    const manifest = normalizePackManifest(JSON.parse(pack.stdout));
    tarballPath = path.join(repoRoot, manifest.filename);

    const projectDir = path.join(smokeRoot, 'project');
    const codexHome = path.join(smokeRoot, 'codex-home');
    const claudeHome = path.join(smokeRoot, 'claude-home');
    const dshHome = path.join(smokeRoot, 'dsh-sessions');
    const piHome = path.join(smokeRoot, 'pi-agent');
    const workbuddyHome = path.join(smokeRoot, 'workbuddy-config');
    const workbuddySessionId = 'workbuddy-package-smoke';
    const workbuddyText = 'Verify the installed WorkBuddy / CodeBuddy adapter.';
    const workbuddyUser = { type: 'message', id: 'package-user', sessionId: workbuddySessionId,
      cwd: projectDir, timestamp: 1793400000000, role: 'user',
      content: [{ type: 'input_text', text: workbuddyText }] };
    const qoderHome = path.join(smokeRoot, 'qoder-home');
    const qoderSessionId = 'qoder-package-smoke';
    const qoderText = 'Verify the installed native Qoder adapter.';
    const qoderUser = {
      type: 'user', uuid: 'package-user', parentUuid: null, sessionId: qoderSessionId, cwd: projectDir,
      timestamp: '2026-11-01T00:00:00.000Z', permissionMode: 'default', userType: 'external',
      entrypoint: 'cli', version: '1.1.79-hotfix.19', gitBranch: '', isSidechain: false,
      message: { role: 'user', content: [{ type: 'text', text: qoderText }] },
    };
    const opencodeHome = path.join(smokeRoot, 'opencode-data');
    const opencodeDbPath = path.join(opencodeHome, 'opencode.db');
    const opencodeSessionId = 'ses_package_smoke';
    const opencodeText = 'Verify the installed OpenCode adapter without its CLI.';
    const claudeContainer = path.join(claudeHome, 'projects', '-package-smoke');
    const claudeSessionId = '11111111-1111-4111-8111-111111111111';
    await fsp.mkdir(projectDir, { recursive: true });
    const workbuddySessionDir = path.join(workbuddyHome, 'projects', 'package-smoke-project');
    await fsp.mkdir(workbuddySessionDir, { recursive: true });
    await fsp.writeFile(path.join(workbuddySessionDir, workbuddySessionId + '.jsonl'), JSON.stringify(workbuddyUser) + '\n', 'utf8');
    const qoderSessionDir = path.join(qoderHome, 'projects', 'package-smoke-project');
    await fsp.mkdir(qoderSessionDir, { recursive: true });
    await fsp.writeFile(path.join(qoderSessionDir, qoderSessionId + '.jsonl'), JSON.stringify(qoderUser) + '\n', 'utf8');
    const qoderDesktopDb = path.join(smokeRoot, 'qoder-desktop.sqlite');
    const { DatabaseSync } = require('node:sqlite');
    const qoderDb = new DatabaseSync(qoderDesktopDb);
    qoderDb.exec(`CREATE TABLE chat_sessions(session_id TEXT PRIMARY KEY, cwd TEXT, title TEXT, extra_json TEXT,
      conversation_mode TEXT, execution_kind TEXT, deleted_at TEXT, session_kind TEXT DEFAULT 'standard')`);
    qoderDb.prepare("INSERT INTO chat_sessions(session_id,cwd,title,extra_json,conversation_mode,execution_kind) VALUES(?,?,?,'{}','normal','local')")
      .run(qoderSessionId, projectDir, 'Packaged Qoder desktop title');
    qoderDb.close();

    const antigravityHome = path.join(smokeRoot, 'antigravity-home');
    const antigravitySessionId = 'antigravity-package-smoke';
    const antigravityText = 'Verify the installed native Antigravity adapter.';
    const antigravityUser = {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-27T00:00:00.000Z',
      content: antigravityText,
    };
    const antigravityLogDir = path.join(antigravityHome, 'brain', antigravitySessionId, '.system_generated', 'logs');
    await fsp.mkdir(antigravityLogDir, { recursive: true });
    await fsp.writeFile(path.join(antigravityLogDir, 'transcript_full.jsonl'), JSON.stringify(antigravityUser) + '\n', 'utf8');
    const antigravityDb = new DatabaseSync(path.join(antigravityHome, 'conversation_summaries.db'));
    antigravityDb.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT,
      status TEXT, source TEXT, project_id TEXT, group_id TEXT, agent_name TEXT, parent_conversation_id TEXT,
      nesting_depth INTEGER, last_modified_time TEXT);
      CREATE TABLE conversation_parents(conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL) WITHOUT ROWID;`);
    antigravityDb.prepare(`INSERT INTO conversation_summaries(conversation_id,title,workspace_uris,status,source,project_id,group_id,agent_name,parent_conversation_id,nesting_depth,last_modified_time)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(antigravitySessionId, 'Packaged Antigravity title', JSON.stringify([pathToFileURL(projectDir).href]), 'DONE', 'cli', '', '', '', '', 0, '2026-12-27T00:00:00.000Z');
    antigravityDb.close();

    const opencodeFixture = createOpenCodeFixture({ dbPath: opencodeDbPath, repoRoot: projectDir,
      sessionId: opencodeSessionId, userText: opencodeText });
    const opencodeUser = JSON.parse(JSON.stringify(opencodeFixture.db.prepare('SELECT * FROM session_message WHERE id = ?').get(opencodeFixture.messageId)));
    opencodeFixture.close();
    await fsp.mkdir(path.join(codexHome, 'sessions'), { recursive: true });
    await fsp.mkdir(claudeContainer, { recursive: true });
    const piSessionDir = path.join(piHome, 'sessions', '--package-smoke-project--');
    await fsp.mkdir(piSessionDir, { recursive: true });
    const piSessionId = '44444444-4444-4444-8444-444444444444';
    const piText = 'Verify the installed pi adapter.';
    const piUser = {
      type: 'message', id: 'package-smoke-user', parentId: null,
      timestamp: '2026-10-22T00:00:01.000Z',
      message: { role: 'user', content: [{ type: 'text', text: piText }], timestamp: 1792627201000 },
    };
    await fsp.writeFile(path.join(piSessionDir, 'package-smoke.jsonl'), [
      { type: 'session', version: 3, id: piSessionId, cwd: projectDir, timestamp: '2026-10-22T00:00:00.000Z' },
      piUser,
    ].map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf8');
    const dshSessionDir = path.join(dshHome, '-package-smoke-project-', 'session-package-smoke');
    await fsp.mkdir(dshSessionDir, { recursive: true });
    const codexSessionId = '22222222-2222-4222-8222-222222222222';
    const codexText = 'Verify the installed Codex adapter.';
    const codexUser = {
      type: 'event_msg', timestamp: '2026-08-03T00:00:01.000Z',
      payload: { type: 'user_message', message: codexText },
    };
    const codexRecords = [
      { type: 'session_meta', timestamp: '2026-08-03T00:00:00.000Z',
        payload: { id: codexSessionId, cwd: projectDir } },
      codexUser,
    ];
    await fsp.writeFile(path.join(codexHome, 'sessions', 'rollout-package-smoke.jsonl'),
      codexRecords.map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf8');
    const codexSessions = [{ id: codexSessionId, text: codexText, record: codexUser }];
    if (typeof zstdCompressSync === 'function') {
      const id = '33333333-3333-4333-8333-333333333333';
      const realtimeText = 'Read the installed compressed Codex realtime history.';
      const user = { type: 'realtime_item', timestamp: codexUser.timestamp,
        payload: { type: 'transcript_segment', id: 'package-segment', realtime_session_id: 'package-realtime', role: 'user', text: realtimeText } };
      const records = [{ ...codexRecords[0], payload: { id, cwd: projectDir } }, user];
      await fsp.writeFile(path.join(codexHome, 'sessions', 'rollout-package-smoke-zstd.jsonl.zst'),
        Buffer.concat(records.map((record) => zstdCompressSync(Buffer.from(JSON.stringify(record) + '\n')))));
      codexSessions.push({ id, text: realtimeText, record: user });
    } else {
      console.log('SKIP Codex Zstd package reading: Node built-in Zstd is unavailable.');
    }
    const claudeBase = {
      isSidechain: false,
      userType: 'external',
      entrypoint: 'cli',
      cwd: projectDir,
      sessionId: claudeSessionId,
      version: '2.1.220',
      gitBranch: 'main',
    };
    const claudeRecords = [
      {
        ...claudeBase,
        parentUuid: null,
        type: 'mode',
        mode: 'normal',
        uuid: 'package-smoke-mode',
        timestamp: '2026-08-03T00:00:00.000Z',
      },
      {
        ...claudeBase,
        parentUuid: 'package-smoke-mode',
        promptId: 'package-smoke-prompt',
        type: 'user',
        message: { role: 'user', content: 'Verify the installed Claude Code adapter.' },
        uuid: 'package-smoke-user',
        timestamp: '2026-08-03T00:00:01.000Z',
      },
    ];
    await fsp.writeFile(
      path.join(claudeContainer, `${claudeSessionId}.jsonl`),
      `${claudeRecords.map((record) => JSON.stringify(record)).join('\n')}\n`,
      'utf8',
    );
    const dshSessionId = 'session-package-smoke';
    const dshRecords = [
      {
        type: 'session', version: 0, id: dshSessionId, createdAt: 1,
        cwd: projectDir, delegationDepth: 0,
      },
      { type: 'turn/start', seq: 0, time: 2, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: 3, data: { turn: 1, step: 1 } },
      {
        type: 'user/message', seq: 2, time: 4, surfaceOp: 'append',
        data: {
          role: 'user', source: { kind: 'user' },
          id: 'package-smoke-user-message',
          content: [{ type: 'text', text: 'Verify the installed DeepSeek Harness adapter.' }],
        },
      },
      {
        type: 'assistant/message', seq: 3, time: 5, surfaceOp: 'append',
        data: {
          turn: 1, step: 1,
          message: {
            role: 'assistant',
            source: { kind: 'model', provider: 'smoke', model: 'smoke-model' },
            id: 'package-smoke-assistant-message',
            content: [{ type: 'text', text: 'DeepSeek Harness package smoke passed.' }],
          },
        },
      },
      { type: 'step/end', seq: 4, time: 6, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: 5, time: 7, data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    await fsp.writeFile(
      path.join(dshSessionDir, 'session.jsonl'),
      `${dshRecords.map((record) => JSON.stringify(record)).join('\n')}\n`,
      'utf8',
    );
    const dshSessions = [{ id: dshSessionId,
      text: dshRecords[3].data.content[0].text, record: dshRecords[3] }];
    if (typeof zstdCompressSync === 'function') {
      const id = 'session-package-smoke-zstd';
      const directory = path.join(dshHome, '-package-smoke-project-', id);
      await fsp.mkdir(directory, { recursive: true });
      const records = dshRecords.map((record, i) => i === 0 ? { ...record, id } : record);
      // The writer stores the header in its own independently decodable frame.
      await fsp.writeFile(path.join(directory, 'session.jsonl.zstd'), Buffer.concat(
        records.map((record) => zstdCompressSync(Buffer.from(JSON.stringify(record) + '\n'))),
      ));
      dshSessions.push({ id, text: records[3].data.content[0].text, record: records[3] });
    } else {
      console.log('SKIP DeepSeek Zstd package reading: Node built-in Zstd is unavailable.');
    }
    await fsp.writeFile(path.join(smokeRoot, 'package.json'), JSON.stringify({
      name: 'session-analyzer-package-smoke',
      version: '0.0.0',
      private: true,
    }, null, 2), 'utf8');

    run(npmCommand.command, [...npmCommand.prefixArgs, 'install', '--omit=dev', '--no-audit', '--no-fund', '--prefix', smokeRoot, tarballPath], {
      cwd: smokeRoot,
      env: {
        npm_config_cache: cacheDir,
        npm_config_dry_run: 'false',
        npm_config_registry: packageRegistry,
      },
    });

    const bin = process.platform === 'win32'
      ? path.join(smokeRoot, 'node_modules', '.bin', 'session-analyzer.cmd')
      : path.join(smokeRoot, 'node_modules', '.bin', 'session-analyzer');
    const helpCommand = binCommand(bin, ['--help']);
    const help = run(helpCommand.command, helpCommand.args, {
      cwd: smokeRoot,
      ...helpCommand.options,
    });
    if (!help.stdout.includes('session-analyzer [--repo <repo-path>]')) {
      throw new Error('Installed CLI help did not include the expected usage line');
    }
    if (!help.stdout.includes('--source <source>')) {
      throw new Error('Installed CLI help did not include transcript source selection');
    }
    assert.ok(help.stdout.includes('--pi-home <path>'), 'Installed CLI must expose the pi agent directory option');
    assert.ok(help.stdout.includes('--workbuddy-home <path>'), 'Installed CLI must expose WorkBuddy / CodeBuddy config-root selection');
    assert.ok(help.stdout.includes('--qoder-home <path>'), 'Installed CLI must expose Qoder home-directory selection');
    assert.ok(help.stdout.includes('--antigravity-home <path>'), 'Installed CLI must expose Antigravity home-directory selection');
    assert.ok(help.stdout.includes('--opencode-home <path>'), 'Installed CLI must expose OpenCode directory/database selection');

    const packagedServer = path.join(smokeRoot, 'node_modules', 'session-analyzer', 'server.js');
    const packageRoot = path.dirname(packagedServer);
    for (const relative of ['src/history-cli.js', 'src/history-browser-open.js', 'src/history-server.js', 'src/history-service.js', 'src/history-read-budget.js', 'src/history-presentation.js', 'src/history-search-groups.js', 'src/history-source-locator.js', 'src/history-source-observation.js', 'src/history-artifacts.js', 'skills/history-retrieval/SKILL.md', 'skills/history-retrieval/references/source-observation.md']) {
      assert.ok((await fsp.stat(path.join(packageRoot, relative))).isFile(), 'Missing packaged history file: ' + relative);
    }
    verifyPackagedHistorySkill(packageRoot);
    const historyHelpCommand = binCommand(bin, ['history', '--help']);
    const historyHelp = run(historyHelpCommand.command, historyHelpCommand.args, { cwd: smokeRoot, ...historyHelpCommand.options });
    assert.ok(historyHelp.stdout.includes('history serve'), 'Installed CLI must expose history help');
    assert.ok(historyHelp.stdout.includes('history observe'), 'Installed CLI must expose explicit source observation');
    const exportHelpCommand = binCommand(bin, ['export-static', '--help']);
    const exportHelp = run(exportHelpCommand.command, exportHelpCommand.args, { cwd: smokeRoot, ...exportHelpCommand.options });
    assert.ok(exportHelp.stdout.includes('--agent-text'), 'Installed CLI must expose the static export text surface');
    let launched = await launchPackagedServer(packagedServer, smokeRoot, [
      '--repo', projectDir,
      '--codex-home', codexHome,
    ]);
    child = launched.child;
    let baseUrl = `http://127.0.0.1:${launched.port}`;
    const codexState = await waitForPackageState(baseUrl);
    await verifyPackageReading(baseUrl, codexState.json, {
      sourceKind: 'codex', repoRoot: projectDir, sourceHome: codexHome,
      sessions: codexSessions,
    });
    if (codexState.json.sourceKind !== 'codex') {
      throw new Error(`Installed Codex package smoke reported unexpected sourceKind: ${codexState.json.sourceKind}`);
    }
    let html = await requestText(`${baseUrl}/`);
    if (html.statusCode !== 200 || !html.body.includes('src="/assets/app.js"')) {
      throw new Error('Installed Codex root HTML did not reference the generated browser bundle');
    }

    await stopChild(child);
    child = null;
    launched = await launchPackagedServer(packagedServer, smokeRoot, [
      '--source', 'claude-code',
      '--repo', projectDir,
      '--claude-home', claudeHome,
    ]);
    child = launched.child;
    baseUrl = `http://127.0.0.1:${launched.port}`;
    const claudeState = await waitForPackageState(baseUrl);
    await verifyPackageReading(baseUrl, claudeState.json, {
      sourceKind: 'claude-code', repoRoot: projectDir, sourceHome: claudeHome,
      sessions: [{ id: claudeSessionId, text: claudeRecords[1].message.content, record: claudeRecords[1] }],
    });
    if (claudeState.json.sourceKind !== 'claude-code') {
      throw new Error(`Installed Claude package smoke reported unexpected sourceKind: ${claudeState.json.sourceKind}`);
    }
    if (claudeState.json.totals.sessionCount !== 1) {
      throw new Error(`Installed Claude package smoke expected one indexed Session, received: ${claudeState.json.totals.sessionCount}`);
    }
    html = await requestText(`${baseUrl}/`);
    if (html.statusCode !== 200 || !html.body.includes('src="/assets/app.js"')) {
      throw new Error('Installed Claude root HTML did not reference the generated browser bundle');
    }

    await stopChild(child);
    child = null;
    launched = await launchPackagedServer(packagedServer, smokeRoot, [
      '--source', 'deepseek-harness',
      '--repo', projectDir,
      '--dsh-home', dshHome,
    ]);
    child = launched.child;
    baseUrl = `http://127.0.0.1:${launched.port}`;
    const dshState = await waitForPackageState(baseUrl);
    await verifyPackageReading(baseUrl, dshState.json, {
      sourceKind: 'deepseek-harness', repoRoot: projectDir, sourceHome: dshHome,
      sessions: dshSessions,
    });
    html = await requestText(`${baseUrl}/`);
    if (html.statusCode !== 200 || !html.body.includes('src="/assets/app.js"')) {
      throw new Error('Installed DeepSeek Harness root HTML did not reference the generated browser bundle');
    }
    await stopChild(child);
    child = null;
    launched = await launchPackagedServer(packagedServer, smokeRoot, [
      '--source', 'pi', '--repo', projectDir, '--pi-home', piHome,
    ]);
    child = launched.child;
    baseUrl = `http://127.0.0.1:${launched.port}`;
    const piState = await waitForPackageState(baseUrl);
    await verifyPackageReading(baseUrl, piState.json, {
      sourceKind: 'pi', repoRoot: projectDir, sourceHome: piHome,
      sessions: [{ id: piSessionId, text: piText, record: piUser }],
    });
    html = await requestText(`${baseUrl}/`);
    assert.ok(html.statusCode === 200 && html.body.includes('src="/assets/app.js"'),
      'Installed pi root HTML must reference the generated browser bundle');
    await stopChild(child);
    child = null;
    launched = await launchPackagedServer(packagedServer, smokeRoot, [
      '--source', 'opencode', '--repo', projectDir, '--opencode-home', opencodeDbPath,
    ]);
    child = launched.child;
    baseUrl = `http://127.0.0.1:${launched.port}`;
    const opencodeState = await waitForPackageState(baseUrl);
    await verifyPackageReading(baseUrl, opencodeState.json, {
      sourceKind: 'opencode', repoRoot: projectDir, sourceHome: opencodeDbPath,
      sessions: [{ id: opencodeSessionId, text: opencodeText, record: opencodeUser }],
    });
    await stopChild(child);
    child = null;
    launched = await launchPackagedServer(packagedServer, smokeRoot, [
      '--source', 'workbuddy', '--repo', projectDir, '--workbuddy-home', workbuddyHome,
    ]);
    child = launched.child;
    baseUrl = `http://127.0.0.1:${launched.port}`;
    const workbuddyState = await waitForPackageState(baseUrl);
    await verifyPackageReading(baseUrl, workbuddyState.json, {
      sourceKind: 'workbuddy', repoRoot: projectDir, sourceHome: workbuddyHome,
      sessions: [{ id: workbuddySessionId, text: workbuddyText, record: workbuddyUser }],
    });
    await stopChild(child);
    child = null;
    launched = await launchPackagedServer(packagedServer, smokeRoot, [
      '--source', 'qoder', '--repo', projectDir, '--qoder-home', qoderHome, '--qoder-desktop-db', qoderDesktopDb,
    ]);
    child = launched.child;
    baseUrl = `http://127.0.0.1:${launched.port}`;
    const qoderState = await waitForPackageState(baseUrl);
    assert.equal(JSON.parse((await requestText(baseUrl + '/api/sessions')).body).sessions[0].title, 'Packaged Qoder desktop title');
    await verifyPackageReading(baseUrl, qoderState.json, {
      sourceKind: 'qoder', repoRoot: projectDir, sourceHome: qoderHome,
      sessions: [{ id: qoderSessionId, text: qoderText, record: qoderUser }],
    });
    await stopChild(child);
    child = null;
    launched = await launchPackagedServer(packagedServer, smokeRoot, [
      '--source', 'antigravity', '--repo', projectDir, '--antigravity-home', antigravityHome,
    ]);
    child = launched.child;
    baseUrl = `http://127.0.0.1:${launched.port}`;
    const antigravityState = await waitForPackageState(baseUrl);
    assert.equal(JSON.parse((await requestText(baseUrl + '/api/sessions')).body).sessions[0].title, 'Packaged Antigravity title');
    await verifyPackageReading(baseUrl, antigravityState.json, {
      sourceKind: 'antigravity', repoRoot: projectDir, sourceHome: antigravityHome,
      sessions: [{ id: antigravitySessionId, text: antigravityText, record: antigravityUser }],
    });
    await stopChild(child);
    child = null;
    for (const fixture of [
      { source: 'codex', rootOption: '--codex-home', home: codexHome, text: codexText, count: codexSessions.length },
      { source: 'claude-code', rootOption: '--claude-home', home: claudeHome, text: claudeRecords[1].message.content, count: 1 },
      { source: 'deepseek-harness', rootOption: '--dsh-home', home: dshHome, text: dshSessions[0].text, count: dshSessions.length },
      { source: 'pi', rootOption: '--pi-home', home: piHome, text: piText, count: 1 },
      { source: 'opencode', rootOption: '--opencode-home', home: opencodeHome, text: opencodeText, count: 1 },
      { source: 'workbuddy', rootOption: '--workbuddy-home', home: workbuddyHome, text: workbuddyText, count: 1 },
      { source: 'qoder', rootOption: '--qoder-home', home: qoderHome, text: qoderText, count: 1, extraArgs: ['--qoder-desktop-db', qoderDesktopDb] },
      { source: 'antigravity', rootOption: '--antigravity-home', home: antigravityHome, text: antigravityText, count: 1 },
    ]) {
      launched = await launchPackagedServer(packagedServer, smokeRoot, [
        'history', 'serve', '--source', fixture.source, '--repo', projectDir, fixture.rootOption, fixture.home, ...(fixture.extraArgs || []),
      ]);
      child = launched.child;
      const endpoint = `http://127.0.0.1:${launched.port}`;
      const history = (operation, input = {}, usePresentationDefault = false) => {
        // Keep the legacy durable-reference flow explicit, and check the default separately below.
        const requestInput = operation === 'open' || usePresentationDefault ? input : { presentation: 'full', ...input };
        const result = run(process.execPath, [packagedServer, 'history', operation, '--endpoint', endpoint, '--input', JSON.stringify(requestInput), ...(operation === 'open' ? ['--no-browser'] : [])], { cwd: smokeRoot });
        const response = JSON.parse(result.stdout);
        assert.equal(response.producer, 'session-analyzer');
        assert.equal(response.operation, `history.${operation}`);
        assert.equal(response.schemaVersion, 1);
        assert.equal(response.error, undefined);
        return response;
      };
      const status = history('status');
      assert.equal(status.coverage.repo, projectDir);
      assert.equal(status.coverage.source, fixture.source);
      assert.equal(status.coverage.sessionCount, fixture.count);
      const defaultSearch = history('search', { query: fixture.text, kind: 'user_message', limit: 1 }, true);
      assert.equal(defaultSearch.presentation, 'compact');
      assert.match(defaultSearch.items[0].ref, /^hr1\./u);
      const defaultRead = history('read', { refs: [defaultSearch.items[0].ref], contextRef: defaultSearch.contextRef,
        parts: ['projection'] }, true);
      assert.equal(defaultRead.presentation, 'compact');
      assert.match(defaultRead.items[0].evidenceRef, /^er2\./u);
      assert.ok(defaultRead.items[0].parts[0].text.includes(fixture.text));
      const search = history('search', { queries: [fixture.text], kind: 'user_message', limit: 1 });
      assert.equal(search.items.length, 1);
      if (fixture.source === 'codex') {
        assert.equal(status.capabilities.sourceObservation.supported, true);
        const observed = history('observe', { callerSessionId: search.items[0].sessionId,
          presentation: 'compact', contextRef: status.contextRef });
        assert.equal(observed.coverageRef, status.contextRef);
        assert.equal(observed.observation.strength, 'metadata_only');
        assert.equal(observed.observation.caller.indexedSessionMatched, true);
        assert.equal(observed.observation.partial, false);
        assert.ok(observed.observation.counts.metadata_unchanged >= fixture.count);
        assert.equal(observed.hasMore, false);
        assert.equal(observed.nextCursor, null);
      } else assert.equal(status.capabilities.sourceObservation.supported, false);
      const grouped = history('search', { groups: [{ id: 'specific', query: fixture.text, kind: 'user_message', limit: 1 }, { id: 'absent', query: '__missing_history_smoke_token__' }] });
      assert.equal(grouped.groups[0].items.length, 1);
      assert.equal(grouped.groups[1].scan.matchedEvents, 0);
      assert.equal(search.scan.order, 'diverse');
      const scoped = history('search', { queries: [fixture.text], session: search.items[0].sessionId, order: 'session' });
      assert.equal(scoped.scan.scopedSessions, 1);
      assert.equal(scoped.scan.matchedSessions, 1);
      assert.ok(scoped.items.every((item) => item.sessionId === search.items[0].sessionId));
      for (const clue of ['--help', '-h']) {
        const literal = run(process.execPath, [packagedServer, 'history', 'search', '--endpoint', endpoint, '--query', clue, '--limit', '1'], { cwd: smokeRoot });
        const literalResult = JSON.parse(literal.stdout);
        assert.equal(literalResult.operation, 'history.search');
        assert.equal(literalResult.error, undefined);
      }
      const refs = [search.items[0].ref];
      assert.equal(history('context', { refs, contextRef: search.contextRef }).items.length, 1);
      const read = history('read', { refs, parts: ['message', 'raw', 'raw'], contextRef: search.contextRef });
      assert.equal(read.items[0].parts.length, 2);
      assert.ok(read.items[0].parts.some((part) => part.part === 'message' && part.text.includes(fixture.text)));
      assert.ok(read.items[0].rawRefs.length);
      const raw = history('read', { refs: [read.items[0].rawRefs[0]], parts: ['raw'], length: 10000 });
      assert.ok(JSON.parse(raw.items[0].parts[0].text).rawId);
      if (fixture.source === 'codex') {
        const plainHit = history('search', { query: fixture.text, session: codexSessions[0].id, limit: 1 });
        const links = history('read', { refs: [plainHit.items[0].ref], parts: ['raw'] });
        const record = JSON.parse(history('read', { refs: [links.items[0].rawRefs[0]], parts: ['raw'], length: 10000 }).items[0].parts[0].text);
        const source = { sourcePath: record.sourceLocator.file, locator: { type: 'jsonl-line', line: record.sourceLocator.line } };
        const direct = history('read', { source, length: 10000 });
        assert.equal(direct.source.verification, 'unverified_legacy_locator');
        assert.ok(direct.items[0].parts[0].text.includes(fixture.text));
        const verified = history('read', { source: { sourceRef: direct.source.sourceRef, locator: source.locator } });
        assert.equal(verified.source.verification, 'source_snapshot_verified');
      }
      const compact = history('search', { queries: [fixture.text], kind: 'user_message', limit: 1,
        presentation: 'compact', contextRef: status.contextRef });
      assert.equal(compact.coverageRef, status.contextRef);
      assert.match(compact.items[0].ref, /^hr1\./u);
      const compactRefs = [compact.items[0].ref];
      const fullWindow = history('context', { refs: compactRefs, contextRef: status.contextRef,
        presentation: 'compact', view: 'full', limit: 2, length: 50 });
      assert.ok(fullWindow.items[0].eventIndexes.length);
      assert.ok(fullWindow.events.length);
      const compactRead = history('read', { refs: compactRefs, contextRef: status.contextRef,
        presentation: 'compact', parts: ['message'], textFormat: 'text' });
      assert.match(compactRead.items[0].evidenceRef, /^er2\./u);
      assert.ok(history('read', { refs: [compactRead.items[0].evidenceRef], parts: ['projection'] }).items[0].parts[0].text.includes(fixture.text));
      const opened = history('open', { refs: compactRefs, contextRef: status.contextRef });
      assert.equal(opened.targetVerified, true);
      assert.equal(opened.viewerReady, true);
      assert.equal(opened.browserOpenRequested, false);
      assert.equal(opened.browser.status, 'skipped');
      assert.equal(opened.target.sessionId, search.items[0].sessionId);
      assert.equal(opened.target.eventId, search.items[0].eventId);
      const viewer = new URL(opened.url);
      assert.equal(new URLSearchParams(viewer.hash.slice(1)).get('ref'), opened.evidenceRef);
      const viewerHtml = await requestText(viewer.origin + '/');
      assert.equal(viewerHtml.statusCode, 200);
      assert.ok(viewerHtml.body.includes('src="/assets/app.js"'));
      const resolved = await requestText(viewer.origin + '/api/history/resolve?ref=' + encodeURIComponent(opened.evidenceRef));
      assert.equal(resolved.statusCode, 200);
      const resolvedBody = JSON.parse(resolved.body);
      assert.equal(resolvedBody.target.eventId, opened.target.eventId);
      assert.ok(resolvedBody.excerpt.text.includes(fixture.text));
      const viewerState = await requestText(viewer.origin + '/api/state');
      assert.equal(JSON.parse(viewerState.body).historyViewer.fixedScope, true);
      assert.equal(new URL(history('open', { refs: [opened.evidenceRef] }).url).origin, viewer.origin);
      await stopChild(child);
      child = null;
      console.log(fixture.source + ': packaged history status -> search -> context -> read -> raw -> open passed.');
    }
    console.log('Codex, Claude Code, DeepSeek Harness, pi, OpenCode, WorkBuddy / CodeBuddy, Qoder, and Antigravity UI and history package smoke passed.');
  } finally {
    await stopChild(child);
    if (tarballPath) {
      await fsp.rm(tarballPath, { force: true });
    }
    if (smokeRoot) await removeTree(smokeRoot);
    if (cacheDir) await removeTree(cacheDir);
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  isPackageStatePayload,
  normalizePackManifest,
  packageRegistry,
  verifyPackageReading,
  verifyPackagedHistorySkill,
  waitForPackageState,
};
