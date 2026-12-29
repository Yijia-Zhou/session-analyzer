'use strict';

const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright');
const { getSourceAdapter } = require('../src/source-adapters');
const { ids, jsonlProject, openProject } = require('../test/helpers/jsonl-project');

const timeout = { timeout: 90000 };
const texts = {
  'en-US': {
    estimate: 'About 2 branches', scanning: 'Scanning 1/3 transcript files',
    parsing: 'Parsing 1/2 candidate files', branches: '1 branch', cancelled: 'Indexing cancelled',
  },
  'zh-CN': {
    estimate: '约 2 个分支', scanning: '正在扫描 1/3 个 transcript 文件',
    parsing: '正在解析 1/2 个候选文件', branches: '1 个分支', cancelled: '索引已取消',
  },
};

for (const [locale, text] of Object.entries(texts)) {
  test(`project counts and progress name what they count (${locale})`, timeout, async (t) => {
    const project = await jsonlProject(t, 'pi');
    await fsp.rm(project.file('B'));
    await fsp.copyFile(project.file('A'), path.join(path.dirname(project.file('A')), `2026-01-02T00-00-00-000Z_${ids.A}.jsonl`));
    let report;
    let release;
    const reader = await openProject(t, 'pi', project, { buildIndex: async (options) => {
      if (report) {
        report(options.onProgress);
        await new Promise((resolve, reject) => {
          release = resolve;
          options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
        });
      }
      return getSourceAdapter('pi').buildIndex(options);
    } });
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await (await browser.newContext({ locale })).newPage();
    page.setDefaultTimeout(10000);
    await page.goto(reader.base, { waitUntil: 'domcontentloaded' });
    await page.locator('#projectSwitchControl').click();
    const card = page.locator('.projectItem').filter({ hasText: 'project-one' });
    await card.locator('.projectFacts').filter({ hasText: text.estimate }).waitFor();
    assert.ok(await card.locator('.projectFacts [title]').getAttribute('title'));

    const started = new Promise((resolve) => { report = resolve; });
    await card.click();
    const progress = await started;
    const bar = page.locator('#projectProgress');
    const line = page.locator('#projectStatus');
    await bar.waitFor();
    assert.equal(await bar.getAttribute('value'), null, 'the total is unknown before the scan');
    progress({ phase: 'selecting', filesTotal: 3, filesScanned: 1 });
    await line.filter({ hasText: text.scanning }).waitFor();
    assert.equal(await bar.getAttribute('value'), '33');
    progress({ phase: 'parsing', candidateFileCount: 2, indexedFileCount: 1, sessionCount: 1 });
    await line.filter({ hasText: text.parsing }).waitFor();
    assert.match(await line.innerText(), new RegExp(text.branches));
    progress({ phase: 'complete', indexedFileCount: 2 });
    await page.waitForFunction(() => document.querySelector('#projectProgress').value === 99);
    await page.locator('#projectCancelBtn').click();
    await line.filter({ hasText: text.cancelled }).waitFor();
    assert.equal(await bar.isHidden(), true);
    release();
  });
}
