'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const codex = require('../src/codex');
const { materializeSessionForIndex } = require('../src/source-adapters');
const { disposeIndexResources } = require('../src/index-resources');
const { runHistoryCli } = require('../src/history-cli');
const { startHistoryServer } = require('../src/history-server');
const {
  CODEX_DELIVERY_COMPLETE_MARKER,
  CODEX_DELIVERY_CONFIRMED_TEXT,
  CODEX_DELIVERY_INCOMPLETE_PREFIX,
  CODEX_DELIVERY_PARTIAL_TEXT,
  CODEX_DELIVERY_UNAVAILABLE_TEXT,
  compactDeliveredAssistantMessage,
  deliveredAssistantMessageFromRecord,
  isReusableDeliveredAssistantMessage,
} = require('../src/codex-delivered-message');

const SESSION_ID = 'aaaaaaaa-0172-4172-8172-aaaaaaaaaaaa';
const TURN_ID = 'turn-delivery-0172';
const REVISION = {
  id: 'retained_item007',
  id_allocation: { prefix: 'retained', salt: 'item', ordinal: 25, value: 7 },
};

const response = (payload, metadata) => ({
  type: 'response_item',
  payload,
  ...(metadata ? { metadata } : {}),
});
const event = (payload) => ({ type: 'event_msg', payload });
const typedAssistant = (id, text) => event({
  type: 'item_completed',
  thread_id: SESSION_ID,
  turn_id: TURN_ID,
  item: { type: 'AgentMessage', id, content: [{ type: 'Text', text }], phase: 'final_answer' },
});
const assistantResponse = (id, text, metadata = {}) => response({
  type: 'message',
  id,
  role: 'assistant',
  content: [{ type: 'output_text', text }],
  internal_chat_message_metadata_passthrough: { turn_id: TURN_ID },
}, metadata);
const deliveryMetadata = (marker, acceptanceOrder, retainedSource) => ({
  user_input_order: acceptanceOrder,
  delivered_assistant_message: marker,
  ...(retainedSource ? { retained_source: retainedSource } : {}),
});

function retainedSource({ complete, revision, role = 'assistant' } = {}) {
  return {
    id: { message_id: complete ? 'delivered-complete' : 'delivered-incomplete', turn_id: TURN_ID, role },
    ...(revision === undefined ? {} : { revision }),
    complete,
  };
}

function deliveryRecord({ complete, body, excerpt = '', withSource = false } = {}) {
  const id = complete ? 'delivered-complete' : 'delivered-incomplete';
  const marker = complete
    ? CODEX_DELIVERY_COMPLETE_MARKER
    : CODEX_DELIVERY_INCOMPLETE_PREFIX + excerpt;
  return assistantResponse(id, body, deliveryMetadata(marker, complete ? 7 : 8,
    withSource ? retainedSource({ complete, revision: REVISION }) : undefined));
}

async function fixture(t) {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-delivered-message-'));
  const repoRoot = path.join(codexHome, 'repo');
  await fs.mkdir(repoRoot);
  await fs.mkdir(path.join(codexHome, 'sessions'));
  const completeBody = 'DELIVERED_COMPLETE_BODY';
  const excerpt = 'DELIVERED_INCOMPLETE_EXCERPT';
  const rows = [
    { type: 'session_meta', payload: { id: SESSION_ID, cwd: repoRoot, history_mode: 'paginated', cli_version: '0.172.0' } },
    event({ type: 'task_started', turn_id: TURN_ID }),
    assistantResponse('ordinary-assistant', 'ORDINARY_ASSISTANT_BODY'),
    typedAssistant('ordinary-assistant', 'ORDINARY_ASSISTANT_BODY'),
    deliveryRecord({ complete: true, body: completeBody, withSource: true }),
    typedAssistant('delivered-complete', completeBody),
    deliveryRecord({ complete: false, body: CODEX_DELIVERY_UNAVAILABLE_TEXT, excerpt, withSource: true }),
  ].map((row, index) => ({
    timestamp: new Date(Date.parse('2026-11-01T00:00:00Z') + index * 1000).toISOString(),
    ...row,
  }));
  const file = path.join(codexHome, 'sessions', `rollout-${SESSION_ID}.jsonl`);
  await fs.writeFile(file, rows.map(JSON.stringify).join('\n') + '\n', 'utf8');
  t.after(async () => fs.rm(codexHome, { recursive: true, force: true }));
  return {
    records: rows,
    options: { codexHome, repoRoot },
    completeBody,
    excerpt,
  };
}

