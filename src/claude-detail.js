'use strict';

const { createTranscriptMarkdownRenderer } = require('./shared/transcript-markdown');
const i18n = require('./shared/i18n');
const {
  DATA_URL_MARKER,
  sanitizeLogicalDetailDto,
  sanitizeLogicalDetailValue,
  withMarkdownSource,
} = require('./shared/logical-detail-sanitizer');
const { claudeImagePreviewSection } = require('./claude-images');
const {
  CANONICAL_SCHEMA_VERSION,
  CLAUDE_SOURCE_KIND,
  blockSearchText,
  blockText,
  claudeBashEditDiff,
  claudeRawRef,
  isPlainObject,
  rawEventsForLogicalEvent,
  singleToolResultText,
  stringifyValue,
} = require('./claude-source');

let markdownRenderer = null;

const CLAUDE_LOGICAL_DETAIL_SANITIZER_OPTIONS = Object.freeze({
  marker: DATA_URL_MARKER,
  maxStringChars: 32_000,
  maxTotalStringChars: 128_000,
  maxDepth: 32,
  maxNodes: 1_000,
  maxArrayItems: 128,
  maxObjectEntries: 128,
});
const CLAUDE_LOGICAL_DETAIL_OMIT_OBJECT_KEYS = new Set(['signature']);

function sanitizeClaudeDetailText(value) {
  return sanitizeLogicalDetailValue(
    String(value ?? ''),
    CLAUDE_LOGICAL_DETAIL_SANITIZER_OPTIONS,
  );
}

function sanitizeClaudeDetailDto(dto, options = {}) {
  return sanitizeLogicalDetailDto(dto, {
    ...CLAUDE_LOGICAL_DETAIL_SANITIZER_OPTIONS,
    ...options,
  });
}

function renderMarkdown(text) {
  if (!markdownRenderer) {
    markdownRenderer = createTranscriptMarkdownRenderer();
  }
  return markdownRenderer.render(String(text || ''));
}

function localizeSections(sections, locale) {
  return sections.filter(Boolean).map((section) => {
    if (section.sourceOwnedTitle !== true) return i18n.localizeSection(section, locale);
    const { sourceOwnedTitle, ...sourceOwnedSection } = section;
    return sourceOwnedSection;
  });
}

function eventTitle(event, locale) {
  const known = i18n.lookupKnownLabel(event?.label || '', locale);
  return known || i18n.eventKindLabel(event?.kind || event?.payloadType || event?.recordType || 'event', locale);
}

function rawMeta(raw) {
  return {
    timestamp: raw.timestamp || '',
    turnId: raw.turnId || '',
    status: raw.status || '',
    severity: raw.isApiErrorMessage ? 'error' : 'normal',
    toolName: raw.toolName || '',
    provider: raw.provider || '',
    model: raw.model || '',
    effort: raw.effort || '',
    touchedFiles: raw.touchedFiles || [],
    outputStats: {
      exitCode: raw.exitCode,
      durationMs: raw.durationMs,
    },
    channels: [raw.recordType],
    source: raw.source || null,
  };
}

function logicalMeta(event) {
  return {
    timestamp: event.timestamp || '',
    turnId: event.turnId || '',
    status: event.status || '',
    severity: event.severity || 'normal',
    toolName: event.toolName || event.sourceToolName || '',
    provider: event.provider || '',
    model: event.model || '',
    effort: event.effort || '',
    provenance: event.provenance || null,
    touchedFiles: event.touchedFiles || [],
    outputStats: event.outputStats || {},
    channels: event.channels || [],
    source: event.source || null,
  };
}

function markdownSection(title, text, options = {}) {
  const sanitized = sanitizeClaudeDetailText(text);
  if (!sanitized.trim()) return null;
  return withMarkdownSource({
    ...(options.purpose ? { purpose: options.purpose } : {}),
    type: 'markdown',
    title,
    html: renderMarkdown(sanitized),
    ...(options.hideTitle ? { hideTitle: true } : {}),
  }, sanitized);
}

function jsonSection(title, value, purpose) {
  if (value == null) return null;
  return { ...(purpose ? { purpose } : {}), type: 'json', title, value };
}

function rawJsonSection(title, value, expanded = false, purpose) {
  return { ...(purpose ? { purpose } : {}), type: 'raw_json', title, value, expanded };
}

