'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync, StatementSync } = require('node:sqlite');
const {
  SNAPSHOT_CLEANUP_FAILED,
  emptyMetadata,
  metadataDependency,
  readAntigravityMetadata,
  validMetadata,
} = require('../src/antigravity-metadata');
const { createProjectPathContext } = require('../src/project-path-context');

async function makeSourceHome(t) {
  const sourceHome = await fs.mkdtemp(path.join(os.tmpdir(), 'antigravity-meta-test-'));
  t.after(() => fs.rm(sourceHome, { recursive: true, force: true }));
  return sourceHome;
}

function createSummaryDb(dbPath, { summaries = [], parents = [], withParentsTable = true, wal = false } = {}) {
  const db = new DatabaseSync(dbPath);
  try {
    if (wal) db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      step_count INTEGER,
      last_modified_time TEXT,
      workspace_uris TEXT,
      status TEXT,
      source TEXT,
      project_id TEXT,
      agent_name TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER,
      raw_summary BLOB,
      group_id TEXT
    )`);
    if (withParentsTable) {
      db.exec('CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL) WITHOUT ROWID');
    }
    const insertSummary = db.prepare(`INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
      status, source, project_id, agent_name, parent_conversation_id, nesting_depth, raw_summary, group_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const row of summaries) {
      insertSummary.run(
        row.conversation_id,
        row.title ?? '',
        row.preview ?? '',
        row.step_count ?? 1,
        row.last_modified_time ?? '2026-12-27T15:00:00.000Z',
        row.workspace_uris === null ? null : row.workspace_uris ?? '',
        row.status ?? '',
        row.source ?? '',
        row.project_id ?? '',
        row.agent_name ?? '',
        row.parent_conversation_id ?? '',
        row.nesting_depth ?? 0,
        row.raw_summary ?? Buffer.from([0x08, 0x96, 0x01]),
        row.group_id ?? '',
      );
    }
    if (withParentsTable) {
      const insertParent = db.prepare('INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)');
      for (const row of parents) insertParent.run(row.conversation_id, row.parent_id);
    }
  } finally {
    db.close();
  }
}

test('emptyMetadata, validMetadata, and metadataDependency round-trip cleanly', () => {
  const empty = emptyMetadata('conv-1');
  assert.equal(validMetadata(empty, 'conv-1'), true);
  assert.equal(validMetadata(empty, 'other'), false);
  assert.equal(validMetadata({ ...empty, extra: 1 }, 'conv-1'), false);
  assert.equal(validMetadata({ ...empty, title: 'Hello', titleSource: '' }, 'conv-1'), false);
  assert.equal(validMetadata({ ...empty, parentConversationId: 'conv-1', parentSource: 'summary' }, 'conv-1'), false);
  assert.equal(validMetadata({ ...empty, workspaceInheritedFromParent: true }, 'conv-1'), false);

  const dep = metadataDependency(empty);
  assert.equal(dep.role, 'conversation_metadata');
  assert.equal(dep.pathIdentity, 'conversation_summaries.db');
  assert.equal(dep.existence, 'present');
  assert.equal(dep.kind, 'file');
  assert.equal(dep.policy, 'copied_value');
  assert.equal(dep.lineCount, 0);
  assert.deepEqual(dep.directoryEntries, []);
  assert.deepEqual(dep.evidence, { metadata: empty });
  assert.equal(validMetadata(JSON.parse(JSON.stringify(dep.evidence.metadata)), 'conv-1'), true);
});

