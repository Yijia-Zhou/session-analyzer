'use strict';

const path = require('node:path');
const os = require('node:os');
const fsp = require('node:fs/promises');
const { isDeepStrictEqual } = require('node:util');
const { isPathInsideOrSame } = require('./shared/fs-path');
const { projectPathContains } = require('./shared/project-path');
const { createProjectPathContext, projectPathFor, projectSelection, projectContextIndexFields } = require('./project-path-context');
const { CANONICAL_SCHEMA_VERSION } = require('./shared/canonical-schema');
const i18n = require('./shared/i18n');
const { createSessionQuery } = require('./session-query');
const { createProjectQueryStoreBuilder } = require('./project-query-store');
const { createSourceDiagnostics } = require('./source-diagnostics');
const { accessFailureReason, createAccessFailureReporter, transcriptNameId } = require('./source-access');
const storage = require('./workbuddy-storage');
const logical = require('./workbuddy-logical');
const { readDesktopOrigins, validOrigin, originDependency } = require('./workbuddy-desktop-origin');
const { buildWorkbuddyEventDetail } = require('./workbuddy-detail');

const SOURCE_KIND = 'workbuddy';
function defaultWorkbuddyHome() {
  const value = process.env.CODEBUDDY_CONFIG_DIR;
  if (!value) return path.join(os.homedir(), '.codebuddy');
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\'))) return path.join(os.homedir(), value.slice(2));
  return value;
}
function rootFor(sourceHome) { return path.resolve(sourceHome, 'projects'); }
function report(error, filePath, callback, signal, onAccessFailure) {
  storage.abort(signal);
  if (error.name === 'AbortError') throw error;
  if (!/^WORKBUDDY_/.test(error.code || '') && !accessFailureReason(error)) throw error;
  onAccessFailure?.(error, filePath);
  callback?.({ code: error.code || 'SOURCE_ARTIFACT_UNREADABLE', path: filePath, message: error.message });
}
function projectCarried(session) {
  const { rawEvents, logicalEvents, analysis, presentationIndexes, ...carried } = session;
  return structuredClone(carried);
}
function catalog(sessions, options = {}) {
  const maps = { main: new Map(), protocol: new Map(), raw: new Map() };
  for (const session of sessions) {
    for (const event of session.logicalEvents) {
      const value = event.layer === 'protocol' ? event.subtype : event.kind;
      const map = maps[event.layer]; map.set(value, (map.get(value) || 0) + 1);
    }
    for (const raw of session.rawEvents) maps.raw.set(raw.payloadType, (maps.raw.get(raw.payloadType) || 0) + 1);
  }
  return Object.fromEntries(Object.entries(maps).map(([layer, map]) => [layer,
    [...map].sort((a, b) => a[0].localeCompare(b[0])).map(([value, count]) => ({ value,
      label: layer === 'protocol' && value === 'workbuddy_scheduled_input' ? i18n.eventKindLabel(value, options.locale) : value, count }))]));
}
const workbuddyQuery = createSessionQuery({ schemaVersion: CANONICAL_SCHEMA_VERSION, rawRef: logical.workbuddyRawRef, eventKindCatalog: catalog });

async function parseWorkbuddySessionArtifact(filePath, relFile, _repoRoot, signal, options = {}) {
  const snapshot = await storage.readWorkbuddySnapshot(filePath, { ...options, signal });
  const document = storage.parseWorkbuddyDocument(snapshot, relFile);
  return logical.makeWorkbuddySession(document, relFile, options.desktopOrigin);
}

