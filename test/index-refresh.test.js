'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { accessFailureReason } = require('../src/source-access');
const { disposeIndexResources } = require('../src/index-resources');
const { reconcileIndexRefresh } = require('../src/index-refresh');
const { requireSourceAdapter } = require('../src/source-adapters');
const deepseekSqlite = require('./helpers/deepseek-sqlite');
const { blockReads, ids, jsonlProject } = require('./helpers/jsonl-project');

// Build a replacement and account for the Sessions that it lacks.
function refresher(t, source, project) {
  const adapter = requireSourceAdapter(source);
  return async (previous = {}) => {
    const failures = [];
    const index = await adapter.buildIndex({ repoRoot: project.repo, sourceHome: project.home,
      previousIndex: previous.index, onAccessFailure: (failure) => failures.push(failure) });
    t.after(() => disposeIndexResources(index));
    try {
      const scan = await reconcileIndexRefresh({ previousIndex: previous.index, previousScan: previous.scan, index, failures });
      return { index, scan, missing: reasons(scan.unavailableSessions) };
    } catch (error) {
      if (!error.unavailableSessions) throw error;
      return { index, code: error.code, missing: reasons(error.unavailableSessions) };
    }
  };
}
const reasons = (sessions) => Object.fromEntries(sessions.map(({ id, reason }) => [id, reason]));
const sessionIds = ({ index }) => [...index.sessionsById.keys()].sort();

test('every blocked Claude artifact accounts for exactly the Sessions that rely on it', async (t) => {
  const project = await jsonlProject(t, 'claude-code');
  const template = path.join(__dirname, 'fixtures', 'claude-derived-compatibility', 'positive');
  await fsp.cp(template, project.home, { recursive: true });
  for (const file of await fsp.readdir(project.home, { recursive: true })) {
    if (!file.endsWith('.jsonl')) continue;
    const target = path.join(project.home, file);
    await fsp.writeFile(target, (await fsp.readFile(target, 'utf8')).replaceAll('"__REPO_ROOT__"', JSON.stringify(project.repo)));
  }
  const parent = 'claude-code:parent-%25-%CF%80';
  const fork = parent + ':forked-skill:skill-%25-%C3%9F';
  const normal = parent + ':agent:normal-%25-%C3%9F';
  const run = parent + ':workflow-agent:run-%25-%CE%94:workflow-%25-';
  const [one, two] = [run + 'one', run + 'two'];
  const folder = path.join(project.home, 'projects', '-m2-derived', 'parent-%-π');
  const runFolder = path.join(folder, 'subagents', 'workflows', 'run-%-Δ');
  const journal = path.join(runFolder, 'journal.jsonl');
  const all = (reason, ...sessions) => Object.fromEntries(sessions.map((id) => [id, reason]));
  const cases = [
    [folder + '.jsonl', all('busy', parent, fork, normal, one, two)],
    [path.join(folder, 'subagents'), all('busy', fork, normal, one, two)],
    [path.join(folder, 'subagents', 'agent-skill-%-ß.jsonl'), all('busy', fork)],
    [path.join(folder, 'subagents', 'agent-skill-%-ß.forked-skill.json'), all('dependency_unverified', fork)],
    [path.join(folder, 'subagents', 'agent-skill-%-ß.forked-skill.marker.json'), all('dependency_unverified', fork)],
    [path.join(folder, 'subagents', 'agent-normal-%-ß.jsonl'), all('busy', normal)],
    [path.join(folder, 'subagents', 'agent-normal-%-ß.meta.json'), all('dependency_unverified', normal)],
    [path.join(folder, 'subagents', 'workflows'), all('busy', one, two)],
    [runFolder, all('busy', one, two)],
    [path.join(folder, 'workflows', 'run-%-Δ.json'), all('dependency_unverified', one, two)],
    [journal, all('dependency_unverified', one, two)],
    [path.join(runFolder, 'agent-workflow-%-one.jsonl'), { ...all('busy', one), ...all('dependency_unverified', two) }],
    [path.join(runFolder, 'agent-workflow-%-one.meta.json'), all('dependency_unverified', one, two)],
  ];

  const files = blockReads(t);
  const refresh = refresher(t, 'claude-code', project);
  files.block(journal, 'EACCES');
  const first = await refresh();
  assert.deepEqual(first.scan.sourceAccess, { complete: false, unreadableCount: 1 });
  files.unblock(journal);
  const full = await refresh();
  assert.deepEqual(sessionIds(first), sessionIds(full).filter((id) => id !== one && id !== two));
  assert.ok([parent, fork, normal, one, two].every((id) => full.index.sessionsById.has(id)));
  for (const [target, expected] of cases) {
    const rule = files.block(target, 'EBUSY');
    const next = await refresh(full);
    assert.ok(rule.reads, target);
    assert.deepEqual(next.missing, expected, target);
    // Only a Session whose own file is blocked can be left out.
    const kept = Object.values(expected).includes('dependency_unverified');
    assert.equal(next.code, kept ? 'REFRESH_SESSIONS_UNVERIFIED' : undefined, target);
    assert.deepEqual(sessionIds(next), sessionIds(full).filter((id) => !expected[id]), target);
    files.unblock(target);
  }
  assert.deepEqual(sessionIds(await refresh(full)), sessionIds(full));
});

