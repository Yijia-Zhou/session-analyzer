'use strict';

const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');
const { isDeepStrictEqual } = require('node:util');
const { isPathInsideOrSame } = require('./shared/fs-path');
const { projectPathContains, sameProjectPath } = require('./shared/project-path');
const { createProjectPathContext, projectSelection, projectContextIndexFields } = require('./project-path-context');
const { CANONICAL_SCHEMA_VERSION } = require('./shared/canonical-schema');
const { createSessionQuery } = require('./session-query');
const { createProjectQueryStoreBuilder } = require('./project-query-store');
const { createSourceDiagnostics } = require('./source-diagnostics');
const { accessFailureReason, createAccessFailureReporter } = require('./source-access');
const storage = require('./antigravity-storage');
const metadata = require('./antigravity-metadata');
const logical = require('./antigravity-logical');
const { buildAntigravityEventDetail } = require('./antigravity-detail');

const ANTIGRAVITY_SOURCE_KIND = 'antigravity';
const TRANSCRIPT_FILENAMES = new Map([['full', 'transcript_full.jsonl'], ['compact', 'transcript.jsonl']]);

function defaultAntigravityHome() {
  return path.join(os.homedir(), '.gemini', 'antigravity-cli');
}

function rootFor(sourceHome) {
  return path.resolve(sourceHome, 'brain');
}

function transcriptAccess(sessionsRoot, notify) {
  // Both transcript variants claim the conversation ID of their directory.
  return createAccessFailureReporter(notify, {
    root: sessionsRoot,
    claimedId: (target) => path.relative(sessionsRoot, target).split(path.sep)[0],
  });
}

function report(error, filePath, callback, signal, onAccessFailure) {
  storage.abort(signal);
  if (error?.name === 'AbortError') throw error;
  if (!/^ANTIGRAVITY_/.test(error?.code || '') && !accessFailureReason(error)) throw error;
  onAccessFailure(error, filePath);
  callback?.({ code: error.code || 'SOURCE_ARTIFACT_UNREADABLE', path: filePath, message: error.message });
}

function projectCarried(session) {
  const { rawEvents, logicalEvents, analysis, presentationIndexes, ...carried } = session;
  return structuredClone(carried);
}

function catalog(sessions) {
  const maps = { main: new Map(), protocol: new Map(), raw: new Map() };
  for (const session of sessions) {
    for (const event of session.logicalEvents) {
      const value = event.layer === 'protocol' ? event.subtype : event.kind;
      const map = maps[event.layer];
      map.set(value, (map.get(value) || 0) + 1);
    }
    for (const raw of session.rawEvents) {
      maps.raw.set(raw.payloadType, (maps.raw.get(raw.payloadType) || 0) + 1);
    }
  }
  return Object.fromEntries(Object.entries(maps).map(([layer, map]) => [
    layer,
    [...map].sort((a, b) => a[0].localeCompare(b[0])).map(([value, count]) => ({ value, label: value, count })),
  ]));
}

const antigravityQuery = createSessionQuery({
  schemaVersion: CANONICAL_SCHEMA_VERSION,
  rawRef: logical.antigravityRawRef,
});

function workspaceProjectPaths(sessionMetadata) {
  const paths = [];
  const seen = new Set();
  for (const entry of sessionMetadata?.workspacePaths || []) {
    if (!entry || typeof entry !== 'object' || entry.status !== 'valid' || !sameProjectPath(entry, entry)) continue;
    if (!seen.has(entry.key)) {
      seen.add(entry.key);
      paths.push(entry);
    }
  }
  return paths;
}

const dependencyId = (entries) => `antigravity-dependencies:${storage.hash(JSON.stringify(entries))}`;
const snapshotId = (dependencySet, payload) => `antigravity-snapshot:${storage.hash(JSON.stringify({ dependencySet, payload }))}`;

