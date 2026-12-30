'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');
const { startReader, locators, waitForJob } = require('../test/helpers/snapshot-reader');
const { restartReader } = require('../test/helpers/restart-reader');
const { readLiveFolds } = require('./browser-helpers');

const timeout = { timeout: 60000 };
const rawButton = '#detail [data-detail-action="raw"]';
const imageSelector = '#detail .imagePreviewGrid img';
const rawRoute = /\/api\/(?:sessions\/[^/]+\/raw\/|raw\?)/;
const detailRoute = /\/events\/[^/]+\/detail(?:\?|$)/;

async function tabs(t, reader) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ locale: 'en-US' });
  context.setDefaultTimeout(10000);
  const outside = [];
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === reader.base) return route.continue();
    outside.push(route.request().url());
    return route.abort();
  });
  t.after(() => assert.deepEqual(outside, []));
  const page = await context.newPage();
  const writer = await context.newPage();
  await writer.goto(reader.base);
  const requests = [];
  page.on('request', request => requests.push(new URL(request.url())));
  const start = repoRoot => writer.evaluate(async target => (await fetch('/api/project', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repoRoot: target }),
  })).json(), repoRoot);
  const rebuild = (repo, failure = false) => reader.rebuild(repo, { start, failure });
  return { page, writer, requests, rebuild };
}

