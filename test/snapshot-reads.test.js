'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { startReader, locators, json, pixels } = require('./helpers/snapshot-reader');
const { restartReader } = require('./helpers/restart-reader');
const { buildEventDetailForSession, materializeSessionForIndex } = require('../src/source-adapters');

function query(route, params) {
  return route + (route.includes('?') ? '&' : '?') + new URLSearchParams(params);
}

async function probe(base, route, params) {
  const response = await fetch(base + query(route, params), { signal: AbortSignal.timeout(10000) });
  const bytes = Buffer.from(await response.arrayBuffer());
  const code = response.ok ? '' : JSON.parse(bytes).code;
  const marker = ['A', 'B'].find(key => bytes.includes('SNAPSHOT_' + key)
    || bytes.equals(Buffer.from(pixels[key], 'base64')));
  return [response.status, code, marker];
}

const retired = [409, 'INDEX_REVISION_RETIRED', undefined];

for (const source of ['codex', 'claude-code', 'pi']) {
  test(source + ' keeps the displayed revision through failure and rejects it after replacement', async t => {
    const reader = await startReader(t, source);
    const { base, initial } = reader;
    const { input, record, image, routes } = await locators(base);
    if (source === 'codex') routes.legacy = query('/api/raw', { file: record.file, line: record.line });
    if (source === 'claude-code') {
      assert.ok(image);
      routes.image = image;
      const live = image.replace('/image-previews/', '/image-previews/live/');
      assert.deepEqual(await probe(base, live, { indexRevision: 1 }), [400, 'INVALID_SNAPSHOT_ID', undefined]);
      assert.deepEqual(await probe(base, live, { snapshotId: initial.snapshotId }), [200, '', 'A']);
    }
    const read = async params => {
      const results = {};
      for (const [name, route] of Object.entries(routes)) results[name] = await probe(base, route, params);
      return results;
    };
    const first = { indexRevision: initial.indexRevision, snapshotId: initial.snapshotId };
    assert.ok(first.snapshotId);
    const before = await read(first);
    for (const [name, [status, , marker]] of Object.entries(before)) {
      assert.equal(status, 200, name);
      if (['timeline', 'envelope', 'detail', 'raw', 'legacy', 'image'].includes(name)) assert.equal(marker, 'A', name);
    }
    const retained = await reader.rebuild(reader.repo, { failure: true });
    assert.equal(retained.indexRevision, initial.indexRevision);
    assert.equal(retained.snapshotId, initial.snapshotId);
    assert.deepEqual(await read(first), before);

    const switchProject = source === 'pi';
    if (!switchProject) assert.equal(await reader.write('B'), reader.size);
    const next = await reader.rebuild(switchProject ? reader.other : reader.repo);
    assert.equal(next.indexRevision, initial.indexRevision + 1);
    const replacement = await locators(base);
    assert.deepEqual(replacement.input, input);
    assert.equal(replacement.record.rawId, record.rawId);
    assert.equal(replacement.image, image);
    assert.notEqual(next.snapshotId, first.snapshotId);
    if (image) {
      const live = image.replace('/image-previews/', '/image-previews/live/');
      assert.deepEqual(await probe(base, live, first), retired);
      assert.deepEqual(await probe(base, live, { snapshotId: next.snapshotId }), [200, '', 'B']);
    }
    const current = await read({ indexRevision: next.indexRevision, snapshotId: next.snapshotId });
    for (const [name, [status, , marker]] of Object.entries(current)) {
      assert.equal(status, 200, name);
      if (before[name][2]) assert.equal(marker, 'B', name);
    }
    for (const pin of [first, { indexRevision: first.indexRevision }, { snapshotId: first.snapshotId },
      { ...first, indexRevision: next.indexRevision }, { ...first, snapshotId: next.snapshotId }]) {
      assert.deepEqual(await read(pin), Object.fromEntries(Object.keys(routes).map(name => [name, retired])));
    }
  });
}

