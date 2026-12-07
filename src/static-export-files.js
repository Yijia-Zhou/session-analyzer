'use strict';

const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { stableJson } = require('./shared/static-projection');
const { FORMAT: METADATA_FORMAT } = require('./shared/static-metadata');

const HARD_FILE_BYTES = 20 * 1024 * 1024;
const MAX_FILES = 20_000;
const EXPORT_FORMAT = 'session-analyzer-static-v1';

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;

async function inputFingerprint(sourceHome) {
  const inputs = [];
  async function inspect(relative, optional) {
    const absolute = path.join(sourceHome, relative);
    const stat = await fs.lstat(absolute).catch((error) => {
      if (optional && error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) return;
    if (stat.isDirectory()) {
      for (const entry of await fs.readdir(absolute)) await inspect(`${relative}/${entry}`, false);
    } else if (stat.isFile()) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(absolute)) hash.update(chunk);
      inputs.push([relative, hash.digest('hex')]);
    } else {
      throw new Error(`Frozen source entries must be ordinary files or directories: ${relative}`);
    }
  }
  await inspect('sessions', true);
  await inspect('archived_sessions', true);
  await inspect('session_index.jsonl', true);
  const livePointer = await fs.lstat(path.join(sourceHome, 'state_5.sqlite')).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (livePointer) throw new Error('Use a frozen source pack without the live state_5.sqlite pointer database.');
  return sha256(stableJson(inputs.sort(([left], [right]) => compareText(left, right))));
}

async function realOutputPath(target) {
  try {
    return await fs.realpath(target);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return path.join(await realOutputPath(path.dirname(target)), path.basename(target));
  }
}