async function inspect(page, base, version = 'A') {
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  const card = page.locator('#timeline .event[data-event-id]').filter({ hasText: 'SNAPSHOT_' + version }).first();
  await card.locator('.eventHeader').click();
  await page.locator(rawButton).waitFor();
  await page.evaluate(() => {
    window.mixed = false;
    new MutationObserver(() => {
      if (document.querySelector('#timeline')?.innerText.includes('SNAPSHOT_A')
          && document.querySelector('#detail')?.innerText.includes('SNAPSHOT_B')) window.mixed = true;
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  return card;
}

async function pixel(page) {
  // Detail hydration can replace a lazy image before its first paint. Only
  // decode the current, loaded element. A detached one may never load.
  const loaded = await page.waitForFunction(selector => {
    const image = document.querySelector(selector);
    return image?.complete && image.naturalWidth === 1 && image.naturalHeight === 1 && image;
  }, imageSelector);
  return loaded.evaluate(async image => {
    await image.decode();
    if (!image.isConnected) throw new Error('Preview was detached while decoding');
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    return [...ctx.getImageData(0, 0, 1, 1).data];
  });
}

function assertPin(url, state) {
  assert.deepEqual(url.searchParams.getAll('indexRevision'), [String(state.indexRevision)], url.href);
  assert.deepEqual(url.searchParams.getAll('snapshotId'), [state.snapshotId], url.href);
}

async function holdBeforeServer(page, matcher) {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route(matcher, async route => {
    started.resolve(new URL(route.request().url()));
    await release.promise;
    await route.continue();
  }, { times: 1 });
  return { started: started.promise, release: release.resolve };
}

test('page reads wait for the initial state and use the first displayed snapshot', timeout, async t => {
  const reader = await startReader(t, 'codex');
  const { page, requests } = await tabs(t, reader);
  const { input, record } = await locators(reader.base);
  const hold = await holdBeforeServer(page, '**/api/state*');
  await page.goto(reader.base);
  await hold.started;
  await page.evaluate(({ input, record }) => {
    const api = window.sessionAnalyzer;
    window.earlyReads = Promise.allSettled([
      api.getSnapshot(), api.searchEvents({ q: 'SNAPSHOT_A' }), api.listSessions(),
      api.getEvent(input), api.getEventDetail(input), api.readAround({ ...input, includeDetail: true }),
      api.getRawRecord({ sessionId: input.sessionId, rawId: record.rawId }),
      api.getRawRecord({ file: record.file, line: record.line }),
      api.showSearch({ q: 'SNAPSHOT_A', sessionId: input.sessionId }),
    ]);
  }, { input, record });
  const before = requests.filter(url => url.pathname.startsWith('/api/')).map(url => url.pathname);
  hold.release();
  const results = await page.evaluate(async () => (await window.earlyReads).map(({ value, reason }) =>
    reason ? [reason.status, reason.code] : value));
  assert.deepEqual(before, ['/api/state']);
  assert.deepEqual(results[0], { indexRevision: reader.initial.indexRevision, snapshotId: reader.initial.snapshotId });
  assert.equal(results[1].total, 1);
  assert.equal(results[2].sessions[0].id, input.sessionId);
  for (const result of results.slice(3, -1)) assert.match(JSON.stringify(result), /SNAPSHOT_A/);
  assert.equal(results.at(-1).total, 1);
  assert.equal(new URL(page.url()).hash, results.at(-1).permalink);
  for (const url of requests.filter(url => /^\/api\/(?:sessions|raw)/.test(url.pathname))) assertPin(url, reader.initial);
});

test('early page navigation reports an initial Session list failure without changing the UI', timeout, async t => {
  const reader = await startReader(t, 'codex');
  const { page } = await tabs(t, reader);
  const { input } = await locators(reader.base);
  const hold = await holdBeforeServer(page, '**/api/state*');
  await page.route(/\/api\/sessions\?/, route => route.fulfill({
    status: 500, json: { error: 'Synthetic list failure', code: 'INITIAL_LIST_FAILED' },
  }), { times: 1 });
  await page.goto(reader.base);
  await hold.started;
  await page.evaluate(sessionId => {
    window.earlySearch = window.sessionAnalyzer.showSearch({ q: 'SNAPSHOT_A', sessionId })
      .catch(({ status, code }) => [status, code]);
  }, input.sessionId);
  hold.release();
  assert.deepEqual(await page.evaluate(() => window.earlySearch), [500, 'INITIAL_LIST_FAILED']);
  assert.equal(await page.locator('#searchInput').inputValue(), '');
  assert.equal(new URL(page.url()).hash, '');
  const list = await page.evaluate(() => window.sessionAnalyzer.listSessions());
  assert.equal(list.sessions[0].id, input.sessionId);
});

test('a fresh project chooser reports an unavailable index without waiting for a selection', timeout, async t => {
  const reader = await startReader(t, 'pi');
  const { page, writer, requests } = await tabs(t, reader);
  const status = await writer.evaluate(async codexHome => (await fetch('/api/source', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: 'codex', codexHome }),
  })).status, reader.home);
  assert.equal(status, 200);
  const hold = await holdBeforeServer(page, '**/api/state*');
  await page.goto(reader.base);
  await hold.started;
  await page.evaluate(() => {
    const api = window.sessionAnalyzer;
    window.checkUnavailable = async () => (await Promise.allSettled([
      api.getSnapshot(), api.searchEvents({ q: 'test' }), api.listSessions(), api.showSearch({ q: 'test' }),
    ])).map(({ reason }) => [reason?.status, reason?.code]);
    window.earlyReads = window.checkUnavailable();
  });
  hold.release();
  const expected = Array(4).fill([409, 'INDEX_UNAVAILABLE']);
  assert.deepEqual(await page.evaluate(() => window.earlyReads), expected);
  await page.locator('body[data-project-mode="selecting"]').waitFor();
  assert.deepEqual(await page.evaluate(() => window.checkUnavailable()), expected);
  assert.equal(requests.some(url => url.pathname.startsWith('/api/sessions')), false);
});

test('a delayed Claude preview cannot put a green pixel beside the red snapshot text', timeout, async t => {
  const reader = await startReader(t, 'claude-code');
  const { page, writer, requests, rebuild } = await tabs(t, reader);
  await inspect(writer, reader.base);
  assert.deepEqual(await pixel(writer), [255, 0, 0, 255]);
  const hold = await holdBeforeServer(page, '**/image-previews/**');
  const old = await inspect(page, reader.base);
  const request = await hold.started;
  const originalImage = await page.locator(imageSelector).first().elementHandle();
  const first = requests.length;
  const pending = page.waitForResponse(response => response.url() === request.href);
  assert.equal(await reader.write('B'), reader.size);
  const next = await rebuild();
  hold.release();
  const response = await pending;
  if (response.ok()) t.diagnostic(JSON.stringify({ url: request.href, pixel: await pixel(page), old: await old.innerText() }));
  assert.equal(response.status(), 409);
  assert.equal((await response.json()).code, 'INDEX_REVISION_RETIRED');
  assertPin(request, reader.initial);
  await page.locator('#timeline .event').filter({ hasText: 'SNAPSHOT_B' }).first().waitFor();
  assert.equal(await originalImage.evaluate(image => image.naturalWidth), 0);
  assert.equal(await page.evaluate(() => window.mixed), false);
  assert.equal(requests.slice(first).filter(url => url.pathname === '/api/state').length, 1);
  await inspect(writer, reader.base, 'B');
  assert.deepEqual(await pixel(writer), [0, 255, 0, 255]);
  assertPin(new URL(await writer.locator(imageSelector).first().getAttribute('src'), reader.base), next);
});

for (const mode of ['session', 'legacy', 'other project']) {
  test('Raw stays with the originating Timeline across replacement – ' + mode, timeout, async t => {
    const switching = mode === 'other project';
    const reader = await startReader(t, switching ? 'pi' : 'codex');
    const { page, writer, requests, rebuild } = await tabs(t, reader);
    if (mode === 'legacy') {
      await page.route('**/timeline?*', async route => {
        const response = await route.fetch();
        const body = await response.json();
        const row = body.events.find(event => event.preview.includes('SNAPSHOT_'));
        const { file, line } = row.rawRefs[0];
        row.rawRefs = [{ file, line }];
        await route.fulfill({ response, json: body });
      });
    }
    await inspect(page, reader.base);
    let cursor;
    if (switching) {
      await page.locator('#detail [data-pi-copy-entry]').waitFor();
      const { input } = await locators(reader.base);
      cursor = await page.evaluate(async target =>
        (await window.sessionAnalyzer.readAround({ ...target, before: 0, after: 0 })).afterCursor, input);
      assert.ok(cursor);
    }
    if (!switching) await reader.write('B');
    await rebuild(switching ? reader.other : reader.repo);
    const first = requests.length;
    const pending = page.waitForResponse(rawRoute);
    await page.locator(rawButton).click();
    const response = await pending;
    const body = await response.json();
    if (response.ok()) {
      await page.locator('#detail .rawRefsView pre').first().waitFor();
      t.diagnostic(JSON.stringify({ url: response.url(), marker: body.raw.includes('SNAPSHOT_B'), mixed: await page.evaluate(() => window.mixed) }));
    }
    assert.equal(response.status(), 409);
    assert.equal(body.code, 'INDEX_REVISION_RETIRED');
    const url = new URL(response.url());
    assert.equal(url.pathname === '/api/raw', mode === 'legacy');
    assertPin(url, reader.initial);
    if (switching) {
      await page.locator('#stateLine').filter({ hasText: 'Reload' }).waitFor();
      assert.doesNotMatch(await page.locator('body').innerText(), /SNAPSHOT_[AB]/);
      const stale = await page.evaluate(async cursor => {
        try { return await window.sessionAnalyzer.readAround({ cursor }); }
        catch ({ status, code }) { return { status, code }; }
      }, cursor);
      assert.deepEqual(stale, { status: 409, code: 'STALE_CURSOR' });
      assert.equal(requests.slice(first).filter(url => url.pathname.startsWith('/api/sessions')).length, 1);
    } else {
      await page.locator('#timeline').getByText('SNAPSHOT_B', { exact: false }).first().waitFor();
    }
    assert.equal(requests.slice(first).filter(url => url.pathname === '/api/state').length, 1);
    assert.equal(await page.evaluate(() => window.mixed), false);
    await inspect(writer, reader.base, 'B');
    await writer.locator(rawButton).click();
    await writer.locator('#detail .rawRefsView pre').filter({ hasText: 'SNAPSHOT_B' }).waitFor();
  });
}

test('switching the Qoder title database for the same project requires an explicit reload', timeout, async t => {
  const reader = await startReader(t, 'qoder');
  const { page, writer, requests, rebuild } = await tabs(t, reader);
  await inspect(page, reader.base);
  assert.match(await page.locator('#sessionList').innerText(), /Desktop title A/);
  const config = { home: reader.home, desktopDb: reader.otherDesktopDb };
  await writer.evaluate(async qoder => {
    const response = await fetch('/api/source', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'qoder', sourceConfigs: { qoder } }),
    });
    if (!response.ok) throw new Error(await response.text());
  }, config);
  const next = await rebuild();
  assert.equal(next.sourceConfigs.qoder.desktopDb, config.desktopDb);
  assert.equal(next.projectPathPolicyId, reader.initial.projectPathPolicyId);
  assert.equal(next.projectPath.key, reader.initial.projectPath.key);
  await inspect(writer, reader.base);
  assert.match(await writer.locator('#sessionList').innerText(), /Desktop title B/);
  const first = requests.length;
  const pending = page.waitForResponse(rawRoute);
  await page.locator(rawButton).click();
  const response = await pending;
  assert.equal(response.status(), 409);
  assertPin(new URL(response.url()), reader.initial);
  await page.waitForFunction(() => document.querySelector('#stateLine').textContent.includes('Reload')
    || document.querySelector('#sessionList').textContent.includes('Desktop title B'));
  assert.doesNotMatch(await page.locator('body').innerText(), /Desktop title [AB]|SNAPSHOT_A/);
  assert.match(await page.locator('#stateLine').innerText(), /Reload/);
  assert.equal(requests.slice(first).filter(url => url.pathname.startsWith('/api/sessions')).length, 1);
  await page.reload();
  await page.locator('#sessionList').getByText('Desktop title B').first().waitFor();
});

