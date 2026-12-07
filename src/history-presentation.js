'use strict';

const { randomBytes } = require('node:crypto');

function failure(code, message) { throw Object.assign(new Error(message), { code }); }
const HANDLE_LIMIT = 50000;
const DETAIL_READ_PARTS = ['message', 'request', 'result'];

// Handles belong to one fixed service context. They never authorize file access.
function createHistoryPresentation(contextRef) {
  let namespace = randomBytes(8).toString('base64url');
  const byEvidence = new Map();
  const byHandle = new Map();
  function resolve(value, suppliedContext) {
    if (typeof value !== 'string' || !value.startsWith('hr1.')) return value;
    if (suppliedContext !== contextRef) failure('CONTEXT_REQUIRED', 'Short handles require their returned contextRef');
    if (!byHandle.has(value)) failure('INVALID_REFERENCE', 'Unknown or expired short handle; search again');
    return byHandle.get(value);
  }
  function project(response, input = {}, commit = true) {
    if (input.presentation === 'full') return response;
    // Budget probes do not publish handles. A complete accepted response is
    // projected once more and committed synchronously, after its byte check.
    const pending = new Map();
    function handle(value) {
      if (byEvidence.has(value)) return byEvidence.get(value);
      if (pending.has(value)) return pending.get(value);
      if (byEvidence.size + pending.size >= HANDLE_LIMIT) {
        failure('HANDLE_LIMIT_REACHED', 'Use presentation=full on this service snapshot');
      }
      const id = `hr1.${namespace}.${(byEvidence.size + pending.size).toString(36)}`;
      pending.set(value, id);
      return id;
    }
    const result = structuredClone(response);
    result.presentation = 'compact';
    if (input.contextRef === contextRef && response.operation !== 'history.status') {
      delete result.coverage;
      delete result.warnings;
      result.coverageRef = contextRef;
    }
    if (response.operation === 'history.context') {
      const unique = new Map();
      result.events = [];
      for (const window of result.items) {
        window.eventIndexes = [];
        window.anchorIndexes = [];
        for (const event of window.events) {
          const { anchor, ...body } = event;
          // Same event with a different hit excerpt remains separately readable.
          const key = JSON.stringify(body);
          if (!unique.has(key)) {
            unique.set(key, result.events.length);
            result.events.push(body);
          }
          const at = unique.get(key);
          window.eventIndexes.push(at);
          if (anchor) window.anchorIndexes.push(at);
        }
        delete window.events;
      }
    }
    // Rewrite only protocol reference fields, never strings inside historical text.
    function visit(value, key) {
      if (typeof value === 'string' && ['ref', 'refs', 'previous', 'next', 'rawRefs', 'logicalRefs'].includes(key)
          && /^er[12]\./u.test(value)) return handle(value);
      if (Array.isArray(value)) return value.map((entry) => visit(entry, key));
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visit(v, k)]));
      return value;
    }
    let output;
    try { output = visit(result); }
    catch (error) {
      if (error.code !== 'HANDLE_LIMIT_REACHED') throw error;
      // Preserve the same evidence and snapshot. The caller still measures this
      // (possibly larger) full result against the requested byte budget.
      return { ...response, presentation: 'full',
        presentationFallback: { requested: 'compact', reason: 'HANDLE_LIMIT_REACHED' } };
    }
    if (response.operation === 'history.read') {
      output.items.forEach((item, i) => { item.evidenceRef = response.items[i].ref; });
    }
    if (commit) for (const [value, id] of pending) {
      byEvidence.set(value, id);
      byHandle.set(id, value);
    }
    return output;
  }
  return { project, preview: (response, input) => project(response, input, false), resolve,
    clear() {
      byEvidence.clear();
      byHandle.clear();
      namespace = randomBytes(8).toString('base64url');
    } };
}

