'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright');
const { getSourceAdapter } = require('../src/source-adapters');
const { jsonlProject, openProject } = require('../test/helpers/jsonl-project');
const { waitForJob } = require('../test/helpers/snapshot-reader');

const timeout = { timeout: 90000 };
const start = Date.UTC(2026, 11, 1);
const texts = {
  'en-US': {
    paused: 'Status checking paused. The indexing task may still be running.', retrying: 'Unable to check indexing status. Retrying automatically.',
    invalid: 'The server returned an invalid indexing status.', missing: 'The server no longer has this indexing task. A newer one may have replaced it.',
    resume: 'Continue checking status', done: 'Project reindexed', cancelled: 'Indexing cancelled',
  },
  'zh-CN': {
    paused: '状态查询已暂停，索引任务可能仍在运行。', retrying: '暂时无法查询索引状态，正在自动重试。',
    invalid: '服务器返回了无效的索引状态。', missing: '服务器上已没有这个索引任务，它可能已被更新的任务替换。',
    resume: '继续检查状态', done: '项目重新索引完成', cancelled: '索引已取消',
  },
};

// Answer status requests from `respond`, which receives the server's own answer.
async function openViewer(t, reader, { locale = 'en-US', clock = true } = {}) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ locale });
  context.setDefaultTimeout(10000);
  const page = await context.newPage();
  const view = { page, posts: 0, polls: 0, times: [], active: 0, mostActive: 0, respond: null,
    status: page.locator('#projectRefreshStatus'), resume: page.locator('#continueRefreshCheckBtn'),
    refreshButton: page.locator('#projectRefreshBtn'), cards: page.locator('#sessionList [data-session-id]') };
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== reader.base) return route.abort();
    if (url.pathname === '/api/project' && request.method() === 'POST') view.posts += 1;
    if (url.pathname !== '/api/project/status' || request.method() !== 'GET' || !view.respond) return route.continue();
    view.polls += 1;
    const poll = view.polls;
    view.times.push(await page.evaluate(() => Date.now()));
    view.active += 1;
    view.mostActive = Math.max(view.mostActive, view.active);
    try {
      const response = await route.fetch();
      const answer = await view.respond(await response.json(), url, poll);
      if (answer === 'offline') return await route.abort('failed');
      return await route.fulfill(typeof answer === 'number' ? { status: answer, json: { error: 'Synthetic status failure' } } : { json: answer });
    } finally { view.active -= 1; }
  });
  if (clock) await page.clock.install({ time: start });
  await page.goto(reader.base, { waitUntil: 'domcontentloaded' });
  await view.cards.first().waitFor();
  // A late startup read can recover a retired snapshot and end observation.
  // Let the initial Timeline and its detail requests settle before refreshing.
  await page.locator('#timeline .event').first().waitFor();
  await page.waitForLoadState('networkidle');
  if (clock) await page.clock.pauseAt(start + 60000);
  // Move the page's clock until it has sent this many status requests.
  view.advanceTo = async (count) => {
    for (let i = 0; view.polls < count && i < 200; i++) {
      await page.clock.runFor(50);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(view.polls, count);
  };
  // A paused observer has no timer left.
  view.settled = async (locator) => { await locator.waitFor(); await page.clock.runFor(30000); };
  return view;
}

const change = (fields) => (data) => ({ ...data, job: { ...data.job, ...fields } });
const running = change({ status: 'running' });

const faults = {
  'an unknown status': [change({ status: 'surprise' }), 'invalid'],
  'a missing status': [change({ status: undefined }), 'invalid'],
  'another job': [change({ id: 'other' }), 'invalid'],
  'another source': [change({ sourceKind: 'codex' }), 'invalid'],
  'another path policy': [change({ projectPathPolicyId: 'other' }), 'invalid'],
  'another project on success': [(data) => change({ status: 'succeeded', repoRoot: 'C:\\other', projectPath: undefined })(data), 'invalid'],
  'an empty answer': [() => ({}), 'invalid'],
  'a missing job': [() => 404, 'missing'],
};
for (const [name, [respond, problem]] of Object.entries(faults)) {
  test(`refresh pauses on ${name} and continues the same job`, timeout, async (t) => {
    const locale = problem === 'missing' ? 'zh-CN' : 'en-US';
    const text = texts[locale];
    const project = await jsonlProject(t, 'pi');
    const reader = await openProject(t, 'pi', project);
    const view = await openViewer(t, reader, { locale });
    const before = await view.cards.count();
    view.respond = respond;
    await view.refreshButton.click();
    await view.settled(view.resume);
    assert.deepEqual([view.polls, view.posts], [1, 1], 'an invalid answer is not polled again');
    const message = problem === 'missing' ? text.missing : `${text.paused} ${text[problem]}`;
    assert.equal(await view.status.innerText(), `${message}\n${text.resume}`);
    assert.equal(await view.cards.count(), before, 'the confirmed list stays readable');
    assert.equal(await view.refreshButton.isEnabled(), true);
    view.respond = (data) => data;
    await view.resume.click();
    await view.status.filter({ hasText: text.done }).waitFor();
    assert.deepEqual([view.polls, view.posts], [2, 1], 'continuing does not submit another job');
  });
}