function noticeSection(title, text, level = 'info', purpose) {
  const sanitized = sanitizeClaudeDetailText(text);
  if (!sanitized.trim()) return null;
  return { ...(purpose ? { purpose } : {}), type: 'notice', title, text: sanitized, level };
}

function codeSection(title, code, language = 'text', role = '', purpose) {
  const sanitized = sanitizeClaudeDetailText(code);
  if (!sanitized.trim()) return null;
  return {
    ...(purpose ? { purpose } : {}),
    type: 'code',
    title,
    code: sanitized,
    language,
    ...(role ? { role } : {}),
  };
}

function terminalSection(title, text, stream = 'stdout', purpose) {
  const sanitized = sanitizeClaudeDetailText(text);
  if (!sanitized.trim()) return null;
  return {
    ...(purpose ? { purpose } : {}),
    type: 'terminal',
    title,
    text: sanitized,
    stream,
    language: 'text',
  };
}

function claudeDetailText(key, locale, vars = {}) {
  return i18n.t(locale, 'claudeDetail', key, vars);
}

function toolRequestTitle(toolName, locale) {
  const tool = String(toolName || '').trim()
    || claudeDetailText('toolNameFallback', locale);
  return claudeDetailText('toolRequestTitle', locale, { tool });
}

function fileChangeFallback(status, locale) {
  const keys = {
    success: 'fileChangeCompleted',
    declined: 'fileChangeDeclined',
    incomplete: 'fileChangeIncomplete',
    failed: 'fileChangeFailed',
  };
  return claudeDetailText(keys[status] || 'fileChangeUnknown', locale);
}

function toolRows(raws, event) {
  let callRaw = null;
  let call = null;
  let resultRaw = null;
  let result = null;
  let resultBlock = null;
  for (const raw of raws) {
    for (const candidate of raw.toolCalls || []) {
      // The block identifies the request even when sibling calls repeat
      // an ID or have no usable ID and therefore cannot own a result.
      if (raw.recordType === 'assistant' && candidate.blockIndex === event.blockIndex
          && candidate.id === (event.callId || '')) {
        callRaw = raw;
        call = candidate;
        break;
      }
    }
    // A referenced request row can itself contain ambiguous result blocks.
    // Only use the exact match selected by the session-wide correlation.
    if (raw.rawId !== event.resultRef?.rawId) continue;
    const candidate = raw.toolResults.find(item => item.blockIndex === event.resultRef.blockIndex
      && item.id === event.callId);
    if (candidate) {
      resultRaw = raw;
      result = candidate;
      resultBlock = raw.contentBlocks[candidate.blockIndex];
    }
  }
  return { callRaw, call, resultRaw, result, resultBlock };
}

function hasUniqueResultOwner(resultRaw, result) {
  const results = resultRaw?.toolResults || [];
  return Boolean(result && results.length === 1 && results[0].blockIndex === result.blockIndex);
}

function uniquelyOwnedStructuredResult(resultRaw, result) {
  if (!hasUniqueResultOwner(resultRaw, result)) return null;
  const structured = resultRaw.toolUseResult;
  return structured && typeof structured === 'object' && !Array.isArray(structured)
    ? structured
    : null;
}

function planUpdateSection(explanation, items, purpose = 'content') {
  const text = sanitizeClaudeDetailText(explanation);
  const steps = (Array.isArray(items) ? items : []).map((item) => {
    if (!item || typeof item !== 'object') return null;
    const step = sanitizeClaudeDetailText(item.step || item.subject || '').trim();
    const status = sanitizeClaudeDetailText(item.status || '').trim();
    if (!step && !status) return null;
    return { step: step || '(unnamed step)', status };
  }).filter(Boolean);
  if (!text.trim() && !steps.length) return null;
  return {
    purpose,
    type: 'plan_update',
    title: 'Plan update',
    explanationHtml: text.trim() ? renderMarkdown(text) : '',
    steps,
  };
}

