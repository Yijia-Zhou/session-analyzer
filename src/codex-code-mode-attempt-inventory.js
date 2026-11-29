'use strict';

// Shared admission boundaries for the compact Timeline fact and the richer
// Detail inventory.  This module intentionally never retains arguments or
// results.
const INVENTORY_OUTPUT_TYPES = new Set([
  'function_call_output',
  'custom_tool_call_output',
  'tool_search_output',
]);

const MAX_CALLS = 32;
const MAX_OUTPUTS = 16;
const MAX_SCAN = 256;
const MAX_NAME_CHARS = 512;

function finiteNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function executedToolCallMetadataForRaw(raw) {
  if (!raw || raw.recordType !== 'response_item' || !INVENTORY_OUTPUT_TYPES.has(raw.payloadType)) return null;
  const record = raw.originalRaw?.parsed || raw.parsed;
  const metadata = record?.payload?.internal_chat_message_metadata_passthrough;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)
      || !Array.isArray(metadata.executed_tool_calls)) return null;
  return metadata;
}

function executedToolCallTruncation(argumentsValue) {
  if (!argumentsValue || typeof argumentsValue !== 'object' || Array.isArray(argumentsValue)) return null;
  const marker = argumentsValue._codex_executed_tool_call_truncated;
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return null;
  // Avoid enumerating arbitrary model arguments unless the reserved host marker
  // is present.  A model argument using the same key is wrapped upstream.
  if (Object.keys(argumentsValue).length !== 1) return null;
  const markerKeys = new Set(['original_bytes', 'max_bytes', 'omitted_calls', 'original_name_bytes']);
  if (Object.keys(marker).some((key) => !markerKeys.has(key))) return null;
  const originalBytes = finiteNonNegativeInteger(marker.original_bytes);
  const maxBytes = finiteNonNegativeInteger(marker.max_bytes);
  const omittedCalls = marker.omitted_calls == null ? null : finiteNonNegativeInteger(marker.omitted_calls);
  const originalNameBytes = marker.original_name_bytes == null
    ? null : finiteNonNegativeInteger(marker.original_name_bytes);
  if (originalBytes == null || maxBytes == null
      || (marker.omitted_calls != null && omittedCalls == null)
      || (marker.original_name_bytes != null && originalNameBytes == null)) return null;
  return { originalBytes, maxBytes, omittedCalls, originalNameBytes };
}

function confirmedExecutedToolCall(call) {
  if (!call || typeof call !== 'object' || Array.isArray(call) || !Object.hasOwn(call, 'arguments')) return null;
  const name = typeof call.name === 'string' ? call.name : '';
  const truncation = executedToolCallTruncation(call.arguments);
  if (!name && truncation?.originalNameBytes == null) return null;
  return { name, truncation };
}

function ownedInventoryForPhase(phase, rawById, expectedCellId = '', expectedPayloadType = '') {
  if (!phase || !['exec', 'wait'].includes(phase.kind) || !phase.outputRef?.rawId
      || !(rawById instanceof Map)) return null;
  const raw = rawById.get(String(phase.outputRef.rawId || ''));
  const metadata = executedToolCallMetadataForRaw(raw);
  if (!metadata) return null;
  if (expectedPayloadType && raw.payloadType !== expectedPayloadType) return null;
  const phaseCallId = String(phase.callId || '');
  const rawCallId = String(raw.callId || raw.parsed?.payload?.call_id || '');
  if (phaseCallId && rawCallId && phaseCallId !== rawCallId) return null;
  const cellId = typeof metadata.cell_id === 'string' ? metadata.cell_id : '';
  if (expectedCellId && cellId && cellId !== expectedCellId) return null;
  return { raw, metadata, cellId };
}

function completedInventoryCellId(phases, rawById, expectedCellId) {
  if (!expectedCellId || phases.length > MAX_SCAN) return '';
  const last = phases.at(-1);
  if (last?.kind !== 'wait' || last.observationState !== 'terminal') return '';
  const owned = ownedInventoryForPhase(last, rawById, expectedCellId, 'function_call_output');
  return owned?.cellId === expectedCellId && owned.metadata.tool_calls_complete === true
    ? expectedCellId : '';
}

function hasCompleteInventoryClaim(metadata, completedCellId) {
  return metadata.tool_calls_complete === true || Boolean(completedCellId
    && metadata.cell_id === completedCellId && metadata.tool_calls_complete === undefined);
}

module.exports = {
  INVENTORY_OUTPUT_TYPES,
  MAX_CALLS,
  MAX_NAME_CHARS,
  MAX_OUTPUTS,
  MAX_SCAN,
  confirmedExecutedToolCall,
  completedInventoryCellId,
  executedToolCallMetadataForRaw,
  executedToolCallTruncation,
  finiteNonNegativeInteger,
  hasCompleteInventoryClaim,
  ownedInventoryForPhase,
};
