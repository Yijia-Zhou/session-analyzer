'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { test } = require('node:test');
const { createStaticExportFixture } = require('../scripts/static-export-fixture');
const { readTree } = require('../scripts/static-export-tree-hash');
const { exportStaticSite, parseStaticExportArgs } = require('../src/static-export');
const { createStaticWriter, HARD_FILE_BYTES } = require('../src/static-export-files');
const { decodeStaticReference, staticReferenceFromEvent } = require('../src/shared/static-reference');
const { portableSourcePath, portableStatePayload, staticBudgetBytes } = require('../src/shared/static-projection');
const { __testOnly: { formatResetTime } } = require('../src/codex');
const { withFrozenCodexPresentation } = require('../src/frozen-export-context');
const { readStaticMetadata } = require('../src/shared/static-metadata');
const { createCodexLegacyRawOwnerBuilder } = require('../src/codex-legacy-raw-owners');
const { trustedPolicy } = require('../src/legacy-raw-owner-budget');

function optionsFor(fixture, out, overrides) {
  return { source: 'codex', codexHome: fixture.codexHome, repo: fixture.repo, projectPathSemantics: 'posix', out, ...overrides };
}

test('CLI distinguishes frozen source paths, explicit scope and output options', () => {
  const values = ['--source', 'codex', '--codex-home', 'C:\\frozen-codex', '--repo', '/synthetic/source', '--out', './export'];
  const options = parseStaticExportArgs([...values, '--project-path-semantics', 'posix', '--no-raw', '--force', '--locales', 'zh-CN']);
  assert.equal(options.codexHome, 'C:\\frozen-codex');
  assert.equal(options.repo, '/synthetic/source');
  assert.deepEqual(options.locales, ['zh-CN']);
  assert.equal(options.raw, false);
  assert.equal(options.force, true);
  assert.equal(parseStaticExportArgs([...values, '--overlay', './overlay']).overlay, './overlay');
  const homeOptions = parseStaticExportArgs([...values, '--home-url', '../', '--home-label', 'Portal',
    '--description', 'Synthetic trace archive', '--canonical-url', 'https://example.test/case/']);
  assert.equal(homeOptions.homeUrl, '../');
  assert.equal(homeOptions.homeLabel, 'Portal');
  assert.equal(homeOptions.description, 'Synthetic trace archive');
  assert.equal(homeOptions.canonicalUrl, 'https://example.test/case/');
  assert.throws(() => parseStaticExportArgs([...values, '--description', 'line1\nline2']), /without control characters/);
  assert.throws(() => parseStaticExportArgs([...values, '--canonical-url', '/relative/path']), /absolute HTTP\(S\) URL/);
  assert.throws(() => parseStaticExportArgs([...values, '--canonical-url', 'https://user:pass@example.test/']), /without credentials/);
  assert.throws(() => parseStaticExportArgs([...values, '--canonical-url', 'https://example.test/case/#ref=1']), /fragments/);
  assert.throws(() => parseStaticExportArgs([...values, '--canonical-url', 'https://example.test/case/#']), /fragments/);
  assert.throws(() => parseStaticExportArgs([...values, '--canonical-url', 'https://example.test/case/?a=1#']), /fragments/);
  assert.throws(() => parseStaticExportArgs([...values, '--home-label', 'Portal']), /--home-label requires --home-url/);
  assert.throws(() => parseStaticExportArgs([...values, '--home-url', 'javascript:alert(1)']), /relative URL or an absolute HTTP\(S\) URL/);
  assert.throws(() => parseStaticExportArgs([...values, '--home-url', 'https://user:pass@example.test/']), /without credentials/);
  assert.throws(() => parseStaticExportArgs([...values, '--overlay']), /Missing value/);
  assert.throws(() => parseStaticExportArgs([...values, '--max-file-bytes', String(HARD_FILE_BYTES + 1)]), /positive integer/);
});

