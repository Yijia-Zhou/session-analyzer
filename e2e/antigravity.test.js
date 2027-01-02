'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { chromium } = require('playwright');
const { createServer } = require('../server');

async function nativeFixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'antigravity-browser-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const repo = path.join(home, 'project');
  await fs.mkdir(repo, { recursive: true });
  const parentId = 'antigravity-parent';
  const childId = 'antigravity-child';
  const ts = (i) => new Date(Date.UTC(2026, 11, 27, 1, 0, i)).toISOString();

  // Parent uses compact transcript.jsonl to exercise the compact notice and fallback.
  const parentRows = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: ts(0),
      content: 'Inspect the synthetic native Antigravity history.',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts(1),
      thinking: 'ANTIGRAVITY_REASONING_MARKER',
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts(2),
      tool_calls: [{
        name: 'run_command',
        args: { CommandLine: 'printf ANTIGRAVITY_COMMAND_REQUEST', WaitMsBeforeAsync: 5000, toolSummary: 'Synthetic command' },
      }],
    },
    {
      step_index: 3,
      source: 'SYSTEM',
      type: 'GENERIC',
      status: 'DONE',
      created_at: ts(3),
      exit_code: 0,
      content: 'ANTIGRAVITY_COMMAND_OUTPUT',
    },
    {
      step_index: 4,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts(4),
      tool_calls: [{
        name: 'update_steps',
        args: { steps: JSON.stringify([{ title: 'Check logs', status: 'completed' }, { title: 'Write summary', status: 'pending' }]) },
      }],
      truncated_fields: ['content'],
    },
    {
      step_index: 5,
      source: 'SYSTEM',
      type: 'GENERIC',
      status: 'DONE',
      created_at: ts(5),
      exit_code: 0,
      content: 'steps updated',
    },
    {
      step_index: 6,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts(6),
      tool_calls: [{
        name: 'invoke_subagent',
        args: { Name: 'Child Worker', Prompt: 'ANTIGRAVITY_SUBAGENT_PROMPT' },
      }],
    },
    {
      step_index: 7,
      source: 'SYSTEM',
      type: 'GENERIC',
      status: 'DONE',
      created_at: ts(7),
      exit_code: 0,
      content: JSON.stringify({ conversationId: childId }),
    },
  ];

  // Child uses transcript_full.jsonl and inherits workspace_uris from parent.
  const childRows = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: ts(8),
      content: 'ANTIGRAVITY_CHILD_INPUT',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: ts(9),
      content: 'ANTIGRAVITY_CHILD_RESPONSE',
    },
  ];

  const parentFile = path.join(home, 'brain', parentId, '.system_generated', 'logs', 'transcript.jsonl');
  const childFile = path.join(home, 'brain', childId, '.system_generated', 'logs', 'transcript_full.jsonl');
  await fs.mkdir(path.dirname(parentFile), { recursive: true });
  await fs.mkdir(path.dirname(childFile), { recursive: true });
  const originals = new Map([
    [parentFile, parentRows.map((row) => JSON.stringify(row)).join('\n') + '\n'],
    [childFile, childRows.map((row) => JSON.stringify(row)).join('\n') + '\n'],
  ]);
  for (const [file, contents] of originals) await fs.writeFile(file, contents, 'utf8');

  const db = new DatabaseSync(path.join(home, 'conversation_summaries.db'));
  db.exec(`CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT,
    status TEXT, source TEXT, project_id TEXT, group_id TEXT, agent_name TEXT, parent_conversation_id TEXT,
    nesting_depth INTEGER, last_modified_time TEXT);
    CREATE TABLE conversation_parents(conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL) WITHOUT ROWID;`);
  const insertSummary = db.prepare(`INSERT INTO conversation_summaries(conversation_id,title,workspace_uris,status,source,project_id,group_id,agent_name,parent_conversation_id,nesting_depth,last_modified_time)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
  insertSummary.run(parentId, 'Parent Antigravity Session', JSON.stringify([pathToFileURL(repo).href]), 'DONE', 'cli', '', '', '', '', 0, ts(7));
  insertSummary.run(childId, 'Child Antigravity Session', '', 'DONE', 'cli', '', '', 'worker', parentId, 1, ts(9));
  db.prepare('INSERT INTO conversation_parents(conversation_id,parent_id) VALUES(?,?)').run(childId, parentId);
  db.close();

  return { home, repo, parentId, childId, originals };
}

for (const width of [1440, 390]) {
  test(`Antigravity source switch, EN/ZH labels, command, plan update, compact notice, nesting and child navigation (${width})`, { timeout: 45000 }, async (t) => {
    const fixture = await nativeFixture(t);
    const server = createServer(null, 0, {
      source: 'codex',
      codexHome: path.join(fixture.home, 'unused-codex'),
      antigravityHome: fixture.home,
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const base = `http://127.0.0.1:${server.address().port}`;
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    await context.addInitScript(() => localStorage.setItem('sessionAnalyzer.locale', 'en'));
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await page.goto(base);
    await page.locator('[data-source-choice="antigravity"]').click();
    await page.waitForFunction(() => (
      document.querySelector('#projectSourceSwitch')?.dataset.source === 'antigravity'
      && [...document.querySelectorAll('.projectItem[data-project-root]')].length === 1
    ));
    await page.locator(`.projectItem[data-project-root="${fixture.repo.replace(/\\/g, '\\\\')}"]`).click();
    await page.waitForFunction(() => (
      document.body.dataset.projectMode === 'analyzing'
      && document.querySelectorAll('#timeline .event[data-event-id]').length > 0
    ));

    // Verify parent/child nesting in sidebar (child lives under parent's .sessionChildren toggle).
    if (width < 760) await page.locator('button[data-mobile-view="sessions"]').click();
    const parentSessionId = `antigravity:${fixture.parentId}`;
    const childSessionId = `antigravity:${fixture.childId}`;
    const parentItem = page.locator(`#sessionList .sessionItem[data-session-id="${parentSessionId}"]`);
    const childToggle = page.locator(`#sessionList [data-session-children-toggle="${parentSessionId}"]`);
    const nestedChild = page.locator(`#sessionList .sessionBranch[data-session-branch-id="${parentSessionId}"] .sessionChildren .sessionItem[data-session-id="${childSessionId}"]`);
    await parentItem.waitFor();
    await childToggle.waitFor();
    assert.equal(await nestedChild.count(), 1);
    const initiallyExpanded = await childToggle.getAttribute('aria-expanded');
    await childToggle.click();
    await page.waitForFunction(({ id, expected }) => (
      document.querySelector(`#sessionList [data-session-children-toggle="${id}"]`)?.getAttribute('aria-expanded') === expected
    ), { id: parentSessionId, expected: initiallyExpanded === 'true' ? 'false' : 'true' });
    if (initiallyExpanded === 'true') {
      await childToggle.click();
      await page.waitForFunction((id) => (
        document.querySelector(`#sessionList [data-session-children-toggle="${id}"]`)?.getAttribute('aria-expanded') === 'true'
      ), parentSessionId);
    }
    await nestedChild.waitFor({ state: 'visible' });
    await parentItem.click();
    await page.waitForFunction((id) => document.querySelector('#sessionList .sessionItem.active')?.dataset.sessionId === id, parentSessionId);
    if (width < 760) await page.locator('button[data-mobile-view="events"]').click();

    // Verify EN/ZH labels on Reasoning event.
    const reasoningCard = page.locator('#timeline .event.kind-reasoning').filter({ hasText: 'ANTIGRAVITY_REASONING_MARKER' });
    await reasoningCard.waitFor();
    await reasoningCard.locator('> .eventHeader > .eventKind').click();
    await page.locator('#timeline article.selected.kind-reasoning').waitFor({ state: 'attached' });
    if (width < 760) await page.locator('button[data-mobile-view="events"]').click();
    assert.equal(await reasoningCard.locator('> .eventHeader > .eventKind').innerText(), 'Reasoning');
    await page.locator('#localeSelect').selectOption('zh-CN', { force: true });
    await page.waitForFunction(() => (
      document.querySelector('#timeline .event.kind-reasoning > .eventHeader > .eventKind')?.textContent === '推理'
    ));
    await page.locator('#localeSelect').selectOption('en', { force: true });
    await page.waitForFunction(() => (
      document.querySelector('#timeline .event.kind-reasoning > .eventHeader > .eventKind')?.textContent === 'Reasoning'
    ));

    // Verify compact transcript notice appears in Protocol layer.
    await page.locator('#layerSelect').selectOption('protocol');
    const compactCard = page.locator('#timeline .event').filter({ has: page.locator('.eventKind', { hasText: 'Compact transcript' }) });
    await compactCard.waitFor();
    await page.locator('#layerSelect').selectOption('main');
    await reasoningCard.waitFor();

    // Verify run_command rendering and Detail -> Raw exact line.
    const commandCard = page.locator('#timeline .event.kind-command').filter({ hasText: 'ANTIGRAVITY_COMMAND_REQUEST' });
    await commandCard.waitFor();
    await commandCard.locator('> .eventHeader > .eventKind').click();
    await page.locator('#timeline article.selected.kind-command').waitFor({ state: 'attached' });
    if (width < 760) await page.locator('button[data-mobile-view="events"]').click();
    await commandCard.locator('.eventBody').getByText('ANTIGRAVITY_COMMAND_OUTPUT', { exact: false }).waitFor();
    await commandCard.getByText('Recorded tool result', { exact: true }).waitFor();
    await page.locator('#localeSelect').selectOption('zh-CN', { force: true });
    await commandCard.getByText('记录的工具结果', { exact: true }).waitFor();
    assert.match(await commandCard.locator('.eventBody').innerText(), /ANTIGRAVITY_COMMAND_OUTPUT/);
    // Changing locale reloads the sessions. Select the command in the newly loaded timeline.
    await commandCard.locator('> .eventHeader > .eventKind').click();
    await page.locator('#detail').getByText('记录的工具参数', { exact: true }).waitFor();
    if (width < 760) await page.locator('button[data-mobile-view="events"]').click();
    await page.locator('#localeSelect').selectOption('en', { force: true });
    await commandCard.getByText('Recorded tool result', { exact: true }).waitFor();
    await commandCard.locator('> .eventHeader > .eventKind').click();
    await page.locator('#detail').getByText('Recorded tool arguments', { exact: true }).waitFor();
    await page.locator('#detail [data-detail-action="raw"]').click();
    await page.waitForFunction(() => document.querySelector('#detail .rawRefsView')?.textContent.includes('ANTIGRAVITY_COMMAND_OUTPUT'));
    const rawText = await page.locator('#detail .rawRefsView').innerText();
    assert.match(rawText, /ANTIGRAVITY_COMMAND_REQUEST/);
    assert.match(rawText, /ANTIGRAVITY_COMMAND_OUTPUT/);
    assert.match(rawText, /"step_index":\s*2|step_index/);

    // Verify update_steps renders as plan_update with decoded compact JSON steps.
    if (width < 760) await page.locator('button[data-mobile-view="events"]').click();
    const planCard = page.locator('#timeline .event.kind-plan-update');
    await planCard.waitFor();
    await planCard.locator('> .eventHeader > .eventKind').click();
    await page.locator('#timeline article.selected.kind-plan-update').waitFor({ state: 'attached' });
    if (width < 760) await page.locator('button[data-mobile-view="events"]').click();
    await planCard.locator('.eventBody').getByText('Check logs', { exact: false }).waitFor();
    await planCard.locator('.eventBody').getByText('Write summary', { exact: false }).waitFor();

    // Verify invoke_subagent collaboration link navigates into child and Reading Return restores parent.
    const collabCard = page.locator('#timeline .event.kind-agent-coordination');
    await collabCard.waitFor();
    await collabCard.locator('> .eventHeader > .eventKind').click();
    await page.locator('#timeline article.selected.kind-agent-coordination').waitFor({ state: 'attached' });
    const collabEventId = await collabCard.getAttribute('data-event-id');
    if (width < 760) await page.getByRole('button', { name: 'Detail', exact: true }).click();
    const childLink = page.locator('#detail [data-open-collaboration-session]');
    await childLink.waitFor();
    assert.equal(await childLink.count(), 1);
    assert.equal(await childLink.getAttribute('data-open-collaboration-session'), childSessionId);
    await childLink.click();
    await page.waitForFunction((id) => document.querySelector('#sessionList .sessionItem.active')?.dataset.sessionId === id, childSessionId);
    if (width < 760) await page.locator('button[data-mobile-view="events"]').click();
    await page.waitForFunction(() => document.querySelector('#timeline')?.textContent.includes('ANTIGRAVITY_CHILD_RESPONSE'));
    assert.equal(await page.locator('#timeline').getByText('ANTIGRAVITY_CHILD_RESPONSE', { exact: true }).isVisible(), true);
    await page.locator('#sessionHeader [data-reading-back]').click();
    await page.waitForFunction(({ sessionId, eventId }) => (
      document.querySelector('#sessionList .sessionItem.active')?.dataset.sessionId === sessionId
      && document.querySelector('#timeline article.selected')?.dataset.eventId === eventId
    ), { sessionId: parentSessionId, eventId: collabEventId });

    // A refresh that cannot read the conversation database explains why and keeps the indexed sessions.
    if (width >= 760) {
      const journal = path.join(fixture.home, 'conversation_summaries.db-journal');
      const failure = page.locator('#projectRefreshStatus.error');
      await fs.writeFile(journal, 'active rollback journal');
      await page.locator('#projectRefreshBtn').click();
      await failure.waitFor();
      assert.match(await failure.textContent(), /database is busy or changed during reading/);
      assert.equal(await parentItem.count(), 1);
      await fs.rm(journal);
      await page.locator('#projectRefreshBtn').click();
      await page.locator('#projectRefreshStatus.success').waitFor();
      assert.equal(await parentItem.count(), 1);
    }

    assert.deepEqual(errors, []);
    for (const [file, contents] of fixture.originals) {
      assert.equal(await fs.readFile(file, 'utf8'), contents);
    }
  });
}