test('an old page retires its reads and cursors while the other tab has no selected project', timeout, async t => {
  const reader = await startReader(t, 'pi');
  const { page, writer, requests } = await tabs(t, reader);
  const { input } = await locators(reader.base);
  await inspect(page, reader.base);
  const cursor = await page.evaluate(async target =>
    (await window.sessionAnalyzer.readAround({ ...target, before: 0, after: 0 })).afterCursor, input);
  assert.ok(cursor);
  const status = await writer.evaluate(async codexHome => {
    const response = await fetch('/api/source', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'codex', codexHome }),
    });
    if (!response.ok) throw new Error(await response.text());
    return (await fetch('/api/state')).status;
  }, reader.home);
  assert.equal(status, 409);
  const first = requests.length;
  const errors = await page.evaluate(async ({ cursor, input }) => {
    const api = window.sessionAnalyzer;
    const outcomes = await Promise.allSettled([
      api.readAround({ cursor }), api.readAround(input), api.getEvent({ ...input, current: true }),
      api.getEvent({ ...input, current: true, indexRevision: 0 }),
      api.getEvent({ ...input, current: true, snapshotId: 'malformed' }),
    ]);
    return outcomes.map(({ reason }) => [reason?.status, reason?.code]);
  }, { cursor, input });
  assert.deepEqual(errors, [[409, 'STALE_CURSOR'], [409, 'INDEX_REVISION_RETIRED'], [409, 'INDEX_UNAVAILABLE'],
    [400, 'INVALID_INDEX_REVISION'], [400, 'INVALID_SNAPSHOT_ID']]);
  assert.equal(requests.slice(first).some(url => url.pathname.startsWith('/api/sessions')), false);
});

test('a failed refresh keeps the displayed snapshot readable and a same-scope rebuild keeps manual folds', timeout, async t => {
  const reader = await startReader(t, 'codex');
  const { page, requests, rebuild } = await tabs(t, reader);
  const card = await inspect(page, reader.base);
  await rebuild(reader.repo, true);
  await page.locator(rawButton).click();
  await page.locator('#detail .rawRefsView pre').filter({ hasText: 'SNAPSHOT_A' }).waitFor();
  await card.locator('.eventToggle').click();
  const saved = await readLiveFolds(page);
  assert.ok(saved);
  assert.ok(!saved.includes(reader.initial.snapshotId));
  const id = await card.getAttribute('data-event-id');
  const sessionId = await page.locator('.sessionItem.active').getAttribute('data-session-id');
  assert.equal(JSON.parse(saved)[sessionId][id], 'collapsed');
  const collapsed = () => page.locator('#timeline .event[data-event-id="' + id + '"]:not(.expanded)').waitFor();
  await collapsed();
  await reader.write('B');
  await page.locator('#projectRefreshBtn').click();
  await page.waitForFunction(() => document.querySelector('#timeline')?.textContent.includes('SNAPSHOT_B'));
  await collapsed();
  assert.equal(await readLiveFolds(page), saved);
  assertPin(requests.find(url => rawRoute.test(url.href)), reader.initial);
});

test('page API pins direct getters and every intermediate Detail, then retires the cursor', timeout, async t => {
  const reader = await startReader(t, 'codex');
  const { page, requests, rebuild } = await tabs(t, reader);
  const { input, record } = await locators(reader.base);
  await inspect(page, reader.base);
  const calls = [
    ['getEvent', input], ['getEventDetail', input],
    ['getRawRecord', { sessionId: input.sessionId, rawId: record.rawId }],
    ['getRawRecord', { file: record.file, line: record.line }],
  ];
  const invoke = (name, options) => page.evaluate(async ([method, args]) => {
    try { return await window.sessionAnalyzer[method](args); }
    catch ({ status, code }) { return { status, code }; }
  }, [name, options]);
  const pin = { indexRevision: reader.initial.indexRevision, snapshotId: reader.initial.snapshotId };
  assert.deepEqual(await invoke('getSnapshot'), pin);
  for (const [method, args] of calls) assert.match(JSON.stringify(await invoke(method, { ...args, ...pin })), /SNAPSHOT_A/);
  const window = await invoke('readAround', { ...input, before: 0, after: 0 });
  assert.ok(window.afterCursor);
  const hold = await holdBeforeServer(page, detailRoute);
  const reading = invoke('readAround', { ...input, includeDetail: true });
  const url = await hold.started;
  await reader.write('B');
  await rebuild();
  hold.release();
  const result = await reading;
  const old = await Promise.all(calls.map(([method, args]) => invoke(method, { ...args, ...pin })));
  const stale = await invoke('readAround', { cursor: window.afterCursor });
  t.diagnostic(JSON.stringify({ detail: url.href, result: result.code, stale: stale.code,
    old: old.map(value => value.code || JSON.stringify(value).includes('SNAPSHOT_B')) }));
  assert.deepEqual(result, { status: 409, code: 'INDEX_REVISION_RETIRED' });
  assert.deepEqual(stale, { status: 409, code: 'STALE_CURSOR' });
  for (const value of old) assert.deepEqual(value, result);
  assertPin(url, reader.initial);
  for (const request of requests.filter(url => /^\/api\/(?:sessions|file-suggestions|raw)/.test(url.pathname))) {
    assertPin(request, reader.initial);
  }
  assert.ok(!window.anchor.permalink.includes('indexRevision'));
  assert.ok(!window.anchor.permalink.includes(pin.snapshotId));
  assert.deepEqual(await invoke('getSnapshot'), pin);
  assert.deepEqual(await invoke('getEvent', { ...input, snapshotId: pin.snapshotId, current: true }), result);
  assert.deepEqual(await invoke('getEvent', input), result);
  assert.deepEqual(await invoke('getEvent', { ...input, ...pin, current: true }), result);
  assert.match(JSON.stringify(await invoke('getEvent', { ...input, current: true })), /SNAPSHOT_B/);
  assert.match(await page.locator('#timeline').innerText(), /SNAPSHOT_A/);
  assert.doesNotMatch(await page.locator('body').innerText(), /SNAPSHOT_B/);
});

