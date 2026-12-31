'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createReadingReturnReads } = require('../src/browser/reading-return');

for (const [panel, sibling] of [['analysis', 'fileSuggestions'], ['fileSuggestions', 'analysis']]) {
  for (const retryFirst of [true, false]) {
    test('return waits for ' + panel + ' retry ' + (retryFirst ? 'before' : 'after') + ' its sibling', async () => {
      const reads = createReadingReturnReads(() => 1);
      const other = Promise.withResolvers();
      const retry = Promise.withResolvers();
      const completion = reads.settle(1, {
        timeline: Promise.resolve(),
        [panel]: Promise.reject(new Error('initial failure')),
        [sibling]: other.promise,
      });
      assert.equal(reads.retry(panel, retry.promise), true);
      const [first, last] = retryFirst ? [retry, other] : [other, retry];
      first.resolve();
      // Flush promise reactions without using a race against elapsed time.
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(await Promise.race([completion, 'pending']), 'pending');
      last.resolve();
      assert.equal(await completion, true);
      assert.equal(reads.retry(panel, Promise.resolve()), false);
    });
  }
}

test('a second retry replaces a failed retry while the pi overview is outstanding', async () => {
  const reads = createReadingReturnReads(() => 3);
  const overview = Promise.withResolvers();
  const completion = reads.settle(3, {
    timeline: Promise.resolve(), analysis: Promise.reject(new Error('failed')), session: overview.promise,
  });
  const first = Promise.reject(new Error('still busy'));
  assert.equal(reads.retry('analysis', first), true);
  await assert.rejects(first, /still busy/);
  assert.equal(reads.retry('analysis', Promise.resolve()), true);
  assert.equal(reads.retry('fileSuggestions', Promise.resolve()), false);
  overview.reject(new Error('branch missing'));
  await assert.rejects(completion, { message: 'branch missing', readOwner: 'session' });
});

test('the latest failure keeps its owner and settles in read order', async () => {
  const reads = createReadingReturnReads(() => 5);
  const retry = Promise.withResolvers();
  const completion = reads.settle(5, {
    analysis: Promise.reject(new Error('replaced')), timeline: Promise.reject(new Error('page failed')),
  });
  reads.retry('analysis', retry.promise);
  retry.reject(Object.assign(new Error('denied'), { readOwner: 'source' }));
  await assert.rejects(completion, { message: 'denied', readOwner: 'source' });
  assert.equal(reads.retry('analysis', Promise.resolve()), false);
});

test('new navigation discards late failures even without another return', async () => {
  let navigation = 7;
  const reads = createReadingReturnReads(() => navigation);
  const files = Promise.withResolvers();
  const completion = reads.settle(navigation, { fileSuggestions: files.promise });
  navigation++;
  assert.equal(reads.retry('fileSuggestions', Promise.resolve()), false);
  files.reject(new Error('late denial'));
  assert.equal(await completion, false);
});

test('cleanup of a superseded return cannot clear the active return', async () => {
  let navigation = 1;
  const reads = createReadingReturnReads(() => navigation);
  const old = Promise.withResolvers();
  const fresh = Promise.withResolvers();
  const cancelled = reads.settle(navigation, { timeline: old.promise });
  const active = reads.settle(++navigation, { timeline: fresh.promise, analysis: Promise.reject(new Error('busy')) });
  old.reject(new DOMException('superseded', 'AbortError'));
  assert.equal(await cancelled, false);
  assert.equal(reads.retry('analysis', Promise.resolve()), true);
  fresh.resolve();
  assert.equal(await active, true);
});

test('a superseded attempt cannot delay the replacement or publish a late failure', async () => {
  const reads = createReadingReturnReads(() => 8);
  const abandoned = Promise.withResolvers();
  const completion = reads.settle(8, { analysis: abandoned.promise, timeline: Promise.resolve() });
  assert.equal(reads.retry('analysis', Promise.resolve()), true);
  assert.equal(await completion, true);
  abandoned.reject(new Error('already replaced'));
});

test('a retry queued in the same turn as the final success must still settle', async () => {
  const reads = createReadingReturnReads(() => 9);
  const completion = reads.settle(9, { analysis: Promise.resolve() });
  await Promise.resolve();
  assert.equal(reads.retry('analysis', Promise.reject(new Error('retry failed'))), true);
  await assert.rejects(completion, { message: 'retry failed', readOwner: 'analysis' });
});
