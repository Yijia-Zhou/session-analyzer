'use strict';

// Read-only Antigravity metadata capture via a private SQLite snapshot copy plus
// optional annotations/<id>.pbtxt title fallback. Never queries conversations_fts
// or raw_summary blobs, and never modifies the live database.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { setImmediate: yieldImmediate, setTimeout: sleep } = require('node:timers/promises');
const { SNAPSHOT_CHANGED, copySqliteMetadataSnapshot } = require('./sqlite-metadata-snapshot');
const { loadSqlite, sqliteFailureKind } = require('./sqlite-errors');
const { createProjectPathContext, projectPathFor } = require('./project-path-context');
const { sameProjectPath } = require('./shared/project-path');
const { isPathInsideOrSame } = require('./shared/fs-path');
const { SOURCE_KIND, abort, decodeFileUriToProjectPath, hash, parseAnnotationTitle } = require('./antigravity-storage');

const SNAPSHOT_CLEANUP_FAILED = 'ANTIGRAVITY_METADATA_SNAPSHOT_CLEANUP_FAILED';
const MAX_DATABASE_BYTES = 512 * 1024 * 1024;
const MAX_ANNOTATION_BYTES = 64 * 1024;
const MAX_ANCESTOR_DEPTH = 16;
const MAX_WORKSPACE_URIS = 64;
const BUSY_RETRY_DELAYS_MS = [50, 100, 200, 400];
const SUMMARY_DB_NAME = 'conversation_summaries.db';

const SUMMARY_TEXT_COLUMNS = [
  { name: 'conversation_id', maxChars: 512 },
  { name: 'title', maxChars: 4096 },
  { name: 'workspace_uris', maxChars: 65536 },
  { name: 'parent_conversation_id', maxChars: 512 },
  { name: 'agent_name', maxChars: 256 },
  { name: 'status', maxChars: 128 },
  { name: 'source', maxChars: 128 },
  { name: 'project_id', maxChars: 256 },
  { name: 'group_id', maxChars: 256 },
  { name: 'last_modified_time', maxChars: 128 },
];

const METADATA_KEYS = [
  'agentName',
  'conversationId',
  'groupId',
  'lastModifiedTime',
  'nestingDepth',
  'parentConversationId',
  'parentSource',
  'projectId',
  'source',
  'status',
  'title',
  'titleSource',
  'workspaceInheritedFromParent',
  'workspacePaths',
].join(',');

const PROJECT_PATH_KEYS = [
  'comparison',
  'components',
  'evidence',
  'key',
  'legacyAssumption',
  'namespace',
  'path',
  'raw',
  'reason',
  'root',
  'semantics',
  'status',
  'version',
].join(',');

