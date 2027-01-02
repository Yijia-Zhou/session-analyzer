'use strict';

const { createTranscriptMarkdownRenderer } = require('./shared/transcript-markdown');
const i18n = require('./shared/i18n');
const { CANONICAL_SCHEMA_VERSION } = require('./shared/canonical-schema');
const { detailPrefix, sanitizeLogicalDetailValue, redactEmbeddedDataUrls, withMarkdownSource } = require('./shared/logical-detail-sanitizer');
const {
  SOURCE_KIND,
  COLLABORATION_TOOLS,
  PATCH_TOOLS,
  WRITE_TOOLS,
  READ_TOOLS,
  WEB_TOOLS,
  antigravityRawRef,
  sanitizeAntigravityValue: safe,
} = require('./antigravity-logical');

const markdown = createTranscriptMarkdownRenderer();
const text = (value) => (typeof value === 'string' ? value : '');
const object = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const display = (value) => sanitizeLogicalDetailValue(text(value), { maxStringChars: 32_000 });
const notice = (value, purpose = 'context', level = 'info') => ({ type: 'notice', purpose, level, text: display(value) });
const code = (title, value, purpose = 'request', language = 'text') => ({ type: 'code', purpose, title, language, code: display(value) });
const json = (title, value, purpose = 'context') => ({ type: 'json', purpose, title, value: safe(value) });
const kv = (title, values, purpose = 'context') => ({
  type: 'kv',
  purpose,
  title,
  entries: values
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => ({
      key,
      value: value === null || ['number', 'boolean', 'string'].includes(typeof value)
        ? display(String(value))
        : '[structured value; see Raw references]',
    })),
});
const MAX_COLLABORATION_TARGETS = 64;
const SANITIZER_MARKER_RE = /^\[(?:.+; )?see raw refs\]$/i;

const KNOWN_ENVELOPE_KEYS = new Set([
  'step_index', 'source', 'type', 'status', 'created_at', 'model',
  'input_tokens', 'cache_read_tokens', 'output_tokens',
  'thinking', 'content', 'tool_calls', 'exit_code', 'error', 'truncated_fields',
  'signature', 'thinking_signature', 'thinkingSignature', 'encrypted_content',
]);
const KNOWN_PROTOCOL_SUBTYPES = new Set([
  'antigravity_system_input',
  'antigravity_system_message',
  'antigravity_usage',
  'antigravity_tool_result',
  'antigravity_unpaired_tool_result',
  'antigravity_compact_transcript',
  'antigravity_empty_response',
  'antigravity_invalid_tool_call',
  'malformed_json',
]);

function markdownSections(value, purpose = 'content') {
  const redacted = redactEmbeddedDataUrls(text(value));
  const source = detailPrefix(redacted, 32_000);
  const out = [withMarkdownSource({ type: 'markdown', purpose, html: markdown.render(source) }, source)];
  if (redacted.length > 32_000) {
    out.push(notice('Display limited to 32,000 characters; see Raw references for the complete record.', purpose));
  }
  return out;
}

function additionalFields(row, event) {
  if (!object(row)) return null;
  if (event.layer === 'protocol' && !KNOWN_PROTOCOL_SUBTYPES.has(event.subtype) && event.kind !== 'reasoning') {
    return Object.keys(row).length ? row : null;
  }
  const rest = {};
  for (const [key, value] of Object.entries(row)) {
    if (!KNOWN_ENVELOPE_KEYS.has(key)) rest[key] = value;
  }
  return Object.keys(rest).length ? rest : null;
}

function tokenUsageSection(usage) {
  const labels = [
    ['input_tokens', 'Input tokens', true],
    ['cache_read_tokens', 'Cache read tokens', false],
    ['output_tokens', 'Output tokens', false],
  ];
  const items = [];
  for (const [field, label, primary] of labels) {
    const value = usage?.[field];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      items.push({ key: field, field, label, value, formatted: value.toLocaleString('en-US'), primary });
    }
  }
  return items.length ? { type: 'token_usage', purpose: 'content', title: 'Token usage', items } : null;
}

