'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { getSourceAdapter } = require('../src/source-adapters');
const { createHistoryService } = require('./helpers/full-history-service');
const { fixture: deepSeekDatabase, user } = require('./helpers/deepseek-sqlite');
const { blockReads, ids, jsonlProject, jsonlSources, openProject } = require('./helpers/jsonl-project');
const { waitForJob } = require('./helpers/snapshot-reader');

const units = {
  codex: ['file', 'session'], 'claude-code': ['file', 'session'], 'deepseek-harness': ['session', 'session'],
  pi: ['file', 'branch'], opencode: ['session', 'session'], workbuddy: ['file', 'session'], qoder: ['file', 'session'],
};

async function discover(reader, project) {
  const { projects } = await reader.read('/api/projects');
  const { sessionCount, sessionCountKind, sessionCountUnit } = projects.find(({ repoRoot }) => repoRoot === project.repo);
  return { sessionCount, sessionCountKind, sessionCountUnit };
}

// An index from another source is refused after it was built, so the failed job
// still shows what a reader sees during that check.
async function assertValidating(t, source, project) {
  let refuse = false;
  const reader = await openProject(t, source, project, { buildIndex: async (options) => {
    const index = await getSourceAdapter(source).buildIndex(options);
    return refuse ? { ...index, sourceKind: 'other' } : index;
  } });
  refuse = true;
  const { progress } = (await reader.refresh('failed')).job;
  assert.deepEqual([progress.phase, progress.filesScanned], ['validating', progress.filesTotal]);
  assert.ok(progress.filesTotal);
}

// One finished index has one set of counts, wherever a reader looks.
async function committedCounts(t, source, reader, project) {
  const { job, state } = await reader.refresh();
  const service = await createHistoryService({ source, repo: project.repo,
    [getSourceAdapter(source).homeOption]: project.home });
  t.after(() => service.close());
  const history = await service.execute('status');
  const { progress } = job;
  assert.equal(job.sourceKind, source);
  assert.equal(progress.phase, 'complete');
  assert.equal(progress.filesScanned, progress.filesTotal);
  assert.deepEqual([progress.inputUnit, progress.sessionCountUnit], units[source]);
  for (const key of ['candidateFileCount', 'indexedFileCount', 'skippedFileCount', 'unknownFileCount', 'sessionCount']) {
    assert.equal(progress[key], state.totals[key], key);
  }
  assert.equal((await reader.sessions()).length, progress.sessionCount);
  assert.equal(history.coverage.sessionCount, progress.sessionCount);
  return { sessions: progress.sessionCount, indexed: progress.indexedFileCount, state };
}

for (const source of jsonlSources) {
  test(`${source}: discovery estimates, then the job, state and History agree`, async (t) => {
    const project = await jsonlProject(t, source);
    const reader = await openProject(t, source, project);
    assert.deepEqual(await discover(reader, project),
      { sessionCount: 2, sessionCountKind: 'estimate', sessionCountUnit: units[source][1] });
    const { sessions, indexed } = await committedCounts(t, source, reader, project);
    assert.deepEqual([sessions, indexed], [2, 2]);
  });

  test(`${source}: indexing reports the inputs it knows about`, async (t) => {
    const project = await jsonlProject(t, source);
    const adapter = getSourceAdapter(source);
    const seen = [];
    await adapter.buildIndex({ sourceKind: source, sourceHome: project.home, repoRoot: project.repo,
      onProgress: (progress) => seen.push({ ...seen.at(-1), ...progress }) });
    const parsing = seen.filter(({ phase }) => phase === 'parsing');
    assert.ok(parsing.length > 0);
    assert.ok(parsing.every(({ candidateFileCount, filesTotal, indexedFileCount }) => candidateFileCount === 2
      && filesTotal >= 2 && indexedFileCount <= candidateFileCount));
    assert.ok(parsing.some(({ indexedFileCount }) => indexedFileCount > 0));
    await assertValidating(t, source, project);
  });
}

