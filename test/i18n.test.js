'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const i18n = require('../src/shared/i18n');
const { __testOnly, getTimeline, buildEventDetail, eventKindCatalog } = require('../src/codex');
const { createServer } = require('../server');
const { withFrozenCodexPresentation } = require('../src/frozen-export-context');
const { defaultEventKindCatalog } = require('../src/session-query');
const { getSourceAdapter } = require('../src/source-adapters');

const fixtureCodexHome = path.join(__dirname, 'fixtures', 'codex-home');
const fixtureRepo = 'G:\\vibe\\term-agent';
const primaryFixtureSessionId = '11111111-1111-1111-1111-111111111111';
const buildIndex = __testOnly.buildUncompactedIndexForDetailTests;
const allowedZhTerms = new Set([
  'agents.md',
  'api',
  'chatgpt',
  'cli',
  'claude',
  'codex',
  'css',
  'dom',
  'dto',
  'figma',
  'function_call',
  'gb18030',
  'github',
  'html',
  'http',
  'https',
  'hook',
  'id',
  'js',
  'json',
  'jsonl',
  'markdown',
  'mcp',
  'mime',
  'node.js',
  'npm',
  'openai',
  'playwright',
  'powershell',
  'session',
  'sessions',
  'transcript',
  'uri',
  'url',
  'utf-8',
  'uuid',
  'agent',
  'review',
  'subagent',
  'token',
  'accounting',
]);
const allowedZhPhrases = [
  'JS REPL',
];
const allowedZhTermsByPath = new Map([
  ['section.The completion records arguments as null. The original request exceeds 262144 UTF-8 bytes as compact JSON, consistent with Codex omitting the arguments. The displayed input comes from the request.', new Set(['null'])],
  ['ui.qoderProjectWorkspaces', new Set(['qoder'])],
  ['ui.projectPathLegacyBadge', new Set(['posix'])],
  ['ui.projectPathLegacyNotice', new Set(['posix', 'unc'])],
  ['ui.projectPathRuleEmpty', new Set(['posix'])],
  ['ui.projectPathRulePosix', new Set(['posix'])],
  ['ui.projectPathRuleUnc', new Set(['windows', 'unc'])],
  ['ui.piNativeSession', new Set(['pi'])],
  ['ui.turnLineage', new Set(['turn'])],
  ['ui.lineageCurrent', new Set(['turn'])],
  ['section.summary is compatibility-only evidence. realtime_active does not identify an audio session.', new Set(['summary', 'realtime_active'])],
  ['ui.sourceZstdUnavailable', new Set(['node', 'zstd'])],
  ['ui.sourceSqliteUnavailable', new Set(['node', 'sqlite'])],
  ['ui.deepseekSchemaUnsupported', new Set(['sqlite'])],
  ['ui.deepseekHistoryIncomplete', new Set(['sqlite'])],
  ['ui.deepseekHistoryNotice', new Set(['sqlite'])],
  ['ui.deepseekSqliteHistoryNotice', new Set(['sqlite'])],
  ['ui.deepseekReindexLoss', new Set(['sqlite'])],
  ['foldingCondition.codeModeScriptOperation.1', new Set(['code', 'mode'])],
  ['kind.code_mode_operation', new Set(['code', 'mode'])],
  ['logicalLabel.Code Mode operation', new Set(['code', 'mode'])],
  ['section.Code Mode operation', new Set(['code', 'mode'])],
  ['section.Exec command', new Set(['exec'])],
  ['section.Shell command', new Set(['shell'])],
  ['ui.enclosingOperation', new Set(['code', 'mode'])],
  ['ui.entireProjectScopeShort', new Set(['project'])],
  ['ui.anyCodeModeRequest', new Set(['code', 'mode'])],
  ['ui.codeModeKindSubgroup', new Set(['code', 'mode'])],
  ['ui.codeModeRequest', new Set(['code', 'mode'])],
  ['ui.codeModeRules', new Set(['code', 'mode'])],
  ['ui.codeModeRulesDescription', new Set(['code', 'mode'])],
  ['ui.viewEnclosingOperation', new Set(['code', 'mode'])],
]);

function stripAllowedNoise(value) {
  let text = String(value || '').replace(/\{[A-Za-z0-9_]+\}/g, ' ');
  for (const phrase of allowedZhPhrases) {
    text = text.replace(new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' ');
  }
  return text;
}

function asciiTokens(value) {
  const stripped = stripAllowedNoise(value);
  return stripped.match(/[A-Za-z][A-Za-z0-9_]*(?:[.-][A-Za-z0-9_]+)*/g) || [];
}