async function discoverAntigravityProjects(options) {
  const { signal, onDiagnostic } = options;
  const context = createProjectPathContext({ ...options, sourceKind: ANTIGRAVITY_SOURCE_KIND });
  const sourceHome = context.sourceHome;
  const sessionsRoot = rootFor(sourceHome);
  const onAccessFailure = transcriptAccess(sessionsRoot, options.onAccessFailure);
  const files = await storage.collectAntigravityFiles(sessionsRoot, signal, onDiagnostic, onAccessFailure);
  const conversationIds = [...new Set(files.map((item) => item.conversationId))];
  const metadataById = conversationIds.length
    ? await metadata.readAntigravityMetadata(sourceHome, conversationIds, { signal, onDiagnostic, projectPathContext: context })
    : new Map();
  const projects = new Map();

  for (const item of files) {
    storage.abort(signal);
    try {
      const snapshot = await storage.readAntigravitySnapshot(item.filePath, { sessionsRoot, signal });
      const document = storage.parseAntigravityDocument(snapshot, item.sourceFile, {
        conversationId: item.conversationId,
        transcriptVariant: item.transcriptVariant,
      });
      const sessionMetadata = metadataById.get(item.conversationId) || metadata.emptyMetadata(item.conversationId);
      const workspacePaths = workspaceProjectPaths(sessionMetadata);
      if (!workspacePaths.length) continue;
      const updatedAt = document.rows.map((row) => logical.iso(row.parsed?.created_at)).filter(Boolean).at(-1)
        || logical.iso(sessionMetadata.lastModifiedTime);
      for (const projectPath of workspacePaths) {
        const repoRoot = projectPath.path;
        const project = projects.get(projectPath.key) || {
          repoRoot,
          projectPath,
          projectPathPolicyId: context.digest,
          projectPathEvidence: [],
          legacyAssumption: false,
          sessionCount: 0,
          updatedAt: '',
          bytes: 0,
          exists: false,
          source: 'antigravity-sessions',
        };
        project.projectPathEvidence = [...new Set([...project.projectPathEvidence, projectPath.evidence])].sort();
        project.legacyAssumption ||= projectPath.legacyAssumption;
        project.sessionCount += 1;
        project.bytes += document.acceptedBytes;
        if (updatedAt > project.updatedAt) project.updatedAt = updatedAt;
        projects.set(projectPath.key, project);
      }
    } catch (error) {
      report(error, item.filePath, onDiagnostic, signal, onAccessFailure);
    }
  }

  for (const project of projects.values()) {
    try { project.exists = (await fsp.stat(project.repoRoot)).isDirectory(); } catch { project.exists = false; }
  }
  return [...projects.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.repoRoot.localeCompare(b.repoRoot));
}