const TITLE_SOURCES = new Set(['summary', 'annotation']);
const PARENT_SOURCES = new Set(['both', 'summary', 'parents_table']);
const STRING_LIMITS = {
  conversationId: 512,
  title: 4096,
  parentConversationId: 512,
  agentName: 256,
  status: 128,
  source: 128,
  projectId: 256,
  groupId: 256,
  lastModifiedTime: 128,
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function boundedString(value, maxChars, { allowEmpty = true } = {}) {
  if (typeof value !== 'string' || value.includes('\0') || value.length > maxChars) return false;
  return allowEmpty || value.length > 0;
}

function cleanScalar(value, maxChars) {
  if (typeof value !== 'string' || value.includes('\0')) return '';
  const trimmed = value.trim();
  return trimmed.length <= maxChars ? trimmed : '';
}

function safeNonNegativeInt(value) {
  if (typeof value === 'bigint') {
    return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : 0;
  }
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function isPrimaryKeyColumn(column) {
  return column?.pk === 1 || column?.pk === 1n;
}

function plainProjectPath(descriptor) {
  return {
    version: descriptor.version,
    status: descriptor.status,
    raw: descriptor.raw,
    path: descriptor.path,
    key: descriptor.key,
    namespace: descriptor.namespace,
    root: descriptor.root,
    components: [...descriptor.components],
    comparison: descriptor.comparison,
    semantics: descriptor.semantics,
    evidence: descriptor.evidence,
    legacyAssumption: Boolean(descriptor.legacyAssumption),
    reason: descriptor.reason || '',
  };
}

function cloneWorkspacePaths(paths) {
  return paths.map((entry) => ({ ...entry, components: [...entry.components] }));
}

function isValidPlainProjectPath(entry) {
  if (!isPlainObject(entry) || Object.keys(entry).sort().join(',') !== PROJECT_PATH_KEYS) return false;
  if (entry.status !== 'valid' || !Array.isArray(entry.components)
      || Object.getPrototypeOf(entry.components) !== Array.prototype) return false;
  if (entry.components.some((part) => typeof part !== 'string' || part.includes('\0'))) return false;
  return sameProjectPath(entry, entry);
}

function emptyMetadata(conversationId) {
  return {
    conversationId,
    title: '',
    titleSource: '',
    workspacePaths: [],
    workspaceInheritedFromParent: false,
    parentConversationId: '',
    parentSource: '',
    agentName: '',
    nestingDepth: 0,
    status: '',
    source: '',
    projectId: '',
    groupId: '',
    lastModifiedTime: '',
  };
}

function validMetadata(value, conversationId) {
  if (!isPlainObject(value) || Object.keys(value).sort().join(',') !== METADATA_KEYS) return false;
  if (!boundedString(conversationId, STRING_LIMITS.conversationId, { allowEmpty: false })) return false;
  if (value.conversationId !== conversationId) return false;
  for (const [key, limit] of Object.entries(STRING_LIMITS)) {
    if (!boundedString(value[key], limit)) return false;
  }
  if (value.title ? !TITLE_SOURCES.has(value.titleSource) : value.titleSource !== '') return false;
  if (value.parentConversationId) {
    if (value.parentConversationId === conversationId || !PARENT_SOURCES.has(value.parentSource)) return false;
  } else if (value.parentSource !== '') {
    return false;
  }
  if (!Number.isSafeInteger(value.nestingDepth) || value.nestingDepth < 0) return false;
  if (typeof value.workspaceInheritedFromParent !== 'boolean') return false;
  if (!Array.isArray(value.workspacePaths) || value.workspacePaths.length > MAX_WORKSPACE_URIS) return false;
  if (value.workspaceInheritedFromParent && (!value.workspacePaths.length || !value.parentConversationId)) return false;
  const seenKeys = new Set();
  for (const entry of value.workspacePaths) {
    if (!isValidPlainProjectPath(entry) || seenKeys.has(entry.key)) return false;
    seenKeys.add(entry.key);
  }
  return true;
}

function metadataDependency(value) {
  const text = JSON.stringify(value);
  return {
    role: 'conversation_metadata',
    pathIdentity: SUMMARY_DB_NAME,
    existence: 'present',
    kind: 'file',
    policy: 'copied_value',
    acceptedBytes: Buffer.byteLength(text),
    lineCount: 0,
    digest: hash(text),
    directoryEntries: [],
    evidence: { metadata: value },
  };
}

function guardedTextExpr(column, maxChars) {
  const maxBytes = maxChars * 4;
  return `CASE WHEN typeof("${column}") = 'text' AND length(CAST("${column}" AS BLOB)) <= ${maxBytes} AND length("${column}") <= ${maxChars} THEN "${column}" END AS "${column}"`;
}

function parseWorkspaceUris(raw, context, artifact, onDiagnostic) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const deduped = new Map();
  for (const uri of parsed.slice(0, MAX_WORKSPACE_URIS)) {
    if (typeof uri !== 'string') continue;
    const decoded = decodeFileUriToProjectPath(uri);
    if (!decoded) continue;
    const descriptor = projectPathFor(decoded.rawPath, context, artifact, onDiagnostic, decoded.semantics);
    if (descriptor.status === 'valid' && !deduped.has(descriptor.key)) {
      deduped.set(descriptor.key, plainProjectPath(descriptor));
    }
  }
  return [...deduped.values()];
}

// Inherit only when nothing was recorded. A remote, malformed or oversized value
// names some other workspace, and its project must not be guessed from the parent.
function recordsNoWorkspace(row) {
  if (!row || !row.workspace_recorded) return true;
  const raw = row.workspace_uris;
  if (typeof raw !== 'string') return false;
  if (!raw.trim()) return true;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && !parsed.length;
  } catch { return false; }
}

function isSafeAnnotationId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= STRING_LIMITS.conversationId
    && id !== '.' && id !== '..' && !/[\\/\0]/.test(id);
}