test('readAround keeps its captured locale when the UI changes language on the same lease', timeout, async t => {
  const reader = await startReader(t, 'codex');
  const { page, requests } = await tabs(t, reader);
  const { input } = await locators(reader.base);
  await inspect(page, reader.base);
  await page.waitForLoadState('networkidle');
  const first = requests.length;
  const hold = await holdBeforeServer(page, detailRoute);
  const reading = page.evaluate(async input => {
    try {
      const api = window.sessionAnalyzer;
      const result = await api.readAround({ ...input, includeDetail: true, before: 0, after: 0 });
      const continued = await api.readAround({ cursor: result.afterCursor });
      return [result.anchor.preview, continued.anchor.preview];
    } catch (error) { return error.code; }
  }, input);
  await hold.started;
  const changed = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === '/api/sessions' && url.searchParams.get('locale') === 'zh-CN';
  });
  await page.locator('#localeSelect').selectOption('zh-CN', { force: true });
  await changed;
  hold.release();
  assert.deepEqual(await reading, ['SNAPSHOT_A', 'Tail']);
  assert.equal(requests.slice(first).filter(url => detailRoute.test(url.href)
    && url.searchParams.get('locale') === 'en').length, 2);
});

test('a busy retry uses the same captured URL even when the listener installs another view', timeout, async t => {
  const reader = await startReader(t, 'codex');
  const { page, rebuild } = await tabs(t, reader);
  const { input } = await locators(reader.base);
  await inspect(page, reader.base);
  const urls = [];
  await page.route(detailRoute, async route => {
    urls.push(new URL(route.request().url()));
    if (urls.length > 1) return route.continue();
    await reader.write('B');
    await rebuild();
    await route.fulfill({ status: 503, headers: { 'retry-after': '0' }, json: { code: 'MATERIALIZATION_BUSY' } });
  });
  const error = await page.evaluate(async args => {
    try { return await window.sessionAnalyzer.getEventDetail(args); }
    catch ({ status, code }) { return { status, code }; }
  }, input);
  assert.deepEqual(error, { status: 409, code: 'INDEX_REVISION_RETIRED' });
  assert.equal(urls.length, 2);
  assertPin(urls[0], reader.initial);
  assert.equal(urls[1].href, urls[0].href);
});

test('a locale lookup that sees a cleared source retires the whole view', timeout, async t => {
  const reader = await startReader(t, 'pi');
  const { page, writer } = await tabs(t, reader);
  await inspect(page, reader.base);
  await page.locator('#detail [data-pi-copy-entry]').waitFor();
  await page.waitForLoadState('networkidle');
  await writer.evaluate(async codexHome => {
    const response = await fetch('/api/source', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'codex', codexHome }),
    });
    if (!response.ok) throw new Error(await response.text());
  }, reader.home);
  const pending = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === '/api/state' && url.searchParams.get('locale') === 'zh-CN';
  });
  await page.locator('#localeSelect').selectOption('zh-CN', { force: true });
  const response = await pending;
  assert.equal(response.status(), 409);
  assert.equal((await response.json()).details.projectSelected, false);
  await page.locator('#stateLine').filter({ hasText: '重新加载' }).waitFor();
  assert.doesNotMatch(await page.locator('#timeline').innerText(), /SNAPSHOT_A/);
  assert.match(await page.locator('#stateLine').innerText(), /重新加载/);
  assert.equal(await page.evaluate(() => window.sessionAnalyzer.getSnapshot().catch(error => error.code)), 'INDEX_REVISION_RETIRED');
});

test('a late locale lookup error cannot replace the new view status', timeout, async t => {
  const reader = await startReader(t, 'codex');
  const { page, rebuild } = await tabs(t, reader);
  await inspect(page, reader.base);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route('**/api/state*', async route => {
    started.resolve();
    await release.promise;
    await route.fulfill({ status: 500, json: { error: 'OBSOLETE_LANGUAGE_FAILURE' } });
  }, { times: 1 });
  await page.locator('#localeSelect').selectOption('zh-CN', { force: true });
  await started.promise;
  await reader.write('B');
  await rebuild();
  await page.locator(rawButton).click();
  await page.locator('#timeline .event').filter({ hasText: 'SNAPSHOT_B' }).first().waitFor();
  release.resolve();
  await page.waitForLoadState('networkidle');
  assert.doesNotMatch(await page.locator('#stateLine').innerText(), /OBSOLETE_LANGUAGE_FAILURE/);
});

test('an image can retire the replacement while its file suggestions are still in flight', timeout, async t => {
  const reader = await startReader(t, 'claude-code');
  const { page, requests, rebuild } = await tabs(t, reader);
  await inspect(page, reader.base);
  assert.deepEqual(await pixel(page), [255, 0, 0, 255]);
  await reader.write('B');
  const second = await rebuild();
  const first = requests.length;
  await page.evaluate(() => {
    const original = Response.prototype.json;
    const gate = Promise.withResolvers();
    window.releaseSuggestions = gate.resolve;
    Response.prototype.json = async function () {
      const value = await original.call(this);
      if (this.url.includes('/file-suggestions') && !window.heldSuggestions) {
        window.heldSuggestions = this.headers.get('X-Snapshot-Id');
        await gate.promise;
      }
      return value;
    };
  });
  const image = await holdBeforeServer(page, '**/image-previews/**');
  await page.locator(rawButton).click();
  await page.waitForFunction(id => window.heldSuggestions === id, second.snapshotId);
  await page.locator('#timeline .event').filter({ hasText: 'SNAPSHOT_B' }).first().locator('.eventHeader').click();
  const preview = await image.started;
  assertPin(preview, second);
  await reader.write('A');
  const third = await rebuild();
  const retired = page.waitForResponse(response => response.url() === preview.href);
  image.release();
  assert.equal((await retired).status(), 409);
  try {
    await page.locator('#timeline .event').filter({ hasText: 'SNAPSHOT_A' }).first().waitFor();
  } finally {
    await page.evaluate(() => window.releaseSuggestions());
  }
  await page.waitForLoadState('networkidle');
  assert.equal(requests.slice(first).filter(url => url.pathname === '/api/state').length, 2);
  assert.deepEqual(await page.evaluate(() => window.sessionAnalyzer.getSnapshot()),
    { indexRevision: 3, snapshotId: third.snapshotId });
});

