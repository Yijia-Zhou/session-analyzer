'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { reasoningFixture } = require('./helpers/reasoning-fixture');
const { createHistoryService } = require('./helpers/full-history-service');
const { materializeSessionForIndex, buildEventDetailForSession, readIndexedRawRecord } = require('../src/source-adapters');
const { disposeIndexResources } = require('../src/index-resources');
const { foldingProfiles } = require('../src/folding');
const { conditionMatches, displayStateFromRules } = require('../src/shared/folding');

const conversation = foldingProfiles.find(p => p.id === 'conversation').rules;

// Protocol totals include ordinary source metadata. pi omits empty siblings
// and DeepSeek keeps the enclosing assistant/message rather than a separate row.
for (const [source, protocolTotal, emptyTotal] of [
  ['claude-code', 4, 4], ['opencode', 5, 4], ['qoder', 5, 4],
  ['codex', 3, 2], ['workbuddy', 3, 2], ['pi', 3, 2], ['deepseek-harness', 1, 0],
  ['antigravity', 4, 4],
]) {
  test(source + ' keeps only readable reasoning in Main and preserves physical evidence', async t => {
    const { adapter, sourceHome, repoRoot, options } = await reasoningFixture(t, source);
    const index = await adapter.buildIndex({ repoRoot, sourceHome, ...options });
    t.after(() => disposeIndexResources(index));
    const indexed = index.sessions[0];
    const session = await materializeSessionForIndex(index, indexed);
    const main = session.logicalEvents.filter(e => e.layer === 'main' && e.kind === 'reasoning');
    const empty = session.logicalEvents.filter(e => e.layer === 'protocol'
      && (e.kind === 'reasoning' || e.subtype === 'reasoning' || e.subtype === 'pi_empty_message'));
    assert.deepEqual(main.map(e => e.searchText), ['FIRST_BODY', 'SECOND_BODY']);
    assert.equal(empty.length, emptyTotal);
    for (const counts of [indexed.counts, session.counts]) {
      assert.equal(counts.reasoning, 2);
      assert.equal(counts.protocol, protocolTotal);
    }
    if (source === 'opencode') {
      assert.deepEqual(empty.map(e => e.sourceLocator.ordinal), [0, 2, 4, undefined]);
      assert.equal(empty.at(-1).sourceLocator.table, 'session_message');
    }
    for (const event of [...main, ...empty]) {
      const readable = event.layer === 'main';
      assert.equal(event.hasReadableReasoning, readable);
      assert.equal(conditionMatches('readableReasoning', event), readable);
      assert.equal(displayStateFromRules(event, conversation), readable ? 'summary' : 'hidden');
      const detail = await buildEventDetailForSession(index, session, event.id, event.layer, { locale: 'zh-CN' });
      const physical = await readIndexedRawRecord(index, session, detail.rawRefs[0].rawId);
      assert.deepEqual(physical.sourceLocator, event.sourceLocator);
      if (readable) {
        assert.ok(physical.raw.includes(event.searchText));
        assert.ok(JSON.stringify(detail.timelineSections).includes(event.searchText));
      } else if (source !== 'codex' && source !== 'pi') {
        assert.equal(detail.title, '空推理');
        assert.equal(detail.timelineSections.length, 1);
        assert.partialDeepStrictEqual(detail.timelineSections, [
          { type: 'notice', purpose: 'context', level: 'info', text: '未记录可读的推理正文。' },
        ]);
        assert.doesNotMatch(JSON.stringify(detail.inspectorSections), /SIBLING_ANSWER|SECOND_BODY|OPAQUE_TEST_SIGNATURE/);
      }
    }

    const history = await createHistoryService({ repo: repoRoot, source, ...options });
    t.after(() => history.close());
    if (source === 'pi' || source === 'deepseek-harness') {
      // These adapters omit empty blocks. Follow the enclosing event to the
      // physical message, including when there is no separate reasoning card.
      const parents = session.logicalEvents.filter(e => e.kind === 'assistant_message');
      const { items } = await history.execute('search', { layer: 'main', kind: 'assistant_message' });
      const targets = [];
      for (const event of parents) {
        const physical = await readIndexedRawRecord(index, session, event.rawRefs[0].rawId);
        const row = JSON.parse(physical.raw);
        const blocks = (row.data ?? row).message.content;
        if (!blocks.some(block => (block.type === 'thinking' && !block.thinking.trim())
          || (block.type === 'reasoning' && !block.text.trim()))) continue;
        targets.push({ ref: items.find(hit => hit.eventId === event.id).ref, answer: blocks.some(block => block.type === 'text') });
      }
      assert.equal(targets.length, source === 'pi' ? 2 : 4);
      assert.equal(targets.filter(target => target.answer).length, 2);
      for (const format of [{ textFormat: 'text' }, {}]) {
        const read = await history.execute('read', { refs: targets.map(target => target.ref), parts: ['message'], ...format });
        assert.equal(read.items.length, targets.length);
        for (const [i, { answer }] of targets.entries()) {
          const part = read.items[i].parts[0];
          assert.equal(part.available, answer);
          if (answer) {
            assert.match(part.text, /SIBLING_ANSWER/);
            assert.doesNotMatch(part.text, /SECOND_BODY|OPAQUE_TEST_SIGNATURE/);
          }
        }
      }
    }
    for (const [layer, events] of [['main', main], ['protocol', empty]]) {
      const kind = source === 'pi' && layer === 'protocol' ? 'pi_empty_message' : 'reasoning';
      const { items } = await history.execute('search', { layer, kind, retrievalArtifacts: 'include' });
      assert.deepEqual(items.map(item => item.eventId).sort(), events.map(event => event.id).sort());
      if (!items.length) continue;
      const refs = items.map(item => item.ref);
      for (const format of [{ textFormat: 'text' }, {}]) {
        const read = await history.execute('read', { refs, parts: ['message'], ...format });
        assert.equal(read.items.length, refs.length);
        for (const [i, row] of read.items.entries()) {
          const part = row.parts[0];
          if (layer === 'protocol') {
            assert.deepEqual(part, { part: 'message', available: false });
          } else {
            assert.equal(part.available, true);
            assert.ok(part.text.includes(main.find(e => e.id === items[i].eventId).searchText));
            assert.doesNotMatch(part.text, /SIBLING_ANSWER|OPAQUE_TEST_SIGNATURE|SKILL_ONLY/);
          }
        }
      }
    }
  });
}
