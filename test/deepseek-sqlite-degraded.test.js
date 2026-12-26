'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { buildDeepSeekIndex, deepSeekAdapter, discoverDeepSeekProjects, readDeepSeekRawRecord } = require('../src/deepseek-harness');
const { materializeSessionForIndex, validateIndexOwnershipForCommit } = require('../src/source-adapters');
const { disposeProjectQueryStore } = require('../src/project-query-store');
const { fixture, sha, user } = require('./helpers/deepseek-sqlite');

async function mixed(t) {
  const f = await fixture(t);
  const header = { version: 4, cwd: f.repoRoot, createdAt: 1234, isSeeded: false, delegationDepth: 0 };
  await f.legacy({ ...header, id: 'independent' }, 'independent message');
  // A separate cwd makes any leaked retained copy visible in discovery, too.
  f.retained = id => f.legacy({ ...header, id, cwd: path.join(f.repoRoot, 'old') });
  return f;
}

async function markerOnly(f) {
  await f.retained('routed');
  await fs.writeFile(path.join(f.dir, sha('routed') + '.json'), 'invalid marker contents');
}

async function verifyReads(index, id, text, incomplete = false) {
  const indexed = index.sessionsById.get('deepseek-harness:' + id);
  assert.ok(indexed, id);
  if (incomplete) assert.equal(indexed.historyMayBeIncomplete, true);
  else assert.equal(Object.hasOwn(indexed, 'historyMayBeIncomplete'), false);
  const result = await deepSeekAdapter.query.filterSessions(index, { q: text.trim() });
  assert.deepEqual(result.sessions.map(s => s.id), [indexed.id]);
  const session = await materializeSessionForIndex(index, indexed);
  assert.equal(session.historyMayBeIncomplete, indexed.historyMayBeIncomplete);
  const raw = await readDeepSeekRawRecord(index, session, session.rawEvents[1]);
  assert.deepEqual(JSON.parse(raw.raw), user(0, text));
}

async function verifyMixed(t, f, code, expectedIds, incomplete) {
  const reports = [];
  const projects = await discoverDeepSeekProjects({ ...f, onDiagnostic: report => reports.push(report.code) });
  assert.deepEqual(projects.map(p => p.repoRoot), [f.repoRoot]);
  assert.equal(projects[0].sessionCount, expectedIds.length);
  assert.ok(reports.includes(code), reports.join(', '));
  const index = await buildDeepSeekIndex(f);
  t.after(() => disposeProjectQueryStore(index.projectQueryStore));
  await validateIndexOwnershipForCommit(index);
  assert.ok(index.sourceDiagnostics.counts[code], code);
  if (incomplete) {
    assert.ok(reports.includes('DEEPSEEK_HISTORY_INCOMPLETE'));
    assert.ok(index.sourceDiagnostics.counts.DEEPSEEK_HISTORY_INCOMPLETE);
  }
  assert.deepEqual(index.sessions.map(s => s.sourceSessionId).sort(), expectedIds);
  assert.equal((await deepSeekAdapter.query.filterSessions(index, { q: 'obsolete content' })).matchingEventTotal, 0);
  await verifyReads(index, 'independent', 'independent message', incomplete);
  return index;
}

for (const [part, offset] of [['file header', 0], ['schema page', 100]]) {
  test(`DSH keeps independent JSONL and honors marker filenames after SQLite ${part} damage`, async t => {
    const f = await mixed(t);
    await markerOnly(f);
    f.db.close();
    const bytes = await fs.readFile(f.file);
    assert.ok(bytes.length > 100);
    bytes[offset] = 0;
    await fs.writeFile(f.file, bytes);
    await verifyMixed(t, f, 'DEEPSEEK_STORAGE_INVALID', ['independent'], true);
  });
}

// Locate a leaf by a unique payload so the fixture works without SQLite's optional dbstat extension.
async function corruptLeaf(f, payload, type) {
  const pageSize = f.db.prepare('PRAGMA page_size').get().page_size;
  f.db.close();
  const bytes = await fs.readFile(f.file);
  const offset = Math.floor(bytes.indexOf(payload) / pageSize) * pageSize;
  assert.ok(offset > 0);
  assert.equal(bytes[offset], type);
  bytes[offset] = 0;
  await fs.writeFile(f.file, bytes);
}