test('a same-scope replacement during a locale change preserves unsaved folding rules', timeout, async t => {
  const reader = await startReader(t, 'codex');
  const { page, rebuild } = await tabs(t, reader);
  await page.goto(reader.base);
  await page.locator('#timeline .event').first().waitFor();
  const rule = page.locator('#detail [data-profile-kind="user_message"]');
  const choice = await rule.inputValue() === 'summary' ? 'expanded' : 'summary';
  await rule.selectOption(choice);
  const save = page.locator('#detail [data-detail-action="save-profile"]');
  await save.waitFor();
  await reader.write('B');
  await rebuild();
  await page.locator('#localeSelect').selectOption('zh-CN', { force: true });
  await page.locator('#timeline .event').filter({ hasText: 'SNAPSHOT_B' }).first().waitFor();
  await page.waitForLoadState('networkidle');
  assert.equal(await rule.inputValue(), choice);
  await save.waitFor();
});

for (const owner of ['retired read', 'refresh poll']) {
  test('a displayed project card reloads results without opening its retired target – ' + owner, timeout, async t => {
    const reader = await startReader(t, 'codex');
    const { page, requests, rebuild } = await tabs(t, reader);
    await inspect(page, reader.base);
    await page.evaluate(() => window.sessionAnalyzer.showSearch({ q: 'SNAPSHOT_A' }));
    const card = page.locator('[data-project-result-session-id]').first();
    await card.waitFor();
    await reader.write('B');
    let next;
    let poll;
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    if (owner === 'refresh poll') {
      poll = await holdBeforeServer(page, '**/api/project/status*');
      await page.locator('#projectRefreshBtn').click();
      const jobId = (await poll.started).searchParams.get('jobId');
      next = (await waitForJob(reader.base, jobId)).state;
      // Delay all reads from the stale card so the successful job poll wins the race.
      await page.route('**/api/**', async route => {
        const params = new URL(route.request().url()).searchParams;
        if (params.get('indexRevision') === String(reader.initial.indexRevision)) {
          started.resolve();
          await release.promise;
        }
        await route.continue();
      });
    } else {
      next = await rebuild();
    }
    const first = requests.length;
    const checked = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.searchParams.get('indexRevision') === String(next.indexRevision)
        && (url.pathname.endsWith('/timeline') || url.searchParams.get('sort') === 'latest-match-desc');
    });
    await card.click();
    if (poll) {
      await started.promise;
      poll.release();
    }
    await checked;
    release.resolve();
    await page.waitForLoadState('networkidle');
    const reads = requests.slice(first).filter(url => url.searchParams.get('indexRevision') === String(next.indexRevision));
    assert.equal(requests.slice(first).filter(url => url.pathname === '/api/state').length, poll ? 0 : 1);
    assert.deepEqual(reads.filter(url => url.pathname.endsWith('/timeline')).map(url => url.href), []);
    assert.equal(reads.filter(url => url.pathname === '/api/sessions' && url.searchParams.get('q') === 'SNAPSHOT_A').length, 1);
    assert.equal(await page.locator('body').getAttribute('data-search-scope'), 'project');
    assert.match(await page.locator('#timeline').innerText(), /No project events match/);
  });
}

test('queued search navigation cannot open an Inspector on a replacement snapshot', timeout, async t => {
  const reader = await startReader(t, 'codex', { longTimeline: true });
  const { page, rebuild } = await tabs(t, reader);
  await page.goto(reader.base);
  await page.locator('#timeline .event').first().waitFor();
  await page.waitForLoadState('networkidle');
  const search = page.locator('#searchInput');
  const hit = page.locator('#timeline .event.searchHit').first();
  const hold = await holdBeforeServer(page, detailRoute);
  await search.fill('Context');
  await hit.waitFor();
  await search.press('Enter');
  const request = await hold.started;
  assertPin(request, reader.initial);
  await search.press('Enter');
  assert.ok(await page.locator('[data-search-navigation-pending]').count());

  await reader.write('B');
  const next = await rebuild();
  const retired = page.waitForResponse(response => response.url() === request.href);
  const replacement = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname.endsWith('/timeline') && url.searchParams.get('snapshotId') === next.snapshotId;
  });
  hold.release();
  assert.equal((await retired).status(), 409);
  assertPin(new URL((await replacement).url()), next);
  await hit.waitFor();
  await page.waitForFunction(() => !document.querySelector('[data-search-navigation-pending]'));
  assert.equal(await page.locator('#detail .inspector').count(), 0);
  assert.equal(await page.locator('#timeline .event.selected').count(), 0);

  await search.press('Enter');
  await page.locator('#detail .inspector').waitFor();
  assert.equal(await page.locator('#timeline .event.selected').count(), 1);
});

test('a pending search waits for the replacement list to confirm the Session', timeout, async t => {
  const reader = await startReader(t, 'codex');
  const { page, requests } = await tabs(t, reader);
  const start = Date.UTC(2026, 0, 1);
  await page.clock.install({ time: start });
  await inspect(page, reader.base);
  await reader.write('B');
  const poll = await holdBeforeServer(page, '**/api/project/status*');
  await page.locator('#projectRefreshBtn').click();
  const jobId = (await poll.started).searchParams.get('jobId');
  const next = (await waitForJob(reader.base, jobId)).state;
  const list = await holdBeforeServer(page, /\/api\/sessions\?/);
  await page.clock.pauseAt(start + 60000);
  await page.locator('#searchInput').fill('SNAPSHOT');
  poll.release();
  assertPin(await list.started, next);
  const searches = () => requests.filter(url => url.pathname.endsWith('/timeline')
    && url.searchParams.get('q') === 'SNAPSHOT' && url.searchParams.get('indexRevision') === String(next.indexRevision));
  await page.clock.fastForward(1000);
  // Flush browser requests through the route layer while the list remains blocked.
  await page.evaluate(() => fetch('/api/state').then(response => response.json()));
  const early = searches().map(url => url.href);
  list.release();
  await page.clock.resume();
  await page.locator('#timeline .event.searchHit').filter({ hasText: 'SNAPSHOT_B' }).first().waitFor();
  assert.deepEqual(early, []);
  assert.ok(searches().length);
});