for (const locale of Object.keys(texts)) {
  const text = texts[locale];
  test(`refresh retries a persistent failure three times, then waits (${locale})`, timeout, async (t) => {
    const reader = await openProject(t, 'pi', await jsonlProject(t, 'pi'));
    const view = await openViewer(t, reader, { locale });
    view.respond = (data, url, poll) => [503, 'offline', 429, 500, 503][poll - 1] ?? data;
    await view.refreshButton.click();
    await view.status.filter({ hasText: text.retrying }).waitFor();
    assert.equal(await view.refreshButton.getAttribute('aria-busy'), 'true');
    await view.advanceTo(4);
    await view.settled(view.resume);
    assert.deepEqual([view.polls, view.mostActive, view.posts], [4, 1, 1]);
    const delays = view.times.slice(1).map((time, index) => time - view.times[index]);
    [500, 1000, 2000].forEach((delay, index) => assert.ok(delays[index] >= delay, delays.join()));
    assert.match(await view.status.innerText(), new RegExp(text.paused));

    // Continuing gives the same job a new budget.
    await view.resume.click();
    await view.advanceTo(6);
    await view.status.filter({ hasText: text.done }).waitFor();
    assert.equal(view.posts, 1);
  });
}

test('a paused check follows the language and ends with its project', timeout, async (t) => {
  const project = await jsonlProject(t, 'pi');
  let hold = false;
  const reader = await openProject(t, 'pi', project, { buildIndex: async (options) => {
    if (hold && options.repoRoot === project.repo) {
      await new Promise((resolve) => { options.signal.addEventListener('abort', resolve, { once: true }); });
    }
    return getSourceAdapter('pi').buildIndex(options);
  } });
  hold = true;
  const view = await openViewer(t, reader, { clock: false });
  const pause = async (respond) => {
    view.respond = respond;
    await view.refreshButton.click();
    await view.resume.waitFor();
  };
  const setLocale = (locale) => view.page.locator('#localeSelect').evaluate((select, value) => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }, locale);
  await pause(change({ id: 'other' }));
  const zh = texts['zh-CN'];
  await setLocale('zh-CN');
  await view.status.filter({ hasText: `${zh.paused} ${zh.invalid}` }).waitFor();
  assert.equal(await view.resume.innerText(), zh.resume);
  await pause(() => 404);
  await setLocale('en-US');
  await view.status.filter({ hasText: texts['en-US'].missing }).waitFor();

  // The chooser covers the paused view, so its message must not return there.
  view.respond = null;
  await view.page.locator('#projectSwitchControl').click();
  await view.page.locator('.projectItem').first().waitFor();
  await setLocale('zh-CN');
  await view.page.locator('html[lang="zh-CN"]').waitFor();
  await view.page.waitForLoadState('networkidle');
  assert.equal(await view.resume.count(), 0);
  await setLocale('en-US');
  await view.page.locator('html[lang="en"]').waitFor();
  await view.page.locator('.projectItem').filter({ hasText: path.basename(project.other) }).click();
  await view.page.locator('body').filter({ hasText: 'Text C' }).waitFor();
  const loaded = view.page.waitForResponse((response) => new URL(response.url()).pathname === '/api/sessions');
  await setLocale('zh-CN');
  await loaded;
  await view.page.waitForLoadState('networkidle');
  assert.deepEqual([await view.status.innerText(), await view.resume.count()], ['', 0]);
});

for (const outcome of ['running', 'finished', 'replaced']) {
  test(`returning from the chooser while a paused refresh is ${outcome}`, timeout, async (t) => {
    const project = await jsonlProject(t, 'pi');
    let hold = false;
    const gate = Promise.withResolvers();
    const reader = await openProject(t, 'pi', project, { buildIndex: async (options) => {
      if (hold) await gate.promise;
      return getSourceAdapter('pi').buildIndex(options);
    } });
    const view = await openViewer(t, reader, { clock: false });
    const switcher = view.page.locator('#projectSwitchControl');
    const checks = [];
    view.respond = (data, url) => {
      checks.push(url.searchParams.get('jobId'));
      return checks.length === 1 ? 403 : data;
    };
    hold = true;
    await project.write('dddddddd-4444-4444-8444-dddddddddddd');
    try {
      await view.refreshButton.click();
      await view.resume.waitFor();
      const [id] = checks;
      await switcher.click();
      await view.page.locator('.projectItem').first().waitFor();
      assert.equal(await view.resume.count(), 0);
      if (outcome === 'finished') {
        gate.resolve();
        await waitForJob(reader.base, id);
      } else if (outcome === 'replaced') {
        // A different tab started a different job for exactly the same project.
        const next = await reader.start();
        assert.notEqual(next.job.id, id);
      }
      await switcher.click();
      await view.page.locator('#timeline .event').first().waitFor();
      if (outcome === 'running') {
        await view.resume.waitFor();
        assert.equal((await reader.state()).job.id, id);
        gate.resolve();
        await waitForJob(reader.base, id);
        await view.resume.click();
        await view.status.filter({ hasText: texts['en-US'].done }).waitFor();
      }
      assert.equal(await view.cards.count(), outcome === 'replaced' ? 2 : 3);
      assert.equal(await view.resume.count(), 0);
      assert.deepEqual(checks, outcome === 'running' ? [id, id] : [id]);
      assert.equal(view.posts, 1);
    } finally {
      gate.resolve();
    }
  });
}

