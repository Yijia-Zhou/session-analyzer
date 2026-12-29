'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const test = require('node:test');
const { chromium } = require('playwright');
const { blockReads, jsonlProject, openProject } = require('../test/helpers/jsonl-project');

const timeout = { timeout: 60000 };

// Open the synthetic project in the viewer and record what it requests.
async function openViewer(t, reader, locale = 'en-US') {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ locale });
  context.setDefaultTimeout(10000);
  const outside = [];
  await context.route('**/*', (route) => {
    if (new URL(route.request().url()).origin === reader.base) return route.continue();
    outside.push(route.request().url());
    return route.abort();
  });
  t.after(() => assert.deepEqual(outside, []));
  const page = await context.newPage();
  const requests = [];
  page.on('request', (request) => requests.push(new URL(request.url())));
  await page.goto(reader.base, { waitUntil: 'domcontentloaded' });
  const cards = page.locator('#sessionList [data-session-id]');
  return {
    page, cards,
    notice: page.locator('#unavailableSessions'),
    held: page.locator('#sessionHeader [data-session-unavailable]'),
    status: page.locator('#projectRefreshStatus'),
    timeline: page.locator('#timeline'),
    current: page.locator('#sessionList [data-session-id][aria-current="true"]'),
    card: (text) => cards.filter({ hasText: text }),
    async select(text) {
      await cards.filter({ hasText: text }).click();
      await page.locator('#timeline .event').filter({ hasText: text }).first().waitFor();
    },
    // Refresh with the visible control and return the reads that followed.
    async refresh(expected) {
      const from = requests.length;
      await page.locator('#projectRefreshBtn').click();
      await page.locator('#projectRefreshStatus').filter({ hasText: expected }).waitFor();
      await page.locator('#projectRefreshBtn[aria-busy="false"]').waitFor();
      return requests.slice(from).map((url) => decodeURIComponent(url.pathname));
    },
  };
}

test('a refresh that cannot read the open Session waits for a choice', timeout, async (t) => {
  const project = await jsonlProject(t, 'codex');
  const files = blockReads(t);
  const reader = await openProject(t, 'codex', project);
  const view = await openViewer(t, reader);
  await view.select('Text B');
  assert.equal(await view.notice.isHidden(), true);

  files.block(project.file('B'), 'EBUSY');
  await project.append('A', 'NEW_IN_A');
  const reads = await view.refresh('Project reindexed. 1 session could not be read.');
  assert.deepEqual(reads.filter((path) => /\/timeline$/.test(path)), [], 'no other Session opens');
  assert.equal(await view.held.innerText(),
    '“Text B” is not in the current index: the file is in use or changing. Resolve the cause and reindex, or select another session.');
  assert.deepEqual([await view.cards.count(), await view.current.count()], [1, 0]);
  assert.doesNotMatch(await view.timeline.innerText(), /Text |NEW_IN_A/);
  assert.match(await view.notice.innerText(), /1 session could not be read/);
  await view.notice.locator('summary').click();
  assert.match(await view.notice.innerText(), new RegExp(project.ids.B + '[^]*the file is in use or changing'));

  // The choice stays open during another refresh. The Session returns to view
  // once it can be read again.
  await view.refresh('1 session could not be read.');
  await view.held.waitFor();
  files.unblock(project.file('B'));
  await view.refresh(/^Project reindexed$/);
  await view.timeline.getByText('Text B').first().waitFor();
  assert.equal(await view.current.innerText().then((text) => text.includes('Text B')), true);
  assert.deepEqual([await view.notice.isHidden(), await view.held.count(), await view.cards.count()], [true, 0, 2]);
});

test('an explicit choice replaces the unavailable Session, and a removal needs none', timeout, async (t) => {
  const project = await jsonlProject(t, 'codex');
  const files = blockReads(t);
  const reader = await openProject(t, 'codex', project);
  const view = await openViewer(t, reader);
  await view.select('Text B');
  files.block(project.file('B'), 'EACCES');
  await project.append('A', 'NEW_IN_A');
  await view.refresh('1 session could not be read.');
  assert.match(await view.held.innerText(), /access was denied/);

  await view.select('Text A');
  assert.match(await view.timeline.innerText(), /NEW_IN_A/);
  assert.deepEqual([await view.held.count(), await view.notice.isHidden()], [0, false]);

  // The warning persists, and the chosen Session stays open after recovery.
  await view.refresh('1 session could not be read.');
  assert.deepEqual([await view.held.count(), await view.notice.isHidden()], [0, false]);
  assert.match(await view.current.innerText(), /Text A/);
  files.unblock(project.file('B'));
  await view.refresh(/^Project reindexed$/);
  await view.card('Text B').waitFor();
  assert.match(await view.current.innerText(), /Text A/);
  assert.equal(await view.notice.isHidden(), true);

  // A Session that is really gone keeps the usual fallback to another one.
  await view.select('Text B');
  await fsp.rm(project.file('B'));
  await view.refresh(/^Project reindexed$/);
  await view.timeline.getByText('NEW_IN_A').first().waitFor();
  assert.match(await view.current.innerText(), /Text A/);
  assert.deepEqual([await view.held.count(), await view.notice.isHidden()], [0, true]);
});

