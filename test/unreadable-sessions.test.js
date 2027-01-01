'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const test = require('node:test');
const { zstdCompressSync } = require('node:zlib');
const codex = require('../src/codex');
const { requireSourceAdapter } = require('../src/source-adapters');
const { blockReads, ids, jsonlProject, jsonlSources, openProject } = require('./helpers/jsonl-project');

const codes = { EBUSY: 'busy', EACCES: 'permission_denied', EPERM: 'permission_denied' };
const unavailable = (reason, ...sessionIds) => ({
  totalCount: sessionIds.length, counts: { [reason]: sessionIds.length },
  samples: sessionIds.map((id) => ({ id, reason })), truncatedCount: 0,
});

for (const source of jsonlSources) {
  for (const [code, reason] of Object.entries(codes)) {
    test(`${source}: a file that reports ${code} hides only its own Session`, async (t) => {
      const project = await jsonlProject(t, source);
      const files = blockReads(t);
      files.block(project.file('B'), code);

      // Without an earlier index, the Session ID of an unread file is unknown.
      const reader = await openProject(t, source, project);
      assert.deepEqual(await reader.names(), ['A']);
      const fresh = await reader.state();
      assert.equal(fresh.sourceDiagnostics.totalCount, 1);
      assert.deepEqual(fresh.sourceAccess, { complete: false, unreadableCount: 1 });
      assert.equal(fresh.unavailableSessions, undefined);
      const found = await reader.read('/api/projects');
      assert.deepEqual(found.projects.map(({ repoRoot }) => repoRoot).sort(), [project.repo, project.other]);
      assert.equal(found.sourceDiagnostics.totalCount, 1);
      assert.equal(found.sourceAccess.complete, false);

      files.unblock(project.file('B'));
      const full = await reader.refresh();
      assert.deepEqual(await reader.names(), ['A', 'B']);
      assert.equal(full.state.sourceDiagnostics.totalCount, 0);
      assert.deepEqual(full.state.sourceAccess, { complete: true, unreadableCount: 0 });
      const { id: idB } = (await reader.sessions()).find(({ name }) => name === 'B');

      // A keeps growing while another program holds B.
      files.block(project.file('B'), code);
      await project.append('A', 'UPDATED_A');
      const partial = await reader.refresh();
      assert.deepEqual(partial.state.unavailableSessions, unavailable(reason, idB));
      assert.notEqual(partial.state.snapshotId, full.state.snapshotId);
      const [sessionA, ...rest] = await reader.sessions();
      assert.deepEqual([sessionA.name, rest.length], ['A', 0]);
      assert.match(await reader.text(sessionA.id), /Text A[\s\S]*UPDATED_A/);
      const pin = `indexRevision=${partial.state.indexRevision}&snapshotId=${partial.state.snapshotId}`;
      assert.deepEqual(await reader.read(`/api/unavailable-sessions?${pin}`), { totalCount: 1, offset: 0,
        items: [{ id: idB, reason }], nextOffset: null, indexRevision: partial.state.indexRevision });

      // Blocking the last readable file must not empty the index.
      files.block(project.file('A'), code);
      const failed = await reader.refresh('failed');
      assert.equal(failed.job.errorCode, 'REFRESH_SOURCE_UNAVAILABLE');
      assert.equal(failed.job.dataMayBeStale, true);
      assert.deepEqual(failed.job.unavailableSessions, unavailable(reason, sessionA.id, idB));
      assert.equal(failed.state.refreshFailure.errorCode, 'REFRESH_SOURCE_UNAVAILABLE');
      assert.deepEqual(failed.state.refreshFailure.unavailableSessions, failed.job.unavailableSessions);
      assert.equal(failed.state.snapshotId, partial.state.snapshotId);
      assert.deepEqual(failed.state.unavailableSessions, partial.state.unavailableSessions);
      assert.deepEqual(await reader.names(), ['A']);

      files.unblock(project.file('A'));
      files.unblock(project.file('B'));
      const recovered = await reader.refresh();
      assert.equal(recovered.state.unavailableSessions, undefined);
      assert.deepEqual(await reader.names(), ['A', 'B']);
    });
  }

  test(`${source}: a partial refresh keeps its warning until the Session returns or is removed`, async (t) => {
    const project = await jsonlProject(t, source);
    const files = blockReads(t);
    const reader = await openProject(t, source, project);
    const { id: idB } = (await reader.sessions()).find(({ name }) => name === 'B');

    // Another project's blocked file says nothing about this project.
    files.block(project.file('C', project.other), 'EACCES');
    const sibling = await reader.refresh();
    assert.equal(sibling.state.unavailableSessions, undefined);
    assert.deepEqual(sibling.state.sourceAccess, { complete: false, unreadableCount: 1 });
    assert.deepEqual(await reader.names(), ['A', 'B']);

    files.block(project.file('B'), 'EBUSY');
    for (let i = 0; i < 2; i++) {
      const { state } = await reader.refresh();
      assert.deepEqual(state.unavailableSessions, unavailable('busy', idB));
      assert.deepEqual(await reader.names(), ['A']);
    }

    await fsp.rm(project.file('B'));
    const removed = await reader.refresh();
    assert.equal(removed.state.unavailableSessions, undefined);
    assert.deepEqual(await reader.names(), ['A']);

    // Confirmed deletion can remove the last Session.
    await fsp.rm(project.file('A'));
    const empty = await reader.refresh();
    assert.equal(empty.state.totals.sessionCount, 0);
    assert.equal(empty.state.unavailableSessions, undefined);
  });

  test(`${source}: a file that fails at any later read is left out completely`, async (t) => {
    const project = await jsonlProject(t, source);
    const files = blockReads(t);
    const reader = await openProject(t, source, project);
    const { id: idB } = (await reader.sessions()).find(({ name }) => name === 'B');
    let failures = 0;
    for (let after = 0; ; after++) {
      assert.ok(after < 30, 'the scan must stop reading');
      const rule = files.block(project.file('B'), 'EBUSY', { after });
      await project.append('A', 'MORE_' + after, after + 2);
      const { state } = await reader.refresh();
      assert.match(await reader.text((await reader.sessions()).find(({ name }) => name === 'A').id), new RegExp('MORE_' + after));
      files.unblock(project.file('B'));
      if (rule.reads <= after) break;
      failures += 1;
      assert.deepEqual(state.unavailableSessions, unavailable('busy', idB), 'after ' + after);
      assert.equal(state.sourceDiagnostics.totalCount, 1, 'after ' + after);
      assert.deepEqual(await reader.names(), ['A']);
      assert.equal((await reader.refresh()).state.unavailableSessions, undefined);
    }
    assert.deepEqual(await reader.names(), ['A', 'B']);
    assert.ok(failures >= 1);
  });

  test(`${source}: a folder that cannot be listed hides only the Sessions recorded in it`, async (t) => {
    const project = await jsonlProject(t, source);
    const file = path.join(path.dirname(project.file('B')), '..', 'separate', path.basename(project.file('B')));
    await fsp.rm(source === 'deepseek-harness' ? path.dirname(project.file('B')) : project.file('B'), { recursive: true });
    await project.write('B', project.repo, file);
    const files = blockReads(t);
    const reader = await openProject(t, source, project);
    assert.deepEqual(await reader.names(), ['A', 'B']);
    const { id: idB } = (await reader.sessions()).find(({ name }) => name === 'B');
    files.block(path.dirname(file), 'EACCES');
    const { state } = await reader.refresh();
    assert.deepEqual(state.unavailableSessions, unavailable('permission_denied', idB));
    assert.deepEqual(await reader.names(), ['A']);
    files.unblock(path.dirname(file));
    await reader.refresh();
    assert.deepEqual(await reader.names(), ['A', 'B']);
  });

  test(`${source}: a blocked or missing source root keeps the current index`, async (t) => {
    const project = await jsonlProject(t, source);
    const root = path.join(project.home, { codex: 'sessions', pi: 'sessions', 'deepseek-harness': '' }[source] ?? 'projects');
    const files = blockReads(t);
    const reader = await openProject(t, source, project);
    const before = await reader.state();
    files.block(root, 'EACCES');
    const denied = await reader.refresh('failed');
    // The Claude scan itself fails when its source root cannot be listed.
    assert.deepEqual([denied.job.errorCode, denied.job.unavailableSessions?.counts], source === 'claude-code'
      ? ['EACCES', undefined] : ['REFRESH_SOURCE_UNAVAILABLE', { permission_denied: 2 }]);
    assert.equal(denied.state.snapshotId, before.snapshotId);
    files.unblock(root);

    const away = path.join(path.dirname(project.home), 'away');
    await fsp.rename(root, away);
    const missing = await reader.refresh('failed');
    assert.equal(missing.job.errorCode, 'REFRESH_SESSIONS_UNVERIFIED');
    assert.deepEqual(missing.job.unavailableSessions.counts, { ownership_unverified: 2 });
    assert.equal(missing.state.snapshotId, before.snapshotId);
    assert.deepEqual(await reader.names(), ['A', 'B']);
    // Without an earlier index, a source that does not exist yet is just empty.
    const fresh = await (await openProject(t, source, project)).state();
    assert.deepEqual([fresh.totals.sessionCount, fresh.sourceAccess.complete], [0, true]);

    await fsp.rename(away, root);
    await reader.refresh();
    assert.deepEqual(await reader.names(), ['A', 'B']);
  });

  test(`${source}: an unexpected read error still stops the scan`, async (t) => {
    const project = await jsonlProject(t, source);
    const files = blockReads(t);
    const reader = await openProject(t, source, project);
    const before = await reader.state();
    files.block(project.file('B'), 'EMFILE');
    const { job, state } = await reader.refresh('failed');
    assert.deepEqual([job.unavailableSessions, state.snapshotId], [undefined, before.snapshotId]);
    assert.deepEqual(await reader.names(), ['A', 'B']);
  });

  test(`${source}: an empty scan says whether every file was read`, async (t) => {
    const project = await jsonlProject(t, source);
    const files = blockReads(t);
    for (const name of ['A', 'B']) await fsp.rm(project.file(name));
    const reader = await openProject(t, source, project);
    assert.deepEqual([(await reader.state()).totals.sessionCount, (await reader.state()).sourceAccess.complete], [0, true]);
    await project.write('A');
    files.block(project.file('A'), 'EBUSY');
    const { state } = await reader.refresh();
    assert.deepEqual([state.totals.sessionCount, state.sourceAccess.complete], [0, false]);
  });

  test(`${source}: a refresh does not mistake a moved file for a removed Session`, async (t) => {
    const project = await jsonlProject(t, source);
    const files = blockReads(t);
    const reader = await openProject(t, source, project);
    const before = await reader.state();
    const from = project.file('B');
    const folder = source === 'deepseek-harness' ? path.dirname(from) : from;

    // The listing still has the old name, but the file is gone when opened.
    files.block(from, 'ENOENT');
    const raced = await reader.refresh('failed');
    assert.equal(raced.job.errorCode, 'REFRESH_SESSIONS_UNVERIFIED');
    assert.deepEqual(raced.job.unavailableSessions.counts, { ownership_unverified: 1 });
    assert.equal(raced.state.snapshotId, before.snapshotId);
    assert.deepEqual(await reader.names(), ['A', 'B']);
    files.unblock(from);

    // A blocked file elsewhere has the recorded name, or is the recorded file.
    const moved = source === 'deepseek-harness'
      ? path.join(project.home, 'renamed')
      : path.join(path.dirname(folder), '..', 'moved', path.basename(folder));
    await fsp.mkdir(path.dirname(moved), { recursive: true });
    await fsp.rename(folder, moved);
    const movedFile = source === 'deepseek-harness' ? path.join(moved, path.basename(from)) : moved;
    files.block(movedFile, 'EBUSY');
    const uncertain = await reader.refresh('failed');
    assert.equal(uncertain.job.errorCode, 'REFRESH_SESSIONS_UNVERIFIED');
    assert.deepEqual(uncertain.job.unavailableSessions.counts, { ownership_unverified: 1 });
    assert.equal(uncertain.state.snapshotId, before.snapshotId);
    files.unblock(movedFile);
    await reader.refresh();
    assert.deepEqual(await reader.names(), ['A', 'B']);
  });

  test(`${source}: a cancelled refresh with blocked files keeps the current index`, async (t) => {
    const project = await jsonlProject(t, source);
    const files = blockReads(t);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    let hold = false;
    const reader = await openProject(t, source, project, {
      buildIndex: async (context) => {
        const index = await requireSourceAdapter(source).buildIndex(context);
        if (hold) { started.resolve(); await release.promise; }
        return index;
      },
    });
    const before = await reader.state();
    files.block(project.file('B'), 'EBUSY');
    hold = true;
    const { job } = await reader.start();
    await started.promise;
    await reader.read(`/api/project/status?jobId=${job.id}`, { method: 'DELETE' });
    release.resolve();
    const status = await reader.read(`/api/project/status?jobId=${job.id}`);
    assert.equal(status.job.status, 'cancelled');
    assert.equal(status.job.unavailableSessions, undefined);
    assert.equal((await reader.state()).snapshotId, before.snapshotId);
    assert.deepEqual(await reader.names(), ['A', 'B']);
  });
}

