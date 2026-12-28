'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { analyzerSessionId, buildClaudeSourceBackedIndex } = require('../src/claude');
const { requireSourceAdapter } = require('../src/source-adapters');
const { disposeProjectQueryStore } = require('../src/project-query-store');
const { fixture: deepSeekSqliteFixture, sha, user: sqliteUserMessage } = require('../test/helpers/deepseek-sqlite');
const { deepSeekSqliteError } = require('../src/sqlite-errors');
const codex = require('../src/codex');
const {
  buildIndex: buildResidentCodexIndex,
  buildSourceBackedIndex: buildIndex,
  buildHydratedEventDetail,
} = codex;
const { withNavigationDiagnostics } = require('./browser-diagnostics');

const {
  fixtureCodexHome,
  repoRoot,
  primaryFixtureSessionId,
  deferred,
  buildFixtureIndex,
  openApp,
  openSourceSwitchChooser,
  installWave1bM2SourceBundle,
  makeClaudeSwitchFixture,
  confirmSourceAction,
  waitForProjectRoot,
  selectPrimarySession,
  switchToProjectScope,
  fillSearch,
  waitForProjectCards,
  writeJsonl,
} = require('./browser-helpers');

async function openPollingRecoveryChooser(t, respond) {
  const counts = { posts: 0, gets: 0, deletes: 0, jobIds: [] };
  const app = await openSourceSwitchChooser(t, {
    beforeGoto: async (page) => {
      await page.route('**/api/project', async (route) => {
        counts.posts += 1;
        counts.projectPathPolicyId = route.request().postDataJSON().projectPathPolicyId;
        await route.continue();
      });
      await page.route('**/api/project/status*', async (route) => {
        const jobId = new URL(route.request().url()).searchParams.get('jobId');
        if (route.request().method() === 'DELETE') counts.deletes += 1;
        else { counts.gets += 1; counts.jobIds.push(jobId); }
        await respond(route, counts, jobId);
      });
    },
  });
  await waitForProjectRoot(app.page, repoRoot);
  await app.page.locator('.projectItem[data-project-root]').first().click();
  return { ...app, counts };
}

test('browser project chrome separates project switching from session-list reindexing', async (t) => {
  const index = await buildFixtureIndex();
  const { page, requestedPaths } = await openApp(t, index, { locale: 'en' });
  const refreshButton = page.locator('#projectRefreshBtn');

  assert.equal(await page.locator('.projectMark').isVisible(), true);
  assert.equal(await page.locator('.projectSwitchHint').textContent(), 'Change project');
  assert.equal(await refreshButton.getAttribute('title'), 'Reindex current project');
  assert.equal(await refreshButton.evaluate((button) => button.parentElement?.classList.contains('sessionListTitleGroup')), true);

  const selectedSessionId = await page.locator('.sessionItem.active').getAttribute('data-session-id');
  let releasePost;
  let markPostStarted;
  const postGate = new Promise((resolve) => {
    releasePost = resolve;
  });
  const postStarted = new Promise((resolve) => {
    markPostStarted = resolve;
  });
  await page.route('**/api/project', async (route) => {
    markPostStarted();
    await postGate;
    await route.continue();
  });

  await refreshButton.click();
  await postStarted;
  assert.equal(await refreshButton.isDisabled(), true);
  assert.equal(await refreshButton.getAttribute('data-refreshing'), 'true');
  assert.equal(await page.locator('#projectSwitchControl').isDisabled(), true);
  assert.equal(await page.locator('.sessionItem.active').getAttribute('data-session-id'), selectedSessionId);
  assert.match(await page.locator('#projectRefreshStatus').textContent(), /Reindexing|Preparing/);

  releasePost();
  await page.waitForFunction(() => document.querySelector('#projectRefreshBtn')?.dataset.refreshing === 'false');
  assert.equal(await page.locator('#projectRefreshStatus').textContent(), 'Project reindexed');
  assert.equal(await page.locator('.sessionItem.active').getAttribute('data-session-id'), selectedSessionId);
  assert.equal(requestedPaths.includes('/api/project'), true);
});

test('browser chooser switches transcript source and refreshes project candidates', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  const dshHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-analyzer-browser-dsh-'));
  t.after(() => fsp.rm(dshHome, { recursive: true, force: true }));
  const { page } = await openSourceSwitchChooser(t, {
    server: { claudeHome: fixture.claudeHome, dshHome },
  });

  await waitForProjectRoot(page, repoRoot);
  assert.match(await page.locator('#projectSourceKind').textContent(), /Transcript source: Codex/);
  assert.ok((await page.locator('#projectSourceHome').textContent()).includes(fixtureCodexHome));
  assert.equal(await page.locator('[data-source-choice="claude-code"]').isVisible(), true);

  await page.locator('[data-source-choice="claude-code"]').click();
  await confirmSourceAction(page, 'Confirm switch to Claude Code');
  await waitForProjectRoot(page, fixture.claudeRepo);
  assert.match(await page.locator('#projectSourceKind').textContent(), /Transcript source: Claude Code/);
  assert.ok((await page.locator('#projectSourceHome').textContent()).includes(fixture.claudeHome));
  // Every registered source is directly selectable.
  assert.equal(await page.locator('[data-source-choice="deepseek-harness"]').isVisible(), true);

  await page.locator('[data-source-choice="deepseek-harness"]').click();
  await confirmSourceAction(page, 'Confirm switch to DeepSeek Harness');
  await page.waitForFunction(() => document.querySelector('#projectSourceSwitch')?.dataset.source === 'deepseek-harness');
  assert.equal(await page.locator('[data-source-choice="codex"]').isVisible(), true);

  await page.locator('[data-source-choice="codex"]').click();
  await confirmSourceAction(page, 'Confirm switch to Codex');
  await waitForProjectRoot(page, repoRoot);
  assert.match(await page.locator('#projectSourceKind').textContent(), /Transcript source: Codex/);
});

for (const changedDuring of ['summary', 'full']) {
  test(`browser chooser adopts an active source changed by another client before ${changedDuring}`, async (t) => {
    const fixture = await makeClaudeSwitchFixture(t);
    const { page, baseUrl } = await openSourceSwitchChooser(t, {
      server: { claudeHome: fixture.claudeHome },
      beforeGoto: installWave1bM2SourceBundle,
    });
    await waitForProjectRoot(page, repoRoot);
    await page.locator('.projectItem[data-project-root]').filter({ hasText: repoRoot }).click();
    await page.locator('#sessionList .sessionItem.active').waitFor();
    let changed = false;
    await page.route('**/api/projects*', async (route) => {
      const summary = new URL(route.request().url()).searchParams.get('summary') === '1';
      if (!changed && summary === (changedDuring === 'summary')) {
        changed = true;
        const response = await page.request.post(`${baseUrl}/api/source`, { data: { source: 'claude-code' } });
        assert.ok(response.ok());
      }
      await route.continue();
    });
    await page.locator('#projectSwitchControl').click();
    await waitForProjectRoot(page, fixture.claudeRepo);
    assert.equal(changed, true);
    assert.match(await page.locator('#projectSourceKind').textContent(), /Claude Code/);
    assert.equal(await page.locator('.projectItem[data-project-root]').filter({ hasText: repoRoot }).count(), 0);
  });
}

test('browser clears a retired startup failure when discovery adopts another source', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  const summary = deferred();
  t.after(() => summary.resolve());
  const { page, baseUrl } = await openSourceSwitchChooser(t, {
    server: { claudeHome: fixture.claudeHome, repo: repoRoot, buildIndex: async () => { throw new Error('Synthetic Codex failure'); } },
    beforeGoto: async (page) => {
      await installWave1bM2SourceBundle(page);
      await page.route('**/api/projects?summary=1*', async (route) => {
        await summary.promise;
        await route.continue();
      });
    },
  });
  await page.locator('#projectFailure [data-project-retry]').waitFor();
  assert.ok((await page.request.post(`${baseUrl}/api/source`, { data: { source: 'claude-code' } })).ok());
  summary.resolve();
  await waitForProjectRoot(page, fixture.claudeRepo);
  assert.equal(await page.locator('#projectFailure').isHidden(), true);
  assert.equal(await page.locator('#projectFailure [data-project-retry]').count(), 0);
});

test('a same-policy discovery conflict uses the server authority for the Return action', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  const originalDiscovery = codex.discoverConfiguredProjects;
  const entered = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  let hold = false;
  t.mock.method(codex, 'discoverConfiguredProjects', async (options) => {
    if (hold) {
      hold = false;
      entered.resolve();
      await release.promise;
    }
    return originalDiscovery(options);
  });
  const { page, baseUrl } = await openSourceSwitchChooser(t, {
    server: { claudeHome: fixture.claudeHome },
    beforeGoto: installWave1bM2SourceBundle,
  });
  await waitForProjectRoot(page, repoRoot);
  await page.locator('.projectItem[data-project-root]').filter({ hasText: repoRoot }).click();
  await page.locator('#sessionList .sessionItem.active').waitFor();
  const before = await (await page.request.get(`${baseUrl}/api/state`)).json();
  const switchControl = page.locator('#projectSwitchControl');
  const conflict = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/projects'
    && response.status() === 409);
  hold = true;
  await switchControl.click();
  await entered.promise;
  try {
    for (const source of ['claude-code', 'codex']) {
      const response = await page.request.post(`${baseUrl}/api/source`, { data: { source } });
      assert.ok(response.ok());
      assert.equal((await response.json()).projectSelected, false);
    }
  } finally {
    release.resolve();
  }
  const { details } = await (await conflict).json();
  assert.equal(details.projectPathPolicyId, before.projectPathPolicyId);
  assert.equal(details.projectSelected, false);
  await waitForProjectRoot(page, repoRoot);
  assert.doesNotMatch(await switchControl.getAttribute('aria-label'), /Return/);
});

test('browser protects a project committed by another client during chooser discovery', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  const fullDiscovery = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  const { page, baseUrl } = await openSourceSwitchChooser(t, {
    server: { claudeHome: fixture.claudeHome },
    localStorage: { 'sessionAnalyzer.repoRoot.codex': repoRoot },
    beforeGoto: async (page) => {
      await installWave1bM2SourceBundle(page);
      await page.route((url) => url.pathname === '/api/projects' && !url.searchParams.has('summary'), async (route) => {
        fullDiscovery.resolve();
        await release.promise;
        await route.continue();
      });
    },
  });
  await fullDiscovery.promise;
  const discovered = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === '/api/projects' && !url.searchParams.has('summary');
  });
  try {
    const response = await page.request.post(`${baseUrl}/api/project`, { data: { repoRoot } });
    assert.equal(response.status(), 202);
    let { job } = await response.json();
    const statusUrl = `${baseUrl}/api/project/status?jobId=${encodeURIComponent(job.id)}`;
    for (let attempt = 0; attempt < 80 && ['queued', 'running'].includes(job.status); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const status = await page.request.get(statusUrl);
      assert.equal(status.status(), 200);
      ({ job } = await status.json());
    }
    assert.equal(job.status, 'succeeded', job.error);
  } finally {
    release.resolve();
  }
  const discovery = await (await discovered).json();
  assert.equal(discovery.projectSelected, true);
  assert.equal(discovery.repoRoot, repoRoot);
  await page.waitForFunction(() => document.querySelector('#projectStatus')?.textContent.includes('project candidates'));
  const switchControl = page.locator('#projectSwitchControl');
  assert.match(await switchControl.getAttribute('aria-label'), /Return/);
  await page.locator('[data-source-choice="claude-code"]').click();
  assert.equal(await page.locator('#projectSourceAction').isVisible(), true);
  assert.equal(await page.locator('#projectSourceAction').textContent(), 'Confirm switch to Claude Code');
  const selected = await (await page.request.get(`${baseUrl}/api/state`)).json();
  assert.equal(selected.repoRoot, repoRoot);
  await page.locator('#projectSourceCancel').click();
  await switchControl.click();
  await page.locator('#sessionList .sessionItem.active').waitFor();
});

test('a same-policy discovery conflict clears a retired startup retry', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  const originalDiscovery = codex.discoverConfiguredProjects;
  const entered = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  let hold = true;
  t.mock.method(codex, 'discoverConfiguredProjects', async (options) => {
    if (hold) {
      hold = false;
      entered.resolve();
      await release.promise;
    }
    return originalDiscovery(options);
  });
  const { page, baseUrl } = await openSourceSwitchChooser(t, {
    server: { claudeHome: fixture.claudeHome, repo: repoRoot, buildIndex: async () => { throw new Error('Synthetic Codex failure'); } },
    beforeGoto: installWave1bM2SourceBundle,
  });
  const retry = page.locator('#projectFailure [data-project-retry]');
  await retry.waitFor();
  await entered.promise;
  const before = await (await page.request.get(`${baseUrl}/api/state`)).json();
  assert.equal(before.job.status, 'failed');
  const conflict = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/projects'
    && response.status() === 409);
  try {
    for (const source of ['claude-code', 'codex']) {
      assert.ok((await page.request.post(`${baseUrl}/api/source`, { data: { source } })).ok());
    }
  } finally {
    release.resolve();
  }
  const { details } = await (await conflict).json();
  assert.equal(details.projectPathPolicyId, before.projectPathPolicyId);
  assert.equal(details.failedProjectJob, null);
  assert.equal((await page.request.get(`${baseUrl}/api/state`)).status(), 409);
  await waitForProjectRoot(page, repoRoot);
  assert.equal(await retry.count(), 0);
});

