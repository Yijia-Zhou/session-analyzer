'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  SOURCE_KIND,
  collectAntigravityFiles,
  decodeFileUriToProjectPath,
  hash,
  parseAnnotationTitle,
  parseAntigravityDocument,
  readAntigravitySnapshot,
} = require('../src/antigravity-storage');

async function makeTempDir(t, prefix = 'antigravity-storage-test-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeTranscript(sessionsRoot, conversationId, filename, content) {
  const filePath = path.join(sessionsRoot, conversationId, '.system_generated', 'logs', filename);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, 'utf8');
  return filePath;
}

test('SOURCE_KIND and hash expose pinned values', () => {
  assert.equal(SOURCE_KIND, 'antigravity');
  assert.equal(hash('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('decodeFileUriToProjectPath decodes Windows drive, UNC, and POSIX URIs lexically', () => {
  assert.deepEqual(
    decodeFileUriToProjectPath('file:///e:/projects/demo-app'),
    { rawPath: 'e:\\projects\\demo-app', semantics: 'windows' },
  );
  assert.deepEqual(
    decodeFileUriToProjectPath('file:///e%3A/my%20repo'),
    { rawPath: 'e:\\my repo', semantics: 'windows' },
  );
  assert.deepEqual(
    decodeFileUriToProjectPath('file:///E%3a'),
    { rawPath: 'E:\\', semantics: 'windows' },
  );
  assert.deepEqual(
    decodeFileUriToProjectPath('file:///c:/'),
    { rawPath: 'c:\\', semantics: 'windows' },
  );
  assert.deepEqual(
    decodeFileUriToProjectPath('file://localhost/e:/repo'),
    { rawPath: 'e:\\repo', semantics: 'windows' },
  );
  assert.deepEqual(
    decodeFileUriToProjectPath('file://server/share/repo'),
    { rawPath: '\\\\server\\share\\repo', semantics: 'windows' },
  );
  assert.deepEqual(
    decodeFileUriToProjectPath('file://server/share'),
    { rawPath: '\\\\server\\share\\', semantics: 'windows' },
  );
  assert.deepEqual(
    decodeFileUriToProjectPath('file:///home/me/my%20repo'),
    { rawPath: '/home/me/my repo', semantics: undefined },
  );
  assert.deepEqual(
    decodeFileUriToProjectPath('file://localhost/home/me/a%5Cb'),
    { rawPath: '/home/me/a\\b', semantics: undefined },
  );
  assert.deepEqual(
    decodeFileUriToProjectPath('file:////server/share/repo'),
    { rawPath: '//server/share/repo', semantics: undefined },
  );
});

test('decodeFileUriToProjectPath rejects unsafe and non-file URIs', () => {
  const rejected = [
    '',
    null,
    undefined,
    'http:///home/me/repo',
    'https://example.com/repo',
    'file:/home/me/repo',
    'file://user:pass@localhost/home/me/repo',
    'file://user@server/share/repo',
    'file://localhost:8080/home/me/repo',
    'file://server:445/share/repo',
    'file:///home/me/repo?tab=1',
    'file:///home/me/repo#section',
    'file:///home/me/repo%00bad',
    'file:///home/me/a%2fb',
    'file:///home/me/a%2Fb',
    'file:///home/me/%ZZ',
    'file:///home/me/%2',
    'file:///home/me/%C0%AF',
    'file://./share/repo',
    'file://../share/repo',
    'file://server/./repo',
    'file://server/../repo',
    'file://server/%2e%2e/repo',
    'file://server/share%0a/repo',
    'file://server%09/share/repo',
    'file://server',
    'file://localhost',
    'file:///home/me/\u0007bell',
  ];
  for (const uri of rejected) {
    assert.equal(decodeFileUriToProjectPath(uri), null, `expected null for ${JSON.stringify(uri)}`);
  }
});

test('parseAnnotationTitle parses top-level title with unescaping and enforces bounds', () => {
  assert.equal(parseAnnotationTitle('title: "My session"\n'), 'My session');
  assert.equal(parseAnnotationTitle('# comment\nmeta { title: "nested" }\nmode: title\ntitle: "Real \\"Title\\"\\nLine 2"\n'), 'Real "Title"\nLine 2');
  assert.equal(parseAnnotationTitle('title: "\\344\\270\\255\\346\\226\\207"\n'), '中文');
  assert.equal(parseAnnotationTitle('title: "part 1" " part 2" # trailing\n'), 'part 1 part 2');
  assert.equal(parseAnnotationTitle('title: "\\u4f60\\u597d"\n'), '你好');
  assert.equal(parseAnnotationTitle('title: "bad\\000nul"\n'), '');
  assert.equal(parseAnnotationTitle('title: "bad"\0'), '');
  assert.equal(parseAnnotationTitle(`title: "${'a'.repeat(64 * 1024)}"\n`), '');
  assert.equal(parseAnnotationTitle('meta { title: "nested only" }\n'), '');
  assert.equal(parseAnnotationTitle('title: "first"\ntitle: "second"\n'), '');
  assert.equal(parseAnnotationTitle('title: "unterminated\n'), '');
  assert.equal(parseAnnotationTitle('title: "bad\\qescape"\n'), '');
  assert.equal(parseAnnotationTitle(''), '');
  assert.equal(parseAnnotationTitle(null), '');
});

test('collectAntigravityFiles prefers transcript_full.jsonl, falls back to transcript.jsonl, sorts deterministically, and emits root diagnostics', async (t) => {
  const root = await makeTempDir(t);
  const missing = path.join(root, 'missing');
  const diagnostics = [];
  assert.deepEqual(await collectAntigravityFiles(missing, undefined, (d) => diagnostics.push(d)), []);
  assert.equal(diagnostics[0].code, 'SOURCE_ROOT_NOT_FOUND');

  const notDir = path.join(root, 'plain-file');
  await fs.writeFile(notDir, 'x');
  diagnostics.length = 0;
  assert.deepEqual(await collectAntigravityFiles(notDir, undefined, (d) => diagnostics.push(d)), []);
  assert.equal(diagnostics[0].code, 'SOURCE_ROOT_NOT_DIRECTORY');

  const sessionsRoot = path.join(root, 'brain');
  await writeTranscript(sessionsRoot, 'conv-b', 'transcript.jsonl', '{"type":"USER_INPUT"}\n');
  await writeTranscript(sessionsRoot, 'conv-a', 'transcript.jsonl', '{"type":"USER_INPUT"}\n');
  await writeTranscript(sessionsRoot, 'conv-a', 'transcript_full.jsonl', '{"type":"USER_INPUT"}\n');
  await fs.mkdir(path.join(sessionsRoot, 'conv-empty'), { recursive: true });
  await fs.writeFile(path.join(sessionsRoot, 'stray.jsonl'), '{"type":"USER_INPUT"}\n');

  diagnostics.length = 0;
  const collected = await collectAntigravityFiles(sessionsRoot, undefined, (d) => diagnostics.push(d));
  assert.equal(diagnostics.length, 0);
  assert.deepEqual(collected.map(({ sourceFile, conversationId, transcriptVariant }) => ({ sourceFile, conversationId, transcriptVariant })), [
    {
      sourceFile: 'conv-a/.system_generated/logs/transcript_full.jsonl',
      conversationId: 'conv-a',
      transcriptVariant: 'full',
    },
    {
      sourceFile: 'conv-b/.system_generated/logs/transcript.jsonl',
      conversationId: 'conv-b',
      transcriptVariant: 'compact',
    },
  ]);
});

test('Antigravity discovery and snapshot reads reject a linked brain directory', async (t) => {
  const root = await makeTempDir(t);
  const sessionsRoot = path.join(root, 'brain');
  const outside = path.join(root, 'external');
  await writeTranscript(outside, 'conv', 'transcript.jsonl', '{}\n');
  await fs.symlink(outside, sessionsRoot, process.platform === 'win32' ? 'junction' : 'dir');
  const diagnostics = [];
  assert.deepEqual(await collectAntigravityFiles(sessionsRoot, undefined, d => diagnostics.push(d)), []);
  assert.equal(diagnostics[0].code, 'SOURCE_ROOT_UNREADABLE');
  const file = path.join(sessionsRoot, 'conv', '.system_generated', 'logs', 'transcript.jsonl');
  await assert.rejects(readAntigravitySnapshot(file, { sessionsRoot }), { code: 'INDEXED_SOURCE_STALE' });
});

test('collectAntigravityFiles and readAntigravitySnapshot reject symlinks', async (t) => {
  const root = await makeTempDir(t);
  const sessionsRoot = path.join(root, 'brain');
  await fs.mkdir(sessionsRoot, { recursive: true });
  const outsideDir = path.join(root, 'outside-conv');
  await fs.mkdir(path.join(outsideDir, '.system_generated', 'logs'), { recursive: true });
  await fs.writeFile(path.join(outsideDir, '.system_generated', 'logs', 'transcript_full.jsonl'), '{"type":"USER_INPUT"}\n', 'utf8');

  const dirSymlink = path.join(sessionsRoot, 'conv-sym-dir');
  await fs.symlink(outsideDir, dirSymlink, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await collectAntigravityFiles(sessionsRoot), []);
  await assert.rejects(
    readAntigravitySnapshot(path.join(dirSymlink, '.system_generated', 'logs', 'transcript_full.jsonl'), { sessionsRoot }),
    (error) => error.code === 'INDEXED_SOURCE_STALE',
  );

  // Also verify leaf symlink rejection via real file symlink when permitted, or lstat fallback.
  const outsideFile = path.join(root, 'outside.jsonl');
  await fs.writeFile(outsideFile, '{"type":"USER_INPUT"}\n', 'utf8');
  const logsDir = path.join(sessionsRoot, 'conv-sym-file', '.system_generated', 'logs');
  await fs.mkdir(logsDir, { recursive: true });
  const fileSymlink = path.join(logsDir, 'transcript_full.jsonl');
  try {
    await fs.symlink(outsideFile, fileSymlink, 'file');
    assert.deepEqual(await collectAntigravityFiles(sessionsRoot), []);
    await assert.rejects(
      readAntigravitySnapshot(fileSymlink, { sessionsRoot }),
      (error) => error.code === 'INDEXED_SOURCE_STALE',
    );
  } catch (error) {
    if (!(process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code))) throw error;
    await fs.writeFile(fileSymlink, '{"type":"USER_INPUT"}\n', 'utf8');
    const origLstat = fs.lstat;
    t.mock.method(fs, 'lstat', async (target, options) => {
      const stat = await origLstat(target, options);
      if (path.resolve(String(target)) === path.resolve(fileSymlink)) {
        return new Proxy(stat, {
          get(obj, prop) {
            if (prop === 'isSymbolicLink') return () => true;
            if (prop === 'isFile') return () => false;
            const value = obj[prop];
            return typeof value === 'function' ? value.bind(obj) : value;
          },
        });
      }
      return stat;
    });
    await assert.rejects(
      readAntigravitySnapshot(fileSymlink, { sessionsRoot }),
      (error) => error.code === 'INDEXED_SOURCE_STALE',
    );
  }
});

test('readAntigravitySnapshot handles torn tail, append-only replay, stale rewrite/truncate, busy change, and abort', async (t) => {
  const root = await makeTempDir(t);
  const sessionsRoot = path.join(root, 'brain');
  const line1 = JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'hi' }) + '\n';
  const line2 = JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'hello' }) + '\n';
  const tornPart = '{"step_index":2,"type":"GENERIC"';
  const filePath = await writeTranscript(sessionsRoot, 'conv-1', 'transcript_full.jsonl', line1 + tornPart);

  const initial = await readAntigravitySnapshot(filePath, { sessionsRoot });
  assert.equal(initial.torn, true);
  assert.equal(initial.acceptedBytes, Buffer.byteLength(line1));
  assert.deepEqual(initial.lines, [line1.slice(0, -1)]);

  const accepted = { acceptedBytes: initial.acceptedBytes, digest: initial.digest, fileIdentity: initial.fileIdentity };
  // Append-only: replay still matches committed prefix.
  await fs.writeFile(filePath, line1 + line2, 'utf8');
  const replayed = await readAntigravitySnapshot(filePath, { sessionsRoot, acceptedSnapshot: accepted });
  assert.equal(replayed.torn, false);
  assert.equal(replayed.digest, accepted.digest);
  assert.deepEqual(replayed.lines, [line1.slice(0, -1)]);

  // Rewrite same length with different bytes -> INDEXED_SOURCE_STALE.
  const rewritten = line1.replace('"hi"', '"NO"');
  await fs.writeFile(filePath, rewritten + line2, 'utf8');
  await assert.rejects(
    readAntigravitySnapshot(filePath, { sessionsRoot, acceptedSnapshot: accepted }),
    (error) => error.code === 'INDEXED_SOURCE_STALE',
  );

  // Truncate shorter than acceptedBytes -> INDEXED_SOURCE_STALE.
  await fs.writeFile(filePath, '{}', 'utf8');
  await assert.rejects(
    readAntigravitySnapshot(filePath, { sessionsRoot, acceptedSnapshot: accepted }),
    (error) => error.code === 'INDEXED_SOURCE_STALE',
  );

  // Missing file under acceptedSnapshot -> INDEXED_SOURCE_STALE.
  await fs.rm(filePath);
  await assert.rejects(
    readAntigravitySnapshot(filePath, { sessionsRoot, acceptedSnapshot: accepted }),
    (error) => error.code === 'INDEXED_SOURCE_STALE',
  );

  // File modified during indexing -> ANTIGRAVITY_SOURCE_BUSY.
  await fs.writeFile(filePath, line1 + line2, 'utf8');
  const origOpen = fs.open;
  t.mock.method(fs, 'open', async (target, ...args) => {
    const handle = await origOpen(target, ...args);
    if (target === filePath) {
      const origRead = handle.read.bind(handle);
      handle.read = async (...readArgs) => {
        const result = await origRead(...readArgs);
        await fs.appendFile(filePath, line2, 'utf8');
        return result;
      };
    }
    return handle;
  });
  await assert.rejects(
    readAntigravitySnapshot(filePath, { sessionsRoot }),
    (error) => error.code === 'ANTIGRAVITY_SOURCE_BUSY',
  );

  // Abort signal throws AbortError.
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    readAntigravitySnapshot(filePath, { sessionsRoot, signal: controller.signal }),
    (error) => error.name === 'AbortError',
  );
});

