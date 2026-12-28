'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { JOB_RETRY_DELAYS_MS, isActiveJob, isRetriableJobError, jobMatchesOwner, nextJobRetryDelay } = require('../src/browser/job-observation');

const owner = { jobId: 'job-1', sourceKind: 'pi', projectPathPolicyId: 'policy-1', projectPath: { key: 'project-1' }, failures: 0 };
const job = { id: 'job-1', status: 'running', sourceKind: 'pi', projectPathPolicyId: 'policy-1', projectPath: { key: 'project-1' } };
const sameProject = (value, projectPath) => value.projectPath?.key === projectPath.key;
const matches = (change, expected = owner) => jobMatchesOwner(change === null ? null : { ...job, ...change }, expected, sameProject);

test('an answer must describe the observed job', () => {
  for (const status of ['queued', 'running', 'succeeded', 'failed', 'cancelled']) assert.equal(matches({ status }), true, status);
  for (const change of [null, { status: 'surprise' }, { status: undefined }, { id: 'job-2' }, { sourceKind: 'codex' },
    { projectPathPolicyId: 'policy-2' }, { projectPath: { key: 'project-2' } }]) assert.equal(matches(change), false, JSON.stringify(change));
  assert.equal(matches({ sourceKind: undefined }), true, 'an older server omits the source');
  assert.equal(matches({ projectPath: undefined }, { ...owner, projectPath: undefined }), true, 'a restored job names no project');
});

test('only queued and running jobs continue', () => {
  assert.deepEqual(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'surprise'].filter((status) => isActiveJob({ status })), ['queued', 'running']);
  assert.equal(isActiveJob(null), false);
});

test('transient failures get a bounded number of retries', () => {
  const status = (value) => Object.assign(new Error('status'), { status: value });
  for (const error of [new TypeError('offline'), status(408), status(429), status(500), status(503)]) assert.equal(isRetriableJobError(error), true);
  for (const error of [new Error('invalid'), status(400), status(404), status(409), undefined]) assert.equal(isRetriableJobError(error), false);
  const observed = { ...owner };
  assert.deepEqual([1, 2, 3, 4].map(() => nextJobRetryDelay(observed, status(503))), [...JOB_RETRY_DELAYS_MS, null]);
  assert.equal(nextJobRetryDelay({ ...owner }, new Error('invalid')), null);
});
