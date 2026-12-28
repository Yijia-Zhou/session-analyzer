'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createServer, discoverProjectsForSource, resolveSourceMutation } = require('../server');
const {
  adapterForSession,
  getSourceAdapter,
  queryForIndex,
  validateIndexOwnership,
} = require('../src/source-adapters');
const { strictClaudeIndexFromComplete } = require('./strict-claude-fixture');
const { defaultOpenCodeHome } = require('../src/opencode-storage');
const { interpretProjectPath } = require('../src/shared/project-path');
const { DatabaseSync } = require('node:sqlite');
const { pathToFileURL } = require('node:url');

const codexFixtureHome = path.join(__dirname, 'fixtures', 'codex-home');
const codexFixtureRepo = 'G:\\vibe\\term-agent';

async function makeClaudeFixture(t) {
  const claudeHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-analyzer-source-switch-'));
  t.after(() => fsp.rm(claudeHome, { recursive: true, force: true }));
  const repoRoot = path.join(claudeHome, 'repo');
  const container = path.join(claudeHome, 'projects', '-switch-fixture');
  const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await fsp.mkdir(repoRoot, { recursive: true });
  const records = [
    {
      isSidechain: false,
      userType: 'external',
      entrypoint: 'cli',
      cwd: repoRoot,
      sessionId,
      version: '2.1.220',
      type: 'user',
      parentUuid: null,
      promptId: 'switch-prompt',
      uuid: '11111111-1111-4111-8111-111111111111',
      timestamp: '2026-08-07T10:00:00.000Z',
      message: { role: 'user', content: 'Switch fixture task' },
    },
    {
      isSidechain: false,
      userType: 'external',
      entrypoint: 'cli',
      cwd: repoRoot,
      sessionId,
      version: '2.1.220',
      type: 'assistant',
      parentUuid: '11111111-1111-4111-8111-111111111111',
      promptId: 'switch-prompt',
      uuid: '22222222-2222-4222-8222-222222222222',
      timestamp: '2026-08-07T10:00:01.000Z',
      message: {
        id: 'switch-message',
        role: 'assistant',
        content: [{ type: 'text', text: 'Switched fixture reply' }],
      },
    },
  ];
  await fsp.mkdir(container, { recursive: true });
  await fsp.writeFile(
    path.join(container, `${sessionId}.jsonl`),
    `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8',
  );
  return { claudeHome, repoRoot };
}

async function startServer(t, options = {}) {
  const server = createServer(null, 0, options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))));
  return `http://127.0.0.1:${server.address().port}`;
}

async function requestJson(base, pathname, options = {}) {
  const response = await fetch(`${base}${pathname}`, options);
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

function jsonRequestOptions(body) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

async function waitForJob(base, jobId, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { status, json } = await requestJson(base, `/api/project/status?jobId=${encodeURIComponent(jobId)}`);
    if (status === 200 && json?.job && ['succeeded', 'failed', 'cancelled'].includes(json.job.status)) {
      return json.job;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for project indexing job');
}

test('POST /api/source validates source, homes, body shape, and payload size', async (t) => {
  const fixture = await makeClaudeFixture(t);
  const base = await startServer(t, {
    source: 'codex',
    codexHome: codexFixtureHome,
    claudeHome: path.join(fixture.claudeHome, 'unused'),
  });

  const invalidBodies = [
    'not json',
    'null',
    '[]',
    '{}',
    JSON.stringify({ source: false }),
    JSON.stringify({ source: 0 }),
    JSON.stringify({ source: '' }),
    JSON.stringify({ source: 'all' }),
    JSON.stringify({ source: 'codex', codexHome: '' }),
    JSON.stringify({ source: 'codex', codexHome: 123 }),
    JSON.stringify({ source: 'codex', claudeHome: '   ' }),
    JSON.stringify({ source: 'pi', piHome: '   ' }),
    JSON.stringify({ source: 'opencode', opencodeHome: '   ' }),
    JSON.stringify({ source: 'workbuddy', workbuddyHome: '   ' }),
    JSON.stringify({ source: 'workbuddy', sourceConfigs: { workbuddy: { home: '' } } }),
    JSON.stringify({ source: 'qoder', qoderHome: '   ' }),
    JSON.stringify({ source: 'qoder', sourceConfigs: { qoder: { home: '' } } }),
    JSON.stringify({ source: 'antigravity', antigravityHome: '   ' }),
    JSON.stringify({ source: 'antigravity', sourceConfigs: { antigravity: { home: '' } } }),
    JSON.stringify({ source: 'opencode', sourceConfigs: { opencode: { home: '' } } }),
    JSON.stringify({ source: 'pi', sourceConfigs: { pi: { home: '' } } }),
    JSON.stringify({ source: 'codex', sourceConfigs: { codex: '/not-an-object' } }),
    JSON.stringify({ source: 'codex', sourceConfigs: { codex: { home: '' } } }),
    JSON.stringify({ source: 'codex', unknownField: true }),
  ];
  for (const body of invalidBodies) {
    const result = await requestJson(base, '/api/source', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    assert.equal(result.status, 400, `expected 400 for body ${body}`);
  }

  const oversized = await requestJson(base, '/api/source', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: 'codex', codexHome: 'x'.repeat(70 * 1024) }),
  });
  assert.equal(oversized.status, 413);

  const state = await requestJson(base, '/api/state');
  assert.equal(state.status, 409);
  assert.equal(state.json.details.sourceKind, 'codex');
  assert.equal(state.json.details.codexHome, path.resolve(codexFixtureHome));
  assert.equal(state.json.details.claudeHome, path.resolve(fixture.claudeHome, 'unused'));
  assert.deepEqual(state.json.details.sourceConfigs, {
    codex: { home: path.resolve(codexFixtureHome) },
    'claude-code': { home: path.resolve(fixture.claudeHome, 'unused') },
    'deepseek-harness': { home: path.join(os.homedir(), '.dsh', 'sessions') },
    pi: { home: path.resolve(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent')) },
    opencode: { home: path.resolve(defaultOpenCodeHome()) },
    workbuddy: { home: path.resolve(process.env.CODEBUDDY_CONFIG_DIR || path.join(os.homedir(), '.codebuddy')) },
    qoder: { home: path.join(os.homedir(), '.qoder-cn') },
    antigravity: { home: path.join(os.homedir(), '.gemini', 'antigravity-cli') },
  });
  assert.deepEqual(state.json.details.sourceOptions, [
    { kind: 'codex', label: 'Codex', homeOption: 'codexHome', homeLabel: 'Codex home' },
    { kind: 'claude-code', label: 'Claude Code', homeOption: 'claudeHome', homeLabel: 'Claude home' },
    { kind: 'deepseek-harness', label: 'DeepSeek Harness', homeOption: 'dshHome', homeLabel: 'DeepSeek sessions root' },
    { kind: 'pi', label: 'pi', homeOption: 'piHome', homeLabel: 'pi agent directory' },
    { kind: 'opencode', label: 'OpenCode', homeOption: 'opencodeHome', homeLabel: 'OpenCode data directory or SQLite database' },
    { kind: 'workbuddy', label: 'WorkBuddy / CodeBuddy', homeOption: 'workbuddyHome', homeLabel: 'WorkBuddy / CodeBuddy config root' },
    { kind: 'qoder', label: 'Qoder', homeOption: 'qoderHome', homeLabel: 'Qoder home' },
    { kind: 'antigravity', label: 'Antigravity', homeOption: 'antigravityHome', homeLabel: 'Antigravity home' },
  ]);
  assert.deepEqual(state.json.details.supportedSources, ['codex', 'claude-code', 'deepseek-harness', 'pi', 'opencode', 'workbuddy', 'qoder', 'antigravity']);
});

test('POST /api/source switches source and exposes unified configuration payloads', async (t) => {
  const fixture = await makeClaudeFixture(t);
  const base = await startServer(t, {
    source: 'codex',
    codexHome: codexFixtureHome,
    claudeHome: path.join(fixture.claudeHome, 'unused'),
  });

  const initialProjects = await requestJson(base, '/api/projects');
  assert.equal(initialProjects.status, 200);
  assert.equal(initialProjects.json.sourceKind, 'codex');
  assert.equal(initialProjects.json.codexHome, path.resolve(codexFixtureHome));
  assert.equal(initialProjects.json.claudeHome, path.resolve(fixture.claudeHome, 'unused'));
  assert.equal(initialProjects.json.sourceConfigs.codex.home, path.resolve(codexFixtureHome));
  assert.equal(initialProjects.json.sourceConfigs['claude-code'].home, path.resolve(fixture.claudeHome, 'unused'));
  assert.deepEqual(initialProjects.json.supportedSources, ['codex', 'claude-code', 'deepseek-harness', 'pi', 'opencode', 'workbuddy', 'qoder', 'antigravity']);
  assert.ok(initialProjects.json.projects.some((project) => project.repoRoot === codexFixtureRepo));

  const switched = await requestJson(
    base,
    '/api/source',
    jsonRequestOptions({ source: 'claude', claudeHome: fixture.claudeHome }),
  );
  assert.equal(switched.status, 200);
  assert.equal(switched.json.sourceKind, 'claude-code');
  assert.equal(switched.json.sourceHome, path.resolve(fixture.claudeHome));
  assert.equal(switched.json.codexHome, path.resolve(codexFixtureHome));
  assert.equal(switched.json.claudeHome, path.resolve(fixture.claudeHome));
  assert.equal(switched.json.sourceConfigs.codex.home, path.resolve(codexFixtureHome));
  assert.equal(switched.json.sourceConfigs['claude-code'].home, path.resolve(fixture.claudeHome));
  assert.deepEqual(switched.json.supportedSources, ['codex', 'claude-code', 'deepseek-harness', 'pi', 'opencode', 'workbuddy', 'qoder', 'antigravity']);
  assert.equal(switched.json.projectSelected, false);

  const state = await requestJson(base, '/api/state');
  assert.equal(state.status, 409);
  assert.equal(state.json.details.sourceKind, 'claude-code');
  assert.equal(state.json.details.sourceHome, path.resolve(fixture.claudeHome));
  assert.equal(state.json.details.codexHome, path.resolve(codexFixtureHome));
  assert.equal(state.json.details.claudeHome, path.resolve(fixture.claudeHome));
  assert.equal(state.json.details.sourceConfigs.codex.home, path.resolve(codexFixtureHome));
  assert.equal(state.json.details.sourceConfigs['claude-code'].home, path.resolve(fixture.claudeHome));
  assert.deepEqual(state.json.details.supportedSources, ['codex', 'claude-code', 'deepseek-harness', 'pi', 'opencode', 'workbuddy', 'qoder', 'antigravity']);

  const projects = await requestJson(base, '/api/projects');
  assert.equal(projects.status, 200);
  assert.equal(projects.json.sourceKind, 'claude-code');
  assert.equal(projects.json.codexHome, path.resolve(codexFixtureHome));
  assert.equal(projects.json.claudeHome, path.resolve(fixture.claudeHome));
  assert.equal(projects.json.sourceConfigs['claude-code'].home, path.resolve(fixture.claudeHome));
  assert.ok(projects.json.projects.some((project) => project.repoRoot === fixture.repoRoot));

  const canonical = await requestJson(
    base,
    '/api/source',
    jsonRequestOptions({
      source: 'claude-code',
      sourceConfigs: {
        codex: { home: codexFixtureHome },
        'claude-code': { home: fixture.claudeHome },
      },
    }),
  );
  assert.equal(canonical.status, 200);
  assert.equal(canonical.json.sourceKind, 'claude-code');
  assert.equal(canonical.json.sourceConfigs.codex.home, path.resolve(codexFixtureHome));
  assert.equal(canonical.json.sourceConfigs['claude-code'].home, path.resolve(fixture.claudeHome));
});

test('project indexing uses the active adapter after a source switch', async (t) => {
  const fixture = await makeClaudeFixture(t);
  const base = await startServer(t, {
    source: 'codex',
    codexHome: codexFixtureHome,
    claudeHome: path.join(fixture.claudeHome, 'unused'),
  });

  const switched = await requestJson(
    base,
    '/api/source',
    jsonRequestOptions({ source: 'claude-code', claudeHome: fixture.claudeHome }),
  );
  assert.equal(switched.status, 200);

  const started = await requestJson(
    base,
    '/api/project',
    jsonRequestOptions({ repoRoot: fixture.repoRoot }),
  );
  assert.equal(started.status, 202);
  const job = await waitForJob(base, started.json.job.id);
  assert.equal(job.status, 'succeeded');

  const state = await requestJson(base, '/api/state');
  assert.equal(state.status, 200);
  assert.equal(state.json.sourceKind, 'claude-code');
  assert.ok(state.json.totals.sessionCount >= 1, 'Claude adapter must build the selected index');
});

test('shared query routes use the neutral Claude query after a source switch', async (t) => {
  const fixture = await makeClaudeFixture(t);
  const base = await startServer(t, {
    source: 'claude-code',
    codexHome: codexFixtureHome,
    claudeHome: fixture.claudeHome,
  });

  const started = await requestJson(base, '/api/project', jsonRequestOptions({ repoRoot: fixture.repoRoot }));
  assert.equal(started.status, 202);
  assert.equal((await waitForJob(base, started.json.job.id)).status, 'succeeded');

  const sessions = await requestJson(base, '/api/sessions?q=Switched%20fixture');
  assert.equal(sessions.status, 200);
  assert.equal(sessions.json.total, 1);
  const session = sessions.json.sessions[0];
  assert.equal(session.sourceKind, 'claude-code');

  const codexOnlyFacet = await requestJson(base, '/api/sessions?codeModeRequest=shell_command');
  assert.equal(codexOnlyFacet.status, 200);
  assert.equal(codexOnlyFacet.json.total, 1);

  const timeline = await requestJson(
    base,
    `/api/sessions/${encodeURIComponent(session.id)}/timeline?layer=main&offset=0&limit=20`,
  );
  assert.equal(timeline.status, 200);
  assert.equal(timeline.json.session.sourceKind, 'claude-code');
  assert.ok(timeline.json.events.some((event) => event.sourceKind === 'claude-code'));

  const timelineWithCodexOnlyFacet = await requestJson(
    base,
    `/api/sessions/${encodeURIComponent(session.id)}/timeline?layer=main&offset=0&limit=20&codeModeRequest=shell_command`,
  );
  assert.equal(timelineWithCodexOnlyFacet.status, 200);
  assert.ok(timelineWithCodexOnlyFacet.json.total > 0);

  const event = timeline.json.events.find((item) => item.kind === 'assistant_message');
  assert.ok(event, 'Claude assistant event should be queryable through the shared timeline');
  const lookup = await requestJson(
    base,
    `/api/sessions/${encodeURIComponent(session.id)}/events/${encodeURIComponent(event.id)}?layer=main`,
  );
  assert.equal(lookup.status, 200);
  assert.equal(lookup.json.sourceKind, 'claude-code');
});

test('source switch distinguishes no-op, inactive home update, and active identity reset', async (t) => {
  const fixture = await makeClaudeFixture(t);
  const base = await startServer(t, {
    source: 'codex',
    codexHome: codexFixtureHome,
    claudeHome: path.join(fixture.claudeHome, 'unused'),
  });

  const started = await requestJson(base, '/api/project', jsonRequestOptions({ repoRoot: codexFixtureRepo }));
  assert.equal(started.status, 202);
  const job = await waitForJob(base, started.json.job.id);
  assert.equal(job.status, 'succeeded');

  const noop = await requestJson(base, '/api/source', jsonRequestOptions({ source: 'codex' }));
  assert.equal(noop.status, 200);
  assert.equal(noop.json.projectSelected, true);
  assert.equal((await requestJson(base, '/api/state')).status, 200);

  const newClaudeHome = path.join(fixture.claudeHome, 'new-claude');
  const inactiveUpdate = await requestJson(
    base,
    '/api/source',
    jsonRequestOptions({ source: 'codex', claudeHome: newClaudeHome }),
  );
  assert.equal(inactiveUpdate.status, 200);
  assert.equal(inactiveUpdate.json.projectSelected, true);
  assert.equal(inactiveUpdate.json.claudeHome, path.resolve(newClaudeHome));
  const preservedState = await requestJson(base, '/api/state');
  assert.equal(preservedState.status, 200);
  assert.equal(preservedState.json.claudeHome, path.resolve(newClaudeHome));

  const newCodexHome = path.join(fixture.claudeHome, 'other-codex');
  const activeReset = await requestJson(
    base,
    '/api/source',
    jsonRequestOptions({ source: 'codex', codexHome: newCodexHome }),
  );
  assert.equal(activeReset.status, 200);
  assert.equal(activeReset.json.projectSelected, false);
  assert.equal(activeReset.json.sourceHome, path.resolve(newCodexHome));
  assert.equal((await requestJson(base, '/api/state')).status, 409);
});

test('resolveSourceMutation bumps revision for any config change and resets only active identity', () => {
  const index = { repoRoot: '/repo' };
  const state = {
    sourceKind: 'codex',
    sourceConfigs: {
      codex: { home: path.resolve('/codex-home') },
      'claude-code': { home: path.resolve('/claude-home') },
    },
    sourceRevision: 0,
    index,
    projectCache: { generatedAt: '', projects: [] },
    buildMs: 10,
    adapter: { buildIndex() {} },
    activeProjectJob: null,
  };

  const noop = resolveSourceMutation(state, { source: 'codex' });
  assert.equal(noop.errors.length, 0);
  assert.equal(state.sourceRevision, 0);
  assert.equal(noop.payload.projectSelected, true);

  const inactive = resolveSourceMutation(state, { source: 'codex', claudeHome: '/new-claude' });
  assert.equal(inactive.errors.length, 0);
  assert.equal(state.sourceRevision, 1);
  assert.equal(state.sourceConfigs['claude-code'].home, path.resolve('/new-claude'));
  assert.equal(state.index, index);
  assert.equal(inactive.payload.projectSelected, true);

  const active = resolveSourceMutation(state, { source: 'codex', codexHome: '/new-codex' });
  assert.equal(active.errors.length, 0);
  assert.equal(state.sourceRevision, 2);
  assert.equal(state.sourceConfigs.codex.home, path.resolve('/new-codex'));
  assert.equal(state.index, null);
  assert.equal(active.payload.projectSelected, false);

  const switched = resolveSourceMutation(state, { source: 'claude-code' });
  assert.equal(switched.errors.length, 0);
  assert.equal(state.sourceKind, 'claude-code');
  assert.equal(state.sourceConfigs['claude-code'].home, path.resolve('/new-claude'));
  assert.equal(state.sourceRevision, 3);

  assert.ok(resolveSourceMutation(state, {}).errors.length > 0);
  assert.ok(resolveSourceMutation(state, { source: 'all' }).errors.length > 0);
});

test('canonical source configs are authoritative over legacy home compatibility fields', () => {
  const makeState = () => ({
    sourceKind: 'codex',
    sourceConfigs: {
      codex: { home: path.resolve('/initial-codex') },
      'claude-code': { home: path.resolve('/initial-claude') },
    },
    sourceRevision: 0,
    index: null,
    projectCache: null,
    buildMs: 0,
    adapter: { buildIndex() {} },
    activeProjectJob: null,
  });

  const canonicalOnly = makeState();
  assert.equal(resolveSourceMutation(canonicalOnly, {
    source: 'codex',
    sourceConfigs: { codex: { home: '/canonical-codex' } },
  }).errors.length, 0);
  assert.equal(canonicalOnly.sourceConfigs.codex.home, path.resolve('/canonical-codex'));

  const missingCanonicalHome = makeState();
  const missingCanonicalHomeResult = resolveSourceMutation(missingCanonicalHome, {
    source: 'codex',
    sourceConfigs: { codex: {} },
    codexHome: '/legacy-must-not-win',
  });
  assert.match(missingCanonicalHomeResult.errors.join('\n'), /codex\.home must be an explicitly provided non-empty string/);
  assert.equal(missingCanonicalHome.sourceConfigs.codex.home, path.resolve('/initial-codex'));

  const emptyCanonicalHome = makeState();
  const emptyCanonicalHomeResult = resolveSourceMutation(emptyCanonicalHome, {
    source: 'codex',
    sourceConfigs: { codex: { home: '   ' } },
  });
  assert.match(emptyCanonicalHomeResult.errors.join('\n'), /codex\.home must be an explicitly provided non-empty string/);
  assert.equal(emptyCanonicalHome.sourceConfigs.codex.home, path.resolve('/initial-codex'));

  const invalidCanonicalHome = makeState();
  const invalidCanonicalHomeResult = resolveSourceMutation(invalidCanonicalHome, {
    source: 'codex',
    sourceConfigs: { codex: { home: 42 } },
  });
  assert.match(invalidCanonicalHomeResult.errors.join('\n'), /codex\.home must be an explicitly provided non-empty string/);
  assert.equal(invalidCanonicalHome.sourceConfigs.codex.home, path.resolve('/initial-codex'));

  const legacyOnly = makeState();
  assert.equal(resolveSourceMutation(legacyOnly, {
    source: 'codex',
    codexHome: '/legacy-codex',
  }).errors.length, 0);
  assert.equal(legacyOnly.sourceConfigs.codex.home, path.resolve('/legacy-codex'));

  const equal = makeState();
  assert.equal(resolveSourceMutation(equal, {
    source: 'codex',
    sourceConfigs: { codex: { home: '/same-codex' } },
    codexHome: '/same-codex',
  }).errors.length, 0);
  assert.equal(equal.sourceConfigs.codex.home, path.resolve('/same-codex'));

  const conflicting = makeState();
  assert.equal(resolveSourceMutation(conflicting, {
    source: 'codex',
    sourceConfigs: { codex: { home: '/canonical-codex' } },
    codexHome: '/legacy-codex',
  }).errors.length, 0);
  assert.equal(conflicting.sourceConfigs.codex.home, path.resolve('/canonical-codex'));
});

test('runtime initialization keeps canonical source configs authoritative and rejects malformed entries', async (t) => {
  const canonicalHome = path.join(os.tmpdir(), 'session-analyzer-initial-canonical-codex');
  const legacyHome = path.join(os.tmpdir(), 'session-analyzer-initial-legacy-codex');
  const conflictingActiveHome = path.join(os.tmpdir(), 'session-analyzer-initial-conflicting-active');
  const base = await startServer(t, {
    source: 'codex',
    sourceConfigs: { codex: { home: canonicalHome } },
    codexHome: legacyHome,
    sourceHome: conflictingActiveHome,
  });

  const state = await requestJson(base, '/api/state');
  assert.equal(state.status, 409);
  assert.equal(state.json.details.sourceHome, path.resolve(canonicalHome));
  assert.equal(state.json.details.sourceConfigs.codex.home, path.resolve(canonicalHome));
  assert.equal(state.json.details.codexHome, path.resolve(canonicalHome));

  const initialIndex = await getSourceAdapter('codex').buildIndex({
    repoRoot: codexFixtureRepo,
    sourceHome: codexFixtureHome,
  });
  initialIndex.sourceConfigs = { codex: { home: canonicalHome } };
  assert.throws(() => createServer(initialIndex, 0, { codexHome: legacyHome, sourceHome: conflictingActiveHome }),
    { code: 'PROJECT_PATH_SCOPE_MISMATCH' }, 'an initial Index cannot acquire the policy of another source root');
  initialIndex.sourceConfigs = { codex: { home: codexFixtureHome } };
  const initialIndexServer = createServer(initialIndex, 0, {
    codexHome: legacyHome,
    sourceHome: conflictingActiveHome,
  });
  await new Promise((resolve) => initialIndexServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve, reject) => {
    initialIndexServer.close((error) => (error ? reject(error) : resolve()));
  }));
  const initialState = await requestJson(
    `http://127.0.0.1:${initialIndexServer.address().port}`,
    '/api/state',
  );
  assert.equal(initialState.status, 200);
  assert.equal(initialState.json.sourceHome, path.resolve(codexFixtureHome));
  assert.equal(initialState.json.sourceConfigs.codex.home, path.resolve(codexFixtureHome));

  for (const sourceConfigs of [
    { codex: {} },
    { codex: { home: '' } },
    { codex: 'legacy-shaped-string' },
  ]) {
    assert.throws(
      () => createServer(null, 0, { source: 'codex', sourceConfigs, codexHome: legacyHome }),
      { code: 'INVALID_SOURCE_CONFIG' },
    );
  }
  assert.throws(
    () => createServer(null, 0, {
      source: 'codex',
      sourceConfigs: {
        codex: { home: canonicalHome },
        mystery: { home: path.join(os.tmpdir(), 'session-analyzer-unknown-home') },
      },
      codexHome: legacyHome,
    }),
    { code: 'UNSUPPORTED_SOURCE_CONFIG' },
  );
});

test('canonical source ownership dispatch fails closed instead of defaulting to Codex', () => {
  assert.throws(
    () => queryForIndex({}),
    { code: 'MISSING_SOURCE_OWNERSHIP' },
  );
  assert.throws(
    () => adapterForSession({ id: 'missing-source' }),
    { code: 'MISSING_SOURCE_OWNERSHIP' },
  );
  assert.throws(
    () => validateIndexOwnership({ sourceKind: 'claude-code', sessions: [{ id: 'wrong', sourceKind: 'codex' }] }),
    { code: 'SOURCE_OWNERSHIP_MISMATCH' },
  );
  const rightSession = {
    id: 'right',
    sourceKind: 'claude-code',
    rawEvents: [],
    logicalEvents: [],
    counts: { messages: 0, toolCalls: 0, failedCommands: 0 },
  };
  assert.equal(
    validateIndexOwnership(strictClaudeIndexFromComplete({
      sourceKind: 'claude-code',
      repoRoot: '/repo',
      sessions: [rightSession],
      sessionsById: new Map([[rightSession.id, rightSession]]),
    })),
    'claude-code',
  );
  const unownedReachableSession = { id: 'reachable-without-source' };
  assert.throws(
    () => validateIndexOwnership({
      sourceKind: 'claude-code',
      sessionsById: new Map([[unownedReachableSession.id, unownedReachableSession]]),
      get sessions() {
        throw new Error('sessions getter must not be invoked for ownership validation');
      },
    }),
    { code: 'MISSING_SOURCE_OWNERSHIP' },
  );
  const validMapSession = {
    id: 'valid-map-session',
    sourceKind: 'claude-code',
    rawEvents: [],
    logicalEvents: [],
    counts: { messages: 0, toolCalls: 0, failedCommands: 0 },
  };
  const invalidArraySession = { id: 'invalid-array-session', sourceKind: 'codex' };
  const mixedIndex = strictClaudeIndexFromComplete({
    sourceKind: 'claude-code',
    repoRoot: '/repo',
    sessions: [validMapSession],
    sessionsById: new Map([[validMapSession.id, validMapSession]]),
  });
  mixedIndex.sessions = [mixedIndex.sessions[0], invalidArraySession];
  assert.throws(
    () => validateIndexOwnership(mixedIndex),
    { code: 'SOURCE_OWNERSHIP_MISMATCH' },
  );
});

test('an adapter index without canonical ownership is rejected before runtime commit', async (t) => {
  const base = await startServer(t, {
    source: 'codex',
    codexHome: codexFixtureHome,
    buildIndex: async ({ repoRoot }) => ({ repoRoot, sessions: [] }),
  });
  const started = await requestJson(base, '/api/project', jsonRequestOptions({ repoRoot: codexFixtureRepo }));
  assert.equal(started.status, 202);
  const job = await waitForJob(base, started.json.job.id);
  assert.equal(job.status, 'failed');
  assert.match(job.error, /Missing source ownership on index/);
  const failedState = await requestJson(base, '/api/state');
  assert.equal(failedState.status, 200);
  assert.equal(failedState.json.projectSelected, false);
  assert.equal(failedState.json.job.status, 'failed');
});

test('an adapter index with accessor-backed sessions is rejected before runtime commit', async (t) => {
  const base = await startServer(t, {
    source: 'codex',
    codexHome: codexFixtureHome,
    buildIndex: async ({ repoRoot, sourceKind }) => {
      const index = {
        repoRoot,
        sourceKind,
        sessionsById: new Map(),
      };
      Object.defineProperty(index, 'sessions', {
        configurable: true,
        get() {
          throw new Error('adapter sessions getter must not be invoked');
        },
      });
      return index;
    },
  });
  const started = await requestJson(base, '/api/project', jsonRequestOptions({ repoRoot: codexFixtureRepo }));
  assert.equal(started.status, 202);
  const job = await waitForJob(base, started.json.job.id);
  assert.equal(job.status, 'failed');
  assert.match(job.error, /Canonical index\.sessions must be a data-property array/);
  const failedState = await requestJson(base, '/api/state');
  assert.equal(failedState.status, 200);
  assert.equal(failedState.json.projectSelected, false);
  assert.equal(failedState.json.job.status, 'failed');
});

test('an adapter index owned by another source is rejected before runtime commit', async (t) => {
  const fixture = await makeClaudeFixture(t);
  const base = await startServer(t, {
    source: 'claude-code',
    claudeHome: fixture.claudeHome,
    buildIndex: async ({ repoRoot, sourceKind }) => {
      assert.equal(sourceKind, 'claude-code');
      return {
        repoRoot,
        sourceKind: 'codex',
        sessions: [],
        sessionsById: new Map(),
      };
    },
  });
  const started = await requestJson(base, '/api/project', jsonRequestOptions({ repoRoot: fixture.repoRoot }));
  assert.equal(started.status, 202);
  const job = await waitForJob(base, started.json.job.id);
  assert.equal(job.status, 'failed');
  assert.match(job.error, /Source ownership mismatch: job claude-code, index codex/);
  const state = await requestJson(base, '/api/state');
  assert.equal(state.status, 200);
  assert.equal(state.json.projectSelected, false);
  assert.equal(state.json.job.status, 'failed');
  assert.equal(state.json.sourceKind, 'claude-code');
});

test('source switch cancels the active job and never commits a stale index', async (t) => {
  const fixture = await makeClaudeFixture(t);
  let resolveBuild;
  const buildIndex = () => new Promise((resolve) => {
    resolveBuild = resolve;
  });
  const base = await startServer(t, {
    source: 'codex',
    codexHome: codexFixtureHome,
    claudeHome: path.join(fixture.claudeHome, 'unused'),
    buildIndex,
  });

  const started = await requestJson(base, '/api/project', jsonRequestOptions({ repoRoot: codexFixtureRepo }));
  assert.equal(started.status, 202);

  const runningState = await requestJson(base, '/api/state');
  assert.equal(runningState.status, 202);
  assert.equal(runningState.json.sourceKind, 'codex');
  assert.equal(runningState.json.projectSelected, false);
  assert.equal(runningState.json.job.status, 'running');
  assert.deepEqual(runningState.json.supportedSources, ['codex', 'claude-code', 'deepseek-harness', 'pi', 'opencode', 'workbuddy', 'qoder', 'antigravity']);

  const switched = await requestJson(
    base,
    '/api/source',
    jsonRequestOptions({ source: 'claude-code', claudeHome: fixture.claudeHome }),
  );
  assert.equal(switched.status, 200);

  const cancelled = await requestJson(base, `/api/project/status?jobId=${encodeURIComponent(started.json.job.id)}`);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.job.status, 'cancelled');

  resolveBuild({ repoRoot: codexFixtureRepo, sourceKind: 'codex', sessions: [] });
  await new Promise((resolve) => setTimeout(resolve, 25));

  const after = await requestJson(base, '/api/state');
  assert.equal(after.status, 409);
  assert.equal(after.json.details.sourceKind, 'claude-code');
});