function taskToolPlanSection(call, structured, locale) {
  const request = call?.input || {};
  if (call?.name === 'mcp__ccd_turn__update_plan') {
    const done = Array.isArray(request.done) ? request.done.filter(Number.isSafeInteger) : [];
    return planUpdateSection([
      request.advance === true ? claudeDetailText('desktopPlanAdvance', locale) : '',
      done.length ? claudeDetailText('desktopPlanDone', locale, { steps: done.join(', ') }) : '',
      Number.isSafeInteger(request.start) ? claudeDetailText('desktopPlanStart', locale, { step: request.start }) : '',
    ].filter(Boolean).join(' '), (Array.isArray(request.items) ? request.items : [])
      .map((item) => ({ step: item?.content, status: item?.status })));
  }
  if (call?.name === 'TaskCreate') {
    return planUpdateSection(
      request.description || '',
      [{
        step: request.subject || structured?.task?.subject || '',
        status: structured?.task?.status || 'pending',
      }],
    );
  }
  if (call?.name === 'TaskUpdate') {
    const taskId = request.taskId || structured?.taskId || '';
    const status = structured?.statusChange?.to || request.status || '';
    const from = structured?.statusChange?.from || '';
    const changed = (Array.isArray(structured?.updatedFields) ? structured.updatedFields : [])
      .map((field) => sanitizeClaudeDetailText(field).trim())
      .filter(Boolean);
    return planUpdateSection(
      from && status
        ? claudeDetailText('taskStatusTransition', locale, { taskId, from, to: status })
        : changed.length
          ? claudeDetailText('taskUpdatedFields', locale, { taskId, fields: changed.join(', ') })
          : '',
      [{ step: request.subject || claudeDetailText('taskFallback', locale, { taskId }), status }],
    );
  }
  return null;
}

function questionCardFits(questions, answers) {
  if (!Array.isArray(questions) || !questions.length || questions.length > 16) return false;
  let remainingOptions = 64;
  let remainingChars = 16_000;
  function countText(...values) {
    for (const value of values) {
      if (typeof value === 'string') remainingChars -= value.length;
    }
    return remainingChars >= 0;
  }

  for (const question of questions) {
    if (!isPlainObject(question)) continue;
    const { header, question: prompt, options } = question;
    if (!countText(header, prompt, recordedAnswer(answers, prompt))) return false;
    if (!Array.isArray(options)) continue;
    remainingOptions -= options.length;
    if (remainingOptions < 0) return false;
    for (const option of options) {
      if (isPlainObject(option) && !countText(option.label, option.description)) return false;
    }
  }
  return true;
}

function recordedAnswer(answers, prompt) {
  return typeof prompt === 'string' && !prompt.includes(DATA_URL_MARKER)
    && Object.hasOwn(answers, prompt) && typeof answers[prompt] === 'string'
    ? answers[prompt]
    : '';
}

function uniqueMultiSelectLabels(answer, labels) {
  const separator = ', ';
  const starts = [0];
  for (let comma = answer.indexOf(separator); comma !== -1; comma = answer.indexOf(separator, comma + separator.length)) {
    starts.push(comma + separator.length);
  }

  const ambiguous = Symbol('ambiguous selection');
  const suffixes = new Map([[answer.length, { label: '', rest: null }]]);
  for (const start of starts.reverse()) {
    if (start === answer.length) continue;
    let match;
    for (const label of labels) {
      if (!answer.startsWith(label, start)) continue;
      const end = start + label.length;
      const atEnd = end === answer.length;
      if (!atEnd && (end + separator.length >= answer.length || !answer.startsWith(separator, end))) continue;
      const rest = suffixes.get(atEnd ? end : end + separator.length);
      if (!rest) continue;
      if (match || rest === ambiguous) {
        match = ambiguous;
        break;
      }
      match = { label, rest };
    }
    if (match) suffixes.set(start, match);
  }

  const selection = suffixes.get(0);
  if (!selection || selection === ambiguous) return [];
  const selected = [];
  for (let item = selection; item.label; item = item.rest) selected.push(item.label);
  return new Set(selected).size === selected.length ? selected : [];
}