test('pi keeps the open Session when it moves over an already unreadable file', timeout, async (t) => {
  const project = await jsonlProject(t, 'pi');
  const from = project.file('B');
  if ((await fsp.stat(from, { bigint: true })).ino === 0n) return t.skip('Filesystem supplies no file ID');
  const target = project.file('C', project.other);
  const files = blockReads(t);
  files.block(target, 'EACCES');
  const reader = await openProject(t, 'pi', project);
  const view = await openViewer(t, reader);
  await view.select('Text B');

  await fsp.rename(from, target);
  const reads = await view.refresh(/Project reindexed|Project reindex failed/);
  assert.match(await view.status.innerText(), /could not tell whether 1 session was removed, moved or only blocked/);
  assert.deepEqual(reads.filter((path) => /\/timeline$/.test(path)), []);
  assert.match(await view.current.innerText(), /Text B/);
  assert.match(await view.timeline.innerText(), /Text B/);
  assert.equal(await view.cards.count(), 2);
});

test('a refresh that can read nothing keeps the open Session', timeout, async (t) => {
  const project = await jsonlProject(t, 'codex');
  const files = blockReads(t);
  const reader = await openProject(t, 'codex', project);
  const view = await openViewer(t, reader);
  await view.select('Text B');
  for (const name of ['A', 'B']) files.block(project.file(name), 'EPERM');
  await view.refresh('No session in this project can be read now. 2 sessions are affected, and the previous index was kept.');
  assert.match(await view.timeline.innerText(), /Text B/);
  assert.match(await view.current.innerText(), /Text B/);
  assert.deepEqual([await view.cards.count(), await view.notice.isHidden()], [2, true]);

  // The failure names the affected Sessions, also after the page is reloaded.
  const { A, B } = project.ids;
  const check = async () => {
    await view.status.locator('summary').click();
    assert.deepEqual((await view.status.locator('li').allInnerTexts()).sort(), [A, B].map((id) => id + ' · access was denied'));
  };
  await check();
  await view.page.reload({ waitUntil: 'domcontentloaded' });
  await check();

  // A viewer that starts now has no earlier index. It must not call the project empty.
  const fresh = await openViewer(t, await openProject(t, 'codex', project));
  assert.match(await fresh.page.locator('[data-session-empty]').innerText(),
    /^Some source files could not be read, so the sessions in this project are unknown\./);
});

test('unavailable Sessions are explained in Chinese and listed in full', timeout, async (t) => {
  const project = await jsonlProject(t, 'claude-code');
  const extra = Array.from({ length: 24 }, (_, i) => `dddddddd-4444-4444-8444-${String(i).padStart(12, '0')}`);
  for (const id of extra) await project.write(id);
  const files = blockReads(t);
  const reader = await openProject(t, 'claude-code', project);
  const view = await openViewer(t, reader, 'zh-CN');
  await view.select('Text B');
  for (const name of ['B', ...extra]) files.block(project.file(name), 'EBUSY');
  await view.refresh('项目已重新索引，有 25 个会话无法读取。');
  assert.equal(await view.held.innerText(),
    '当前索引中没有“Text B”：文件正被使用或正在变化。请解决读取问题后重新索引，或选择其他会话。');
  await view.notice.locator('summary').click();
  const listed = view.notice.locator('li code');
  assert.equal(await listed.count(), 20);
  await view.notice.getByRole('button', { name: '显示更多（还有 5 个）' }).click();
  await view.notice.getByRole('button').waitFor({ state: 'detached' });
  assert.equal(await view.notice.locator('summary').evaluate((element) => element === document.activeElement), true);
  assert.deepEqual((await listed.allInnerTexts()).sort(), ['B', ...extra].map((name) => 'claude-code:' + (project.ids[name] || name)).sort());
  assert.match(await view.notice.innerText(), /25 个会话无法读取[^]*文件正被使用或正在变化 \(25\)/);

  // A refresh that is rejected lists a bounded sample.
  files.block(project.file('A'), 'EBUSY');
  await view.refresh('目前无法读取此项目的任何会话，受影响的有 26 个');
  await view.status.locator('summary').filter({ hasText: '受影响的会话 ID' }).click();
  assert.deepEqual([await view.status.locator('li').count(), await view.status.locator('li').last().innerText()], [21, '另有 6 个']);
});