function catalogStrings(source, pathParts = []) {
  if (Array.isArray(source)) {
    return source.flatMap((item, index) => catalogStrings(item, [...pathParts, String(index)]));
  }
  if (source && typeof source === 'object') {
    return Object.keys(source)
      .sort()
      .flatMap((key) => catalogStrings(source[key], [...pathParts, key]));
  }
  return typeof source === 'string' ? [{ path: pathParts.join('.'), value: source }] : [];
}

function requestJson(server, requestPath) {
  return new Promise((resolve, reject) => {
    const { port } = server.address();
    http.get({ hostname: '127.0.0.1', port, path: requestPath }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: res.statusCode, body: JSON.parse(body) });
        } catch (error) {
          reject(error);
        }
      });
    }).on('error', reject);
  });
}

test('i18n resolves supported locales and falls back predictably', () => {
  assert.equal(i18n.resolveLocale('zh'), 'zh-CN');
  assert.equal(i18n.resolveLocale('zh-CN,zh;q=0.9'), 'zh-CN');
  assert.equal(i18n.resolveLocale('en-US'), 'en');
  assert.equal(i18n.resolveLocale('fr-FR'), 'en');
  assert.equal(i18n.t('zh-CN', 'ui', 'mainTimeline'), '主时间线');
  assert.equal(i18n.displayStateLabel('expanded', 'zh-CN'), '展开');
  assert.equal(i18n.eventKindLabel('command', 'en'), 'Command');
  assert.equal(i18n.eventKindLabel('command', 'zh-CN'), '命令');
  assert.equal(i18n.eventKindLabel('read', 'en'), 'Read');
  assert.equal(i18n.eventKindLabel('read', 'zh-CN'), '文件读取');
  assert.equal(i18n.eventKindLabel('goal', 'zh-CN'), '目标');
  assert.equal(i18n.eventKindLabel('developer_message', 'zh-CN'), '开发者消息');
  assert.equal(i18n.eventKindLabel('code_mode_operation', 'en'), 'Code Mode tool call');
  assert.equal(i18n.eventKindLabel('code_mode_operation', 'zh-CN'), 'Code Mode 工具调用');
  assert.equal(i18n.eventKindLabel('code_mode_script_operation', 'en'), 'Scripted operation');
  assert.equal(i18n.eventKindLabel('code_mode_script_operation', 'zh-CN'), '脚本化操作');
  assert.equal(i18n.eventKindLabel('goal_context', 'zh-CN'), '目标上下文');
  assert.equal(i18n.statusLabel('blocked', 'zh-CN'), '已阻塞');
  assert.equal(i18n.statusLabel('budget_limited', 'zh-CN'), '已达到预算限制');
  assert.equal(i18n.statusLabel('complete', 'zh-CN'), '已完成');
  assert.equal(i18n.statusLabel('completed', 'zh-CN'), '已完成');
  assert.equal(i18n.statusLabel('usage_limited', 'zh-CN'), '已达到用量限制');
  assert.equal(i18n.searchStatusLabel('complete', 'zh-CN'), '目标已完成');
  assert.equal(i18n.searchStatusLabel('completed', 'zh-CN'), '事件已完成');
  assert.notEqual(i18n.searchStatusLabel('complete', 'zh-CN'), i18n.searchStatusLabel('completed', 'zh-CN'));
  assert.equal(i18n.sectionTitle('Structured result', 'en'), 'Structured result');
  assert.equal(i18n.sectionTitle('Structured result', 'zh-CN'), '结构化结果');
  assert.equal(i18n.sectionTitle('Compaction metadata', 'zh-CN'), '压缩元数据');
  assert.equal(i18n.sectionTitle('Compaction summary', 'zh-CN'), '压缩摘要');
  assert.equal(i18n.sectionTitle('Tool result', 'zh-CN'), '工具结果');
  assert.equal(i18n.sectionTitle('stdout', 'zh-CN'), '标准输出');
  assert.equal(i18n.t('zh-CN', 'claudeDetail', 'toolRequestTitle', { tool: 'Read' }), 'Read 请求');
  assert.equal(i18n.t('zh-CN', 'claudeDetail', 'fileChangeCompleted'), '文件改动已完成。');
  assert.equal(i18n.t('en', 'ui', 'statusGroupGoalLifecycle'), 'Goal lifecycle');
  assert.equal(i18n.t('zh-CN', 'ui', 'statusGroupExecutionOutcome'), '执行结果');
  assert.equal(i18n.t('zh-CN', 'ui', 'statusGroupEventLifecycle'), '事件生命周期');
  assert.equal(i18n.t('en', 'ui', 'codeModeKindSubgroup'), '↳ Code Mode tool call');
  assert.equal(i18n.t('zh-CN', 'ui', 'codeModeKindSubgroup'), '↳ Code Mode 工具调用');
  assert.equal(i18n.t('zh-CN', 'ui', 'codeModeDeclaredSequence'), '声明顺序');
  assert.equal(i18n.t('en', 'ui', 'codeModeRequest'), 'Code Mode request');
  assert.equal(i18n.t('zh-CN', 'ui', 'codeModeRequest'), 'Code Mode 请求');
  assert.equal(i18n.t('en', 'ui', 'declaredRequestOption', { value: 'Shell command' }), 'Declared: Shell command');
  assert.equal(i18n.t('zh-CN', 'ui', 'declaredRequestOption', { value: 'Shell 命令' }), '声明：Shell 命令');
  assert.equal(i18n.t('en', 'ui', 'anyCodeModeRequest'), 'Any Code Mode request');
  assert.equal(i18n.t('zh-CN', 'ui', 'anyCodeModeRequest'), '任意 Code Mode 请求');
  assert.equal(i18n.t('en', 'ui', 'kindGroupCommonWorkName'), 'Work and tools');
  assert.equal(i18n.t('zh-CN', 'ui', 'kindGroupCommonWorkName'), '工作与工具');
  assert.equal(i18n.t('zh-CN', 'ui', 'kindGroupAgentSystemName'), '代理与系统事件');
  assert.equal(i18n.t('en', 'ui', 'inheritOrdinaryToolState', { state: 'Collapsed' }), 'Inherit: Collapsed');
  assert.equal(i18n.t('zh-CN', 'ui', 'inheritOrdinaryToolState', { state: '折叠' }), '继承：折叠');
  assert.equal(i18n.t('en', 'ui', 'codeModeRequestSummary'), 'Request');
  assert.equal(i18n.t('zh-CN', 'ui', 'codeModeRequestSummary'), '请求');
  assert.equal(i18n.t('zh-CN', 'ui', 'codeModeNoArguments'), '无参数');
  assert.equal(i18n.t('en', 'ui', 'codeModeRequestStructure', { field: 'Plan', shape: 'empty list' }), 'Plan: empty list');
  assert.equal(i18n.t('zh-CN', 'ui', 'codeModeRequestStructure', { field: '计划', shape: '空列表' }), '计划：空列表');
  assert.equal(i18n.t('en', 'ui', 'codeModeSourceExcerpt'), 'Source');
  assert.equal(i18n.t('zh-CN', 'ui', 'codeModeSourceExcerpt'), '源码');
  assert.equal(i18n.t('en', 'ui', 'codeModeSourceExcerptMore'), 'Additional source not shown.');
  assert.equal(i18n.t('zh-CN', 'ui', 'codeModeSourceExcerptMore'), '还有未显示的源码。');
  assert.equal(i18n.t('en', 'ui', 'codeModeStepCountOne'), '1 step');
  assert.equal(i18n.t('zh-CN', 'ui', 'codeModeStepCount', { count: 2 }), '2 个步骤');
  assert.equal(i18n.t('en', 'ui', 'tokenUsage'), 'Token usage');
  assert.equal(i18n.t('zh-CN', 'ui', 'tokenUsage'), 'Token 使用情况');
  assert.equal(i18n.t('en', 'ui', 'cacheDiscontinuitySingleLink'), 'Cache discontinuity · View protocol evidence');
  assert.equal(i18n.t('en', 'ui', 'cacheDiscontinuityMultipleLink', { count: 2 }), '2 cache discontinuities · View evidence');
  assert.equal(i18n.t('zh-CN', 'ui', 'cacheDiscontinuityMultipleLink', { count: 2 }), '2 次缓存复用中断 · 查看证据');
  assert.equal(i18n.t('zh-CN', 'ui', 'viewMainContext'), '查看主时间线上下文');
  assert.equal(i18n.sectionTitle('Comparison Context', 'zh-CN'), '对比上下文');
  assert.equal(i18n.sectionTitle('Comparable; no discontinuity inferred', 'zh-CN'), '可对比；未推断出缓存复用中断');
  assert.equal(
    i18n.sectionTitle('This cache discontinuity is inferred from adjacent token accounting; the transcript does not provide explicit cache-expiry evidence.', 'zh-CN'),
    '该缓存复用中断由相邻的 token accounting 推断；转录中没有提供显式的缓存过期证据。',
  );
  assert.equal(
    i18n.t('en', 'ui', 'chooseProject'),
    'Choose a session working directory from the selected transcript source to analyze.',
  );
  assert.equal(
    i18n.t('zh-CN', 'ui', 'chooseProject'),
    '从当前转录来源中选择一个会话工作目录进行分析。',
  );
  assert.equal(
    i18n.t('en', 'ui', 'indexingProject'),
    'Indexing matching sessions from the selected transcript source before showing the project timeline.',
  );
  assert.equal(
    i18n.t('zh-CN', 'ui', 'indexingProject'),
    '正在索引当前转录来源中匹配的会话，然后显示项目时间线。',
  );
  assert.equal(i18n.t('en', 'ui', 'childSessionCountOne'), '1 child session');
  assert.equal(i18n.t('en', 'ui', 'expandChildSessionsOne'), 'Show 1 child session');
  assert.equal(i18n.t('en', 'ui', 'collapseChildSessionsOne'), 'Hide 1 child session');
  assert.equal(i18n.t('en', 'ui', 'childSessionCount', { count: 2 }), '2 child sessions');
  assert.equal(i18n.humanize('mcp_tool_call'), 'MCP Tool Call');
  assert.equal(i18n.humanize('js_repl'), 'JS REPL');
  assert.deepEqual(i18n.localizeCondition({ id: 'codeModeScriptOperation' }, 'zh-CN'), {
    id: 'codeModeScriptOperation',
    name: '脚本化操作',
    description: '无法安全投影为声明请求的 Code Mode 工具调用。',
  });
});

