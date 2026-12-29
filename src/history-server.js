'use strict';

const http = require('node:http');
const { validateGroups } = require('./history-search-groups');
const { publicSourceError } = require('./source-access');

const OPERATIONS = new Set(['status', 'observe', 'search', 'context', 'read', 'open']);
const MAX_BODY_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const STRING_FIELDS = new Set(['contextRef', 'cursor', 'query', 'order', 'session', 'callerSessionId', 'layer', 'kind', 'status', 'tool', 'file', 'retrievalArtifacts', 'presentation', 'view', 'textFormat', 'mode', 'from', 'to']);
const ARRAY_FIELDS = new Set(['queries', 'exclude', 'refs', 'parts']);
const NUMBER_FIELDS = new Set(['limit', 'maxBytes', 'maxFiles', 'offset', 'endOffset', 'rawOffset', 'length']);
const OBSERVE_FIELDS = new Set(['callerSessionId', 'maxFiles', 'limit', 'maxBytes', 'presentation', 'contextRef']);

// Errors that History words for its clients. Any other error can carry a file
// path or record content, so a response never repeats its code or message.
const PUBLIC_ERROR_CODES = new Set([
  'AMBIGUOUS_REFERENCE', 'AMBIGUOUS_SOURCE', 'BODY_TOO_LARGE', 'CONTENT_TYPE_REQUIRED', 'CONTEXT_EXPIRED',
  'CONTEXT_REQUIRED', 'CONTINUATION_TOO_LARGE', 'HANDLE_LIMIT_REACHED', 'HIT_OFFSET_UNAVAILABLE',
  'INDEX_REVISION_RETIRED', 'INVALID_ARGUMENT', 'INVALID_CURSOR', 'INVALID_INPUT', 'INVALID_JSON',
  'INVALID_LOCATOR', 'INVALID_OPERATION', 'INVALID_REFERENCE', 'LOCAL_CLIENT_REQUIRED', 'METHOD_NOT_ALLOWED',
  'NOT_FOUND', 'OUTPUT_BUDGET_TOO_SMALL', 'REFERENCE_SCOPE_MISMATCH', 'REQUEST_ABORTED', 'RESPONSE_TOO_LARGE',
  'STALE_REFERENCE', 'UNKNOWN_SESSION', 'UNKNOWN_SOURCE', 'UNSUPPORTED_LOCATOR', 'UNSUPPORTED_SOURCE',
  'VIEWER_START_FAILED',
]);

function historyError(code, message, statusCode = 400) {
  return Object.assign(new Error(message), { code, statusCode });
}

// What a response may say about a failed request, or null for an internal failure.
function publicHistoryError(error) {
  if (!PUBLIC_ERROR_CODES.has(error?.code)) return publicSourceError(error);
  const { code, message, statusCode = 400, sessionFallback } = error;
  return { code, message, statusCode, sessionFallback };
}

