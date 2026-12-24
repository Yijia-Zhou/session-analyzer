'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const vm = require('node:vm');
const { test } = require('node:test');
const { startHistoryServer } = require('../src/history-server');
const { exportStaticSite } = require('../src/static-export');
const { sha256 } = require('../src/static-export-files');
const { createStaticExportFixture } = require('../scripts/static-export-fixture');
const { readTree } = require('../scripts/static-export-tree-hash');
const { loadStaticTransport } = require('../src/browser/static-transport');
const { createPublisherOverlayFixture } = require('./helpers/publisher-overlay-fixture');

function loadFrom(out) {
  return loadStaticTransport('https://example.test/subpath/', {
    fetchImpl: async (url) => new Response(await fs.readFile(path.join(out, url.pathname.slice('/subpath/'.length)))),
  });
}

const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));

test('the plain export matches the frozen data and agent text snapshot', async (t) => {
  const { directory, codexHome, repo } = await createStaticExportFixture();
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const out = path.join(directory, 'site');
  const report = await exportStaticSite({ source: 'codex', codexHome, repo, projectPathSemantics: 'posix', agentText: true, out });
  assert.equal(report.sessionCount, 5);
  assert.deepEqual(report.diagnosticCounts, {
    CODEX_CURRENT_ROLLOUT_UNAVAILABLE: 1,
    CODEX_HISTORY_HEAD_INFERRED: 5,
  });
  const files = await readTree(out, { snapshot: true });
  assert.equal(sha256(JSON.stringify(files)), 'cbc44eafe8b9da67227a5b89784071ef3a13946b72fe0871624f5464622bcf79',
    'Regenerate with node scripts/static-export-tree-hash.js --snapshot');
});

