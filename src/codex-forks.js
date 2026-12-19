'use strict';

const crypto = require('node:crypto');

const INHERITED_PREVIEW_LIMIT = 12;
const MATERIALIZED_FORK_STORAGE_MODE = 'materialized';
const SUPERSEDED_REASON_INACTIVE_AFTER_FORK = 'inactive_after_fork';

function canonicalRecordValue(value, topLevel = false) {
  if (Array.isArray(value)) return value.map((item) => canonicalRecordValue(item, false));
  if (!value || typeof value !== 'object') return value;
  const normalized = Object.create(null);
  for (const key of Object.keys(value).sort()) {
    if (topLevel && key === 'timestamp') continue;
    if (value[key] === null) continue;
    normalized[key] = canonicalRecordValue(value[key], false);
  }
  return normalized;
}

function canonicalRawRecord(record) {
  return JSON.stringify(canonicalRecordValue(record, true));
}

function canonicalRawRecordDigest(record) {
  return crypto.createHash('sha256').update(canonicalRawRecord(record)).digest('hex');
}

function canonicalDigestForRaw(raw) {
  if (typeof raw?._canonicalRawDigest === 'string' && raw._canonicalRawDigest) {
    return raw._canonicalRawDigest;
  }
  return '';
}

function hasCanonicalRawDigests(session) {
  const raws = session?.rawEvents || [];
  if (Array.isArray(session?._canonicalRawDigests)
      && session._canonicalRawDigests.length === raws.length
      && session._canonicalRawDigests.every((digest) => typeof digest === 'string' && digest)) {
    return true;
  }
  return raws.length > 0 && raws.every((raw) => Boolean(canonicalDigestForRaw(raw)));
}

function ensureCanonicalRawDigests(session) {
  const raws = session.rawEvents || [];
  if (hasCanonicalRawDigests(session) && Array.isArray(session._canonicalRawDigests)) {
    return session._canonicalRawDigests;
  }
  if (!hasCanonicalRawDigests(session)) return null;
  session._canonicalRawDigests = raws.map(canonicalDigestForRaw);
  return session._canonicalRawDigests;
}

function isSessionMeta(raw, sessionId = '') {
  if (raw?.recordType !== 'session_meta') return false;
  const metaId = raw.sessionMetaId || raw.parsed?.payload?.id || '';
  return !sessionId || metaId === sessionId;
}

function isValidTimestamp(value) {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value));
}

function declaredForkSourceId(session) {
  const first = session.rawEvents?.[0];
  if (!isSessionMeta(first, session.id)) return '';
  const sourceId = session?._parsedAncestry?.forkedFromSessionId || first.parsed?.payload?.forked_from_id;
  return typeof sourceId === 'string' ? sourceId.trim() : '';
}

function parsedForkSourceId(session) {
  const parsed = session?._parsedAncestry?.forkedFromSessionId;
  if (typeof parsed === 'string' && parsed.trim()) return parsed.trim();
  const declared = declaredForkSourceId(session);
  if (declared) return declared;
  const previous = session?._declaredForkedFromSessionId;
  return typeof previous === 'string' ? previous.trim() : '';
}

// rust-v0.160.0 SessionMeta defines this ordinal as the first child-owned
// projected record. Unlike an exact copied prefix, it also covers filtered and
// rewritten model context; its physical length is not a parent fork point.
function codexSubagentHistoryBoundary(rawEvents) {
  if (!Array.isArray(rawEvents) || rawEvents.length < 2) return null;
  const first = rawEvents[0];
  const meta = first?.parsed?.payload;
  if (first?.recordType !== 'session_meta' || !meta || meta.history_mode !== 'paginated'
      || typeof meta.id !== 'string' || !meta.id || first.sessionId !== meta.id
      || typeof meta.parent_thread_id !== 'string' || !meta.parent_thread_id
      || meta.parent_thread_id === meta.id || meta.forked_from_id !== meta.parent_thread_id
      || !isSessionMeta(rawEvents[1], meta.parent_thread_id)) return null;
  const startOrdinal = meta.subagent_history_start_ordinal;
  if (!Number.isSafeInteger(startOrdinal) || startOrdinal < 2 || first.parsed.ordinal !== 0) return null;
  let previous = -1;
  for (let index = 0; index < rawEvents.length; index += 1) {
    const ordinal = rawEvents[index]?.parsed?.ordinal;
    if (!Number.isSafeInteger(ordinal) || ordinal !== previous + 1) return null;
    previous = ordinal;
  }
  // A fully persisted prefix is valid even before the first child-owned row.
  // The producer's resume check accepts a tail at startOrdinal - 1; requiring
  // the row at startOrdinal would count inherited work during this window.
  // A tail before that still lacks proof that the inherited prefix is complete.
  if (startOrdinal > rawEvents.length) return null;
  return { sourceSessionId: meta.parent_thread_id, startOrdinal, inheritedRawCount: startOrdinal - 1 };
}