test('a completed project drill-down keeps the selected Session on a same-scope refresh', timeout, async t => {
  const reader = await startReader(t, 'codex');
  await reader.write('C', reader.repo, '23232323-3434-4565-8787-909090909090');
  await reader.rebuild();
  const { page } = await tabs(t, reader);
  await page.goto(reader.base);
  await page.locator('#timeline .event').first().waitFor();
  const selected = await page.evaluate(async () => (await window.sessionAnalyzer.listSessions()).sessions[1].id);
  await page.evaluate(() => window.sessionAnalyzer.showSearch({ q: 'SNAPSHOT' }));
  await page.locator('[data-project-result-session-id="' + selected + '"]').click();
  const hit = page.locator('#timeline .event.searchHit[data-event-id^="' + selected + '"]');
  await hit.waitFor();
  await page.waitForLoadState('networkidle');
  const refreshed = page.waitForResponse(response => new URL(response.url()).searchParams.get('indexRevision') === '3');
  await page.locator('#projectRefreshBtn').click();
  await refreshed;
  await page.locator('#projectRefreshBtn[aria-busy="false"]').waitFor();
  assert.equal(await page.locator('body').getAttribute('data-search-scope'), 'session');
  await hit.waitFor();
  assert.equal(await hit.count(), 1);
});

test('a profile switch decided after recovery does not reopen the old Raw selection', timeout, async t => {
  const reader = await startReader(t, 'codex');
  const { page, requests, rebuild } = await tabs(t, reader);
  await page.goto(reader.base);
  await page.locator('#timeline .event').first().waitFor();
  await page.locator('#detail [data-profile-kind="user_message"]').selectOption('summary');
  await page.locator('#detail [data-detail-action="save-profile"]').waitFor();
  await page.locator('#timeline .eventHeader').first().click();
  const hold = await holdBeforeServer(page, rawRoute);
  await page.locator(rawButton).click();
  await hold.started;
  await page.locator('#profileSelect').selectOption('conversation', { force: true });
  const discard = page.locator('[data-dirty-profile-choice="discard"]');
  await discard.waitFor();
  assert.equal(await page.locator('#profileSelect').inputValue(), 'narrative');
  await reader.write('B');
  await rebuild();
  hold.release();
  await page.locator('#timeline .event').filter({ hasText: 'SNAPSHOT_B' }).first().waitFor();
  await page.waitForLoadState('networkidle');
  assert.equal(await page.locator('#resetFoldsBtn').isVisible(), true);
  await discard.click();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.waitForLoadState('networkidle');
  assert.equal(await page.locator('#profileSelect').inputValue(), 'conversation');
  assert.equal(await page.locator('#resetFoldsBtn').isVisible(), false);
  assert.deepEqual(requests.filter(url => rawRoute.test(url.href)).map(url => url.searchParams.get('indexRevision')), ['1']);
  assert.equal(await page.locator('#detail .rawRefsView').count(), 0);
});

