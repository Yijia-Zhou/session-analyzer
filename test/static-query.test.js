'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createStaticExportFixture } = require('../scripts/static-export-fixture');
const { createHistoryService } = require('../src/history-service');
const { materializeSessionForIndex, queryForIndex } = require('../src/source-adapters');
const { buildProjectQueryStore, disposeProjectQueryStore, validateProjectQueryStore } = require('../src/project-query-store');
const { snapshotStaticQuery, projectSearchTextMode } = require('../src/static-query-snapshot');
const { staticFileActivity, staticSessions, staticTimeline, staticTimelinePage } = require('../src/shared/static-query');

function wire(value) {
  return JSON.parse(JSON.stringify(value));
}

test('an unfiltered timeline page can use its chunk window and precomputed total', async () => {
  const meta = { session: { id: 'session' }, eventKinds: {}, codeModeRequests: [] };
  const rowIds = [149, 150, 151, 152, 153];
  const rows = rowIds.map((id) => ({ dto: { id, snippet: '', hasSearchHit: false } }));
  const params = new URLSearchParams('offset=150&limit=3');
  assert.deepEqual(staticTimelinePage(params), { offset: 150, limit: 3 });
  const result = await staticTimeline(meta, rows, params, { rowsOffset: 149, totalRows: 900 });
  assert.deepEqual(result.events.map((event) => event.id), [150, 151, 152]);
  assert.equal(result.total, 900);
  assert.equal(result.searchEventCount, 0);

  const pastEnd = await staticTimeline(meta, [], new URLSearchParams('offset=900'), { totalRows: 900 });
  assert.equal(pastEnd.total, 900);
  assert.deepEqual(pastEnd.events, []);

  for (const filtered of ['q=needle', 'kind=patch', 'tool=exec', 'file=src', 'status=failed', 'codeModeRequest=exec_command']) {
    assert.equal(staticTimelinePage(new URLSearchParams(filtered)), null, filtered);
  }
});

test('static query projections match packed memory, packed disk and timeline filtering', async (t) => {
  const fixture = await createStaticExportFixture();
  const history = await createHistoryService({ repo: fixture.repo, codexHome: fixture.codexHome, projectPathSemantics: 'posix' });
  t.after(async () => {
    history.close();
    await fs.rm(fixture.directory, { recursive: true, force: true });
  });
  await history.withIndexedSnapshot(async (index) => {
    const query = queryForIndex(index);
    const sessions = await Promise.all(index.sessions.map((session) => materializeSessionForIndex(index, session)));
    assert.ok(sessions.length > 1);
    const logicalEventCounts = Object.fromEntries(index.sessions.map(({ id, logicalEventCount }) => [id, logicalEventCount]));
    const diskStore = buildProjectQueryStore(sessions, { memoryRows: 0, presentationForEvent: query.projectQueryPresentation });
    try {
      validateProjectQueryStore(diskStore, sessions.map((session) => session.id));
      const diskIndex = { ...index, projectQueryStore: diskStore };
      assert.equal(projectSearchTextMode(index), 'direct');
      assert.equal(projectSearchTextMode(diskIndex), 'stream');
      for (const locale of ['en', 'zh-CN']) {
        const snapshots = new Map(sessions.map((session) => [session.id, Object.fromEntries(
          ['main', 'protocol', 'raw'].map((layer) => [layer, wire(snapshotStaticQuery(index, session, { layer, locale }))]),
        )]));
        const loadRows = (id, layer) => snapshots.get(id)[layer].rows;
        // Exercise latest-match positions across multiple shards in each Session.
        const loadShards = (id, layer) => {
          const rows = loadRows(id, layer);
          const split = Math.floor(rows.length / 2);
          return [rows.slice(0, split), rows.slice(split)];
        };
        for (const sourceIndex of [index, diskIndex]) {
          const textMode = projectSearchTextMode(sourceIndex);
          const defaultResponse = wire(await query.filterSessions(sourceIndex, { locale }));
          for (const search of [
            'q=common-term&layer=main',
            'q=fixture-protocol-only-needle&layer=protocol',
            'q=证据检索&layer=main',
            'q=[本机路径]&layer=raw',
            'q=common-term&kind=patch&file=src',
            'q=common-term&status=failed&tool=exec',
            'kind=patch&sort=started-asc',
            'tool=exec&sort=failures-desc',
            'sort=events-desc',
            'from=2026-02-01',
          ]) {
            const request = new URLSearchParams(search);
            const options = { locale, textMode, loadShards, logicalEventCounts };
            const expected = await query.filterSessions(sourceIndex, query.filtersFromSearchParams(request, { locale }));
            assert.deepEqual(wire(await staticSessions(defaultResponse, request, options)), wire(expected), `${locale} ${textMode} ${search}`);
          }
        }
        const session = sessions.find((item) => item.logicalEvents.some((event) => event.touchedFiles.includes('src/synthetic.js')));
        assert.ok(session);
        for (const search of [
          'offset=1&limit=3&q=common-term',
          'offset=99999&limit=3&q=common-term',
          'offset=0&limit=2&layer=raw&q=[本机路径]',
          'q=fixture-protocol-only-needle&layer=protocol',
          'kind=patch&file=src/synthetic.js&limit=2',
        ]) {
          const request = new URLSearchParams(search);
          const filters = query.filtersFromSearchParams(request, { locale });
          const snapshot = snapshots.get(session.id)[filters.layer || 'main'];
          const expected = await query.getTimelineAsync(index, session, filters);
          assert.deepEqual(wire(await staticTimeline(snapshot.timeline, snapshot.rows, request, { locale })), wire(expected), `${locale} ${search}`);
        }
        const file = `${fixture.repo}/src/./synthetic.js`;
        const params = new URLSearchParams({ offset: 0, limit: 1 });
        const expected = query.getFileActivity(index, session, file, { locale, offset: 0, limit: 1 });
        assert.deepEqual(wire(staticFileActivity(fixture.repo, file, loadRows(session.id, 'main'), params)), wire(expected));
      }
    } finally {
      disposeProjectQueryStore(diskStore);
    }
  });
});