test('every live read rejects ambiguous identities before lookup or materialization', async t => {
  let loads = 0;
  const reader = await startReader(t, 'pi', {
    materializeSession(...args) { loads++; return materializeSessionForIndex(...args); },
  });
  const { base, repo } = reader;
  const scope = { source: 'pi', repoRoot: repo, sessionId: 'absent', eventId: 'absent' };
  const mandatory = [
    ...['navigation', 'entry-reference', 'entry'].map(name => query('/api/pi/' + name, scope)),
    query('/api/sessions/absent/events/absent/turn-lineage', { ...scope, relation: 'parent' }),
  ];
  const routes = [
    ...mandatory, '/api/sessions', '/api/file-suggestions', '/api/sessions/absent/timeline',
    '/api/sessions/absent/file-activity?file=f', '/api/sessions/absent/events/e',
    '/api/sessions/absent/events/e/detail', '/api/sessions/absent/events/e/image-previews/one',
    '/api/sessions/absent/analysis', '/api/sessions/absent/raw/r', '/api/raw?file=f&line=1',
  ];
  const id = reader.initial.snapshotId;
  const wrong = '00000000-0000-0000-0000-000000000000';
  const invalidId = [400, 'INVALID_SNAPSHOT_ID', undefined];
  const invalid = [400, 'INVALID_INDEX_REVISION', undefined];
  for (const route of mandatory) assert.deepEqual(await probe(base, route, {}), invalid, route);
  for (const route of mandatory) assert.deepEqual(await probe(base, route, { snapshotId: id }), invalid, route);
  for (const route of routes) {
    for (const values of [[''], ['malformed'], [id, id], [id, wrong], [wrong, id]]) {
      const params = [['indexRevision', '1'], ...values.map(value => ['snapshotId', value])];
      assert.deepEqual(await probe(base, route, params), invalidId, route);
    }
    assert.deepEqual(await probe(base, route, { indexRevision: 2, snapshotId: '' }), invalidId, route);
    assert.deepEqual(await probe(base, route, { indexRevision: 1, snapshotId: wrong }), retired, route);
    assert.deepEqual(await probe(base, route, { indexRevision: 2, snapshotId: id }), retired, route);
    for (const values of [[''], ['0'], ['1.0'], ['1', '1'], ['1', '2'], ['2', '1']]) {
      assert.deepEqual(await probe(base, route, values.map(value => ['indexRevision', value])),
        values.length > 1 ? invalid : [400, 'INVALID_PAGINATION', undefined], route);
    }
    assert.deepEqual(await probe(base, route, { indexRevision: 2 }), retired, route);
  }
  const { sessions: [session] } = await json(base, '/api/sessions');
  const url = '/api/sessions/' + encodeURIComponent(session.id) + '/analysis';
  assert.deepEqual(await probe(base, url, { indexRevision: 2 }), retired);
  assert.deepEqual(await probe(base, url, { snapshotId: wrong }), retired);
  assert.equal(loads, 0);
  assert.equal((await probe(base, url, {}))[0], 200);
  assert.equal(loads, 1);

  await json(base, '/api/source', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: 'codex', codexHome: reader.home }),
  });
  for (const route of mandatory) assert.deepEqual(await probe(base, route, {}), invalid, route);
  assert.deepEqual(await probe(base, url, { indexRevision: 1 }), retired);
});

for (const error of [false, true]) {
  test('retirement wins over late Detail ' + (error ? 'failure' : 'success'), { timeout: 15000 }, async t => {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    let held = false;
    const reader = await startReader(t, 'pi', {
      async buildEventDetail(...args) {
        const detail = await buildEventDetailForSession(...args);
        if (held) {
          started.resolve();
          await release.promise;
          if (error) throw new Error('obsolete failure');
        }
        return detail;
      },
    });
    const { routes } = await locators(reader.base);
    held = true;
    const response = probe(reader.base, routes.detail, { indexRevision: 1, snapshotId: reader.initial.snapshotId });
    try {
      await started.promise;
      await reader.rebuild(reader.other);
    } finally {
      release.resolve();
    }
    assert.deepEqual(await response, retired);
  });
}

for (const source of ['codex', 'claude-code']) {
  test(source + ' rejects a previous process on the same port, at the same revision and locators', { timeout: 30000 }, async t => {
    const { base, initial, restart } = await restartReader(t, source);
    const first = await locators(base);
    const numeric = { indexRevision: initial.indexRevision };
    const original = { ...numeric, snapshotId: initial.snapshotId };
    const { timeline, raw, envelope, detail } = first.routes;
    const routes = [timeline, raw, envelope, detail, first.image
      || query('/api/raw', { file: first.record.file, line: first.record.line })];
    for (const route of routes) {
      assert.deepEqual(await probe(base, route, original), [200, '', 'A']);
    }
    const next = await restart();
    assert.deepEqual(await locators(base), first);
    const replay = [];
    for (const route of routes) {
      // This legacy control intentionally demonstrates the numeric collision.
      assert.deepEqual(await probe(base, route, numeric), [200, '', 'B']);
      assert.deepEqual(await probe(base, route, { snapshotId: next.snapshotId }), [200, '', 'B']);
      replay.push(await probe(base, route, original));
    }
    t.diagnostic(JSON.stringify({ initial: initial.snapshotId, next: next.snapshotId, numeric, replay }));
    assert.deepEqual(replay, routes.map(() => retired));
    assert.ok(initial.snapshotId && next.snapshotId);
    assert.notEqual(initial.snapshotId, next.snapshotId);
    for (const route of routes) {
      assert.deepEqual(await probe(base, route, { snapshotId: initial.snapshotId }), retired);
      const response = await fetch(base + query(route, { ...numeric, snapshotId: next.snapshotId }));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('X-Index-Revision'), '1');
      assert.equal(response.headers.get('X-Snapshot-Id'), next.snapshotId);
      await response.arrayBuffer();
    }
  });
}
