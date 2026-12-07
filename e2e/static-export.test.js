'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { profileStaticExport } = require('../scripts/static-export-browser-profile');
const { createStaticExportFixture } = require('../scripts/static-export-fixture');
const { createHistoryService } = require('../src/history-service');
const { FORMAT: METADATA_FORMAT } = require('../src/shared/static-metadata');
const { staticReferenceFromEvent } = require('../src/shared/static-reference');
const { startStaticSite } = require('./static-site-helpers');

async function openPage(t, browser, site, locale = 'en-US') {
  const page = await browser.newPage({ locale });
  const requests = [];
  const errors = [];
  page.on('request', (request) => requests.push(new URL(request.url())));
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(15000);
  await page.goto(site.url);
  await page.waitForFunction(() => window.sessionAnalyzer && document.querySelector('#sessionList .sessionItem'));
  t.after(() => {
    assert.deepEqual(errors, []);
    assert.ok(requests.every((url) => url.origin === site.origin && url.pathname.startsWith('/viewer/')),
      requests.map((url) => url.href).join('\n'));
  });
  t.after(() => page.close());
  return page;
}

async function waitForSelectedEvent(page, eventId) {
  await page.waitForFunction((id) => document.querySelector('#timeline article.selected')?.dataset.eventId === id
    && Boolean(document.querySelector('#detail .inspector')), eventId);
}