async function compress(file) {
  await fsp.writeFile(file + '.zst', zstdCompressSync(await fsp.readFile(file)));
  await fsp.unlink(file);
  return file + '.zst';
}

// A refresh skips a compressed file whose content is invalid. A failed read is
// not such a verdict, so it must not remove the Session.
for (const code of ['EMFILE', 'UNKNOWN']) {
  test(`codex zstd: a read that fails with ${code} still stops the scan`, async (t) => {
    const project = await jsonlProject(t, 'codex');
    const file = await compress(project.file('B'));
    const files = blockReads(t);
    const reader = await openProject(t, 'codex', project);
    const before = await reader.state();
    files.block(file, code);
    const { job, state } = await reader.refresh('failed');
    assert.deepEqual([job.unavailableSessions, state.snapshotId], [undefined, before.snapshotId]);
    assert.deepEqual(await reader.names(), ['A', 'B']);
  });
}

// Another program can lock the content of a file that still opens.
const locked = { operations: ['read'] };

test('codex zstd: a file that opens but cannot be read hides only its own Session', async (t) => {
  const project = await jsonlProject(t, 'codex');
  const file = await compress(project.file('B'));
  const files = blockReads(t);
  files.block(file, 'EBUSY', locked);
  const reader = await openProject(t, 'codex', project);
  assert.deepEqual(await reader.names(), ['A']);
  const { projects } = await reader.read('/api/projects');
  assert.deepEqual(projects.map(({ repoRoot }) => repoRoot).sort(), [project.repo, project.other]);
  files.unblock(file);
  await reader.refresh();
  assert.deepEqual(await reader.names(), ['A', 'B']);
  const { id } = (await reader.sessions()).find(({ name }) => name === 'B');
  files.block(file, 'EBUSY', locked);
  const { state } = await reader.refresh();
  assert.deepEqual(state.unavailableSessions, unavailable('busy', id));
});