test('count interpolation selects the singular form only where a locale defines one', () => {
  assert.match(i18n.t('en', 'ui', 'deepseekReindexLoss', { count: 1 }), /1 SQLite session may/);
  assert.match(i18n.t('en', 'ui', 'deepseekReindexLoss', { count: 2 }), /2 SQLite sessions may/);
  assert.match(i18n.t('zh-CN', 'ui', 'deepseekReindexLoss', { count: 1 }), /1 个 SQLite 会话/);
  assert.equal(i18n.t('en', 'ui', 'toolCountShort', { count: 1 }), '1 tool');
  assert.equal(i18n.t('en', 'ui', 'toolCountShort', { count: 0 }), '0 tools');
  assert.equal(i18n.t('en', 'ui', 'toolCountShort', { count: 2 }), '2 tools');
  assert.equal(i18n.t('en', 'ui', 'suggestionEventCount', { count: '1' }), '1 event');
  assert.equal(i18n.t('en', 'ui', 'filterCountOne', { count: 1 }), '1 filter');
  assert.equal(i18n.t('zh-CN', 'ui', 'toolCountShort', { count: 1 }), '1 个工具');
  assert.equal(i18n.t('en', 'ui', 'mainTimeline', { count: 1 }), 'Main timeline');
});

test('known label lookup translates exact keys and English catalog values without losing fallback compatibility', () => {
  assert.equal(i18n.lookupKnownLabel('Failed command', 'zh-CN'), '失败命令');
  assert.equal(i18n.lookupKnownLabel('Goal complete', 'zh-CN'), '目标已完成');
  assert.equal(i18n.lookupKnownLabel('Goal budget limited', 'zh-CN'), '目标已达到预算限制');
  assert.equal(i18n.lookupKnownLabel('Goal usage limited', 'zh-CN'), '目标已达到用量限制');
  assert.equal(i18n.lookupKnownLabel('Incomplete goal call', 'zh-CN'), '目标调用未完成');
  assert.equal(i18n.lookupKnownLabel('user_message', 'zh-CN'), '用户消息');
  assert.equal(i18n.lookupKnownLabel('User message', 'zh-CN'), '用户消息');
  assert.equal(i18n.lookupKnownLabel('Web search', 'zh-CN'), '网页搜索');
  assert.equal(i18n.lookupKnownLabel('Image Generation', 'zh-CN'), '图片生成');
  assert.equal(i18n.lookupKnownLabel('Developer message', 'zh-CN'), '开发者消息');
  assert.equal(i18n.lookupKnownLabel('No such label', 'zh-CN'), '');
  assert.equal(i18n.knownLabel('No such label', 'zh-CN'), 'No such label');
});

