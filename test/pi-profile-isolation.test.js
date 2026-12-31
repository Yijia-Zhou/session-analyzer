'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');

test('synthetic pi probes ignore the caller’s custom session directory', async t => {
  const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-profile-override-'));
  t.after(() => fs.rm(empty, { recursive: true, force: true }));
  async function probe(script, ...args) {
    const { stdout } = await promisify(execFile)(process.execPath, [
      path.resolve(__dirname, '../scripts', script), ...args,
    ], { env: { ...process.env, PI_CODING_AGENT_SESSION_DIR: empty } });
    return JSON.parse(stdout);
  }

  const read = await probe('pi-read-profile.js', '--child', 'spill', 'count', '80', '8');
  assert.equal(read.sessions, 8);
  assert.equal(read.projectedRows, 656);
  const capacity = await probe('pi-session-profile.js', '--case', 'large-text-record-1mib');
  assert.equal(capacity.cases[0].branchSessions, 1);
  assert.equal(capacity.cases[0].selectedBranchRawRows, 2);
  assert.deepEqual(await fs.readdir(empty), []);
});
