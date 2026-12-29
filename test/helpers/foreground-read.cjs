'use strict';

// Preload only in the test's foreground server. Observe its own listener
// directly and close it after the read, without discovering any other process.
if (process.argv[1] === require('node:path').resolve('server.js')) {
  const assert = require('node:assert/strict');
  const { tracingChannel } = require('node:diagnostics_channel');
  const { waitForPackageState, verifyPackageReading } = require('../../scripts/package-smoke');
  const { args, project, home, port, id, text, record } = JSON.parse(process.env.FOREGROUND_FIXTURE);
  assert.deepEqual(process.argv.slice(2), args);
  assert.match(process.env.npm_config_user_agent, /^npm\/12\.0\.2 /);
  setTimeout(() => { throw new Error('Foreground read timed out'); }, 45000).unref();
  const channel = tracingChannel('net.server.listen').asyncStart;
  channel.subscribe(function observe({ server }) {
    channel.unsubscribe(observe);
    server.once('listening', async () => {
      try {
        assert.equal(server.address().port, Number(port));
        const url = 'http://127.0.0.1:' + port;
        const state = await waitForPackageState(url);
        await verifyPackageReading(url, state.json, {
          sourceKind: 'codex', repoRoot: project, sourceHome: home, sessions: [{ id, text, record }],
        });
      } finally {
        server.close();
      }
    });
  });
}