test('DSH isolates a corrupt events leaf while retaining SQLite siblings and all readable ID claims', async t => {
  const f = await mixed(t);
  const pageSize = f.db.prepare('PRAGMA page_size').get().page_size;
  f.db.exec('CREATE UNIQUE INDEX events_by_segment ON events(segment_id, seq)');
  // Keep one event per leaf so the adjacent Sessions remain readable.
  const message = id => ('payload for ' + id).padEnd(Math.floor(pageSize * 0.6));
  const ids = ['a-intact', 'b-damaged', 'c-intact'];
  for (const [i, id] of ids.entries()) {
    f.session(id, i + 1);
    f.insert(i + 1, user(0, message(id)));
  }
  await f.retained('b-damaged');
  await corruptLeaf(f, message('b-damaged'), 0x0d); // table leaf

  const db = new DatabaseSync(f.file, { readOnly: true });
  try {
    assert.deepEqual(db.prepare('SELECT session_id FROM sessions ORDER BY session_id').all().map(r => r.session_id), ids);
    assert.throws(() => db.prepare('SELECT data FROM events WHERE segment_id=2').get(), { errcode: 11 });
  } finally { db.close(); }
  const index = await verifyMixed(t, f, 'DEEPSEEK_STORAGE_INVALID', ['a-intact', 'c-intact', 'independent'], false);
  for (const id of ['a-intact', 'c-intact']) await verifyReads(index, id, message(id));
});

test('DSH retains positive ID claims read before a later SQLite index leaf fails', async t => {
  const f = await mixed(t);
  await f.retained('imported');
  // An unsupported schema with a single B-tree for IDs. The last key lives only on the last leaf.
  f.db.exec('PRAGMA user_version=4; DROP TABLE sessions; CREATE TABLE sessions(session_id TEXT PRIMARY KEY) WITHOUT ROWID');
  const insert = f.db.prepare('INSERT INTO sessions VALUES (?)');
  insert.run('imported');
  const width = Math.floor(f.db.prepare('PRAGMA page_size').get().page_size / 8);
  const key = i => ('z' + String(i).padStart(2, '0')).padEnd(width, 'z');
  for (let i = 0; i < 32; i++) insert.run(key(i));
  await corruptLeaf(f, key(31), 0x0a); // index leaf
  const db = new DatabaseSync(f.file, { readOnly: true });
  try {
    const rows = db.prepare('SELECT session_id FROM sessions ORDER BY session_id').iterate();
    assert.equal(rows.next().value.session_id, 'imported');
    assert.throws(() => Array.from(rows), { errcode: 11 });
  } finally { db.close(); }
  await verifyMixed(t, f, 'DEEPSEEK_SCHEMA_UNSUPPORTED', ['independent'], true);
});

test('DSH tolerates incompatible 64-bit IDs when probing an unsupported schema', async t => {
  const f = await mixed(t);
  f.db.exec(`PRAGMA user_version=4; DROP TABLE sessions; CREATE TABLE sessions(session_id INTEGER PRIMARY KEY);
    INSERT INTO sessions VALUES (9223372036854775807)`);
  await verifyMixed(t, f, 'DEEPSEEK_SCHEMA_UNSUPPORTED', ['independent'], true);
});

for (const readable of [true, false]) {
  test(`DSH diagnoses schema 4 with ${readable ? 'readable' : 'incompatible'} Session IDs`, async t => {
    const f = await mixed(t);
    await markerOnly(f);
    f.session('imported', 1);
    f.insert(1, user(0, 'unsupported event'));
    if (readable) await f.retained('imported');
    else f.db.exec('ALTER TABLE sessions RENAME TO future_sessions');
    f.db.exec('PRAGMA user_version=4');
    await verifyMixed(t, f, 'DEEPSEEK_SCHEMA_UNSUPPORTED', ['independent'], true);
  });
}

test('DSH flags only the JSONL matching a renamed route beside a healthy replacement database', async t => {
  const f = await mixed(t);
  const header = f.session('current', 1);
  f.insert(1, user(0, 'current SQLite message'));
  await f.legacy({ ...header, id: 'former' }, 'earlier retained message');
  const renamed = sha('former') + '.json.unreadable-2026-12-26T01-00-00-000Z';
  await fs.writeFile(path.join(f.dir, renamed), 'invalid marker contents');
  const index = await verifyMixed(t, f, 'DEEPSEEK_HISTORY_INCOMPLETE', ['current', 'former', 'independent'], false);
  await verifyReads(index, 'former', 'earlier retained message', true);
  await verifyReads(index, 'current', 'current SQLite message');
});
