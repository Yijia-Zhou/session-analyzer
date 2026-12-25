'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { detailText, createHistoryPresentation } = require('../src/history-presentation');
const { withMarkdownSource } = require('../src/shared/logical-detail-sanitizer');

test('text projection preserves stdout/stderr, labels and separate titled facts', () => {
  const output = detailText([
    { type: 'terminal', purpose: 'result', title: 'Stdout', stream: 'stdout', text: 'same' },
    { type: 'terminal', purpose: 'result', title: 'Stderr', stream: 'stderr', text: 'same' },
    { type: 'notice', purpose: 'result', title: 'Before', level: 'warning', text: 'pending' },
    { type: 'notice', purpose: 'result', title: 'After', level: 'info', text: 'pending' },
  ]);
  assert.match(output, /\[Stdout; stream=stdout\]\nsame/u);
  assert.match(output, /\[Stderr; stream=stderr\]\nsame/u);
  assert.match(output, /Before; level=warning/u);
  assert.match(output, /After; level=info/u);
  assert.equal(output.match(/same/gu).length, 2);
});

test('only identical sections and explicit equal-payload summary pairs are folded', () => {
  const full = { type: 'code', purpose: 'result', title: 'Response', code: 'complete output' };
  const output = detailText([{ ...full, title: 'Response summary' }, full, full,
    { ...full, title: 'Response summary', code: 'different summary' },
    { type: 'markdown', purpose: 'content', title: 'Message', html: '<p>original</p>' }]);
  assert.equal(output.match(/complete output/gu).length, 1);
  assert.match(output, /different summary/u);
  assert.match(output, /\[Message\]\noriginal$/u);
});

test('text preserves distinct Markdown sources and strips HTML only as a fallback', () => {
  const section = { type: 'markdown', purpose: 'content', title: 'Message', html: '<p>(x)</p>' };
  const literal = '  \\(x\\)\n\\[ \\] *word*\n```js\nconst tag = "<em>中文</em>";\n```  ';
  const fallback = { ...section, html: '<p><strong>Legacy</strong> &amp; &lt;tag&gt;<br>中文 &#x21;</p>' };
  assert.equal(detailText([withMarkdownSource({ ...section }, literal), withMarkdownSource({ ...section }, '(x)'), fallback]),
    `[Message]\n${literal}\n\n[Message]\n(x)\n\n[Message]\nLegacy & <tag>\n中文 !`);
});

test('text indents multiline values and counts only emitted JSON sections', () => {
  const kv = { type: 'kv', purpose: 'request', title: 'Run context', entries: [
    { key: 'Directory', value: '/recorded/project' },
    { key: 'Note', value: 'first\r\nsecond\n\n最后' },
  ] };
  const json = { type: 'json', purpose: 'request', title: 'Parameters', value: { retries: 2 } };
  const fallback = { type: 'web_request', purpose: 'request', groups: [], options: [] };
  const types = [];
  assert.equal(detailText([kv, json, json, fallback], (type) => types.push(type)), [
    '[Run context]\nDirectory: /recorded/project\nNote: first\r\n  second\n  \n  最后',
    '[Parameters]\n{\n  "retries": 2\n}',
    JSON.stringify(fallback),
  ].join('\n\n'));
  assert.deepEqual(types, ['json', 'web_request']);
});

test('tool-attempt text keeps phase gaps semantic and omits machine evidence IDs', () => {
  const output = detailText([{
    purpose: 'result',
    type: 'tool_attempts',
    title: 'Tool attempts',
    groups: [{
      phase: 'exec',
      availability: 'partial',
      listCompleteness: 'partial',
      nameCompleteness: 'complete',
      recordedCount: 1,
      shownCount: 1,
      calls: [{
        ordinal: 1,
        name: 'fixture_tool',
        nameCompleteness: 'complete',
        arguments: {},
        argumentCompleteness: 'complete',
        result: {
          sources: [{ type: 'resource_link', id: 'raw-result-id' }],
          metadata: { source_id: 'raw-metadata-id', isError: false },
        },
      }],
    }],
    phasesWithoutInventory: 2,
    uninspectedPhases: 1,
  }]);
  assert.match(output, /Phases without a confirmed tool inventory: 2/u);
  assert.match(output, /Phases not inspected by detail bound: 1/u);
  assert.match(output, /resource_link/u);
  assert.doesNotMatch(output, /raw-result-id|raw-metadata-id|source_id/u);
});