test('browser chooser selects Qoder and reads native message Detail and Raw', async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'session-analyzer-browser-qoder-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const project = path.join(home, 'project');
  const directory = path.join(home, 'projects', 'synthetic-project');
  const text = 'QODER_BROWSER_NATIVE_MESSAGE';
  const record = {
    type: 'user', uuid: 'qoder-browser-user', parentUuid: null, sessionId: 'qoder-browser', cwd: project,
    timestamp: '2026-11-01T00:00:00.000Z', permissionMode: 'default', userType: 'external',
    entrypoint: 'cli', version: '1.1.79-hotfix.19', gitBranch: '', isSidechain: false,
    message: { role: 'user', content: [{ type: 'text', text }] },
  };
  await fsp.mkdir(project, { recursive: true });
  await fsp.mkdir(directory, { recursive: true });
  await fsp.writeFile(path.join(directory, 'qoder-browser.jsonl'), JSON.stringify(record) + '\n');
  const { DatabaseSync } = require('node:sqlite');
  const desktopDb = path.join(home, 'desktop.sqlite');
  const db = new DatabaseSync(desktopDb);
  db.exec(`CREATE TABLE chat_sessions(session_id TEXT PRIMARY KEY, cwd TEXT, title TEXT, extra_json TEXT,
    conversation_mode TEXT, execution_kind TEXT, deleted_at TEXT, session_kind TEXT DEFAULT 'standard')`);
  db.prepare("INSERT INTO chat_sessions(session_id,cwd,title,extra_json,conversation_mode,execution_kind) VALUES(?,?,?,'{}','normal','local')")
    .run('qoder-browser', project, 'Qoder desktop title');
  db.close();
  const { page, baseUrl } = await openSourceSwitchChooser(t, { server: { qoderHome: home, qoderDesktopDb: desktopDb } });
  await waitForProjectRoot(page, repoRoot);
  await page.locator('[data-source-choice="qoder"]').click();
  await confirmSourceAction(page, 'Confirm switch to Qoder');
  await waitForProjectRoot(page, project);
  assert.match(await page.locator('#projectSourceKind').textContent(), /Transcript source: Qoder/);
  assert.ok((await page.locator('#projectSourceHome').textContent()).includes(home));
  await page.locator('.projectItem[data-project-root]').filter({ hasText: project }).click();
  await page.waitForFunction((marker) => document.querySelector('#timeline')?.textContent.includes(marker), text);
  await page.locator('#timeline article[data-event-id]').filter({ hasText: text }).click();
  await page.waitForFunction(() => document.querySelector('#detail')?.textContent.includes('qoder-browser-user'));
  await page.locator('#detail [data-detail-action="raw"]').click();
  await page.waitForFunction(() => document.querySelector('#detail .rawRefsView')?.textContent.includes('qoder-browser-user'));
  assert.match(await page.locator('#detail .rawRefsView').innerText(), /"type":\s*"user"/);
  assert.ok((await page.locator('#detail .rawRefsView').innerText()).includes(text));
  assert.ok((await page.locator('#sessionList').innerText()).includes('Qoder desktop title'));
  const writer = new DatabaseSync(desktopDb);
  writer.prepare('UPDATE chat_sessions SET title = ?').run('Qoder renamed title'); writer.close();
  assert.ok((await page.locator('#sessionList').innerText()).includes('Qoder desktop title'));
  await page.locator('#projectRefreshBtn').click();
  await page.waitForFunction(() => document.querySelector('#sessionList')?.textContent.includes('Qoder renamed title'));
  const state = await (await fetch(baseUrl + '/api/state')).json();
  assert.equal(state.sourceConfigs.qoder.desktopDb, desktopDb);
  await page.locator('#projectSwitchControl').click();
  await page.locator('[data-source-choice="codex"]').click();
  await confirmSourceAction(page, 'Confirm switch to Codex');
  await waitForProjectRoot(page, repoRoot);
  await page.locator('[data-source-choice="qoder"]').click();
  await confirmSourceAction(page, 'Confirm switch to Qoder');
  await waitForProjectRoot(page, project);
  await page.locator('.projectItem[data-project-root]').filter({ hasText: project }).click();
  await page.waitForFunction(() => document.querySelector('#sessionList')?.textContent.includes('Qoder renamed title'));

});

test('Qoder chooser folds temporary projects and keeps verified subagent directories openable', async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'qoder-chooser-groups-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const directory = path.join(home, 'projects', 'fixture');
  const subagents = path.join(directory, 'parent', 'subagents');
  await fsp.mkdir(subagents, { recursive: true });
  const project = path.join(home, 'repository');
  const child = path.join(project, 'subagent-cwd');
  const workspace = 'C:\\Users\\Fixture\\.qoderworkcn\\workspace\\temporary';
  const remote = 'C:\\Users\\Fixture\\AppData\\Roaming\\com.qodercn.app.stable\\remote-control\\sessions\\device\\task';
  const userRow = (cwd, text, fields = {}) => ({ type: 'user', uuid: 'u', sessionId: 'parent', cwd,
    message: { role: 'user', content: text }, ...fields });
  const write = (filename, records) => fsp.writeFile(filename, records.map((row) => JSON.stringify(row)).join('\n') + '\n');
  await write(path.join(directory, 'parent.jsonl'), [userRow(project, 'Main project'),
    { type: 'assistant', uuid: 'a', parentUuid: 'u', cwd: project, sessionId: 'parent', message: { role: 'assistant',
      content: [{ type: 'tool_use', id: 'agent-call', name: 'Agent', input: {} }] } }]);
  await write(path.join(subagents, 'agent-child.jsonl'), [userRow(child, 'QODER_GROUPED_CHILD', { agentId: 'child', parent_tool_use_id: 'agent-call' })]);
  await write(path.join(directory, 'temporary.jsonl'), [userRow(workspace, 'Temporary Qoder workspace')]);
  await write(path.join(directory, 'remote.jsonl'), [userRow(remote, 'Qoder remote task')]);

  const { page } = await openSourceSwitchChooser(t, { server: { source: 'qoder', qoderHome: home } });
  const groups = page.locator('#projectList details[data-project-group]');
  await groups.first().waitFor();
  assert.equal(await groups.count(), 3);
  assert.equal(await page.locator('#projectList .projectItem:visible').count(), 1);
  const workspaceGroup = page.locator('details[data-project-group="qoder-workspaces"]');
  await workspaceGroup.locator('summary').click();
  assert.equal(await workspaceGroup.locator('.projectItem').isVisible(), true);
  const remoteGroup = page.locator('details[data-project-group="qoder-remote-tasks"]');
  await remoteGroup.locator('summary').click();
  assert.equal(await remoteGroup.locator('.projectItem').isVisible(), true);
  const childGroup = page.locator('.projectWithSubagents details');
  assert.equal(await childGroup.locator('.projectItem').isVisible(), false);
  await childGroup.locator('summary').click();
  await childGroup.locator('.projectItem').click();
  await page.waitForFunction(() => document.querySelector('#timeline')?.textContent.includes('QODER_GROUPED_CHILD'));
});

test('browser source replacement preserves the remembered Main Trajectory presentation without stale event ownership', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  const { page } = await openSourceSwitchChooser(t, {
    server: { claudeHome: fixture.claudeHome },
    localStorage: { 'sessionAnalyzer.repoRoot': repoRoot },
  });
  await page.waitForFunction(() => (
    document.body.dataset.projectMode === 'analyzing'
      && Boolean(document.querySelector('.sessionItem.active'))
      && document.querySelectorAll('#timeline .event[data-event-id]').length > 0
  ));
  await page.locator('[data-main-presentation="trajectory"]').click();
  await page.waitForSelector('.trajectoryPresentation');
  const originalEvent = page.locator('[data-trajectory-event-id]').first();
  const originalEventId = await originalEvent.getAttribute('data-trajectory-event-id');
  assert.ok(originalEventId);
  await originalEvent.click();
  await page.waitForFunction((eventId) => (
    document.querySelector('.trajectoryOverviewLocator')?.dataset.trajectoryOverviewSelectedId === eventId
  ), originalEventId);

  await page.locator('#projectSwitchControl').click();
  await page.waitForFunction(() => document.body.dataset.projectMode === 'selecting');
  assert.equal(await page.locator('#mainPresentationControl').isVisible(), false);
  assert.equal(await page.locator('body').getAttribute('data-remembered-main-presentation'), 'trajectory');
  await page.locator('[data-source-choice="claude-code"]').click();
  await confirmSourceAction(page, 'Confirm switch to Claude Code');
  await waitForProjectRoot(page, fixture.claudeRepo);
  await page.evaluate((root) => {
    const project = [...document.querySelectorAll('.projectItem[data-project-root]')]
      .find((item) => item.dataset.projectRoot === root);
    project?.click();
  }, fixture.claudeRepo);
  await page.waitForFunction((sessionId) => (
    document.body.dataset.projectMode === 'analyzing'
      && document.querySelector('.sessionItem.active')?.dataset.sessionId === sessionId
      && Boolean(document.querySelector('.trajectoryPresentation'))
  ), analyzerSessionId(fixture.sessionId));

  assert.match(await page.locator('#projectSourceKind').textContent(), /Transcript source: Claude Code/);
  assert.equal(await page.locator('body').getAttribute('data-remembered-main-presentation'), 'trajectory');
  assert.equal(await page.locator('body').getAttribute('data-main-presentation'), 'trajectory');
  assert.equal(
    await page.locator('#mainPresentationControl [data-main-presentation="trajectory"]').getAttribute('aria-pressed'),
    'true',
  );
  assert.equal(await page.locator(`[data-event-id="${originalEventId}"]`).count(), 0);
  assert.equal(await page.locator('.trajectoryOverviewLocator[data-trajectory-overview-selected-id]').count(), 0);
  assert.equal(await page.locator('.trajectoryPresentation').getAttribute('data-event-count'), '2');
});

test('browser source selector exposes every supported registry source', async (t) => {
  const sourceOptions = [
    { kind: 'codex', label: 'Codex', homeOption: 'codexHome', homeLabel: 'Codex home' },
    { kind: 'claude-code', label: 'Claude Code', homeOption: 'claudeHome', homeLabel: 'Claude home' },
    { kind: 'deepseek-harness', label: 'DeepSeek Harness', homeOption: 'dshHome', homeLabel: 'DeepSeek sessions root' },
    { kind: 'future-source', label: 'Future Source', homeOption: 'futureSourceHome', homeLabel: 'Future Source home' },
  ];
  const homes = {
    codex: path.join(os.tmpdir(), 'browser-cycle-codex'),
    'claude-code': path.join(os.tmpdir(), 'browser-cycle-claude'),
    'deepseek-harness': path.join(os.tmpdir(), 'browser-cycle-dsh'),
    'future-source': path.join(os.tmpdir(), 'browser-cycle-future'),
  };
  let currentSource = 'codex';
  const sourcePayload = () => ({
    sourceKind: currentSource,
    sourceHome: homes[currentSource],
    sourceConfigs: Object.fromEntries(Object.keys(homes).map((kind) => [kind, { home: homes[kind] }])),
    codexHome: homes.codex,
    claudeHome: homes['claude-code'],
    dshHome: homes['deepseek-harness'],
    futureSourceHome: homes['future-source'],
    supportedSources: sourceOptions.map((option) => option.kind),
    sourceOptions,
    projects: [],
    projectSelected: false,
  });
  const posts = [];
  const { page } = await openSourceSwitchChooser(t, {
    beforeGoto: async (p) => {
      await p.route('**/api/state', async (route) => {
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Project not selected', details: sourcePayload() }),
        });
      });
      await p.route('**/api/projects*', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(sourcePayload()),
        });
      });
      await p.route('**/api/source', async (route) => {
        const body = JSON.parse(route.request().postData() || '{}');
        posts.push(body.source);
        currentSource = body.source;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(sourcePayload()),
        });
      });
    },
  });

  assert.equal(await page.locator('[data-source-choice="claude-code"]').isVisible(), true);
  await page.locator('[data-source-choice="claude-code"]').click();
  await confirmSourceAction(page, 'Confirm switch to Claude Code');
  await page.waitForFunction(() => !document.querySelector('[data-source-choice="deepseek-harness"]')?.disabled);

  await page.locator('[data-source-choice="deepseek-harness"]').click();
  await confirmSourceAction(page, 'Confirm switch to DeepSeek Harness');
  await page.waitForFunction(() => !document.querySelector('[data-source-choice="future-source"]')?.disabled);

  await page.locator('[data-source-choice="future-source"]').click();
  await confirmSourceAction(page, 'Confirm switch to Future Source');
  await page.waitForFunction(() => !document.querySelector('[data-source-choice="codex"]')?.disabled);
  assert.deepEqual(posts, ['claude-code', 'deepseek-harness', 'future-source']);
});

test('browser hydration prefers canonical source configs over conflicting legacy home fields', async (t) => {
  const canonicalCodexHome = path.join(os.tmpdir(), 'canonical-codex-home');
  const canonicalClaudeHome = path.join(os.tmpdir(), 'canonical-claude-home');
  const payload = {
    sourceKind: 'codex',
    sourceHome: canonicalCodexHome,
    sourceConfigs: {
      codex: { home: canonicalCodexHome },
      'claude-code': { home: canonicalClaudeHome },
    },
    codexHome: path.join(os.tmpdir(), 'legacy-codex-home'),
    claudeHome: path.join(os.tmpdir(), 'legacy-claude-home'),
    supportedSources: ['codex', 'claude-code'],
    sourceOptions: [
      { kind: 'codex', label: 'Codex', homeOption: 'codexHome', homeLabel: 'Codex home' },
      { kind: 'claude-code', label: 'Claude Code', homeOption: 'claudeHome', homeLabel: 'Claude home' },
    ],
    projects: [],
    projectSelected: false,
  };
  const { page } = await openSourceSwitchChooser(t, {
    beforeGoto: async (p) => {
      await p.route('**/api/state*', async (route) => {
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Project not selected', details: payload }),
        });
      });
      await p.route('**/api/projects*', async (route) => {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) });
      });
    },
  });

  await page.waitForFunction(({ codex, claude }) => (
    document.querySelector('#projectCodexHomeInput')?.value === codex
      && document.querySelector('#projectClaudeHomeInput')?.value === claude
  ), { codex: canonicalCodexHome, claude: canonicalClaudeHome });
  assert.ok(await page.locator('#projectSourceHome').textContent());
});