async function discoverWorkbuddyProjects(options) {
  const { signal, onDiagnostic } = options;
  const context = createProjectPathContext({ ...options, sourceKind: SOURCE_KIND });
  const sourceHome = context.sourceHome;
  const sessionsRoot = rootFor(sourceHome);
  const onAccessFailure = createAccessFailureReporter(options.onAccessFailure, { root: sessionsRoot, claimedId: transcriptNameId });
  const files = await storage.collectWorkbuddyFiles(sessionsRoot, signal, onDiagnostic, { onAccessFailure });
  const projects = new Map();
  for (const file of files) {
    storage.abort(signal);
    try {
      const document = storage.parseWorkbuddyDocument(await storage.readWorkbuddySnapshot(file, { sessionsRoot, signal }), path.relative(sessionsRoot, file));
      if (!document.cwd) continue;
      const projectPath = projectPathFor(document.cwd, context, file, onDiagnostic);
      if (projectPath.status !== 'valid') continue;
      const repoRoot = projectPath.path;
      const project = projects.get(projectPath.key) || { repoRoot, projectPath,
        projectPathPolicyId: context.digest, projectPathEvidence: [], legacyAssumption: false,
        sessionCount: 0, updatedAt: '', bytes: 0, exists: false, source: 'workbuddy-sessions' };
      project.projectPathEvidence = [...new Set([...project.projectPathEvidence, projectPath.evidence])].sort();
      project.legacyAssumption ||= projectPath.legacyAssumption;
      project.sessionCount += 1;
      project.bytes += document.acceptedBytes;
      const updatedAt = document.rows.map((row) => logical.iso(row.parsed?.timestamp)).filter(Boolean).at(-1) || '';
      if (updatedAt > project.updatedAt) project.updatedAt = updatedAt;
      projects.set(projectPath.key, project);
    } catch (error) { report(error, file, onDiagnostic, signal, onAccessFailure); }
  }
  for (const project of projects.values()) {
    try { project.exists = (await fsp.stat(project.repoRoot)).isDirectory(); } catch { project.exists = false; }
  }
  return [...projects.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.repoRoot.localeCompare(b.repoRoot));
}

const dependencyId = (entries) => `workbuddy-dependencies:${storage.hash(JSON.stringify(entries))}`;
const snapshotId = (dependencySet, payload) => `workbuddy-snapshot:${storage.hash(JSON.stringify({ dependencySet, payload }))}`;

