'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright');
const { switchToProjectScope } = require('./browser-helpers');
const { startHistoryServer } = require('../src/history-server');
const deepseekSqlite = require('../test/helpers/deepseek-sqlite');
const { blockReads, ids, jsonlProject, openProject } = require('../test/helpers/jsonl-project');
const { getSourceAdapter } = require('../src/source-adapters');
const { pixels, startReader, waitForJob } = require('../test/helpers/snapshot-reader');

const timeout = { timeout: 90000 };
const texts = {
  'en-US': {
    busy: 'The source transcript is in use. Wait a moment, then retry.',
    denied: 'Access to the source transcript was denied. Restore read permission, then retry.',
    stale: 'The source transcript changed after this index was built. Reindex the current project to load current detail.',
    fixed: 'The source changed after the History service started, so this evidence can no longer be verified. '
      + 'Restart that service, search again and open the new result.',
    reindex: 'Reindex current project', retry: 'Retry image',
    image: 'Image preview could not be loaded.',
    target: 'This reading target is no longer available in the current project index. Reopen it from the current session.',
  },
  'zh-CN': {
    busy: '来源转录正在使用中。请稍等片刻后重试。',
    denied: '访问来源转录被拒绝。请恢复读取权限后重试。',
    stale: '建立当前索引后，来源转录已发生变化。请重新索引当前项目以加载最新详情。',
    fixed: '历史检索服务启动后，来源已发生变化，因此无法再核验这条证据。请重启该服务，重新搜索并打开新的结果。',
    reindex: '重新索引当前项目', retry: '重试图片',
    image: '图片预览无法加载。',
    target: '当前项目索引中的阅读目标已失效，请从当前会话重新打开。',
  },
};

const timestamp = '2026-09-21T16:26:45.000Z';
// Cards start collapsed, so Detail and images are read when a test asks for them.
const collapsed = { id: 'custom:collapsed', name: 'Collapsed', rules: { fallback: 'collapsed', kindStates: {}, conditions: [] } };

// Open a viewer and record its project changes.
async function openViewer(t, url, locale = 'en-US') {
  const { origin } = new URL(url);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ locale });
  context.setDefaultTimeout(10000);
  await context.addInitScript((profile) => {
    localStorage.setItem('sessionAnalyzer.customProfiles', JSON.stringify([profile]));
    localStorage.setItem('sessionAnalyzer.profile', profile.id);
  }, collapsed);
  const outside = [];
  await context.route('**/*', (route) => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    outside.push(route.request().url());
    return route.abort();
  });
  t.after(() => assert.deepEqual(outside, []));
  const page = await context.newPage();
  const posts = [];
  page.on('request', (request) => { if (request.method() !== 'GET') posts.push(request.postDataJSON()); });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  return {
    page, posts,
    header: page.locator('#sessionHeader [data-session-read-error]'),
    detail: page.locator('#detail .inspectorDetailBody'),
    raw: page.locator('#detail .rawRefsView'),
    event: (text) => page.locator('#timeline .event[data-event-id]').filter({ hasText: text }).first(),
    select: (text) => page.locator('#sessionList [data-session-id]').filter({ hasText: text }).click(),
  };
}

// The root Turn is in Session A. Session B has its child, and a child of that.
async function lineageProject(t) {
  const project = await jsonlProject(t, 'codex');
  const turns = (...list) => list.flatMap(([turn_id, parent_turn_id, message]) => [
    { type: 'task_started', turn_id, root_turn_id: 'root', turn_attribution: { turn_id, parent_turn_id, root_turn_id: 'root' } },
    { type: 'user_message', message }, { type: 'task_complete', turn_id },
  ]).map((payload) => JSON.stringify({ timestamp, type: 'event_msg', payload }) + '\n').join('');
  await fsp.appendFile(project.file('A'), turns(['root', null, 'Root Turn']));
  await fsp.appendFile(project.file('B'), turns(['middle', 'root', 'Middle Turn'], ['last', 'middle', 'Last Turn']));
  return project;
}

// The synthetic Sessions touch no files, so name one for each Session.
async function nameTouchedFiles(page) {
  await page.route('**/api/file-suggestions?*', async (route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const { searchParams } = new URL(route.request().url());
    const id = searchParams.get('sessionId') || '';
    const file = id.includes(ids.A) ? 'a.txt' : id.includes(ids.B) ? 'b.txt' : '';
    if (!file) return route.fulfill({ response });
    return route.fulfill({ response, json: { ...await response.json(),
      files: [{ file: (searchParams.get('layer') === 'main' ? '' : 'raw-') + file, count: 1 }] } });
  });
}

async function touchedFiles(page) {
  if (!await page.locator('#searchFileInput').isVisible()) await page.locator('#searchFilterBtn').click();
  await page.locator('#searchFileInput').focus();
  return page.locator('#searchFileSuggestions');
}

async function replaceIn(file, from, to) {
  const content = await fsp.readFile(file, 'utf8');
  assert.ok(content.includes(from));
  await fsp.writeFile(file, content.replace(from, to));
}

