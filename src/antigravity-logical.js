'use strict';

const { CANONICAL_SCHEMA_VERSION } = require('./shared/canonical-schema');
const { createEmptyMaterializedPresentationIndexes, INDEXED_SESSION_COUNT_FIELDS } = require('./canonical-contract');
const { detailPrefix, sanitizeLogicalDetailValue, redactEmbeddedDataUrls, EMBEDDED_BASE64_MARKER } = require('./shared/logical-detail-sanitizer');
const { projectSearchJson } = require('./search-json');
const { fsPathApi, isAbsoluteRecordedPath } = require('./shared/fs-path');

const SOURCE_KIND = 'antigravity';
const string = (value) => (typeof value === 'string' ? value : '');
const object = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const identityPart = (value) => string(value).replace(/[^a-zA-Z0-9_-]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
const preview = (value) => detailPrefix(redactEmbeddedDataUrls(string(value)).trim(), 240);

const MEDIA_TYPES = new Set(['image', 'input_image', 'output_image', 'audio', 'input_audio', 'base64']);
const OMIT_KEYS = new Set(['signature', 'thinking_signature', 'thinkingSignature', 'encrypted_content']);
const READ_TOOLS = new Set(['read_file', 'view_file', 'view_file_outline', 'view_code_item', 'list_dir']);
const EDIT_TOOLS = ['edit_file', 'replace_file_content', 'multi_replace_file_content'];
const WRITE_TOOLS = new Set(['write_file', 'write_to_file']);
const PATCH_TOOLS = new Set([...EDIT_TOOLS, ...WRITE_TOOLS]);
const COMPACT_ARRAY_ARGS = new Map([
  ['Edits', EDIT_TOOLS],
  ['ReplacementChunks', EDIT_TOOLS],
  ['steps', ['update_steps']],
  ['questions', ['ask_question']],
  ['ConversationIds', ['manage_subagents']],
]);
const WEB_TOOLS = new Set(['search_web', 'read_url_content']);
const COLLABORATION_TOOLS = new Set(['invoke_subagent', 'send_message', 'manage_subagents', 'define_subagent', 'swarm']);
const PATH_KEYS = ['Path', 'AbsolutePath', 'TargetFile', 'FilePath', 'DirectoryPath', 'path'];
const COMPACT_SCALARS = new Map([
  ['run_command', { text: ['CommandLine', 'Cwd'], flags: ['SafeToAutoRun'], integers: ['WaitMsBeforeAsync'] }],
  ...[...READ_TOOLS].map(name => [name, { text: PATH_KEYS, integers: ['StartLine', 'EndLine', 'ByteOffset'] }]),
  ...[...WRITE_TOOLS].map(name => [name, { text: [...PATH_KEYS, 'Content', 'CodeContent'], flags: ['Overwrite', 'Append'] }]),
  ...EDIT_TOOLS.map(name => [name, { text: [...PATH_KEYS, 'Target', 'Replacement', 'TargetContent', 'ReplacementContent'] }]),
  ['search_web', { text: ['query', 'domain'] }],
  ['read_url_content', { text: ['Url', 'url'] }],
  ['exit_plan_mode', { text: ['plan'] }],
  ...[...COLLABORATION_TOOLS].map(name => [name, {
    text: ['Action', 'action', 'Recipient', 'Name', 'name', 'Role', 'Model', 'Workspace', 'workspace',
      'Message', 'Prompt', 'Brief', 'brief', 'message', 'prompt'],
    flags: ['Fork', 'fork'],
  }]),
  ['update_steps', {}],
  ['ask_question', {}],
]);
const TOKEN_FIELDS = ['input_tokens', 'cache_read_tokens', 'output_tokens'];

const searchPolicy = { opaqueTypes: MEDIA_TYPES, excludedKeys: OMIT_KEYS, redactString: redactEmbeddedDataUrls };
const search = (value) => projectSearchJson(value, searchPolicy);

function iso(value) {
  if (!['string', 'number'].includes(typeof value)) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function sanitizeAntigravityValue(value) {
  const result = sanitizeLogicalDetailValue(value, {
    maxDepth: 24,
    maxNodes: 2_000,
    maxArrayItems: 128,
    maxObjectEntries: 128,
    maxStringChars: 100_000,
    maxTotalStringChars: 160_000,
    omitObjectKeys: OMIT_KEYS,
  });
  // Bound opaque media fields even when a non-base64 discriminator carries inline bytes.
  const pending = [result];
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== 'object') continue;
    if (MEDIA_TYPES.has(item.type)) {
      for (const key of ['data', 'base64', 'bytes']) {
        if (Object.hasOwn(item, key)) item[key] = EMBEDDED_BASE64_MARKER;
      }
      if (object(item.source)) {
        for (const key of ['data', 'base64', 'bytes']) {
          if (Object.hasOwn(item.source, key)) item.source[key] = EMBEDDED_BASE64_MARKER;
        }
      }
    }
    for (const child of Object.values(item)) {
      if (child && typeof child === 'object') pending.push(child);
    }
  }
  return result;
}

