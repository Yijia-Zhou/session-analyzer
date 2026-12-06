'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPageApi } = require('../src/browser/page-api');

function row(id, { layer = 'main', kind = 'user_message', text = id, status = 'success' } = {}) {
  return { id, layer, kind, status, timestamp: '2026-01-01T00:00:00.000Z', preview: text };
}

function fixture(sessions, { beforeRequest, beginNavigation } = {}) {
  const requests = [];
  const presented = [];
  const details = new Map();
  const state = { projectSelected: true, indexRevision: 1, generatedAt: 'first index', locale: 'en', repoRoot: '/project' };
  const api = async (path) => {
    requests.push(path);
    await beforeRequest?.(path);
    const { pathname, searchParams } = new URL(path, 'https://example.test');
    const locale = searchParams.get('locale') || state.locale;
    if (pathname === '/api/state') return { ...state, locale };
    if (pathname === '/api/sessions') {
      assert.equal(searchParams.get('sort'), 'latest-match-desc');
      return { indexRevision: state.indexRevision, sessions: sessions.map(({ id, title }) => ({ id, title })) };
    }
    if (pathname === '/api/history/resolve') return { target: { sessionId: sessions[0].id, eventId: sessions[0].events[0].id, layer: 'main' } };
    const [, , , sessionId, endpoint, eventId, view] = pathname.split('/');
    const session = sessions.find(({ id }) => id === sessionId);
    if (!session) throw Object.assign(new Error('Unknown session'), { status: 404 });
    if (endpoint === 'events') {
      if (view === 'detail') return { ...(details.get(eventId) || { body: 'short' }), locale };
      return session.events.find((event) => event.id === eventId);
    }
    const layer = searchParams.get('layer');
    const kind = searchParams.get('kind');
    const query = searchParams.get('q');
    const events = session.events.filter((event) => event.layer === layer && (!kind || event.kind === kind));
    const offset = Number(searchParams.get('offset'));
    const limit = Number(searchParams.get('limit'));
    return {
      indexRevision: state.indexRevision,
      offset,
      total: events.length,
      session: { title: session.title },
      events: events.slice(offset, offset + limit).map((event) => {
        const hasSearchHit = Boolean(query && event.preview.toLowerCase().includes(query.toLowerCase()));
        return { ...event, locale, hasSearchHit, snippet: hasSearchHit ? event.preview : '' };
      }),
    };
  };
  const page = createPageApi({
    api,
    beginNavigation,
    permalink: (sessionId, event) => `#session=${sessionId}&event=${event.id}`,
    presentEvent: async (target) => { presented.push(target); return target; },
    presentSearch: async (query) => { presented.push(query); return query; },
  });
  return { page, requests, presented, details, state };
}

test('project event search uses ordered candidates and paginates over structural timeline rows', async () => {
  const sessions = [
    { id: 'second', title: 'Second', events: [
      row('ignored-main', { text: 'needle' }),
      ...Array.from({ length: 510 }, (_item, index) => row(`event-${index}`, {
        layer: 'protocol', text: index === 1 || index === 502 ? 'needle' : 'skip',
      })),
      row('ignored-kind', { layer: 'protocol', kind: 'command', text: 'needle' }),
    ] },
    { id: 'first', title: 'First', events: [row('last', { layer: 'protocol', text: 'Needle' })] },
  ];
  const { page, requests } = fixture(sessions);
  const query = { q: 'needle', layer: 'protocol', kind: 'user_message', offset: 1, limit: 1 };
  const result = await page.searchEvents(query);
  const allMatches = sessions.flatMap((session) => session.events
    .filter((event) => event.layer === 'protocol' && event.kind === 'user_message' && /needle/i.test(event.preview)));
  assert.equal(result.total, allMatches.length);
  assert.deepEqual(result.results.map(({ eventId }) => eventId), allMatches.slice(1, 2).map(({ id }) => id));
  assert.equal(result.results[0].permalink, '#session=second&event=event-502');
  assert.equal(result.results[0].sessionTitle, 'Second');
  assert(requests.some((request) => request.includes('offset=500')));
  assert(requests.slice(1).every((request) => new URL(request, 'https://example.test').searchParams.get('locale') === 'en'));
  await assert.rejects(page.searchEvents({ q: '  ' }), { code: 'INVALID_ARGUMENT' });
});

test('a zero-window read resumes in both directions without dropping or repeating events', async () => {
  const allEvents = Array.from({ length: 21 }, (_item, index) => row(`event-${index}`));
  const { page } = fixture([{ id: 'session', events: allEvents }]);
  const start = await page.readAround({ sessionId: 'session', eventId: 'event-10', before: 0, after: 0 });
  assert.deepEqual(start.events.map(({ id }) => id), ['event-10']);
  assert.equal(start.anchor.id, 'event-10');
  const previous = [];
  const next = [];
  for (let cursor = start.beforeCursor; cursor;) {
    const resumed = await page.readAround({ cursor });
    previous.unshift(...resumed.events.map(({ id }) => id));
    cursor = resumed.beforeCursor;
  }
  for (let cursor = start.afterCursor; cursor;) {
    const resumed = await page.readAround({ cursor });
    next.push(...resumed.events.map(({ id }) => id));
    cursor = resumed.afterCursor;
  }
  assert.deepEqual([...previous, start.anchor.id, ...next], allEvents.map(({ id }) => id));
});