test('codex: a scan that verifies every file skips one that opens but cannot be read', async (t) => {
  const project = await jsonlProject(t, 'codex');
  blockReads(t).block(project.file('B'), 'EBUSY', locked);
  const diagnostics = [];
  const projects = await codex.discoverProjects({ codexHome: project.home, verifyCwdCoverage: true,
    onDiagnostic: ({ code }) => diagnostics.push(code) });
  assert.deepEqual(projects.map(({ repoRoot }) => repoRoot).sort(), [project.repo, project.other]);
  assert.deepEqual(diagnostics, ['EBUSY']);
});

test('pi: a Session moved over a previously blocked file keeps the original index', async (t) => {
  const project = await jsonlProject(t, 'pi');
  const from = project.file('B');
  const before = await fsp.stat(from, { bigint: true });
  if (before.ino === 0n) return t.skip('Filesystem supplies no file ID');
  const target = path.join(path.dirname(from), 'blocked.jsonl');
  await project.write('dddddddd-4444-4444-8444-dddddddddddd', project.other, target);
  const files = blockReads(t);
  files.block(target, 'EACCES');
  const reader = await openProject(t, 'pi', project);
  const previous = await reader.state();
  assert.equal(previous.sourceAccess.unreadableCount, 1);
  assert.deepEqual(await reader.names(), ['A', 'B']);
  const { id: idB } = (await reader.sessions()).find(({ name }) => name === 'B');

  await fsp.rename(from, target);
  const after = await fsp.stat(target, { bigint: true });
  assert.deepEqual([after.dev, after.ino], [before.dev, before.ino]);
  const { job, state } = await reader.refresh('failed');
  assert.equal(job.errorCode, 'REFRESH_SESSIONS_UNVERIFIED');
  assert.deepEqual(job.unavailableSessions, unavailable('ownership_unverified', idB));
  assert.equal(state.indexRevision, previous.indexRevision);
  assert.equal(state.snapshotId, previous.snapshotId);
  assert.deepEqual(await reader.names(), ['A', 'B']);

  files.unblock(target);
  const recovered = await reader.refresh();
  assert.notEqual(recovered.state.snapshotId, previous.snapshotId);
  assert.equal(recovered.state.refreshFailure, undefined);
  assert.deepEqual(await reader.names(), ['A', 'B']);
});

