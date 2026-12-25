'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const claude = require('../src/claude');
const { createHistoryService } = require('../src/history-service');
const { createSourceDiagnostics } = require('../src/source-diagnostics');
const { disposeProjectQueryStore } = require('../src/project-query-store');
const { requireSourceAdapter, validateIndexOwnershipForCommit } = require('../src/source-adapters');

const timestamp = '2026-10-20T12:00:00.000Z';
const ambiguous = 'CLAUDE_SESSION_ID_AMBIGUOUS';
const invalidId = 'CLAUDE_SESSION_ID_INVALID';

async function fixture(t, source = 'claude-code') {
  const adapter = requireSourceAdapter(source);
  const sourceHome = await fs.mkdtemp(path.join(os.tmpdir(), 'history-coverage-'));
  const repoRoot = path.join(sourceHome, 'repo');
  const other = path.join(sourceHome, 'other');
  const stores = new Set();
  t.after(async () => {
    for (const store of stores) await disposeProjectQueryStore(store);
    await fs.rm(sourceHome, { recursive: true, force: true });
  });
  await fs.mkdir(repoRoot);
  await fs.mkdir(other);
  async function write(file, ...records) {
    const target = path.join(sourceHome, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, records.map(row => JSON.stringify(row)).join('\n') + '\n');
  }
  async function build(options) {
    const index = await adapter.buildIndex({ sourceHome, repoRoot, ...options });
    stores.add(index.projectQueryStore);
    await validateIndexOwnershipForCommit(index);
    return index;
  }
  async function history() {
    const service = await createHistoryService({ source, repo: repoRoot, [adapter.homeOption]: sourceHome });
    t.after(() => service.close());
    return service;
  }
  return { sourceHome, repoRoot, other, adapter, write, build, history };
}

async function checkCoverage(service, sessionCount, counts, expectedHits) {
  const { coverage } = await service.execute('status');
  const totalCount = Object.values(counts).reduce((sum, n) => sum + n, 0);
  assert.equal(coverage.indexing, 'complete');
  assert.equal(coverage.sourceCoverage, totalCount ? 'incomplete' : 'configured_scope_only');
  assert.equal(coverage.sessionCount, sessionCount);
  assert.deepEqual(coverage.diagnostics, { totalCount, counts });
  await service.withIndexedSnapshot((_index, diagnostics) => {
    assert.equal(diagnostics.totalCount, totalCount);
    assert.deepEqual(diagnostics.counts, counts);
  });
  for (const [query, count] of Object.entries(expectedHits)) {
    const search = await service.execute('search', { query, presentation: 'full' });
    assert.deepEqual(search.coverage, coverage);
    assert.equal(search.scan.complete, true);
    assert.equal(search.scan.matchedEvents, count, query);
    if (!count) continue;
    const read = await service.execute('read', { refs: [search.items[0].ref], parts: ['projection'], presentation: 'full' });
    assert.deepEqual(read.coverage, coverage);
    assert.ok(read.items[0].parts[0].text.includes(query));
  }
}

test('DeepSeek history includes an invalid header from the index once alongside a readable session', async t => {
  const f = await fixture(t, 'deepseek-harness');
  await f.write('good/session.v4.jsonl',
    { type: 'session', version: 4, id: 'good', cwd: f.repoRoot, createdAt: 1, delegationDepth: 0, isSeeded: false },
    { seq: 0, time: 2, type: 'user/message', surfaceOp: 'append',
      data: { id: 'u', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'healthy-token' }] } });
  await f.write('broken/session.v4.jsonl', { type: 'bad-header' });
  const index = await f.build();
  assert.deepEqual(index.sourceDiagnostics.counts, { DEEPSEEK_STORAGE_INVALID: 1 });
  await checkCoverage(await f.history(), 1, index.sourceDiagnostics.counts, { 'healthy-token': 1 });
});

test('pi history counts an unsupported version once when both summary and callback report it', async t => {
  const f = await fixture(t, 'pi');
  const header = { type: 'session', version: 3, id: 'good', cwd: f.repoRoot, timestamp };
  await f.write('sessions/good.jsonl', header, { type: 'message', id: 'u', parentId: null, timestamp,
    message: { role: 'user', timestamp: Date.parse(timestamp), content: 'healthy-token' } });
  await f.write('sessions/old.jsonl', { ...header, version: 2, id: 'old' });
  const reports = [];
  const index = await f.build({ onDiagnostic: d => reports.push(d) });
  assert.deepEqual(index.sourceDiagnostics.counts, { PI_SESSION_VERSION_UNSUPPORTED: 1 });
  assert.equal(reports.length, 1);
  await checkCoverage(await f.history(), 1, index.sourceDiagnostics.counts, { 'healthy-token': 1 });
});

