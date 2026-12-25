'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const source = require('../src/claude-source');
const { createClaudeLogicalBuilder } = require('../src/claude-logical');
const { buildClaudeEventDetail } = require('../src/claude-detail');
const { validateStructuredLogicalDetailDto } = require('../src/shared/logical-detail-contract');

function failedPatch(name, input, locale) {
  const records = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'call', name, input }] } },
    { type: 'user', message: { content: [{
      type: 'tool_result', tool_use_id: 'call', is_error: true, content: 'InputValidationError',
    }] } },
  ];
  const rawEvents = records.map((record, index) => source.makeClaudeRawEvent({
    sessionId: 'synthetic', uuid: `row-${index}`, ...record,
  }, index + 1, 'synthetic.jsonl', 'claude-code:synthetic', 'synthetic'));
  const builder = createClaudeLogicalBuilder({ ...source, rawRef: source.claudeRawRef });
  const session = { rawEvents, logicalEvents: builder.buildLogicalEvents(rawEvents) };
  const event = session.logicalEvents.find((item) => item.layer === 'main' && item.kind === 'patch');
  return validateStructuredLogicalDetailDto(buildClaudeEventDetail(session, event.id, 'main', { locale }));
}

for (const [name, body] of [
  ['Edit', { old_string: 'before', new_string: 'after' }],
  ['Write', { content: 'after' }],
]) {
  for (const [kind, file] of [['number', 10], ['object', { path: 'a.js' }], ['array', ['a.js']]]) {
    test(`failed Claude ${name} retains the request and error when file_path is of type ${kind}`, () => {
      for (const [locale, title] of [['en', 'File content'], ['zh-CN', '文件内容']]) {
        const input = { file_path: file, ...body };
        const detail = failedPatch(name, structuredClone(input), locale);
        assert.equal(detail.meta.status, 'failed');
        assert.deepEqual(detail.meta.touchedFiles, []);
        assert.deepEqual(detail.inspectorSections.find((item) => item.purpose === 'request').value, input);
        const content = detail.timelineSections.find((item) => item.purpose === 'request');
        assert.equal(content.type, 'code');
        assert.equal(content.title, title);
        assert.equal(content.code, 'after');
        const result = detail.timelineSections.find((item) => item.purpose === 'result');
        assert.equal(result.level, 'error');
        assert.equal(result.text, 'InputValidationError');
      }
    });
  }

  test(`Claude ${name} keeps a recorded file name verbatim even when it matches a UI label`, () => {
    const detail = failedPatch(name, { file_path: 'Result', ...body }, 'zh-CN');
    assert.equal(detail.timelineSections.find((item) => item.type === 'code').title, 'Result');
  });
}
