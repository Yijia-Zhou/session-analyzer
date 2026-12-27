'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { jsonExceedsDepth, projectSearchJson } = require('./search-json');
const { CANONICAL_SCHEMA_VERSION } = require('./shared/canonical-schema');
const { sameRecordedPath } = require('./shared/fs-path');
const { DATA_URL_MARKER, redactEmbeddedDataUrls, sanitizeLogicalDetailValue } = require('./shared/logical-detail-sanitizer');
const { claudeEmbeddedImages, externalizeResultImage } = require('./claude-images');

const CLAUDE_SOURCE_KIND = 'claude-code';
const JSONL_LINE_LOCATOR_TYPE = 'jsonl_line';
const TEXT_LIMIT = 16000;
const PREVIEW_LIMIT = 240;
const DISPLAY_DEPTH = 32;
const TEXT_KEYS = ['text', 'thinking', 'content', 'message', 'stdout', 'stderr', 'error', 'reason', 'description', 'query', 'url'];
const FALLBACK_KEYS = [...TEXT_KEYS, 'data', 'payload'];

function safeIso(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function truncate(value, limit = PREVIEW_LIMIT) {
  const text = String(value ?? '').trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

function stringifyValue(value, budget = TEXT_LIMIT) {
  if (value == null) return '';
  if (typeof value === 'string') return value.slice(0, budget);
  try {
    return JSON.stringify(value, (key, item) => OPAQUE_SEARCH_KEYS.has(key) ? undefined
      : isOpaqueSearchNode(item) ? opaqueSearchMarker(item) : item, 2).slice(0, budget);
  } catch {
    return String(value).slice(0, budget);
  }
}

function isTextBlock(value) {
  return value.type === 'text' && typeof value.text === 'string';
}

function collectText(value, budget = TEXT_LIMIT, key = '') {
  if (budget <= 0 || value == null || OPAQUE_SEARCH_KEYS.has(key) || isOpaqueSearchNode(value)) return '';
  if (typeof value === 'string') return value.slice(0, budget);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const parts = [];
    let remaining = budget;
    for (const item of value) {
      const text = collectText(item, remaining);
      if (!text) continue;
      parts.push(text);
      remaining -= text.length;
      if (remaining <= 0) break;
    }
    return parts.join('\n').slice(0, budget);
  }
  if (typeof value !== 'object') return '';
  const keys = [
    ...TEXT_KEYS.filter((candidate) => Object.hasOwn(value, candidate)),
    ...Object.keys(value).filter((candidate) => !TEXT_KEYS.includes(candidate)),
  ];
  const parts = [];
  let remaining = budget;
  for (const childKey of keys) {
    if (childKey === 'signature' || (childKey === 'type' && isTextBlock(value))) continue;
    const text = collectText(value[childKey], remaining, childKey);
    if (!text) continue;
    parts.push(text);
    remaining -= text.length;
    if (remaining <= 0) break;
  }
  return parts.join('\n').slice(0, budget);
}

function normalizedContentBlocks(record) {
  const content = record?.message?.content;
  if (Array.isArray(content)) return content.filter((block) => block && typeof block === 'object');
  if (typeof content === 'string' && content) return [{ type: 'text', text: content }];
  return [];
}

function blockText(block, budget = TEXT_LIMIT) {
  if (!block || typeof block !== 'object') return '';
  if (block.type === 'thinking') return String(block.thinking || '').slice(0, budget);
  if (block.type === 'text') return String(block.text || '').slice(0, budget);
  if (block.type === 'tool_result') return collectText(block.content, budget);
  return collectText(block, budget);
}

// Search has its own content projection. Display helpers above keep their
// budgets; source text, arguments and results must not consume one another's.
const OPAQUE_SEARCH_KEYS = new Set([
  'signature', 'thought_signature', 'thoughtSignature', 'encrypted_content', 'encryptedContent',
  'blob', 'base64', 'bytes', 'imageBytes', 'audioBytes', 'image_url', 'audio_url', 'images',
]);
const OPAQUE_SEARCH_TYPES = new Set([
  'image', 'image_url', 'input_image', 'output_image', 'audio', 'input_audio', 'output_audio',
  'video', 'document', 'base64', 'redacted_thinking', 'encrypted_reasoning', 'encrypted_content',
]);
const isOpaqueSearchNode = value => value && typeof value === 'object'
  && OPAQUE_SEARCH_TYPES.has(value.type);
const opaqueSearchMarker = value => value.type === 'base64' || value.source?.type === 'base64'
  ? '[embedded base64 payload omitted; see raw refs]' : '[opaque content omitted]';
const embeddedData = (key, parent) => key === 'data' && typeof parent.type === 'string'
  && parent.type.toLowerCase() === 'base64' && typeof parent.data === 'string';

// Only unmodeled payloads use this extra precaution. A recognized tool's
// ordinary arguments may legitimately include both a MIME type and text.
function fallbackData(key, parent) {
  if (key !== 'data' || typeof parent.data !== 'string') return false;
  if (embeddedData(key, parent) || (typeof parent.encoding === 'string' && /^base64$/i.test(parent.encoding))) return true;
  return ['mimeType', 'mime_type', 'mediaType', 'media_type'].some(name => {
    const mime = parent[name];
    if (typeof mime !== 'string' || !mime.includes('/')) return false;
    const essence = mime.split(';', 1)[0].trim().toLowerCase();
    const textual = essence.startsWith('text/') || essence === 'application/json' || essence.endsWith('+json');
    return !textual || /;\s*base64\s*(?:;|$)/i.test(mime);
  });
}

function isFallbackBlock(block) {
  return !['text', 'thinking', 'tool_use', 'tool_result'].includes(block.type);
}

function stringifySearchValue(value, { contentBlock = false } = {}) {
  if (value == null) return '';
  const fallback = contentBlock && isFallbackBlock(value);
  // Preserve ordinary pretty-printed search text. For deep input, iterative
  // compact encoding avoids both recursive traversal and quadratic indentation.
  if (jsonExceedsDepth(value, DISPLAY_DEPTH)) {
    return projectSearchJson(value, {
      excludedKeys: OPAQUE_SEARCH_KEYS,
      opaqueTypes: OPAQUE_SEARCH_TYPES,
      omitEntry: fallback ? fallbackData : embeddedData,
      redactString: redactEmbeddedDataUrls,
    });
  }
  const safe = sanitizeLogicalDetailValue(value, {
    omitObjectKeys: OPAQUE_SEARCH_KEYS,
  });
  return typeof safe === 'string' ? safe : JSON.stringify(safe, function (key, item) {
    if (fallback && fallbackData(key, this)) return undefined;
    return isOpaqueSearchNode(item) ? opaqueSearchMarker(item) : item;
  }, 2);
}

function blockSearchText(block) {
  if (!block || typeof block !== 'object') return '';
  if (block.type === 'thinking') return stringifySearchValue(block.thinking || '');
  if (block.type === 'text') return stringifySearchValue(block.text || '');
  const omitEntry = isFallbackBlock(block) ? fallbackData : embeddedData;
  const parts = [];
  const pending = [block.type === 'tool_result' ? block.content : block];
  while (pending.length) {
    const value = pending.pop();
    if (value == null) continue;
    if (typeof value !== 'object') { parts.push(stringifySearchValue(value)); continue; }
    if (Array.isArray(value)) {
      for (let index = value.length - 1; index >= 0; index -= 1) pending.push(value[index]);
      continue;
    }
    if (isOpaqueSearchNode(value)) continue;
    const keys = [...TEXT_KEYS.filter((key) => Object.hasOwn(value, key)),
      ...Object.keys(value).filter((key) => !TEXT_KEYS.includes(key)
        && !OPAQUE_SEARCH_KEYS.has(key) && !omitEntry(key, value) && !(key === 'type' && isTextBlock(value)))];
    for (let index = keys.length - 1; index >= 0; index -= 1) pending.push(value[keys[index]]);
  }
  return parts.filter(Boolean).join('\n');
}

function primaryPayloadType(record, blocks) {
  if (record.type === 'system') return String(record.subtype || record.type);
  if (record.type === 'attachment') return String(record.attachment?.type || record.type);
  if (record.type === 'queue-operation') return String(record.operation || record.type);
  if (blocks.length === 1 && blocks[0].type) return String(blocks[0].type);
  if (blocks.length > 1) return 'content_blocks';
  return String(record.type || '');
}

function sourceFilePath(value) {
  return String(value || '').replace(/\\/g, '/');
}

function claudeSourceLocator(source) {
  if (!source || !source.file || source.line == null) return null;
  return {
    type: JSONL_LINE_LOCATOR_TYPE,
    file: sourceFilePath(source.file),
    line: source.line,
  };
}

function claudeRawRef(raw) {
  const sourceLocator = raw?.sourceLocator || claudeSourceLocator(raw?.source);
  return {
    file: raw?.source?.file || sourceLocator?.file || '',
    line: raw?.source?.line ?? sourceLocator?.line ?? null,
    rawId: raw?.rawId || '',
    sourceLocator,
    sourceRecordType: raw?.recordType || '',
    sourceEventType: raw?.payloadType || '',
  };
}

function recordedDuration(...values) {
  return values.find((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0) ?? null;
}

// A file-history delta may record a project-relative or differently spelled
// path. Only its recorded real directory proves that it names the stated file.
function deltaNamesFile(delta, file) {
  const directory = delta?.backup?.realParentDir;
  if (typeof delta?.trackingPath !== 'string' || typeof directory !== 'string' || !directory) return false;
  const api = /^(?:[A-Za-z]:[\\/]|[\\/]{2})/u.test(directory) ? path.win32 : path.posix;
  const name = api.basename(delta.trackingPath);
  return Boolean(name && name !== '.' && name !== '..' && !name.includes(DATA_URL_MARKER)
    && !directory.includes(DATA_URL_MARKER)) && sameRecordedPath(api.join(directory, name), file);
}

function sameRecordedCommand(command, other) {
  return command === other && !command.includes(DATA_URL_MARKER);
}

function singleToolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length !== 1) return '';
  const [block] = content;
  return block?.type === 'text' && typeof block.text === 'string'
    && Object.keys(block).every((key) => key === 'type' || key === 'text') ? block.text : '';
}