test('history falls back to callbacks only for an adapter without an index summary', async t => {
  const f = await fixture(t);
  await f.write('projects/local/good.jsonl', row('good', f.repoRoot, 'healthy-token'));
  const build = claude.buildClaudeSourceBackedIndex;
  let channel = 'summary';
  t.mock.method(claude, 'buildClaudeSourceBackedIndex', async options => {
    const index = await build(options);
    if (channel === 'summary') {
      const diagnostics = createSourceDiagnostics();
      diagnostics.add({ code: 'INDEX_ONLY', path: 'private-path', message: 'private-message' });
      index.sourceDiagnostics = diagnostics.summary;
    } else {
      options.onDiagnostic({ code: 'CALLBACK_ONLY', path: 'private-path', message: 'private-message' });
      if (channel === 'callback') delete index.sourceDiagnostics;
    }
    return index;
  });
  await checkCoverage(await f.history(), 1, { INDEX_ONLY: 1 }, { 'healthy-token': 1 });
  channel = 'empty-summary';
  await checkCoverage(await f.history(), 1, {}, { 'healthy-token': 1 });
  channel = 'callback';
  await checkCoverage(await f.history(), 1, { CALLBACK_ONLY: 1 }, { 'healthy-token': 1 });
});

function row(sessionId, cwd, content, ordinal = 0) {
  return { sessionId, cwd, timestamp, type: 'user', uuid: sessionId + '-' + ordinal,
    parentUuid: ordinal ? sessionId + '-0' : null, message: { role: 'user', content } };
}

test('Claude reports a mixed-ID file once even when no Session can be indexed', async t => {
  const f = await fixture(t);
  await f.write('projects/local/mixed.jsonl',
    row('private-id', f.repoRoot, 'first-token'), row('second-id', f.repoRoot, 'second-token'));
  assert.deepEqual(await f.adapter.discoverProjects({ sourceHome: f.sourceHome }), []);
  const reports = [];
  const index = await f.build({ onDiagnostic: d => reports.push(d) });
  assert.equal(index.totals.unknownFileCount, 1);
  assert.equal(index.totals.skippedFileCount, 0);
  assert.deepEqual(index.sourceDiagnostics.counts, { [invalidId]: 1 });
  assert.deepEqual(index.sourceDiagnostics.samples, reports);
  assert.deepEqual(reports.map(d => d.path), ['local/mixed.jsonl']);
  assert.doesNotMatch(JSON.stringify(reports), /private-id|second-id|-token/);
  const resident = await claude.buildClaudeIndex({ repoRoot: f.repoRoot, claudeHome: f.sourceHome });
  assert.deepEqual(resident.sourceDiagnostics, index.sourceDiagnostics);
  await checkCoverage(await f.history(), 0, { [invalidId]: 1 }, { 'first-token': 0, 'second-token': 0 });
});

test('Claude separates invalid files from healthy, foreign, and unassociated transcripts on rebuild', async t => {
  const f = await fixture(t);
  await f.write('projects/local/good.jsonl', row('good', f.repoRoot, 'healthy-token'));
  await f.write('projects/local/foreign.jsonl', row('good', f.other, 'outside-token'), row('other', f.other, 'outside-token'));
  await f.write('projects/local/invalid-cwd.jsonl', row(null, '', 'unknown-token'));
  await f.write('projects/unknown/unassigned.jsonl', row(' ', undefined, 'unknown-token'));
  const healthy = await f.build();
  assert.deepEqual(healthy.sourceDiagnostics.counts, {});
  await checkCoverage(await f.history(), 1, {}, { 'healthy-token': 1, 'outside-token': 0, 'unknown-token': 0 });

  await f.write('projects/local/invalid.jsonl', row('good', f.repoRoot, 'bad-token'), row(5, f.repoRoot, 'bad-token'));
  await f.write('projects/local/inferred.jsonl', row('', undefined, 'missing-token'));
  const affected = await f.build({ previousIndex: healthy });
  assert.deepEqual(affected.sourceDiagnostics.counts, { [invalidId]: 2 });
  assert.deepEqual(affected.sourceDiagnostics.samples.map(d => d.path).sort(), ['local/inferred.jsonl', 'local/invalid.jsonl']);
  await checkCoverage(await f.history(), 1, { [invalidId]: 2 }, {
    'healthy-token': 1, 'bad-token': 0, 'missing-token': 0, 'outside-token': 0,
  });

  await f.write('projects/local/other.jsonl', row('other', f.other, 'outside-token'));
  // With no declaration the basename remains a valid fallback. The mixed
  // container no longer establishes a project for the file without cwd.
  await f.write('projects/local/invalid.jsonl', row(undefined, f.repoRoot, 'repaired-token'));
  const repaired = await f.build({ previousIndex: affected });
  assert.deepEqual(repaired.sourceDiagnostics.counts, {});
  assert.deepEqual(affected.sourceDiagnostics.counts, { [invalidId]: 2 });
  await checkCoverage(await f.history(), 2, {}, { 'healthy-token': 1, 'repaired-token': 1, 'missing-token': 0 });
});

