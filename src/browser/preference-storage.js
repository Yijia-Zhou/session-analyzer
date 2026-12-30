'use strict';

// Even looking up window.localStorage can throw in a restricted viewer.
// Keep a missing item (null) distinct from a failed read (undefined).
function getItem(key) {
  try { return localStorage.getItem(key); } catch { return undefined; }
}

function setItem(key, value) {
  try { localStorage.setItem(key, value); return true; } catch { return false; }
}

function removeItem(key) {
  try { localStorage.removeItem(key); return true; } catch { return false; }
}

module.exports = { getItem, setItem, removeItem };