test('exported viewer runs from a subpath with only static files', { timeout: 120000 }, async (t) => {
  const fixture = await createStaticExportFixture();
  t.after(() => fs.rm(fixture.directory, { recursive: true, force: true }));
  const first = fixture.sessions[0];
  const extraRows = Array.from({ length: 16 }, (_, index) => ({
    type: 'event_msg', timestamp: new Date(Date.UTC(2026, 0, 3, 1, 0, index)).toISOString(),
    payload: { type: 'warning', message: `Synthetic continuation ${index}` },
  }));
  await fs.appendFile(path.join(fixture.codexHome, first.relativeFile), `${extraRows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const site = await startStaticSite(t, fixture);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openPage(t, browser, site);
  const { events } = await site.transport.request(`/api/sessions/${first.id}/timeline?limit=500`);
  assert.equal(await page.locator('#projectSwitchControl').isDisabled(), true);
  assert.equal(await page.locator('#projectRefreshBtn').isDisabled(), true);

  const imageEvent = events.find((event) => event.toolName === 'view_image');
  assert.ok(imageEvent);
  const ref = staticReferenceFromEvent(first.id, imageEvent);
  await page.locator(`.sessionItem[data-session-id="${first.id}"]`).click();
  await page.locator(`#timeline .event[data-event-id="${imageEvent.id}"] > .eventHeader > .eventKind`).click();
  await waitForSelectedEvent(page, imageEvent.id);
  const address = new URL(page.url());
  assert.equal(address.pathname, '/viewer/');
  assert.equal(new URLSearchParams(address.hash.slice(1)).get('ref'), ref);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const copy = page.getByRole('button', { name: 'Copy event link' });
  await copy.click();
  await page.getByRole('button', { name: 'Event link copied' }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), address.href);
  const recipient = await openPage(t, browser, { ...site, url: address.href });
  await waitForSelectedEvent(recipient, imageEvent.id);
  await recipient.reload();
  await waitForSelectedEvent(recipient, imageEvent.id);

  await page.locator(`.sessionItem[data-session-id="${first.id}"]`).click();
  assert.equal(new URL(page.url()).hash, '');

  const project = await page.evaluate(() => window.sessionAnalyzer.showSearch({ q: 'common-term' }));
  assert.ok(project.total > 1);
  assert.ok(await page.locator('[data-project-result-session-id]').count() > 1);
  const { sessions: matches } = await site.transport.request('/api/sessions?q=common-term');
  const latest = matches[0].searchMatch.latestEvent;
  const latestEvent = await site.transport.request(`/api/sessions/${matches[0].id}/events/${encodeURIComponent(latest.id)}`);
  const latestRef = staticReferenceFromEvent(matches[0].id, latestEvent);
  await page.locator(`[data-project-result-session-id="${matches[0].id}"]`).click();
  await page.waitForURL((url) => new URLSearchParams(url.hash.slice(1)).get('ref') === latestRef);

  const sessionSearch = await page.evaluate((sessionId) => window.sessionAnalyzer.showSearch({
    sessionId, q: 'common-term', kind: 'user_message', layer: 'main',
  }), first.id);
  assert.ok(sessionSearch.total > 0);
  assert.ok(sessionSearch.total < project.total);
  assert.equal(await page.locator('#searchInput').inputValue(), 'common-term');

  await page.evaluate((sessionId) => window.sessionAnalyzer.showSearch({ sessionId, q: 'Synthetic continuation', layer: 'raw' }), first.id);
  const lateRaw = await site.transport.request(`/api/sessions/${first.id}/timeline?layer=raw&offset=150&limit=1`);
  assert.ok(lateRaw.events.length);
  const late = lateRaw.events[0].id;
  // A search preloader is allowed to reach the same page before manual navigation.
  const row = page.locator(`[data-event-id="${late}"]`);
  if (!(await row.count())) await page.locator('#loadMoreBtn').click();
  await row.waitFor({ state: 'attached' });

  await page.goto(`${site.url}#ref=${encodeURIComponent(ref)}`);
  await waitForSelectedEvent(page, imageEvent.id);
  const image = page.locator('#detail .imagePreviewGrid img');
  await image.waitFor();
  await image.evaluate((node) => node.decode());
  assert.ok((await image.getAttribute('src')).startsWith('./data/'));
  await page.reload();
  await waitForSelectedEvent(page, imageEvent.id);
  await page.locator('#detail [data-detail-action="raw"]').click();
  await page.locator('#detail .rawRefsView pre').first().waitFor();
  assert.match(await page.locator('#detail .rawRefsView pre').first().innerText(), /view_image/);

  const childEvent = events.find((event) => event.turnId === `${first.id}-turn-2`);
  assert.ok(childEvent);
  const childLink = staticReferenceFromEvent(first.id, childEvent);
  const { target } = (await site.transport.request(`/api/sessions/${first.id}/events/${encodeURIComponent(childEvent.id)}/detail`))
    .inspectorSections.find(({ type }) => type === 'turn_lineage').parent;
  const parentEvent = await site.transport.request(`/api/sessions/${target.sessionId}/events/${encodeURIComponent(target.eventId)}?layer=${target.layer}`);
  const parentLink = staticReferenceFromEvent(target.sessionId, parentEvent);
  const excerptFragment = `#ref=${encodeURIComponent(childLink)}`;
  for (const excerpt of [false, true]) {
    if (excerpt) {
      await page.goto(`${site.url}${excerptFragment}`);
      await page.locator('body[data-history-reading="isolated"]').waitFor();
    } else {
      await page.evaluate((input) => window.sessionAnalyzer.openEvent(input), { sessionId: first.id, eventId: childEvent.id });
    }
    await waitForSelectedEvent(page, childEvent.id);
    await page.locator('#detail [data-turn-lineage="parent"]').click();
    await waitForSelectedEvent(page, target.eventId);
    await page.waitForURL((url) => new URLSearchParams(url.hash.slice(1)).get('ref') === parentLink);
    await page.locator('#sessionHeader [data-reading-back]').click();
    await waitForSelectedEvent(page, childEvent.id);
    await page.waitForURL((url) => excerpt ? url.hash === excerptFragment : new URLSearchParams(url.hash.slice(1)).get('ref') === childLink);
  }

  await page.locator('#localeSelect').selectOption('zh-CN');
  await page.waitForFunction(() => window.sessionAnalyzerLocale === 'zh-CN');
  assert.equal(await page.locator('#projectRefreshBtn').isDisabled(), true);

  const other = fixture.sessions.find(({ id }) => id !== first.id);
  const foreignHome = path.join(fixture.directory, 'different-source-home');
  await fs.cp(fixture.codexHome, foreignHome, { recursive: true });
  const issuer = await createHistoryService({ source: 'codex', codexHome: foreignHome,
    repo: fixture.repo, projectPathSemantics: 'posix' });
  t.after(() => issuer.close());
  const legacy = await issuer.execute('search', { query: 'common-term', session: other.id, presentation: 'full', limit: 1 });
  assert.match(legacy.items[0]?.ref ?? '', /^er2\./);
  await page.evaluate((value) => { location.hash = `ref=${encodeURIComponent(value)}`; }, legacy.items[0].ref);
  const fallback = page.locator('#historyEvidence [data-history-action="session"]');
  await fallback.waitFor();
  assert.match(await page.locator('#historyEvidence').innerText(), /REFERENCE_SCOPE_MISMATCH/);
  await fallback.click();
  await page.locator(`.sessionItem.active[data-session-id="${other.id}"]`).waitFor();
  assert.equal(await page.locator('#timeline .event.selected').count(), 0);
});