test('summary project discovery is rejected when the source changes mid-flight', async () => {
  let releaseConfigured;
  const configuredGate = new Promise((resolve) => {
    releaseConfigured = resolve;
  });
  const state = {
    sourceRevision: 0,
    sourceKind: 'codex',
    sourceConfigs: {
      codex: { home: path.resolve('/codex-home') },
      'claude-code': { home: path.resolve('/claude-home') },
    },
    projectCache: null,
    adapter: {
      async discoverConfiguredProjects() {
        await configuredGate;
        return [{ repoRoot: '/old/project' }];
      },
      async discoverProjects() {
        return [];
      },
    },
  };
  const pending = discoverProjectsForSource(state, 'summary');
  await new Promise((resolve) => setImmediate(resolve));
  state.sourceRevision = 1;
  releaseConfigured();
  const result = await pending;
  assert.equal(result.stale, true);
  assert.equal(state.projectCache, null);
});

test('an inactive source edit leaves an active discovery in flight', async () => {
  let enter;
  let release;
  const started = new Promise((resolve) => { enter = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const state = {
    sourceRevision: 0, activeSourceRevision: 0, sourceKind: 'codex', projectCache: null,
    sourceConfigs: { codex: { home: path.resolve('/codex-home') } },
    adapter: {
      discoverConfiguredProjects: async () => [],
      async discoverProjects({ signal }) {
        enter();
        await gate;
        assert.equal(signal.aborted, false);
        return [{ repoRoot: '/active-project', source: 'transcripts', sessionCount: 1 }];
      },
    },
  };
  const full = discoverProjectsForSource(state, 'full');
  await started;
  const inactiveHome = path.resolve('/new-claude-home');
  const mutation = resolveSourceMutation(state, { source: 'codex', claudeHome: inactiveHome });
  assert.deepEqual(mutation.errors, []);
  release();
  const result = await full;
  assert.equal(result.stale, false);
  assert.equal(result.payload.claudeHome, inactiveHome);
  assert.equal(result.payload.projects[0].repoRoot, '/active-project');
});

test('full project discovery does not write the cache when the source changes mid-scan', async () => {
  let releaseConfigured;
  let releaseScanned;
  const configuredGate = new Promise((resolve) => {
    releaseConfigured = resolve;
  });
  const scannedGate = new Promise((resolve) => {
    releaseScanned = resolve;
  });
  const state = {
    sourceRevision: 0,
    sourceKind: 'codex',
    sourceConfigs: {
      codex: { home: path.resolve('/codex-home') },
      'claude-code': { home: path.resolve('/claude-home') },
    },
    projectCache: null,
    adapter: {
      async discoverConfiguredProjects() {
        await configuredGate;
        return [];
      },
      async discoverProjects() {
        await scannedGate;
        return [{ repoRoot: '/new/project' }];
      },
    },
  };
  const pending = discoverProjectsForSource(state, 'full');
  await new Promise((resolve) => setImmediate(resolve));
  releaseConfigured();
  await new Promise((resolve) => setImmediate(resolve));
  state.sourceRevision = 1;
  releaseScanned();
  const result = await pending;
  assert.equal(result.stale, true);
  assert.equal(state.projectCache, null);
});

for (const stage of ['configuration', 'transcripts']) {
  test(`a delayed ${stage} read cannot override a newer summary that confirmed configuration absence`, async () => {
    let releaseOlder;
    let enter;
    const gate = new Promise((resolve) => { releaseOlder = resolve; });
    const entered = new Promise((resolve) => { enter = resolve; });
    const waitForNewerSummary = async () => { enter(); await gate; };
    const state = {
      sourceRevision: 0, sourceKind: 'codex', projectCache: null,
      sourceConfigs: { codex: { home: path.resolve('/codex-home') } },
      adapter: {
        async discoverConfiguredProjects() {
          if (stage === 'configuration') await waitForNewerSummary();
          return [{ source: 'config', repoRoot: '/removed/project', statsPending: true }];
        },
        async discoverProjects() {
          if (stage === 'transcripts') await waitForNewerSummary();
          return [];
        },
      },
    };
    const olderFull = discoverProjectsForSource(state, 'full');
    await entered;
    state.adapter.discoverConfiguredProjects = async () => [];
    assert.deepEqual((await discoverProjectsForSource(state, 'summary')).payload.projects, []);
    releaseOlder();
    assert.deepEqual((await olderFull).payload.projects, []);
    state.adapter.discoverConfiguredProjects = async ({ onDiagnostic }) => {
      onDiagnostic({ code: 'CODEX_PROJECT_CONFIG_UNREADABLE' });
      return [];
    };
    const fallback = (await discoverProjectsForSource(state, 'summary')).payload;
    assert.deepEqual(fallback.projects, []);
    assert.equal(fallback.sourceDiagnostics.counts.CODEX_PROJECT_CONFIG_UNREADABLE, 1);
  });
}

test('a newer configuration failure makes an older full scan return provisional choices', async (t) => {
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'chooser-config-outcome-'));
  t.after(() => fsp.rm(temp, { recursive: true, force: true }));
  const home = await fsp.realpath(temp);
  const ordinary = path.join(home, 'repo');
  const configured = process.platform === 'win32' ? path.toNamespacedPath(ordinary) : path.join(home, 'configured');
  const driveBacked = process.platform === 'win32' && /^[A-Za-z]:\\/.test(ordinary);
  const configFile = path.join(home, 'config.toml');
  const config = `[projects.'${configured}']\n`;
  await fsp.mkdir(ordinary);
  await fsp.mkdir(path.join(home, 'sessions'));
  await fsp.writeFile(configFile, config);
  await fsp.writeFile(path.join(home, 'sessions', 'rollout-synthetic.jsonl'), JSON.stringify({
    type: 'session_meta', payload: { id: 'fixture', cwd: ordinary },
  }) + '\n');
  const adapter = getSourceAdapter('codex');
  let releaseScan;
  let enter;
  const gate = new Promise((resolve) => { releaseScan = resolve; });
  const entered = new Promise((resolve) => { enter = resolve; });
  const state = {
    sourceRevision: 0, sourceKind: 'codex', projectCache: null, sourceConfigs: { codex: { home } },
    adapter: { ...adapter, async discoverProjects(context) {
      assert.equal(context.verifyCwdCoverage, driveBacked);
      enter();
      await gate;
      return adapter.discoverProjects(context);
    } },
  };
  const older = discoverProjectsForSource(state, 'full');
  await entered;
  await fsp.unlink(configFile);
  await fsp.mkdir(configFile);
  const newer = (await discoverProjectsForSource(state, 'summary')).payload;
  assert.equal(newer.projects.find((project) => project.repoRoot === configured).configurationUnverified, true);
  releaseScan();
  const finished = (await older).payload;
  const choice = finished.projects.find((project) => project.repoRoot === configured);
  assert.equal(choice.projectPath.key, newer.projects.find((project) => project.repoRoot === configured).projectPath.key);
  assert.equal(choice.configurationUnverified, true);
  assert.equal(choice.statsPending, true);
  assert.equal(finished.hiddenProjects, undefined);
  assert.equal(finished.sourceDiagnostics.counts.CODEX_PROJECT_CONFIG_UNREADABLE, 1);
  assert.equal(finished.projects.find((project) => project.repoRoot === ordinary).sessionCount, 1);
  await fsp.rmdir(configFile);
  await fsp.writeFile(configFile, config);
  state.adapter = adapter;
  const recovered = (await discoverProjectsForSource(state, 'full')).payload;
  assert.equal(recovered.sourceDiagnostics.counts.CODEX_PROJECT_CONFIG_UNREADABLE, undefined);
  assert.equal(recovered.hiddenProjects?.some((project) => project.repoRoot === configured) ?? false, driveBacked);
});