const safe = sanitizeAntigravityValue;

function antigravityRawRef(raw) {
  return {
    file: raw.source.file,
    line: raw.source.line,
    rawId: raw.rawId,
    sourceLocator: raw.sourceLocator,
    sourceRecordType: raw.recordType,
    sourceEventType: raw.payloadType,
  };
}

function isSystemUserInput(row) {
  const src = string(row?.source).trim().toUpperCase();
  return Boolean(src) && src !== 'USER_EXPLICIT';
}

function classifyAntigravityTool(name) {
  const toolName = string(name);
  if (toolName === 'run_command') return { kind: 'command', activity: 'command' };
  if (READ_TOOLS.has(toolName)) return { kind: 'read', activity: 'read' };
  if (PATCH_TOOLS.has(toolName)) return { kind: 'patch', activity: 'patch' };
  if (toolName === 'update_steps') return { kind: 'plan_update', activity: 'plan_update' };
  if (toolName === 'exit_plan_mode') return { kind: 'proposed_plan', activity: 'proposed_plan' };
  if (WEB_TOOLS.has(toolName)) return { kind: 'web_search', activity: 'web_search' };
  if (COLLABORATION_TOOLS.has(toolName)) return { kind: 'agent_coordination', activity: 'agent_coordination' };
  if (toolName === 'ask_question') return { kind: 'other_tool_call', activity: 'ask_question' };
  if (toolName.startsWith('mcp_') || toolName.startsWith('mcp__')) return { kind: 'mcp_call', activity: 'mcp_call' };
  return { kind: 'other_tool_call', activity: '' };
}

function parseCompactValue(value) {
  if (typeof value !== 'string') return undefined;
  try { return JSON.parse(value); } catch { return undefined; }
}

function clippedArgument(fields, callIndex, key, value, parsed, array) {
  if (!fields?.size) return false;
  if (fields.has(`tool_calls[${callIndex}].args.${key}`) || fields.has(`tool_calls.${callIndex}.args.${key}`)) return true;
  if (!fields.has('tool_calls') || typeof value !== 'string') return false;
  // A cut after an escaped quote still ends with a quote. Use the parse
  // result to distinguish it from a complete sibling on a truncated row.
  return /<truncated [0-9]+ bytes?>/u.test(value) || value.endsWith('…')
    || (parsed === undefined && (value.startsWith('"') || (array && value.startsWith('['))));
}

function decodeCompactArgs(args, transcriptVariant, toolName, { truncatedFields, callIndex = 0, legacyPair = false } = {}) {
  if (transcriptVariant !== 'compact') return { args: args ?? {}, decodedKeys: [] };
  const wrapped = typeof args === 'string';
  if (wrapped) {
    const parsed = parseCompactValue(args);
    if (!object(parsed)) return { args, decodedKeys: [] };
    args = parsed;
  }
  if (!object(args)) return { args: args ?? {}, decodedKeys: [] };

  // A compact writer may encode each field separately. A JSON string literal
  // can also be the file content or command itself. Require corroboration
  // within this call, and never parse the contents of a decoded value again.
  const schema = COMPACT_SCALARS.get(toolName);
  const clipped = new Set();
  const decoded = { ...args };
  const decodedKeys = [];
  const scalars = [];
  let consistent = !wrapped && Boolean(schema);
  let absolutePath = false;
  for (const [key, value] of Object.entries(args)) {
    const arrayTools = COMPACT_ARRAY_ARGS.get(key);
    const array = arrayTools && (!toolName || arrayTools.includes(toolName));
    if (!array && !consistent && !truncatedFields?.size) continue;
    const parsed = parseCompactValue(value);
    if (clippedArgument(truncatedFields, callIndex, key, value, parsed, array)) {
      clipped.add(key);
      continue;
    }
    if (array && Array.isArray(parsed)) {
      // The older compact format can encode just these arrays.
      decoded[key] = parsed;
      decodedKeys.push(key);
    } else if (consistent) {
      if (parsed === undefined || array) {
        consistent = false;
        continue;
      }
      if (schema.text?.includes(key) || ['Description', 'toolAction', 'toolSummary'].includes(key)) {
        if (typeof parsed !== 'string') consistent = false;
        if (PATH_KEYS.includes(key) && isAbsoluteRecordedPath(parsed)) absolutePath = true;
      } else if (schema.flags?.includes(key)) {
        if (typeof parsed !== 'boolean') consistent = false;
      } else if (schema.integers?.includes(key)) {
        if (!Number.isSafeInteger(parsed)) consistent = false;
      } else {
        continue;
      }
      scalars.push([key, parsed]);
    }
  }
  if (consistent && (absolutePath || legacyPair || scalars.length + decodedKeys.length > 1)) {
    for (const [key, value] of scalars) {
      decoded[key] = value;
      decodedKeys.push(key);
    }
  }
  return { args: decoded, decodedKeys, clipped };
}