for (const locale of Object.keys(texts)) {
  const text = texts[locale];
  test(`unavailable sources offer a read retry and changed sources one refresh (${locale})`, timeout, async (t) => {
    const project = await jsonlProject(t, 'pi');
    const files = blockReads(t);
    const reader = await openProject(t, 'pi', project);
    const view = await openViewer(t, reader.base, locale);
    await view.select('Text A');
    await view.event('Text A').waitFor();

    // A cold Session: the whole Timeline is missing.
    files.block(project.file('B'), 'EBUSY');
    await view.select('Text B');
    await view.header.waitFor();
    assert.equal(await view.header.locator('.notice').innerText(), text.busy);
    assert.equal(await view.page.locator('#stateLine').innerText(), text.busy);
    assert.equal(await view.page.locator('#loadMoreBtn').isVisible(), false);
    assert.equal(await view.page.locator('#timeline .event').count(), 0);
    files.block(project.file('B'), 'EACCES');
    await view.header.locator('button').click();
    await view.header.filter({ hasText: text.denied }).waitFor();
    files.unblock(project.file('B'));
    await view.header.locator('[data-session-action="retry-timeline"]').click();
    await view.event('Text B').waitFor();
    assert.equal(await view.header.count(), 0);
    assert.equal(await view.page.locator('#stateLine').getAttribute('data-state'), 'ready');

    // Warm Detail and Raw.
    files.block(project.file('B'), 'EPERM');
    await view.event('Text B').locator('.eventHeader').click();
    await view.detail.filter({ hasText: text.denied }).waitFor();
    files.block(project.file('B'), 'EBUSY');
    await view.detail.locator('[data-detail-action="retry-detail"]').click();
    await view.detail.filter({ hasText: text.busy }).waitFor();
    await view.page.locator('#detail [data-detail-action="raw"]').click();
    await view.raw.filter({ hasText: text.busy }).waitFor();
    assert.equal(await view.page.locator('[data-detail-action="reindex-project"], [data-action="reindex-project"]').count(), 0);
    files.unblock(project.file('B'));
    await view.raw.locator('[data-detail-action="retry-raw"]').click();
    await view.raw.filter({ hasText: 'Text B' }).waitFor();
    assert.deepEqual(view.posts, [], 'a read retry never changes the project');

    // Changed evidence needs a new index of this project.
    const before = await reader.state();
    const content = await fsp.readFile(project.file('B'), 'utf8');
    await fsp.writeFile(project.file('B'), content.replace('Text B', 'Text X'));
    await view.page.locator('#detail [data-detail-action="inspect"]').click();
    await view.page.locator('#detail [data-detail-action="raw"]').click();
    const refresh = view.raw.locator('[data-detail-action="reindex-project"]');
    await refresh.waitFor();
    assert.equal(await view.raw.locator('[data-source-stale]').innerText(), text.stale);
    assert.equal(await refresh.innerText(), text.reindex);
    assert.doesNotMatch(await view.page.locator('body').innerText(), /Text X/);
    await refresh.click();
    await view.event('Text X').waitFor();
    assert.equal(view.posts.length, 1);
    const [{ repoRoot, indexRevision, snapshotId }] = view.posts;
    assert.deepEqual({ repoRoot, indexRevision: String(indexRevision), snapshotId },
      { repoRoot: before.repoRoot, indexRevision: String(before.indexRevision), snapshotId: before.snapshotId });
    assert.equal(await view.page.locator('[data-source-stale]').count(), 0);
  });

  test(`Claude Code previews explain why an image could not be read (${locale})`, timeout, async (t) => {
    const reader = await startReader(t, 'claude-code');
    const files = blockReads(t);
    const [folder] = await fsp.readdir(path.join(reader.home, 'projects'));
    const [name] = await fsp.readdir(path.join(reader.home, 'projects', folder));
    const file = path.join(reader.home, 'projects', folder, name);
    const view = await openViewer(t, reader.base, locale);
    const card = view.event('SNAPSHOT_A');
    await card.waitFor();
    const previews = view.page.locator('#detail .imagePreviewGrid figure');
    const retry = previews.locator('[data-image-action="retry-image"]');
    for (const [code, operations, expected] of [
      ['EBUSY', undefined, text.busy], ['EACCES', undefined, text.denied],
      ['EBUSY', ['realpath'], text.busy], ['EACCES', ['realpath'], text.denied], ['EIO', undefined, text.image],
    ]) {
      await view.page.reload({ waitUntil: 'domcontentloaded' });
      await card.waitFor();
      const rule = files.block(file, code, operations && { operations });
      await card.locator('.eventHeader').click();
      await retry.waitFor();
      assert.equal(await previews.locator('.notice').innerText(), expected);
      assert.equal(await retry.innerText(), text.retry);
      assert.ok(rule.reads);
      files.unblock(file);
      await retry.click();
      await view.page.waitForFunction(() => document.querySelector('#detail .imagePreviewGrid img')?.naturalWidth === 1);
      assert.equal(await previews.locator('.notice').count(), 0);
    }
    assert.deepEqual(view.posts, []);

    // Different bytes are not the image that was indexed.
    await view.page.reload({ waitUntil: 'domcontentloaded' });
    await card.waitFor();
    await reader.write('B');
    await card.locator('.eventHeader').click();
    await previews.locator('[data-source-stale]').waitFor();
    assert.deepEqual(view.posts, []);
    await previews.locator('[data-image-action="reindex-project"]').click();
    await view.event('SNAPSHOT_B').waitFor();
    assert.equal(view.posts.length, 1);
  });

  test(`a jump to another Turn explains why it could not be read (${locale})`, timeout, async (t) => {
    const project = await lineageProject(t);
    const files = blockReads(t);
    const reader = await openProject(t, 'codex', project);
    const view = await openViewer(t, reader.base, locale);
    const line = view.page.locator('#stateLine');
    const link = (relation) => view.page.locator(`#detail [data-turn-lineage="${relation}"]`);
    await view.select('Text B');
    for (const [relation, name, code, expected] of [
      ['parent', 'B', 'EBUSY', text.busy], ['root', 'A', 'EACCES', text.denied], ['root', 'A', 'EIO', text.target],
    ]) {
      await view.event('Last Turn').locator('.eventHeader').click();
      await link('parent').waitFor();
      files.block(project.file(name), code);
      await link(relation).click();
      await line.filter({ hasText: expected }).waitFor();
      files.unblock(project.file(name));
      // The next jump that succeeds ends the message.
      await link('parent').click();
      await view.page.locator('#timeline .event.selected').filter({ hasText: 'Middle Turn' }).waitFor();
      assert.equal(await line.getAttribute('data-state'), 'ready');
    }
    await replaceIn(project.file('A'), 'Root Turn', 'Other Turn');
    await link('root').click();
    await line.filter({ hasText: text.stale }).waitFor();
    assert.deepEqual(view.posts, []);
    // Only this line explains the failure, so none of it may be cut off.
    for (const width of [1280, 375]) {
      await view.page.setViewportSize({ width, height: 800 });
      assert.ok(await line.evaluate((node) => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight), String(width));
    }
  });

  test(`a fixed History page explains how to find changed evidence again (${locale})`, timeout, async (t) => {
    const project = await jsonlProject(t, 'codex');
    const start = async () => {
      const history = await startHistoryServer({ source: 'codex', repo: project.repo, codexHome: project.home, port: 0 });
      t.after(() => history.close());
      const post = async (operation, body) => (await fetch(`${history.endpoint}/api/history/${operation}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
      const open = async (query) => {
        const { items: [{ ref }] } = await post('search', { query, layer: 'main', presentation: 'full' });
        return { ref, ...await post('open', { refs: [ref] }) };
      };
      return { post, open };
    };
    const original = await start();
    const hit = await original.open('Text A');
    const view = await openViewer(t, hit.url, locale);
    await view.event('Text A').waitFor();
    await view.page.locator('#detail [data-detail-action="raw"]').waitFor();

    const content = await fsp.readFile(project.file('A'), 'utf8');
    await fsp.writeFile(project.file('A'), content.replace('Text A', 'Text X'));
    await view.page.locator('#detail [data-detail-action="raw"]').click();
    await view.raw.locator('[data-source-stale]').waitFor();
    assert.equal(await view.raw.locator('[data-source-stale]').innerText(), text.fixed);
    assert.equal(await view.page.locator('[data-detail-action="reindex-project"], [data-action="reindex-project"], [data-session-action="reindex-project"]').count(), 0);
    assert.equal(await view.page.locator('#projectRefreshBtn').isDisabled(), true);
    // Even a warning button from another page cannot change the project.
    await view.raw.evaluate((node) => {
      node.insertAdjacentHTML('beforeend', '<button type="button" id="leftover" data-detail-action="reindex-project">x</button>');
    });
    await view.page.locator('#leftover').click();
    assert.deepEqual(view.posts, []);
    const direct = await fetch(new URL('/api/project', hit.url), { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repoRoot: project.repo }) });
    assert.deepEqual([direct.status, (await direct.json()).code], [403, 'HISTORY_VIEWER_READ_ONLY']);

    // A new service finds the new record. The old reference stays unavailable.
    assert.equal((await original.post('read', { refs: [hit.ref], parts: ['message'], presentation: 'full' })).error.code, 'STALE_REFERENCE');
    const restarted = await start();
    const renewed = await restarted.open('Text X');
    assert.equal(renewed.targetVerified, true);
    const fresh = await openViewer(t, renewed.url, locale);
    await fresh.event('Text X').waitFor();
    assert.equal((await restarted.post('read', { refs: [hit.ref], parts: ['message'], presentation: 'full' })).error.code, 'STALE_REFERENCE');
  });
}

test('a jump to another Turn keeps a failed search and its retry', timeout, async (t) => {
  const project = await lineageProject(t);
  const files = blockReads(t);
  const reader = await openProject(t, 'codex', project);
  const view = await openViewer(t, reader.base);
  const { page, header } = view;
  const { busy, denied } = texts['en-US'];
  const line = page.locator('#stateLine');
  const link = (relation) => page.locator(`#detail [data-turn-lineage="${relation}"]`);
  await view.select('Text B');
  await view.event('Last Turn').locator('.eventHeader').click();
  await link('parent').waitFor();
  await page.route((url) => url.pathname.endsWith('/timeline') && url.searchParams.has('q'), (route) => route.fulfill({
    status: 503, json: { error: 'busy', code: 'INDEXED_SOURCE_UNAVAILABLE', reason: 'busy' } }), { times: 1 });
  await page.locator('#searchInput').fill('Turn');
  await header.filter({ hasText: busy }).waitFor();
  // The message of a failed jump ends with the next jump. The search still failed.
  files.block(project.file('A'), 'EACCES');
  await link('root').click();
  await line.filter({ hasText: denied }).waitFor();
  files.unblock(project.file('A'));
  await link('parent').click();
  await page.locator('#timeline .event.selected').filter({ hasText: 'Middle Turn' }).waitFor();
  assert.equal(await header.locator('.notice').innerText(), busy);
  assert.deepEqual([await line.innerText(), await line.getAttribute('data-state')], [busy, 'error']);
  await header.locator('[data-session-action="retry-timeline"]').click();
  await page.locator('#timeline mark').first().waitFor();
  assert.deepEqual([await header.count(), await line.getAttribute('data-state')], [0, 'ready']);
});

async function sqliteSessions(t) {
  const f = await deepseekSqlite.fixture(t);
  ['A', 'B'].forEach((id, index) => {
    f.session(ids[id], index + 1);
    f.insert(index + 1, deepseekSqlite.user(0, 'Text ' + id));
  });
  f.insert(1, deepseekSqlite.user(1, 'More A'));
  return { project: { repo: f.repoRoot, home: f.sourceHome, ids }, file: f.file + '-wal' };
}

// These failures have their own code, or none. Session B must not show the
// statistics or files of A, and its retry must end the message.
for (const [name, code, message] of [
  ['DeepSeek SQLite', 'EBUSY', 'The source is busy or changed during reading. Wait a moment and retry.'],
  ['DeepSeek SQLite', 'EACCES', 'Access denied. Check read access to the database and its side files and write access to the temporary directory.'],
  ['pi', 'EIO', 'Internal server error'],
]) {
  test(`a retry replaces the previous Session after another ${name} failure (${code})`, timeout, async (t) => {
    let project;
    let file;
    if (name === 'pi') {
      project = await jsonlProject(t, 'pi');
      await project.append('A', 'More A');
      file = project.file('B');
    } else {
      ({ project, file } = await sqliteSessions(t));
    }
    const files = blockReads(t);
    const reader = await openProject(t, name === 'pi' ? 'pi' : 'deepseek-harness', project);
    const view = await openViewer(t, reader.base);
    const { page, header } = view;
    const line = page.locator('#stateLine');
    const messages = page.locator('#analysisPanel .metric').filter({ hasText: 'Messages' });
    await nameTouchedFiles(page);
    await view.select('Text A');
    await messages.filter({ hasText: '2' }).waitFor();
    await (await touchedFiles(page)).filter({ hasText: 'a.txt' }).waitFor();
    await page.keyboard.press('Escape');
    const summary = await line.innerText();
    files.block(file, code);
    await view.select('Text B');
    await header.locator('[data-session-action="retry-timeline"]').waitFor();
    assert.deepEqual([await header.locator('.notice').innerText(), await line.innerText()], [message, message]);
    assert.equal(await page.locator('#analysisPanel .metric').count(), 0);
    files.unblock(file);
    await header.locator('[data-session-action="retry-timeline"]').click();
    await view.event('Text B').waitFor();
    await messages.filter({ hasText: '1' }).waitFor();
    await page.waitForLoadState('networkidle');
    assert.deepEqual([await header.count(), await line.innerText(), await line.getAttribute('data-state')], [0, summary, 'ready']);
    await (await touchedFiles(page)).filter({ hasText: 'b.txt' }).waitFor();
    assert.deepEqual(view.posts, []);
  });
}

test('a SQLite Timeline retry does not show the previous statistics while analysis is pending', timeout, async (t) => {
  const { project } = await sqliteSessions(t);
  const reader = await openProject(t, 'deepseek-harness', project);
  const { page, select, event, header, posts } = await openViewer(t, reader.base);
  const messages = page.locator('#analysisPanel .metric').filter({ hasText: 'Messages' });
  await select('Text A');
  await messages.filter({ hasText: '2' }).waitFor();
  const busy = { status: 503, json: { error: 'busy', code: 'DEEPSEEK_SOURCE_BUSY' } };
  const analysis = Promise.withResolvers();
  let attempts = 0;
  await page.route('**/analysis?*', (route) => {
    if (++attempts === 1) analysis.resolve(route);
    else return route.continue();
  });
  await page.route('**/timeline?*', async (route) => {
    await analysis.promise;
    await route.fulfill(busy);
  }, { times: 1 });
  await select('Text B');
  const held = await analysis.promise;
  const retry = header.locator('[data-session-action="retry-timeline"]');
  await retry.waitFor();
  assert.ok(held.request().url().includes(ids.B));
  assert.equal(await messages.filter({ hasText: '2' }).count(), 0);
  await retry.click();
  await event('Text B').waitFor();
  assert.equal(await messages.filter({ hasText: '2' }).count(), 0);
  // A new read must finish without waiting for the old 503.
  await messages.filter({ hasText: '1' }).waitFor();
  await held.fulfill(busy);
  await page.waitForLoadState('networkidle');
  assert.equal(attempts, 2);
  assert.equal(await messages.filter({ hasText: '1' }).count(), 1);
  assert.equal(await page.locator('#stateLine').getAttribute('data-state'), 'ready');
  assert.deepEqual(posts, []);
});

test('keyboard Session selection retires open file suggestions before the new files arrive', timeout, async (t) => {
  const reader = await openProject(t, 'pi', await jsonlProject(t, 'pi'));
  const { page, select, event, posts } = await openViewer(t, reader.base);
  await nameTouchedFiles(page);
  await select('Text A');
  const list = await touchedFiles(page);
  const oldFile = list.locator('[data-search-file-suggestion="a.txt"]');
  await oldFile.waitFor();
  const next = page.locator('#sessionList [data-session-id]').filter({ hasText: 'Text B' });
  const id = await next.getAttribute('data-session-id');
  const release = Promise.withResolvers();
  const files = page.waitForRequest('**/api/file-suggestions?*');
  await page.route('**/api/file-suggestions?*', async (route) => {
    await release.promise;
    await route.fallback();
  }, { times: 1 });
  try {
    // A mouse click would close the list on pointerdown.
    await next.press('Enter');
    await event('Text B').waitFor();
    assert.equal(new URL((await files).url()).searchParams.get('sessionId'), id);
    assert.equal(await oldFile.isVisible(), false);
  } finally {
    release.resolve();
  }
  await (await touchedFiles(page)).filter({ hasText: 'b.txt' }).waitFor();
  assert.equal(await oldFile.count(), 0);
  assert.equal(await page.locator('#searchFileInput').inputValue(), '');
  assert.deepEqual(posts, []);
});

test('the file filter loads its files again after they could not be read', timeout, async (t) => {
  const project = await jsonlProject(t, 'pi');
  const reader = await openProject(t, 'pi', project);
  const view = await openViewer(t, reader.base);
  const { page } = view;
  const line = page.locator('#stateLine');
  await nameTouchedFiles(page);
  await view.select('Text A');
  await (await touchedFiles(page)).filter({ hasText: 'a.txt' }).waitFor();
  await page.keyboard.press('Escape');
  let requests = 0;
  const failed = (route) => { requests += 1; return route.fulfill({ status: 500, json: { error: 'Internal server error' } }); };
  await page.route('**/api/file-suggestions?*', failed);
  await view.select('Text B');
  await view.event('Text B').waitFor();
  await line.filter({ hasText: 'Internal server error' }).waitFor();
  await page.waitForLoadState('networkidle');
  const files = await touchedFiles(page);
  await files.filter({ hasText: 'could not be loaded' }).waitFor();
  await page.waitForLoadState('networkidle');
  // One read for the Session, at most one with its Timeline, and one for the filter.
  assert.ok(requests <= 3, String(requests));
  assert.equal(await files.filter({ hasText: 'a.txt' }).count(), 0);
  await page.unroute('**/api/file-suggestions?*', failed);
  await page.keyboard.press('Escape');
  await page.locator('#searchInput').focus();
  await (await touchedFiles(page)).filter({ hasText: 'b.txt' }).waitFor();
  assert.equal(await line.getAttribute('data-state'), 'ready');
});

test('the file filter follows a record that is read on from Raw', timeout, async (t) => {
  const project = await jsonlProject(t, 'pi');
  const reader = await openProject(t, 'pi', project);
  const view = await openViewer(t, reader.base);
  const { page } = view;
  await nameTouchedFiles(page);
  await view.select('Text A');
  await view.event('Text A').waitFor();
  await page.locator('#layerSelect').selectOption('raw');
  const file = (name) => page.locator(`#searchFileSuggestions [data-search-file-suggestion="${name}"]`);
  await touchedFiles(page);
  await file('raw-a.txt').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('#timeline .event[data-event-id]').last().locator('.eventHeader').click();
  await page.locator('#detail [data-detail-action="read-from-here"]').click();
  await page.waitForFunction(() => document.querySelector('#layerSelect').value === 'main');
  await page.waitForLoadState('networkidle');
  await touchedFiles(page);
  await file('a.txt').waitFor();
  assert.equal(await file('raw-a.txt').count(), 0);
});

test('a page without a Session does not wait for files', timeout, async (t) => {
  const { page, proceed } = await openExcerpt(t);
  const url = new URL(page.url());
  const next = await page.context().newPage();
  await proceed.waitFor();
  let requests = 0;
  next.on('request', (request) => { if (request.url().includes('/api/file-suggestions')) requests += 1; });
  url.hash = '#ref=bad';
  for (const key of ['ref', 'evidenceRef']) if (url.searchParams.has(key)) url.searchParams.set(key, 'bad');
  await next.goto(url.href);
  await next.locator('#historyEvidence [role="alert"]').waitFor();
  await next.waitForLoadState('networkidle');
  await (await touchedFiles(next)).filter({ hasText: 'No touched files in this scope.' }).waitFor();
  assert.equal(requests, 0);
});

test('the next Session ends the message of a failed browser Back in pi', timeout, async (t) => {
  const project = await jsonlProject(t, 'pi');
  const reader = await openProject(t, 'pi', project);
  const view = await openViewer(t, reader.base);
  const { page } = view;
  const line = page.locator('#stateLine');
  await view.select('Text A');
  await view.event('Text A').locator('.eventHeader').click();
  await page.locator('#detail [data-pi-entry-actions] a').click();
  await page.waitForFunction(() => location.href.includes('piEntry='));
  await page.waitForLoadState('networkidle');
  await view.select('Text B');
  await view.event('Text B').waitFor();
  const failed = (route) => route.fulfill({ status: 500, json: { error: 'Internal server error' } });
  await page.route('**/api/pi/navigation?*', failed);
  await page.goBack();
  await line.filter({ hasText: 'Internal server error' }).waitFor();
  await page.unroute('**/api/pi/navigation?*', failed);
  await view.select('Text B');
  await view.event('Text B').waitFor();
  await page.waitForFunction(() => document.querySelector('#stateLine').dataset.state === 'ready');
});

test('a failure of the statistics alone leaves the Timeline readable', timeout, async (t) => {
  const project = await jsonlProject(t, 'pi');
  const reader = await openProject(t, 'pi', project);
  const view = await openViewer(t, reader.base);
  const { page, header } = view;
  await view.select('Text A');
  await page.locator('#analysisPanel .metric').first().waitFor();
  await page.route('**/analysis*', (route) => route.fulfill({ status: 500, json: { error: 'Internal server error' } }));
  await view.select('Text B');
  await view.event('Text B').waitFor();
  const retry = page.locator('#analysisPanel [data-analysis-retry]');
  await retry.waitFor();
  assert.deepEqual([await page.locator('#analysisPanel .metric').count(), await header.count()], [0, 0]);
  await page.unrouteAll();
  await retry.click();
  await page.locator('#analysisPanel .metric').first().waitFor();
});

// A project result loads its Timeline in another way than the Session list.
for (const timelineFails of [false, true]) {
  test(`a project result shows its statistics after ${timelineFails ? 'its load' : 'their request'} failed`, timeout, async (t) => {
    const project = await jsonlProject(t, 'pi');
    const reader = await openProject(t, 'pi', project);
    const view = await openViewer(t, reader.base);
    const { page, header } = view;
    await view.select('Text B');
    await view.event('Text B').waitFor();
    await page.locator('#analysisPanel .metric').first().waitFor();
    await switchToProjectScope(page);
    await page.locator('#searchInput').fill('Text A');
    const failed = (route) => route.fulfill({ status: 503, json: { error: 'busy', code: 'DEEPSEEK_SOURCE_BUSY' } });
    // The Timeline answers after the failed statistics.
    const statistics = page.waitForResponse('**/analysis*');
    await page.route('**/analysis*', failed, { times: 1 });
    let fail = timelineFails;
    await page.route('**/timeline?*', async (route) => {
      await statistics;
      if (!fail) return route.continue();
      fail = false;
      return failed(route);
    });
    await page.locator('.projectResultCard').filter({ hasText: 'Text A' }).click();
    if (timelineFails) await header.locator('[data-session-action="retry-timeline"]').click();
    await view.event('Text A').waitFor();
    await page.locator('#analysisPanel .metric').first().waitFor();
    assert.deepEqual([await header.count(), await page.locator('#stateLine').getAttribute('data-state')], [0, 'ready']);
  });
}

for (const part of ['timeline', 'analysis']) {
  test(`a failed return to an earlier position does not show other statistics (${part})`, timeout, async (t) => {
    const project = await lineageProject(t);
    const reader = await openProject(t, 'codex', project);
    const view = await openViewer(t, reader.base);
    const { page, header } = view;
    const line = page.locator('#stateLine');
    const messages = page.locator('#analysisPanel .metric').filter({ hasText: 'Messages' });
    await view.select('Text B');
    await messages.filter({ hasText: '3' }).waitFor();
    await view.event('Last Turn').locator('.eventHeader').click();
    await page.locator('#detail [data-turn-lineage="root"]').click();
    await messages.filter({ hasText: '2' }).waitFor();
    await page.route(`**/${part}?*`, (route) => route.fulfill({ status: 500, json: { error: 'Internal server error' } }), { times: 1 });
    await page.locator('[data-reading-back]').first().click();
    await line.filter({ hasText: 'Internal server error' }).waitFor();
    assert.equal(await messages.filter({ hasText: '2' }).count(), 0);
    assert.equal(await page.locator('#analysisPanel [data-analysis-retry]').count(), part === 'analysis' ? 1 : 0);
    await page.locator('#loadMoreBtn').filter({ hasText: 'Retry timeline' }).click();
    await page.locator('#timeline .event.selected').filter({ hasText: 'Last Turn' }).waitFor();
    await messages.filter({ hasText: '3' }).waitFor();
    assert.deepEqual([await header.count(), await line.getAttribute('data-state')], [0, 'ready']);
  });
}

// Session B is open, and its last Turn has been left for the root Turn in A.
async function openRootTurn(t) {
  const project = await lineageProject(t);
  const reader = await openProject(t, 'codex', project);
  const view = await openViewer(t, reader.base);
  const { page } = view;
  const messages = page.locator('#analysisPanel .metric').filter({ hasText: 'Messages' });
  await nameTouchedFiles(page);
  await view.select('Text B');
  await messages.filter({ hasText: '3' }).waitFor();
  await view.event('Last Turn').locator('.eventHeader').click();
  await page.locator('#detail [data-turn-lineage="root"]').click();
  await messages.filter({ hasText: '2' }).waitFor();
  await page.waitForLoadState('networkidle');
  return { ...view, messages, line: page.locator('#stateLine'), back: page.locator('[data-reading-back]').first() };
}

test('a reading return waits for a pending statistics retry after its files arrive', timeout, async (t) => {
  const { page, back, posts } = await openRootTurn(t);
  const files = Promise.withResolvers();
  const retry = Promise.withResolvers();
  await page.route('**/file-suggestions?*', (route) => files.resolve(route), { times: 1 });
  let attempts = 0;
  await page.route('**/analysis?*', (route) => {
    if (++attempts === 1) return route.fulfill({ status: 500, json: { error: 'Internal server error' } });
    retry.resolve(route);
  });
  await back.click();
  await page.locator('#analysisPanel [data-analysis-retry]').click();
  const pending = await retry.promise;
  await (await files.promise).fallback();
  await page.locator('#searchFileSuggestions [data-search-file-suggestion="b.txt"]').waitFor({ state: 'attached' });
  assert.equal(await page.locator('#loadMoreBtn').innerText(), 'Loading...');
  assert.equal(await page.locator('#timeline .event.selected').count(), 0);
  await pending.continue();
  await page.locator('#timeline .event.selected').filter({ hasText: 'Last Turn' }).waitFor();
  assert.deepEqual([attempts, posts], [2, []]);
});

for (const part of ['file-suggestions', 'analysis']) {
  test(`a reading return restores the selected Turn after an early retry of ${part}`, timeout, async (t) => {
    const { page, back, event, messages, line, header, posts } = await openRootTurn(t);
    const sibling = part === 'analysis' ? 'file-suggestions' : 'analysis';
    const held = Promise.withResolvers();
    await page.route(`**/${sibling}?*`, (route) => held.resolve(route), { times: 1 });
    await page.route(`**/${part}?*`, (route) => route.fulfill({ status: 503, json: {
      error: 'Busy', code: 'INDEXED_SOURCE_UNAVAILABLE', reason: 'busy',
    } }), { times: 1 });
    await back.click();
    await event('Last Turn').waitFor();
    const pending = await held.promise;
    if (part === 'analysis') {
      await page.locator('#analysisPanel [data-analysis-retry]').click();
      await messages.filter({ hasText: '3' }).waitFor();
    } else {
      await page.locator('#searchFileSuggestions').filter({ hasText: 'could not be loaded' }).waitFor({ state: 'attached' });
      await (await touchedFiles(page)).filter({ hasText: 'b.txt' }).waitFor();
      await page.keyboard.press('Escape');
    }
    // Only after the retry has committed can the original return finish.
    await pending.fallback();
    await page.locator('#timeline .event.selected').filter({ hasText: 'Last Turn' }).waitFor();
    await page.locator('#loadMoreBtn').filter({ hasText: 'Loaded' }).waitFor();
    await messages.filter({ hasText: '3' }).waitFor();
    assert.deepEqual([await line.getAttribute('data-state'), await header.count()], ['ready', 0]);
    assert.deepEqual(posts, []);
  });

  test(`a return that a new search replaced keeps the statistics when its ${part} fail late`, timeout, async (t) => {
    const { page, header, event, messages, line, back } = await openRootTurn(t);
    const release = Promise.withResolvers();
    const pattern = `**/${part}?*`;
    try {
      await page.route(pattern, async (route) => {
        await release.promise;
        await route.fulfill({ status: 500, json: { error: 'Internal server error' } });
      }, { times: 1 });
      await back.click();
      await event('Middle Turn').waitFor();
      await page.locator('#searchInput').fill('Middle');
      await page.locator('#timeline mark').first().waitFor();
      if (part !== 'analysis') await messages.filter({ hasText: '3' }).waitFor();
      const response = page.waitForResponse(pattern);
      release.resolve();
      await (await response).finished();
    } finally {
      release.resolve();
    }
    await page.waitForLoadState('networkidle');
    await messages.filter({ hasText: '3' }).waitFor();
    assert.deepEqual([await header.count(), await line.getAttribute('data-state')], [0, 'ready']);
    await (await touchedFiles(page)).filter({ hasText: 'b.txt' }).waitFor();
  });

  test(`a jump to another Turn keeps the message of a failed return until its ${part} load`, timeout, async (t) => {
    const { page, event, messages, line, back } = await openRootTurn(t);
    const pattern = `**/${part}?*`;
    const failed = (route) => route.fulfill({ status: 500, json: { error: 'Internal server error' } });
    await page.route(pattern, failed);
    await back.click();
    await line.filter({ hasText: 'Internal server error' }).waitFor();
    await event('Last Turn').locator('.eventHeader').click();
    const parent = page.locator('#detail [data-turn-lineage="parent"]');
    // A failed jump replaces the message only until a jump succeeds.
    await page.route('**/turn-lineage?*', failed, { times: 1 });
    await parent.click();
    await line.filter({ hasText: 'reading target' }).waitFor();
    await parent.click();
    await page.locator('#timeline .event.selected').filter({ hasText: 'Middle Turn' }).waitFor();
    await page.waitForLoadState('networkidle');
    assert.deepEqual([await line.innerText(), await line.getAttribute('data-state')], ['Internal server error', 'error']);
    await page.unroute(pattern, failed);
    if (part === 'analysis') await page.locator('#analysisPanel [data-analysis-retry]').click();
    else await (await touchedFiles(page)).filter({ hasText: 'b.txt' }).waitFor();
    await messages.filter({ hasText: '3' }).waitFor();
    await page.waitForFunction(() => document.querySelector('#stateLine').dataset.state === 'ready');
  });
}

// Claude Code previews are tested above. They do not read the file for Detail.
const imageRows = {
  codex: () => ({ type: 'event_msg', timestamp, payload: { type: 'image_generation_end', call_id: 'image',
    status: 'completed', saved_path: 'image.png', result: pixels.A } }),
  pi: () => ({ type: 'message', id: 'm2', parentId: 'm1', timestamp,
    message: { role: 'user', content: [{ type: 'image', data: pixels.A, mimeType: 'image/png' }] } }),
  qoder: (cwd) => ({ type: 'user', uuid: 'row-2', parentUuid: 'row-1', sessionId: ids.B, cwd, timestamp,
    message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: pixels.A } }] } }),
};