function userInputSection(request, structured) {
  const recorded = isPlainObject(structured?.answers) ? structured.answers : {};
  if (!questionCardFits(request.questions, recorded)) return null;

  const text = (value) => typeof value === 'string' ? sanitizeClaudeDetailText(value).trim() : '';
  const questions = request.questions.map((question) => {
    if (!isPlainObject(question)) return null;
    const prompt = text(question.question);
    if (!prompt) return null;
    const options = (Array.isArray(question.options) ? question.options : []).filter((option) => (
      isPlainObject(option) && typeof option.label === 'string' && option.label.trim()
    ));
    const answer = recordedAnswer(recorded, question.question);
    const labels = new Set(options.map((option) => option.label));
    const selected = answer.includes(DATA_URL_MARKER) ? [] : question.multiSelect === true
      ? uniqueMultiSelectLabels(answer, labels)
      : labels.has(answer) ? [answer] : [];
    const answers = selected.length ? selected : answer.trim() ? [answer] : [];
    return {
      id: '',
      title: text(question.header),
      prompt,
      options: options.map((option) => ({
        label: text(option.label),
        description: text(option.description),
        selected: selected.includes(option.label),
      })),
      answers: answers.map((value) => sanitizeClaudeDetailText(value)),
    };
  }).filter(Boolean);
  // The preflight bounds the work. Account for JSON escaping and card fields
  // in the final size before handing the section to shared Detail sanitization.
  if (!questions.length || JSON.stringify(questions).length > 16_000) return null;
  return { purpose: 'content', type: 'user_input', title: 'User input', questions };
}

function userInputRepeatsResult(section, event, request, structured, content) {
  if (event.status !== 'success' || section.questions.length !== request.questions.length
      || !section.questions.every((question) => question.answers.length)
      || !isPlainObject(structured?.answers)) return false;
  if (!Object.entries(structured).every(([key, value]) => ['questions', 'answers'].includes(key)
      || (key === 'annotations' && isPlainObject(value) && !Object.keys(value).length))) return false;

  const prompts = new Set(request.questions.map((question) => question.question));
  const answers = Object.entries(structured.answers);
  if (prompts.size !== section.questions.length || answers.length !== prompts.size
      || !answers.every(([prompt]) => prompts.has(prompt))) return false;

  // Compare the entire recorded text with the known writer's answer echo.
  // A single text block can still carry notes after the echoed answers.
  const text = singleToolResultText(content);
  if (!text || text.includes(DATA_URL_MARKER)) return false;
  const pairs = answers.map(([prompt, answer]) => `"${prompt}"="${answer}"`).join(', ');
  return text === `User has answered your questions: ${pairs}. You can now continue with the user's answers in mind.`;
}

function terminalNotice(status, text, purpose) {
  return noticeSection(
    status === 'stopped' ? 'Stopped' : 'Completion',
    text,
    ['failed', 'error'].includes(status) ? 'error' : status === 'stopped' ? 'warning' : 'info',
    purpose,
  );
}

function lifecycleDetailSections(event, locale) {
  const lifecycle = event?.lifecycle;
  if (!lifecycle) return { timelineSections: [], inspectorSections: [] };
  if (lifecycle.kind === 'goal') {
    const terminal = lifecycle.terminal;
    return {
      timelineSections: [
        markdownSection('Goal condition', lifecycle.condition, { purpose: 'content' }),
        terminal
          ? markdownSection('Result', terminal.reason, { purpose: 'result' })
          : null,
      ].filter(Boolean),
      inspectorSections: [
      ...lifecycle.validations.map((validation) => jsonSection('Goal validation', validation, 'result')),
        terminal
          ? null
          : noticeSection('Lifecycle', claudeDetailText('goalLifecycleActive', locale), 'warning', 'context'),
        jsonSection('Lifecycle data', {
          kind: lifecycle.kind,
          phase: lifecycle.phase,
          initial: lifecycle.initial,
          terminal: terminal ? {
            met: terminal.met,
            iterations: terminal.iterations,
            durationMs: terminal.durationMs,
            tokens: terminal.tokens,
          } : null,
        }, 'context'),
      ].filter(Boolean),
    };
  }
  const terminal = lifecycle.terminal;
  const notifications = Array.isArray(lifecycle.notifications) ? lifecycle.notifications : terminal ? [terminal] : [];
  const isWorkflow = lifecycle.kind === 'async_workflow';
  const launchText = lifecycle.kind === 'background_command'
    ? claudeDetailText(
      lifecycle.timedOutAfterMs ? 'backgroundLifecycleLaunchTimed' : 'backgroundLifecycleLaunch',
      locale,
      { duration: lifecycle.timedOutAfterMs, taskId: lifecycle.taskId },
    )
    : claudeDetailText(
      isWorkflow ? 'asyncWorkflowLifecycleLaunch'
        : lifecycle.kind === 'background_mcp' ? 'mcpLifecycleLaunch'
        : lifecycle.kind === 'monitor' ? 'monitorLifecycleLaunch'
        : event.toolName === 'SendMessage' ? 'asyncAgentLifecycleResume' : 'asyncAgentLifecycleLaunch',
      locale,
      { taskId: lifecycle.taskId },
    );
  const timelineSections = [];
  const inspectorSections = [noticeSection('Lifecycle', launchText, terminal ? 'info' : 'warning', 'context')];
  if (terminal) inspectorSections.unshift(terminalNotice(terminal.status,
    [terminal.summary || terminal.status, terminal.exitCode != null ? (locale === 'zh-CN' ? `进程退出码 ${terminal.exitCode}` : `Process exit code ${terminal.exitCode}`) : ''].filter(Boolean).join(' · '),
    'content'));
  for (const notification of notifications) {
    timelineSections.push(terminalNotice(notification.status, notification.summary, 'result'));
    if (isWorkflow) {
      inspectorSections.push(jsonSection('Workflow terminal', {
        status: notification.status,
        outputFile: notification.outputFile || '',
        result: notification.result || '',
        recovery: notification.recovery || '',
        usage: notification.usage,
        exitCode: notification.exitCode ?? null,
      }, 'result'));
    } else {
      timelineSections.push(markdownSection('Result', notification.result || '', { purpose: 'result' }));
      inspectorSections.push(jsonSection('Usage', notification.usage, 'context'));
    }
  }
  inspectorSections.push(jsonSection('Lifecycle data', {
    kind: lifecycle.kind,
    phase: lifecycle.phase,
    taskId: lifecycle.taskId,
    timedOutAfterMs: lifecycle.timedOutAfterMs,
    terminalStatus: terminal?.status || '',
    exitCode: terminal?.exitCode ?? null,
    stops: notifications.map((notification) => ({
      status: notification.status,
      summary: notification.summary,
      ...(isWorkflow ? {
        outputFile: notification.outputFile || '',
        result: notification.result || '',
        recovery: notification.recovery || '',
      } : {}),
      usage: notification.usage,
      exitCode: notification.exitCode ?? null,
    })),
  }, 'context'));
  return {
    timelineSections: timelineSections.filter(Boolean),
    inspectorSections: inspectorSections.filter(Boolean),
  };
}