test('browser does not fall back to a legacy home when a canonical source config is malformed', async (t) => {
  const canonicalClaudeHome = path.join(os.tmpdir(), 'canonical-claude-home');
  const legacyCodexHome = path.join(os.tmpdir(), 'legacy-codex-home');
  const payload = {
    sourceKind: 'codex',
    sourceHome: '',
    sourceConfigs: {
      codex: {},
      'claude-code': { home: canonicalClaudeHome },
    },
    codexHome: legacyCodexHome,
    claudeHome: path.join(os.tmpdir(), 'legacy-claude-home'),
    supportedSources: ['codex', 'claude-code'],
    sourceOptions: [
      { kind: 'codex', label: 'Codex', homeOption: 'codexHome', homeLabel: 'Codex home' },
      { kind: 'claude-code', label: 'Claude Code', homeOption: 'claudeHome', homeLabel: 'Claude home' },
    ],
    projects: [],
    projectSelected: false,
  };
  const { page } = await openSourceSwitchChooser(t, {
    beforeGoto: async (p) => {
      await p.route('**/api/state*', async (route) => {
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Project not selected', details: payload }),
        });
      });
      await p.route('**/api/projects*', async (route) => {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) });
      });
    },
  });

  await page.waitForFunction(() => Boolean(document.querySelector('#projectCodexHomeInput')));
  assert.deepEqual(await page.evaluate(() => ({
    codex: document.querySelector('#projectCodexHomeInput')?.value || '',
    claude: document.querySelector('#projectClaudeHomeInput')?.value || '',
  })), { codex: '', claude: canonicalClaudeHome });
});

test('browser clears stale source config and active home after a later malformed canonical hydration', async (t) => {
  const canonicalCodexHome = path.join(os.tmpdir(), 'canonical-codex-home');
  const canonicalClaudeHome = path.join(os.tmpdir(), 'canonical-claude-home');
  const initialPayload = {
    sourceKind: 'codex',
    sourceHome: canonicalCodexHome,
    sourceConfigs: {
      codex: { home: canonicalCodexHome },
      'claude-code': { home: canonicalClaudeHome },
    },
    codexHome: path.join(os.tmpdir(), 'legacy-codex-home'),
    claudeHome: path.join(os.tmpdir(), 'legacy-claude-home'),
    supportedSources: ['codex', 'claude-code'],
    sourceOptions: [
      { kind: 'codex', label: 'Codex', homeOption: 'codexHome', homeLabel: 'Codex home' },
      { kind: 'claude-code', label: 'Claude Code', homeOption: 'claudeHome', homeLabel: 'Claude home' },
    ],
    projects: [],
    projectSelected: false,
  };
  const malformedPayload = {
    ...initialPayload,
    sourceHome: '',
    sourceConfigs: {
      codex: {},
      'claude-code': { home: canonicalClaudeHome },
    },
  };
  const { page } = await openSourceSwitchChooser(t, {
    beforeGoto: async (p) => {
      await p.route('**/api/state*', async (route) => {
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Project not selected', details: initialPayload }),
        });
      });
      await p.route('**/api/projects*', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(malformedPayload),
        });
      });
    },
  });

  await page.waitForFunction((expectedClaudeHome) => (
    document.querySelector('#projectCodexHomeInput')?.value === ''
      && document.querySelector('#projectClaudeHomeInput')?.value === expectedClaudeHome
  ), canonicalClaudeHome);
  assert.equal(await page.locator('#projectSourceHome').textContent(), '');
});

test('browser clears old project rows before successor discovery settles after a source switch', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  let sourcePosts = 0;
  let projectPosts = 0;
  let holdSuccessorFull = false;
  let releaseSuccessorFull;
  const successorFullGate = new Promise((resolve) => {
    releaseSuccessorFull = resolve;
  });
  let markSuccessorFullStarted;
  const successorFullStarted = new Promise((resolve) => {
    markSuccessorFullStarted = resolve;
  });
  const { page } = await openSourceSwitchChooser(t, {
    server: { claudeHome: fixture.claudeHome },
    beforeGoto: async (p) => {
      p.on('request', (request) => {
        const url = new URL(request.url());
        if (url.pathname === '/api/source' && request.method() === 'POST') sourcePosts += 1;
        if (url.pathname === '/api/project' && request.method() === 'POST') projectPosts += 1;
      });
      await p.route('**/api/projects*', async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('summary') === '1') {
          if (sourcePosts === 0) {
            await route.continue();
            return;
          }
          const response = await route.fetch();
          const data = await response.json();
          data.projects = [];
          await route.fulfill({ response, json: data });
          return;
        }
        if (sourcePosts > 0 && !holdSuccessorFull) {
          holdSuccessorFull = true;
          markSuccessorFullStarted();
          await successorFullGate;
        }
        await route.continue();
      });
    },
  });
  t.after(() => releaseSuccessorFull());

  await waitForProjectRoot(page, repoRoot);
  await page.locator('[data-source-choice="claude-code"]').click();
  await confirmSourceAction(page, 'Confirm switch to Claude Code');
  await successorFullStarted;

  assert.equal(await page.locator('.projectItem[data-project-root]').count(), 0);
  assert.equal(projectPosts, 0);
  assert.match(await page.locator('#projectSourceKind').textContent(), /Transcript source: Claude Code/);

  releaseSuccessorFull();
  await waitForProjectRoot(page, fixture.claudeRepo);
});

test('browser does not resurrect cached project rows when reopening the chooser', async (t) => {
  let summaryCalls = 0;
  let releaseReopenSummary;
  const reopenSummaryGate = new Promise((resolve) => {
    releaseReopenSummary = resolve;
  });
  let markReopenSummaryStarted;
  const reopenSummaryStarted = new Promise((resolve) => {
    markReopenSummaryStarted = resolve;
  });
  const { page } = await openSourceSwitchChooser(t, {
    beforeGoto: async (p) => {
      await p.route('**/api/projects*', async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('summary') !== '1') {
          await route.continue();
          return;
        }
        summaryCalls += 1;
        if (summaryCalls === 2) {
          markReopenSummaryStarted();
          await reopenSummaryGate;
        }
        await route.continue();
      });
    },
  });
  t.after(() => releaseReopenSummary());

  await waitForProjectRoot(page, repoRoot);
  await page.locator('.projectItem[data-project-root]').first().click();
  await page.waitForFunction(() => document.body.dataset.projectMode === 'analyzing');
  await page.locator('#projectSwitchControl').click();
  await page.waitForFunction(() => document.body.dataset.projectMode === 'selecting');
  await reopenSummaryStarted;

  assert.equal(await page.locator('.projectItem[data-project-root]').count(), 0);

  releaseReopenSummary();
  await waitForProjectRoot(page, repoRoot);
});

test('browser chooser shows the server source before any switch', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  const { page } = await openSourceSwitchChooser(t, {
    server: { source: 'claude-code', claudeHome: fixture.claudeHome },
  });

  await waitForProjectRoot(page, fixture.claudeRepo);
  assert.match(await page.locator('#projectSourceKind').textContent(), /Transcript source: Claude Code/);
  assert.ok((await page.locator('#projectSourceHome').textContent()).includes(fixture.claudeHome));
  assert.equal(await page.locator('[data-source-choice="deepseek-harness"]').isVisible(), true);
  const chooserOrder = await page.locator('.projectChooserHeader').evaluate((header) => (
    [...header.children].map((child) => child.id || child.tagName)
  ));
  assert.ok(chooserOrder.indexOf('projectStatus') < chooserOrder.indexOf('projectProgress'));
  assert.ok(chooserOrder.indexOf('projectProgress') < chooserOrder.indexOf('projectSourceSwitch'));
});

test('browser chooser keeps sparse project rows content-sized', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  const { page } = await openSourceSwitchChooser(t, {
    server: { source: 'claude-code', claudeHome: fixture.claudeHome },
  });

  await waitForProjectRoot(page, fixture.claudeRepo);
  assert.equal(await page.locator('.projectItem').count(), 1);
  await page.locator('#projectHomeEditor summary').click();

  const layout = await page.locator('#projectList').evaluate((list) => {
    const item = list.querySelector('.projectItem');
    const main = item?.querySelector('.projectMain');
    return {
      listHeight: list.getBoundingClientRect().height,
      itemHeight: item?.getBoundingClientRect().height || 0,
      mainHeight: main?.getBoundingClientRect().height || 0,
    };
  });
  assert.ok(layout.listHeight > layout.itemHeight + 80, 'fixture should leave unused vertical space below the only project');
  assert.ok(layout.itemHeight <= 100, `project row should stay content-sized, got ${layout.itemHeight}px`);
  assert.ok(layout.mainHeight <= 64, `project main content should not stretch, got ${layout.mainHeight}px`);
});

test('browser chooser keeps source controls reachable beside long unbroken source and project paths', async (t) => {
  // One 90-character directory has no line-break opportunity, whatever the platform's temporary root.
  const homeName = 'sourcehome'.repeat(9);
  const fixture = await makeClaudeSwitchFixture(t, { homeName });
  const { page } = await openSourceSwitchChooser(t, {
    server: { source: 'claude-code', claudeHome: fixture.claudeHome },
    localStorage: { 'sessionAnalyzer.repoRoot.claude-code': fixture.claudeRepo },
  });
  // Leaving a selected project needs confirmation, which names its path and reveals Cancel.
  await page.waitForFunction(() => document.body.dataset.projectMode === 'analyzing');
  await page.locator('#projectSwitchControl').click();
  await page.waitForFunction((name) => {
    const status = document.querySelector('#projectStatus')?.textContent || '';
    return status.includes('project candidate from') && status.includes(name);
  }, homeName);

  const choices = page.locator('[data-source-choice]');
  const cancel = page.locator('#projectSourceCancel');
  for (const viewport of [{ width: 1280, height: 900 }, { width: 375, height: 812 }]) {
    await page.setViewportSize(viewport);
    await page.locator('[data-source-choice="codex"]').click({ timeout: 5000 });
    await cancel.waitFor();
    // Compare positions as well: Playwright can scroll clipped controls into view, but a reader cannot.
    const layout = await page.locator('.projectChooserHeader').evaluate((header) => {
      const right = (node) => node.getBoundingClientRect().right;
      const statusText = document.createRange();
      statusText.selectNodeContents(header.querySelector('#projectStatus'));
      const controls = header.querySelectorAll('[data-source-choice], #projectSourceAction, #projectSourceCancel');
      return {
        column: Math.min(right(header), document.documentElement.clientWidth),
        status: right(statusText),
        panel: right(header.querySelector('#projectSourceSwitch')),
        controls: Math.max(...[...controls].map(right)),
      };
    });
    const measured = `${viewport.width}px: ${JSON.stringify(layout)}`;
    assert.ok(layout.status <= layout.column + 1, `status text should stay inside its column at ${measured}`);
    assert.ok(layout.panel <= layout.column + 1, `source panel should stay inside its column at ${measured}`);
    assert.ok(layout.controls <= layout.panel, `source controls should stay inside their panel at ${measured}`);

    // Trial clicks run Playwright's hit-target check without changing the pending source.
    for (const choice of await choices.all()) await choice.click({ trial: true, timeout: 5000 });
    await cancel.click({ timeout: 5000 });
    assert.equal(await cancel.isHidden(), true);
  }
});

test('browser last-selected repo is scoped per source and migrates legacy Codex storage', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  const { page } = await openSourceSwitchChooser(t, {
    server: { claudeHome: fixture.claudeHome },
    localStorage: { 'sessionAnalyzer.repoRoot': repoRoot },
  });

  await page.waitForFunction(() => document.body.dataset.projectMode === 'analyzing');
  const migrated = await page.evaluate(() => ({
    legacy: localStorage.getItem('sessionAnalyzer.repoRoot'),
    codex: localStorage.getItem('sessionAnalyzer.repoRoot.codex'),
    claude: localStorage.getItem('sessionAnalyzer.repoRoot.claude-code'),
  }));
  assert.equal(migrated.legacy, repoRoot);
  assert.equal(migrated.codex, repoRoot);
  assert.equal(migrated.claude, null);

  await page.evaluate(() => localStorage.setItem('sessionAnalyzer.repoRoot', 'stale-legacy-repo'));
  await page.locator('#projectSwitchControl').click();
  await page.waitForFunction(() => document.body.dataset.projectMode === 'selecting');
  assert.equal(await page.evaluate(() => localStorage.getItem('sessionAnalyzer.repoRoot')), 'stale-legacy-repo');
  await page.locator('[data-source-choice="claude-code"]').click();
  await confirmSourceAction(page, 'Confirm switch to Claude Code');
  await waitForProjectRoot(page, fixture.claudeRepo);
  assert.equal(await page.locator('.projectItem.lastSelected').count(), 0);
  assert.equal(await page.locator('.projectSwitchHint').textContent(), 'Select project');
  assert.equal(await page.evaluate(() => localStorage.getItem('sessionAnalyzer.repoRoot.claude-code')), null);
});