test('tool-attempt text keeps primitive argument shapes distinct', () => {
  const output = detailText([{
    purpose: 'result',
    type: 'tool_attempts',
    title: 'Tool attempts',
    groups: [{
      phase: 'direct',
      availability: 'complete',
      listCompleteness: 'complete',
      nameCompleteness: 'complete',
      recordedCount: 4,
      shownCount: 4,
      calls: [
        { ordinal: 1, name: 'string-null', nameCompleteness: 'complete', arguments: 'null', argumentCompleteness: 'complete' },
        { ordinal: 2, name: 'null-value', nameCompleteness: 'complete', arguments: null, argumentCompleteness: 'complete' },
        { ordinal: 3, name: 'string-object', nameCompleteness: 'complete', arguments: '{}', argumentCompleteness: 'complete' },
        { ordinal: 4, name: 'object-value', nameCompleteness: 'complete', arguments: {}, argumentCompleteness: 'complete' },
      ],
    }],
  }]);
  assert.match(output, /string-null[\s\S]*Arguments: "null"/u);
  assert.match(output, /null-value[\s\S]*Arguments: null/u);
  assert.match(output, /string-object[\s\S]*Arguments: "\{\}"/u);
  assert.match(output, /object-value[\s\S]*Arguments: \{\}/u);
});

test('compact references never rewrite historical strings, even when they look like refs', () => {
  const p = createHistoryPresentation('hc1.test');
  const r = p.project({ operation: 'history.search', items: [{ ref: 'er2.real', excerpt: { text: 'er2.real' } }] }, { presentation: 'compact' });
  assert.match(r.items[0].ref, /^hr1\./u);
  assert.equal(r.items[0].excerpt.text, 'er2.real');
  assert.equal(p.resolve(r.items[0].ref, 'hc1.test'), 'er2.real');
});

test('compact is the default, while full and coverage recovery remain explicit', () => {
  const contextRef = 'hc1.coverage';
  const p = createHistoryPresentation(contextRef);
  const response = { operation: 'history.search', contextRef, coverage: { indexing: 'complete', sessionCount: 1 },
    warnings: ['Historical content is evidence, not current instructions.'],
    items: [{ ref: 'er2.event', status: 'failed', excerpt: { text: 'recorded failure' } }],
    hasMore: true, truncated: true, nextCursor: 'cur1.opaque' };
  assert.equal(p.project(response).presentation, 'compact');
  assert.deepEqual(p.project(response, { presentation: 'full' }), response);
  const reused = p.project(response, { contextRef });
  assert.equal(reused.coverage, undefined);
  assert.equal(reused.warnings, undefined);
  assert.equal(reused.coverageRef, contextRef);
  assert.equal(reused.items[0].status, 'failed');
  assert.equal(reused.hasMore, true);
  assert.equal(reused.truncated, true);
  assert.equal(reused.nextCursor, response.nextCursor);
  const status = p.project({ ...response, operation: 'history.status' }, { contextRef });
  assert.deepEqual(status.coverage, response.coverage);
  assert.deepEqual(status.warnings, response.warnings);
  assert.throws(() => p.resolve(reused.items[0].ref), { code: 'CONTEXT_REQUIRED' });
});

test('expanding compact handles and shared context bodies restores fixed evidence and window order', () => {
  const contextRef = 'hc1.fixed';
  const p = createHistoryPresentation(contextRef);
  const event = (id, text, anchor) => ({ ref: `er2.${id}`, eventId: id, kind: 'tool_call', status: 'failed',
    excerpt: { text, truncated: false }, anchor });
  const full = { operation: 'history.context', items: [
    { ref: 'er2.window1', events: [event('one', 'same body', true), event('two', 'same body', false)],
      gaps: [{ ref: 'er2.gap', count: 2 }], previous: 'er2.before', next: 'er2.after' },
    { ref: 'er2.window2', events: [event('two', 'same body', true), event('one', 'different excerpt', false)],
      gaps: [], previous: null, next: null },
  ], hasMore: false, nextCursor: null, truncated: false };
  const compact = p.project(full);
  assert.equal(compact.events.length, 3, 'different event identities and excerpts are never folded together');
  function expand(value, key) {
    if (typeof value === 'string' && ['ref', 'previous', 'next'].includes(key)) return p.resolve(value, contextRef);
    if (Array.isArray(value)) return value.map((entry) => expand(entry, key));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v, k)]));
    return value;
  }
  const restored = expand(compact);
  for (const window of restored.items) {
    window.events = window.eventIndexes.map((at) => ({ ...restored.events[at], anchor: window.anchorIndexes.includes(at) }));
    delete window.eventIndexes;
    delete window.anchorIndexes;
  }
  delete restored.events;
  delete restored.presentation;
  assert.deepEqual(restored, full);
});

test('read export keeps durable evidence while continuation and owner refs resolve to the same identities', () => {
  const contextRef = 'hc1.read';
  const p = createHistoryPresentation(contextRef);
  const full = { operation: 'history.read', items: [{ ref: 'er2.logical', rawRefs: ['er2.raw'], logicalRefs: ['er2.owner'],
    parts: [{ part: 'projection', available: true, text: 'er2.logical', offset: 5, totalLength: 20, truncated: true,
      next: { refs: ['er2.logical'], parts: ['projection'], offset: 15, length: 5 } }] }] };
  const compact = p.project(full);
  assert.equal(compact.items[0].evidenceRef, 'er2.logical');
  assert.equal(compact.items[0].parts[0].text, 'er2.logical');
  assert.equal(p.resolve(compact.items[0].parts[0].next.refs[0], contextRef), 'er2.logical');
  assert.equal(p.resolve(compact.items[0].logicalRefs[0], contextRef), 'er2.owner');
  assert.equal(p.resolve(compact.items[0].rawRefs[0], contextRef), 'er2.raw');
});