function isOwnedCodexHistoryMetadata(session, raw, snapshots = session?._historySnapshots) {
  return raw?.recordType === 'session_meta' && raw.sessionMetaId === session?.id
    && raw.source?.line === 1 && raw.subagentInherited !== true
    && Array.isArray(snapshots) && snapshots.some((snapshot) => snapshot.sessionId === session.id
      && snapshot.sourceFile === raw.source.file);
}

function restoreCodexSubagentRawSegments(session) {
  const raws = session?.rawEvents || [];
  if (!raws.some((raw) => raw.subagentInherited === true)) return false;
  session._forkSegmentsByRawId = new Map(raws.map((raw, index) => [raw.rawId,
    index === 0 || isOwnedCodexHistoryMetadata(session, raw) ? 'fork_metadata' : raw.subagentInherited === true ? 'inherited_context' : 'continuation']));
  return true;
}

function resetForkInference(session) {
  session._logicalEvents ||= session.logicalEvents || [];
  session.logicalEvents = session._logicalEvents;
  session._declaredForkedFromSessionId = parsedForkSourceId(session);
  session.forkedFromSessionId = session._declaredForkedFromSessionId;
  session.forkStorageMode = '';
  session.forkedAt = '';
  session.forkPointUuid = '';
  session.forkContinuationState = '';
  session.forkEvidence = null;
  session.inheritedContext = null;
  session._forkSegmentsByRawId = new Map();
  restoreCodexSubagentRawSegments(session);
  session.supersededBySessionId = '';
  session.supersededAt = '';
  session.supersededReason = '';
}

function logicalEventSegment(event, rawSegments) {
  const refs = event.rawRefs || [];
  if (!refs.length) return '';
  const segments = new Set();
  for (const ref of refs) {
    const segment = rawSegments.get(ref.rawId);
    if (!segment) return '';
    segments.add(segment);
  }
  return segments.size === 1 ? [...segments][0] : '';
}

function rawRecordShape(raw) {
  return [
    String(raw?.recordType || raw?.parsed?.type || ''),
    String(raw?.payloadType || raw?.parsed?.payload?.type || ''),
    String(raw?.role || raw?.parsed?.payload?.role || ''),
  ].join('\u0000');
}

function prefixCanEndAt(parent, child, matchedParentRawCount, forkedAt) {
  const parentTail = (parent.rawEvents || []).slice(matchedParentRawCount);
  if (!isValidTimestamp(forkedAt)
      || parentTail.some((raw) => !isValidTimestamp(raw.timestamp))) return false;
  if (parentTail.every((raw) => raw.timestamp > forkedAt)) return true;

  const parentBoundary = parentTail[0];
  const childBoundary = child.rawEvents?.[matchedParentRawCount + 1];
  if (!parentBoundary || !childBoundary) return false;
  return rawRecordShape(parentBoundary) !== rawRecordShape(childBoundary);
}

