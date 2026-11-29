'use strict';

const { isExecCall } = require('./codex-code-mode');
const {
  knownCodeModeToolNames,
  projectDeclaredCodeModeCalls,
} = require('./codex-code-mode-declared');
const {
  CODE_MODE_REQUEST_EVIDENCE: CODE_MODE_REQUEST_EVIDENCE_VALUES,
} = require('./shared/code-mode-presentation-contract');

const CODE_MODE_OPERATION_KIND = 'code_mode_operation';
const CODE_MODE_SCRIPT_OPERATION_KIND = 'code_mode_script_operation';
const CODE_MODE_REQUEST_EVIDENCE = CODE_MODE_REQUEST_EVIDENCE_VALUES.DECLARED_SOURCE;
const CODE_MODE_REQUEST_PATTERN = /^[a-z][a-z0-9_]*$/;
const KNOWN_CODE_MODE_REQUESTS = new Set(knownCodeModeToolNames());

function normalizeCodeModeRequest(value) {
  const request = String(value || '').trim();
  return CODE_MODE_REQUEST_PATTERN.test(request) && KNOWN_CODE_MODE_REQUESTS.has(request) ? request : '';
}

function codeModeExecPhase(event = {}) {
  const eventId = String(event.id || '');
  if (event.layer !== 'main'
      || event.kind !== CODE_MODE_OPERATION_KIND
      || !eventId
      || String(event.codeModeOperation?.id || '') !== eventId) return null;
  const phases = event.codeModeOperation?.phases;
  if (!Array.isArray(phases)) return null;
  const execPhases = phases.filter((phase) => phase?.kind === 'exec');
  return execPhases.length === 1 ? execPhases[0] : null;
}

function codeModeOperationExecSource(operation, rawById) {
  if (!(rawById instanceof Map)) return '';
  const execPhases = Array.isArray(operation?.phases)
    ? operation.phases.filter((phase) => phase?.kind === 'exec')
    : [];
  if (execPhases.length !== 1) return '';
  const execPhase = execPhases[0];
  const rawId = String(execPhase?.callRef?.rawId || '');
  if (!rawId) return '';
  const raw = rawById.get(rawId);
  const payload = raw?.parsed?.payload;
  const callId = String(execPhase?.callId || '');
  if (!isExecCall(raw)
      || raw.toolName !== 'exec'
      || (payload && payload.name !== 'exec')
      || !callId
      || String(raw?.callId || '') !== callId
      || String(operation?.outerCallId || '') !== callId) return '';
  const source = payload && Object.hasOwn(payload, 'input') ? payload.input : raw.output;
  return typeof source === 'string' ? source : '';
}

function codeModeExecSource(event, rawById) {
  if (!codeModeExecPhase(event)) return '';
  return codeModeOperationExecSource(event.codeModeOperation, rawById);
}

