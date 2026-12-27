'use strict';

const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { createServer } = require('../../server');
const { getSourceAdapter } = require('../../src/source-adapters');
const { readerFiles, json, waitForJob } = require('./snapshot-reader');

if (require.main === module) {
  const [source, repo, home, port] = process.argv.slice(2);
  const server = createServer(null, 0, {
    source, repo, [getSourceAdapter(source).homeOption]: home, sessionPrewarm: false,
  });
  process.once('disconnect', () => {
    server.close();
    server.closeAllConnections();
  });
  server.listen(Number(port), '127.0.0.1', () => process.send(server.address().port));
}

// The first process releases its own listener and exits before the fixture
// changes. A bind failure in the second process must fail the test.
async function restartReader(t, source) {
  const files = await readerFiles(t, source);
  let port = 0;
  async function listen() {
    const child = fork(__filename, [source, files.repo, files.home, String(port)], { execArgv: [] });
    const exited = once(child, 'exit');
    const close = async () => {
      if (child.connected) child.disconnect();
      assert.deepEqual(await exited, [0, null]);
    };
    t.after(close);
    const [bound] = await Promise.race([
      once(child, 'message'),
      exited.then(() => { throw new Error('Reader exited before binding'); }),
    ]);
    assert.ok(bound);
    if (port) assert.equal(bound, port);
    port = bound;
    const base = 'http://127.0.0.1:' + port;
    await waitForJob(base);
    const state = await json(base, '/api/state');
    assert.equal(state.indexRevision, 1);
    assert.equal(state.totals.sessionCount, 1);
    return { base, state, close };
  }
  const first = await listen();
  return {
    base: first.base,
    initial: first.state,
    async restart() {
      await first.close();
      assert.equal(await files.write('B'), files.size);
      return (await listen()).state;
    },
  };
}

module.exports = { restartReader };
