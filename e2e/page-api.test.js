'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { createHistoryService } = require('../src/history-service');
const { createStaticExportFixture } = require('../scripts/static-export-fixture');
const { startStaticSite } = require('./static-site-helpers');

async function addFoldedOutputFixture(fixture) {
  const id = 'e34db015-11af-4945-864c-da34fdcc3138';
  const rows = [
    { type: 'session_meta', payload: { id, cwd: fixture.repo } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'A visible browser call target.' }] } },
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'exec-b4', turn_id: 'b4',
      input: 'const result = await tools.exec_command({ cmd: "node --version" }); text(result);' } },
    { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'exec-b4',
      output: 'Script running with cell ID g2:7373\nfolded-b4-output-needle' } },
    { type: 'response_item', payload: { type: 'function_call', name: 'wait', call_id: 'wait-b4',
      arguments: '{"cell_id":"g2:7373"}' } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'wait-b4', output: 'Script completed\nOutput:\nFinal browser output' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'A visible following event.' }] } },
  ];
  const start = Date.parse('2026-11-22T04:00:00Z');
  const directory = path.join(fixture.codexHome, 'sessions', '2026', '11', '22');
  await fs.mkdir(directory, { recursive: true });
  const content = rows.map((row, index) => JSON.stringify({ ...row, timestamp: new Date(start + 1_000 * index).toISOString() })).join('\n');
  await fs.writeFile(path.join(directory, `rollout-2026-11-22T04-00-00-${id}.jsonl`), `${content}\n`);
  return id;
}

