'use strict';

const i18n = require('./shared/i18n');
const { createTranscriptMarkdownRenderer } = require('./shared/transcript-markdown');
const { nativePatchSections } = require('./pi-native-tools');
const { recordedConfiguration, recordedStateSections } = require('./pi-recorded-state');
const { readableRecordedStateSections, nativeToolReadingSections } = require('./pi-reading-presentation');
const { piImagePreviewSection, sanitizePiImageRecord } = require('./pi-images');
const { CANONICAL_SCHEMA_VERSION } = require('./shared/canonical-schema');
const { setDetailReadback } = require('./shared/detail-readback');
const { detailPrefix, sanitizeLogicalDetailValue, withMarkdownSource } = require('./shared/logical-detail-sanitizer');
const { nestedCallSections } = require('./pi-nested-calls');
const { DEFAULT_SANITIZER_LIMITS } = require('./shared/logical-detail-contract');
const { piRawRef, sanitizePiValue: safe } = require('./pi-logical');
const markdown = createTranscriptMarkdownRenderer();
// Budget each presentation section before the shared contract validates it.
// Leave identity/Raw references intact; the physical record is never clipped.
const DETAIL_STRUCTURE_LIMITS = Object.freeze({
  maxDepth: 24, maxNodes: 1_000, maxArrayItems: 128, maxObjectEntries: 128,
});
function boundedDetail(detail) {
  for (const key of ['timelineSections', 'inspectorSections']) {
    detail[key] = detail[key].map((section) => sanitizeLogicalDetailValue(section, DETAIL_STRUCTURE_LIMITS));
  }
  return detail;
}
const contextText = (value) => value === null || ['string', 'number', 'boolean'].includes(typeof value)
  ? String(value) : '[unsupported value; see raw refs]';
const kv = (entries, purpose = 'context', title = '') => ({ type: 'kv', purpose, ...(title ? { title } : {}),
  entries: entries.filter(([, value]) => value !== undefined && value !== '').map(([key, value]) => ({ key, value: contextText(value) })) });
const notice = (text, purpose = 'context') => ({ type: 'notice', purpose, level: 'info', text });
const assistantFields = [
  ['responseId', 'Provider response ID'],
  ['rawStopReason', 'Raw stop reason'],
  ['thinkingLevel', 'Requested thinking level'],
  ['providerThinkingLevel', 'Provider thinking level'],
];
function bashOutputSaveError(message) {
  if (message?.truncated !== true || (typeof message.fullOutputPath === 'string' && message.fullOutputPath)) return '';
  return typeof message.fullOutputError === 'string' ? message.fullOutputError : '';
}

function appendText(detail, text, { purpose = 'content', language, locale }) {
  const limit = DEFAULT_SANITIZER_LIMITS.maxStringChars;
  const clipped = text.length > limit;
  const shown = detailPrefix(text, limit);
  // Let the shared Detail budget retain its existing terminal omission marker.
  if (purpose === 'result') detail.timelineSections.push({ type: 'terminal', purpose, text });
  else if (purpose === 'request') detail.timelineSections.push({ type: 'code', purpose, language, code: shown });
  else {
    const html = markdown.render(shown);
    // HTML escaping and tags can exceed the shared string budget even when
    // the source fits. Show the text intact instead of slicing through markup.
    detail.timelineSections.push(html.length <= limit ? withMarkdownSource({ type: 'markdown', purpose, html }, text)
      : { type: 'code', purpose, language: 'text', code: shown });
  }
  if (clipped) {
    const message = i18n.t(locale, 'ui', 'piDetailTextLimit', { limit: limit.toLocaleString('en-US') });
    detail.timelineSections.push(setDetailReadback(notice(message, purpose), { viewerTextClipped: true }));
  }
  return clipped;
}