function taskStopReceiptEchoesResult(receipt, content) {
  const text = singleToolResultText(content);
  if (!text || text.includes(DATA_URL_MARKER)) return false;
  if (text === receipt.message) return true;
  // Desktop writes the structured receipt as a JSON string in the result.
  if (text.length > 64_000 || !text.trimStart().startsWith('{')) return false;
  try {
    return isDeepStrictEqual(JSON.parse(text), receipt);
  } catch {
    return false;
  }
}

function toolInputFiles(name, input) {
  if (!input || typeof input !== 'object') return [];
  const normalized = String(name || '').toLowerCase();
  if (normalized === 'read') {
    return [
      input.file_path,
      input.filePath,
      input.path,
    ].filter((value) => typeof value === 'string' && value.trim());
  }
  if (!['write', 'edit', 'multiedit', 'notebookedit'].includes(normalized)) return [];
  return [
    input.file_path,
    input.filePath,
    input.notebook_path,
    input.notebookPath,
    input.path,
  ].filter((value) => typeof value === 'string' && value.trim());
}

function commandTextFromToolUse(block) {
  if (!['bash', 'powershell'].includes(String(block?.name || '').toLowerCase())) return '';
  const command = block?.input?.command;
  if (Array.isArray(command)) return command.map(String).join(' ');
  return typeof command === 'string' ? command : '';
}