test('an int64 beyond the safe integer range in a queried column does not fail the capture', async (t) => {
  const sourceHome = await makeSourceHome(t);
  const dbPath = path.join(sourceHome, 'conversation_summaries.db');
  const common = { workspace_uris: JSON.stringify(['file:///e:/projects/demo-app']) };
  createSummaryDb(dbPath, {
    summaries: [
      { ...common, conversation_id: 'conv-1', title: 'BigInt safe', nesting_depth: 2, agent_name: 'worker', status: 'DONE', source: 'cli', project_id: 'proj-1', group_id: 'grp-1' },
      { ...common, conversation_id: 'conv-int64', title: 'Oversized depth', nesting_depth: 1794750584215951200n },
    ],
  });

  // The reader selects this column, so reading it without BigInt support would throw.
  const unsafeDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.throws(
      () => unsafeDb.prepare('SELECT nesting_depth FROM conversation_summaries WHERE conversation_id = ?').get('conv-int64'),
      (error) => error.code === 'ERR_OUT_OF_RANGE',
    );
  } finally {
    unsafeDb.close();
  }

  const diagnostics = [];
  const result = await readAntigravityMetadata(sourceHome, ['conv-1', 'conv-int64'], {
    onDiagnostic: (d) => diagnostics.push(d),
    projectPathContext: createProjectPathContext({ sourceKind: 'antigravity', sourceHome }),
  });
  assert.deepEqual(diagnostics, []);
  assert.equal(result.get('conv-int64').title, 'Oversized depth');
  assert.equal(result.get('conv-int64').nestingDepth, 0);
  const meta = result.get('conv-1');
  assert.equal(validMetadata(meta, 'conv-1'), true);
  assert.equal(meta.title, 'BigInt safe');
  assert.equal(meta.titleSource, 'summary');
  assert.equal(meta.nestingDepth, 2);
  assert.equal(meta.agentName, 'worker');
  assert.equal(meta.status, 'DONE');
  assert.equal(meta.source, 'cli');
  assert.equal(meta.projectId, 'proj-1');
  assert.equal(meta.groupId, 'grp-1');
  assert.equal(meta.workspacePaths.length, 1);
  assert.equal(meta.workspacePaths[0].path, 'e:\\projects\\demo-app');
  assert.equal(meta.workspacePaths[0].semantics, 'windows');
});

test('WAL snapshot reads uncommitted WAL updates without modifying live DB/WAL/SHM', async (t) => {
  const sourceHome = await makeSourceHome(t);
  const dbPath = path.join(sourceHome, 'conversation_summaries.db');
  createSummaryDb(dbPath, {
    wal: true,
    summaries: [{ conversation_id: 'conv-wal', title: 'Initial title' }],
  });
  const writer = new DatabaseSync(dbPath);
  try {
    writer.exec('PRAGMA wal_autocheckpoint = 0;');
    writer.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?').run('WAL updated', 'conv-wal');
    const captureState = async () => Object.fromEntries(await Promise.all(['', '-wal', '-shm'].map(async (suffix) => {
      const stat = await fs.stat(dbPath + suffix, { bigint: true });
      return [suffix, [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, await fs.readFile(dbPath + suffix)]];
    })));
    const before = await captureState();
    const result = await readAntigravityMetadata(sourceHome, ['conv-wal']);
    assert.equal(result.get('conv-wal').title, 'WAL updated');
    assert.deepEqual(await captureState(), before);
  } finally {
    writer.close();
  }
});

test('an uncaptured database rejects instead of returning sessions without workspaces', async (t) => {
  const cases = {
    journal: ['ANTIGRAVITY_METADATA_BUSY', 503],
    missing: ['ANTIGRAVITY_METADATA_UNAVAILABLE', 422],
    corrupt: ['ANTIGRAVITY_METADATA_UNAVAILABLE', 422],
    schema: ['ANTIGRAVITY_METADATA_UNAVAILABLE', 422],
    unsafeSidecar: ['ANTIGRAVITY_METADATA_UNAVAILABLE', 422],
  };
  await Promise.all(Object.entries(cases).map(async ([mode, [code, statusCode]]) => {
    const sourceHome = await makeSourceHome(t);
    const dbPath = path.join(sourceHome, 'conversation_summaries.db');
    if (mode === 'journal' || mode === 'unsafeSidecar') {
      createSummaryDb(dbPath, { summaries: [{ conversation_id: 'c1', title: 'T' }] });
      if (mode === 'journal') await fs.writeFile(`${dbPath}-journal`, 'active rollback journal');
      else await fs.mkdir(`${dbPath}-wal`);
    } else if (mode === 'corrupt') {
      await fs.writeFile(dbPath, 'not a sqlite database');
    } else if (mode === 'schema') {
      const db = new DatabaseSync(dbPath);
      db.exec('CREATE TABLE conversation_summaries (title TEXT)');
      db.close();
    }
    const diagnostics = [];
    await assert.rejects(
      readAntigravityMetadata(sourceHome, ['c1'], { onDiagnostic: (d) => diagnostics.push(d) }),
      (error) => error.code === code && error.statusCode === statusCode && Boolean(error.cause),
      `mode=${mode}`,
    );
    assert.deepEqual(diagnostics, [], `mode=${mode}`);
    // Without transcripts there is nothing to assign, so the database is not needed.
    assert.equal((await readAntigravityMetadata(sourceHome, [])).size, 0);
  }));
});

