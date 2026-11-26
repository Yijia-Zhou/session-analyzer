'use strict';

// Worker for the isolated writer probe. Do not pass a real transcript root.
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { zstdDecompressSync } = require('node:zlib');
const codex = require('../src/codex');
const { disposeIndexResources } = require('../src/index-resources');
const { materializeSessionForIndex } = require('../src/source-adapters');

async function main() {
  const [, , codexHome, repoRoot, encoded] = process.argv;
  const threads = JSON.parse(encoded);
  const diagnostics = {};
  const options = { codexHome, repoRoot, onDiagnostic: ({ code }) => {
    diagnostics[code] = (diagnostics[code] || 0) + 1;
  } };
  const uncompacted = await codex.__testOnly.buildUncompactedIndexForDetailTests(options);
  const compactResident = await codex.buildIndex(options);
  const sourceCold = await codex.buildSourceBackedIndex(options);
  const reindexed = await codex.buildSourceBackedIndex({ ...options, previousIndex: sourceCold });
  const paths = { uncompacted, compactResident, sourceCold, reindexed };
  const reusedSessions = reindexed.sessions === sourceCold.sessions;
  const rows = [];
  const directory = path.join(codexHome, 'sessions');
  for (const file of await fsp.readdir(directory, { recursive: true })) {
    if (!/\.jsonl(?:\.zst)?$/.test(file)) continue;
    const bytes = await fsp.readFile(path.join(directory, file));
    const records = (file.endsWith('.zst') ? zstdDecompressSync(bytes) : bytes).toString('utf8').trim().split('\n').map(JSON.parse);
    const meta = records[0].payload;
    for (const [mode, cases] of Object.entries(threads)) {
      for (const [kind, id] of Object.entries(cases)) {
        if (id !== meta.id) continue;
        if (kind === 'side' || kind === 'attached') {
          assert.ok(Number.isSafeInteger(records[0].ordinal) && records[0].ordinal > 0);
          assert.deepEqual(records.slice(0, 4).map(r => r.ordinal), [0, 1, 2, 3].map(i => records[0].ordinal + i));
          assert.equal(records[1].payload.type, 'thread_settings_applied');
          assert.deepEqual(records[2].payload.internal_chat_message_metadata_passthrough.content_item_kinds, ['side_conversation.policy']);
          assert.deepEqual(records[3].payload.internal_chat_message_metadata_passthrough.content_item_kinds, ['unknown']);
        }
        const row = { mode, kind, attached: meta.attached_thread === true,
          sourceClass: meta.thread_source === 'tui_side_chat' ? 'tui_side_chat' : 'other',
          forkMatches: meta.forked_from_id === cases.source, hasBase: Boolean(meta.history_base),
          records: records.length, baseKeys: Object.keys(meta.history_base || {}),
          ordinal: records[0].ordinal, paths: {} };
        for (const [name, index] of Object.entries(paths)) {
          const indexed = index.sessionsById.get(id);
          if (!indexed) {
            row.paths[name] = { admitted: false };
            continue;
          }
          const session = indexed.logicalEvents ? indexed : await materializeSessionForIndex(index, indexed);
          const boundary = codex.query.getTimeline(index, session, { layer: 'main', q: 'Side conversation boundary.' });
          let bootstrap;
          if (kind === 'side' || kind === 'attached') {
            const event = session.logicalEvents.find(e => e.subtype === 'side_conversation_boundary');
            bootstrap = { kind: event?.subtype || null,
              protocolHits: codex.query.getTimeline(index, session, { layer: 'protocol', q: 'fixture inherited history' }).searchEventCount,
              rawHits: codex.query.getTimeline(index, session, { layer: 'raw', q: 'fixture inherited history' }).searchEventCount };
            if (event) {
              assert.equal(event.rawRefs.length, 1);
              const raw = session.rawEvents.find(r => r.rawId === event.rawRefs[0].rawId);
              const exact = await codex.readIndexedCodexRawRecord(index, session, raw);
              assert.equal(exact.parsed.payload.content[0].text, 'Side conversation boundary.\n\nfixture inherited history');
            }
          }
          const audio = {};
          if (kind === 'audio') {
            for (const layer of ['main', 'protocol', 'raw']) audio[layer] = codex.query.getTimeline(
              index, session, { layer, q: 'external fixture caption' }).searchEventCount;
          }
          row.paths[name] = { admitted: true, main: session.logicalEvents.filter(e => e.layer === 'main').length,
            ...(kind === 'audio' ? { captionHits: audio } : {}),
            mainBoundaryHits: boundary.searchEventCount, users: indexed.counts?.userMessages, bootstrap,
            fork: indexed.forkedFromSessionId === cases.source, parent: indexed.parentSessionId === cases.source,
            attachmentKind: indexed.attachedThread?.kind || null,
            attachmentParentMatches: indexed.attachedThread?.parentSessionId === cases.source,
            relation: indexed.derivedRelationship || null,
            revertedHits: codex.query.getTimeline(index, session, {
              layer: 'main', q: 'fixture reverted turn',
            }).searchEventCount };
        }
        rows.push(row);
      }
    }
  }
  await Promise.all(Object.values(paths).map(index => disposeIndexResources(index)));
  assert.equal(rows.length, 9);
  assert.equal(rows.filter(row => row.mode === 'paginated' && row.kind === 'ordinary').length, 2);
  const side = rows.find(row => row.kind === 'side');
  for (const result of Object.values(side.paths)) {
    assert.equal(result.mainBoundaryHits, 0);
    assert.equal(result.users, 1);
    assert.deepEqual(result.bootstrap, { kind: 'side_conversation_boundary', protocolHits: 1, rawHits: 1 });
  }
  const generic = rows.find(row => row.kind === 'attached');
  for (const result of Object.values(generic.paths)) {
    assert.equal(result.mainBoundaryHits, 1);
    assert.equal(result.users, 1);
    assert.deepEqual(result.bootstrap, { kind: null, protocolHits: 0, rawHits: 1 });
  }
  for (const row of rows) for (const result of Object.values(row.paths)) {
    assert.equal(result.admitted, true);
    assert.equal(result.attachmentKind, row.kind === 'side' ? 'tui_side_chat' : row.kind === 'attached' ? 'attached_thread' : null);
    assert.equal(result.attachmentParentMatches, row.kind === 'side' || row.kind === 'attached');
    assert.equal(result.revertedHits, 0);
    if (row.kind === 'audio') assert.deepEqual(result.captionHits, { main: 1, protocol: 0, raw: 2 });
    assert.deepEqual(result, row.paths.uncompacted);
  }
  console.log(JSON.stringify({ legacyAttached: threads.legacy.attachedError, diagnostics,
    indexDiagnostics: sourceCold.sourceDiagnostics?.counts, reusedSessions,
    checkedPaths: Object.keys(paths), rows: rows.map(({ paths: observations, ...physical }) =>
      ({ ...physical, result: observations.uncompacted })) }));
}

main().catch(error => { console.error(error.code || error.name); process.exitCode = 1; });