async function startViewer(t, fixture, mode) {
  if (mode === 'static') return (await startStaticSite(t, fixture)).url;
  const service = await createHistoryService({
    source: 'codex', codexHome: fixture.codexHome, repo: fixture.repo, projectPathSemantics: 'posix',
  });
  t.after(() => service.close());
  const server = service.createViewerServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}/`;
}

function invoke(page, name, args) {
  return page.evaluate(([method, options]) => globalThis.sessionAnalyzer[method](options), [name, args]);
}

function resultGroups(results) {
  const counts = new Map();
  for (const result of results) counts.set(result.sessionId, (counts.get(result.sessionId) || 0) + 1);
  return [...counts];
}

async function assertProjectResults(page, matches) {
  const actual = await page.locator('.projectResultCard').evaluateAll((cards) => cards.map((card) => [
    card.dataset.projectResultSessionId, Number(card.querySelector('.projectResultCount').textContent.match(/\d+/)[0]),
  ]));
  assert.deepEqual(actual, resultGroups(matches));
}

async function assertSelected(page, eventId) {
  await page.waitForFunction((id) => document.querySelector('#timeline article.selected')?.dataset.eventId === id
    && document.querySelector('#detail .inspector'), eventId);
  assert(await page.locator('#timeline article.selected').evaluate((card) => {
    const bounds = card.querySelector('.eventHeader').getBoundingClientRect();
    const pane = card.closest('.timelinePane').getBoundingClientRect();
    return bounds.bottom > pane.top && bounds.top < pane.bottom;
  }));
}

for (const mode of ['server', 'static']) {
  test(`${mode} page API searches, opens, restores and reads without a second tab`, { timeout: 120000 }, async (t) => {
    const fixture = await createStaticExportFixture({ profile: 'small' });
    t.after(() => fs.rm(fixture.directory, { recursive: true, force: true }));
    const foldedSessionId = await addFoldedOutputFixture(fixture);
    const url = await startViewer(t, fixture, mode);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US' });
    const page = await context.newPage();
    const requests = [];
    const errors = [];
    page.on('request', (request) => requests.push(new URL(request.url())));
    page.on('pageerror', (error) => errors.push(error.message));
    // The page API is visible before the static transport has loaded. Even
    // an explicit current read must never fall back to the live server.
    if (mode === 'static') {
      const config = Promise.withResolvers();
      await page.route('**/static-config.json', async route => {
        await config.promise;
        await route.continue();
      }, { times: 1 });
      await page.goto(url);
      await page.evaluate(() => {
        const api = globalThis.sessionAnalyzer;
        window.earlyReads = Promise.allSettled([api.getSnapshot(), api.listSessions({ current: true })]);
      });
      config.resolve();
      const values = await page.evaluate(async () => (await window.earlyReads).map(({ value, reason }) =>
        reason ? [reason.status, reason.code] : value.indexRevision));
      assert.equal(requests.some(request => request.pathname.startsWith('/api/')), false, JSON.stringify(values));
      assert.match(values[0], /^[\da-f]{64}$/);
      assert.equal(values[1], values[0]);
    } else await page.goto(url);
    await page.locator('#timeline article[data-event-id]').first().waitFor({ state: 'attached' });
    assert.equal(await page.evaluate(() => globalThis.sessionAnalyzer.version), 1);
    const pin = await invoke(page, 'getSnapshot', {});
    if (mode === 'static') {
      assert.equal(typeof pin.indexRevision, 'string');
      assert.deepEqual(Object.keys(pin), ['indexRevision']);
      const outcomes = await page.evaluate(async () => {
        const api = window.sessionAnalyzer;
        const { indexRevision } = await api.getSnapshot();
        const other = (indexRevision[0] === 'a' ? 'b' : 'a') + indexRevision.slice(1);
        return Promise.all(['', 0, 1, other].map(async value => {
          try { return await api.listSessions({ indexRevision: value }); }
          catch ({ status, code }) { return [status, code]; }
        }));
      });
      assert.deepEqual(outcomes, [[400, 'INVALID_INDEX_REVISION'], [400, 'INVALID_INDEX_REVISION'],
        [409, 'INDEX_REVISION_RETIRED'], [409, 'INDEX_REVISION_RETIRED']]);
    } else {
      assert.ok(pin.snapshotId);
      assert.equal(pin.indexRevision, 1);
    }

    const q = '共同检索';
    const project = { q, layer: 'main', kind: 'user_message' };
    const sessions = await invoke(page, 'listSessions', pin);
    assert.ok(sessions.total > 1);
    const baseline = await invoke(page, 'searchEvents', { ...project, limit: 100 });
    assert.ok(baseline.total > 1 && baseline.total <= 100);
    const shown = await invoke(page, 'showSearch', project);
    assert.equal(shown.permalink.includes('snapshotId'), false);
    assert.equal(shown.total, baseline.total);
    assert.equal(new URL(page.url()).hash, shown.permalink);
    await assertProjectResults(page, baseline.results);
    for (const [sessionId] of resultGroups(baseline.results)) {
      const result = page.locator(`.projectResultCard[data-project-result-session-id="${sessionId}"]`);
      await result.click();
      const expected = baseline.results.filter((item) => item.sessionId === sessionId).map((item) => item.eventId);
      await page.waitForFunction((count) => document.querySelectorAll('#timeline article.searchHit').length === count, expected.length);
      assert.deepEqual(await page.locator('#timeline article.searchHit').evaluateAll((cards) => cards.map((card) => card.dataset.eventId)), expected);
      await invoke(page, 'showSearch', project);
    }
    const tool = await page.evaluate(async () => {
      try { await globalThis.sessionAnalyzer.showSearch({ q: '共同检索', tool: 'exec' }); }
      catch (error) { return error.code; }
    });
    assert.equal(tool, 'UNSUPPORTED_IN_UI');
    await assertProjectResults(page, baseline.results);
    const protocol = { q: 'fixture-protocol-only-needle', layer: 'protocol' };
    const protocolMatches = await invoke(page, 'searchEvents', protocol);
    assert.equal(protocolMatches.total, 1);
    assert.equal((await invoke(page, 'showSearch', protocol)).total, protocolMatches.total);
    const structural = { q: 'common-term', layer: 'main', kind: 'patch', status: 'success', file: 'src/synthetic.js' };
    const structuralMatches = await invoke(page, 'searchEvents', structural);
    assert.ok(structuralMatches.total > 0);
    assert.equal((await invoke(page, 'showSearch', structural)).total, structuralMatches.total);
    const scoped = { ...project, sessionId: baseline.results[0].sessionId };
    assert.equal((await invoke(page, 'showSearch', scoped)).total, (await invoke(page, 'searchEvents', scoped)).total);

    const visible = (await invoke(page, 'searchEvents', { q: 'visible browser call target', sessionId: foldedSessionId })).results[0];
    assert.ok(visible);
    const savedSearch = await invoke(page, 'showSearch', project);
    const visibleOpen = await invoke(page, 'openEvent', { permalink: visible.permalink, q: 'visible browser call target' });
    assert.equal(visibleOpen.highlight, 'shown');
    assert.equal(new URL(page.url()).hash, visibleOpen.permalink);
    await assertSelected(page, visible.eventId);
    await page.locator('mark.searchMark').first().waitFor({ state: 'visible' });
    await page.goBack();
    await page.locator('.projectResultCard').first().waitFor();
    assert.equal(new URL(page.url()).hash, savedSearch.permalink);
    await assertProjectResults(page, baseline.results);
    await page.reload();
    await page.locator('.projectResultCard').first().waitFor();
    await assertProjectResults(page, baseline.results);

    const folded = (await invoke(page, 'searchEvents', { q: 'folded-b4-output-needle', sessionId: foldedSessionId })).results[0];
    assert.ok(folded);
    const foldedOpen = await invoke(page, 'openEvent', { ...folded, q: 'folded-b4-output-needle', permalink: undefined });
    assert.equal(foldedOpen.highlight, 'not-rendered');
    await assertSelected(page, folded.eventId);
    const trace = page.locator('#detail .codeModeTrace').filter({ hasText: 'folded-b4-output-needle' });
    assert.equal(await trace.getAttribute('open'), null);
    assert.equal(await trace.locator('mark.searchMark').count(), 0);
    const missing = await invoke(page, 'openEvent', { permalink: folded.permalink, q: 'a completely absent word' });
    assert.equal(missing.highlight, 'no-hit');
    await assertSelected(page, folded.eventId);
    await page.reload();
    await assertSelected(page, folded.eventId);

    const input = { sessionId: visible.sessionId, eventId: visible.eventId, layer: visible.layer };
    const read = await invoke(page, 'readAround', { ...input, before: 0, after: 0 });
    assert.equal(read.events[0].id, visible.eventId);
    const event = await invoke(page, 'getEvent', input);
    assert.equal(event.id, visible.eventId);
    assert.ok(await invoke(page, 'getEventDetail', input));
    const rawId = event.rawRefs[0].rawId;
    assert.ok(await invoke(page, 'getRawRecord', { sessionId: visible.sessionId, rawId }));
    const ref = new URLSearchParams(visible.permalink.slice(1)).get('ref');
    assert.equal((await invoke(page, 'resolveRef', ref)).target.eventId, visible.eventId);
    await page.setViewportSize({ width: 900, height: 850 });
    await invoke(page, 'openEvent', { permalink: visible.permalink });
    const inlineDetail = page.locator('#timeline article.selected.pageNavigationInlineDetail > .eventBody');
    await inlineDetail.waitFor({ state: 'visible' });
    assert.ok((await inlineDetail.boundingBox()).height <= 0.24 * 850 + 2);
    assert.equal(context.pages().length, 1);
    if (mode === 'static') {
      await page.route('**/static-config.json', route => route.fulfill({ status: 500 }));
      await page.goto(url);
      const failed = await page.evaluate(async pin => {
        const api = window.sessionAnalyzer;
        return (await Promise.allSettled([api.listSessions(pin), api.listSessions({ ...pin, current: true }),
          api.listSessions({ indexRevision: 'bad' }), api.listSessions({ indexRevision: 'bad', current: true }),
        ])).map(({ reason }) => [reason?.status, reason?.code]);
      }, pin);
      assert.deepEqual(failed, [[500, 'STATIC_EXPORT_INVALID'], [500, 'STATIC_EXPORT_INVALID'],
        [400, 'INVALID_INDEX_REVISION'], [400, 'INVALID_INDEX_REVISION']]);
    }
    assert.deepEqual(errors, []);
    const origin = new URL(url).origin;
    assert(requests.every((request) => request.origin === origin));
    assert.equal(requests.some((request) => request.pathname.startsWith('/api/')), mode === 'server');
    assert.equal(requests.some((request) => request.pathname.endsWith('/static-config.json')), mode === 'static');
  });
}