async function buildAntigravityIndex(options) {
  const { repoRoot, signal, onProgress, onDiagnostic } = options;
  const context = createProjectPathContext({ ...options, sourceKind: ANTIGRAVITY_SOURCE_KIND });
  const sourceHome = context.sourceHome;
  const selection = projectSelection(repoRoot, undefined, options.projectPathSemantics);
  const projectFields = { ...projectContextIndexFields(context, selection.path), projectPath: selection };
  const started = Date.now();
  const sessionsRoot = rootFor(sourceHome);
  const resolvedRepo = projectFields.projectPath.path;
  const diagnostics = createSourceDiagnostics();
  const addDiagnostic = diagnostics.add;
  diagnostics.add = (value) => { addDiagnostic(value); onDiagnostic?.(value); };

  const onAccessFailure = transcriptAccess(sessionsRoot, options.onAccessFailure);
  const files = await storage.collectAntigravityFiles(sessionsRoot, signal, diagnostics.add, onAccessFailure);
  const conversationIds = [...new Set(files.map((item) => item.conversationId))];
  const metadataById = conversationIds.length
    ? await metadata.readAntigravityMetadata(sourceHome, conversationIds, {
      signal,
      onDiagnostic: diagnostics.add,
      projectPathContext: context,
    })
    : new Map();

  const candidates = [];
  let skippedFileCount = 0;
  let unknownFileCount = 0;
  let candidateBytes = 0;

  for (const item of files) {
    storage.abort(signal);
    try {
      const snapshot = await storage.readAntigravitySnapshot(item.filePath, { sessionsRoot, signal });
      const document = storage.parseAntigravityDocument(snapshot, item.sourceFile, {
        conversationId: item.conversationId,
        transcriptVariant: item.transcriptVariant,
      });
      const sessionMetadata = metadataById.get(item.conversationId) || metadata.emptyMetadata(item.conversationId);
      const workspacePaths = workspaceProjectPaths(sessionMetadata);
      if (!workspacePaths.length) {
        unknownFileCount += 1;
        continue;
      }
      const matched = workspacePaths.find((candidate) => projectPathContains(candidate, projectFields.projectPath));
      if (!matched) {
        skippedFileCount += 1;
        continue;
      }
      if (document.torn) {
        diagnostics.add({
          code: 'ANTIGRAVITY_TORN_TAIL',
          path: item.filePath,
          message: 'Uncommitted final bytes were excluded from the indexed snapshot.',
        });
      }
      candidateBytes += document.acceptedBytes;
      candidates.push({
        filePath: item.filePath,
        sourceFile: item.sourceFile,
        conversationId: item.conversationId,
        transcriptVariant: item.transcriptVariant,
        acceptedSnapshot: {
          acceptedBytes: document.acceptedBytes,
          digest: document.digest,
          fileIdentity: document.fileIdentity,
        },
        sessionMetadata,
        selectedWorkspacePath: matched.path,
      });
    } catch (error) {
      report(error, item.filePath, diagnostics.add, signal, onAccessFailure);
      skippedFileCount += 1;
    }
  }

  const builder = createProjectQueryStoreBuilder({
    signal,
    presentationForEvent: antigravityQuery.projectQueryPresentation,
    shareTextRanges: true,
  });
  try {
    const sessions = [];
    const sessionsById = new Map();
    const materializationDependencies = new Map();
    const kindCounts = { main: new Map(), protocol: new Map(), raw: new Map() };
    let indexedFileCount = 0;
    let indexedBytes = 0;
    let eventCount = 0;
    let rawEventCount = 0;

    for (const candidate of candidates) {
      storage.abort(signal);
      onProgress?.({ phase: 'parsing', sessionId: candidate.conversationId });
      let document;
      try {
        const snapshot = await storage.readAntigravitySnapshot(
          path.resolve(sessionsRoot, candidate.sourceFile),
          { sessionsRoot, acceptedSnapshot: candidate.acceptedSnapshot, signal },
        );
        document = storage.parseAntigravityDocument(snapshot, candidate.sourceFile, {
          conversationId: candidate.conversationId,
          transcriptVariant: candidate.transcriptVariant,
        });
      } catch (error) {
        report(error, candidate.filePath, diagnostics.add, signal, onAccessFailure);
        skippedFileCount += 1;
        continue;
      }

      const session = logical.makeAntigravitySession(
        document,
        candidate.sourceFile,
        candidate.sessionMetadata,
        candidate.selectedWorkspacePath,
      );
      const entries = [
        {
          role: 'primary_transcript',
          pathIdentity: candidate.sourceFile,
          existence: 'present',
          kind: 'file',
          policy: 'accepted_prefix',
          acceptedBytes: document.acceptedBytes,
          lineCount: document.lines.length,
          digest: document.digest,
          directoryEntries: [],
          evidence: { fileIdentity: document.fileIdentity, transcriptVariant: candidate.transcriptVariant },
        },
        metadata.metadataDependency(candidate.sessionMetadata),
      ];
      const dependencySet = { schemaVersion: 1, id: dependencyId(entries), sourceKind: ANTIGRAVITY_SOURCE_KIND, entries };
      materializationDependencies.set(dependencySet.id, dependencySet);
      const payload = {
        sourceFile: candidate.sourceFile,
        transcriptVariant: candidate.transcriptVariant,
        parentConversationId: candidate.sessionMetadata.parentConversationId,
      };
      const descriptor = {
        schemaVersion: 1,
        dependencySetId: dependencySet.id,
        sourceSnapshotId: snapshotId(dependencySet, payload),
        payload,
      };
      const queryProjectionDigest = await builder.addSessionAsync(session);
      const indexed = {
        ...projectCarried(session),
        materializationDescriptor: descriptor,
        queryShardId: session.id,
        queryProjectionDigest,
      };
      sessions.push(indexed);
      sessionsById.set(indexed.id, indexed);
      const kinds = catalog([session]);
      for (const layer of Object.keys(kindCounts)) {
        for (const item of kinds[layer]) {
          kindCounts[layer].set(item.value, (kindCounts[layer].get(item.value) || 0) + item.count);
        }
      }
      eventCount += session.logicalEventCount;
      rawEventCount += session.rawEventCount;
      indexedFileCount += 1;
      indexedBytes += document.acceptedBytes;
    }

    sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    const eventKinds = Object.fromEntries(Object.entries(kindCounts).map(([layer, map]) => [
      layer,
      [...map].sort((a, b) => a[0].localeCompare(b[0])).map(([value, count]) => ({ value, label: value, count })),
    ]));
    return {
      sourceKind: ANTIGRAVITY_SOURCE_KIND,
      sourceHome: path.resolve(sourceHome),
      sourceRoot: sessionsRoot,
      sessionsRoot,
      ...projectFields,
      repoRoot: resolvedRepo,
      generatedAt: new Date().toISOString(),
      sourceDiagnostics: diagnostics.summary,
      sessions,
      sessionsById,
      materializationDependencies,
      projectQueryStore: builder.finish(),
      eventKinds,
      legacyRawOwners: { schemaVersion: 1, sourceKind: ANTIGRAVITY_SOURCE_KIND, entryCount: 0, accountedBytes: 2, payload: {} },
      totals: {
        fileCount: files.length,
        candidateFileCount: candidates.length,
        indexedFileCount,
        skippedFileCount,
        unknownFileCount,
        candidateBytes,
        indexedBytes,
        sessionCount: sessions.length,
        eventCount,
        rawEventCount,
        elapsedMs: Date.now() - started,
      },
    };
  } catch (error) {
    builder.dispose();
    throw error;
  }
}

