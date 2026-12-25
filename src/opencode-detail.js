'use strict';

const { createTranscriptMarkdownRenderer } = require('./shared/transcript-markdown');
const i18n = require('./shared/i18n');
const { CANONICAL_SCHEMA_VERSION } = require('./shared/canonical-schema');
const { sanitizeLogicalDetailValue, withMarkdownSource } = require('./shared/logical-detail-sanitizer');
const { openCodeRawRef, sanitizeOpenCodeValue: safe } = require('./opencode-logical');

const markdown = createTranscriptMarkdownRenderer();
const limits = { maxDepth: 24, maxNodes: 1_000, maxArrayItems: 128, maxObjectEntries: 128 };
const notice = (text, purpose = 'context') => ({ type: 'notice', purpose, level: 'info', text });
const CONTENT_LIMIT = 100_000;
function contentSections(text) {
  const value = String(text || '');
  const source = value.slice(0, CONTENT_LIMIT);
  return [withMarkdownSource({ type: 'markdown', purpose: 'content', html: markdown.render(source) }, value),
    ...(value.length > CONTENT_LIMIT ? [notice('Content after the first 100,000 characters is omitted from this detail. Use Raw for the complete captured record.', 'content')] : [])];
}
const json = (title, value, purpose = 'context') => ({ type: 'json', purpose, title, value: safe(value) });
const kv = (entries) => ({ type: 'kv', purpose: 'context', entries: entries
  .filter(([, value]) => value !== undefined && value !== null && value !== '')
  .map(([key, value]) => ({ key, value: String(value) })) });
function bounded(detail) {
  for (const key of ['timelineSections', 'inspectorSections']) {
    detail[key] = detail[key].map((section) => sanitizeLogicalDetailValue(section, limits));
  }
  return detail;
}