// Codex thread_processor.rs (50c90d2, 5837-5923) can fill the source's
// selected multi_agent_version into its copied header at a turn cutoff.
// Keep this evidence separate from every physical record's normal digest.
function legacyCutoffEvidence(session, copiedHeaderDigest, intactRawCount = session.rawEvents.length) {
  const rows = session.rawEvents;
  const meta = rows[0]?.parsed?.payload;
  if (rows[0]?.recordType !== 'session_meta' || meta?.id !== session.id
      || meta.history_mode !== 'legacy' || meta.session_id !== session.id
      || meta.parent_thread_id || typeof meta.source !== 'string' || meta.thread_source === 'subagent'
      || (meta.thread_id != null && meta.thread_id !== session.id)) return null;
  if (!meta.forked_from_id && meta.multi_agent_version == null) {
    let version;
    for (let i = 1; i < rows.length; i++) {
      const raw = rows[i];
      if (raw.recordType === 'session_meta' || raw.recordType === 'compacted') return null;
      if (raw.recordType !== 'turn_context') continue;
      const selected = raw.parsed?.payload?.multi_agent_version;
      if (!['v1', 'v2', 'v3'].includes(selected) || (version && version !== selected)) return null;
      version = selected;
    }
    // Each child may copy a different prefix of this root.
    return version ? { sourceVersion: version, intactRawCount } : null;
  }
  const copy = rows[1]?.parsed?.payload;
  if (!copiedHeaderDigest || copy?.id !== meta.forked_from_id
      || copy.multi_agent_version !== meta.multi_agent_version) return null;
  // The copied turn itself must corroborate the version. Require an
  // independent end marker so a mismatch cannot shorten the match.
  let turn = '', corroborated = false;
  for (let i = 2; i < intactRawCount; i++) {
    const raw = rows[i], p = raw.parsed?.payload;
    if (raw.recordType === 'turn_context') {
      if (!turn || p?.turn_id !== turn || p.multi_agent_version !== copy.multi_agent_version) return null;
      corroborated = true;
    }
    if (raw.recordType !== 'event_msg') continue;
    const type = raw.canonicalType;
    if (!type) return null;
    if (type === 'task_started') {
      if (turn || typeof p.turn_id !== 'string' || !p.turn_id.trim()) return null;
      turn = p.turn_id;
      corroborated = false;
    } else if (type === 'task_complete') {
      if (!turn || !corroborated || p.turn_id !== turn) return null;
      turn = '';
    } else if (type === 'turn_aborted') {
      return null;
    } else if (type === 'thread_settings_applied' && p.thread_id === session.id) {
      const last = rows[i - 1];
      if (turn || last.recordType !== 'event_msg' || last.canonicalType !== 'task_complete') return null;
      return { copiedHeaderDigest, version: copy.multi_agent_version, count: i - 1 };
    }
  }
  return null;
}

function matchedForkPrefixLength(parent, child, parentDigests, childDigests) {
  const limit = Math.min(parentDigests.length, Math.max(0, childDigests.length - 1));
  const rewrittenHeader = parentDigests[0] !== childDigests[1];
  const proof = child._legacyCutoff;
  const source = parent._legacyCutoff;
  if (rewrittenHeader && (!proof?.version || proof.version !== source?.sourceVersion
      || proof.count > (source.intactRawCount ?? 0) || proof.copiedHeaderDigest !== parentDigests[0])) return 0;
  let n = rewrittenHeader ? 1 : 0;
  while (n < limit && childDigests[n + 1] === parentDigests[n]) n++;
  return rewrittenHeader && n !== proof.count ? 0 : n;
}

function materializedForkCandidate(child, sessionsById) {
  if ((child.rawEvents || []).some((raw) => raw.subagentInherited === true)) return null;
  const sourceId = declaredForkSourceId(child);
  if (!sourceId) return null;
  const matches = sessionsById.get(sourceId) || [];
  if (matches.length !== 1) return null;
  const [parent] = matches;
  if (parent === child || !isSessionMeta(parent.rawEvents?.[0], parent.id)) return null;
  if (!isSessionMeta(child.rawEvents?.[1], parent.id)) return null;

  const childDigests = ensureCanonicalRawDigests(child);
  const parentDigests = ensureCanonicalRawDigests(parent);
  if (!childDigests || !parentDigests) return null;
  const matchedParentRawCount = matchedForkPrefixLength(parent, child, parentDigests, childDigests);
  if (!matchedParentRawCount) return null;

  const forkedAt = String(child.rawEvents[0]?.timestamp || '');
  if (matchedParentRawCount < parentDigests.length
      && !prefixCanEndAt(parent, child, matchedParentRawCount, forkedAt)) return null;

  const rawSegments = new Map();
  for (let index = 0; index < child.rawEvents.length; index += 1) {
    const raw = child.rawEvents[index];
    const segment = index === 0
      ? 'fork_metadata'
      : (index <= matchedParentRawCount ? 'inherited_context' : 'continuation');
    rawSegments.set(raw.rawId, segment);
  }
  const logicalSegments = new Map();
  for (const event of child._logicalEvents || child.logicalEvents || []) {
    const segment = logicalEventSegment(event, rawSegments);
    if (!segment) return null;
    logicalSegments.set(event.id, segment);
  }
  return {
    child,
    parent,
    forkedAt,
    matchedParentRawCount,
    rawSegments,
    logicalSegments,
  };
}

