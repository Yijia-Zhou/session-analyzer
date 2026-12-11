'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHistoryService } = require('../../src/history-service');
const { materializeSessionForIndex } = require('../../src/source-adapters');
const { sha256 } = require('../../src/static-export-files');

async function createPublisherOverlayFixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'publisher-overlay-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const codexHome = path.join(directory, 'codex-home');
  const overlay = path.join(directory, 'publisher-data');
  const repo = '/synthetic/overlay';
  const sessionIds = ['00000000-0021-4000-8000-000000000000', '00000000-0022-4000-8000-000000000000'];
  const userSource = '  原始问题 \\(x\\)\r\n```text\r单独的回车\n```\n<tag> literal\n\nOpen SPEC.md.  \n';
  const assistantSource = '  回答 \\[x\\]\n```js\nanswer()\n```  \n';
  const translationText = 'Synthetic translation-only needle \\(x\\)\n```text\n译文\n```\n<script>literal</script>\n![remote image](https://example.test/never-loaded.png)\n\nRun verify.py. [Source](https://example.test/spec)';
  const day = path.join(codexHome, 'sessions', '2026', '01', '03');
  await fs.mkdir(day, { recursive: true });
  await fs.mkdir(overlay);
  for (const id of sessionIds) {
    const rows = [
      { type: 'session_meta', payload: { id, cwd: repo, cli_version: '0.172.0', originator: 'codex_cli_rs', source: 'cli' } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'synthetic-turn' } },
      { type: 'turn_context', payload: { turn_id: 'synthetic-turn', cwd: repo, model: 'synthetic' } },
      { type: 'event_msg', payload: { type: 'user_message', message: userSource } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: assistantSource }] } },
      { type: 'event_msg', payload: { type: 'warning', message: 'Synthetic non-message warning' } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'synthetic-turn' } },
    ].map((row, index) => JSON.stringify({ ...row, timestamp: new Date(Date.UTC(2026, 0, 3, 0, 0, index)).toISOString() }));
    await fs.writeFile(path.join(day, 'rollout-2026-01-03T00-00-00-' + id + '.jsonl'), rows.join('\n') + '\n');
  }
  const options = { source: 'codex', codexHome, repo, projectPathSemantics: 'posix' };
  const service = await createHistoryService(options);
  t.after(() => service.close());
  const events = await service.withIndexedSnapshot(async (index) => {
    const locations = [];
    for (const id of sessionIds) {
      const session = await materializeSessionForIndex(index, index.sessionsById.get(id));
      const entry = {};
      for (const kind of ['user_message', 'assistant_message', 'warning']) {
        const event = session.logicalEvents.find((item) => item.kind === kind);
        assert.ok(event, kind);
        entry[kind] = { sessionId: id, eventId: event.id };
      }
      locations.push(entry);
    }
    return locations;
  });
  const kinds = ['turning-point', 'dead-end', 'verification', 'retraction'];
  const emphasis = Array.from({ length: 16 }, (_, index) => ['*', '**', '_', '__'][index % 4]);
  const nestedMarkdown = '> '.repeat(18) + emphasis.map((marker) => marker + 'x ').join('')
    + 'Deep annotation' + [...emphasis].reverse().map((marker) => ' x' + marker).join('');
  const annotations = kinds.map((kind, index) => ({
    ...(index < 3 ? events[0].user_message : events[1].assistant_message),
    kind, title: { en: 'Synthetic ' + kind, zh: '合成注释 ' + (index + 1) },
    note: { en: 'Publisher **note** <script>literal</script>' + (index === 0 ? '\n\nOpen AGENTS.md.\n\n' + nestedMarkdown : ''), zh: '发布方 **说明** \\(x\\)' },
    author: 'Synthetic reviewer', date: '2026-12-07', status: index === 0 ? 'draft' : 'reviewed',
  }));
  const translations = [
    { sourceSha256: sha256(userSource), occurrences: events.map((session) => session.user_message),
      sourceLanguage: 'zh', targetLanguage: 'en', text: translationText, provenance: 'machine', model: 'synthetic model',
      date: '2026-12-07', reviewer: null },
    { sourceSha256: sha256(assistantSource), occurrences: [events[0].assistant_message],
      sourceLanguage: 'zh', targetLanguage: 'en', text: 'Reviewed synthetic answer', provenance: 'human',
      date: '2026-12-07', reviewer: 'Synthetic reviewer' },
  ];
  async function writeOverlay({ annotations: a = annotations, translations: tr = translations, sessions } = {}) {
    for (const [key, entries] of [['annotations', a], ['translations', tr]]) {
      await fs.writeFile(path.join(overlay, key + '.json'), JSON.stringify({ schemaVersion: 1, [key]: entries }, null, 2));
    }
    if (sessions !== undefined) {
      await fs.writeFile(path.join(overlay, 'sessions.json'), JSON.stringify({ schemaVersion: 1, sessions }, null, 2));
    }
  }
  await writeOverlay();
  return { directory, codexHome, repo, overlay, options, service, sessionIds, events,
    annotations, translations, userSource, assistantSource, translationText, writeOverlay };
}

module.exports = { createPublisherOverlayFixture };