for (const fault of ['truncated JSON', 'missing fallback state', 403, 404, 503]) {
  test(`a finished refresh offers to reload the result after ${fault}`, timeout, async (t) => {
    const reader = await openProject(t, 'pi', await jsonlProject(t, 'pi'));
    const view = await openViewer(t, reader);
    let offline = true;
    const fallback = fault === 'missing fallback state';
    const target = fallback ? /\/api\/state(?:\?|$)/ : /\/api\/sessions(?:\?|$)/;
    await view.page.route(target, (route) => {
      if (!offline) return route.fallback();
      if (fault === 'truncated JSON') return route.fulfill({ status: 200, body: '{"sessions":[' });
      return route.fulfill({ status: fallback ? 404 : fault, json: { error: 'Could not read result' } });
    });
    const checks = [];
    view.respond = async (data, url) => {
      checks.push(url.searchParams.get('jobId'));
      const result = await waitForJob(reader.base, data.job.id);
      return fallback ? { job: result.job } : result;
    };
    await view.refreshButton.click();
    await view.status.filter({ hasText: 'Indexing finished, but its result could not be loaded.' }).waitFor();
    if (fault === 503) await view.advanceTo(4);
    await view.settled(view.resume);
    assert.equal(view.polls, fault === 503 ? 4 : 1);
    assert.doesNotMatch(await view.status.innerText(), /still be running|reindex failed|no longer has/);
    offline = false;
    await view.resume.click();
    await view.status.filter({ hasText: texts['en-US'].done }).waitFor();
    assert.equal(await view.cards.count(), 2);
    assert.equal(new Set(checks).size, 1);
    assert.equal(view.posts, 1);
  });
}

test('a long refresh keeps one poller and resets its retries after a valid answer', timeout, async (t) => {
  const reader = await openProject(t, 'pi', await jsonlProject(t, 'pi'));
  const view = await openViewer(t, reader);
  view.respond = (data, url, poll) => poll === 12 ? data : poll % 2 ? running(data) : 503;
  await view.refreshButton.click();
  await view.advanceTo(12);
  await view.status.filter({ hasText: 'Project reindexed' }).waitFor();
  assert.deepEqual([view.mostActive, view.posts], [1, 1]);
});

test('a late answer cannot change a view that stopped observing its job', timeout, async (t) => {
  const reader = await openProject(t, 'pi', await jsonlProject(t, 'pi'));
  const view = await openViewer(t, reader, { clock: false });
  let release;
  const held = new Promise((resolve) => {
    view.respond = async (data) => {
      resolve(data.job.id);
      await new Promise((next) => { release = next; });
      return change({ status: 'failed', error: 'Old job failed' })(data);
    };
  });
  await view.refreshButton.click();
  await waitForJob(reader.base, await held);
  // The finished job replaced the index, so the next read moves the view to it.
  await view.cards.filter({ hasText: 'Text A' }).click();
  await view.page.locator('#timeline .event').filter({ hasText: 'Text A' }).first().waitFor();
  await view.page.locator('#projectRefreshBtn[aria-busy="false"]').waitFor();
  const shown = await view.status.innerText();
  release();
  await view.page.waitForLoadState('networkidle');
  assert.equal(await view.status.innerText(), shown);
  assert.doesNotMatch(shown, /Old job failed/);
  assert.equal(await view.refreshButton.isEnabled(), true);
});

test('a refresh cancelled on the server ends without a status check', timeout, async (t) => {
  const reader = await openProject(t, 'pi', await jsonlProject(t, 'pi'));
  const view = await openViewer(t, reader, { locale: 'zh-CN' });
  view.respond = change({ status: 'cancelled' });
  await view.refreshButton.click();
  await view.settled(view.status.filter({ hasText: texts['zh-CN'].cancelled }));
  assert.deepEqual([view.polls, view.posts, await view.resume.count()], [1, 1, 0]);
  assert.equal(await view.refreshButton.isEnabled(), true);
});