async function buildWorkbuddyIndex(options) {
  const { repoRoot, signal, onProgress, onDiagnostic } = options;
  const context = createProjectPathContext({ ...options, sourceKind: SOURCE_KIND });
  const sourceHome = context.sourceHome;
  const selection = projectSelection(repoRoot, undefined, options.projectPathSemantics);
  const projectFields = { ...projectContextIndexFields(context, selection.path), projectPath: selection };
  const started = Date.now();
  const sessionsRoot = rootFor(sourceHome); const resolvedRepo = projectFields.projectPath.path;
  const diagnostics = createSourceDiagnostics();
  const addDiagnostic = diagnostics.add;
  diagnostics.add = (value) => { addDiagnostic(value); onDiagnostic?.(value); };
  const onAccessFailure = createAccessFailureReporter(options.onAccessFailure, { root: sessionsRoot, claimedId: transcriptNameId });
  let mainScanComplete = true; const mainDirectoryStates = new Map();
  const files = await storage.collectWorkbuddyFiles(sessionsRoot, signal, diagnostics.add,
    { onMainScanIncomplete: () => { mainScanComplete = false; },
      onMainDirectoryState: (directory, state) => mainDirectoryStates.set(directory, state), onAccessFailure });
  const candidates = []; const physicalIdentities = new Map();
  let skippedFileCount = 0; let unknownFileCount = 0; let candidateBytes = 0;
  const progress = (fields) => onProgress?.({ filesTotal: files.length, candidateFileCount: candidates.length,
    skippedFileCount, unknownFileCount, elapsedMs: Date.now() - started, ...fields });
  for (const [filesScanned, file] of files.entries()) {
    storage.abort(signal);
    progress({ phase: 'selecting', filesScanned });
    const relative = path.relative(sessionsRoot, file);
    const sourceFile = relative.split(path.sep).join('/');
    if (sourceFile.split('/').length === 2) {
      const id = path.basename(file, '.jsonl');
      physicalIdentities.set(id, (physicalIdentities.get(id) || 0) + 1);
    }
    try {
      const document = storage.parseWorkbuddyDocument(await storage.readWorkbuddySnapshot(file, { sessionsRoot, signal }), relative);
      const projectPath = document.cwd && projectPathFor(document.cwd, context, file, diagnostics.add);
      if (!projectPath || !projectPathContains(projectPath, projectFields.projectPath)) {
        if (!document.cwd) unknownFileCount++; else skippedFileCount++;
        continue;
      }
      if (document.torn) diagnostics.add({ code: 'WORKBUDDY_TORN_TAIL', path: file, message: 'Uncommitted final bytes were excluded from the indexed snapshot.' });
      candidateBytes += document.acceptedBytes;
      candidates.push({ header: { id: document.id, cwd: document.cwd },
        acceptedSnapshot: { acceptedBytes: document.acceptedBytes, digest: document.digest, fileIdentity: document.fileIdentity },
        // Normalize only host separators: a POSIX backslash is part of the
        // physical filename and must survive every later snapshot read.
        sourceFile });
    } catch (error) { report(error, file, diagnostics.add, signal, onAccessFailure); skippedFileCount++; }
  }
  const desktopOrigins = await readDesktopOrigins(sourceHome, candidates, signal, diagnostics.add, physicalIdentities, mainScanComplete);
  if (desktopOrigins.size) {
    let stable = mainScanComplete;
    for (const [directory, state] of mainDirectoryStates) {
      storage.abort(signal);
      try {
        if (await storage.readWorkbuddyDirectoryState(directory) !== state) { stable = false; break; }
      } catch (error) {
        storage.abort(signal);
        if (!accessFailureReason(error)) throw error;
        diagnostics.add({ code: 'SOURCE_ARTIFACT_UNREADABLE', path: directory, message: error.message });
        stable = false; break;
      }
    }
    if (!stable) for (const { sourceFile } of candidates) {
      if (desktopOrigins.delete(sourceFile)) diagnostics.add({ code: 'WORKBUDDY_DESKTOP_ORIGIN_UNVERIFIED', path: sourceFile,
        message: 'Main-session directory evidence changed during capture; recorded JSONL identity is retained.' });
    }
  }
  const builder = createProjectQueryStoreBuilder({ signal, presentationForEvent: workbuddyQuery.projectQueryPresentation,
    shareTextRanges: true });
  try {
    const sessions = []; const sessionsById = new Map(); const materializationDependencies = new Map();
    const kindCounts = { main: new Map(), protocol: new Map(), raw: new Map() };
    let indexedFileCount = 0; let indexedBytes = 0; let eventCount = 0; let rawEventCount = 0;
    for (const { header, sourceFile, acceptedSnapshot } of candidates) {
      storage.abort(signal);
      progress({ phase: 'parsing', sessionId: header.id, filesScanned: files.length,
        indexedFileCount, indexedBytes, sessionCount: sessions.length });
      // Replay one admitted artifact at a time; retained indexes contain no corpus messages.
      let document;
      try {
        document = storage.parseWorkbuddyDocument(await storage.readWorkbuddySnapshot(path.resolve(sessionsRoot, sourceFile),
          { sessionsRoot, acceptedSnapshot, signal }), sourceFile);
      } catch (error) { report(error, sourceFile, diagnostics.add, signal, onAccessFailure); skippedFileCount++; continue; }
      const desktopOrigin = desktopOrigins.get(sourceFile);
      const nativeSessions = [logical.makeWorkbuddySession(document, sourceFile, desktopOrigin)];
      const entries = [{ role: 'primary_transcript', pathIdentity: sourceFile, existence: 'present', kind: 'file',
        policy: 'accepted_prefix', acceptedBytes: document.acceptedBytes, lineCount: document.lines.length,
        digest: document.digest, directoryEntries: [], evidence: { fileIdentity: document.fileIdentity } }];
      if (desktopOrigin) entries.push(originDependency(desktopOrigin));
      const dependencySet = { schemaVersion: 1, id: dependencyId(entries), sourceKind: SOURCE_KIND, entries };
      materializationDependencies.set(dependencySet.id, dependencySet);
      for (const session of nativeSessions) {
        const payload = { sourceFile };
        const descriptor = { schemaVersion: 1, dependencySetId: dependencySet.id,
          sourceSnapshotId: snapshotId(dependencySet, payload), payload };
        const queryProjectionDigest = await builder.addSessionAsync(session);
        const indexed = { ...projectCarried(session), materializationDescriptor: descriptor, queryShardId: session.id, queryProjectionDigest };
        sessions.push(indexed); sessionsById.set(indexed.id, indexed);
        const kinds = catalog([session]);
        for (const layer of Object.keys(kindCounts)) for (const item of kinds[layer]) kindCounts[layer].set(item.value, (kindCounts[layer].get(item.value) || 0) + item.count);
        eventCount += session.logicalEventCount; rawEventCount += session.rawEventCount;
      }
      indexedFileCount++; indexedBytes += document.acceptedBytes;
    }
    sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    const eventKinds = Object.fromEntries(Object.entries(kindCounts).map(([layer, map]) => [layer,
      [...map].sort((a, b) => a[0].localeCompare(b[0])).map(([value, count]) => ({ value, label: value, count }))]));
    return { sourceKind: SOURCE_KIND, sourceHome: path.resolve(sourceHome), sourceRoot: sessionsRoot, sessionsRoot,
      ...projectFields,
      repoRoot: resolvedRepo, generatedAt: new Date().toISOString(), sourceDiagnostics: diagnostics.summary,
      sessions, sessionsById, materializationDependencies, projectQueryStore: builder.finish(), eventKinds,
      legacyRawOwners: { schemaVersion: 1, sourceKind: SOURCE_KIND, entryCount: 0, accountedBytes: 2, payload: {} },
      totals: { fileCount: files.length, candidateFileCount: candidates.length, indexedFileCount, skippedFileCount, unknownFileCount,
        candidateBytes, indexedBytes, sessionCount: sessions.length, eventCount, rawEventCount, elapsedMs: Date.now() - started } };
  } catch (error) { builder.dispose(); throw error; }
}

