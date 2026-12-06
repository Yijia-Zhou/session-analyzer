'use strict';

const { declaredCodeModeToolNames } = require('./code-mode-tools');

const CODE_MODE_SCRIPT_OPERATION_KIND = 'code_mode_script_operation';
const CODE_MODE_REQUEST_PATTERN = /^[a-z][a-z0-9_]*$/;
const KNOWN_CODE_MODE_REQUESTS = new Set(declaredCodeModeToolNames());

function normalizeCodeModeRequest(value) {
  const request = String(value || '').trim();
  return CODE_MODE_REQUEST_PATTERN.test(request) && KNOWN_CODE_MODE_REQUESTS.has(request) ? request : '';
}

function normalizeCodexSearchFilters(filters, requestParams, options = {}) {
  const normalized = { ...filters };
  const sourcePresentation = { ...(normalized.sourcePresentation || {}) };
  const fromRequest = typeof requestParams?.get === 'function';
  const requestValue = fromRequest ? requestParams.get('codeModeRequest') : normalized.codeModeRequest;
  const request = options.normalizeCodeModeRequest?.(requestValue) || '';
  if (Object.hasOwn(normalized, 'codeModeRequest')) delete normalized.codeModeRequest;
  if (options.codeModeScriptOperationKind && normalized.kind === options.codeModeScriptOperationKind) {
    normalized.kind = '';
    sourcePresentation.scriptOperation = true;
  }
  if (request) {
    sourcePresentation.request = request;
  } else if (!fromRequest && String(requestValue || '').trim()) {
    sourcePresentation.requestSpecified = true;
  }
  normalized.sourcePresentation = sourcePresentation;
  return normalized;
}

function hasCodexSearchPresentationFilter(filters) {
  const sourcePresentation = filters.sourcePresentation || {};
  return Boolean(sourcePresentation.scriptOperation || sourcePresentation.request || sourcePresentation.requestSpecified);
}

function codexSearchPresentationMatches(fact, filters) {
  const sourcePresentation = filters.sourcePresentation || {};
  if (sourcePresentation.scriptOperation && !fact?.scriptOperation) return false;
  if (sourcePresentation.requestSpecified) return false;
  return !sourcePresentation.request || Boolean(fact?.declaredRequestNames?.includes(sourcePresentation.request));
}

module.exports = {
  CODE_MODE_SCRIPT_OPERATION_KIND,
  codexSearchPresentationMatches,
  hasCodexSearchPresentationFilter,
  normalizeCodeModeRequest,
  normalizeCodexSearchFilters,
};