test('replaced Codex history is one Session in two files', async (t) => {
  const project = await jsonlProject(t, 'codex');
  const thread = ids.A;
  const row = (ordinal, type, payload) => JSON.stringify({ ordinal, timestamp: `2026-10-14T10:00:0${ordinal}Z`, type, payload }) + '\n';
  const header = (ordinal, extra) => row(ordinal, 'session_meta', { id: thread, cwd: project.repo, history_mode: 'paginated', ...extra });
  const message = (ordinal, text) => row(ordinal, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  const folder = path.dirname(project.file('A'));
  const prefix = header(0) + message(1, 'kept');
  await fsp.rm(project.file('B'));
  await fsp.writeFile(project.file('A'), prefix + message(2, 'replaced'));
  await fsp.writeFile(path.join(folder, `rollout-2026-01-01T01-00-00-${thread}_${ids.B}.jsonl`),
    header(2, { history_base: { thread_id: thread, end_ordinal_exclusive: 2, end_byte_offset: Buffer.byteLength(prefix) } })
      + message(3, 'current'));
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(project.home, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)');
  db.prepare('INSERT INTO threads VALUES (?, ?)').run(thread, path.join(folder, `rollout-2026-01-01T01-00-00-${thread}_${ids.B}.jsonl`));
  db.close();
  const reader = await openProject(t, 'codex', project);
  assert.deepEqual(await discover(reader, project), { sessionCount: 2, sessionCountKind: 'estimate', sessionCountUnit: 'session' });
  const { sessions, indexed } = await committedCounts(t, 'codex', reader, project);
  assert.deepEqual([sessions, indexed], [1, 2]);
});

test('two pi files with one Session ID are found but not indexed', async (t) => {
  const project = await jsonlProject(t, 'pi');
  await fsp.rm(project.file('B'));
  await fsp.copyFile(project.file('A'), path.join(path.dirname(project.file('A')), `2026-01-02T00-00-00-000Z_${ids.A}.jsonl`));
  const reader = await openProject(t, 'pi', project);
  assert.equal((await discover(reader, project)).sessionCount, 2);
  const { sessions, indexed, state } = await committedCounts(t, 'pi', reader, project);
  assert.deepEqual([sessions, indexed], [0, 0]);
  assert.equal(state.sourceDiagnostics.counts.PI_SESSION_ID_AMBIGUOUS, 2);
  assert.equal(state.totals.skippedFileCount, 3, 'both copies and the other project');
});

test('one pi file can hold several branches', async (t) => {
  const project = await jsonlProject(t, 'pi');
  await fsp.rm(project.file('B'));
  await project.append('A', 'First branch', 2);
  await fsp.appendFile(project.file('A'), JSON.stringify({ type: 'message', id: 'other-leaf', parentId: 'm1',
    timestamp: '2026-10-14T10:00:00Z', message: { role: 'user', content: 'Second branch' } }) + '\n');
  const reader = await openProject(t, 'pi', project);
  assert.deepEqual(await discover(reader, project), { sessionCount: 2, sessionCountKind: 'estimate', sessionCountUnit: 'branch' });
  const { sessions, indexed } = await committedCounts(t, 'pi', reader, project);
  assert.deepEqual([sessions, indexed], [2, 1]);
});

test('database sources count their Sessions as inputs', async (t) => {
  await t.test('OpenCode', async (t) => {
    const { createOpenCodeFixture } = require('./helpers/opencode-fixture');
    const project = await jsonlProject(t, 'pi');
    const database = createOpenCodeFixture({ dbPath: path.join(project.home, 'opencode.db'), repoRoot: project.repo });
    database.close();
    const reader = await openProject(t, 'opencode', project);
    assert.deepEqual(await discover(reader, project), { sessionCount: 1, sessionCountKind: 'estimate', sessionCountUnit: 'session' });
    const { sessions, indexed } = await committedCounts(t, 'opencode', reader, project);
    assert.deepEqual([sessions, indexed], [1, 1]);
    await assertValidating(t, 'opencode', project);
  });
  await t.test('DeepSeek', async (t) => {
    const database = await deepSeekDatabase(t);
    database.session('one', 1);
    database.insert(1, user(0, 'First'));
    database.session('two', 2);
    database.insert(2, user(0, 'Second'));
    const project = { repo: database.repoRoot, home: database.sourceHome, ids: {} };
    const reader = await openProject(t, 'deepseek-harness', project);
    assert.equal((await discover(reader, project)).sessionCount, 2);
    const { sessions, indexed } = await committedCounts(t, 'deepseek-harness', reader, project);
    assert.deepEqual([sessions, indexed], [2, 2]);
    await assertValidating(t, 'deepseek-harness', project);
  });
});

test('an empty project finishes with zero, and its other inputs stay counted as skipped', async (t) => {
  const project = await jsonlProject(t, 'pi');
  const empty = path.join(path.dirname(project.repo), 'project-empty');
  await fsp.mkdir(empty);
  const reader = await openProject(t, 'pi', { ...project, repo: empty });
  const { sessions, indexed, state } = await committedCounts(t, 'pi', reader, { ...project, repo: empty });
  assert.deepEqual([sessions, indexed, state.totals.skippedFileCount, state.totals.candidateFileCount], [0, 0, 3, 0]);
});

test('an unread file is skipped in the counts and named by its access reason', async (t) => {
  const project = await jsonlProject(t, 'pi');
  const files = blockReads(t);
  files.block(project.file('B'), 'EBUSY');
  const reader = await openProject(t, 'pi', project);
  const { job, state } = await reader.refresh();
  assert.deepEqual([job.progress.sessionCount, job.progress.indexedFileCount, job.progress.skippedFileCount], [1, 1, 2]);
  assert.equal(state.sourceAccess.complete, false);
});

test('a refresh that keeps the previous index does not report completion', async (t) => {
  const project = await jsonlProject(t, 'pi');
  const files = blockReads(t);
  const reader = await openProject(t, 'pi', project);
  const before = await reader.state();
  for (const name of ['A', 'B']) files.block(project.file(name), 'EBUSY');
  const { job, state } = await reader.refresh('failed');
  assert.notEqual(job.progress.phase, 'complete');
  assert.equal(job.retainedIndexRevision, before.indexRevision);
  assert.deepEqual(state.totals, before.totals);
});

test('only a committed job reports the complete phase', async (t) => {
  const project = await jsonlProject(t, 'pi');
  let finish;
  let started;
  const reader = await openProject(t, 'pi', project, { buildIndex: async (options) => {
    const index = await getSourceAdapter('pi').buildIndex(options);
    if (!started) return index;
    options.onProgress({ phase: 'complete', sessionCount: 99 });
    started();
    await new Promise((resolve) => { finish = resolve; });
    options.onProgress({ phase: 'complete', sessionCount: 100 });
    return index;
  } });
  const ready = new Promise((resolve) => { started = resolve; });
  const { job } = await reader.start();
  await ready;
  const route = '/api/project/status?jobId=' + job.id;
  assert.equal((await reader.read(route)).job.progress.phase, 'validating');
  assert.equal((await reader.read(route, { method: 'DELETE' })).job.status, 'cancelled');
  finish();
  const cancelled = await waitForJob(reader.base, job.id, 'cancelled');
  assert.deepEqual([cancelled.job.progress.phase, cancelled.job.progress.sessionCount], ['validating', 99]);
});

test('an activity count that was not read is unknown, not zero', async (t) => {
  const project = await jsonlProject(t, 'codex');
  await fsp.writeFile(path.join(project.home, 'config.toml'), `[projects.'${path.dirname(project.repo)}']\ntrust_level = "trusted"\n`);
  const reader = await openProject(t, 'codex', project);
  const { projects } = await reader.read('/api/projects?summary=1');
  assert.deepEqual(projects.map(({ sessionCount, sessionCountKind, statsPending }) => [sessionCount, sessionCountKind, statsPending]),
    [[null, 'unknown', true]]);
});