test('a configured project without visible history is not called empty after an incomplete scan', async (t) => {
  const project = await jsonlProject(t, 'codex');
  const quiet = path.join(path.dirname(project.repo), 'project-three');
  await fsp.mkdir(quiet);
  await fsp.writeFile(path.join(project.home, 'config.toml'), `[projects.${JSON.stringify(quiet)}]\ntrust_level = "trusted"\n`);
  const files = blockReads(t);
  const reader = await openProject(t, 'codex', project);
  const activity = async () => {
    const { projects } = await reader.read('/api/projects?refresh=1');
    const { sessionCount, statsPending } = projects.find(({ repoRoot }) => repoRoot === quiet);
    return { sessionCount, statsPending };
  };
  files.block(project.file('B'), 'EBUSY');
  assert.deepEqual(await activity(), { sessionCount: null, statsPending: true });
  files.unblock(project.file('B'));
  assert.deepEqual(await activity(), { sessionCount: 0, statsPending: false });
});

// The other tests replace Node.js functions. This one uses what the operating
// system reports for a file that is really locked or denied.
test('native file locks and permissions hide only the affected Session', {
  skip: process.platform !== 'win32' && process.getuid?.() === 0 && 'root can read every file',
}, async (t) => {
  const projects = await Promise.all(jsonlSources.map((source) => jsonlProject(t, source)));
  const readers = await Promise.all(projects.map((project) => openProject(t, project.source, project)));
  const targets = projects.map((project) => project.file('B'));
  let release;
  if (process.platform === 'win32') {
    const script = `$locks = @($input | ForEach-Object { [IO.File]::Open($_, 'Open', 'ReadWrite', 'None') })`
      + `; 'locked'; [Threading.Thread]::Sleep(-1)`;
    const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
    t.after(() => holder.kill());
    holder.stdin.end(targets.join('\n') + '\n');
    const [output] = await once(holder.stdout, 'data');
    assert.match(output.toString(), /locked/);
    release = async () => { const exited = once(holder, 'exit'); holder.kill(); await exited; };
  } else {
    await Promise.all(targets.map((file) => fsp.chmod(file, 0)));
    release = () => Promise.all(targets.map((file) => fsp.chmod(file, 0o600)));
  }
  const reason = process.platform === 'win32' ? 'busy' : 'permission_denied';
  for (const [i, reader] of readers.entries()) {
    const { state } = await reader.refresh();
    assert.deepEqual(state.unavailableSessions?.counts, { [reason]: 1 }, projects[i].source);
    assert.deepEqual(await reader.names(), ['A'], projects[i].source);
  }
  await release();
  for (const [i, reader] of readers.entries()) {
    assert.equal((await reader.refresh()).state.unavailableSessions, undefined);
    assert.deepEqual(await reader.names(), ['A', 'B'], projects[i].source);
  }
});

