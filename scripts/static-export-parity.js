'use strict';

const { once } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { loadStaticTransport } = require('../src/browser/static-transport');
const { createHistoryService } = require('../src/history-service');
const { scanProjectQueryShard } = require('../src/project-query-store');
const { portableProjection } = require('../src/shared/static-projection');

const DOCUMENT_URL = new URL('http://static-export.invalid/preview/');
const SAMPLE_LIMIT = 64;
const LAYERS = ['main', 'protocol', 'raw'];

function generator(seed) {
  let state = seed >>> 0;
  return bound => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 4294967296 * bound);
  };
}

function reservoir(next, limit) {
  const samples = [];
  let count = 0;
  return {
    samples,
    add(value) {
      count += 1;
      if (samples.length < limit) {
        samples.push(value);
      } else {
        const replacement = next(count);
        if (replacement < limit) samples[replacement] = value;
      }
    },
  };
}

function diskFetch(siteDirectory) {
  const site = path.resolve(siteDirectory);
  return async function fetchFromSite(value, options = {}) {
    const url = new URL(value, DOCUMENT_URL);
    if (url.origin !== DOCUMENT_URL.origin || !url.pathname.startsWith(DOCUMENT_URL.pathname)) {
      throw new Error('Static transport requested a resource outside the site prefix.');
    }
    const filePath = url.pathname.slice(DOCUMENT_URL.pathname.length).split('/').map(decodeURIComponent);
    if (!filePath.every(segment => segment && segment !== '.' && segment !== '..' && !/[\\/:]/.test(segment))) {
      throw new Error('Invalid static resource path.');
    }
    try {
      return new Response(await fs.readFile(path.join(site, ...filePath), { signal: options.signal }));
    } catch (error) {
      if (error.code === 'ENOENT') return new Response(null, { status: 404 });
      throw error;
    }
  };
}

function textPrefix(value, limit) {
  if (typeof value === 'string') return value.slice(0, limit);
  if (typeof value?.parts !== 'function') return '';
  let text = '';
  for (const part of value.parts()) {
    text += part.slice(0, limit - text.length);
    if (text.length === limit) break;
  }
  return text;
}

async function selectQueries(index, locales, seed, count) {
  const next = generator(seed);
  const buckets = Object.fromEntries(['chinese', 'english', 'tool', 'file', 'status'].map(type => [type, reservoir(next, SAMPLE_LIMIT)]));
  const chosen = reservoir(next, Math.min(16, Math.max(4, count)));
  for (const session of [...index.sessions].sort((left, right) => left.id.localeCompare(right.id))) chosen.add(session);
  if (!chosen.samples.length) throw new Error('The fixed scope has no indexed sessions.');
  for (const session of chosen.samples) {
    for (const layer of LAYERS) {
      await scanProjectQueryShard(index.projectQueryStore, session.id, layer, { includeText: true }, (row, position) => {
        const base = { sessionId: session.id, layer, position };
        const text = `${textPrefix(row.preview, 512)}\n${textPrefix(row.searchText, 1600)}`;
        const chinese = text.match(/\p{Script=Han}{2,8}/u)?.[0];
        const english = text.match(/\b[a-z]{4,24}(?:[- ][a-z]{4,24})?\b/i)?.[0];
        if (chinese) buckets.chinese.add({ ...base, filters: { q: chinese } });
        if (english) buckets.english.add({ ...base, filters: { q: english } });
        if (row.toolName) buckets.tool.add({ ...base, filters: { tool: row.toolName, ...(english ? { q: english } : {}) } });
        const file = row.suggestionFiles?.[0];
        if (file) buckets.file.add({ ...base, filters: { file, ...(english ? { q: english } : {}) } });
        if (row.status) buckets.status.add({ ...base, filters: { status: row.status, kind: row.kind } });
      });
    }
  }
  const available = Object.entries(buckets).filter(([, bucket]) => bucket.samples.length);
  if (!available.length) throw new Error('No indexed text or structural filters were available for sampling.');
  const queries = Array.from({ length: count }, (_, ordinal) => {
    const [category, bucket] = available[ordinal % available.length];
    const sample = bucket.samples[next(bucket.samples.length)];
    const group = Math.floor(ordinal / available.length);
    const locale = locales[group % locales.length];
    const scope = Math.floor(group / locales.length) % 3 === 0 ? 'project' : 'timeline';
    const query = new URLSearchParams({ layer: sample.layer, locale, ...sample.filters });
    let route = '/api/sessions';
    if (scope === 'timeline') {
      route = `/api/sessions/${encodeURIComponent(sample.sessionId)}/timeline`;
      const limit = [1, 15, 50][group % 3];
      const offset = group % 4 === 0 ? 0 : Math.floor(sample.position / limit) * limit;
      query.set('limit', String(limit));
      query.set('offset', String(offset));
    }
    return { category, scope, path: `${route}?${query}` };
  });
  return { queries, categories: available.map(([category]) => category) };
}

