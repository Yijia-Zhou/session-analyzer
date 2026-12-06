'use strict';

function asString(value) {
  return typeof value === 'string' ? value : '';
}

function eventIdFor(layer, event) {
  return layer === 'raw' ? asString(event?.rawId) : asString(event?.id);
}

function rowForEvent(session, layer, event, physicalLayerOrdinal, presentationForEvent) {
  const presentation = layer === 'main'
    ? presentationForEvent(session, event)
    : null;
  const declaredRequestNames = Array.isArray(presentation?.declaredRequestNames)
    ? [...new Set(presentation.declaredRequestNames.map(asString).filter(Boolean))]
    : [];
  const touchedFiles = Array.isArray(event.touchedFiles)
    ? event.touchedFiles.map(asString).filter(Boolean)
    : [];
  const filterFiles = [
    asString(event.source?.file),
    ...touchedFiles,
    ...(Array.isArray(event.rawRefs) ? event.rawRefs.map((reference) => asString(reference?.file)) : []),
  ].filter(Boolean);
  return {
    eventId: eventIdFor(layer, event),
    timestamp: asString(event.timestamp),
    physicalLayerOrdinal,
    kind: layer === 'raw' ? asString(event.payloadType || event.recordType) : asString(event.kind),
    subtype: layer === 'raw' ? asString(event.role) : asString(event.subtype),
    status: asString(event.status),
    toolName: asString(event.toolName),
    sourceLabel: layer === 'raw' ? '' : asString(event.label),
    recordType: layer === 'raw' ? asString(event.recordType) : '',
    payloadType: layer === 'raw' ? asString(event.payloadType) : asString(event.subtype),
    preview: asString(event.preview),
    searchText: asString(event.searchText),
    filterFiles: [...new Set(filterFiles)],
    suggestionFiles: [...new Set(touchedFiles)],
    scriptOperation: Boolean(presentation?.scriptOperation),
    declaredRequestNames,
    requestEvidence: asString(presentation?.requestEvidence),
  };
}

module.exports = { asString, rowForEvent };