test('Cache Observation copy avoids causal or expiry claims outside the fixed negative notice', () => {
  const notice = 'This cache discontinuity is inferred from adjacent token accounting; the transcript does not provide explicit cache-expiry evidence.';
  const cacheUiKeys = [
    'tokenUsage',
    'cacheInput',
    'cacheCached',
    'cacheReuse',
    'cacheOutput',
    'cacheDiscontinuity',
    'cacheDiscontinuityAfter',
    'cacheDiscontinuityCachedChange',
    'cacheDiscontinuitySingleLink',
    'cacheDiscontinuityMultipleLink',
    'viewMainContext',
  ];
  const forbidden = /\b(?:expired|expiration|ttl|likely expired|probably expired|likely cause|cache health)\b/i;
  for (const locale of ['en', 'zh-CN']) {
    for (const key of cacheUiKeys) {
      assert.doesNotMatch(i18n.t(locale, 'ui', key, { count: 2, elapsed: '14s', previous: '16k', current: '0' }), forbidden);
    }
  }
  assert.equal(i18n.sectionTitle(notice, 'en'), notice);
  assert.match(notice, /inferred from adjacent token accounting/);
  assert.match(notice, /does not provide explicit cache-expiry evidence/);
  assert.equal(
    i18n.sectionTitle(notice, 'zh-CN'),
    '该缓存复用中断由相邻的 token accounting 推断；转录中没有提供显式的缓存过期证据。',
  );
});

