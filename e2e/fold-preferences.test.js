'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');
const { startReader, locators, json } = require('../test/helpers/snapshot-reader');
const { restartReader } = require('../test/helpers/restart-reader');
const { readLiveFolds, seedLiveFolds } = require('./browser-helpers');

async function openPage(t, base, init) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  page.setDefaultTimeout(12000);
  if (init) await init(page);
  await page.goto(base);
  return page;
}

function message(page, version) {
  return page.locator('#timeline .event[data-event-id]').filter({ hasText: 'SNAPSHOT_' + version }).first();
}

async function expectFold(page, version, collapsed) {
  const card = message(page, version);
  await card.waitFor();
  assert.equal(await card.evaluate(node => node.classList.contains('expanded')), !collapsed, version);
  assert.equal(await page.locator('#resetFoldsBtn').isVisible(), collapsed, version);
}

async function switchProject(page, root) {
  await page.locator('#projectSwitchControl').click();
  await page.locator('.projectItem[data-project-root]').filter({ hasText: root }).click();
}

test('manual folds follow the selected project when pi Session and Event IDs collide', async t => {
  const reader = await startReader(t, 'pi');
  const { input } = await locators(reader.base);
  const page = await openPage(t, reader.base);
  await expectFold(page, 'A', false);
  await message(page, 'A').locator('.eventToggle').click();
  await expectFold(page, 'A', true);
  await switchProject(page, reader.other);
  await expectFold(page, 'B', false);
  assert.deepEqual((await locators(reader.base)).input, input);
  await message(page, 'B').locator('.eventToggle').click();
  await expectFold(page, 'B', true);
  await page.locator('#resetFoldsBtn').click();
  await expectFold(page, 'B', false);
  await switchProject(page, reader.repo);
  await expectFold(page, 'A', true);
  await page.reload();
  await expectFold(page, 'A', true);
});

test('a server restart keeps the saved fold but never adopts legacy hidden rows', async t => {
  const reader = await restartReader(t, 'pi');
  const { input } = await locators(reader.base);
  const legacy = JSON.stringify({ [input.sessionId]: { [input.eventId]: 'hidden' } });
  const page = await openPage(t, reader.base, async page => {
    await page.addInitScript(saved => {
      if (!sessionStorage.seeded) localStorage.setItem('sessionAnalyzer.overrides', saved);
      sessionStorage.seeded = 'yes';
    }, legacy);
  });
  await expectFold(page, 'A', false);
  await message(page, 'A').locator('.eventToggle').click();
  await expectFold(page, 'A', true);
  const next = await reader.restart();
  assert.notEqual(next.snapshotId, reader.initial.snapshotId);
  await page.reload();
  await expectFold(page, 'B', true);
  const entries = await page.evaluate(() => Object.entries(localStorage)
    .filter(([key]) => key.startsWith('sessionAnalyzer.overrides')));
  const saved = Object.fromEntries(entries);
  assert.equal(saved['sessionAnalyzer.overrides'], undefined);
  assert.equal(saved['sessionAnalyzer.overrides.legacy'], legacy);
  const suffix = Buffer.from(JSON.stringify(input.sessionId)).toString('base64url');
  assert.deepEqual(JSON.parse(saved['sessionAnalyzer.overrides.v2.live.' + next.foldScope + '.' + suffix]),
    { [input.sessionId]: { [input.eventId]: 'collapsed' } });
  assert.equal(entries.length, 2);
});

test('without browser storage, folds still work within the current project', async t => {
  const reader = await startReader(t, 'pi');
  const page = await openPage(t, reader.base, async page => {
    await page.addInitScript(() => Object.defineProperty(window, 'localStorage', {
      get() { throw new DOMException('Blocked', 'SecurityError'); },
    }));
  });
  await expectFold(page, 'A', false);
  await message(page, 'A').locator('.eventToggle').click();
  await expectFold(page, 'A', true);
  await switchProject(page, reader.other);
  await expectFold(page, 'B', false);
  await switchProject(page, reader.repo);
  await expectFold(page, 'A', true);

  // Explicit strategy saves still report failure and leave the draft intact.
  await page.locator('#profileRulesBtn').click();
  await page.locator('#detail [data-profile-kind="user_message"]').selectOption('summary');
  const save = page.locator('#detail [data-detail-action="save-profile"]');
  await save.click();
  assert.match(await page.locator('#stateLine').innerText(), /Blocked/);
  assert.equal(await save.isVisible(), true);
  const picker = page.locator('#profileSelect:visible, #detail [data-profile-picker]:visible');
  await picker.selectOption('conversation');
  await page.locator('[data-dirty-profile-choice="save"]').click();
  assert.equal(await picker.inputValue(), 'narrative');
  assert.equal(await save.isVisible(), true);
  await expectFold(page, 'A', true);
});