test('a Claude Session waits until every transcript with its ID is readable', async (t) => {
  const project = await jsonlProject(t, 'claude-code');
  const copy = await project.write('B', project.repo, path.join(project.home, 'projects', '-zz-copy', ids.B + '.jsonl'));
  const files = blockReads(t);
  const refresh = refresher(t, 'claude-code', project);
  const full = await refresh();
  const idB = 'claude-code:' + ids.B;
  assert.equal(full.index.sessions.filter(({ sourceSessionId }) => sourceSessionId === ids.B).length, 1);
  assert.equal(path.resolve(full.index.sourceRoot, full.index.sessionsById.get(idB).sourceFile), project.file('B'));

  // The recorded copy is blocked. The other could have different contents.
  files.block(project.file('B'), 'EBUSY');
  const blocked = await refresh(full);
  assert.deepEqual([blocked.code, blocked.missing], [undefined, { [idB]: 'busy' }]);
  assert.equal(blocked.index.sourceDiagnostics.counts.CLAUDE_SESSION_ID_AMBIGUOUS, 1);
  files.unblock(project.file('B'));

  for (const code of ['EBUSY', 'ENOENT']) {
    files.block(copy, code);
    assert.equal((await refresh()).index.sessionsById.has(idB), false);
    const uncertain = await refresh(full);
    assert.deepEqual([uncertain.code, uncertain.missing], ['REFRESH_SESSIONS_UNVERIFIED', { [idB]: 'dependency_unverified' }]);
    files.unblock(copy);
  }
});

test('a Claude transcript without a project path needs its whole folder', async (t) => {
  const project = await jsonlProject(t, 'claude-code');
  const inferred = 'eeeeeeee-5555-4555-8555-eeeeeeeeeeee';
  const target = project.file(inferred);
  const { cwd: _cwd, ...row } = JSON.parse((await fsp.readFile(await project.write(inferred), 'utf8')).trim());
  await fsp.writeFile(target, JSON.stringify(row) + '\n');
  const files = blockReads(t);
  const refresh = refresher(t, 'claude-code', project);
  const full = await refresh();
  assert.equal(full.index.sessionsById.get('claude-code:' + inferred).projectAssociation, 'container-inferred');
  for (const [code, reason] of [['EBUSY', 'busy'], ['ENOENT', 'ownership_unverified']]) {
    files.block(project.file('B'), code);
    const next = await refresh(full);
    assert.equal(next.code, 'REFRESH_SESSIONS_UNVERIFIED');
    assert.deepEqual(next.missing, { ['claude-code:' + ids.B]: reason, ['claude-code:' + inferred]: 'dependency_unverified' });
    files.unblock(project.file('B'));
  }
});

test('an unverified copy cannot change which project a Claude neighbor belongs to', async (t) => {
  const project = await jsonlProject(t, 'claude-code');
  const target = project.file('B');
  const { cwd: _cwd, ...row } = JSON.parse(await fsp.readFile(target, 'utf8'));
  await fsp.writeFile(target, JSON.stringify(row) + '\n');
  const files = blockReads(t);
  const refresh = refresher(t, 'claude-code', project);
  const idA = 'claude-code:' + ids.A;
  const idB = 'claude-code:' + ids.B;
  // C supplies conflicting project evidence in this container. Its other
  // copy becoming unreadable must not make B appear to belong to A.
  const localC = await project.write('C', project.other, project.file('C'));
  const mixed = await refresh();
  assert.deepEqual(sessionIds(mixed), [idA]);
  for (const code of ['EBUSY', 'ENOENT']) {
    files.block(project.file('C', project.other), code);
    assert.deepEqual(sessionIds(await refresh(mixed)), [idA]);
    files.unblock(project.file('C', project.other));
  }

  // Conversely, when A supplies the only cwd, B depends on that evidence.
  await fsp.unlink(localC);
  const copy = await project.write('A', project.repo, path.join(project.home, 'projects', '-zz-copy', ids.A + '.jsonl'));
  const full = await refresh();
  assert.deepEqual(sessionIds(full), [idA, idB]);
  files.block(copy, 'EBUSY');
  const next = await refresh(full);
  assert.equal(next.code, 'REFRESH_SESSIONS_UNVERIFIED');
  assert.deepEqual(next.missing, { [idA]: 'dependency_unverified', [idB]: 'dependency_unverified' });
});