test('DeepSeek format 4 display copy localizes while native source fields stay unchanged', () => {
  assert.equal(i18n.eventKindLabel('assistant/attempt', 'zh-CN'), '未提交消息的助手尝试');
  assert.equal(i18n.eventKindLabel('system/message', 'zh-CN'), '系统消息');
  assert.equal(i18n.eventKindLabel('developer/message', 'zh-CN'), '开发者消息');
  assert.equal(i18n.rawRecordLabel('tool/ptc-dispatch', 'en'), 'tool/ptc-dispatch');
  assert.equal(i18n.rawRecordLabel('tool/ptc-dispatch', 'zh-CN'), '程序化工具调用已结算');
  assert.equal(i18n.lookupKnownLabel('Uncommitted assistant attempt', 'zh-CN'), '未提交消息的助手尝试');
  const evidence = i18n.localizeSection({
    type: 'kv', title: 'Embedded stream evidence',
    entries: [
      { key: 'Stream chunks', value: '12' },
      { key: 'Finish reason', value: 'aborted' },
      { key: 'Source kind', value: 'system-prompt' },
      { key: 'Agent reasoning effort', value: 'high' },
    ],
  }, 'zh-CN');
  assert.equal(evidence.title, '嵌入式流证据');
  assert.deepEqual(evidence.entries.map(entry => entry.key), ['流片段数', '响应结束原因', '来源类型', '代理推理强度']);
  assert.deepEqual(evidence.entries.map(entry => entry.value), ['12', 'aborted', 'system-prompt', 'high']);
  const notice = 'This source attempt committed no surface message. Streamed tool argument fragments do not establish a dispatched tool call; exact chunks and timing remain in its Raw record.';
  const localized = i18n.localizeSection({ type: 'notice', title: 'Uncommitted assistant attempt', text: notice }, 'zh-CN');
  assert.equal(localized.title, '未提交消息的助手尝试');
  assert.equal(localized.text, '此来源尝试未提交模型可见消息。流中的工具参数片段不能证明工具调用已派发；精确片段和时间仍保留在其原始记录中。');
  assert.equal(i18n.sectionTitle(notice, 'en'), notice);
  assert.equal(i18n.sectionTitle('This context message contains no visible text.', 'zh-CN'), '此上下文消息不含可见文本。');
});

test('strict known label lookup does not treat default-locale fallback as a zh-CN hit', () => {
  const zhLogicalLabels = i18n.catalogs['zh-CN'].logicalLabel;
  const original = zhLogicalLabels['Failed command'];
  delete zhLogicalLabels['Failed command'];
  try {
    assert.equal(i18n.lookupKnownLabel('Failed command', 'zh-CN'), '');
    assert.equal(i18n.knownLabel('Failed command', 'zh-CN'), 'Failed command');
  } finally {
    zhLogicalLabels['Failed command'] = original;
  }
});

test('unknown display labels use shared humanization without changing machine values', () => {
  const catalog = eventKindCatalog([{
    logicalEvents: [
      { layer: 'main', kind: 'future_toolCall' },
      { layer: 'protocol', kind: 'protocol', subtype: 'mcp_custom_event' },
    ],
    rawEvents: [
      { recordType: 'event_msg', payloadType: 'future_raw_type' },
    ],
  }]);

  assert.deepEqual(catalog.main[0], { value: 'future_toolCall', label: 'Future Tool Call', count: 1 });
  assert.deepEqual(catalog.protocol[0], { value: 'mcp_custom_event', label: 'MCP Custom Event', count: 1 });
  assert.deepEqual(catalog.raw[0], { value: 'future_raw_type', label: 'future_raw_type', count: 1 });
});

