'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createStaticExportFixture } = require('../scripts/static-export-fixture');
const { createHistoryService } = require('../src/history-service');
const { exportStaticSite } = require('../src/static-export');
const { createStaticTransport, loadStaticTransport } = require('../src/browser/static-transport');
const { portableProjection, portableStatePayload } = require('../src/shared/static-projection');
const { staticReferenceFromEvent } = require('../src/shared/static-reference');
const { comparePageApi } = require('./helpers/static-page-api-parity');

const deployment = 'https://static.example.test/viewer/';
const revisions = { active: 'a'.repeat(64), retired: 'b'.repeat(64) };

function route(pathname, values = {}) {
  const query = new URLSearchParams(values).toString();
  return query ? `${pathname}?${query}` : pathname;
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function fsFetch(root) {
  return async (url, { signal } = {}) => {
    assert.equal(url.origin, new URL(deployment).origin);
    assert.ok(url.pathname.startsWith('/viewer/'));
    const relative = url.pathname.slice('/viewer/'.length);
    try {
      return new Response(await fs.readFile(path.join(root, relative), { signal }));
    } catch (error) {
      if (error.code === 'ENOENT') return new Response(null, { status: 404 });
      throw error;
    }
  };
}

test('static transport keeps deduplicated reads when one caller aborts, then caches the result', async () => {
  let reads = 0;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const config = { schemaVersion: 1, dataVersion: revisions.active, locales: ['en'], defaultLocale: 'en', capabilities: { raw: true } };
  const client = createStaticTransport(config, {
    documentUrl: deployment,
    fetchImpl: async (url, { signal }) => {
      assert.equal(url.href, `${deployment}data/${revisions.active}/state.en.json`);
      reads += 1;
      await held;
      assert.equal(signal.aborted, false);
      return json({ repoRoot: '/recorded/project' });
    },
  });
  const controller = new AbortController();
  const cancelled = assert.rejects(client.request('/api/state', { signal: controller.signal }), { name: 'AbortError' });
  const remaining = client.request('/api/state?locale=zh-CN');
  controller.abort();
  release();
  await cancelled;
  assert.equal((await remaining).indexRevision, revisions.active);
  assert.equal((await client.request('/api/state')).repoRoot, '/recorded/project');
  assert.equal(reads, 1);
});

test('static detection and asset paths stay confined to the deployed directory', async () => {
  assert.equal(await loadStaticTransport(deployment, { fetchImpl: async (url) => {
    assert.equal(url.href, `${deployment}static-config.json`);
    return new Response(null, { status: 404 });
  } }), null);
  await assert.rejects(loadStaticTransport(deployment, { fetchImpl: async () => json({ schemaVersion: 0 }) }),
    { code: 'STATIC_EXPORT_INVALID', status: 500 });
  let reads = 0;
  const client = createStaticTransport({ schemaVersion: 1, dataVersion: revisions.active,
    locales: ['en'], defaultLocale: 'en', capabilities: { raw: false } }, {
    documentUrl: deployment,
    fetchImpl: async () => {
      assert.equal(++reads, 1);
      return json({ sessions: { 'session-id': '../../elsewhere' } });
    },
  });
  await assert.rejects(client.request('/api/sessions/session-id/analysis'), { code: 'STATIC_EXPORT_INVALID', status: 500 });
  await assert.rejects(client.request('/api/sessions/session-id/raw/raw-id'), { code: 'STATIC_EXPORT_UNAVAILABLE', status: 403 });
  await assert.rejects(client.request(route('/api/raw', { file: 'source.jsonl', line: 1 })), { code: 'STATIC_EXPORT_UNAVAILABLE', status: 403 });
  await assert.rejects(client.request('/api/pi/navigation'), { code: 'STATIC_EXPORT_UNAVAILABLE', status: 403 });
  await assert.rejects(client.request('/api/source', { method: 'POST' }), { code: 'STATIC_EXPORT_UNAVAILABLE', status: 403 });
  await assert.rejects(client.request('https://example.invalid/api/state'), { code: 'STATIC_EXPORT_UNAVAILABLE', status: 403 });
});

test('static route responses match a fixed Codex viewer over a synthetic snapshot', { timeout: 120000 }, async (t) => {
  const fixture = await createStaticExportFixture({ profile: 'small' });
  t.after(() => fs.rm(fixture.directory, { recursive: true, force: true }));
  const { codexHome, repo } = fixture;
  const options = { source: 'codex', codexHome, repo, projectPathSemantics: 'posix' };
  const out = path.join(fixture.directory, 'site');
  await exportStaticSite({ ...options, out, maxFileBytes: 65536 });
  const fetchStaticFile = fsFetch(out);
  const client = await loadStaticTransport(deployment, { fetchImpl: fetchStaticFile });
  const { dataVersion } = client.config;
  const service = await createHistoryService(options);
  t.after(() => service.close());
  const server = service.createViewerServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const sessionId = fixture.sessions[0].id;
  const session = `/api/sessions/${encodeURIComponent(sessionId)}`;
  const normalize = (value) => portableProjection(value, { indexRevision: dataVersion, sourceHome: codexHome });

  async function compare(pathname, values = {}, { revision = false, fromState = false } = {}) {
    const liveRoute = route(pathname, revision ? { ...values, indexRevision: 1 } : values);
    const staticRoute = route(pathname, revision ? { ...values, indexRevision: dataVersion } : values);
    const response = await fetch(new URL(liveRoute, origin));
    const body = await response.json();
    if (!response.ok) {
      await assert.rejects(client.request(staticRoute), { status: response.status, code: body.code, message: body.error }, staticRoute);
      return null;
    }
    const projected = fromState ? portableStatePayload(body, client.config, codexHome) : normalize(body);
    const actual = await client.request(staticRoute);
    assert.deepEqual(actual, projected, staticRoute);
    return actual;
  }

  const mainByLocale = new Map();
  for (const locale of client.config.locales) {
    await compare('/api/state', { locale }, { fromState: true });
    await compare('/api/sessions', { locale });
    await compare('/api/sessions', { locale, sort: 'events-desc' });
    await compare('/api/sessions', { locale, q: '共同检索', layer: 'main', kind: 'user_message', limit: 1 });
    await compare('/api/sessions', { locale, q: 'fixture-protocol-only-needle', layer: 'protocol' });
    await compare('/api/sessions', { locale, q: 'common-term', tool: 'exec', status: 'completed' });
    for (const layer of ['main', 'protocol', 'raw']) {
      await compare('/api/file-suggestions', { locale, layer });
      await compare('/api/file-suggestions', { locale, layer, sessionId });
      const first = await compare(`${session}/timeline`, { locale, layer, q: 'common-term', offset: 0, limit: 5 }, { revision: true });
      if (layer === 'main') mainByLocale.set(locale, first);
      for (const offset of [5, Math.max(0, first.total - 2), first.total + 1]) {
        await compare(`${session}/timeline`, { locale, layer, offset, limit: 5 }, { revision: true });
      }
      const event = first.events[0];
      assert.ok(event);
      const eventPath = `${session}/events/${encodeURIComponent(event.id)}`;
      await compare(eventPath, { locale, layer });
      await compare(`${eventPath}/detail`, { locale, layer });
      await compare(`${eventPath}/detail`, { locale, layer, view: 'folded' });
    }
    await compare(`${session}/file-activity`, { locale, file: 'src/synthetic.js', limit: 2 }, { revision: true });
    await compare(`${session}/analysis`, { locale });
  }

  const { events } = mainByLocale.get('en');
  const ref = staticReferenceFromEvent(sessionId, events[0]);
  assert.ok(ref);
  const resolved = await client.request(route('/api/history/resolve', { ref }));
  // The fixed subject and neighboring order survive subpath hosting.
  assert.deepEqual(resolved.target, { sessionId, eventId: events[0].id, layer: 'main' });
  assert.equal(resolved.context.events[0].anchor, true);
  assert.equal(resolved.context.events[1].eventId, events[1].id);
  const source = events.find((event) => event.rawRefs?.length).rawRefs[0];
  await compare(`${session}/raw/${encodeURIComponent(source.rawId)}`);
  await compare('/api/raw', { file: source.sourceLocator.file, line: source.line });
  const full = await client.request(route(`${session}/timeline`, { layer: 'main', limit: 500 }));
  const folded = full.events.find((event) => event.kind === 'code_mode_operation');
  assert.ok(folded, 'fixture has a Code Mode Operation');
  assert.ok(await compare(`${session}/events/${encodeURIComponent(folded.id)}/detail`, { view: 'folded' }));
  const imageEvent = full.events.find((event) => event.toolName === 'view_image');
  assert.ok(imageEvent, 'fixture has a view_image event');
  const imageDetailRoute = `${session}/events/${encodeURIComponent(imageEvent.id)}/detail`;
  const imageDetail = await (await fetch(new URL(imageDetailRoute, origin))).json();
  const media = imageDetail.inspectorSections.find((section) => section.type === 'image_preview').images;
  assert.ok(media.length);
  const imagePaths = new Map();
  for (const image of media) {
    const asset = await client.request(image.src);
    const serverImage = await fetch(new URL(image.src, origin));
    const staticImage = await fetchStaticFile(new URL(asset.src, deployment));
    assert.equal(asset.mimeType, serverImage.headers.get('content-type'));
    assert.deepEqual(await staticImage.arrayBuffer(), await serverImage.arrayBuffer());
    imagePaths.set(image.src, asset.src);
  }
  assert.deepEqual(await client.request(imageDetailRoute), portableProjection(imageDetail, { indexRevision: dataVersion,
    imageUrl: (src) => imagePaths.get(src) || src, sourceHome: codexHome }));
  const childTurnEvent = full.events.find((event) => event.turnId === `${sessionId}-turn-2`);
  assert.ok(childTurnEvent, 'fixture has a related turn');
  for (const relation of ['parent', 'root']) {
    assert.ok(await compare(`${session}/events/${encodeURIComponent(childTurnEvent.id)}/turn-lineage`,
      { relation, repoRoot: repo, source: 'codex' }, { revision: true }));
  }
  await compare('/api/file-suggestions', { sessionId: 'missing' });
  await compare('/api/file-suggestions', { layer: 'unsupported' });
  await compare('/api/file-suggestions', { sessionId, layer: 'unsupported' });
  await compare('/api/history/resolve', { ref: 'er2.invalid' });
  await compare('/api/history/resolve', { ref: 'er1.x' });
  await compare('/api/history/resolve', { ref: 'invalid' });
  await compare('/api/sessions/missing/timeline', {}, { revision: true });
  await compare(`${session}/events/missing`);
  await compare(`${session}/events/missing/detail`);
  await compare(`${session}/events/missing/image-previews/unknown`);
  await compare(`${session}/raw/missing`);
  await compare('/api/raw', { file: 'unlisted.jsonl', line: 1 });
  await compare('/api/raw', { file: source.sourceLocator.file, line: 0 });
  await compare(`${session}/file-activity`);
  await compare(`${session}/timeline`, { limit: 0 });
  await compare(`${session}/timeline`, { indexRevision: 'malformed' });
  await assert.rejects(client.request(route(`${session}/timeline`, { indexRevision: revisions.retired })),
    { status: 409, code: 'INDEX_REVISION_RETIRED' });
  const publicSessions = await client.request('/api/sessions');
  const originalTitle = publicSessions.sessions[0].title;
  publicSessions.sessions[0].title = 'Caller changed a copy';
  assert.equal((await client.request('/api/sessions')).sessions[0].title, originalTitle);
  await comparePageApi({ client, origin, normalize, sessionId, service });
});