// Give a Codex Session a paginated history that later rollouts can continue.
async function paginate(file) {
  const rows = (await fsp.readFile(file, 'utf8')).trim().split('\n').map((line, ordinal) => ({ ...JSON.parse(line), ordinal }));
  rows[0].payload = { ...rows[0].payload, cli_version: '0.162.1', history_mode: 'paginated' };
  const text = rows.map((row) => JSON.stringify(row) + '\n').join('');
  await fsp.writeFile(file, text);
  const history_base = { thread_id: rows[0].payload.id, end_ordinal_exclusive: rows.length, end_byte_offset: Buffer.byteLength(text) };
  return (target, payload) => fsp.writeFile(target, JSON.stringify({ timestamp: '2026-01-01T00:00:03.000Z', ordinal: rows.length,
    type: 'session_meta', payload: { ...rows[0].payload, ...payload, history_base } }) + '\n');
}

test('a Codex fork needs the parent rollout that holds its earlier history', async (t) => {
  const project = await jsonlProject(t, 'codex');
  const child = 'ffffffff-6666-4666-8666-ffffffffffff';
  const continueFrom = await paginate(project.file('A'));
  await continueFrom(project.file(child), { id: child, forked_from_id: ids.A });

  const files = blockReads(t);
  const refresh = refresher(t, 'codex', project);
  const full = await refresh();
  assert.deepEqual(sessionIds(full), [ids.A, ids.B, child]);
  for (let after = 0; ; after++) {
    const rule = files.block(project.file('A'), 'EACCES', { after });
    await project.append('B', 'MORE_' + after, after + 2);
    const next = await refresh(full);
    if (rule.reads <= after) break;
    assert.equal(next.code, 'REFRESH_SESSIONS_UNVERIFIED', 'after ' + after);
    assert.deepEqual(next.missing, { [ids.A]: 'permission_denied', [child]: 'dependency_unverified' }, 'after ' + after);
  }
  files.unblock(project.file('A'));

  // The parent does not need its fork.
  files.block(project.file(child), 'EBUSY');
  const partial = await refresh(full);
  assert.deepEqual([partial.code, partial.missing], [undefined, { [child]: 'busy' }]);
});

async function competingCodexHeads(project, name) {
  const continueFrom = await paginate(project.file(name));
  const [, newer] = await Promise.all(['01', '02'].map(async (hour) => {
    const target = project.file(name).replace('T00', 'T' + hour).replace('.jsonl', `_${ids[name].slice(0, -2)}${hour}.jsonl`);
    await continueFrom(target);
    return target;
  }));
  return newer;
}

test('Codex titles are optional, but a Session with several possible histories needs its pointer', async (t) => {
  const project = await jsonlProject(t, 'codex');
  const titles = path.join(project.home, 'session_index.jsonl');
  await fsp.writeFile(titles, JSON.stringify({ id: ids.A, thread_name: 'Recorded title' }) + '\n');
  const newer = await competingCodexHeads(project, 'B');
  const state = new DatabaseSync(path.join(project.home, 'state_5.sqlite'));
  state.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)');
  state.prepare('INSERT INTO threads VALUES (?, ?)').run(ids.B, newer);

  const files = blockReads(t);
  const refresh = refresher(t, 'codex', project);
  const full = await refresh();
  assert.equal(full.index.sessionsById.get(ids.A).title, 'Recorded title');
  assert.equal(path.resolve(full.index.sourceRoot, full.index.sessionsById.get(ids.B).sourceFile), newer);

  files.block(titles, 'EBUSY');
  const untitled = await refresh(full);
  assert.deepEqual([untitled.code, untitled.missing, sessionIds(untitled)], [undefined, {}, sessionIds(full)]);
  assert.equal(untitled.index.sourceDiagnostics.counts.EBUSY, 1);
  assert.notEqual(untitled.index.sessionsById.get(ids.A).title, 'Recorded title');
  files.unblock(titles);

  state.exec('BEGIN EXCLUSIVE');
  const first = await refresh();
  const locked = await refresh(full);
  state.exec('ROLLBACK');
  state.close();
  assert.deepEqual(first.scan.sourceAccess, { complete: false, unreadableCount: 1 });
  assert.deepEqual([locked.code, locked.missing], ['REFRESH_SESSIONS_UNVERIFIED', { [ids.B]: 'dependency_unverified' }]);
  assert.deepEqual(sessionIds(await refresh(full)), sessionIds(full));
});