test('pi names every branch of an unreadable file and pages through a long list', async (t) => {
  const project = await jsonlProject(t, 'pi');
  const branch = (id, parentId) => JSON.stringify({ type: 'message', id, parentId, timestamp: '2026-01-01T00:00:00.000Z',
    message: { role: 'user', content: 'BRANCH_' + id } }) + '\n';
  await fsp.appendFile(project.file('B'), branch('left', 'm1') + branch('right', 'm1'));
  const extra = Array.from({ length: 21 }, (_, i) => `dddddddd-4444-4444-8444-${String(i).padStart(12, '0')}`);
  for (const id of extra) await project.write(id);
  const files = blockReads(t);
  const reader = await openProject(t, 'pi', project);
  const before = await reader.sessions();
  assert.equal(before.length, 24);
  assert.equal(before.filter(({ name }) => name === 'B').length, 2);
  for (const name of ['B', ...extra]) files.block(project.file(name), 'EBUSY');

  const { state } = await reader.refresh();
  const { totalCount, counts, samples, truncatedCount } = state.unavailableSessions;
  assert.deepEqual({ totalCount, counts, shown: samples.length, truncatedCount },
    { totalCount: 23, counts: { busy: 23 }, shown: 20, truncatedCount: 3 });
  const first = await reader.read('/api/unavailable-sessions?limit=20');
  const second = await reader.read(`/api/unavailable-sessions?limit=20&offset=${first.nextOffset}`);
  assert.deepEqual(first.items, samples);
  assert.equal(second.nextOffset, null);
  assert.deepEqual([...first.items, ...second.items].map(({ id }) => id).sort(),
    before.filter(({ name }) => name !== 'A').map(({ id }) => id).sort());
  const last = second.items.at(-1);
  assert.deepEqual((await reader.read(`/api/unavailable-sessions?sessionId=${encodeURIComponent(last.id)}`)).items, [last]);
  const [sessionA] = await reader.sessions();
  assert.deepEqual((await reader.read(`/api/unavailable-sessions?sessionId=${encodeURIComponent(sessionA.id)}`)).items, []);
});

