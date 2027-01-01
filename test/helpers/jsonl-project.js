'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createServer } = require('../../server');
const { getSourceAdapter } = require('../../src/source-adapters');
const { json, waitForJob } = require('./snapshot-reader');

const ids = {
  A: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',
  B: 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb',
  C: 'cccccccc-3333-4333-8333-cccccccccccc',
};
const time = (index) => new Date(1790000000000 + index * 1000).toISOString();

// One synthetic user message per row. Each source stores a Session in one JSONL
// file, and `file` is the path below the source home.
const sources = {
  codex: {
    file: (id) => `sessions/2026/01/01/rollout-2026-01-01T00-00-00-${id}.jsonl`,
    header: (id, cwd) => ({ timestamp: time(0), type: 'session_meta', payload: { id, cwd } }),
    message: (text, index) => ({ timestamp: time(index), type: 'event_msg', payload: { type: 'user_message', message: text } }),
  },
  'claude-code': {
    file: (id, folder) => `projects/-${folder}/${id}.jsonl`,
    message: (text, index, id, cwd) => ({ type: 'user', version: '2.1.330', cwd, sessionId: id, uuid: 'row-' + index,
      parentUuid: index > 1 ? 'row-' + (index - 1) : null, isSidechain: false, timestamp: time(index),
      message: { role: 'user', content: [{ type: 'text', text }] } }),
  },
  'deepseek-harness': {
    file: (id) => `${id}/session.v4.jsonl`,
    header: (id, cwd) => ({ type: 'session', id, cwd, version: 4, createdAt: 1, isSeeded: false, delegationDepth: 0 }),
    message: (text, index) => ({ type: 'user/message', time: index + 1, seq: index - 1, surfaceOp: 'append',
      data: { id: 'u' + index, source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text }] } }),
  },
  pi: {
    file: (id, folder) => `sessions/--${folder}--/2026-01-01T00-00-00-000Z_${id}.jsonl`,
    header: (id, cwd) => ({ type: 'session', version: 3, id, timestamp: time(0), cwd }),
    message: (text, index) => ({ type: 'message', id: 'm' + index, parentId: index > 1 ? 'm' + (index - 1) : null,
      timestamp: time(index), message: { role: 'user', content: text } }),
  },
  qoder: {
    file: (id, folder) => `projects/${folder}/${id}.jsonl`,
    message: (text, index, id, cwd) => ({ type: 'user', uuid: 'row-' + index, parentUuid: index > 1 ? 'row-' + (index - 1) : null,
      sessionId: id, cwd, timestamp: time(index), message: { role: 'user', content: [{ type: 'text', text }] } }),
  },
  workbuddy: {
    file: (id, folder) => `projects/${folder}/${id}.jsonl`,
    message: (text, index, id, cwd) => ({ type: 'message', id: 'm' + index, ...(index > 1 ? { parentId: 'm' + (index - 1) } : {}),
      timestamp: 1790000000000 + index * 1000, sessionId: id, cwd, role: 'user', content: [{ type: 'input_text', text }] }),
  },
};

// A project with Sessions A and B, and another project with Session C.
async function jsonlProject(t, source) {
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'jsonl-project-'));
  t.after(() => fsp.rm(temp, { recursive: true, force: true }));
  // Windows TEMP can use a short name. Match the canonical paths opened by Claude.
  const root = await fsp.realpath(temp);
  const { file, header, message } = sources[source];
  const home = path.join(root, 'home');
  const repo = path.join(root, 'project-one');
  const other = path.join(root, 'project-two');
  await Promise.all([home, repo, other].map((dir) => fsp.mkdir(dir)));
  const lines = (rows) => rows.map((row) => JSON.stringify(row) + '\n').join('');
  const project = {
    source, home, repo, other, ids,
    file: (name, cwd = repo) => path.join(home, file(ids[name] || name, path.basename(cwd))),
    async write(name, cwd = repo, target = project.file(name, cwd)) {
      const id = ids[name] || name;
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, lines([...(header ? [header(id, cwd)] : []), message('Text ' + name, 1, id, cwd)]));
      return target;
    },
    append: (name, text, index = 2, cwd = repo) => fsp.appendFile(project.file(name, cwd), lines([message(text, index, ids[name] || name, cwd)])),
  };
  await project.write('A');
  await project.write('B');
  await project.write('C', other);
  return project;
}