test('Codex can infer a unique connected history without reading the pointer', async (t) => {
  const project = await jsonlProject(t, 'codex');
  const continueFrom = await paginate(project.file('B'));
  const head = project.file('B').replace('.jsonl', '_abababab-7777-4777-8777-ababababab01.jsonl');
  await continueFrom(head);
  const refresh = refresher(t, 'codex', project);
  const missing = await refresh();
  assert.deepEqual(missing.scan.sourceAccess, { complete: true, unreadableCount: 0 });
  const state = new DatabaseSync(path.join(project.home, 'state_5.sqlite'));
  try {
    state.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)');
    state.prepare('INSERT INTO threads VALUES (?, ?)').run(ids.B, head);
    state.exec('BEGIN EXCLUSIVE');
    const locked = await refresh(missing);
    assert.deepEqual(locked.scan.sourceAccess, missing.scan.sourceAccess);
    assert.deepEqual(sessionIds(locked), [ids.A, ids.B]);
  } finally { state.close(); }
});

test('a blocked Codex pointer alias affects only the thread that needs it', async (t) => {
  const project = await jsonlProject(t, 'codex');
  const a = await competingCodexHeads(project, 'A');
  const b = await competingCodexHeads(project, 'B');
  const alias = project.home + '-old';
  await fsp.symlink(project.home, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const pointer = path.join(alias, path.relative(project.home, b));
  const refresh = refresher(t, 'codex', project);
  const state = new DatabaseSync(path.join(project.home, 'state_5.sqlite'));
  try {
    state.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)');
    state.prepare('INSERT INTO threads VALUES (?, ?), (?, ?)').run(ids.A, a, ids.B, pointer);
    const full = await refresh();
    assert.deepEqual(sessionIds(full), [ids.A, ids.B]);
    const realpath = fsp.realpath;
    const blocked = t.mock.method(fsp, 'realpath', async (target, ...options) => {
      if (target === pointer) throw Object.assign(new Error('access denied'), { code: 'EACCES', path: target });
      return realpath(target, ...options);
    });
    const first = await refresh();
    assert.deepEqual(sessionIds(first), [ids.A]);
    assert.deepEqual(first.scan.sourceAccess, { complete: false, unreadableCount: 1 });
    assert.equal(first.index.sourceDiagnostics.counts.CODEX_CURRENT_ROLLOUT_UNAVAILABLE, 1);
    // A deliberately removed pointer leaves A ambiguous for an unrelated reason.
    state.prepare('DELETE FROM threads WHERE id = ?').run(ids.A);
    const next = await refresh(full);
    assert.equal(next.code, 'REFRESH_SESSIONS_UNVERIFIED');
    assert.deepEqual(next.missing, { [ids.B]: 'dependency_unverified' });
    blocked.mock.restore();
    assert.deepEqual(sessionIds(await refresh(full)), [ids.B]);
  } finally { state.close(); }
});

// Forks that hold their own messages, so they stay readable without the parent.
const claudeRow = (sessionId, cwd, uuid, parentUuid, second, fields) => ({ sessionId, cwd, version: '2.1.330', isSidechain: false,
  uuid, parentUuid, timestamp: `2026-08-01T08:00:0${second}.000Z`, ...fields });