test('Claude diagnoses an unsupported stream only once even if it also declares an invalid ID', async t => {
  const f = await fixture(t);
  await f.write('projects/local/stream.jsonl',
    { type: 'system', subtype: 'init', cwd: f.repoRoot, session_id: 'sdk', model: 'test', tools: [] },
    row(null, f.repoRoot, 'bad-token'));
  await checkCoverage(await f.history(), 0, { CLAUDE_SDK_STREAM_UNSUPPORTED: 1 }, { 'bad-token': 0 });
});

for (const [label, copies, expectedOwner, unknown, affected] of [
  ['single', ['base'], 'base', 0, false],
  ['longer alone', ['longer'], 'longer', 0, false],
  ['identical', ['base', 'identical'], 'base', 1, false],
  ['strict prefix', ['base', 'prefix'], null, 2, true],
  ['divergent', ['base', 'divergent'], null, 2, true],
  ['unrelated conflict', ['base', 'foreign', 'foreignCopy'], 'base', 2, false],
  ['strict prefix plus healthy', ['base', 'prefix', 'healthy'], 'healthy', 2, true],
  ['divergent plus healthy', ['base', 'divergent', 'healthy'], 'healthy', 2, true],
  ['cross-project conflict', ['base', 'cross', 'healthy'], 'healthy', 2, true],
]) {
  test('Claude history scopes conflicting primary copies to the affected project: ' + label, async t => {
    const f = await fixture(t);
    const base = row('target', f.repoRoot, 'base-token');
    const tail = row('target', f.repoRoot, 'tail-token', 1);
    const files = {
      base: ['projects/local/target.jsonl', base],
      longer: ['projects/local/target.jsonl', base, tail],
      identical: ['projects/local/backup.jsonl', base],
      prefix: ['projects/local/backup.jsonl', base, tail],
      divergent: ['projects/local/backup.jsonl', row('target', f.repoRoot, 'split-token')],
      healthy: ['projects/local/good.jsonl', row('good', f.repoRoot, 'healthy-token')],
      foreign: ['projects/foreign/a.jsonl', row('foreign', f.other, 'outside-token')],
      foreignCopy: ['projects/foreign/b.jsonl', row('foreign', f.other, 'split-token')],
      cross: ['projects/foreign/a.jsonl', row('target', f.other, 'outside-token')],
    };
    for (const copy of copies) await f.write(...files[copy]);
    const projects = await f.adapter.discoverProjects({ sourceHome: f.sourceHome });
    const sessionCount = expectedOwner ? 1 : 0;
    assert.equal(projects.find(p => p.repoRoot === f.repoRoot)?.sessionCount ?? 0, sessionCount);
    const reports = [];
    const index = await f.build({ onDiagnostic: d => reports.push(d) });
    const counts = affected ? { [ambiguous]: 1 } : {};
    assert.equal(index.totals.fileCount, copies.length);
    assert.equal(index.totals.unknownFileCount, unknown);
    assert.equal(index.totals.skippedFileCount, 0);
    assert.deepEqual(index.sessions.map(s => s.sourceFile),
      expectedOwner ? [expectedOwner === 'healthy' ? 'local/good.jsonl' : 'local/target.jsonl'] : []);
    assert.deepEqual(index.sourceDiagnostics.counts, counts);
    assert.equal(reports.length, Number(affected));
    assert.deepEqual(index.sourceDiagnostics.samples, reports);
    assert.doesNotMatch(JSON.stringify(reports), /foreign|outside|-token/);
    await checkCoverage(await f.history(), sessionCount, counts, {
      'base-token': Number(expectedOwner === 'base' || expectedOwner === 'longer'),
      'tail-token': Number(expectedOwner === 'longer'),
      'split-token': 0, 'healthy-token': Number(expectedOwner === 'healthy'), 'outside-token': 0,
    });
  });
}