test('browser home directory edits preserve or drop Return by active identity', withNavigationDiagnostics(async (t, diagnostics) => {
  const fixture = await makeClaudeSwitchFixture(t);
  let sourcePosts = 0;
  const { page } = await openSourceSwitchChooser(t, {
    server: { claudeHome: fixture.claudeHome },
    localStorage: { 'sessionAnalyzer.repoRoot.codex': repoRoot },
    beforeGoto: async (p) => {
      await diagnostics.attach(p);
      p.on('request', (request) => {
        const url = new URL(request.url());
        if (url.pathname === '/api/source' && request.method() === 'POST') sourcePosts += 1;
      });
    },
  });

  await page.waitForFunction(() => document.body.dataset.projectMode === 'analyzing');
  await page.locator('#projectSwitchControl').click();
  await page.waitForFunction(() => document.body.dataset.projectMode === 'selecting');
  await page.locator('#projectHomeEditor summary').click();

  const inactiveClaudeHome = path.join(fixture.claudeHome, 'inactive-claude');
  await page.locator('#projectClaudeHomeInput').fill(inactiveClaudeHome);
  const sourcePostsBeforeInactiveEdit = sourcePosts;
  await page.locator('#projectHomeApplyBtn').click();
  await page.waitForFunction((value) => document.querySelector('#projectClaudeHomeInput')?.value === value, inactiveClaudeHome);
  await page.waitForFunction(() => document.querySelector('#projectHomeApplyBtn')?.disabled === false);
  assert.ok(sourcePosts > sourcePostsBeforeInactiveEdit);
  assert.equal(await page.locator('.projectSwitchHint').textContent(), 'Return');
  await diagnostics.checkpoint('inactive-home-applied');

  const emptyCodexHome = path.join(fixture.claudeHome, 'empty-codex');
  await page.locator('#projectCodexHomeInput').fill(emptyCodexHome);
  await diagnostics.checkpoint('active-home-draft');
  await page.locator('#projectHomeApplyBtn').click();
  await page.waitForFunction(() => document.querySelector('#projectSourceConfirm')?.hidden === false);
  assert.match(await page.locator('#projectSourceConfirm').textContent(), /current project/);
  const sourcePostsBeforeConfirm = sourcePosts;
  await page.locator('#projectCodexHomeInput').fill('relative-codex-home');
  await page.locator('#projectSourceAction').click();
  await page.waitForFunction(() => document.querySelector('#projectSourceError')?.textContent.includes('Source paths must be absolute'));
  assert.equal(sourcePosts, sourcePostsBeforeConfirm);

  await page.locator('#projectCodexHomeInput').fill(emptyCodexHome);
  await page.locator('#projectSourceAction').click();
  await page.waitForFunction(() => document.querySelector('.projectSwitchHint')?.textContent === 'Select project');
  await page.waitForFunction(() => document.querySelectorAll('.projectItem').length === 0);
}));

test('browser re-enables source controls and reconciles discovery after a failed source commit', async (t) => {
  let releaseFirstFull;
  const firstFullGate = new Promise((resolve) => {
    releaseFirstFull = resolve;
  });
  let fullCalls = 0;
  let sourcePosts = 0;
  const { page } = await openSourceSwitchChooser(t, {
    beforeGoto: async (p) => {
      p.on('request', (request) => {
        const url = new URL(request.url());
        if (url.pathname === '/api/source' && request.method() === 'POST') sourcePosts += 1;
      });
      await p.route('**/api/source', async (route) => {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: '{"error":"synthetic failure"}',
        });
      });
      await p.route('**/api/projects*', async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('summary') === '1') {
          await route.continue();
          return;
        }
        fullCalls += 1;
        if (fullCalls === 1) {
          await firstFullGate;
        }
        await route.continue();
      });
    },
  });

  await page.locator('[data-source-choice="claude-code"]').click();
  await page.waitForFunction(() => document.querySelector('#projectSourceError')?.textContent.includes('Source switch failed'));
  assert.equal(sourcePosts, 1);
  assert.equal(await page.locator('#projectSourceAction').isDisabled(), false);
  assert.equal(await page.locator('#projectSourceCancel').isHidden(), true);
  releaseFirstFull();
  await waitForProjectRoot(page, repoRoot);
  assert.ok(fullCalls >= 2, 'failed source commit should start a successor discovery');
  assert.match(await page.locator('#projectSourceKind').textContent(), /Transcript source: Codex/);
});

test('browser reconciles lost source mutation responses against authoritative state', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  let sourcePosts = 0;
  const { page } = await openSourceSwitchChooser(t, {
    server: { claudeHome: path.join(fixture.claudeHome, 'unused') },
    localStorage: { 'sessionAnalyzer.repoRoot.codex': repoRoot },
    beforeGoto: async (p) => {
      await p.route('**/api/source', async (route) => {
        sourcePosts += 1;
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        await route.abort('connectionreset');
      });
    },
  });

  await page.waitForFunction(() => document.body.dataset.projectMode === 'analyzing');
  await page.locator('#projectSwitchControl').click();
  await page.waitForFunction(() => document.body.dataset.projectMode === 'selecting');
  await page.locator('#projectHomeEditor summary').click();

  await page.locator('#projectClaudeHomeInput').fill(fixture.claudeHome);
  const inactiveHomeDiscovery = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === '/api/projects' && !url.searchParams.has('summary') && response.status() === 200;
  });
  await page.locator('#projectHomeApplyBtn').click();
  await inactiveHomeDiscovery;
  assert.equal(sourcePosts, 1);
  assert.equal(await page.locator('.projectSwitchHint').textContent(), 'Return');
  assert.equal(await page.locator('#projectSourceError').textContent(), '');

  await page.locator('[data-source-choice="claude-code"]').click();
  await confirmSourceAction(page, 'Confirm switch to Claude Code');
  await waitForProjectRoot(page, fixture.claudeRepo);
  assert.equal(sourcePosts, 2);
  assert.match(await page.locator('#projectSourceKind').textContent(), /Transcript source: Claude Code/);
  assert.equal(await page.locator('.projectSwitchHint').textContent(), 'Select project');
  assert.equal(await page.locator('#projectSourceError').textContent(), '');
});

test('browser locks Return, project selection, and home inputs while a source mutation is in flight', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  let releaseSourcePost;
  const sourcePostGate = new Promise((resolve) => {
    releaseSourcePost = resolve;
  });
  let markSourcePostStarted;
  const sourcePostStarted = new Promise((resolve) => {
    markSourcePostStarted = resolve;
  });
  let projectPosts = 0;
  let stateRequests = 0;
  const { page } = await openSourceSwitchChooser(t, {
    server: { claudeHome: fixture.claudeHome },
    localStorage: { 'sessionAnalyzer.repoRoot.codex': repoRoot },
    beforeGoto: async (p) => {
      p.on('request', (request) => {
        const url = new URL(request.url());
        if (url.pathname === '/api/project' && request.method() === 'POST') projectPosts += 1;
        if (url.pathname === '/api/state' && request.method() === 'GET') stateRequests += 1;
      });
      await p.route('**/api/source', async (route) => {
        markSourcePostStarted();
        await sourcePostGate;
        await route.continue();
      });
    },
  });
  t.after(() => releaseSourcePost());

  await page.waitForFunction(() => document.body.dataset.projectMode === 'analyzing');
  await page.locator('#projectSwitchControl').click();
  await page.waitForFunction(() => document.body.dataset.projectMode === 'selecting');
  await waitForProjectRoot(page, repoRoot);
  await page.locator('[data-source-choice="claude-code"]').click();
  await confirmSourceAction(page, 'Confirm switch to Claude Code');
  await sourcePostStarted;

  const projectPostsBeforeSyntheticClicks = projectPosts;
  const stateRequestsBeforeSyntheticClicks = stateRequests;
  const projectRows = page.locator('.projectItem[data-project-root]');
  const projectRowCount = await projectRows.count();
  assert.ok(projectRowCount > 0);
  assert.equal(await page.locator('.projectItem[data-project-root]:disabled').count(), projectRowCount);
  assert.equal(await page.locator('#projectSwitchControl').isDisabled(), true);
  assert.equal(await page.locator('#projectCodexHomeInput').isDisabled(), true);
  assert.equal(await page.locator('#projectClaudeHomeInput').isDisabled(), true);
  await projectRows.first().dispatchEvent('click');
  await page.locator('#projectSwitchControl').dispatchEvent('click');
  const lateClaudeDraft = path.join(fixture.claudeHome, 'late-unsent-draft');
  await page.locator('#projectClaudeHomeInput').evaluate((input, value) => {
    input.disabled = false;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, lateClaudeDraft);
  await page.waitForTimeout(50);
  assert.equal(projectPosts, projectPostsBeforeSyntheticClicks);
  assert.equal(stateRequests, stateRequestsBeforeSyntheticClicks);
  assert.equal(await page.locator('body').getAttribute('data-project-mode'), 'selecting');

  releaseSourcePost();
  await waitForProjectRoot(page, fixture.claudeRepo);
  assert.equal(await page.locator('.projectItem:disabled').count(), 0);
  assert.equal(await page.locator('#projectSwitchControl').isDisabled(), false);
  assert.equal(await page.locator('#projectClaudeHomeInput').inputValue(), lateClaudeDraft);
});

test('browser ignores a non-409 failure from invalidated project discovery', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  let releaseObsoleteFull;
  const obsoleteFullGate = new Promise((resolve) => {
    releaseObsoleteFull = resolve;
  });
  let markObsoleteFullStarted;
  const obsoleteFullStarted = new Promise((resolve) => {
    markObsoleteFullStarted = resolve;
  });
  let markObsoleteFullSettled;
  const obsoleteFullSettled = new Promise((resolve) => {
    markObsoleteFullSettled = resolve;
  });
  let fullCalls = 0;
  const { page } = await openSourceSwitchChooser(t, {
    server: { claudeHome: fixture.claudeHome },
    beforeGoto: async (p) => {
      await p.route('**/api/projects*', async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('summary') === '1') {
          await route.continue();
          return;
        }
        fullCalls += 1;
        if (fullCalls === 1) {
          markObsoleteFullStarted();
          await obsoleteFullGate;
          await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"obsolete discovery failure"}' });
          markObsoleteFullSettled();
          return;
        }
        await route.continue();
      });
    },
  });
  t.after(() => releaseObsoleteFull());

  await obsoleteFullStarted;
  await page.locator('[data-source-choice="claude-code"]').click();
  await confirmSourceAction(page, 'Confirm switch to Claude Code');
  await waitForProjectRoot(page, fixture.claudeRepo);
  const successorStatus = await page.locator('#projectStatus').textContent();

  releaseObsoleteFull();
  await obsoleteFullSettled;
  await page.waitForTimeout(100);
  assert.ok(fullCalls >= 2, 'source switch should start a successor discovery');
  assert.equal(await page.locator('#projectStatus').textContent(), successorStatus);
  assert.match(await page.locator('#projectSourceKind').textContent(), /Transcript source: Claude Code/);
  await waitForProjectRoot(page, fixture.claudeRepo);
});

test('browser ignores successful stale full-scan discovery after manual project selection', { timeout: 45000 }, async (t) => {
  const fullStarted = deferred();
  const releaseFull = deferred();
  t.after(() => releaseFull.resolve());
  const projectPosts = [];
  const staleRoot = `${repoRoot}\\stale-full-scan-only`;
  let fullCalls = 0;
  const { page, baseUrl } = await openSourceSwitchChooser(t, {
    // init() must have a saved project eligible for auto-restore after discovery.
    localStorage: { 'sessionAnalyzer.repoRoot.codex': repoRoot },
    beforeGoto: async (p) => {
      p.on('request', (request) => {
        const url = new URL(request.url());
        if (url.pathname === '/api/project' && request.method() === 'POST') {
          projectPosts.push(request.postDataJSON().repoRoot);
        }
      });
      await p.route('**/api/projects*', async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.has('summary')) {
          const response = await route.fetch();
          const payload = await response.json();
          // The shared fixture has transcripts but no config.toml summary project.
          await route.fulfill({ response, json: { ...payload, projects: [{ repoRoot }] } });
          return;
        }
        fullCalls += 1;
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        const payload = await response.json();
        assert.ok(payload.projects.some((project) => project.repoRoot === repoRoot));
        payload.projects.push({ repoRoot: staleRoot, sessionCount: 1 });
        fullStarted.resolve();
        await releaseFull.promise;
        await route.fulfill({ response, json: payload });
      });
    },
  });

  await fullStarted.promise;
  await waitForProjectRoot(page, repoRoot);
  assert.deepEqual(projectPosts, [], 'summary must be selectable before full discovery/auto-restore');
  const project = page.locator('.projectItem[data-project-root]').filter({
    hasText: repoRoot,
  }).first();
  assert.equal(await project.getAttribute('data-project-root'), repoRoot);
  await project.click();
  await page.waitForFunction(() => document.body.dataset.projectMode === 'analyzing');
  await selectPrimarySession(page);
  const message = page.locator('#timeline .kind-user-message').first();
  await message.waitFor();
  // Card visibility precedes async detail hydration; snapshot the rendered body.
  await message.locator('.eventBody .mdBlock').waitFor();
  const messageText = await message.innerText();
  assert.ok(messageText.trim(), 'selected project must expose readable history');
  const eventIds = await page.locator('#timeline .event[data-event-id]').evaluateAll(
    (nodes) => nodes.map((node) => node.dataset.eventId),
  );
  assert.deepEqual(projectPosts, [repoRoot]);

  const fullResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === '/api/projects' && !url.searchParams.has('summary');
  });
  releaseFull.resolve();
  const response = await fullResponse;
  assert.equal(response.status(), 200);
  await response.finished();
  // Include response consumption, its auto-restore continuation, and any resulting requests.
  await page.waitForLoadState('networkidle');
  assert.equal(fullCalls, 1);
  assert.deepEqual(projectPosts, [repoRoot], 'stale success must not issue a second auto-restore POST');
  assert.equal(await page.locator('body').getAttribute('data-project-mode'), 'analyzing');
  assert.equal(await page.locator('.sessionItem.active').getAttribute('data-session-id'), primaryFixtureSessionId);
  assert.equal(await message.innerText(), messageText);
  assert.deepEqual(await page.locator('#timeline .event[data-event-id]').evaluateAll(
    (nodes) => nodes.map((node) => node.dataset.eventId),
  ), eventIds);
  assert.equal(await page.locator('[data-project-root]').evaluateAll(
    (nodes, root) => nodes.some((node) => node.dataset.projectRoot === root), staleRoot,
  ), false, 'stale success must not replace the project list');
  const state = await (await page.request.get(`${baseUrl}/api/state`)).json();
  assert.equal(state.repoRoot, repoRoot);
  assert.equal(state.sourceKind, 'codex');
});