// Session B has a message and an image. It is newer than A, so it opens first.
async function openImageProject(t, source) {
  const project = await jsonlProject(t, source);
  await fsp.appendFile(project.file('B'), JSON.stringify(imageRows[source](project.repo)) + '\n');
  const reader = await openProject(t, source, project);
  const view = await openViewer(t, reader.base);
  const card = view.page.locator('#timeline .event[data-event-id]').nth(1);
  await card.waitFor();
  return { ...view, project, reader, file: project.file('B'), openImage: () => card.locator('.eventHeader').click() };
}

for (const source of Object.keys(imageRows)) {
  test(`${source} previews explain why an image could not be read`, timeout, async (t) => {
    const files = blockReads(t);
    const { page, posts, project, reader, file, openImage } = await openImageProject(t, source);
    const text = texts['en-US'];
    const notice = page.locator('.imagePreviewGrid figure .notice');
    // Detail reads the file first, so each fault starts with the image request.
    const openAfter = async (fault) => {
      await page.route('**/image-previews/**', async (route) => { await fault(); await route.continue(); }, { times: 1 });
      await openImage();
      await notice.waitFor();
      return notice.innerText();
    };
    for (const [code, expected] of [['EBUSY', text.busy], ['EACCES', text.denied], ['EIO', text.image]]) {
      let rule;
      assert.equal(await openAfter(() => { rule = files.block(file, code); }), expected);
      assert.ok(rule.reads);
      files.unblock(file);
      await page.locator('[data-image-action="retry-image"]').click();
      await page.waitForFunction(() => document.querySelector('.imagePreviewGrid img')?.naturalWidth === 1);
      assert.equal(await notice.count(), 0);
      await page.reload({ waitUntil: 'domcontentloaded' });
    }
    assert.equal(await openAfter(() => replaceIn(file, pixels.A, pixels.B)), text.stale);
    assert.deepEqual(posts, []);

    // Another page selects another project. The server refuses the late refresh.
    const { state } = await reader.refresh('succeeded', project.other);
    const refresh = page.waitForResponse((response) => response.request().method() === 'POST');
    await page.locator('[data-image-action="reindex-project"]').click();
    assert.equal((await refresh).status(), 409);
    assert.equal(posts.length, 1);
    assert.equal((await reader.state()).snapshotId, state.snapshotId, 'no other index was built');
  });
}

