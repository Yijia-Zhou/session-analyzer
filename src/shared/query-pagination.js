'use strict';

function paginationInteger(value, name, fallback, minimum = 0) {
  if (value === undefined || value === null) return fallback;
  const number = typeof value === 'number' ? value
    : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(number) || number < minimum) {
    const error = new Error(`${name} must be a ${minimum ? 'positive' : 'non-negative'} safe integer`);
    error.code = 'INVALID_PAGINATION';
    error.statusCode = 400;
    throw error;
  }
  return number;
}

function queryPagination(values = {}, defaultLimit = 150, maximumLimit = 500) {
  return {
    offset: paginationInteger(values.offset, 'offset', 0),
    limit: Math.min(maximumLimit, paginationInteger(values.limit, 'limit', defaultLimit, 1)),
  };
}

function isStaticDataVersion(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function isSnapshotId(value) {
  return typeof value === 'string'
    && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
}

function requireQueryRevision(params, lease, { required = false, requireSnapshot = false } = {}) {
  const revisions = params.getAll('indexRevision');
  if (revisions.length > 1 || (required && !revisions.length)) {
    throw Object.assign(new Error('Expected one positive indexRevision'), {
      code: 'INVALID_INDEX_REVISION', statusCode: 400,
    });
  }
  const revision = paginationInteger(revisions[0], 'indexRevision', undefined, 1);
  const ids = params.getAll('snapshotId');
  if (ids.length > 1 || (requireSnapshot && !ids.length) || (ids.length && !isSnapshotId(ids[0]))) {
    throw Object.assign(new Error('Expected one snapshotId in UUID format'), {
      code: 'INVALID_SNAPSHOT_ID', statusCode: 400,
    });
  }
  if ((revision !== undefined && revision !== lease?.indexRevision)
      || (ids.length && ids[0] !== lease?.snapshotId)) {
    throw Object.assign(new Error('Index revision retired; reload and retry'), {
      code: 'INDEX_REVISION_RETIRED', statusCode: 409,
    });
  }
}

module.exports = { isSnapshotId, isStaticDataVersion, paginationInteger, queryPagination, requireQueryRevision };