const claudeUser = (content) => ({ type: 'user', message: { role: 'user', content } });
const claudeCommand = (content) => ({ type: 'system', subtype: 'local_command', content });
const codexMessage = (role, text) => [
  { type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } },
  { type: 'event_msg', payload: role === 'user' ? { type: 'user_message', message: text } : { type: 'agent_message', message: text } },
];
const forks = {
  'Claude fork that continues its parent': { source: 'claude-code', rows: (parent, child, cwd) => [[
    claudeRow(parent, cwd, 'root', null, 0, claudeUser('Parent task')),
    claudeRow(parent, cwd, 'command', 'root', 1, claudeCommand('<command-name>/fork</command-name>')),
    claudeRow(parent, cwd, 'output', 'command', 1,
      claudeCommand(`<local-command-stdout>session waiting for a prompt · Review child · ${child.slice(0, 8)}</local-command-stdout>`)),
  ], [claudeRow(child, cwd, 'child', null, 2, claudeUser('Own task'))]] },
  'Claude fork that copies its parent': { source: 'claude-code', rows: (parent, child, cwd) => [[
    claudeRow(parent, cwd, 'shared', null, 0, claudeUser('Parent task')),
  ], [
    claudeRow(child, cwd, 'shared', null, 1, { session_id: parent, ...claudeUser('Parent task') }),
    claudeRow(child, cwd, 'child', 'shared', 2, claudeUser('Own task')),
  ]] },
  'Codex fork that copies its parent': { source: 'codex', rows: (parent, child, cwd) => {
    const at = (second, rows) => rows.map((row) => ({ timestamp: `2026-08-01T08:00:0${second}.000Z`, ...row }));
    const inherited = at(0, [{ type: 'session_meta', payload: { id: parent, cwd } },
      ...codexMessage('user', 'Parent task'), ...codexMessage('assistant', 'Parent answer')]);
    return [inherited, [...at(1, [{ type: 'session_meta', payload: { id: child, forked_from_id: parent, cwd, thread_source: 'user' } }]),
      ...inherited, ...at(2, codexMessage('user', 'Own task'))]];
  } },
};
for (const [name, { source, rows }] of Object.entries(forks)) {
  test(`${name}: a refresh keeps the link while the parent cannot be read`, async (t) => {
    const project = await jsonlProject(t, source);
    const [parent, child] = ['10101010-1010-4010-8010-101010101010', '20202020-2020-4020-8020-202020202020'];
    const contents = rows(parent, child, project.repo);
    await Promise.all([parent, child].map((id, index) => fsp.writeFile(project.file(id),
      contents[index].map((row) => JSON.stringify(row) + '\n').join(''))));
    const files = blockReads(t);
    const refresh = refresher(t, source, project);
    const full = await refresh();
    const [idParent, idChild] = [parent, child].map((id) => sessionIds(full).find((value) => value.endsWith(id)));
    const link = ({ index }) => [index.sessionsById.get(idChild).forkedFromSessionId, index.sessionsById.get(idChild).forkStorageMode];
    assert.equal(link(full)[0], idParent);
    for (const code of ['EBUSY', 'EACCES']) {
      files.block(project.file(parent), code);
      const next = await refresh(full);
      assert.deepEqual([next.code, next.missing], ['REFRESH_SESSIONS_UNVERIFIED',
        { [idParent]: code === 'EBUSY' ? 'busy' : 'permission_denied', [idChild]: 'dependency_unverified' }]);
    }
    files.unblock(project.file(parent));
    const recovered = await refresh(full);
    assert.deepEqual([recovered.code, recovered.missing, link(recovered)], [undefined, {}, link(full)]);

    // Without an installed link to protect, a returning fork cannot stop a refresh.
    for (const id of [parent, child]) files.block(project.file(id), 'EACCES');
    const partial = await refresh(full);
    assert.deepEqual(partial.missing, { [idParent]: 'permission_denied', [idChild]: 'permission_denied' });
    files.unblock(project.file(child));
    const returned = await refresh(partial);
    assert.deepEqual([returned.code, returned.missing, returned.index.sessionsById.has(idChild)],
      [undefined, { [idParent]: 'permission_denied' }, true]);
    files.unblock(project.file(parent));

    // A removed parent is gone for good, so its fork stands alone.
    await fsp.rm(project.file(parent));
    const alone = await refresh(full);
    assert.deepEqual([alone.code, alone.missing, alone.index.sessionsById.has(idChild)], [undefined, {}, true]);
  });
}

