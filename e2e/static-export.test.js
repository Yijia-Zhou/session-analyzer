'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { profileStaticExport } = require('../scripts/static-export-browser-profile');
const { createStaticExportFixture } = require('../scripts/static-export-fixture');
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

  const project = await page.evaluate(() => window.sessionAnalyzer.showSearch({ q: 'common-term' }));
  assert.ok(project.total > 1);
  assert.ok(await page.locator('[data-project-result-session-id]').count() > 1);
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

  const imageEvent = events.find((event) => event.toolName === 'view_image');
  assert.ok(imageEvent);
  const ref = staticReferenceFromEvent(first.id, imageEvent);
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

  await page.locator('#localeSelect').selectOption('zh-CN');
  await page.waitForFunction(() => window.sessionAnalyzerLocale === 'zh-CN');
  assert.equal(await page.locator('#projectRefreshBtn').isDisabled(), true);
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
