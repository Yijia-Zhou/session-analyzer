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
const { makeProjectHitFixture } = require('./browser-helpers');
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
  const diagnostics = page.locator('#sourceDiagnostics');
  assert.match(await diagnostics.textContent(), /inferred from the available files/);
  assert.doesNotMatch(await diagnostics.textContent(), /Some source files could not be read/);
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
  assert.match(await diagnostics.textContent(), /已根据现有文件推断当前会话文件/);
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

test('manual folds stay isolated across two same-origin Codex exports and the live viewer', { timeout: 120000 }, async (t) => {
  const fixture = await createStaticExportFixture();
  t.after(() => fs.rm(fixture.directory, { recursive: true, force: true }));
  const { id: sessionId, relativeFile } = fixture.sessions[0];
  const first = await startStaticSite(t, fixture, { locales: ['en'] });
  const rollout = path.join(fixture.codexHome, relativeFile);
  await fs.writeFile(rollout, (await fs.readFile(rollout, 'utf8')).replace('Synthetic work in', 'Revised work in'));
  const second = await startStaticSite(t, fixture, { locales: ['en'], out: path.join(fixture.directory, 'revised') });
  assert.notEqual(first.transport.config.dataVersion, second.transport.config.dataVersion);
  const { events } = await first.transport.request(`/api/sessions/${sessionId}/timeline?limit=10`);
  const user = events.find((event) => event.kind === 'user_message');
  assert.ok(user);

  const live = await createHistoryService({ source: 'codex', codexHome: fixture.codexHome,
    repo: fixture.repo, projectPathSemantics: 'posix' });
  t.after(() => live.close());
  const server = live.createViewerServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  page.setDefaultTimeout(15000);
  // Republish at one URL so neither origin nor pathname distinguishes the exports.
  let published = first;
  await page.route(`${origin}/viewer/**`, async (route) => {
    const url = route.request().url().replace(origin, published.origin);
    await route.fulfill({ response: await route.fetch({ url }) });
  });
  const toggle = page.locator(`#timeline .kind-user-message[data-event-id="${user.id}"] .eventToggle`);
  const reset = page.locator('#resetFoldsBtn');
  async function assertFolded(folded) {
    assert.equal(await toggle.getAttribute('aria-expanded'), String(!folded));
    assert.equal(await reset.isVisible(), folded);
  }
  async function openSession(site, folded) {
    if (site) published = site;
    await page.goto(site ? `${origin}/viewer/` : origin);
    await page.locator(`.sessionItem[data-session-id="${sessionId}"]`).click();
    const { indexRevision } = await page.evaluate(() => window.sessionAnalyzer.getSnapshot());
    if (site) assert.equal(indexRevision, site.transport.config.dataVersion);
    else assert.equal(typeof indexRevision, 'number');
    await assertFolded(folded);
  }

  for (const site of [first, second, null]) {
    await openSession(site, false);
    await toggle.click();
    await assertFolded(true);
  }
  await openSession(first, true);
  await reset.click();
  await assertFolded(false);
  await openSession(second, true);
  await openSession(null, true);
  await openSession(first, false);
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

test('a static project hit keeps its event link when the reader collapses a card during loading', { timeout: 45000 }, async t => {
  const fixture = await makeProjectHitFixture(t, [
    { timestamp: '2026-10-04T10:00:00.500Z', type: 'event_msg', payload: { type: 'user_message', message: 'Earlier card' } },
  ], 'Message body. '.repeat(400) + 'STATIC_TAIL_742');
  const { id } = fixture;
  const site = await startStaticSite(t, fixture);
  const { events } = await site.transport.request(`/api/sessions/${id}/timeline?limit=10`);
  const hit = events.at(-1);
  const ref = staticReferenceFromEvent(id, hit);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openPage(t, browser, site);
  assert.notEqual(await page.locator('.sessionItem.active').getAttribute('data-session-id'), id);
  await page.evaluate(() => window.sessionAnalyzer.showSearch({ q: 'STATIC_TAIL_742' }));
  const release = Promise.withResolvers();
  await page.route('**/detail/*.json', async route => {
    await release.promise;
    await route.continue();
  });
  try {
    await page.locator(`[data-project-result-session-id="${id}"]`).click();
    await page.locator('#timeline .event.selected .eventLoadingSnippet').waitFor();
    const toggle = page.locator('#timeline .event').first().locator('.eventToggle');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await toggle.press('Enter');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  } finally {
    release.resolve();
  }
  await page.waitForFunction(() => document.querySelector('#timeline .event.selected')?.innerText.length > 5000);
  await page.waitForLoadState('networkidle');
  assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('ref'), ref);
  await page.reload();
  await waitForSelectedEvent(page, hit.id);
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

test('publisher overlay adds localized annotations, translated messages and optional search matches', { timeout: 120000 }, async (t) => {
  const { createPublisherOverlayFixture } = require('../test/helpers/publisher-overlay-fixture');
  const fixture = await createPublisherOverlayFixture(t);
  const spacedTranslation = 'classification ' + 'padding '.repeat(5) + fixture.translationText
    .replace('needle', 'needle ' + 'padding '.repeat(11) + 'verification');
  await fixture.writeOverlay({ translations: [{ ...fixture.translations[0], text: spacedTranslation }, fixture.translations[1]] });
  const site = await startStaticSite(t, fixture, { overlay: fixture.overlay, agentText: true });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openPage(t, browser, site);
  const { sessionId, eventId } = fixture.events[0].user_message;

  const panel = page.locator('.publisherOverlayPanel');
  const tabNodes = page.locator('#publisherTabNodes');
  const tabSessions = page.locator('#publisherTabSessions');
  await tabNodes.waitFor();
  assert.equal(await tabNodes.getAttribute('aria-selected'), 'true');
  assert.equal(await tabSessions.getAttribute('aria-selected'), 'false');
  await panel.getByRole('heading', { name: 'Representative trail nodes', exact: true }).waitFor();
  await panel.getByRole('link', { name: 'Synthetic turning-point' }).waitFor();
  assert.equal(await panel.locator('.publisherAnnotation').count(), 4);
  await panel.locator('blockquote blockquote').getByText('Deep annotation', { exact: false }).last().waitFor();
  await page.locator('[data-publisher-kind-filter="all"]').waitFor();
  await page.locator('[data-publisher-kind-filter="turning-point"]').click();
  await panel.getByText('Open AGENTS.md.', { exact: true }).waitFor();
  assert.equal(await panel.locator('.publisherAnnotationLink').count(), 1);
  await panel.getByRole('link', { name: 'Synthetic turning-point' }).click();
  await waitForSelectedEvent(page, eventId);

  const article = page.locator('#timeline article[data-event-id="' + eventId + '"]');
  const badge = article.locator('.publisherAnnotationBadge');
  const inlineNotes = article.locator('.publisherAnnotationDetails');
  await badge.waitFor();
  await inlineNotes.waitFor({ state: 'visible' });
  assert.equal(await article.evaluate((node) => node.querySelector(':scope > .eventHeader')
    ?.nextElementSibling?.classList.contains('publisherAnnotationDetails')), true);
  assert.equal(await badge.getAttribute('aria-expanded'), 'true');
  await inlineNotes.getByText('Synthetic dead-end', { exact: true }).waitFor();
  assert.equal(await inlineNotes.getByText('Synthetic retraction', { exact: true }).count(), 0);
  await badge.press('Enter');
  await inlineNotes.waitFor({ state: 'hidden' });
  assert.equal(await badge.getAttribute('aria-expanded'), 'false');
  await badge.click();
  await inlineNotes.waitFor({ state: 'visible' });
  assert.equal(await badge.getAttribute('aria-expanded'), 'true');
  await inlineNotes.locator('.calloutHide').click();
  await inlineNotes.waitFor({ state: 'hidden' });
  await badge.click();
  await inlineNotes.waitFor({ state: 'visible' });

  const trailBar = page.locator('.publisherTrailBar');
  assert.equal(await trailBar.locator('.publisherTrailProgress').textContent(), '1 / 1');
  await page.locator('[data-publisher-kind-filter="all"]').click();
  await trailBar.getByText('1 / 4', { exact: true }).waitFor();
  await trailBar.locator('a.publisherStepBtn.isPrimary').click();
  await trailBar.getByText('2 / 4', { exact: true }).waitFor();
  assert.equal(await inlineNotes.getAttribute('data-kind'), 'dead-end');
  await trailBar.locator('a.publisherStepBtn').first().click();
  await trailBar.getByText('1 / 4', { exact: true }).waitFor();

  await panel.getByRole('link', { name: 'Synthetic retraction' }).click();
  const retractionId = fixture.events[1].assistant_message.eventId;
  await waitForSelectedEvent(page, retractionId);
  const retractionArticle = page.locator('#timeline article[data-event-id="' + retractionId + '"]');
  const retractionNotes = retractionArticle.locator('.publisherAnnotationDetails');
  await retractionNotes.waitFor({ state: 'visible' });
  assert.equal(await retractionNotes.getAttribute('data-kind'), 'retraction');
  await trailBar.getByText('4 / 4', { exact: true }).waitFor();
  await page.waitForFunction((targetId) => {
    const bar = document.querySelector('.publisherTrailBar');
    const header = document.querySelector(`#timeline article[data-event-id="${CSS.escape(targetId)}"] > .eventHeader`);
    if (!bar || !header) return false;
    return bar.getBoundingClientRect().bottom <= header.getBoundingClientRect().top + 1;
  }, retractionId);
  await panel.getByRole('link', { name: 'Synthetic turning-point' }).click();
  await waitForSelectedEvent(page, eventId);
  await trailBar.getByText('1 / 4', { exact: true }).waitFor();

  await tabSessions.click();
  await page.locator('#sessionList').waitFor({ state: 'visible' });
  assert.equal(await page.locator(`.sessionItem[data-session-id="${fixture.sessionIds[0]}"] .publisherSessionChip`).textContent(), '★ 3 nodes');
  assert.equal(await page.locator(`.sessionItem[data-session-id="${fixture.sessionIds[1]}"] .publisherSessionChip`).textContent(), '★ 1 node');
  await tabNodes.click();

  const translation = article.locator('.publisherTranslation');
  await translation.getByText('Publisher translation · en', { exact: true }).waitFor();
  assert.equal(await translation.getAttribute('data-placement'), 'top');
  assert.equal(await article.evaluate((node) => {
    const headerNext = node.querySelector(':scope > .eventHeader')?.nextElementSibling;
    return headerNext?.classList.contains('publisherAnnotationDetails')
      && headerNext.nextElementSibling?.classList.contains('publisherTranslation');
  }), true);
  assert.equal(await translation.locator('details').evaluate((node) => node.open), true);
  await translation.getByText(/Machine translation \(synthetic model\).*2026-12-07/u).waitFor();
  await translation.getByText('Synthetic translation-only needle', { exact: false }).waitFor();
  await translation.getByText('Run verify.py.', { exact: false }).waitFor();
  assert.equal(await translation.getByRole('link', { name: 'verify.py' }).count(), 0);
  assert.equal(await translation.getByRole('link', { name: 'Source' }).getAttribute('href'), 'https://example.test/spec');
  await page.waitForFunction((targetId) => {
    const shadow = document.querySelector(`#timeline article[data-event-id="${CSS.escape(targetId)}"] .publisherTranslation`)?.shadowRoot;
    const link = shadow?.querySelector('link[rel="stylesheet"]');
    const body = shadow?.querySelector('.translationBody');
    const katex = body?.querySelector('.katex');
    const mathml = body?.querySelector('.katex-mathml');
    if (!link || !link.href.endsWith('/vendor/katex/katex.min.css') || !body || !katex || !mathml) return false;
    const katexRect = katex.getBoundingClientRect();
    const mathmlRect = mathml.getBoundingClientRect();
    return katexRect.width > 0 && katexRect.height > 0
      && mathmlRect.width <= 2 && mathmlRect.height <= 2
      && !body.textContent.includes('\\(');
  }, eventId);
  assert.equal(await translation.locator('script, img').count(), 0);
  assert.equal(await panel.locator('script').count(), 0);
  await translation.getByText('Publisher translation · en', { exact: true }).click();
  assert.equal(await translation.locator('details').evaluate((node) => node.open), false);
  await translation.getByText('Publisher translation · en', { exact: true }).click();
  assert.equal(await translation.locator('details').evaluate((node) => node.open), true);
  const api = await page.evaluate(async (target) => ({
    annotations: await window.sessionAnalyzer.getAnnotations(target),
    translation: await window.sessionAnalyzer.getTranslation(target),
  }), { sessionId, eventId });
  assert.deepEqual(api.annotations.map(({ kind }) => kind), ['turning-point', 'dead-end', 'verification']);
  assert.equal(api.translation.sourceSha256, fixture.translations[0].sourceSha256);
  assert.equal(api.translation.reviewer, null);

  await page.locator('#localeSelect').selectOption('zh-CN');
  await tabNodes.getByText('轨迹节点', { exact: false }).waitFor();
  await panel.getByRole('heading', { name: '代表性轨迹节点', exact: true }).waitFor();
  await panel.getByRole('link', { name: '合成注释 1' }).waitFor();
  await translation.getByText('发布方译文 · en', { exact: true }).waitFor();
  assert.equal(await translation.getAttribute('data-placement'), 'bottom');
  assert.equal(await translation.locator('details').evaluate((node) => node.open), false);
  await page.waitForFunction((targetId) => {
    const shadow = document.querySelector(`#timeline article[data-event-id="${CSS.escape(targetId)}"] .publisherAnnotationDetails`)?.shadowRoot;
    const link = shadow?.querySelector('link[rel="stylesheet"]');
    const body = shadow?.querySelector('.calloutBody');
    const katex = body?.querySelector('.katex');
    const mathml = body?.querySelector('.katex-mathml');
    if (!link || !link.href.endsWith('/vendor/katex/katex.min.css') || !body || !katex || !mathml) return false;
    const katexRect = katex.getBoundingClientRect();
    const mathmlRect = mathml.getBoundingClientRect();
    return katexRect.width > 0 && katexRect.height > 0
      && mathmlRect.width <= 2 && mathmlRect.height <= 2
      && !body.textContent.includes('\\(');
  }, eventId);
  await page.evaluate((target) => window.sessionAnalyzer.openEvent(target), fixture.events[0].assistant_message);
  const assistantArticle = '#timeline article[data-event-id="' + fixture.events[0].assistant_message.eventId + '"]';
  assert.equal(await page.locator(assistantArticle + ' > .eventBody').count(), 0);
  const assistantTranslation = page.locator(assistantArticle + ' .publisherTranslation');
  await assistantTranslation.getByText('发布方译文 · en', { exact: true }).click();
  await assistantTranslation.getByText(/人工审校 \(Synthetic reviewer\)/u).waitFor();
  await page.locator('#localeSelect').selectOption('en');

  const originalResults = await page.evaluate(async ({ sessionId }) => window.sessionAnalyzer.showSearch({
    sessionId, q: 'translation-only needle', layer: 'main',
  }), { sessionId });
  assert.equal(originalResults.total, 0);
  await page.locator('.publisherOverlayResults').getByText('Translation matches (1)').waitFor();
  await page.locator('#searchFilterBtn').click();
  assert.equal(await page.getByLabel('Include translations').isChecked(), true);
  await page.getByLabel('Include translations').uncheck();
  await page.locator('.publisherOverlayResults').waitFor({ state: 'hidden' });
  await page.getByLabel('Include translations').check();
  await page.locator('.publisherOverlayResults').getByText('Translation matches (1)').waitFor();
  await page.evaluate(() => window.sessionAnalyzer.showSearch({ q: 'translation-only needle', layer: 'main', kind: 'assistant_message' }));
  await page.locator('.publisherOverlayResults').getByText('Translation matches (0)').waitFor();
  await page.evaluate(() => window.sessionAnalyzer.showSearch({ q: 'translation-only needle', layer: 'main' }));
  await page.locator('.publisherOverlayResults').getByText('Translation matches (2)').waitFor();
  const hits = page.locator('.publisherOverlayResults a');
  assert.equal(await hits.count(), 2);
  const excerpt = await page.locator('.publisherOverlayResults li p').first().textContent();
  assert.match(excerpt, /^…padding .*needle .*padding…$/u);
  await hits.last().click();
  await waitForSelectedEvent(page, fixture.events[1].user_message.eventId);

  await page.evaluate(() => window.sessionAnalyzer.showSearch({ q: 'translation-only needle', layer: 'main' }));
  await page.locator('.publisherOverlayResults').getByText('Translation matches (2)').waitFor();
  const sessionsTabCount = page.locator('#publisherTabSessions .publisherPaneTabCount');
  assert.equal(await sessionsTabCount.textContent(), '2');
  const searchFilterBtn = page.locator('#searchFilterBtn');
  if (await searchFilterBtn.getAttribute('aria-expanded') !== 'true') await searchFilterBtn.click();
  await page.locator('button[data-search-scope="project"][aria-pressed="true"]').waitFor({ state: 'visible' });
  await page.locator('#searchClearAllBtn').click();
  const returnToSessionBtn = page.locator('#timeline [data-return-to-session]');
  await returnToSessionBtn.waitFor({ state: 'visible' });
  assert.equal(await page.locator('button[data-search-scope="project"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('button[data-search-scope="session"]').getAttribute('aria-pressed'), 'false');
  assert.equal(await sessionsTabCount.textContent(), '2');
  await returnToSessionBtn.click();
  await page.locator(`#timeline article[data-event-id="${fixture.events[1].user_message.eventId}"]`).waitFor({ state: 'visible' });
  if (await searchFilterBtn.getAttribute('aria-expanded') !== 'true') await searchFilterBtn.click();
  await page.locator('button[data-search-scope="session"][aria-pressed="true"]').waitFor({ state: 'visible' });
  await searchFilterBtn.click();

  const narrow = await browser.newPage({ viewport: { width: 400, height: 850 } });
  t.after(() => narrow.close());
  await narrow.goto(site.url);
  await narrow.locator('#sessionList .sessionItem').first().waitFor({ state: 'attached' });
  await narrow.locator('#publisherTabNodes[aria-selected="true"]').waitFor();
  await narrow.locator('.publisherOverlayPanel .publisherAnnotation').first().waitFor({ state: 'visible' });
  await narrow.evaluate(() => window.sessionAnalyzer.showSearch({ q: 'translation-only needle', layer: 'main' }));
  const narrowResults = narrow.locator('.sessionsPane .publisherOverlayResults');
  await narrowResults.getByText('Translation matches (2)').waitFor();
  await narrow.locator('#sessionList').waitFor({ state: 'visible' });
  assert.equal(await narrow.locator('.publisherOverlayPanel').isVisible(), false);
  assert.equal(await narrowResults.evaluate((node) => node.nextElementSibling?.id === 'sessionList'), true);

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
  t.after(() => mobile.close());
  await mobile.goto(site.url);
  await mobile.locator('.publisherOverlayPanel .publisherAnnotation').first().waitFor({ state: 'visible' });
  const mobileListLayout = await mobile.evaluate(() => {
    const cards = [...document.querySelectorAll('.publisherOverlayPanel .publisherAnnotation')];
    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      cardWidths: cards.map((card) => card.getBoundingClientRect().width),
    };
  });
  assert.ok(mobileListLayout.scrollWidth <= mobileListLayout.innerWidth, JSON.stringify(mobileListLayout));
  assert.ok(mobileListLayout.cardWidths.length > 0 && mobileListLayout.cardWidths.every((w) => w <= mobileListLayout.innerWidth + 1), JSON.stringify(mobileListLayout));
  await mobile.locator('.publisherOverlayPanel').getByRole('link', { name: 'Synthetic turning-point' }).click();
  await mobile.locator('.publisherTrailBar').waitFor({ state: 'visible' });
  const mobileBarLayout = await mobile.evaluate(() => {
    const bar = document.querySelector('.publisherTrailBar');
    const barRect = bar.getBoundingClientRect();
    const buttonRights = [...bar.querySelectorAll('.publisherStepBtn')].map((btn) => btn.getBoundingClientRect().right);
    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      barRight: barRect.right,
      buttonRights,
    };
  });
  assert.ok(mobileBarLayout.scrollWidth <= mobileBarLayout.innerWidth, JSON.stringify(mobileBarLayout));
  assert.ok(mobileBarLayout.barRight <= mobileBarLayout.innerWidth + 1, JSON.stringify(mobileBarLayout));
  assert.ok(mobileBarLayout.buttonRights.every((right) => right <= mobileBarLayout.barRight + 1), JSON.stringify(mobileBarLayout));

  const failedPage = await browser.newPage({ viewport: { width: 400, height: 850 } });
  t.after(() => failedPage.close());
  const failedErrors = [];
  failedPage.on('pageerror', (error) => failedErrors.push(error.message));
  await failedPage.route('**/overlay/index.json', (route) => route.fulfill({ status: 404, body: '' }));
  await failedPage.goto(site.url);
  await failedPage.getByText('Publisher overlay could not be loaded.').waitFor();
  await failedPage.locator('#sessionList .sessionItem').first().waitFor();
  await failedPage.evaluate((target) => window.sessionAnalyzer.openEvent(target), { sessionId, eventId });
  await waitForSelectedEvent(failedPage, eventId);
  assert.equal(await failedPage.evaluate((target) => window.sessionAnalyzer.getTranslation(target)
    .then(() => null).catch((error) => error.code), { sessionId, eventId }), 'OVERLAY_UNAVAILABLE');
  assert.deepEqual(failedErrors, []);
});

test('publisher overlay localizes session titles, static header chrome, and Trajectory previews', { timeout: 120000 }, async (t) => {
  const { createPublisherOverlayFixture } = require('../test/helpers/publisher-overlay-fixture');
  const fixture = await createPublisherOverlayFixture(t);
  await fixture.writeOverlay({
    sessions: [
      { sessionId: fixture.sessionIds[0], title: { en: 'Synthetic Case Session One' } },
      { sessionId: fixture.sessionIds[1], title: { en: 'Synthetic Case Session Two' } },
    ],
    translations: [
      { ...fixture.translations[0], text: fixture.translationText.replace('Run verify.py.', 'Use $x_i$, $h_2$, $a*b$ on `verify_v5.py`.') },
      fixture.translations[1],
    ],
  });
  const site = await startStaticSite(t, fixture, {
    overlay: fixture.overlay,
    title: 'Synthetic Case',
    homeUrl: '../',
    homeLabel: 'Portal',
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openPage(t, browser, site);

  const homeLink = page.locator('#staticHomeLink');
  await homeLink.waitFor({ state: 'visible' });
  assert.equal(await homeLink.textContent(), '← Portal');
  assert.equal(await homeLink.getAttribute('href'), '../');
  assert.equal(await page.locator('#projectTitle').textContent(), 'Synthetic Case');
  assert.equal(await page.locator('.projectSwitchHint').isVisible(), false);
  assert.equal(await page.locator('#projectRefreshBtn').isVisible(), false);

  await page.locator('#sessionHeader h2').getByText('Synthetic Case Session One', { exact: true }).waitFor();
  await page.locator('.publisherOverlayPanel .publisherCardSession').first().getByText('Synthetic Case Session One', { exact: true }).waitFor();
  await page.locator('#publisherTabSessions').click();
  await page.locator('#sessionList .sessionTitle').first().getByText('Synthetic Case Session One', { exact: true }).waitFor();

  await page.evaluate(() => window.sessionAnalyzer.showSearch({ q: 'translation-only needle', layer: 'main' }));
  await page.locator('.publisherOverlayResults a').first().getByText('Synthetic Case Session One', { exact: true }).waitFor();
  await page.locator('.publisherOverlayResults a').first().click();
  await waitForSelectedEvent(page, fixture.events[0].user_message.eventId);

  await page.locator('[data-main-presentation="trajectory"]').click();
  const trajEvent = page.locator(`button.trajectoryEvent[data-event-id="${fixture.events[0].user_message.eventId}"]`);
  await trajEvent.waitFor({ state: 'visible' });
  const enPreview = trajEvent.locator('.trajectoryEventPreview');
  await enPreview.getByText('Synthetic translation-only needle', { exact: false }).waitFor();
  const enPreviewText = await enPreview.textContent();
  assert.ok(enPreviewText.includes('x_i, h_2, a*b'), enPreviewText);
  assert.ok(enPreviewText.includes('verify_v5.py'), enPreviewText);
  assert.equal(await enPreview.getAttribute('title'), 'Publisher translation · en');
  const enAriaLabel = await trajEvent.getAttribute('aria-label');
  assert.ok(enAriaLabel.includes('User message') && enAriaLabel.includes('Synthetic translation-only needle') && !enAriaLabel.includes('★'));
  await trajEvent.locator('.publisherTrajectoryBadge').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.publisherTrailBar').evaluate((node) => getComputedStyle(node).position), 'static');

  await page.locator('#localeSelect').selectOption('zh-CN');
  await page.locator('#publisherTabSessions').click();
  await page.locator('#sessionList .sessionTitle').first().getByText('原始问题', { exact: false }).waitFor();
  await page.locator('#sessionHeader h2').getByText('原始问题', { exact: false }).waitFor();
  const zhPreview = trajEvent.locator('.trajectoryEventPreview');
  await zhPreview.getByText('原始问题', { exact: false }).waitFor();
  assert.equal(await zhPreview.getAttribute('title'), null);
  const zhAriaLabel = await trajEvent.getAttribute('aria-label');
  assert.ok(zhAriaLabel.includes('原始问题') && !zhAriaLabel.includes('Synthetic translation-only needle'));

  const missingTitlesPage = await browser.newPage({ locale: 'en-US' });
  t.after(() => missingTitlesPage.close());
  const missingTitlesErrors = [];
  missingTitlesPage.on('pageerror', (error) => missingTitlesErrors.push(error.message));
  await missingTitlesPage.route('**/overlay/sessions.json', (route) => route.fulfill({ status: 404, body: '' }));
  await missingTitlesPage.goto(site.url);
  await missingTitlesPage.waitForFunction(() => window.sessionAnalyzer && document.querySelector('#sessionList .sessionItem'));
  await missingTitlesPage.locator('#sessionHeader h2').getByText('原始问题', { exact: false }).waitFor();
  await missingTitlesPage.locator('.publisherOverlayPanel').getByRole('heading', { name: 'Representative trail nodes', exact: true }).waitFor();
  await missingTitlesPage.locator('.publisherOverlayPanel').getByRole('link', { name: 'Synthetic turning-point' }).waitFor();
  await missingTitlesPage.locator(`#timeline article[data-event-id="${fixture.events[0].user_message.eventId}"] .publisherTranslation`)
    .getByText('Publisher translation · en', { exact: true }).waitFor();
  assert.equal((await missingTitlesPage.evaluate(() => window.sessionAnalyzer.getAnnotations())).length, 4);
  assert.ok(await missingTitlesPage.evaluate((target) => window.sessionAnalyzer.getTranslation(target), fixture.events[0].user_message));
  assert.deepEqual(missingTitlesErrors, []);
});

test('static export renders KaTeX math offline with vendored fonts and keeps search highlights out of math DOM', { timeout: 120000 }, async (t) => {
  const fixture = await createStaticExportFixture();
  t.after(() => fs.rm(fixture.directory, { recursive: true, force: true }));
  const first = fixture.sessions[0];
  const turn = `${first.id}-turn-math`;
  const mathMessage = [
    'Math probe \\(x_1 + x_2\\), inline $S(\\rho) \\ge V_5$, currency $5 and $10, \\[y_1^2\\],',
    '',
    '$$',
    '\\sum_{k=1}^{n} \\psi_k = 0',
    '$$',
  ].join('\n');
  const rows = [
    { type: 'event_msg', timestamp: new Date(Date.UTC(2026, 0, 3, 2, 0, 0)).toISOString(), payload: { type: 'task_started', turn_id: turn } },
    { type: 'turn_context', timestamp: new Date(Date.UTC(2026, 0, 3, 2, 0, 1)).toISOString(), payload: { turn_id: turn, cwd: fixture.repo, model: 'synthetic-model' } },
    { type: 'response_item', timestamp: new Date(Date.UTC(2026, 0, 3, 2, 0, 2)).toISOString(), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: mathMessage }] } },
    { type: 'event_msg', timestamp: new Date(Date.UTC(2026, 0, 3, 2, 0, 3)).toISOString(), payload: { type: 'task_complete', turn_id: turn } },
  ];
  await fs.appendFile(path.join(fixture.codexHome, first.relativeFile), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);

  const site = await startStaticSite(t, fixture);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  const fontResponses = [];
  const cssResponses = [];
  const externalRequests = [];
  const errors = [];
  page.on('request', (request) => {
    const u = new URL(request.url());
    if (u.origin !== site.origin || !u.pathname.startsWith('/viewer/')) externalRequests.push(u.href);
  });
  page.on('response', (response) => {
    const u = new URL(response.url());
    if (u.pathname.endsWith('/katex.min.css')) cssResponses.push(response.status());
    if (u.pathname.endsWith('.woff2')) fontResponses.push({ status: response.status(), ct: response.headers()['content-type'] });
  });
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
    assert.deepEqual(externalRequests, []);
  });

  await page.goto(site.url);
  await page.waitForFunction(() => window.sessionAnalyzer && document.querySelector('#sessionList .sessionItem'));

  const { events } = await site.transport.request(`/api/sessions/${first.id}/timeline?limit=500`);
  const mathEvent = events.find((event) => event.kind === 'assistant_message' && String(event.preview || '').includes('Math probe'));
  assert.ok(mathEvent, 'math assistant message exists');

  await page.evaluate((target) => window.sessionAnalyzer.openEvent(target), { sessionId: first.id, eventId: mathEvent.id });
  await waitForSelectedEvent(page, mathEvent.id);
  const toggle = page.locator(`#timeline article[data-event-id="${mathEvent.id}"] > .eventHeader > .eventToggle`);
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  await page.locator(`#timeline article[data-event-id="${mathEvent.id}"] .mdBlock .katex`).first().waitFor({ state: 'visible' });
  await page.evaluate(() => document.fonts.ready);

  const metrics = await page.evaluate((eventId) => {
    const card = document.querySelector(`#timeline article[data-event-id="${CSS.escape(eventId)}"] .mdBlock`);
    const inlineMath = card?.querySelectorAll('.katex') || [];
    const displayMath = card?.querySelectorAll('.katex-display') || [];
    const boxes = [...inlineMath].map((el) => {
      const r = el.getBoundingClientRect();
      return { width: r.width, height: r.height };
    });
    return {
      text: card?.textContent || '',
      inlineCount: inlineMath.length,
      displayCount: displayMath.length,
      boxes,
    };
  }, mathEvent.id);
  assert.equal(metrics.inlineCount, 4);
  assert.equal(metrics.displayCount, 2);
  assert.ok(metrics.boxes.every((box) => box.width > 0 && box.height > 0), JSON.stringify(metrics.boxes));
  assert.match(metrics.text, /currency \$5 and \$10/u);

  await page.evaluate((sessionId) => window.sessionAnalyzer.showSearch({
    sessionId, q: 'Math probe', layer: 'main',
  }), first.id);
  await page.waitForFunction((eventId) => Boolean(document.querySelector(`#timeline article[data-event-id="${CSS.escape(eventId)}"] mark.searchMark`)), mathEvent.id);
  const markInsideKatex = await page.evaluate(() => Boolean(document.querySelector('.katex mark.searchMark')));
  assert.equal(markInsideKatex, false);

  assert.deepEqual(cssResponses, [200]);
  assert.ok(fontResponses.length > 0, 'KaTeX .woff2 font requests should fire');
  assert.ok(fontResponses.every((item) => item.status === 200 && item.ct === 'font/woff2'), JSON.stringify(fontResponses));
});