test('late verified configuration retires old choices carried into a newer read failure', async () => {
  const choice = (repoRoot) => ({ repoRoot, source: 'config', statsPending: true });
  const state = {
    sourceRevision: 0, sourceKind: 'codex', projectCache: null,
    sourceConfigs: { codex: { home: path.resolve('/codex-home') } },
    adapter: { discoverConfiguredProjects: async () => [choice('/old')] },
  };
  const summary = async () => (await discoverProjectsForSource(state, 'summary')).payload;
  await summary();
  let release;
  const gatedConfig = new Promise((resolve) => { release = resolve; });
  state.adapter.discoverConfiguredProjects = () => gatedConfig;
  const pending = summary();
  state.adapter.discoverConfiguredProjects = async ({ onDiagnostic }) => {
    onDiagnostic({ code: 'CODEX_PROJECT_CONFIG_UNREADABLE' });
    return [];
  };
  assert.deepEqual((await summary()).projects.map(({ repoRoot }) => repoRoot), ['/old']);
  release([choice('/new')]);
  for (const result of [await pending, await summary()]) {
    assert.deepEqual(result.projects.map(({ repoRoot }) => repoRoot), ['/new']);
    assert.equal(result.projects[0].configurationUnverified, true);
  }
});

test('a late partial read supplies provisional choices after a newer read failure', async () => {
  const choice = (repoRoot) => ({ repoRoot, source: 'config', statsPending: true });
  const state = {
    sourceRevision: 0, sourceKind: 'codex', projectCache: null,
    sourceConfigs: { codex: { home: path.resolve('/codex-home') } },
    adapter: { discoverConfiguredProjects: async () => [choice('/kept')] },
  };
  const summary = async () => (await discoverProjectsForSource(state, 'summary')).payload;
  await summary();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  state.adapter.discoverConfiguredProjects = async ({ onDiagnostic }) => {
    await gate;
    onDiagnostic({ code: 'CODEX_PROJECT_CONFIG_MALFORMED' });
    return [choice('/new-sibling')];
  };
  const pending = summary();
  state.adapter.discoverConfiguredProjects = async ({ onDiagnostic }) => {
    onDiagnostic({ code: 'CODEX_PROJECT_CONFIG_UNREADABLE' });
    return [];
  };
  assert.deepEqual((await summary()).projects.map(({ repoRoot }) => repoRoot), ['/kept']);
  release();
  for (const result of [await pending, await summary()]) {
    assert.deepEqual(result.projects.map(({ repoRoot }) => repoRoot), ['/kept', '/new-sibling']);
    assert.ok(result.projects.every((project) => project.configurationUnverified));
    assert.equal(result.sourceDiagnostics.counts.CODEX_PROJECT_CONFIG_UNREADABLE, 1);
  }

  state.adapter.discoverConfiguredProjects = async () => [];
  assert.deepEqual((await summary()).projects, []);
});

