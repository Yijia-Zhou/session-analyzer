'use strict';

const { setImmediate: yieldToEventLoop } = require('node:timers/promises');
const stream = require('./shared/search-text-stream');

function createSearchWorkBudget() {
  return stream.createSearchWorkBudget({ yieldToEventLoop, byteLength: Buffer.byteLength });
}

function searchTextParts(previewParts, searchParts, query, signal, budget = createSearchWorkBudget()) {
  return stream.searchTextParts(previewParts, searchParts, query, signal, budget);
}

module.exports = { createSearchWorkBudget, searchTextParts };