function toolDetailSections(raws, event, locale) {
  const {
    call,
    resultRaw,
    result,
    resultBlock,
  } = toolRows(raws, event);
  const request = call?.input || {};
  const ownsResultMetadata = hasUniqueResultOwner(resultRaw, result);
  const resultText = blockText(resultBlock) || (ownsResultMetadata ? resultRaw?.output : '') || '';
  const structuredResult = uniquelyOwnedStructuredResult(resultRaw, result);
  const timelineSections = [];
  const inspectorSections = [];

  if (['TaskCreate', 'TaskUpdate', 'mcp__ccd_turn__update_plan'].includes(call?.name)) {
    timelineSections.push(taskToolPlanSection(call, structuredResult, locale));
    if (!timelineSections[0]) timelineSections.push(jsonSection('Request', request, 'request'));
    // A call moved to the background returns a launch receipt, not its outcome.
    if (!event.lifecycle) {
      timelineSections.push(noticeSection(
        'Result',
        resultText,
        event.status === 'failed' ? 'error' : event.status === 'incomplete' ? 'warning' : 'info',
        'result',
      ));
    }
    inspectorSections.push(jsonSection('Request', request, 'request'));
    inspectorSections.push(jsonSection(event.lifecycle ? 'Launch result' : 'Structured result', structuredResult, 'result'));
    const lifecycle = lifecycleDetailSections(event, locale);
    timelineSections.push(...lifecycle.timelineSections);
    inspectorSections.push(...lifecycle.inspectorSections);
    return {
      timelineSections: timelineSections.filter(Boolean),
      inspectorSections: inspectorSections.filter(Boolean),
    };
  }

  if (event.kind === 'command') {
    const isPowerShell = call?.name.toLowerCase() === 'powershell';
    const language = isPowerShell ? 'powershell' : 'bash';
    const { stdout, stderr } = structuredResult || {};
    const streams = [stdout, stderr].filter(Boolean);
    timelineSections.push(codeSection('Command', request.command || stringifyValue(request), language, 'command', 'request'));
    timelineSections.push(terminalSection('stdout', stdout, 'stdout', 'result'));
    timelineSections.push(terminalSection('stderr', stderr, 'stderr', 'result'));
    if (resultText && !streams.includes(resultText) && streams.join('\n') !== resultText) {
      const stream = event.status === 'failed' ? 'stderr' : 'stdout';
      const title = event.lifecycle ? 'Launch result' : streams.length ? 'Result' : stream;
      timelineSections.push(terminalSection(title, resultText, stream, 'result'));
    }
    inspectorSections.push(jsonSection('Arguments', request, 'request'));
    if (isPowerShell) {
      inspectorSections.push(jsonSection(event.lifecycle ? 'Launch result' : 'Structured result', structuredResult, 'result'));
    }
    if (call?.name === 'Bash' && structuredResult?.bashEditDiff != null) {
      const diff = event.status !== 'declined' ? claudeBashEditDiff(structuredResult) : null;
      if (diff) {
        const shown = diff.textOmitted ? 0 : structuredResult.bashEditDiff.files.length;
        timelineSections.push(noticeSection('Patch', locale === 'zh-CN'
          ? `记录 ${diff.touchedFiles.length} 个文件 · 展示 ${shown} 份 diff。筛选依据：已记录路径。${diff.touchedFiles.length > 256 ? `仅列前 256 条／共 ${diff.touchedFiles.length} 条路径，完整证据见 Raw。` : ''}`
          : `Recorded files: ${diff.touchedFiles.length} · Displayed diffs: ${shown}. Filter basis: recorded paths.${diff.touchedFiles.length > 256 ? ` Showing the first 256 of ${diff.touchedFiles.length} paths; see Raw for complete evidence.` : ''}`, 'info', 'result'));
        timelineSections.push({ type: 'kv', purpose: 'result', title: locale === 'zh-CN' ? '已记录路径' : 'Recorded paths',
          entries: diff.touchedFiles.slice(0, 256).map((file) => ({ key: file, value: structuredResult.bashEditDiff.files.some((item) => item.filePath === file)
            ? (locale === 'zh-CN' ? (diff.textOmitted ? 'Diff 超出展示上限' : 'Diff 已展示') : (diff.textOmitted ? 'Diff exceeds display limits' : 'Diff displayed'))
            : (locale === 'zh-CN' ? '未提供 diff' : 'Diff not supplied'), fact: 'touchedFile' })) });
      }
      if (diff?.text) {
        timelineSections.push({
          purpose: 'result', type: 'diff', title: 'Patch',
          text: sanitizeClaudeDetailText(diff.text),
        });
      }
      if (diff?.textOmitted) {
        timelineSections.push(noticeSection('Patch', locale === 'zh-CN'
          ? 'Diff 正文超过展示上限，已省略；修改路径已保留，完整内容见原始引用。'
          : 'Diff text omitted because it exceeds display limits; changed paths are retained. See raw refs for the full content.',
        'info', 'result'));
      }
      inspectorSections.push(jsonSection('Structured result', {
        bashEditDiff: structuredResult.bashEditDiff,
      }, 'result'));
    }
  } else if (event.kind === 'patch') {
    const file = [request.file_path, request.filePath, request.path, request.notebook_path]
      .find((value) => typeof value === 'string' && value.trim());
    const content = request.content || request.new_string || request.newString || '';
    const contentSection = codeSection(file || 'File content', content, '', '', 'request');
    timelineSections.push(file && contentSection ? { ...contentSection, sourceOwnedTitle: true } : contentSection);
    inspectorSections.push(jsonSection('Request', request, 'request'));
    timelineSections.push(noticeSection(
      'Result',
      resultText || fileChangeFallback(event.status, locale),
      event.status === 'failed' ? 'error' : event.status === 'declined' || event.status === 'incomplete' ? 'warning' : 'info',
      'result',
    ));
  } else {
    const userInput = call?.name === 'AskUserQuestion' ? userInputSection(request, structuredResult) : null;
    timelineSections.push(userInput);
    inspectorSections.push(jsonSection('Request', request, 'request'));
    if (structuredResult && typeof structuredResult === 'object') {
      inspectorSections.push(jsonSection(event.lifecycle ? 'Launch result' : 'Structured result', structuredResult, 'result'));
    }
    if (!event.lifecycle && !(userInput && userInputRepeatsResult(userInput, event, request, structuredResult, resultBlock?.content))) {
      timelineSections.push(terminalSection('Result', resultText, event.status === 'failed' ? 'stderr' : 'stdout', 'result'));
    }
  }
  const lifecycle = lifecycleDetailSections(event, locale);
  timelineSections.push(...lifecycle.timelineSections);
  inspectorSections.push(...lifecycle.inspectorSections);
  if (!timelineSections.some(Boolean)) {
    timelineSections.push(noticeSection(
      eventTitle(event, locale),
      event.preview || event.searchText || eventTitle(event, locale),
      event.status === 'failed' ? 'error' : 'info',
      'content',
    ));
  }
  return {
    timelineSections: timelineSections.filter(Boolean),
    inspectorSections: inspectorSections.filter(Boolean),
  };
}