test('Claude retains the index when the configured Home link disappears but its target survives', async (t) => {
  const project = await jsonlProject(t, 'claude-code');
  const link = project.home + '-link';
  await fsp.symlink(project.home, link, process.platform === 'win32' ? 'junction' : 'dir');
  const reader = await openProject(t, project.source, { ...project, home: link });
  const before = await reader.state();
  await fsp.rename(link, link + '-away');
  await fsp.access(project.file('A'));
  const { state, job } = await reader.refresh('failed');
  assert.equal(job.errorCode, 'REFRESH_SESSIONS_UNVERIFIED');
  assert.deepEqual(job.unavailableSessions.counts, { ownership_unverified: 2 });
  assert.equal(state.snapshotId, before.snapshotId);
  assert.equal(state.indexRevision, before.indexRevision);
  await fsp.rename(link + '-away', link);
  await reader.refresh();
  assert.deepEqual(await reader.names(), ['A', 'B']);
});

test('Claude does not accept a regular file in place of the projects directory', async (t) => {
  const project = await jsonlProject(t, 'claude-code');
  const reader = await openProject(t, project.source, project);
  const before = await reader.state();
  const root = path.join(project.home, 'projects');
  await fsp.rename(root, project.home + '-offline');
  await fsp.writeFile(root, 'unrelated');
  const { state, job } = await reader.refresh('failed');
  assert.equal(job.errorCode, 'REFRESH_SESSIONS_UNVERIFIED');
  assert.deepEqual(job.unavailableSessions.counts, { ownership_unverified: 2 });
  assert.equal(state.snapshotId, before.snapshotId);
  assert.deepEqual(await reader.names(), ['A', 'B']);
});