test('browser keeps home-directory edits while project discovery settles', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  let releaseFull;
  const fullGate = new Promise((resolve) => {
    releaseFull = resolve;
  });
  const typedCodexHome = path.join(fixture.claudeHome, 'typed-codex');
  const { page } = await openSourceSwitchChooser(t, {
    server: { claudeHome: fixture.claudeHome },
    beforeGoto: async (p) => {
      await p.route('**/api/projects*', async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('summary') === '1') {
          await route.continue();
          return;
        }
        await fullGate;
        await route.continue();
      });
    },
  });

  await page.locator('#projectHomeEditor summary').click();
  const input = page.locator('#projectCodexHomeInput');
  await input.evaluate((node) => { node.focus(); node.select(); });
  const discovery = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === '/api/projects' && !url.searchParams.has('summary');
  });
  releaseFull();
  await discovery;
  await page.waitForFunction(() => document.getElementById('projectList').getAttribute('aria-busy') === 'false');
  assert.equal(await input.evaluate((node) => document.activeElement === node), true);
  await page.keyboard.insertText(typedCodexHome);
  assert.equal(await input.inputValue(), typedCodexHome);
});

test('browser shows empty-state guidance after project discovery fails', async (t) => {
  const { page } = await openSourceSwitchChooser(t, {
    beforeGoto: async (p) => {
      await p.route('**/api/projects*', async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('summary') === '1') {
          await route.continue();
          return;
        }
        await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"synthetic failure"}' });
      });
    },
  });

  await page.waitForFunction(() => document.querySelector('#projectSourceKind')?.textContent.includes('Choose a transcript source'));
  const emptySummary = page.locator('.projectSourceSummary[data-empty="true"]');
  await emptySummary.waitFor();
  assert.equal(await emptySummary.evaluate((element) => getComputedStyle(element).fontWeight), '600');
  assert.equal(await page.locator('.projectItem').count(), 0);
});

test('browser skips home-change confirmation for path-equivalent inputs', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  const { page } = await openSourceSwitchChooser(t, {
    server: { claudeHome: fixture.claudeHome },
    localStorage: { 'sessionAnalyzer.repoRoot.codex': repoRoot },
  });

  await page.waitForFunction(() => document.body.dataset.projectMode === 'analyzing');
  await page.locator('#projectSwitchControl').click();
  await page.waitForFunction(() => document.body.dataset.projectMode === 'selecting');
  await page.locator('#projectHomeEditor summary').click();
  const equivalentHome = process.platform === 'win32'
    ? `${fixtureCodexHome.toUpperCase()}\\`
    : `${fixtureCodexHome}/`;
  await page.locator('#projectCodexHomeInput').fill(equivalentHome);
  const appliedHome = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/source'
    && response.request().method() === 'POST');
  await page.locator('#projectHomeApplyBtn').click();
  const response = await appliedHome;
  assert.equal(response.status(), 200);
  const effectiveHome = (await response.json()).sourceConfigs.codex.home;
  assert.equal(process.platform === 'win32' ? effectiveHome.toLowerCase() : effectiveHome,
    process.platform === 'win32' ? fixtureCodexHome.toLowerCase() : fixtureCodexHome);
  await page.waitForFunction((value) => document.querySelector('#projectCodexHomeInput')?.value === value, effectiveHome);
  assert.equal(await page.locator('#projectSourceConfirm').isHidden(), true);
  assert.equal(await page.locator('.projectSwitchHint').textContent(), 'Return');
});

test('browser treats backslashes as literal characters in POSIX home paths', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  let sourcePosts = 0;
  const posixCodexHome = '/home/me/.codex';
  const posixDshHome = '/home/me/.dsh/sessions';
  const posixHomes = { codex: posixCodexHome, 'claude-code': '/home/me/.claude',
    'deepseek-harness': posixDshHome, pi: '/home/me/.pi/agent',
    opencode: '/home/me/.local/share/opencode', workbuddy: '/home/me/.codebuddy', qoder: '/home/me/.qoder-cn',
    antigravity: '/home/me/.gemini/antigravity-cli' };
  const { page } = await openSourceSwitchChooser(t, {
    server: { claudeHome: fixture.claudeHome },
    localStorage: { 'sessionAnalyzer.repoRoot.codex': repoRoot },
    beforeGoto: async (p) => {
      await p.route('**/api/projects*', async (route) => {
        const response = await route.fetch();
        const data = await response.json();
        Object.assign(data, {
          sourceKind: 'codex',
          sourceHome: posixCodexHome,
          codexHome: posixCodexHome,
          claudeHome: '/home/me/.claude',
          dshHome: posixDshHome,
          piHome: posixHomes.pi,
          opencodeHome: posixHomes.opencode,
          workbuddyHome: posixHomes.workbuddy,
          qoderHome: posixHomes.qoder,
          antigravityHome: posixHomes.antigravity,
          sourceConfigs: Object.fromEntries(Object.keys(data.sourceConfigs).map((kind) => {
            assert.ok(posixHomes[kind], `synthetic POSIX home for ${kind}`);
            return [kind, { home: posixHomes[kind] }];
          })),
        });
        await route.fulfill({ response, json: data });
      });
      await p.route('**/api/source', async (route) => {
        sourcePosts += 1;
        await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"unexpected source mutation"}' });
      });
    },
  });

  await page.waitForFunction(() => document.body.dataset.projectMode === 'analyzing');
  await page.locator('#projectSwitchControl').click();
  await page.waitForFunction(() => document.body.dataset.projectMode === 'selecting');
  await page.waitForFunction((value) => document.querySelector('#projectCodexHomeInput')?.value === value, posixCodexHome);
  await page.locator('#projectHomeEditor summary').click();
  await page.locator('#projectCodexHomeInput').fill(`${posixCodexHome}\\`);
  await page.locator('#projectHomeApplyBtn').click();

  assert.equal(await page.locator('#projectSourceConfirm').isHidden(), false);
  assert.match(await page.locator('#projectSourceConfirm').textContent(), /current project/);
  assert.equal(sourcePosts, 0);
});

test('browser source switch carries unapplied home-directory edits', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  const { page } = await openSourceSwitchChooser(t, {
    server: { claudeHome: path.join(fixture.claudeHome, 'unused') },
  });
  await waitForProjectRoot(page, repoRoot);

  await page.locator('#projectHomeEditor summary').click();
  const draftClaudeHome = fixture.claudeHome;
  await page.locator('#projectClaudeHomeInput').fill(draftClaudeHome);
  await page.locator('[data-source-choice="claude-code"]').click();
  await confirmSourceAction(page, 'Confirm switch to Claude Code');
  await waitForProjectRoot(page, fixture.claudeRepo);
  await page.waitForFunction((value) => document.querySelector('#projectClaudeHomeInput')?.value === value, draftClaudeHome);
  assert.ok((await page.locator('#projectSourceHome').textContent()).includes(draftClaudeHome));
  assert.match(await page.locator('#projectSourceKind').textContent(), /Transcript source: Claude Code/);
});

test('browser reapplies inactive home edits with a successor discovery while scan is in flight', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  let releaseFirstFull;
  const firstFullGate = new Promise((resolve) => {
    releaseFirstFull = resolve;
  });
  let fullCalls = 0;
  const { page } = await openSourceSwitchChooser(t, {
    server: { claudeHome: fixture.claudeHome },
    beforeGoto: async (p) => {
      await p.route('**/api/projects*', async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('summary') === '1') {
          await route.continue();
          return;
        }
        fullCalls += 1;
        if (fullCalls === 1) {
          await firstFullGate;
        }
        await route.continue();
      });
    },
  });

  await page.locator('#projectHomeEditor summary').click();
  const inactiveHome = path.join(fixture.claudeHome, 'inactive-race');
  await page.locator('#projectClaudeHomeInput').fill(inactiveHome);
  const sourcePost = page.waitForResponse((response) => (
    new URL(response.url()).pathname === '/api/source'
    && response.request().method() === 'POST'
  ));
  await page.locator('#projectHomeApplyBtn').click();
  await sourcePost;
  releaseFirstFull();

  await waitForProjectRoot(page, repoRoot);
  await page.waitForFunction((value) => document.querySelector('#projectClaudeHomeInput')?.value === value, inactiveHome);
  assert.ok((await page.locator('#projectSourceHome').textContent()).includes(fixtureCodexHome));
});

test('browser applies source config from a 202 indexing-job state', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  let resolveIndex;
  const buildIndex = () => new Promise((resolve) => {
    resolveIndex = resolve;
  });
  const { page } = await openSourceSwitchChooser(t, {
    server: {
      source: 'claude-code',
      claudeHome: fixture.claudeHome,
      repo: fixture.claudeRepo,
      buildIndex,
    },
  });

  assert.match(await page.locator('#projectSourceKind').textContent(), /Transcript source: Claude Code/);
  assert.ok((await page.locator('#projectSourceHome').textContent()).includes(fixture.claudeHome));
  resolveIndex(await buildClaudeSourceBackedIndex({
    repoRoot: fixture.claudeRepo,
    claudeHome: fixture.claudeHome,
  }));
  await page.waitForFunction(() => document.body.dataset.projectMode === 'analyzing');
});

test('browser keeps discovery alive when source confirmation fails empty or relative home validation', async (t) => {
  let releaseFirstFull;
  const firstFullGate = new Promise((resolve) => {
    releaseFirstFull = resolve;
  });
  let fullCalls = 0;
  let sourcePosts = 0;
  const { page } = await openSourceSwitchChooser(t, {
    beforeGoto: async (p) => {
      p.on('request', (request) => {
        const url = new URL(request.url());
        if (url.pathname === '/api/source' && request.method() === 'POST') sourcePosts += 1;
      });
      await p.route('**/api/projects*', async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('summary') === '1') {
          await route.continue();
          return;
        }
        fullCalls += 1;
        if (fullCalls === 1) {
          await firstFullGate;
        }
        await route.continue();
      });
    },
  });

  await page.locator('#projectHomeEditor summary').click();
  await page.locator('#projectClaudeHomeInput').fill('');
  await page.locator('[data-source-choice="claude-code"]').click();
  await confirmSourceAction(page, 'Confirm switch to Claude Code');
  await page.waitForFunction(() => document.querySelector('#projectSourceError')?.textContent.includes('Source paths must not be empty'));
  assert.equal(sourcePosts, 0);

  await page.locator('#projectClaudeHomeInput').fill('relative-claude-home');
  await page.locator('#projectSourceAction').click();
  await page.waitForFunction(() => document.querySelector('#projectSourceError')?.textContent.includes('Source paths must be absolute'));
  assert.equal(sourcePosts, 0);

  releaseFirstFull();
  await waitForProjectRoot(page, repoRoot);
  assert.equal(sourcePosts, 0);
});

test('browser reindex retries transient status and committed-session transport failures', async (t) => {
  const index = await buildFixtureIndex();
  const { page } = await openApp(t, index, { locale: 'en' });
  let statusAttempts = 0;
  let sessionAttempts = 0;

  await page.route('**/api/project/status?*', async (route) => {
    statusAttempts += 1;
    if (statusAttempts === 1) {
      await route.abort('connectionrefused');
      return;
    }
    await route.continue();
  });
  await page.route('**/api/sessions?*', async (route) => {
    sessionAttempts += 1;
    if (sessionAttempts === 1) {
      await route.abort('connectionrefused');
      return;
    }
    await route.continue();
  });

  await page.locator('#projectRefreshBtn').click();
  await page.waitForFunction(() => document.querySelector('#projectRefreshBtn')?.dataset.refreshing === 'false');

  assert.equal(await page.locator('#projectRefreshStatus').textContent(), 'Project reindexed');
  assert.ok(statusAttempts >= 2, 'status polling should retry after a transport failure');
  assert.ok(sessionAttempts >= 2, 'committed session loading should retry through the succeeded job');
});

test('browser onboarding selects DeepSeek directly from an empty Codex source', async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'analyzer-direct-source-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const posts = [];
  const scans = [];
  let selected = 'codex';
  const { page } = await openSourceSwitchChooser(t, {
    server: { codexHome: home, claudeHome: home, dshHome: home },
    beforeGoto: async (p) => {
      p.on('request', (request) => {
        const url = new URL(request.url());
        if (url.pathname === '/api/source') {
          selected = request.postDataJSON().source;
          posts.push(selected);
        }
        if (url.pathname === '/api/projects') scans.push(selected);
      });
    },
  });
  await page.waitForFunction(() => document.querySelector('#projectList')?.textContent.includes('No transcript projects'));
  assert.deepEqual(await page.locator('[data-source-choice]').allTextContents(), ['Codex', 'Claude Code', 'DeepSeek Harness', 'pi', 'OpenCode', 'WorkBuddy / CodeBuddy', 'Qoder', 'Antigravity']);
  await page.locator('[data-source-choice="deepseek-harness"]').click();
  await page.waitForFunction(() => document.querySelector('#projectSourceSwitch')?.dataset.source === 'deepseek-harness' && !document.querySelector('[data-source-choice]')?.disabled);
  assert.deepEqual(posts, ['deepseek-harness']);
  assert.ok(!scans.includes('claude-code'));
  assert.equal(await page.locator('#projectSourceAction').isHidden(), true);
  assert.equal(await page.locator('[data-source-choice="deepseek-harness"]').getAttribute('aria-pressed'), 'true');
});