async function eventLink(page, base) {
  const { input } = await locators(base);
  const link = await page.evaluate(async input => (await window.sessionAnalyzer.readAround(input)).anchor.permalink, input);
  assert.match(link, /^#ref=sf1\./);
  return link;
}

for (const mode of ['ref', 'event']) {
  test('an internal ' + mode + ' fragment retires the old view without replaying the locator', timeout, async t => {
    const reader = await startReader(t, 'codex');
    const { page, requests, rebuild } = await tabs(t, reader);
    await inspect(page, reader.base);
    const link = await eventLink(page, reader.base);
    assert.ok(!link.includes(reader.initial.snapshotId));
    await reader.write('B');
    const next = await rebuild();
    const first = requests.length;
    const pending = page.waitForResponse('**/api/state*');
    await page.evaluate(value => { location.hash = value; }, link + (mode === 'event' ? '&view=event' : ''));
    assert.equal((await (await pending).json()).snapshotId, next.snapshotId);
    await page.locator('#timeline .event').filter({ hasText: 'SNAPSHOT_B' }).first().waitFor();
    assert.equal((await page.evaluate(() => window.sessionAnalyzer.getSnapshot())).snapshotId, next.snapshotId);
    assert.equal(await page.locator('#timeline .historyContextRecord.selected').count(), 0);
    assert.equal(requests.slice(first).filter(url => url.pathname === '/api/state').length, 1);
    assert.equal(await page.evaluate(() => window.mixed), false);
  });
}

test('a delayed event fragment error cannot overwrite the recovered view', timeout, async t => {
  const reader = await startReader(t, 'codex');
  const { page, rebuild } = await tabs(t, reader);
  await inspect(page, reader.base);
  const link = await eventLink(page, reader.base);
  await page.evaluate(() => {
    const original = Response.prototype.json;
    const gate = Promise.withResolvers();
    window.releaseLookup = gate.resolve;
    Response.prototype.json = async function () {
      const value = await original.call(this);
      if (this.url.includes('/api/state') && !window.heldLookup) {
        window.heldLookup = true;
        await gate.promise;
        throw new Error('OBSOLETE_FRAGMENT_FAILURE');
      }
      return value;
    };
  });
  await page.evaluate(value => { location.hash = value + '&view=event'; }, link);
  await page.waitForFunction(() => window.heldLookup);
  await reader.write('B');
  await rebuild();
  await page.locator(rawButton).click();
  await page.locator('#timeline .event').filter({ hasText: 'SNAPSHOT_B' }).first().waitFor();
  await page.evaluate(() => window.releaseLookup());
  await page.waitForLoadState('networkidle');
  assert.doesNotMatch(await page.locator('#stateLine').innerText(), /retired|OBSOLETE_FRAGMENT_FAILURE/i);
});

test('restoring a Raw excerpt cannot preload Details by old IDs after replacement', timeout, async t => {
  const reader = await startReader(t, 'codex');
  const { page, requests, rebuild } = await tabs(t, reader);
  const { routes } = await locators(reader.base);
  const card = await inspect(page, reader.base);
  await card.locator('.eventToggle').click();
  const link = await eventLink(page, reader.base);
  await page.goto(reader.base + '/' + link);
  await page.locator('#timeline .historyContextRecord.selected').waitFor();
  await page.locator(rawButton).click();
  await page.locator('#detail .rawRefsView pre').filter({ hasText: 'SNAPSHOT_A' }).waitFor();
  await page.evaluate(() => window.sessionAnalyzer.showSearch({ q: 'SNAPSHOT' }));
  const hold = await holdBeforeServer(page, rawRoute);
  await page.goBack();
  assertPin(await hold.started, reader.initial);
  await reader.write('B');
  const next = await rebuild();
  hold.release();
  await page.locator('#timeline .event:not(.expanded)').filter({ hasText: 'SNAPSHOT_B' }).first().waitFor();
  await page.waitForLoadState('networkidle');
  const details = requests.filter(url => url.pathname === routes.detail);
  assert.ok(details.length);
  assert.equal(details.some(url => url.searchParams.get('indexRevision') === String(next.indexRevision)), false);
});

test('Inspector Next cannot resume an old pagination loop inside the replacement view', timeout, async t => {
  const reader = await startReader(t, 'codex', { longTimeline: true });
  const { page, requests, rebuild } = await tabs(t, reader);
  await inspect(page, reader.base);
  const next = page.locator('#detail [data-nav-direction="next"]:enabled');
  await next.waitFor();
  await page.waitForLoadState('networkidle');
  assert.doesNotMatch(await page.locator('#timeline').innerText(), /Next user/);
  await reader.write('B');
  await rebuild();
  const first = requests.length;
  await next.click();
  await page.locator('#timeline .event').filter({ hasText: 'SNAPSHOT_B' }).first().waitFor();
  await page.waitForLoadState('networkidle');
  const appends = requests.slice(first).filter(url => url.pathname.endsWith('/timeline') && Number(url.searchParams.get('offset')) > 0);
  assert.equal(appends.length, 1, appends.map(url => url.href).join('\n'));
  assertPin(appends[0], reader.initial);
  assert.doesNotMatch(await page.locator('#detail').innerText(), /Next user/);
});

test('retirement clears file choices before state is fetched and page navigation reports the retired view', timeout, async t => {
  const reader = await startReader(t, 'codex');
  const { page, rebuild } = await tabs(t, reader);
  const { input } = await locators(reader.base);
  await page.route('**/api/file-suggestions*', async route => {
    const response = await route.fetch();
    const data = await response.json();
    if (data.indexRevision === 1) data.files = [{ file: 'A-only.txt', count: 1 }];
    await route.fulfill({ response, json: data });
  });
  await inspect(page, reader.base);
  const suggestion = page.locator('[data-search-file-suggestion="A-only.txt"]');
  await suggestion.waitFor({ state: 'attached' });
  await reader.write('B');
  await rebuild();
  const held = await holdBeforeServer(page, '**/api/state*');
  const search = page.evaluate(async sessionId => {
    try { return await window.sessionAnalyzer.showSearch({ q: 'SNAPSHOT', sessionId }); }
    catch ({ status, code }) { return { status, code }; }
  }, input.sessionId);
  await held.started;
  const remaining = await suggestion.count();
  const locked = await page.locator('#searchHudScope').isDisabled();
  held.release();
  const result = await search;
  assert.deepEqual({ remaining, result }, { remaining: 0, result: { status: 409, code: 'INDEX_REVISION_RETIRED' } });
  assert.equal(locked, true);
  await page.locator('#searchHudScope:enabled').waitFor({ state: 'attached' });
});

test('a folding draft discarded during state discovery stays discarded on recovery', timeout, async t => {
  const reader = await startReader(t, 'codex');
  const { page, rebuild } = await tabs(t, reader);
  const { input } = await locators(reader.base);
  await page.goto(reader.base);
  await page.locator('#timeline .event').first().waitFor();
  const rule = page.locator('#detail [data-profile-kind="user_message"]');
  const original = await rule.inputValue();
  const cancel = page.locator('#detail [data-detail-action="cancel-profile"]');
  await rule.selectOption(original === 'summary' ? 'expanded' : 'summary');
  await cancel.waitFor();
  await reader.write('B');
  await rebuild();
  const held = await holdBeforeServer(page, '**/api/state*');
  const search = page.evaluate(async sessionId => {
    try { return await window.sessionAnalyzer.showSearch({ q: 'SNAPSHOT', sessionId }); }
    catch ({ code }) { return code; }
  }, input.sessionId);
  await held.started;
  try {
    await cancel.click();
    assert.equal(await cancel.count(), 0);
  } finally {
    held.release();
  }
  assert.equal(await search, 'INDEX_REVISION_RETIRED');
  await page.locator('#timeline .event').filter({ hasText: 'SNAPSHOT_B' }).first().waitFor();
  assert.equal(await rule.inputValue(), original);
  assert.equal(await cancel.count(), 0);
});

test('a read can recover before a delayed refresh poll without stranding the refresh control', timeout, async t => {
  const reader = await startReader(t, 'codex');
  const { page } = await tabs(t, reader);
  await inspect(page, reader.base);
  await page.waitForLoadState('networkidle');
  const held = await holdBeforeServer(page, '**/api/project/status*');
  const refresh = page.locator('#projectRefreshBtn');
  await reader.write('B');
  await refresh.click();
  const poll = await held.started;
  await waitForJob(reader.base, poll.searchParams.get('jobId'));
  const pending = page.waitForResponse(rawRoute);
  await page.locator(rawButton).click();
  assert.equal((await pending).status(), 409);
  await page.locator('#timeline .event').filter({ hasText: 'SNAPSHOT_B' }).first().waitFor();
  held.release();
  await page.waitForLoadState('networkidle');
  assert.equal(await refresh.getAttribute('aria-busy'), 'false');
  assert.equal(await refresh.isEnabled(), true);
});

test('a failed retirement state check leaves an explicit recovery path', timeout, async t => {
  const reader = await startReader(t, 'codex');
  const { page, rebuild } = await tabs(t, reader);
  await inspect(page, reader.base);
  await reader.write('B');
  await rebuild();
  await page.route('**/api/state*', route => route.fulfill({ status: 500, json: { error: 'state unavailable' } }));
  await page.locator(rawButton).click();
  await page.locator('#stateLine').filter({ hasText: 'Reload' }).waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(), /SNAPSHOT_[AB]/);
});

