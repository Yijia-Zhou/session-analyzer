'use strict';

const { randomBytes } = require('node:crypto');
const { detailReadback, NO_FINAL_NEWLINE } = require('./shared/detail-readback');
const { isAbsoluteRecordedPath } = require('./shared/fs-path');
const { LARGE_VALUE_MARKER } = require('./shared/logical-detail-sanitizer');

function failure(code, message) { throw Object.assign(new Error(message), { code }); }
const HANDLE_LIMIT = 50000;
const DETAIL_READ_PARTS = ['message', 'request', 'result'];
const HISTORY_DETAIL_TEXT_REVISION = 5;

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

function markdownText(section) {
  const source = detailReadback(section);
  if (source?.markdown !== undefined) {
    return source.truncated ? `${source.markdown}\n${LARGE_VALUE_MARKER}` : source.markdown;
  }
  // Older Details may contain only renderer-generated HTML. Decode entities
  // after stripping markup so escaped literal tags stay as text.
  const { unescapeAll } = require('markdown-it')().utils;
  return String(section.html || '')
    .replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, '')
    .replace(/<br\s*\/?>|<\/(?:p|pre|li|h[1-6]|blockquote|tr|div)\s*>/giu, '\n')
    .replace(/<\/?[a-z](?:[^"'<>]|"[^"]*"|'[^']*')*>/giu, '')
    .replace(/&(?:#(?:x[\da-f]+|\d+)|[a-z][a-z\d]*);/giu, unescapeAll).trim();
}

function patchPath(prefix, path, absolute = isAbsoluteRecordedPath(path)) {
  const label = absolute ? path : `${prefix}/${path}`;
  const needsQuoting = /[\t\r\n"]/u.test(label) || (!absolute && label.includes('\\'));
  return needsQuoting ? JSON.stringify(label) : label;
}

function patchText(section) {
  const lines = [];
  for (const file of (detailReadback(section)?.patch ?? section).files) {
    const added = ['add', 'added'].includes(file.changeType);
    const deleted = ['delete', 'deleted'].includes(file.changeType);
    const recordedPath = file.recordedPath ?? file.path;
    const absolute = isAbsoluteRecordedPath(recordedPath);
    const path = absolute ? recordedPath : file.path;
    const { moveTo, moveToIsAbsolute } = detailReadback(file) ?? {};
    const source = added ? '/dev/null' : patchPath('a', path, absolute);
    const target = deleted ? '/dev/null' : patchPath('b', moveTo || path, moveTo ? moveToIsAbsolute : absolute);
    lines.push(`--- ${source}`, `+++ ${target}`);
    for (const hunk of file.hunks) {
      if (hunk.header) lines.push(hunk.header);
      else if (file.hunks.length === 1 && added) lines.push(`@@ -0,0 +1,${file.additions ?? hunk.lines.length} @@`);
      else if (file.hunks.length === 1 && deleted) lines.push(`@@ -1,${file.deletions ?? hunk.lines.length} +0,0 @@`);
      for (const line of hunk.lines) {
        const prefix = line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' ';
        lines.push(`${prefix}${line.content}`);
        if (detailReadback(line)?.noFinalNewline) lines.push(NO_FINAL_NEWLINE);
      }
    }
    if (file.omittedLines) lines.push(`[Patch preview omitted ${file.omittedLines} lines. See Raw for the complete patch.]`);
  }
  return lines.join('\n');
}

function kvText(section) {
  return section.entries.map(({ key, value }) => {
    const label = key.replace(/\r\n|\r|\n/gu, '\\n');
    const text = String(value).replace(/\r\n|\r|\n/gu, '$&  ');
    return `${label}: ${text}`;
  }).join('\n');
}

function sectionText(section) {
  if (typeof section.code === 'string') return section.code;
  if (typeof section.text === 'string') return section.text;
  switch (section.type) {
    case 'markdown': return markdownText(section);
    case 'patch': return patchText(section);
    case 'kv': return kvText(section);
    case 'tool_attempts': return toolAttemptsText(section);
    case 'json': return JSON.stringify(section.value, null, 2);
    default: return undefined;
  }
}

function detailText(sections, countJsonSection, { labels = true } = {}) {
  const seen = new Set();
  return sections.flatMap((section) => {
    const text = sectionText(section);
    if (text === undefined) {
      countJsonSection?.(section.type);
      return [JSON.stringify(section)]; // Unsupported renderers remain explicit JSON.
    }
    // Only the adapter's explicit summary/full pair may omit a differing title.
    // Identical stdout and stderr, or separately titled facts, are not duplicates.
    const fullTitle = ({ 'Request summary': 'Request', 'Response summary': 'Response' })[section.title];
    if (fullTitle && sections.some((other) => other.title === fullTitle && sectionText(other) === text
        && ['type', 'purpose', 'role', 'stream', 'level'].every((key) => other[key] === section[key]))) return [];
    const identity = JSON.stringify(['patch', 'markdown'].includes(section.type) ? [section, text] : section);
    if (seen.has(identity)) return [];
    seen.add(identity);
    if (section.type === 'json') countJsonSection?.(section.type);
    const headings = [section.title, ...['stream', 'role', 'level'].flatMap((key) => section[key] ? [`${key}=${section[key]}`] : [])].filter(Boolean);
    return [(labels && headings.length ? `[${headings.join('; ')}]\n` : '') + text];
  }).join('\n\n');
}

function historyDetailPurpose(layer, kind, part, hasReadableReasoning) {
  if (layer === 'raw') return null;
  if (part === 'message') {
    return ['user_message', 'assistant_message'].includes(kind)
      || (layer === 'main' && kind === 'reasoning' && hasReadableReasoning !== false)
      ? 'content'
      : null;
  }
  return part;
}

function historyDetailDisplay(detail, purpose, textFormat, rawRefs) {
  if (detail?.sourceKind !== 'pi' || !['content', 'request', 'result'].includes(purpose)) return undefined;
  let viewerClipped = false;
  let sourceTruncated = null;
  let patchOmission;
  for (const section of [...detail.timelineSections, ...detail.inspectorSections]) {
    if (section.purpose !== purpose) continue;
    const facts = detailReadback(section);
    if (!facts) continue;
    if (purpose === 'result' && facts.patchOmission) patchOmission = facts.patchOmission;
    if (typeof facts.sourceTruncated === 'boolean') sourceTruncated = facts.sourceTruncated;
    const useMarkdown = textFormat === 'text' && facts.markdown !== undefined;
    if (useMarkdown ? facts.truncated : facts.viewerTextClipped) viewerClipped = true;
  }
  return { viewerClipped, ...(viewerClipped ? { reason: 'detail_text_limit' } : {}), sourceTruncated,
    ...(patchOmission ? { patchOmission } : {}),
    ...(rawRefs.length ? { verifyWith: 'rawRefs' } : {}) };
}

function historyDetailPart(detail, purpose, textFormat, countJsonSection) {
  const all = [...(detail?.timelineSections || []), ...(detail?.inspectorSections || [])];
  const sections = all.filter((section) => section.purpose === purpose);
  if (textFormat !== 'text') return sections.length ? JSON.stringify(sections) : undefined;

  if (purpose === 'result') {
    const unshownPatch = all.find((section) => section.purpose === 'context' && detailReadback(section)?.patch);
    if (unshownPatch) sections.unshift(detailReadback(unshownPatch).patch);
  }
  // Multiple associated Code Mode calls keep their request and result sections
  // inside per-tool containers. Retain the same tool order in text.
  const text = [];
  if (purpose === 'request' || purpose === 'result') {
    for (const section of all) {
      if (section.type !== 'code_mode_tool_projection') continue;
      const nested = section[purpose === 'request' ? 'requestSections' : 'resultSections'];
      if (nested.length) text.push(`[${section.title || section.toolName}]\n${detailText(nested, countJsonSection)}`);
    }
  }
  if (sections.length) text.push(detailText(sections, countJsonSection));
  return text.length ? text.join('\n\n') : undefined;
}

function historyMessageSource(event, detail) {
  if (!['user_message', 'assistant_message'].includes(event.kind)) return undefined;
  const purpose = historyDetailPurpose(event.layer, event.kind, 'message');
  if (!purpose) return undefined;
  const sections = [...(detail?.timelineSections || []), ...(detail?.inspectorSections || [])]
    .filter((section) => section.purpose === purpose && section.type === 'markdown' && detailReadback(section)?.markdown !== undefined);
  return sections.length ? detailText(sections, undefined, { labels: false }) : undefined;
}

function historyReadTextParts(event, detail, countJsonSection) {
  const parts = [];
  for (const part of DETAIL_READ_PARTS) {
    const purpose = historyDetailPurpose(event.layer, event.kind, part, event.hasReadableReasoning);
    if (!purpose) continue;
    const text = historyDetailPart(detail, purpose, 'text', countJsonSection);
    if (text !== undefined) parts.push({ part, text });
  }
  return parts;
}

module.exports = { createHistoryPresentation, detailText, historyDetailPurpose, historyDetailPart, historyDetailDisplay, historyMessageSource, historyReadTextParts, HISTORY_DETAIL_TEXT_REVISION };
