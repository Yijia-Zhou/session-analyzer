'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const { createServer } = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const MarkdownIt = require('markdown-it');
const { createStaticExportFixture } = require('../scripts/static-export-fixture');
const { loadStaticTransport } = require('../src/browser/static-transport');
const { startHistoryServer } = require('../src/history-server');
const { createHistoryService } = require('../src/history-service');
const { readStaticMetadata } = require('../src/shared/static-metadata');
const { codexMarkdownRenderer } = require('../src/shared/codex-markdown');
const { materializeSessionForIndex } = require('../src/source-adapters');
const { createStaticAgentText } = require('../src/static-agent-text');
const { createStaticWriter, sha256 } = require('../src/static-export-files');
const { exportStaticSite, parseStaticExportArgs } = require('../src/static-export');

const packageUrl = 'https://example.org/synthetic.zip';
const checksum = 'b'.repeat(64);
const project = { path: '/synthetic/static-export', semantics: 'posix' };
const markdown = new MarkdownIt();

test('agent text CLI accepts optional paired package metadata and rejects bad publication inputs', () => {
  const args = ['--source', 'codex', '--codex-home', './source', '--repo', '/recorded/project', '--out', './site'];
  const parsed = parseStaticExportArgs([...args, '--agent-text', '--agent-cases', './cases.json',
    '--package-url', packageUrl, '--package-sha256', checksum.toUpperCase()]);
  assert.equal(parsed.agentText, true);
  assert.equal(parsed.agentCases, './cases.json');
  assert.equal(parsed.packageUrl, packageUrl);
  assert.equal(parsed.packageSha256, checksum);
  assert.throws(() => parseStaticExportArgs([...args, '--agent-cases', './cases.json']), /require --agent-text/);
  assert.throws(() => parseStaticExportArgs([...args, '--agent-text', '--package-url', packageUrl]), /requires.*sha256/);
  assert.throws(() => parseStaticExportArgs([...args, '--agent-text', '--package-sha256', checksum]), /absolute HTTP/);
  assert.throws(() => parseStaticExportArgs([...args, '--agent-text', '--package-url', 'file:///test', '--package-sha256', checksum]), /absolute HTTP/);
  assert.throws(() => parseStaticExportArgs([...args, '--agent-text', '--package-url', 'https://test@example.org', '--package-sha256', checksum]), /without credentials/);
});

