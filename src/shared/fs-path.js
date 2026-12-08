'use strict';

const path = require('node:path');

const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:[\\/]/u;
const WINDOWS_UNC_ROOT = /^[\\/]{2}[^\\/]+[\\/][^\\/]+/u;

function isAbsoluteRecordedPath(value) {
  if (typeof value !== 'string') return false;
  return value.startsWith('/') || WINDOWS_DRIVE_ROOT.test(value) || WINDOWS_UNC_ROOT.test(value);
}

function fsPathFlavor(input) {
  const text = String(input || '');
  if (WINDOWS_DRIVE_ROOT.test(text) || text.startsWith('\\\\')) return 'win32';
  if (text.startsWith('/')) return 'posix';
  return process.platform === 'win32' ? 'win32' : 'posix';
}

function fsPathApi(input) {
  return fsPathFlavor(input) === 'win32' ? path.win32 : path.posix;
}

function resolveFsPath(input) {
  const text = String(input || '');
  if (!text) return '';
  return fsPathApi(text).resolve(text);
}

function normalizeFsPath(input) {
  if (!input) return '';
  const resolved = resolveFsPath(input);
  return fsPathFlavor(input) === 'win32' ? resolved.toLowerCase() : resolved;
}

// Compare stored path evidence without borrowing the Analyzer process cwd or
// Windows current drive. Double-leading separators are treated as UNC.
function recordedPathIdentity(value) {
  if (typeof value !== 'string' || !value) return '';
  const api = /^[\\/]{2}/.test(value) ? path.win32 : fsPathApi(value);
  if (!api.isAbsolute(value)) return '';
  if (api === path.win32) {
    const { root } = api.parse(value);
    if (!WINDOWS_DRIVE_ROOT.test(root) && !WINDOWS_UNC_ROOT.test(root)) return '';
    return `windows:${api.resolve(value).toLowerCase()}`;
  }
  return `posix:${api.resolve(value)}`;
}

function sameRecordedPath(left, right) {
  const identity = recordedPathIdentity(left);
  return Boolean(identity) && identity === recordedPathIdentity(right);
}

function isPathInsideOrSame(child, parent) {
  if (!child || !parent || fsPathFlavor(child) !== fsPathFlavor(parent)) return false;
  const childPath = normalizeFsPath(child);
  const parentPath = normalizeFsPath(parent);
  const separator = fsPathApi(parent).sep;
  const boundary = parentPath.endsWith(separator) ? parentPath : `${parentPath}${separator}`;
  return childPath === parentPath || childPath.startsWith(boundary);
}

module.exports = {
  fsPathApi,
  fsPathFlavor,
  isAbsoluteRecordedPath,
  isPathInsideOrSame,
  normalizeFsPath,
  resolveFsPath,
  sameRecordedPath,
};