function compactionDetailSections(raws) {
  const boundary = raws.find((raw) => raw.recordType === 'system' && raw.payloadType === 'compact_boundary');
  const summary = raws.find((raw) => raw.isCompactSummary);
  return {
    timelineSections: [markdownSection('Compaction summary', summary?.messageText, { purpose: 'content' })].filter(Boolean),
    inspectorSections: [jsonSection('Compaction metadata', boundary?.parsed?.compactMetadata, 'context')].filter(Boolean),
  };
}

function rawTimelineSections(raw, locale) {
  const sections = [];
  if (raw.messageText) {
    sections.push(markdownSection(
      raw.payloadType === 'thinking' ? 'Reasoning' : 'Message',
      raw.messageText,
      { hideTitle: true },
    ));
  }
  if (raw.toolCalls?.length) {
    for (const call of raw.toolCalls) {
      const shell = String(call.name).toLowerCase();
      if (['bash', 'powershell'].includes(shell)) {
        sections.push(codeSection('Command', call.input?.command || stringifyValue(call.input), shell, 'command'));
      } else {
        sections.push(jsonSection(toolRequestTitle(call.name, locale), call.input));
      }
    }
  }
  if (raw.toolResults?.length) {
    sections.push(terminalSection(
      'Tool result',
      raw.output || stringifyValue(raw.toolUseResult),
      raw.status === 'failed' ? 'stderr' : 'stdout',
    ));
    if (raw.toolUseResult && typeof raw.toolUseResult === 'object') {
      sections.push(jsonSection('Structured result', raw.toolUseResult));
    }
  }
  if (raw.recordType === 'system') {
    sections.push(noticeSection(
      eventTitle(raw, locale),
      raw.parsed?.content || raw.preview,
      raw.parsed?.level === 'error' ? 'error' : raw.parsed?.level === 'warning' ? 'warning' : 'info',
    ));
    if (raw.parsed?.compactMetadata) sections.push(jsonSection('Compaction metadata', raw.parsed.compactMetadata));
  }
  if (!sections.length && raw.preview) sections.push(noticeSection(eventTitle(raw, locale), raw.preview));
  return sections.filter(Boolean);
}