test('browser onboarding source confirmation cancel preserves project and directory draft', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  const posts = [];
  const { page } = await openSourceSwitchChooser(t, {
    server: { claudeHome: fixture.claudeHome },
    localStorage: { 'sessionAnalyzer.repoRoot.codex': repoRoot },
    beforeGoto: async (p) => p.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/source') posts.push(request.postDataJSON());
    }),
  });
  await page.waitForFunction(() => document.body.dataset.projectMode === 'analyzing');
  await page.locator('#projectSwitchControl').click();
  await waitForProjectRoot(page, repoRoot);
  await page.locator('#projectHomeEditor summary').click();
  const draft = path.join(fixture.claudeHome, 'edited');
  await page.locator('#projectClaudeHomeInput').fill(draft);
  await page.locator('[data-source-choice="deepseek-harness"]').click();
  assert.match(await page.locator('#projectSourceConfirm').textContent(), /close the current project.*also apply the edited source paths/);
  assert.match(await page.locator('#projectSourceAction').textContent(), /DeepSeek Harness/);
  await page.locator('#projectSourceCancel').click();
  assert.deepEqual(posts, []);
  assert.equal(await page.locator('#projectClaudeHomeInput').inputValue(), draft);
  assert.equal(await page.locator('.projectSwitchHint').textContent(), 'Return');
  assert.equal(await page.locator('[data-source-choice="codex"]').getAttribute('aria-pressed'), 'true');
});

test('browser onboarding distinguishes source diagnostics from an empty source and bounds escaped details', async (t) => {
  const fullDiscoveryStarted = deferred();
  const releaseFullDiscovery = deferred();
  t.after(() => releaseFullDiscovery.resolve());
  const diagnostics = {
    totalCount: 23, counts: { DEEPSEEK_ZSTD_UNAVAILABLE: 23 }, truncatedCount: 3,
    samples: Array.from({ length: 20 }, (_, i) => ({ code: 'DEEPSEEK_ZSTD_UNAVAILABLE', path: `/session-${i}/<img src=x>.zstd`, message: 'Node v22.0.0 lacks zstdDecompressSync <script>alert(1)</script>' })),
  };
  const { page } = await openSourceSwitchChooser(t, {
    beforeGoto: async (p) => p.route('**/api/projects*', async (route) => {
      const response = await route.fetch();
      const payload = await response.json();
      if (!new URL(route.request().url()).searchParams.has('summary')) {
        fullDiscoveryStarted.resolve();
        await releaseFullDiscovery.promise;
      }
      await route.fulfill({ json: { ...payload, projects: [], sourceDiagnostics: diagnostics } });
    }),
  });
  await fullDiscoveryStarted.promise;
  // Summary diagnostics render before full discovery finishes. Hold the latter
  // response so this intermediate state is deterministic, not scheduler luck.
  await page.waitForFunction(() => document.querySelector('#sourceDiagnostics')?.hidden === false);
  assert.equal(await page.locator('#projectList').textContent(), '');
  releaseFullDiscovery.resolve();
  await page.waitForFunction(() => (
    document.querySelector('#sourceDiagnostics')?.hidden === false
      && document.querySelector('#projectList')?.textContent.includes('No readable project')
  ));
  assert.match(await page.locator('#projectList').textContent(), /No readable project/);
  assert.doesNotMatch(await page.locator('#projectList').textContent(), /No transcript projects/);
  assert.match(await page.locator('#sourceDiagnostics').textContent(), /22.15.0/);
  assert.equal(await page.locator('#sourceDiagnostics details').getAttribute('open'), null);
  await page.locator('#sourceDiagnostics summary').click();
  assert.equal(await page.locator('#sourceDiagnostics details li code').count(), 20);
  assert.match(await page.locator('#sourceDiagnostics summary').innerText(), /23.*Results may be incomplete/);
  assert.equal(await page.locator('#sourceDiagnostics img, #sourceDiagnostics script').count(), 0);
  assert.match(await page.locator('#sourceDiagnostics').textContent(), /Node v22.0.0/);
  await page.locator('#localeSelect').selectOption('zh-CN', { force: true });
  assert.match(await page.locator('#sourceDiagnostics').textContent(), /来源读取问题/);
});

for (const [source, english, chinese] of [
  ['claude-code',
    [/Claude Code file was excluded.*invalid session ID or conflicting IDs.*verified export.*\(1\)/, /Claude Code files.*different contents.*one verified copy.*\(1\)/],
    [/同一 Claude Code 文件.*无效或互相冲突.*导出文件.*\(1\)/, /多个 Claude Code 文件.*内容不同.*核实过的副本.*\(1\)/]],
  ['deepseek-harness',
    [/DeepSeek Harness directories share a session ID.*one verified directory.*\(2\)/],
    [/多个 DeepSeek Harness 目录.*相同的会话 ID.*核实过的目录.*\(2\)/]],
  ['pi',
    [/pi files share a session ID.*one verified file.*\(2\)/],
    [/多个 pi 文件.*相同的会话 ID.*核实过的文件.*\(2\)/]],
]) {
  test(`browser explains excluded ${source} session IDs in both languages`, async t => {
    const sourceHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'browser-session-ids-'));
    t.after(() => fsp.rm(sourceHome, { recursive: true, force: true }));
    const header = { type: 'session', id: 'duplicate', cwd: repoRoot };
    for (const name of ['first', 'second']) {
      if (source === 'claude-code') {
        await writeJsonl(path.join(sourceHome, 'projects', 'local', name + '.jsonl'),
          [{ type: 'mode', cwd: repoRoot, sessionId: header.id, uuid: name }]);
      } else if (source === 'deepseek-harness') {
        await writeJsonl(path.join(sourceHome, name, 'session.v4.jsonl'),
          [{ ...header, version: 4, createdAt: 1, delegationDepth: 0, isSeeded: false }]);
      } else {
        await writeJsonl(path.join(sourceHome, 'sessions', name + '.jsonl'),
          [{ ...header, version: 3, timestamp: '2026-10-20T12:00:00.000Z' }]);
      }
    }
    if (source === 'claude-code') {
      await writeJsonl(path.join(sourceHome, 'projects', 'local', 'mixed.jsonl'),
        ['one', 'two'].map(sessionId => ({ type: 'mode', cwd: repoRoot, sessionId })));
    }
    const index = await requireSourceAdapter(source).buildIndex({ sourceHome, repoRoot });
    t.after(() => disposeProjectQueryStore(index.projectQueryStore));
    assert.equal(index.sessions.length, 0);
    const { page } = await openApp(t, index, {
      locale: 'en', skipProjectReindex: true, activeSessionState: 'hidden', expectTimeline: false,
    });
    const panel = page.locator('#sourceDiagnostics');
    for (const [locale, patterns] of [['en', english], ['zh-CN', chinese]]) {
      if (locale === 'zh-CN') await page.locator('#localeSelect').selectOption(locale, { force: true });
      await panel.locator('summary').click();
      const counts = panel.locator('ul').first();
      assert.equal(await counts.isVisible(), true);
      const text = await counts.innerText();
      for (const pattern of patterns) assert.match(text, pattern);
      assert.doesNotMatch(text, /could not be read|无法读取/);
      assert.equal(await panel.locator('li code').count(), 2);
    }
  });
}

test('browser onboarding keeps mixed source diagnostics visible beside readable indexed sessions', async (t) => {
  const index = await buildFixtureIndex();
  const { page } = await openApp(t, index, {
    locale: 'en', skipProjectReindex: true,
    beforeGoto: async (p) => p.route('**/api/state*', async (route) => {
      const response = await route.fetch();
      const payload = await response.json();
      await route.fulfill({ json: { ...payload, sourceDiagnostics: { totalCount: 1, counts: { DEEPSEEK_FORMAT_VERSION_UNSUPPORTED: 1 }, samples: [{ code: 'DEEPSEEK_FORMAT_VERSION_UNSUPPORTED', path: '/other/session.jsonl', message: 'Unsupported version 99' }], truncatedCount: 0 } } });
    }),
  });
  assert.equal(await page.locator('#sourceDiagnostics').isVisible(), true);
  assert.match(await page.locator('#sourceDiagnostics').textContent(), /unsupported format/);
  assert.equal(await page.locator('.sessionItem.active').count(), 1);
});

test('browser marks only the affected DeepSeek JSONL history in the list, search results and both reading paths', async t => {
  const f = await deepSeekSqliteFixture(t);
  const header = f.session('native', 1);
  f.insert(1, sqliteUserMessage(0, 'shared phrase in SQLite'));
  await f.legacy({ ...header, id: 'affected' }, 'shared phrase in retained JSONL');
  await f.legacy({ ...header, id: 'independent' }, 'shared phrase in independent JSONL');
  await fsp.writeFile(path.join(f.dir, sha('affected') + '.json.unreadable-2026-12-26T01-00-00-000Z'), 'damaged');
  const index = await requireSourceAdapter('deepseek-harness').buildIndex(f);
  const { page } = await openApp(t, index, {
    locale: 'en', skipProjectReindex: true, beforeGoto: installWave1bM2SourceBundle,
  });
  const affected = page.locator('[data-session-id="deepseek-harness:affected"]');
  const badge = page.getByText('History may be incomplete', { exact: true });
  const notice = page.locator('#sessionHeader [data-incomplete-history]');
  const diagnostics = page.locator('#sourceDiagnostics ul').first();
  assert.match(await diagnostics.textContent(), /Some sessions may be missing messages saved in SQLite/);
  assert.equal(await badge.count(), 1);
  assert.ok(await affected.locator(badge).isVisible());
  await affected.click();
  await notice.waitFor();
  assert.match(await notice.textContent(), /JSONL.*Later messages saved in SQLite may be missing/);
  await page.locator('[data-session-id="deepseek-harness:independent"]').click();
  assert.equal(await notice.count(), 0);

  await switchToProjectScope(page);
  await fillSearch(page, 'shared phrase');
  await waitForProjectCards(page, 3);
  const result = page.locator('[data-project-result-session-id="deepseek-harness:affected"]');
  assert.equal(await badge.count(), 1);
  assert.ok(await result.locator(badge).isVisible());
  await result.click();
  await notice.waitFor();
  assert.match(await notice.textContent(), /JSONL.*Later messages saved in SQLite may be missing/);
  await page.locator('#localeSelect').selectOption('zh-CN', { force: true });
  await affected.getByText('历史可能不完整').waitFor();
  assert.match(await notice.textContent(), /JSONL.*可能缺少.*SQLite.*后续消息/);
  assert.match(await diagnostics.textContent(), /部分会话可能缺少.*SQLite.*消息/);
});

test('browser syncs moved DeepSeek markers on a blocked refresh without replacing the current reading or search', async t => {
  const f = await deepSeekSqliteFixture(t);
  const header = f.session('native', 1);
  f.insert(1, sqliteUserMessage(0, 'shared phrase in SQLite'));
  f.insert(1, sqliteUserMessage(1, 'missing continuation'));
  await f.legacy({ ...header, id: 'legacy' }, 'shared phrase in JSONL');
  await f.legacy({ ...header, id: 'other' }, 'shared phrase in independent JSONL');
  const index = await requireSourceAdapter('deepseek-harness').buildIndex(f);
  const { page, requestedPaths } = await openApp(t, index, {
    locale: 'en', skipProjectReindex: true, beforeGoto: installWave1bM2SourceBundle,
  });
  const moved = id => fsp.writeFile(path.join(f.dir, sha(id) + '.json.unreadable-2026-12-26T01-00-00-000Z'), '{}');
  const refresh = page.locator('#projectRefreshBtn');
  const confirm = page.locator('#confirmSqliteLossBtn');
  const badge = page.getByText('History may be incomplete', { exact: true });
  const legacy = page.locator('[data-session-id="deepseek-harness:legacy"]');
  await legacy.click();
  await page.locator('#timeline').getByText('shared phrase in JSONL').first().waitFor();
  const timelineReads = () => requestedPaths.filter(p => p.endsWith('/timeline')).length;
  const before = timelineReads();
  await moved('legacy');
  f.db.exec('DELETE FROM events WHERE seq=1');
  await refresh.click();
  await confirm.waitFor();
  await legacy.locator(badge).waitFor();
  assert.equal(await badge.count(), 1);
  assert.equal(await legacy.getAttribute('aria-current'), 'true');
  assert.match(await page.locator('#sessionHeader [data-incomplete-history]').textContent(), /JSONL/);
  assert.equal(timelineReads(), before);

  await switchToProjectScope(page);
  await fillSearch(page, 'shared phrase');
  await waitForProjectCards(page, 3);
  assert.equal(await badge.count(), 1);
  await moved('native');
  await refresh.click();
  await page.locator('[data-project-result-session-id="deepseek-harness:native"]').locator(badge).waitFor();
  assert.equal(await badge.count(), 2);
  assert.equal(await page.locator('#searchInput').inputValue(), 'shared phrase');
  assert.ok(await confirm.isEnabled());
});

test('browser points another DeepSeek tab to a local reindex when only the first tab offers confirmation', async t => {
  const f = await deepSeekSqliteFixture(t);
  f.session('shorter', 1, { createdAt: 100 });
  f.insert(1, { ...sqliteUserMessage(0, 'shorter history'), time: 100 });
  f.insert(1, { ...sqliteUserMessage(1, 'removed message'), time: 101 });
  f.session('latest', 2);
  f.insert(2, sqliteUserMessage(0, 'current reading'));
  const index = await requireSourceAdapter('deepseek-harness').buildIndex(f);
  const { page, baseUrl } = await openApp(t, index, {
    locale: 'en', skipProjectReindex: true, beforeGoto: installWave1bM2SourceBundle, serverOptions: { sessionPrewarm: false },
  });
  const other = await page.context().newPage();
  await installWave1bM2SourceBundle(other);
  await other.goto(baseUrl);
  await other.locator('#timeline').getByText('current reading').first().waitFor();
  f.db.exec('DELETE FROM events WHERE seq=1');
  await page.locator('#projectRefreshBtn').click();
  await page.locator('#confirmSqliteLossBtn').waitFor();
  await other.locator('[data-session-id="deepseek-harness:shorter"]').click();
  const stale = other.locator('#sessionHeader [data-source-stale]');
  assert.match(await stale.textContent(), /Reindex the current project/);
  assert.equal(await other.locator('#confirmSqliteLossBtn').count(), 0);
  await other.locator('#projectRefreshBtn').click();
  await other.locator('#confirmSqliteLossBtn').waitFor();
  await stale.filter({ hasText: 'Reindex anyway' }).waitFor();
});