test('Claude rejects a fallback layout with the same IDs when the old root is missing', async (t) => {
  const project = await jsonlProject(t, 'claude-code');
  const reader = await openProject(t, project.source, project);
  const before = await reader.state();
  for (const name of ['A', 'B']) {
    const file = project.file(name);
    const text = await fsp.readFile(file, 'utf8');
    await fsp.writeFile(path.join(project.home, path.basename(file)), text.replace('Text ', 'Fallback '));
  }
  // A successful second stat must not erase the failed layout check.
  const root = await fsp.realpath(path.join(project.home, 'projects'));
  const stat = fsp.stat;
  let failed = false;
  const once = t.mock.method(fsp, 'stat', async (file, ...args) => {
    if (!failed && file === root) {
      failed = true;
      throw Object.assign(new Error('transient failure'), { code: 'ENOENT' });
    }
    return stat(file, ...args);
  });
  const transient = await reader.refresh('failed');
  once.mock.restore();
  assert.ok(failed);
  assert.equal(transient.state.snapshotId, before.snapshotId);
  await fsp.rename(path.join(project.home, 'projects'), project.home + '-away');
  const { state, job } = await reader.refresh('failed');
  assert.deepEqual(job.unavailableSessions.counts, { ownership_unverified: 2 });
  assert.equal(state.snapshotId, before.snapshotId);
  assert.equal(state.indexRevision, before.indexRevision);
  // No old revision to protect on startup. The alternate layout is still valid.
  const fresh = await openProject(t, project.source, project);
  const [a] = await fresh.sessions();
  assert.match(await fresh.text(a.id), /Fallback A/);
});

// A full disk can reject the last bytes of the copy only when the file closes.
for (const [code, operation] of [['EACCES', 'mkdtemp'], ['UNKNOWN', 'mkdtemp'], ['ENOSPC', 'writeFile'], ['ENOSPC', 'close']]) test(`Codex isolates a local decoder failure (${code} in ${operation}) on startup but protects a previously indexed rollout`, async (t) => {
  const project = await jsonlProject(t, 'codex');
  const file = await compress(project.file('B'));
  const compressed = await fsp.readFile(file);
  const { clearSnapshotsForTests } = require('../src/codex-rollout-snapshots');
  const { mkdtemp, open } = fsp;
  let denied = true;
  let attempts = 0;
  const fail = () => {
    attempts++;
    throw Object.assign(new Error('private temp failure'), { code, syscall: operation === 'writeFile' ? 'write' : operation });
  };
  t.mock.method(fsp, 'mkdtemp', async (prefix, ...rest) => {
    if (denied && operation === 'mkdtemp' && path.basename(prefix) === 'session-analyzer-codex-decoded-') fail();
    return mkdtemp(prefix, ...rest);
  });
  t.mock.method(fsp, 'open', async (target, ...rest) => {
    const handle = await open(target, ...rest);
    if (denied && operation !== 'mkdtemp' && path.basename(target) === 'snapshot.jsonl') {
      const original = handle[operation];
      handle[operation] = async () => {
        if (operation === 'close') await original.call(handle);
        fail();
      };
    }
    return handle;
  });
  const reader = await openProject(t, project.source, project);
  const first = await reader.state();
  assert.deepEqual(await reader.names(), ['A']);
  assert.deepEqual(first.sourceAccess, { complete: false, unreadableCount: 1 });
  assert.equal(first.sourceDiagnostics.counts.CODEX_DECODED_COPY_UNAVAILABLE, 1);
  assert.ok(attempts);
  denied = false;
  const { state: full } = await reader.refresh();
  assert.deepEqual(await reader.names(), ['A', 'B']);
  await clearSnapshotsForTests();
  attempts = 0;
  denied = true;
  const { state, job } = await reader.refresh('failed');
  assert.ok(attempts);
  assert.equal(state.snapshotId, full.snapshotId);
  assert.deepEqual(job.unavailableSessions.counts, { dependency_unverified: 1 });
  assert.deepEqual(await fsp.readFile(file), compressed);
  denied = false;
  await reader.refresh();
  assert.deepEqual(await reader.names(), ['A', 'B']);
});

test('an unreadable DeepSeek generation does not hide removals in nested folders', async (t) => {
  const project = await jsonlProject(t, 'deepseek-harness');
  const other = path.join(project.home, 'session.v4.jsonl');
  await fsp.rename(project.file('C', project.other), other);
  const files = blockReads(t);
  const reader = await openProject(t, project.source, project);
  assert.deepEqual(await reader.names(), ['A', 'B']);
  await fsp.unlink(project.file('B'));
  const blocked = files.block(other, 'EBUSY');
  const { state } = await reader.refresh();
  assert.ok(blocked.reads);
  assert.equal(state.unavailableSessions, undefined);
  assert.deepEqual(await reader.names(), ['A']);
});