// The page asks for evidence that has just changed. Every answer arrives after
// the page has opened another project.
for (const [name, session, request, ask] of [
  ['Session', 'A', '/timeline', (view) => view.select('Text A')],
  ['Raw', 'B', '/raw/', (view) => view.page.locator('#detail [data-detail-action="raw"]').click()],
]) {
  test(`a late ${name} failure does not reach the next project`, timeout, async (t) => {
    const project = await jsonlProject(t, 'pi');
    // The page opens B, the later Session, so nothing has read A.
    await project.append('B', 'Next B');
    const reader = await openProject(t, 'pi', project);
    const view = await openViewer(t, reader.base);
    const { page, posts } = view;
    await view.event('Text B').locator('.eventHeader').click();
    await page.locator('#detail [data-detail-action="raw"]').waitFor();
    const { id } = (await reader.sessions()).find((item) => item.name === session);
    await replaceIn(project.file(session), 'Text ' + session, 'Text X');
    const answered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const late = [];
    const answerLate = async (route) => {
      const response = await route.fetch();
      if (route.request().url().includes(request)) answered.resolve(response.status());
      await release.promise;
      // The page may have cancelled this request.
      await route.fulfill({ response }).catch(() => {});
    };
    await page.route((url) => decodeURIComponent(url.href).includes(id), (route) => { late.push(answerLate(route)); });
    try {
      await ask(view);
      assert.equal(await answered.promise, 409);
      await page.locator('#projectSwitchControl').click();
      await page.locator('.projectItem[data-project-root]').filter({ hasText: 'project-two' }).click();
      await view.event('Text C').waitFor();
    } finally {
      release.resolve();
    }
    await Promise.all(late);
    // A later answer shows that the page has handled the others.
    await page.evaluate(async () => { await fetch('/api/state'); await new Promise(requestAnimationFrame); });
    assert.equal(posts.length, 1, 'only the project switch');
    assert.equal(await page.locator('[data-source-stale], [data-session-read-error]').count(), 0);
    assert.equal(await page.locator('#stateLine').getAttribute('data-state'), 'ready');
    assert.equal(await view.event('Text C').count(), 1);
    assert.equal((await reader.state()).repoRoot, project.other);
  });
}