test('a blocked Claude skill child affects only children of the same skill', async (t) => {
  const project = await jsonlProject(t, 'claude-code');
  await fsp.cp(path.join(__dirname, 'fixtures', 'claude-derived-compatibility', 'positive'), project.home, { recursive: true });
  const container = path.join(project.home, 'projects', '-m2-derived');
  const parent = path.join(container, 'parent-%-π.jsonl');
  const child = path.join(container, 'parent-%-π', 'subagents', 'agent-skill-%-ß');
  const other = path.join(path.dirname(child), 'agent-other');
  for (const suffix of ['.jsonl', '.meta.json', '.forked-skill.json', '.forked-skill.marker.json']) {
    const text = await fsp.readFile(child + suffix, 'utf8');
    await fsp.writeFile(other + suffix, text.replaceAll('skill-%-ß', 'other').replaceAll('m2-skill-%-星', 'other-skill').replaceAll('"skill-', '"other-'));
  }
  const launch = (await fsp.readFile(parent, 'utf8')).trim().split('\n').at(-1);
  await fsp.appendFile(parent, launch.replace('parent-forked-skill-launch', 'second-launch').replace('m2-skill-%-星', 'other-skill')
    .replace('announced-%-child', 'announced-other').replace('12:00:05', '12:00:09') + '\n');
  for (const file of await fsp.readdir(project.home, { recursive: true })) {
    if (!file.endsWith('.jsonl')) continue;
    const target = path.join(project.home, file);
    await fsp.writeFile(target, (await fsp.readFile(target, 'utf8')).replaceAll('"__REPO_ROOT__"', JSON.stringify(project.repo)));
  }
  const files = blockReads(t);
  const refresh = refresher(t, 'claude-code', project);
  const full = await refresh();
  const idOf = (file) => full.index.sessions.find(({ sourceFile }) => path.resolve(full.index.sourceRoot, sourceFile) === file).id;
  const [idChild, idOther] = [idOf(child + '.jsonl'), idOf(other + '.jsonl')];
  files.block(child + '.jsonl', 'EACCES');
  const next = await refresh(full);
  assert.deepEqual([next.code, next.missing, next.index.sessionsById.has(idOther)], [undefined, { [idChild]: 'permission_denied' }, true]);
  assert.ok((await refresh()).index.sessionsById.has(idOther));

  // Without its sidecar, the blocked child could belong to either skill.
  files.block(child + '.forked-skill.json', 'EACCES');
  const uncertain = await refresh(full);
  assert.deepEqual([uncertain.code, uncertain.missing[idOther]], ['REFRESH_SESSIONS_UNVERIFIED', 'dependency_unverified']);
});

test('an unreadable saved Claude tool output hides no Session and prevents index reuse', async (t) => {
  const project = await jsonlProject(t, 'claude-code');
  const output = path.join(project.file('B').replace('.jsonl', ''), 'tool-results', 'out.txt');
  await fsp.mkdir(path.dirname(output), { recursive: true });
  await fsp.writeFile(output, 'saved output');
  const files = blockReads(t);
  const refresh = refresher(t, 'claude-code', project);
  const full = await refresh();
  files.block(output, 'EACCES');
  await project.append('A', 'NEW_IN_A');
  const next = await refresh(full);
  assert.deepEqual([next.code, next.missing, sessionIds(next)], [undefined, {}, sessionIds(full)]);
  const [a] = sessionIds(next);
  assert.equal(next.index.sessionsById.get(a).counts.userMessages, 2);
  files.unblock(output);
  assert.deepEqual(sessionIds(await refresh(next)), sessionIds(full));
});

// DSH 0.4.0-rc.2 (29eacede), session-persistence-jsonl/src/deletion.ts.
test('DeepSeek refresh ignores deletion residue even if the Session ID is reused', async t => {
  const project = await jsonlProject(t, 'deepseek-harness');
  const target = path.join(project.home, 'project', 'old', 'session.v4.jsonl');
  await project.write('old', project.repo, target);
  const refresh = refresher(t, project.source, project);
  const full = await refresh();
  assert.equal(full.index.sessions.length, 3);
  const residue = path.dirname(target) + '~deleting-0123456789ab';
  await fsp.rename(path.dirname(target), residue);
  const remaining = await refresh(full);
  assert.equal(remaining.code, undefined);
  assert.equal(remaining.index.sessionsById.has('deepseek-harness:old'), false);
  assert.equal(remaining.index.sessions.length, 2);
  await project.write('old', project.repo, target);
  const reused = await refresh(remaining);
  assert.equal(reused.code, undefined);
  assert.deepEqual(sessionIds(reused), sessionIds(full));
  assert.equal(reused.index.sourceDiagnostics.totalCount, 0);
  const adapter = requireSourceAdapter(project.source);
  const projects = await adapter.discoverProjects({ sourceHome: project.home });
  assert.equal(projects.find(p => p.repoRoot === project.repo).sessionCount, 3);
  assert.deepEqual(await fsp.readdir(residue), ['session.v4.jsonl']);
});