function exactKeys(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || !isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort())) throw new Error('Invalid WorkBuddy materialization fields');
}
function validSourceFile(sourceFile) {
  if (typeof sourceFile !== 'string') return false;
  const parts = sourceFile.split('/');
  return (parts.length === 2 || (parts.length === 4 && parts[2] === 'subagents'))
    && parts.every((part) => part && part !== '.' && part !== '..') && parts.at(-1).endsWith('.jsonl');
}
function validateWorkbuddyMaterializationDescriptor({ materializationContext, indexedSession, descriptor, dependencySet }) {
  exactKeys(descriptor.payload, ['sourceFile']);
  const { sourceFile } = descriptor.payload;
  if (typeof sourceFile !== 'string' || !sourceFile || sourceFile !== indexedSession.sourceFile
      || !validSourceFile(sourceFile) || path.isAbsolute(sourceFile) || !isPathInsideOrSame(path.resolve(materializationContext.sessionsRoot, sourceFile), materializationContext.sessionsRoot)
      || ![1, 2].includes(dependencySet.entries.length)) throw new Error('Invalid WorkBuddy transcript descriptor');
  if (dependencySet.entries.length === 2) {
    const originEntry = dependencySet.entries[1];
    exactKeys(originEntry.evidence, ['origin']);
    if (sourceFile.split('/').length !== 2
      || !validOrigin(originEntry.evidence.origin, indexedSession.sourceSessionId, indexedSession.projectAssociation)
      || !isDeepStrictEqual(originEntry, originDependency(originEntry.evidence.origin))) throw new Error('Invalid WorkBuddy desktop origin dependency');
  }
  const entry = dependencySet.entries[0];
  exactKeys(entry, ['role', 'pathIdentity', 'existence', 'kind', 'policy', 'acceptedBytes', 'lineCount', 'digest', 'directoryEntries', 'evidence']);
  exactKeys(entry.evidence, ['fileIdentity']); exactKeys(entry.evidence.fileIdentity, ['device', 'inode']);
  if (entry.role !== 'primary_transcript' || entry.pathIdentity !== sourceFile || entry.existence !== 'present'
      || entry.kind !== 'file' || entry.policy !== 'accepted_prefix' || entry.acceptedBytes !== indexedSession.bytes
      || entry.lineCount !== indexedSession.lineCount || !/^[a-f0-9]{64}$/.test(entry.digest)
      || entry.directoryEntries.length !== 0 || !Object.values(entry.evidence.fileIdentity).every((v) => typeof v === 'string' && /^\d+$/.test(v))
      || dependencySet.id !== dependencyId(dependencySet.entries) || descriptor.dependencySetId !== dependencySet.id
      || descriptor.sourceSnapshotId !== snapshotId(dependencySet, descriptor.payload)) throw new Error('Invalid WorkBuddy accepted-prefix dependency');
}
function accepted(entry) { return { acceptedBytes: entry.acceptedBytes, digest: entry.digest, fileIdentity: entry.evidence.fileIdentity }; }

