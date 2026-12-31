'use strict';

const { setDetailReadback, detailReadback } = require('./detail-readback');

const {
  DATA_URL_MARKER,
  detailPrefix,
  LARGE_VALUE_MARKER,
  redactEmbeddedDataUrls,
} = require('./logical-detail-sanitizer');
const {
  DETAIL_PURPOSE_ORDER,
  DETAIL_PURPOSES,
} = require('./detail-purpose');
const { CANONICAL_SCHEMA_VERSION } = require('./canonical-schema');
const {
  CODE_MODE_DETAIL_RENDERER_TYPES,
  CODE_MODE_DETAIL_SECTION_KEYS,
  validateCodeModeDetailSection,
} = require('./code-mode-detail-contract');

const DETAIL_RESPONSIBILITIES = Object.freeze({
  PRIMARY: 'primary',
  SUPPLEMENTAL: 'supplemental',
});

const DETAIL_METADATA_FACTS = Object.freeze([
  'time',
  'tool',
  'provider',
  'model',
  'effort',
  'attributionSkill',
  'exitCode',
  'duration',
  'recordType',
  'channel',
  'touchedFile',
]);

const DETAIL_RENDERER_TYPES = Object.freeze([
  'markdown',
  'code',
  'terminal',
  'json',
  'diff',
  'patch',
  'kv',
  'tool_attempts',
  'token_usage',
  'usage_limits',
  'user_input',
  'plan_update',
  'web_request',
  'collaboration',
  'turn_lineage',
  'recorded_configuration',
  'image_preview',
  'notice',
  'raw_json',
  'event_refs',
  ...CODE_MODE_DETAIL_RENDERER_TYPES,
]);

const PURPOSE_SET = new Set(DETAIL_PURPOSES);
const RENDERER_TYPE_SET = new Set(DETAIL_RENDERER_TYPES);
const METADATA_FACT_SET = new Set(DETAIL_METADATA_FACTS);
const COMMON_SECTION_KEYS = ['purpose', 'type', 'title', 'hideTitle'];
const SECTION_KEYS_BY_TYPE = Object.freeze({
  markdown: ['html', 'role'],
  code: ['code', 'language', 'role'],
  terminal: ['text', 'stream', 'language'],
  json: ['value'],
  diff: ['text'],
  patch: ['files', 'lineNumbers'],
  kv: ['entries'],
  tool_attempts: ['groups', 'omittedOutputs', 'omittedCalls', 'uninspectedPhases', 'phasesWithoutInventory', 'limit'],
  token_usage: ['items'],
  usage_limits: ['items'],
  user_input: ['questions'],
  plan_update: ['explanationHtml', 'steps'],
  web_request: ['groups', 'options'],
  collaboration: ['action', 'targets', 'fields', 'statuses', 'timedOut', 'messageHtml', 'resultHtml', 'targetLinks'],
  turn_lineage: ['turnId', 'parent', 'root'],
  recorded_configuration: ['status', 'observations', 'truncated'],
  image_preview: ['images', 'notice'],
  notice: ['text', 'level'],
  raw_json: ['value', 'expanded'],
  event_refs: ['items', 'omittedCount', 'sequential'],
  ...CODE_MODE_DETAIL_SECTION_KEYS,
});

const DETAIL_DTO_KEYS = new Set([
  'id',
  'schemaVersion',
  'sourceKind',
  'kind',
  'subtype',
  'layer',
  'title',
  'sourceLocator',
  'meta',
  'rawRefs',
  'timelineSections',
  'inspectorSections',
  'presentation',
]);

const DEFAULT_STRUCTURE_LIMITS = Object.freeze({
  maxDepth: 40,
  maxNodes: 20_000,
  maxArrayItems: 5_000,
  maxObjectEntries: 2_000,
});

const DEFAULT_SANITIZER_LIMITS = Object.freeze({
  maxStringChars: 100_000,
  maxTotalStringChars: 500_000,
});

const LOGICAL_DETAIL_CONTRACT_VIOLATION = 'LOGICAL_DETAIL_CONTRACT_VIOLATION';

function detailContractError(message, path = 'detail') {
  const error = new Error(`${path}: ${message}`);
  error.code = LOGICAL_DETAIL_CONTRACT_VIOLATION;
  error.path = path;
  return error;
}

async function readEventDetailForDelivery(context, readDetail) {
  try {
    return { detail: await readDetail() };
  } catch (error) {
    if (error?.code !== LOGICAL_DETAIL_CONTRACT_VIOLATION) throw error;
    // Validation internals can include arbitrary keys from a recorded payload.
    const session = context.sessionId.slice(0, 128);
    const event = context.eventId.slice(0, 256);
    return { failure: { statusCode: 500, code: LOGICAL_DETAIL_CONTRACT_VIOLATION,
      error: `Event detail is unavailable for session ${session}, event ${event}.`, details: context } };
  }
}

function assertDataContainer(value, path) {
  if (!value || typeof value !== 'object') throw detailContractError('must be an object or array', path);
  const prototype = Object.getPrototypeOf(value);
  if (Array.isArray(value)) {
    if (prototype !== Array.prototype) throw detailContractError('must be a plain array', path);
  } else if (prototype !== Object.prototype && prototype !== null) {
    throw detailContractError('must be a plain object', path);
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'symbol') throw detailContractError('symbol properties are not supported', path);
    if (Array.isArray(value) && key === 'length') continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
      throw detailContractError(`property ${key} must be a data property`, path);
    }
    if (!descriptor.enumerable) {
      throw detailContractError(`property ${key} must be enumerable`, path);
    }
    if (Array.isArray(value)) {
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || index >= value.length || String(index) !== key) {
        throw detailContractError(`property ${key} is not a canonical array index`, path);
      }
    }
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) throw detailContractError(`array index ${index} must be present`, path);
    }
  }
}

function countBoundedStructureNodes(value, options = {}) {
  const limits = { ...DEFAULT_STRUCTURE_LIMITS, ...options };
  const ancestors = new WeakSet();
  let nodes = 0;

  function visit(item, path, depth) {
    if (typeof item === 'function' || typeof item === 'symbol' || typeof item === 'bigint') {
      throw detailContractError(`unsupported value type ${typeof item}`, path);
    }
    if (typeof item === 'number' && !Number.isFinite(item)) {
      throw detailContractError('must be a finite number', path);
    }
    if (!item || typeof item !== 'object') return;
    if (depth > limits.maxDepth) throw detailContractError('exceeds maximum nesting depth', path);
    nodes += 1;
    if (nodes > limits.maxNodes) throw detailContractError('exceeds maximum node count', path);
    assertDataContainer(item, path);
    if (ancestors.has(item)) throw detailContractError('contains a cycle', path);
    ancestors.add(item);
    if (Array.isArray(item)) {
      if (item.length > limits.maxArrayItems) throw detailContractError('exceeds maximum array length', path);
      for (let index = 0; index < item.length; index += 1) visit(item[index], `${path}[${index}]`, depth + 1);
    } else {
      const entries = Object.entries(item);
      if (entries.length > limits.maxObjectEntries) throw detailContractError('exceeds maximum object size', path);
      for (const [key, child] of entries) visit(child, `${path}.${key}`, depth + 1);
    }
    ancestors.delete(item);
  }

  visit(value, options.path || 'detail', 0);
  return nodes;
}

