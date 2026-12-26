'use strict';

// Synthetic v4 headers and fork markers from DSH 0.3.0-rc.5 (42235f12),
// session-persistence-jsonl/src/format.ts and session-controller/src/commands.ts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { zstdCompressSync } = require('node:zlib');
const { buildDeepSeekIndex, deepSeekAdapter, readDeepSeekRawRecord } = require('../src/deepseek-harness');
const { parseHeaderText } = require('../src/deepseek-harness-storage');
const { materializeSessionForIndex, buildEventDetailForSession } = require('../src/source-adapters');

const header = { type: 'session', version: 4, id: 'child', createdAt: 10, isSeeded: true, delegationDepth: 0 };
const user = (seq, text) => ({
  type: 'user/message', seq, time: seq + 1, surfaceOp: 'append',
  data: { id: `u${seq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
});

async function readFork(t, fields, { compressed = false, inherited = [user(0, 'inherited')] } = {}) {
  const repoRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-rc5-lineage-'));
  t.after(() => fsp.rm(repoRoot, { recursive: true, force: true }));
  const sourceHome = path.join(repoRoot, 'sessions');
  const directory = path.join(sourceHome, 'project', header.id);
  await fsp.mkdir(directory, { recursive: true });
  const head = { ...header, cwd: repoRoot, ...fields };
  const records = [head, ...inherited,
    { type: 'session/end-seed', seq: inherited.length, time: 10, data: { inherited: true } },
    user(inherited.length + 1, 'continuation')];
  const lines = records.map(record => Buffer.from(JSON.stringify(record) + '\n'));
  await fsp.writeFile(path.join(directory, compressed ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl'),
    Buffer.concat(compressed ? lines.map(line => zstdCompressSync(line)) : lines));
  const index = await buildDeepSeekIndex({ sourceHome, repoRoot });
  assert.equal(index.sourceDiagnostics.totalCount, 0, JSON.stringify(index.sourceDiagnostics));
  const indexed = index.sessions[0];
  const session = await materializeSessionForIndex(index, indexed);
  assert.deepEqual(indexed.forkEvidence, session.forkEvidence);
  assert.deepEqual(indexed.inheritedContext, session.inheritedContext);
  assert.equal(indexed.counts.userMessages, 1);
  assert.equal(session.inheritedContext.mainEventCount, 1);
  assert.equal(session.rawEvents[1].forkSegment, 'inherited_context');
  assert.equal(session.rawEvents[inherited.length + 1].forkSegment, 'continuation');
  const raw = await readDeepSeekRawRecord(index, session, session.rawEvents[0]);
  assert.equal(raw.raw, JSON.stringify(head));
  const summary = deepSeekAdapter.query.getTimeline(index, session, {}).session;
  assert.equal(summary.isDerivedSession, fields.origin === 'side');
  assert.equal(summary.forkStorageMode, 'materialized');
  if (fields.origin !== 'side') assert.equal(summary.derivedRelationship, null);
  return { index, session, summary };
}

for (const origin of ['side', 'rewind']) {
  test(`v4 ${origin} keeps parent lineage and source origin without claiming a subagent`, async t => {
    const { index, session, summary } = await readFork(t, { origin, parentSession: 'source' }, { compressed: origin === 'rewind' });
    assert.equal(summary.forkEvidence.origin, origin);
    assert.equal(summary.parentSessionId, 'deepseek-harness:source');
    assert.equal(summary.forkedFromSessionId, summary.parentSessionId);
    assert.equal(summary.inheritedContext.sourceSessionId, summary.parentSessionId);
    assert.ok(session.rawEvents[0].searchText.includes(`origin=${origin}`));
    const marker = session.logicalEvents.find(event => event.subtype === 'session/end-seed');
    for (const locale of ['en', 'zh-CN']) {
      const detail = await buildEventDetailForSession(index, session, marker.id, 'protocol', { locale });
      assert.deepEqual(detail.rawRefs.map(ref => ref.sourceLocator.seq), [1]);
      assert.equal(detail.title, locale === 'en' ? 'Session constructor seed ended' : '会话初始化种子结束');
      const entries = detail.inspectorSections.flatMap(section => section.entries || []);
      assert.ok(entries.some(entry => entry.key === (locale === 'en' ? 'Session origin' : '会话来源类型')
        && entry.value === origin));
      assert.ok(entries.some(entry => entry.key === (locale === 'en' ? 'Parent session ID' : '父会话 ID')
        && entry.value === 'source'));
    }
  });
}

test('v4 ordinary forks still own inherited context when no parent ID was recorded', async t => {
  const { summary } = await readFork(t, {}, { inherited: [
    { type: 'subagent/descriptor', seq: 0, time: 1,
      data: { version: 3, mode: 'continuable', provider: 'spawn', label: 'Ancestor label' } },
    user(1, 'inherited'),
  ] });
  assert.equal(summary.title, 'continuation');
  assert.equal(summary.parentSessionId, '');
  assert.equal(summary.forkedFromSessionId, '');
  assert.equal(summary.inheritedContext.sourceSessionId, '');
  assert.equal(summary.forkEvidence.sourceSessionId, '');
  assert.equal(summary.parentSessionInferred, false);
});

test('JSONL origin extensions are limited to v4, which still requires a physical delegationDepth', () => {
  for (const fields of [{ origin: 'future' }, { origin: 'side', version: 0 }, { origin: 'rewind', version: 0 },
    { origin: 'side', delegationDepth: undefined }]) {
    assert.throws(() => parseHeaderText(JSON.stringify({ ...header, ...fields })), { code: 'DEEPSEEK_STORAGE_INVALID' });
  }
});
