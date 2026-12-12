#!/usr/bin/env node
'use strict';

// Discovery only. Upstream metadata is never a command, an install specifier
// or a change to the reader's supported profiles.
const { execFileSync } = require('node:child_process');
const { version } = require('./lib/opencode-compatibility');
const REVIEWED = Object.freeze({ version: '2.5.1', commit: 'd98c6c183c72d0f9aa66108721b2a27c04936df2' });

function compareVersions(left, right) {
  return left.localeCompare(right, 'en', { numeric: true });
}

function inspectRelease(npmResult, refs) {
  // npm 10 and 12 can return a single value or a singleton array.
  const published = version(Array.isArray(npmResult) && npmResult.length === 1 ? npmResult[0] : npmResult);
  const tags = new Map();
  const peeled = new Map();
  for (const line of refs.split(/\r?\n/)) {
    const match = /^([a-f0-9]{40})\trefs\/tags\/v(\d+\.\d+\.\d+)(\^\{\})?$/.exec(line);
    if (match) (match[3] ? peeled : tags).set(version(match[2]), match[1]);
  }
  if (!tags.size) throw new Error('No stable release tags returned');
  const latest = [...tags.keys()].sort(compareVersions).at(-1);
  const commit = v => tags.has(v) ? peeled.get(v) || tags.get(v) : null;
  const reasons = [];
  if (commit(REVIEWED.version) !== REVIEWED.commit) reasons.push('reviewed-tag-missing-or-moved');
  if (latest !== published) reasons.push('npm-and-git-disagree');
  if (published !== REVIEWED.version) reasons.push('npm-version-changed');
  return { reviewed: REVIEWED, published, latestTag: latest, latestCommit: commit(latest), reasons };
}

function checkRelease() {
  const options = { encoding: 'utf8', timeout: 45000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] };
  const published = execFileSync('npm', ['view', '@opencode/cli@latest', 'version', '--json', '--prefer-online',
    '--fetch-retries=1', '--ignore-scripts', '--registry=https://registry.npmjs.org/'], options);
  const refs = execFileSync('git', ['ls-remote', '--tags', 'https://github.com/anomalyco/opencode.git', 'refs/tags/v[0-9]*'], options);
  return inspectRelease(JSON.parse(published), refs);
}

if (require.main === module) {
  try {
    const result = checkRelease();
    console.log(JSON.stringify(result, null, 2));
    if (result.reasons.length) {
      console.error('OpenCode release needs review. Follow docs/design-docs/opencode-compatibility-maintenance.md');
      process.exitCode = 2;
    }
  } catch {
    console.error('Could not verify OpenCode release metadata from npm and GitHub.');
    process.exitCode = 1;
  }
}

module.exports = { inspectRelease, compareVersions, REVIEWED };
