'use strict';

const { isRetriableTransportError } = require('./transition-safety');

// Project selection and refresh watch the same indexing job endpoint, so they
// share what a valid answer is and which failures are worth another request.
const ACTIVE_JOB_STATUSES = new Set(['queued', 'running']);
const SETTLED_JOB_STATUSES = new Set(['succeeded', 'failed', 'cancelled']);
const JOB_POLL_INTERVAL_MS = 400;
const JOB_RETRY_DELAYS_MS = Object.freeze([500, 1000, 2000]);

function isActiveJob(job) {
  return ACTIVE_JOB_STATUSES.has(job?.status);
}

function isRetriableJobError(error) {
  return isRetriableTransportError(error) || error?.status === 408 || error?.status === 429
    || (error?.status >= 500 && error?.status <= 599);
}

// The owner records what this page asked for. Servers that predate
// job.sourceKind omit it.
function jobMatchesOwner(job, owner, sameProject) {
  return Boolean(job) && job.id === owner.jobId
    && (isActiveJob(job) || SETTLED_JOB_STATUSES.has(job.status))
    && (job.sourceKind === undefined || job.sourceKind === owner.sourceKind)
    && (!owner.projectPathPolicyId || job.projectPathPolicyId === owner.projectPathPolicyId)
    && (!owner.projectPath?.key || sameProject(job, owner.projectPath));
}

// The delay before the next attempt, or null when a person has to continue.
function nextJobRetryDelay(owner, error) {
  if (!isRetriableJobError(error) || owner.failures >= JOB_RETRY_DELAYS_MS.length) return null;
  return JOB_RETRY_DELAYS_MS[owner.failures++];
}

module.exports = { JOB_POLL_INTERVAL_MS, JOB_RETRY_DELAYS_MS, isActiveJob, isRetriableJobError, jobMatchesOwner, nextJobRetryDelay };
