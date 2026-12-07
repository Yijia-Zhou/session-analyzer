'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHistoryService } = require('../src/history-service');
const { exportStaticSite } = require('../src/static-export');
const { loadStaticTransport } = require('../src/browser/static-transport');
const { readEventDetailForDelivery } = require('../src/shared/logical-detail-contract');

test('a frozen site preserves a large FileChange and isolates a different invalid Detail projection', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'static-detail-overflow-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const codexHome = path.join(directory, 'codex-home');
  const out = path.join(directory, 'site');
  const sessionId = '00000000-0010-4000-8000-000000000000';
  const repo = '/synthetic/detail-overflow';
  const parentTurnId = 'fixture-parent-turn';
  const childTurnId = 'fixture-child-turn';
  const content = Array.from({ length: 5406 }, (_, index) => `synthetic row ${index}\n`).join('');
  const patchItem = { type: 'FileChange', id: 'fixture-large-add', status: 'completed',
    changes: { 'synthetic.dat': { type: 'add', content } } };
  const rows = [
    { type: 'session_meta', payload: { id: sessionId, cwd: repo, cli_version: '0.172.0', originator: 'codex_cli_rs', source: 'cli' } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: parentTurnId } },
    { type: 'turn_context', payload: { turn_id: parentTurnId, cwd: repo, model: 'synthetic-model' } },
    { type: 'response_item', payload: { type: 'web_search_call', id: 'fixture-bad-detail', status: 'completed',
      action: { type: 'search', query: 'synthetic search', entries: Array(5001).fill(0) } } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: parentTurnId } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: childTurnId,
      turn_attribution: { turn_id: childTurnId, parent_turn_id: parentTurnId } } },
    { type: 'turn_context', payload: { turn_id: childTurnId, cwd: repo, model: 'synthetic-model' } },
    { type: 'event_msg', payload: { type: 'item_completed', thread_id: sessionId, turn_id: childTurnId, item: patchItem } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'Synthetic event after the invalid detail' } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: childTurnId } },
  ];
  const lines = rows.map((row, ordinal) => JSON.stringify({ ...row, ordinal,
    timestamp: new Date(Date.UTC(2026, 0, 2, 1, 1, 1 + ordinal)).toISOString() }));
  const logs = path.join(codexHome, 'sessions', '2026', '01', '02');
  await fs.mkdir(logs, { recursive: true });
  await fs.writeFile(path.join(logs, `rollout-2026-01-02T01-01-01-${sessionId}.jsonl`), `${lines.join('\n')}\n`);

  const options = { source: 'codex', codexHome, repo, projectPathSemantics: 'posix' };
  const report = await exportStaticSite({ ...options, out });
  const staticUrl = new URL('https://static.example.test/preview/');
  const transport = await loadStaticTransport(staticUrl, { fetchImpl: async (url, { signal } = {}) => {
    assert.equal(url.origin, staticUrl.origin);
    assert.ok(url.pathname.startsWith(staticUrl.pathname));
    const file = url.pathname.slice(staticUrl.pathname.length);
    return new Response(await fs.readFile(path.join(out, file), { signal }));
  } });
  const service = await createHistoryService(options);
  t.after(() => service.close());
  const viewer = service.createViewerServer().listen(0, '127.0.0.1');
  await once(viewer, 'listening');
  t.after(() => new Promise((resolve) => { viewer.close(resolve); viewer.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${viewer.address().port}`;

  const sessionRoute = `/api/sessions/${sessionId}`;
  const { events } = await transport.request(`${sessionRoute}/timeline`);
  const patch = events.find(({ kind }) => kind === 'patch');
  const invalid = events.find(({ kind }) => kind === 'web_search');
  const followup = events.find(({ kind }) => kind === 'user_message');
  const routeFor = event => `${sessionRoute}/events/${encodeURIComponent(event.id)}/detail`;
  const livePatch = await fetch(origin + routeFor(patch));
  assert.equal(livePatch.status, 200);
  const staticPatch = await transport.request(routeFor(patch));
  const patchFiles = detail => detail.timelineSections.find(({ type }) => type === 'patch').files;
  assert.deepEqual(patchFiles(staticPatch), patchFiles(await livePatch.json()));
  const [file] = patchFiles(staticPatch);
  assert.equal(file.additions, 5406);
  assert.equal(file.deletions, 0);
  assert.equal(file.hunks[0].lines.length, 2000);
  assert.equal(file.hunks[0].lines[0].content, 'synthetic row 0');
  assert.equal(file.hunks[0].lines.at(-1).content, 'synthetic row 1999');
  assert.equal(file.omittedLines, 3406);
  assert.ok(report.warnings.some(warning => warning.code === 'PATCH_PREVIEW_TRUNCATED'
    && warning.sessionId === sessionId && warning.eventId === patch.id && warning.omittedLines === 3406));
  const raw = await transport.request(`${sessionRoute}/raw/${encodeURIComponent(staticPatch.rawRefs[0].rawId)}`);
  assert.equal(raw.raw, lines[rows.findIndex((row) => row.payload.item === patchItem)]);
  assert.equal(raw.parsed.payload.item.changes['synthetic.dat'].content, content);

  const invalidRoute = routeFor(invalid);
  const liveFailure = await fetch(origin + invalidRoute);
  assert.equal(liveFailure.status, 500);
  const message = `Event detail is unavailable for session ${sessionId}, event ${invalid.id}.`;
  const code = 'LOGICAL_DETAIL_CONTRACT_VIOLATION';
  const details = { sessionId, eventId: invalid.id, layer: 'main', view: 'default' };
  assert.deepEqual(await liveFailure.json(), { error: message, code, details });
  await assert.rejects(transport.request(invalidRoute), { status: 500, code, message, details });
  assert.ok(report.warnings.some(warning => warning.code === 'EVENT_DETAIL_UNAVAILABLE'
    && warning.sessionId === sessionId && warning.eventId === invalid.id && warning.status === 500
    && warning.layer === 'main' && warning.view === 'default' && warning.errorCode === code && warning.message === message));
  assert.equal((await fetch(`${origin}${invalidRoute}?view=folded`)).status, 404);
  await assert.rejects(transport.request(`${invalidRoute}?view=folded`), { status: 404, message: 'Unknown event' });
  assert.equal(staticPatch.inspectorSections.find(({ type }) => type === 'turn_lineage').parent.target.eventId, invalid.id);
  const lineageRoute = `${sessionRoute}/events/${encodeURIComponent(patch.id)}/turn-lineage`;
  for (const locale of ['en', 'zh-CN']) {
    const args = { relation: 'parent', source: 'codex', repoRoot: repo, locale };
    const live = await fetch(`${origin}${lineageRoute}?${new URLSearchParams({ ...args, indexRevision: 1 })}`);
    assert.equal(live.status, 500);
    assert.deepEqual(await live.json(), { error: message, code, details });
    const frozen = new URLSearchParams({ ...args, indexRevision: report.dataVersion });
    await assert.rejects(transport.request(`${lineageRoute}?${frozen}`), { status: 500, code, message, details });
  }
  assert.equal((await transport.request(routeFor(followup))).id, followup.id);
});

test('Detail projection delivery propagates source, cancellation and infrastructure failures', async () => {
  for (const failure of [Object.assign(new Error('source changed'), { code: 'INDEXED_SOURCE_STALE' }),
    new DOMException('aborted', 'AbortError'), new TypeError('unexpected error')]) {
    await assert.rejects(readEventDetailForDelivery({}, () => { throw failure; }), error => error === failure);
  }
});
