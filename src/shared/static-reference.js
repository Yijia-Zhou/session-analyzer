'use strict';

const layers = new Set(['main', 'protocol', 'raw']);

function sourceFile(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f]/.test(value)) return '';
  const file = value.replace(/\\/g, '/');
  const parts = file.split('/');
  const first = parts[0] === '..' && parts[1] === 'archived_sessions' ? 2 : 0;
  if (/^[A-Za-z]:/.test(file) || parts.length <= first
      || parts.slice(first).some((part) => !part || part === '.' || part === '..')) return '';
  return file;
}

function encode(value) {
  let binary = '';
  for (const byte of new TextEncoder().encode(JSON.stringify(value))) binary += String.fromCharCode(byte);
  return `sf1.${btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
}

function staticReferenceFromEvent(sessionId, event) {
  if (typeof sessionId !== 'string' || !sessionId || !layers.has(event?.layer)) return '';
  const anchor = event.sourceLocator?.type === 'jsonl_line' ? event.sourceLocator : event.source;
  const file = sourceFile(anchor?.file);
  const line = anchor?.line;
  if (!file || !Number.isSafeInteger(line) || line < 1) return '';
  return encode([sessionId, event.layer, file, line]);
}

function decodeStaticReference(reference) {
  if (typeof reference !== 'string' || reference.length > 8192 || !/^sf1\.[A-Za-z0-9_-]+$/.test(reference)) return null;
  try {
    const binary = atob(reference.slice(4).replace(/-/g, '+').replace(/_/g, '/'));
    const tuple = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, (character) => character.charCodeAt(0))));
    if (!Array.isArray(tuple) || tuple.length !== 4) return null;
    const [sessionId, layer, file, line] = tuple;
    if (typeof sessionId !== 'string' || !sessionId || !layers.has(layer) || !sourceFile(file)
        || !Number.isSafeInteger(line) || line < 1
        || encode(tuple) !== reference) return null;
    return { sessionId, layer, file, line };
  } catch {
    return null;
  }
}

function decodeLegacySessionKey(reference) {
  return /^er2\.[A-Za-z0-9_-]{22}\.([A-Za-z0-9_-]{22})\.[A-Za-z0-9_-]{22}\.(?:main|protocol|raw)\./
    .exec(String(reference || ''))?.[1] || '';
}

module.exports = { decodeLegacySessionKey, decodeStaticReference, sourceFile, staticReferenceFromEvent };