function contains(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

async function checkOutputDirectory(value, { force, repoRoot, sourceHomes }) {
  const requested = path.resolve(value);
  const stat = await fs.lstat(requested).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (stat && !stat.isDirectory()) throw new Error('Output must be an ordinary directory.');
  const target = await realOutputPath(requested);
  const sources = await Promise.all(sourceHomes.map(realOutputPath));
  const [home, checkout] = await Promise.all([realOutputPath(os.homedir()), realOutputPath(repoRoot)]);
  if (contains(target, home) || contains(target, checkout)
      || sources.some((source) => contains(target, source) || contains(source, target))) {
    throw new Error('Output overlaps a protected directory or the frozen source.');
  }
  if (stat && (await fs.readdir(target)).length) {
    const markerPath = path.join(target, 'export-report.json');
    const markerStat = await fs.lstat(markerPath).catch(() => null);
    const marker = markerStat?.isFile() && markerStat.size <= HARD_FILE_BYTES
      ? await fs.readFile(markerPath, 'utf8').then(JSON.parse).catch(() => null) : null;
    const version = marker?.dataVersion;
    const priorData = /^[a-f0-9]{64}$/.test(version || '')
      && await fs.lstat(path.join(target, 'data', version, 'manifest.json')).catch(() => null);
    if (!force || marker?.format !== EXPORT_FORMAT || !priorData?.isFile()) {
      throw new Error('Nonempty output requires --force and a previous Session Analyzer export.');
    }
  }
  return { target, exists: Boolean(stat) };
}

async function installOutput(stage, output) {
  if (!output.exists) {
    await fs.rename(stage, output.target);
    return;
  }
  const backupDirectory = await fs.mkdtemp(path.join(path.dirname(output.target), '.sa-backup-'));
  const backup = path.join(backupDirectory, 'previous');
  let preserveBackup = false;
  let installed = false;
  try {
    await fs.rename(output.target, backup);
    try {
      await fs.rename(stage, output.target);
      installed = true;
    } catch (error) {
      try {
        await fs.rename(backup, output.target);
      } catch (rollbackError) {
        preserveBackup = true;
        throw new AggregateError([error, rollbackError], `Cannot restore previous export from ${backup}.`);
      }
      throw error;
    }
  } finally {
    if (!preserveBackup) {
      try {
        await fs.rm(backupDirectory, { recursive: true, force: true, maxRetries: 3 });
      } catch (error) {
        if (!installed) throw error;
        console.warn(`Static export installed. Previous output cleanup needs attention at ${backupDirectory}.`);
      }
    }
  }
}

function validOutputPath(relative) {
  return relative.length <= 150 && relative.split('/').every((segment) => segment && segment !== '.' && segment !== '..'
    && !/[<>:"\\|?*\u0000-\u001f]/.test(segment) && !/[. ]$/.test(segment)
    && !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(segment));
}

function createStaticWriter(root, dataRoot, targetBytes) {
  const entries = new Map();
  const warnings = [];

  async function write(relative, content, category, { data = true, unit, chunkTarget = data ? targetBytes : null } = {}) {
    const filename = data ? `${dataRoot}/${relative}` : relative;
    if (!validOutputPath(filename)) throw new Error(`Invalid export path: ${filename}`);
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const hash = sha256(bytes);
    const existing = entries.get(filename.toLowerCase());
    if (existing) {
      if (existing.path !== filename || existing.sha256 !== hash) throw new Error(`Conflicting export path: ${filename}`);
      return relative;
    }
    if (entries.size >= MAX_FILES) throw new Error(`Static export exceeds ${MAX_FILES} files.`);
    if (bytes.length > HARD_FILE_BYTES) throw new Error(`Static export item ${unit || filename} is ${bytes.length} bytes, above the ${HARD_FILE_BYTES}-byte limit.`);
    if (chunkTarget !== null && bytes.length > chunkTarget) {
      warnings.push({ code: 'FILE_ABOVE_CHUNK_TARGET', path: filename, bytes: bytes.length, ...(unit ? { unit } : {}) });
    }
    const diskPath = path.join(root, filename);
    await fs.mkdir(path.dirname(diskPath), { recursive: true });
    await fs.writeFile(diskPath, bytes, { flag: 'wx' });
    entries.set(filename.toLowerCase(), { path: filename, bytes: bytes.length, sha256: hash, category });
    return relative;
  }

  async function json(relative, value, category, options) {
    const serialized = stableJson(value);
    const chunkTarget = options?.chunkTarget ?? (options?.data === false ? null : targetBytes);
    if (chunkTarget === null || Buffer.byteLength(serialized) <= chunkTarget || !value || typeof value !== 'object') {
      return write(relative, serialized, category, options);
    }
    const directory = options?.data === false ? path.posix.join(path.posix.dirname(relative), 'meta')
      : category === 'manifest' ? 'inventory' : 'meta';
    const prefix = `${directory}/${sha256(relative).slice(0, 24)}`;
    const partPath = (index) => `${prefix}/${index.toString(36)}.json`;
    // Account for a fully padded next pointer and the enclosing JSON fields.
    const framingBytes = Buffer.byteLength(stableJson({ next: partPath(MAX_FILES), records: [] }));
    const available = Math.max(0, chunkTarget - framingBytes);
    let part = [];
    let partBytes = 0;
    let index = 0;

    async function flush(hasNext) {
      const next = hasNext ? JSON.stringify(partPath(index + 1)) : 'null';
      await write(partPath(index), `{"next":${next},"records":[${part.join(',')}]}`, category,
        { ...options, ...(part.length === 1 ? { unit: relative } : {}) });
      index += 1;
      part = [];
      partBytes = 0;
    }

    async function add(keys, entry) {
      if (entry === undefined) return;
      const record = stableJson([keys, entry]);
      const bytes = Buffer.byteLength(record);
      if (bytes > available && entry && typeof entry === 'object') {
        const isArray = Array.isArray(entry);
        const names = Object.keys(entry);
        if (!isArray) names.sort(compareText);
        if (names.length) {
          await add(keys, isArray ? [] : {});
          for (const name of names) await add([...keys, name], entry[name]);
          return;
        }
      }
      if (part.length && partBytes + 1 + bytes > available) await flush(true);
      partBytes += bytes + Number(Boolean(part.length));
      part.push(record);
    }

    await add([], value);
    await flush(false);
    return write(relative, stableJson({ format: METADATA_FORMAT, first: partPath(0) }), category, options);
  }

  async function blocks(prefix, records, category, { keyed = false, deduplicate = false, pageChunks, preferredBytes = targetBytes } = {}) {
    const chunks = [];
    let block = [];
    let blockBytes = 2;
    const entries = keyed ? [...records].sort(([a], [b]) => compareText(a, b)) : records.entries();
    async function flush() {
      if (!block.length) return;
      const text = `${keyed ? '{' : '['}${block.map((entry) => entry.text).join(',')}${keyed ? '}' : ']'}`;
      const name = deduplicate ? sha256(text).slice(0, 32) : chunks.length.toString(36);
      const filename = `${prefix}/${name}.json`;
      const first = block[0].key;
      const last = block.at(-1).key;
      await write(filename, text, category, block.length === 1 ? { unit: `${prefix} ${first}` } : {});
      chunks.push(keyed ? { first, last, path: filename } : filename);
      pageChunks?.push({ path: filename, start: first, count: block.length });
      block = [];
      blockBytes = 2;
    }
    for (const [key, value] of entries) {
      const text = keyed ? `${JSON.stringify(key)}:${stableJson(value)}` : stableJson(value);
      const bytes = Buffer.byteLength(text);
      if (block.length && blockBytes + 1 + bytes > Math.min(targetBytes, preferredBytes)) await flush();
      blockBytes += bytes + Number(Boolean(block.length));
      block.push({ key, text });
    }
    await flush();
    return chunks;
  }

  return { write, json, blocks, entries, warnings };
}

module.exports = { HARD_FILE_BYTES, MAX_FILES, EXPORT_FORMAT, sha256, compareText, inputFingerprint,
  checkOutputDirectory, installOutput, createStaticWriter };