test('browser warns only on retained DeepSeek JSONL after an unsupported SQLite upgrade until a successful refresh', async t => {
  const f = await deepSeekSqliteFixture(t);
  const header = f.session('native', 1);
  f.insert(1, sqliteUserMessage(0, 'database message'));
  await f.legacy({ ...header, id: 'legacy' }, 'legacy message');
  const index = await requireSourceAdapter('deepseek-harness').buildIndex(f);
  const { page } = await openApp(t, index, {
    locale: 'zh-CN', skipProjectReindex: true, beforeGoto: installWave1bM2SourceBundle,
  });
  const legacy = page.locator('[data-session-id="deepseek-harness:legacy"]');
  const badge = page.getByText('历史可能不完整', { exact: true });
  const notice = page.locator('#sessionHeader [data-incomplete-history]');
  const refresh = page.locator('#projectRefreshBtn');
  const failure = page.locator('#projectRefreshStatus.error');
  await legacy.click();
  await page.locator('#timeline').getByText('legacy message').first().waitFor();
  assert.equal(await badge.count(), 0);
  assert.equal(await notice.count(), 0);

  f.db.exec('PRAGMA user_version=4');
  await refresh.click();
  await failure.waitFor();
  assert.match(await failure.textContent(), /暂不支持此 SQLite 数据库版本.*可能不是最新/);
  assert.match(await failure.textContent(), /1 个会话.*源文件不会改变/);
  assert.ok(await failure.getByRole('button', { name: '仍然重新索引' }).isVisible());
  assert.equal(await badge.count(), 1);
  assert.ok(await legacy.locator(badge).isVisible());
  assert.ok(await notice.isVisible());
  await page.reload();
  await legacy.locator(badge).waitFor();
  assert.equal(await badge.count(), 1);
  await legacy.click();
  await notice.waitFor();
  assert.match(await failure.textContent(), /暂不支持此 SQLite 数据库版本/);

  f.db.exec('PRAGMA user_version=3');
  await refresh.click();
  await page.locator('#projectRefreshStatus.success').waitFor();
  assert.equal(await page.locator('#confirmSqliteLossBtn').count(), 0);
  assert.equal(await badge.count(), 0);
  assert.equal(await notice.count(), 0);
});

for (const locale of ['en', 'zh-CN']) {
  test(`browser updates retained DeepSeek Session, Detail and Raw guidance after each blocked reindex (${locale})`, async t => {
    const f = await deepSeekSqliteFixture(t);
    const header = f.session('missing', 1, { createdAt: 100 });
    f.insert(1, { ...sqliteUserMessage(0, 'removed session'), time: 100 });
    f.session('shorter', 2, { createdAt: 200 });
    f.insert(2, { ...sqliteUserMessage(0, 'shorter history'), time: 200 });
    f.insert(2, { ...sqliteUserMessage(1, 'removed message'), time: 201 });
    f.session('other', 4, { createdAt: 300 });
    f.insert(4, { ...sqliteUserMessage(0, 'unaffected session'), time: 300 });
    await f.legacy({ ...header, id: 'target', createdAt: 1234 }, 'original session');
    const index = await requireSourceAdapter('deepseek-harness').buildIndex(f);
    const collapsed = { id: 'custom:collapsed', name: 'Collapsed', rules: { fallback: 'collapsed', kindStates: {}, conditions: [] } };
    const { page, requestedPaths } = await openApp(t, index, {
      locale, skipProjectReindex: true, beforeGoto: installWave1bM2SourceBundle,
      localStorage: { 'sessionAnalyzer.customProfiles': JSON.stringify([collapsed]), 'sessionAnalyzer.profile': collapsed.id },
    });
    const zh = locale === 'zh-CN';
    const action = zh ? '仍然重新索引' : 'Reindex anyway';
    const readError = zh ? /上次重新索引.*无法.*读取/ : /last reindex could not read/;
    const disabled = zh ? /旧 JSONL 副本已停用/ : /old JSONL copy is disabled/;
    const session = id => page.locator(`[data-session-id="deepseek-harness:${id}"]`);
    const notice = page.locator('#sessionHeader [data-source-stale]');
    const raw = page.locator('#detail .rawRefsView [data-source-stale]');
    const inline = page.locator('#timeline .eventBody [data-source-stale]');
    const inspector = page.locator('#detail .inspectorDetailBody [data-source-stale]');
    const refresh = page.locator('#projectRefreshBtn');
    const confirm = page.getByRole('button', { name: action });
    const failedRead = async (id, pattern) => {
      await session(id).click();
      await notice.filter({ hasText: pattern }).waitFor();
      assert.equal(await notice.textContent(), await page.locator('#stateLine').textContent());
      assert.equal(await page.locator('#loadMoreBtn').isVisible(), false);
      assert.ok(await confirm.isVisible());
      return notice.textContent();
    };

    // Claim the JSONL after we loaded the timeline. The first read only knows that the index is stale.
    await page.locator('#timeline').getByText('original session').first().waitFor();
    await fsp.writeFile(path.join(f.dir, sha('target') + '.json'), '{}');
    f.db.exec("DELETE FROM sessions WHERE session_id='missing'; DELETE FROM events WHERE seq=1");
    await page.locator('#timeline .eventKind').first().click();
    await page.locator('#detail [data-detail-action="reindex-project"]').waitFor();
    await page.locator('#detail [data-detail-action="raw"]').click();
    await page.locator('#detail .rawRefsView [data-detail-action="reindex-project"]').click();
    await confirm.waitFor();
    await raw.filter({ hasText: disabled }).waitFor();
    const missingImport = await raw.textContent();
    assert.match(missingImport, readError);
    assert.ok(!missingImport.includes(action));
    await inline.filter({ hasText: missingImport }).waitFor();
    assert.doesNotMatch(await page.locator('#stateLine').textContent(), /来源转录已发生变化|source transcript changed/);
    await page.locator('#detail [data-detail-action="inspect"]').click();
    assert.equal(await inspector.textContent(), missingImport);
    assert.equal(await page.locator('[data-action="reindex-project"], [data-detail-action="reindex-project"], [data-action="retry-detail"], [data-detail-action^="retry-"]').count(), 0);
    assert.equal(await failedRead('target', disabled), missingImport);
    assert.equal(await failedRead('target', disabled), missingImport);
    await session('other').click();
    await page.locator('#timeline').getByText('unaffected session').waitFor();
    assert.equal(await notice.count(), 0);
    assert.equal(await page.locator('#stateLine').getAttribute('data-state'), 'ready');
    assert.ok(await confirm.isVisible());
    assert.doesNotMatch(await failedRead('missing', readError), /JSONL/);
    assert.ok((await failedRead('shorter', zh ? /可能不完整/ : /may be incomplete/)).includes(action));

    // The import is now readable in the candidate, but another loss still blocks the commit.
    await failedRead('target', disabled);
    f.session('target', 3);
    f.insert(3, sqliteUserMessage(0, 'imported session'));
    await refresh.click();
    await notice.filter({ hasText: action }).waitFor();
    assert.match(await notice.textContent(), zh ? /其他会话/ : /another session/);
    assert.equal(requestedPaths.filter(p => p === '/api/project').length, 2);
    await confirm.click();
    await page.locator('#projectRefreshStatus.success').waitFor();
    await page.locator('#timeline').getByText('imported session').first().waitFor();
    assert.equal(await notice.count(), 0);
    assert.equal(await page.locator('#stateLine').getAttribute('data-state'), 'ready');
  });
}

test('browser allows an explicit one-time DeepSeek reindex after a shortened SQLite history', async t => {
  const f = await deepSeekSqliteFixture(t);
  const header = f.session('reimported', 1);
  f.insert(1, sqliteUserMessage(0, 'initial message'));
  f.insert(1, sqliteUserMessage(1, 'missing continuation'));
  const marker = path.join(f.dir, sha(header.id) + '.json');
  await fsp.writeFile(marker, '{}');
  const index = await requireSourceAdapter('deepseek-harness').buildIndex(f);
  const { page } = await openApp(t, index, {
    locale: 'en', skipProjectReindex: true, beforeGoto: installWave1bM2SourceBundle,
  });
  const posts = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/project') posts.push(request.postDataJSON());
  });
  const ordinary = page.locator('#projectRefreshBtn');
  const confirmation = page.getByRole('button', { name: 'Reindex anyway' });
  const failure = page.locator('#projectRefreshStatus.error');
  const notice = page.locator('#sessionHeader [data-incomplete-history]');
  // Model the result of DSH moving a damaged DB aside and reimporting its older JSONL.
  await fsp.copyFile(marker, marker + '.unreadable-2026-12-26T01-00-00-000Z');
  f.db.exec('DELETE FROM events WHERE seq=1');
  await ordinary.click();
  await confirmation.waitFor();
  await notice.waitFor();
  assert.match(await notice.textContent(), /SQLite session may be missing messages/);
  assert.equal(await page.getByText('History may be incomplete', { exact: true }).count(), 1);
  assert.match(await failure.textContent(), /1 session may disappear or show fewer messages/);
  assert.equal(posts[0].confirmSqliteLossJobId, undefined);
  const { refreshFailure } = await page.evaluate(() => fetch('/api/state').then(response => response.json()));
  await page.reload();
  await confirmation.click();
  await page.locator('#projectRefreshStatus.success').waitFor();
  assert.equal(posts[1].confirmSqliteLossJobId, refreshFailure.jobId);
  assert.equal(await confirmation.count(), 0);
  await notice.waitFor();
  assert.match(await notice.textContent(), /SQLite session may be missing messages/);
  assert.doesNotMatch(await notice.textContent(), /JSONL/);
  assert.equal(await page.getByText('History may be incomplete', { exact: true }).count(), 1);
  assert.equal(await page.locator('#timeline .event[data-event-id]').count(), 1);
  await ordinary.click();
  await page.locator('#projectRefreshStatus.success').waitFor();
  assert.equal(posts.length, 3);
  assert.equal(posts[2].confirmSqliteLossJobId, undefined);
});

test('browser shows DeepSeek JSONL uncertainty on warm and cold reads before any refresh', async t => {
  const f = await deepSeekSqliteFixture(t);
  const header = f.session('native', 1);
  f.insert(1, sqliteUserMessage(0, 'native history'));
  await f.legacy({ ...header, id: 'warm' }, 'warm history');
  await f.legacy({ ...header, id: 'cold' }, 'cold history');
  const index = await requireSourceAdapter('deepseek-harness').buildIndex(f);
  const { page, requestedPaths } = await openApp(t, index, {
    locale: 'en', skipProjectReindex: true, beforeGoto: installWave1bM2SourceBundle,
  });
  const notice = page.locator('#sessionHeader [data-incomplete-history]');
  const badge = page.getByText('History may be incomplete', { exact: true });
  const warm = page.locator('[data-session-id="deepseek-harness:warm"]');
  const cold = page.locator('[data-session-id="deepseek-harness:cold"]');
  await warm.click();
  await page.locator('#timeline').getByText('warm history').first().waitFor();
  assert.equal(await badge.count(), 0);
  f.db.exec('PRAGMA user_version=4');
  await page.locator('#timeline .event .eventKind').first().click();
  await page.locator('#detail [data-detail-action="raw"]').click();
  await page.waitForFunction(() => document.querySelector('#detail .rawRefsView')?.textContent.includes('warm history'));
  await notice.waitFor();
  assert.ok(await warm.locator(badge).isVisible());
  await cold.click();
  await page.locator('#timeline').getByText('cold history').first().waitFor();
  assert.ok(await cold.locator(badge).isVisible());
  assert.match(await notice.textContent(), /JSONL/);
  assert.equal(await badge.count(), 2);
  assert.ok(!requestedPaths.includes('/api/project'));
  f.db.exec('PRAGMA user_version=3');
  await page.locator('#projectRefreshBtn').click();
  await page.locator('#projectRefreshStatus.success').waitFor();
  assert.equal(await notice.count(), 0);
  assert.equal(await badge.count(), 0);
});

test('browser localizes SQLite Raw retry and warns about a retained index after refresh and reload', async t => {
  const f = await deepSeekSqliteFixture(t);
  f.session('reader', 1);
  f.insert(1, sqliteUserMessage(0, 'synthetic Raw payload'));
  const index = await requireSourceAdapter('deepseek-harness').buildIndex(f);
  const { page } = await openApp(t, index, {
    locale: 'zh-CN', skipProjectReindex: true,
    serverOptions: { buildIndex: async () => { throw deepSeekSqliteError({ code: 'ENOSPC' }); } },
    beforeGoto: installWave1bM2SourceBundle,
  });
  await page.route('**/api/sessions/*/raw/**', route => route.fulfill({
    status: 403, json: { code: 'DEEPSEEK_PERMISSION_DENIED', error: 'Access denied' },
  }), { times: 1 });
  await page.locator('#timeline .event .eventKind').first().click();
  await page.locator('#detail [data-detail-action="raw"]').click();
  const retry = page.locator('#detail [data-detail-action="retry-raw"]');
  await retry.waitFor();
  assert.match(await page.locator('#detail .rawRefsView').textContent(), /访问被拒绝.*临时目录/);
  await retry.click();
  await page.waitForFunction(() => document.querySelector('#detail .rawRefsView')?.textContent.includes('synthetic Raw payload'));

  const warning = page.locator('#projectRefreshStatus.error');
  await page.locator('#projectRefreshBtn').click();
  await warning.waitFor();
  assert.match(await warning.textContent(), /磁盘空间不足.*可能不是最新/);
  assert.equal(await page.locator('#confirmSqliteLossBtn').count(), 0);
  await page.reload();
  await warning.waitFor();
  assert.match(await warning.textContent(), /磁盘空间不足.*可能不是最新/);
});

