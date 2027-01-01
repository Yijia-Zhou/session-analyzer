'use strict';

const { copyDetailReadback } = require('./detail-readback');

function stableJson(value) {
  return JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]));
  });
}

function portableSourcePath(path, sourceHome) {
  const value = String(path || '').replace(/\\/g, '/');
  const home = String(sourceHome || '').replace(/\\/g, '/').replace(/\/$/, '');
  const windows = /^(?:[A-Za-z]:\/|\/\/)/.test(home);
  const candidate = windows ? value.toLowerCase() : value;
  const base = windows ? home.toLowerCase() : home;
  if (base && candidate === base) return '.';
  if (base && candidate.startsWith(`${base}/`)) return value.slice(home.length + 1);
  return /^(?:\/|[A-Za-z]:)/.test(value) ? '' : value;
}

function portableProjection(value, { indexRevision, imageUrl, sourceHome } = {}) {
  function visit(item) {
    if (Array.isArray(item)) return item.map(visit);
    if (!item || typeof item !== 'object') return item;
    const projected = Object.fromEntries(Object.entries(item).map(([key, child]) => {
      if (key === 'parsed' || key === 'raw') return [key, child];
      if (key === 'indexRevision' && indexRevision !== undefined) return [key, indexRevision];
      if ((key === 'sourceSnapshotId' || key === 'dependencySetId') && typeof child === 'string') return [key, ''];
      if ((key === 'sourceHome' || key === 'sourceRoot') && sourceHome && typeof child === 'string') {
        return [key, portableSourcePath(child, sourceHome)];
      }
      if (key === 'file' && typeof child === 'string' && Number.isSafeInteger(item.line)) {
        return [key, portableSourcePath(child, sourceHome)];
      }
      if (key === 'sourceFile' && typeof child === 'string') return [key, portableSourcePath(child, sourceHome)];
      if (key === 'src' && imageUrl && typeof child === 'string') return [key, imageUrl(child)];
      return [key, visit(child)];
    }));
    return copyDetailReadback(item, projected);
  }
  return visit(value);
}

function portableStatePayload({ snapshotId, foldScope, ...payload }, config, sourceHome, rules) {
  const sourceConfigs = Object.fromEntries(Object.entries(payload.sourceConfigs || {}).map(([kind, value]) => [kind,
    kind === 'codex' ? { home: '.', projectPathRules: rules || (value.projectPathRules || []).map((rule) => ({
      ...rule, path: portableSourcePath(rule.path, sourceHome),
    })) } : { home: '' },
  ]));
  const homes = Object.fromEntries(Object.keys(payload).filter((key) => /Home$/.test(key))
    .map((key) => [key, ['sourceHome', 'codexHome'].includes(key) ? '.' : '']));
  const otherLocalValues = Object.hasOwn(payload, 'qoderDesktopDb') ? { qoderDesktopDb: '' } : {};
  const sourceDiagnostics = payload.sourceDiagnostics && {
    ...payload.sourceDiagnostics,
    samples: payload.sourceDiagnostics.samples.map(({ code, path }) => ({ code, path: portableSourcePath(path, sourceHome), message: '' })),
  };
  const legacyRawLookup = payload.indexDiagnostics?.legacyRawLookup;
  const physicalAccounting = {};
  if (legacyRawLookup && Object.hasOwn(legacyRawLookup, 'accountedBytes')) physicalAccounting.accountedBytes = null;
  if (['build_accounted_bytes', 'payload_bytes'].includes(legacyRawLookup?.limitName)) physicalAccounting.observedLowerBound = null;
  const indexDiagnostics = legacyRawLookup
    ? { ...payload.indexDiagnostics, legacyRawLookup: { ...legacyRawLookup, ...physicalAccounting } }
    : payload.indexDiagnostics;
  return {
    ...payload,
    ...homes,
    ...otherLocalValues,
    sourceConfigs,
    sourceDiagnostics,
    indexDiagnostics,
    projectPathPolicyId: config.dataVersion,
    generatedAt: null,
    buildMs: 0,
    indexRevision: config.dataVersion,
    supportedLocales: config.locales,
    staticExport: { ...config.capabilities, title: config.title, dataVersion: config.dataVersion },
  };
}

function staticBudgetBytes(event, sourceHome) {
  const { permalink, ...fields } = event;
  const imageUrl = (src) => /^(?:\/api\/sessions\/[^/]+\/events\/[^/]+\/image-previews\/[^/]+|\.\/data\/[a-f0-9]{64}\/img\/[^/]+)$/.test(src) ? '' : src;
  return new TextEncoder().encode(stableJson(portableProjection(fields, { indexRevision: 0, sourceHome, imageUrl }))).byteLength;
}

module.exports = { portableProjection, portableSourcePath, portableStatePayload, stableJson, staticBudgetBytes };
