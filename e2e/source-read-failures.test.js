'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright');
const { switchToProjectScope } = require('./browser-helpers');
const { startHistoryServer } = require('../src/history-server');
const { blockReads, jsonlProject, openProject } = require('../test/helpers/jsonl-project');
const { getSourceAdapter } = require('../src/source-adapters');
const { startReader, waitForJob } = require('../test/helpers/snapshot-reader');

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
  },
  'zh-CN': {
    busy: '来源转录正在使用中。请稍等片刻后重试。',
    denied: '访问来源转录被拒绝。请恢复读取权限后重试。',
    stale: '建立当前索引后，来源转录已发生变化。请重新索引当前项目以加载最新详情。',
    fixed: '历史检索服务启动后，来源已发生变化，因此无法再核验这条证据。请重启该服务，重新搜索并打开新的结果。',
    reindex: '重新索引当前项目', retry: '重试图片',
    image: '图片预览无法加载。',
  },
};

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

async function openDeepProjectMatch(t, { busy }) {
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
  await switchToProjectScope(page);
  await page.locator('#searchInput').fill('marker180');
  const card = page.locator('.projectResultCard').filter({ hasText: 'marker180' });
  const targetId = await card.getAttribute('data-project-result-session-id');
  const back = page.locator('#sessionHeader [data-search-back-to-project]');
  if (busy) files.block(project.file('B'), 'EBUSY');
  await card.click();
  if (busy) {
    await view.header.filter({ hasText: texts['en-US'].busy }).waitFor();
    files.unblock(project.file('B'));
  }
  return { ...view, card, targetId, back, retry: view.header.locator('[data-session-action="retry-timeline"]') };
}

for (const busy of [false, true]) {
  test(`project search reaches a deep match ${busy ? 'on retry' : 'on the first read'}`, timeout, async (t) => {
    const { page, retry, back, targetId, posts } = await openDeepProjectMatch(t, { busy });
    if (busy) await retry.click();
    await page.waitForFunction(() => {
      const mark = document.querySelector('#timeline .event.selected mark.activeSearchMark');
      if (!mark || mark.textContent !== 'marker180') return false;
      const rect = mark.getBoundingClientRect();
      const pane = mark.closest('.timelinePane').getBoundingClientRect();
      return rect.top >= Math.max(0, pane.top) && rect.bottom <= Math.min(innerHeight, pane.bottom);
    });
    await back.click();
    await page.waitForFunction((id) => document.activeElement?.dataset.projectResultSessionId === id, targetId);
    assert.equal(await page.locator('#searchInput').inputValue(), 'marker180');
    assert.deepEqual(posts, []);
  });
}

for (const change of ['scope', 'query']) {
  test(`project search skips the old match when the ${change} changes during retry`, timeout, async (t) => {
    const { page, retry, back, card, event } = await openDeepProjectMatch(t, { busy: true });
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

test('a fixed History page retries from its excerpts', timeout, async (t) => {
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
  await fsp.utimes(project.file('A'), new Date(), new Date());
  files.block(project.file('A'), 'EBUSY');
  await proceed.click();
  await view.header.waitFor();
  files.unblock(project.file('A'));
  await view.header.locator('[data-session-action="retry-timeline"]').click();
  await view.header.waitFor({ state: 'detached' });
  await view.page.locator('body[data-history-reading="timeline"]').waitFor();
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
