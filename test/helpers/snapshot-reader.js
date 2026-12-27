'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createServer } = require('../../server');
const { getSourceAdapter } = require('../../src/source-adapters');

// Equal-size 1×1 RGB PNGs. The browser tests check the pixels, not just the signatures.
const pixels = {
  A: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  B: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC',
};
const id = '12121212-3434-4565-8787-909090909090';

async function readerFiles(t, source, longTimeline = false) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'snapshot-reader-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const repo = path.join(home, 'project-A');
  const other = path.join(home, 'project-B');
  await fs.mkdir(repo);
  await fs.mkdir(other);
  async function write(version, cwd = repo, sessionId = id) {
    const text = 'SNAPSHOT_' + version;
    let rows;
    let file;
    if (source === 'pi') {
      file = path.join(home, 'sessions', '--fixture--', path.basename(cwd) + '.jsonl');
      rows = [
        { type: 'session', version: 3, id, cwd },
        { type: 'message', id: 'first', parentId: null, message: { role: 'user', content: text } },
        { type: 'message', id: 'last', parentId: 'first', message: { role: 'assistant', content: [{ type: 'text', text: 'Tail' }] } },
      ];
    } else if (source === 'qoder') {
      file = path.join(home, 'projects', 'fixture', id + '.jsonl');
      rows = [{ type: 'user', uuid: 'qoder-user', parentUuid: null, sessionId: id, cwd,
        message: { role: 'user', content: [{ type: 'text', text }] } }];
    } else if (source === 'claude-code') {
      file = path.join(home, 'projects', '-fixture', id + '.jsonl');
      rows = [
        { type: 'user', message: { role: 'user', content: [
          { type: 'text', text }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pixels[version] } },
        ] } },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Tail' }] } },
      ].map((row, i) => ({ ...row, version: '2.1.330', cwd, sessionId: id, uuid: 'row-' + i,
        parentUuid: i ? 'row-0' : null, isSidechain: false }));
    } else {
      assert.equal(source, 'codex');
      file = path.join(home, 'sessions', 'rollout-' + sessionId + '.jsonl');
      rows = [
        { type: 'session_meta', payload: { id: sessionId, cwd } },
        { type: 'event_msg', payload: { type: 'user_message', message: text } },
        { type: 'event_msg', payload: { type: 'agent_message', message: 'Tail' } },
      ];
      if (longTimeline) {
        for (let i = 0; i < 150; i++) {
          rows.push({ type: 'event_msg', payload: { type: 'agent_message', message: 'Context ' + i } });
        }
        rows.push({ type: 'event_msg', payload: { type: 'user_message', message: 'Next user ' + version } });
      }
    }
    const records = rows.map((row, i) => JSON.stringify({
      ...row, timestamp: new Date(1790000000000 + i * 1000).toISOString(),
    })).join('\n') + '\n';
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, records);
    return Buffer.byteLength(records);
  }
  const size = await write('A');
  if (source === 'pi') await write('B', other);
  return { source, home, repo, other, write, size };
}

async function json(base, route, init) {
  const response = await fetch(base + route, { signal: AbortSignal.timeout(10000), ...init });
  const data = await response.json();
  assert.ok(response.ok, route + ' ' + JSON.stringify(data).slice(0, 300));
  return data;
}

async function waitForJob(base, id, status = 'succeeded') {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const result = await json(base, '/api/project/status' + (id ? '?jobId=' + encodeURIComponent(id) : ''));
    if (id) assert.equal(result.job.id, id);
    if (!['queued', 'running'].includes(result.job.status)) {
      assert.equal(result.job.status, status, result.job.error);
      return result;
    }
    await delay(10);
  }
  assert.fail('Project job did not settle');
}

function titleDatabase(files, marker) {
  const { DatabaseSync } = require('node:sqlite');
  const file = path.join(files.home, 'desktop-' + marker + '.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE chat_sessions(session_id TEXT PRIMARY KEY, cwd TEXT, title TEXT, extra_json TEXT,
      conversation_mode TEXT, execution_kind TEXT, deleted_at TEXT, session_kind TEXT DEFAULT 'standard')`);
    db.prepare(`INSERT INTO chat_sessions(session_id,cwd,title,extra_json,conversation_mode,execution_kind)
      VALUES(?,?,?,'{}','normal','local')`).run(id, files.repo, 'Desktop title ' + marker);
  } finally {
    db.close();
  }
  return file;
}

async function startReader(t, source, { longTimeline, ...options } = {}) {
  const files = await readerFiles(t, source, longTimeline);
  if (source === 'qoder') {
    options.qoderDesktopDb = titleDatabase(files, 'A');
    files.otherDesktopDb = titleDatabase(files, 'B');
  }
  let fail = false;
  const server = createServer(null, 0, {
    source, repo: files.repo, [getSourceAdapter(source).homeOption]: files.home, sessionPrewarm: false,
    buildIndex: async context => {
      if (fail) throw new Error('Controlled refresh failure');
      return getSourceAdapter(source).buildIndex(context);
    },
    ...options,
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = 'http://127.0.0.1:' + server.address().port;
  await waitForJob(base);
  const initial = await json(base, '/api/state');
  assert.equal(initial.totals.sessionCount, 1);
  const rebuild = async (repoRoot = files.repo, { failure = false, start } = {}) => {
    fail = failure;
    try {
      const result = start
        ? await start(repoRoot)
        : await json(base, '/api/project', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repoRoot }),
        });
      await waitForJob(base, result.job.id, failure ? 'failed' : 'succeeded');
      return await json(base, '/api/state');
    } finally {
      fail = false;
    }
  };
  return { ...files, base, initial, rebuild };
}

async function locators(base) {
  const { sessions: [session] } = await json(base, '/api/sessions');
  const root = '/api/sessions/' + encodeURIComponent(session.id);
  const timeline = root + '/timeline';
  const { events } = await json(base, timeline);
  const event = events.find(candidate => candidate.preview.includes('SNAPSHOT_'));
  assert.ok(event);
  const record = event.rawRefs[0];
  const envelope = root + '/events/' + encodeURIComponent(event.id);
  const detail = envelope + '/detail';
  const value = await json(base, detail);
  const image = value.inspectorSections?.find(section => section.type === 'image_preview')?.images[0].src;
  return {
    input: { sessionId: session.id, eventId: event.id, layer: 'main' }, record, image,
    routes: {
      sessions: '/api/sessions', suggestions: '/api/file-suggestions?sessionId=' + encodeURIComponent(session.id),
      timeline, activity: root + '/file-activity?file=sample.txt', envelope, detail, analysis: root + '/analysis',
      raw: root + '/raw/' + encodeURIComponent(record.rawId),
    },
  };
}

module.exports = { readerFiles, startReader, locators, json, waitForJob, pixels };