function validUserInputQuestions(args, facts) {
  if (!object(args) || !Array.isArray(args.questions) || !args.questions.length) return null;
  const answersSource = (() => {
    const raw = text(facts.resultContent).trim();
    if (!raw.startsWith('{') && !raw.startsWith('[')) return null;
    try { return JSON.parse(raw); } catch { return null; }
  })();
  const questions = [];
  for (let i = 0; i < Math.min(args.questions.length, 16); i += 1) {
    const q = args.questions[i];
    if (!object(q)) return null;
    const options = [];
    if (Array.isArray(q.options)) {
      for (const opt of q.options.slice(0, 32)) {
        if (typeof opt === 'string') {
          options.push({ label: display(opt), description: '', selected: false });
        } else if (object(opt) && typeof (opt.label ?? opt.title ?? opt.text) === 'string') {
          options.push({
            label: display(opt.label ?? opt.title ?? opt.text),
            description: display(opt.description ?? ''),
            selected: opt.selected === true,
          });
        } else return null;
      }
    }
    const id = display(q.id ?? `q-${i + 1}`);
    const answerValue = answersSource && object(answersSource) ? (answersSource[id] ?? answersSource[q.question]) : undefined;
    const answers = Array.isArray(answerValue)
      ? answerValue.filter((v) => typeof v === 'string').slice(0, 32).map(display)
      : (typeof answerValue === 'string' && answerValue ? [display(answerValue)] : []);
    questions.push({
      id,
      title: display(q.title ?? q.header ?? ''),
      prompt: display(q.question ?? q.prompt ?? ''),
      options,
      answers,
    });
  }
  return questions.length ? questions : null;
}

function extractCollaborationTargets(toolName, args, facts) {
  const targets = [];
  let truncated = false;
  const add = (value) => {
    const id = text(value).trim();
    if (!id || SANITIZER_MARKER_RE.test(id)) return;
    const boundedId = id.slice(0, 256);
    if (targets.includes(boundedId)) return;
    if (targets.length >= MAX_COLLABORATION_TARGETS) {
      truncated = true;
      return;
    }
    targets.push(boundedId);
  };
  if (toolName === 'send_message' && object(args)) {
    add(args.Recipient);
  } else if (toolName === 'manage_subagents' && object(args) && Array.isArray(args.ConversationIds)) {
    for (const item of args.ConversationIds) {
      if (typeof item === 'string' && SANITIZER_MARKER_RE.test(item.trim())) {
        truncated = true;
        continue;
      }
      add(item);
    }
  } else if (toolName === 'invoke_subagent') {
    if (object(facts.resultRecord)) {
      add(facts.resultRecord.conversation_id);
      add(facts.resultRecord.child_conversation_id);
      if (object(facts.resultRecord.result)) {
        add(facts.resultRecord.result.conversationId);
        add(facts.resultRecord.result.conversation_id);
      }
    }
    const content = text(facts.resultContent).trim();
    if (content.startsWith('{') && content.endsWith('}')) {
      try {
        const parsed = JSON.parse(content);
        if (object(parsed)) {
          add(parsed.conversationId);
          add(parsed.conversation_id);
        }
      } catch {
        // Never infer UUIDs from non-JSON prose.
      }
    }
  }
  return { targets, truncated };
}

function resolveCollaborationTargetLinks(index, session, targets, indexRevision = 0) {
  const revision = Number.isSafeInteger(indexRevision) && indexRevision >= 0 ? indexRevision : 0;
  return targets.map((label) => {
    const matches = (index?.sessions || []).filter((candidate) => candidate.sourceKind === SOURCE_KIND
      && (candidate.id === label || candidate.sourceSessionId === label));
    if (matches.length === 0) return { label, status: 'missing' };
    if (matches.length > 1) return { label, status: 'ambiguous' };
    const target = matches[0];
    const confirmed = target.id !== session.id
      && ((target.parentSessionId === session.id && !target.parentSessionInferred)
        || (session.parentSessionId === target.id && !session.parentSessionInferred));
    if (!confirmed) return { label, status: 'unconfirmed' };
    const displayName = typeof target.title === 'string' && target.title.trim()
      ? Array.from(target.title.trim()).slice(0, 160).join('')
      : '';
    return {
      label,
      status: 'resolved',
      ...(displayName ? { displayName } : {}),
      target: {
        sourceKind: SOURCE_KIND,
        repoRoot: index.repoRoot,
        indexRevision: revision,
        sessionId: target.id,
        layer: 'main',
      },
    };
  });
}

