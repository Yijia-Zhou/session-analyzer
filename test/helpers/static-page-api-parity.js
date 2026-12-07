'use strict';

const assert = require('node:assert/strict');
const { createPageApi } = require('../../src/browser/page-api');
const { scanProjectQueryShard } = require('../../src/project-query-store');
const { staticBudgetBytes } = require('../../src/shared/static-projection');

function withoutCursors(result) {
  const { beforeCursor: _beforeCursor, afterCursor: _afterCursor, ...window } = result;
  return window;
}

async function drain(page, initial, name) {
  const ids = [];
  let cursor = initial[name];
  while (cursor) {
    const result = await page.readAround({ cursor });
    assert.notEqual(result[name], cursor, 'continuing a cursor must progress');
    const pageIds = result.events.map(({ id }) => id);
    if (name === 'beforeCursor') ids.unshift(...pageIds);
    else ids.push(...pageIds);
    cursor = result[name];
  }
  return ids;
}

async function exhaustiveIds(service, query) {
  return service.withIndexedSnapshot(async (index) => {
    const sessions = [];
    const normalizeFile = (value) => value.toLowerCase().replace(/\\/g, '/');
    for (const session of index.sessions) {
      if (query.sessionId && session.id !== query.sessionId) continue;
      let ordinal = -1;
      const hits = [];
      await scanProjectQueryShard(index.projectQueryStore, session.id, query.layer || 'main', { includeText: true }, (row) => {
        if (query.kind && row.kind !== query.kind && row.subtype !== query.kind) return;
        if (query.status && row.status !== query.status) return;
        if (query.tool && !String(row.toolName || '').toLowerCase().includes(query.tool.toLowerCase())) return;
        if (query.file && !row.filterFiles.some((file) => normalizeFile(file).includes(normalizeFile(query.file)))) return;
        ordinal += 1;
        const needle = query.q.toLowerCase();
        if ([row.preview, row.searchText].some((text) => text.toLowerCase().includes(needle))) hits.push({ row, ordinal });
      });
      if (!hits.length) continue;
      const latest = hits.reduce((left, right) => left.row.timestamp > right.row.timestamp ? left : right);
      sessions.push({ id: session.id, hits, latest });
    }
    return sessions.sort((left, right) => right.latest.row.timestamp.localeCompare(left.latest.row.timestamp)
      || right.latest.ordinal - left.latest.ordinal || left.id.localeCompare(right.id))
      .flatMap(({ id: sessionId, hits }) => hits.map(({ row }) => [sessionId, row.eventId]));
  });
}

async function comparePageApi({ client, origin, normalize, sessionId, service }) {
  for (const locale of client.config.locales) {
    const localizedUrl = (route) => {
      const url = new URL(route, origin);
      url.searchParams.set('locale', locale);
      return url;
    };
    const live = createPageApi({ api: async (route) => {
      const response = await fetch(localizedUrl(route));
      const payload = await response.json();
      if (!response.ok) throw Object.assign(new Error(payload.error), { status: response.status, code: payload.code });
      return payload;
    } });
    const frozen = createPageApi({ api: (route) => {
      const url = localizedUrl(route);
      return client.request(`${url.pathname}${url.search}`);
    } });
    const search = async (query) => {
      const result = await frozen.searchEvents(query);
      const liveResult = await live.searchEvents(query);
      assert.deepEqual(result, normalize(liveResult));
      const expected = await exhaustiveIds(service, query);
      const [offset, limit] = [query.offset ?? 0, query.limit ?? 20];
      for (const response of [liveResult, result]) {
        assert.equal(response.total, expected.length);
        assert.deepEqual(response.results.map(({ sessionId, eventId }) => [sessionId, eventId]),
          expected.slice(offset, offset + limit));
      }
      return result;
    };
    await search({ q: 'common-term', offset: 1, limit: 3 });
    const tied = await search({ q: 'fixture equal-latest needle', layer: 'main' });
    assert.equal(tied.total, 2);
    assert.equal(tied.results[0].timestamp, tied.results[1].timestamp);
    assert.notEqual(tied.results[0].sessionId, tied.results[1].sessionId);
    await search({ q: 'common-term', layer: 'main', file: 'src/synthetic.js', kind: 'patch' });
    const allToolCandidates = await search({ q: 'common-term', layer: 'main', status: 'success' });
    const matchingTool = await search({ q: 'common-term', layer: 'main', status: 'success', tool: 'shell_command', offset: 1, limit: 3 });
    assert.ok(matchingTool.total > 1 && matchingTool.total < allToolCandidates.total);
    await search({ q: 'common-term', layer: 'main', tool: 'absent-synthetic-tool' });
    const protocol = await search({ q: 'fixture-protocol-only-needle', layer: 'protocol' });
    assert.ok(protocol.total > 0);
    const explicit = await search({ q: '共同检索', sessionId, layer: 'main', kind: 'user_message' });
    assert.ok(explicit.total > 0);
    const atom = explicit.results[0];
    assert.match(atom.permalink, /^#ref=sf1\./);
    const ref = new URLSearchParams(atom.permalink.slice(1)).get('ref');
    assert.deepEqual(await frozen.resolveRef(ref), await live.resolveRef(ref));
    const eventOptions = { sessionId, eventId: atom.eventId, layer: atom.layer };
    assert.deepEqual(await frozen.getEvent(eventOptions), normalize(await live.getEvent(eventOptions)));
    assert.deepEqual(await frozen.getEventDetail(eventOptions), normalize(await live.getEventDetail(eventOptions)));
    const zeroOptions = { ...eventOptions, before: 0, after: 0 };
    const localInitial = await live.readAround(zeroOptions);
    const siteInitial = await frozen.readAround(zeroOptions);
    assert.deepEqual(withoutCursors(siteInitial), normalize(withoutCursors(localInitial)));
    assert.deepEqual(siteInitial.events.map(({ id }) => id), [atom.eventId]);
    for (const name of ['beforeCursor', 'afterCursor']) {
      assert.deepEqual(await drain(frozen, siteInitial, name), await drain(live, localInitial, name));
    }
    const anchor = (await frozen.readAround({ ...zeroOptions, includeDetail: true })).anchor;
    const detailed = { ...eventOptions, before: 2, after: 3, includeDetail: true, maxBytes: staticBudgetBytes(anchor) + 1 };
    const tight = await frozen.readAround(detailed);
    assert.deepEqual(withoutCursors(tight), normalize(withoutCursors(await live.readAround(detailed))));
    assert.deepEqual(tight.events.map(({ id }) => id), [atom.eventId]);
    await assert.rejects(frozen.readAround({ ...eventOptions, maxBytes: 1 }), { code: 'READ_BUDGET_EXCEEDED' });
  }
}

module.exports = { comparePageApi };
