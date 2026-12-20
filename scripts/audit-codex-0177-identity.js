'use strict';

// Test presence without rewriting wire identities for comparison.
function nonblank(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function validRegistration(item, name) {
  return nonblank(item.server) && nonblank(item.tool) && nonblank(name);
}

// Optional stamps can contradict an owner, but do not establish one. Inspect
// the record and its attribution fields, never arbitrary tool arguments/results.
function compatibleThread(record, owner, detail) {
  if (!nonblank(owner)) return false;
  const p = record.payload;
  return [record, record.metadata, p, p.internal_chat_message_metadata_passthrough, detail]
    .every(part => (part?.thread_id == null || part.thread_id === owner)
      && (part?.threadId == null || part.threadId === owner));
}

// A sampling thread that agrees with the sole header identifies a response
// independently of history projection. With an embedded parent, verify the
// pinned reader's continuation boundary at EOF, including later ordinal gaps.
function responseOwnership(id) {
  let soleOwner = null, valid = false, start = 0, parent, disputedFrom = Infinity;
  function observe(record, line) {
    const header = record.type === 'session_meta', p = record.payload;
    if (line === 1) {
      valid = header && p.id === id && compatibleThread(record, id);
      if (valid) soleOwner = id;
      if (p.subagent_history_start_ordinal != null) {
        start = p.subagent_history_start_ordinal;
        parent = p.parent_thread_id;
        valid = valid && p.history_mode === 'paginated' && Number.isSafeInteger(start) && start >= 2
          && nonblank(parent) && parent !== id && p.forked_from_id === parent;
      }
    } else if (header) soleOwner = null;
    if (!valid) return;
    if (start && (record.ordinal !== line - 1
        || (line === 2 && (!header || p.id !== parent || !compatibleThread(record, parent))))) valid = false;
    if (header && line > start && (p.id !== id || !compatibleThread(record, id))) {
      disputedFrom = Math.min(disputedFrom, line);
    }
  }
  function ownerAt(line, kind) {
    if (kind === 'sampling' && soleOwner) return soleOwner;
    return valid && line > start && line < disputedFrom ? id : null;
  }
  return { observe, ownerAt };
}

module.exports = { nonblank, validRegistration, compatibleThread, responseOwnership };
