'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const markdown = require('markdown-it')();
const { createStaticExportFixture } = require('../scripts/static-export-fixture');
const { loadStaticTransport } = require('../src/browser/static-transport');
const { createHistoryService } = require('../src/history-service');
const { readStaticMetadata } = require('../src/shared/static-metadata');
const { materializeSessionForIndex } = require('../src/source-adapters');
const { createStaticAgentText } = require('../src/static-agent-text');
const { createStaticWriter, sha256 } = require('../src/static-export-files');
const { exportStaticSite, parseStaticExportArgs } = require('../src/static-export');

const packageUrl = 'https://example.org/synthetic.zip';
const checksum = 'b'.repeat(64);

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
  const message = `${needle}\n[untrusted link](https://example.org)\n<script>literal</script>\n\`\`\`\n反例`;
  await fs.appendFile(path.join(fixture.codexHome, parent.relativeFile), `${JSON.stringify({ timestamp: '2026-01-03T05:00:00Z',
    type: 'event_msg', payload: { type: 'user_message', message } })}\n`);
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
  assert.match(llms, /history serve/);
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
  assert.ok(index.sessions.every(({ firstBlock }) => llms.includes(firstBlock)));
  const indexedChild = index.sessions.find(({ sessionId }) => sessionId === child.id);
  assert.equal(indexedChild.parentSessionId, parent.id);
  assert.equal(indexedChild.agentNickname, `agent-${child.index + 1}`);
  assert.ok(index.sessions.find(({ sessionId }) => sessionId === parent.id).childSessionIds.includes(child.id));
  const childText = await fs.readFile(path.join(out, indexedChild.firstBlock), 'utf8');
  assert.match(childText, /Agent nickname:/);
  assert.match(childText, /Parent Session:/);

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
  const { items: [hit] } = await service.execute('search', { query: needle, session: parent.id, presentation: 'full', limit: 1 });
  assert.ok(hit?.ref);
  const read = await service.execute('read', { refs: [hit.ref], parts: ['message'], textFormat: 'text', presentation: 'full' });
  const expected = read.items[0].parts[0].text;
  assert.ok(expected.includes(needle) && expected.includes('反例'));
  const parentOrder = await service.withIndexedSnapshot(async (live) => {
    const session = await materializeSessionForIndex(live, live.sessionsById.get(parent.id));
    return session.logicalEvents.map(({ id }) => id);
  });
  const seen = [];
  let matched = false;
  for (const block of index.blocks) {
    const bytes = await fs.readFile(path.join(out, block.path));
    assert.equal(bytes.length, block.bytes);
    assert.equal(sha256(bytes), block.sha256);
    const text = bytes.toString();
    const ids = [...text.matchAll(/^- Event ID: (.+)$/gm)].map((match) => match[1].replaceAll('\\', ''));
    assert.equal(ids.length, block.eventCount);
    assert.equal(ids[0] ?? null, block.firstEventId);
    assert.equal(ids.at(-1) ?? null, block.lastEventId);
    if (block.sessionId === parent.id) seen.push(...ids);
    if (!text.includes(needle)) continue;
    const anchored = text.split(/(?=^<a id="event-[a-f0-9]+"><\/a>$)/m).find((section) => section.includes(needle));
    assert.ok(anchored.includes(expected.split('\n').map((line) => `    ${line}`).join('\n')));
    const relative = anchored.match(/\[Open the event in the viewer\]\(([^)]+)\)/)[1];
    const link = new URL(relative, new URL(block.path, site));
    assert.equal(link.pathname, `${site.pathname}index.html`);
    const ref = new URLSearchParams(link.hash.slice(1)).get('ref');
    const resolved = await transport.request(`/api/history/resolve?${new URLSearchParams({ ref })}`);
    assert.equal(resolved.target.eventId, hit.eventId);
    assert.match(anchored, new RegExp(`^<a id="event-${sha256(ref)}">`));
    matched = true;
  }
  assert.ok(matched);
  assert.deepEqual(seen, parentOrder);
  assert.ok(report.categories.agentText > index.blocks.reduce((sum, block) => sum + block.bytes, 0));
});

test('UTF-8 text blocks preserve a single oversized event and index shards retain all entries', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'static-agent-text-bounds-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const version = 'b'.repeat(64);
  const writer = createStaticWriter(directory, `data/${version}`, 400_000);
  const surface = createStaticAgentText({ writer, dataVersion: version, maxFileBytes: 400_000, title: 'Bounds' });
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
  const smallSurface = createStaticAgentText({ writer: secondWriter, dataVersion: version, maxFileBytes: 700, title: 'Shards' });
  await smallSurface.writeSession({ session, sessionKey: 'safe-key', events: Array.from({ length: 12 }, (_, i) => event(`small-${i}`, 'short')) });
  await smallSurface.finish();
  const loadSmall = (file) => fs.readFile(path.join(secondRoot, file), 'utf8').then(JSON.parse);
  const pointer = await loadSmall('agents/index.json');
  assert.match(pointer.first, /^agents\/meta\//);
  const rebuilt = await readStaticMetadata(pointer, loadSmall);
  assert.equal(rebuilt.blocks.reduce((sum, block) => sum + block.eventCount, 0), 12);
  assert.ok(rebuilt.blocks.every(({ bytes }) => bytes <= 700));
});