test('publisher additions preserve exact source hashing, project search and text evidence', async (t) => {
  const fixture = await createPublisherOverlayFixture(t);
  const { overlay, directory, events, options, service, userSource, translationText } = fixture;
  const out = path.join(directory, 'site');
  const baselineDir = path.join(directory, 'base');
  const baseline = await exportStaticSite({ ...options, out: baselineDir, agentText: true });
  const cases = path.join(directory, 'cases.json');
  await fs.writeFile(cases, JSON.stringify([{ title: 'Synthetic case', sessionIds: [fixture.sessionIds[0]] }]));
  const report = await exportStaticSite({ ...options, overlay, out, agentText: true, agentCases: cases });
  assert.notEqual(report.dataVersion, baseline.dataVersion);
  assert.deepEqual(report.overlay, { annotations: 4, byKind: { 'turning-point': 1, 'dead-end': 1, verification: 1, retraction: 1 },
    translations: 2, translatedEvents: 3, draftWarnings: 1 });
  assert.equal(report.warnings.filter(({ code }) => code === 'OVERLAY_DRAFT_ANNOTATION').length, 1);
  assert.deepEqual(await readJson(path.join(out, 'export-report.json')), report);
  const config = await readJson(path.join(out, 'static-config.json'));
  assert.equal(config.capabilities.overlay, true);
  const site = await loadFrom(out);
  const base = await loadFrom(baselineDir);
  const query = '/api/sessions?q=translation-only+needle';
  assert.deepEqual((await site.request(query)).sessions, (await base.request(query)).sessions);
  const data = path.join(out, 'data', report.dataVersion);
  const manifest = await readJson(path.join(data, config.overlay));
  assert.equal(manifest.dataVersion, report.dataVersion);
  const translations = (await Promise.all(manifest.translationPaths.map((file) => readJson(path.join(data, file))))).flat();
  assert.equal(translations[0].sourceSha256, sha256(userSource));
  assert.notEqual(translations[0].sourceSha256, sha256(userSource.replace(/\r\n|\r/gu, '\n')));
  assert.equal(translations[0].occurrences.length, 2);
  assert.equal(translations[0].text, translationText);
  assert.deepEqual(translations[0].occurrences.map(({ sessionId, eventId }) => ({ sessionId, eventId })),
    events.map(({ user_message }) => user_message));
  const annotationShards = (await Promise.all(manifest.annotationPaths.map((file) => readJson(path.join(data, file))))).flat();
  const findMath = (nodes) => {
    for (const node of nodes || []) {
      if (node && typeof node === 'object') {
        if (node.tag === 'math-inline' || node.tag === 'math-block') return node;
        const found = findMath(node.children);
        if (found) return found;
      }
    }
    return null;
  };
  assert.deepEqual(findMath(annotationShards[0].markdown.zh), { tag: 'math-inline', tex: 'x', raw: '\\(x\\)' });
  assert.deepEqual(findMath(translations[0].markdown), { tag: 'math-inline', tex: 'x', raw: '\\(x\\)' });
  const viewerPath = '/api/sessions/' + events[0].user_message.sessionId + '/events/'
    + encodeURIComponent(events[0].user_message.eventId) + '/detail';
  const detail = await site.request(viewerPath);
  assert.deepEqual(detail, await base.request(viewerPath));
  assert.match(detail.timelineSections.find(({ type }) => type === 'markdown').html, /<p>Open SPEC\.md\.<\/p>/u);
  const index = await readJson(path.join(out, 'agents/index.json'));
  const blocks = await Promise.all(index.blocks.map(async ({ path: name }) => fs.readFile(path.join(out, name), 'utf8')));
  const body = blocks.find((block) => block.includes('- Event ID: `' + events[0].user_message.eventId + '`'));
  const { items: [hit] } = await service.execute('search', { query: '原始问题', kind: 'user_message', session: events[0].user_message.sessionId,
    presentation: 'full', limit: 1 });
  const read = await service.execute('read', { refs: [hit.ref], parts: ['message'], textFormat: 'text', presentation: 'full' });
  const literal = read.items[0].parts[0].text;
  assert.equal(literal, '[Message]\n' + userSource);
  const indent = (value) => '    ' + value.replace(/\r\n|\r|\n/gu, '$&    ');
  assert.ok(body.includes(indent(literal) + '\n\n### Publisher additions'));
  assert.ok(body.includes(indent(translationText).trimStart()));
  assert.ok(body.includes('中文标题: 合成注释 1') && body.includes('English title: Synthetic turning-point'));
  assert.ok(body.indexOf('Synthetic turning-point') < body.indexOf('Synthetic dead-end'));
  assert.ok(body.includes('Machine translation / 机器翻译: synthetic model'));
  const llms = await fs.readFile(path.join(out, 'llms.txt'), 'utf8');
  assert.match(llms, /## Turning points \/ 转折点\n[\s\S]*### Synthetic case\n/u);
  const [, blockPath, anchor, viewer] = llms.match(/\]\((agents\/sessions\/[^)#]+)#(event-[a-f0-9]+)\) \(draft \/ 草稿\) · \[Viewer \/ 查看器\]\((index\.html#[^)]+)\)/u);
  assert.ok((await fs.readFile(path.join(out, blockPath), 'utf8')).includes('id="' + anchor + '"'));
  const ref = new URL(viewer, 'https://example.test/subpath/').hash;
  const resolved = await site.request('/api/history/resolve?' + new URLSearchParams({ ref: new URLSearchParams(ref.slice(1)).get('ref') }));
  assert.equal(resolved.target.eventId, events[0].user_message.eventId);
  assert.match(llms, /## Other trail nodes \/ 其他导览节点\n/u);
  for (const kind of ['dead-end', 'verification', 'retraction']) {
    const match = llms.match(new RegExp(`- \\[${kind}\\] \\[Synthetic ${kind}[^\\]]*\\]\\((agents\\/sessions\\/[^)#]+)#(event-[a-f0-9]+)\\) · \\[Viewer \\/ 查看器\\]\\((index\\.html#[^)]+)\\)`, 'u'));
    assert.ok(match, `Missing ${kind} in Other trail nodes`);
    assert.ok((await fs.readFile(path.join(out, match[1]), 'utf8')).includes('id="' + match[2] + '"'));
    const otherRef = new URL(match[3], 'https://example.test/subpath/').hash;
    const otherResolved = await site.request('/api/history/resolve?' + new URLSearchParams({ ref: new URLSearchParams(otherRef.slice(1)).get('ref') }));
    assert.ok(otherResolved.target.eventId);
  }
  assert.equal(await fs.readFile(path.join(baselineDir, 'assets/app.js'), 'utf8'), await fs.readFile(path.join(out, 'assets/app.js'), 'utf8'));
  // JSON member order and formatting are not part of the publication digest.
  await fs.writeFile(path.join(overlay, 'annotations.json'), JSON.stringify({
    annotations: fixture.annotations.map((entry) => Object.fromEntries(Object.entries(entry).reverse())), schemaVersion: 1,
  }));
  const canonical = await exportStaticSite({ ...options, overlay, out: path.join(directory, 'canonical'), agentText: true, agentCases: cases });
  assert.equal(canonical.dataVersion, report.dataVersion);
  await fixture.writeOverlay({ translations: [{ ...fixture.translations[0], text: 'Different translation' }, fixture.translations[1]] });
  const changed = await exportStaticSite({ ...options, overlay, out: path.join(directory, 'changed'), agentText: true, agentCases: cases });
  assert.notEqual(changed.dataVersion, report.dataVersion);
  const uncased = path.join(directory, 'uncased');
  await exportStaticSite({ ...options, overlay, out: uncased, agentText: true });
  assert.match(await fs.readFile(path.join(uncased, 'llms.txt'), 'utf8'), /## Turning points[\s\S]+### [^\n]+\n\n- \[Synthetic turning-point/u);
});

test('overlay preflight aggregates format errors before touching the transcript source', async (t) => {
  const fixture = await createPublisherOverlayFixture(t);
  const { events, overlay, directory, repo } = fixture;
  const out = path.join(directory, 'site');
  const { author: _author, ...missingAuthor } = fixture.annotations[0];
  const { model: _model, ...missingModel } = fixture.translations[0];
  await fixture.writeOverlay({
    annotations: [missingAuthor],
    translations: [missingModel, { ...fixture.translations[0], occurrences: [events[0].user_message] }],
  });
  await fs.writeFile(path.join(overlay, 'unexpected.json'), '{}');
  const run = promisify(execFile);
  await assert.rejects(run(process.execPath, ['server.js', 'export-static', '--source', 'codex',
    '--codex-home', path.join(directory, 'missing-source'), '--repo', repo, '--project-path-semantics', 'posix',
    '--out', out, '--overlay', overlay]), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Invalid publisher overlay format/u);
    for (const message of ['unexpected overlay entry', 'annotations[0].author', 'translations[0].model',
      'duplicate translation for this occurrence']) assert.ok(error.stderr.includes(message), error.stderr);
    assert.doesNotMatch(error.stderr, /missing-source|unknown session/u);
    return true;
  });
  await assert.rejects(fs.stat(out), { code: 'ENOENT' });
});

test('valid overlay structure can report all reference, type and stale-hash errors', async (t) => {
  const fixture = await createPublisherOverlayFixture(t);
  const { events, overlay, directory, options } = fixture;
  const out = path.join(directory, 'site');
  const annotation = fixture.annotations[0];
  await fixture.writeOverlay({
    annotations: [{ ...annotation, eventId: 'missing-event' }, { ...annotation, sessionId: 'missing-session' }],
    translations: [{ ...fixture.translations[0], sourceSha256: '0'.repeat(64),
      occurrences: [events[0].user_message, events[0].warning] }],
  });
  await assert.rejects(exportStaticSite({ ...options, overlay, out }), (error) => {
    assert.match(error.message, /Invalid publisher overlay references/u);
    for (const message of ['unknown Main or Protocol event', 'unknown session', 'sourceSha256 mismatch',
      'translation requires a message event']) assert.ok(error.message.includes(message), error.message);
    return true;
  });
  await assert.rejects(fs.stat(out), { code: 'ENOENT' });
});

test('documented source hash command preserves Unicode, CRLF and lone CR in the host shell', async (t) => {
  const { options, directory, events, userSource } = await createPublisherOverlayFixture(t);
  const server = await startHistoryServer({ ...options, port: 0 });
  t.after(() => server.close());
  const { items: [hit] } = await server.service.execute('search', {
    query: '原始问题', kind: 'user_message', session: events[0].user_message.sessionId, presentation: 'full', limit: 1,
  });
  const sourceDoc = await fs.readFile(path.join(__dirname, '../docs/usage/static-overlay.md'), 'utf8');
  const windows = process.platform === 'win32';
  const language = windows ? 'powershell' : 'sh';
  const snippets = [...sourceDoc.matchAll(/^\x60{3}(powershell|sh)\r?\n([\s\S]*?)^\x60{3}\r?$/gmu)];
  const nativeSnippet = snippets.find(([, name, body]) => name === language && body.includes("history read --ref 'REF'"));
  assert.ok(nativeSnippet);
  const script = path.join(directory, windows ? 'digest.ps1' : 'digest.sh');
  const preamble = windows ? '\uFEFF$ErrorActionPreference = "Stop"\n[Console]::OutputEncoding = [Text.Encoding]::GetEncoding(936)\n' : '';
  await fs.writeFile(script, preamble + nativeSnippet[2].replace("history read --ref 'REF'",
    "history read --endpoint " + server.endpoint + " --ref '" + hit.ref + "'"), 'utf8');
  const args = windows ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script] : [script];
  const { stdout } = await promisify(execFile)(windows ? 'powershell.exe' : 'sh', args, {
    cwd: path.join(__dirname, '..'), timeout: 30_000,
  });
  assert.equal(stdout.trim(), sha256(userSource));
});

test('overlay accepts an empty directory and rejects malformed data in either file', async (t) => {
  const fixture = await createPublisherOverlayFixture(t);
  const { overlay, directory, options } = fixture;
  for (const name of ['annotations.json', 'translations.json']) await fs.unlink(path.join(overlay, name));
  const out = path.join(directory, 'site');
  const report = await exportStaticSite({ ...options, overlay, out });
  const config = await readJson(path.join(out, 'static-config.json'));
  assert.equal(config.capabilities.overlay, true);
  assert.equal(config.sessionTitles, undefined);
  assert.equal(report.overlay.annotations + report.overlay.translatedEvents, 0);
  assert.equal(report.overlay.sessionTitles, undefined);
  await assert.rejects(fs.stat(path.join(out, 'data', report.dataVersion, 'overlay/sessions.json')), { code: 'ENOENT' });
  await fs.writeFile(path.join(overlay, 'annotations.json'), 'not json');
  await fs.writeFile(path.join(overlay, 'translations.json'), JSON.stringify({ schemaVersion: 2 }));
  await fs.writeFile(path.join(overlay, 'sessions.json'), JSON.stringify({
    schemaVersion: 1,
    sessions: [
      { sessionId: fixture.sessionIds[0], title: {}, extra: 1 },
      { sessionId: fixture.sessionIds[0], title: { en: '   ' } },
    ],
  }));
  await assert.rejects(exportStaticSite({ ...options, overlay, out: path.join(directory, 'invalid') }), (error) => {
    assert.match(error.message, /annotations.json: cannot read UTF-8 JSON/u);
    assert.match(error.message, /translations.json.schemaVersion: expected 1/u);
    assert.match(error.message, /translations.json.translations: expected an array/u);
    assert.match(error.message, /sessions.json.sessions\[0\].extra: unknown field/u);
    assert.match(error.message, /sessions.json.sessions\[0\].title: expected at least one of en, zh/u);
    assert.match(error.message, /sessions.json.sessions\[1\].title.en: expected a nonempty string/u);
    return true;
  });
});

test('overlay sessions.json localizes session titles, reacts to dataVersion, and degrades gracefully on 404', async (t) => {
  const fixture = await createPublisherOverlayFixture(t);
  const { overlay, directory, options, sessionIds } = fixture;
  const plainOut = path.join(directory, 'no-sessions');
  const plainReport = await exportStaticSite({ ...options, overlay, out: plainOut, agentText: true });

  await fixture.writeOverlay({
    sessions: [
      { sessionId: sessionIds[0], title: { en: 'English Title One' } },
      { sessionId: sessionIds[1], title: { en: 'English Title Two', zh: '中文覆盖标题二' } },
    ],
  });
  const out = path.join(directory, 'with-sessions');
  const report = await exportStaticSite({ ...options, overlay, out, agentText: true });
  assert.notEqual(report.dataVersion, plainReport.dataVersion);
  assert.equal(report.overlay.sessionTitles, 2);

  const config = await readJson(path.join(out, 'static-config.json'));
  assert.equal(config.sessionTitles, 'overlay/sessions.json');
  const titlesDoc = await readJson(path.join(out, 'data', report.dataVersion, 'overlay/sessions.json'));
  assert.equal(titlesDoc.schemaVersion, 1);
  assert.equal(titlesDoc.sessions.length, 2);
  assert.ok(titlesDoc.sessions.every((entry) => typeof entry.recordedTitle === 'string' && entry.recordedTitle.length > 0));

  const site = await loadFrom(out);
  const enSessions = await site.request('/api/sessions?locale=en');
  assert.equal(enSessions.sessions.find((s) => s.id === sessionIds[0]).title, 'English Title One');
  assert.ok(enSessions.sessions.find((s) => s.id === sessionIds[0]).recordedTitle);
  assert.equal(enSessions.sessions.find((s) => s.id === sessionIds[1]).title, 'English Title Two');

  const zhSessions = await site.request('/api/sessions?locale=zh-CN');
  assert.equal(zhSessions.sessions.find((s) => s.id === sessionIds[0]).title,
    titlesDoc.sessions.find((s) => s.sessionId === sessionIds[0]).recordedTitle);
  assert.equal(zhSessions.sessions.find((s) => s.id === sessionIds[1]).title, '中文覆盖标题二');

  const analysis = await site.request(`/api/sessions/${sessionIds[0]}/analysis?locale=en`);
  assert.equal(analysis.title, 'English Title One');

  const llms = await fs.readFile(path.join(out, 'llms.txt'), 'utf8');
  assert.match(llms, /publisher English title: English Title One/u);
  const index = await readJson(path.join(out, 'agents/index.json'));
  const blockText = await fs.readFile(path.join(out, index.blocks.find((b) => b.sessionId === sessionIds[0]).path), 'utf8');
  assert.match(blockText, /- Publisher English title: English Title One/u);

  const fallbackSite = await loadStaticTransport('https://example.test/subpath/', {
    fetchImpl: async (url) => {
      if (url.pathname.endsWith('/overlay/sessions.json')) return new Response('', { status: 404 });
      return new Response(await fs.readFile(path.join(out, url.pathname.slice('/subpath/'.length))));
    },
  });
  const fallbackSessions = await fallbackSite.request('/api/sessions?locale=en');
  assert.equal(fallbackSessions.sessions.find((s) => s.id === sessionIds[0]).title,
    titlesDoc.sessions.find((s) => s.sessionId === sessionIds[0]).recordedTitle);

  await fixture.writeOverlay({
    sessions: [
      { sessionId: sessionIds[0], title: { en: 'English Title One' } },
      { sessionId: sessionIds[1], title: { en: 'English Title Two' } },
      { sessionId: 'missing-session', title: { en: 'Missing' } },
    ],
  });
  await assert.rejects(exportStaticSite({ ...options, overlay, out: path.join(directory, 'bad-ref') }),
    /sessions\.json\.sessions\[2\]: unknown session/u);

  await fixture.writeOverlay({
    sessions: [
      { sessionId: sessionIds[0], title: { en: 'Changed Title One' } },
      { sessionId: sessionIds[1], title: { en: 'English Title Two', zh: '中文覆盖标题二' } },
    ],
  });
  const changed = await exportStaticSite({ ...options, overlay, out: path.join(directory, 'changed-sessions'), agentText: true });
  assert.notEqual(changed.dataVersion, report.dataVersion);
});

test('overlay viewer snippets preserve math subscripts, operators, and snake_case filenames', async () => {
  const source = await fs.readFile(path.join(__dirname, '../src/static-overlay-viewer.js'), 'utf8');
  const compactStart = source.indexOf('  const compactTranslationSnippet =');
  const compactEnd = source.indexOf('  const locationValid =', compactStart);
  const excerptStart = source.indexOf('  const words =', compactEnd);
  const excerptEnd = source.indexOf('  function connect(', excerptStart);
  assert.ok(compactStart >= 0 && compactEnd > compactStart, 'compactTranslationSnippet block found');
  assert.ok(excerptStart >= 0 && excerptEnd > excerptStart, 'matchExcerpt block found');
  const sandbox = { Intl };
  vm.runInNewContext(
    `${source.slice(compactStart, compactEnd)}\n${source.slice(excerptStart, excerptEnd)}\nglobalThis.helpers = { compactTranslationSnippet, matchExcerpt };`,
    sandbox,
  );
  const { compactTranslationSnippet, matchExcerpt } = sandbox.helpers;

  assert.equal(
    compactTranslationSnippet('Use $x_i$, $h_2$ and $a*b$.'),
    'Use x_i, h_2 and a*b.',
  );
  assert.equal(
    compactTranslationSnippet('Run **check** on `verify_v5.py` with \\(S \\ge V_5\\) and _notes_.'),
    'Run check on verify_v5.py with S \\ge V_5 and notes.',
  );
  assert.equal(
    compactTranslationSnippet('Inspect foo_bar.py and *italic* text.'),
    'Inspect foo_bar.py and italic text.',
  );
  assert.equal(
    compactTranslationSnippet('Keep a_b_c, __bold__, ~~old~~, and $$D_{xx} + a*b$$.'),
    'Keep a_b_c, bold, old, and D_{xx} + a*b.',
  );
  assert.equal(
    compactTranslationSnippet('```js\nconst skipped = 1;\n```\nUse `verify_v5.py` and [foo_bar.py](https://example.test/foo_bar.py).'),
    'Use verify_v5.py and foo_bar.py.',
  );
  assert.equal(
    compactTranslationSnippet('Check __init__.py, 2 * 3 * 4, and α_1_β.'),
    'Check __init__.py, 2 * 3 * 4, and α_1_β.',
  );

  const mathSource = 'verify_v5.py: \\(S \\ge V_5\\), $x_i$, $a*b$ for needle.';
  const plainHit = mathSource.match(/needle/u);
  assert.equal(
    matchExcerpt(mathSource, plainHit),
    'verify_v5.py: S \\ge V_5, x_i, a*b for needle.',
  );
  const mathHit = mathSource.match(/\$x_i\$/u);
  assert.equal(
    matchExcerpt(mathSource, mathHit),
    'verify_v5.py: \\(S \\ge V_5\\), $x_i$, $a*b$ for needle.',
  );
});