test('only the latest settled full scan supplies candidates and controls cached project evidence', async () => {
  const configured = { source: 'config', repoRoot: '/configured/project', statsPending: true,
    projectPath: interpretProjectPath('/configured/project') };
  const transcript = { source: 'transcripts', repoRoot: '/recorded/project', sessionCount: 1 };
  const makeCache = () => ({
    scanCoverageComplete: true,
    projects: [{ ...configured, statsPending: false, sessionCount: 0 }, transcript],
  });
  const state = {
    sourceRevision: 0, sourceKind: 'codex', projectCache: makeCache(),
    sourceConfigs: { codex: { home: path.resolve('/codex-home') } },
    adapter: { discoverConfiguredProjects: async () => [configured] },
  };
  const fail = async () => { throw new Error('scan failed'); };
  async function discoverWith(scan) {
    state.adapter.discoverProjects = scan;
    return discoverProjectsForSource(state, 'full');
  }
  await assert.rejects(discoverWith(fail), /scan failed/);
  assert.equal(state.projectCache.scanCoverageComplete, false);
  const summary = (await discoverProjectsForSource(state, 'summary')).payload;
  assert.equal(summary.projects.find((project) => project.source === 'config').statsPending, true);
  assert.equal(summary.projects.find((project) => project.source === 'transcripts').sessionCount, 1);

  async function startBlockedScan(scan) {
    let release;
    let entered;
    const started = new Promise((resolve) => { entered = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    const pending = discoverWith(async () => {
      entered();
      await gate;
      return scan();
    });
    await started;
    return { pending, release };
  }

  state.projectCache = makeCache();
  const olderFailure = await startBlockedScan(fail);
  const winning = await discoverWith(async () => [transcript]);
  const newerSuccess = state.projectCache;
  olderFailure.release();
  assert.deepEqual((await olderFailure.pending).payload, winning.payload);
  assert.equal(state.projectCache, newerSuccess);

  const olderResult = await startBlockedScan(async () => [{ repoRoot: '/retired', sessionCount: 1 }]);
  const latest = await discoverWith(async ({ onDiagnostic }) => {
    onDiagnostic({ code: 'LATEST_SCAN_FIXTURE' });
    return [transcript];
  });
  olderResult.release();
  const replay = (await olderResult.pending).payload;
  assert.deepEqual(replay.projects, latest.payload.projects);
  assert.deepEqual(replay.sourceDiagnostics, latest.payload.sourceDiagnostics);

  state.projectCache = makeCache();
  const olderSuccess = await startBlockedScan(async () => [transcript]);
  await assert.rejects(discoverWith(fail), /scan failed/);
  const revoked = state.projectCache;
  olderSuccess.release();
  await assert.rejects(olderSuccess.pending, /scan failed/);
  assert.equal(state.projectCache, revoked);
  assert.equal(revoked.scanCoverageComplete, false);
});

for (const stage of ['configured', 'scanned']) {
  for (const cause of ['request', 'source']) {
    test(`${cause} cancellation stops ${stage} project discovery and releases its controller`, async () => {
      let entered;
      const started = new Promise((resolve) => { entered = resolve; });
      let capturedSignal;
      const pendingRead = ({ signal }) => new Promise((resolve, reject) => {
        capturedSignal = signal;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        entered();
      });
      const state = {
        sourceRevision: 0, sourceKind: 'codex', projectCache: null,
        sourceConfigs: { codex: { home: path.resolve('/codex-home') } },
        adapter: {
          discoverConfiguredProjects: stage === 'configured' ? pendingRead : async () => [],
          discoverProjects: stage === 'scanned' ? pendingRead : async () => [],
        },
      };
      const request = new AbortController();
      const pending = discoverProjectsForSource(state, 'full', { signal: request.signal });
      await started;
      assert.equal(state.projectDiscoveries.size, 1);
      if (cause === 'request') {
        request.abort();
        await assert.rejects(pending, { name: 'AbortError' });
      } else {
        const mutation = resolveSourceMutation(state, { source: 'claude-code' });
        assert.deepEqual(mutation.errors, []);
        assert.equal((await pending).stale, true);
      }
      assert.equal(capturedSignal.aborted, true);
      assert.equal(state.projectDiscoveries.size, 0);
      assert.equal(state.projectCache, null);
    });
  }
}

test('completed project discovery removes request abort listeners and allows later requests', async () => {
  const { getEventListeners } = require('node:events');
  const request = new AbortController();
  const state = { sourceRevision: 0, sourceKind: 'codex', projectCache: null,
    sourceConfigs: { codex: { home: path.resolve('/codex-home') } },
    adapter: { discoverConfiguredProjects: async () => [], discoverProjects: async () => [] } };
  for (let i = 0; i < 20; i += 1) {
    assert.equal((await discoverProjectsForSource(state, 'full', { signal: request.signal })).stale, false);
    assert.equal(state.projectDiscoveries.size, 0);
    assert.equal(getEventListeners(request.signal, 'abort').length, 0);
  }
});

test('WorkBuddy config selection, project discovery, and shared lazy read routes preserve source ownership', async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-analyzer-workbuddy-switch-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const repoRoot = path.join(home, 'repo');
  const directory = path.join(home, 'projects', 'engine-container');
  const record = { type: 'message', id: 'user', sessionId: 'switch-workbuddy', cwd: repoRoot,
    timestamp: 1793400000000, role: 'user', content: [{ type: 'input_text', text: 'WorkBuddy switch route sentinel' }] };
  await fsp.mkdir(repoRoot, { recursive: true });
  await fsp.mkdir(directory, { recursive: true });
  await fsp.writeFile(path.join(directory, 'switch-workbuddy.jsonl'), JSON.stringify(record) + '\n');
  const base = await startServer(t, { source: 'codex', codexHome: codexFixtureHome,
    workbuddyHome: path.join(home, 'unused') });
  const switched = await requestJson(base, '/api/source', jsonRequestOptions({
    source: 'workbuddy', sourceConfigs: { workbuddy: { home } },
  }));
  assert.equal(switched.status, 200);
  assert.equal(switched.json.sourceHome, home);
  assert.equal(switched.json.sourceConfigs.workbuddy.home, home);
  assert.ok(switched.json.sourceOptions.some((option) => option.kind === 'workbuddy'
    && option.label === 'WorkBuddy / CodeBuddy' && option.homeOption === 'workbuddyHome'));
  const projects = await requestJson(base, '/api/projects');
  assert.equal(projects.status, 200);
  assert.ok(projects.json.projects.some((project) => project.repoRoot === repoRoot));
  const started = await requestJson(base, '/api/project', jsonRequestOptions({ repoRoot }));
  assert.equal(started.status, 202);
  assert.equal((await waitForJob(base, started.json.job.id)).status, 'succeeded');
  const state = await requestJson(base, '/api/state');
  assert.equal(state.status, 200);
  assert.equal(state.json.sourceKind, 'workbuddy');
  assert.equal(state.json.totals.sessionCount, 1);
  const sessions = await requestJson(base, '/api/sessions?q=WorkBuddy%20switch');
  assert.equal(sessions.status, 200);
  assert.equal(sessions.json.total, 1);
  const session = sessions.json.sessions[0];
  assert.equal(session.sourceKind, 'workbuddy');
  const prefix = `/api/sessions/${encodeURIComponent(session.id)}`;
  const timeline = await requestJson(base, prefix + '/timeline?layer=main&limit=20');
  assert.equal(timeline.status, 200);
  const event = timeline.json.events.find((item) => item.kind === 'user_message');
  assert.ok(event);
  const detail = await requestJson(base, `${prefix}/events/${encodeURIComponent(event.id)}/detail?layer=main`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.sourceKind, 'workbuddy');
  assert.deepEqual(detail.json.rawRefs, event.rawRefs);
  const raw = await requestJson(base, `${prefix}/raw/${encodeURIComponent(event.rawRefs[0].rawId)}`);
  assert.equal(raw.status, 200);
  assert.equal(raw.json.sourceKind, 'workbuddy');
  assert.deepEqual(JSON.parse(raw.json.raw), record);
});

test('Qoder configuration selection, project discovery, and lazy reads preserve native source ownership', async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-analyzer-qoder-switch-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const repoRoot = path.join(home, 'repo');
  const directory = path.join(home, 'projects', 'synthetic-project');
  const record = {
    type: 'user', uuid: 'switch-qoder-user', parentUuid: null, sessionId: 'switch-qoder', cwd: repoRoot,
    timestamp: '2026-11-01T00:00:00.000Z', permissionMode: 'default', userType: 'external',
    entrypoint: 'cli', version: '1.1.79-hotfix.19', gitBranch: '', isSidechain: false,
    message: { role: 'user', content: [{ type: 'text', text: 'Qoder switch route sentinel' }] },
  };
  await fsp.mkdir(repoRoot, { recursive: true });
  await fsp.mkdir(directory, { recursive: true });
  await fsp.writeFile(path.join(directory, 'switch-qoder.jsonl'), JSON.stringify(record) + '\n');
  const base = await startServer(t, { source: 'codex', codexHome: codexFixtureHome,
    qoderHome: path.join(home, 'unused') });
  const switched = await requestJson(base, '/api/source', jsonRequestOptions({
    source: 'qoder', sourceConfigs: { qoder: { home } },
  }));
  assert.equal(switched.status, 200);
  assert.equal(switched.json.sourceHome, home);
  assert.equal(switched.json.sourceConfigs.qoder.home, home);
  assert.ok(switched.json.sourceOptions.some((option) => option.kind === 'qoder'
    && option.label === 'Qoder' && option.homeOption === 'qoderHome'));
  const projects = await requestJson(base, '/api/projects');
  assert.equal(projects.status, 200);
  assert.ok(projects.json.projects.some((project) => project.repoRoot === repoRoot));
  const started = await requestJson(base, '/api/project', jsonRequestOptions({ repoRoot }));
  assert.equal(started.status, 202);
  assert.equal((await waitForJob(base, started.json.job.id)).status, 'succeeded');
  const state = await requestJson(base, '/api/state');
  assert.equal(state.status, 200);
  assert.equal(state.json.sourceKind, 'qoder');
  assert.equal(state.json.totals.sessionCount, 1);
  const sessions = await requestJson(base, '/api/sessions?q=Qoder%20switch');
  assert.equal(sessions.status, 200);
  assert.equal(sessions.json.total, 1);
  const session = sessions.json.sessions[0];
  assert.equal(session.sourceKind, 'qoder');
  assert.equal(session.sourceSessionId, 'switch-qoder');
  const prefix = `/api/sessions/${encodeURIComponent(session.id)}`;
  const timeline = await requestJson(base, prefix + '/timeline?layer=main&limit=20');
  assert.equal(timeline.status, 200);
  const event = timeline.json.events.find((item) => item.kind === 'user_message');
  assert.ok(event);
  const detail = await requestJson(base, `${prefix}/events/${encodeURIComponent(event.id)}/detail?layer=main`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.sourceKind, 'qoder');
  assert.deepEqual(detail.json.rawRefs, event.rawRefs);
  const raw = await requestJson(base, `${prefix}/raw/${encodeURIComponent(event.rawRefs[0].rawId)}`);
  assert.equal(raw.status, 200);
  assert.equal(raw.json.sourceKind, 'qoder');
  assert.deepEqual(JSON.parse(raw.json.raw), record);
});