function logicalDetailSections(event, raws, locale) {
  if (['user_message', 'assistant_message', 'reasoning'].includes(event.kind)) {
    const raw = raws[0];
    const block = raw?.contentBlocks?.[event.blockIndex ?? 0];
    const duration = event.kind === 'reasoning' ? event.outputStats?.durationMs : null;
    const durationNotice = duration == null ? null
      : noticeSection('', claudeDetailText('reasoningDuration', locale, { duration }), 'info', 'context');
    // A parent message can contain other answers and search-only attribution.
    if (event.kind === 'reasoning' && !event.hasReadableReasoning) {
      return {
        timelineSections: [
          noticeSection('', 'No readable reasoning text was recorded.', 'info', 'context'),
          durationNotice,
        ].filter(Boolean),
        inspectorSections: [],
      };
    }
    const text = event.subtype === 'queued_command' ? raw?.parsed?.attachment?.prompt
      : block ? blockText(block) : raw?.messageText || event.searchText;
    return {
      timelineSections: [
        markdownSection(eventTitle(event, locale), text, { hideTitle: true, purpose: 'content' }),
        durationNotice,
      ].filter(Boolean),
      inspectorSections: [],
    };
  }
  if (['command', 'read', 'patch', 'web_search', 'agent_coordination', 'mcp_call', 'other_tool_call'].includes(event.kind)) {
    return toolDetailSections(raws, event, locale);
  }
  if (event.kind === 'proposed_plan') {
    const { call } = toolRows(raws, event);
    return {
      timelineSections: [markdownSection('Proposed plan', call?.input?.plan || event.searchText, { purpose: 'content' })].filter(Boolean),
      inspectorSections: [],
    };
  }
  if (event.kind === 'plan_update') {
    return {
      timelineSections: [planUpdateSection('', event.planSnapshot || [])].filter(Boolean),
      inspectorSections: [],
    };
  }
  if (event.kind === 'compaction') return compactionDetailSections(raws);
  if (event.kind === 'goal') return lifecycleDetailSections(event, locale);
  if (['error', 'warning', 'abort'].includes(event.kind)) {
    const raw = raws[0];
    // A deep API error's search text can include leaves omitted from Detail.
    const text = raw?.isApiErrorMessage && raw._depthLimited
      ? [...raw.contentBlocks.map(blockSearchText), raw.parsed.error, raw.parsed.apiErrorStatus,
        event.provenance?.attributionSkill].filter(Boolean).join('\n')
      : event.searchText;
    return {
      timelineSections: [noticeSection(
        eventTitle(event, locale),
        text || event.preview,
        event.kind === 'error' ? 'error' : 'warning',
        'result',
      )].filter(Boolean),
      inspectorSections: [],
    };
  }
  if (event.layer === 'protocol' && event.subtype === 'task_reminder') {
    return {
      timelineSections: [planUpdateSection('', event.planSnapshot || [])].filter(Boolean),
      inspectorSections: [],
    };
  }
  if (event.layer === 'protocol' && event.subtype === 'away_summary') {
    return {
      timelineSections: [markdownSection('Away summary', raws[0]?.parsed?.content || event.searchText, { hideTitle: true, purpose: 'content' })].filter(Boolean),
      inspectorSections: [],
    };
  }
  if (event.layer === 'protocol' && ['plan_mode', 'plan_mode_exit'].includes(event.subtype)) {
    return {
      timelineSections: [],
      inspectorSections: [jsonSection('Plan mode', raws[0]?.parsed?.attachment || {}, 'context')].filter(Boolean),
    };
  }
  return {
    timelineSections: [],
    inspectorSections: [noticeSection(eventTitle(event, locale), event.preview || event.searchText, 'info', 'fallback')].filter(Boolean),
  };
}