function eventRefsSection(title, items, locale) {
  if (!Array.isArray(items) || !items.length) return null;
  const shown = items.slice(0, 64).filter((item) => item && typeof item.id === 'string' && item.id)
    .map((item) => ({
      id: item.id,
      label: item.resultLine
        ? i18n.t(locale, 'antigravityDetail', item.resultSubtype === 'antigravity_tool_result' ? 'batchResult' : 'unpairedResult', { line: item.resultLine })
        : text(item.label) || item.id,
      kind: text(item.kind),
      status: text(item.status),
      layer: ['main', 'protocol', 'raw'].includes(item.layer) ? item.layer : 'protocol',
    }));
  if (!shown.length) return null;
  return {
    type: 'event_refs',
    purpose: 'traceability',
    title,
    items: shown,
    ...(items.length > shown.length ? { omittedCount: items.length - shown.length } : {}),
  };
}

function recordedError(error, locale) {
  return error ? i18n.t(locale, 'antigravityDetail', 'error', { error: display(error) }) : 'The recorded tool result reports failure.';
}

function appendResultFailure(sections, event, facts, locale) {
  if (!facts.hasPairedResult || event.status !== 'failed') return;
  sections.push(notice(recordedError(facts.error, locale), 'result', 'error'));
}

function appendPairedResultSections(sections, event, facts, locale) {
  if (facts.hasPairedResult) {
    if (facts.resultContent) {
      sections.push({ type: 'terminal', purpose: 'result', title: 'Recorded tool result', text: display(facts.resultContent) });
    } else if (!facts.error) {
      sections.push(notice('No text result was recorded.', 'result'));
    }
    appendResultFailure(sections, event, facts, locale);
  } else if (facts.pairing === 'uncorrelated_batch') {
    sections.push(notice('Multiple tool calls occurred without call IDs; matching results are linked in Inspector.', 'result'));
  } else if (facts.pairing === 'unpaired_results') {
    sections.push(notice('No unique match could be established for this call. See Inspector for linked records.', 'result'));
  } else {
    sections.push(notice('No unique completed result is recorded for this call.', 'result'));
  }
}