test('a stale warning cannot refresh a project that replaced its own', timeout, async (t) => {
  const project = await jsonlProject(t, 'pi');
  const reader = await openProject(t, 'pi', project);
  const view = await openViewer(t, reader.base);
  await view.select('Text B');
  await view.event('Text B').waitFor();
  const content = await fsp.readFile(project.file('B'), 'utf8');
  await fsp.writeFile(project.file('B'), content.replace('Text B', 'Text X'));
  await view.event('Text B').locator('.eventHeader').click();
  const button = view.detail.locator('[data-detail-action="reindex-project"]');
  await button.waitFor();

  // A button from an earlier view does nothing.
  await button.evaluate((node) => { node.dataset.snapshot = 'earlier'; });
  await button.click();
  assert.deepEqual(view.posts, []);
  await button.evaluate((node, id) => { node.dataset.snapshot = id; }, (await reader.state()).snapshotId);

  // Another page selects another project. The server refuses the late refresh.
  const { state } = await reader.refresh('succeeded', project.other);
  await button.click();
  await view.page.waitForFunction(() => !document.querySelector('#detail [data-detail-action="reindex-project"]'));
  assert.equal(view.posts.length, 1);
  assert.equal((await reader.state()).snapshotId, state.snapshotId, 'no other index was built');
});