test('plain text export matches History read and links the same events from a deployment subpath', async (t) => {
  const fixture = await createStaticExportFixture();
  t.after(() => fs.rm(fixture.directory, { recursive: true, force: true }));
  const parent = fixture.sessions[0];
  const child = fixture.sessions.find((session) => session.parent === parent.index);
  const needle = 'synthetic literal text surface check';
  const message = `  ${needle}\n\\(x\\) and \\[ \\] *literal*\n[untrusted link](https://example.org)\n<script>literal</script>\n\`\`\`js\n反例\n\`\`\`  \n`;
  const answer = `\n  synthetic assistant formula reply\n${message.slice(message.indexOf('\\(x'))}`;
  const webResult = '\n## Search evidence\n\\(x\\) *中文*  \n';
  const codeModeCall = [
    "const plan = await tools.update_plan({plan: [{step: 'Inspect sources', status: 'in_progress'}]});",
    "const web = await tools.web__run({search_query: [{q: 'synthetic code mode query'}]});",
    'text(plan); text(web);',
  ].join('\n');
  const reasoningSummary = '**Synthetic reasoning summary**\n\\(Q_s > 0\\)';
  const records = [
    { type: 'event_msg', payload: { type: 'user_message', message } },
    { type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: reasoningSummary }], encrypted_content: '[redacted]' } },
    { type: 'response_item', payload: { type: 'reasoning', summary: [], encrypted_content: '[redacted]' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] } },
    { type: 'response_item', payload: { type: 'function_call', name: 'shell_command', call_id: 'controls-example',
      arguments: JSON.stringify({ command: 'synthetic-controls' }) } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'controls-example',
      output: 'synthetic controls \u0000NUL \u001bESC \u0007BEL \u007fDEL' } },
    { type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'text-multiple-tools', input: codeModeCall } },
    { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'text-multiple-tools', output: [
      { type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
      { type: 'input_text', text: '{}' },
      { type: 'input_text', text: webResult },
    ] } },
  ];
  await fs.appendFile(path.join(fixture.codexHome, parent.relativeFile), records.map((record, index) =>
    `${JSON.stringify({ timestamp: `2026-01-03T05:00:0${index}Z`, ...record })}\n`).join(''));
  const agentCases = path.join(fixture.directory, 'cases.json');
  await fs.writeFile(agentCases, `\uFEFF${JSON.stringify([{ title: 'Synthetic case', sessionIds: [parent.id, child.id] }])}`);
  const out = path.join(fixture.directory, 'site');
  const baseline = path.join(fixture.directory, 'baseline');
  const download = `${packageUrl}?entity=&copy;&literal=\\(x)&tail=\\`;
  const options = { source: 'codex', codexHome: fixture.codexHome, repo: fixture.repo, projectPathSemantics: 'posix', raw: false };
  const original = await exportStaticSite({ ...options, out: baseline });
  await assert.rejects(fs.stat(path.join(baseline, 'llms.txt')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(baseline, 'agents')), { code: 'ENOENT' });
  const report = await exportStaticSite({ ...options, out, agentText: true, agentCases, packageUrl: download, packageSha256: checksum });
  assert.notEqual(report.dataVersion, original.dataVersion);
  assert.equal(report.sessionCount, original.sessionCount);
  assert.equal(report.eventCount, original.eventCount);
  const llms = await fs.readFile(path.join(out, 'llms.txt'), 'utf8');
  assert.match(llms, /history serve --source codex --codex-home \$codexHome --repo '\/synthetic\/static-export' --project-path-semantics posix/);
  assert.match(llms, /extracted `codex-home` directory/);
  assert.match(llms, /npm version `0\.2\.1` predates these commands/);
  assert.match(llms, /v0\.3\.0-development\/docs\/development\.md/);
  assert.match(llms, /history search/);
  assert.match(llms, /history read [^`\n]*--text-format text/);
  assert.match(llms, /globalThis\.sessionAnalyzer/);
  const archive = markdown.parse(llms, {}).flatMap((token) => token.children || [])
    .find((token) => token.type === 'link_open' && token.attrGet('href').startsWith(packageUrl));
  assert.equal(archive?.attrGet('href'), download.replaceAll('\\', '%5C'));
  assert.ok(llms.includes(checksum));
  assert.ok(llms.includes('Synthetic case'));
  const index = JSON.parse(await fs.readFile(path.join(out, 'agents/index.json'), 'utf8'));
  assert.equal(index.dataVersion, report.dataVersion);
  assert.equal(index.sessions.length, fixture.sessions.length);
  assert.ok(llms.includes(`Data version: \`${index.dataVersion}\``));
  assert.ok(llms.includes(`(\`${parent.id}\`)`));
  assert.ok(index.sessions.every(({ firstBlock }) => llms.includes(firstBlock)));
  const indexedChild = index.sessions.find(({ sessionId }) => sessionId === child.id);
  assert.equal(indexedChild.parentSessionId, parent.id);
  assert.equal(indexedChild.agentNickname, `agent-${child.index + 1}`);
  const indexedParent = index.sessions.find(({ sessionId }) => sessionId === parent.id);
  assert.ok(indexedParent.childSessionIds.includes(child.id));
  const childText = await fs.readFile(path.join(out, indexedChild.firstBlock), 'utf8');
  const parentText = await fs.readFile(path.join(out, indexedParent.firstBlock), 'utf8');
  assert.match(childText, /Agent nickname:/);
  const parentDestination = path.posix.relative(path.posix.dirname(indexedChild.firstBlock), indexedParent.firstBlock);
  const childDestination = path.posix.relative(path.posix.dirname(indexedParent.firstBlock), indexedChild.firstBlock);
  assert.ok(childText.includes(`- Parent Session: [\`${parent.id}\`](${parentDestination})`));
  assert.ok(parentText.includes(`[\`${child.id}\`](${childDestination})`));

  const site = new URL('https://static.example.test/research/viewer/');
  const transport = await loadStaticTransport(site, { fetchImpl: async (url, { signal } = {}) => {
    assert.equal(url.origin, site.origin);
    assert.ok(url.pathname.startsWith(site.pathname));
    return new Response(await fs.readFile(path.join(out, url.pathname.slice(site.pathname.length)), { signal }));
  } });
  assert.equal(transport.config.capabilities.agentText, true);
  const state = await transport.request('/api/state');
  assert.equal(state.staticExport.agentText, true);
  assert.equal(state.indexRevision, index.dataVersion);

  const service = await createHistoryService(options);
  t.after(() => service.close());
  const expectedById = new Map();
  for (const [kind, query, source, heading] of [
    ['user_message', needle, message, 'Message'],
    ['assistant_message', 'synthetic assistant formula reply', answer, 'Message'],
    ['reasoning', 'Synthetic reasoning summary', reasoningSummary, 'Reasoning'],
  ]) {
    const { items: [hit] } = await service.execute('search', { query, kind, session: parent.id, presentation: 'full', limit: 1 });
    assert.ok(hit?.ref);
    const read = await service.execute('read', { refs: [hit.ref], parts: ['message'], textFormat: 'text', presentation: 'full' });
    const text = read.items[0].parts[0].text;
    assert.equal(text, `[${heading}]\n${source}`);
    const detail = await transport.request(`/api/sessions/${parent.id}/events/${encodeURIComponent(hit.eventId)}/detail`);
    const section = detail.timelineSections.find(({ type }) => type === 'markdown');
    assert.deepEqual(section, { type: 'markdown', purpose: 'content', title: heading, hideTitle: true,
      html: codexMarkdownRenderer().render(source.trim()) });
    expectedById.set(hit.eventId, text);
  }
  const { items: [emptyReasoning] } = await service.execute('search', {
    layer: 'protocol', kind: 'reasoning', session: parent.id, presentation: 'full', limit: 1,
  });
  assert.ok(emptyReasoning?.ref);
  const emptyRead = await service.execute('read', { refs: [emptyReasoning.ref], parts: ['message'], textFormat: 'text', presentation: 'full' });
  assert.equal(emptyRead.items[0].parts[0].available, false);
  assert.doesNotMatch(parentText, /This reasoning record did not contain any text\./);
  const { items: [operation] } = await service.execute('search', {
    query: 'synthetic code mode query', kind: 'code_mode_operation', session: parent.id, presentation: 'full', limit: 1,
  });
  assert.ok(operation?.ref);
  const { items: [operationRead] } = await service.execute('read', {
    refs: [operation.ref], parts: ['request', 'result'], textFormat: 'text', presentation: 'full',
  });
  const [requestPart, resultPart] = operationRead.parts;
  assert.match(requestPart.text, /Inspect sources/);
  assert.match(requestPart.text, /synthetic code mode query/);
  assert.ok(resultPart.text.includes('[Web results; role=web_result]\n' + webResult));
  assert.ok(resultPart.text.indexOf('[Plan update]') < resultPart.text.indexOf('[Web search]'));
  expectedById.set(operation.eventId, resultPart.text);

  const parentOrder = await service.withIndexedSnapshot(async (live) => {
    const session = await materializeSessionForIndex(live, live.sessionsById.get(parent.id));
    return session.logicalEvents.map(({ id }) => id);
  });
  const seen = [];
  const matched = new Set();
  let controls = false;
  for (const block of index.blocks) {
    const bytes = await fs.readFile(path.join(out, block.path));
    assert.equal(bytes.length, block.bytes);
    assert.equal(sha256(bytes), block.sha256);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    assert.doesNotMatch(text, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u);
    assert.doesNotMatch(text, /^\s*\{"type":"(?:markdown|patch)"/mu);
    if (text.includes('synthetic controls \\u0000NUL \\u001bESC \\u0007BEL \\u007fDEL')) controls = true;
    const ids = [...text.matchAll(/^- Event ID: `([^`]+)`$/gm)].map((match) => match[1]);
    assert.equal(ids.length, block.eventCount);
    assert.equal([...text.matchAll(/^<a id="event-[a-f0-9]+"><\/a>$/gm)].length, block.eventCount);
    assert.equal([...text.matchAll(/^- \[Open the event in the viewer\]\(/gm)].length, block.eventCount);
    assert.equal(ids[0] ?? null, block.firstEventId);
    assert.equal(ids.at(-1) ?? null, block.lastEventId);
    if (block.sessionId === parent.id) seen.push(...ids);
    const records = text.split(/(?=^<a id="event-[a-f0-9]+"><\/a>$)/m);
    for (const id of ids.filter((eventId) => expectedById.has(eventId))) {
      const anchored = records.find((record) => record.includes(`- Event ID: \`${id}\``));
      assert.ok(anchored.includes(expectedById.get(id).split('\n').map((line) => `    ${line}`).join('\n')));
      const relative = anchored.match(/\[Open the event in the viewer\]\(([^)]+)\)/)[1];
      const link = new URL(relative, new URL(block.path, site));
      assert.equal(link.pathname, `${site.pathname}index.html`);
      const ref = new URLSearchParams(link.hash.slice(1)).get('ref');
      const resolved = await transport.request(`/api/history/resolve?${new URLSearchParams({ ref })}`);
      assert.equal(resolved.target.eventId, id);
      assert.match(anchored, new RegExp(`^<a id="event-${sha256(ref)}">`));
      matched.add(id);
    }
  }
  assert.deepEqual(matched, new Set(expectedById.keys()));
  assert.ok(controls, 'the exported result preserves the control characters as visible text');
  assert.ok(report.agentText.escapedControlCharacters >= 4);
  assert.ok(report.agentText.eventsWithEscapedControlCharacters >= 1);
  assert.ok(report.agentText.filesWithEscapedControlCharacters >= 1);
  assert.ok(Object.values(report.agentText.jsonSectionsByType).some((count) => count > 0));
  assert.ok(!Object.hasOwn(report.agentText.jsonSectionsByType, 'markdown') && !Object.hasOwn(report.agentText.jsonSectionsByType, 'patch'));
  assert.deepEqual(seen, parentOrder);
  assert.ok(report.categories.agentText > index.blocks.reduce((sum, block) => sum + block.bytes, 0));
});