test('empty event labels fall back to localized kinds while raw identifiers remain literal', () => {
  assert.equal(i18n.logicalEventLabel({ kind: 'user_message', layer: 'main', label: '  ' }, 'zh-CN'), '用户消息');
  assert.equal(i18n.logicalEventLabel({ kind: 'protocol', layer: 'protocol', subtype: 'pi_usage' }, 'zh-CN'), '已记录用量');
  for (const type of ['constructor', '__proto__', 'future_type', 'future_type ']) {
    assert.equal(i18n.rawRecordLabel(type, 'zh-CN'), type);
  }
});

test('event-kind options sort by the requested language in live and frozen catalogs', () => {
  const sessions = [{
    logicalEvents: [
      ...['future_type', 'assistant_message', 'patch', 'warning', 'command', 'future-type']
        .map((kind) => ({ layer: 'main', kind })),
      ...['task_complete', 'token_count', 'task_started']
        .map((subtype) => ({ layer: 'protocol', kind: 'protocol', subtype })),
    ],
    rawEvents: ['agent_message', 'task_started', 'token_count'].map((payloadType) => ({ payloadType })),
  }];
  const expected = {
    en: {
      main: ['assistant_message', 'command', 'future-type', 'future_type', 'patch', 'warning'],
      protocol: ['task_complete', 'task_started', 'token_count'],
      raw: ['agent_message', 'task_started', 'token_count'],
    },
    'zh-CN': {
      main: ['warning', 'command', 'patch', 'assistant_message', 'future-type', 'future_type'],
      protocol: ['token_count', 'task_started', 'task_complete'],
      raw: ['token_count', 'task_started', 'agent_message'],
    },
  };
  for (const [locale, order] of Object.entries(expected)) {
    for (const catalog of [eventKindCatalog, defaultEventKindCatalog]) {
      const live = catalog(sessions, { locale });
      const frozen = withFrozenCodexPresentation(() => catalog(sessions, { locale }));
      assert.deepEqual(frozen, live);
      for (const layer of Object.keys(order)) {
        assert.deepEqual(live[layer].map((option) => option.value), order[layer], `${locale} ${layer}`);
      }
    }
  }
});

test('zh-CN catalog only keeps approved English terms in display text', () => {
  const offenders = [];
  for (const entry of catalogStrings(i18n.catalogs['zh-CN'])) {
    const unexpected = asciiTokens(entry.value)
      .filter((token) => {
        const normalized = token.toLowerCase();
        return !allowedZhTerms.has(normalized)
          && !allowedZhTermsByPath.get(entry.path)?.has(normalized);
      });
    if (unexpected.length) {
      offenders.push(`${entry.path}: ${JSON.stringify(entry.value)} -> ${[...new Set(unexpected)].join(', ')}`);
    }
  }

  assert.deepEqual(offenders, []);
});

test('zh-CN protocol and section labels avoid mechanical schema wording', () => {
  assert.equal(i18n.t('zh-CN', 'ui', 'rawFixedRules'), '原始事件记录和模型响应记录保持折叠；其他原始记录显示为摘要。');
  assert.equal(i18n.t('zh-CN', 'protocol', 'thread_goal_updated'), '会话线程目标已更新');
  assert.equal(i18n.t('zh-CN', 'protocol', 'turn_started'), '对话轮次开始');
  assert.equal(i18n.t('zh-CN', 'protocol', 'turn_complete'), '对话轮次完成');
  assert.equal(i18n.t('zh-CN', 'protocol', 'meta_block'), '协议元数据');
  assert.equal(i18n.sectionTitle('Search payload', 'zh-CN'), '搜索请求内容');
});

test('Code Mode request labels localize display text while preserving machine values separately', () => {
  assert.equal(i18n.codeModeRequestLabel('shell_command', 'en'), 'Shell command');
  assert.equal(i18n.codeModeRequestLabel('exec_command', 'en'), 'Exec command');
  assert.equal(i18n.codeModeRequestLabel('shell_command', 'zh-CN'), 'Shell 命令');
  assert.equal(i18n.codeModeRequestLabel('exec_command', 'zh-CN'), 'Exec 命令');
  assert.equal(i18n.codeModeRequestLabel('web__run', 'zh-CN'), '网络请求');
});