function validateHistoryInput(input, operation) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw historyError('INVALID_INPUT', 'Input must be a JSON object.');
  for (const [key, value] of Object.entries(input)) {
    if (operation === 'observe' && !OBSERVE_FIELDS.has(key)) {
      throw historyError('INVALID_ARGUMENT', `observe does not accept ${key}. Remove retrieval and cursor options; use callerSessionId, maxFiles, limit, maxBytes, presentation or contextRef. Each explicit observe starts a new metadata-only scan, without cursor continuation.`);
    }
    if (operation && operation !== 'observe' && ['callerSessionId', 'maxFiles'].includes(key)) {
      throw historyError('INVALID_ARGUMENT', `${key} is only accepted by observe. Remove it from ${operation}; run observe explicitly when a source check is needed.`);
    }
    if (key === 'aroundHit') {
      if (!value || typeof value !== 'object' || Array.isArray(value)
          || Object.keys(value).some((field) => !['before', 'after'].includes(field))
          || ![value.before, value.after].every((n) => Number.isSafeInteger(n) && n >= 0)
          || value.before + value.after + 1 > 100000) {
        throw historyError('INVALID_INPUT', 'aroundHit requires non-negative before/after counts totaling at most 99999 UTF-16 code units.');
      }
    } else if (key === 'groups') {
      validateGroups(value);
      for (const { id, ...query } of value) validateHistoryInput(query);
    } else if (key === 'source') {
      if (!value || typeof value !== 'object' || Array.isArray(value)
          || Object.keys(value).some((field) => !['sourceRef', 'sourcePath', 'locator', 'logicalOffset', 'rawRef'].includes(field))
          || (value.logicalOffset !== undefined && (!Number.isSafeInteger(value.logicalOffset) || value.logicalOffset < 0))
          || (value.sourceRef === undefined) === (value.sourcePath === undefined)
          || [value.sourceRef, value.sourcePath, value.rawRef].some((s) => s !== undefined && (typeof s !== 'string' || !s.trim() || s.length > 8192))
          || !value.locator || typeof value.locator !== 'object' || Array.isArray(value.locator)
          || Object.keys(value.locator).some((field) => !['type', 'line'].includes(field))
          || value.locator.type !== 'jsonl-line' || !Number.isSafeInteger(value.locator.line) || value.locator.line < 1) {
        throw historyError('INVALID_INPUT', 'source requires sourceRef or sourcePath and a positive 1-based jsonl-line locator; rawRef, if supplied, must be a reference string.');
      }
    } else if (STRING_FIELDS.has(key)) {
      if (typeof value !== 'string' || !value.trim() || value.length > 65536) throw historyError('INVALID_INPUT', `${key} must be a non-empty string of at most 65536 characters.`);
    } else if (ARRAY_FIELDS.has(key)) {
      if (!Array.isArray(value) || value.length > 100 || value.some((item) => typeof item !== 'string' || !item.trim() || item.length > 65536)) throw historyError('INVALID_INPUT', `${key} must contain at most 100 non-empty strings.`);
    } else if (NUMBER_FIELDS.has(key)) {
      if (!Number.isSafeInteger(value) || value < 0) throw historyError('INVALID_INPUT', `${key} must be a non-negative safe integer.`);
    } else {
      throw historyError('INVALID_INPUT', `Unknown input field: ${key}.`);
    }
  }
  return input;
}

function errorEnvelope(operation, error) {
  return {
    producer: 'session-analyzer', operation: `history.${operation || 'unknown'}`, schemaVersion: 1,
    ...(operation === 'open' ? { targetVerified: false, viewerReady: false, browserOpenRequested: false } : {}),
    ...(operation === 'open' && error?.code === 'INVALID_REFERENCE' && error.sessionFallback
      ? { sessionFallback: error.sessionFallback } : {}),
    error: { code: error?.code || 'INTERNAL_ERROR', message: error?.code ? error.message : 'History request failed.',
      ...(error?.reason ? { reason: error.reason } : {}) },
  };
}

function sendJson(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const cleanup = () => { req.removeListener('data', onData); req.removeListener('end', onEnd); req.removeListener('error', onError); req.removeListener('aborted', onAborted); };
    const fail = (error) => { cleanup(); reject(error); };
    const onError = () => fail(historyError('REQUEST_ABORTED', 'Request body could not be read.'));
    const onAborted = () => fail(historyError('REQUEST_ABORTED', 'Request was aborted.'));
    const onData = (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { fail(historyError('BODY_TOO_LARGE', `Request exceeds ${MAX_BODY_BYTES} bytes.`, 413)); req.resume(); }
      else chunks.push(chunk);
    };
    const onEnd = () => {
      cleanup();
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(historyError('INVALID_JSON', 'Request must contain valid JSON.')); }
    };
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    req.once('aborted', onAborted);
  });
}