function validateBoundedStructure(value, options = {}) {
  countBoundedStructureNodes(value, options);
  return value;
}

function assertAllowedKeys(value, allowedKeys, path) {
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw detailContractError(`unknown field ${key}`, path);
  }
}

function assertString(value, path, { nonEmpty = false, optional = false } = {}) {
  if (optional && value === undefined) return;
  if (typeof value !== 'string') throw detailContractError('must be a string', path);
  if (nonEmpty && !value) throw detailContractError('must be non-empty', path);
}

function assertBoolean(value, path, { optional = false } = {}) {
  if (optional && value === undefined) return;
  if (typeof value !== 'boolean') throw detailContractError('must be a boolean', path);
}

function assertFiniteNumber(value, path, { optional = false, nullable = false } = {}) {
  if (optional && value === undefined) return;
  if (nullable && value === null) return;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw detailContractError('must be a finite number', path);
}

function assertArray(value, path) {
  if (!Array.isArray(value)) throw detailContractError('must be an array', path);
}

function assertRecord(value, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw detailContractError('must be a plain object', path);
}

function validateStringArray(values, path) {
  assertArray(values, path);
  values.forEach((value, index) => assertString(value, `${path}[${index}]`));
}

function validateEntries(entries, path) {
  assertArray(entries, path);
  entries.forEach((entry, index) => {
    const entryPath = `${path}[${index}]`;
    assertRecord(entry, entryPath);
    assertAllowedKeys(entry, ['key', 'value', 'fact', 'recordedPath'], entryPath);
    assertString(entry.key, `${entryPath}.key`);
    assertString(entry.value, `${entryPath}.value`);
    assertString(entry.fact, `${entryPath}.fact`, { optional: true });
    assertString(entry.recordedPath, `${entryPath}.recordedPath`, { optional: true });
    if (entry.fact !== undefined && !METADATA_FACT_SET.has(entry.fact)) {
      throw detailContractError(`unknown metadata fact ${entry.fact}`, `${entryPath}.fact`);
    }
  });
}

function validateToolAttemptGroups(groups, path) {
  assertArray(groups, path);
  if (groups.length > 16) throw detailContractError('too many tool-attempt groups', path);
  const nonNegativeInteger = (value, valuePath, optional = true) => {
    if (optional && value === undefined) return;
    if (!Number.isSafeInteger(value) || value < 0) throw detailContractError('must be a non-negative integer', valuePath);
  };
  groups.forEach((group, index) => {
    const groupPath = `${path}[${index}]`;
    assertRecord(group, groupPath);
    assertAllowedKeys(group, [
      'phase', 'availability', 'waitIndex', 'phaseIndex', 'listCompleteness', 'nameCompleteness',
      'recordedCount', 'shownCount', 'invalidEntries', 'uninspectedEntries', 'hostOmittedCalls', 'calls',
    ], groupPath);
    assertString(group.phase, `${groupPath}.phase`, { nonEmpty: true });
    assertString(group.availability, `${groupPath}.availability`);
    if (!['complete', 'partial'].includes(group.availability)) throw detailContractError('invalid group availability', `${groupPath}.availability`);
    assertString(group.listCompleteness, `${groupPath}.listCompleteness`);
    assertString(group.nameCompleteness, `${groupPath}.nameCompleteness`);
    if (!['complete', 'partial'].includes(group.listCompleteness)) throw detailContractError('invalid list completeness', `${groupPath}.listCompleteness`);
    if (!['complete', 'partial'].includes(group.nameCompleteness)) throw detailContractError('invalid name completeness', `${groupPath}.nameCompleteness`);
    nonNegativeInteger(group.waitIndex, `${groupPath}.waitIndex`);
    nonNegativeInteger(group.phaseIndex, `${groupPath}.phaseIndex`);
    nonNegativeInteger(group.recordedCount, `${groupPath}.recordedCount`, false);
    nonNegativeInteger(group.shownCount, `${groupPath}.shownCount`, false);
    for (const key of ['invalidEntries', 'uninspectedEntries', 'hostOmittedCalls']) nonNegativeInteger(group[key], `${groupPath}.${key}`);
    assertArray(group.calls, `${groupPath}.calls`);
    if (group.calls.length > 32) throw detailContractError('too many tool attempts in one group', `${groupPath}.calls`);
    if (group.shownCount < group.calls.length || group.shownCount > group.recordedCount) {
      throw detailContractError('inconsistent tool-attempt counts', groupPath);
    }
    group.calls.forEach((call, callIndex) => {
      const callPath = `${groupPath}.calls[${callIndex}]`;
      assertRecord(call, callPath);
      assertAllowedKeys(call, ['ordinal', 'name', 'nameCompleteness', 'arguments', 'argumentCompleteness', 'result'], callPath);
      if (!Number.isSafeInteger(call.ordinal) || call.ordinal < 1) {
        throw detailContractError('must be a positive integer', `${callPath}.ordinal`);
      }
      assertString(call.name, `${callPath}.name`);
      assertString(call.nameCompleteness, `${callPath}.nameCompleteness`);
      assertString(call.argumentCompleteness, `${callPath}.argumentCompleteness`);
      if (!['complete', 'truncated'].includes(call.nameCompleteness)) throw detailContractError('invalid name completeness', `${callPath}.nameCompleteness`);
      if (!['complete', 'truncated'].includes(call.argumentCompleteness)) throw detailContractError('invalid argument completeness', `${callPath}.argumentCompleteness`);
      if (!Object.hasOwn(call, 'arguments')) throw detailContractError('requires arguments', callPath);
      if (call.argumentCompleteness === 'truncated') {
        const path = `${callPath}.arguments`;
        assertRecord(call.arguments, path);
        assertAllowedKeys(call.arguments, ['originalBytes', 'maxBytes', 'omittedCalls', 'originalNameBytes'], path);
        nonNegativeInteger(call.arguments.originalBytes, `${path}.originalBytes`, false);
        nonNegativeInteger(call.arguments.maxBytes, `${path}.maxBytes`, false);
        nonNegativeInteger(call.arguments.omittedCalls, `${path}.omittedCalls`);
        nonNegativeInteger(call.arguments.originalNameBytes, `${path}.originalNameBytes`);
      }
      if (call.result !== undefined) {
        assertRecord(call.result, `${callPath}.result`);
        assertAllowedKeys(call.result, ['sources', 'sourcesOmitted', 'metadata', 'metadataOmitted'], `${callPath}.result`);
        if (call.result.metadataOmitted !== undefined
            && (call.result.metadataOmitted !== true || call.result.metadata !== undefined)) {
          throw detailContractError('invalid omitted result metadata', `${callPath}.result.metadataOmitted`);
        }
        if (call.result.sources !== undefined) {
          assertArray(call.result.sources, `${callPath}.result.sources`);
          call.result.sources.forEach((source, sourceIndex) => {
            const sourcePath = `${callPath}.result.sources[${sourceIndex}]`;
            assertRecord(source, sourcePath);
            assertAllowedKeys(source, ['type', 'id'], sourcePath);
            assertString(source.type, `${sourcePath}.type`);
            assertString(source.id, `${sourcePath}.id`);
          });
        }
        nonNegativeInteger(call.result.sourcesOmitted, `${callPath}.result.sourcesOmitted`);
      }
    });
  });
}

