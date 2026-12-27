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

function requireQueryRevision(params, lease, { required = false } = {}) {
  const revisions = params.getAll('indexRevision');
  if (revisions.length > 1 || (required && !revisions.length)) {
    throw Object.assign(new Error('Expected one positive indexRevision'), {
      code: 'INVALID_INDEX_REVISION', statusCode: 400,
    });
  }
  const revision = paginationInteger(revisions[0], 'indexRevision', undefined, 1);
  if (revision !== undefined && revision !== lease?.indexRevision) {
    throw Object.assign(new Error('Index revision retired; reload and retry'), {
      code: 'INDEX_REVISION_RETIRED', statusCode: 409,
    });
  }
}

module.exports = { paginationInteger, queryPagination, requireQueryRevision };
