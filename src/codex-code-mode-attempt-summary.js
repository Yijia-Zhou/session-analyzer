'use strict';

// This is the deliberately small, source-backed companion to the Code Mode
// Detail inventory.  It reads only the host-owned inventory envelope while the
// source records are still resident and retains no arguments or results.
const { redactEmbeddedDataUrls } = require('./shared/logical-detail-sanitizer');
const {
  MAX_CALLS,
  MAX_NAME_CHARS,
  MAX_OUTPUTS,
  MAX_SCAN: MAX_PHASES,
  confirmedExecutedToolCall,
  completedInventoryCellId,
  hasCompleteInventoryClaim,
  ownedInventoryForPhase,
} = require('./codex-code-mode-attempt-inventory');

const MAX_NAMES = 2;
function callEvidence(call) {
  const admitted = confirmedExecutedToolCall(call);
  if (!admitted) return null;
  const originalName = admitted.name;
  const redactedName = redactEmbeddedDataUrls(originalName, '[data URL omitted]');
  const name = redactedName === originalName ? originalName : '';
  const marker = admitted.truncation;
  // A missing name is only a confirmed entry when the host explicitly says the
  // name itself was truncated.  This mirrors the Detail admission boundary.
  if (!originalName && marker?.originalNameBytes == null) return null;
  const nameTruncated = marker?.originalNameBytes != null;
  const nameTooLong = name.length > MAX_NAME_CHARS;
  return {
    name: nameTooLong ? '' : name,
    named: Boolean(name) && !nameTruncated && !nameTooLong,
    nameTruncated: nameTruncated || nameTooLong || redactedName !== originalName,
    marker,
  };
}

function inventoryForPhase(phase, rawById, expectedCellId, completedCellId) {
  const expectedPayloadType = phase.kind === 'exec'
    ? 'custom_tool_call_output' : 'function_call_output';
  const owned = ownedInventoryForPhase(phase, rawById, expectedCellId, expectedPayloadType);
  if (!owned) return null;
  const { metadata } = owned;

  const sourceCalls = metadata.executed_tool_calls;
  const callScanLimit = Math.min(sourceCalls.length, MAX_CALLS);
  const names = [];
  const nameCounts = new Map();
  let count = 0;
  let invalid = false;
  let nameIncomplete = false;
  let hostOmitted = false;
  for (let index = 0; index < callScanLimit; index += 1) {
    const evidence = callEvidence(sourceCalls[index]);
    if (!evidence) {
      invalid = true;
      continue;
    }
    count += 1;
    if (evidence.nameTruncated) nameIncomplete = true;
    if (evidence.marker?.omittedCalls > 0) hostOmitted = true;
    if (!evidence.named) continue;
    if (nameCounts.has(evidence.name)) {
      nameCounts.set(evidence.name, nameCounts.get(evidence.name) + 1);
    } else {
      names.push(evidence.name);
      nameCounts.set(evidence.name, 1);
    }
  }
  const uninspected = Math.max(0, sourceCalls.length - callScanLimit);
  const completeClaim = hasCompleteInventoryClaim(metadata, completedCellId);
  // An empty, non-complete host list is not evidence of zero executions.
  if (!count && !completeClaim) return null;
  const partial = !completeClaim || invalid || nameIncomplete || uninspected > 0 || hostOmitted;
  return {
    count,
    partial,
    names: names.map((name) => ({ name, count: nameCounts.get(name) || 0 })),
    ...(uninspected > 0 ? { capped: true } : {}),
    ...(invalid ? { invalid: true } : {}),
    ...(hostOmitted ? { hostOmitted: true } : {}),
  };
}

function mergeSummary(target, inventory) {
  target.count += inventory.count;
  target.partial ||= inventory.partial;
  target.capped ||= inventory.capped === true;
  target.invalid ||= inventory.invalid === true;
  target.hostOmitted ||= inventory.hostOmitted === true;
  for (const { name, count } of inventory.names || []) {
    const current = target.nameCounts.get(name);
    if (current !== undefined) target.nameCounts.set(name, current + count);
    else if (target.names.length < MAX_NAMES) {
      target.names.push(name);
      target.nameCounts.set(name, count);
    }
  }
}

function summarizeCodeModeToolAttempts(operation, rawById) {
  if (!operation || typeof operation !== 'object' || !Array.isArray(operation.phases)) return null;
  const phases = operation.phases;
  const summary = {
    count: 0,
    partial: false,
    names: [],
    nameCounts: new Map(),
    capped: false,
    invalid: false,
    hostOmitted: false,
    inventories: 0,
    eligibleGap: false,
  };
  const phaseLimit = Math.min(phases.length, MAX_PHASES);
  const expectedCellId = String(operation.outerCallId || '');
  const completedCellId = completedInventoryCellId(phases, rawById, expectedCellId);
  if (phases.length > phaseLimit) summary.capped = true;
  for (let index = 0; index < phaseLimit; index += 1) {
    const phase = phases[index];
    if (!['exec', 'wait'].includes(phase?.kind)) continue;
    if (!phase?.outputRef?.rawId) {
      summary.eligibleGap = true;
      continue;
    }
    const inventory = inventoryForPhase(phase, rawById, expectedCellId, completedCellId);
    if (!inventory) {
      summary.eligibleGap = true;
      continue;
    }
    if (summary.inventories >= MAX_OUTPUTS) {
      summary.capped = true;
      summary.partial = true;
      continue;
    }
    summary.inventories += 1;
    mergeSummary(summary, inventory);
  }
  if (summary.capped) summary.partial = true;
  if (!summary.inventories) return null;
  if (summary.eligibleGap) summary.partial = true;
  return {
    count: summary.count,
    partial: summary.partial,
    names: summary.names.map((name) => ({ name, count: summary.nameCounts.get(name) || 0 })),
    ...(summary.capped ? { capped: true } : {}),
    ...(summary.invalid ? { invalid: true } : {}),
    ...(summary.hostOmitted ? { hostOmitted: true } : {}),
  };
}

module.exports = {
  MAX_CALLS,
  MAX_NAMES,
  MAX_OUTPUTS,
  MAX_PHASES,
  summarizeCodeModeToolAttempts,
};
