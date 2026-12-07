'use strict';

const { isDiskStore } = require('./project-query-disk');
const { queryForIndex } = require('./source-adapters');

function projectSearchTextMode(index) {
  return isDiskStore(index.projectQueryStore) ? 'stream' : 'direct';
}

function snapshotStaticQuery(index, session, options) {
  return queryForIndex(index).snapshotStaticTimeline(index, session, options);
}

module.exports = { projectSearchTextMode, snapshotStaticQuery };
