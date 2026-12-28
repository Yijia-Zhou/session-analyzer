'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPageApi } = require('../src/browser/page-api');
const { captureView, checkReadResponse, viewScope } = require('../src/browser/read-view');

const firstId = '11111111-1111-4111-8111-111111111111';
const secondId = '22222222-2222-4222-8222-222222222222';

test('only the active Qoder title database participates in view recovery', () => {
  const state = (sourceKind, desktopDb) => ({ sourceKind, sourceConfigs: { qoder: { desktopDb } } });
  assert.equal(viewScope(state('pi', 'first')), viewScope(state('pi', 'second')));
  assert.notEqual(viewScope(state('qoder', 'first')), viewScope(state('qoder', 'second')));
  assert.notEqual(viewScope(state('qoder', '')), viewScope(state('qoder', undefined)));
});

test('malformed page pins remain invalid even with no displayed view or selected project', async () => {
  const target = { sessionId: 's', eventId: 'e' };
  const unavailable = { projectSelected: false };
  const page = createPageApi({
    displayedView: () => null,
    api: async path => {
      assert.equal(path, '/api/state');
      throw Object.assign(new Error('No project'), { status: 409, details: unavailable });
    },
  });
  await assert.rejects(page.getEvent({ ...target, current: true }), { status: 409, code: 'INDEX_UNAVAILABLE' });
  await assert.rejects(page.getEvent({ ...target, current: true, snapshotId: firstId }),
    { status: 409, code: 'INDEX_REVISION_RETIRED' });
  for (const current of [true, false]) {
    const args = { ...target, current };
    await assert.rejects(page.getEvent({ ...args, indexRevision: 0 }), { status: 400, code: 'INVALID_INDEX_REVISION' });
    await assert.rejects(page.getEvent({ ...args, snapshotId: 'malformed' }), { status: 400, code: 'INVALID_SNAPSHOT_ID' });
  }
  await assert.rejects(page.readAround({ ...target, indexRevision: '' }), { status: 400, code: 'INVALID_INDEX_REVISION' });
  await assert.rejects(page.showSearch({ q: 'sample', indexRevision: 1 }), { status: 409, code: 'INDEX_REVISION_RETIRED' });
  await assert.rejects(page.showSearch({ q: 'sample', indexRevision: 0 }), { status: 400, code: 'INVALID_INDEX_REVISION' });
  await assert.rejects(page.showSearch({ q: 'sample', snapshotId: 'malformed' }), { status: 400, code: 'INVALID_SNAPSHOT_ID' });
});

test('initial page reads keep caller pins and cannot move to a replacement view', async () => {
  const first = captureView({ indexRevision: 1, snapshotId: firstId });
  const ready = Promise.withResolvers();
  let view = null;
  const requests = [];
  const page = createPageApi({
    displayedView: () => view,
    initialView: () => ready.promise,
    api: async path => { requests.push(path); return { id: 'e' }; },
  });
  const options = { sessionId: 's', eventId: 'e', snapshotId: firstId };
  const read = page.getEvent(options);
  const wrong = assert.rejects(page.getEvent({ ...options, snapshotId: secondId }),
    { status: 409, code: 'INDEX_REVISION_RETIRED' });
  options.snapshotId = secondId;
  view = first;
  ready.resolve({ view });
  assert.equal((await read).id, 'e');
  await wrong;
  assert.equal(requests.length, 1);
  assert.equal(new URL(requests[0], 'https://example.test').searchParams.get('snapshotId'), firstId);
  view = null;
  const pending = page.getSnapshot();
  view = captureView({ indexRevision: 1, snapshotId: secondId });
  await assert.rejects(pending, { status: 409, code: 'INDEX_REVISION_RETIRED' });
});

test('a search cancelled before the first view cannot overwrite a newer action', async () => {
  const ready = Promise.withResolvers();
  let view = null;
  let owner = 0;
  const page = createPageApi({
    displayedView: () => view,
    initialView: () => ready.promise,
    beginNavigation() {
      const assigned = ++owner;
      return { current: () => assigned === owner };
    },
    presentSearch: () => assert.fail('Cancelled navigation must not update the page'),
  });
  const search = page.showSearch({ q: 'old choice' });
  owner++;
  view = captureView({ indexRevision: 1, snapshotId: firstId });
  ready.resolve({ view });
  await assert.rejects(search, { status: 409, code: 'NAVIGATION_CANCELLED' });
});