test('static references encode recorded coordinates and reject ambiguous file spellings', () => {
  const event = { id: 'generated-event-id', layer: 'main', kind: 'message', subtype: 'user',
    sourceLocator: { type: 'jsonl_line', file: '源/rollout.jsonl', line: 5 } };
  const reference = staticReferenceFromEvent('session-id', event);
  assert.equal(staticReferenceFromEvent('session-id', { ...event, id: 'changed', kind: 'message_subtype' }), reference);
  assert.deepEqual(decodeStaticReference(reference), { sessionId: 'session-id', layer: 'main', file: '源/rollout.jsonl', line: 5 });
  assert.equal(staticReferenceFromEvent('session-id', { ...event, sourceLocator: { ...event.sourceLocator, file: '../../tmp/unsafe' } }), '');
  assert.equal(decodeStaticReference('sf1.is.not.an.anchor'), null);
});

test('source-relative folder rules compare a Windows source home case-insensitively', () => {
  assert.equal(portableSourcePath('c:\\users\\alice\\codexhome\\sessions', 'C:\\Users\\Alice\\CodexHome'), 'sessions');
  assert.equal(portableSourcePath('/path/codexhomes/sessions', '/path/codexhome'), '');
});

test('live Raw index memory accounting does not depend on exporter paths in static state', () => {
  const state = (accountedBytes) => ({ indexDiagnostics: { legacyRawLookup: { entryCount: 23, accountedBytes } } });
  const config = { dataVersion: 'version', locales: ['en'], capabilities: { raw: true } };
  const portable = portableStatePayload(state(872), config, '/one/source');
  assert.deepEqual(portable, portableStatePayload(state(887), config, 'C:\\Other\\Source'));
  assert.deepEqual(portable.indexDiagnostics.legacyRawLookup, { entryCount: 23, accountedBytes: null });
  const capacity = portableStatePayload({ indexDiagnostics: { legacyRawLookup: {
    limitName: 'payload_bytes', limit: 800, observedLowerBound: 872,
  } } }, config, '/one/source');
  assert.deepEqual(capacity.indexDiagnostics.legacyRawLookup, { limitName: 'payload_bytes', limit: 800, observedLowerBound: null });
});

test('frozen Raw lookup uses equal admission budgets for both separator spellings', async () => {
  function build(file, options) {
    return withFrozenCodexPresentation(async () => {
      const builder = createCodexLegacyRawOwnerBuilder(options);
      try {
        await builder.observeSession({ id: 'session', sourceKind: 'codex', sourceFile: file, lineCount: 1,
          rawEvents: [{ rawId: 'session:raw:1', source: { file, line: 1 } }] });
        return await builder.finish();
      } finally {
        builder.dispose();
      }
    });
  }
  const result = await build('2026/rollout.jsonl');
  const policy = trustedPolicy({ payloadBytes: result.accountedBytes });
  assert.equal(result.status, 'available');
  assert.deepEqual(await build('2026\\rollout.jsonl', { policy }), result);
});

test('frozen reset labels use UTC without consulting the day of export', async () => {
  const value = '2030-01-02T03:04:05';
  const reset = await withFrozenCodexPresentation(async () => {
    await Promise.resolve();
    return [formatResetTime(value, new Date('2030-01-02')), formatResetTime(value, new Date('2030-01-03'))];
  });
  assert.deepEqual(reset, ['2030-01-02T03:04:05.000Z', '2030-01-02T03:04:05.000Z']);
});

test('readAround byte budget excludes physical image URL spelling', () => {
  const event = (src) => ({ id: 'recorded-event', detail: { images: [{ src, mimeType: 'image/png' }] } });
  assert.equal(staticBudgetBytes(event('/api/sessions/s/events/e/image-previews/p')),
    staticBudgetBytes(event(`./data/${'a'.repeat(64)}/img/01.png`)));
});