function uniqueToolNames(calls) {
  const names = [];
  const seen = new Set();
  for (const call of calls || []) {
    const name = String(call?.toolName || '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

function codeModeDeclaredRequestFact(event, rawById, options = {}) {
  const source = codeModeExecSource(event, rawById);
  if (!source) return null;
  const projector = options.projector || projectDeclaredCodeModeCalls;
  const projection = projector(source);
  if (!projection?.supported) return null;
  const toolNames = uniqueToolNames(projection.calls);
  if (!toolNames.length) return null;
  return {
    toolNames,
    requestEvidence: CODE_MODE_REQUEST_EVIDENCE,
  };
}

function buildCodeModePresentationIndexes(session = {}, options = {}) {
  const rawById = new Map((session.rawEvents || [])
    .map((raw) => [String(raw?.rawId || ''), raw])
    .filter(([rawId]) => rawId));
  const codeModeDeclaredRequests = new Map();
  for (const event of session.logicalEvents || []) {
    if (event?.layer !== 'main'
        || event?.kind !== CODE_MODE_OPERATION_KIND
        || !String(event?.id || '')
        || String(event?.codeModeOperation?.id || '') !== String(event?.id || '')) continue;
    const fact = codeModeDeclaredRequestFact(event, rawById, options);
    if (fact) codeModeDeclaredRequests.set(String(event.id || ''), fact);
  }
  return { codeModeDeclaredRequests };
}

function codeModeDeclaredRequestFactForEvent(session = {}, eventId = '') {
  const index = session.presentationIndexes?.codeModeDeclaredRequests;
  return index instanceof Map ? index.get(String(eventId || '')) || null : null;
}

function isCodeModeScriptOperation(event = {}, presentationIndexes) {
  if (event.layer !== 'main' || event.kind !== CODE_MODE_OPERATION_KIND) return false;
  const index = presentationIndexes?.codeModeDeclaredRequests;
  return !(index instanceof Map) || !index.has(String(event.id || ''));
}

function codeModeToolAttemptsFactForEvent(session = {}, eventId = '', event = null) {
  const candidate = event && String(event.id || '') === String(eventId || '')
    ? event
    : (Array.isArray(session.logicalEvents)
      ? session.logicalEvents.find((item) => String(item?.id || '') === String(eventId || ''))
      : null);
  const summary = candidate?.kind === CODE_MODE_OPERATION_KIND
    ? candidate.codeModeOperation?.toolAttempts : null;
  if (!summary || !Number.isSafeInteger(summary.count) || summary.count < 0
      || typeof summary.partial !== 'boolean' || !Array.isArray(summary.names)) return null;
  const names = summary.names.slice(0, 2).flatMap((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
        || typeof entry.name !== 'string' || !entry.name
        || !Number.isSafeInteger(entry.count) || entry.count < 1) return [];
    return [{ name: entry.name, count: entry.count }];
  });
  return {
    count: summary.count,
    partial: summary.partial,
    names,
    ...(summary.capped === true ? { capped: true } : {}),
    ...(summary.invalid === true ? { invalid: true } : {}),
    ...(summary.hostOmitted === true ? { hostOmitted: true } : {}),
  };
}

function codeModePresentationFactsForEvent(session = {}, eventId = '', event = null) {
  const fact = codeModeDeclaredRequestFactForEvent(session, eventId);
  const toolAttempts = codeModeToolAttemptsFactForEvent(session, eventId, event);
  if (!fact && !toolAttempts) return null;
  return {
    ...(fact ? {
      codeModeDeclaredRequests: {
        toolNames: [...fact.toolNames],
        requestEvidence: fact.requestEvidence,
      },
    } : {}),
    ...(toolAttempts ? { toolAttempts } : {}),
  };
}

function codeModeRequestMatches(event = {}, session = {}, request = '') {
  if (event.layer !== 'main' || event.kind !== CODE_MODE_OPERATION_KIND) return false;
  const fact = codeModeDeclaredRequestFactForEvent(session, event.id);
  return Boolean(fact?.toolNames?.includes(request));
}

function codeModeRequestCatalog(sessions, options = {}) {
  const counts = new Map();
  for (const session of sessions || []) {
    const index = session?.presentationIndexes?.codeModeDeclaredRequests;
    if (!(index instanceof Map)) continue;
    for (const fact of index.values()) {
      for (const toolName of new Set(fact?.toolNames || [])) {
        const value = String(toolName || '').trim();
        if (value) counts.set(value, (counts.get(value) || 0) + 1);
      }
    }
  }
  const label = typeof options.label === 'function' ? options.label : (value) => value;
  return [...counts.entries()]
    .map(([value, count]) => ({
      value,
      label: String(label(value) || value),
      count,
      evidence: CODE_MODE_REQUEST_EVIDENCE,
    }))
    .sort((left, right) => left.label.localeCompare(right.label) || left.value.localeCompare(right.value));
}

module.exports = {
  CODE_MODE_OPERATION_KIND,
  CODE_MODE_SCRIPT_OPERATION_KIND,
  CODE_MODE_REQUEST_EVIDENCE,
  buildCodeModePresentationIndexes,
  codeModeDeclaredRequestFact,
  codeModeDeclaredRequestFactForEvent,
  codeModeExecPhase,
  codeModeExecSource,
  codeModeOperationExecSource,
  codeModePresentationFactsForEvent,
  codeModeRequestMatches,
  codeModeRequestCatalog,
  isCodeModeScriptOperation,
  normalizeCodeModeRequest,
};