test('the browser exposes export locale options and hides omitted raw actions', { timeout: 120000 }, async (t) => {
  const fixture = await createStaticExportFixture();
  t.after(() => fs.rm(fixture.directory, { recursive: true, force: true }));
  const site = await startStaticSite(t, fixture, { locales: ['en'], raw: false, maxFileBytes: 6_000 });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openPage(t, browser, site, 'zh-CN');
  const sessionId = fixture.sessions[0].id;
  assert.equal(await page.locator('#localeSelect').inputValue(), 'en');
  assert.equal(await page.locator('#localeSelect option[value="zh-CN"]').evaluate((option) => option.hidden), true);
  const { events } = await site.transport.request(`/api/sessions/${sessionId}/timeline?limit=1`);
  await page.evaluate((target) => window.sessionAnalyzer.openEvent(target), { sessionId, eventId: events[0].id });
  await waitForSelectedEvent(page, events[0].id);
  assert.equal(await page.locator('#detail [data-detail-action="raw"]').count(), 0);

  await t.test('the browser profiler reads a sharded session list', async () => {
    const { dataVersion } = site.transport.config;
    const listPath = path.join(site.out, 'data', dataVersion, 'sessions.en.json');
    assert.equal(JSON.parse(await fs.readFile(listPath, 'utf8')).format, METADATA_FORMAT);
    const profile = await profileStaticExport({ site: site.out, common: 'common-term', rare: 'rare-static-needle',
      maxFirstScreenBytes: 5 * 1024 * 1024 });
    assert.equal(profile.dataVersion, dataVersion);
    assert.deepEqual(profile.benchmarks.map(({ cpuRate }) => cpuRate), [1, 1, 4, 4]);
    assert.ok(profile.gates.every(({ passed }) => passed));
  });
});

test('static project search displays scan progress and reuses completed queries', { timeout: 120000 }, async (t) => {
  const fixture = await createStaticExportFixture();
  t.after(() => fs.rm(fixture.directory, { recursive: true, force: true }));
  const site = await startStaticSite(t, fixture);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openPage(t, browser, site);
  await page.waitForLoadState('networkidle');

  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let delayedSession;
  let reads = 0;
  await page.route('**/q/en/protocol/*.json', async (route) => {
    reads += 1;
    const session = new URL(route.request().url()).pathname.split('/q/')[0];
    delayedSession ||= session;
    if (session === delayedSession) await held;
    await route.continue();
  });

  const query = { q: 'fixture-protocol-only-needle', layer: 'protocol' };
  const result = page.evaluate((filters) => window.sessionAnalyzer.showSearch(filters), query);
  try {
    await Promise.race([result, page.waitForFunction((expected) => {
      const label = document.querySelector('#timeline [data-project-search-progress]')?.textContent;
      const [, completed, total] = /Searching… (\d+) of (\d+) sessions scanned/.exec(label || '') || [];
      return Number(total) === expected && Number(completed) > 0 && Number(completed) < expected;
    }, fixture.sessions.length)]);
    assert.match(await page.locator('[data-search-match-count]').textContent(), /[1-9]\d* \/ \d+ scanned/);
  } finally {
    release();
  }
  const { total } = await result;
  assert.ok(total > 0);
  assert.ok(reads > 0);
  const coldReads = reads;
  assert.equal((await page.evaluate((filters) => window.sessionAnalyzer.showSearch(filters), query)).total, total);
  assert.equal(reads, coldReads);
  assert.equal(await page.locator('#timeline [data-project-search-progress]').count(), 0);
});
