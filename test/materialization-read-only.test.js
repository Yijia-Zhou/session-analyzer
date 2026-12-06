'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { checkUnchanged } = require('./helpers/materialization-read-only');

function fixture() {
  const shared = { title: 'test', nested: { status: 'completed' } };
  return {
    session: shared,
    array: [shared, { title: 'second' }],
    map: new Map([['first', shared]]),
    set: new Set([shared]),
    buffer: Buffer.from([3, 5]),
    typed: new Uint32Array([100, 200]),
  };
}

test('test-only materialization guard detects writes and replacement of shared references', () => {
  for (const [name, write] of [
    ['title', (graph) => { graph.session.title = 'edited'; }],
    ['array order', (graph) => graph.array.reverse()],
    ['Map entry', (graph) => graph.map.set('extra', graph.session)],
    ['Set member', (graph) => graph.set.clear()],
    ['nested field', (graph) => { graph.map.get('first').nested.status = 'failed'; }],
    ['alias', (graph) => { graph.array[0] = structuredClone(graph.session); }],
    ['Buffer byte', (graph) => { graph.buffer[0] += 1; }],
    ['TypedArray element', (graph) => { graph.typed[1] += 1; }],
  ]) {
    const graph = fixture();
    const check = checkUnchanged(graph, name);
    check();
    write(graph);
    assert.throws(check, /mutated its inputs/, name);
  }
});

test('test-only materialization guard checks callbacks that throw or leave an unreadable graph', () => {
  const graph = fixture();
  const check = checkUnchanged(graph, 'Rejecting callback');
  assert.throws(() => {
    try {
      graph.session.title = 'edited before throwing';
      throw new Error('rejected');
    } finally {
      check();
    }
  }, /Rejecting callback mutated its inputs/);
  const readable = fixture();
  const verify = checkUnchanged(readable, 'Unreadable input');
  const { proxy, revoke } = Proxy.revocable({}, {});
  readable.session.nested = proxy;
  revoke();
  assert.throws(verify, TypeError);
});