function assertStringOrFiniteNumber(value, path, { optional = false } = {}) {
  if (optional && value === undefined) return;
  if (typeof value === 'string') return;
  assertFiniteNumber(value, path);
}

function validateTokenUsageItems(items, path) {
  assertArray(items, path);
  items.forEach((item, index) => {
    const itemPath = `${path}[${index}]`;
    assertRecord(item, itemPath);
    assertAllowedKeys(item, ['key', 'field', 'label', 'value', 'formatted', 'primary'], itemPath);
    assertString(item.key, `${itemPath}.key`);
    assertString(item.field, `${itemPath}.field`);
    assertString(item.label, `${itemPath}.label`);
    assertFiniteNumber(item.value, `${itemPath}.value`);
    assertString(item.formatted, `${itemPath}.formatted`);
    assertBoolean(item.primary, `${itemPath}.primary`);
  });
}

function validateUsageLimitItems(items, path) {
  assertArray(items, path);
  items.forEach((item, index) => {
    const itemPath = `${path}[${index}]`;
    assertRecord(item, itemPath);
    assertAllowedKeys(item, ['key', 'kind', 'label', 'remaining', 'reset', 'resetRaw'], itemPath);
    assertString(item.key, `${itemPath}.key`);
    assertString(item.kind, `${itemPath}.kind`);
    assertString(item.label, `${itemPath}.label`);
    assertString(item.remaining, `${itemPath}.remaining`);
    assertString(item.reset, `${itemPath}.reset`);
    assertStringOrFiniteNumber(item.resetRaw, `${itemPath}.resetRaw`);
  });
}

function validateEventRefItems(items, path) {
  assertArray(items, path);
  items.forEach((item, index) => {
    const itemPath = `${path}[${index}]`;
    assertRecord(item, itemPath);
    assertAllowedKeys(item, ['id', 'label', 'kind', 'status', 'layer'], itemPath);
    if (item.layer !== undefined && !['main', 'protocol', 'raw'].includes(item.layer)) throw new TypeError(`${itemPath}.layer is invalid`);
    assertString(item.id, `${itemPath}.id`, { nonEmpty: true });
    assertString(item.label, `${itemPath}.label`);
    assertString(item.kind, `${itemPath}.kind`);
    assertString(item.status, `${itemPath}.status`);
  });
}

function validateUserInputQuestions(questions, path) {
  assertArray(questions, path);
  questions.forEach((question, index) => {
    const questionPath = `${path}[${index}]`;
    assertRecord(question, questionPath);
    assertAllowedKeys(question, ['id', 'title', 'prompt', 'options', 'answers'], questionPath);
    assertString(question.id, `${questionPath}.id`);
    assertString(question.title, `${questionPath}.title`);
    assertString(question.prompt, `${questionPath}.prompt`);
    assertArray(question.options, `${questionPath}.options`);
    question.options.forEach((option, optionIndex) => {
      const optionPath = `${questionPath}.options[${optionIndex}]`;
      assertRecord(option, optionPath);
      assertAllowedKeys(option, ['label', 'description', 'selected'], optionPath);
      assertString(option.label, `${optionPath}.label`);
      assertString(option.description, `${optionPath}.description`);
      assertBoolean(option.selected, `${optionPath}.selected`);
    });
    validateStringArray(question.answers, `${questionPath}.answers`);
  });
}

function validatePlanSteps(steps, path) {
  assertArray(steps, path);
  steps.forEach((step, index) => {
    const stepPath = `${path}[${index}]`;
    assertRecord(step, stepPath);
    assertAllowedKeys(step, ['step', 'status'], stepPath);
    assertString(step.step, `${stepPath}.step`);
    assertString(step.status, `${stepPath}.status`);
  });
}

function validateWebGroups(groups, path) {
  assertArray(groups, path);
  groups.forEach((group, index) => {
    const groupPath = `${path}[${index}]`;
    assertRecord(group, groupPath);
    assertAllowedKeys(group, ['kind', 'title', 'items'], groupPath);
    assertString(group.kind, `${groupPath}.kind`);
    assertString(group.title, `${groupPath}.title`);
    assertArray(group.items, `${groupPath}.items`);
    group.items.forEach((item, itemIndex) => {
      const itemPath = `${groupPath}.items[${itemIndex}]`;
      assertRecord(item, itemPath);
      assertAllowedKeys(item, ['primary', 'entries'], itemPath);
      assertString(item.primary, `${itemPath}.primary`);
      validateEntries(item.entries, `${itemPath}.entries`);
    });
  });
}

function validateCollaborationStatuses(statuses, path) {
  assertArray(statuses, path);
  statuses.forEach((status, index) => {
    const statusPath = `${path}[${index}]`;
    assertRecord(status, statusPath);
    assertAllowedKeys(status, ['label', 'labelKind', 'status'], statusPath);
    assertString(status.label, `${statusPath}.label`);
    assertString(status.labelKind, `${statusPath}.labelKind`, { optional: true });
    assertString(status.status, `${statusPath}.status`);
  });
}

function validateImagePreviewItems(images, path) {
  assertArray(images, path);
  images.forEach((image, index) => {
    const imagePath = `${path}[${index}]`;
    assertRecord(image, imagePath);
    assertAllowedKeys(image, ['previewId', 'src', 'mimeType', 'estimatedBytes', 'detail', 'alt'], imagePath);
    assertString(image.previewId, `${imagePath}.previewId`, { nonEmpty: true });
    assertString(image.src, `${imagePath}.src`, { nonEmpty: true });
    assertString(image.mimeType, `${imagePath}.mimeType`);
    assertFiniteNumber(image.estimatedBytes, `${imagePath}.estimatedBytes`);
    assertString(image.detail, `${imagePath}.detail`);
    assertString(image.alt, `${imagePath}.alt`);
  });
}