const readOperations = ['open', 'readFile', 'readdir', 'opendir'];

// Fail reads of selected paths as Node.js does. A target is a path or a
// pattern. Metadata stays available, as it does for a file that another Windows
// process holds open, unless `operations` names it. With `read`, the file
// opens and reading its content fails. `reads` counts the attempts at the named
// operations, and `after` lets that many succeed first.
function blockReads(t) {
  const blocked = new Map();
  const key = (target) => target instanceof RegExp ? target : path.resolve(target).toLowerCase();
  const failure = (target, operation = 'open') => {
    if (typeof target !== 'string') return null;
    const file = path.resolve(target);
    const rule = blocked.get(key(target))
      || [...blocked].find(([pattern]) => pattern instanceof RegExp && pattern.test(file))?.[1];
    if (!rule?.operations.includes(operation)) return null;
    rule.files.add(file);
    if (++rule.reads <= rule.after) return null;
    return Object.assign(new Error(`${rule.code}: synthetic failure, ${operation} '${target}'`), { code: rule.code, path: target, syscall: operation });
  };
  for (const name of [...readOperations, 'realpath']) {
    const original = fsp[name];
    t.mock.method(fsp, name, async (target, ...rest) => {
      const error = failure(target, name) || (name === 'readFile' && failure(target, 'read'));
      if (error) throw error;
      const result = await original.call(fsp, target, ...rest);
      if (name === 'open') {
        const { read } = result;
        result.read = async (...args) => {
          const readError = failure(target, 'read');
          if (readError) throw readError;
          return read.apply(result, args);
        };
      }
      return result;
    });
  }
  const createReadStream = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (target, options) => {
    const error = failure(target);
    if (error) return new Readable({ read() { this.destroy(error); } });
    const read = (descriptor, ...args) => {
      const readError = failure(target, 'read');
      return readError ? process.nextTick(args.at(-1), readError) : fs.read(descriptor, ...args);
    };
    return createReadStream(target, { ...(typeof options === 'string' ? { encoding: options } : options),
      fs: { open: fs.open, close: fs.close, read } });
  });
  return {
    block(target, code, { after = 0, operations = readOperations } = {}) {
      const rule = { code, after, operations, reads: 0, files: new Set() };
      blocked.set(key(target), rule);
      return rule;
    },
    unblock: (target) => blocked.delete(key(target)),
  };
}

async function openProject(t, source, project, options = {}) {
  const server = createServer(null, 0, {
    source, repo: project.repo, [getSourceAdapter(source).homeOption]: project.home, sessionPrewarm: false, ...options,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const base = 'http://127.0.0.1:' + server.address().port;
  const read = (route, init) => json(base, route, init);
  await waitForJob(base);
  return {
    base, read,
    state: () => read('/api/state'),
    start: (repoRoot = project.repo) => read('/api/project', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ repoRoot }) }),
    async refresh(status = 'succeeded', repoRoot = project.repo) {
      const { job } = await this.start(repoRoot);
      const settled = await waitForJob(base, job.id, status);
      const state = await this.state();
      // The job and the installed state must describe the same outcome.
      if (status === 'succeeded') {
        assert.deepEqual(settled.job.unavailableSessions, state.unavailableSessions);
        assert.deepEqual(settled.job.sourceAccess, state.sourceAccess);
      }
      return { job: settled.job, state };
    },
    async sessions() {
      const { sessions } = await read('/api/sessions');
      return sessions.map((session) => ({ ...session,
        name: Object.keys(project.ids).find((name) => project.ids[name] === session.sourceSessionId) }))
        .sort((left, right) => left.id.localeCompare(right.id));
    },
    async names() { return (await this.sessions()).map(({ name }) => name).sort(); },
    async text(sessionId) {
      const { events } = await read(`/api/sessions/${encodeURIComponent(sessionId)}/timeline`);
      return events.map(({ preview }) => preview).join('\n');
    },
  };
}

module.exports = { blockReads, ids, jsonlProject, jsonlSources: Object.keys(sources), openProject };