test('UTF-8 text blocks preserve a single oversized event and index shards retain all entries', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'static-agent-text-bounds-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const version = 'b'.repeat(64);
  const writer = createStaticWriter(directory, `data/${version}`, 400_000);
  const surface = createStaticAgentText({ writer, dataVersion: version, maxFileBytes: 400_000, title: 'Bounds', project });
  const session = { id: 'session-with-long-event', title: 'Bounds', children: [] };
  const event = (id, text) => ({ id, layer: 'main', kind: 'user_message', ref: `sf1.synthetic.${id}`, parts: [{ part: 'message', text }] });
  await surface.writeSession({ session, sessionKey: 'safe-key', events: [event('first', '界'.repeat(38_000)),
    event('large', '界'.repeat(70_000)), event('last', '界'.repeat(38_000))] });
  await surface.finish();
  const loader = (file) => fs.readFile(path.join(directory, file), 'utf8').then(JSON.parse);
  const manifest = await readStaticMetadata(await loader('agents/index.json'), loader);
  assert.deepEqual(manifest.blocks.map(({ firstEventId, lastEventId }) => [firstEventId, lastEventId]),
    [['first', 'first'], ['large', 'large'], ['last', 'last']]);
  assert.ok(manifest.blocks.every(({ bytes }, i) => i === 1 ? bytes > 200_000 : bytes <= 200_000));
  assert.equal(writer.warnings.length, 1);
  assert.equal(writer.warnings[0].path, manifest.blocks[1].path);
  assert.match(writer.warnings[0].unit, /session-with-long-event, event large/);
  const middle = await fs.readFile(path.join(directory, manifest.blocks[1].path), 'utf8');
  assert.ok(middle.includes('界'.repeat(70_000)));
  assert.match(middle, /\(00001\.md\)/);
  assert.match(middle, /\(00003\.md\)/);

  const secondRoot = path.join(directory, 'small');
  const secondWriter = createStaticWriter(secondRoot, `data/${version}`, 700);
  const smallSurface = createStaticAgentText({ writer: secondWriter, dataVersion: version, maxFileBytes: 700, title: 'Shards', project });
  await smallSurface.writeSession({ session, sessionKey: 'safe-key', events: Array.from({ length: 12 }, (_, i) => event(`small-${i}`, 'short')) });
  await smallSurface.finish();
  const loadSmall = (file) => fs.readFile(path.join(secondRoot, file), 'utf8').then(JSON.parse);
  const pointer = await loadSmall('agents/index.json');
  assert.match(pointer.first, /^agents\/meta\//);
  const rebuilt = await readStaticMetadata(pointer, loadSmall);
  assert.equal(rebuilt.blocks.reduce((sum, block) => sum + block.eventCount, 0), 12);
  assert.ok(rebuilt.blocks.every(({ bytes }) => bytes <= 700));
});