function validatePatchFiles(files, path) {
  assertArray(files, path);
  files.forEach((file, fileIndex) => {
    const filePath = `${path}[${fileIndex}]`;
    assertRecord(file, filePath);
    assertAllowedKeys(file, ['path', 'recordedPath', 'changeType', 'additions', 'deletions', 'lineNumbers', 'hunks', 'omittedLines'], filePath);
    assertString(file.recordedPath, `${filePath}.recordedPath`, { optional: true });
    assertString(file.path, `${filePath}.path`);
    assertString(file.changeType, `${filePath}.changeType`, { optional: true });
    assertFiniteNumber(file.additions, `${filePath}.additions`, { optional: true });
    assertFiniteNumber(file.deletions, `${filePath}.deletions`, { optional: true });
    assertBoolean(file.lineNumbers, `${filePath}.lineNumbers`, { optional: true });
    if (file.omittedLines !== undefined && (!Number.isSafeInteger(file.omittedLines) || file.omittedLines < 1)) {
      throw detailContractError('must be a positive omitted line count', `${filePath}.omittedLines`);
    }
    assertArray(file.hunks, `${filePath}.hunks`);
    file.hunks.forEach((hunk, hunkIndex) => {
      const hunkPath = `${filePath}.hunks[${hunkIndex}]`;
      assertRecord(hunk, hunkPath);
      assertAllowedKeys(hunk, ['header', 'lineNumbers', 'lines'], hunkPath);
      assertString(hunk.header, `${hunkPath}.header`, { optional: true });
      assertBoolean(hunk.lineNumbers, `${hunkPath}.lineNumbers`, { optional: true });
      assertArray(hunk.lines, `${hunkPath}.lines`);
      hunk.lines.forEach((line, lineIndex) => {
        const linePath = `${hunkPath}.lines[${lineIndex}]`;
        assertRecord(line, linePath);
        assertAllowedKeys(line, ['kind', 'content', 'oldLine', 'newLine', 'lineNumberReliable'], linePath);
        assertString(line.kind, `${linePath}.kind`);
        assertString(line.content, `${linePath}.content`);
        assertFiniteNumber(line.oldLine, `${linePath}.oldLine`, { optional: true, nullable: true });
        assertFiniteNumber(line.newLine, `${linePath}.newLine`, { optional: true, nullable: true });
        assertBoolean(line.lineNumberReliable, `${linePath}.lineNumberReliable`, { optional: true });
      });
    });
  });
}