function mainEvents(session) {
  return session.logicalEvents.filter((candidate) => candidate.layer === 'main');
}

async function sessionFor(index, sourceBacked) {
  const indexed = index.sessionsById.get(SESSION_ID);
  assert.ok(indexed);
  return sourceBacked ? materializeSessionForIndex(index, indexed) : indexed;
}

async function cli(server, args) {
  let output = '';
  const code = await runHistoryCli(
    [...args, '--endpoint', server.endpoint, '--presentation', 'full'],
    { stdout: { write(text) { output += text; } } },
  );
  assert.equal(code, 0, output);
  return JSON.parse(output);
}

test('delivery markers are strict, revisions are bounded, and unknown revisions do not erase the body', () => {
  const complete = deliveryRecord({ complete: true, body: 'confirmed body', withSource: true });
  const parsed = deliveredAssistantMessageFromRecord(complete);
  assert.deepEqual(parsed, { complete: true, excerpt: '', turnId: TURN_ID });
  assert.deepEqual(complete.metadata.retained_source.revision, REVISION);
  assert.equal(complete.metadata.retained_source.id.role, 'assistant');

  const completeWithFallbackBody = deliveryRecord({
    complete: true,
    body: CODEX_DELIVERY_UNAVAILABLE_TEXT,
  });
  assert.equal(deliveredAssistantMessageFromRecord(completeWithFallbackBody).complete, true);

  const legacyRevision = deliveryRecord({ complete: true, body: 'legacy body' });
  legacyRevision.metadata.retained_source = retainedSource({ complete: true, revision: 'legacy-call-id' });
  assert.equal(deliveredAssistantMessageFromRecord(legacyRevision).complete, true);
  assert.equal(legacyRevision.metadata.retained_source.revision, 'legacy-call-id');

  const absentRevision = deliveryRecord({ complete: true, body: 'body without revision' });
  absentRevision.metadata.retained_source = retainedSource({ complete: true, revision: undefined });
  const absent = deliveredAssistantMessageFromRecord(absentRevision);
  assert.equal(absent.complete, true);
  assert.equal(Object.hasOwn(absentRevision.metadata.retained_source, 'revision'), false);

  const nullRevision = deliveryRecord({ complete: true, body: 'body with null revision' });
  nullRevision.metadata.retained_source = null;
  assert.equal(deliveredAssistantMessageFromRecord(nullRevision).complete, true);

  const unknownRevision = deliveryRecord({ complete: true, body: 'body with unknown revision' });
  unknownRevision.metadata.retained_source = retainedSource({ complete: true, revision: { future: 'opaque' } });
  const unknown = deliveredAssistantMessageFromRecord(unknownRevision);
  assert.equal(unknown.complete, true);
  assert.deepEqual(unknownRevision.metadata.retained_source.revision, { future: 'opaque' });
  assert.equal(unknownRevision.payload.content[0].text, 'body with unknown revision');
  const compact = compactDeliveredAssistantMessage(unknown);
  assert.deepEqual(compact, { complete: true, excerpt: '' });
  assert.equal(isReusableDeliveredAssistantMessage(compact), true);
  assert.equal(Object.hasOwn(compact, 'marker'), false);

  const badOwner = deliveryRecord({ complete: true, body: 'body with bad owner' });
  badOwner.metadata.retained_source = retainedSource({ complete: true, role: 'user' });
  assert.equal(deliveredAssistantMessageFromRecord(badOwner), null);

  const badPlaceholder = deliveryRecord({ complete: false, body: 'not the unavailable placeholder', excerpt: 'e' });
  assert.equal(deliveredAssistantMessageFromRecord(badPlaceholder), null);

  const sanitizedExcerpt = deliveryRecord({
    complete: false,
    body: CODEX_DELIVERY_UNAVAILABLE_TEXT,
    excerpt: `data:image/png;base64,${'x'.repeat(8_000)}`,
  });
  const sanitized = deliveredAssistantMessageFromRecord(sanitizedExcerpt);
  assert.ok(sanitized.excerpt.length <= 4_096);
  assert.equal(sanitized.excerpt.includes('data:image/'), false);
  const bounded = deliveredAssistantMessageFromRecord(deliveryRecord({
    complete: false,
    body: CODEX_DELIVERY_UNAVAILABLE_TEXT,
    excerpt: 'x'.repeat(8_000),
  }));
  assert.equal(bounded.excerpt.length, 4_096);
});