function exactKeys(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort())) {
    throw new Error('Invalid Antigravity materialization fields');
  }
}

function validSourceFile(sourceFile, transcriptVariant) {
  if (typeof sourceFile !== 'string') return false;
  const parts = sourceFile.split('/');
  if (parts.length !== 4) return false;
  if (parts[1] !== '.system_generated' || parts[2] !== 'logs') return false;
  if (!parts[0] || parts[0] === '.' || parts[0] === '..' || /[\\/\0]/.test(parts[0])) return false;
  return TRANSCRIPT_FILENAMES.get(transcriptVariant) === parts[3];
}

function validateAntigravityMaterializationDescriptor({ materializationContext, indexedSession, descriptor, dependencySet }) {
  exactKeys(descriptor.payload, ['sourceFile', 'transcriptVariant', 'parentConversationId']);
  const { sourceFile, transcriptVariant, parentConversationId } = descriptor.payload;
  if (!['full', 'compact'].includes(transcriptVariant)
    || typeof sourceFile !== 'string'
    || sourceFile !== indexedSession.sourceFile
    || !validSourceFile(sourceFile, transcriptVariant)
    || path.isAbsolute(sourceFile)
    || !isPathInsideOrSame(path.resolve(materializationContext.sessionsRoot, sourceFile), materializationContext.sessionsRoot)
    || typeof parentConversationId !== 'string'
    || sourceFile.split('/')[0] !== indexedSession.sourceSessionId) {
    throw new Error('Invalid Antigravity transcript descriptor');
  }
  const expectedParentId = parentConversationId
    ? `${ANTIGRAVITY_SOURCE_KIND}:${logical.identityPart(parentConversationId)}`
    : '';
  if (indexedSession.parentSessionId !== expectedParentId) {
    throw new Error('Invalid Antigravity parent relationship descriptor');
  }
  if (dependencySet.entries.length !== 2) {
    throw new Error('Invalid Antigravity dependency count');
  }
  const entry = dependencySet.entries[0];
  exactKeys(entry, ['role', 'pathIdentity', 'existence', 'kind', 'policy', 'acceptedBytes', 'lineCount', 'digest', 'directoryEntries', 'evidence']);
  exactKeys(entry.evidence, ['fileIdentity', 'transcriptVariant']);
  exactKeys(entry.evidence.fileIdentity, ['device', 'inode']);
  if (entry.role !== 'primary_transcript'
    || entry.pathIdentity !== sourceFile
    || entry.existence !== 'present'
    || entry.kind !== 'file'
    || entry.policy !== 'accepted_prefix'
    || entry.acceptedBytes !== indexedSession.bytes
    || entry.lineCount !== indexedSession.lineCount
    || !/^[a-f0-9]{64}$/.test(entry.digest)
    || entry.directoryEntries.length !== 0
    || entry.evidence.transcriptVariant !== transcriptVariant
    || !Object.values(entry.evidence.fileIdentity).every((v) => typeof v === 'string' && /^\d+$/.test(v))) {
    throw new Error('Invalid Antigravity accepted-prefix dependency');
  }
  const metaEntry = dependencySet.entries[1];
  const sessionMetadata = metaEntry?.evidence?.metadata;
  if (metaEntry?.role !== 'conversation_metadata'
    || !metadata.validMetadata(sessionMetadata, indexedSession.sourceSessionId)
    || sessionMetadata.parentConversationId !== parentConversationId
    || !isDeepStrictEqual(metaEntry, metadata.metadataDependency(sessionMetadata))) {
    throw new Error('Invalid Antigravity conversation metadata dependency');
  }
  if (dependencySet.id !== dependencyId(dependencySet.entries)
    || descriptor.dependencySetId !== dependencySet.id
    || descriptor.sourceSnapshotId !== snapshotId(dependencySet, descriptor.payload)) {
    throw new Error('Invalid Antigravity dependency identity');
  }
}