function extractTouchedFiles(toolName, args, clipped) {
  if (!object(args) || (!READ_TOOLS.has(toolName) && !PATCH_TOOLS.has(toolName))) return [];
  const keys = toolName === 'write_to_file' ? ['TargetFile'] : PATH_KEYS;
  const key = keys.find(name => string(args[name]).trim());
  if (!key || clipped?.has(key)) return [];
  const file = args[key];
  return redactEmbeddedDataUrls(file) === file ? [file] : [];
}

function extractTruncatedFields(row) {
  if (!Array.isArray(row?.truncated_fields)) return [];
  return row.truncated_fields.filter((item) => typeof item === 'string' && item.trim()).slice(0, 64);
}

function extractUsage(row) {
  const usage = {};
  let hasAny = false;
  for (const field of TOKEN_FIELDS) {
    if (typeof row?.[field] === 'number' && Number.isFinite(row[field]) && row[field] >= 0) {
      usage[field] = row[field];
      hasAny = true;
    }
  }
  return hasAny ? usage : null;
}

// Planner and system rows carry no exit code: only an ERROR status or error text marks failure.
function recordedFailure(row) {
  const errorText = redactEmbeddedDataUrls(string(row?.error).trim());
  return { errorText, failed: string(row?.status).trim().toUpperCase() === 'ERROR' || Boolean(errorText) };
}

// CLI 1.0.16 has adjacent MODEL result rows with no call ID. Only these
// observed pairs have a reliable meaning. A mixed result block is ambiguous.
const COMPACT_RESULTS = new Map([['RUN_COMMAND', 'run_command'], ['CODE_ACTION', 'write_to_file']]);

function uniqueToolResult(rows, index, call, variant) {
  const planner = rows[index];
  const next = rows[index + 1];
  if (!next || !object(call) || !string(call.name)) return false;
  const after = rows[index + 2];
  if (after?.type === 'GENERIC' || (variant === 'compact' && COMPACT_RESULTS.has(after?.type))) return false;
  if (next.type === 'GENERIC') {
    return !Number.isInteger(planner.step_index) || !Number.isInteger(next.step_index)
      || next.step_index > planner.step_index;
  }
  return variant === 'compact' && COMPACT_RESULTS.get(next.type) === call.name
    && planner.source === 'MODEL' && next.source === 'MODEL'
    && Number.isSafeInteger(planner.step_index) && Number.isSafeInteger(next.step_index)
    && next.step_index > planner.step_index
    && !['call_id', 'tool_call_id', 'tool_name'].some(key => Object.hasOwn(next, key));
}

function toolResultOutcome(row) {
  const exitCode = Number.isInteger(row?.exit_code) ? row.exit_code : null;
  const outputStats = exitCode !== null ? { exitCode } : {};
  const statusUpper = string(row?.status).trim().toUpperCase();
  const errorText = string(row?.error).trim();
  const failed = statusUpper === 'ERROR' || Boolean(errorText) || (exitCode !== null && exitCode !== 0);
  const incomplete = ['RUNNING', 'CANCELLED', 'PENDING'].includes(statusUpper);
  const status = failed ? 'failed' : incomplete ? 'incomplete' : (statusUpper === 'DONE' || exitCode === 0) ? 'success' : 'incomplete';
  return { status, exitCode, outputStats, errorText };
}

function toolResultText(row) {
  if (typeof row?.content === 'string') return row.content;
  if (row?.content !== undefined && row?.content !== null) {
    // Filter opaque fields while the object still carries its type information.
    try { return JSON.stringify(safe(row.content)); } catch { return ''; }
  }
  return '';
}

function workspacePathString(entry) {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object' && entry.status === 'valid' && typeof entry.path === 'string') return entry.path;
  return '';
}

function planUpdatePreview(args) {
  if (!object(args) || !Array.isArray(args.steps) || !args.steps.length) return 'update_steps';
  let completed = 0;
  let pending = 0;
  let inProgress = 0;
  for (const item of args.steps) {
    const status = string(item?.status).trim().toLowerCase();
    if (status === 'completed' || status === 'done') completed += 1;
    else if (status === 'in_progress' || status === 'running') inProgress += 1;
    else pending += 1;
  }
  const parts = [`${args.steps.length} steps`];
  if (completed) parts.push(`${completed} completed`);
  if (inProgress) parts.push(`${inProgress} in progress`);
  if (pending) parts.push(`${pending} pending`);
  return parts.join(' · ');
}

