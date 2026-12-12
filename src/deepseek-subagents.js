'use strict';

const { DEEPSEEK_SOURCE_KIND } = require('./deepseek-harness-storage');

function readSubagentCatalog(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const { version, childId, childCreatedAt, name, mode, label } = data;
  if (typeof childId !== 'string' || !childId.trim()
      || !Number.isSafeInteger(childCreatedAt) || childCreatedAt < 0) return null;
  if (Object.hasOwn(data, 'label') && typeof label !== 'string') return null;
  if (mode === 'continuable' && typeof label !== 'string') return null;

  const modes = [
    ['one-shot', 'continuable'],
    ['one-shot', 'continuable', 'unknown'],
    ['external'],
    ['continuable', 'external'],
  ];
  if (!Number.isInteger(version) || !modes[version]?.includes(mode)) return null;
  const keys = ['version', 'childId', 'childCreatedAt', 'mode', 'label'];
  if (version === 3) {
    if (typeof name !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(name) || name === 'lead') return null;
    keys.push('name');
  }
  if (Object.keys(data).some(key => !keys.includes(key))) return null;
  return {
    version, childId, childCreatedAt, mode,
    ...(name === undefined ? {} : { name }),
    ...(label === undefined ? {} : { label }),
  };
}

function readSubagentMessage(event) {
  const message = event.data;
  const source = message?.source;
  if (event.type !== 'user/message' || event.surfaceOp !== 'append' || message?.role !== 'user'
      || typeof source?.senderSessionId !== 'string' || !source.senderSessionId.trim()) return null;
  const { kind, form, senderSessionId, summary, stopReason } = source;
  if (kind === 'agent-message' && form === 'relay') return { kind, form, senderSessionId };
  if (kind !== 'subagent-settled' || form !== 'notice' || typeof summary !== 'string'
      || (Object.hasOwn(source, 'stopReason') && typeof stopReason !== 'string')) return null;
  return { kind, form, senderSessionId, summary, ...(stopReason === undefined ? {} : { stopReason }) };
}

function catalogForSender(owner, senderSessionId, messageSeq) {
  const matches = owner.logicalEvents.filter(event => (
    event.subagentCatalog?.childId === senderSessionId
      && event.sourceLocator?.seq < messageSeq
  ));
  return matches.length === 1 ? matches[0].subagentCatalog : null;
}

function subagentSessionLink(index, owner, childId, { catalog, requireChild, indexRevision = 0 }) {
  if (catalog?.mode === 'external') return null;
  const target = index.sessionsById.get(`${DEEPSEEK_SOURCE_KIND}:${childId}`);
  if (!target || target.sourceKind !== DEEPSEEK_SOURCE_KIND
      || target.sourceSessionId !== childId || target.id === owner.id) return null;
  if (requireChild && (target.primarySessionMetaKind !== 'subagent'
      || target.parentSessionId !== owner.id || target.parentSessionInferred)) return null;
  if (catalog && Date.parse(target.startedAt) !== catalog.childCreatedAt) return null;
  return {
    label: childId,
    status: 'resolved',
    ...(catalog?.name ? { displayName: catalog.name } : {}),
    target: { sourceKind: DEEPSEEK_SOURCE_KIND, repoRoot: index.repoRoot, indexRevision,
      sessionId: target.id, layer: 'main' },
  };
}

module.exports = { readSubagentCatalog, readSubagentMessage, catalogForSender, subagentSessionLink };