function buildClaudeEventDetail(session, eventId, layer = 'main', options = {}) {
  const locale = i18n.resolveLocale(options.locale);
  if (layer === 'raw') {
    const raw = session.rawEvents.find((candidate) => candidate.rawId === eventId);
    if (!raw) return null;
    return sanitizeClaudeDetailDto({
      id: raw.rawId,
      schemaVersion: CANONICAL_SCHEMA_VERSION,
      sourceKind: CLAUDE_SOURCE_KIND,
      kind: raw.payloadType || raw.recordType,
      subtype: raw.role || '',
      layer: 'raw',
      title: i18n.rawRecordLabel(raw.payloadType || raw.recordType, locale),
      sourceLocator: raw.sourceLocator,
      sourceRecordType: raw.recordType || '',
      sourceEventType: raw.payloadType || '',
      meta: rawMeta(raw),
      rawRefs: [claudeRawRef(raw)],
      timelineSections: localizeSections(rawTimelineSections(raw, locale), locale),
      inspectorSections: localizeSections([
        rawJsonSection('Raw JSON', raw.parseError ? {
          parseError: raw.parseError,
          rawText: raw.rawText,
        } : raw.parsed, true),
      ], locale),
    });
  }

  const event = session.logicalEvents.find((candidate) => candidate.id === eventId && candidate.layer === layer);
  if (!event) return null;
  const raws = rawEventsForLogicalEvent(session, event);
  const detailSections = logicalDetailSections(event, raws, locale);
  const imagePreview = claudeImagePreviewSection(event, raws, locale);
  return sanitizeClaudeDetailDto({
    id: event.id,
    schemaVersion: CANONICAL_SCHEMA_VERSION,
    sourceKind: CLAUDE_SOURCE_KIND,
    kind: event.kind,
    subtype: event.subtype,
    layer: event.layer,
    title: eventTitle(event, locale),
    sourceLocator: event.sourceLocator,
    meta: logicalMeta(event),
    rawRefs: event.rawRefs,
    timelineSections: localizeSections(detailSections.timelineSections, locale),
    inspectorSections: localizeSections([imagePreview, ...detailSections.inspectorSections].filter(Boolean), locale),
  }, { omitObjectKeys: CLAUDE_LOGICAL_DETAIL_OMIT_OBJECT_KEYS });
}

module.exports = {
  buildClaudeEventDetail,
};
