'use strict';

// Minimized synthetic equivalents of DSH 42235f12's schema/v{2,3}.sql,
// codec.ts and cold.ts. No DSH runtime or exported Session is needed.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { zstdCompressSync } = require('node:zlib');

const sha = value => createHash('sha256').update(value).digest('hex');
const user = (seq, text) => ({
  type: 'user/message', seq, time: 1234 + seq, surfaceOp: 'append',
  data: { id: 'u' + seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
});

async function fixture(t, version = 3) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-dsh-db-'));
  const repoRoot = path.join(root, 'repo');
  const sourceHome = path.join(root, 'sessions');
  const dir = path.join(sourceHome, '.segments');
  const file = path.join(dir, 'sessions.sqlite');
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(repoRoot);
  const db = new DatabaseSync(file);
  t.after(async () => {
    if (db.isOpen) db.close();
    await fs.rm(root, { force: true, recursive: true });
  });
  db.exec(`PRAGMA application_id=1146310723; PRAGMA user_version=${version}; PRAGMA journal_mode=WAL;
    CREATE TABLE sessions(session_id TEXT PRIMARY KEY,header TEXT,head_segment_id INTEGER,inherited_count INTEGER);
    CREATE TABLE segments(segment_id INTEGER PRIMARY KEY,segment_uuid TEXT, parent_id INTEGER,base_seq INTEGER);
    CREATE TABLE segment_paths(segment_id INTEGER,member_id INTEGER,end_seq INTEGER);
    CREATE TABLE events(event_no INTEGER PRIMARY KEY, segment_id INTEGER,seq INTEGER,type TEXT,time INTEGER,
      surface_op TEXT,source_seqs TEXT,ignorable INTEGER,codec INTEGER,data ANY) STRICT;
    ${version === 3 ? 'CREATE TABLE cold_segments(segment_id INTEGER,archive TEXT,sha256 TEXT,bytes INTEGER);' : ''}`);
  function session(id, segment, extra = {}, inherited = 0) {
    const header = { version: 4, id, cwd: repoRoot, createdAt: 1234, isSeeded: false, delegationDepth: 0, ...extra };
    db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(id, JSON.stringify(header), segment, inherited);
    db.prepare('INSERT INTO segments VALUES (?,?,?,?)').run(segment, 'segment-' + segment, inherited ? 1 : null, inherited);
    db.prepare('INSERT INTO segment_paths VALUES (?,?,9007199254740991)').run(segment, segment);
    if (inherited) db.prepare('INSERT INTO segment_paths VALUES (?,1,?)').run(segment, inherited);
    return header;
  }
  function insert(segment, event, codec = 0) {
    const text = JSON.stringify(event.data);
    const surface = event.surfaceOp;
    db.prepare('INSERT INTO events VALUES (NULL,?,?,?,?,?,?,?,?,?)').run(segment, event.seq, event.type, event.time,
      typeof surface === 'object' ? JSON.stringify(surface) : surface ?? null,
      JSON.stringify(event.sourceEventSeqs) ?? null, event.ignorable ? 1 : null, codec,
      codec === 0 ? text : codec === 1 ? zstdCompressSync(text) : Buffer.alloc(0));
  }
  async function legacy(header, text = 'obsolete content') {
    const legacyDir = path.join(sourceHome, 'project', header.id);
    await fs.mkdir(legacyDir, { recursive: true });
    const file = path.join(legacyDir, 'session.v4.jsonl');
    await fs.writeFile(file, [JSON.stringify({ type: 'session', ...header }), JSON.stringify(user(0, text)), ''].join('\n'));
    return file;
  }
  return { db, session, insert, legacy, file, dir, repoRoot, sourceHome };
}

module.exports = { fixture, sha, user };