async function readAnnotationTitles(sourceHome, metadataById, ids, signal) {
  const missing = ids.filter((id) => !metadataById.get(id)?.title && isSafeAnnotationId(id));
  if (!missing.length) return;
  const annotationsDir = path.join(sourceHome, 'annotations');
  let realAnnotationsDir;
  try {
    const dirStat = await fsp.lstat(annotationsDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
    realAnnotationsDir = await fsp.realpath(annotationsDir);
  } catch (error) {
    abort(signal);
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)) return;
    return;
  }
  for (const id of missing) {
    abort(signal);
    const pbtxtPath = path.join(annotationsDir, `${id}.pbtxt`);
    let handle;
    try {
      const leaf = await fsp.lstat(pbtxtPath, { bigint: true });
      if (leaf.isSymbolicLink() || !leaf.isFile() || leaf.size > BigInt(MAX_ANNOTATION_BYTES)) continue;
      if (!isPathInsideOrSame(await fsp.realpath(pbtxtPath), realAnnotationsDir)) continue;
      handle = await fsp.open(pbtxtPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile() || stat.dev !== leaf.dev || stat.ino !== leaf.ino || stat.size > BigInt(MAX_ANNOTATION_BYTES)) continue;
      const expected = Number(stat.size);
      const chunks = [];
      let offset = 0;
      while (offset < expected) {
        abort(signal);
        const buf = Buffer.allocUnsafe(Math.min(16 * 1024, expected - offset));
        const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
        if (!bytesRead) break;
        chunks.push(buf.subarray(0, bytesRead));
        offset += bytesRead;
      }
      const title = parseAnnotationTitle(Buffer.concat(chunks).toString('utf8'));
      if (title) {
        const entry = metadataById.get(id);
        entry.title = title;
        entry.titleSource = 'annotation';
      }
    } catch (error) {
      abort(signal);
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'EIO'].includes(error.code)) continue;
    } finally {
      await handle?.close();
    }
  }
}

function metadataError(kind, cause) {
  const error = (code, statusCode, message) => Object.assign(new Error(message, { cause }), { code, statusCode });
  switch (kind) {
    case 'busy':
      return Object.assign(error('ANTIGRAVITY_METADATA_BUSY', 503, `Antigravity ${SUMMARY_DB_NAME} is busy or changed during reading. Wait a moment and retry.`), { retryAfterSeconds: 1 });
    case 'unavailable':
      return error('ANTIGRAVITY_SQLITE_UNAVAILABLE', 501, 'Antigravity requires a supported Node.js release with built-in node:sqlite enabled.');
    case 'full':
      return error('ANTIGRAVITY_DISK_FULL', 507, 'Insufficient disk space for the Antigravity metadata snapshot. Free space in the temporary directory and retry.');
    case 'permission':
      return error('ANTIGRAVITY_PERMISSION_DENIED', 403, `Check read access to Antigravity ${SUMMARY_DB_NAME} and its side files and write access to the temporary directory.`);
    default:
      return error('ANTIGRAVITY_METADATA_UNAVAILABLE', 422, `Antigravity ${SUMMARY_DB_NAME} could not be read (${kind}). Sessions cannot be assigned to projects without it.`);
  }
}