for (const failure of [false, true]) {
  test('an old Raw response cannot overwrite a newer selection after parsing – ' + (failure ? 'error' : 'success'), timeout, async t => {
    const reader = await startReader(t, 'codex');
    const { page } = await tabs(t, reader);
    await inspect(page, reader.base);
    // The browser has the complete response before the refresh. Aborting fetch alone is too late.
    await page.evaluate(fail => {
      const original = Response.prototype.json;
      const gate = Promise.withResolvers();
      window.releaseRaw = gate.resolve;
      Response.prototype.json = async function () {
        const value = await original.call(this);
        if (this.url.includes('/raw/') && !window.holdingRaw) {
          window.holdingRaw = true;
          await gate.promise;
          if (fail) throw new Error('OBSOLETE_RAW_FAILURE');
        }
        return value;
      };
    }, failure);
    await page.locator(rawButton).click();
    await page.waitForFunction(() => window.holdingRaw);
    await reader.write('B');
    await page.locator('#projectRefreshBtn').click();
    await page.locator('#timeline .event').filter({ hasText: 'SNAPSHOT_B' }).first().locator('.eventHeader').click();
    await page.locator(rawButton).click();
    await page.locator('#detail .rawRefsView pre').filter({ hasText: 'SNAPSHOT_B' }).waitFor();
    await page.evaluate(() => {
      window.releaseRaw();
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
    assert.match(await page.locator('#detail').innerText(), /SNAPSHOT_B/);
    assert.doesNotMatch(await page.locator('body').innerText(), /SNAPSHOT_A|OBSOLETE_RAW_FAILURE/);
  });
}

test('old tabs reject image, Raw, cursor and direct calls after a same-port process restart', timeout, async t => {
  const reader = await restartReader(t, 'claude-code');
  const { page, writer } = await tabs(t, reader);
  const { input } = await locators(reader.base);
  await inspect(writer, reader.base);
  assert.deepEqual(await pixel(writer), [255, 0, 0, 255]);
  const cursor = await writer.evaluate(async input =>
    (await window.sessionAnalyzer.readAround({ ...input, before: 0, after: 0 })).afterCursor, input);
  assert.ok(cursor);
  const hold = await holdBeforeServer(page, '**/image-previews/**');
  const old = await inspect(page, reader.base);
  const request = await hold.started;
  const originalImage = await page.locator(imageSelector).first().elementHandle();
  assert.match(request.pathname, /\/image-previews\/live\//);
  const next = await reader.restart();
  const stale = await writer.evaluate(async ({ cursor, input }) => {
    const api = window.sessionAnalyzer;
    const results = await Promise.allSettled([api.getEvent(input), api.readAround({ cursor })]);
    return results.map(result => result.reason?.code || result.value?.preview);
  }, { cursor, input });
  const pending = page.waitForResponse(response => response.url() === request.href);
  hold.release();
  const response = await pending;
  if (response.ok()) t.diagnostic(JSON.stringify({ url: request.href, pixel: await pixel(page), old: await old.innerText(), stale }));
  assert.equal(response.status(), 409);
  assert.equal((await response.json()).code, 'INDEX_REVISION_RETIRED');
  assertPin(request, reader.initial);
  assert.deepEqual(stale, ['INDEX_REVISION_RETIRED', 'STALE_CURSOR']);
  const raw = writer.waitForResponse(rawRoute);
  await writer.locator(rawButton).click();
  const result = await raw;
  assert.equal(result.status(), 409);
  assert.equal((await result.json()).code, 'INDEX_REVISION_RETIRED');
  assertPin(new URL(result.url()), reader.initial);
  for (const tab of [page, writer]) {
    await tab.locator('#timeline .event').filter({ hasText: 'SNAPSHOT_B' }).first().waitFor();
    assert.equal(await tab.evaluate(() => window.mixed), false);
    assert.deepEqual(await tab.evaluate(() => window.sessionAnalyzer.getSnapshot()), {
      snapshotId: next.snapshotId, indexRevision: 1,
    });
    const stored = await tab.evaluate(() => JSON.stringify([location.href, history.state, localStorage, sessionStorage]));
    for (const pin of [reader.initial, next]) assert.ok(!stored.includes(pin.snapshotId));
  }
  assert.equal(await originalImage.evaluate(image => image.naturalWidth), 0);
  await inspect(page, reader.base, 'B');
  assert.deepEqual(await pixel(page), [0, 255, 0, 255]);
  assertPin(new URL(await page.locator(imageSelector).first().getAttribute('src'), reader.base), next);
  await page.locator(rawButton).click();
  await page.locator('#detail .rawRefsView pre').filter({ hasText: 'SNAPSHOT_B' }).waitFor();
});

for (const mode of ['state', 'active job', 'refresh completion', 'response']) {
  test('a server without snapshot identity requires an upgrade at ' + mode, timeout, async t => {
    const reader = await startReader(t, 'codex');
    const { page, requests } = await tabs(t, reader);
    if (mode === 'state' || mode === 'active job') {
      await page.route('**/api/state*', async route => {
        const response = await route.fetch();
        const data = await response.json();
        delete data.snapshotId;
        const { repoRoot, projectPath, projectPathPolicyId } = data;
        const job = { id: 'pending', status: 'running', repoRoot, projectPath, projectPathPolicyId };
        if (mode === 'active job') {
          await route.fulfill({ response, status: 202, json: { ...data, projectSelected: false, job, currentState: data } });
        } else await route.fulfill({ response, json: data });
      });
      await page.goto(reader.base);
    } else if (mode === 'refresh completion') {
      await inspect(page, reader.base);
      await reader.write('B');
      await page.route('**/api/project/status*', async route => {
        const response = await route.fetch();
        const data = await response.json();
        if (data.state) delete data.state.snapshotId;
        await route.fulfill({ response, json: data });
      });
      await page.locator('#projectRefreshBtn').click();
    } else {
      await inspect(page, reader.base);
      await page.route(rawRoute, route => route.fulfill({ json: { raw: 'UNVERIFIED_BODY' } }));
      await page.locator(rawButton).click();
    }
    await page.waitForFunction(() => /upgrade/i.test(document.querySelector('#stateLine').textContent
      + document.querySelector('#projectRefreshStatus').textContent));
    assert.match(await page.locator('#stateLine').innerText(), /upgrade/i);
    assert.doesNotMatch(await page.locator('body').innerText(), /UNVERIFIED_BODY|SNAPSHOT_[AB]/);
    assert.equal(await page.locator('#searchInput').isDisabled(), true);
    assert.equal(await page.locator('#projectRefreshBtn').isDisabled(), true);
    assert.equal(await page.locator('#projectRefreshBtn').getAttribute('aria-busy'), 'false');
    if (mode === 'state' || mode === 'active job') {
      assert.equal(requests.some(url => url.pathname.startsWith('/api/sessions') || url.pathname === '/api/project/status'), false);
    } else if (mode === 'response') assert.equal(requests.filter(url => rawRoute.test(url.href)).length, 1);
    else assert.equal(requests.some(url => url.searchParams.get('indexRevision') === '2'), false);
  });
}
