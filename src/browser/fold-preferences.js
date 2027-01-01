'use strict';

const { normalizeOverrides, DISPLAY_STATES } = require('../shared/folding');

const LEGACY_KEY = 'sessionAnalyzer.overrides';

function foldKey(state) {
  const id = state.staticExport ? state.staticExport.dataVersion : state.foldScope;
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return '';
  return LEGACY_KEY + '.v2.' + (state.staticExport ? 'static.' : 'live.') + id;
}

// The old map has no project provenance. Keep a byte-for-byte backup, but
// remove it from the key that an older reader would apply to every project.
function retireLegacyOverrides(storage) {
  const legacy = storage.getItem(LEGACY_KEY);
  if (legacy == null) return;
  // An older tab can recreate the original key after migration.
  for (let i = 1; ; i++) {
    const backup = LEGACY_KEY + '.legacy' + (i === 1 ? '' : '.' + i);
    const saved = storage.getItem(backup);
    if (saved === undefined) return;
    if (saved !== null && saved !== legacy) continue;
    if (saved === null && !storage.setItem(backup, legacy)) return;
    if (storage.getItem(backup) === legacy && storage.getItem(LEGACY_KEY) === legacy) {
      storage.removeItem(LEGACY_KEY);
    }
    return;
  }
}

// One storage item per Session keeps a reset independent of even simultaneous
// writes to other Sessions. JSON escapes unpaired surrogates before UTF-8.
function sessionKey(scope, id) {
  let bytes = '';
  for (const byte of new TextEncoder().encode(JSON.stringify(id))) bytes += String.fromCharCode(byte);
  return scope + '.' + btoa(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeOverrides(raw, sessionId) {
  try {
    return normalizeOverrides(JSON.parse(raw))[sessionId] || null;
  } catch {
    return null;
  }
}

function createFoldPreferences(storage) {
  const memory = new Map();
  const sessions = new Map();
  let scope = null;

  function activate(state) {
    sessions.clear();
    scope = state ? foldKey(state) : null;
    if (state) retireLegacyOverrides(storage);
  }

  function session(id) {
    if (scope === null || typeof id !== 'string' || !id) return null;
    if (!sessions.has(id)) {
      const key = scope && sessionKey(scope, id);
      const events = !key || memory.has(key) ? memory.get(key) : decodeOverrides(storage.getItem(key), id);
      sessions.set(id, { key, events });
    }
    return sessions.get(id);
  }

  function save(record, id, events) {
    record.events = events;
    const { key } = record;
    if (!key) return;
    const saved = events
      ? !memory.has(key) && storage.setItem(key, JSON.stringify({ [id]: events }))
      : storage.removeItem(key);
    if (saved) memory.delete(key);
    else memory.set(key, events);
  }

  return {
    activate,
    get: (id, eventId) => session(id)?.events?.[eventId] || '',
    has: id => Boolean(session(id)?.events),
    set(id, eventId, display) {
      const record = session(id);
      if (!record || typeof eventId !== 'string' || !eventId || !DISPLAY_STATES.includes(display)) return false;
      // Pick up edits already made in another tab before changing one Event.
      const { key } = record;
      if (key && !memory.has(key)) {
        const raw = storage.getItem(key);
        if (raw === undefined) memory.set(key, record.events);
        else record.events = decodeOverrides(raw, id);
      }
      const events = record.events || Object.create(null);
      events[eventId] = display;
      save(record, id, events);
      return true;
    },
    clear(id) {
      const record = session(id);
      if (!record) return false;
      if (!record.events && (!record.key || !storage.getItem(record.key))) return false;
      save(record, id, null);
      return true;
    },
  };
}

module.exports = { createFoldPreferences };