function accepted(entry) {
  return {
    acceptedBytes: entry.acceptedBytes,
    digest: entry.digest,
    fileIdentity: entry.evidence.fileIdentity,
  };
}

async function materializeAntigravitySession({ materializationContext, indexedSession, dependencySet, signal }) {
  const payload = indexedSession.materializationDescriptor.payload;
  const snapshot = await storage.readAntigravitySnapshot(
    path.resolve(materializationContext.sessionsRoot, payload.sourceFile),
    {
      sessionsRoot: materializationContext.sessionsRoot,
      acceptedSnapshot: accepted(dependencySet.entries[0]),
      signal,
    },
  );
  const document = storage.parseAntigravityDocument(snapshot, payload.sourceFile, {
    conversationId: indexedSession.sourceSessionId,
    transcriptVariant: payload.transcriptVariant,
  });
  // Replay copied_value metadata directly; never reopen SQLite or annotations/.
  const sessionMetadata = dependencySet.entries[1].evidence.metadata;
  const session = logical.makeAntigravitySession(
    document,
    payload.sourceFile,
    sessionMetadata,
    indexedSession.projectAssociation,
  );
  if (!session
    || session.id !== indexedSession.id
    || session.rawEventCount !== indexedSession.rawEventCount
    || session.logicalEventCount !== indexedSession.logicalEventCount) {
    throw storage.stale();
  }
  return { ...session, materializationSnapshotId: indexedSession.materializationDescriptor.sourceSnapshotId };
}

async function snapshotForSession(index, session, signal) {
  const indexed = index.sessionsById.get(session.id);
  const descriptor = indexed?.materializationDescriptor;
  const dependency = descriptor && index.materializationDependencies.get(descriptor.dependencySetId);
  if (!dependency || indexed.sourceKind !== ANTIGRAVITY_SOURCE_KIND
    || session.materializationSnapshotId !== descriptor.sourceSnapshotId) {
    throw storage.stale();
  }
  return storage.readAntigravitySnapshot(
    path.resolve(index.sessionsRoot, descriptor.payload.sourceFile),
    {
      sessionsRoot: index.sessionsRoot,
      acceptedSnapshot: accepted(dependency.entries[0]),
      signal,
    },
  );
}

async function readAntigravityRawRecord(index, session, raw, options = {}) {
  if (!session.rawEvents.some((candidate) => candidate.rawId === raw.rawId && candidate.source.line === raw.source.line)) {
    return null;
  }
  const snapshot = await snapshotForSession(index, session, options.signal);
  const text = snapshot.lines[raw.source.line - 1];
  if (text === undefined) throw storage.stale();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* Preserve malformed bytes verbatim. */ }
  return {
    raw: text,
    parsed: logical.sanitizeAntigravityValue(parsed),
    rawId: raw.rawId,
    sourceKind: ANTIGRAVITY_SOURCE_KIND,
    sourceLocator: raw.sourceLocator,
  };
}

const antigravityAdapter = {
  kind: ANTIGRAVITY_SOURCE_KIND,
  label: 'Antigravity',
  homeOption: 'antigravityHome',
  homeLabel: 'Antigravity home',
  sessionLifecycle: 'indexed-materialized-v1',
  defaultHome: defaultAntigravityHome,
  query: antigravityQuery,
  discoverConfiguredProjects: async () => [],
  discoverProjects: discoverAntigravityProjects,
  buildIndex: buildAntigravityIndex,
  materializeSession: materializeAntigravitySession,
  buildEventDetail: buildAntigravityEventDetail,
  readRawRecord: readAntigravityRawRecord,
  validateMaterializationDescriptor: validateAntigravityMaterializationDescriptor,
  validateMaterializedPrivateState() {},
  materializationContextFields: ['sessionsRoot'],
  materializedPrivateFields: [],
};

module.exports = {
  ANTIGRAVITY_SOURCE_KIND,
  defaultAntigravityHome,
  antigravityQuery,
  discoverAntigravityProjects,
  buildAntigravityIndex,
  materializeAntigravitySession,
  readAntigravityRawRecord,
  snapshotForSession,
  validateAntigravityMaterializationDescriptor,
  antigravityAdapter,
};
