'use strict';

// Resolve only identities already exposed by the adapter, inside this index.
// A stop additionally requires an owned interruption and matching worker path.
function collaborationNavigation(index, owner, detail, indexRevision = 0, stopActivity) {
  if (!detail || index.sourceKind !== 'codex' || owner.sourceKind !== 'codex') return detail;
  let changed = false;
  const stop = detail.kind === 'agent_coordination' && detail.meta?.toolName === 'stop_agent';
  function resolve(label) {
    if (stop && stopActivity?.kind !== 'interrupted') return { label, status: 'unconfirmed' };
    const id = stop ? stopActivity.agent_thread_id : label;
    const matches = index.sessions.filter((session) => session.sourceKind === owner.sourceKind
      && (session.id === id || session.sourceSessionId === id));
    if (matches.length > 1) return { label, status: 'ambiguous' };
    const target = matches[0];
    if (!target) return { label, status: 'missing' };
    if (target.id === owner.id || target.parentSessionId !== owner.id || target.parentSessionInferred) {
      return { label, status: 'unconfirmed' };
    }
    if (stop) {
      // Nested callers and their children share a root, not a direct parent.
      if (owner.codexRootSessionId && target.codexRootSessionId && owner.codexRootSessionId !== target.codexRootSessionId) {
        return { label, status: 'unconfirmed' };
      }
      if (!target.codexAgentPath || target.codexAgentPath !== stopActivity.agent_path
          || target.id !== id || target.sourceSessionId !== id
          || target.codexAgentPath.slice(0, target.codexAgentPath.lastIndexOf('/')) !== owner.codexAgentPath) {
        return { label, status: 'unconfirmed' };
      }
      if (index.sessions.some(other => other !== target && other.sourceKind === owner.sourceKind
          && other.parentSessionId === owner.id && other.codexAgentPath === target.codexAgentPath)) {
        return { label, status: 'ambiguous' };
      }
    }
    return {
      label, status: 'resolved',
      ...(typeof target.title === 'string' && target.title.trim() ? { displayName: Array.from(target.title.trim()).slice(0, 160).join('') } : {}),
      target: { sourceKind: owner.sourceKind, repoRoot: index.repoRoot, indexRevision,
        sessionId: target.id, layer: 'main' },
    };
  }
  function visit(section) {
    if (section.type === 'collaboration') {
      changed = true;
      const labels = [...(section.targets || []), ...(section.statuses || [])
        .filter((item) => item.labelKind === 'agent').map((item) => item.label)];
      return { ...section, targetLinks: [...new Set(labels)].map(resolve) };
    }
    if (section.type === 'code_mode_tool_projection') {
      return { ...section, requestSections: (section.requestSections || []).map(visit),
        resultSections: (section.resultSections || []).map(visit) };
    }
    return section;
  }
  const timelineSections = detail.timelineSections.map(visit);
  const inspectorSections = detail.inspectorSections.map(visit);
  // A compact directory is visible on first selection, even while the card is folded.
  const relationships = [];
  function collect(section) {
    if (section.type === 'collaboration' && section.targetLinks?.length) relationships.push(section);
    if (section.type === 'code_mode_tool_projection') {
      [...(section.requestSections || []), ...(section.resultSections || [])].forEach(collect);
    }
  }
  timelineSections.forEach(collect);
  if (relationships.length && !inspectorSections.some((section) => section.type === 'collaboration')) {
    inspectorSections.unshift(...relationships.map((section) => ({ type: 'collaboration', purpose: 'traceability',
      targets: section.targetLinks.map((link) => link.label), targetLinks: section.targetLinks, fields: [], statuses: [] })));
  }
  return changed ? { ...detail, timelineSections, inspectorSections } : detail;
}

module.exports = { collaborationNavigation };
