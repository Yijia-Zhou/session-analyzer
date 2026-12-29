'use strict';

const { isSnapshotId, isStaticDataVersion } = require('../shared/query-pagination');

// Only reads of installed data have an originating view. State discovery,
// project jobs and durable links must remain usable without a transient pin.
function isViewRead(pathname) {
  return /^\/api\/(?:sessions(?:\/|$)|unavailable-sessions$|file-suggestions$|pi\/|raw$|history\/resolve$)/.test(pathname);
}

function viewScope(state) {
  return JSON.stringify([state.sourceKind, state.sourceHome, state.sourceRoot,
    state.sourceKind === 'qoder' ? state.sourceConfigs?.qoder?.desktopDb : undefined,
    state.projectPath?.key ?? state.repoRoot, state.projectPathPolicyId, Boolean(state.historyViewer?.fixedScope)]);
}

function viewParameters(view) {
  return { indexRevision: view.indexRevision, ...(view.snapshotId ? { snapshotId: view.snapshotId } : {}) };
}

function upgradeRequired(message = 'Reload the page or upgrade the server to read this snapshot.') {
  return Object.assign(new Error(message), { status: 426, code: 'SNAPSHOT_ID_REQUIRED' });
}

function captureView(state, message) {
  const { indexRevision, snapshotId } = state;
  const frozen = Boolean(state.staticExport);
  if (!frozen && (!isSnapshotId(snapshotId) || !Number.isSafeInteger(indexRevision) || indexRevision < 1)) {
    throw upgradeRequired(message);
  }
  return Object.freeze({ indexRevision, ...(frozen ? {} : { snapshotId }), scope: viewScope(state), static: frozen });
}

function sameView(view, state) {
  return view && view.indexRevision === state.indexRevision && view.snapshotId === state.snapshotId
    && view.scope === viewScope(state);
}

function retiredView() {
  return Object.assign(new Error('Index revision retired. Reload and retry.'), {
    status: 409, code: 'INDEX_REVISION_RETIRED',
  });
}

function assertPinSyntax({ indexRevision, snapshotId }, frozen = false) {
  if (indexRevision !== undefined && !(frozen && isStaticDataVersion(indexRevision))
      && (!Number.isSafeInteger(indexRevision) || indexRevision < 1)) {
    throw Object.assign(new Error('Invalid indexRevision'), { status: 400, code: 'INVALID_INDEX_REVISION' });
  }
  if (snapshotId !== undefined && !isSnapshotId(snapshotId)) {
    throw Object.assign(new Error('Invalid snapshotId'), { status: 400, code: 'INVALID_SNAPSHOT_ID' });
  }
}

function assertViewOptions({ indexRevision, snapshotId }, view) {
  assertPinSyntax({ indexRevision, snapshotId }, view?.static);
  if (!view || (indexRevision !== undefined && indexRevision !== view.indexRevision)
      || (snapshotId !== undefined && snapshotId !== view.snapshotId)) throw retiredView();
}

function pinRead(url, view) {
  for (const [name, value] of Object.entries(viewParameters(view))) {
    const supplied = url.searchParams.getAll(name);
    if (supplied.length > 1 || (supplied.length && supplied[0] !== String(value))) throw retiredView();
    if (!supplied.length) url.searchParams.set(name, value);
  }
}

function checkReadResponse(response, body, view) {
  const snapshot = response.headers.get('X-Snapshot-Id');
  if (!isSnapshotId(snapshot)) throw upgradeRequired();
  const revision = response.headers.get('X-Index-Revision');
  if (snapshot !== view.snapshotId || revision !== String(view.indexRevision)
      || (body?.indexRevision !== undefined && body.indexRevision !== view.indexRevision)) throw retiredView();
}

module.exports = {
  assertPinSyntax, assertViewOptions, captureView, checkReadResponse, isViewRead, pinRead, retiredView,
  sameView, viewParameters, viewScope,
};