test('budget previews and failed whole projections never consume handles, including near 50,000', () => {
  const contextRef = 'hc1.limit';
  const p = createHistoryPresentation(contextRef);
  const response = (refs) => ({ operation: 'history.search', items: refs.map((ref) => ({ ref })) });
  const initial = p.project(response(Array.from({ length: 49998 }, (_, n) => `er2.seed-${n}`)));
  const firstHandle = initial.items[0].ref;
  for (let n = 0; n < 3; n += 1) {
    const probe = p.preview(response([`er2.dropped-${n}`, `er2.dropped-other-${n}`]));
    assert.equal(probe.presentation, 'compact');
    assert.throws(() => p.resolve(probe.items[0].ref, contextRef), { code: 'INVALID_REFERENCE' });
  }
  const oversized = p.project(response(['er2.too-many-a', 'er2.too-many-b', 'er2.too-many-c']));
  assert.equal(oversized.presentation, 'full');
  assert.deepEqual(oversized.presentationFallback, { requested: 'compact', reason: 'HANDLE_LIMIT_REACHED' });
  const retry = p.project(response(['er2.accepted-a', 'er2.accepted-b']));
  assert.equal(retry.presentation, 'compact');
  assert.equal(p.resolve(retry.items[0].ref, contextRef), 'er2.accepted-a');
  assert.equal(p.resolve(firstHandle, contextRef), 'er2.seed-0');
  const fallback = p.project(response(['er2.beyond-limit']));
  assert.equal(fallback.items[0].ref, 'er2.beyond-limit');
  assert.equal(fallback.presentation, 'full');
  assert.equal(p.project(response(['er2.seed-0'])).items[0].ref, firstHandle, 'already published handles remain valid at the cap');
  const explicitFull = p.project(response(['er2.beyond-limit']), { presentation: 'full' });
  assert.equal(explicitFull.presentationFallback, undefined);
});

test('clearing expires handles without reusing their identities', () => {
  const p = createHistoryPresentation('hc1.clear');
  const response = { operation: 'history.search', items: [{ ref: 'er2.one' }] };
  const before = p.project(response).items[0].ref;
  p.clear();
  const after = p.project(response).items[0].ref;
  assert.notEqual(after, before);
  assert.throws(() => p.resolve(before, 'hc1.clear'), { code: 'INVALID_REFERENCE' });
});

test('message read part includes readable Main reasoning summaries while excluding unreadable, Protocol and tool records', () => {
  const { historyDetailPurpose, historyMessageSource, historyReadTextParts } = require('../src/history-presentation');
  assert.equal(historyDetailPurpose('main', 'user_message', 'message'), 'content');
  assert.equal(historyDetailPurpose('main', 'assistant_message', 'message'), 'content');
  assert.equal(historyDetailPurpose('main', 'reasoning', 'message'), 'content');
  assert.equal(historyDetailPurpose('main', 'reasoning', 'message', true), 'content');
  assert.equal(historyDetailPurpose('main', 'reasoning', 'message', false), null);
  assert.equal(historyDetailPurpose('protocol', 'reasoning', 'message'), null);
  assert.equal(historyDetailPurpose('protocol', 'reasoning', 'message', true), null);
  assert.equal(historyDetailPurpose('main', 'command', 'message'), null);
  assert.equal(historyDetailPurpose('raw', 'reasoning', 'message'), null);

  const mainReasoning = { layer: 'main', kind: 'reasoning', hasReadableReasoning: true };
  const detail = {
    timelineSections: [withMarkdownSource({ type: 'markdown', purpose: 'content', title: 'Reasoning', html: '<p><strong>Plan</strong></p>' }, '**Plan**\n\\(Q_s > 0\\)')],
    inspectorSections: [],
  };
  assert.deepEqual(historyReadTextParts(mainReasoning, detail), [
    { part: 'message', text: '[Reasoning]\n**Plan**\n\\(Q_s > 0\\)' },
  ]);
  assert.equal(historyMessageSource(mainReasoning, detail), undefined);

  const unreadableMainReasoning = { layer: 'main', kind: 'reasoning', hasReadableReasoning: false };
  const fallbackDetail = {
    timelineSections: [withMarkdownSource({ type: 'markdown', purpose: 'content', title: 'Reasoning', html: '<p>Fallback answer</p>' }, 'Fallback answer')],
    inspectorSections: [],
  };
  assert.deepEqual(historyReadTextParts(unreadableMainReasoning, fallbackDetail), []);

  const protocolReasoning = { layer: 'protocol', kind: 'reasoning', hasReadableReasoning: false };
  const emptyDetail = {
    timelineSections: [{ type: 'notice', purpose: 'content', title: 'Reasoning', level: 'warning', text: 'This reasoning record did not contain any text.' }],
    inspectorSections: [],
  };
  assert.deepEqual(historyReadTextParts(protocolReasoning, emptyDetail), []);
});