function toolSections(index, session, detail, event, facts, options) {
  const { locale } = options;
  const sections = detail.timelineSections;
  const appendResult = () => appendPairedResultSections(sections, event, facts, locale);
  const toolName = event.toolName;
  const args = object(facts.arguments) ? facts.arguments : {};

  if (toolName === 'run_command') {
    sections.push(code('Command', text(args.CommandLine), 'request', 'bash'));
    appendResult();
    detail.inspectorSections.push(json('Recorded tool arguments', facts.arguments ?? {}, 'request'));
    return;
  }

  if (READ_TOOLS.has(toolName)) {
    sections.push(kv('Requested file operation', [
      ['Tool', toolName],
      ['Path', args.Path ?? args.AbsolutePath ?? args.DirectoryPath ?? args.path],
      ['Start line', args.StartLine],
      ['End line', args.EndLine],
      ['Byte offset', args.ByteOffset],
    ], 'request'));
    if (facts.hasPairedResult && facts.resultContent) {
      const asCode = toolName === 'read_file' || toolName === 'view_file' || toolName === 'view_code_item';
      sections.push(asCode
        ? code('Recorded file content', facts.resultContent, 'result')
        : { type: 'terminal', purpose: 'result', title: 'Recorded tool result', text: display(facts.resultContent) });
      appendResultFailure(sections, event, facts, locale);
    } else {
      appendResult();
    }
    detail.inspectorSections.push(json('Recorded tool arguments', facts.arguments ?? {}, 'request'));
    if (event.touchedFiles?.length) {
      detail.inspectorSections.push({
        type: 'kv',
        purpose: 'context',
        title: 'Recorded paths',
        entries: event.touchedFiles.slice(0, 64).map((file) => ({ key: display(file), value: toolName, fact: 'touchedFile', recordedPath: file })),
      });
    }
    return;
  }

  if (PATCH_TOOLS.has(toolName)) {
    sections.push(kv('Requested file operation', [
      ['Tool', toolName],
      ['Path', toolName === 'write_to_file' ? args.TargetFile : args.Path ?? args.TargetFile ?? args.FilePath ?? args.path],
      ['Overwrite', args.Overwrite],
      ['Append', args.Append],
    ], 'request'));
    if (WRITE_TOOLS.has(toolName)) {
      const content = toolName === 'write_to_file' ? args.CodeContent : args.Content ?? args.CodeContent;
      sections.push(code('Requested file content', text(content), 'request'));
    } else {
      const edits = Array.isArray(args.Edits)
        ? args.Edits
        : (Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : [args]);
      for (const edit of edits.slice(0, 8)) {
        if (!object(edit)) continue;
        sections.push(
          code('Requested original text', text(edit.Target ?? edit.TargetContent ?? ''), 'request'),
          code('Requested replacement', text(edit.Replacement ?? edit.ReplacementContent ?? ''), 'request'),
        );
      }
      if (edits.length > 8) {
        sections.push(notice('Only the first eight edits are shown; see Raw references.', 'request'));
      }
    }
    appendResult();
    detail.inspectorSections.push(json('Recorded tool arguments', facts.arguments ?? {}, 'request'));
    return;
  }

  if (toolName === 'update_steps') {
    if (Array.isArray(args.steps) && args.steps.every((item) => object(item) && typeof (item.title ?? item.step ?? item.content) === 'string')) {
      sections.push({
        type: 'plan_update',
        purpose: 'content',
        title: 'Updated steps',
        steps: args.steps.slice(0, 64).map((item) => ({
          step: display(item.title ?? item.step ?? item.content),
          status: text(item.status) || 'unknown',
        })),
      });
      if (args.steps.length > 64) {
        detail.inspectorSections.push(notice('Only the first 64 steps are shown; see Raw references.', 'context'));
      }
    } else {
      sections.push(json('Recorded arguments', facts.arguments ?? {}, 'request'));
    }
    if (facts.hasPairedResult) appendResult();
    detail.inspectorSections.push(json('Recorded tool arguments', facts.arguments ?? {}, 'request'));
    return;
  }

  if (toolName === 'exit_plan_mode') {
    if (text(args.plan)) sections.push(...markdownSections(args.plan, 'content'));
    else sections.push(json('Recorded arguments', facts.arguments ?? {}, 'request'));
    if (facts.hasPairedResult) appendResult();
    detail.inspectorSections.push(json('Recorded tool arguments', facts.arguments ?? {}, 'request'));
    return;
  }

  if (WEB_TOOLS.has(toolName)) {
    sections.push(kv('Web request', [
      ['Tool', toolName],
      ['Query', args.query],
      ['Domain', args.domain],
      ['URL', args.Url ?? args.url],
    ], 'request'));
    appendResult();
    detail.inspectorSections.push(json('Recorded tool arguments', facts.arguments ?? {}, 'request'));
    if (facts.hasPairedResult) {
      detail.inspectorSections.push(kv('Recorded result metadata', [
        ['Status', event.status],
        ['Exit code', event.outputStats?.exitCode],
        ['Error', facts.error],
      ], 'result'));
    }
    return;
  }

  if (COLLABORATION_TOOLS.has(toolName)) {
    const { targets, truncated: targetsTruncated } = extractCollaborationTargets(toolName, args, facts);
    const targetLinks = resolveCollaborationTargetLinks(index, session, targets, options.indexRevision || 0);
    const messageText = detailPrefix(redactEmbeddedDataUrls(text(args.Message ?? args.Prompt ?? args.Brief ?? args.brief ?? args.message ?? args.prompt)), 32_000);
    const resultText = detailPrefix(redactEmbeddedDataUrls(text(facts.resultContent)), 32_000);
    const fields = [
      ['Tool', toolName],
      ['Action', args.Action ?? args.action],
      ['Recipient', args.Recipient],
      ['Name', args.Name ?? args.name],
      ['Role', args.Role],
      ['Model', args.Model ?? args.model],
      ['Workspace', args.Workspace ?? args.workspace],
      ['Fork', args.Fork ?? args.fork],
    ].filter(([, v]) => v !== undefined && v !== '').map(([key, value]) => ({
      key,
      value: ['string', 'number', 'boolean'].includes(typeof value) ? display(String(value)) : '[structured value; see Raw references]',
    }));
    sections.push({
      type: 'collaboration',
      purpose: 'request',
      title: 'Agent coordination',
      action: display(text(args.Action ?? args.action) || toolName),
      targets,
      fields,
      statuses: [],
      targetLinks,
      ...(messageText ? { messageHtml: markdown.render(messageText) } : {}),
      ...(resultText ? { resultHtml: markdown.render(resultText) } : {}),
    });
    appendResultFailure(sections, event, facts, locale);
    if (targetLinks.length) {
      detail.inspectorSections.push({
        type: 'collaboration',
        purpose: 'traceability',
        targets,
        fields: [],
        statuses: [],
        targetLinks,
      });
    }
    if (targetsTruncated) {
      detail.inspectorSections.push(notice(i18n.t(locale, 'antigravityDetail', 'targetsLimited', { count: MAX_COLLABORATION_TARGETS })));
    }
    detail.inspectorSections.push(json('Recorded tool arguments', facts.arguments ?? {}, 'request'));
    return;
  }

  if (toolName === 'ask_question') {
    const questions = validUserInputQuestions(args, facts);
    if (questions) {
      sections.push({ type: 'user_input', purpose: 'request', title: 'Question', questions });
      if (facts.hasPairedResult) appendResult();
    } else {
      sections.push(json('Recorded arguments', facts.arguments ?? {}, 'request'));
      appendResult();
    }
    detail.inspectorSections.push(json('Recorded tool arguments', facts.arguments ?? {}, 'request'));
    return;
  }

  sections.push(json('Recorded arguments', facts.arguments ?? {}, 'request'));
  appendResult();
  detail.inspectorSections.push(json('Recorded tool arguments', facts.arguments ?? {}, 'request'));
}