test('a leftover JSONL copy of an imported DeepSeek Session does not stop a refresh', async (t) => {
  const f = await deepseekSqlite.fixture(t);
  const header = { version: 4, id: 'moved', cwd: f.repoRoot, createdAt: 1234, isSeeded: false, delegationDepth: 0 };
  const leftover = await f.legacy(header, 'first');
  await f.legacy({ ...header, id: 'keep' }, 'keep');
  const files = blockReads(t);
  const refresh = refresher(t, 'deepseek-harness', { repo: f.repoRoot, home: f.sourceHome });
  const full = await refresh();
  f.session('moved', 1);
  f.insert(1, deepseekSqlite.user(0, 'first'));
  f.insert(1, deepseekSqlite.user(1, 'stored in SQLite only'));
  for (const target of [leftover, path.dirname(leftover)]) {
    files.block(target, 'EACCES');
    const next = await refresh(full);
    assert.deepEqual([next.code, next.missing, sessionIds(next)], [undefined, {}, sessionIds(full)]);
    assert.equal(path.basename(next.index.sessionsById.get('deepseek-harness:moved').sourceFile), 'sessions.sqlite');
    files.unblock(target);
  }
});

test('a blocked pi file of another project does not claim a Session ID', async (t) => {
  const project = await jsonlProject(t, 'pi');
  const files = blockReads(t);
  const refresh = refresher(t, 'pi', project);
  const full = await refresh();
  files.block(await project.write('B', project.other), 'EACCES');
  for (const previous of [full, undefined]) {
    const next = await refresh(previous);
    assert.deepEqual([next.code, next.missing, sessionIds(next)], [undefined, {}, sessionIds(full)]);
  }
});

test('a missing Claude projects folder keeps the index when the home holds other JSONL files', async (t) => {
  const project = await jsonlProject(t, 'claude-code');
  await fsp.writeFile(path.join(project.home, 'history.jsonl'), '{"display":"synthetic prompt"}\n');
  const refresh = refresher(t, 'claude-code', project);
  const full = await refresh();
  const projects = path.join(project.home, 'projects');
  await fsp.rename(projects, projects + '-away');
  const missing = await refresh(full);
  assert.deepEqual([missing.code, missing.missing], ['REFRESH_SESSIONS_UNVERIFIED',
    Object.fromEntries(sessionIds(full).map((id) => [id, 'ownership_unverified']))]);
  // An empty folder shows that the Sessions are gone.
  await fsp.mkdir(projects);
  const emptied = await refresh(full);
  assert.deepEqual([emptied.code, emptied.missing, sessionIds(emptied)], [undefined, {}, []]);
});

test('a copy with the same Session ID does not replace a blocked file', async (t) => {
  // Neither file name contains the Session ID, so only the previous index knows it.
  const project = await jsonlProject(t, 'pi');
  const original = path.join(path.dirname(project.file('B')), 'original.jsonl');
  await fsp.rename(project.file('B'), original);
  const files = blockReads(t);
  const refresh = refresher(t, 'pi', project);
  const full = await refresh();
  const [idB] = sessionIds(full).filter((id) => id.includes(ids.B));
  await fsp.copyFile(original, path.join(path.dirname(original), 'copy.jsonl'));
  for (const code of ['EBUSY', 'ENOENT']) {
    const blocked = files.block(original, code);
    const next = await refresh(full);
    assert.ok(blocked.reads);
    assert.ok(next.index.sessionsById.has(idB));
    assert.deepEqual([next.code, next.missing], ['REFRESH_SESSIONS_UNVERIFIED', { [idB]: 'ownership_unverified' }]);
    files.unblock(original);
  }

  // Without the ID in its name, a moved file is recognized by its identity.
  await fsp.rm(path.join(path.dirname(original), 'copy.jsonl'));
  const renamed = path.join(path.dirname(original), 'renamed.jsonl');
  await fsp.rename(original, renamed);
  files.block(renamed, 'EBUSY');
  const moved = await refresh(full);
  assert.deepEqual([moved.code, moved.missing], ['REFRESH_SESSIONS_UNVERIFIED', { [idB]: 'ownership_unverified' }]);
});