test('a busy database is retried, and only the successful attempt reports diagnostics', async (t) => {
  const sourceHome = await makeSourceHome(t);
  const dbPath = path.join(sourceHome, 'conversation_summaries.db');
  createSummaryDb(dbPath, { summaries: [{ conversation_id: 'c1', title: 'Kept', parent_conversation_id: 'c1' }] });
  await fs.writeFile(`${dbPath}-journal`, 'active rollback journal');
  const timer = setTimeout(() => fs.rm(`${dbPath}-journal`), 60);
  t.after(() => clearTimeout(timer));
  const diagnostics = [];
  const result = await readAntigravityMetadata(sourceHome, ['c1'], { onDiagnostic: (d) => diagnostics.push(d) });
  assert.equal(result.get('c1').title, 'Kept');
  assert.deepEqual(diagnostics.map((d) => d.code), ['ANTIGRAVITY_PARENT_CONFLICT']);
});

test('a sidecar deleted during inspection counts as busy, whatever the platform reports', async (t) => {
  for (const outcome of ['EPERM', 'EBADF', 'ENOENT', 'outside']) {
    const sourceHome = await makeSourceHome(t);
    const dbPath = path.join(sourceHome, 'conversation_summaries.db');
    createSummaryDb(dbPath, { summaries: [{ conversation_id: 'c1', title: 'Kept' }] });
    await fs.writeFile(`${dbPath}-journal`, 'active rollback journal');
    const realpath = fs.realpath;
    let raced = 0;
    const mocked = t.mock.method(fs, 'realpath', async (target, ...rest) => {
      if (String(target) !== `${dbPath}-journal`) return realpath(target, ...rest);
      raced += 1;
      await fs.rm(target);
      if (outcome === 'outside') return path.join(path.parse(sourceHome).root, 'deleted');
      throw Object.assign(new Error('synthetic delete race'), { code: outcome });
    });
    try {
      assert.equal((await readAntigravityMetadata(sourceHome, ['c1'])).get('c1').title, 'Kept', outcome);
      assert.equal(raced, 1, outcome);
    } finally {
      mocked.mock.restore();
    }
  }
});

test('cancellation interrupts the busy retry wait', async (t) => {
  const sourceHome = await makeSourceHome(t);
  const dbPath = path.join(sourceHome, 'conversation_summaries.db');
  createSummaryDb(dbPath, { summaries: [{ conversation_id: 'c1', title: 'T' }] });
  await fs.writeFile(`${dbPath}-journal`, 'active rollback journal');
  const controller = new AbortController();
  const realpath = fs.realpath;
  let attempts = 0;
  t.mock.method(fs, 'realpath', async (target, ...rest) => {
    if (String(target) === sourceHome) attempts += 1;
    // The active journal ends this attempt; abort during the 50 ms wait that follows.
    if (String(target) === `${dbPath}-journal`) setTimeout(() => controller.abort(), 20);
    return realpath(target, ...rest);
  });
  await assert.rejects(
    readAntigravityMetadata(sourceHome, ['c1'], { signal: controller.signal }),
    (error) => error.name === 'AbortError',
  );
  assert.equal(attempts, 1);
});

test('a database changed or replaced between inspection and copy is retried', async (t) => {
  for (const outcome of ['touched', 'disappeared']) {
    const sourceHome = await makeSourceHome(t);
    const dbPath = path.join(sourceHome, 'conversation_summaries.db');
    createSummaryDb(dbPath, { summaries: [{ conversation_id: 'c1', title: 'Kept' }] });
    const open = fs.open;
    let opened = 0;
    const mocked = t.mock.method(fs, 'open', async (target, ...rest) => {
      if (String(target) === dbPath && ++opened === 1) {
        if (outcome === 'disappeared') throw Object.assign(new Error('synthetic replace race'), { code: 'ENOENT' });
        await fs.utimes(dbPath, new Date(1000), new Date(1000));
      }
      return open(target, ...rest);
    });
    try {
      assert.equal((await readAntigravityMetadata(sourceHome, ['c1'])).get('c1').title, 'Kept', outcome);
      assert.equal(opened, 2, outcome);
    } finally {
      mocked.mock.restore();
    }
  }
});