test('0.172 delivered assistant messages stay ordinary, pair mirrors, preserve Raw, and surface in History', async (t) => {
  const f = await fixture(t);
  const indexes = [];
  t.after(async () => {
    for (const index of indexes.reverse()) await disposeIndexResources(index);
  });

  for (const [name, build, sourceBacked] of [
    ['resident', codex.__testOnly.buildUncompactedIndexForDetailTests, false],
    ['compact', codex.buildIndex, false],
    ['source-backed', codex.buildSourceBackedIndex, true],
  ]) {
    const index = await build(f.options);
    indexes.push(index);
    const session = await sessionFor(index, sourceBacked);
    const main = mainEvents(session);
    const ordinary = main.find((candidate) => candidate.searchText.includes('ORDINARY_ASSISTANT_BODY'));
    const complete = main.find((candidate) => candidate.searchText.includes(f.completeBody));
    const incomplete = main.find((candidate) => candidate.deliveredAssistantMessage?.complete === false);
    assert.ok(ordinary, `${name}: ordinary assistant mirror`);
    assert.ok(complete, `${name}: complete delivery`);
    assert.ok(incomplete, `${name}: incomplete delivery`);
    assert.equal(main.filter((candidate) => candidate.kind === 'assistant_message').length, 3);
    assert.equal(ordinary.label, 'Assistant message');
    assert.equal(ordinary.deliveredAssistantMessage, undefined);
    assert.equal(ordinary.rawRefs.length, 2, `${name}: ordinary pair remains one event`);
    assert.equal(complete.rawRefs.length, 2, `${name}: delivery pair remains one event`);
    assert.deepEqual(complete.deliveredAssistantMessage, {
      complete: true,
      excerpt: '',
    });
    assert.equal(incomplete.deliveredAssistantMessage.excerpt, f.excerpt);
    assert.equal(incomplete.status, '');
    assert.equal(incomplete.severity, 'normal');
    assert.equal((incomplete.tags || []).includes('delivered'), false);

    for (const raw of session.rawEvents) {
      const exact = await codex.readIndexedCodexRawRecord(index, session, raw);
      assert.deepEqual(exact.parsed, f.records[raw.source.line - 1], `${name}: Raw line ${raw.source.line}`);
    }
    const incompleteRaw = session.rawEvents.find((raw) => raw.source.line === 7);
    assert.equal(incompleteRaw.messageText, CODEX_DELIVERY_UNAVAILABLE_TEXT);
    assert.equal(incompleteRaw.preview, CODEX_DELIVERY_UNAVAILABLE_TEXT);
    assert.ok(incompleteRaw.searchText.includes(CODEX_DELIVERY_UNAVAILABLE_TEXT));
    assert.ok(incompleteRaw.searchText.includes(f.excerpt));

    const enComplete = await codex.buildHydratedEventDetail(index, session, complete.id, 'main', { locale: 'en' });
    assert.equal(enComplete.title, 'Assistant messaged the user');
    assert.ok(enComplete.inspectorSections.some((section) => section.title === 'Delivery status'
      && section.text === CODEX_DELIVERY_CONFIRMED_TEXT));
    const zhComplete = await codex.buildHydratedEventDetail(index, session, complete.id, 'main', { locale: 'zh-CN' });
    assert.equal(zhComplete.title, '助手发给用户的消息');
    assert.ok(zhComplete.inspectorSections.some((section) => section.title === '交付状态'
      && section.text === '主机已确认发送此消息。'), JSON.stringify(zhComplete.inspectorSections));

    const enIncomplete = await codex.buildHydratedEventDetail(index, session, incomplete.id, 'main', { locale: 'en' });
    assert.equal(enIncomplete.timelineSections.some((section) => JSON.stringify(section)
      .includes(CODEX_DELIVERY_UNAVAILABLE_TEXT)), false);
    assert.ok(enIncomplete.timelineSections.some((section) => section.title === 'Delivered excerpt'
      && JSON.stringify(section).includes(f.excerpt)));
    assert.ok(enIncomplete.inspectorSections.some((section) => section.title === 'Delivery status'
      && section.text === CODEX_DELIVERY_PARTIAL_TEXT));
    assert.equal(enIncomplete.inspectorSections.some((section) => section.title === 'Delivered excerpt'), false);
    const zhIncomplete = await codex.buildHydratedEventDetail(index, session, incomplete.id, 'main', { locale: 'zh-CN' });
    assert.ok(zhIncomplete.inspectorSections.some((section) => section.title === '交付状态'
      && section.text === '已确认发送，仅保留节选。'));
    assert.ok(zhIncomplete.timelineSections.some((section) => section.title === '交付摘录'
      && JSON.stringify(section).includes(f.excerpt)));

    assert.equal(codex.query.getTimeline(index, session, { layer: 'main', q: f.completeBody }).searchEventCount, 1);
    const excerptSearch = codex.query.getTimeline(index, session, { layer: 'main', q: f.excerpt });
    assert.equal(excerptSearch.searchEventCount, 1);
    const marked = excerptSearch.events.filter(event => event.presentationFacts?.hasDeliveredExcerpt);
    assert.deepEqual(marked.map(event => [event.id, event.preview]), [[incomplete.id, incomplete.preview]]);
    assert.equal(codex.query.getTimeline(index, session, { layer: 'main', q: '节选' }).searchEventCount, 0);
    assert.equal(codex.query.getTimeline(index, session, { layer: 'main', q: CODEX_DELIVERY_UNAVAILABLE_TEXT }).searchEventCount, 0);
    assert.equal(codex.query.getTimeline(index, session, { layer: 'raw', q: CODEX_DELIVERY_UNAVAILABLE_TEXT }).searchEventCount, 1);
    assert.equal(codex.query.getTimeline(index, session, { layer: 'main', q: CODEX_DELIVERY_COMPLETE_MARKER }).searchEventCount, 0);
  }

  const cold = await codex.buildSourceBackedIndex(f.options);
  indexes.push(cold);
  const warm = await codex.buildSourceBackedIndex({ ...f.options, previousIndex: cold });
  indexes.push(warm);
  assert.equal(warm.totals.reusedFileCount, 1);
  const warmSession = await sessionFor(warm, true);
  const warmIncomplete = mainEvents(warmSession).find((candidate) => candidate.deliveredAssistantMessage?.complete === false);
  assert.deepEqual(warmIncomplete.deliveredAssistantMessage, { complete: false, excerpt: f.excerpt });

  const server = await startHistoryServer({
    repo: f.options.repoRoot,
    source: 'codex',
    codexHome: f.options.codexHome,
    port: 0,
  });
  t.after(() => server.close());
  const completeHits = await cli(server, ['search', '--query', f.completeBody, '--layer', 'main']);
  const excerptHits = await cli(server, ['search', '--query', f.excerpt, '--layer', 'main']);
  const markerHits = await cli(server, ['search', '--query', CODEX_DELIVERY_COMPLETE_MARKER, '--layer', 'main']);
  assert.equal(completeHits.items.length, 1);
  assert.equal(excerptHits.items.length, 1);
  assert.equal(markerHits.items.length, 0);
  const read = await cli(server, ['read', '--ref', completeHits.items[0].ref, '--parts', 'message']);
  assert.equal(read.items.length, 1);
  assert.match(JSON.stringify(read.items[0]), /DELIVERED_COMPLETE_BODY/);
  const partialRead = await cli(server, [
    'read', '--ref', excerptHits.items[0].ref, '--parts', 'message', '--text-format', 'text',
  ]);
  assert.equal(partialRead.items.length, 1);
  assert.equal(partialRead.items[0].parts.length, 1);
  assert.equal(partialRead.items[0].parts[0].available, true);
  assert.match(partialRead.items[0].parts[0].text, new RegExp(f.excerpt));
});

