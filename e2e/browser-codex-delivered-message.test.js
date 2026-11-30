'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { buildSourceBackedIndex } = require('../src/codex');
const { disposeIndexResources } = require('../src/index-resources');
const {
  fillSearch,
  installWave1bM2SourceBundle,
  materializeIndexedSession,
  openApp,
  switchHiddenLocale,
  waitForDetailView,
  writeJsonl,
} = require('./browser-helpers');
const {
  CODEX_DELIVERY_COMPLETE_MARKER,
  CODEX_DELIVERY_CONFIRMED_TEXT,
  CODEX_DELIVERY_INCOMPLETE_PREFIX,
  CODEX_DELIVERY_NO_EXCERPT_TEXT,
  CODEX_DELIVERY_PARTIAL_TEXT,
  CODEX_DELIVERY_UNAVAILABLE_TEXT,
} = require('../src/codex-delivered-message');

test('Codex delivered assistant messages remain one searchable owner in Timeline and Trajectory', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-delivered-browser-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const id = 'bbbbbbbb-0172-4172-8172-bbbbbbbbbbbb';
  const turn = 'browser-delivery-turn';
  const response = (payload, metadata) => ({ type: 'response_item', payload, ...(metadata ? { metadata } : {}) });
  const event = (payload) => ({ type: 'event_msg', payload });
  const typed = (itemId, text) => event({
    type: 'item_completed',
    thread_id: id,
    turn_id: turn,
    item: { type: 'AgentMessage', id: itemId, content: [{ type: 'Text', text }], phase: 'final_answer' },
  });
  const assistant = (itemId, text, metadata) => response({
    type: 'message',
    id: itemId,
    role: 'assistant',
    content: [{ type: 'output_text', text }],
    internal_chat_message_metadata_passthrough: { turn_id: turn },
  }, metadata);
  const completeBody = 'BROWSER_DELIVERED_COMPLETE';
  const excerptStart = 'BROWSER_DELIVERED_EXCERPT';
  const excerptHit = 'TAIL_DELIVERY_HIT';
  const excerpt = `${excerptStart} ${'padding '.repeat(70)}${excerptHit}`;
  const rows = [
    { type: 'session_meta', payload: { id, cwd: home, history_mode: 'paginated', cli_version: '0.172.0' } },
    event({ type: 'task_started', turn_id: turn }),
    assistant('ordinary', 'BROWSER_ORDINARY_ASSISTANT'),
    typed('ordinary', 'BROWSER_ORDINARY_ASSISTANT'),
    assistant('complete', completeBody, {
      user_input_order: 7,
      delivered_assistant_message: CODEX_DELIVERY_COMPLETE_MARKER,
    }),
    typed('complete', completeBody),
    assistant('incomplete', CODEX_DELIVERY_UNAVAILABLE_TEXT, {
      user_input_order: 8,
      delivered_assistant_message: CODEX_DELIVERY_INCOMPLETE_PREFIX + excerpt,
    }),
    assistant('empty-incomplete', CODEX_DELIVERY_UNAVAILABLE_TEXT, {
      user_input_order: 9,
      delivered_assistant_message: CODEX_DELIVERY_INCOMPLETE_PREFIX,
    }),
  ].map((row, ordinal) => ({
    timestamp: new Date(Date.parse('2026-11-01T00:00:00Z') + ordinal * 1000).toISOString(),
    ...row,
  }));
  await writeJsonl(path.join(home, 'sessions', `rollout-${id}.jsonl`), rows);
  const index = await buildSourceBackedIndex({ repoRoot: home, codexHome: home });
  t.after(() => disposeIndexResources(index));
  const session = await materializeIndexedSession(index, id);
  const main = session.logicalEvents.filter((candidate) => candidate.layer === 'main');
  const complete = main.find((candidate) => candidate.deliveredAssistantMessage?.complete === true);
  const incomplete = main.find((candidate) => candidate.deliveredAssistantMessage?.complete === false);
  assert.ok(complete);
  assert.ok(incomplete);
  const emptyIncomplete = main.find((candidate) => candidate.deliveredAssistantMessage?.complete === false
    && !candidate.deliveredAssistantMessage.excerpt);
  assert.ok(emptyIncomplete);
  assert.equal(main.filter((candidate) => candidate.kind === 'assistant_message').length, 4);

  const { page } = await openApp(t, index, { locale: 'en', beforeGoto: installWave1bM2SourceBundle });
  for (const [locale, confirmedLabel, partialLabel, noExcerptLabel] of [
    ['en', CODEX_DELIVERY_CONFIRMED_TEXT, CODEX_DELIVERY_PARTIAL_TEXT, CODEX_DELIVERY_NO_EXCERPT_TEXT],
    ['zh-CN', '主机已确认发送此消息。', '已确认发送，仅保留节选。', '已确认发送，正文未保留。'],
  ]) {
    const deliveryTitle = locale === 'zh-CN' ? '助手发给用户的消息' : 'Assistant messaged the user';
    if (locale !== 'en') await switchHiddenLocale(page, locale);
    await page.waitForFunction((lang) => document.documentElement.lang === lang, locale);
    await page.locator('#layerSelect').selectOption('main');
    for (const presentation of ['timeline', 'trajectory']) {
      await page.locator(`#mainPresentationControl [data-main-presentation="${presentation}"]`).click();
      if (presentation === 'trajectory') {
        await page.locator('.trajectoryPresentation').waitFor();
        for (const group of await page.locator('.trajectoryToolGroup').all()) {
          if (!(await group.evaluate((node) => node.open))) await group.locator('summary').click();
        }
      }
      const attribute = presentation === 'timeline' ? 'data-event-id' : 'data-trajectory-event-id';
      const completeCard = page.locator(`#timeline [${attribute}="${complete.id}"]`);
      const incompleteCard = page.locator(`#timeline [${attribute}="${incomplete.id}"]`);
      const emptyCard = page.locator(`#timeline [${attribute}="${emptyIncomplete.id}"]`);
      const ordinaryCard = page.locator(`#timeline [${attribute}]`).filter({ hasText: 'BROWSER_ORDINARY_ASSISTANT' });
      assert.equal(await completeCard.count(), 1);
      assert.equal(await incompleteCard.count(), 1);
      assert.equal(await emptyCard.count(), 1);
      await ordinaryCard.waitFor({ state: 'attached' });
      assert.equal(await ordinaryCard.count(), 1);
      for (const card of [completeCard, incompleteCard, emptyCard]) {
        assert.equal(await card.getByText(deliveryTitle, { exact: true }).count(), 1,
          `${locale}/${presentation}: ${await card.textContent()}`);
      }
      assert.equal(await ordinaryCard.getByText(deliveryTitle, { exact: true }).count(), 0);
      assert.equal(await ordinaryCard.locator('.statusChip').count(), 0);
      assert.equal(await completeCard.locator('.statusChip').count(), 0);
      assert.equal(await incompleteCard.locator('.statusChip').count(), 0);
      assert.equal(await emptyCard.locator('.statusChip').count(), 0);
      await incompleteCard.getByText(excerptStart, { exact: false }).first().waitFor({ state: 'attached' });
      assert.equal((await incompleteCard.textContent()).includes(CODEX_DELIVERY_UNAVAILABLE_TEXT), false);
      await emptyCard.getByText(noExcerptLabel, { exact: false }).waitFor({ state: 'attached' });
      const emptyCardText = await emptyCard.textContent();
      assert.ok(emptyCardText.includes(noExcerptLabel), `${locale}/${presentation}: ${emptyCardText}`);
      if (locale === 'zh-CN') assert.equal(emptyCardText.includes('Delivered assistant message'), false);

      const marker = locale === 'zh-CN' ? '节选 · ' : 'Excerpt · ';
      if (presentation === 'timeline') {
        for (const card of [incompleteCard, completeCard, emptyCard, ordinaryCard]) {
          const toggle = card.locator('.eventHeader > .eventToggle');
          if (await toggle.getAttribute('aria-expanded') === 'true') await toggle.click();
        }
        const preview = await incompleteCard.locator('.eventPreview').innerText();
        assert.ok(preview.startsWith(marker + excerptStart));
        assert.equal(preview.includes(excerptHit), false);
        for (const card of [completeCard, emptyCard, ordinaryCard]) {
          assert.equal((await card.locator('.eventPreview').innerText()).includes(marker), false);
        }
      } else {
        const preview = await incompleteCard.locator('.trajectoryEventPreview').innerText();
        assert.ok(preview.startsWith(marker + excerptStart));
        assert.equal(preview.includes(excerptHit), false);
        assert.equal(await incompleteCard.getAttribute('aria-label'), `${deliveryTitle}, ${preview}`);
        for (const card of [completeCard, emptyCard, ordinaryCard]) {
          assert.equal((await card.innerText()).includes(marker), false);
          assert.equal((await card.getAttribute('aria-label')).includes(marker), false);
        }
      }

      await fillSearch(page, excerptHit);
      const hit = page.locator(`#timeline .searchHit[${attribute}]`);
      await hit.locator('.searchMark').first().waitFor({ state: 'attached' });
      assert.equal(await hit.count(), 1);
      assert.equal(await hit.getAttribute(attribute), incomplete.id);
      if (presentation === 'timeline') {
        const toggle = hit.locator('.eventHeader > .eventToggle');
        if (await toggle.getAttribute('aria-expanded') === 'true') await toggle.click();
        assert.ok((await hit.locator('.eventPreview').innerText()).startsWith(marker));
        assert.equal(await hit.locator('.eventPreview .searchMark').first().innerText(), excerptHit);
      }
      await fillSearch(page, '');
      await hit.waitFor({ state: 'detached' });

      await (presentation === 'timeline' ? completeCard.locator('.eventKind') : completeCard).click();
      await waitForDetailView(page, 'inspector');
      await page.waitForFunction((text) => document.querySelector('#detail .inspectorDetailBody')?.textContent.includes(text), confirmedLabel);
      const completeDetail = await page.locator('#detail .inspectorDetailBody').textContent();
      assert.match(completeDetail, new RegExp(confirmedLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.equal(
        await page.locator('#detail .detailViewHeader h2').textContent(),
        deliveryTitle,
      );
      await page.locator('#detail [data-detail-action="raw"]').click();
      await waitForDetailView(page, 'rawRefs');
      await page.locator('#detail .rawRefsView pre').first().waitFor();
      assert.match(await page.locator('#detail .rawRefsView').textContent(), new RegExp(CODEX_DELIVERY_COMPLETE_MARKER));
      assert.match(await page.locator('#detail .rawRefsView').textContent(), new RegExp(completeBody));

      await (presentation === 'timeline' ? incompleteCard.locator('.eventKind') : incompleteCard).click();
      await waitForDetailView(page, 'inspector');
      await page.waitForFunction((texts) => {
        const body = document.querySelector('#detail .inspectorDetailBody')?.textContent || '';
        return texts.every((text) => body.includes(text));
      }, [partialLabel]);
      const incompleteDetail = await page.locator('#detail .inspectorDetailBody').textContent();
      assert.ok(incompleteDetail.includes(partialLabel));
      if (presentation === 'trajectory') assert.ok(incompleteDetail.includes(excerpt));
      else assert.equal(incompleteDetail.includes(CODEX_DELIVERY_UNAVAILABLE_TEXT), false);

      await (presentation === 'timeline' ? emptyCard.locator('.eventKind') : emptyCard).click();
      await waitForDetailView(page, 'inspector');
      await page.waitForFunction((text) => document.querySelector('#detail .inspectorDetailBody')?.textContent.includes(text), noExcerptLabel);
      const emptyDetail = await page.locator('#detail .inspectorDetailBody').textContent();
      assert.ok(emptyDetail.includes(noExcerptLabel));
      assert.equal(emptyDetail.includes(CODEX_DELIVERY_UNAVAILABLE_TEXT), false);
    }
  }
});