test('raw text preserves identifiers, escapes controls with accurate counts, and keeps titles literal', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'static-agent-text-literal-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const id = 'a-15b9.v3_id:logical:protocol:1';
  const sessionId = 'a-15b9.v3_id:main';
  const secondId = 'z-01.v3_id:main';
  const childId = 'child-with-earlier-title';
  const title = '[02-07](https://example.invalid) *research* `notes` <span>terms</span>';
  const timestamp = '2026-12-01T11:31:33.708Z';
  const version = 'c'.repeat(64);
  const writer = createStaticWriter(directory, `data/${version}`, 5_000_000);
  const surface = createStaticAgentText({ writer, dataVersion: version, maxFileBytes: 5_000_000,
    title: 'Case directory', project: { path: "C:\\Cases\\Editors' Notes ‘’‚‛", semantics: 'windows' } });
  await surface.writeSession({ session: { id: sessionId, title, children: [childId] }, sessionKey: 'first', events: [
    { id, timestamp, layer: 'protocol', kind: 'synthetic_result', parts: [{ part: 'result', text: 'a\u0000b\u001bc\u0007d\u007fe\t\r\nnext' }] },
  ] });
  await surface.writeSession({ session: { id: secondId, title: '1. Setup [01-01] Intro', children: [] }, sessionKey: 'second', events: [] });
  await surface.writeSession({ session: { id: childId, title: '[02-07-A01] Child', parentSessionId: sessionId, children: [] },
    sessionKey: 'child', events: [] });
  assert.deepEqual(await surface.finish(), { escapedControlCharacters: 4, eventsWithEscapedControlCharacters: 1,
    filesWithEscapedControlCharacters: 1, jsonSectionsByType: {} });
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await fs.readFile(path.join(directory, 'agents/sessions/first/00001.md')));
  assert.ok(text.includes(`- Session ID: \`${sessionId}\``));
  assert.ok(text.includes(`- Event ID: \`${id}\``));
  assert.ok(text.includes(`- Time: \`${timestamp}\``));
  assert.ok(text.includes(`- Data version: \`${version}\``));
  assert.ok(text.includes('a\\u0000b\\u001bc\\u0007d\\u007fe\t\r\n    next'));
  assert.doesNotMatch(text, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u);
  const rendered = new MarkdownIt({ html: true }).render(text);
  assert.match(rendered, /<h1>\[02-07\]\(https:\/\/example\.invalid\) \*research\* `notes` &lt;span&gt;terms&lt;\/span&gt;<\/h1>/u);
  assert.doesNotMatch(rendered, /<a href="https:\/\/example\.invalid|<em>research|<span>terms/u);
  const llms = await fs.readFile(path.join(directory, 'llms.txt'), 'utf8');
  const targets = markdown.parse(llms, {}).flatMap((token) => token.children || [])
    .filter((token) => token.type === 'link_open').map((token) => token.attrGet('href'));
  const entries = targets.filter((target) => target.startsWith('agents/sessions/'));
  assert.deepEqual(entries, ['agents/sessions/second/00001.md', 'agents/sessions/first/00001.md',
    'agents/sessions/second/00001.md', 'agents/sessions/first/00001.md', 'agents/sessions/child/00001.md']);
  assert.match(markdown.render(llms), /<li><a href="agents\/sessions\/second\/00001\.md">1\. Setup \[01-01\] Intro<\/a><\/li>/u);
  assert.match(llms, /`\\uXXXX` sequence may be literal transcript text or an escaped control character/u);
  assert.ok(llms.includes(`(\`${sessionId}\`)`));
  assert.ok(llms.includes("--repo 'C:\\Cases\\Editors'' Notes ‘‘’’‚‚‛‛' --project-path-semantics windows"));
});