test('parseAntigravityDocument preserves malformed rows, keeps raw lines, and validates native envelope', () => {
  const validSnapshot = {
    lines: [
      '',
      '{"step_index":0,"type":"USER_INPUT","content":"hello"}',
      '{broken json',
      '{"step_index":1,"type":"PLANNER_RESPONSE","content":"world"}',
    ],
    acceptedBytes: 100,
    digest: hash('x'),
    torn: false,
    fileIdentity: { device: '1', inode: '2' },
  };
  const doc = parseAntigravityDocument(
    validSnapshot,
    'conv-1/.system_generated/logs/transcript.jsonl',
    { conversationId: 'conv-1', transcriptVariant: 'compact' },
  );
  assert.equal(doc.id, 'conv-1');
  assert.equal(doc.conversationId, 'conv-1');
  assert.equal(doc.transcriptVariant, 'compact');
  assert.equal(doc.rows.length, 3);
  assert.equal(doc.rows[0].line, 2);
  assert.equal(doc.rows[0].raw, validSnapshot.lines[1]);
  assert.equal(doc.rows[1].line, 3);
  assert.equal(doc.rows[1].parsed, null);
  assert.equal(doc.rows[1].parseError, 'Malformed JSON');
  assert.equal(doc.rows[2].line, 4);

  assert.throws(
    () => parseAntigravityDocument({ ...validSnapshot, lines: ['{"type":"other"}'] }, 'conv-1/.system_generated/logs/transcript_full.jsonl', { conversationId: 'conv-1', transcriptVariant: 'full' }),
    (error) => error.code === 'ANTIGRAVITY_TRANSCRIPT_INVALID',
  );
});