function summarize(value) {
  if (value === undefined) return { missing: true };
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.length > 160 ? `${value.slice(0, 160)}…` : value;
  if (Array.isArray(value)) return { arrayLength: value.length };
  return { keys: Object.keys(value).sort() };
}

function firstDifference(server, site, pointer = '') {
  if (Object.is(server, site)) return null;
  if (!server || !site || typeof server !== 'object' || typeof site !== 'object'
      || Array.isArray(server) !== Array.isArray(site)) {
    return { pointer, server: summarize(server), site: summarize(site) };
  }
  if (Array.isArray(server) && server.length !== site.length) {
    return { pointer, server: summarize(server), site: summarize(site) };
  }
  const keys = [...new Set([...Object.keys(server), ...Object.keys(site)])];
  for (const key of keys) {
    const segment = key.replace(/~/g, '~0').replace(/\//g, '~1');
    const difference = firstDifference(Object.hasOwn(server, key) ? server[key] : undefined,
      Object.hasOwn(site, key) ? site[key] : undefined, `${pointer}/${segment}`);
    if (difference) return difference;
  }
  return null;
}

async function serverRequest(origin, route) {
  const response = await fetch(new URL(route, origin));
  const body = await response.json();
  if (response.ok) return { status: response.status, body };
  return { status: response.status, code: body.code, message: body.error };
}

async function staticRequest(transport, route) {
  try {
    return { status: 200, body: await transport.request(route) };
  } catch (error) {
    return { status: error.status, code: error.code, message: error.message };
  }
}

function sampleStaticExport(options) {
  return require('../src/frozen-export-context').withFrozenCodexPresentation(() => sampleFrozenExport(options));
}

async function sampleFrozenExport({ site, samples, seed, ...historyOptions }) {
  const transport = await loadStaticTransport(DOCUMENT_URL, { fetchImpl: diskFetch(site) });
  if (!transport) throw new Error('The site has no static-config.json.');
  const service = await createHistoryService({ source: 'codex', ...historyOptions });
  let server;
  try {
    server = service.createViewerServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const serverState = await serverRequest(origin, '/api/state');
    if (serverState.status !== 200) throw new Error('The fixed-scope viewer state is unavailable.');
    const projection = { indexRevision: transport.config.dataVersion, sourceHome: serverState.body.sourceHome };
    const { queries, categories } = await service.withIndexedSnapshot(index => selectQueries(index, transport.config.locales, seed, samples));
    const mismatches = [];
    for (const query of queries) {
      const [http, disk] = await Promise.all([serverRequest(origin, query.path), staticRequest(transport, query.path)]);
      const difference = firstDifference(portableProjection(http, projection), disk);
      if (difference) mismatches.push({ ...query, firstDifference: difference });
    }
    return { dataVersion: transport.config.dataVersion, seed, samples: queries.length, categories, mismatches };
  } finally {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    service.close();
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    'codex-home': { type: 'string' }, repo: { type: 'string' }, site: { type: 'string' },
    'project-path-semantics': { type: 'string' }, 'path-config': { type: 'string' },
    samples: { type: 'string', default: '200' }, seed: { type: 'string', default: '1' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: node scripts/static-export-parity.js --codex-home <dir> --repo <recorded root> --site <dir> [--project-path-semantics posix|windows] [--path-config <file>] [--samples 200] [--seed 1]');
    return;
  }
  if (!values['codex-home'] || !values.repo || !values.site) throw new Error('--codex-home, --repo and --site are required.');
  const samples = Number(values.samples);
  const seed = Number(values.seed);
  if (!Number.isSafeInteger(samples) || samples < 1 || !Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new Error('--samples must be a positive integer and --seed must be an unsigned 32-bit integer.');
  }
  const report = await sampleStaticExport({ codexHome: values['codex-home'], repo: values.repo, site: values.site,
    projectPathSemantics: values['project-path-semantics'], pathConfig: values['path-config'], samples, seed });
  console.log(JSON.stringify(report, null, 2));
  if (report.mismatches.length) process.exitCode = 1;
}

if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = { sampleStaticExport };