test('Antigravity configuration selection, project discovery, and lazy reads preserve native source ownership', async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-analyzer-antigravity-switch-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const repoRoot = path.join(home, 'repo');
  const sessionId = 'switch-antigravity';
  const logDir = path.join(home, 'brain', sessionId, '.system_generated', 'logs');
  const record = {
    step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
    created_at: '2026-12-27T00:00:00.000Z', content: 'Antigravity switch route sentinel',
  };
  await fsp.mkdir(repoRoot, { recursive: true });
  await fsp.mkdir(logDir, { recursive: true });
  await fsp.writeFile(path.join(logDir, 'transcript_full.jsonl'), JSON.stringify(record) + '\n');
  const db = new DatabaseSync(path.join(home, 'conversation_summaries.db'));
  db.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT,
    status TEXT, source TEXT, project_id TEXT, group_id TEXT, agent_name TEXT, parent_conversation_id TEXT,
    nesting_depth INTEGER, last_modified_time TEXT);
    CREATE TABLE conversation_parents(conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL) WITHOUT ROWID;`);
  db.prepare(`INSERT INTO conversation_summaries(conversation_id,title,workspace_uris,status,source,project_id,group_id,agent_name,parent_conversation_id,nesting_depth,last_modified_time)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .run(sessionId, 'Switch Antigravity session', JSON.stringify([pathToFileURL(repoRoot).href]), 'DONE', 'cli', '', '', '', '', 0, '2026-12-27T00:00:00.000Z');
  db.close();
  const base = await startServer(t, { source: 'codex', codexHome: codexFixtureHome,
    antigravityHome: path.join(home, 'unused') });
  const switched = await requestJson(base, '/api/source', jsonRequestOptions({
    source: 'antigravity', sourceConfigs: { antigravity: { home } },
  }));
  assert.equal(switched.status, 200);
  assert.equal(switched.json.sourceHome, home);
  assert.equal(switched.json.sourceConfigs.antigravity.home, home);
  assert.ok(switched.json.sourceOptions.some((option) => option.kind === 'antigravity'
    && option.label === 'Antigravity' && option.homeOption === 'antigravityHome'));
  const projects = await requestJson(base, '/api/projects');
  assert.equal(projects.status, 200);
  assert.ok(projects.json.projects.some((project) => project.repoRoot === repoRoot));
  const started = await requestJson(base, '/api/project', jsonRequestOptions({ repoRoot }));
  assert.equal(started.status, 202);
  assert.equal((await waitForJob(base, started.json.job.id)).status, 'succeeded');
  const state = await requestJson(base, '/api/state');
  assert.equal(state.status, 200);
  assert.equal(state.json.sourceKind, 'antigravity');
  assert.equal(state.json.totals.sessionCount, 1);
  const sessions = await requestJson(base, '/api/sessions?q=Antigravity%20switch');
  assert.equal(sessions.status, 200);
  assert.equal(sessions.json.total, 1);
  const session = sessions.json.sessions[0];
  assert.equal(session.sourceKind, 'antigravity');
  assert.equal(session.sourceSessionId, sessionId);
  const prefix = `/api/sessions/${encodeURIComponent(session.id)}`;
  const timeline = await requestJson(base, prefix + '/timeline?layer=main&limit=20');
  assert.equal(timeline.status, 200);
  const event = timeline.json.events.find((item) => item.kind === 'user_message');
  assert.ok(event);
  const detail = await requestJson(base, `${prefix}/events/${encodeURIComponent(event.id)}/detail?layer=main`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.sourceKind, 'antigravity');
  assert.deepEqual(detail.json.rawRefs, event.rawRefs);
  const raw = await requestJson(base, `${prefix}/raw/${encodeURIComponent(event.rawRefs[0].rawId)}`);
  assert.equal(raw.status, 200);
  assert.equal(raw.json.sourceKind, 'antigravity');
  assert.deepEqual(JSON.parse(raw.json.raw), record);
});