function logicalEventsWithinRawIds(events, rawIds) {
  return (events || []).filter((event) => {
    const refs = event.rawRefs || [];
    return refs.length > 0 && refs.every((ref) => rawIds.has(ref.rawId));
  });
}

function inheritedEventPreview(event) {
  return {
    sourceEventId: String(event.id || ''),
    layer: event.layer === 'protocol' ? 'protocol' : 'main',
    kind: String(event.kind || ''),
    subtype: String(event.subtype || ''),
    status: String(event.status || ''),
    timestamp: String(event.timestamp || ''),
    preview: String(event.preview || ''),
  };
}

function forkPointTarget(parent, parentRawEvents, inheritedRawIds) {
  const mainEvents = (parent.logicalEvents || []).filter((event) => (
    event.layer !== 'protocol'
    && String(event.preview || event.searchText || '').trim()
    && (event.rawRefs || []).length > 0
    && event.rawRefs.every((ref) => inheritedRawIds.has(ref.rawId))
  ));
  if (mainEvents.length) {
    const event = mainEvents.at(-1);
    const timelineIndex = (parent.logicalEvents || []).filter((candidate) => candidate.layer !== 'protocol').findIndex((candidate) => candidate.id === event.id);
    return { layer: 'main', eventId: String(event.id || ''), timelineIndex };
  }
  const raw = parentRawEvents.at(-1);
  return raw ? {
    layer: 'raw',
    eventId: String(raw.rawId || ''),
    timelineIndex: Math.max(0, parentRawEvents.length - 1),
  } : null;
}

function attachMaterializedFork(candidate) {
  const {
    child,
    parent,
    forkedAt,
    matchedParentRawCount,
    rawSegments,
    logicalSegments,
  } = candidate;
  child.forkedFromSessionId = parent.id;
  child.forkStorageMode = MATERIALIZED_FORK_STORAGE_MODE;
  child.forkedAt = forkedAt;
  child._forkSegmentsByRawId = rawSegments;
  child.logicalEvents = (child._logicalEvents || []).filter((event) => logicalSegments.get(event.id) !== 'inherited_context');
  child.forkEvidence = {
    sourceSessionId: parent.id,
    childMetadataRawId: String(child.rawEvents[0]?.rawId || ''),
    embeddedParentMetadataRawId: String(child.rawEvents[1]?.rawId || ''),
    parentMetadataRawId: String(parent.rawEvents[0]?.rawId || ''),
    matchedParentRawCount,
  };
}

function attachInheritedContext(candidate) {
  const { child, parent, matchedParentRawCount } = candidate;
  child.inheritedContext = materializedForkInheritedContext(parent, matchedParentRawCount);
}

function materializedForkInheritedContext(parent, matchedParentRawCount) {
  const inheritedParentRawEvents = (parent.rawEvents || []).slice(0, matchedParentRawCount);
  const inheritedRawIds = new Set(inheritedParentRawEvents.map((raw) => raw.rawId));
  // A fork starts with its own header, followed by the inherited range.
  // Only a complete copy of that range can reuse its verified counts and
  // bounded preview. A partial copy must never include the uncopied tail.
  const count = parent.forkEvidence?.matchedParentRawCount;
  const prior = parent.forkStorageMode === MATERIALIZED_FORK_STORAGE_MODE
    && parent.inheritedContext?.sourceSessionId === parent.forkedFromSessionId
    && parent.inheritedContext?.rawRecordCount === count && matchedParentRawCount > count
    ? parent.inheritedContext : null;
  const events = prior ? parent.logicalEvents : parent._logicalEvents || parent.logicalEvents;
  const inheritedEvents = logicalEventsWithinRawIds(events, inheritedRawIds);
  const mainEvents = inheritedEvents.filter((event) => event.layer !== 'protocol');
  const protocolEvents = inheritedEvents.filter((event) => event.layer === 'protocol');
  const mainEventCount = (prior?.mainEventCount || 0) + mainEvents.length;
  const previewEvents = [
    ...(prior?.previewEvents || []).map(event => ({ ...event })),
    ...mainEvents.slice(-INHERITED_PREVIEW_LIMIT).map(inheritedEventPreview),
  ].slice(-INHERITED_PREVIEW_LIMIT);
  const forkPointRaw = inheritedParentRawEvents.at(-1) || null;
  return {
    sourceSessionId: parent.id,
    rawRecordCount: inheritedParentRawEvents.length,
    mainEventCount,
    protocolEventCount: (prior?.protocolEventCount || 0) + protocolEvents.length,
    previewEventCount: previewEvents.length,
    omittedPreviewEventCount: Math.max(0, mainEventCount - previewEvents.length),
    startedAt: String(inheritedParentRawEvents[0]?.timestamp || ''),
    updatedAt: String(forkPointRaw?.timestamp || ''),
    forkPointRawId: String(forkPointRaw?.rawId || ''),
    forkPointTarget: forkPointTarget(parent, inheritedParentRawEvents, inheritedRawIds),
    previewEvents,
  };
}