test('a late folding strategy decision cannot reset the newly selected project', async t => {
  const reader = await startReader(t, 'pi');
  const page = await openPage(t, reader.base);
  await message(page, 'A').locator('.eventToggle').click();
  await switchProject(page, reader.other);
  await message(page, 'B').locator('.eventToggle').click();
  await expectFold(page, 'B', true);

  const picker = page.locator('#profileSelect:visible, #detail [data-profile-picker]:visible');
  await page.locator('#profileRulesBtn').click();
  await page.locator('#detail [data-profile-kind="user_message"]').selectOption('collapsed');
  await picker.selectOption('conversation');
  await page.locator('#dirtyProfileDialog').waitFor();
  // Simulate a project change while the old dialog still owns focus.
  await page.locator('#projectSwitchControl').dispatchEvent('click');
  const project = page.locator('.projectItem[data-project-root]').filter({ hasText: reader.repo });
  await project.waitFor();
  await project.dispatchEvent('click');
  await expectFold(page, 'A', true);
  await page.locator('[data-dirty-profile-choice="save"]').click();
  await expectFold(page, 'A', true);
  assert.equal(await picker.inputValue(), 'narrative');
  assert.equal(await page.evaluate(() => localStorage.getItem('sessionAnalyzer.customProfiles')), null);

  await switchProject(page, reader.other);
  await expectFold(page, 'B', true);
  await picker.selectOption('conversation');
  await expectFold(page, 'B', false);
  await switchProject(page, reader.repo);
  await expectFold(page, 'A', true);
});

test('pending and failed project selection reject stale fold resets', async t => {
  const reader = await startReader(t, 'pi');
  const page = await openPage(t, reader.base);
  await message(page, 'A').locator('.eventToggle').click();
  await expectFold(page, 'A', true);
  const held = Promise.withResolvers();
  await page.route('**/api/project', route => held.resolve(route), { times: 1 });
  await switchProject(page, reader.other);
  const route = await held.promise;
  await page.locator('#resetFoldsBtn').dispatchEvent('click');
  await route.fulfill({ status: 400, json: { error: 'Selection failed' } });
  await page.locator('.projectItem[data-project-root]:enabled').first().waitFor();
  await page.locator('#resetFoldsBtn').dispatchEvent('click');
  await page.locator('#projectSwitchControl').click();
  await expectFold(page, 'A', true);
  await switchProject(page, reader.other);
  await expectFold(page, 'B', false);
});

test('Inspector Next reveals a hidden row without replacing its saved fold', async t => {
  const reader = await startReader(t, 'codex', { longTimeline: true });
  const { input, routes } = await locators(reader.base);
  const { events } = await json(reader.base, routes.timeline + '?offset=150');
  const next = events.find(event => event.preview.includes('Next user'));
  const overrides = { [input.sessionId]: { [next.id]: 'hidden' } };
  const page = await openPage(t, reader.base, page => seedLiveFolds(page, reader.base, overrides));
  await message(page, 'A').locator('.eventHeader').click();
  await page.locator('#detail [data-nav-direction="next"]:enabled').click();
  await page.locator('#timeline .event.selected').filter({ hasText: 'Next user' }).waitFor();
  assert.deepEqual(JSON.parse(await readLiveFolds(page)), overrides);
});

test('browser Back restoring a different draft in the same Session invalidates a pending Save', async t => {
  const reader = await startReader(t, 'codex');
  const { input } = await locators(reader.base);
  const page = await openPage(t, reader.base);
  const rule = page.locator('#detail [data-profile-kind="user_message"]');
  await rule.selectOption('summary');
  await page.evaluate(sessionId => window.sessionAnalyzer.showSearch({ sessionId, q: 'SNAPSHOT' }), input.sessionId);
  await page.locator('#profileRulesBtn').click();
  await rule.selectOption('collapsed');
  await page.locator('#profileSelect:visible, #detail [data-profile-picker]:visible').selectOption('conversation');
  const save = page.locator('[data-dirty-profile-choice="save"]');
  await save.waitFor();
  await page.goBack();
  await page.waitForFunction(() => document.querySelector('#detail [data-profile-kind="user_message"]')?.value === 'summary');
  await save.click();
  assert.equal(await page.evaluate(() => localStorage.getItem('sessionAnalyzer.customProfiles')), null);
  assert.equal(await page.locator('#profileSelect').inputValue(), 'narrative');
  assert.equal(await rule.inputValue(), 'summary');
});
