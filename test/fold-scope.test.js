'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { buildPiIndex } = require('../src/pi');
const { restartReader } = require('./helpers/restart-reader');
const { json, locators, readerFiles, startReader, waitForJob } = require('./helpers/snapshot-reader');

const post = body => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test.beforeEach(t => {
  const previous = process.env.PI_CODING_AGENT_SESSION_DIR;
  delete process.env.PI_CODING_AGENT_SESSION_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = previous;
  });
});

test('live fold scope survives a refresh and a same-origin process restart with changed text', async t => {
  const { initial, base, restart } = await restartReader(t, 'pi');
  assert.match(initial.foldScope, /^[a-f0-9]{64}$/);
  const { job } = await json(base, '/api/project', post({ repoRoot: initial.repoRoot }));
  assert.equal(Object.hasOwn(job, 'foldScope'), false);
  const { state } = await waitForJob(base, job.id);
  assert.notEqual(state.indexRevision, initial.indexRevision);
  assert.notEqual(state.snapshotId, initial.snapshotId);
  assert.equal(state.foldScope, initial.foldScope);
  assert.equal((await json(base, '/api/state?locale=zh-CN')).foldScope, initial.foldScope);
  const restarted = await restart();
  assert.notEqual(restarted.snapshotId, initial.snapshotId);
  assert.equal(restarted.foldScope, initial.foldScope);
});

test('same-ID pi projects have separate fold scopes and a failed switch keeps the installed scope', async t => {
  const { initial, base, other, rebuild } = await startReader(t, 'pi');
  const first = await locators(base);
  assert.equal((await rebuild(other, { failure: true })).foldScope, initial.foldScope);
  const second = await rebuild(other);
  assert.deepEqual((await locators(base)).input, first.input);
  assert.match(second.foldScope, /^[a-f0-9]{64}$/);
  assert.notEqual(second.foldScope, initial.foldScope);
  assert.equal((await rebuild()).foldScope, initial.foldScope);
});

test('fold scope distinguishes source kinds sharing a home and pi roots sharing a policy', async t => {
  // Use the server's adapter selection instead of the helper's fixed pi builder.
  const { base, home, repo, other, initial, rebuild } = await startReader(t, 'pi', { buildIndex: null });
  const root = initial.sourceRoot;
  const alternate = path.join(home, process.platform === 'win32' ? 'other-sessions' : 'Sessions');
  if (!await fs.stat(alternate).catch(() => null)) await fs.cp(root, alternate, { recursive: true });
  process.env.PI_CODING_AGENT_SESSION_DIR = alternate;
  // Changing the environment cannot change the already installed index.
  assert.equal((await json(base, '/api/state')).foldScope, initial.foldScope);
  const changed = await rebuild();
  assert.equal(changed.totals.sessionCount, 1);
  assert.equal(changed.projectPathPolicyId, initial.projectPathPolicyId);
  assert.notEqual(changed.foldScope, initial.foldScope);
  delete process.env.PI_CODING_AGENT_SESSION_DIR;
  assert.equal((await rebuild()).foldScope, initial.foldScope);

  process.env.PI_CODING_AGENT_SESSION_DIR = root;
  await json(base, '/api/source', post({ source: 'pi', piHome: other }));
  const moved = await rebuild();
  assert.equal(moved.sourceRoot, root);
  assert.notEqual(moved.foldScope, initial.foldScope);

  const codex = await readerFiles(t, 'codex');
  await codex.write('B', repo);
  await fs.cp(path.join(codex.home, 'sessions'), root, { recursive: true });
  const source = await json(base, '/api/source', post({ source: 'codex', codexHome: home }));
  assert.equal(Object.hasOwn(source, 'foldScope'), false);
  const switched = await rebuild();
  assert.equal(switched.sourceHome, home);
  assert.equal(switched.totals.sessionCount, 1);
  assert.match(switched.foldScope, /^[a-f0-9]{64}$/);
  assert.notEqual(switched.foldScope, initial.foldScope);
});

test('fold scope follows POSIX case, explicit UNC semantics and the active path policy', async t => {
  const { base, home, initial, rebuild, write } = await startReader(t, 'pi');
  await write('A', '/Work/Project');
  const upper = await rebuild('/Work/Project');
  await write('B', '/work/Project');
  const lower = await rebuild('/work/Project');
  assert.equal(upper.totals.sessionCount, 1);
  assert.equal(lower.totals.sessionCount, 1);
  assert.notEqual(upper.foldScope, lower.foldScope);

  await write('A', 'C:/Work/Project');
  const drive = await rebuild('C:/Work/Project');
  assert.equal(drive.totals.sessionCount, 1);
  assert.equal((await rebuild('c:\\work\\PROJECT')).foldScope, drive.foldScope);

  const repoRoot = '//Server/Share/Project';
  await write('A', repoRoot);
  const posix = await rebuild(repoRoot);
  const { job } = await json(base, '/api/project', post({ repoRoot, projectPathSemantics: 'windows' }));
  const { state: unc } = await waitForJob(base, job.id);
  assert.notEqual(unc.foldScope, posix.foldScope);
  assert.equal((await rebuild('\\\\server\\share\\PROJECT')).foldScope, unc.foldScope);

  const projectPathRules = [{ scope: 'container', path: 'sessions', interpretation: 'unc' }];
  await json(base, '/api/source', post({ source: 'pi', sourceConfigs: { pi: { home, projectPathRules } } }));
  const withRule = await rebuild('\\\\server\\share\\PROJECT');
  assert.equal(withRule.totals.sessionCount, 1);
  assert.notEqual(withRule.foldScope, unc.foldScope);
  assert.notEqual((await rebuild()).foldScope, initial.foldScope);
});

test('an index without a captured project path context gets no persistent fold scope', async t => {
  const { initial } = await startReader(t, 'pi', { buildIndex: async options => {
    const index = await buildPiIndex(options);
    delete index.projectPathContext;
    return index;
  } });
  assert.equal(Object.hasOwn(initial, 'foldScope'), false);
});