test('nested collaboration fields and generic status labels localize without changing agent names', () => {
  const localized = i18n.localizeSection({
    type: 'collaboration',
    title: 'Spawn subagent',
    fields: [
      { key: 'Agent type', value: 'worker' },
      { key: 'Reasoning effort', value: 'high' },
    ],
    statuses: [
      { label: 'Status', labelKind: 'generic', status: 'completed' },
      { label: 'Status', labelKind: 'agent', status: 'running' },
      { label: 'Model', labelKind: 'agent', status: 'pending' },
      { label: 'agent-1', labelKind: 'agent', status: 'running' },
    ],
  }, 'zh-CN');

  assert.equal(localized.title, '启动子代理');
  assert.deepEqual(localized.fields.map((field) => field.key), ['代理类型', '推理强度']);
  assert.deepEqual(localized.statuses.map((status) => status.label), ['状态', 'Status', 'Model', 'agent-1']);
  assert.deepEqual(localized.statuses.map((status) => status.labelKind), ['generic', 'agent', 'agent', 'agent']);
});

test('zh-CN raw record labels keep selected wire terms while smoothing lifecycle copy', () => {
  assert.equal(i18n.rawRecordLabel('function_call', 'zh-CN'), 'function_call');
  assert.equal(i18n.rawRecordLabel('function_call_output', 'zh-CN'), 'function_call输出');
  assert.equal(i18n.rawRecordLabel('patch_apply_begin', 'zh-CN'), '开始应用文件补丁');
  assert.equal(i18n.rawRecordLabel('patch_apply_declined', 'zh-CN'), '文件补丁应用被拒绝');
  assert.equal(i18n.rawRecordLabel('patch_apply_end', 'zh-CN'), '文件补丁应用完成');
  assert.equal(i18n.rawRecordLabel('exec_command_begin', 'zh-CN'), '开始执行命令');
  assert.equal(i18n.rawRecordLabel('exec_command_end', 'zh-CN'), '命令执行完成');
  assert.equal(i18n.rawRecordLabel('mcp_tool_call_end', 'zh-CN'), 'MCP 工具调用完成');
  assert.equal(i18n.rawRecordLabel('image_generation_end', 'zh-CN'), '图片生成完成');
  assert.equal(i18n.rawRecordLabel('hook_completed', 'zh-CN'), 'Hook 完成');
  assert.equal(i18n.rawRecordLabel('approval_request_declined', 'zh-CN'), '审批请求被拒绝');
  assert.equal(i18n.rawRecordLabel('collab_agent_spawn_end', 'zh-CN'), '协作 agent 启动完成');
  assert.equal(i18n.rawRecordLabel('event_msg', 'zh-CN'), '事件记录');
  assert.equal(i18n.rawRecordLabel('response_item', 'zh-CN'), '模型响应记录');
  assert.equal(i18n.rawRecordLabel('item_completed', 'zh-CN'), '响应项完成');
  assert.equal(i18n.rawRecordLabel('thread_goal_updated', 'zh-CN'), '会话线程目标已更新');
  assert.equal(i18n.rawRecordLabel('turn_started', 'zh-CN'), '对话轮次开始');
  assert.equal(i18n.rawRecordLabel('turn_complete', 'zh-CN'), '对话轮次完成');
});

test('timeline/detail locale changes display fields without changing machine fields', async () => {
  const index = await buildIndex({ codexHome: fixtureCodexHome, repoRoot: fixtureRepo });
  const session = index.sessionsById.get(primaryFixtureSessionId);
  const timeline = getTimeline(index, session.id, { layer: 'main', offset: 0, limit: 200, q: '', locale: 'zh-CN' });
  const userMessage = timeline.events.find((item) => item.kind === 'user_message');
  const failedCommand = timeline.events.find((item) => item.kind === 'command' && item.status === 'failed');
  const patchApplied = timeline.events.find((item) => item.kind === 'patch' && item.status === 'success');

  assert.ok(userMessage, 'fixture should include a user message event');
  assert.ok(failedCommand, 'fixture should include a failed command event');
  assert.ok(patchApplied, 'fixture should include a successful patch event');

  const userDetail = buildEventDetail(session, userMessage.id, userMessage.layer, { locale: 'zh-CN' });
  const failedCommandDetail = buildEventDetail(session, failedCommand.id, failedCommand.layer, { locale: 'zh-CN' });
  const patchAppliedDetail = buildEventDetail(session, patchApplied.id, patchApplied.layer, { locale: 'zh-CN' });

  assert.equal(userMessage.label, '用户消息');
  assert.equal(failedCommand.label, '失败命令');
  assert.equal(patchApplied.label, '文件补丁已应用');
  assert.equal(userDetail.title, '用户消息');
  assert.equal(failedCommandDetail.title, '失败命令');
  assert.equal(patchAppliedDetail.title, '文件补丁已应用');

  assert.equal(userMessage.schemaVersion, 1);
  assert.equal(failedCommand.sourceKind, 'codex');
  assert.equal(patchApplied.layer, 'main');
  assert.ok(failedCommand.rawRefs.every((ref) => ref.sourceLocator?.type === 'jsonl_line'));
  assert.equal(userDetail.kind, 'user_message');
  assert.equal(failedCommandDetail.kind, 'command');
  assert.equal(patchAppliedDetail.kind, 'patch');
  assert.equal(failedCommand.status, 'failed');
  assert.equal(patchApplied.status, 'success');
  assert.equal(failedCommandDetail.sourceKind, 'codex');
});