test('generated History commands preserve scoped paths and read Unicode in the host shell', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'static-agent-text-path-rules-'));
  let server;
  t.after(async () => {
    await server?.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const codexHome = path.join(directory, 'exporter', 'codex-home');
  const localHome = path.join(directory, 'reader', 'codex-home');
  const out = path.join(directory, 'site');
  const repo = '//server/share/project';
  const scopeDirectory = path.sep === '\\' ? 'review-import' : 'review\\import';
  const projectPathRules = [{ scope: 'container', path: `sessions/${scopeDirectory}`, interpretation: 'unc' }];
  const id = '00000000-0000-4000-8000-000000000001';
  const timestamp = '2026-01-02T09:00:00.000Z';
  const chinese = '反例与证据';
  const message = `Keyword example ${chinese}"quoted"`;
  const sessions = path.join(codexHome, 'sessions', scopeDirectory);
  await fs.mkdir(sessions, { recursive: true });
  const rows = [
    { timestamp, type: 'session_meta', payload: { id, cwd: repo, timestamp, cli_version: '0.172.0' } },
    { timestamp, type: 'event_msg', payload: { type: 'user_message', message } },
  ];
  await fs.writeFile(path.join(sessions, `rollout-2026-01-02T09-00-00-${id}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const pathConfig = path.join(directory, 'export-path-config.json');
  await fs.writeFile(pathConfig, JSON.stringify({ codex: { home: codexHome, projectPathRules } }));
  const exportReport = await exportStaticSite({ source: 'codex', codexHome, repo, projectPathSemantics: 'windows', out, pathConfig, agentText: true });
  assert.equal(exportReport.sessionCount, 1);
  const llms = await fs.readFile(path.join(out, 'llms.txt'), 'utf8');
  assert.ok(!llms.includes(codexHome));
  const command = llms.match(/history serve --source codex --codex-home \$codexHome --repo '([^']+)' --project-path-semantics (windows) --path-config \$pathConfig/u);
  assert.ok(command);
  const rules = JSON.parse(llms.match(/\$rules = ConvertFrom-Json -InputObject '([^']+)'/u)[1]);
  assert.deepEqual(rules.projectPathRules, projectPathRules);
  assert.ok(llms.includes('--codex-home "$codex_home"'));
  await fs.cp(codexHome, localHome, { recursive: true });
  const localConfig = path.join(directory, 'reader-path-config.json');
  await fs.writeFile(localConfig, JSON.stringify({ codex: { home: localHome, ...rules } }));
  server = await startHistoryServer({ source: 'codex', codexHome: localHome, repo: command[1],
    projectPathSemantics: command[2], pathConfig: localConfig, port: 0 });
  const codeBlocks = markdown.parse(llms, {}).filter((token) => token.type === 'code_block');
  const powershellRead = codeBlocks.find(({ content }) => content.includes('| ConvertFrom-Json')).content;
  assert.match(powershellRead, /^\[Console\]::OutputEncoding = \[Text\.Encoding\]::UTF8\n\$hits = /u);
  const windows = process.platform === 'win32';
  const query = windows ? powershellRead : codeBlocks.find(({ content }) => content.startsWith('ref=$(')).content;
  const localQuery = query.replaceAll('--presentation full', `--presentation full --endpoint ${server.endpoint}`)
    .replaceAll('--text-format text', `--text-format text --endpoint ${server.endpoint}`);
  const script = path.join(directory, windows ? 'read.ps1' : 'read.sh');
  const preamble = windows ? '\uFEFF$ErrorActionPreference = "Stop"\n[Console]::OutputEncoding = [Text.Encoding]::GetEncoding(936)\n' : '';
  const checkSearchExcerpt = windows ? `\nif ($hits.items[0].excerpt.text -notlike '*${chinese}*') { throw 'Search JSON lost the Chinese excerpt.' }\n` : '';
  await fs.writeFile(script, preamble + localQuery + checkSearchExcerpt, 'utf8');
  const args = windows ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script] : [script];
  const { stdout } = await promisify(execFile)(windows ? 'powershell.exe' : 'sh', args, {
    cwd: path.join(__dirname, '..'), timeout: 30_000,
  });
  const reply = JSON.parse(stdout.trim());
  assert.equal(reply.operation, 'history.read');
  assert.equal(reply.items.length, 1);
  assert.ok(reply.items[0].parts.some(({ part, text }) => part === 'message' && text?.includes(chinese)));
});

test('generated POSIX History commands preserve the recorded root in Git Bash', {
  skip: process.platform === 'win32' && !process.env.SESSION_ANALYZER_TEST_BASH,
}, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'static-agent-text-git-bash-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const codexHome = path.join(directory, 'extracted package [fixture]', 'codex-home');
  const sessions = path.join(codexHome, 'sessions');
  await fs.mkdir(sessions, { recursive: true });
  const recordedRoot = '/synthetic-research-session-logs';
  const id = '00000000-0000-4000-8000-000000000001';
  const timestamp = '2026-01-02T09:00:00.000Z';
  const message = 'Synthetic keyword from the extracted Codex package.';
  const rows = [
    { timestamp, type: 'session_meta', payload: { id, cwd: recordedRoot, timestamp, cli_version: '0.172.0' } },
    { timestamp, type: 'event_msg', payload: { type: 'user_message', message } },
  ];
  await fs.writeFile(path.join(sessions, `rollout-2026-01-02T09-00-00-${id}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);

  const windows = process.platform === 'win32';
  const shell = windows ? process.env.SESSION_ANALYZER_TEST_BASH : 'sh';
  const pathConfig = path.join(directory, 'scoped-source.json');
  await fs.writeFile(pathConfig, JSON.stringify({ codex: { home: codexHome,
    projectPathRules: [{ scope: 'container', path: 'sessions', interpretation: 'posix' }] } }));
  // The scoped root selector also exercises a prefix that overlaps the drive path and temp config.
  const variants = [{ repo: recordedRoot }, { repo: '/', pathConfig }];
  for (const [index, selector] of variants.entries()) {
    const out = path.join(directory, `site-${index}`);
    await exportStaticSite({ source: 'codex', codexHome, ...selector, projectPathSemantics: 'posix', out, agentText: true });
    const llms = await fs.readFile(path.join(out, 'llms.txt'), 'utf8');
    const code = markdown.parse(llms, {}).filter((token) => token.type === 'code_block');
    const start = code.find(({ content }) => content.startsWith('codex_home=')).content;
    const search = code.find(({ content }) => content.startsWith('ref=$(')).content;

    const reservation = createServer().listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const { port } = reservation.address();
    await promisify(reservation.close.bind(reservation))();
    const endpoint = `http://127.0.0.1:${port}`;
    const script = path.join(directory, `history-${index}.sh`);
    const homeArg = windows ? '$(cygpath -au -- "$1")' : '"$1"';
    await fs.writeFile(script, [
      'set -e',
      start.replace("'<path-to-extracted-codex-home>'", homeArg).replace('history serve --source', `history serve --port ${port} --source`),
      'trap \'kill "$history_pid" 2>/dev/null || :; wait "$history_pid" 2>/dev/null || :\' 0',
      'tries=0',
      `until status=$(node server.js history status --endpoint ${endpoint} 2>/dev/null); do`,
      '  tries=$((tries + 1))',
      '  if [ "$tries" -ge 40 ]; then exit 1; fi',
      '  sleep 0.25',
      'done',
      'printf "%s\\n" "$status"',
      search.replaceAll('--presentation full', `--presentation full --endpoint ${endpoint}`)
        .replaceAll('--text-format text', `--text-format text --endpoint ${endpoint}`),
    ].join('\n'));
    const { stdout } = await promisify(execFile)(shell, [script, codexHome], { cwd: path.join(__dirname, '..'), timeout: 45_000 });
    const [status, read] = stdout.trim().split(/\r?\n/u).map((line) => JSON.parse(line));
    assert.equal(status.coverage.repo, selector.repo);
    assert.equal(status.coverage.sessionCount, 1);
    assert.equal(read?.operation, 'history.read');
    assert.ok(read.items[0]?.parts.some(({ part, text }) => part === 'message' && text?.includes(message)));
  }
});