function toolPreview(toolName, args, paths) {
  if (toolName === 'run_command') {
    return (object(args) && (string(args.CommandLine) || string(args.toolSummary))) || 'run_command';
  }
  if (toolName === 'update_steps') return planUpdatePreview(args);
  if (toolName === 'exit_plan_mode') return (object(args) && string(args.plan)) || 'Proposed plan';
  if (toolName === 'search_web') return (object(args) && string(args.query)) || 'search_web';
  if (toolName === 'read_url_content') return (object(args) && (string(args.Url) || string(args.url))) || 'read_url_content';
  if (toolName === 'ask_question') {
    const first = object(args) && Array.isArray(args.questions) ? args.questions[0] : null;
    return string(first?.question ?? first?.prompt ?? first?.title) || 'ask_question';
  }
  if (COLLABORATION_TOOLS.has(toolName)) {
    const target = object(args) ? (string(args.Recipient) || string(args.Action) || string(args.Name)) : '';
    return target ? `${toolName} ${target}` : toolName;
  }
  if (paths.length) return `${toolName} ${paths[0]}`;
  return toolName;
}

function eventFor(session, raw, suffix, fields) {
  const rawRefs = fields.rawRefs || [antigravityRawRef(raw)];
  const antigravity = { ...(fields.antigravity || {}) };
  let nextFields = fields;
  if (fields.kind === 'user_message' && session.parentSessionId) {
    nextFields = { ...fields, label: 'Subagent input' };
    antigravity.inputScope = 'subagent';
  }
  const searchText = nextFields.searchText ?? '';
  return {
    id: `${session.id}:event:${raw.line}:${suffix}`,
    schemaVersion: CANONICAL_SCHEMA_VERSION,
    sourceKind: SOURCE_KIND,
    timestamp: raw.timestamp,
    turnId: raw.turnId,
    kind: 'event',
    subtype: '',
    layer: 'main',
    role: '',
    label: '',
    preview: '',
    searchText: '',
    severity: 'normal',
    status: '',
    toolName: '',
    touchedFiles: [],
    outputStats: {},
    tokenUsage: [],
    usageLimits: [],
    channels: [],
    tags: [],
    hasLongOutput: searchText.length > 1_600,
    hasReadableReasoning: false,
    ...nextFields,
    antigravity,
    preview: preview(nextFields.preview),
    rawRefs,
    source: rawRefs[0],
    sourceLocator: rawRefs[0].sourceLocator,
  };
}

function protocolEvent(session, raw, suffix, subtype, label, facts = {}, options = {}) {
  return eventFor(session, raw, suffix, {
    kind: 'protocol',
    layer: 'protocol',
    subtype,
    role: options.role ?? raw.role,
    status: options.status ?? '',
    severity: options.severity ?? 'normal',
    outputStats: options.outputStats ?? {},
    preview: label,
    searchText: options.searchText ?? raw.searchText,
    antigravity: { text: safe(label), ...facts },
  });
}

function summarize(session) {
  const counts = Object.fromEntries(INDEXED_SESSION_COUNT_FIELDS.map((name) => [name, 0]));
  const tools = new Map();
  const kinds = new Map();
  const protocols = new Map();
  const turns = new Set();
  const seenMessages = new Set();
  const failedCommands = [];
  const changedFiles = new Map();

  for (const event of session.logicalEvents) {
    if (event.turnId) turns.add(event.turnId);
    if (event.layer === 'protocol') {
      counts.protocol += 1;
      const key = event.subtype || event.kind;
      protocols.set(key, (protocols.get(key) || 0) + 1);
      continue;
    }
    kinds.set(event.kind, (kinds.get(event.kind) || 0) + 1);
    if (event.kind === 'user_message' || event.kind === 'assistant_message') {
      const messageKey = `${event.kind}:${event.source.rawId}`;
      if (!seenMessages.has(messageKey)) {
        seenMessages.add(messageKey);
        counts.messages += 1;
        if (event.kind === 'user_message') counts.userMessages += 1;
        else counts.assistantMessages += 1;
      }
    }
    if (event.kind === 'reasoning' && event.hasReadableReasoning) counts.reasoning += 1;
    if (event.kind === 'compaction') counts.compactions += 1;
    if (event.kind === 'error') counts.errors += 1;
    if (event.kind === 'abort') counts.aborts += 1;
    if (event.toolName) {
      counts.toolCalls += 1;
      tools.set(event.toolName, (tools.get(event.toolName) || 0) + 1);
    }
    if (event.kind === 'plan_update' || event.kind === 'proposed_plan') counts.planEvents += 1;
    if (event.kind === 'proposed_plan') counts.planArtifacts += 1;
    if (event.status === 'failed') {
      counts.issueEvents += 1;
      if (event.kind === 'command') {
        counts.failedCommands += 1;
        failedCommands.push({
          id: event.id,
          timestamp: event.timestamp,
          command: event.preview,
          status: event.status,
          exitCode: event.outputStats.exitCode ?? null,
          durationMs: 0,
          source: event.source,
        });
      }
    }
    if (event.kind === 'patch' && event.status === 'success') {
      counts.patches += 1;
      for (const file of event.touchedFiles) changedFiles.set(file, (changedFiles.get(file) || 0) + 1);
    }
  }

  counts.turns = turns.size;
  session.counts = counts;
  session.rawEventCount = session.rawEvents.length;
  session.logicalEventCount = session.logicalEvents.length;
  const sortRows = (map) => [...map].map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const patchedFiles = [...changedFiles].map(([file, count]) => ({ file, count }))
    .sort((a, b) => b.count - a.count || a.file.localeCompare(b.file));
  session.analysis = {
    sessionId: session.id,
    title: session.title,
    counts,
    toolUsage: sortRows(tools),
    failedCommands,
    slowCommands: [],
    patchedFiles,
    tokenStats: { maxObserved: 0 },
    timelineStats: sortRows(kinds),
    protocolStats: sortRows(protocols),
  };
  session.summary = {
    topTools: session.analysis.toolUsage.slice(0, 5),
    failedCommandCount: counts.failedCommands,
    patchedFiles: patchedFiles.slice(0, 5),
    protocolCount: counts.protocol,
  };
  return session;
}