test('locale keeps curated protocol labels more specific than event kind', async () => {
  const index = await buildIndex({ codexHome: fixtureCodexHome, repoRoot: fixtureRepo });
  const session = index.sessionsById.get(primaryFixtureSessionId);
  const timeline = getTimeline(index, session.id, { layer: 'protocol', offset: 0, limit: 200, q: '', locale: 'zh-CN' });
  const event = timeline.events.find((item) => item.kind === 'reasoning' && !item.hasReadableReasoning);

  assert.ok(event, 'protocol timeline should preserve the curated Empty reasoning label');
  const detail = buildEventDetail(session, event.id, 'protocol', { locale: 'zh-CN' });
  const main = getTimeline(index, session.id, { layer: 'main', locale: 'zh-CN', limit: 200 });
  const plan = main.events.find((item) => item.toolName === 'update_plan');
  assert.equal(plan?.label, '计划更新');
  assert.equal(plan.subtype, 'update_plan');
  assert.equal(buildEventDetail(session, plan.id, 'main', { locale: 'zh-CN' }).title, plan.label);
  assert.equal(event.label, '空推理');
  assert.equal(detail.title, '空推理');
  assert.equal(detail.kind, 'reasoning');
});

test('raw timeline and detail labels localize display text without changing raw machine fields', async () => {
  const index = await buildIndex({ codexHome: fixtureCodexHome, repoRoot: fixtureRepo });
  const session = index.sessionsById.get(primaryFixtureSessionId);
  const timeline = getTimeline(index, session.id, { layer: 'raw', offset: 0, limit: 20, q: '', locale: 'zh-CN' });
  const event = timeline.events.find((item) => item.payloadType === 'task_started');
  const kindOption = timeline.eventKinds.raw.find((item) => item.value === 'task_started');

  assert.ok(event);
  assert.ok(kindOption);
  const detail = buildEventDetail(session, event.id, 'raw', { locale: 'zh-CN' });
  assert.equal(event.label, '任务开始');
  assert.equal(kindOption.label, '任务开始');
  assert.equal(detail.title, '任务开始');
  assert.equal(event.recordType, 'event_msg');
  assert.equal(event.payloadType, 'task_started');
  assert.equal(event.sourceRecordType, 'event_msg');
  assert.equal(event.sourceEventType, 'task_started');
  assert.equal(detail.sourceRecordType, 'event_msg');
  assert.equal(detail.sourceEventType, 'task_started');
});

test('state API localizes display resources while preserving ids', async () => {
  const index = await getSourceAdapter('codex').buildIndex({
    sourceHome: fixtureCodexHome,
    repoRoot: fixtureRepo,
  });
  const server = createServer(index, 1, { codexHome: fixtureCodexHome });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { status, body } = await requestJson(server, '/api/state?locale=zh-CN');
    assert.equal(status, 200);
    assert.equal(body.locale, 'zh-CN');
    assert.ok(body.supportedLocales.includes('en'));
    assert.ok(body.supportedLocales.includes('zh-CN'));
    const narrative = body.foldingProfiles.find((profile) => profile.id === 'narrative');
    assert.equal(narrative.name, '叙事时间线');
    assert.equal(narrative.rules.fallback, 'summary');
    assert.ok(body.eventKinds.main.every((item) => item.value && item.label));
    assert.ok(Array.isArray(body.codeModeRequests));
    const rawAgentMessage = body.eventKinds.raw.find((item) => item.value === 'agent_message');
    assert.equal(rawAgentMessage.label, 'agent 消息');

    const english = await requestJson(server, '/api/state?locale=en');
    assert.equal(english.status, 200);
    for (const [{ eventKinds }, locale] of [[body, 'zh-CN'], [english.body, 'en']]) {
      const collator = new Intl.Collator(locale, locale === 'zh-CN' ? { collation: 'pinyin' } : {});
      for (const kindOptions of Object.values(eventKinds)) {
        const labels = kindOptions.map((item) => item.label);
        assert.deepEqual(labels, [...labels].sort(collator.compare));
      }
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