test('startup errors reach waiting readers without hiding malformed pins', async () => {
  const error = Object.assign(new Error('Cannot establish the first view'), { status: 500 });
  const page = createPageApi({
    displayedView: () => null,
    initialView: async () => ({ error }),
    api: () => assert.fail('A startup error must not cause a second lookup'),
  });
  await assert.rejects(page.getSnapshot(), e => e === error);
  await assert.rejects(page.listSessions(), e => e === error);
  await assert.rejects(page.searchEvents({ q: 'test' }), e => e === error);
  await assert.rejects(page.listSessions({ snapshotId: '' }), { status: 400, code: 'INVALID_SNAPSHOT_ID' });
});

test('static page pins distinguish malformed inputs from other export versions and numeric revisions', async () => {
  const version = 'a'.repeat(64);
  const state = { projectSelected: true, staticExport: { dataVersion: version }, indexRevision: version };
  const view = captureView(state);
  const page = createPageApi({ displayedView: () => view, api: async path => {
    const url = new URL(path, 'https://static.example.test');
    if (url.pathname === '/api/state') return state;
    assert.equal(url.searchParams.get('indexRevision'), version);
    assert.equal(url.searchParams.has('snapshotId'), false);
    return { id: 'e' };
  } });
  for (const current of [false, true]) {
    const get = indexRevision => page.getEvent({ sessionId: 's', eventId: 'e', current, indexRevision });
    assert.equal((await get(version)).id, 'e');
    for (const revision of ['b'.repeat(64), 1]) {
      await assert.rejects(get(revision), { status: 409, code: 'INDEX_REVISION_RETIRED' });
    }
    for (const revision of ['', 0, -1, null, 'not-a-version', Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(get(revision), { status: 400, code: 'INVALID_INDEX_REVISION' });
    }
  }
});

test('a bare live response must confirm the captured snapshot and its revision', () => {
  const view = captureView({ indexRevision: 1, snapshotId: firstId });
  const check = (id, revision) => checkReadResponse({
    headers: new Headers({ 'X-Index-Revision': revision, 'X-Snapshot-Id': id }),
  }, { raw: 'synthetic' }, view);
  check(firstId, '1');
  const retired = { status: 409, code: 'INDEX_REVISION_RETIRED' };
  assert.throws(() => check(firstId, '2'), retired);
  assert.throws(() => check(secondId, '1'), retired);
  assert.throws(() => check('', '1'), { status: 426, code: 'SNAPSHOT_ID_REQUIRED' });
});

test('direct getters keep their original view through late success and failure, even with reused locators', async () => {
  for (const fail of [false, true]) {
    const response = Promise.withResolvers();
    const requests = [];
    let view = captureView({ indexRevision: 1, snapshotId: firstId, repoRoot: '/A' });
    const page = createPageApi({
      displayedView: () => view,
      api: path => {
        assert.match(path, /\/detail\?/);
        requests.push(path);
        return response.promise;
      },
    });
    const target = { sessionId: 'same', eventId: 'same' };
    const retired = { status: 409, code: 'INDEX_REVISION_RETIRED' };
    await assert.rejects(page.getEvent({ ...target, indexRevision: '' }), { status: 400 });
    await assert.rejects(page.getEvent({ ...target, indexRevision: 2 }), retired);
    await assert.rejects(page.getEvent({ ...target, snapshotId: '' }), { status: 400, code: 'INVALID_SNAPSHOT_ID' });
    await assert.rejects(page.getEvent({ ...target, snapshotId: secondId, indexRevision: 1 }), retired);
    assert.deepEqual(await page.getSnapshot(), { snapshotId: firstId, indexRevision: 1 });
    const result = page.getEventDetail(target);
    view = captureView({ indexRevision: 1, snapshotId: secondId, repoRoot: '/A' });
    if (fail) response.reject(new Error('obsolete failure'));
    else response.resolve({ message: 'obsolete' });
    await assert.rejects(result, retired);
    view = null;
    await assert.rejects(page.getEvent(target), retired);
    await assert.rejects(page.readAround(target), retired);
    assert.equal(requests.length, 1);
    assert.match(requests[0], /indexRevision=1/);
    assert.equal(new URL(requests[0], 'https://example.test').searchParams.get('snapshotId'), firstId);
  }
});

function row(id, { layer = 'main', kind = 'user_message', text = id, status = 'success', tool, file } = {}) {
  return {
    id, layer, kind, status, timestamp: '2026-01-01T00:00:00.000Z', preview: text,
    ...(tool ? { toolName: tool } : {}), ...(file ? { touchedFiles: [file] } : {}),
  };
}

function fixture(sessions, { beforeRequest, beginNavigation } = {}) {
  const requests = [];
  const presented = [];
  const details = new Map();
  const state = { projectSelected: true, indexRevision: 1, snapshotId: firstId,
    generatedAt: 'first index', locale: 'en', repoRoot: '/project' };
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
    const status = searchParams.get('status');
    const tool = searchParams.get('tool');
    const file = searchParams.get('file');
    const query = searchParams.get('q');
    const events = session.events.filter((event) => event.layer === layer && (!kind || event.kind === kind)
      && (!status || event.status === status) && (!tool || event.toolName === tool)
      && (!file || event.touchedFiles?.includes(file)));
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

test('caller edits during state discovery cannot change a pin or retarget page reads', async () => {
  const { page, state, requests } = fixture([{ id: 'session', events: [row('first'), row('second')] }]);
  state.indexRevision = 2;
  const target = { sessionId: 'session', eventId: 'first' };
  const pin = { ...target, current: true, indexRevision: 1 };
  const old = page.getEvent(pin);
  pin.indexRevision = 2;
  await assert.rejects(old, { status: 409, code: 'INDEX_REVISION_RETIRED' });
  assert.deepEqual(requests, ['/api/state']);
  const snapshot = { ...target, current: true, snapshotId: secondId };
  const wrongIdentity = page.getEvent(snapshot);
  snapshot.snapshotId = firstId;
  await assert.rejects(wrongIdentity, { status: 409, code: 'INDEX_REVISION_RETIRED' });
  const around = page.readAround(target);
  const open = page.openEvent(target);
  target.eventId = 'second';
  assert.equal((await around).anchor.id, 'first');
  assert.equal((await open).eventId, 'first');
});

test('a retired navigation owns its state lookup error, while same-view cancellation still reaches the caller', async () => {
  for (const retire of [false, true]) {
    const controller = new AbortController();
    let view = captureView({ indexRevision: 1, snapshotId: firstId, repoRoot: '/A' });
    const page = createPageApi({
      displayedView: () => view,
      beginNavigation: () => ({ signal: controller.signal }),
      api: (path, { signal }) => {
        assert.equal(path, '/api/state');
        return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
      },
    });
    const opening = page.openEvent({ sessionId: 'session', eventId: 'first' });
    if (retire) view = null;
    controller.abort();
    await assert.rejects(opening, retire ? { status: 409, code: 'INDEX_REVISION_RETIRED' } : { name: 'AbortError' });
  }
});

test('an unrelated state error is preserved during pinned reads', async () => {
  const view = captureView({ indexRevision: 1, snapshotId: firstId, repoRoot: '/A' });
  const fault = Object.assign(new Error('upstream conflict'), { status: 409, code: 'OTHER_CONFLICT' });
  const page = createPageApi({ displayedView: () => view, api: async () => { throw fault; } });
  await assert.rejects(page.readAround({ sessionId: 'session', eventId: 'first' }), error => error === fault);
});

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

function searchRequests(requests) {
  return requests.filter((request) => request.startsWith('/api/sessions'));
}

test('searchEvents reuses results for the next page in both viewer modes', async () => {
  for (const staticMode of [false, true]) {
    const { page, requests, state } = fixture([{ id: 'session', events: [row('first'), row('second')] }]);
    if (staticMode) {
      state.staticExport = { dataVersion: 'hypothetical-a' };
      state.indexRevision = state.staticExport.dataVersion;
    }

    const first = await page.searchEvents({ q: ' s ', limit: 1 });
    assert.equal(first.total, 2);
    assert.equal(first.results[0].eventId, 'first');
    first.results[0].eventId = 'modified by caller';
    const scanned = searchRequests(requests).length;
    const next = await page.searchEvents({ q: 's', layer: 'main', offset: 1, limit: 1 });
    assert.equal(next.total, 2);
    assert.equal(next.results[0].eventId, 'second');
    assert.equal((await page.searchEvents({ q: 's' })).results[0].eventId, 'first');
    assert.deepEqual(await page.searchEvents({ q: 's', offset: Number.MAX_SAFE_INTEGER }), {
      total: 2, offset: Number.MAX_SAFE_INTEGER, limit: 20, results: [],
    });
    assert.equal(searchRequests(requests).length, scanned);

    if (staticMode) {
      state.staticExport = { dataVersion: 'hypothetical-b' };
      state.indexRevision = state.staticExport.dataVersion;
    } else {
      state.snapshotId = secondId;
    }
    await page.searchEvents({ q: 's' });
    assert.equal(searchRequests(requests).length, scanned * 2);
  }
});

test('searchEvents keys include query, scope, locale, layer, and every structural filter', async () => {
  const { page, requests, state } = fixture([{ id: 'session', events: [
    row('text', { text: 'needle in a message' }),
    row('call', { text: 'needle in a call', kind: 'command', status: 'failed', tool: 'shell', file: 'a.txt' }),
    row('trace', { text: 'needle in the trace', layer: 'protocol' }),
  ] }]);
  const cases = [
    [{ q: 'needle' }, ['text', 'call']],
    [{ q: 'message' }, ['text']],
    [{ q: 'needle', sessionId: 'session' }, ['text', 'call']],
    [{ q: 'needle', layer: 'protocol' }, ['trace']],
    [{ q: 'needle', kind: 'command' }, ['call']],
    [{ q: 'needle', status: 'failed' }, ['call']],
    [{ q: 'needle', tool: 'shell' }, ['call']],
    [{ q: 'needle', file: 'a.txt' }, ['call']],
  ];
  for (const [options, ids] of cases) {
    const before = searchRequests(requests).length;
    assert.deepEqual((await page.searchEvents(options)).results.map(({ eventId }) => eventId), ids);
    assert(searchRequests(requests).length > before);
  }
  // Reuse a recent entry before switching locale and displacing the oldest one.
  const before = searchRequests(requests).length;
  await page.searchEvents(cases.at(-1)[0]);
  assert.equal(searchRequests(requests).length, before);
  state.locale = 'zh-CN';
  await page.searchEvents(cases.at(-1)[0]);
  assert(searchRequests(requests).slice(before).every((request) => request.includes('locale=zh-CN')));
  assert(searchRequests(requests).length > before);
  state.locale = 'en';
  const after = searchRequests(requests).length;
  await page.searchEvents(cases[0][0]);
  assert(searchRequests(requests).length > after);
});

test('concurrent searchEvents pages share one scan, including its revision check', async (t) => {
  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  const secondContext = Promise.withResolvers();
  t.after(() => release.resolve());
  let contexts = 0;
  let timelines = 0;
  const { page } = fixture([{ id: 'session', events: [row('first'), row('second')] }], {
    async beforeRequest(request) {
      if (request.startsWith('/api/state') && ++contexts === 2) secondContext.resolve();
      if (!request.includes('/timeline')) return;
      timelines += 1;
      reached.resolve();
      await release.promise;
    },
  });
  const first = page.searchEvents({ q: 's', limit: 1 });
  await reached.promise;
  const next = page.searchEvents({ q: 's', offset: 1, limit: 1 });
  await secondContext.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(timelines, 1);
  release.resolve();
  const pages = await Promise.all([first, next]);
  assert.deepEqual(pages.map(({ results }) => results[0].eventId), ['first', 'second']);
  assert.equal(contexts, 3);
});

test('a stale searchEvents scan does not publish a cached result', async () => {
  let stateReads = 0;
  const { page, requests, state } = fixture([{ id: 'session', events: [row('needle')] }], {
    beforeRequest(request) {
      if (request.startsWith('/api/state') && ++stateReads === 2) state.generatedAt = 'changed during the scan';
    },
  });
  await assert.rejects(page.searchEvents({ q: 'needle' }), { code: 'INDEX_REVISION_RETIRED' });
  state.generatedAt = 'first index';
  assert.equal((await page.searchEvents({ q: 'needle' })).total, 1);
  assert.equal(searchRequests(requests).length, 4);
});

test('searchEvents retains a bounded prefix and serves later windows with an exact total', async () => {
  const text = `needle ${'界'.repeat(2 * 1024 * 1024)}`;
  const events = Array.from({ length: 10 }, (_item, index) => row(`large-${index}`, { text }));
  const { page, requests } = fixture([{ id: 'session', events }]);
  await page.searchEvents({ q: 'needle', limit: 1 });
  const before = searchRequests(requests).length;
  assert.equal((await page.searchEvents({ q: 'needle', offset: 1, limit: 1 })).results[0].eventId, 'large-1');
  assert.equal((await page.searchEvents({ q: 'needle', offset: 10, limit: 1 })).total, 10);
  assert.equal(searchRequests(requests).length, before);
  const later = await page.searchEvents({ q: 'needle', offset: 9, limit: 1 });
  assert.equal(later.total, 10);
  assert.equal(later.results[0].eventId, 'large-9');
  assert.equal(later.results[0].snippet.length, text.length);
  assert.equal(searchRequests(requests).length, before * 2);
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
  state.snapshotId = secondId;
  await assert.rejects(page.readAround({ cursor: result.afterCursor }), { status: 409, code: 'STALE_CURSOR' });
  await assert.rejects(page.readAround({ cursor: result.afterCursor, snapshotId: firstId }), { status: 409, code: 'STALE_CURSOR' });
  await assert.rejects(page.readAround({ cursor: result.afterCursor, indexRevision: 0 }),
    { status: 400, code: 'INVALID_INDEX_REVISION' });
  state.snapshotId = firstId;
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