function validateLogicalDetailSectionShape(section, path) {
  assertRecord(section, path);
  if (!PURPOSE_SET.has(section.purpose)) throw detailContractError(`unknown purpose ${String(section.purpose)}`, `${path}.purpose`);
  if (!RENDERER_TYPE_SET.has(section.type)) throw detailContractError(`unknown renderer type ${String(section.type)}`, `${path}.type`);
  assertAllowedKeys(section, [...COMMON_SECTION_KEYS, ...SECTION_KEYS_BY_TYPE[section.type]], path);
  assertString(section.title, `${path}.title`, { optional: true });
  assertBoolean(section.hideTitle, `${path}.hideTitle`, { optional: true });

  if (validateCodeModeDetailSection(section, path, {
    assertAllowedKeys,
    assertArray,
    assertBoolean,
    assertFiniteNumber,
    assertRecord,
    assertString,
    commonSectionKeys: COMMON_SECTION_KEYS,
    detailContractError,
    validateEntries,
    validateSection: validateLogicalDetailSectionShape,
  })) return;

  switch (section.type) {
    case 'markdown':
      assertString(section.html, `${path}.html`);
      assertString(section.role, `${path}.role`, { optional: true });
      break;
    case 'code':
      assertString(section.code, `${path}.code`);
      assertString(section.language, `${path}.language`, { optional: true });
      assertString(section.role, `${path}.role`, { optional: true });
      break;
    case 'terminal':
      assertString(section.text, `${path}.text`);
      assertString(section.stream, `${path}.stream`, { optional: true });
      assertString(section.language, `${path}.language`, { optional: true });
      break;
    case 'json':
      if (!Object.hasOwn(section, 'value')) throw detailContractError('requires value', path);
      break;
    case 'raw_json':
      if (!Object.hasOwn(section, 'value')) throw detailContractError('requires value', path);
      assertBoolean(section.expanded, `${path}.expanded`, { optional: true });
      break;
    case 'diff':
      assertString(section.text, `${path}.text`);
      break;
    case 'patch':
      validatePatchFiles(section.files, `${path}.files`);
      assertBoolean(section.lineNumbers, `${path}.lineNumbers`, { optional: true });
      break;
    case 'kv':
      validateEntries(section.entries, `${path}.entries`);
      break;
    case 'tool_attempts':
      validateToolAttemptGroups(section.groups, `${path}.groups`);
      assertFiniteNumber(section.omittedOutputs, `${path}.omittedOutputs`, { optional: true });
      assertFiniteNumber(section.omittedCalls, `${path}.omittedCalls`, { optional: true });
      assertFiniteNumber(section.uninspectedPhases, `${path}.uninspectedPhases`, { optional: true });
      assertFiniteNumber(section.phasesWithoutInventory, `${path}.phasesWithoutInventory`, { optional: true });
      if (section.omittedOutputs !== undefined && (!Number.isSafeInteger(section.omittedOutputs) || section.omittedOutputs < 0)) {
        throw detailContractError('invalid omitted output count', `${path}.omittedOutputs`);
      }
      if (section.omittedCalls !== undefined && (!Number.isSafeInteger(section.omittedCalls) || section.omittedCalls < 0)) {
        throw detailContractError('invalid omitted attempt count', `${path}.omittedCalls`);
      }
      if (section.uninspectedPhases !== undefined && (!Number.isSafeInteger(section.uninspectedPhases) || section.uninspectedPhases < 0)) {
        throw detailContractError('invalid uninspected phase count', `${path}.uninspectedPhases`);
      }
      if (section.phasesWithoutInventory !== undefined && (!Number.isSafeInteger(section.phasesWithoutInventory) || section.phasesWithoutInventory < 0)) {
        throw detailContractError('invalid phase inventory gap count', `${path}.phasesWithoutInventory`);
      }
      if (section.limit !== undefined) {
        assertRecord(section.limit, `${path}.limit`);
        assertAllowedKeys(section.limit, ['groups', 'calls', 'scan', 'nameChars', 'argumentChars', 'resultChars', 'nodes', 'stringChars'], `${path}.limit`);
        for (const key of ['groups', 'calls', 'scan', 'nameChars', 'argumentChars', 'resultChars', 'nodes', 'stringChars']) {
          assertFiniteNumber(section.limit[key], `${path}.limit.${key}`, { optional: true });
          if (section.limit[key] !== undefined && (!Number.isSafeInteger(section.limit[key]) || section.limit[key] < 0)) {
            throw detailContractError('invalid tool-attempt limit', `${path}.limit.${key}`);
          }
        }
      }
      break;
    case 'token_usage':
      validateTokenUsageItems(section.items, `${path}.items`);
      break;
    case 'usage_limits':
      validateUsageLimitItems(section.items, `${path}.items`);
      break;
    case 'event_refs':
      validateEventRefItems(section.items, `${path}.items`);
      if (section.sequential !== undefined && (section.sequential !== true || section.items.length > 1)) {
        throw detailContractError('sequential navigation accepts a single destination', `${path}.sequential`);
      }
      if (section.omittedCount !== undefined && (!Number.isSafeInteger(section.omittedCount) || section.omittedCount < 0)) {
        throw detailContractError('invalid omitted reference count', `${path}.omittedCount`);
      }
      break;
    case 'user_input':
      validateUserInputQuestions(section.questions, `${path}.questions`);
      break;
    case 'plan_update':
      assertString(section.explanationHtml, `${path}.explanationHtml`, { optional: true });
      validatePlanSteps(section.steps, `${path}.steps`);
      break;
    case 'web_request':
      validateWebGroups(section.groups, `${path}.groups`);
      validateEntries(section.options, `${path}.options`);
      break;
    case 'recorded_configuration': {
      if (section.purpose !== 'traceability' || !['recorded', 'mixed'].includes(section.status)) {
        throw detailContractError('invalid recorded configuration status or purpose', path);
      }
      assertBoolean(section.truncated, path);
      assertArray(section.observations, path);
      if (!section.observations.length || section.observations.length > 8) throw detailContractError('invalid configuration observation count', path);
      const field = (value) => {
        assertRecord(value, path);
        assertAllowedKeys(value, ['state', 'value'], path);
        if (!['value', 'missing', 'null', 'invalid'].includes(value.state)) throw detailContractError('invalid configuration field state', path);
        if (value.state === 'value') {
          assertString(value.value, path, { nonEmpty: true });
          if (value.value.length > 512 || value.value.trim() !== value.value) throw detailContractError('invalid configuration value', path);
        } else if (Object.hasOwn(value, 'value')) throw detailContractError('unknown configuration field has a value', path);
      };
      const reference = (ref) => {
        assertRecord(ref, path);
        assertAllowedKeys(ref, ['rawId', 'file', 'line', 'sourceLocator', 'sourceRecordType', 'sourceEventType'], path);
        for (const key of ['rawId', 'file', 'sourceRecordType']) assertString(ref[key], path, { nonEmpty: true });
        assertString(ref.sourceEventType, path);
        if (!Number.isSafeInteger(ref.line) || ref.line < 1) throw detailContractError('invalid configuration Raw Reference', path);
        assertRecord(ref.sourceLocator, path);
        assertAllowedKeys(ref.sourceLocator, ['type', 'file', 'line'], path);
        if (ref.sourceLocator.type !== 'jsonl_line' || ref.sourceLocator.file !== ref.file.replace(/\\/g, '/')
            || ref.sourceLocator.line !== ref.line) throw detailContractError('invalid configuration Raw locator', path);
      };
      const sameRef = (a, b) => ['rawId', 'file', 'line', 'sourceRecordType', 'sourceEventType'].every((key) => a[key] === b[key]);
      const kinds = new Set();
      for (const observation of section.observations) {
        assertRecord(observation, path);
        assertAllowedKeys(observation, ['kind', 'model', 'effort', 'collaboration', 'rawRefs', 'start', 'end', 'endReason'], path);
        if (!['turn_context', 'thread_settings', 'effort_update'].includes(observation.kind)) throw detailContractError('invalid configuration observation kind', path);
        if (section.status === 'recorded' && kinds.has(observation.kind)) throw detailContractError('multiple configuration spans must be mixed', path);
        kinds.add(observation.kind);
        if (observation.kind === 'effort_update') {
          if (Object.hasOwn(observation, 'model') || Object.hasOwn(observation, 'collaboration')) throw detailContractError('effort instruction cannot set model configuration', path);
        } else field(observation.model);
        field(observation.effort);
        if (observation.collaboration !== undefined) {
          assertRecord(observation.collaboration, path);
          assertAllowedKeys(observation.collaboration, ['model', 'effort'], path);
          field(observation.collaboration.model); field(observation.collaboration.effort);
        }
        reference(observation.start);
        if (!['next_snapshot', 'next_update', 'compaction', 'turn_boundary', 'ownership_gap', 'snapshot_end'].includes(observation.endReason)) throw detailContractError('invalid configuration boundary', path);
        if (observation.endReason === 'snapshot_end') {
          if (Object.hasOwn(observation, 'end')) throw detailContractError('snapshot end cannot invent a closing record', path);
        } else reference(observation.end);
        assertArray(observation.rawRefs, path);
        const expectedRefs = observation.end ? [observation.start, observation.end] : [observation.start];
        if (observation.rawRefs.length !== expectedRefs.length) throw detailContractError('configuration evidence must match its boundaries', path);
        observation.rawRefs.forEach((ref, index) => {
          reference(ref);
          if (!sameRef(ref, expectedRefs[index])) throw detailContractError('configuration evidence differs from its boundary', path);
        });
      }
      break;
    }
    case 'turn_lineage':
      assertString(section.turnId, `${path}.turnId`, { nonEmpty: true });
      if (section.purpose !== 'traceability') throw detailContractError('turn lineage must be traceability', path);
      for (const name of ['parent', 'root']) {
        const relation = section[name];
        assertRecord(relation, `${path}.${name}`);
        assertAllowedKeys(relation, ['values', 'rawRefs', 'status', 'evidenceTruncated', 'displayName', 'target'], path);
        assertArray(relation.values, path);
        if (relation.values.length > 16) throw detailContractError('too many lineage values', path);
        relation.values.forEach((value) => assertString(value, path, { nonEmpty: true }));
        assertArray(relation.rawRefs, path);
        if (relation.rawRefs.length > 32) throw detailContractError('too many lineage references', path);
        for (const ref of relation.rawRefs) {
          assertRecord(ref, path);
          assertAllowedKeys(ref, ['rawId', 'file', 'line', 'sourceLocator', 'sourceRecordType', 'sourceEventType'], path);
          for (const key of ['rawId', 'file', 'sourceRecordType']) assertString(ref[key], path, { nonEmpty: true });
          assertString(ref.sourceEventType, path);
          if (!Number.isSafeInteger(ref.line) || ref.line < 1) throw detailContractError('invalid Raw Reference', path);
          assertRecord(ref.sourceLocator, path);
          assertAllowedKeys(ref.sourceLocator, ['type', 'file', 'line'], path);
          if (ref.sourceLocator.type !== 'jsonl_line' || ref.sourceLocator.file !== ref.file.replace(/\\/g, '/')
              || ref.sourceLocator.line !== ref.line) throw detailContractError('invalid Raw locator', path);
        }
        assertBoolean(relation.evidenceTruncated, path);
        assertString(relation.displayName, path, { optional: true });
        if (!['unrecorded', 'conflict', 'invalid', 'self', 'missing', 'ambiguous', 'no_anchor', 'resolved'].includes(relation.status)) throw detailContractError('invalid lineage status', path);
        if ((relation.status === 'unrecorded') !== (relation.values.length === 0)
            || (relation.status === 'conflict') !== (relation.values.length > 1)
            || (relation.status === 'self' && (name !== 'root' || relation.values[0] !== section.turnId))) throw detailContractError('inconsistent lineage status', path);
        if (relation.status === 'resolved') {
          const target = relation.target;
          assertRecord(target, path);
          assertAllowedKeys(target, ['sourceKind', 'repoRoot', 'indexRevision', 'sessionId', 'turnId', 'eventId', 'layer'], path);
          for (const key of ['repoRoot', 'sessionId', 'turnId', 'eventId']) assertString(target[key], path, { nonEmpty: true });
          if (target.sourceKind !== 'codex' || !['main', 'protocol'].includes(target.layer)
              || !Number.isSafeInteger(target.indexRevision) || target.indexRevision < 0
              || target.turnId !== relation.values[0]) throw detailContractError('invalid turn target', path);
        } else if (relation.target !== undefined) throw detailContractError('unresolved navigation target', path);
      }
      break;
    case 'collaboration':
      if (section.targetLinks !== undefined) {
        assertArray(section.targetLinks, `${path}.targetLinks`);
        section.targetLinks.forEach((link) => {
          assertRecord(link, `${path}.targetLinks[]`);
          assertAllowedKeys(link, ['label', 'status', 'target', 'displayName'], `${path}.targetLinks[]`);
          assertString(link.label, `${path}.targetLinks[].label`);
          assertString(link.displayName, `${path}.targetLinks[].displayName`, { optional: true });
          if (!['resolved', 'missing', 'ambiguous', 'unconfirmed'].includes(link.status)) {
            throw detailContractError('invalid navigation status', path);
          }
          if (link.status === 'resolved') {
            assertRecord(link.target, `${path}.targetLinks[].target`);
            assertAllowedKeys(link.target, ['sourceKind', 'repoRoot', 'sessionId', 'layer', 'indexRevision'], `${path}.targetLinks[].target`);
            for (const key of ['sourceKind', 'repoRoot', 'sessionId']) assertString(link.target[key], `${path}.targetLinks[].target.${key}`, { nonEmpty: true });
            if (link.target.layer !== 'main' || !Number.isSafeInteger(link.target.indexRevision) || link.target.indexRevision < 0) {
              throw detailContractError('invalid session navigation target', path);
            }
          } else if (link.target !== undefined) throw detailContractError('unresolved navigation target', path);
        });
      }
      assertString(section.action, `${path}.action`, { optional: true });
      validateStringArray(section.targets, `${path}.targets`);
      validateEntries(section.fields, `${path}.fields`);
      validateCollaborationStatuses(section.statuses, `${path}.statuses`);
      assertBoolean(section.timedOut, `${path}.timedOut`, { optional: true });
      assertString(section.messageHtml, `${path}.messageHtml`, { optional: true });
      assertString(section.resultHtml, `${path}.resultHtml`, { optional: true });
      break;
    case 'image_preview':
      validateImagePreviewItems(section.images, `${path}.images`);
      assertString(section.notice, `${path}.notice`, { optional: true });
      break;
    case 'notice':
      assertString(section.text, `${path}.text`);
      assertString(section.level, `${path}.level`, { optional: true });
      break;
    default:
      throw detailContractError('unsupported renderer type', path);
  }
}