test('environment failures are reported apart from an unreadable database', async (t) => {
  const sourceHome = await makeSourceHome(t);
  createSummaryDb(path.join(sourceHome, 'conversation_summaries.db'), { summaries: [{ conversation_id: 'c1', title: 'T' }] });
  const rejectsWith = (code, statusCode) => assert.rejects(
    readAntigravityMetadata(sourceHome, ['c1']),
    (error) => error.code === code && error.statusCode === statusCode && Boolean(error.cause),
    code,
  );
  for (const [cause, code, statusCode] of [
    ['ENOSPC', 'ANTIGRAVITY_DISK_FULL', 507],
    ['EACCES', 'ANTIGRAVITY_PERMISSION_DENIED', 403],
  ]) {
    const mocked = t.mock.method(fs, 'mkdtemp', async () => { throw Object.assign(new Error('synthetic'), { code: cause }); });
    try { await rejectsWith(code, statusCode); } finally { mocked.mock.restore(); }
  }
  const { setReadBigInts } = StatementSync.prototype;
  StatementSync.prototype.setReadBigInts = undefined;
  try { await rejectsWith('ANTIGRAVITY_SQLITE_UNAVAILABLE', 501); } finally { StatementSync.prototype.setReadBigInts = setReadBigInts; }
});

test('multi-root workspace_uris dedupes by key and skips invalid URIs', async (t) => {
  const sourceHome = await makeSourceHome(t);
  createSummaryDb(path.join(sourceHome, 'conversation_summaries.db'), {
    summaries: [{
      conversation_id: 'multi',
      workspace_uris: JSON.stringify([
        'file:///e:/Repo/One',
        'file:///E%3A/repo/one',
        'http://example.com/ignored',
        'file:///home/me/a%5Cb',
        'file:///home/me/a%2fb',
      ]),
    }],
  });
  const result = await readAntigravityMetadata(sourceHome, ['multi']);
  const paths = result.get('multi').workspacePaths;
  assert.equal(paths.length, 2);
  assert.equal(paths[0].path, 'e:\\Repo\\One');
  assert.equal(paths[1].path, '/home/me/a\\b');
});

test('title precedence is DB summary > annotations/*.pbtxt > empty', async (t) => {
  const sourceHome = await makeSourceHome(t);
  const annotationsDir = path.join(sourceHome, 'annotations');
  await fs.mkdir(annotationsDir, { recursive: true });
  await fs.writeFile(path.join(annotationsDir, 'has-db.pbtxt'), 'title: "Annotation ignored"\n', 'utf8');
  await fs.writeFile(path.join(annotationsDir, 'only-pbtxt.pbtxt'), 'title: "From annotation"\n', 'utf8');
  await fs.writeFile(path.join(annotationsDir, 'oversized.pbtxt'), `title: "${'x'.repeat(70000)}"\n`, 'utf8');

  createSummaryDb(path.join(sourceHome, 'conversation_summaries.db'), {
    summaries: [
      { conversation_id: 'has-db', title: 'From DB' },
      { conversation_id: 'only-pbtxt', title: '' },
      { conversation_id: 'empty', title: '' },
      { conversation_id: 'oversized', title: '' },
    ],
  });

  const result = await readAntigravityMetadata(sourceHome, ['has-db', 'only-pbtxt', 'empty', 'oversized']);
  assert.equal(result.get('has-db').title, 'From DB');
  assert.equal(result.get('has-db').titleSource, 'summary');
  assert.equal(result.get('only-pbtxt').title, 'From annotation');
  assert.equal(result.get('only-pbtxt').titleSource, 'annotation');
  assert.equal(result.get('empty').title, '');
  assert.equal(result.get('empty').titleSource, '');
  assert.equal(result.get('oversized').title, '');
  assert.equal(result.get('oversized').titleSource, '');
});