async function materializeWorkbuddySession({ materializationContext, indexedSession, dependencySet, signal }) {
  const payload = indexedSession.materializationDescriptor.payload;
  const session = await parseWorkbuddySessionArtifact(path.resolve(materializationContext.sessionsRoot, payload.sourceFile), payload.sourceFile,
    materializationContext.repoRoot, signal, { sessionsRoot: materializationContext.sessionsRoot,
      acceptedSnapshot: accepted(dependencySet.entries[0]), desktopOrigin: dependencySet.entries[1]?.evidence.origin });
  if (!session || session.id !== indexedSession.id || session.rawEventCount !== indexedSession.rawEventCount || session.logicalEventCount !== indexedSession.logicalEventCount) throw storage.stale();
  return { ...session, materializationSnapshotId: indexedSession.materializationDescriptor.sourceSnapshotId };
}

async function snapshotForSession(index, session, signal) {
  const indexed = index.sessionsById.get(session.id);
  const descriptor = indexed?.materializationDescriptor;
  const dependency = descriptor && index.materializationDependencies.get(descriptor.dependencySetId);
  if (!dependency || indexed.sourceKind !== SOURCE_KIND
      || session.materializationSnapshotId !== descriptor.sourceSnapshotId) throw storage.stale();
  return storage.readWorkbuddySnapshot(path.resolve(index.sessionsRoot, descriptor.payload.sourceFile), {
    sessionsRoot: index.sessionsRoot, acceptedSnapshot: accepted(dependency.entries[0]), signal,
  });
}
async function readWorkbuddyRawRecord(index, session, raw, options = {}) {
  if (!session.rawEvents.some((candidate) => candidate.rawId === raw.rawId && candidate.source.line === raw.source.line)) return null;
  const snapshot = await snapshotForSession(index, session, options.signal);
  const text = snapshot.lines[raw.source.line - 1];
  if (text === undefined) throw storage.stale();
  let parsed = null; try { parsed = JSON.parse(text); } catch { /* Preserve malformed bytes verbatim. */ }
  // The raw string is exact evidence. Bound its parsed companion as well so
  // HTTP JSON encoding cannot overflow on a record deeper than the JS stack.
  return { raw: text, parsed: logical.sanitizeWorkbuddyValue(parsed), rawId: raw.rawId, sourceKind: SOURCE_KIND, sourceLocator: raw.sourceLocator };
}

const workbuddyAdapter = {
  kind: SOURCE_KIND, label: 'WorkBuddy / CodeBuddy', homeOption: 'workbuddyHome', homeLabel: 'WorkBuddy / CodeBuddy config root',
  sessionLifecycle: 'indexed-materialized-v1',
  defaultHome: defaultWorkbuddyHome,
  query: workbuddyQuery, discoverConfiguredProjects: async () => [], discoverProjects: discoverWorkbuddyProjects,
  buildIndex: buildWorkbuddyIndex, materializeSession: materializeWorkbuddySession, buildEventDetail: buildWorkbuddyEventDetail,
  readRawRecord: readWorkbuddyRawRecord, validateMaterializationDescriptor: validateWorkbuddyMaterializationDescriptor,
  validateMaterializedPrivateState() {},
  materializationContextFields: ['sessionsRoot'], materializedPrivateFields: [],
};

module.exports = { WORKBUDDY_SOURCE_KIND: SOURCE_KIND, workbuddyAdapter, buildWorkbuddyIndex, discoverWorkbuddyProjects, parseWorkbuddySessionArtifact,
  materializeWorkbuddySession, readWorkbuddyRawRecord, snapshotForSession, validateWorkbuddyMaterializationDescriptor, buildWorkbuddyEventDetail };
