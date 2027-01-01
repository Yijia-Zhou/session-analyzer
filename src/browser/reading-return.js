'use strict';

// A reading return waits for the Timeline, its panels and sometimes the pi
// branch overview. Fetch cancellation and position restoration stay outside.
function createReadingReturnReads(currentNavigationId) {
  let pending = null;

  // Observe failures immediately, even if a retry supersedes the read.
  const observe = promise => promise.then(() => null, error => ({ error }));

  function retry(part, promise) {
    if (!pending || pending.navigationId !== currentNavigationId() || !Object.hasOwn(pending.reads, part)) return false;
    pending.reads = { ...pending.reads, [part]: observe(promise) };
    pending.changed();
    return true;
  }

  async function settle(navigationId, reads) {
    pending?.changed();
    const operation = { navigationId, reads: {} };
    for (const [part, promise] of Object.entries(reads)) operation.reads[part] = observe(promise);
    pending = operation;
    try {
      // A replacement can arrive while another panel is still loading. Wake
      // the waiter without depending on the abandoned request to finish.
      for (;;) {
        const batch = operation.reads;
        const changed = new Promise(resolve => { operation.changed = resolve; });
        const results = await Promise.race([Promise.all(Object.values(batch)), changed]);
        if (pending !== operation || navigationId !== currentNavigationId()) return false;
        if (batch !== operation.reads) continue;
        const failed = results.findIndex(Boolean);
        if (failed < 0) return true;
        const { error } = results[failed];
        error.readOwner ||= Object.keys(batch)[failed];
        throw error;
      }
    } finally {
      if (pending === operation) pending = null;
    }
  }

  return { retry, settle };
}

module.exports = { createReadingReturnReads };