// Claude Code 2.1.283 Bash result evidence. Keep this separate from generic
// tool metadata: the caller must first prove the result's unique ownership.
function claudeBashEditDiff(structuredResult) {
  const diff = structuredResult?.bashEditDiff;
  if (!isPlainObject(diff)
      || !Array.isArray(diff.files) || diff.files.length > 1024
      || !Array.isArray(diff.changedFiles) || diff.changedFiles.length > 4096
      || !Number.isSafeInteger(diff.moreFiles) || diff.moreFiles < 0) return null;
  const validPath = (value) => typeof value === 'string' && value.trim()
    && value.length <= 4096 && !/[\r\n\0]/u.test(value);
  if (!diff.changedFiles.every(validPath)) return null;
  const changedFiles = new Set(diff.changedFiles);
  const seenFiles = new Set();
  const pieces = [];
  let lineCount = 0;
  let textLength = 0;
  let hunkCount = 0;
  // Validation has a separate hard ceiling. Crossing the presentation budget
  // must not stop validation or erase otherwise trustworthy path facts.
  let textOmitted = diff.files.length > 64 || diff.changedFiles.length > 256;
  for (const file of diff.files) {
    if (!isPlainObject(file) || !validPath(file.filePath)
        || seenFiles.has(file.filePath) || !changedFiles.has(file.filePath)
        || !Array.isArray(file.hunks) || !file.hunks.length) return null;
    seenFiles.add(file.filePath);
    if (!textOmitted) pieces.push(`--- ${file.filePath}\n+++ ${file.filePath}`);
    for (const hunk of file.hunks) {
      hunkCount += 1;
      if (hunkCount > 4096 || !isPlainObject(hunk)
          || !['oldStart', 'oldLines', 'newStart', 'newLines'].every((key) => (
            Number.isSafeInteger(hunk[key]) && hunk[key] >= 0
          ))
          || (hunk.oldLines > 0 && hunk.oldStart === 0)
          || (hunk.newLines > 0 && hunk.newStart === 0)
          || !Number.isSafeInteger(hunk.oldStart + hunk.oldLines)
          || !Number.isSafeInteger(hunk.newStart + hunk.newLines)
          || !Array.isArray(hunk.lines) || !hunk.lines.length) return null;
      let oldLines = 0;
      let newLines = 0;
      for (const line of hunk.lines) {
        lineCount += 1;
        if (lineCount > 65536 || typeof line !== 'string') return null;
        textLength += line.length;
        if (textLength > 2_048_000 || !/^[ +\-]/u.test(line) || /[\r\n\0]/u.test(line)) return null;
        if (line[0] !== '+') oldLines += 1;
        if (line[0] !== '-') newLines += 1;
      }
      if (oldLines !== hunk.oldLines || newLines !== hunk.newLines) return null;
      if (hunkCount > 256 || lineCount > 4096 || textLength > 128_000) textOmitted = true;
      if (textOmitted) pieces.length = 0;
      else pieces.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n${hunk.lines.join('\n')}`);
    }
  }
  // A partial payload can still name omitted files explicitly; never invent
  // paths from moreFiles or interpret malformed/truncated hunks as a patch.
  return { touchedFiles: [...changedFiles], text: pieces.join('\n'), textOmitted };
}

function exactToolId(original, displayed) {
  return typeof original === 'string' && original === displayed && original === original.trim() ? original : '';
}

function recordedExitCode(value) {
  if (typeof value === 'string' && /^-?\d+$/u.test(value)) value = Number(value);
  return Number.isSafeInteger(value) ? value : null;
}

function toolResultStatus(record, block, ownsRecordResultMetadata) {
  // The session ended before the call returned; the client recorded no outcome.
  if (ownsRecordResultMetadata && record?.toolDenialKind === 'interrupted') return 'incomplete';
  if (ownsRecordResultMetadata && record?.toolDenialKind) return 'declined';
  if (block?.is_error === true) return 'failed';
  if (ownsRecordResultMetadata && record?.toolUseResult?.interrupted === true) return 'failed';
  return block ? 'success' : '';
}

// Progress and unknown records have no modeled projection. Limit their
// fallback to payload fields, leaving envelope IDs and metadata out. The
// message content blocks, when present, already own their search text.
function fallbackRecordContent(record, blocks) {
  if (['assistant', 'user', 'system', 'attachment', 'queue-operation',
    'last-prompt', 'custom-title', 'ai-title', 'agent-name'].includes(record.type)
    || !FALLBACK_KEYS.some(key => record[key] != null)) return null;
  function payload(value, omitContent = false) {
    const fields = { type: value.type };
    for (const key of FALLBACK_KEYS) {
      if (key === 'message' || (omitContent && key === 'content')) continue;
      if (value[key] != null && !fallbackData(key, value)) fields[key] = value[key];
    }
    return fields;
  }
  function envelope(value, omitContent = false) {
    const fields = payload(value);
    fields.message = isPlainObject(value.message) ? payload(value.message, omitContent) : value.message;
    return fields;
  }
  const content = envelope(record, blocks.length > 0);
  // Agent progress embeds a second record. Its content has no separate
  // block projection, but its envelope and message IDs are still metadata.
  if (record.type === 'progress' && record.data?.type === 'agent_progress' && isPlainObject(record.data.message)) {
    content.data = payload(record.data);
    content.data.message = envelope(record.data.message);
  }
  return content;
}

function rawPreview(record, blocks, payloadType, fallback) {
  if (record.type === 'assistant' || record.type === 'user' || (fallback && blocks.length)) {
    const text = blocks.map((block) => isFallbackBlock(block) ? blockSearchText(block) : blockText(block, 4000))
      .filter(Boolean).join('\n');
    if (text || blocks.some(isFallbackBlock)) return truncate(text || payloadType);
  }
  if (record.type === 'system') return truncate(record.content || record.subtype || 'system');
  if (record.type === 'attachment') return truncate(collectText(record.attachment, 4000) || payloadType);
  if (record.type === 'queue-operation') return truncate(record.content || record.operation || payloadType);
  if (record.type === 'last-prompt') return truncate(record.lastPrompt || payloadType);
  if (record.type === 'custom-title') return truncate(record.customTitle || payloadType);
  if (record.type === 'ai-title') return truncate(record.aiTitle || payloadType);
  if (record.type === 'agent-name') return truncate(record.agentName || payloadType);
  if (fallback) return truncate(blockSearchText(fallback) || payloadType);
  return truncate(collectText(record, 4000) || payloadType || record.type);
}

function exactTextFingerprint(value) {
  if (typeof value !== 'string') return '';
  return `${value.length}:${crypto.createHash('sha256').update(value, 'utf16le').digest('hex')}`;
}

function exactAttributionSkill(value) {
  if (typeof value !== 'string' || !value || value !== value.trim() || value.length > 512) return '';
  return value;
}

function exactPlanEvidence(record) {
  if (!isPlainObject(record)) return null;
  const requestByBlock = {};
  normalizedContentBlocks(record).forEach((block, blockIndex) => {
    if (block.type !== 'tool_use' || block.name !== 'ExitPlanMode') return;
    const fingerprint = exactTextFingerprint(block.input?.plan);
    if (fingerprint) requestByBlock[blockIndex] = fingerprint;
  });
  const result = exactTextFingerprint(record.toolUseResult?.plan);
  if (!Object.keys(requestByBlock).length && !result) return null;
  return Object.freeze({
    requestByBlock: Object.freeze(requestByBlock),
    result,
  });
}

function singleTagValue(text, tag) {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const start = text.indexOf(open);
  if (start < 0 || text.indexOf(open, start + open.length) >= 0) return null;
  const end = text.indexOf(close, start + open.length);
  if (end < 0 || text.indexOf(close, end + close.length) >= 0) return null;
  return text.slice(start + open.length, end);
}

function exactNotificationEvidence(record) {
  const text = record?.type === 'queue-operation' ? record.content
    : record?.type === 'user' ? record.message?.content : null;
  if (typeof text !== 'string' || !text.includes('<task-id>')) return null;
  // Workflow, MCP and Monitor require identical source text. Agent and
  // Bash compare normalized fields, ignoring whitespace between tags.
  const fields = ['summary', 'output-file', 'result', 'recovery']
    .map(tag => exactTextFingerprint((singleTagValue(text, tag) || '').trim()));
  return Object.freeze({ source: exactTextFingerprint(text), fields: Object.freeze(fields) });
}

// Only exceptional records need a second projection. Keep redacted text by
// source block so a sibling's input/result can never enter the wrong event.
function deepSearchEvidence(record, blocks) {
  if (!jsonExceedsDepth(record, DISPLAY_DEPTH)) return null;
  const result = record.toolUseResult;
  return {
    blocks: blocks.map(block => {
      // Protocol can own a whole tool_use block, including in mixed user
      // content. Main and Raw consume only the separate argument projection.
      const search = { text: blockSearchText(block), structured: stringifySearchValue(block, { contentBlock: true }) };
      if (block.type === 'tool_use') {
        search.input = stringifySearchValue(block.input && typeof block.input === 'object' ? block.input : {});
      }
      return search;
    }),
    result: result && typeof result === 'object' ? stringifySearchValue(result) : '',
    // Accepted Bash diffs have their own projection in the Logical Event.
    withoutDiff: result?.bashEditDiff == null ? undefined : stringifySearchValue(
      Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'bashEditDiff')),
    ),
  };
}

// The desktop app marks prompts it submits on its own, such as resuming after
// a usage limit. SDK-submitted prompts remain the caller's own messages.
function isHostGeneratedPrompt(raw) {
  const turnOrigin = raw.parsed?.turnOrigin;
  return (turnOrigin?.kind ?? turnOrigin) === 'host_synthetic' && raw.originKind !== 'human';
}

// A forked transcript keeps the parent's ID on copied rows as session_id. Some
// clients write only that field on their own rows, so a session is not its own
// origin whichever field names it.
function copiedFromSession(raw) {
  const { session_id: origin, sessionId } = raw.parsed || {};
  return origin && origin !== sessionId && origin !== raw.sourceSessionId ? String(origin) : '';
}

function makeClaudeRawEvent(record, lineNumber, relFile, analyzerSessionId, sourceSessionId, options = {}) {
  const parseError = String(options.parseError || '');
  const rawText = parseError ? String(options.rawText || '').slice(0, TEXT_LIMIT) : '';
  const planEvidence = parseError ? null : exactPlanEvidence(record);
  const notificationEvidence = parseError ? null : exactNotificationEvidence(record);
  const originalBlocks = normalizedContentBlocks(record);
  const deepSearch = parseError ? null : deepSearchEvidence(record, originalBlocks);
  const embeddedImages = parseError ? [] : claudeEmbeddedImages(record, { file: relFile, line: lineNumber });
  const parsed = parseError ? null : sanitizeLogicalDetailValue(record, { maxDepth: DISPLAY_DEPTH });
  externalizeResultImage(parsed);
  const searchRecord = deepSearch ? record : parsed;
  record = parsed;
  const hasPlainRecord = isPlainObject(record);
  record = hasPlainRecord ? record : {};
  const blocks = normalizedContentBlocks(record);
  const payloadType = parseError
    ? 'malformed_json'
    : hasPlainRecord
      ? primaryPayloadType(record, blocks)
      : 'unknown';
  const toolCalls = blocks
    .map((block, blockIndex) => ({ block, blockIndex }))
    .filter(({ block }) => block.type === 'tool_use')
    .map(({ block, blockIndex }) => ({
      blockIndex,
      id: exactToolId(originalBlocks[blockIndex]?.id, block.id),
      name: String(block.name || ''),
      input: block.input && typeof block.input === 'object' ? block.input : {},
      caller: block.caller && typeof block.caller === 'object' ? block.caller : null,
    }));
  const toolResultBlocks = blocks
    .map((block, blockIndex) => ({ block, blockIndex }))
    .filter(({ block }) => block.type === 'tool_result');
  const ownsRecordResultMetadata = toolResultBlocks.length === 1;
  const toolResults = toolResultBlocks
    .map(({ block, blockIndex }) => ({
      blockIndex,
      id: exactToolId(originalBlocks[blockIndex]?.tool_use_id, block.tool_use_id),
      content: block.content,
      isError: block.is_error === true,
      status: toolResultStatus(record, block, ownsRecordResultMetadata),
    }));
  const firstToolCall = toolCalls[0] || null;
  const firstToolResult = toolResults[0] || null;
  const messageText = blocks
    .filter((block) => ['text', 'thinking', 'tool_result'].includes(block.type))
    .map((block) => blockText(block))
    .filter(Boolean)
    .join('\n');
  const toolResultText = firstToolResult ? blockText(blocks[firstToolResult.blockIndex]) : '';
  const source = { file: relFile, line: lineNumber };
  const touchedFiles = [...new Set(toolCalls.flatMap((call) => toolInputFiles(call.name, call.input)))];
  const commandText = firstToolCall ? commandTextFromToolUse(blocks[firstToolCall.blockIndex]) : '';
  const attributionSkill = record.type === 'assistant'
    ? exactAttributionSkill(record.attributionSkill)
    : '';
  const structuredResult = record.toolUseResult && typeof record.toolUseResult === 'object'
    ? record.toolUseResult
    : null;
  const stdout = structuredResult ? stringifyValue(structuredResult.stdout) : '';
  const stderr = structuredResult ? stringifyValue(structuredResult.stderr) : '';
  const fallback = fallbackRecordContent(record, blocks);
  const searchText = [
    parseError,
    rawText,
    ...blocks.map((block, i) => block.type === 'tool_use' ? ''
      : deepSearch?.blocks[i].text ?? blockSearchText(block)),
    fallback ? blockSearchText(deepSearch ? fallbackRecordContent(searchRecord, blocks) : fallback) : '',
    commandText,
    ...toolCalls.map((call) => `${call.name}\n${deepSearch?.blocks[call.blockIndex].input ?? stringifySearchValue(call.input)}`),
    firstToolResult ? deepSearch?.blocks[firstToolResult.blockIndex].text ?? blockSearchText(blocks[firstToolResult.blockIndex]) : '',
    deepSearch?.result ?? stringifySearchValue(structuredResult),
    record.type === 'system' ? stringifySearchValue({
      subtype: searchRecord.subtype,
      content: searchRecord.content,
      level: searchRecord.level,
      compactMetadata: searchRecord.compactMetadata,
    }) : '',
    record.type === 'attachment' ? stringifySearchValue(searchRecord.attachment) : '',
    record.type === 'queue-operation' ? String(record.content || '') : '',
    record.type === 'last-prompt' ? String(record.lastPrompt || '') : '',
    record.type === 'custom-title' ? String(record.customTitle || '') : '',
    record.type === 'ai-title' ? String(record.aiTitle || '') : '',
    record.type === 'agent-name' ? String(record.agentName || '') : '',
    attributionSkill,
  ].filter(Boolean).join('\n');

  const raw = {
    rawId: `${analyzerSessionId}:raw:${lineNumber}`,
    sessionId: analyzerSessionId,
    sourceSessionId,
    sourceKind: CLAUDE_SOURCE_KIND,
    sourceClientVersion: String(record.version || ''),
    line: lineNumber,
    rawIndex: lineNumber,
    source,
    sourceLocator: claudeSourceLocator(source),
    timestamp: safeIso(record.timestamp),
    turnId: String(record.promptId || ''),
    promptId: String(record.promptId || ''),
    uuid: String(record.uuid || ''),
    parentUuid: String(record.parentUuid || ''),
    logicalParentUuid: String(record.logicalParentUuid || ''),
    recordType: parseError ? 'malformed' : hasPlainRecord ? String(record.type || '') : 'unknown',
    payloadType,
    canonicalType: payloadType,
    role: String(record.message?.role || (record.type === 'assistant' ? 'assistant' : record.type === 'user' ? 'user' : 'system')),
    typeKey: `${record.type || ''}:${payloadType}`,
    messageId: String(record.message?.id || ''),
    model: String(record.message?.model || record.model || ''),
    provider: String(record.message?.provider || record.provider || ''),
    effort: String(record.effort || record.message?.effort || ''),
    attributionSkill,
    callId: String(firstToolCall?.id || firstToolResult?.id || ''),
    toolName: String(firstToolCall?.name || ''),
    status: String(firstToolResult?.status || ''),
    messageText,
    searchText,
    preview: parseError
      ? truncate(rawText || parseError)
      : hasPlainRecord
        ? rawPreview(record, blocks, payloadType, fallback)
        : truncate(parsed === null ? 'null' : stringifyValue(parsed)),
    commandText,
    stdout,
    stderr,
    aggregatedOutput: toolResultText,
    output: toolResultText,
    exitCode: ownsRecordResultMetadata
      ? recordedExitCode(structuredResult?.exitCode) ?? recordedExitCode(structuredResult?.exit_code)
      : null,
    durationMs: ownsRecordResultMetadata
      ? recordedDuration(structuredResult?.durationMs, structuredResult?.duration_ms)
      : null,
    touchedFiles,
    contentBlocks: blocks,
    ...(embeddedImages.length ? { embeddedImages } : {}),
    toolCalls,
    toolResults,
    toolUseResult: record.toolUseResult,
    toolDenialKind: String(record.toolDenialKind || ''),
    sourceToolAssistantUUID: String(record.sourceToolAssistantUUID || ''),
    isMeta: record.isMeta === true,
    isCompactSummary: record.isCompactSummary === true,
    isApiErrorMessage: record.isApiErrorMessage === true,
    isSynthetic: record.message?.model === '<synthetic>',
    isSidechain: record.isSidechain === true,
    interruptedByShutdown: record.interruptedByShutdown === true,
    originKind: String(record.origin?.kind || ''),
    promptSource: String(record.promptSource || ''),
    agentId: String(record.agentId || record.toolUseResult?.agentId || ''),
    usage: record.message?.usage && typeof record.message.usage === 'object' ? record.message.usage : null,
    parseError,
    rawText,
    parsed: parseError ? null : parsed,
  };
  if (planEvidence) {
    Object.defineProperty(raw, '_exactPlanEvidence', {
      value: planEvidence,
    });
  }
  if (notificationEvidence) {
    Object.defineProperty(raw, '_exactNotificationEvidence', { value: notificationEvidence });
  }
  if (deepSearch) {
    Object.defineProperty(raw, '_depthLimited', { value: true });
    Object.defineProperty(raw, '_deepSearch', { value: deepSearch });
  }
  return raw;
}

function rawEventsForLogicalEvent(session, event) {
  const byId = new Map((session?.rawEvents || []).map((raw) => [raw.rawId, raw]));
  return (event?.rawRefs || []).map((ref) => byId.get(ref.rawId)).filter(Boolean);
}

module.exports = {
  CANONICAL_SCHEMA_VERSION,
  CLAUDE_SOURCE_KIND,
  JSONL_LINE_LOCATOR_TYPE,
  blockText,
  blockSearchText,
  claudeRawRef,
  claudeBashEditDiff,
  claudeSourceLocator,
  collectText,
  copiedFromSession,
  deltaNamesFile,
  isHostGeneratedPrompt,
  isPlainObject,
  makeClaudeRawEvent,
  normalizedContentBlocks,
  rawEventsForLogicalEvent,
  recordedDuration,
  safeIso,
  sameRecordedCommand,
  singleToolResultText,
  singleTagValue,
  stringifyValue,
  stringifySearchValue,
  taskStopReceiptEchoesResult,
  toolInputFiles,
  truncate,
};
