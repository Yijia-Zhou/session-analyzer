'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFoldPreferences } = require('../src/browser/fold-preferences');
const { portableStatePayload } = require('../src/shared/static-projection');

const first = { foldScope: 'a'.repeat(64) };
const second = { foldScope: 'b'.repeat(64) };
const legacy = 'sessionAnalyzer.overrides';
const key = legacy + '.v2.live.' + first.foldScope + '.' + Buffer.from('"s"').toString('base64url');

function preferences() {
  const saved = new Map();
  const storage = {
    getItem: name => saved.get(name) ?? null,
    setItem: (name, value) => Boolean(saved.set(name, value)),
    removeItem: name => saved.delete(name),
  };
  return { storage, saved, open: () => createFoldPreferences(storage) };
}

test('inactive and unidentified views cannot read or write a previous fold partition', () => {
  const { open, saved } = preferences();
  const folds = open();
  folds.activate(first);
  folds.set('s', 'e', 'summary');
  for (const state of [null, {}, { foldScope: '../invalid' }, { ...first, staticExport: {} }]) {
    folds.activate(state);
    assert.equal(folds.has('s'), false);
    assert.equal(folds.get('s', 'e'), '');
    assert.equal(folds.clear('s'), false);
    assert.equal(folds.set('s', 'e', 'hidden'), Boolean(state));
    assert.equal(folds.get('s', 'e'), state ? 'hidden' : '');
  }
  assert.deepEqual([...saved.keys()], [key]);
  folds.activate(first);
  assert.equal(folds.get('s', 'e'), 'summary');
});

test('tabs merge the latest fold choices and reset only the target Session', () => {
  const { open } = preferences();
  const a = open();
  const b = open();
  a.activate(first);
  b.activate(first);
  a.set('__proto__', 'constructor', 'expanded');
  b.set('__proto__', '__proto__', 'collapsed');
  a.set('__proto__', 'toString', 'summary');
  a.set('constructor', 'toString', 'summary');
  assert.equal(a.get('__proto__', '__proto__'), 'collapsed');
  assert.equal(b.get('__proto__', 'constructor'), 'expanded');
  assert.equal(b.clear('__proto__'), true);
  a.set('toString', '1', 'hidden');
  b.activate(first);
  assert.equal(b.has('__proto__'), false);
  assert.equal(b.get('constructor', 'toString'), 'summary');
  assert.equal(b.get('toString', '1'), 'hidden');
  assert.equal(b.get('toString', 'valueOf'), '');
});

test('malformed fold records cannot inject display states or erase other partitions', () => {
  const { open, saved } = preferences();
  const folds = open();
  folds.activate(second);
  folds.set('s', 'e', 'expanded');
  for (const invalid of ['{', '{"s":{"":"summary"}}']) {
    saved.set(key, invalid);
    folds.activate(first);
    assert.equal(folds.has('s'), false);
  }
  saved.set(key, '{"s":{"e":"wrong","valid":"summary"},"bad":[],"x":null}');
  folds.activate(first);
  assert.equal(folds.has('bad'), false);
  assert.equal(folds.get('s', 'e'), '');
  assert.equal(folds.get('s', 'valid'), 'summary');
  assert.equal(folds.set('s', '', 'expanded'), false);
  assert.equal(folds.set('', 'e', 'expanded'), false);
  assert.equal(folds.set('s', 'e', 'bogus'), false);
  folds.activate(second);
  assert.equal(folds.get('s', 'e'), 'expanded');
});

test('a failed write keeps edits in the tab and never discards an unarchived legacy map', () => {
  const { open, saved, storage } = preferences();
  saved.set(legacy, '{"s":{"x":"hidden"}}');
  saved.set(key, '{"s":{"e":"summary"}}');
  storage.setItem = () => false;
  const folds = open();
  folds.activate(first);
  assert.equal(folds.get('s', 'x'), '');
  folds.set('s', 'e', 'collapsed');
  folds.activate(second);
  assert.equal(folds.has('s'), false);
  folds.activate(first);
  assert.equal(folds.get('s', 'e'), 'collapsed');
  assert.equal(saved.get(legacy), '{"s":{"x":"hidden"}}');
  assert.equal(saved.get(key), '{"s":{"e":"summary"}}');
  assert.equal(saved.size, 2);
});

test('static exports omit the live scope and use their data version in a separate namespace', () => {
  const { open } = preferences();
  const folds = open();
  folds.activate(first);
  folds.set('s', 'e', 'collapsed');
  const site = portableStatePayload(first, { dataVersion: first.foldScope });
  assert.equal(Object.hasOwn(site, 'foldScope'), false);
  folds.activate(site);
  assert.equal(folds.has('s'), false);
  folds.set('s', 'e', 'expanded');
  folds.activate(first);
  assert.equal(folds.get('s', 'e'), 'collapsed');
  folds.activate(site);
  assert.equal(folds.get('s', 'e'), 'expanded');
});

test('a profile reset sees a Session edited by a different tab since activation', () => {
  const { open } = preferences();
  const a = open();
  const b = open();
  a.activate(first);
  b.activate(first);
  a.set('s', 'e', 'collapsed');
  assert.equal(b.clear('s'), true);
  a.activate(first);
  assert.equal(a.has('s'), false);
});

test('a legacy tab can recreate the global map without replacing its first backup', () => {
  const { open, saved } = preferences();
  const folds = open();
  const original = '{"s":{"e":"hidden"}}';
  saved.set(legacy, original);
  folds.activate(first);
  for (const replacement of [original, '{', '{']) {
    saved.set(legacy, replacement);
    folds.activate(second);
    assert.equal(folds.has('s'), false);
    assert.equal(saved.has(legacy), false);
  }
  assert.deepEqual([...saved], [[legacy + '.legacy', original], [legacy + '.legacy.2', '{']]);
});

test('interleaved tab writes and resets cannot overwrite a different Session', () => {
  const { open, storage } = preferences();
  const a = open();
  const b = open();
  a.activate(first);
  b.activate(first);
  const other = '雪.\u0000/\ud800';
  const set = storage.setItem;
  storage.setItem = (name, value) => {
    storage.setItem = set;
    b.set(other, 'e', 'expanded');
    return set(name, value);
  };
  a.set('s', 'e', 'summary');
  a.activate(first);
  assert.equal(a.get(other, 'e'), 'expanded');
  const remove = storage.removeItem;
  storage.removeItem = name => {
    b.set(other, 'e', 'collapsed');
    return remove(name);
  };
  a.clear('s');
  a.activate(first);
  assert.equal(a.has('s'), false);
  assert.equal(a.get(other, 'e'), 'collapsed');
});
