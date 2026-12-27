'use strict';

const DESKTOP_PLAN_TOOL = 'mcp__ccd_turn__update_plan';

function createClaudeLogicalBuilder(deps) {
  const {
    CANONICAL_SCHEMA_VERSION,
    CLAUDE_SOURCE_KIND,
    blockText,
    blockSearchText,
    claudeBashEditDiff,
    copiedFromSession,
    deltaNamesFile,
    isHostGeneratedPrompt,
    rawRef,
    recordedDuration,
    sameRecordedCommand,
    singleTagValue,
    stringifyValue,
    stringifySearchValue,
    taskStopReceiptEchoesResult,
    toolInputFiles,
    truncate,
  } = deps;

  function humanize(value) {
    const text = String(value || '').replace(/[_-]+/g, ' ').trim();
    return text ? `${text[0].toUpperCase()}${text.slice(1)}` : 'Protocol';
  }

  function unique(values) {
    return [...new Set(values.filter(Boolean))];
  }

  function uniqueRawRefs(raws) {
    const refs = [];
    const seen = new Set();
    for (const raw of raws.filter(Boolean)) {
      if (seen.has(raw.rawId)) continue;
      seen.add(raw.rawId);
      refs.push(rawRef(raw));
    }
    return refs.sort((left, right) => Number(left.line || 0) - Number(right.line || 0));
  }

  function createEvent(fields) {
    const raws = fields.raws || [];
    const rawRefs = uniqueRawRefs(raws);
    const preview = String(fields.preview || '').trim();
    const attributionSkills = unique(raws.map((raw) => raw?.attributionSkill));
    const provenance = attributionSkills.length === 1
      ? { attributionSkill: attributionSkills[0] }
      : null;
    const searchText = [String(fields.searchText || preview).trim(), provenance?.attributionSkill]
      .filter(Boolean)
      .join('\n');
    const runtimeRaw = raws.find((raw) => raw?.provider || raw?.model || raw?.effort) || null;
    return {
      id: fields.id,
      schemaVersion: CANONICAL_SCHEMA_VERSION,
      sourceKind: CLAUDE_SOURCE_KIND,
      timestamp: fields.timestamp || '',
      turnId: fields.turnId || '',
      kind: fields.kind || 'event',
      subtype: fields.subtype || '',
      layer: fields.layer || 'main',
      role: fields.role || '',
      label: fields.label || humanize(fields.kind),
      preview,
      searchText,
      severity: fields.severity || 'normal',
      status: fields.status || '',
      toolName: fields.toolName || '',
      hasLongOutput: preview.length > 800 || searchText.length > 1600,
      hasReadableReasoning: Boolean(fields.hasReadableReasoning),
      touchedFiles: unique(fields.touchedFiles || []),
      ...(fields.bashEditFiles?.length ? { bashEditFiles: unique(fields.bashEditFiles) } : {}),
      outputStats: fields.outputStats || {},
      tokenUsage: fields.tokenUsage || [],
      usageLimits: fields.usageLimits || [],
      rawRefs,
      channels: unique(fields.channels || (fields.raws || []).map((raw) => raw.recordType)),
      tags: unique(fields.tags || []),
      source: rawRefs[0] || null,
      sourceLocator: rawRefs[0]?.sourceLocator || null,
      _sourceOrder: fields.sourceOrder || 0,
      provider: String(fields.provider || runtimeRaw?.provider || ''),
      model: String(fields.model || runtimeRaw?.model || ''),
      effort: String(fields.effort || runtimeRaw?.effort || ''),
      ...(provenance ? { provenance } : {}),
      ...(fields.callId ? { callId: fields.callId } : {}),
      ...(fields.resultRef ? { resultRef: fields.resultRef } : {}),
      ...(fields.agentId ? { agentId: fields.agentId } : {}),
      ...(fields.messageId ? { messageId: fields.messageId } : {}),
      ...(fields.blockIndex != null ? { blockIndex: fields.blockIndex } : {}),
      ...(fields.sourceToolName ? { sourceToolName: fields.sourceToolName } : {}),
      ...(fields.lifecycle ? { lifecycle: fields.lifecycle } : {}),
      ...(fields.planSnapshot ? { planSnapshot: fields.planSnapshot } : {}),
    };
  }

  function resolveTurnIds(raws) {
    const byUuid = new Map(raws.filter((raw) => raw.uuid).map((raw) => [raw.uuid, raw]));
    const memo = new Map();
    function resolve(raw, visiting = new Set()) {
      if (!raw) return '';
      if (raw.promptId) return raw.promptId;
      if (memo.has(raw.rawId)) return memo.get(raw.rawId);
      if (!raw.parentUuid || visiting.has(raw.uuid)) return '';
      visiting.add(raw.uuid);
      const value = resolve(byUuid.get(raw.parentUuid), visiting);
      memo.set(raw.rawId, value);
      return value;
    }
    for (const raw of raws) raw.turnId = resolve(raw);
  }

  function notificationOutcome(lifecycle) {
    if (!lifecycle?.terminal) return 'in_progress';
    const status = String(lifecycle.terminal.status || '').toLowerCase();
    if (['failed', 'error'].includes(status)) return 'failed';
    if (status === 'declined') return 'declined';
    if (['cancelled', 'canceled', 'stopped'].includes(status)) return 'incomplete';
    if (lifecycle.kind === 'background_command'
        && lifecycle.terminal.exitCode != null
        && lifecycle.terminal.exitCode !== 0) return 'failed';
    return ['completed', 'success'].includes(status) ? 'success' : 'incomplete';
  }

  function resultStatus(match, lifecycle = null) {
    if (!match) return 'incomplete';
    const { raw: result, result: resultBlock } = match;
    const ownsResultMetadata = hasUniqueStructuredResultOwner(match);
    if (resultBlock.status === 'incomplete') return 'incomplete';
    if ((ownsResultMetadata && result.toolDenialKind) || resultBlock.status === 'declined') return 'declined';
    if (resultBlock.isError || resultBlock.status === 'failed') return 'failed';
    if (ownsResultMetadata && result.exitCode != null && result.exitCode !== 0) return 'failed';
    if (lifecycle) return notificationOutcome(lifecycle);
    return 'success';
  }

  function hasUniqueStructuredResultOwner(resultMatch) {
    if (!resultMatch) return false;
    const blocks = resultMatch.raw.toolResults || [];
    return blocks.length === 1 && blocks[0].blockIndex === resultMatch.result.blockIndex;
  }

  function uniquelyOwnedStructuredResult(resultMatch) {
    if (!hasUniqueStructuredResultOwner(resultMatch)) return null;
    const structured = resultMatch.raw.toolUseResult;
    return structured && typeof structured === 'object' && !Array.isArray(structured)
      ? structured
      : null;
  }

  function hasExactPlanEcho(callRaw, call, resultMatch) {
    const request = callRaw._exactPlanEvidence?.requestByBlock?.[call.blockIndex] || '';
    const result = resultMatch?.raw?._exactPlanEvidence?.result || '';
    return Boolean(request && result && request === result);
  }

  function toolKind(name) {
    const normalized = String(name || '').toLowerCase();
    if (['bash', 'powershell'].includes(normalized)) return 'command';
    if (normalized === 'read') return 'read';
    if (['write', 'edit', 'multiedit', 'notebookedit'].includes(normalized)) return 'patch';
    if (['websearch', 'webfetch'].includes(normalized)) return 'web_search';
    if (['agent', 'sendmessage'].includes(normalized)) return 'agent_coordination';
    if (/^(mcp__|mcp:)/.test(normalized)) return 'mcp_call';
    return 'other_tool_call';
  }

  function isTaskPlanTool(name) {
    return ['TaskCreate', 'TaskUpdate', DESKTOP_PLAN_TOOL].includes(String(name || ''));
  }

  function toolLabel(kind, name, status, lifecycle = null) {
    if (lifecycle?.kind === 'background_command') {
      if (status === 'failed') return 'Failed background command';
      if (status === 'incomplete' && lifecycle.terminal?.status === 'stopped') return 'Stopped background command';
      if (status === 'incomplete') return 'Incomplete background command';
      return 'Background command';
    }
    if (lifecycle?.kind === 'async_agent') return 'Async agent';
    if (lifecycle?.kind === 'async_workflow') return 'Async workflow';
    if (isTaskPlanTool(name)) return 'Plan update';
    if (kind === 'command') {
      if (status === 'failed') return 'Failed command';
      if (status === 'declined') return 'Declined command';
      if (status === 'incomplete') return 'Incomplete command';
      return 'Command';
    }
    if (kind === 'patch') {
      if (status === 'failed') return 'Patch failed';
      if (status === 'declined') return 'Patch declined';
      if (status === 'incomplete') return 'Incomplete patch';
      return 'Patch applied';
    }
    if (kind === 'read') return 'Read';
    if (kind === 'web_search') return String(name).toLowerCase() === 'webfetch' ? 'Web fetch' : 'Web search';
    if (kind === 'agent_coordination') return 'Agent coordination';
    if (kind === 'mcp_call') return 'MCP call';
    if (name === 'AskUserQuestion') return 'User input';
    return 'Other tool call';
  }

  // Report only what the request states. Deriving the resulting plan would
  // require app-side rules that the transcript does not record.
  function desktopPlanPreview(input) {
    if (Array.isArray(input.items)) {
      const items = input.items.filter((item) => item && typeof item.content === 'string');
      const current = items.find((item) => item.status === 'in_progress')
        || items.find((item) => item.status === 'pending') || items.at(-1);
      if (!current) return '';
      const completed = items.filter((item) => item.status === 'completed').length;
      return `${completed}/${items.length} · ${current.content}`;
    }
    const steps = Array.isArray(input.done) ? input.done.filter(Number.isSafeInteger) : [];
    return [
      input.advance === true ? 'advance' : '',
      steps.length ? `done ${steps.join(', ')}` : '',
      Number.isSafeInteger(input.start) ? `start ${input.start}` : '',
    ].filter(Boolean).join(' · ');
  }

  function toolPreview(call, kind) {
    const input = call.input || {};
    if (call.name === 'AskUserQuestion' && Array.isArray(input.questions)) {
      const prompts = input.questions.slice(0, 16)
        .map((item) => typeof item?.question === 'string' ? item.question.slice(0, 240).trim() : '')
        .filter(Boolean);
      return prompts.length ? truncate(prompts.join(' · ')) : call.name;
    }
    if (call.name === 'TaskCreate') return truncate(input.subject || input.description || call.name);
    if (call.name === 'TaskUpdate') {
      const task = input.taskId ? `Task #${input.taskId}` : call.name;
      return truncate(input.status ? `${task} → ${input.status}` : task);
    }
    if (call.name === DESKTOP_PLAN_TOOL) return truncate(desktopPlanPreview(input) || call.name);
    if (call.name === 'ExitPlanMode') return truncate(input.plan || call.name);
    if (call.name === 'SendMessage') return truncate(input.summary || input.message || input.content || call.name);
    if (kind === 'command') return truncate(input.command || input.description || call.name);
    if (kind === 'read') return truncate(input.file_path || input.filePath || input.path || call.name);
    if (kind === 'patch') return truncate(input.file_path || input.filePath || input.path || input.notebook_path || call.name);
    if (kind === 'web_search') return truncate(input.query || input.url || input.prompt || call.name);
    if (kind === 'agent_coordination') return truncate(input.description || input.prompt || input.subagent_type || call.name);
    return truncate(input.description || input.query || input.path || input.file_path || stringifyValue(input, 4000) || call.name);
  }

  function attachmentToolUseId(raw) {
    const attachment = raw?.parsed?.attachment;
    return String(attachment?.toolUseID || attachment?.toolUseId || attachment?.tool_use_id || '');
  }

  function fileDeltaMessageId(raw) {
    const record = raw?.parsed || {};
    return String(record.messageId || record.messageID || record.sourceToolAssistantUUID || '');
  }

  function appendIndexedValue(index, key, value) {
    if (!key) return;
    const matches = index.get(key) || [];
    matches.push(value);
    index.set(key, matches);
  }

  function buildSupplementalIndex(raws) {
    const fileHistoryByMessageId = new Map();
    const attachmentsByCallId = new Map();
    const planModeExitByParentUuid = new Map();
    const uuidCounts = new Map();
    for (const raw of raws) {
      if (raw.uuid) uuidCounts.set(raw.uuid, (uuidCounts.get(raw.uuid) || 0) + 1);
    }
    for (const raw of raws) {
      if (raw.recordType === 'file-history-delta') {
        appendIndexedValue(fileHistoryByMessageId, fileDeltaMessageId(raw), raw);
      } else if (raw.recordType === 'attachment') {
        appendIndexedValue(attachmentsByCallId, attachmentToolUseId(raw), raw);
        if (
          raw.payloadType === 'plan_mode_exit'
          && raw.parentUuid
          && raw.parsed?.attachment?.planExists === true
        ) {
          appendIndexedValue(planModeExitByParentUuid, raw.parentUuid, raw);
        }
      }
    }
    return {
      attachmentsByCallId,
      fileHistoryByMessageId,
      planModeExitByParentUuid,
      uuidCounts,
    };
  }

  function supplementalRowsForCall(index, callRaw, call, resultMatch, callIdentityUnique) {
    const rows = [];
    if (callRaw.toolCalls.length === 1 && callRaw.uuid) {
      rows.push(...(index.fileHistoryByMessageId.get(callRaw.uuid) || []));
    }
    if (call.id && callIdentityUnique) {
      rows.push(...(index.attachmentsByCallId.get(call.id) || []));
    }
    if (
      call.name === 'ExitPlanMode'
      && resultMatch
      && resultStatus(resultMatch) === 'success'
      && resultMatch.raw.uuid
      && index.uuidCounts.get(resultMatch.raw.uuid) === 1
    ) {
      rows.push(...(index.planModeExitByParentUuid.get(resultMatch.raw.uuid) || []));
    }
    const seen = new Set();
    return rows.filter((raw) => {
      if (seen.has(raw.rawId)) return false;
      seen.add(raw.rawId);
      return true;
    });
  }

  function blockIdentity(raw, blockIndex) {
    return `${raw.rawId}:block:${blockIndex}`;
  }

  function blockComesAfter(resultMatch, callMatch) {
    if (resultMatch.raw.rawIndex !== callMatch.raw.rawIndex) {
      return resultMatch.raw.rawIndex > callMatch.raw.rawIndex;
    }
    return resultMatch.result.blockIndex > callMatch.call.blockIndex;
  }

  function buildToolCorrelation(raws) {
    const callByBlock = new Map();
    const callsById = new Map();
    const resultsById = new Map();
    for (const raw of raws) {
      // Request mirrors repeat tool IDs and can fill in placeholder results.
      if (raw.recordType !== 'assistant' && raw.recordType !== 'user') continue;
      for (const call of raw.toolCalls || []) {
        const match = { raw, call };
        callByBlock.set(blockIdentity(raw, call.blockIndex), match);
        if (call.id) appendIndexedValue(callsById, call.id, match);
      }
      for (const result of raw.toolResults || []) {
        if (result.id) appendIndexedValue(resultsById, result.id, { raw, result });
      }
    }

    const uniqueCallIds = new Set();
    const resultByCallBlock = new Map();
    const matchedResultBlocks = new Set();
    for (const [callId, calls] of callsById) {
      if (calls.length !== 1) continue;
      uniqueCallIds.add(callId);
      const results = resultsById.get(callId) || [];
      if (results.length !== 1 || !blockComesAfter(results[0], calls[0])) continue;
      const callKey = blockIdentity(calls[0].raw, calls[0].call.blockIndex);
      const resultKey = blockIdentity(results[0].raw, results[0].result.blockIndex);
      resultByCallBlock.set(callKey, results[0]);
      matchedResultBlocks.add(resultKey);
    }
    return {
      callByBlock,
      matchedResultBlocks,
      resultByCallBlock,
      uniqueCallIds,
    };
  }

  function tagCount(text, marker) {
    let count = 0;
    let offset = 0;
    while (offset < text.length) {
      const index = text.indexOf(marker, offset);
      if (index < 0) break;
      count += 1;
      offset = index + marker.length;
    }
    return count;
  }

  function trustedTaskNotificationText(raw) {
    if (!raw._exactNotificationEvidence) return '';
    if (
      raw.recordType === 'queue-operation'
      && ['enqueue', 'remove'].includes(raw.payloadType)
      && typeof raw.parsed?.content === 'string'
    ) return raw.parsed.content;
    if (
      raw.recordType === 'user'
      && raw.originKind === 'task-notification'
      && raw.promptSource === 'system'
      && typeof raw.parsed?.message?.content === 'string'
    ) return raw.parsed.message.content;
    return '';
  }

  function numericUsageValue(usageText, tag) {
    const value = singleTagValue(usageText, tag);
    if (value == null || !/^\d+$/.test(value.trim())) return null;
    const number = Number(value.trim());
    return Number.isSafeInteger(number) ? number : null;
  }

  const WORKFLOW_TERMINAL_TAGS = new Set([
    'task-id',
    'tool-use-id',
    'output-file',
    'status',
    'summary',
    'result',
    'recovery',
    'usage',
  ]);
  const WORKFLOW_USAGE_TAGS = new Set([
    'agent_count',
    'agents_done',
    'agents_error',
    'agents_skipped',
    'agents_empty_result',
    'total_tokens',
    'subagent_tokens',
    'tool_uses',
    'duration_ms',
  ]);

  function parseStrictFlatTags(text, allowedTags, nestedTag) {
    const values = new Map();
    let offset = 0;
    while (offset < text.length) {
      while (/\s/u.test(text[offset] || '')) offset += 1;
      if (offset >= text.length) break;
      const opening = text.slice(offset).match(/^<([A-Za-z][A-Za-z0-9_-]*)>/u);
      if (!opening || !allowedTags.has(opening[1]) || values.has(opening[1])) return null;
      const tag = opening[1];
      const openText = opening[0];
      const closeText = `</${tag}>`;
      const closeOffset = text.indexOf(closeText, offset + openText.length);
      if (closeOffset < 0) return null;
      const value = text.slice(offset + openText.length, closeOffset);
      if (tag === nestedTag) {
        if (!parseStrictFlatTags(value, WORKFLOW_USAGE_TAGS, '')) return null;
      } else if (/[<>]/u.test(value)) {
        return null;
      }
      values.set(tag, value);
      offset = closeOffset + closeText.length;
    }
    return values;
  }

  function strictWorkflowTerminal(notification) {
    const text = String(notification?.sourceText || '').trim();
    const opening = '<task-notification>';
    const closing = '</task-notification>';
    if (!text.startsWith(opening) || !text.endsWith(closing)) return false;
    const values = parseStrictFlatTags(
      text.slice(opening.length, -closing.length),
      WORKFLOW_TERMINAL_TAGS,
      'usage',
    );
    if (!values) return false;
    const evidence = [values.get('output-file'), values.get('result'), values.get('recovery')]
      .some((value) => typeof value === 'string' && value.trim());
    if (!evidence) return false;
    const usageText = values.get('usage') || '';
    const usage = parseStrictFlatTags(usageText, WORKFLOW_USAGE_TAGS, '');
    if (!usage) return false;
    const requiredUsageTags = [
      'agent_count',
      'agents_done',
      'agents_error',
      'agents_skipped',
      'agents_empty_result',
      'tool_uses',
      'duration_ms',
    ];
    if (requiredUsageTags.some((tag) => numericUsageValue(usageText, tag) == null)) return false;
    if (
      numericUsageValue(usageText, 'total_tokens') == null
      && numericUsageValue(usageText, 'subagent_tokens') == null
    ) return false;
    return true;
  }

  function taskIdentifier(value) {
    if (typeof value !== 'string') return '';
    const identifier = value.trim();
    return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(identifier) ? identifier : '';
  }

  function taskNotificationIdentity(raw) {
    const sourceText = trustedTaskNotificationText(raw);
    const text = sourceText.trim();
    if (!text.startsWith('<task-notification>') || !text.endsWith('</task-notification>')) return null;
    const taskId = taskIdentifier(singleTagValue(text, 'task-id')?.trim() || '');
    const toolUseId = taskIdentifier(singleTagValue(text, 'tool-use-id')?.trim() || '');
    if (!taskId || !toolUseId) return null;
    return { taskId, toolUseId, sourceText };
  }

  function parseTaskNotification(raw) {
    const text = trustedTaskNotificationText(raw).trim();
    if (!text.startsWith('<task-notification>') || !text.endsWith('</task-notification>')) return null;
    if (text.indexOf('<task-notification>', '<task-notification>'.length) >= 0) return null;
    if (text.indexOf('</task-notification>') !== text.length - '</task-notification>'.length) return null;
    if (['task-id', 'tool-use-id', 'output-file', 'status', 'summary', 'result', 'recovery', 'usage'].some((tag) => {
      const opens = tagCount(text, `<${tag}>`);
      const closes = tagCount(text, `</${tag}>`);
      return opens !== closes || opens > 1;
    })) return null;
    const taskId = singleTagValue(text, 'task-id')?.trim() || '';
    const toolUseId = singleTagValue(text, 'tool-use-id')?.trim() || '';
    const status = singleTagValue(text, 'status')?.trim().toLowerCase() || '';
    const summary = singleTagValue(text, 'summary')?.trim() || '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(taskId)) return null;
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(toolUseId)) return null;
    if (!['completed', 'success', 'failed', 'error', 'declined', 'cancelled', 'canceled', 'stopped'].includes(status)) return null;
    if (!summary || summary.length > 4000) return null;
    const outputFile = (singleTagValue(text, 'output-file') || '').trim();
    const result = (singleTagValue(text, 'result') || '').trim();
    const recovery = (singleTagValue(text, 'recovery') || '').trim();
    const usageText = singleTagValue(text, 'usage') || '';
    if (usageText && [
      'agent_count',
      'agents_done',
      'agents_error',
      'agents_skipped',
      'agents_empty_result',
      'total_tokens',
      'subagent_tokens',
      'tool_uses',
      'duration_ms',
    ].some((tag) => {
      const opens = tagCount(usageText, `<${tag}>`);
      const closes = tagCount(usageText, `</${tag}>`);
      return opens !== closes || opens > 1;
    })) return null;
    const usage = usageText ? {
      agentCount: numericUsageValue(usageText, 'agent_count'),
      agentsDone: numericUsageValue(usageText, 'agents_done'),
      agentsError: numericUsageValue(usageText, 'agents_error'),
      agentsSkipped: numericUsageValue(usageText, 'agents_skipped'),
      agentsEmptyResult: numericUsageValue(usageText, 'agents_empty_result'),
      totalTokens: numericUsageValue(usageText, 'total_tokens'),
      subagentTokens: numericUsageValue(usageText, 'subagent_tokens'),
      toolUses: numericUsageValue(usageText, 'tool_uses'),
      durationMs: numericUsageValue(usageText, 'duration_ms'),
    } : null;
    const exitMatch = summary.match(/\(exit code (-?\d+)\)\s*$/i)
      || (status === 'failed' ? summary.match(/ failed with exit code (-?\d+)\s*$/i) : null);
    const exitCode = exitMatch && Number.isSafeInteger(Number(exitMatch[1])) ? Number(exitMatch[1]) : null;
    // Compare free text before redaction and clipping. IDs, status and
    // counters retain their existing validated, normalized semantics.
    const fingerprint = JSON.stringify({
      taskId,
      toolUseId,
      status,
      fields: raw._exactNotificationEvidence.fields,
      usage,
      exitCode,
    });
    return {
      raw,
      valid: true,
      sourceText: trustedTaskNotificationText(raw),
      taskId,
      toolUseId,
      outputFile: outputFile.slice(0, 4000),
      status,
      summary,
      result: result.slice(0, 16000),
      recovery: recovery.slice(0, 16000),
      usage,
      exitCode,
      fingerprint,
    };
  }

  function resumedAgentId(call, resultMatch) {
    if (call.name !== 'SendMessage' || resultStatus(resultMatch) !== 'success') return '';
    const structured = uniquelyOwnedStructuredResult(resultMatch);
    const target = taskIdentifier(call.input?.to);
    if (!target || target !== call.input.to || structured?.success !== true
        || structured.resumedAgentId !== target
        || (call.input.recipient != null && call.input.recipient !== target)
        || (structured.pin?.id != null && structured.pin.id !== target)) return '';
    return target;
  }

  function mcpBackgroundReceipt(callMatch, resultMatch) {
    if (!hasUniqueStructuredResultOwner(resultMatch) || resultStatus(resultMatch) !== 'success') return null;
    if (!callMatch.call.name.startsWith('mcp__') || !callMatch.raw.uuid
        || resultMatch.raw.parsed?.sourceToolAssistantUUID !== callMatch.raw.uuid) return null;
    const receipt = resultMatch.raw.toolUseResult;
    const content = resultMatch.raw.contentBlocks[resultMatch.result.blockIndex]?.content;
    if (!Array.isArray(receipt) || receipt.length !== 1 || receipt[0]?.type !== 'text'
        || typeof receipt[0].text !== 'string' || !Array.isArray(content)
        || content.length !== 1 || content[0]?.type !== 'text' || content[0].text !== receipt[0].text) return null;
    const match = receipt[0].text.match(/^MCP tool "([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)" is still running after (\d+(?:\.\d+)?)s\. It was moved to the background as task ([A-Za-z0-9][A-Za-z0-9._:-]{0,255}) and keeps running; you'll receive a notification with the result when it completes\. You can keep working in the meantime\. To stop it, use TaskStop with task_id "\4"\. Note: it does not survive exiting this session\.$/u);
    if (!match || `mcp__${match[1]}__${match[2]}` !== callMatch.call.name) return null;
    const duration = Number(match[3]) * 1000;
    if (!Number.isSafeInteger(duration) || duration <= 0) return null;
    return { taskId: match[4], timedOutAfterMs: duration };
  }

  function monitorHasTerminalFields(text) {
    const opening = '<task-notification>';
    const closing = '</task-notification>';
    // Unparseable envelopes still go through the strict rejection path.
    if (!text.startsWith(opening) || !text.endsWith(closing)) return true;
    const body = text.slice(opening.length, -closing.length);
    let offset = 0;
    while (offset < body.length) {
      while (/\s/u.test(body[offset] || '')) offset += 1;
      if (offset === body.length) break;
      const field = body.slice(offset).match(/^<([A-Za-z][A-Za-z0-9_-]*)>/u);
      if (!field) return true;
      if (['status', 'tool-use-id'].includes(field[1])) return true;
      const endTag = `</${field[1]}>`;
      const end = body.indexOf(endTag, offset + field[0].length);
      if (end < 0) return true;
      // Field contents (especially script output in <event>) are opaque
      // here. Their literal tags are not notification-level identity/status.
      offset = end + endTag.length;
    }
    return false;
  }

  // These observed shapes omit call identity (MCP) or add final <event> output
  // (Monitor). Keep admission separate from the older Agent/Bash grammar.
  function backgroundNotification(raw, owner) {
    const sourceText = trustedTaskNotificationText(raw);
    const invalid = { raw, sourceText, valid: false, fingerprint: `invalid:${raw.rawId}` };
    // Independent validation ceiling, not the summary/result display budget.
    if (sourceText.length > 2_048_000) return invalid;
    const text = sourceText.trim();
    const values = parseStrictFlatTags(text.slice('<task-notification>'.length, -'</task-notification>'.length),
      new Set(owner.kind === 'background_mcp'
        ? ['task-id', 'status', 'summary', 'result']
        : ['task-id', 'tool-use-id', 'output-file', 'status', 'summary', 'event']), '');
    if (!values || !text.startsWith('<task-notification>') || !text.endsWith('</task-notification>')) return invalid;
    const status = values.get('status')?.trim();
    const summary = values.get('summary')?.trim();
    const result = values.get(owner.kind === 'monitor' ? 'event' : 'result')?.trim() || '';
    if (values.get('task-id')?.trim() !== owner.taskId || !['completed', 'failed'].includes(status)
        || !summary
        || (owner.kind === 'monitor' && values.get('tool-use-id')?.trim() !== owner.call.id)
        || (owner.kind === 'background_mcp' && !result)) return invalid;
    const omission = '\n[omitted; see raw refs]';
    const bounded = (value, limit) => value.length <= limit ? value
      : `${value.slice(0, limit - omission.length)}${omission}`;
    return { raw, sourceText, valid: true, status,
      summary: bounded(summary, 4000), result: bounded(result, 16000),
      outputFile: (values.get('output-file') || '').trim().slice(0, 4000),
      recovery: '', usage: null, exitCode: null, fingerprint: raw._exactNotificationEvidence.source };
  }

  function launchCandidate(callKey, callMatch, resultMatch) {
    if (!resultMatch || !callMatch.call.id) return null;
    const mcpReceipt = mcpBackgroundReceipt(callMatch, resultMatch);
    if (mcpReceipt) return { callKey, call: callMatch.call, kind: 'background_mcp',
      ...mcpReceipt, resultRawIndex: resultMatch.raw.rawIndex };
    const structured = uniquelyOwnedStructuredResult(resultMatch);
    if (!structured) return null;
    if (callMatch.call.name === 'Monitor' && resultStatus(resultMatch) === 'success'
        && taskIdentifier(structured.taskId) === structured.taskId && structured.taskId
        && Number.isSafeInteger(structured.timeoutMs) && structured.timeoutMs > 0
        && structured.persistent === false && callMatch.call.input?.persistent !== true
        && typeof callMatch.call.input?.command === 'string' && callMatch.call.input.command.trim()
        && (callMatch.call.input.timeout_ms == null || callMatch.call.input.timeout_ms === structured.timeoutMs)) {
      return { callKey, call: callMatch.call, kind: 'monitor', taskId: structured.taskId,
        timedOutAfterMs: null, resultRawIndex: resultMatch.raw.rawIndex };
    }
    const resumedId = resumedAgentId(callMatch.call, resultMatch);
    if (resumedId) {
      return {
        callKey,
        call: callMatch.call,
        kind: 'async_agent',
        taskId: resumedId,
        isResume: true,
        timedOutAfterMs: null,
        resultRawIndex: resultMatch.raw.rawIndex,
      };
    }
    const backgroundTaskId = taskIdentifier(structured.backgroundTaskId);
    const timedOut = Number.isFinite(structured.timedOutAfterMs) && structured.timedOutAfterMs > 0;
    const requestedBackground = callMatch.call.input.run_in_background === true && structured.timedOutAfterMs == null;
    if (['Bash', 'PowerShell'].includes(callMatch.call.name) && backgroundTaskId
        && (timedOut || requestedBackground) && structured.interrupted !== true
        && callMatch.raw.recordType === 'assistant' && resultMatch.raw.recordType === 'user'
        && (!resultMatch.raw.sourceToolAssistantUUID || resultMatch.raw.sourceToolAssistantUUID === callMatch.raw.uuid)
        && resultStatus(resultMatch) === 'success') {
      return {
        callKey,
        call: callMatch.call,
        kind: 'background_command',
        taskId: backgroundTaskId,
        timedOutAfterMs: timedOut ? structured.timedOutAfterMs : null,
        resultRawIndex: resultMatch.raw.rawIndex,
      };
    }
    if (
      callMatch.call.name === 'Agent'
      && structured.isAsync === true
      && structured.status === 'async_launched'
      && typeof structured.agentId === 'string'
      && structured.agentId.trim()
    ) {
      return {
        callKey,
        call: callMatch.call,
        kind: 'async_agent',
        taskId: structured.agentId.trim(),
        timedOutAfterMs: null,
        resultRawIndex: resultMatch.raw.rawIndex,
      };
    }
    if (
      callMatch.call.name === 'Workflow'
      && callMatch.call.caller?.type === 'direct'
      && typeof callMatch.call.input?.scriptPath === 'string'
      && callMatch.call.input.scriptPath.trim()
      && structured.status === 'async_launched'
      && structured.taskType === 'local_workflow'
    ) {
      const taskId = taskIdentifier(structured.taskId);
      const requiredReceiptText = [
        structured.workflowName,
        structured.runId,
        structured.summary,
        structured.transcriptDir,
        structured.scriptPath,
      ];
      if (
        !taskId
        || requiredReceiptText.some((value) => typeof value !== 'string' || !value.trim())
        || structured.scriptPath !== callMatch.call.input.scriptPath
      ) return null;
      return {
        callKey,
        call: callMatch.call,
        kind: 'async_workflow',
        taskId,
        timedOutAfterMs: null,
        resultRawIndex: resultMatch.raw.rawIndex,
        workflow: {
          runId: structured.runId,
          workflowName: structured.workflowName,
          scriptPath: structured.scriptPath,
          transcriptDir: structured.transcriptDir,
          summary: structured.summary,
        },
      };
    }
    return null;
  }

  function commandStopsByTaskId(toolCorrelation) {
    const stops = new Map();
    for (const [callKey, { raw, call }] of toolCorrelation.callByBlock) {
      if (call.name !== 'TaskStop' || raw.recordType !== 'assistant') continue;
      const match = toolCorrelation.resultByCallBlock.get(callKey);
      if (match?.raw.recordType !== 'user' || resultStatus(match) !== 'success') continue;
      if (match.raw.sourceToolAssistantUUID && match.raw.sourceToolAssistantUUID !== raw.uuid) continue;
      const receipt = uniquelyOwnedStructuredResult(match);
      const taskId = taskIdentifier(receipt?.task_id);
      const summary = `Successfully stopped task: ${taskId}`;
      const prefix = `${summary} (`;
      const { task_id: requestedTask, shell_id: requestedShell } = call.input;
      if (!taskId || taskId !== receipt.task_id || taskId !== (requestedTask ?? requestedShell)
          || (requestedShell != null && requestedShell !== taskId)
          || receipt.task_type !== 'local_bash' || typeof receipt.command !== 'string' || !receipt.command.trim()
          || typeof receipt.message !== 'string' || receipt.message.length <= prefix.length + 1
          || !receipt.message.startsWith(prefix)
          || !receipt.message.endsWith(')')
          || !taskStopReceiptEchoesResult(receipt, match.result.content)) continue;
      appendIndexedValue(stops, taskId, { callIndex: raw.rawIndex, command: receipt.command, summary });
    }
    return stops;
  }

  function buildAsyncLifecycleCorrelation(raws, toolCorrelation) {
    const initialLaunchesByTaskId = new Map();
    const launchByToolUseId = new Map();
    const launches = [];
    for (const [callKey, callMatch] of toolCorrelation.callByBlock) {
      if (!toolCorrelation.uniqueCallIds.has(callMatch.call.id)) continue;
      const candidate = launchCandidate(
        callKey,
        callMatch,
        toolCorrelation.resultByCallBlock.get(callKey),
      );
      if (candidate) {
        launches.push(candidate);
        launchByToolUseId.set(candidate.call.id, candidate);
        if (!candidate.isResume) appendIndexedValue(initialLaunchesByTaskId, candidate.taskId, candidate);
      }
    }

    const notificationsByCall = new Map();
    for (const raw of raws) {
      const sourceText = trustedTaskNotificationText(raw).trim();
      const taskOnlyId = taskIdentifier(singleTagValue(sourceText, 'task-id'));
      const taskOnlyOwners = initialLaunchesByTaskId.get(taskOnlyId) || [];
      const backgroundOwner = taskOnlyOwners.length === 1 ? taskOnlyOwners[0] : null;
      if (backgroundOwner && ['background_mcp', 'monitor'].includes(backgroundOwner.kind)) {
        if (raw.rawIndex <= backgroundOwner.resultRawIndex) continue;
        // A Monitor event without status/call identity may be plain script
        // output, including the timeout-looking text. It remains Protocol.
        if (backgroundOwner.kind === 'monitor' && !monitorHasTerminalFields(sourceText)) continue;
        appendIndexedValue(notificationsByCall, backgroundOwner.callKey,
          backgroundNotification(raw, backgroundOwner));
        continue;
      }
      const notification = parseTaskNotification(raw);
      const identity = notification || taskNotificationIdentity(raw);
      if (!identity) continue;
      const initialOwners = initialLaunchesByTaskId.get(identity.taskId) || [];
      // A resumed Agent keeps its task ID, but each completion names the exact
      // SendMessage call. Multiple ordinary launches still make the task ID
      // ambiguous; admitting resumes must not relax that older safety gate.
      if (initialOwners.length > 1) continue;
      const owner = launchByToolUseId.get(identity.toolUseId);
      if (
        !owner || owner.taskId !== identity.taskId
        || (owner.isResume && initialOwners.some((initial) => initial.kind !== 'async_agent'
          || initial.resultRawIndex >= owner.resultRawIndex))
        || raw.rawIndex <= owner.resultRawIndex
      ) continue;
      if (!notification) {
        if (owner.kind !== 'async_workflow') continue;
        appendIndexedValue(notificationsByCall, owner.callKey, {
          raw,
          valid: false,
          sourceText: identity.sourceText,
          taskId: identity.taskId,
          toolUseId: identity.toolUseId,
          fingerprint: `invalid:${raw.rawId}`,
        });
        continue;
      }
      if (owner.kind === 'async_workflow' && !strictWorkflowTerminal(notification)) {
        appendIndexedValue(notificationsByCall, owner.callKey, {
          ...notification,
          valid: false,
          fingerprint: `invalid:${raw.rawId}`,
        });
        continue;
      }
      appendIndexedValue(notificationsByCall, owner.callKey, notification);
    }

    const commandStops = commandStopsByTaskId(toolCorrelation);
    const lifecycleByCallBlock = new Map();
    const matchedNotificationRawIds = new Set();
    for (const launch of launches) {
      const notifications = (notificationsByCall.get(launch.callKey) || [])
        .sort((left, right) => left.raw.rawIndex - right.raw.rawIndex);
      const semanticNotifications = [];
      const seen = new Set();
      for (const notification of notifications) {
        if (seen.has(notification.fingerprint)) continue;
        seen.add(notification.fingerprint);
        semanticNotifications.push(notification);
      }
      const mirrorTypes = notifications.map((notification) => notification.raw.recordType).sort();
      const exactMirror = notifications.length === 2 && mirrorTypes[0] === 'queue-operation'
        && mirrorTypes[1] === 'user'
        && notifications[0].raw._exactNotificationEvidence.source === notifications[1].raw._exactNotificationEvidence.source;
      const workflowNotificationsAreValid = launch.kind !== 'async_workflow' || notifications.every((notification) => (
        notification.valid !== false
        && strictWorkflowTerminal(notification)
      ));
      const workflowNotificationSetIsExact = workflowNotificationsAreValid && (
        notifications.length <= 1 || (semanticNotifications.length === 1 && exactMirror)
      );
      const workflowAmbiguous = launch.kind === 'async_workflow'
        && (semanticNotifications.length > 1 || !workflowNotificationSetIsExact);
      const isBackground = ['background_mcp', 'monitor'].includes(launch.kind);
      // Task-only identity needs a trusted system-delivered user row; an
      // enqueue alone can also originate from arbitrary user input. Accept
      // one such row or its exact queue mirror, never duplicate/conflict sets.
      const backgroundExact = notifications.length === 1
        ? notifications[0].raw.recordType === 'user'
        : exactMirror;
      const backgroundAmbiguous = isBackground && (!backgroundExact
        || notifications.some(notification => notification.valid === false));
      const ambiguous = workflowAmbiguous || backgroundAmbiguous;
      const acceptedNotifications = ambiguous ? [] : semanticNotifications;
      const acceptedNotificationRaws = ambiguous
        ? []
        : notifications.map((notification) => notification.raw);
      if (launch.kind === 'background_command' && !notifications.length
          && initialLaunchesByTaskId.get(launch.taskId)?.length === 1) {
        const stops = commandStops.get(launch.taskId) || [];
        const [stop] = stops;
        if (stops.length === 1 && stop.callIndex > launch.resultRawIndex
            && sameRecordedCommand(stop.command, launch.call.input.command)) {
          // The TaskStop event owns the receipt. Adding its Raw References
          // here would make a copied launch span the fork boundary.
          acceptedNotifications.push({
            status: 'stopped', summary: stop.summary, sourceText: '',
            outputFile: '', result: '', recovery: '', usage: null, exitCode: null,
          });
        }
      }
      if (!ambiguous) {
        for (const notification of notifications) {
          matchedNotificationRawIds.add(notification.raw.rawId);
        }
      }
      const terminal = acceptedNotifications.at(-1) || null;
      lifecycleByCallBlock.set(launch.callKey, {
        // Internal search-only projection of already admitted notification
        // text; public lifecycle summaries keep their independent budgets.
        notificationSearchText: acceptedNotifications
          .map(notification => stringifySearchValue(notification.sourceText)).join('\n'),
        kind: launch.kind,
        taskId: launch.taskId,
        phase: terminal ? 'terminal' : ['background_command', 'background_mcp', 'monitor'].includes(launch.kind) ? 'backgrounded' : 'async_launched',
        timedOutAfterMs: launch.timedOutAfterMs,
        workflow: launch.workflow || null,
        notifications: acceptedNotifications.map((notification) => ({
          status: notification.status,
          summary: notification.summary,
          outputFile: notification.outputFile,
          result: notification.result,
          recovery: notification.recovery,
          usage: notification.usage,
          exitCode: notification.exitCode,
        })),
        terminal: terminal ? {
          status: terminal.status,
          summary: terminal.summary,
          outputFile: terminal.outputFile,
          result: terminal.result,
          recovery: terminal.recovery,
          usage: terminal.usage,
          exitCode: terminal.exitCode,
        } : null,
        notificationRaws: acceptedNotificationRaws,
      });
    }
    return { lifecycleByCallBlock, matchedNotificationRawIds };
  }

  function deltaTouchedFiles(rows, inputFiles) {
    return rows.flatMap((raw) => {
      const record = raw.parsed || {};
      return [
        inputFiles.some((file) => deltaNamesFile(record, file)) ? '' : record.trackingPath,
        record.filePath,
        record.file_path,
        record.path,
      ].filter((value) => typeof value === 'string' && value.trim());
    });
  }

  function toolResultText(match) {
    if (!match) return '';
    const { raw, result } = match;
    const block = raw.contentBlocks[result.blockIndex];
    const text = raw._deepSearch?.blocks[result.blockIndex].text ?? blockSearchText(block);
    if (text) return text;
    if (!hasUniqueStructuredResultOwner(match)) return '';
    return raw.output || raw._deepSearch?.result || stringifySearchValue(raw.toolUseResult);
  }

  function webSearchDuration(structured) {
    const seconds = recordedDuration(structured?.durationSeconds);
    return seconds == null ? null : recordedDuration(Math.round(seconds * 1000));
  }

  function shellErrorExitCode(kind, match) {
    if (kind !== 'command' || !match?.result.isError || !hasUniqueStructuredResultOwner(match)) return null;
    const { raw, result } = match;
    if (typeof result.content !== 'string' || raw.toolDenialKind
        || raw.toolUseResult !== `Error: ${result.content}`) return null;
    const exit = /^Exit code (-?\d+)(?:\r?\n|$)/u.exec(result.content);
    const code = exit ? Number(exit[1]) : 0;
    return Number.isSafeInteger(code) && code !== 0 ? code : null;
  }

  function lifecycleSearchText(lifecycle) {
    if (!lifecycle) return '';
    return [
      lifecycle.taskId,
      lifecycle.phase,
      // Each admitted semantic notification has one complete representation.
      // Its public summary/result/recovery fields are display projections of
      // that same text; adding them again inflates occurrence counts. Mirror
      // admission/deduplication remains in the source correlation step above.
      lifecycle.notificationSearchText,
    ].filter(Boolean).join('\n');
  }

  function buildToolEvent(callRaw, call, resultMatch, supplements, lifecycle = null) {
    const ordinaryKind = toolKind(call.name);
    const result = resultMatch?.raw;
    const status = resultStatus(resultMatch, lifecycle);
    const ownsResultMetadata = hasUniqueStructuredResultOwner(resultMatch);
    const structuredResult = uniquelyOwnedStructuredResult(resultMatch);
    const approvedPlan = Boolean(call.name === 'ExitPlanMode'
      && status === 'success'
      && typeof call.input?.plan === 'string'
      && call.input.plan.trim()
      && typeof structuredResult?.plan === 'string'
      && hasExactPlanEcho(callRaw, call, resultMatch));
    const kind = approvedPlan ? 'proposed_plan' : ordinaryKind;
    const subtype = approvedPlan ? 'proposed_plan' : call.name;
    const severity = status === 'failed' ? 'error' : ['declined', 'incomplete'].includes(status) ? 'warning' : 'normal';
    const resultText = toolResultText(resultMatch);
    const agentId = call.name === 'SendMessage' ? resumedAgentId(call, resultMatch) : String(
      structuredResult?.agentId
      || (hasUniqueStructuredResultOwner(resultMatch) ? result?.agentId : '')
      || '',
    );
    const bashEditDiff = call.name === 'Bash' && status !== 'declined'
      ? claudeBashEditDiff(structuredResult) : null;
    const bashEditFiles = bashEditDiff?.touchedFiles || [];
    // Display omission must not erase searchable evidence. Give an accepted
    // omitted diff its own complete text projection, independent of stdout.
    const bashEditSearchText = bashEditDiff
      ? bashEditDiff.text || stringifySearchValue(structuredResult.bashEditDiff)
      : '';
    // Accepted diff content owns an independent search projection. Do not
    // duplicate it in the generic JSON prefix (which also inflates hit counts).
    const searchableResult = bashEditDiff
      ? Object.fromEntries(Object.entries(structuredResult).filter(([key]) => key !== 'bashEditDiff'))
      : structuredResult;
    const inputFiles = toolInputFiles(call.name, call.input);
    const deepResult = structuredResult && result._deepSearch;
    const touchedFiles = [
      ...inputFiles,
      ...deltaTouchedFiles(supplements, inputFiles),
      ...bashEditFiles,
    ];
    const raws = [callRaw, result, ...supplements, ...(lifecycle?.notificationRaws || [])];
    const publicLifecycle = lifecycle ? {
      kind: lifecycle.kind,
      taskId: lifecycle.taskId,
      phase: lifecycle.phase,
      timedOutAfterMs: lifecycle.timedOutAfterMs,
      notifications: lifecycle.notifications,
      terminal: lifecycle.terminal,
      ...(lifecycle.workflow ? { workflow: lifecycle.workflow } : {}),
    } : null;
    return createEvent({
      id: `${callRaw.sessionId}:logical:tool:${callRaw.line}:${call.blockIndex}${call.id ? `:${call.id}` : ''}`,
      timestamp: callRaw.timestamp,
      turnId: callRaw.turnId || result?.turnId || '',
      kind,
      subtype,
      layer: 'main',
      role: 'assistant',
      label: approvedPlan ? 'Proposed plan' : toolLabel(ordinaryKind, call.name, status, lifecycle),
      preview: approvedPlan ? truncate(call.input.plan) : toolPreview(call, ordinaryKind),
      searchText: [
        call.name,
        callRaw._deepSearch?.blocks[call.blockIndex].input ?? stringifySearchValue(call.input),
        resultText,
        (bashEditDiff ? deepResult?.withoutDiff : deepResult?.result) ?? stringifySearchValue(searchableResult),
        bashEditSearchText,
        bashEditFiles.join('\n'),
        ownsResultMetadata ? result?.toolDenialKind : '',
        lifecycleSearchText(lifecycle),
      ].filter(Boolean).join('\n'),
      severity,
      status,
      toolName: approvedPlan ? '' : call.name,
      sourceToolName: approvedPlan ? call.name : '',
      touchedFiles,
      bashEditFiles,
      outputStats: {
        exitCode: lifecycle?.terminal?.exitCode
          ?? (ownsResultMetadata ? result?.exitCode : null)
          ?? (lifecycle ? null : shellErrorExitCode(ordinaryKind, resultMatch))
          ?? null,
        durationMs: lifecycle?.terminal?.usage?.durationMs
          ?? (ownsResultMetadata ? result?.durationMs : null)
          ?? (call.name === 'WebSearch' ? webSearchDuration(structuredResult) : null),
      },
      raws,
      channels: raws.map((raw) => raw?.recordType),
      sourceOrder: callRaw.rawIndex * 100 + call.blockIndex,
      callId: call.id,
      resultRef: resultMatch ? { rawId: result.rawId, blockIndex: resultMatch.result.blockIndex } : null,
      agentId,
      blockIndex: call.blockIndex,
      tags: [
        agentId ? 'subagent' : '',
        lifecycle?.kind === 'background_command' ? 'backgrounded' : '',
        lifecycle?.kind === 'async_agent' ? 'async' : '',
        lifecycle?.kind === 'async_workflow' ? 'async' : '',
        lifecycle?.kind === 'async_workflow' ? 'workflow' : '',
      ],
      lifecycle: publicLifecycle,
    });
  }

  function normalizedTaskItem(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (typeof value.id !== 'string' || typeof value.subject !== 'string' || typeof value.status !== 'string') return null;
    if (value.description != null && typeof value.description !== 'string') return null;
    const id = value.id.trim();
    const subject = value.subject.trim();
    const status = value.status.trim();
    if (!id || !subject || !status) return null;
    const stringList = (items) => {
      if (items == null) return [];
      if (!Array.isArray(items) || items.some((item) => typeof item !== 'string')) return null;
      return items.map((item) => item.trim()).filter(Boolean).sort();
    };
    const blocks = stringList(value.blocks);
    const blockedBy = stringList(value.blockedBy);
    if (!blocks || !blockedBy) return null;
    return {
      id,
      subject,
      description: String(value.description || '').trim(),
      status,
      blocks,
      blockedBy,
    };
  }

  function taskReminderSnapshot(raw) {
    if (raw.recordType !== 'attachment' || raw.payloadType !== 'task_reminder') return null;
    const attachment = raw.parsed?.attachment;
    if (!attachment || !Array.isArray(attachment.content) || !attachment.content.length) return null;
    if (!Number.isSafeInteger(attachment.itemCount) || attachment.itemCount !== attachment.content.length) return null;
    const items = attachment.content.map(normalizedTaskItem);
    if (items.some((item) => !item)) return null;
    const ids = items.map((item) => item.id);
    if (new Set(ids).size !== ids.length) return null;
    items.sort((left, right) => left.id.localeCompare(right.id));
    return { raw, items, fingerprint: JSON.stringify(items) };
  }

  function taskTransition(callMatch, resultMatch) {
    if (!resultMatch || resultStatus(resultMatch) !== 'success') return null;
    const { call } = callMatch;
    const structured = uniquelyOwnedStructuredResult(resultMatch);
    if (!structured) return null;
    if (call.name === 'TaskCreate') {
      if (typeof structured.task?.id !== 'string') return null;
      if (structured.task.subject != null && typeof structured.task.subject !== 'string') return null;
      if (call.input?.subject != null && typeof call.input.subject !== 'string') return null;
      const id = structured.task.id.trim();
      const resultSubject = String(structured.task.subject || '').trim();
      const requestSubject = String(call.input?.subject || '').trim();
      if (resultSubject && requestSubject && resultSubject !== requestSubject) return null;
      const subject = resultSubject || requestSubject;
      if (!id || !subject) return null;
      if (call.input?.description != null && typeof call.input.description !== 'string') return null;
      if (structured.task.status != null && typeof structured.task.status !== 'string') return null;
      return {
        rawIndex: resultMatch.raw.rawIndex,
        blockIndex: call.blockIndex,
        apply(state) {
          state.set(id, {
            id,
            subject,
            description: String(call.input?.description || '').trim(),
            status: String(structured.task?.status || 'pending'),
            blocks: [],
            blockedBy: [],
          });
        },
      };
    }
    if (call.name === 'TaskUpdate') {
      if (typeof call.input?.taskId !== 'string' || typeof structured.taskId !== 'string') return null;
      const requestId = call.input.taskId.trim();
      const resultId = structured.taskId.trim();
      if (!requestId || requestId !== resultId || structured.success !== true) return null;
      if (!Array.isArray(structured.updatedFields)
          || structured.updatedFields.some((field) => typeof field !== 'string')) return null;
      const updatedFields = new Set(structured.updatedFields.map((field) => field.trim()).filter(Boolean));
      if (updatedFields.has('status') && typeof structured.statusChange?.to !== 'string') return null;
      if (call.input?.status != null && typeof call.input.status !== 'string') return null;
      const status = updatedFields.has('status') ? structured.statusChange.to.trim() : '';
      if (status && call.input?.status && status !== call.input.status.trim()) return null;
      const hasSubject = updatedFields.has('subject') && typeof call.input?.subject === 'string';
      const subject = hasSubject
        ? call.input.subject.trim()
        : '';
      const hasDescription = updatedFields.has('description') && typeof call.input?.description === 'string';
      const description = hasDescription
        ? call.input.description.trim()
        : '';
      const relationValues = (field) => {
        if (!updatedFields.has(field)) return [];
        if (!Array.isArray(call.input?.[field])
            || call.input[field].some((value) => typeof value !== 'string')) return null;
        return call.input[field].map((value) => value.trim()).filter(Boolean);
      };
      const addBlocks = relationValues('addBlocks');
      const addBlockedBy = relationValues('addBlockedBy');
      if (!addBlocks || !addBlockedBy) return null;
      if (!status && !hasSubject && !hasDescription && !addBlocks.length && !addBlockedBy.length) return null;
      return {
        rawIndex: resultMatch.raw.rawIndex,
        blockIndex: call.blockIndex,
        apply(state) {
          if (status === 'deleted') {
            state.delete(requestId);
            return;
          }
          const current = state.get(requestId) || {
            id: requestId,
            subject: `Task #${requestId}`,
            description: '',
            status: '',
            blocks: [],
            blockedBy: [],
          };
          state.set(requestId, {
            ...current,
            ...(hasSubject ? { subject } : {}),
            ...(hasDescription ? { description } : {}),
            ...(status ? { status } : {}),
            blocks: [...new Set([...current.blocks, ...addBlocks])].sort(),
            blockedBy: [...new Set([...current.blockedBy, ...addBlockedBy])].sort(),
          });
        },
      };
    }
    return null;
  }

  function stateFingerprint(state) {
    return JSON.stringify([...state.values()].sort((left, right) => left.id.localeCompare(right.id)));
  }

  function taskReminderPreview(items) {
    const counts = new Map();
    for (const item of items) counts.set(item.status, (counts.get(item.status) || 0) + 1);
    return [
      `${items.length} task${items.length === 1 ? '' : 's'}`,
      ...[...counts.entries()].map(([status, count]) => `${count} ${status}`),
    ].join(' · ');
  }

  function taskReminderEvent(group, isNovel) {
    const raws = group.entries.map((entry) => entry.raw);
    const items = group.entries[0].items;
    return createEvent({
      id: `${raws[0].sessionId}:logical:${isNovel ? 'plan-update' : 'protocol-task-reminder'}:${raws[0].line}`,
      timestamp: raws[0].timestamp,
      turnId: raws[0].turnId,
      kind: isNovel ? 'plan_update' : 'protocol',
      subtype: isNovel ? 'plan_update' : 'task_reminder',
      layer: isNovel ? 'main' : 'protocol',
      role: 'system',
      label: isNovel ? 'Plan update' : 'Task reminder',
      preview: taskReminderPreview(items),
      searchText: stringifySearchValue(items),
      raws,
      sourceOrder: raws[0].rawIndex * 100,
      planSnapshot: items,
    });
  }

  function buildTaskReminderProjection(raws, toolCorrelation) {
    const transitions = [];
    for (const [callKey, callMatch] of toolCorrelation.callByBlock) {
      if (!toolCorrelation.uniqueCallIds.has(callMatch.call.id)) continue;
      const transition = taskTransition(callMatch, toolCorrelation.resultByCallBlock.get(callKey));
      if (transition) transitions.push(transition);
    }
    transitions.sort((left, right) => left.rawIndex - right.rawIndex || left.blockIndex - right.blockIndex);

    const snapshots = raws.map(taskReminderSnapshot).filter(Boolean);
    const groups = [];
    for (const snapshot of snapshots) {
      const previous = groups.at(-1);
      const transitionBetween = previous && transitions.some((transition) => (
        transition.rawIndex > previous.entries.at(-1).raw.rawIndex
        && transition.rawIndex < snapshot.raw.rawIndex
      ));
      if (previous && previous.fingerprint === snapshot.fingerprint && !transitionBetween) {
        previous.entries.push(snapshot);
      } else {
        groups.push({ fingerprint: snapshot.fingerprint, entries: [snapshot] });
      }
    }

    const state = new Map();
    const events = [];
    const consumedRawIds = new Set();
    let transitionIndex = 0;
    for (const group of groups) {
      const rawIndex = group.entries[0].raw.rawIndex;
      while (transitionIndex < transitions.length && transitions[transitionIndex].rawIndex < rawIndex) {
        transitions[transitionIndex].apply(state);
        transitionIndex += 1;
      }
      const isNovel = stateFingerprint(state) !== group.fingerprint;
      events.push(taskReminderEvent(group, isNovel));
      for (const entry of group.entries) consumedRawIds.add(entry.raw.rawId);
      if (isNovel) {
        state.clear();
        for (const item of group.entries[0].items) state.set(item.id, item);
      }
    }
    return { events, consumedRawIds };
  }

  function isSlashCommandEnvelopeText(value) {
    const text = String(value || '').trim();
    if (!text) return false;
    const admittedTags = new Set(['command-name', 'command-message', 'command-args']);
    const values = new Map();
    let offset = 0;
    while (offset < text.length) {
      const whitespace = text.slice(offset).match(/^\s*/u)?.[0] || '';
      offset += whitespace.length;
      if (offset >= text.length) break;
      const open = text.slice(offset).match(/^<([a-z][a-z-]*)>/u);
      if (!open || !admittedTags.has(open[1]) || values.has(open[1])) return false;
      const tag = open[1];
      offset += open[0].length;
      const close = `</${tag}>`;
      const end = text.indexOf(close, offset);
      if (end < 0) return false;
      const content = text.slice(offset, end);
      if (/[<>]/u.test(content)) return false;
      values.set(tag, content);
      offset = end + close.length;
    }
    const commandName = String(values.get('command-name') || '').trim();
    return values.has('command-name')
      && /^\/[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(commandName);
  }

  function isLocalCommandEnvelope(raw) {
    if (raw.recordType !== 'user' || raw.contentBlocks.length !== 1) return false;
    const [block] = raw.contentBlocks;
    if (block.type !== 'text') return false;
    return isLocalCommandText(blockSearchText(block).trim());
  }

  function isLocalCommandText(text) {
    if (/^<local-command-([a-z][a-z-]*)>[\s\S]*<\/local-command-\1>$/u.test(text)) return true;
    return isSlashCommandEnvelopeText(text);
  }

  // A prompt typed while the model is working is delivered mid-turn as a
  // queued_command attachment and has no ordinary user row of its own.
  function queuedHumanPrompt(raw) {
    if (raw.recordType !== 'attachment' || raw.payloadType !== 'queued_command') return '';
    const attachment = raw.parsed?.attachment;
    if (raw.isMeta || raw.isSidechain || attachment?.isMeta === true
        || attachment?.commandMode !== 'prompt' || attachment.humanTurn !== true
        || attachment.origin?.kind !== 'human'
        || typeof attachment.source_uuid !== 'string' || !attachment.source_uuid.trim()
        || typeof attachment.prompt !== 'string') return '';
    const text = attachment.prompt.trim();
    if (text.startsWith('<task-notification>') || isLocalCommandText(text)) return '';
    return attachment.prompt;
  }

  function queuedHumanMessageRawIds(raws) {
    const candidates = raws.filter((raw) => queuedHumanPrompt(raw).trim());
    if (!candidates.length) return new Set();
    const uuids = new Set(raws.map((raw) => raw.uuid).filter(Boolean));
    // Every queued row counts: a peer or meta row that names the same source
    // leaves the origin of the prompt undecided.
    const sourceCounts = new Map();
    for (const raw of raws) {
      if (raw.recordType !== 'attachment' || raw.payloadType !== 'queued_command') continue;
      const sourceUuid = raw.parsed?.attachment?.source_uuid;
      sourceCounts.set(sourceUuid, (sourceCounts.get(sourceUuid) || 0) + 1);
    }
    return new Set(candidates.filter((raw) => {
      const sourceUuid = raw.parsed.attachment.source_uuid;
      return sourceCounts.get(sourceUuid) === 1 && !uuids.has(sourceUuid);
    }).map((raw) => raw.rawId));
  }

  function isHumanUserRaw(raw) {
    if (raw.recordType !== 'user') return false;
    if (raw.isMeta || raw.isCompactSummary || raw.originKind === 'task-notification') return false;
    if (isHostGeneratedPrompt(raw)) return false;
    if (raw.contentBlocks.some((block) => block.type === 'tool_result')) return false;
    if (isLocalCommandEnvelope(raw)) return false;
    return raw.contentBlocks.some((block) => block.type === 'text' && blockSearchText(block).trim());
  }

  function messageEvent(raw, block, blockIndex, role, subtype = 'text') {
    const text = blockSearchText(block);
    return createEvent({
      id: `${raw.sessionId}:logical:${role}:${raw.line}:${blockIndex}`,
      timestamp: raw.timestamp,
      turnId: raw.turnId,
      kind: role === 'user' ? 'user_message' : 'assistant_message',
      subtype,
      layer: 'main',
      role,
      label: role === 'user' ? 'User message' : 'Assistant message',
      preview: truncate(text),
      searchText: text,
      raws: [raw],
      sourceOrder: raw.rawIndex * 100 + blockIndex,
      messageId: raw.messageId,
      blockIndex,
    });
  }

  // The duration belongs to the row, so it needs a single thinking block.
  function thinkingDuration(raw) {
    const durationMs = recordedDuration(raw.parsed?.thinkingDurationMs);
    return durationMs != null && raw.contentBlocks.filter((block) => block.type === 'thinking').length === 1
      ? { durationMs } : {};
  }

  function reasoningEvent(raw, block, blockIndex) {
    const text = typeof block.thinking === 'string' ? blockSearchText(block) : '';
    const readable = Boolean(text.trim());
    return createEvent({
      id: `${raw.sessionId}:logical:reasoning:${raw.line}:${blockIndex}`,
      timestamp: raw.timestamp,
      turnId: raw.turnId,
      kind: 'reasoning',
      subtype: 'thinking',
      layer: readable ? 'main' : 'protocol',
      role: 'assistant',
      label: readable ? 'Reasoning' : 'Empty reasoning',
      preview: truncate(text),
      searchText: text,
      hasReadableReasoning: readable,
      outputStats: thinkingDuration(raw),
      raws: [raw],
      sourceOrder: raw.rawIndex * 100 + blockIndex,
      messageId: raw.messageId,
      blockIndex,
    });
  }

  function apiErrorEvent(raw) {
    const text = raw.contentBlocks.map(blockSearchText).filter(Boolean).join('\n');
    const search = raw._deepSearch?.blocks.map(block => block.text).filter(Boolean).join('\n') ?? text;
    return createEvent({
      id: `${raw.sessionId}:logical:error:${raw.line}`,
      timestamp: raw.timestamp,
      turnId: raw.turnId,
      kind: 'error',
      subtype: String(raw.parsed?.error || raw.payloadType || 'api_error'),
      layer: 'main',
      role: 'assistant',
      label: 'Error',
      preview: truncate(text || raw.parsed?.error || 'Claude API error'),
      searchText: [search, raw.parsed?.error, raw.parsed?.apiErrorStatus].filter(Boolean).join('\n'),
      severity: 'error',
      status: 'failed',
      raws: [raw],
      sourceOrder: raw.rawIndex * 100,
    });
  }

  function abortEvent(raw) {
    return createEvent({
      id: `${raw.sessionId}:logical:abort:${raw.line}`,
      timestamp: raw.timestamp,
      turnId: raw.turnId,
      kind: 'abort',
      subtype: 'interrupted_by_shutdown',
      layer: 'main',
      role: 'system',
      label: 'Turn aborted',
      preview: 'Claude Code shut down before the turn completed.',
      searchText: 'interrupted by shutdown',
      severity: 'warning',
      status: 'incomplete',
      raws: [raw],
      sourceOrder: raw.rawIndex * 100 + 98,
    });
  }

  function informationalEvent(raw) {
    const level = String(raw.parsed?.level || '').toLowerCase();
    const kind = level === 'error' ? 'error' : level === 'warning' || level === 'warn' ? 'warning' : 'protocol';
    const layer = kind === 'protocol' ? 'protocol' : 'main';
    return createEvent({
      id: `${raw.sessionId}:logical:${kind}:${raw.line}`,
      timestamp: raw.timestamp,
      turnId: raw.turnId,
      kind,
      subtype: 'informational',
      layer,
      role: 'system',
      label: kind === 'error' ? 'Error' : kind === 'warning' ? 'Warning' : 'Informational',
      preview: truncate(raw.parsed?.content || raw.preview),
      searchText: raw.searchText,
      severity: kind === 'error' ? 'error' : kind === 'warning' ? 'warning' : 'normal',
      status: kind === 'error' ? 'failed' : '',
      raws: [raw],
      sourceOrder: raw.rawIndex * 100,
    });
  }

  // Connection failures the client retried. A final failure is a separate
  // assistant API error row.
  function streamErrorEvent(raw) {
    const error = raw.parsed?.error;
    const text = [error?.formatted, error?.message].find((value) => typeof value === 'string' && value.trim());
    if (!text) return null;
    const { retryAttempt, maxRetries } = raw.parsed;
    const attempt = Number.isSafeInteger(retryAttempt) && Number.isSafeInteger(maxRetries)
      ? ` (retry ${retryAttempt}/${maxRetries})` : '';
    return createEvent({
      id: `${raw.sessionId}:logical:error:${raw.line}`,
      timestamp: raw.timestamp,
      turnId: raw.turnId,
      kind: 'error',
      subtype: 'api_error',
      layer: 'main',
      role: 'system',
      label: 'Stream error',
      preview: truncate(`${text.trim()}${attempt}`),
      searchText: `${text.trim()}${attempt}`,
      severity: 'error',
      raws: [raw],
      sourceOrder: raw.rawIndex * 100,
    });
  }

  function protocolEvent(raw) {
    const subtype = isLocalCommandEnvelope(raw) ? 'local_command' : raw.payloadType || raw.recordType;
    return createEvent({
      id: `${raw.sessionId}:logical:protocol:${raw.line}`,
      timestamp: raw.timestamp,
      turnId: raw.turnId,
      kind: 'protocol',
      subtype,
      layer: 'protocol',
      role: raw.role || 'system',
      label: humanize(subtype),
      preview: raw.preview,
      searchText: raw.searchText,
      severity: raw.toolDenialKind ? 'warning' : 'normal',
      status: raw.status,
      raws: [raw],
      sourceOrder: raw.rawIndex * 100,
    });
  }

  function protocolBlockEvent(raw, block, blockIndex, requestedSubtype = '') {
    const blockType = String(block?.type || 'unknown_block');
    const subtype = requestedSubtype || `${raw.recordType || 'record'}_${blockType}`;
    const search = raw._deepSearch?.blocks[blockIndex];
    const display = blockSearchText(block);
    const text = search?.text ?? display;
    const structured = search?.structured ?? stringifySearchValue(block, { contentBlock: true });
    const preview = display || (search ? stringifySearchValue(block, { contentBlock: true }) : structured);
    const failed = block?.is_error === true;
    return createEvent({
      id: `${raw.sessionId}:logical:protocol:${raw.line}:${blockIndex}`,
      timestamp: raw.timestamp,
      turnId: raw.turnId,
      kind: 'protocol',
      subtype,
      layer: 'protocol',
      role: raw.role || 'system',
      label: subtype === 'unmatched_tool_result' ? 'Unmatched tool result' : humanize(subtype),
      preview: truncate(preview || subtype),
      searchText: [text, structured].filter(Boolean).join('\n'),
      severity: failed || raw.toolDenialKind ? 'warning' : 'normal',
      status: failed ? 'failed' : '',
      raws: [raw],
      sourceOrder: raw.rawIndex * 100 + blockIndex,
      blockIndex,
    });
  }

  function compactGroups(raws) {
    const boundaries = raws.filter((raw) => raw.recordType === 'system' && raw.payloadType === 'compact_boundary');
    const groups = new Map();
    for (let index = 0; index < boundaries.length; index += 1) {
      const boundary = boundaries[index];
      const nextLine = boundaries[index + 1]?.line || Number.POSITIVE_INFINITY;
      // A forked transcript continues the copied rows. Rows from the other side
      // of the fork point stay separate, so no event spans that boundary.
      const inScope = (raw) => raw.line > boundary.line && raw.line < nextLine
        && copiedFromSession(raw) === copiedFromSession(boundary);
      const summary = raws.find((raw) => raw.isCompactSummary && inScope(raw));
      // References are written as one uninterrupted run.
      const isReference = (raw) => raw?.recordType === 'attachment'
        && raw.payloadType === 'compact_file_reference' && inScope(raw);
      const references = [];
      for (let at = raws.findIndex(isReference); at >= 0 && isReference(raws[at]); at += 1) references.push(raws[at]);
      groups.set(boundary.rawId, [boundary, summary, ...references].filter(Boolean));
    }
    return groups;
  }

  function compactionEvent(boundary, group) {
    const metadata = boundary.parsed?.compactMetadata || {};
    const summary = group.find((raw) => raw.isCompactSummary);
    const preview = [
      metadata.trigger ? `${metadata.trigger} compaction` : 'Conversation compacted',
      Number.isFinite(Number(metadata.preTokens)) && Number.isFinite(Number(metadata.postTokens))
        ? `${metadata.preTokens} → ${metadata.postTokens} tokens`
        : '',
    ].filter(Boolean).join(' - ');
    return createEvent({
      id: `${boundary.sessionId}:logical:compaction:${boundary.line}`,
      timestamp: boundary.timestamp,
      turnId: boundary.turnId,
      kind: 'compaction',
      subtype: String(metadata.trigger || 'compact_boundary'),
      layer: 'main',
      role: 'system',
      label: 'Compaction',
      preview,
      searchText: [
        stringifySearchValue(metadata),
        summary?.messageText,
        ...group.map((raw) => raw.searchText),
      ].filter(Boolean).join('\n'),
      status: 'completed',
      raws: group,
      sourceOrder: boundary.rawIndex * 100,
    });
  }

  function exactSourceText(value, maxLength = 16_000) {
    return typeof value === 'string'
      && value.length > 0
      && value.length <= maxLength
      && value === value.trim()
      ? value
      : '';
  }

  function exactObjectKeys(value, expected) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const keys = Object.keys(value).sort();
    return keys.length === expected.length
      && keys.every((key, index) => key === expected[index]);
  }

  function goalStatusFact(raw) {
    if (raw.recordType !== 'attachment' || raw.payloadType !== 'goal_status') return null;
    const attachment = raw.parsed?.attachment;
    const condition = exactSourceText(attachment?.condition);
    if (!condition) return { raw, condition: '', kind: 'invalid' };
    const initialKeys = ['condition', 'met', 'sentinel', 'type'];
    if (
      exactObjectKeys(attachment, initialKeys)
      && attachment.type === 'goal_status'
      && attachment.met === false
      && attachment.sentinel === true
    ) {
      return { raw, condition, kind: 'initial' };
    }
    const terminalKeys = ['condition', 'durationMs', 'iterations', 'met', 'reason', 'tokens', 'type'];
    if (
      exactObjectKeys(attachment, terminalKeys)
      && attachment.type === 'goal_status'
      && attachment.met === true
      && exactSourceText(attachment.reason)
      && Number.isSafeInteger(attachment.iterations)
      && attachment.iterations >= 0
      && Number.isFinite(attachment.durationMs)
      && attachment.durationMs >= 0
      && Number.isSafeInteger(attachment.tokens)
      && attachment.tokens >= 0
    ) {
      return {
        raw,
        condition,
        kind: 'terminal',
        reason: attachment.reason,
        iterations: attachment.iterations,
        durationMs: attachment.durationMs,
        tokens: attachment.tokens,
      };
    }
    return { raw, condition, kind: 'invalid' };
  }

  function uniqueUuidIndex(raws) {
    const index = new Map();
    for (const raw of raws) {
      if (!raw.uuid) continue;
      index.set(raw.uuid, index.has(raw.uuid) ? null : raw);
    }
    return index;
  }

  function isUniqueDescendant(raw, ancestor, byUuid) {
    if (!raw?.parentUuid || !ancestor?.uuid || !byUuid.get(ancestor.uuid)) return false;
    const seen = new Set();
    let parentUuid = raw.parentUuid;
    while (parentUuid) {
      if (parentUuid === ancestor.uuid) return true;
      if (seen.has(parentUuid)) return false;
      seen.add(parentUuid);
      const parent = byUuid.get(parentUuid);
      if (!parent) return false;
      parentUuid = parent.parentUuid;
    }
    return false;
  }

  function goalHookCandidate(raw, condition) {
    if (raw.recordType !== 'system' || raw.payloadType !== 'stop_hook_summary') return false;
    return Array.isArray(raw.parsed?.hookInfos) && raw.parsed.hookInfos.some((info) => (
      info?.command === condition || info?.promptText === condition
    ));
  }

  function goalHookFact(raw, condition) {
    if (!goalHookCandidate(raw, condition)) return null;
    const record = raw.parsed;
    if (
      record.hookCount !== 1
      || !Array.isArray(record.hookInfos)
      || record.hookInfos.length !== 1
      || !Array.isArray(record.hookErrors)
      || record.hookErrors.some((error) => typeof error !== 'string')
      || !Array.isArray(record.hookAdditionalContext)
      || typeof record.hasOutput !== 'boolean'
      || typeof record.preventedContinuation !== 'boolean'
      || !exactSourceText(record.toolUseID, 512)
    ) return null;
    const [info] = record.hookInfos;
    if (
      !info
      || info.command !== condition
      || info.promptText !== condition
      || !Number.isFinite(info.durationMs)
      || info.durationMs < 0
    ) return null;
    return {
      raw,
      toolUseId: record.toolUseID,
      durationMs: info.durationMs,
      hasOutput: record.hasOutput,
      preventedContinuation: record.preventedContinuation,
      errorCount: record.hookErrors.length,
      status: record.hookErrors.length ? 'failed' : 'success',
    };
  }

  function goalHookErrorFact(raw, condition, hook) {
    if (raw.recordType !== 'attachment' || raw.payloadType !== 'hook_non_blocking_error') return null;
    const attachment = raw.parsed?.attachment;
    if (
      attachment?.type !== 'hook_non_blocking_error'
      || attachment.command !== condition
      || attachment.toolUseID !== hook.toolUseId
      || !exactSourceText(attachment.hookEvent, 512)
      || !exactSourceText(attachment.hookName, 512)
      || typeof attachment.stdout !== 'string'
      || typeof attachment.stderr !== 'string'
      || !Number.isFinite(attachment.durationMs)
      || attachment.durationMs < 0
      || !Number.isSafeInteger(attachment.exitCode)
    ) return null;
    return raw;
  }

  function goalEvent(initial, terminal, hooks, hookErrors, provenanceRaw) {
    const raws = [
      initial.raw,
      ...hooks.flatMap((hook) => [hookErrors.get(hook.raw.rawId), hook.raw]).filter(Boolean),
      provenanceRaw,
      terminal?.raw,
    ].filter(Boolean);
    const validations = hooks.map((hook) => ({
      status: hook.status,
      durationMs: hook.durationMs,
      toolUseId: hook.toolUseId,
      hasOutput: hook.hasOutput,
      preventedContinuation: hook.preventedContinuation,
      errorCount: hook.errorCount,
    }));
    const lifecycle = {
      kind: 'goal',
      phase: terminal ? 'terminal' : 'active',
      condition: initial.condition,
      initial: { met: false, sentinel: true },
      validations,
      terminal: terminal ? {
        met: true,
        reason: terminal.reason,
        iterations: terminal.iterations,
        durationMs: terminal.durationMs,
        tokens: terminal.tokens,
      } : null,
    };
    return createEvent({
      id: `${initial.raw.sessionId}:logical:goal:${initial.raw.line}`,
      timestamp: initial.raw.timestamp,
      turnId: initial.raw.turnId,
      kind: 'goal',
      subtype: 'goal_status',
      layer: 'main',
      role: 'system',
      label: terminal ? 'Goal complete' : 'Goal status',
      preview: truncate(initial.condition),
      searchText: [
        initial.condition,
        terminal?.reason,
        ...validations.map((validation) => stringifySearchValue(validation)),
      ].filter(Boolean).join('\n'),
      status: terminal ? 'success' : 'in_progress',
      raws,
      sourceOrder: initial.raw.rawIndex * 100,
      outputStats: terminal ? { durationMs: terminal.durationMs } : {},
      lifecycle,
    });
  }

  function buildGoalProjection(raws) {
    const byUuid = uniqueUuidIndex(raws);
    const allGoalRaws = raws.filter((raw) => raw.recordType === 'attachment' && raw.payloadType === 'goal_status');
    const facts = allGoalRaws.map(goalStatusFact);
    const conditions = unique(facts.map((fact) => fact.condition));
    const events = [];
    const consumedRawIds = new Set();
    for (const condition of conditions) {
      const conditionFacts = facts.filter((fact) => fact.condition === condition);
      if (conditionFacts.some((fact) => fact.kind === 'invalid')) continue;
      const initials = conditionFacts.filter((fact) => fact.kind === 'initial');
      const terminals = conditionFacts.filter((fact) => fact.kind === 'terminal');
      if (initials.length !== 1 || terminals.length > 1) continue;
      const [initial] = initials;
      const terminal = terminals[0] || null;
      if (terminal && (
        terminal.raw.rawIndex <= initial.raw.rawIndex
        || !isUniqueDescendant(terminal.raw, initial.raw, byUuid)
      )) continue;

      const hookCandidates = raws.filter((raw) => goalHookCandidate(raw, condition) && (
        raw.rawIndex > initial.raw.rawIndex
        && isUniqueDescendant(raw, initial.raw, byUuid)
        && (!terminal || raw.rawIndex < terminal.raw.rawIndex || raw.parentUuid === terminal.raw.uuid)
      ));
      const hooks = hookCandidates.map((raw) => goalHookFact(raw, condition));
      if (hooks.some((hook) => !hook)) continue;
      const scopedHookErrorRaws = raws.filter((raw) => (
        raw.recordType === 'attachment'
        && raw.payloadType === 'hook_non_blocking_error'
        && raw.parsed?.attachment?.command === condition
        && raw.rawIndex > initial.raw.rawIndex
        && isUniqueDescendant(raw, initial.raw, byUuid)
        && (!terminal || raw.rawIndex < terminal.raw.rawIndex)
      ));
      const hookErrors = new Map();
      let invalidHookError = false;
      for (const hook of hooks) {
        const candidates = raws.filter((raw) => (
          raw.parentUuid
          && hook.raw.parentUuid === raw.uuid
          && raw.rawIndex < hook.raw.rawIndex
          && raw.recordType === 'attachment'
          && raw.payloadType === 'hook_non_blocking_error'
        ));
        if (hook.errorCount === 0) {
          if (candidates.length) invalidHookError = true;
          continue;
        }
        if (hook.errorCount !== 1 || candidates.length !== 1) {
          invalidHookError = true;
          continue;
        }
        const errorRaw = goalHookErrorFact(candidates[0], condition, hook);
        if (!errorRaw) invalidHookError = true;
        else hookErrors.set(hook.raw.rawId, errorRaw);
      }
      const matchedHookErrorIds = new Set([...hookErrors.values()].map((raw) => raw.rawId));
      if (
        invalidHookError
        || scopedHookErrorRaws.some((raw) => !matchedHookErrorIds.has(raw.rawId))
      ) continue;

      const terminalParent = terminal ? byUuid.get(terminal.raw.parentUuid) : null;
      const provenanceRaw = terminalParent?.recordType === 'assistant' && terminalParent.attributionSkill
        ? terminalParent
        : null;
      events.push(goalEvent(initial, terminal, hooks, hookErrors, provenanceRaw));
      consumedRawIds.add(initial.raw.rawId);
      if (terminal) consumedRawIds.add(terminal.raw.rawId);
    }
    return { events, consumedRawIds };
  }

  function buildLogicalEvents(raws) {
    resolveTurnIds(raws);
    const events = [];
    const consumedRawIds = new Set();
    const supplementalIndex = buildSupplementalIndex(raws);
    const toolCorrelation = buildToolCorrelation(raws);
    const asyncLifecycle = buildAsyncLifecycleCorrelation(raws, toolCorrelation);
    const taskReminderProjection = buildTaskReminderProjection(raws, toolCorrelation);
    const goalProjection = buildGoalProjection(raws);
    const compactByBoundary = compactGroups(raws);
    const queuedHumanMessages = queuedHumanMessageRawIds(raws);
    for (const group of compactByBoundary.values()) {
      for (const raw of group.slice(1)) consumedRawIds.add(raw.rawId);
    }
    for (const rawId of asyncLifecycle.matchedNotificationRawIds) consumedRawIds.add(rawId);
    for (const rawId of taskReminderProjection.consumedRawIds) consumedRawIds.add(rawId);
    for (const rawId of goalProjection.consumedRawIds) consumedRawIds.add(rawId);
    events.push(...taskReminderProjection.events);
    events.push(...goalProjection.events);

    for (const raw of raws) {
      if (consumedRawIds.has(raw.rawId)) continue;

      if (raw.recordType === 'assistant') {
        if (raw.isApiErrorMessage) {
          events.push(apiErrorEvent(raw));
          continue;
        }
        if (raw.isSynthetic) {
          events.push(protocolEvent(raw));
          continue;
        }
        let projectedBlockCount = 0;
        let ignoredWhitespaceTextCount = 0;
        raw.contentBlocks.forEach((block, blockIndex) => {
          if (block.type === 'thinking') {
            events.push(reasoningEvent(raw, block, blockIndex));
            projectedBlockCount += 1;
          } else if (block.type === 'text' && blockSearchText(block).trim()) {
            events.push(messageEvent(raw, block, blockIndex, 'assistant'));
            projectedBlockCount += 1;
          } else if (block.type === 'text') {
            ignoredWhitespaceTextCount += 1;
          } else if (block.type === 'tool_use') {
            const callKey = blockIdentity(raw, blockIndex);
            const callMatch = toolCorrelation.callByBlock.get(callKey);
            if (!callMatch) {
              events.push(protocolBlockEvent(raw, block, blockIndex));
              projectedBlockCount += 1;
              return;
            }
            const { call } = callMatch;
            const resultMatch = toolCorrelation.resultByCallBlock.get(callKey);
            const supplements = supplementalRowsForCall(
              supplementalIndex,
              raw,
              call,
              resultMatch,
              toolCorrelation.uniqueCallIds.has(call.id),
            );
            for (const supplement of supplements) consumedRawIds.add(supplement.rawId);
            events.push(buildToolEvent(
              raw,
              call,
              resultMatch,
              supplements,
              asyncLifecycle.lifecycleByCallBlock.get(callKey) || null,
            ));
            projectedBlockCount += 1;
          } else {
            events.push(protocolBlockEvent(raw, block, blockIndex));
            projectedBlockCount += 1;
          }
        });
        if (
          !projectedBlockCount
          && (!raw.contentBlocks.length || ignoredWhitespaceTextCount !== raw.contentBlocks.length)
        ) {
          events.push(protocolEvent(raw));
        }
        continue;
      }

      if (raw.recordType === 'user') {
        if (raw.toolResults?.length) {
          if (!raw.contentBlocks.length) events.push(protocolEvent(raw));
          raw.contentBlocks.forEach((block, blockIndex) => {
            if (
              block.type === 'tool_result'
              && toolCorrelation.matchedResultBlocks.has(blockIdentity(raw, blockIndex))
            ) return;
            events.push(protocolBlockEvent(
              raw,
              block,
              blockIndex,
              block.type === 'tool_result' ? 'unmatched_tool_result' : '',
            ));
          });
          continue;
        }
        if (isHumanUserRaw(raw)) {
          raw.contentBlocks.forEach((block, blockIndex) => {
            if (block.type === 'text' && blockSearchText(block).trim()) {
              events.push(messageEvent(raw, block, blockIndex, 'user'));
            } else if (block.type !== 'text') {
              events.push(protocolBlockEvent(raw, block, blockIndex));
            }
          });
          if (raw.interruptedByShutdown) events.push(abortEvent(raw));
        } else {
          events.push(protocolEvent(raw));
          if (raw.interruptedByShutdown && isHostGeneratedPrompt(raw)) events.push(abortEvent(raw));
        }
        continue;
      }

      if (raw.recordType === 'system' && raw.payloadType === 'compact_boundary') {
        events.push(compactionEvent(raw, compactByBoundary.get(raw.rawId) || [raw]));
        continue;
      }
      if (queuedHumanMessages.has(raw.rawId)) {
        events.push(messageEvent(raw, { type: 'text', text: queuedHumanPrompt(raw) }, 0, 'user', 'queued_command'));
        continue;
      }
      if (raw.recordType === 'system' && raw.payloadType === 'informational') {
        events.push(informationalEvent(raw));
        continue;
      }
      const streamError = raw.recordType === 'system' && raw.payloadType === 'api_error' ? streamErrorEvent(raw) : null;
      if (streamError) {
        events.push(streamError);
        continue;
      }
      events.push(protocolEvent(raw));
    }

    return events
      .sort((left, right) => left._sourceOrder - right._sourceOrder || left.id.localeCompare(right.id))
      .map((event) => {
        const copy = { ...event };
        delete copy._sourceOrder;
        return copy;
      });
  }

  return {
    buildLogicalEvents,
    resolveTurnIds,
    toolKind,
  };
}

module.exports = {
  createClaudeLogicalBuilder,
};