function residualFields(raw, event) {
  const record = raw.parsed;
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  if (!raw.entryId) return record;
  const { type, id, parentId, timestamp, ...rest } = record;
  const remove = (...keys) => { for (const key of keys) delete rest[key]; };
  if (type === 'session') remove('version', 'cwd', 'parentSession');
  if (type === 'message' && rest.message && typeof rest.message === 'object') {
    const { role, timestamp: messageTimestamp, model, provider, api, durationMs, ...message } = rest.message;
    if (role === 'assistant') {
      for (const key of ['stopReason', 'errorMessage', 'usage']) delete message[key];
      for (const [key] of assistantFields) if (typeof message[key] === 'string') delete message[key];
    }
    // Main content and tool requests/results have their own sections. Unknown
    // blocks retain only that block; never repeat the whole message envelope.
    const unknownBlock = event.subtype.match(/^pi_content_.*_(\d+)$/);
    if (unknownBlock) message.content = Array.isArray(message.content) ? message.content[Number(unknownBlock[1])] : message.content;
    else if (event.subtype !== 'pi_unpaired_tool_result' && event.subtype !== 'pi_empty_message'
        && event.subtype !== 'pi_invalid_tree' && event.subtype !== 'pi_message') delete message.content;
    if (['command', 'other_tool_call', 'patch'].includes(event.kind)) {
      for (const key of ['toolCallId', 'toolName', 'isError', 'details', 'nestedCalls', 'command', 'output', 'exitCode',
        'cancelled', 'truncated', 'fullOutputPath', 'excludeFromContext']) delete message[key];
      if (event.subtype === 'pi_bash_execution' && bashOutputSaveError(rest.message)) delete message.fullOutputError;
    }
    if (!Object.keys(message).length) delete rest.message;
    else rest.message = message;
  }
  if (type === 'compaction') remove('summary', 'firstKeptEntryId', 'tokensBefore', 'fromHook');
  if (type === 'branch_summary') remove('summary', 'fromId');
  if (type === 'context_edit') remove('targetId', 'replacement');
  if (type === 'custom_message') remove('customType', 'content', 'display');
  return Object.keys(rest).length ? rest : null;
}

