'use strict';

// Keep alternate readback data alongside the structured Detail, outside its
// validated wire schema. Viewer responses and export shards still carry HTML.
const readbacks = new WeakMap();
const NO_FINAL_NEWLINE = '\\ No newline at end of file';

function setDetailReadback(value, readback) {
  readbacks.set(value, readback);
  return value;
}

function detailReadback(value) {
  return readbacks.get(value);
}

function copyDetailReadback(value, copy) {
  const readback = detailReadback(value);
  return readback ? setDetailReadback(copy, readback) : copy;
}

module.exports = { setDetailReadback, detailReadback, copyDetailReadback, NO_FINAL_NEWLINE };
