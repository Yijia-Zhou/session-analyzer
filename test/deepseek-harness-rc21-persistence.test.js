'use strict';

// Synthetic DSH 0.2.1-rc.2 (687f282e8625c6b8d11ff58211a90524be2e4317) shapes:
// packages/jobs/jobs/src/types.ts; session/working-directory/src/index.ts;
// api/session-controller/src/types.ts and tests/remote-access.host.spec.ts;
// subagent/subagent/src/catalog.ts; experimental/translator/src/types.ts.
// These fixtures contain no real transcript, external access, or model calls.
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const i18n = require('../src/shared/i18n');
const { zstdCompressSync } = require('node:zlib');
const { buildDeepSeekIndex, deepSeekAdapter, readDeepSeekRawRecord } = require('../src/deepseek-harness');
const { materializeSessionForIndex, validateIndexOwnershipForCommit, buildEventDetailForSession } = require('../src/source-adapters');

const row = (type, seq, data, extras = {}) => ({ type, seq, time: 1000 + seq, data, ...extras });
const message = (seq, source, text) => row('user/message', seq, {
  id: `u${seq}`, role: 'user', source, content: [{ type: 'text', text }],
}, { surfaceOp: 'append' });

async function fixture(t, records, compressed) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-dsh-rc21-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'workspace');
  const sourceHome = path.join(root, 'sessions');
  const directory = path.join(sourceHome, 'project', 'synthetic');
  await fsp.mkdir(repoRoot, { recursive: true });
  await fsp.mkdir(directory, { recursive: true });
  const header = { type: 'session', version: 4, id: 'synthetic', createdAt: 1, cwd: repoRoot, isSeeded: false, delegationDepth: 0 };
  const rows = [header, ...records];
  const lines = rows.map(record => JSON.stringify(record) + '\n');
  const file = path.join(directory, `session.v4.jsonl${compressed ? '.zstd' : ''}`);
  await fsp.writeFile(file, compressed ? Buffer.concat(lines.map(line => zstdCompressSync(Buffer.from(line)))) : lines.join(''));
  const index = await buildDeepSeekIndex({ sourceHome, repoRoot });
  await validateIndexOwnershipForCommit(index);
  assert.equal(index.sourceDiagnostics.totalCount, 0, JSON.stringify(index.sourceDiagnostics));
  assert.equal(index.sessions.length, 1);
  const indexed = index.sessions[0];
  const session = await materializeSessionForIndex(index, indexed);
  assert.deepEqual(indexed.counts, session.counts);
  assert.equal(indexed.rawEventCount, rows.length);
  assert.equal(session.rawEvents.length, rows.length);
  assert.equal(indexed.logicalEventCount, session.logicalEvents.length);
  for (const [ordinal, record] of rows.entries()) {
    const raw = session.rawEvents[ordinal];
    assert.equal(raw.sourceLocator.recordOrdinal, ordinal);
    if (ordinal) assert.equal(raw.sourceLocator.seq, record.seq);
    assert.equal((await readDeepSeekRawRecord(index, session, raw)).raw, JSON.stringify(record));
  }
  return { index, indexed, session, repoRoot };
}