function makeAntigravitySession(document, sourceFile, sessionMetadata = {}, selectedWorkspacePath = '') {
  const conversationId = string(document.conversationId || document.id);
  const transcriptVariant = document.transcriptVariant === 'compact' ? 'compact' : 'full';
  const sessionId = `${SOURCE_KIND}:${identityPart(conversationId)}`;
  const rawWorkspaces = Array.isArray(sessionMetadata?.workspacePaths) ? sessionMetadata.workspacePaths : [];
  const cwdSet = [...new Set(rawWorkspaces.map(workspacePathString).filter((cwd) => cwd && fsPathApi(cwd).isAbsolute(cwd)))];
  const projectAssociation = string(selectedWorkspacePath) || cwdSet[0] || '';
  if (projectAssociation && !cwdSet.includes(projectAssociation) && fsPathApi(projectAssociation).isAbsolute(projectAssociation)) {
    cwdSet.unshift(projectAssociation);
  }
  const parentConversationId = string(sessionMetadata?.parentConversationId).trim();
  const hasParent = Boolean(parentConversationId);
  const agentName = string(sessionMetadata?.agentName);
  const nestingDepth = sessionMetadata?.nestingDepth;

  const session = {
    id: sessionId,
    sourceKind: SOURCE_KIND,
    sourceSessionId: conversationId,
    sourceDerivedId: hasParent ? conversationId : '',
    sourceClientVersion: '',
    projectAssociation,
    sourceFile,
    title: '',
    agentNickname: hasParent ? agentName : '',
    primarySessionMetaKind: hasParent ? 'subagent' : '',
    derivedRunId: '',
    startedAt: '',
    updatedAt: '',
    bytes: document.acceptedBytes,
    lineCount: document.lines.length,
    cwdSet,
    counts: {},
    rawEventCount: 0,
    logicalEventCount: 0,
    parentSessionId: hasParent ? `${SOURCE_KIND}:${identityPart(parentConversationId)}` : '',
    forkedFromSessionId: '',
    forkStorageMode: '',
    forkedAt: '',
    forkPointUuid: '',
    forkContinuationState: '',
    supersededBySessionId: '',
    supersededAt: '',
    supersededReason: '',
    parentSessionInferred: false,
    forkEvidence: null,
    inheritedContext: null,
    summary: { topTools: [], failedCommandCount: 0, patchedFiles: [], protocolCount: 0 },
    rawEvents: [],
    logicalEvents: [],
    analysis: null,
    presentationIndexes: createEmptyMaterializedPresentationIndexes(),
  };

  if (hasParent) {
    const parentSource = string(sessionMetadata?.parentSource);
    session.derivedRelationship = {
      kind: 'subagent',
      parentConversationId,
      ...(parentSource ? { parentSource } : {}),
      ...(agentName ? { agentName } : {}),
    };
    if (Number.isSafeInteger(nestingDepth) && nestingDepth > 0) {
      session.spawnDepth = nestingDepth;
    }
  }

  const rows = document.rows.map((entry) => (object(entry.parsed) ? entry.parsed : {}));
  let currentTurnId = '';
  session.rawEvents = document.rows.map((entry, index) => {
    const row = rows[index];
    const type = entry.parseError ? '' : string(row.type);
    const stepIndex = Number.isInteger(row.step_index) ? row.step_index : null;
    if (type === 'USER_INPUT' && !isSystemUserInput(row)) {
      currentTurnId = `turn:${stepIndex !== null ? stepIndex : 'line'}:${entry.line}`;
    }
    const role = type === 'USER_INPUT'
      ? (isSystemUserInput(row) ? 'system' : 'user')
      : type === 'PLANNER_RESPONSE' ? 'assistant'
        : type === 'SYSTEM_MESSAGE' ? 'system'
          : type === 'GENERIC' ? 'tool' : '';
    const source = { file: sourceFile, line: entry.line };
    const sourceLocator = { type: 'jsonl_line', ...source };
    const searchText = entry.parseError ? 'Malformed JSON record (content available in Raw)' : search(row);
    const messageText = entry.parseError ? '' : string(row.content);
    const isEmptyThinkingOnly = type === 'PLANNER_RESPONSE'
      && typeof row.thinking === 'string'
      && !row.thinking.trim()
      && !string(row.content).trim()
      && !(Array.isArray(row.tool_calls) && row.tool_calls.length);
    return {
      rawId: `${session.id}:raw:${entry.line}`,
      sessionId: session.id,
      sourceKind: SOURCE_KIND,
      sourceSessionId: conversationId,
      source,
      sourceLocator,
      line: entry.line,
      rawIndex: entry.line,
      timestamp: iso(row.created_at),
      recordType: entry.parseError ? 'malformed' : type || 'unknown',
      payloadType: entry.parseError ? 'malformed_json' : type || 'unknown',
      role,
      turnId: currentTurnId,
      callId: '',
      toolName: '',
      preview: isEmptyThinkingOnly ? '' : preview(messageText || (entry.parseError ? searchText : type)),
      messageText: safe(messageText),
      searchText,
      parsed: safe(entry.parsed),
      parseError: entry.parseError,
      touchedFiles: [],
    };
  });

  session.startedAt = session.rawEvents.find((raw) => raw.timestamp)?.timestamp || '';
  session.updatedAt = session.rawEvents.findLast((raw) => raw.timestamp)?.timestamp
    || iso(sessionMetadata?.lastModifiedTime);

  if (transcriptVariant === 'compact' && session.rawEvents.length) {
    session.logicalEvents.push(protocolEvent(
      session,
      session.rawEvents[0],
      'antigravity_compact_transcript',
      'antigravity_compact_transcript',
      'Compact transcript fallback (transcript.jsonl); large fields may be truncated.',
      { transcriptVariant: 'compact' },
      { role: '', searchText: '' },
    ));
  }

  const consumed = new Set();
  const genericMeta = new Map();
  let firstUserTitle = '';

  for (let index = 0; index < rows.length; index += 1) {
    const entry = document.rows[index];
    const row = rows[index];
    const raw = session.rawEvents[index];
    const type = entry.parseError ? '' : string(row.type);
    const stepIndex = Number.isInteger(row.step_index) ? row.step_index : null;
    const truncatedFields = extractTruncatedFields(row);
    const truncatedFact = truncatedFields.length ? { truncatedFields } : {};

    if (entry.parseError) {
      session.logicalEvents.push(protocolEvent(
        session,
        raw,
        'malformed_json',
        'malformed_json',
        'Malformed JSON record (content available in Raw)',
        {},
        { searchText: raw.searchText },
      ));
      continue;
    }

    if (type === 'USER_INPUT') {
      const contentText = redactEmbeddedDataUrls(string(row.content));
      if (isSystemUserInput(row)) {
        session.logicalEvents.push(protocolEvent(
          session,
          raw,
          'antigravity_system_input',
          'antigravity_system_input',
          contentText || 'System input',
          { stepIndex, source: string(row.source), ...truncatedFact },
          { role: 'system', searchText: raw.searchText },
        ));
      } else {
        session.logicalEvents.push(eventFor(session, raw, 'user_message', {
          kind: 'user_message',
          role: 'user',
          preview: contentText,
          searchText: contentText,
          antigravity: { text: safe(contentText), stepIndex, source: string(row.source), ...truncatedFact },
        }));
        if (!firstUserTitle && contentText.trim()) firstUserTitle = preview(contentText);
      }
      continue;
    }

    if (type === 'SYSTEM_MESSAGE') {
      const contentText = redactEmbeddedDataUrls(string(row.content));
      const { failed, errorText } = recordedFailure(row);
      session.logicalEvents.push(protocolEvent(
        session,
        raw,
        'antigravity_system_message',
        'antigravity_system_message',
        contentText || errorText || 'System message',
        { stepIndex, source: string(row.source), ...(errorText ? { error: safe(errorText) } : {}), ...truncatedFact },
        {
          role: 'system',
          searchText: raw.searchText,
          ...(failed ? { status: 'failed', severity: 'error' } : {}),
        },
      ));
      continue;
    }

    if (consumed.has(index)) continue;
    if (type === 'GENERIC') {
      const meta = genericMeta.get(index) || { subtype: 'antigravity_unpaired_tool_result', relatedEventIds: [] };
      const outcome = toolResultOutcome(row);
      const resultText = redactEmbeddedDataUrls(toolResultText(row));
      const label = meta.subtype === 'antigravity_tool_result'
        ? (outcome.errorText || resultText || 'Recorded batch tool result')
        : (outcome.errorText || resultText || 'Unpaired recorded tool result');
      session.logicalEvents.push(protocolEvent(
        session,
        raw,
        meta.subtype,
        meta.subtype,
        label,
        {
          stepIndex,
          resultContent: safe(row.content ?? ''),
          resultStatus: string(row.status),
          exitCode: outcome.exitCode,
          error: safe(outcome.errorText),
          ...(meta.relatedEventIds.length ? { relatedEventIds: meta.relatedEventIds } : {}),
          ...truncatedFact,
        },
        {
          role: 'tool',
          status: outcome.status,
          severity: outcome.status === 'failed' ? 'error' : 'normal',
          outputStats: outcome.outputStats,
          searchText: raw.searchText,
        },
      ));
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      const model = string(row.model);
      const usage = extractUsage(row);
      const hasThinking = typeof row.thinking === 'string';
      const contentText = string(row.content);
      const hasContent = Boolean(contentText.trim());
      const toolCalls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      const hasToolCalls = toolCalls.length > 0;
      let emitted = false;

      if (usage) {
        emitted = true;
        session.logicalEvents.push(protocolEvent(
          session,
          raw,
          'antigravity_usage',
          'antigravity_usage',
          'Recorded model usage',
          { usage: safe(usage), model, stepIndex, ...truncatedFact },
          { role: 'assistant', searchText: '' },
        ));
      }

      if (hasThinking) {
        emitted = true;
        const readable = Boolean(row.thinking.trim());
        if (readable) {
          const thinkingText = redactEmbeddedDataUrls(row.thinking);
          session.logicalEvents.push(eventFor(session, raw, 'thinking', {
            kind: 'reasoning',
            subtype: 'thinking',
            role: 'assistant',
            preview: thinkingText,
            searchText: thinkingText,
            hasReadableReasoning: true,
            antigravity: { text: safe(thinkingText), model, stepIndex, ...truncatedFact },
          }));
        } else {
          // Cross-source empty-reasoning contract: Protocol only, no sibling content or signatures.
          session.logicalEvents.push(eventFor(session, raw, 'thinking', {
            kind: 'reasoning',
            subtype: 'thinking',
            layer: 'protocol',
            role: 'assistant',
            label: 'Empty reasoning',
            preview: '',
            searchText: '',
            hasReadableReasoning: false,
            antigravity: { emptyReasoning: true, stepIndex },
          }));
        }
      }

      if (hasContent) {
        emitted = true;
        const redactedContent = redactEmbeddedDataUrls(contentText);
        session.logicalEvents.push(eventFor(session, raw, 'assistant_message', {
          kind: 'assistant_message',
          role: 'assistant',
          preview: redactedContent,
          searchText: redactedContent,
          antigravity: { text: safe(redactedContent), model, stepIndex, ...truncatedFact },
        }));
      }

      if (hasToolCalls) {
        emitted = true;
        let nextNonGeneric = index + 1;
        while (nextNonGeneric < rows.length && !document.rows[nextNonGeneric].parseError && string(rows[nextNonGeneric].type) === 'GENERIC') {
          nextNonGeneric += 1;
        }
        const k = toolCalls.length;
        const m = nextNonGeneric - (index + 1);
        const pairUnique = k === 1 && uniqueToolResult(rows, index, toolCalls[0], transcriptVariant);
        const plannerFailed = string(row.status).trim().toUpperCase() === 'ERROR';

        const genericRefs = [];
        if (!pairUnique && m > 0) {
          const genericSubtype = k > 1 ? 'antigravity_tool_result' : 'antigravity_unpaired_tool_result';
          const callRefs = toolCalls.map((call, callIdx) => ({
            id: `${session.id}:event:${raw.line}:call:${callIdx}`,
            layer: object(call) && string(call.name) ? 'main' : 'protocol',
            kind: object(call) && string(call.name) ? classifyAntigravityTool(call.name).kind : 'protocol',
            label: object(call) && string(call.name) ? string(call.name) : `tool_calls[${callIdx}]`,
            status: plannerFailed ? 'failed' : 'incomplete',
          }));
          for (let g = 0; g < m; g += 1) {
            const gIdx = index + 1 + g;
            const gRaw = session.rawEvents[gIdx];
            const gOutcome = toolResultOutcome(rows[gIdx]);
            genericMeta.set(gIdx, { subtype: genericSubtype, relatedEventIds: callRefs });
            genericRefs.push({
              id: `${session.id}:event:${gRaw.line}:${genericSubtype}`,
              layer: 'protocol',
              kind: 'protocol',
              resultLine: gRaw.line,
              resultSubtype: genericSubtype,
              status: gOutcome.status,
            });
          }
        }

        // The Inspector's 64-entry display limit must not hide a clipped path from the indexer.
        const clippedFields = transcriptVariant === 'compact' && Array.isArray(row.truncated_fields)
          ? new Set(row.truncated_fields) : null;
        for (let callIdx = 0; callIdx < k; callIdx += 1) {
          const call = toolCalls[callIdx];
          if (!object(call) || !string(call.name)) {
            session.logicalEvents.push(protocolEvent(
              session,
              raw,
              `call:${callIdx}`,
              'antigravity_invalid_tool_call',
              `Invalid recorded tool call at index ${callIdx}`,
              { callIndex: callIdx, call: safe(call), ...truncatedFact },
              { role: 'assistant', searchText: search(call) },
            ));
            continue;
          }
          const toolName = string(call.name);
          const classification = classifyAntigravityTool(toolName);
          const { args, decodedKeys, clipped } = decodeCompactArgs(call.args, transcriptVariant, toolName, {
            truncatedFields: clippedFields, callIndex: callIdx, legacyPair: pairUnique && rows[index + 1].type !== 'GENERIC',
          });
          const touchedFiles = extractTouchedFiles(toolName, args, clipped);
          let pairing = 'no_result';
          let status = plannerFailed ? 'failed' : 'incomplete';
          let outputStats = {};
          let resultContent = '';
          let resultStatus = '';
          let exitCode = null;
          let errorText = '';
          let resultRecord = null;
          const rawRefs = [antigravityRawRef(raw)];

          if (pairUnique) {
            pairing = 'sequential_unique';
            consumed.add(index + 1);
            const gRaw = session.rawEvents[index + 1];
            const gRow = rows[index + 1];
            const outcome = toolResultOutcome(gRow);
            status = outcome.status;
            outputStats = outcome.outputStats;
            exitCode = outcome.exitCode;
            errorText = outcome.errorText;
            resultStatus = string(gRow.status);
            resultContent = toolResultText(gRow);
            resultRecord = safe({
              ...(string(gRow.conversation_id) ? { conversation_id: gRow.conversation_id } : {}),
              ...(string(gRow.child_conversation_id) ? { child_conversation_id: gRow.child_conversation_id } : {}),
              ...(object(gRow.result) ? { result: gRow.result } : {}),
            });
            rawRefs.push(antigravityRawRef(gRaw));
          } else if (k > 1 && m >= 1) {
            pairing = 'uncorrelated_batch';
          } else if (k === 1 && m >= 1) {
            pairing = 'unpaired_results';
          }

          const gSearch = pairUnique ? session.rawEvents[index + 1].searchText : '';
          session.logicalEvents.push(eventFor(session, raw, `call:${callIdx}`, {
            kind: classification.kind,
            subtype: toolName,
            role: 'assistant',
            toolName,
            status,
            severity: status === 'failed' ? 'error' : 'normal',
            touchedFiles,
            outputStats,
            preview: toolPreview(toolName, args, touchedFiles),
            searchText: [toolName, search(call.args), ...(decodedKeys.length ? [search(args)] : []), gSearch].filter(Boolean).join('\n'),
            rawRefs,
            antigravity: {
              callIndex: callIdx,
              model,
              stepIndex,
              activity: classification.activity,
              arguments: safe(args),
              ...(decodedKeys.length ? { decodedArgKeys: decodedKeys } : {}),
              pairing,
              hasPairedResult: pairUnique,
              resultContent: safe(redactEmbeddedDataUrls(resultContent)),
              resultStatus,
              exitCode,
              error: safe(redactEmbeddedDataUrls(errorText)),
              ...(resultRecord && Object.keys(resultRecord).length ? { resultRecord } : {}),
              ...(genericRefs.length ? { relatedEventIds: genericRefs } : {}),
              ...(pairUnique ? { resultTruncatedFields: extractTruncatedFields(rows[index + 1]) } : {}),
              ...truncatedFact,
            },
          }));
        }
      }

      const { failed: responseFailed, errorText: responseError } = recordedFailure(row);
      if (responseFailed) {
        emitted = true;
        const message = responseError || 'The recorded model response reports failure without an error message.';
        session.logicalEvents.push(eventFor(session, raw, 'error', {
          kind: 'error',
          subtype: 'antigravity_assistant_error',
          role: 'assistant',
          status: 'failed',
          severity: 'error',
          preview: message,
          searchText: message,
          antigravity: { text: safe(message), ...(!responseError ? { generatedText: true } : {}), model, stepIndex, ...truncatedFact },
        }));
      }

      if (!emitted) {
        session.logicalEvents.push(protocolEvent(
          session,
          raw,
          'antigravity_empty_response',
          'antigravity_empty_response',
          'Empty recorded planner response',
          { generatedText: true, model, stepIndex, ...truncatedFact },
          { role: 'assistant', searchText: raw.searchText },
        ));
      }
      continue;
    }

    session.logicalEvents.push(protocolEvent(
      session,
      raw,
      type || 'unknown',
      type || 'unknown',
      string(row.content) || `Recorded ${type || 'unknown'} event`,
      { stepIndex, ...truncatedFact },
      { searchText: raw.searchText },
    ));
  }

  session.title = preview(string(sessionMetadata?.title)) || firstUserTitle || `Antigravity session ${conversationId}`;
  return summarize(session);
}

module.exports = {
  SOURCE_KIND,
  COLLABORATION_TOOLS,
  PATCH_TOOLS,
  WRITE_TOOLS,
  READ_TOOLS,
  WEB_TOOLS,
  identityPart,
  antigravityRawRef,
  sanitizeAntigravityValue,
  iso,
  classifyAntigravityTool,
  decodeCompactArgs,
  makeAntigravitySession,
};