test('export is reproducible after relocation and never publishes the exporter home', async (t) => {
  const fixture = await createStaticExportFixture();
  t.after(() => fs.rm(fixture.directory, { recursive: true, force: true }));
  const before = path.join(fixture.directory, 'original-site');
  const after = path.join(fixture.directory, 'new-site');
  const relocated = path.join(fixture.directory, 'host-specific-sentinel');
  await fs.cp(fixture.codexHome, relocated, { recursive: true });
  const original = await exportStaticSite(optionsFor(fixture, before));
  const moved = await exportStaticSite(optionsFor(fixture, after, { codexHome: relocated }));
  assert.deepEqual(original, moved);
  const beforeFiles = await readTree(before);
  assert.deepEqual(beforeFiles, await readTree(after));
  assert.equal(original.fileCount, beforeFiles.length);
  assert.equal(original.totalBytes, beforeFiles.reduce((total, entry) => total + entry.bytes, 0));
  assert.match(await fs.readFile(path.join(before, 'index.html'), 'utf8'), /name="session-analyzer-static-export"/);
  assert.doesNotMatch(await fs.readFile(path.join(__dirname, '../public/index.html'), 'utf8'), /name="session-analyzer-static-export"/);
  const versionDir = `data/${original.dataVersion}/`;
  const manifest = JSON.parse(await fs.readFile(path.join(before, versionDir, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.files, beforeFiles.filter((entry) => entry.path.startsWith(versionDir) && entry.path !== `${versionDir}manifest.json`)
    .map((entry) => ({ ...entry, path: entry.path.slice(versionDir.length) })));
  const paths = new Set();
  for (const { path: file } of beforeFiles) {
    assert.ok(file.length <= 150);
    assert.doesNotMatch(file, /[<>:"\\|?*]/);
    assert.ok(!paths.has(file.toLowerCase()));
    paths.add(file.toLowerCase());
    assert.ok(file.split('/').every((segment) => !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(segment)));
    const contents = await fs.readFile(path.join(after, file));
    assert.ok(!contents.includes('host-specific-sentinel'), file);
    if (file !== 'assets/app.js') assert.ok(!contents.includes(os.homedir()), file);
  }
});

test('export replacement guards source data and a failed rebuild preserves an existing site', async (t) => {
  const fixture = await createStaticExportFixture();
  t.after(() => fs.rm(fixture.directory, { recursive: true, force: true }));
  const out = path.join(fixture.directory, 'site');
  await fs.mkdir(out);
  const existing = path.join(out, 'keep.txt');
  await fs.writeFile(existing, 'user data');
  await assert.rejects(exportStaticSite(optionsFor(fixture, out, { force: true })), /previous Session Analyzer export/);
  assert.equal(await fs.readFile(existing, 'utf8'), 'user data');
  await assert.rejects(exportStaticSite(optionsFor(fixture, path.join(fixture.codexHome, 'site'), { force: true })), /protected directory/);
  await assert.rejects(exportStaticSite(optionsFor(fixture, fixture.directory, { force: true })), /protected directory/);
  await fs.unlink(existing);
  const first = await exportStaticSite(optionsFor(fixture, out));
  const defaultConfig = JSON.parse(await fs.readFile(path.join(out, 'static-config.json'), 'utf8'));
  assert.equal(defaultConfig.siteLabel, undefined);
  assert.equal(defaultConfig.home, undefined);
  const firstHtml = await fs.readFile(path.join(out, 'index.html'), 'utf8');
  assert.doesNotMatch(firstHtml, /og:title|twitter:card|rel="canonical"|name="description"/);
  const beforeFailure = await readTree(out);
  await assert.rejects(exportStaticSite(optionsFor(fixture, out, { force: true, repo: '/no-matching-project' })), /No sessions matched/);
  assert.deepEqual(await readTree(out), beforeFailure);
  const second = await exportStaticSite(optionsFor(fixture, out, {
    force: true, raw: false, locales: ['zh-CN'], title: "Scoped 'traces' \"v1\" $& <tag>", maxFileBytes: 40_000,
    homeUrl: '../', homeLabel: 'Portal & Co',
    description: "Audit of 'PBE' \"C6\" $& <Q_s>", canonicalUrl: 'https://example.test/pbe/?a=1&b=2',
  }));
  assert.notEqual(second.dataVersion, first.dataVersion);
  const files = await readTree(out);
  assert.ok(files.every((file) => !file.path.includes(`/${first.dataVersion}/`) && !/\/s\/[^/]+\/raw\//.test(file.path)));
  assert.ok(second.warnings.some((entry) => entry.code === 'FILE_ABOVE_CHUNK_TARGET'));
  const secondHtml = await fs.readFile(path.join(out, 'index.html'), 'utf8');
  assert.ok(secondHtml.includes(`<title>Scoped 'traces' "v1" $&amp; &lt;tag&gt;</title>`));
  assert.ok(secondHtml.includes('<meta name="description" content="Audit of &#39;PBE&#39; &quot;C6&quot; $&amp; &lt;Q_s&gt;">'));
  assert.ok(secondHtml.includes('<link rel="canonical" href="https://example.test/pbe/?a=1&amp;b=2">'));
  assert.ok(secondHtml.includes('<meta property="og:type" content="website">'));
  assert.ok(secondHtml.includes('<meta property="og:site_name" content="Portal &amp; Co">'));
  assert.ok(secondHtml.includes('<meta property="og:title" content="Scoped &#39;traces&#39; &quot;v1&quot; $&amp; &lt;tag&gt;">'));
  assert.ok(secondHtml.includes('<meta property="og:description" content="Audit of &#39;PBE&#39; &quot;C6&quot; $&amp; &lt;Q_s&gt;">'));
  assert.ok(secondHtml.includes('<meta property="og:url" content="https://example.test/pbe/?a=1&amp;b=2">'));
  assert.ok(secondHtml.includes('<meta name="twitter:card" content="summary">'));
  assert.ok(secondHtml.includes('<meta name="twitter:title" content="Scoped &#39;traces&#39; &quot;v1&quot; $&amp; &lt;tag&gt;">'));
  assert.ok(secondHtml.includes('<meta name="twitter:description" content="Audit of &#39;PBE&#39; &quot;C6&quot; $&amp; &lt;Q_s&gt;">'));
  const secondConfig = JSON.parse(await fs.readFile(path.join(out, 'static-config.json'), 'utf8'));
  assert.equal(secondConfig.siteLabel, "Scoped 'traces' \"v1\" $& <tag>");
  assert.deepEqual(secondConfig.home, { url: '../', label: 'Portal & Co' });
});

test('dataVersion reacts to each content option independently', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'static-version-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const codexHome = path.join(directory, 'codex-home');
  const repo = '/synthetic/version-test';
  const id = '00000000-0000-4000-8000-000000000001';
  const timestamp = '2026-01-02T09:00:00.000Z';
  const sessions = path.join(codexHome, 'sessions');
  const transcript = path.join(sessions, `rollout-2026-01-02T09-00-00-${id}.jsonl`);
  await fs.mkdir(sessions, { recursive: true });
  const message = (text) => ({ timestamp, type: 'event_msg', payload: { type: 'user_message', message: text } });
  const original = [
    { timestamp, type: 'session_meta', payload: { id, cwd: repo, timestamp, cli_version: '0.172.0' } },
    message('Synthetic event for versioning'),
  ];
  await fs.writeFile(transcript, `${original.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const pathConfig = path.join(directory, 'path-config.json');
  await fs.writeFile(pathConfig, JSON.stringify({ codex: { home: codexHome, projectPathRules: [
    { scope: 'container', path: 'sessions', interpretation: 'posix' },
  ] } }));
  const fixture = { codexHome, repo };
  const baseline = await exportStaticSite(optionsFor(fixture, path.join(directory, 'baseline')));
  const variants = {
    raw: { raw: false },
    locales: { locales: ['en'] },
    chineseOnly: { locales: ['zh-CN'] },
    maxFileBytes: { maxFileBytes: 32_768 },
    title: { title: 'Synthetic version check' },
    description: { description: 'Synthetic trace summary' },
    canonicalUrl: { canonicalUrl: 'https://example.test/synthetic/' },
    homeUrl: { homeUrl: '../' },
    homeLabel: { homeUrl: '../', homeLabel: 'Portal' },
    pathConfig: { pathConfig },
  };
  const versions = new Map();
  for (const [name, overrides] of Object.entries(variants)) {
    const changed = await exportStaticSite(optionsFor(fixture, path.join(directory, name), overrides));
    assert.notEqual(changed.dataVersion, baseline.dataVersion, name);
    assert.equal(changed.sessionCount, baseline.sessionCount, name);
    versions.set(name, changed.dataVersion);
  }
  assert.notEqual(versions.get('homeUrl'), versions.get('homeLabel'));
  assert.notEqual(versions.get('description'), versions.get('canonicalUrl'));
  const descOnlyHtml = await fs.readFile(path.join(directory, 'description', 'index.html'), 'utf8');
  assert.match(descOnlyHtml, /<meta name="description" content="Synthetic trace summary">/);
  assert.doesNotMatch(descOnlyHtml, /rel="canonical"|og:url|og:site_name/);
  const canonOnlyHtml = await fs.readFile(path.join(directory, 'canonicalUrl', 'index.html'), 'utf8');
  assert.match(canonOnlyHtml, /<link rel="canonical" href="https:\/\/example\.test\/synthetic\/">/);
  assert.match(canonOnlyHtml, /<meta property="og:url" content="https:\/\/example\.test\/synthetic\/">/);
  assert.doesNotMatch(canonOnlyHtml, /name="description"|og:description|twitter:description|og:site_name/);
  const reordered = await exportStaticSite(optionsFor(fixture, path.join(directory, 'reordered-locales'), { locales: ['zh-CN', 'en'] }));
  assert.equal(reordered.dataVersion, baseline.dataVersion);
  await fs.appendFile(transcript, `${JSON.stringify(message('Additional record in the frozen input'))}\n`);
  const extended = await exportStaticSite(optionsFor(fixture, path.join(directory, 'modified-input')));
  assert.notEqual(extended.dataVersion, baseline.dataVersion);
});

test('chunk writer admits an oversized record as one file and rejects a hard-limit record', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'static-chunk-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const writer = createStaticWriter(root, 'data/version', 64);
  const chunks = await writer.blocks('rows', [{ text: 'a' }, { text: 'x'.repeat(80) }, { text: 'b' }], 'events');
  assert.equal(chunks.length, 3);
  assert.equal(writer.warnings.length, 1);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'data/version', chunks[1]), 'utf8')), [{ text: 'x'.repeat(80) }]);
  await assert.rejects(writer.write('large.json', Buffer.alloc(HARD_FILE_BYTES + 1), 'events', { unit: 'synthetic record' }),
    /synthetic record.*above/);
  await assert.rejects(fs.stat(path.join(root, 'data/version/large.json')), { code: 'ENOENT' });
});

test('splittable nested metadata fits the byte target and reads back unchanged', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'static-metadata-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dataRoot = 'data/version';
  const writer = createStaticWriter(root, dataRoot, 1024);
  const sessions = Array.from({ length: 100 }, (_, index) => ({ id: `session-${index}`, title: `会话 ${index}`, metadata: { counts: [index, index + 1] } }));
  const original = { sessions, rawFiles: Object.fromEntries(sessions.map((session) => [session.id, [session.id]])) };
  await writer.json('catalog.json', original, 'index');
  const load = (file) => fs.readFile(path.join(root, dataRoot, file), 'utf8').then(JSON.parse);
  assert.deepEqual(await readStaticMetadata(await load('catalog.json'), load), original);
  assert.ok(writer.entries.size > 2);
  assert.equal(writer.warnings.length, 0);
});