async function buildOpenCodeEventDetail(index, session, eventId, layer = 'main', options = {}) {
  // A warm materialization still validates the immutable physical snapshot.
  const { snapshotForSession, openCodeRawRow } = require('./opencode');
  const snapshot = await snapshotForSession(index, session, options.signal);
  if (layer === 'raw') {
    const raw = session.rawEvents.find((item) => item.rawId === eventId);
    if (!raw) return null;
    const locator = raw.sourceLocator;
    const row = openCodeRawRow(snapshot, session, locator);
    return bounded({ id: raw.rawId, schemaVersion: CANONICAL_SCHEMA_VERSION, sourceKind: 'opencode',
      kind: raw.payloadType, subtype: raw.role || '', layer: 'raw', title: raw.payloadType,
      sourceLocator: locator, sourceRecordType: raw.recordType, sourceEventType: raw.payloadType,
      meta: { source: raw.source }, rawRefs: [openCodeRawRef(raw)],
      timelineSections: [{ type: 'raw_json', purpose: 'fallback', title: 'Captured SQLite row', value: safe(row), expanded: true }],
      inspectorSections: [] });
  }
  const event = session.logicalEvents.find((item) => item.id === eventId && item.layer === layer);
  if (!event) return null;
  const facts = event.opencode || {};
  const raw = session.rawEvents.find((item) => item.rawId === event.rawRefs[0]?.rawId);
  const detail = { id: event.id, schemaVersion: event.schemaVersion, sourceKind: 'opencode', kind: event.kind,
    subtype: event.subtype, layer: event.layer, title: event.label || event.toolName || event.kind,
    sourceLocator: event.sourceLocator, meta: { source: event.source }, rawRefs: event.rawRefs,
    timelineSections: [], inspectorSections: [] };
  const context = [['Message id', raw?.messageId], ['Sequence', raw?.sequence],
    ['Part ordinal', raw?.sourceLocator.ordinal], ['Content pointer', facts.pointer],
    ['Status', event.status], ['Agent', facts.agent], ['Provider', facts.model?.providerID], ['Model', facts.model?.id],
    ['Finish reason', facts.finish]];

  if (['command', 'patch', 'other_tool_call'].includes(event.kind)) {
    const codeMode = event.subtype === 'opencode_code_mode';
    const script = codeMode && typeof facts.input?.code === 'string' ? facts.input.code : '';
    if (script) detail.timelineSections.push({ type: 'code', purpose: 'request', title: 'Code Mode script', language: 'javascript', code: script });
    else if (facts.command) detail.timelineSections.push({ type: 'code', purpose: 'request', language: 'bash', code: facts.command });
    else if (facts.patchText) detail.timelineSections.push({ type: 'code', purpose: 'request', language: 'diff', code: facts.patchText });
    else if (typeof facts.input === 'string') detail.timelineSections.push({ type: 'code', purpose: 'request', language: 'json', code: facts.input });
    else detail.timelineSections.push(json('Recorded input', facts.input ?? {}, 'request'));
    if (codeMode && facts.nestedCalls?.entries.length) {
      detail.timelineSections.push({ type: 'kv', purpose: 'result', title: 'Nested tool calls',
        entries: facts.nestedCalls.entries.map(call => ({ key: call.ordinal + '. ' + call.tool, value: call.status })) });
      detail.inspectorSections.push(json('Nested call inputs and metadata', facts.nestedCalls.entries));
    }
    if (codeMode && facts.nestedCalls?.omittedCount) {
      detail.inspectorSections.push(notice('Some nested rows are omitted from this view. See Raw for the captured list.', 'traceability'));
    }
    if (facts.output) detail.timelineSections.push({ type: 'terminal', purpose: 'result', text: facts.output,
      ...(codeMode ? { title: 'Script output', stream: 'output' } : {}) });
    if (facts.recordedDiff) detail.timelineSections.push({
      type: 'code', purpose: 'result', title: 'Recorded file changes', language: 'diff', code: facts.recordedDiff,
    });
    if (facts.error) detail.timelineSections.push(json('Recorded tool error', facts.error, 'result'));
    if (!facts.output && !facts.error && !facts.recordedDiff) detail.timelineSections.push(notice(event.status === 'incomplete'
      ? 'This captured tool or process has no completed textual result.' : 'No textual result was recorded.', 'result'));
    if (facts.input !== undefined && (facts.command || facts.patchText || script)) {
      const recordedInput = script ? Object.fromEntries(Object.entries(facts.input).filter(([key]) => key !== 'code')) : facts.input;
      if (!script || Object.keys(recordedInput).length) detail.inspectorSections.push(json('Recorded input', recordedInput, 'request'));
    }
    const files = Array.isArray(facts.content) ? facts.content.filter((item) => item?.type !== 'text') : [];
    if (files.length) detail.inspectorSections.push(json('Recorded file results (references only)', files, 'result'));
    if (files.some(isStoredMediaRef)) detail.inspectorSections.push(notice('OpenCode stored the media bytes separately. This view shows the recorded reference.', 'result'));
    const metadata = codeMode && facts.metadata ? Object.fromEntries(
      Object.entries(facts.metadata).filter(([key]) => key !== 'toolCalls')) : facts.metadata;
    if (metadata && Object.keys(metadata).length) detail.inspectorSections.push(json('Recorded tool metadata', metadata));
    if (facts.outputMetadata) detail.inspectorSections.push(json('Recorded process output metadata', facts.outputMetadata));
    context.push(['Tool call id', facts.callId], ['Tool state', facts.toolStatus], ['Process state', facts.processStatus],
      ['Executed by provider', facts.executed], ['Exit code', event.outputStats.exitCode], ['Termination signal', facts.metadata?.signal],
      ['Duration (ms)', event.outputStats.durationMs], ['Child session id', facts.childSessionID]);
    if (facts.userInitiated) detail.inspectorSections.push(notice('This shell command was initiated by the user and is excluded from model tool-call totals.'));
    if (facts.childSessionID) detail.inspectorSections.push(notice('The recorded subagent session is separate evidence; its messages are not duplicated into this tool result.'));
  } else if (event.subtype === 'opencode_code_mode_background_result') {
    detail.timelineSections.push({ type: 'terminal', purpose: 'result', title: 'Script output', stream: 'output', text: facts.output });
  } else if (event.kind === 'reasoning' && !event.hasReadableReasoning) {
    detail.title = i18n.logicalEventLabel(event, options.locale);
    detail.timelineSections.push(notice(i18n.sectionTitle('No readable reasoning text was recorded.', options.locale)));
  } else if (['user_message', 'assistant_message', 'reasoning', 'compaction', 'abort', 'error'].includes(event.kind)) {
    detail.timelineSections.push(...contentSections(facts.text?.trim() ? facts.text : event.preview));
    if (event.kind === 'user_message') {
      for (const key of ['files', 'agents', 'skills']) if (facts[key]?.length) {
        detail.inspectorSections.push(json('Recorded ' + key + ' (references only)', facts[key]));
      }
      if (Array.isArray(facts.files) && facts.files.some(isStoredMediaRef)) {
        detail.inspectorSections.push(notice('OpenCode stored the attachment bytes separately. This view shows the recorded reference.'));
      }
    }
    if (event.kind === 'compaction') {
      context.push(['Compaction state', facts.compactionStatus], ['Reason', facts.reason]);
      if (facts.compactionStatus === 'completed' && !facts.text?.trim()) {
        detail.inspectorSections.push(notice(facts.hasNativeReplacement
          ? 'Compaction completed with provider-owned replacement data and no readable summary. The captured payload remains available in Raw.'
          : 'Compaction completed without a recorded readable summary.'));
      }
      detail.inspectorSections.push(notice('Earlier transcript messages remain visible as historical evidence.'));
    }
    if (facts.error) detail.inspectorSections.push(json('Recorded error', facts.error, 'result'));
  } else {
    detail.timelineSections.push(...contentSections(facts.text || event.preview));
    if (event.subtype === 'opencode_session') {
      context.push(['Session id', facts.sessionID], ['Recorded directory', facts.directory], ['Relative project path', facts.path],
        ['Parent session id', facts.parentID], ['Fork source session id', facts.forkSessionID], ['Outcome', facts.outcome],
        ['Recorded session cost', facts.recordedCost]);
      detail.inspectorSections.push(json('Recorded session token totals', facts.recordedTokens));
      detail.inspectorSections.push(notice('Session token and cost totals come from session_v2. Usage carried by copied fork messages is not added again.'));
      if (facts.forkSessionID) detail.inspectorSections.push(notice('Activity counts describe the captured transcript, including copied fork history. They do not isolate work newly executed after the fork.'));
      if (facts.forkBoundary) detail.inspectorSections.push(json('Recorded fork boundary', facts.forkBoundary));
      if (facts.relations && Object.keys(facts.relations).length) detail.inspectorSections.push(json('Captured relationships', facts.relations));
      if (facts.metadata) detail.inspectorSections.push(json('Recorded session metadata', facts.metadata));
    }
    if (facts.retry) detail.inspectorSections.push(json('Recorded provider retry', facts.retry));
    if (facts.fields || facts.block) detail.inspectorSections.push({ type: 'raw_json', purpose: 'fallback',
      title: 'Recorded source fields', value: facts.fields || facts.block, expanded: false });
    if (event.subtype === 'opencode_step_usage') {
      detail.inspectorSections.push(notice(facts.usageBasis));
      context.push(['First token at', facts.firstTokenAt], ['Stream ended at', facts.streamedAt], ['Completed at', facts.completedAt]);
    }
  }
  if (event.tokenUsage?.length) detail.inspectorSections.push({ type: 'token_usage', purpose: 'context', items: event.tokenUsage });
  if (facts.cost !== undefined && facts.cost !== null) context.push(['Recorded step cost', facts.cost]);
  if (facts.jobID) {
    context.push(['Job id', facts.jobID], ['Job state', facts.jobState]);
    const related = session.logicalEvents.filter(item => item.opencode?.jobID === facts.jobID);
    if (related.length === 2 && related[0].subtype === 'opencode_code_mode'
        && related[1].subtype === 'opencode_code_mode_background_result') {
      const other = related[0] === event ? related[1] : related[0];
      detail.inspectorSections.push({ type: 'event_refs', purpose: 'traceability', title: 'Background Script',
        items: [{ id: other.id, label: other.label, kind: '', status: other.status, layer: 'main' }] });
    }
  }
  detail.inspectorSections.push(kv(context));
  return bounded(detail);
}

function isStoredMediaRef(file) {
  return typeof file?.uri === 'string' && /^media:[a-f0-9]{64}$/.test(file.uri);
}

module.exports = { buildOpenCodeEventDetail };
