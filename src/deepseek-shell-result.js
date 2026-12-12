'use strict';

// Bash and pwsh dropped the guidance line in 0.2.2-alpha.2. The handoff can be
// the only output, or follow the captured output on a line of its own.
const SHORT_BACKGROUND_HANDOFF = /(?:^|\n)\[still running after ([0-9.e+-]+)ms; moved to background job (bash|pwsh)-[a-f0-9]{16}\]$/;
const HISTORICAL_BACKGROUND_HANDOFF = /(?:^|\n)\[still running after \d+ms; moved to background job [^\]\r\n]+\]$/;
const HISTORICAL_BACKGROUND_GUIDANCE = '\nThe command keeps running in the background. You will be notified when it finishes; '
  + 'read newer output with job_output, stop it with job_kill.';

function isHistoricalBackgroundHandoff(text) {
  return text.endsWith(HISTORICAL_BACKGROUND_GUIDANCE)
    && HISTORICAL_BACKGROUND_HANDOFF.test(text.slice(0, -HISTORICAL_BACKGROUND_GUIDANCE.length));
}

function isShortBackgroundHandoff(name, text) {
  const handoff = SHORT_BACKGROUND_HANDOFF.exec(text);
  if (!handoff || handoff[2] !== name) return false;
  // The renderer interpolates its positive finite numeric wait into the marker.
  const timeout = Number(handoff[1]);
  return Number.isFinite(timeout) && timeout > 0 && String(timeout) === handoff[1];
}

// The short form is only admitted after the caller proves unique ownership.
function deepSeekShellResult(name, args, content, isError = false) {
  if (!['bash', 'pwsh'].includes(name) || !args || typeof args.command !== 'string'
      || !Array.isArray(content) || content.length !== 1
      || content[0]?.type !== 'text' || typeof content[0].text !== 'string' || isError) return null;
  const text = content[0].text;
  if (args.run_in_background === true || isHistoricalBackgroundHandoff(text)) return { status: 'incomplete' };
  if (isShortBackgroundHandoff(name, text)) return { status: 'incomplete', shortHandoff: true };

  // Only the terminal suffix is the renderer's status grammar. Never scan
  // arbitrary body text or trim away a newline that changes its meaning.
  let body = text;
  let status = text ? 'success' : 'completed';
  let exitCode;
  const exit = /\n\[exit code: (-?\d+)\]$/.exec(body);
  const signal = /\n\[killed by signal: [^\]\n]+\]$/.exec(body);
  if (exit) {
    const code = Number(exit[1]);
    if (!Number.isSafeInteger(code) || String(code) !== exit[1]) return { status: 'completed' };
    exitCode = code;
    status = code === 0 ? 'success' : 'failed';
    body = body.slice(0, exit.index);
  } else if (signal) {
    status = 'failed';
    body = body.slice(0, signal.index);
  } else if (/\n\[exit code: [^\]\n]+\]$/.test(body)) {
    status = 'completed';
    body = body.slice(0, body.lastIndexOf('\n'));
  }
  const stopped = /\n\[stopped: [^\]\n]+\]$/.exec(body);
  if (stopped) { status = 'interrupted'; body = body.slice(0, stopped.index); }
  // A command can trap termination and exit zero after its timeout.
  if (/\n\[timed out after \d+ms\]$/.test(body) && !stopped) status = 'failed';
  return { status, ...(exitCode !== undefined ? { exitCode } : {}) };
}

module.exports = { deepSeekShellResult };
