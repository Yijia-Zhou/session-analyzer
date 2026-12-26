'use strict';

const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { isPathInsideOrSame } = require('./shared/fs-path');

const owner = 'owner';
const files = ['sessions.sqlite', 'sessions.sqlite-wal', 'sessions.sqlite-shm', 'sessions.sqlite-journal'];
const owned = new Set();
const failed = new Set();
let registered = false;
let warned = false;

function warn() {
  if (warned) return;
  warned = true;
  try {
    process.emitWarning('Could not remove a private DeepSeek SQLite snapshot. Cleanup will be retried.',
      { code: 'DEEPSEEK_SNAPSHOT_CLEANUP' });
  } catch { /* A warning must not replace the original result. */ }
}

const unsafe = () => Object.assign(new Error('Unsafe DeepSeek snapshot directory'), { code: 'EACCES' });
const privateMode = stat => !process.geteuid || (stat.uid === process.geteuid() && !(stat.mode & 0o077));

function checkDirectory(dir) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || !privateMode(stat)) throw unsafe();
}

async function privateBase() {
  const temp = await fsp.realpath(os.tmpdir());
  if (process.geteuid) {
    const { mode } = await fsp.stat(temp);
    if ((mode & 0o022) && !(mode & 0o1000)) throw unsafe();
  }
  // A PID is meaningful only on this host and in this PID namespace.
  const namespace = process.platform === 'linux' ? await fsp.readlink('/proc/self/ns/pid').catch(() => '') : '-';
  const user = process.geteuid?.() ?? await fsp.realpath(os.userInfo().homedir);
  // Windows inherits ACLs. Outside the profile only use fresh random directories,
  // never adopt or sweep any existing entry in the configured temporary directory.
  if (!process.geteuid && !isPathInsideOrSame(temp, user)) return temp;
  const key = createHash('sha256').update(JSON.stringify([os.hostname(), namespace, user])).digest('hex').slice(0, 24);
  const base = path.join(temp, 'sa-dsh-' + key);
  await fsp.mkdir(base, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  checkDirectory(base);
  if (namespace) await sweep(base).catch(warn);
  return base;
}

const marker = dir => 'session-analyzer:deepseek:v1:' + path.basename(path.dirname(dir)) + '/' + path.basename(dir);

// Only the small ownership record is read. Never recurse or accept paths from disk.
function checkedFiles(dir) {
  checkDirectory(path.dirname(dir));
  checkDirectory(dir);
  const file = path.join(dir, owner);
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  // rmdir may have failed after the final unlink. Only retry an empty-directory
  // removal in this case, never unlink any data without a verified marker.
  if (!info && owned.has(dir)) return [];
  const expected = marker(dir);
  if (!info?.isFile() || info.nlink !== 1 || !privateMode(info) || info.size !== Buffer.byteLength(expected)
      || fs.readFileSync(file, { encoding: 'utf8', flag: fs.constants.O_NOFOLLOW || 0 }) !== expected) throw unsafe();
  const paths = [];
  for (const name of fs.readdirSync(dir)) {
    if (name === owner) continue;
    if (!files.includes(name)) throw unsafe();
    const target = path.join(dir, name);
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.nlink !== 1 || (process.geteuid && stat.uid !== process.geteuid())) throw unsafe();
    paths.push(target);
  }
  // A busy database or an interrupted unlink must leave the ownership record intact.
  return [...paths, file];
}

async function erase(dir, paths) {
  for (let attempt = 0; ; attempt++) {
    try {
      if (attempt && paths.length) paths = checkedFiles(dir);
      for (const file of paths) await fsp.rm(file, { force: true });
      paths = [];
      await fsp.rmdir(dir);
      return;
    } catch (error) {
      if (error.code === 'ENOENT') return;
      if (attempt >= 2 || !['EBUSY', 'EPERM'].includes(error.code)) throw error;
      await delay(20 * (attempt + 1));
    }
  }
}

function dead(pid) {
  try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
}

async function sweep(base) {
  let remaining = 64;
  for await (const item of await fsp.opendir(base)) {
    if (!remaining--) break;
    const match = /^snapshot-([1-9]\d{0,9})-[a-f0-9]{32}$/.exec(item.name);
    if (!item.isDirectory() || !match || !dead(Number(match[1]))) continue;
    const dir = path.join(base, item.name);
    let paths;
    try { paths = checkedFiles(dir); } catch { continue; }
    await erase(dir, paths).catch(warn);
  }
}

function cleanupOnExit() {
  for (const dir of owned) {
    try {
      for (const file of checkedFiles(dir)) fs.rmSync(file, { force: true });
      fs.rmdirSync(dir);
    } catch { /* Leave the marker for the next process. */ }
  }
}

async function createSnapshotDirectory() {
  let retries = Math.min(8, failed.size);
  for (const dir of failed) {
    if (!retries--) break;
    failed.delete(dir);
    await removeSnapshotDirectory(dir);
  }
  const base = await privateBase();
  const dir = path.join(base, 'snapshot-' + process.pid + '-' + randomBytes(16).toString('hex'));
  await fsp.mkdir(dir, { mode: 0o700 });
  const file = path.join(dir, owner);
  try {
    await fsp.writeFile(file, marker(dir), { flag: 'wx', mode: 0o600 });
    checkedFiles(dir);
  } catch (error) {
    await erase(dir, [file]).catch(warn);
    throw error;
  }
  owned.add(dir);
  if (!registered) {
    registered = true;
    process.once('exit', cleanupOnExit);
  }
  return dir;
}

async function removeSnapshotDirectory(dir) {
  if (!owned.has(dir)) return;
  try {
    await erase(dir, checkedFiles(dir));
    owned.delete(dir);
    failed.delete(dir);
  } catch {
    failed.add(dir);
    warn();
  }
}

module.exports = { createSnapshotDirectory, removeSnapshotDirectory };
