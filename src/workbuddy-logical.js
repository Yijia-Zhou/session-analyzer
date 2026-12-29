'use strict';

const { CANONICAL_SCHEMA_VERSION } = require('./shared/canonical-schema');
const { createEmptyMaterializedPresentationIndexes, INDEXED_SESSION_COUNT_FIELDS } = require('./canonical-contract');
const { sanitizeLogicalDetailValue, redactEmbeddedDataUrls } = require('./shared/logical-detail-sanitizer');
const { createResourceSearch, projectEncodedResourceField } = require('./search-json');
const { fsPathApi, sameRecordedPath } = require('./shared/fs-path');
const string = (value) => typeof value === 'string' ? value : '';
const object = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const safe = (value) => sanitizeLogicalDetailValue(value, { maxDepth: 24, maxNodes: 2000, maxArrayItems: 128, maxObjectEntries: 128 });
const search = createResourceSearch({ opaqueTypes: new Set(['image', 'input_image', 'output_image', 'input_file', 'audio']),
  excludedKeys: new Set(['signature', 'thinkingSignature', 'encrypted_content', 'base64', '_meta', '__codebuddyLocal']),
  redactString: redactEmbeddedDataUrls });
const preview = (value) => redactEmbeddedDataUrls(string(value)).trim().slice(0, 240);
const identityPart = (value) => string(value).replace(/[^a-zA-Z0-9_-]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
const sessionIdentity = (sourceFile) => `workbuddy:${identityPart(sourceFile)}`;
const TASK_TERMINAL_FIELDS = /^<task-notification>\r?\n<task-id>([A-Za-z0-9_-]{1,128})<\/task-id>\r?\n<tool-use-id>([A-Za-z0-9_-]{1,256})<\/tool-use-id>\r?\n<status>([a-z]+)<\/status>\r?\n<summary>([\s\S]*?)<\/summary>\r?\n<\/task-notification>\r?\n\r?\n/;
const TASK_TERMINAL_STATUS = new Map([['completed', 'success'], ['failed', 'failed']]);
function iso(value) { if (!['string', 'number'].includes(typeof value)) return ''; const date = new Date(value); return Number.isNaN(date.getTime()) ? '' : date.toISOString(); }
function textOf(value, types = ['input_text', 'output_text', 'text']) {
  if (typeof value === 'string') return value;
  const blocks = Array.isArray(value) ? value : object(value) ? [value] : [];
  return blocks.filter((block) => object(block) && types.includes(block.type) && typeof block.text === 'string').map((block) => block.text).join('\n');
}
function imageReferences(record) {
  if (!Array.isArray(record.content)) return [];
  return record.content.filter((block) => object(block) && block.type === 'image_blob_ref'
    && string(block.blob_id).trim() && /^image\/[a-z0-9.+-]+$/i.test(string(block.mime)));
}
function promptEnvelope(text) {
  let rest = text; const contexts = [];
  // Scan consecutive wrappers without a repeated wildcard regexp: failed
  // matches on many reminders must not cause exponential backtracking.
  while (/^<system-reminder\b[^>]*>/.test(rest)) {
    const end = rest.indexOf('</system-reminder>');
    if (end < 0) return null;
    contexts.push(rest.slice(0, end + '</system-reminder>'.length));
    rest = rest.slice(end + '</system-reminder>'.length).trimStart();
  }
  const query = contexts.length ? rest.match(/^<user_query>([\s\S]*)<\/user_query>\s*$/)?.[1] : undefined;
  return query === undefined ? null : { query, contexts };
}
const inputTextBlock = (block) => object(block) && ['input_text', 'text'].includes(block.type) && typeof block.text === 'string';

const TEXT_QUOTE_OPEN = /<message_quote type="text"(?: source_message_id="[A-Za-z0-9_.:-]{1,256}")?>\n<original_text><!\[CDATA\[/y;
const TEXT_QUOTE_CLOSE = ']]></original_text>\n</message_quote>';
const SPLIT_CDATA = ']]]]><![CDATA[>';

function desktopTextQuotes(query, imageInput) {
  const quotes = []; let offset = 0;
  while (query.startsWith('<message_quote', offset)) {
    TEXT_QUOTE_OPEN.lastIndex = offset;
    if (!TEXT_QUOTE_OPEN.test(query)) return null;
    const start = TEXT_QUOTE_OPEN.lastIndex;
    let end = query.indexOf(']]>', start);
    // The desktop splits a literal CDATA terminator across two CDATA sections.
    while (end >= start + 2 && query.startsWith(SPLIT_CDATA, end - 2)) {
      end = query.indexOf(']]>', end - 2 + SPLIT_CDATA.length);
    }
    if (end < 0 || !query.startsWith(TEXT_QUOTE_CLOSE, end)) return null;
    const quote = query.slice(start, end).replaceAll(SPLIT_CDATA, ']]>');
    if (!quote.trim()) return null;
    quotes.push(quote);
    offset = end + TEXT_QUOTE_CLOSE.length;
    if (query[offset] === '\n') offset++;
    else if (offset < query.length && !(imageInput && query.startsWith('@image#', offset))) return null;
  }
  const text = query.slice(offset);
  return quotes.length && !/<\/?message_quote\b/i.test(text) ? { text, quotes } : null;
}

function desktopTextPrompt(record, sessionId, envelope) {
  const data = record.providerData;
  if (!envelope || record.content[0].type !== 'input_text' || record.sessionId !== sessionId
    || data?.agent !== 'cli' || typeof data.startsNewUserRequest !== 'boolean'
    || !string(data.conversationRequestId).trim()) return null;
  // The desktop writer puts at most one user-context before additional-data,
  // then joins the reminders and the original query with LF.
  const { contexts, query } = envelope;
  const quotation = desktopTextQuotes(query, record.content.length > 1);
  const text = quotation?.text ?? query;
  const roles = contexts.length === 1 ? ['additional-data'] : ['user-context', 'additional-data'];
  if (contexts.length !== roles.length || !query.trim() || /<\/?(?:system-reminder|user_query)\b/i.test(text)) return null;
  const close = '\n</system-reminder>';
  for (const [index, context] of contexts.entries()) {
    const open = `<system-reminder data-role="${roles[index]}">\n`;
    if (!context.startsWith(open) || !context.endsWith(close)
      || /<\/?(?:system-reminder|user_query|attached_files)\b/i.test(context.slice(open.length, -close.length))) return null;
  }
  return record.content[0].text.startsWith(contexts.join('\n') + '\n<user_query>')
    ? { contexts, query: text, quotes: quotation?.quotes } : null;
}

function nativeImageText(record, images, sessionId) {
  // Require the complete observed text + (image, absolute-path text) sequence.
  // Extra prose blocks or unknown content cannot establish this envelope.
  if (record.content.length !== 1 + 2 * images.length || !inputTextBlock(record.content[0])) return null;
  const envelope = promptEnvelope(record.content[0].text);
  if (!envelope) return null;
  const prompt = desktopTextPrompt(record, sessionId, envelope);
  let query = prompt?.query ?? envelope.query;
  for (const [n, image] of images.entries()) {
    const localPath = record.content[2 + 2 * n];
    const name = string(image.original_filename);
    if (record.content[1 + 2 * n] !== image || !name.trim() || /["\r\n]/.test(name)
      || !inputTextBlock(localPath)
      || !/^<image_local_path>(?:[a-z]:[\\/]|\/)[^<>\r\n]+<\/image_local_path>\s*$/i.test(localPath.text)) return null;
    query = query.trimStart();
    const prefix = `@image#${n + 1}:`;
    const marker = [`${prefix}"${name}"`, `${prefix}${name}`].find((value) => query.startsWith(value)
      && (query.length === value.length || /\s/.test(query[value.length])));
    if (!marker) return null;
    query = query.slice(marker.length);
  }
  // Only the verified leading markers are removed. User query text, including
  // literal markup, is retained. Clipboard and blob paths need not be equal.
  return { text: query.trim(), quotes: prompt?.quotes, unmodeled: [] };
}
function imageMessage(record, images, sessionId) {
  const native = nativeImageText(record, images, sessionId);
  if (native) return native;
  const texts = []; const unmodeled = [];
  const imageSet = new Set(images);
  for (const [index, block] of record.content.entries()) {
    if (imageSet.has(block)) continue;
    if (!inputTextBlock(block)) {
      unmodeled.push(index); continue;
    }
    const text = block.text;
    if (text.trim()) texts.push(text);
  }
  return { text: texts.join('\n\n'), unmodeled };
}
function fileReferenceMessage(envelope) {
  if (!envelope) return null;
  const contexts = envelope.contexts.filter((value) => /^<system-reminder data-role="additional-data">/.test(value));
  const matches = contexts.flatMap((value) => [...value.matchAll(/<attached_files>([\s\S]*?)<\/attached_files>/g)]);
  if (matches.length !== 1) return null;
  const files = [];
  for (const line of matches[0][1].trim().split(/\r?\n/)) {
    const match = line.trim().match(/^<file path="([^"<>\r\n]+)" \/>$/);
    if (!match || /&(?!amp;|quot;|apos;|lt;|gt;)/.test(match[1])) return null;
    const entities = { '&amp;': '&', '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>' };
    const file = match[1].replace(/&(amp|quot|apos|lt|gt);/g, (value) => entities[value]);
    files.push(file);
  }
  if (!files.length) return null;
  let query = envelope.query.trimStart();
  for (const file of files) {
    const marker = query.match(/^@"([^"\r\n]+)"(?=\s|$)/);
    if (!marker || !sameRecordedPath(marker[1], file)) return null;
    query = query.slice(marker[0].length).trimStart();
  }
  return { text: query.trim(), files };
}
function classifyMessage(record) {
  const fallback = { kind: 'protocol', startsTurn: false, titleEligible: false };
  const internal = { ...fallback, subtype: 'workbuddy_internal_message' };
  if (record.type !== 'message' || !['user', 'assistant'].includes(record.role)) return fallback;
  if (!string(record.id) || (record.parentId !== undefined && typeof record.parentId !== 'string')) return fallback;
  if (record.providerData !== undefined && !object(record.providerData)) return fallback;
  const data = record.providerData || {};
  // These are persisted identity discriminators from the pinned producer's
  // InputItemUtils and classifyUserMessageMarkers. Unknown discriminator
  // values stay Protocol; unrelated extension metadata does not imply identity.
  const booleans = ['isMeta', 'isCompactInternal', 'isCompacted', 'isSummary', 'isPtlRecovery', 'isMediaBodyRecovery', 'isPtlRetryMarker'];
  if (record.role === 'user') booleans.push('skipRun', 'isAdditionalData', 'startsNewUserRequest', '__codebuddyAttachedContext', 'backgroundTaskNotification');
  if (booleans.some((key) => data[key] !== undefined && typeof data[key] !== 'boolean')
    || (data.compactType !== undefined && typeof data.compactType !== 'string')
    || (data.agent !== undefined && typeof data.agent !== 'string')) return fallback;
  if (record.role === 'user') {
    if ((data.__codebuddyInitiator !== undefined && !['user', 'agent'].includes(data.__codebuddyInitiator))
      || (data.__codebuddyInteractionType !== undefined && !['prompt', 'schedule', 'notification', 'teammate'].includes(data.__codebuddyInteractionType))) return fallback;
    // Explicit runtime markers win even over startsNewUserRequest / initiator.
    // Scheduled prompts can be external to a run without being human input.
    if (data.teammateMessage !== undefined || data.scheduledTaskTrigger !== undefined || data.backgroundTaskNotification === true
      || data.goalScopeId !== undefined || data.goalStatus !== undefined
      || data.__codebuddyInitiator === 'agent'
      || ['schedule', 'notification', 'teammate'].includes(data.__codebuddyInteractionType)) return internal;
  }
  if (data.isPtlRecovery === true || data.isMediaBodyRecovery === true || data.isPtlRetryMarker === true) return internal;
  if (data.isSummary === true && data.isCompacted === true) return { ...fallback, kind: 'compaction' };
  if (record.role === 'user' && (data.skipRun === true || data.isAdditionalData === true || data.__codebuddyAttachedContext === true)) return internal;
  if (data.isCompactInternal === true || data.isCompacted === true || data.isSummary === true
    || data.compactType !== undefined || data.agent === 'compact') return internal;
  if (data.isMeta === true && !(record.role === 'user' && data.startsNewUserRequest === true)) return { ...fallback, subtype: 'workbuddy_meta_message' };
  const user = record.role === 'user';
  // Unsupported content remains Protocol/Raw and cannot manufacture a turn.
  // Validated native image references also establish supported content.
  if (user && typeof record.content !== 'string' && !(Array.isArray(record.content)
    && record.content.some((block) => object(block) && ['input_text', 'text'].includes(block.type) && typeof block.text === 'string'))
    && !imageReferences(record).length) return fallback;
  // Queued/steer input remains a user message. startsNewUserRequest controls
  // the turn boundary independently. A meta+new-request prompt is accepted as
  // external input here, without claiming that its author is proven human.
  return { kind: `${record.role}_message`, startsTurn: user && data.startsNewUserRequest !== false, titleEligible: user };
}
function workbuddyRawRef(raw) { return { file: raw.source.file, line: raw.source.line, rawId: raw.rawId, sourceLocator: raw.sourceLocator,
  sourceRecordType: raw.recordType, sourceEventType: raw.payloadType }; }
function eventFor(session, raw, suffix, fields) {
  const rawRefs = fields.rawRefs || [workbuddyRawRef(raw)];
  const provider = raw.parsed?.providerData;
  if (fields.kind === 'user_message' && session.parentSessionId) {
    fields = { ...fields, label: 'Subagent input', workbuddy: { ...fields.workbuddy, inputScope: 'subagent' } };
  }
  fields = { ...fields, workbuddy: { model: string(provider?.model), requestId: string(provider?.conversationRequestId),
    ...(object(provider?.error) ? { error: safe(provider.error) } : {}), ...fields.workbuddy } };
  return { id: `${session.id}:event:${raw.line}:${suffix}`, schemaVersion: CANONICAL_SCHEMA_VERSION, sourceKind: 'workbuddy',
    timestamp: raw.timestamp, turnId: raw.turnId, kind: 'event', subtype: '', layer: 'main', role: '', label: '', preview: '', searchText: '',
    severity: 'normal', status: '', toolName: '', touchedFiles: [], outputStats: {}, tokenUsage: [], usageLimits: [], channels: [], tags: [],
    hasLongOutput: (fields.searchText || '').length > 1600, hasReadableReasoning: false, ...fields,
    preview: preview(fields.preview), rawRefs, source: rawRefs[0], sourceLocator: rawRefs[0].sourceLocator };
}
function protocol(session, raw, subtype = raw.payloadType, label = raw.preview) {
  return eventFor(session, raw, subtype, { kind: 'protocol', layer: 'protocol', subtype, role: raw.role, preview: label,
    searchText: raw.searchText, workbuddy: { text: label } });
}
function argumentsFor(row) {
  // Native function_call arguments are a JSON string. Invalid strings stay
  // readable evidence, but must never acquire shell/edit/file semantics.
  if (typeof row.arguments !== 'string') return null;
  try { const value = JSON.parse(row.arguments); return object(value) ? value : null; } catch { return null; }
}
function nativeTool(row, args) {
  if (!args) return { activity: '', command: '', paths: [] };
  const name = row.name;
  if (['Bash', 'PowerShell'].includes(name) && typeof args.command === 'string') return { activity: 'command', command: args.command, paths: [] };
  const activities = new Map([['Read', 'read'], ['Write', 'write'], ['Edit', 'edit'], ['MultiEdit', 'edit']]);
  const activity = activities.get(name);
  if (activity && typeof args.file_path === 'string') return { activity, command: '', paths: [args.file_path] };
  if ((name === 'TodoWrite' && Array.isArray(args.newTodos)) || ['TaskCreate', 'TaskUpdate', 'TaskList', 'EnterPlanMode', 'ExitPlanMode'].includes(name)) return { activity: 'plan', command: '', paths: [] };
  if (['CreateGoal', 'GetGoal', 'UpdateGoal'].includes(name)) return { activity: 'goal', command: '', paths: [] };
  if (['Agent', 'SendMessage', 'TeamCreate', 'TeamDelete'].includes(name)) return { activity: 'coordination', command: '', paths: [] };
  return { activity: '', command: '', paths: [] };
}

function backgroundLaunch(call, result, args, sessionId) {
  const receipt = result?.providerData?.toolResult;
  if (call.name !== 'Bash' || !string(args?.command).trim() || call.sessionId !== sessionId
      || result?.sessionId !== sessionId || result.status !== 'completed' || receipt?.rawResponse !== undefined
      || !/^[A-Za-z0-9_-]{1,128}$/.test(string(receipt?.terminalId))
      || receipt.renderer?.type !== 'text' || receipt.renderer.value !== '🔄 Command moved to background.') return null;
  // terminalId identifies the terminal. The writer reports the separate task
  // identity on a dedicated receipt line, including for automatic backgrounding.
  const content = string(receipt.content);
  const taskIds = content.length <= 65536 && content === textOf(result.output)
    ? [...content.matchAll(/^Status: Running in background with task_id: ([A-Za-z0-9_-]{1,128})\r?$/gm)] : [];
  return { terminalId: receipt.terminalId, taskId: taskIds.length === 1 ? taskIds[0][1] : '' };
}

function backgroundNotification(row, sessionId, messageClass) {
  if (row?.type !== 'message' || row.role !== 'user' || row.sessionId !== sessionId) return null;
  const data = row.providerData;
  const block = Array.isArray(row.content) && row.content.length === 1 ? row.content[0] : null;
  if (data?.isMeta !== true || data.startsNewUserRequest === true || block?.type !== 'input_text'
      || typeof block.text !== 'string' || block.text.length > 65536) return null;
  const { backgroundTaskNotification, __codebuddyInteractionType, ...otherMarkers } = data;
  // The two notification markers must account for this runtime classification.
  // Other independently classifiable runtime evidence can contradict the notice.
  const marked = messageClass.subtype === 'workbuddy_internal_message'
    && backgroundTaskNotification === true && __codebuddyInteractionType === 'notification'
    && classifyMessage({ ...row, providerData: otherMarkers }).subtype === 'workbuddy_meta_message';
  const legacy = messageClass.subtype === 'workbuddy_meta_message'
    && backgroundTaskNotification === undefined && __codebuddyInteractionType === undefined;
  if (!marked && !legacy) return null;
  const match = TASK_TERMINAL_FIELDS.exec(block.text);
  if (!match) return null;
  const [, taskId, callId, status, summary] = match;
  const footer = block.text.slice(match[0].length).trimEnd().split(/\r?\n/);
  if (footer.length !== 2 || !footer[0].startsWith(`Use the TaskOutput tool with task_id="${taskId}" to retrieve unread output`)
      || !footer[1].startsWith('[SYSTEM NOTIFICATION - NOT USER INPUT] This is an automated background-task event,')) return null;
  return { taskId, callId, status, summary: summary.trim() };
}

function recordedChildSession(call, result, sourceFile, sessionId) {
  if (call.name !== 'Agent' || call.sessionId !== sessionId || result?.sessionId !== sessionId
      || result.status !== 'completed' || sourceFile.split('/').length !== 2) return '';
  const child = result.providerData?.toolResult?.subAgent;
  const descriptor = child?.descriptor;
  if (!/^agent-[A-Za-z0-9_-]{1,256}$/.test(string(child?.sessionId))
      || descriptor?.version !== 1 || descriptor.mode !== 'attached' || descriptor.status !== 'completed'
      || descriptor.sessionId !== child.sessionId || descriptor.parentSessionId !== sessionId
      || descriptor.parentToolCallId !== call.callId) return '';
  return sessionIdentity(`${sourceFile.slice(0, -'.jsonl'.length)}/subagents/${child.sessionId}.jsonl`);
}

function makeSession(document, sourceFile, desktopOrigin) {
  const session = { id: sessionIdentity(sourceFile), sourceKind: 'workbuddy', sourceSessionId: document.id,
    sourceDerivedId: '', sourceClientVersion: '', projectAssociation: document.cwd, sourceFile, title: '', agentNickname: '',
    primarySessionMetaKind: '', derivedRunId: '', startedAt: '', updatedAt: '', bytes: document.acceptedBytes, lineCount: document.lines.length,
    cwdSet: [...new Set(document.rows.map((row) => string(row.parsed?.cwd)).filter(Boolean))], counts: {}, rawEventCount: 0, logicalEventCount: 0,
    parentSessionId: '', forkedFromSessionId: '', forkStorageMode: '', forkedAt: '', forkPointUuid: '', forkContinuationState: '',
    supersededBySessionId: '', supersededAt: '', supersededReason: '', parentSessionInferred: false, forkEvidence: null, inheritedContext: null,
    summary: { topTools: [], failedCommandCount: 0, patchedFiles: [], protocolCount: 0 }, rawEvents: [], logicalEvents: [], analysis: null,
    presentationIndexes: createEmptyMaterializedPresentationIndexes() };
  const location = sourceFile.split('/');
  if (location.length === 4 && location[2] === 'subagents') {
    session.primarySessionMetaKind = 'subagent';
    session.parentSessionId = sessionIdentity(`${location[0]}/${location[1]}.jsonl`);
  }
  const messageClasses = document.rows.map(({ parsed }) => classifyMessage(object(parsed) ? parsed : {}));
  // Desktop automation is corroborated by copied SQLite session/run facts,
  // never by the text of automation instructions. Only the initial input is
  // automatic; subsequent accepted user messages keep their recorded identity.
  const initialInput = desktopOrigin ? document.rows.findIndex(({ parsed }) => parsed?.type === 'message' && parsed.role === 'user') : -1;
  const recordedSessionId = initialInput >= 0 ? document.rows[initialInput].parsed.sessionId : undefined;
  if (initialInput >= 0 && messageClasses[initialInput].kind === 'user_message'
    && (recordedSessionId === undefined || recordedSessionId === document.id)) {
    messageClasses[initialInput] = { kind: 'protocol', subtype: 'workbuddy_scheduled_input', startsTurn: false, titleEligible: false };
  }
  let turnId = '';
  session.rawEvents = document.rows.map((row, index) => {
    const record = object(row.parsed) ? row.parsed : {};
    if (messageClasses[index].startsTurn) turnId = record.id;
    if (record.type === 'resend-fork-notice') turnId = '';
    const source = { file: sourceFile, line: row.line }; const sourceLocator = { type: 'jsonl_line', ...source };
    const searchable = record.type === 'function_call' ? projectEncodedResourceField(record, 'arguments') : record;
    const text = row.parseError ? 'Malformed JSON record (content available in Raw)' : search(searchable);
    const messageText = textOf(record.content);
    return { rawId: `${session.id}:raw:${row.line}`, sessionId: session.id, sourceKind: 'workbuddy', sourceSessionId: document.id,
      source, sourceLocator, line: row.line, rawIndex: row.line, timestamp: iso(record.timestamp), recordType: row.parseError ? 'malformed' : string(record.type) || 'unknown',
      payloadType: row.parseError ? 'malformed_json' : string(record.type) || 'unknown', role: string(record.role) || (['reasoning', 'function_call'].includes(record.type) ? 'assistant' : record.type === 'function_call_result' ? 'tool' : ''), turnId,
      callId: string(record.callId), toolName: string(record.name), preview: preview(messageText || text), messageText: safe(messageText), searchText: text,
      parsed: safe(row.parsed), parseError: row.parseError, touchedFiles: [] };
  });
  session.startedAt = session.rawEvents.find((raw) => raw.timestamp)?.timestamp || '';
  session.updatedAt = session.rawEvents.findLast((raw) => raw.timestamp)?.timestamp || '';
  if (session.rawEvents.length) {
    const archival = protocol(session, session.rawEvents[0], 'workbuddy_recorded_history', 'Recorded physical history; earlier resend/rewind branches remain visible.');
    archival.searchText = '';
    session.logicalEvents.push(archival);
  }
  const calls = new Map(); const results = new Map();
  for (let i = 0; i < document.rows.length; i++) {
    const row = document.rows[i].parsed;
    if (!object(row) || !string(row.callId)) continue;
    const map = row.type === 'function_call' ? calls : row.type === 'function_call_result' ? results : null;
    if (map) { const list = map.get(row.callId) || []; list.push(i); map.set(row.callId, list); }
  }
  const consumed = new Set();
  const ids = new Map(); const segments = []; const taskNotices = new Map(); let segment = 0;
  for (let n = 0; n < document.rows.length; n++) {
    const entry = document.rows[n].parsed;
    if (entry?.type === 'resend-fork-notice') segment++;
    segments.push(segment);
    if (string(entry?.id)) { const positions = ids.get(entry.id) || []; positions.push(n); ids.set(entry.id, positions); }
    const notification = backgroundNotification(entry, document.id, messageClasses[n]);
    if (notification) {
      const matches = taskNotices.get(notification.callId) || [];
      matches.push({ ...notification, rowIndex: n });
      taskNotices.set(notification.callId, matches);
    }
  }
  function ancestorOf(callIndex, resultIndex) {
    const call = document.rows[callIndex].parsed; let position = resultIndex; const visited = new Set();
    while (position > callIndex && !visited.has(position)) {
      visited.add(position); const parent = document.rows[position].parsed?.parentId;
      if (!string(parent)) return false;
      if (parent === call.id) return true;
      const earlier = (ids.get(parent) || []).filter((n) => n < position);
      // Native duplicate-id response groups are contiguous. A reused identity
      // in separate groups cannot prove a unique historical ancestor.
      if (!earlier.length || earlier.some((n, k) => k && n !== earlier[k - 1] + 1)) return false;
      position = earlier[0];
    }
    return false;
  }
  for (let i = 0; i < document.rows.length; i++) {
    const row = document.rows[i].parsed; const raw = session.rawEvents[i];
    if (!object(row) || raw.parseError || !string(row.type)) { session.logicalEvents.push(protocol(session, raw)); continue; }
    if (row.providerData?.usage || row.message?.usage) {
      const usage = protocol(session, raw, 'workbuddy_usage', 'Recorded model usage');
      usage.workbuddy = { text: 'Recorded model usage', usage: safe(row.message?.usage ?? row.providerData.usage), model: string(row.providerData?.model) };
      session.logicalEvents.push(usage);
    }
    const messageClass = messageClasses[i];
    if (row.type === 'message' && messageClass.kind === 'protocol') {
      if (messageClass.subtype === 'workbuddy_scheduled_input') {
        const event = protocol(session, raw, messageClass.subtype, textOf(row.content));
        event.workbuddy = { text: safe(textOf(row.content)), desktopOrigin: safe(desktopOrigin) };
        session.logicalEvents.push(event); continue;
      }
      session.logicalEvents.push(protocol(session, raw, messageClass.subtype || raw.payloadType,
        messageClass.subtype ? 'Recorded runtime message' : 'Unclassified saved message')); continue;
    }
    const identified = string(row.id) && (row.parentId === undefined || typeof row.parentId === 'string');
    if (row.type === 'message' && identified && ['user', 'assistant'].includes(row.role)) {
      const blocks = typeof row.content === 'string' ? [{ type: row.role === 'user' ? 'input_text' : 'output_text', text: row.content }] : row.content;
      if (!Array.isArray(blocks) || !blocks.length) {
        const errorText = string(row.providerData?.error?.message);
        if (row.role === 'assistant' && errorText) session.logicalEvents.push(eventFor(session, raw, 'error', {
          kind: 'error', subtype: 'workbuddy_assistant_error', role: 'assistant', status: 'failed', severity: 'error',
          preview: errorText, searchText: redactEmbeddedDataUrls(errorText), workbuddy: { text: safe(errorText) },
        }));
        else session.logicalEvents.push(protocol(session, raw));
        continue;
      }
      const envelope = messageClass.kind === 'user_message' && Array.isArray(row.content)
        && blocks.length === 1 && inputTextBlock(blocks[0]) ? promptEnvelope(blocks[0].text) : null;
      const fileMessage = fileReferenceMessage(envelope);
      if (fileMessage) {
        const text = redactEmbeddedDataUrls(fileMessage.text);
        const attachmentText = fileMessage.files.map((file) => `File: ${fsPathApi(file).basename(file)}`).join('\n');
        session.logicalEvents.push(eventFor(session, raw, 'file-message', {
          kind: 'user_message', role: 'user', preview: text || attachmentText,
          searchText: redactEmbeddedDataUrls([text, ...fileMessage.files].filter(Boolean).join('\n')),
          workbuddy: { text: safe(text), fileMessage: true, fileCount: fileMessage.files.length, files: safe(fileMessage.files),
            promptContext: safe(envelope.contexts) },
        }));
        if (messageClass.titleEligible && !session.title) session.title = preview(text || attachmentText);
        continue;
      }
      const images = row.role === 'user' && messageClass.kind === 'user_message' ? imageReferences(row) : [];
      if (images.length) {
        const parts = imageMessage(row, images, document.id);
        const attachmentText = images.map((image) => `Image: ${string(image.original_filename) || 'Unnamed image'} (${image.mime})`).join('\n');
        const text = redactEmbeddedDataUrls(parts.text);
        session.logicalEvents.push(eventFor(session, raw, 'image-message', {
          kind: 'user_message', role: 'user', preview: text || attachmentText,
          searchText: parts.quotes ? redactEmbeddedDataUrls([text, attachmentText, ...parts.quotes].filter(Boolean).join('\n')) : search(row.content),
          workbuddy: { text: safe(text), imageMessage: true,
            imageCount: images.length, images: safe(images.map(({ original_filename, mime, size }) => ({ original_filename, mime, size }))),
            ...(parts.quotes ? { textQuotes: safe(parts.quotes) } : {}) },
        }));
        for (const n of parts.unmodeled) session.logicalEvents.push(protocol(session, raw, `workbuddy_content_${n}`, 'Unmodeled saved message content'));
        if (messageClass.titleEligible && !session.title) session.title = preview(text || attachmentText);
        continue;
      }
      const textPrompt = desktopTextPrompt(row, document.id, envelope);
      for (const [n, block] of blocks.entries()) {
        const allowed = row.role === 'user' ? ['input_text', 'text'] : ['output_text', 'text'];
        if (object(block) && allowed.includes(block.type) && typeof block.text === 'string') {
          const text = redactEmbeddedDataUrls(textPrompt?.query ?? block.text);
          const quotes = textPrompt?.quotes;
          const headline = text.trim() ? text : quotes?.[0] ?? text;
          const searchText = quotes ? redactEmbeddedDataUrls([text, ...quotes].filter(Boolean).join('\n')) : text;
          session.logicalEvents.push(eventFor(session, raw, `text:${n}`, { kind: messageClass.kind, role: row.role, preview: headline,
            searchText: row.role === 'assistant' && string(row.providerData?.error?.message) ? `${text}\n${redactEmbeddedDataUrls(row.providerData.error.message)}` : searchText,
            status: row.role === 'assistant' ? (row.providerData?.error ? 'failed' : row.status === 'completed' ? 'success' : 'incomplete') : '',
            severity: row.providerData?.error ? 'error' : 'normal', workbuddy: { text: safe(text), blockIndex: n,
              ...(textPrompt ? { promptContext: safe(textPrompt.contexts) } : {}),
              ...(quotes ? { textQuotes: safe(quotes) } : {}) } }));
          if (messageClass.titleEligible && !session.title && headline.trim()) session.title = preview(headline);
        } else session.logicalEvents.push(protocol(session, raw, `workbuddy_content_${n}`, 'Unmodeled saved message content'));
      }
    } else if (row.type === 'reasoning' && identified) {
      const types = ['reasoning_text', 'summary_text', 'text'];
      const primary = textOf(row.content, types);
      const text = primary.trim() ? primary : textOf(row.rawContent, types);
      if (text.trim()) session.logicalEvents.push(eventFor(session, raw, 'reasoning', { kind: 'reasoning', role: 'assistant', preview: text,
        searchText: redactEmbeddedDataUrls(text), hasReadableReasoning: true, workbuddy: { text: safe(text) } }));
      else session.logicalEvents.push(eventFor(session, raw, 'reasoning', {
        kind: 'protocol', layer: 'protocol', subtype: 'reasoning', role: raw.role, label: 'Empty reasoning',
        searchText: raw.searchText, workbuddy: { emptyReasoning: true },
      }));
    } else if (row.type === 'function_call' && identified && string(row.callId) && string(row.name)) {
      const possible = calls.get(row.callId) || []; const matching = results.get(row.callId) || [];
      let resultIndex = possible.length === 1 && matching.length === 1 ? matching[0] : -1;
      const candidate = document.rows[resultIndex]?.parsed;
      // Native parentId follows append order, including parallel tool calls;
      // a result need not have its call as its direct parent. Exact request
      // identity or a proven earlier ancestry corroborates unique callId/name.
      const callRequest = string(row.providerData?.conversationRequestId);
      const resultRequest = string(candidate?.providerData?.conversationRequestId);
      const sameRequest = callRequest && resultRequest && callRequest === resultRequest;
      if (!(resultIndex > i && object(candidate) && string(candidate.id) && candidate.name === row.name
        && segments[resultIndex] === segments[i] && !(callRequest && resultRequest && callRequest !== resultRequest)
        && (sameRequest || ancestorOf(i, resultIndex)))) resultIndex = -1;
      const result = resultIndex >= 0 ? document.rows[resultIndex].parsed : null;
      if (result) consumed.add(resultIndex);
      const args = argumentsFor(row); const native = nativeTool(row, args);
      const receipt = result?.providerData?.toolResult;
      const exitCode = receipt?.rawResponse?.exitCode;
      const interrupted = receipt?.rawResponse?.interrupted === true;
      const shellExitFailed = row.name === 'Bash' && Number.isInteger(exitCode) && exitCode !== 0;
      const failed = receipt?.rawResponse?.is_error === true || Boolean(receipt?.error) || result?.status === 'failed' || shellExitFailed;
      const launch = !failed && backgroundLaunch(row, result, args, document.id);
      const candidates = launch?.taskId ? (taskNotices.get(row.callId) || [])
        .filter(({ rowIndex }) => rowIndex > resultIndex && segments[rowIndex] === segments[i]) : [];
      const terminal = candidates[0];
      const terminalStatus = candidates.length === 1 && terminal.taskId === launch.taskId && terminal.summary
        && ids.get(document.rows[terminal.rowIndex].parsed.id)?.length === 1
        ? TASK_TERMINAL_STATUS.get(terminal.status) : undefined;
      const status = terminalStatus || (failed ? 'failed' : !result || interrupted || launch || result.status !== 'completed' ? 'incomplete' : 'success');
      const output = textOf(result?.output); const refs = [workbuddyRawRef(raw)]; if (result) refs.push(workbuddyRawRef(session.rawEvents[resultIndex]));
      if (terminalStatus) refs.push(workbuddyRawRef(session.rawEvents[terminal.rowIndex]));
      const childSessionId = !failed && !interrupted && args ? recordedChildSession(row, result, sourceFile, document.id) : '';
      session.logicalEvents.push(eventFor(session, raw, 'call', { kind: native.activity === 'command' ? 'command' : 'other_tool_call', role: 'assistant',
        toolName: row.name, status, severity: status === 'failed' ? 'error' : 'normal', touchedFiles: native.paths,
        preview: native.command || (row.name === 'DeferExecuteTool' && string(args?.toolName) ? `DeferExecuteTool: ${args.toolName}` : '') || `${row.name}${native.paths.length ? ` ${native.paths[0]}` : ''}`,
        outputStats: { ...(Number.isInteger(exitCode) ? { exitCode } : {}) },
        searchText: [row.name, search(row.arguments, { encodedJson: true }), search(result?.output), search(receipt),
          terminalStatus && redactEmbeddedDataUrls(terminal.summary)].filter(Boolean).join('\n'), rawRefs: refs,
        workbuddy: { callId: row.callId, arguments: safe(args ?? row.arguments), argumentsValid: Boolean(args), command: safe(native.command),
          activity: native.activity, requestedToolName: row.name === 'DeferExecuteTool' ? string(args?.toolName) : '', output: safe(output), pairing: result ? 'exact_call_name_request_or_ancestry' : 'missing_or_ambiguous_result',
          resultStatus: string(result?.status), toolResult: safe(receipt ?? null),
          ...(launch ? { backgroundTask: { ...launch, ...(terminalStatus
            ? { terminal: { status: terminal.status, summary: safe(terminal.summary) } } : {}) } } : {}),
          ...(childSessionId ? { childSessionId } : {}) } }));
    } else if (row.type === 'summary' && typeof row.summary === 'string') {
      session.logicalEvents.push(protocol(session, raw, 'summary', row.summary));
    } else if (['goal-result', 'goal-progress'].includes(row.type) && typeof row.condition === 'string') {
      const text = [row.condition, string(row.reason)].filter(Boolean).join('\n');
      session.logicalEvents.push(eventFor(session, raw, row.type, { kind: 'goal', subtype: row.type, preview: text, searchText: redactEmbeddedDataUrls(text), status: row.type === 'goal-result' ? (row.ok === true ? 'success' : row.ok === false ? 'failed' : 'incomplete') : '', workbuddy: { text: safe(text) } }));
    } else if (row.type === 'resend-fork-notice') {
      session.logicalEvents.push(protocol(session, raw, row.type, 'Resend/edit branch marker. This archival view also includes earlier physical branches.'));
    } else if (row.type === 'function_call_result' && consumed.has(i)) {
      // The result is represented by its exact owning call and shared Raw refs.
    } else session.logicalEvents.push(protocol(session, raw, row.type === 'function_call_result' ? 'workbuddy_unpaired_tool_result' : raw.payloadType));
  }
  const titles = document.rows.flatMap(({ parsed: row }) => {
    if (!object(row)) return [];
    const facts = row.type === 'session-meta' ? row.meta?.['codebuddy.ai/sessionTitle'] : null;
    return [row, ...(Array.isArray(facts) ? facts.filter(object) : [])];
  });
  const customTitle = titles.findLast((row) => row.type === 'custom-title' && string(row.customTitle).trim());
  const generatedTitle = titles.findLast((row) => row.type === 'ai-title' && string(row.aiTitle).trim());
  const topic = titles.findLast((row) => row.type === 'topic' && string(row.topic).trim());
  session.title = preview(customTitle?.customTitle || generatedTitle?.aiTitle || topic?.topic || session.title) || `WorkBuddy session ${document.id}`;
  return summarize(session);
}
function summarize(session) {
  const counts = Object.fromEntries(INDEXED_SESSION_COUNT_FIELDS.map((name) => [name, 0]));
  const tools = new Map(); const kinds = new Map(); const protocols = new Map(); const turns = new Set(); const messages = new Set(); const failedCommands = [];
  for (const event of session.logicalEvents) {
    if (event.turnId) turns.add(event.turnId);
    if (event.layer === 'protocol') { counts.protocol++; protocols.set(event.subtype, (protocols.get(event.subtype) || 0) + 1); continue; }
    kinds.set(event.kind, (kinds.get(event.kind) || 0) + 1);
    // A physical message may have several independently readable text blocks.
    // Keep every block event while counting its owning source record once.
    if (['user_message', 'assistant_message'].includes(event.kind) && !messages.has(event.source.rawId)) {
      messages.add(event.source.rawId); counts.messages++;
      if (event.kind === 'user_message') counts.userMessages++;
      else counts.assistantMessages++;
    }
    if (event.kind === 'reasoning') counts.reasoning++;
    if (event.kind === 'compaction') counts.compactions++;
    if (event.kind === 'error') counts.errors++;
    if (event.toolName) { counts.toolCalls++; tools.set(event.toolName, (tools.get(event.toolName) || 0) + 1); }
    if (event.workbuddy?.activity === 'plan') counts.planEvents++;
    if (event.status === 'failed') { counts.issueEvents++; if (event.kind === 'command') { counts.failedCommands++; failedCommands.push({ id: event.id, timestamp: event.timestamp, command: event.preview, status: event.status, exitCode: event.outputStats.exitCode ?? null, durationMs: 0, source: event.source }); } }
  }
  counts.turns = turns.size; session.counts = counts; session.rawEventCount = session.rawEvents.length; session.logicalEventCount = session.logicalEvents.length;
  const rows = (map) => [...map].map(([name, count]) => ({ name, count })).sort((a,b) => b.count-a.count || a.name.localeCompare(b.name));
  session.analysis = { sessionId: session.id, title: session.title, counts, toolUsage: rows(tools), failedCommands, slowCommands: [], patchedFiles: [],
    tokenStats: { maxObserved: 0 }, timelineStats: rows(kinds), protocolStats: rows(protocols) };
  session.summary = { topTools: session.analysis.toolUsage.slice(0,5), failedCommandCount: counts.failedCommands, patchedFiles: [], protocolCount: counts.protocol };
  return session;
}
module.exports = { makeWorkbuddySession: makeSession, workbuddyRawRef, sanitizeWorkbuddyValue: safe, iso, textOf };