function validateLogicalDetailSection(section, options = {}) {
  const path = options.path || 'section';
  validateBoundedStructure(section, { ...options, path });
  validateLogicalDetailSectionShape(section, path);
  return section;
}

function validateResponsibilitySection(section, responsibility, path) {
  validateLogicalDetailSectionShape(section, path);
  if (responsibility === DETAIL_RESPONSIBILITIES.PRIMARY
    && (section.purpose === 'traceability' || section.purpose === 'fallback')) {
    throw detailContractError(
      `${section.purpose} must be Supplemental Detail`,
      `${path}.purpose`,
    );
  }
  if (section.type === 'raw_json') {
    if (responsibility !== DETAIL_RESPONSIBILITIES.SUPPLEMENTAL) {
      throw detailContractError('raw_json must be Supplemental Detail', `${path}.type`);
    }
    if (section.purpose !== 'fallback') {
      throw detailContractError('raw_json purpose must be fallback', `${path}.purpose`);
    }
    if (section.expanded === true) {
      throw detailContractError('raw_json must be collapsed by default', `${path}.expanded`);
    }
  }
}

function validateStructuredLogicalDetailDto(dto, options = {}) {
  const path = options.path || 'detail';
  validateBoundedStructure(dto, { ...options, path });
  assertRecord(dto, path);
  assertAllowedKeys(dto, DETAIL_DTO_KEYS, path);
  assertString(dto.id, `${path}.id`, { nonEmpty: true });
  assertFiniteNumber(dto.schemaVersion, `${path}.schemaVersion`);
  assertString(dto.sourceKind, `${path}.sourceKind`, { nonEmpty: true });
  assertString(dto.kind, `${path}.kind`, { nonEmpty: true });
  assertString(dto.subtype, `${path}.subtype`, { optional: true });
  if (!['main', 'protocol'].includes(dto.layer)) throw detailContractError('must be main or protocol', `${path}.layer`);
  assertString(dto.title, `${path}.title`, { optional: true });
  if (dto.sourceLocator !== null && dto.sourceLocator !== undefined) assertRecord(dto.sourceLocator, `${path}.sourceLocator`);
  assertRecord(dto.meta, `${path}.meta`);
  assertArray(dto.rawRefs, `${path}.rawRefs`);
  assertArray(dto.timelineSections, `${path}.timelineSections`);
  assertArray(dto.inspectorSections, `${path}.inspectorSections`);
  dto.timelineSections.forEach((section, index) => validateResponsibilitySection(
    section,
    DETAIL_RESPONSIBILITIES.PRIMARY,
    `${path}.timelineSections[${index}]`,
  ));
  dto.inspectorSections.forEach((section, index) => validateResponsibilitySection(
    section,
    DETAIL_RESPONSIBILITIES.SUPPLEMENTAL,
    `${path}.inspectorSections[${index}]`,
  ));
  if (dto.presentation !== undefined) assertRecord(dto.presentation, `${path}.presentation`);
  return dto;
}

function validateLogicalDetailEnvelope(dto, event, options = {}) {
  const expected = {
    id: event?.id,
    schemaVersion: options.schemaVersion ?? event?.schemaVersion ?? CANONICAL_SCHEMA_VERSION,
    sourceKind: event?.sourceKind,
    kind: event?.kind,
    subtype: event?.subtype,
    layer: options.layer ?? event?.layer,
    sourceLocator: event?.sourceLocator,
    rawRefs: event?.rawRefs,
  };
  for (const [field, expectedValue] of Object.entries(expected)) {
    const descriptor = dto && typeof dto === 'object'
      ? Object.getOwnPropertyDescriptor(dto, field)
      : null;
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
      throw detailContractError(`must exactly match the selected Logical Event for ${field}`, `detail.${field}`);
    }
    assertExactDataValue(descriptor.value, expectedValue, `detail.${field}`);
  }
  return dto;
}