test('a stale warning does not cancel a project that is still opening', timeout, async (t) => {
  const project = await jsonlProject(t, 'pi');
  let release;
  const reader = await openProject(t, 'pi', project, { buildIndex: async (options) => {
    if (options.repoRoot === project.other) await new Promise((resolve) => { release = resolve; });
    return getSourceAdapter('pi').buildIndex(options);
  } });
  const view = await openViewer(t, reader.base, 'zh-CN');
  await view.select('Text B');
  await view.event('Text B').waitFor();
  const content = await fsp.readFile(project.file('B'), 'utf8');
  await fsp.writeFile(project.file('B'), content.replace('Text B', 'Text X'));
  await view.event('Text B').locator('.eventHeader').click();
  const button = view.detail.locator('[data-detail-action="reindex-project"]');
  await button.waitFor();
  const { job } = await reader.start(project.other);
  await button.click();
  await view.page.locator('#projectRefreshStatus').filter({ hasText: '正在索引另一个项目。请等待其完成后重试。' }).waitFor();
  release();
  await waitForJob(reader.base, job.id);
});

test('a failed retry keeps keyboard focus, and any later read restores the Session', timeout, async (t) => {
  const project = await jsonlProject(t, 'pi');
  const files = blockReads(t);
  const reader = await openProject(t, 'pi', project);
  const view = await openViewer(t, reader.base);
  await view.select('Text A');
  await view.event('Text A').waitFor();
  files.block(project.file('B'), 'EBUSY');
  await view.select('Text B');
  const retry = view.header.locator('[data-session-action="retry-timeline"]');
  await retry.waitFor();
  files.block(project.file('B'), 'EACCES');
  await retry.press('Enter');
  await view.header.filter({ hasText: texts['en-US'].denied }).waitFor();
  await view.page.waitForFunction(() => document.activeElement?.dataset.sessionAction === 'retry-timeline');
  files.unblock(project.file('B'));
  await view.page.locator('#layerSelect').evaluate((select) => {
    select.value = 'protocol';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await view.header.waitFor({ state: 'detached' });
  await view.page.locator('#analysisPanel [data-metric-action], #analysisPanel .metric').first().waitFor();
});

for (const arrival of ['before Raw loads', 'after Raw loads', 'after a return to Main']) {
  test(`a late Main analysis failure ${arrival} cannot replace the new Timeline`, timeout, async (t) => {
    const project = await jsonlProject(t, 'codex');
    await project.append('A', 'newer message', 2);
    const files = blockReads(t);
    const reader = await openProject(t, project.source, project);
    const view = await openViewer(t, reader.base);
    const { page } = view;
    await view.event('Text A').waitFor();
    await page.locator('#analysisPanel .metric').first().waitFor();

    // Hold the initial Main reads while the cold Session's analysis hits the lock.
    const analysis = Promise.withResolvers();
    const raw = Promise.withResolvers();
    const release = Promise.withResolvers();
    let firstMain = true;
    await page.route('**/api/sessions/*/analysis*', (route) => analysis.resolve(route), { times: 1 });
    await page.route('**/api/sessions/*/timeline*', async (route) => {
      if (new URL(route.request().url()).searchParams.get('layer') === 'raw') return raw.resolve(route);
      if (!firstMain) return route.continue();
      firstMain = false;
      await release.promise;
      await route.continue();
    });
    await page.route('**/api/file-suggestions*', async (route) => {
      await release.promise;
      await route.continue();
    }, { times: 1 });
    try {
      files.block(project.file('B'), 'EBUSY');
      await view.select('Text B');
      const old = await analysis.promise;
      const busy = await old.fetch();
      assert.equal(busy.status(), 503);
      files.unblock(project.file('B'));
      await page.locator('#layerSelect').selectOption('raw', { force: true });
      const next = await raw.promise;
      const success = await next.fetch();
      assert.equal(success.status(), 200);
      const events = page.locator('#timeline .event[data-event-id]');
      if (arrival !== 'before Raw loads') {
        await next.fulfill({ response: success });
        await events.first().waitFor();
      }
      if (arrival === 'after a return to Main') {
        await page.locator('#layerSelect').selectOption('main', { force: true });
        await page.waitForFunction(() => document.querySelectorAll('#timeline .event[data-event-id]').length === 1);
        await view.event('Text B').waitFor();
      }
      await old.fulfill({ response: busy });
      if (arrival === 'before Raw loads') {
        await page.locator('#analysisPanel .metric').first().waitFor({ state: 'detached' });
        await next.fulfill({ response: success });
      }
      release.resolve();
      await page.waitForLoadState('networkidle');
      assert.equal(await view.header.count(), 0);
      assert.equal(await events.count(), arrival === 'after a return to Main' ? 1 : 2);
      await page.locator('#analysisPanel .metric').first().waitFor();
    } finally {
      release.resolve();
    }
  });
}

async function openDeepProjectMatch(t, { failure, narrow, beforeOpen }) {
  const project = await jsonlProject(t, 'codex');
  for (let i = 2; i < 180; i++) await project.append('B', 'message ' + i, i);
  await project.append('B', 'last message marker180', 180);
  // Start with the newer Session so that B is cold when its card opens.
  await project.append('A', 'newer message', 181);
  const files = blockReads(t);
  const reader = await openProject(t, project.source, project);
  const view = await openViewer(t, reader.base);
  const { page } = view;
  await view.event('Text A').waitFor();
  if (narrow) await page.setViewportSize({ width: 390, height: 844 });
  await switchToProjectScope(page);
  await page.locator('#searchInput').fill('marker180');
  const card = page.locator('.projectResultCard').filter({ hasText: 'marker180' });
  const targetId = await card.getAttribute('data-project-result-session-id');
  const back = page.locator('#sessionHeader [data-search-back-to-project]');
  if (beforeOpen) await beforeOpen(view);
  if (failure) files.block(project.file('B'), failure);
  await card.click();
  if (failure) {
    await view.header.filter({ hasText: failure === 'EBUSY' ? texts['en-US'].busy : 'Internal server error' }).waitFor();
    files.unblock(project.file('B'));
  }
  return { ...view, card, targetId, back, retry: view.header.locator('[data-session-action="retry-timeline"]') };
}

async function expectVisibleMatch(page) {
  await page.waitForFunction(() => {
    const mark = document.querySelector('#timeline .event.selected mark.activeSearchMark');
    if (!mark || mark.textContent !== 'marker180') return false;
    const rect = mark.getBoundingClientRect();
    const pane = mark.closest('.timelinePane').getBoundingClientRect();
    return rect.top >= Math.max(0, pane.top) && rect.bottom <= Math.min(innerHeight, pane.bottom);
  });
}

for (const [failure, narrow] of [[''], ['EBUSY'], ['EIO'], ['EIO', true]]) {
  test(`project search reaches a deep match ${failure ? 'on retry after ' + failure : 'on the first read'}${narrow ? ' on a narrow screen' : ''}`, timeout, async (t) => {
    const { page, retry, back, targetId, posts } = await openDeepProjectMatch(t, { failure, narrow });
    if (failure) await retry.click();
    await expectVisibleMatch(page);
    await back.click();
    await page.waitForFunction((id) => document.activeElement?.dataset.projectResultSessionId === id, targetId);
    assert.equal(await page.locator('#searchInput').inputValue(), 'marker180');
    assert.deepEqual(posts, []);
  });
}

for (const [part, status, reason] of [['analysis', 403, 'permission_denied'], ['file-suggestions', 503, 'busy']]) {
  test(`a project match survives an unavailable ${part} read and its local retry`, timeout, async (t) => {
    const { page, header, posts } = await openDeepProjectMatch(t, {
      beforeOpen: async ({ page, event }) => {
        await page.route(`**/${part}?*`, async (route) => {
          await event('marker180').waitFor();
          await route.fulfill({ status, json: { error: 'unavailable', code: 'INDEXED_SOURCE_UNAVAILABLE', reason } });
        }, { times: 1 });
      },
    });
    const line = page.locator('#stateLine');
    const stats = page.locator('#analysisPanel .metric').filter({ hasText: 'Messages' }).filter({ hasText: '180' });
    const guidance = texts['en-US'][status === 403 ? 'denied' : 'busy'];
    await line.filter({ hasText: guidance }).waitFor();
    await expectVisibleMatch(page);
    assert.equal(await header.count(), 0);
    const timelines = [];
    page.on('request', (request) => { if (request.url().includes('/timeline?')) timelines.push(request.url()); });
    if (part === 'analysis') {
      await page.locator('#analysisPanel [data-analysis-retry]').click();
    } else {
      await stats.waitFor();
      await (await touchedFiles(page)).filter({ hasText: 'No touched files' }).waitFor();
      await page.keyboard.press('Escape');
    }
    await stats.waitFor();
    await page.waitForFunction(() => document.querySelector('#stateLine').dataset.state === 'ready');
    // Clicking the statistics retry scrolls the pane back up to the panel.
    assert.equal(await page.locator('#timeline .event.selected mark.activeSearchMark').innerText(), 'marker180');
    assert.deepEqual([timelines, posts], [[], []]);
  });
}

for (const [part, delayFiles] of [['analysis'], ['file-suggestions'], ['analysis', true]]) {
  const timing = delayFiles ? ' while files are pending' : '';
  test(`a project result switches from denied to stale on a local ${part} retry${timing}`, timeout, async (t) => {
    const files = Promise.withResolvers();
    const { page, header, posts } = await openDeepProjectMatch(t, {
      beforeOpen: async ({ page, event }) => {
        if (delayFiles) await page.route('**/file-suggestions?*', (route) => files.resolve(route));
        await page.route(`**/${part}?*`, async (route) => {
          await event('marker180').waitFor();
          await route.fulfill({ status: 403, json: {
            error: 'denied', code: 'INDEXED_SOURCE_UNAVAILABLE', reason: 'permission_denied',
          } });
        }, { times: 1 });
      },
    });
    const line = page.locator('#stateLine');
    await line.filter({ hasText: texts['en-US'].denied }).waitFor();
    if (delayFiles) await files.promise;
    else await expectVisibleMatch(page);
    await page.route(`**/${part}?*`, (route) => route.fulfill({
      status: 409, json: { error: 'changed', code: 'INDEXED_SOURCE_STALE' },
    }), { times: 1 });
    if (part === 'analysis') await page.locator('[data-analysis-retry]').click();
    else await touchedFiles(page);
    await header.locator('[data-session-action="reindex-project"]').waitFor();
    if (delayFiles) {
      // Completing the aborted sibling must not resume a stale card selection.
      await (await files.promise).continue();
      await page.waitForLoadState('networkidle');
      assert.equal(await page.locator('#timeline .event.selected').count(), 0);
    }
    assert.equal(await header.locator('[data-source-stale]').innerText(), texts['en-US'].stale);
    assert.equal(await line.innerText(), texts['en-US'].stale);
    assert.equal(await page.locator('[data-analysis-retry]').count(), 0);
    assert.deepEqual(posts, []);
  });
}

test('a stale source in a project card panel still requires a new index', timeout, async (t) => {
  const { page, header, posts } = await openDeepProjectMatch(t, {
    beforeOpen: async ({ page, event }) => {
      await page.route('**/file-suggestions?*', async (route) => {
        await event('marker180').waitFor();
        await route.fulfill({ status: 409, json: { error: 'changed', code: 'INDEXED_SOURCE_STALE' } });
      }, { times: 1 });
    },
  });
  await header.locator('[data-session-action="reindex-project"]').waitFor();
  assert.equal(await header.locator('[data-source-stale]').innerText(), texts['en-US'].stale);
  assert.equal(await page.locator('#timeline .event.selected').count(), 0);
  assert.deepEqual(posts, []);
});

for (const change of ['scope', 'query']) {
  test(`project search skips the old match when the ${change} changes during retry`, timeout, async (t) => {
    const { page, retry, back, card, event } = await openDeepProjectMatch(t, { failure: 'EBUSY' });
    // Hold the last part of opening the Session after its Timeline is visible.
    const release = Promise.withResolvers();
    await page.route('**/api/sessions/*/analysis*', async (route) => {
      await release.promise;
      await route.continue();
    });
    try {
      await retry.click();
      await event('marker180').waitFor();
      if (change === 'scope') {
        await back.click();
        await card.waitFor();
      } else {
        await Promise.all([
          page.waitForResponse((response) => response.url().includes('/timeline?')
            && new URL(response.url()).searchParams.get('q') === 'other'),
          page.locator('#searchInput').fill('other'),
        ]);
      }
    } finally {
      release.resolve();
    }
    await page.waitForLoadState('networkidle');
    assert.equal(await page.locator('body').getAttribute('data-search-scope'), change === 'scope' ? 'project' : 'session');
    assert.equal(await page.locator('#timeline .event.selected').count(), 0);
  });
}

// A fixed page that shows the record 'Text A'.
async function openExcerpt(t) {
  const project = await jsonlProject(t, 'deepseek-harness');
  const files = blockReads(t);
  const history = await startHistoryServer({ source: 'deepseek-harness', repo: project.repo, port: 0,
    [getSourceAdapter('deepseek-harness').homeOption]: project.home });
  t.after(() => history.close());
  const post = async (operation, body) => (await fetch(`${history.endpoint}/api/history/${operation}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
  const { items: [{ ref }] } = await post('search', { query: 'Text A', layer: 'main', presentation: 'full' });
  const { url } = await post('open', { refs: [ref] });
  const view = await openViewer(t, url);
  const proceed = view.page.locator('[data-history-action="continue"]');
  await proceed.and(view.page.locator(':enabled')).waitFor();
  return { ...view, project, files, proceed };
}

// The page cannot read on from there.
async function openBusyExcerpt(t) {
  const { project, files, proceed, ...view } = await openExcerpt(t);
  await fsp.utimes(project.file('A'), new Date(), new Date());
  files.block(project.file('A'), 'EBUSY');
  await proceed.click();
  await view.header.waitFor();
  return { ...view, project, files, line: view.page.locator('#stateLine'),
    recordError: view.page.locator('#historyEvidence [role="alert"]'),
    changeLanguage: (option) => view.page.locator('#localeSelect').selectOption(option, { force: true }) };
}

test('returning to a fixed History excerpt discards a late file filter retry from another Session', timeout, async (t) => {
  const { page, header, select, event, proceed, posts } = await openExcerpt(t);
  const line = page.locator('#stateLine');
  const filesB = (url) => url.pathname === '/api/file-suggestions' && url.searchParams.get('sessionId')?.includes(ids.B);
  await nameTouchedFiles(page);
  await page.route(filesB, async (route) => {
    // Wait for the Timeline to commit so it cannot retry this read itself.
    await event('Text B').waitFor();
    await route.fulfill({ status: 500, json: { error: 'Internal server error' } });
  }, { times: 1 });
  await select('Text B');
  await line.filter({ hasText: 'Internal server error' }).waitFor();
  const held = Promise.withResolvers();
  await page.route(filesB, (route) => held.resolve(route), { times: 1 });
  await touchedFiles(page);
  const retry = await held.promise;
  await page.keyboard.press('Escape');
  await page.locator('[data-history-action="return"]').click();
  await event('Text A').waitFor();
  await proceed.and(page.locator(':enabled')).waitFor();
  // The browser may have cancelled the retry when it left B.
  await retry.fulfill({ status: 403, json: {
    error: 'Access denied', code: 'INDEXED_SOURCE_UNAVAILABLE', reason: 'permission_denied',
  } });
  const response = await retry.request().response();
  if (response) await response.finished();
  await page.waitForLoadState('networkidle');
  const excerptState = await line.getAttribute('data-state');
  await proceed.click();
  await page.locator('body[data-history-reading="timeline"]').waitFor();
  await page.locator('#searchFileSuggestions [data-search-file-suggestion="a.txt"]').waitFor({ state: 'attached' });
  assert.deepEqual([excerptState, await line.getAttribute('data-state'), await header.count()], ['ready', 'ready', 0]);
  assert.deepEqual(posts, []);
});

test('a fixed History page retries from its excerpts', timeout, async (t) => {
  const { page, header, project, files } = await openBusyExcerpt(t);
  files.unblock(project.file('A'));
  await header.locator('[data-session-action="retry-timeline"]').click();
  await header.waitFor({ state: 'detached' });
  await page.locator('body[data-history-reading="timeline"]').waitFor();
});

test('the file filter follows a record that a fixed History page continues', timeout, async (t) => {
  const { page, header, event, select, proceed } = await openExcerpt(t);
  await nameTouchedFiles(page);
  await select('Text B');
  await event('Text B').waitFor();
  await (await touchedFiles(page)).filter({ hasText: 'b.txt' }).waitFor();
  await page.keyboard.press('Escape');
  await page.locator('[data-history-action="return"]').click();
  await event('Text A').waitFor();
  await proceed.click();
  await page.locator('body[data-history-reading="timeline"]').waitFor();
  await page.waitForLoadState('networkidle');
  assert.equal(await header.count(), 0);
  // The Timeline loaded the files already.
  assert.equal(await page.locator('#searchFileSuggestions').textContent().then((text) => text.includes('a.txt')), true);
});

test('a fixed History page explains a failed read in the current language', timeout, async (t) => {
  const { page, header, event, recordError, changeLanguage } = await openBusyExcerpt(t);
  assert.equal(await header.locator('.notice').innerText(), texts['en-US'].busy);
  const timelines = [];
  page.on('request', (request) => { if (request.url().includes('/timeline')) timelines.push(request.url()); });
  for (const [option, locale, earlier] of [['zh-CN', 'zh-CN', 'en-US'], ['en', 'en-US', 'zh-CN']]) {
    await changeLanguage(option);
    // The page opens the record again, and only this attempt counts.
    await recordError.filter({ hasText: texts[locale].busy }).waitFor();
    assert.equal(await header.count(), 0);
    assert.ok(!(await page.locator('body').innerText()).includes(texts[earlier].busy));
  }
  // The record stays, and the page does not load its Session instead.
  assert.equal(await event('Text A').count(), 1);
  assert.deepEqual(timelines, []);
});

test('a language change renews the notice of a Session that never loaded', timeout, async (t) => {
  const { page, header, line, select, event, project, files, recordError, changeLanguage } = await openBusyExcerpt(t);
  files.block(project.file('B'), 'EACCES');
  await select('Text B');
  await header.filter({ hasText: texts['en-US'].denied }).waitFor();
  await page.locator('[data-history-action="return"]').click();
  await recordError.filter({ hasText: texts['en-US'].busy }).waitFor();
  await changeLanguage('zh-CN');
  await recordError.filter({ hasText: texts['zh-CN'].busy }).waitFor();
  assert.equal(await header.locator('.notice').innerText(), texts['zh-CN'].denied);
  assert.equal(await line.innerText(), texts['zh-CN'].denied);
  files.unblock(project.file('B'));
  await header.locator('[data-session-action="retry-timeline"]').click();
  await event('Text B').waitFor();
  assert.deepEqual([await header.count(), await line.getAttribute('data-state')], [0, 'ready']);
});

test('opening an event reports a source that cannot be read', timeout, async (t) => {
  const project = await jsonlProject(t, 'pi');
  const files = blockReads(t);
  const reader = await openProject(t, 'pi', project);
  const id = (await reader.sessions()).find(({ name }) => name === 'B').id;
  // Learn the event ID elsewhere, so that this reader has not read Session B.
  const other = await openProject(t, 'pi', project);
  const { events: [{ id: eventId }] } = await other.read(`/api/sessions/${encodeURIComponent(id)}/timeline`);
  const view = await openViewer(t, reader.base);
  await view.select('Text A');
  await view.event('Text A').waitFor();
  files.block(project.file('B'), 'EACCES');
  const failure = (method, input) => view.page.evaluate(([name, value]) => window.sessionAnalyzer[name](value)
    .then(() => 'opened', ({ status, code }) => [status, code]), [method, input]);
  const denied = [403, 'INDEXED_SOURCE_UNAVAILABLE'];
  assert.deepEqual(await failure('openEvent', { sessionId: id, eventId, layer: 'main' }), denied);
  assert.deepEqual(await failure('showSearch', { sessionId: id, q: 'Text' }), denied);
  assert.equal(await view.header.locator('.notice').innerText(), texts['en-US'].denied);
  assert.deepEqual(view.posts, []);
});