for (const compressed of [false, true]) {
  test(`0.2.1 rc.2 job and working-directory events are known Protocol without inferred execution (compressed=${compressed})`, async t => {
    const job = {
      jobId: 'bash:00000000-0000-4000-8000-000000000001', owner: 'synthetic',
      kind: 'bash', label: 'Synthetic background operation', startedAt: 1000,
      toolCall: { callId: 'nested-call', rootCallId: 'root-call' },
    };
    const rows = [
      row('job/registered', 0, job),
      row('job/settled', 1, { ...job, finishedAt: 1001, status: 'failed', cause: 'producer', producerReported: true, detail: 'exit code: 7' }),
      row('job/registered', 2, { ...job, jobId: 'bash:00000000-0000-4000-8000-000000000002', startedAt: 1002 }),
      row('working-directory/change', 3, { cwd: '/synthetic/other-project' }),
      message(4, { kind: 'working-directory' }, 'The working directory changed to /synthetic/other-project.'),
    ];
    const { index, indexed, session, repoRoot } = await fixture(t, rows, compressed);
    assert.equal(indexed.projectAssociation, repoRoot);
    assert.equal(session.projectAssociation, repoRoot);
    assert.deepEqual(session.cwdSet, [repoRoot]);
    assert.equal(session.counts.userMessages, 0);
    assert.equal(deepSeekAdapter.query.getTimeline(index, session, { layer: 'main' }).events.length, 0);
    for (const [seq, expected] of rows.entries()) {
      const event = session.logicalEvents.find(item => item.rawRefs.some(ref => ref.sourceLocator.seq === seq));
      assert.ok(event);
      assert.equal(event.layer, 'protocol');
      assert.equal(event.subtype, expected.type);
      assert.equal(event.severity, 'normal');
      assert.deepEqual(event.rawRefs.map(ref => ref.rawId), [session.rawEvents[seq + 1].rawId]);
      const detail = await buildEventDetailForSession(index, session, event.id, 'protocol');
      assert.deepEqual(detail.rawRefs, event.rawRefs);
    }
  });

  // DSH 0.3.0-rc.5 (42235f12), working-directory and latest-reminder writers.
  test(`rc.5 workspace hosts and reminder snapshots keep Protocol ownership (compressed=${compressed})`, async t => {
    const text = '2026-12-24 Thursday Linux zh-CN';
    const reminder = { kind: 'latest-reminder', form: 'snapshot', sections: [{ name: 'latest-reminder', text }] };
    const rows = [
      row('workspace-root/change', 0, { cwd: '/local', host: { id: 'remote-host', cwd: '/remote/work' } }),
      message(1, reminder, `<system-reminder>\n${text}\n</system-reminder>`),
    ];
    const { index, session, repoRoot } = await fixture(t, rows, compressed);
    assert.deepEqual(session.cwdSet, [repoRoot]);
    assert.equal(session.counts.userMessages, 0);
    assert.equal(session.counts.protocol, 2);
    const [workspace, context] = session.logicalEvents;
    assert.equal(context.subtype, 'user/message');
    assert.match(context.preview, /Thursday/);
    const detail = await buildEventDetailForSession(index, session, workspace.id, 'protocol');
    assert.deepEqual(Object.fromEntries(detail.timelineSections.flatMap(section => section.entries || [])
      .map(({ key, value }) => [key, value])), {
      'Local workspace directory': '/local', 'Tool environment': 'remote-host', 'Environment directory': '/remote/work',
    });
    for (const q of ['remote-host', '/remote/work', 'Thursday']) {
      const result = await deepSeekAdapter.query.filterSessions(index, { layer: 'protocol', q });
      assert.equal(result.matchingEventTotal, 1, q);
    }
  });

  test(`mixed RC and Alpha Protocol records retain exact evidence (compressed=${compressed})`, async t => {
    const rows = [
      row('working-directory/change', 0, { cwd: '/synthetic/rc' }),
      row('plugin:action-cards/decision', 1, { callId: 'proposal-call', action: 'archive', phase: 'dismissed' }, { ignorable: true }),
      message(2, { kind: 'retry', rpcId: 'browser-request', clientTimeZone: 'Asia/Shanghai' }, ''),
      row('workspace-root/change', 3, { cwd: '/synthetic/alpha' }),
      row('workspace-root/change', 4, {
        cwd: '/synthetic/alpha', environment: { id: 'isolated-host', cwd: '/remote/work' },
      }),
      row('action-cards/decision', 5, { cardId: 'assistant-answer-id', action: 'archive', phase: 'dismissed' }),
      row('team/mode', 6, { enabled: false }),
      row('team/task', 7, { version: 2, teamId: 'lead', task: {
        id: 'task-1', revision: 3, subject: 'Review changes', description: '', status: 'in_progress',
        ownerId: 'child', ownerName: 'reviewer', blockedBy: ['task-2'], writeScopes: ['docs'],
      } }),
      message(8, { kind: 'session-auto-resume' }, ''),
      row('system/message', 9, { message: {
        role: 'system', id: 'legacy-prompt', source: { kind: 'system-prompt' },
        content: [{ type: 'text', text: 'Whole system' }, { type: 'text', text: ' prompt' }],
      } }, { surfaceOp: 'append' }),
      row('system/message', 10, { message: {
        role: 'system', id: 'section-prompt', source: {
          kind: 'system-prompt', complete: true, reset: true, sections: [
            { name: 'workspace', state: 'active', order: 2, contentIndex: 0 },
            { name: 'legacy', state: 'retired', noticeIndex: [1] },
            { name: 'snippet', state: 'active', order: 3, contentIndex: 2 },
            { name: 'next-section', state: 'active', order: 4, contentIndex: 3 },
            { name: 'invalid-block', state: 'active', order: 5, contentIndex: 99 },
          ],
        },
        content: [
          { type: 'text', text: 'Updated workspace instruction' },
          { type: 'text', text: 'Retirement notice' },
          { type: 'text', text: '```text\nExample snippet' },
          { type: 'text', text: '# Independent section' },
        ],
      } }, { surfaceOp: 'append' }),
      row('system/message', 11, { message: {
        role: 'system', id: 'delta-prompt', source: { kind: 'system-prompt', sections: [] }, content: [],
      } }, { surfaceOp: 'append' }),
      message(12, { kind: 'user' }, 'Continue with the review.'),
      row('workspace-root/change', 13, { cwd: '/synthetic/local', environment: { id: 'bad-location', cwd: 'relative' } }),
      row('plugin:unknown/decision', 14, { cardId: 'unrelated', action: 'archive', phase: 'dismissed' }),
      row('plugin:action-cards/decision', 15, { callId: 'missing-envelope', action: 'archive', phase: 'dismissed' }),
    ];
    const { index, session, repoRoot } = await fixture(t, rows, compressed);
    assert.equal(session.projectAssociation, repoRoot);
    assert.deepEqual(session.cwdSet, [repoRoot]);
    assert.equal(session.counts.userMessages, 1);
    const eventAt = seq => session.logicalEvents.find(item => item.rawRefs[0]?.sourceLocator.seq === seq);
    const detailAt = async seq => {
      const event = eventAt(seq);
      const detail = await buildEventDetailForSession(index, session, event.id, 'protocol');
      assert.deepEqual(detail.rawRefs, [event.rawRefs[0]]);
      return detail;
    };
    const fieldsAt = async seq => Object.fromEntries((await detailAt(seq)).timelineSections
      .flatMap(section => section.entries || []).map(({ key, value }) => [key, value]));
    const protocolSeqs = [...rows.keys()].filter(seq => seq !== 12 && seq !== 14);
    assert.ok(protocolSeqs.every(seq => eventAt(seq).layer === 'protocol'
      && eventAt(seq).subtype === rows[seq].type && eventAt(seq).severity === 'normal'));
    assert.equal(eventAt(14).subtype, 'unknown_event');
    assert.equal(eventAt(14).severity, 'warning');
    assert.deepEqual(await fieldsAt(15), {});
    assert.deepEqual(await fieldsAt(0), { 'Working directory': '/synthetic/rc' });
    assert.equal((await fieldsAt(1))['Proposal call ID'], 'proposal-call');
    for (const [seq, en, zh] of [
      [1, 'Action card decision (plugin)', '操作卡片决定（插件）'],
      [5, 'Action card decision (native)', '操作卡片决定（原生）'],
    ]) {
      const event = eventAt(seq);
      assert.equal(event.label, en);
      for (const [locale, label] of [['en-US', en], ['zh-CN', zh]]) {
        assert.equal(i18n.eventKindLabel(event.subtype, locale), label);
        assert.equal(i18n.rawRecordLabel(event.subtype, locale), locale === 'en-US' ? rows[seq].type : zh);
        assert.equal((await buildEventDetailForSession(index, session, event.id, 'protocol', { locale })).title, label);
      }
    }
    assert.equal(eventAt(2).label, 'Manual retry');
    assert.ok((await detailAt(2)).inspectorSections.flatMap(section => section.entries || [])
      .some(entry => entry.key === 'Request ID' && entry.value === 'browser-request'));
    const localizedRetry = await buildEventDetailForSession(index, session, eventAt(2).id, 'protocol', { locale: 'zh-CN' });
    assert.equal(localizedRetry.title, '手动重试');
    assert.match(localizedRetry.timelineSections[0].text, /重试当前会话/);
    assert.deepEqual(await fieldsAt(3), { 'Local workspace directory': '/synthetic/alpha', 'Tool environment': 'Local' });
    assert.deepEqual(await fieldsAt(4), {
      'Local workspace directory': '/synthetic/alpha', 'Tool environment': 'isolated-host',
      'Environment directory': '/remote/work',
    });
    assert.equal((await fieldsAt(5))['Card ID'], 'assistant-answer-id');
    assert.equal((await fieldsAt(6)).Mode, 'Disabled');
    for (const [field, value] of Object.entries({ Status: 'in progress', Revision: '3', Owner: 'reviewer' })) {
      assert.equal((await fieldsAt(7))[field], value);
    }
    assert.equal(eventAt(8).label, 'Session auto-resume');
    assert.match((await detailAt(9)).timelineSections[0].html, /Whole system prompt/);
    const reset = await fieldsAt(10);
    assert.equal(reset['Update mode'], 'Reset');
    assert.match(reset.workspace, /Active.*content block 0/);
    assert.match(reset.legacy, /Retired.*notice blocks 1/);
    assert.equal(reset['invalid-block'], undefined);
    const sectionedHtml = (await detailAt(10)).timelineSections[1].html;
    assert.match(sectionedHtml, /<p>Updated workspace instruction<\/p>\s*<p>Retirement notice<\/p>/);
    assert.match(sectionedHtml, /Example snippet\s*<\/code><\/pre>\s*<h1>Independent section<\/h1>/);
    assert.equal((await fieldsAt(11))['Update mode'], 'Delta');
    assert.deepEqual(await fieldsAt(13), { 'Local workspace directory': '/synthetic/local' });
  });

  test(`0.2.1 rc.2 optional principal preserves human classification and exact source (compressed=${compressed})`, async t => {
    const principal = { kind: 'test-guest', guest: 'synthetic-caller' };
    const guest = message(3, { kind: 'user', rpcId: 'guest-prompt', principal }, 'Guest prompt needle');
    const rows = [
      message(0, { kind: 'user', rpcId: 'owner-prompt', clientTimeZone: 'Asia/Shanghai' }, 'Owner prompt'),
      row('agent/inbox/spliced', 1, { target: 'next-turn', start: 0, inserted: [guest.data] }),
      row('agent/inbox/spliced', 2, { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
      guest,
      // Deliberate negative: unrelated source metadata cannot promote a runtime message.
      message(4, { kind: 'working-directory', principal }, 'Attribution does not grant human classification'),
    ];
    const { index, indexed, session } = await fixture(t, rows, compressed);
    assert.equal(indexed.counts.userMessages, 2);
    const main = deepSeekAdapter.query.getTimeline(index, session, { layer: 'main' });
    assert.equal(main.events.length, 2);
    assert.ok(main.events.every(event => event.kind === 'user_message' && event.role === 'user'));
    assert.equal(session.rawEvents[4].role, 'user');
    assert.equal(session.logicalEvents[4].layer, 'protocol');
    const delivered = session.logicalEvents.find(event => event.kind === 'user_message' && event.rawRefs.some(ref => ref.sourceLocator.seq === 3));
    assert.ok(delivered.inboxProvenance);
    assert.equal(delivered.inboxProvenance.messageId, guest.data.id);
    const found = await deepSeekAdapter.query.filterSessions(index, { q: 'Guest prompt needle', layer: 'main' });
    assert.equal(found.matchingEventTotal, 1);
    const detail = await buildEventDetailForSession(index, session, session.rawEvents[4].rawId, 'raw');
    assert.deepEqual(detail.timelineSections[0].value.data.source, guest.data.source);
  });

  test(`0.2.1 rc.2 external catalogs and ignorable plugin records retain fallback without fabricated children (compressed=${compressed})`, async t => {
    const rows = [
      row('subagent/catalog', 0, { version: 2, childId: 'external-child', childCreatedAt: 999, mode: 'external', label: 'External execution' }),
      row('plugin:translator/request', 1, { provider: 'google', text: 'Synthetic translation input', sourceLanguage: 'auto', targetLanguage: 'zh', recipe: 'synthetic' }, { ignorable: true }),
      row('plugin:translator/result', 2, { requestSeq: 1, text: '合成翻译结果' }, { ignorable: true }),
    ];
    const { index, session } = await fixture(t, rows, compressed);
    assert.equal(index.sessions.length, 1);
    assert.equal(session.parentSessionId, '');
    assert.equal(session.forkedFromSessionId, '');
    assert.equal(session.primarySessionMetaKind, '');
    assert.equal(deepSeekAdapter.query.getTimeline(index, session, { layer: 'main' }).events.length, 0);
    assert.ok(session.logicalEvents.every(event => event.layer === 'protocol'));
    assert.equal(session.logicalEvents[0].subtype, 'subagent/catalog');
    assert.equal(session.logicalEvents[0].severity, 'normal');
    for (const event of session.logicalEvents.slice(1)) {
      assert.equal(event.subtype, 'unknown_event');
      assert.equal(event.severity, 'warning');
    }
  });
}