test('complete delivered bodies keep literal proposed-plan wrappers in Main and History', async (t) => {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-delivered-plan-'));
  const repoRoot = path.join(codexHome, 'repo');
  await fs.mkdir(repoRoot);
  await fs.mkdir(path.join(codexHome, 'sessions'));
  t.after(async () => fs.rm(codexHome, { recursive: true, force: true }));

  const sessionId = 'cccccccc-0172-4172-8172-cccccccccccc';
  const turnId = 'turn-delivery-plan-0172';
  const delivered = (messageId, body, order) => assistantResponse(messageId, body, {
    user_input_order: order,
    delivered_assistant_message: CODEX_DELIVERY_COMPLETE_MARKER,
  });
  const standaloneBody = '<proposed_plan>STANDALONE_PLAN_DELIVERY</proposed_plan>';
  const adjacentBody = '<proposed_plan>ADJACENT_PLAN_DELIVERY</proposed_plan>';
  const rows = [
    { type: 'session_meta', payload: { id: sessionId, cwd: repoRoot, history_mode: 'paginated', cli_version: '0.172.0' } },
    event({ type: 'task_started', turn_id: turnId }),
    delivered('delivered-standalone', standaloneBody, 1),
    event({
      type: 'item_completed',
      thread_id: sessionId,
      turn_id: turnId,
      item: { type: 'Plan', id: 'ordinary-plan', text: 'ORDINARY_PLAN_BODY' },
    }),
    delivered('delivered-adjacent', adjacentBody, 2),
  ].map((row, index) => ({
    timestamp: new Date(Date.parse('2026-11-01T00:00:00Z') + index * 1000).toISOString(),
    ...row,
  }));
  const file = path.join(codexHome, 'sessions', `rollout-${sessionId}.jsonl`);
  await fs.writeFile(file, rows.map(JSON.stringify).join('\n') + '\n', 'utf8');

  const index = await codex.buildSourceBackedIndex({ repoRoot, codexHome });
  t.after(() => disposeIndexResources(index));
  const session = await materializeSessionForIndex(index, index.sessionsById.get(sessionId));
  const main = session.logicalEvents.filter((candidate) => candidate.layer === 'main');
  const deliveries = main.filter((candidate) => candidate.deliveredAssistantMessage?.complete === true);
  assert.equal(deliveries.length, 2);
  assert.ok(deliveries.every((candidate) => candidate.kind === 'assistant_message'));
  assert.equal(main.filter((candidate) => candidate.kind === 'proposed_plan').length, 1);
  assert.equal(main.find((candidate) => candidate.kind === 'proposed_plan').searchText, 'ORDINARY_PLAN_BODY');

  for (const [body, token] of [
    [standaloneBody, 'STANDALONE_PLAN_DELIVERY'],
    [adjacentBody, 'ADJACENT_PLAN_DELIVERY'],
  ]) {
    const owner = deliveries.find((candidate) => candidate.searchText === body);
    assert.ok(owner, `delivered owner for ${token}`);
    const detail = await codex.buildHydratedEventDetail(index, session, owner.id, 'main', { locale: 'en' });
    assert.ok(detail.timelineSections.some((section) => JSON.stringify(section).includes(token)));
  }

  const server = await startHistoryServer({ repo: repoRoot, source: 'codex', codexHome, port: 0 });
  t.after(() => server.close());
  for (const token of ['STANDALONE_PLAN_DELIVERY', 'ADJACENT_PLAN_DELIVERY']) {
    const hits = await cli(server, ['search', '--query', token, '--layer', 'main']);
    assert.equal(hits.items.length, 1);
    const read = await cli(server, [
      'read', '--ref', hits.items[0].ref, '--parts', 'message', '--text-format', 'text',
    ]);
    assert.equal(read.items.length, 1);
    assert.equal(read.items[0].parts.length, 1);
    assert.equal(read.items[0].parts[0].available, true);
    assert.match(read.items[0].parts[0].text, new RegExp(token));
  }
});