function toolAttemptsText(section) {
  const lines = [];
  const groups = Array.isArray(section.groups) ? section.groups : [];
  for (const group of groups) {
    const phase = group.phase === 'wait'
      ? `Wait ${group.waitIndex || '?'}`
      : group.phase === 'exec' ? 'Exec output' : 'Direct receipt';
    const partial = group.listCompleteness === 'partial' || group.nameCompleteness === 'partial' ? ' (partial)' : '';
    lines.push(`${phase}${partial}`);
    const calls = Array.isArray(group.calls) ? group.calls : [];
    const hasResult = calls.some((call) => call && call.result);
    if (!calls.length) {
      if (group.shownCount > 0) lines.push(`${group.shownCount} attempts omitted by display bound.`);
      else lines.push(group.listCompleteness === 'partial' ? 'No valid attempts confirmed.' : 'No attempts recorded.');
    } else if (!hasResult) {
      lines.push('No separate result was recorded for the attempts shown.');
    }
    for (const call of calls) {
      const name = call?.name || 'Unnamed tool';
      lines.push(`${call?.ordinal || '?'}. ${name}`);
      if (call?.nameCompleteness === 'truncated') lines.push('Tool name incomplete.');
      if (call?.argumentCompleteness === 'truncated') {
        const limits = call.arguments || {};
        const omitted = limits.omittedCalls != null ? ' at the list size limit' : '';
        lines.push(`Arguments omitted${omitted} (${limits.originalBytes ?? '?'} bytes; bound ${limits.maxBytes ?? '?'} bytes).`);
      } else if (Object.hasOwn(call || {}, 'arguments')) {
        const argumentsText = JSON.stringify(call.arguments);
        lines.push(`Arguments: ${argumentsText === undefined ? String(call.arguments) : argumentsText}`);
      }
      if (call?.result) {
        // Detail retains bounded source IDs for verification, but History text
        // is a semantic projection and must not leak machine identifiers.
        const sources = (call.result.sources || []).map((source) => source?.type).filter(Boolean);
        if (sources.length) lines.push(`Result evidence: ${sources.join(', ')}`);
        else if (call.result.sources?.length || call.result.metadata !== undefined) lines.push('Result evidence recorded.');
        if (call.result.sourcesOmitted) lines.push(`${call.result.sourcesOmitted} additional result sources omitted.`);
        if (call.result.metadata !== undefined) lines.push('Result metadata recorded.');
        if (call.result.metadataOmitted) lines.push('Result metadata omitted by the recorded size limit.');
      } else if (hasResult) {
        lines.push('No separately attributable result evidence.');
      }
    }
    for (const [key, label] of [
      ['hostOmittedCalls', 'Attempts omitted by recorded limit'],
      ['invalidEntries', 'Malformed attempts omitted'],
      ['uninspectedEntries', 'Entries not inspected by detail bound'],
    ]) {
      if (group[key]) lines.push(`${label}: ${group[key]}`);
    }
  }
  if (section.omittedOutputs) lines.push(`Recorded outputs omitted: ${section.omittedOutputs}`);
  if (section.omittedCalls) lines.push(`Recorded attempts omitted: ${section.omittedCalls}`);
  if (section.uninspectedPhases) lines.push(`Phases not inspected by detail bound: ${section.uninspectedPhases}`);
  if (section.phasesWithoutInventory) lines.push(`Phases without a confirmed tool inventory: ${section.phasesWithoutInventory}`);
  return lines.join('\n');
}

function detailText(sections) {
  const seen = new Set();
  const payload = (section) => typeof section.code === 'string' ? section.code
    : typeof section.text === 'string' ? section.text
      : section.type === 'tool_attempts' ? toolAttemptsText(section)
      : section.type === 'json' ? JSON.stringify(section.value, null, 2) : undefined;
  return sections.flatMap((section) => {
    const text = payload(section);
    if (text === undefined) return [JSON.stringify(section)]; // Unsupported renderers remain explicit JSON.
    // Only the adapter's explicit summary/full pair may omit a differing title.
    // Identical stdout and stderr, or separately titled facts, are not duplicates.
    const fullTitle = ({ 'Request summary': 'Request', 'Response summary': 'Response' })[section.title];
    if (fullTitle && sections.some((other) => other.title === fullTitle && payload(other) === text
        && ['type', 'purpose', 'role', 'stream', 'level'].every((key) => other[key] === section[key]))) return [];
    const identity = JSON.stringify(section);
    if (seen.has(identity)) return [];
    seen.add(identity);
    const labels = [section.title, ...['stream', 'role', 'level'].flatMap((key) => section[key] ? [`${key}=${section[key]}`] : [])].filter(Boolean);
    return [(labels.length ? `[${labels.join('; ')}]\n` : '') + text];
  }).join('\n\n');
}

function historyDetailPurpose(layer, kind, part) {
  if (layer === 'raw' || (part === 'message' && !['user_message', 'assistant_message'].includes(kind))) return null;
  return part === 'message' ? 'content' : part;
}

function historyDetailPart(detail, purpose, textFormat) {
  const sections = [...(detail?.timelineSections || []), ...(detail?.inspectorSections || [])]
    .filter((section) => section.purpose === purpose);
  if (!sections.length) return undefined;
  return textFormat === 'text' ? detailText(sections) : JSON.stringify(sections);
}

function historyReadTextParts(event, detail) {
  const parts = [];
  for (const part of DETAIL_READ_PARTS) {
    const purpose = historyDetailPurpose(event.layer, event.kind, part);
    if (!purpose) continue;
    const text = historyDetailPart(detail, purpose, 'text');
    if (text !== undefined) parts.push({ part, text });
  }
  return parts;
}

module.exports = { createHistoryPresentation, detailText, historyDetailPurpose, historyDetailPart, historyReadTextParts };
