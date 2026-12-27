'use strict';

// Only reads of installed data have an originating view. State discovery,
// project jobs and durable links must remain usable without a transient pin.
function isViewRead(pathname) {
  return /^\/api\/(?:sessions(?:\/|$)|file-suggestions$|pi\/|raw$|history\/resolve$)/.test(pathname);
}

function viewScope(state) {
  return JSON.stringify([state.sourceKind, state.sourceHome, state.sourceRoot,
    state.projectPath?.key ?? state.repoRoot, state.projectPathPolicyId, Boolean(state.historyViewer?.fixedScope)]);
}

function viewParameters(view) {
  return { indexRevision: view.indexRevision };
}

function captureView(state) {
  return Object.freeze({ ...viewParameters(state), scope: viewScope(state), static: Boolean(state.staticExport) });
}

function retiredView() {
  return Object.assign(new Error('Index revision retired. Reload and retry.'), {
    status: 409, code: 'INDEX_REVISION_RETIRED',
  });
}

function assertViewOptions(options, view) {
  if (options.indexRevision !== undefined) {
    if (!view.static && (!Number.isSafeInteger(options.indexRevision) || options.indexRevision < 1)) {
      throw Object.assign(new Error('Invalid indexRevision'), { status: 400, code: 'INVALID_INDEX_REVISION' });
    }
    if (options.indexRevision !== view.indexRevision) throw retiredView();
  }
}

function pinRead(url, view) {
  for (const [name, value] of Object.entries(viewParameters(view))) {
    const supplied = url.searchParams.getAll(name);
    if (supplied.length > 1 || (supplied.length && supplied[0] !== String(value))) throw retiredView();
    if (!supplied.length) url.searchParams.set(name, value);
  }
}

function checkReadResponse(response, body, view) {
  const revision = response.headers.get('X-Index-Revision');
  if ((revision !== null && revision !== String(view.indexRevision))
      || (body?.indexRevision !== undefined && body.indexRevision !== view.indexRevision)) throw retiredView();
}

module.exports = {
  assertViewOptions, captureView, checkReadResponse, isViewRead, pinRead, retiredView, viewParameters, viewScope,
};
