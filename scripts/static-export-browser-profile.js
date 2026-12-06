'use strict';

const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { parseArgs } = require('node:util');
const { chromium } = require('playwright');
const { HARD_FILE_BYTES, MAX_FILES } = require('../src/static-export-files');

const PREFIX = '/preview/';
const CONTENT_TYPES = {
  '.css': 'text/css', '.html': 'text/html; charset=utf-8', '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.webp': 'image/webp', '.woff': 'font/woff', '.woff2': 'font/woff2',
};

function createProfileServer(realSite) {
  return http.createServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url, 'http://127.0.0.1');
      if (req.method !== 'GET' || !pathname.startsWith(PREFIX)) {
        res.writeHead(404).end();
        return;
      }
      const relative = decodeURIComponent(pathname.slice(PREFIX.length)) || 'index.html';
      const resolved = await fs.realpath(path.resolve(realSite, relative));
      const local = path.relative(realSite, resolved);
      if (!local || path.isAbsolute(local) || local === '..' || local.startsWith(`..${path.sep}`)) {
        res.writeHead(404).end();
        return;
      }
      const bytes = await fs.readFile(resolved);
      res.writeHead(200, {
        'cache-control': relative.startsWith('data/') ? 'public, max-age=3600' : 'no-store',
        'content-type': CONTENT_TYPES[path.extname(relative).toLowerCase()] || 'application/octet-stream',
        'content-length': bytes.length,
      }).end(bytes);
    } catch (error) {
      res.writeHead(['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code) ? 404 : 500).end();
    }
  });
}

async function readExport(site) {
  const readJson = filename => fs.readFile(path.join(site, filename), 'utf8').then(JSON.parse);
  const config = await readJson('static-config.json');
  if (!/^[a-z0-9][a-z0-9_-]{0,95}$/i.test(config.dataVersion) || !['en', 'zh-CN'].includes(config.defaultLocale)) {
    throw new Error('Invalid static export configuration.');
  }
  const { sessions } = await readJson(path.join('data', config.dataVersion, `sessions.${config.defaultLocale}.json`));
  const largest = sessions.reduce((selected, candidate) => !selected || candidate.bytes > selected.bytes ? candidate : selected, null);
  if (!largest) throw new Error('The exported site has no sessions.');
  return { config, largest, report: await readJson('export-report.json') };
}

async function initialTimeline(page, url, largest) {
  const start = performance.now();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.sessionItem.active');
  await page.waitForSelector('#timeline .event[data-event-id]');
  const initialMs = performance.now() - start;
  await page.waitForLoadState('networkidle');
  const firstScreen = await page.evaluate(() => {
    const entries = [...performance.getEntriesByType('navigation'), ...performance.getEntriesByType('resource')];
    const fetched = entries.filter(entry => entry.transferSize > 0);
    return {
      bytes: fetched.reduce((sum, entry) => sum + entry.encodedBodySize, 0),
      transferBytes: fetched.reduce((sum, entry) => sum + entry.transferSize, 0),
      requests: fetched.length,
    };
  });
  const initialId = await page.locator('.sessionItem.active').getAttribute('data-session-id');
  if (initialId === largest.id) return { firstScreen, largestTimeline: { trigger: 'navigation', ms: initialMs } };
  const clickStart = performance.now();
  // A derived session can begin in a collapsed group. Selection expands its
  // ancestors through the same browser handler as an ordinary session click.
  const selected = await page.evaluate(id => {
    const button = [...document.querySelectorAll('.sessionItem')].find(item => item.dataset.sessionId === id);
    if (!button) return false;
    button.click();
    return true;
  }, largest.id);
  if (!selected) throw new Error('The largest session is absent from the exported session list.');
  await page.waitForFunction(id => document.querySelector('.sessionItem.active')?.dataset.sessionId === id, largest.id);
  await page.waitForSelector('#timeline .event[data-event-id]');
  return { firstScreen, largestTimeline: { trigger: 'selection', ms: performance.now() - clickStart } };
}

async function measureSearch(page, q) {
  return page.evaluate(async value => {
    const started = performance.now();
    const { total } = await sessionAnalyzer.searchEvents({ q: value });
    return { ms: performance.now() - started, total };
  }, q);
}

async function profileCase(browser, { url, largest, cpuRate, q }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    const page = await context.newPage();
    const requestedOutsideSite = [];
    page.on('request', (request) => {
      const target = new URL(request.url());
      if (target.origin !== url.origin || !target.pathname.startsWith(PREFIX)) {
        requestedOutsideSite.push(target.pathname);
      }
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
    const metrics = await initialTimeline(page, url.href, largest);
    const cold = await measureSearch(page, q);
    const warm = await measureSearch(page, q);
    if (cold.total !== warm.total) throw new Error('Cold and warm search returned different hit counts.');
    if (requestedOutsideSite.length) throw new Error(`The page requested resources outside its static prefix: ${requestedOutsideSite.join(', ')}`);
    return { cpuRate, ...metrics, search: { q, cold, warm } };
  } finally {
    await context.close();
  }
}

function gate(metric, measured, limit) {
  return { metric, measured, limit: limit ?? null, passed: limit == null ? null : measured <= limit };
}

async function profileStaticExport({ site, common, rare, maxFirstScreenBytes }) {
  const realSite = await fs.realpath(site);
  const { config, largest, report } = await readExport(realSite);
  const server = createProfileServer(realSite);
  let browser;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = new URL(PREFIX, `http://127.0.0.1:${server.address().port}`);
    browser = await chromium.launch();
    const benchmarks = [];
    for (const cpuRate of [1, 4]) {
      for (const [frequency, q] of [['common', common], ['rare', rare]]) {
        const values = await profileCase(browser, { url, largest, cpuRate, q });
        benchmarks.push({ frequency, ...values });
      }
    }
    const gates = [
      gate('firstScreenBodyBytes', Math.max(...benchmarks.map(value => value.firstScreen.bytes)), maxFirstScreenBytes),
      gate('largestFileBytes', report.largestFiles[0]?.bytes || 0, HARD_FILE_BYTES),
      gate('fileCount', report.fileCount, MAX_FILES),
    ];
    return {
      dataVersion: config.dataVersion, largestSessionId: largest.id, sessionSourceBytes: largest.bytes,
      gates, benchmarks,
    };
  } finally {
    if (browser) await browser.close();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    site: { type: 'string' }, common: { type: 'string' }, rare: { type: 'string' },
    'max-first-screen-bytes': { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: node scripts/static-export-browser-profile.js --site <dir> --common <query> --rare <query> [--max-first-screen-bytes <n>]');
    return;
  }
  if (!values.site || !values.common?.trim() || !values.rare?.trim()) throw new Error('--site, --common and --rare are required.');
  const maxFirstScreenBytes = values['max-first-screen-bytes'] === undefined ? undefined : Number(values['max-first-screen-bytes']);
  if (maxFirstScreenBytes !== undefined && (!Number.isSafeInteger(maxFirstScreenBytes) || maxFirstScreenBytes < 1)) {
    throw new Error('--max-first-screen-bytes must be a positive integer.');
  }
  const result = await profileStaticExport({ site: values.site, common: values.common, rare: values.rare, maxFirstScreenBytes });
  console.log(JSON.stringify(result, null, 2));
  if (result.gates.some(value => value.passed === false)) process.exitCode = 1;
}

if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = { profileStaticExport };