function inferCodexMaterializedForks(sessions) {
  const sessionsById = new Map();
  for (const session of sessions || []) {
    resetForkInference(session);
    const matches = sessionsById.get(session.id) || [];
    matches.push(session);
    sessionsById.set(session.id, matches);
  }

  const candidates = [];
  for (const child of sessions || []) {
    const candidate = materializedForkCandidate(child, sessionsById);
    if (candidate) candidates.push(candidate);
  }
  for (const candidate of candidates) attachMaterializedFork(candidate);
  for (const candidate of candidates) attachInheritedContext(candidate);
  return candidates.length;
}

function isDerivedSession(session) {
  return Boolean(session.primarySessionMetaKind || session.parentSessionId);
}

function forkRelationIsCycleSafe(child, byId) {
  const visited = new Set([child.id]);
  let current = child;
  while (current?.forkedFromSessionId) {
    const parentId = current.forkedFromSessionId;
    if (visited.has(parentId)) return false;
    visited.add(parentId);
    current = byId.get(parentId);
    if (!current) break;
  }
  return true;
}

function parentInactiveAfterFork(parent, forkedAt) {
  if (!isValidTimestamp(forkedAt) || !(parent.rawEvents || []).length) return false;
  for (const raw of parent.rawEvents || []) {
    if (!isValidTimestamp(raw.timestamp)) return false;
    if (raw.timestamp > forkedAt) return false;
  }
  return true;
}

function inferEarlierBranches(sessions) {
  const byId = new Map((sessions || []).map((session) => [session.id, session]));
  const ordinaryForkChildren = new Map();
  for (const session of sessions || []) {
    session.supersededBySessionId = '';
    session.supersededAt = '';
    session.supersededReason = '';
    if (!session.forkedFromSessionId || isDerivedSession(session)) continue;
    const children = ordinaryForkChildren.get(session.forkedFromSessionId) || [];
    children.push(session);
    ordinaryForkChildren.set(session.forkedFromSessionId, children);
  }

  for (const child of sessions || []) {
    if (child.forkStorageMode !== MATERIALIZED_FORK_STORAGE_MODE || isDerivedSession(child)) continue;
    const parent = byId.get(child.forkedFromSessionId);
    if (!parent) continue;
    const siblings = ordinaryForkChildren.get(parent.id) || [];
    if (siblings.length !== 1 || siblings[0] !== child) continue;
    if (!forkRelationIsCycleSafe(child, byId)) continue;
    if (!parentInactiveAfterFork(parent, child.forkedAt)) continue;
    if (!(child.logicalEvents || []).some((event) => event.layer !== 'protocol')) continue;
    parent.supersededBySessionId = child.id;
    parent.supersededAt = child.forkedAt;
    parent.supersededReason = SUPERSEDED_REASON_INACTIVE_AFTER_FORK;
  }
}

function rawForkSegment(session, rawId) {
  return session?._forkSegmentsByRawId?.get(rawId) || '';
}

module.exports = {
  INHERITED_PREVIEW_LIMIT,
  MATERIALIZED_FORK_STORAGE_MODE,
  SUPERSEDED_REASON_INACTIVE_AFTER_FORK,
  canonicalRawRecord,
  canonicalRawRecordDigest,
  codexSubagentHistoryBoundary,
  ensureCanonicalRawDigests,
  hasCanonicalRawDigests,
  inferCodexMaterializedForks,
  inferEarlierBranches,
  isOwnedCodexHistoryMetadata,
  legacyCutoffEvidence,
  matchedForkPrefixLength,
  materializedForkInheritedContext,
  rawForkSegment,
  restoreCodexSubagentRawSegments,
};
