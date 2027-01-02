'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { pathToFileURL } = require('node:url');
const { createHistoryService } = require('../src/history-service');
const {
  buildEventDetailForSession, materializeSessionForIndex, queryForIndex, readIndexedRawRecord,
} = require('../src/source-adapters');
const { snapshotStaticQuery } = require('../src/static-query-snapshot');
const { staticFileActivity } = require('../src/shared/static-query');

function compactCall(name, values) {
  const args = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, JSON.stringify(value)]));
  return { type: 'PLANNER_RESPONSE', tool_calls: [{ name, args }] };
}

test('Antigravity compact transcript with CLI 1.0.16 write and command result types', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-antigravity-legacy-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const repo = path.join(home, 'repo');
  const logs = path.join(home, 'brain', 'legacy', '.system_generated', 'logs');
  await fs.mkdir(repo);
  await fs.mkdir(logs, { recursive: true });
  const db = new DatabaseSync(path.join(home, 'conversation_summaries.db'));
  try {
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT)');
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run('legacy', JSON.stringify([pathToFileURL(repo).href]));
  } finally { db.close(); }

  const target = path.join(repo, 'sample.json');
  const write = { TargetFile: target, CodeContent: '{"name":"sample"}\n', Overwrite: false, Description: 'Create sample' };
  const run = { CommandLine: 'cat "sample.json"', Cwd: repo, WaitMsBeforeAsync: 5000 };
  const lines = [
    compactCall('write_to_file', write),
    { type: 'CODE_ACTION', content: 'Created sample' },
    compactCall('run_command', run),
    { type: 'RUN_COMMAND', content: 'Command output' },
    // Synthetic failures exercise accounting independently of the observed DONE results.
    compactCall('write_to_file', { ...write, TargetFile: path.join(repo, 'blocked.json') }),
    { type: 'CODE_ACTION', status: 'ERROR', error: 'Write denied' },
    compactCall('run_command', { ...run, CommandLine: 'cat missing' }),
    { type: 'RUN_COMMAND', status: 'ERROR', error: 'Missing input' },
  ].map((row, step_index) => JSON.stringify({ step_index, source: 'MODEL', status: 'DONE', ...row }));
  await fs.writeFile(path.join(logs, 'transcript.jsonl'), lines.join('\n') + '\n');
  const history = await createHistoryService({ source: 'antigravity', repo, antigravityHome: home });
  t.after(() => history.close());
  await history.withIndexedSnapshot(async (index) => {
    const [stored] = index.sessions;
    const session = await materializeSessionForIndex(index, stored);
    const query = queryForIndex(index);
    const { events } = await query.getTimelineAsync(index, session, { layer: 'main' });
    const [patch, command, denied, missing] = events;
    const detail = (event) => buildEventDetailForSession(index, session, event.id, 'main');

    await t.test('Main owns both physical rows without inferring exit codes from DONE', async () => {
      assert.deepEqual(events.map((event) => [event.kind, event.status]), [
        ['patch', 'success'], ['command', 'success'], ['patch', 'failed'], ['command', 'failed'],
      ]);
      assert.equal(command.preview, run.CommandLine);
      assert.deepEqual(patch.touchedFiles, [target]);
      assert.equal(stored.counts.protocol, 1, 'only the compact transcript notice remains');
      for (const event of events) {
        assert.equal(event.outputStats.exitCode, undefined);
        assert.equal(event.rawRefs.length, 2);
      }
      for (const [i, ref] of events.flatMap((event) => event.rawRefs).entries()) {
        assert.equal((await readIndexedRawRecord(index, session, ref.rawId)).raw, lines[i]);
      }
    });

    await t.test('Detail presents decoded requests and the matching result text', async () => {
      for (const [event, args, code, output] of [
        [patch, write, write.CodeContent, 'Created sample'],
        [command, run, run.CommandLine, 'Command output'],
      ]) {
        const { timelineSections, inspectorSections } = await detail(event);
        assert.deepEqual(inspectorSections.find((section) => section.type === 'json').value, args);
        assert.deepEqual(timelineSections.filter((section) => section.type === 'code').map((section) => section.code), [code]);
        assert.equal(timelineSections.find((section) => section.type === 'terminal').text, output);
        if (event === patch) {
          const { entries } = timelineSections.find((section) => section.type === 'kv');
          assert.equal(entries.find(({ key }) => key === 'Path').value, target);
          assert.equal(entries.find(({ key }) => key === 'Overwrite').value, 'false');
        }
      }
    });

    await t.test('only successful writes count and the same file resolves online and in static exports', () => {
      assert.equal(stored.counts.patches, 1);
      assert.deepEqual(session.analysis.patchedFiles, [{ file: target, count: 1 }]);
      const { rows } = snapshotStaticQuery(index, session, { layer: 'main' });
      for (const file of [target, 'sample.json']) {
        const activity = query.getFileActivity(index, session, file);
        assert.deepEqual(activity.events.map((event) => event.id), [patch.id]);
        assert.deepEqual(staticFileActivity(index.repoRoot, file, rows, new URLSearchParams()), activity);
      }
    });

    await t.test('failed writes and commands retain their error messages and command accounting', async () => {
      assert.equal(stored.counts.failedCommands, 1);
      assert.equal(session.analysis.failedCommands[0].command, 'cat missing');
      assert.equal(session.analysis.failedCommands[0].exitCode, null);
      for (const [event, reason] of [[denied, 'Write denied'], [missing, 'Missing input']]) {
        const { timelineSections } = await detail(event);
        assert.ok(timelineSections.some((section) => section.level === 'error' && section.text.includes(reason)));
      }
    });
  });

  await t.test('History finds the command by its output and reads request and result together', async () => {
    const search = await history.execute('search', { layer: 'main', query: 'Command output', presentation: 'full' });
    assert.equal(search.items.length, 1);
    const read = await history.execute('read', {
      refs: [search.items[0].ref], parts: ['request', 'result'], textFormat: 'text', presentation: 'full',
    });
    assert.ok(read.items[0].parts[0].text.includes(run.CommandLine));
    assert.match(read.items[0].parts[1].text, /Command output/);
    assert.equal(read.items[0].rawRefs.length, 2);
  });
});
