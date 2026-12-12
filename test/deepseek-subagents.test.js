'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { buildDeepSeekIndex } = require('../src/deepseek-harness');
const { buildEventDetailForSession, materializeSessionForIndex, validateIndexOwnershipForCommit } = require('../src/source-adapters');

const event = (type, data, surfaceOp) => ({ type, data, ...(surfaceOp ? { surfaceOp } : {}) });
const message = (id, source, text) => event('user/message', {
  id, role: 'user', source, content: [{ type: 'text', text }],
}, 'append');
const notice = (id, senderSessionId, stopReason) => message(id, {
  kind: 'subagent-settled', form: 'notice', senderSessionId, summary: 'Child execution ended.',
  ...(stopReason === undefined ? {} : { stopReason }),
}, 'Child execution ended. The recorded closing message is here.');

test('format 4 subagent catalog and runtime notices use source-owned facts and exact indexed targets', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-dsh-subagents-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const sourceHome = path.join(root, 'sessions');
  const repoRoot = path.join(root, 'project');
  await fsp.mkdir(repoRoot);
  async function write(id, createdAt, events, header = {}) {
    const directory = path.join(sourceHome, id);
    await fsp.mkdir(directory, { recursive: true });
    const records = [
      { type: 'session', version: 4, id, cwd: repoRoot, createdAt, delegationDepth: 0, isSeeded: false, ...header },
      ...events.map((row, seq) => ({ ...row, seq, time: 1000 + seq })),
    ];
    await fsp.writeFile(path.join(directory, 'session.v4.jsonl'), records.map(row => JSON.stringify(row) + '\n').join(''));
  }
  const catalog = { version: 3, childId: 'child-id', childCreatedAt: 20, name: 'reviewer', mode: 'continuable', label: 'Review setup' };
  await write('owner', 10, [
    message('human-1', { kind: 'user' }, 'Review a synthetic setup.'),
    event('subagent/catalog', catalog),
    notice('notice-1', 'child-id', 'max-tokens'),
    message('relay-1', { kind: 'agent-message', form: 'relay', senderSessionId: 'child-id' }, 'Found a synthetic result.'),
    event('subagent/catalog', { ...catalog, childId: 'external-id', childCreatedAt: 21, name: 'outside', mode: 'external' }),
    notice('notice-2', 'external-id', 'completed'),
    notice('notice-3', 'reviewer'),
    notice('notice-4', 'other-id', 'aborted'),
    event('subagent/catalog', { ...catalog, childId: 'other-id', name: 'lead' }),
    event('subagent/catalog', { ...catalog, childId: 'wrong-time', name: 'wrong-time' }),
    notice('notice-5', 'child-id', { kind: 'completed' }),
  ]);
  const ownedChild = { parentSession: 'owner', origin: 'subagent', delegationDepth: 1 };
  await write('child-id', 20, [
    event('subagent/descriptor', { version: 3, provider: 'spawn', mode: 'continuable', label: 'Review setup' }),
    event('session/title', { title: 'Observed child display title' }),
  ], ownedChild);
  await write('external-id', 21, [], ownedChild);
  await write('wrong-time', 22, [], ownedChild);
  await write('other-id', 23, []);

  const index = await buildDeepSeekIndex({ sourceHome, repoRoot });
  await validateIndexOwnershipForCommit(index);
  assert.equal(index.sourceDiagnostics.totalCount, 0);
  const indexed = index.sessions.find(session => session.sourceSessionId === 'owner');
  const owner = await materializeSessionForIndex(index, indexed);
  assert.equal(owner.counts.userMessages, 1);
  assert.deepEqual(owner.counts, indexed.counts);
  const child = index.sessions.find(session => session.sourceSessionId === 'child-id');
  assert.equal(child.title, 'Observed child display title');
  assert.equal(child.derivedRelationship.descriptor.version, 3);
  const eventAt = (seq) => owner.logicalEvents.find(row => row.sourceLocator.seq === seq);
  const detailAt = (seq) => buildEventDetailForSession(index, owner, eventAt(seq).id, 'protocol', {
    locale: 'zh-CN', indexRevision: 17,
  });
  const collaboration = detail => detail.timelineSections.find(section => section.type === 'collaboration');
  const linkedTarget = detail => collaboration(detail)?.targetLinks?.[0];
  const catalogDetail = await detailAt(1);
  assert.equal(catalogDetail.title, '子代理目录');
  assert.equal(linkedTarget(catalogDetail).displayName, 'reviewer');
  assert.deepEqual(linkedTarget(catalogDetail).target, {
    sourceKind: owner.sourceKind, repoRoot, indexRevision: 17, sessionId: child.id, layer: 'main',
  });
  const settle = await detailAt(2);
  assert.equal(eventAt(2).subtype, 'user/message');
  assert.equal(settle.title, '后台子代理本次执行已结束');
  assert.ok(collaboration(settle).fields.some(entry => entry.key === '执行结束原因' && entry.value === 'max-tokens'));
  assert.deepEqual(linkedTarget(settle), linkedTarget(catalogDetail));
  assert.match(settle.timelineSections.find(section => section.type === 'markdown').html, /recorded closing message/);
  assert.deepEqual(settle.rawRefs, [eventAt(2).rawRefs[0]]);
  assert.equal(linkedTarget(await detailAt(3)).target.sessionId, child.id);
  assert.equal(linkedTarget(await detailAt(4)), undefined);
  assert.equal(linkedTarget(await detailAt(5)), undefined);
  assert.equal(collaboration(await detailAt(6)), undefined);
  assert.equal(linkedTarget(await detailAt(7)), undefined);
  assert.equal(collaboration(await detailAt(8)), undefined);
  assert.equal(linkedTarget(await detailAt(9)), undefined);
  assert.equal(collaboration(await detailAt(10)), undefined);
});