function assertExactDataValue(actual, expected, path, compared = new WeakMap()) {
  if (Object.is(actual, expected)) return;
  if (!actual || !expected || typeof actual !== 'object' || typeof expected !== 'object') {
    throw detailContractError('must exactly match the selected Logical Event', path);
  }
  if (Array.isArray(actual) !== Array.isArray(expected)
    || Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) {
    throw detailContractError('must exactly match the selected Logical Event', path);
  }
  const priorExpected = compared.get(actual);
  if (priorExpected !== undefined) {
    if (priorExpected !== expected) throw detailContractError('must exactly match the selected Logical Event', path);
    return;
  }
  compared.set(actual, expected);

  const actualKeys = Reflect.ownKeys(actual);
  const expectedKeys = Reflect.ownKeys(expected);
  if (actualKeys.length !== expectedKeys.length
    || actualKeys.some((key) => !expectedKeys.some((expectedKey) => expectedKey === key))) {
    throw detailContractError('must exactly match the selected Logical Event', path);
  }
  for (const key of actualKeys) {
    const actualDescriptor = Object.getOwnPropertyDescriptor(actual, key);
    const expectedDescriptor = Object.getOwnPropertyDescriptor(expected, key);
    const keyPath = typeof key === 'symbol' ? `${path}.[${String(key)}]` : `${path}.${key}`;
    if (!actualDescriptor || !expectedDescriptor
      || !Object.hasOwn(actualDescriptor, 'value')
      || !Object.hasOwn(expectedDescriptor, 'value')) {
      throw detailContractError('must contain only data properties', keyPath);
    }
    assertExactDataValue(actualDescriptor.value, expectedDescriptor.value, keyPath, compared);
  }
}

function stringLimit(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : null;
}

function createSanitizerState(options) {
  const limits = { ...DEFAULT_SANITIZER_LIMITS, ...options };
  return {
    maxStringChars: stringLimit(limits.maxStringChars),
    remainingStringChars: stringLimit(limits.maxTotalStringChars),
    marker: options.largeValueMarker || LARGE_VALUE_MARKER,
    dataUrlMarker: options.dataUrlMarker || DATA_URL_MARKER,
  };
}

function sanitizeLeafString(value, state) {
  const redacted = redactEmbeddedDataUrls(value, state.dataUrlMarker);
  const available = Math.min(
    state.maxStringChars ?? Number.POSITIVE_INFINITY,
    state.remainingStringChars ?? Number.POSITIVE_INFINITY,
  );
  if (redacted.length <= available) {
    if (state.remainingStringChars != null) state.remainingStringChars -= redacted.length;
    return redacted;
  }
  state.truncated = true;
  const prefix = available > 0 ? detailPrefix(redacted, available).trimEnd() : '';
  if (state.remainingStringChars != null) state.remainingStringChars = Math.max(0, state.remainingStringChars - available);
  return prefix ? `${prefix}\n${state.marker}` : state.marker;
}

const TOOL_ATTEMPTS_GROUP_STRUCTURAL_KEYS = new Set([
  'phase', 'availability', 'listCompleteness', 'nameCompleteness',
]);
const TOOL_ATTEMPTS_CALL_STRUCTURAL_KEYS = new Set([
  'nameCompleteness', 'argumentCompleteness',
]);

function sanitizeToolAttemptsCallValue(call, state) {
  const output = {};
  for (const [childKey, child] of Object.entries(call)) {
    output[childKey] = TOOL_ATTEMPTS_CALL_STRUCTURAL_KEYS.has(childKey) && typeof child === 'string'
      ? child
      : sanitizeTypedValue(child, state, childKey, false, false);
  }
  return output;
}

function sanitizeToolAttemptsGroupValue(group, state) {
  const output = {};
  for (const [childKey, child] of Object.entries(group)) {
    if (childKey === 'calls' && Array.isArray(child)) {
      output[childKey] = child.map((call) => sanitizeToolAttemptsCallValue(call, state));
    } else {
      output[childKey] = TOOL_ATTEMPTS_GROUP_STRUCTURAL_KEYS.has(childKey) && typeof child === 'string'
        ? child
        : sanitizeTypedValue(child, state, childKey, false, false);
    }
  }
  return output;
}

function sanitizeToolAttemptsSectionValue(section, state) {
  const output = {};
  for (const [childKey, child] of Object.entries(section)) {
    if (childKey === 'groups' && Array.isArray(child)) {
      output[childKey] = child.map((group) => sanitizeToolAttemptsGroupValue(group, state));
    } else {
      output[childKey] = sanitizeTypedValue(child, state, childKey, false);
    }
  }
  return output;
}

function isSchemaTokenString(value, key) {
  return typeof value === 'string' && (key === 'purpose' || key === 'type');
}

function boundMarkdownReadback(readback, state) {
  const { markdown } = readback;
  const length = Math.min(markdown.length, state.maxStringChars ?? Infinity, state.remainingStringChars ?? Infinity);
  if (state.remainingStringChars !== null) state.remainingStringChars -= length;
  if (length === markdown.length) return readback;
  return { markdown: markdown.slice(0, length).replace(/[\uD800-\uDBFF]$/u, ''), truncated: true };
}

