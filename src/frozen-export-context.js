'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');

const frozenPresentation = new AsyncLocalStorage();

function withFrozenCodexPresentation(visit) {
  return frozenPresentation.run(true, visit);
}

function hasFrozenCodexPresentation() {
  return frozenPresentation.getStore() === true;
}

function comparePresentationText(left, right) {
  return left.localeCompare(right, hasFrozenCodexPresentation() ? 'en-US' : undefined);
}

module.exports = { withFrozenCodexPresentation, hasFrozenCodexPresentation, comparePresentationText };