test('parent resolution checks agreement, single source, conflict, and self-reference', async (t) => {
  const sourceHome = await makeSourceHome(t);
  createSummaryDb(path.join(sourceHome, 'conversation_summaries.db'), {
    summaries: [
      { conversation_id: 'p-root', title: 'Root' },
      { conversation_id: 'both-match', parent_conversation_id: 'p-root' },
      { conversation_id: 'summary-only', parent_conversation_id: 'p-root' },
      { conversation_id: 'table-only', parent_conversation_id: '' },
      { conversation_id: 'conflict', parent_conversation_id: 'p-root' },
      { conversation_id: 'self-ref', parent_conversation_id: 'self-ref' },
    ],
    parents: [
      { conversation_id: 'both-match', parent_id: 'p-root' },
      { conversation_id: 'table-only', parent_id: 'p-root' },
      { conversation_id: 'conflict', parent_id: 'other-parent' },
    ],
  });
  const diagnostics = [];
  const result = await readAntigravityMetadata(
    sourceHome,
    ['both-match', 'summary-only', 'table-only', 'conflict', 'self-ref'],
    { onDiagnostic: (d) => diagnostics.push(d) },
  );
  assert.equal(result.get('both-match').parentConversationId, 'p-root');
  assert.equal(result.get('both-match').parentSource, 'both');
  assert.equal(result.get('summary-only').parentConversationId, 'p-root');
  assert.equal(result.get('summary-only').parentSource, 'summary');
  assert.equal(result.get('table-only').parentConversationId, 'p-root');
  assert.equal(result.get('table-only').parentSource, 'parents_table');
  assert.equal(result.get('conflict').parentConversationId, '');
  assert.equal(result.get('conflict').parentSource, '');
  assert.equal(result.get('self-ref').parentConversationId, '');
  assert.equal(result.get('self-ref').parentSource, '');
  assert.equal(diagnostics.filter((d) => d.code === 'ANTIGRAVITY_PARENT_CONFLICT').length, 2);
});

test('ancestor workspace inheritance walks confirmed chain and stops on cycles', async (t) => {
  const sourceHome = await makeSourceHome(t);
  createSummaryDb(path.join(sourceHome, 'conversation_summaries.db'), {
    summaries: [
      { conversation_id: 'root', workspace_uris: JSON.stringify(['file:///home/me/project']) },
      { conversation_id: 'mid', parent_conversation_id: 'root', workspace_uris: '' },
      { conversation_id: 'leaf', parent_conversation_id: 'mid', workspace_uris: '[]' },
      { conversation_id: 'cyc-a', parent_conversation_id: 'cyc-b', workspace_uris: '' },
      { conversation_id: 'cyc-b', parent_conversation_id: 'cyc-a', workspace_uris: '' },
    ],
  });
  const result = await readAntigravityMetadata(sourceHome, ['leaf', 'cyc-a']);
  const leaf = result.get('leaf');
  assert.equal(leaf.workspaceInheritedFromParent, true);
  assert.equal(leaf.workspacePaths.length, 1);
  assert.equal(leaf.workspacePaths[0].path, '/home/me/project');
  assert.equal(validMetadata(leaf, 'leaf'), true);

  const cycle = result.get('cyc-a');
  assert.equal(cycle.workspaceInheritedFromParent, false);
  assert.deepEqual(cycle.workspacePaths, []);
});