test('Claude reports inferred container conflicts only when accepted candidates identify one project', async t => {
  const f = await fixture(t);
  await f.write('projects/local/good.jsonl', row('good', f.repoRoot, 'healthy-token'));
  await f.write('projects/local/a.jsonl', row('missing', undefined, 'first-token'));
  await f.write('projects/local/b.jsonl', row('missing', undefined, 'second-token'));
  const first = await f.build();
  assert.deepEqual(first.sourceDiagnostics.counts, { [ambiguous]: 1 });
  await f.write('projects/local/other.jsonl', row('other', f.other, 'outside-token'));
  const mixed = await f.build({ previousIndex: first });
  assert.deepEqual(mixed.sourceDiagnostics.counts, {});
  assert.equal(mixed.totals.skippedFileCount, 1);
  assert.equal(mixed.totals.unknownFileCount, 2);
  assert.deepEqual(first.sourceDiagnostics.counts, { [ambiguous]: 1 });
});

const pointerId = '66666666-6666-4666-8666-666666666666';
function forkRows(sessionId, cwd) {
  const command = { type: 'system', subtype: 'local_command', sessionId, cwd, timestamp };
  return [
    row(sessionId, cwd, 'parent-token'),
    { ...command, uuid: 'command', parentUuid: sessionId + '-0', content: '<command-name>/fork</command-name>' },
    { ...command, uuid: 'reply', parentUuid: 'command',
      content: '<local-command-stdout>session waiting for a prompt · Child · 66666666</local-command-stdout>' },
  ];
}

test('Claude diagnoses a conflicting pointer child in a mixed container without admitting either copy', async t => {
  const f = await fixture(t);
  await f.write('projects/mixed/other.jsonl', row('other', f.other, 'outside-token'));
  await f.write('projects/mixed/parent.jsonl', ...forkRows('parent', f.repoRoot));
  await f.write('projects/mixed/child.jsonl', row(pointerId, undefined, 'child-token'));
  const clean = await f.build();
  assert.equal(clean.sessionsById.get(claude.analyzerSessionId(pointerId)).projectAssociation, 'parent-inherited');
  await checkCoverage(await f.history(), 2, {}, { 'child-token': 1 });

  await f.write('projects/mixed/copy.jsonl', row(pointerId, undefined, 'copy-token'));
  const reports = [];
  const conflict = await f.build({ previousIndex: clean, onDiagnostic: d => reports.push(d) });
  assert.deepEqual(conflict.sourceDiagnostics.counts, { [ambiguous]: 1 });
  assert.equal(reports.length, 1);
  assert.match(reports[0].path, /^mixed\/(?:child|copy)\.jsonl$/u);
  assert.deepEqual(conflict.sessions.map(s => s.sourceSessionId), ['parent']);
  assert.equal(conflict.totals.unknownFileCount, 2);
  await checkCoverage(await f.history(), 1, { [ambiguous]: 1 }, {
    'parent-token': 1, 'child-token': 0, 'copy-token': 0, 'outside-token': 0,
  });
  const resident = await claude.buildClaudeIndex({ repoRoot: f.repoRoot, claudeHome: f.sourceHome });
  assert.deepEqual(resident.sourceDiagnostics, conflict.sourceDiagnostics);
  assert.deepEqual(resident.sessions.map(s => s.sourceSessionId), ['parent']);
  const reusedReports = [];
  const reused = await f.build({ previousIndex: conflict, onDiagnostic: d => reusedReports.push(d) });
  assert.equal(reused.projectQueryStore, conflict.projectQueryStore);
  assert.equal(reused.totals.reusedFileCount, 1);
  assert.deepEqual(reusedReports, reports);
  assert.deepEqual(reused.sourceDiagnostics, conflict.sourceDiagnostics);
  await f.write('projects/mixed/parent.jsonl', row('parent', f.repoRoot, 'parent-token'));
  assert.deepEqual((await f.build({ previousIndex: reused })).sourceDiagnostics.counts, {});
  assert.deepEqual(conflict.sourceDiagnostics.counts, { [ambiguous]: 1 });
});