function createHistoryServer(service) {
  let viewerPending;
  let shuttingDown = false;
  async function ensureViewer() {
    if (shuttingDown) throw historyError('CONTEXT_EXPIRED', 'The retrieval service is closing.');
    if (!viewerPending) {
      viewerPending = (async () => {
        const viewer = service.createViewerServer();
        try {
          await new Promise((resolve, reject) => {
            viewer.once('error', reject);
            viewer.listen(0, '127.0.0.1', () => { viewer.removeListener('error', reject); resolve(); });
          });
          return viewer;
        } catch (error) {
          viewer.close();
          throw historyError('VIEWER_START_FAILED', 'The evidence viewer could not start.', 503);
        }
      })();
      viewerPending.catch(() => { viewerPending = undefined; });
    }
    return viewerPending;
  }
  const server = http.createServer(async (req, res) => {
    const match = /^\/api\/history\/(status|observe|search|context|read|open)$/.exec(req.url);
    const operation = match?.[1];
    try {
      if (req.headers.origin || req.headers.host !== `127.0.0.1:${server.address().port}`) throw historyError('LOCAL_CLIENT_REQUIRED', 'Use a local non-browser client at 127.0.0.1.', 403);
      if (!operation) throw historyError('NOT_FOUND', 'Unknown history endpoint.', 404);
      if (req.method !== 'POST') throw historyError('METHOD_NOT_ALLOWED', 'Use POST with a JSON object.', 405);
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw historyError('CONTENT_TYPE_REQUIRED', 'Content-Type must be application/json.', 415);
      if (Number(req.headers['content-length']) > MAX_BODY_BYTES) throw historyError('BODY_TOO_LARGE', `Request exceeds ${MAX_BODY_BYTES} bytes.`, 413);
      const input = validateHistoryInput(await readBody(req), operation);
      const result = await service.execute(operation, input);
      if (operation === 'open') {
        let viewer;
        try { viewer = await ensureViewer(); } catch (error) {
          result.viewerReady = false;
          result.browserOpenRequested = false;
          result.error = { code: error.code || 'VIEWER_START_FAILED', message: 'The target is verified, but the evidence viewer could not start.' };
          sendJson(res, 503, result);
          return;
        }
        result.url = `http://127.0.0.1:${viewer.address().port}/#ref=${encodeURIComponent(result.evidenceRef)}`;
        result.viewerReady = true;
        result.browserOpenRequested = false;
      }
      if (Buffer.byteLength(JSON.stringify(result)) > MAX_RESPONSE_BYTES) throw historyError('RESPONSE_TOO_LARGE', 'Reduce maxBytes or the number of references.', 413);
      sendJson(res, 200, result);
    } catch (error) {
      const shown = publicHistoryError(error);
      if (shown?.retryAfterSeconds && !res.headersSent) res.setHeader('retry-after', String(shown.retryAfterSeconds));
      sendJson(res, shown?.statusCode || 500, errorEnvelope(operation, shown));
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 1000;
  server.setTimeout(120000, (socket) => socket.destroy());
  let viewerClose;
  server.closeViewer = () => {
    shuttingDown = true;
    viewerClose ||= (async () => {
      const viewer = await viewerPending?.catch(() => null);
      if (!viewer) return;
      await new Promise((resolve) => { viewer.close(resolve); viewer.closeAllConnections(); });
    })();
    return viewerClose;
  };
  server.once('close', () => { server.closeViewer().catch(() => {}); });
  return server;
}

async function startHistoryServer(options, createService) {
  const factory = createService || require('./history-service').createHistoryService;
  const service = await factory(options);
  const server = createHistoryServer(service);
  let closePromise;
  const closeService = () => { closePromise ||= server.closeViewer().then(() => service.close()); return closePromise; };
  server.once('close', () => { closeService().catch(() => {}); });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port ?? 17891, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
    });
  } catch (error) { await closeService(); throw error; }
  return { server, service, endpoint: `http://127.0.0.1:${server.address().port}`, async close() { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); await closeService(); } };
}

module.exports = { OPERATIONS, MAX_BODY_BYTES, MAX_RESPONSE_BYTES, PUBLIC_ERROR_CODES, historyError, publicHistoryError, errorEnvelope, validateHistoryInput, createHistoryServer, startHistoryServer };
