'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createSnapshotDirectory, removeSnapshotDirectory } = require('../src/deepseek-snapshot-files');

async function temporaryRoot(t) {
  // Exercise the private profile even on Windows runners with an external TEMP.
  const parent = process.platform === 'win32' ? os.userInfo().homedir : os.tmpdir();
  const root = await fs.mkdtemp(path.join(parent, 'dsh-snapshot-test-'));
  t.mock.method(os, 'tmpdir', () => root);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

const missing = file => assert.rejects(fs.lstat(file), { code: 'ENOENT' });

test('DeepSeek snapshots use private, independently owned directories and refuse a redirected base', async t => {
  const root = await temporaryRoot(t);
  const [first, second] = await Promise.all([createSnapshotDirectory(), createSnapshotDirectory()]);
  const base = path.dirname(first);
  assert.ok(path.isAbsolute(first));
  assert.notEqual(first, second);
  assert.deepEqual(await fs.readdir(first), ['owner']);
  if (process.geteuid) {
    for (const dir of [base, first]) assert.equal((await fs.lstat(dir)).mode & 0o777, 0o700);
    assert.equal((await fs.lstat(path.join(first, 'owner'))).mode & 0o777, 0o600);
  }
  await removeSnapshotDirectory(first + path.sep + '..' + path.sep + path.basename(second));
  await removeSnapshotDirectory(first);
  await removeSnapshotDirectory(first);
  await missing(first);
  assert.deepEqual(await fs.readdir(second), ['owner']);
  await removeSnapshotDirectory(second);
  const elsewhere = path.join(root, 'elsewhere');
  await fs.rename(base, elsewhere);
  await fs.symlink(elsewhere, base, 'junction');
  await assert.rejects(createSnapshotDirectory(), { code: 'EACCES' });
  assert.deepEqual(await fs.readdir(elsewhere), []);
});

test('DeepSeek never hands out a directory if writing the owner marker fails', async t => {
  const root = await temporaryRoot(t);
  const write = fs.writeFile;
  t.mock.method(fs, 'writeFile', async (file, data, options) => {
    await write(file, data.slice(0, 5), options);
    throw Object.assign(new Error('partial write'), { code: 'ENOSPC' });
  });
  await assert.rejects(createSnapshotDirectory(), { code: 'ENOSPC' });
  for (const base of await fs.readdir(root)) assert.deepEqual(await fs.readdir(path.join(root, base)), []);
});

test('DeepSeek retries busy files, warns once without private details and finishes cleanup on next use', async t => {
  await temporaryRoot(t);
  const transient = await createSnapshotDirectory();
  const stuck = await createSnapshotDirectory();
  const wal = dir => path.join(dir, 'sessions.sqlite-wal');
  for (const dir of [transient, stuck]) await fs.writeFile(wal(dir), 'private synthetic data');
  const warnings = t.mock.method(process, 'emitWarning', () => {});
  const remove = fs.rm;
  let attempts = 0;
  const lock = t.mock.method(fs, 'rm', async (file, options) => {
    if (file === wal(transient) && !attempts++) throw Object.assign(new Error(file), { code: 'EPERM' });
    if (file === wal(stuck)) throw Object.assign(new Error(file), { code: 'EBUSY' });
    return remove(file, options);
  });
  await removeSnapshotDirectory(transient);
  await missing(transient);
  assert.equal(attempts, 2);
  assert.equal(warnings.mock.callCount(), 0);
  const reason = new Error('cancelled');
  await assert.rejects(async () => {
    try { throw reason; } finally { await removeSnapshotDirectory(stuck); }
  }, error => error === reason);
  assert.ok(lock.mock.calls.filter(call => call.arguments[0] === wal(stuck)).length <= 4);
  await removeSnapshotDirectory(stuck);
  assert.deepEqual((await fs.readdir(stuck)).sort(), ['owner', 'sessions.sqlite-wal']);
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal(warnings.mock.calls[0].arguments[1].code, 'DEEPSEEK_SNAPSHOT_CLEANUP');
  assert.ok(!JSON.stringify(warnings.mock.calls[0].arguments).includes(stuck));
  lock.mock.restore();
  const next = await createSnapshotDirectory();
  await missing(stuck);
  await removeSnapshotDirectory(next);
});

async function writer(t, count = 1) {
  const root = await temporaryRoot(t);
  const child = spawn(process.execPath, ['-e', `
    const fs = require('node:fs');
    const path = require('node:path');
    const { createSnapshotDirectory } = require(${JSON.stringify(require.resolve('../src/deepseek-snapshot-files'))});
    process.on('message', () => process.exit(37));
    (async () => {
      const dirs = [];
      while (dirs.length < ${count}) {
        const dir = await createSnapshotDirectory();
        for (const suffix of ['', '-wal', '-shm']) fs.writeFileSync(path.join(dir, 'sessions.sqlite' + suffix), 'synthetic');
        dirs.push(dir);
      }
      process.send(dirs);
    })();
  `], { env: { ...process.env, TMPDIR: root, TMP: root, TEMP: root }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const [dirs] = await Promise.race([once(child, 'message'), exited.then(() => assert.fail('writer exited before ready'))]);
  return { child, dirs, exited };
}

test('DeepSeek synchronous exit cleanup preserves the original exit status', async t => {
  const { child, dirs: [dir], exited } = await writer(t);
  child.send('exit');
  assert.equal((await exited)[0], 37);
  await missing(dir);
});

test('DeepSeek sweeps terminated owners only, ignoring unmarked, relabeled and linked snapshots', async t => {
  const { child, dirs: [recover, unmarked, relabeled, linked, hardlinked], exited } = await writer(t, 5);
  const live = await createSnapshotDirectory();
  const database = dir => path.join(dir, 'sessions.sqlite');
  assert.equal(await fs.readFile(database(recover), 'utf8'), 'synthetic');
  child.kill('SIGTERM');
  await exited;
  await fs.unlink(path.join(unmarked, 'owner'));
  await fs.copyFile(path.join(recover, 'owner'), path.join(relabeled, 'owner'));
  const outside = path.join(os.tmpdir(), 'outside');
  await fs.rename(linked, outside);
  await fs.symlink(outside, linked, 'junction');
  await fs.link(path.join(hardlinked, 'owner'), path.join(outside, 'other-owner'));
  const next = await createSnapshotDirectory();
  await missing(recover);
  for (const dir of [unmarked, relabeled, linked, hardlinked]) {
    assert.equal(await fs.readFile(database(dir), 'utf8'), 'synthetic');
  }
  assert.deepEqual(await fs.readdir(live), ['owner']);
  await removeSnapshotDirectory(live);
  await removeSnapshotDirectory(next);
});