async function captureSummaries(dbPath, ids, { signal, onDiagnostic, onCleanupError, context }) {
  const metadataById = new Map();
  const reportedConflicts = new Set();
  const reportParentConflict = (id, message) => {
    if (reportedConflicts.has(id)) return;
    reportedConflicts.add(id);
    onDiagnostic({ code: 'ANTIGRAVITY_PARENT_CONFLICT', path: dbPath, message });
  };

  let snapshot;
  let db;
  try {
    const root = await fsp.realpath(path.dirname(dbPath));
    snapshot = await copySqliteMetadataSnapshot(dbPath, {
      root,
      signal,
      maxFileBytes: MAX_DATABASE_BYTES,
      maxTotalBytes: MAX_DATABASE_BYTES,
      prefix: 'session-analyzer-antigravity-meta-',
      onCleanupError,
    });
    const DatabaseSync = loadSqlite({ readBigInts: true });
    db = new DatabaseSync(snapshot.filename, { readOnly: true, allowExtension: false });
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 50; BEGIN');

    const summaryTable = db.prepare("SELECT type FROM sqlite_master WHERE name = 'conversation_summaries'").get();
    const summaryInfo = summaryTable?.type === 'table'
      ? db.prepare('PRAGMA table_info(conversation_summaries)').all()
      : [];
    if (summaryTable?.type !== 'table'
        || summaryInfo.filter((col) => Boolean(col?.pk)).length !== 1
        || !summaryInfo.some((col) => col.name === 'conversation_id' && isPrimaryKeyColumn(col))
        || !summaryInfo.some((col) => col.name === 'workspace_uris')) {
      throw new Error('Unsupported Antigravity conversation_summaries schema');
    }
    const summaryCols = new Set(summaryInfo.map((col) => col.name));
    const summarySelect = SUMMARY_TEXT_COLUMNS
      .filter((col) => summaryCols.has(col.name))
      .map((col) => guardedTextExpr(col.name, col.maxChars));
    summarySelect.push('"workspace_uris" IS NOT NULL AS "workspace_recorded"');
    if (summaryCols.has('nesting_depth')) {
      summarySelect.push('CASE WHEN typeof("nesting_depth") = \'integer\' THEN "nesting_depth" END AS "nesting_depth"');
    }
    const summaryQuery = db.prepare(`SELECT ${summarySelect.join(', ')} FROM conversation_summaries WHERE "conversation_id" = ? LIMIT 2`);
    // Set per statement: supported Node.js releases may ignore the constructor option.
    summaryQuery.setReadBigInts(true);

    const parentsTable = db.prepare("SELECT type FROM sqlite_master WHERE name = 'conversation_parents'").get();
    let parentsQuery = null;
    if (parentsTable?.type === 'table') {
      const parentInfo = db.prepare('PRAGMA table_info(conversation_parents)').all();
      const parentCols = new Set(parentInfo.map((col) => col.name));
      if (parentCols.has('conversation_id') && parentCols.has('parent_id')) {
        parentsQuery = db.prepare(
          `SELECT ${guardedTextExpr('conversation_id', 512)}, ${guardedTextExpr('parent_id', 512)} FROM conversation_parents WHERE "conversation_id" = ? LIMIT 2`,
        );
      }
    }

    const rowCache = new Map();
    const loadConversation = (conversationId) => {
      if (rowCache.has(conversationId)) return rowCache.get(conversationId);
      const summaryRows = summaryQuery.all(conversationId);
      const summaryRow = summaryRows.length === 1 && summaryRows[0].conversation_id === conversationId ? summaryRows[0] : null;
      const parentRows = parentsQuery ? parentsQuery.all(conversationId) : [];
      const tableParentSet = new Set();
      let tableConflict = false;
      for (const row of parentRows) {
        if (row.conversation_id !== conversationId) continue;
        const parentId = cleanScalar(row.parent_id, STRING_LIMITS.parentConversationId);
        if (parentId) tableParentSet.add(parentId);
      }
      if (tableParentSet.size > 1) tableConflict = true;
      const summaryParent = summaryRow ? cleanScalar(summaryRow.parent_conversation_id, STRING_LIMITS.parentConversationId) : '';
      const tableParent = !tableConflict && tableParentSet.size === 1 ? [...tableParentSet][0] : '';

      let parentConversationId = '';
      let parentSource = '';
      if (tableConflict) {
        reportParentConflict(conversationId, `Conflicting conversation_parents entries for ${conversationId}.`);
      } else if (summaryParent === conversationId || tableParent === conversationId) {
        reportParentConflict(conversationId, `Self-referencing parent link ignored for ${conversationId}.`);
      } else if (summaryParent && tableParent) {
        if (summaryParent === tableParent) {
          parentConversationId = summaryParent;
          parentSource = 'both';
        } else {
          reportParentConflict(conversationId, `Parent mismatch between conversation_summaries and conversation_parents for ${conversationId}.`);
        }
      } else if (summaryParent) {
        parentConversationId = summaryParent;
        parentSource = 'summary';
      } else if (tableParent) {
        parentConversationId = tableParent;
        parentSource = 'parents_table';
      }

      const title = summaryRow ? cleanScalar(summaryRow.title, STRING_LIMITS.title) : '';
      const workspacePaths = summaryRow
        ? parseWorkspaceUris(summaryRow.workspace_uris, context, dbPath, onDiagnostic)
        : [];
      const record = {
        metadata: {
          conversationId,
          title,
          titleSource: title ? 'summary' : '',
          workspacePaths,
          workspaceInheritedFromParent: false,
          parentConversationId,
          parentSource,
          agentName: summaryRow ? cleanScalar(summaryRow.agent_name, STRING_LIMITS.agentName) : '',
          nestingDepth: summaryRow ? safeNonNegativeInt(summaryRow.nesting_depth) : 0,
          status: summaryRow ? cleanScalar(summaryRow.status, STRING_LIMITS.status) : '',
          source: summaryRow ? cleanScalar(summaryRow.source, STRING_LIMITS.source) : '',
          projectId: summaryRow ? cleanScalar(summaryRow.project_id, STRING_LIMITS.projectId) : '',
          groupId: summaryRow ? cleanScalar(summaryRow.group_id, STRING_LIMITS.groupId) : '',
          lastModifiedTime: summaryRow ? cleanScalar(summaryRow.last_modified_time, STRING_LIMITS.lastModifiedTime) : '',
        },
        directWorkspacePaths: workspacePaths,
        inheritsWorkspace: recordsNoWorkspace(summaryRow),
      };
      rowCache.set(conversationId, record);
      return record;
    };

    let checked = 0;
    for (const id of ids) {
      abort(signal);
      if (++checked % 128 === 0) {
        await yieldImmediate();
        abort(signal);
      }
      const record = loadConversation(id);
      if (record.inheritsWorkspace && record.metadata.parentConversationId) {
        const visited = new Set([id]);
        let currentParentId = record.metadata.parentConversationId;
        let depth = 0;
        while (currentParentId && depth < MAX_ANCESTOR_DEPTH && !visited.has(currentParentId)) {
          abort(signal);
          visited.add(currentParentId);
          depth += 1;
          const ancestor = loadConversation(currentParentId);
          if (ancestor.directWorkspacePaths.length) {
            record.metadata.workspacePaths = cloneWorkspacePaths(ancestor.directWorkspacePaths);
            record.metadata.workspaceInheritedFromParent = true;
            break;
          }
          if (!ancestor.inheritsWorkspace) break;
          currentParentId = ancestor.metadata.parentConversationId;
        }
      }
      metadataById.set(id, validMetadata(record.metadata, id) ? record.metadata : emptyMetadata(id));
    }

    db.exec('ROLLBACK');
    return metadataById;
  } finally {
    try { db?.close(); } finally { await snapshot?.dispose(); }
  }
}