async function buildAntigravityEventDetail(index, session, eventId, layer = 'main', options = {}) {
  const { locale } = options;
  const snapshot = await require('./antigravity').snapshotForSession(index, session, options.signal);
  if (layer === 'raw') {
    const raw = session.rawEvents.find((item) => item.rawId === eventId);
    if (!raw) return null;
    const line = snapshot.lines[raw.line - 1];
    const title = i18n.sectionTitle('Physical Antigravity JSONL record', locale);
    let parsed;
    try { parsed = JSON.parse(line); } catch { /* Exact malformed evidence remains readable. */ }
    return {
      id: raw.rawId,
      schemaVersion: CANONICAL_SCHEMA_VERSION,
      sourceKind: SOURCE_KIND,
      kind: raw.payloadType,
      subtype: raw.role || '',
      layer,
      title: i18n.rawRecordLabel(raw.payloadType, locale),
      sourceLocator: raw.sourceLocator,
      meta: { source: raw.source },
      rawRefs: [antigravityRawRef(raw)],
      timelineSections: parsed === undefined
        ? [code(title, line, 'content')]
        : [{ type: 'raw_json', purpose: 'fallback', title, expanded: true, value: safe(parsed) }],
      inspectorSections: [],
    };
  }

  const event = session.logicalEvents.find((item) => item.id === eventId && item.layer === layer);
  if (!event) return null;
  const facts = event.antigravity || {};
  const raws = event.rawRefs.map((ref) => session.rawEvents.find((raw) => raw.rawId === ref.rawId)).filter(Boolean);
  const first = raws[0]?.parsed || {};
  const detail = {
    id: event.id,
    schemaVersion: event.schemaVersion,
    sourceKind: SOURCE_KIND,
    kind: event.kind,
    subtype: event.subtype,
    layer,
    title: event.toolName || i18n.logicalEventLabel(event, locale),
    sourceLocator: event.sourceLocator,
    meta: { source: event.source },
    rawRefs: event.rawRefs,
    timelineSections: [],
    inspectorSections: [],
  };

  if (event.kind === 'reasoning' && !event.hasReadableReasoning) {
    // Empty-reasoning contract: never leak sibling content, signatures, or full parsed record.
    detail.timelineSections.push(notice('No readable reasoning text was recorded.'));
    detail.inspectorSections.push(kv('Recorded context', [
      ['Step index', facts.stepIndex],
    ], 'context'));
    return localizeDetail(detail, locale);
  }

  if (event.toolName) {
    toolSections(index, session, detail, event, facts, options);
  } else if (event.subtype === 'antigravity_usage') {
    const usageSection = tokenUsageSection(facts.usage);
    if (usageSection) detail.timelineSections.push(usageSection);
    else detail.timelineSections.push(json('Recorded model usage', facts.usage ?? {}, 'content'));
  } else if (event.subtype === 'antigravity_tool_result' || event.subtype === 'antigravity_unpaired_tool_result') {
    if (text(facts.resultContent)) {
      detail.timelineSections.push({ type: 'terminal', purpose: 'result', title: 'Recorded tool result', text: display(facts.resultContent) });
    } else if (facts.resultContent !== undefined && facts.resultContent !== '') {
      detail.timelineSections.push(json('Recorded tool result', facts.resultContent, 'result'));
    } else if (!facts.error) {
      detail.timelineSections.push(notice('No text result was recorded.', 'result'));
    }
    if (event.status === 'failed') {
      detail.timelineSections.push(notice(recordedError(facts.error, locale), 'result', 'error'));
    }
  } else if (event.subtype === 'antigravity_compact_transcript') {
    detail.timelineSections.push(notice(text(facts.text) || event.preview, 'context'));
  } else if (event.subtype === 'malformed_json') {
    detail.timelineSections.push(notice('Malformed JSON record; inspect the exact physical line in Raw.', 'context', 'error'));
  } else if (event.subtype === 'antigravity_invalid_tool_call' && Number.isInteger(facts.callIndex)) {
    detail.timelineSections.push(...markdownSections(i18n.t(locale, 'antigravityDetail', 'invalidCall', { index: facts.callIndex })));
  } else if (layer === 'main' || text(facts.text)) {
    const body = text(facts.text) || event.preview;
    detail.timelineSections.push(...markdownSections(facts.generatedText ? i18n.sectionTitle(body, locale) : body, 'content'));
    // A failed system message keeps its own text; show the separately recorded error once.
    if (event.subtype === 'antigravity_system_message' && facts.error && facts.error !== facts.text) {
      detail.timelineSections.push(notice(recordedError(facts.error, locale), 'content', 'error'));
    }
  } else {
    detail.timelineSections.push(json('Recorded Antigravity event', first, 'content'));
  }

  if (facts.inputScope === 'subagent') {
    detail.inspectorSections.push(notice('This is recorded subagent input; its user role does not establish human authorship.'));
  }
  if (Array.isArray(facts.truncatedFields) && facts.truncatedFields.length) {
    detail.inspectorSections.push(notice(i18n.t(locale, 'antigravityDetail', 'truncated', { fields: facts.truncatedFields.join(', ') })));
  }
  if (Array.isArray(facts.resultTruncatedFields) && facts.resultTruncatedFields.length) {
    detail.inspectorSections.push(notice(i18n.t(locale, 'antigravityDetail', 'resultTruncated', { fields: facts.resultTruncatedFields.join(', ') })));
  }
  if (Array.isArray(facts.decodedArgKeys) && facts.decodedArgKeys.length) {
    detail.inspectorSections.push(notice(i18n.t(locale, 'antigravityDetail', 'decoded', { fields: facts.decodedArgKeys.join(', ') })));
  }
  const refsSection = eventRefsSection(
    event.layer === 'protocol' ? 'Related tool calls' : 'Recorded batch tool results',
    facts.relatedEventIds,
    locale,
  );
  if (refsSection) detail.inspectorSections.push(refsSection);

  detail.inspectorSections.push(kv('Recorded context', [
    ['Status', event.status],
    ['Pairing', facts.pairing],
    ['Exit code', event.outputStats?.exitCode],
    ['Step index', facts.stepIndex],
    ['Source', first.source],
    ['Model', facts.model || first.model],
    ['Result status', facts.resultStatus],
    ['Parent session', session.parentSessionId],
  ], 'context'));

  for (const raw of raws) {
    const extra = additionalFields(raw.parsed, event);
    if (extra) {
      detail.inspectorSections.push({
        type: 'raw_json',
        purpose: 'fallback',
        title: 'Additional recorded fields',
        expanded: false,
        value: safe(extra),
      });
    }
  }
  return localizeDetail(detail, locale);
}

function localizeDetail(detail, locale) {
  // Section headings and notices belong to the adapter. Recorded bodies and
  // tool names stay verbatim, even if their text matches a catalog entry.
  const localize = (section) => i18n.localizeSection(section, locale);
  detail.timelineSections = detail.timelineSections.map(localize);
  detail.inspectorSections = detail.inspectorSections.map(localize);
  return detail;
}

module.exports = { buildAntigravityEventDetail };