async function buildPiEventDetail(index, session, eventId, layer = 'main', options = {}) {
  // Validation also runs on warm materialized cache hits. Never show a detail
  // from a snapshot whose physical evidence has changed underneath it.
  const { snapshotForSession } = require('./pi');
  const snapshot = await snapshotForSession(index, session, options.signal);
  if (layer === 'raw') {
    const raw = session.rawEvents.find((item) => item.rawId === eventId);
    if (!raw) return null;
    const text = snapshot.lines[raw.line - 1];
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = null; }
    return boundedDetail({ id: raw.rawId, schemaVersion: CANONICAL_SCHEMA_VERSION, sourceKind: 'pi', kind: raw.payloadType,
      subtype: raw.role || '', layer: 'raw', title: i18n.rawRecordLabel(raw.payloadType, options.locale), sourceLocator: raw.sourceLocator,
      sourceRecordType: raw.recordType, sourceEventType: raw.payloadType, meta: { source: raw.source }, rawRefs: [piRawRef(raw)],
      timelineSections: parsed === null ? [{ type: 'code', purpose: 'content', code: safe(text), language: 'text' }]
        : [{ type: 'raw_json', purpose: 'fallback', title: 'Physical pi JSONL record', value: safe(sanitizePiImageRecord(parsed)), expanded: true }],
      inspectorSections: [] });
  }
  const event = session.logicalEvents.find((item) => item.id === eventId && item.layer === layer);
  if (!event) return null;
  const raws = event.rawRefs.map((ref) => session.rawEvents.find((raw) => raw.rawId === ref.rawId)).filter(Boolean);
  const facts = event.pi || {};
  const detail = { id: event.id, schemaVersion: event.schemaVersion, sourceKind: 'pi', kind: event.kind,
    subtype: event.subtype, layer: event.layer, title: i18n.logicalEventLabel(event, options.locale),
    sourceLocator: event.sourceLocator, meta: { source: event.source }, rawRefs: event.rawRefs,
    timelineSections: [], inspectorSections: [] };
  // Readable summaries lead; the full typed evidence stays available in a
  // collapsed disclosure instead of pushing useful model/usage tables away.
  const recordedEvidence = [];
  const addRecordedReading = (entry, stateContext = {}) => {
    detail.inspectorSections.push(...readableRecordedStateSections(entry, stateContext));
    recordedEvidence.push(...recordedStateSections(entry, stateContext));
  };
  const context = [['Entry id', raws[0]?.entryId], ['Parent entry id', raws[0]?.parentId ?? '(root)'],
    ['Branch tip', session.sourceDerivedId], ['Provider', facts.provider || raws[0]?.parsed?.message?.provider],
    ['Model', facts.model || raws[0]?.parsed?.message?.model],
    ['API', raws[0]?.parsed?.message?.api],
    ['Status', event.status], ['Stop reason', raws[0]?.role === 'assistant' ? raws[0]?.parsed?.message?.stopReason : undefined],
    ['Tool call id', facts.callId], ['Pairing evidence', facts.pairing]];
  const sourceMessage = raws[0]?.parsed?.message;
  if (raws[0]?.role === 'assistant' && sourceMessage) {
    for (const [key, label] of assistantFields) {
      if (typeof sourceMessage[key] === 'string') context.push([label, sourceMessage[key]]);
    }
    if (Number.isFinite(sourceMessage.durationMs) && sourceMessage.durationMs >= 0) context.push(['Response duration (ms)', sourceMessage.durationMs]);
  }
  if (['command', 'other_tool_call', 'patch'].includes(event.kind)) {
    const results = facts.pairing === 'exact_id_ancestor'
      ? raws.filter((raw) => raw.role === 'toolResult').map((raw) => raw.parsed.message) : [];
    const native = nativeToolReadingSections(facts, results);
    let requestClipped = false;
    let outputClipped = false;
    if (facts.command) requestClipped = appendText(detail, facts.command, {
      purpose: 'request', language: facts.commandLanguage || 'bash', locale: options.locale,
    });
    else if (!native.timelineSections.length) detail.timelineSections.push({ type: 'json', purpose: 'request', value: facts.arguments ?? {} });
    detail.timelineSections.push(...native.timelineSections);
    detail.inspectorSections.push(...native.inspectorSections);
    if (facts.patch) detail.timelineSections.push(...nativePatchSections(facts.patch));
    if (facts.nativeActivity === 'edit' && !facts.patch) detail.inspectorSections.push(notice('Requested replacements are recorded; no successful valid unified patch confirms the file changes.'));
    const outputIndex = detail.timelineSections.length;
    if (facts.output) outputClipped = appendText(detail, facts.output, { purpose: 'result', locale: options.locale });
    else detail.timelineSections.push(notice(event.status === 'incomplete' ? 'No unique completed result is recorded for this call.' : 'No textual output was recorded.', 'result'));
    // A source flag is meaningful only on this Bash entry or its unique
    // same-branch result. Never infer truncation from output or notice text.
    const sourceFlag = event.subtype === 'pi_bash_execution' ? facts.truncated
      : results.length === 1 ? results[0].details?.truncation?.truncated : null;
    setDetailReadback(detail.timelineSections[outputIndex], {
      sourceTruncated: typeof sourceFlag === 'boolean' ? sourceFlag : null,
    });
    if (facts.arguments !== undefined) detail.inspectorSections.push({ type: 'json', purpose: 'request', title: 'Recorded arguments', value: facts.arguments });
    if (facts.argumentsError) detail.inspectorSections.push(notice(facts.argumentsError));
    const nested = nestedCallSections(facts.nestedCalls);
    if (nested) {
      detail.inspectorSections.push(...nested);
    } else if (facts.nestedCalls) detail.inspectorSections.push({ type: 'raw_json', purpose: 'fallback', title: 'Unrecognized nested-call receipt', value: facts.nestedCalls, expanded: false });
    for (const raw of raws) {
      const message = raw.parsed?.message;
      if (message?.role === 'toolResult' && message.details !== undefined) detail.inspectorSections.push({ type: 'json', purpose: 'context', title: 'Recorded tool result details', value: safe(message.details) });
    }
    if (event.subtype === 'pi_bash_execution') {
      const saveError = bashOutputSaveError(sourceMessage);
      if (saveError) detail.timelineSections.unshift({
        type: 'notice', purpose: 'result', level: 'warning', text: 'Output is truncated. Pi could not save the full output.',
      });
      context.push(['Cancelled', facts.cancelled], ['Truncated by source', facts.truncated ?? 'unknown'],
        ['Clipped by viewer', requestClipped || outputClipped], ['Excluded from model context', facts.excludeFromContext],
        ['Full output path (reference only)', facts.fullOutputPath], ['Full output save error', saveError]);
    }
    if (event.outputStats.exitCode != null) context.push(['Exit code', event.outputStats.exitCode]);
    if (event.outputStats.durationMs) context.push(['Duration (ms)', event.outputStats.durationMs]);
  } else if (['user_message', 'assistant_message', 'reasoning', 'compaction', 'abort', 'error'].includes(event.kind)) {
    appendText(detail, facts.text || event.preview, { locale: options.locale });
    if (event.kind === 'compaction') {
      context.push(['First kept entry id', facts.firstKeptEntryId], ['Tokens before compaction', facts.tokensBefore], ['Extension generated', facts.fromHook]);
      detail.inspectorSections.push(notice('This is the recorded compaction summary. Earlier transcript entries remain visible as historical evidence.'));
    }
  } else {
    appendText(detail, facts.text || event.preview, { locale: options.locale });
    if (event.subtype === 'pi_branch') context.push(['Last persisted entry', facts.resumedLeafId], ['Branch count', facts.branchCount],
      ['Session format version', raws[0]?.parsed?.version], ['Recorded working directory', raws[0]?.parsed?.cwd],
      ['Parent session path (provenance only)', facts.parentSession]);
    if (event.subtype === 'pi_branch_summary') context.push(['Summarized branch entry id', facts.fromId]);
    if (event.subtype === 'pi_context_edit') {
      context.push(['Target entry id', facts.targetId], ['Target is an earlier branch ancestor', facts.targetOnBranch]);
      detail.inspectorSections.push({ type: 'json', purpose: 'context', title: 'Recorded context replacement (null omits the target)', value: facts.replacement });
    }

    if (event.subtype === 'pi_custom_message') context.push(['Custom message type', facts.customType], ['Display requested by source', facts.display]);
  }
  const branchRows = session.rawEvents.filter((raw) => raw.entryId);
  const validBranch = !session.logicalEvents.find((candidate) => candidate.subtype === 'pi_branch')?.pi?.invalidTree;
  const configuration = validBranch ? recordedConfiguration(branchRows).get(raws[0]?.line) : null;
  for (const raw of validBranch ? raws : []) {
    const entry = raw.parsed;
    // Assistant usage has its own receipt event; paired tools carry nested work on their result record.
    if (entry?.message?.role === 'assistant' && event.subtype !== 'pi_usage') continue;
    addRecordedReading(entry, { selectedRows: branchRows });
  }
  if (configuration && event.subtype !== 'pi_branch' && event.subtype !== 'pi_invalid_tree') {
    addRecordedReading(null, { configuration });
  }
  if (event.subtype === 'pi_branch' && !facts.invalidTree) {
    addRecordedReading(null, { branchRows });
  }
  if (event.kind === 'compaction') {
    const boundary = raws[0]?.parsed?.firstKeptEntryId;
    const target = typeof boundary === 'string' && branchRows.find((raw) => raw.entryId === boundary && raw.line < raws[0].line);
    const retainsNone = typeof boundary === 'string' && boundary === raws[0]?.entryId;
    context.push(['First kept boundary resolves on selected branch', Boolean(target || retainsNone)],
      ['First kept boundary source line', target?.line]);
    if (retainsNone) detail.inspectorSections.push(notice('The first kept entry is this compaction itself: no earlier conversation entries are retained by this boundary.'));
  }
  if (validBranch) {
    const entry = raws[0]?.parsed;
    const targetId = entry?.type === 'context_edit' || entry?.type === 'label' ? entry.targetId
      : entry?.type === 'compaction' ? entry.firstKeptEntryId
        : entry?.type === 'branch_summary' ? entry.fromId : null;
    const target = typeof targetId === 'string' && branchRows.find((raw) => raw.entryId === targetId && raw.line < raws[0].line);
    if (target) detail.inspectorSections.push({ type: 'event_refs', purpose: 'traceability', title: 'Referenced pi entry',
      items: [{ id: target.rawId, label: `Entry ${target.entryId}`, kind: target.payloadType, status: '', layer: 'raw' }] });
    if (entry?.type === 'label') {
      context.push(['Label target entry id', entry.targetId], ['Recorded label', entry.label === '' || entry.label === undefined ? '(label cleared)' : entry.label]);
    }
  }
  const imagePreview = piImagePreviewSection(session, event, snapshot);
  if (imagePreview) detail.timelineSections.push(imagePreview);
  detail.inspectorSections.push(...recordedEvidence);
  // Fallback is only residual evidence after modeled fields are subtracted.
  // Complete original records are available through their validated Raw refs.
  for (const raw of raws) {
    const residual = residualFields(raw, event);
    if (residual) detail.inspectorSections.push({ type: 'raw_json', purpose: 'fallback',
      title: 'Residual source fields', value: residual, expanded: false });
  }
  detail.inspectorSections.push(kv(context));
  return boundedDetail(detail);
}

module.exports = { buildPiEventDetail };