test('a too-large next event has a recoverable budget error with its identity and required byte count', async () => {
  const allEvents = [row('start'), row('large'), row('end')];
  const { page, details } = fixture([{ id: 'session', events: allEvents }]);
  details.set('large', { body: '界'.repeat(5_000) });
  const start = await page.readAround({ sessionId: 'session', eventId: 'start', maxBytes: 512, includeDetail: true });
  assert.deepEqual(start.events.map(({ id }) => id), ['start']);
  assert.equal(start.beforeCursor, null);
  assert.equal(start.hasAfter, true);
  const expectLarge = (error) => {
    assert.equal(error.code, 'READ_BUDGET_EXCEEDED');
    assert.equal(error.details.sessionId, 'session');
    assert.equal(error.details.eventId, 'large');
    assert.equal(error.details.layer, 'main');
    assert(error.details.requiredBytes > 15_000);
    return true;
  };
  await assert.rejects(page.readAround({ cursor: start.afterCursor }), expectLarge);
  await assert.rejects(page.readAround({ sessionId: 'session', eventId: 'large', maxBytes: 512, includeDetail: true }), expectLarge);
  const resumed = await page.readAround({ sessionId: 'session', eventId: 'large', maxBytes: 512, before: 0 });
  assert.deepEqual(resumed.events.map(({ id }) => id), ['large', 'end']);
});

test('a cursor invalidates when a restarted listener reuses the same numeric revision', async () => {
  const { page, state } = fixture([{ id: 'session', events: [row('start'), row('end')] }]);
  const result = await page.readAround({ sessionId: 'session', eventId: 'start', before: 0, after: 0 });
  state.generatedAt = 'second index';
  await assert.rejects(page.readAround({ cursor: result.afterCursor }), { code: 'STALE_CURSOR' });
  state.generatedAt = 'first index';
  state.repoRoot = '/another-project';
  await assert.rejects(page.readAround({ cursor: result.afterCursor }), { code: 'STALE_CURSOR' });
  await assert.rejects(page.readAround({ cursor: 'bad cursor' }), { code: 'INVALID_CURSOR' });
});

test('read windows and cursor continuations keep their captured locale through UI locale changes', async () => {
  let jumped = false;
  let firstWindow = true;
  const { page, state, requests } = fixture([{ id: 'session', events: [row('start'), row('end')] }], {
    beforeRequest(route) {
      if (!firstWindow) return;
      if (route.includes('/timeline')) {
        jumped = true;
        state.locale = 'zh-CN';
      } else if (jumped && route.startsWith('/api/state')) {
        state.locale = 'en';
      }
    },
  });
  const start = await page.readAround({
    sessionId: 'session', eventId: 'start', before: 0, after: 0, includeDetail: true,
  });
  assert.equal(start.anchor.locale, 'en');
  assert.equal(start.anchor.detail.locale, 'en');
  assert.equal(state.locale, 'en');
  firstWindow = false;
  state.locale = 'zh-CN';

  const resumed = await page.readAround({ cursor: start.afterCursor });
  assert.equal(resumed.anchor.id, 'end');
  assert.equal(resumed.anchor.locale, 'en');
  assert.equal(resumed.anchor.detail.locale, 'en');
  assert.equal(state.locale, 'zh-CN');
  assert(requests.filter((request) => !request.startsWith('/api/state'))
    .every((request) => new URL(request, 'https://example.test').searchParams.get('locale') === 'en'));
});

test('page operations validate before the browser presentation callbacks run', async () => {
  const { page, presented } = fixture([{ id: 'session', events: [row('selected', { text: 'needle' })] }]);
  await assert.rejects(page.openEvent({ sessionId: 'session', eventId: 'missing' }), { code: 'UNKNOWN_EVENT' });
  await assert.rejects(page.showSearch({ q: 'needle', tool: 'shell' }), { code: 'UNSUPPORTED_IN_UI' });
  assert.equal(presented.length, 0);

  const target = await page.openEvent({ sessionId: 'session', eventId: 'selected', q: 'needle' });
  assert.equal(target.event.hasSearchHit, true);
  assert.equal(target.index, 0);
  assert.equal(target.permalink, '#session=session&event=selected');
  const search = await page.showSearch({ q: 'needle', layer: 'raw', kind: 'user_message' });
  assert.deepEqual(search, { q: 'needle', layer: 'raw', kind: 'user_message' });
});

test('a delayed event cannot overwrite a newer search navigation', async () => {
  const timelineReached = Promise.withResolvers();
  const releaseTimeline = Promise.withResolvers();
  let owner = 0;
  const { page, presented } = fixture([{ id: 'session', events: [row('selected')] }], {
    beginNavigation() {
      const assigned = ++owner;
      return { current: () => assigned === owner };
    },
    async beforeRequest(url) {
      if (!url.includes('/timeline')) return;
      timelineReached.resolve();
      await releaseTimeline.promise;
    },
  });
  const old = page.openEvent({ sessionId: 'session', eventId: 'selected' });
  const cancelled = assert.rejects(old, { code: 'NAVIGATION_CANCELLED' });
  await timelineReached.promise;
  await page.showSearch({ q: 'new choice' });
  releaseTimeline.resolve();
  await cancelled;
  assert.deepEqual(presented, [{ q: 'new choice', layer: 'main' }]);
});