test('Claude counts a conflicting pointer ID once across independently associated containers', async t => {
  const f = await fixture(t);
  for (const name of ['one', 'two']) {
    await f.write('projects/' + name + '/parent.jsonl', ...forkRows(name, f.repoRoot));
    await f.write('projects/' + name + '/other.jsonl', row(name + '-other', f.other, 'outside-token'));
    await f.write('projects/' + name + '/child.jsonl', row(pointerId, undefined, name + '-token'));
  }
  const index = await f.build();
  assert.deepEqual(index.sourceDiagnostics.counts, { [ambiguous]: 1 });
  assert.deepEqual(index.sessions.map(s => s.sourceSessionId).sort(), ['one', 'two']);
});

for (const invalid of ['foreign parent', 'foreign child', 'duplicate command', 'two parents',
  'same prefix', 'other container', 'materialized lineage']) {
  test('Claude ignores unmatched pointer conflicts with ' + invalid, async t => {
    const f = await fixture(t);
    await f.write('projects/mixed/other.jsonl', row('other', f.other, 'outside-token'));
    await f.write('projects/mixed/good.jsonl', row('good', f.repoRoot, 'healthy-token'));
    const parent = forkRows('parent', invalid === 'foreign parent' ? f.other : f.repoRoot);
    if (invalid === 'duplicate command') parent.push(parent[1]);
    await f.write('projects/mixed/parent.jsonl', ...parent);
    if (invalid === 'two parents') await f.write('projects/mixed/second.jsonl', ...forkRows('second', f.repoRoot));
    if (invalid === 'same prefix') await f.write('projects/mixed/known.jsonl', row('66666666-known', f.repoRoot, 'known-token'));
    const dir = invalid === 'other container' ? 'projects/elsewhere/' : 'projects/mixed/';
    const cwd = invalid === 'foreign child' ? f.other : undefined;
    const prefix = invalid === 'materialized lineage' ? { session_id: 'parent', uuid: 'parent-0' } : {};
    await f.write(dir + 'child.jsonl', { ...row(pointerId, cwd, 'child-token'), ...prefix });
    await f.write(dir + 'copy.jsonl', { ...row(pointerId, cwd, 'copy-token'), ...prefix });
    const index = await f.build();
    assert.deepEqual(index.sourceDiagnostics.counts, {});
    assert.equal(index.sessionsById.has(claude.analyzerSessionId(pointerId)), false);
    if (invalid === 'same prefix') {
      assert.equal(index.sessionsById.get(claude.analyzerSessionId('66666666-known')).forkStorageMode, 'pointer');
    }
  });
}

test('Claude builders refresh bounded conflict summaries and all callbacks even on strict reuse', async t => {
  const f = await fixture(t);
  await f.write('projects/local/good.jsonl', row('good', f.repoRoot, 'healthy-token'));
  await f.write('projects/local/invalid.jsonl', row(null, f.repoRoot, 'bad-token'), row('', f.repoRoot, 'bad-token'));
  for (let i = 0; i < 23; i++) {
    await f.write('projects/local/a' + i + '.jsonl', row('id-' + i, f.repoRoot, 'first-token'));
    await f.write('projects/foreign/b' + i + '.jsonl', row('id-' + i, f.other, 'outside-token'));
  }
  const first = await f.build();
  const reports = [];
  const reused = await f.build({ previousIndex: first, onDiagnostic: d => reports.push(d) });
  assert.equal(reused.projectQueryStore, first.projectQueryStore);
  assert.equal(reused.totals.reusedFileCount, 1);
  assert.notEqual(reused.sourceDiagnostics, first.sourceDiagnostics);
  assert.deepEqual(reused.sourceDiagnostics, first.sourceDiagnostics);
  const counts = { [invalidId]: 1, [ambiguous]: 23 };
  assert.equal(reports.length, 24);
  assert.equal(reused.sourceDiagnostics.totalCount, 24);
  assert.deepEqual(reused.sourceDiagnostics.counts, counts);
  assert.deepEqual(reused.sourceDiagnostics.samples, reports.slice(0, 20));
  assert.equal(reused.sourceDiagnostics.truncatedCount, 4);
  assert.ok(reports.every(d => d.path.startsWith('local/')));
  assert.doesNotMatch(JSON.stringify(reports), /foreign|outside|-token/);
  const residentReports = [];
  const resident = await claude.buildClaudeIndex({ repoRoot: f.repoRoot, claudeHome: f.sourceHome,
    onDiagnostic: d => residentReports.push(d) });
  assert.deepEqual(resident.sourceDiagnostics, first.sourceDiagnostics);
  assert.deepEqual(residentReports, reports);
  await checkCoverage(await f.history(), 1, counts, { 'healthy-token': 1, 'bad-token': 0 });
});