test('a recorded but unusable workspace is never replaced by the parent project', async (t) => {
  const sourceHome = await makeSourceHome(t);
  const parent = { parent_conversation_id: 'root' };
  createSummaryDb(path.join(sourceHome, 'conversation_summaries.db'), {
    summaries: [
      { conversation_id: 'root', workspace_uris: JSON.stringify(['file:///home/me/project']) },
      { ...parent, conversation_id: 'remote', workspace_uris: JSON.stringify(['vscode-remote://ssh-remote+host/proj']) },
      { ...parent, conversation_id: 'malformed', workspace_uris: '{not json' },
      { ...parent, conversation_id: 'oversized', workspace_uris: JSON.stringify(['file:///home/me/' + 'x'.repeat(70000)]) },
      { conversation_id: 'below-remote', parent_conversation_id: 'remote', workspace_uris: '' },
      { ...parent, conversation_id: 'null-value', workspace_uris: null },
      { ...parent, conversation_id: 'blank', workspace_uris: ' ' },
    ],
  });
  const ids = ['remote', 'malformed', 'oversized', 'below-remote', 'null-value', 'blank'];
  const result = await readAntigravityMetadata(sourceHome, ids);
  assert.deepEqual(ids.map((id) => [id, result.get(id).workspaceInheritedFromParent, result.get(id).workspacePaths.length]), [
    ['remote', false, 0],
    ['malformed', false, 0],
    ['oversized', false, 0],
    ['below-remote', false, 0],
    ['null-value', true, 1],
    ['blank', true, 1],
  ]);
  for (const id of ids) assert.equal(result.get(id).parentConversationId, id === 'below-remote' ? 'remote' : 'root');
});

test('snapshot cleanup failure invokes SNAPSHOT_CLEANUP_FAILED callback without losing readable metadata', async (t) => {
  const sourceHome = await makeSourceHome(t);
  createSummaryDb(path.join(sourceHome, 'conversation_summaries.db'), {
    summaries: [{ conversation_id: 'c1', title: 'Kept' }],
  });
  const origRm = fs.rm;
  let capturedDir = '';
  t.mock.method(fs, 'rm', async (target, options) => {
    if (path.basename(String(target)).startsWith('session-analyzer-antigravity-meta-')) {
      capturedDir = target;
      throw Object.assign(new Error('synthetic lock'), { code: 'EBUSY' });
    }
    return origRm(target, options);
  });
  const diagnostics = [];
  try {
    const result = await readAntigravityMetadata(sourceHome, ['c1'], { onDiagnostic: (d) => diagnostics.push(d) });
    assert.equal(result.get('c1').title, 'Kept');
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].code, SNAPSHOT_CLEANUP_FAILED);
    assert.equal(diagnostics[0].path, capturedDir);
  } finally {
    if (capturedDir) await origRm(capturedDir, { recursive: true, force: true });
  }
});

test('embedded NUL cannot bypass SQLite text byte guards, missing conversation_parents works, and abort propagates', async (t) => {
  const sourceHome = await makeSourceHome(t);
  createSummaryDb(path.join(sourceHome, 'conversation_summaries.db'), {
    withParentsTable: false,
    summaries: [{
      conversation_id: 'nul-row',
      title: `x\0${'a'.repeat(50000)}`,
      agent_name: `x\0${'a'.repeat(2000)}`,
      parent_conversation_id: 'p-only',
    }],
  });
  const result = await readAntigravityMetadata(sourceHome, ['nul-row']);
  assert.equal(result.get('nul-row').title, '');
  assert.equal(result.get('nul-row').agentName, '');
  assert.equal(result.get('nul-row').parentConversationId, 'p-only');
  assert.equal(result.get('nul-row').parentSource, 'summary');

  const controller = new AbortController();
  controller.abort();
  const diagnostics = [];
  await assert.rejects(
    readAntigravityMetadata(sourceHome, ['nul-row'], { signal: controller.signal, onDiagnostic: (d) => diagnostics.push(d) }),
    (error) => error.name === 'AbortError',
  );
  assert.deepEqual(diagnostics, []);
});

test('composite primary keys on conversation_summaries are rejected as unsupported schema', async (t) => {
  const sourceHome = await makeSourceHome(t);
  const dbPath = path.join(sourceHome, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      title TEXT,
      workspace_uris TEXT,
      PRIMARY KEY (conversation_id, seq)
    );`);
    db.prepare('INSERT INTO conversation_summaries(conversation_id, seq, title, workspace_uris) VALUES (?, ?, ?, ?)')
      .run('c1', 1, 'Composite PK', JSON.stringify(['file:///e:/projects/demo-app']));
  } finally {
    db.close();
  }
  await assert.rejects(
    readAntigravityMetadata(sourceHome, ['c1']),
    (error) => error.code === 'ANTIGRAVITY_METADATA_UNAVAILABLE' && error.statusCode === 422,
  );
});