// Transcripts carry no workspace of their own, so an uncaptured database would
// silently drop every session. Fail instead: callers then keep the prior revision.
async function readAntigravityMetadata(sourceHome, conversationIds, { signal, onDiagnostic, projectPathContext } = {}) {
  abort(signal);
  const ids = [...new Set(
    (Array.isArray(conversationIds) ? conversationIds : [])
      .filter((id) => boundedString(id, STRING_LIMITS.conversationId, { allowEmpty: false })),
  )];
  if (!ids.length) return new Map();

  const dbPath = path.join(sourceHome, SUMMARY_DB_NAME);
  const context = projectPathContext || createProjectPathContext({ sourceKind: SOURCE_KIND, sourceHome });
  const onCleanupError = (directory, error) => onDiagnostic?.({
    code: SNAPSHOT_CLEANUP_FAILED,
    path: directory,
    message: `Private Antigravity metadata snapshot cleanup failed (${error.code || 'unknown error'}). Remove this temporary directory once its files are no longer in use.`,
  });

  let metadataById;
  for (let attempt = 0; !metadataById; attempt += 1) {
    // Report only the attempt that supplies the result.
    const pending = [];
    try {
      metadataById = await captureSummaries(dbPath, ids, {
        signal, context, onCleanupError, onDiagnostic: (entry) => pending.push(entry),
      });
      abort(signal);
    } catch (error) {
      abort(signal);
      const kind = error?.code === SNAPSHOT_CHANGED ? 'busy' : sqliteFailureKind(error);
      if (kind !== 'busy' || attempt >= BUSY_RETRY_DELAYS_MS.length) throw metadataError(kind, error);
      await sleep(BUSY_RETRY_DELAYS_MS[attempt], undefined, { signal });
      continue;
    }
    for (const entry of pending) onDiagnostic?.(entry);
  }

  await readAnnotationTitles(sourceHome, metadataById, ids, signal);
  for (const id of ids) {
    const entry = metadataById.get(id);
    if (!validMetadata(entry, id)) metadataById.set(id, emptyMetadata(id));
  }
  return metadataById;
}

module.exports = {
  SNAPSHOT_CLEANUP_FAILED,
  emptyMetadata,
  metadataDependency,
  readAntigravityMetadata,
  validMetadata,
};