test('a transcript that changed while it was read is busy', () => {
  assert.equal(accessFailureReason({ code: 'INDEXED_SOURCE_STALE' }), 'busy');
  assert.equal(accessFailureReason({ code: 'PI_SOURCE_BUSY', cause: { code: 'EACCES' } }), 'permission_denied');
  assert.equal(accessFailureReason({ code: 'UNKNOWN' }), '');
});

// Synthetic indexes for outcomes that depend on several refreshes.
function indexOf(root, names) {
  const sessions = names.map((name) => ({ id: name, sourceSessionId: name, sourceFile: name + '.jsonl' }));
  return { sourceRoot: root, sessions, sessionsById: new Map(sessions.map((session) => [session.id, session])) };
}
const failed = (file, reason, extra = {}) => ({ path: file, physicalPath: file, reason, claimedId: path.basename(file, '.jsonl'), ...extra });

test('a carried warning follows a file that moved while it was blocked', async (t) => {
  const { home } = await jsonlProject(t, 'pi');
  const file = (...parts) => path.join(home, ...parts);
  const step = async (previous, names, failures) => {
    const index = indexOf(home, names);
    return { index, scan: await reconcileIndexRefresh({ previousIndex: previous.index, previousScan: previous.scan, index, failures }) };
  };
  const list = ({ scan }) => scan.unavailableSessions.map(({ id, reason }) => [id, reason]);
  const full = await step({}, ['A', 'B'], []);
  const partial = await step(full, ['A'], [failed(file('B.jsonl'), 'busy')]);
  assert.deepEqual(list(partial), [['B', 'busy']]);
  const moved = await step(partial, ['A'], [failed(file('new', 'B.jsonl'), 'busy')]);
  assert.deepEqual(list(moved), [['B', 'ownership_unverified']]);
  const repeated = await step(moved, ['A'], [failed(file('new', 'B.jsonl'), 'busy')]);
  assert.deepEqual(list(repeated), [['B', 'busy']]);
  assert.deepEqual(list(await step(repeated, ['A'], [])), []);
  assert.deepEqual(list(await step(repeated, ['A', 'B'], [])), []);
});

test('a missing Session whose recorded dependency was not read is not a removal', async (t) => {
  const { home } = await jsonlProject(t, 'pi');
  const previousIndex = indexOf(home, ['A', 'B']);
  previousIndex.sessions[1].materializationDescriptor = { dependencySetId: 'set' };
  previousIndex.materializationDependencies = new Map([['set', { entries: ['B.jsonl', 'parent.jsonl']
    .map((pathIdentity) => ({ policy: 'accepted_prefix', pathIdentity })) }]]);
  await assert.rejects(reconcileIndexRefresh({ previousIndex, index: indexOf(home, ['A']),
    failures: [failed(path.join(home, 'parent.jsonl'), 'busy')] }), (error) => error.code === 'REFRESH_SESSIONS_UNVERIFIED'
      && error.unavailableSessions[0].reason === 'dependency_unverified');
});

test('an ID in a previously blocked filename alone does not prevent removal', async (t) => {
  const { home } = await jsonlProject(t, 'pi');
  const blockedCopy = failed(path.join(home, 'other', 'B.jsonl'), 'permission_denied');
  const previousScan = await reconcileIndexRefresh({ index: indexOf(home, ['A', 'B']), failures: [blockedCopy] });
  const scan = await reconcileIndexRefresh({ previousIndex: indexOf(home, ['A', 'B']), previousScan,
    index: indexOf(home, ['A']), failures: [blockedCopy] });
  assert.deepEqual(scan.unavailableSessions, []);
  assert.deepEqual(scan.sourceAccess, { complete: false, unreadableCount: 1 });
});

test('a missing source root keeps the current index, but is no read failure for an empty source', async (t) => {
  const { home } = await jsonlProject(t, 'pi');
  const missing = path.join(home, 'gone');
  const root = failed(missing, 'missing', { directory: true, isRoot: true });
  assert.deepEqual((await reconcileIndexRefresh({ index: indexOf(missing, []), failures: [root] })).sourceAccess,
    { complete: true, unreadableCount: 0 });
  // A link now leads elsewhere, so the failed path differs from the recorded one.
  for (const previousRoot of [missing, path.join(home, 'unplugged')]) {
    await assert.rejects(reconcileIndexRefresh({ previousIndex: indexOf(previousRoot, ['A']), index: indexOf(missing, []), failures: [root] }),
      { code: 'REFRESH_SESSIONS_UNVERIFIED' });
  }
});