function sanitizeTypedValue(value, state, key = '', sectionRoot = false, preserveSchemaTokens = true) {
  if (typeof value === 'string') {
    if (preserveSchemaTokens && isSchemaTokenString(value, key)) return value;
    return sanitizeLeafString(value, state);
  }
  if (!value || typeof value !== 'object') return value;
  if (sectionRoot && !Array.isArray(value) && value.type === 'tool_attempts') {
    return sanitizeToolAttemptsSectionValue(value, state);
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeTypedValue(item, state, '', false, preserveSchemaTokens));
  const output = {};
  for (const [childKey, child] of Object.entries(value)) {
    Object.defineProperty(output, childKey, {
      value: sanitizeTypedValue(child, state, childKey, false, preserveSchemaTokens),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  const readback = detailReadback(value);
  if (!readback) return output;
  if (readback.markdown !== undefined && state.readbackBudget) {
    return setDetailReadback(output, boundMarkdownReadback(readback, state.readbackBudget));
  }
  if (readback.patch && state.readbackBudget) {
    return setDetailReadback(output, { patch: sanitizeTypedValue(readback.patch, state.readbackBudget, '', true) });
  }
  if (readback.moveTo) {
    return setDetailReadback(output, { ...readback, moveTo: sanitizeLeafString(readback.moveTo, state.readbackBudget ?? state) });
  }
  return setDetailReadback(output, readback);
}

function sanitizeEventRefsSection(section, budget) {
  const result = sanitizeTypedValue({ ...section, items: [] }, budget);
  for (const item of section.items) {
    if (budget.remainingStringChars !== null && item.id.length > budget.remainingStringChars) continue;
    const trial = { ...budget, truncated: false };
    const safe = sanitizeTypedValue(item, trial);
    if (trial.truncated || safe.id !== item.id) continue;
    result.items.push(safe);
    budget.remainingStringChars = trial.remainingStringChars;
  }
  const omitted = section.items.length - result.items.length;
  if (omitted) result.omittedCount = (section.omittedCount || 0) + omitted;
  return result;
}

function sanitizeStructuredLogicalDetailDto(dto, options = {}) {
  validateStructuredLogicalDetailDto(dto, options);
  const state = createSanitizerState(options);
  state.readbackBudget = createSanitizerState(options);
  const navigation = new Map();
  const references = [...dto.timelineSections, ...dto.inspectorSections].filter(section => section.type === 'event_refs');
  for (const section of references) {
    if (section.sequential) navigation.set(section, sanitizeEventRefsSection(section, state));
  }
  // Share at most one eighth of the text allowance across link directories.
  // Charge only retained rows, leaving the rest for the request and result.
  const allowance = Math.floor((state.remainingStringChars ?? DEFAULT_SANITIZER_LIMITS.maxTotalStringChars) / 8);
  const linkBudget = { ...state, remainingStringChars: allowance };
  for (const section of references) {
    if (!section.sequential) navigation.set(section, sanitizeEventRefsSection(section, linkBudget));
  }
  if (state.remainingStringChars !== null) state.remainingStringChars -= allowance - linkBudget.remainingStringChars;
  const sanitizeSection = section => {
    if (navigation.has(section)) return navigation.get(section);
    // Share the remaining text allowance, but attribute a cut only to the
    // section where it occurred. Readback stays outside the wire DTO.
    state.truncated = false;
    const safe = sanitizeTypedValue(section, state, '', true);
    if (state.truncated) setDetailReadback(safe, { ...detailReadback(safe), viewerTextClipped: true });
    return safe;
  };
  const sanitized = {
    id: dto.id,
    schemaVersion: dto.schemaVersion,
    sourceKind: dto.sourceKind,
    kind: dto.kind,
    subtype: dto.subtype,
    layer: dto.layer,
    title: dto.title === undefined ? undefined : sanitizeLeafString(dto.title, state),
    sourceLocator: dto.sourceLocator,
    meta: sanitizeTypedValue(dto.meta, state),
    rawRefs: dto.rawRefs,
    timelineSections: dto.timelineSections.map(sanitizeSection),
    inspectorSections: dto.inspectorSections.map(sanitizeSection),
    ...(dto.presentation === undefined ? {} : { presentation: sanitizeTypedValue(dto.presentation, state) }),
  };
  validateStructuredLogicalDetailDto(sanitized, options);
  return sanitized;
}

// Meter the final, already-sanitized body, including navigation added after
// conformance. Identity, locators, rawRefs and schema tokens do not spend the
// string sanitizer's budget. Every occurrence of a container spends a node.
function remainingToolAttemptBudget(body) {
  const strings = createSanitizerState({});
  let nodes = DEFAULT_STRUCTURE_LIMITS.maxNodes - 1;
  function visit(value, chargeText, key = '') {
    if (typeof value === 'string' && chargeText && !isSchemaTokenString(value, key)) {
      strings.remainingStringChars = Math.max(0, strings.remainingStringChars - Math.min(value.length, strings.maxStringChars));
    }
    if (!value || typeof value !== 'object') return;
    nodes -= 1;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, chargeText);
    } else {
      for (const [childKey, child] of Object.entries(value)) visit(child, chargeText, childKey);
    }
  }
  for (const [key, value] of Object.entries(body)) {
    visit(value, ['title', 'meta', 'timelineSections', 'inspectorSections', 'presentation'].includes(key));
  }
  return { nodes, strings };
}

function fitToolAttemptSection(section, budget) {
  // A section and its groups array are the smallest representable omission.
  if (budget.nodes < 2) return null;
  const { limit, ...header } = section;
  const visible = sanitizeToolAttemptsSectionValue({ ...header, groups: [] }, budget.strings);
  budget.nodes -= 2;
  const groups = section.groups.slice(0, Math.floor(budget.nodes / 2));
  budget.nodes -= groups.length * 2; // Each group owns one calls array.
  const omittedOutputs = (section.omittedOutputs || 0) + section.groups.length - groups.length;
  let omittedCalls = (section.omittedCalls || 0) + section.groups.reduce((sum, g) => sum + g.calls.length, 0);
  let full = false;
  for (const group of groups) {
    const displayed = { ...group, calls: [] };
    visible.groups.push(displayed);
    for (const call of group.calls) {
      if (full) break;
      const nodes = countBoundedStructureNodes(call);
      const trial = { ...budget.strings, truncated: false };
      const row = sanitizeToolAttemptsCallValue(call, trial);
      if (nodes > budget.nodes || trial.truncated) {
        full = true;
        break;
      }
      budget.nodes -= nodes;
      budget.strings.remainingStringChars = trial.remainingStringChars;
      displayed.calls.push(row);
      omittedCalls -= 1;
    }
  }
  if (omittedCalls) visible.omittedCalls = omittedCalls;
  if (omittedOutputs) visible.omittedOutputs = omittedOutputs;
  if (limit && budget.nodes > 0) {
    visible.limit = limit;
    budget.nodes -= 1;
  }
  return visible;
}

// Codex already bounds each persisted inventory. Conform the rest of the
// Detail first, then reinsert complete display rows in producer order.
function deferToolAttemptSections(dto) {
  const fields = ['timelineSections', 'inspectorSections'];
  if (!fields.some(field => dto[field]?.some(section => section.type === 'tool_attempts'))) return null;
  const pending = [];
  const body = { ...dto };
  for (const field of fields) {
    body[field] = [];
    for (const section of dto[field]) {
      if (section.type === 'tool_attempts') {
        validateLogicalDetailSection(section);
        pending.push({ field, section, before: body[field].length });
      } else {
        body[field].push(section);
      }
    }
  }
  function restore(linked) {
    const budget = remainingToolAttemptBudget(linked);
    const result = { ...linked, timelineSections: [...linked.timelineSections], inspectorSections: [...linked.inspectorSections] };
    for (const { field, section, before } of pending) {
      if (result[field].length >= DEFAULT_STRUCTURE_LIMITS.maxArrayItems) continue;
      const visible = fitToolAttemptSection(section, budget);
      if (!visible) continue;
      // Navigation prepends supplemental sections to the already conformed body.
      const position = result[field].length - (body[field].length - before);
      result[field].splice(position, 0, visible);
    }
    return result;
  }
  return { body, restore };
}

module.exports = {
  DEFAULT_SANITIZER_LIMITS,
  DEFAULT_STRUCTURE_LIMITS,
  DETAIL_PURPOSE_ORDER,
  DETAIL_PURPOSES,
  DETAIL_METADATA_FACTS,
  DETAIL_RESPONSIBILITIES,
  DETAIL_RENDERER_TYPES,
  deferToolAttemptSections,
  readEventDetailForDelivery,
  sanitizeStructuredLogicalDetailDto,
  validateBoundedStructure,
  validateLogicalDetailEnvelope,
  validateLogicalDetailSection,
  validateStructuredLogicalDetailDto,
};