test('browser onboarding preserves failed startup across reload and retries the specified project', async (t) => {
  let postCount = 0;
  let statusCount = 0;
  const { page } = await openSourceSwitchChooser(t, {
    server: { repo: repoRoot, buildIndex: async () => { throw new Error('Source snapshot is busy; retry shortly'); } },
    beforeGoto: async (p) => {
      await installWave1bM2SourceBundle(p);
      await p.route('**/api/project', async (route) => {
        assert.equal(route.request().postDataJSON().repoRoot, repoRoot);
        postCount += 1;
        await route.continue();
      });
      await p.route('**/api/project/status*', async (route) => {
        statusCount += 1;
        await route.continue();
      });
    },
  });
  await page.waitForFunction(() => !document.querySelector('#projectFailure')?.hidden);
  assert.match(await page.locator('#projectFailure').textContent(), /Source snapshot is busy/);
  assert.equal(statusCount, 0);
  assert.equal(await page.locator('body').getAttribute('data-project-mode'), 'selecting');
  await page.reload();
  await page.waitForFunction(() => !document.querySelector('#projectFailure')?.hidden);
  assert.equal(statusCount, 0);
  await page.locator('[data-project-config]').click();
  assert.equal(await page.locator('#projectHomeEditor').getAttribute('open'), '');
  await page.locator('[data-project-retry]').click();
  await page.waitForFunction(() => document.querySelector('[data-project-retry]')?.disabled === false);
  assert.equal(postCount, 1);
  assert.equal(statusCount, 1);
  assert.match(await page.locator('#projectFailure').textContent(), /Source snapshot is busy/);
});

test('browser onboarding zero-session indexes distinguish unreadable files from repository mismatch', async (t) => {
  const index = await buildIndex({ repoRoot: path.join(os.tmpdir(), 'analyzer-no-matching-repo'), codexHome: fixtureCodexHome });
  let withDiagnostics = true;
  const { page } = await openApp(t, index, {
    locale: 'en', skipProjectReindex: true, activeSessionState: 'hidden', expectTimeline: false,
    beforeGoto: async (p) => p.route('**/api/state*', async (route) => {
      const response = await route.fetch();
      const payload = await response.json();
      await route.fulfill({ json: { ...payload, sourceDiagnostics: withDiagnostics ? { totalCount: 1, counts: { SOURCE_ARTIFACT_UNREADABLE: 1 }, samples: [{ code: 'SOURCE_ARTIFACT_UNREADABLE', path: '/session.jsonl', message: 'Cannot read session' }], truncatedCount: 0 } : { totalCount: 0, counts: {}, samples: [], truncatedCount: 0 } } });
    }),
  });
  await page.waitForSelector('[data-session-empty]');
  assert.match(await page.locator('[data-session-empty]').textContent(), /No readable sessions/);
  withDiagnostics = false;
  await page.reload();
  await page.waitForSelector('[data-session-empty]');
  assert.match(await page.locator('[data-session-empty]').textContent(), /No sessions match this repository/);
  assert.equal(await page.locator('#sourceDiagnostics').isHidden(), true);
});

test('browser onboarding retains startup failure through discovery errors and inactive config then successfully retries', async (t) => {
  const fixture = await makeClaudeSwitchFixture(t);
  let startup = true;
  const { page } = await openSourceSwitchChooser(t, {
    server: { claudeHome: fixture.claudeHome, repo: repoRoot, buildIndex: async (options) => {
      if (startup) {
        startup = false;
        throw new Error('Original startup failure');
      }
      return buildIndex({ ...options, codexHome: options.sourceHome });
    } },
    beforeGoto: async (p) => {
      await installWave1bM2SourceBundle(p);
      await p.route('**/api/projects*', (route) => route.fulfill({ status: 500, json: { error: 'Discovery temporarily failed' } }));
    },
  });
  await page.waitForFunction(() => document.querySelector('#projectStatus')?.textContent.includes('Discovery temporarily failed'));
  assert.match(await page.locator('#projectFailure').textContent(), /Original startup failure/);
  await page.unroute('**/api/projects*');
  await page.locator('[data-project-config]').click();
  await page.locator('#projectClaudeHomeInput').fill(path.join(fixture.claudeHome, 'inactive-draft'));
  await page.locator('#projectHomeApplyBtn').click();
  await waitForProjectRoot(page, repoRoot);
  assert.match(await page.locator('#projectFailure').textContent(), /Original startup failure/);
  await page.locator('#projectHomeApplyBtn').click();
  await page.waitForFunction(() => !document.querySelector('#projectHomeApplyBtn')?.disabled);
  assert.match(await page.locator('#projectFailure').textContent(), /Original startup failure/);
  await page.locator('[data-project-retry]').click();
  await page.waitForFunction(() => document.body.dataset.projectMode === 'analyzing' && Boolean(document.querySelector('.sessionItem.active')));
  assert.equal(await page.locator('#projectFailure').isHidden(), true);
  assert.equal(await page.locator('.sessionItem.active').count(), 1);
});

for (const firstFailure of [false, true]) {
  test(`browser polling recovery resumes original job after ${firstFailure ? 'initial' : 'scheduled'} transport failure`, async (t) => {
    const { page, counts } = await openPollingRecoveryChooser(t, async (route, counts, jobId) => {
      if (!firstFailure && counts.gets === 1) {
        await route.fulfill({ json: { job: { id: jobId, status: 'running', repoRoot, projectPathPolicyId: counts.projectPathPolicyId } } });
      } else if (counts.gets === (firstFailure ? 1 : 2)) await route.abort('failed');
      else await route.continue();
    });
    await page.waitForSelector('.sessionItem.active');
    assert.equal(counts.posts, 1);
    assert.equal(new Set(counts.jobIds).size, 1);
    assert.ok(counts.gets >= (firstFailure ? 2 : 3));
    assert.equal(await page.locator('#projectPollRecovery').isHidden(), true);
  });
}

test('browser polling recovery exhausts budget and manually continues original job', async (t) => {
  let recover = false;
  const { page, counts } = await openPollingRecoveryChooser(t, async (route) => {
    if (recover) await route.continue();
    else await route.fulfill({ status: 503, json: { error: '<b>temporary status failure</b>' } });
  });
  await page.waitForSelector('[data-project-continue]');
  assert.equal(counts.gets, 4);
  assert.equal(await page.locator('#projectPollRecovery b').count(), 0);
  assert.match(await page.locator('#projectPollRecovery').textContent(), /task may still be running/);
  await page.waitForTimeout(600);
  assert.equal(counts.gets, 4);
  recover = true;
  await page.locator('[data-project-continue]').click();
  await page.waitForSelector('.sessionItem.active');
  assert.equal(counts.posts, 1);
  assert.equal(new Set(counts.jobIds).size, 1);
});

for (const invalid of ['404', '404-null', 'malformed', 'unknown', 'wrong-job']) {
  test(`browser polling recovery pauses ${invalid} status and permits cancellation`, async (t) => {
    const { page, counts } = await openPollingRecoveryChooser(t, async (route, counts, jobId) => {
      if (invalid === '404-null') {
        await route.fulfill({ status: 404, body: 'null', contentType: 'application/json' });
      } else if (route.request().method() === 'DELETE' || invalid === '404') {
        await route.fulfill({ status: 404, json: { error: 'Job unavailable' } });
      } else if (invalid === 'malformed') await route.fulfill({ body: 'not json', contentType: 'application/json' });
      else await route.fulfill({ json: { job: { id: invalid === 'wrong-job' ? 'other' : jobId, status: invalid === 'unknown' ? 'surprise' : 'running' } } });
    });
    await page.waitForSelector('[data-project-continue]');
    await page.waitForTimeout(600);
    assert.equal(counts.gets, 1);
    await page.locator('#projectCancelBtn').click();
    await page.waitForFunction(() => document.querySelector('#projectCancelBtn').hidden);
    assert.equal(await page.locator('#projectPollRecovery').isHidden(), true);
    assert.equal(counts.deletes, 1);
  });
}

test('browser polling recovery observes original job after cancellation transport failure', async (t) => {
  const { page, counts } = await openPollingRecoveryChooser(t, async (route, counts, jobId) => {
    if (route.request().method() === 'DELETE') await route.abort('failed');
    else if (!counts.deletes) await route.fulfill({ json: { job: { id: jobId, status: 'running', repoRoot, projectPathPolicyId: counts.projectPathPolicyId } } });
    else await route.continue();
  });
  await page.locator('#projectCancelBtn').click();
  await page.waitForSelector('.sessionItem.active');
  assert.equal(counts.posts, 1);
  assert.equal(counts.deletes, 1);
  assert.equal(new Set(counts.jobIds).size, 1);
});

test('browser polling recovery ignores a delayed success after cancellation', async (t) => {
  let release;
  let pending;
  const delayed = new Promise((resolve) => { release = resolve; });
  const observed = new Promise((resolve) => { pending = resolve; });
  const { page, counts } = await openPollingRecoveryChooser(t, async (route, counts, jobId) => {
    if (route.request().method() === 'DELETE') {
      await route.fulfill({ json: { job: { id: jobId, status: 'cancelled', repoRoot, projectPathPolicyId: counts.projectPathPolicyId } } });
    } else {
      const response = await route.fetch();
      pending();
      await delayed;
      await route.fulfill({ response });
    }
  });
  await observed;
  await page.locator('#projectCancelBtn').click();
  await page.waitForFunction(() => document.querySelector('#projectCancelBtn').hidden);
  release();
  await page.waitForTimeout(650);
  assert.equal(await page.locator('body').getAttribute('data-project-mode'), 'selecting');
  assert.equal(await page.locator('.sessionItem.active').count(), 0);
  assert.equal(counts.posts, 1);
});

test('browser polling recovery resumes startup job after initial query failure without POST', async (t) => {
  const index = await buildFixtureIndex();
  let appState;
  let gets = 0;
  let posts = 0;
  const { page } = await openApp(t, index, {
    locale: 'en', skipProjectReindex: true,
    beforeGoto: async (page) => {
      await page.route('**/api/state*', async (route) => {
        const response = await route.fetch();
        appState = await response.json();
        await route.fulfill({ json: { ...appState, projectSelected: false, job: { id: 'startup-job', status: 'running', repoRoot, projectPathPolicyId: appState.projectPathPolicyId } } });
      });
      await page.route('**/api/project', async (route) => { posts += 1; await route.continue(); });
      await page.route('**/api/project/status*', async (route) => {
        gets += 1;
        assert.equal(new URL(route.request().url()).searchParams.get('jobId'), 'startup-job');
        if (gets === 1) await route.abort('failed');
        else await route.fulfill({ json: { job: { id: 'startup-job', status: 'succeeded', repoRoot, projectPathPolicyId: appState.projectPathPolicyId }, state: appState } });
      });
    },
  });
  assert.equal(gets, 2);
  assert.equal(posts, 0);
  assert.equal(await page.locator('#projectPollRecovery').isHidden(), true);
});

test('browser polling recovery ignores delayed fallback state after cancellation', async (t) => {
  let release;
  let pending;
  const delayed = new Promise((resolve) => { release = resolve; });
  const observed = new Promise((resolve) => { pending = resolve; });
  const { page, counts } = await openPollingRecoveryChooser(t, async (route, counts, jobId) => {
    if (route.request().method() === 'DELETE') {
      await route.fulfill({ json: { job: { id: jobId, status: 'cancelled', repoRoot, projectPathPolicyId: counts.projectPathPolicyId } } });
    } else {
      const response = await route.fetch();
      const data = await response.json();
      delete data.state;
      await route.fulfill({ json: data });
    }
  });
  // The initial poll may already have fetched state; re-enter with interception installed.
  await page.waitForSelector('.sessionItem.active');
  await page.locator('#projectSwitchControl').click();
  await waitForProjectRoot(page, repoRoot);
  await page.route('**/api/state*', async (route) => {
    const response = await route.fetch();
    pending();
    await delayed;
    await route.fulfill({ response });
  });
  await page.locator('.projectItem[data-project-root]').first().click();
  await observed;
  await page.locator('#projectCancelBtn').click();
  await page.waitForFunction(() => document.querySelector('#projectCancelBtn').hidden);
  release();
  await page.waitForTimeout(650);
  assert.equal(await page.locator('body').getAttribute('data-project-mode'), 'selecting');
  assert.equal(counts.posts, 2);
});

test('browser polling recovery retries non-JSON temporary HTTP response', async (t) => {
  const { page, counts } = await openPollingRecoveryChooser(t, async (route, counts) => {
    if (counts.gets === 1) await route.fulfill({ status: 503, body: '<html>Temporarily unavailable</html>', contentType: 'text/html' });
    else await route.continue();
  });
  await page.waitForSelector('.sessionItem.active');
  assert.equal(counts.posts, 1);
  assert.ok(counts.gets >= 2);
  assert.equal(await page.locator('#projectPollRecovery').isHidden(), true);
});

test('browser polling recovery resets consecutive error budget after valid running status', async (t) => {
  const { page, counts } = await openPollingRecoveryChooser(t, async (route, counts, jobId) => {
    if (counts.gets === 4) {
      await route.fulfill({ json: { job: { id: jobId, status: 'running', repoRoot, projectPathPolicyId: counts.projectPathPolicyId } } });
    } else if (counts.gets < 8) await route.abort('failed');
    else await route.continue();
  });
  await page.waitForSelector('.sessionItem.active');
  assert.equal(counts.posts, 1);
  assert.equal(counts.gets, 8);
  assert.equal(new Set(counts.jobIds).size, 1);
  assert.equal(await page.locator('#projectPollRecovery').isHidden(), true);
});
