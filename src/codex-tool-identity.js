'use strict';

const { projectDeclaredCodeModeCalls } = require('./codex-code-mode-declared');
const { isAgentCoordinationTool } = require('./shared/agent-coordination');
const { isDeclaredCodeModeTool } = require('./shared/code-mode-tools');

// rust-v0.177.4 registry.rs, spec_plan.rs, history/src/lib.rs. A declaration
// can lose to a trusted registration. It blocks a name-only inference but
// never establishes execution, ownership of a result or a successful call.
const coordinationScopes = new Set(['multi_agent', 'multi_agent_v1', 'collaboration', 'agents']);
const reserved = new Set(['exec_command', 'shell_command']);
const nativeFunctions = new Set(['create_goal', 'get_goal', 'update_goal', 'request_user_input', 'update_plan',
  'write_stdin', 'view_image', 'image_generation', 'js_repl_reset', 'wait', 'TaskCreate', 'TaskUpdate']);
const extensions = new Set(['image_gen.imagegen', 'image_gen.image_gen', 'clock.sleep', 'web.run']);
// rust-v0.177.4 ext/goal/src/tool.rs and core/src/tools/handlers/request_user_input.rs.
// These exact function slots still participate in the catalog and lifecycle checks.
const qualifiedFunctions = new Set(['goals.create_goal', 'goals.get_goal', 'goals.update_goal',
  'message_user.request_user_input']);

function qualifiedNativeFunction(raw) {
  const p = raw.parsed.payload;
  return raw.payloadType === 'function_call' && typeof p.namespace === 'string'
    && typeof p.name === 'string' && p.name === raw.toolName && qualifiedFunctions.has(p.namespace + '.' + p.name);
}

function scopeOf(namespace) {
  return namespace == null || namespace === '' || namespace === 'functions' ? 'functions' : namespace;
}

function displayName(namespace, name) {
  const scope = scopeOf(namespace);
  return (typeof scope === 'string' && scope.length <= 128 && /^[a-zA-Z0-9_-]+$/.test(scope) ? scope : '?') + '.' + name;
}

function nativeNamesake(name) {
  return nativeFunctions.has(name) || reserved.has(name) || name === 'stop_agent'
    || name === 'apply_patch' || name === 'js_repl' || isAgentCoordinationTool(name);
}

function catalogNames(tools) {
  if (!Array.isArray(tools)) return null;
  const names = new Set();
  function record(namespace, name) {
    names.add(displayName(namespace, name));
    // tools/src/code_mode.rs and code-mode-protocol/src/description.rs.
    // Nested identifiers flatten the namespace, then replace non-JS characters.
    const scope = scopeOf(namespace);
    if (typeof scope !== 'string') return;
    const separator = scope.endsWith('_') || name.startsWith('_') ? '' : '__';
    const key = scope === 'functions' ? name : scope + separator + name;
    names.add('nested:' + key.replace(/^[^a-zA-Z_$]|[^a-zA-Z0-9_$]/gu, '_'));
  }
  for (const spec of tools) {
    if (!spec || typeof spec.name !== 'string' || !spec.name) return null;
    if (spec.type === 'namespace' || Array.isArray(spec.tools)) {
      if (!Array.isArray(spec.tools)) return null;
      for (const tool of spec.tools) {
        if (typeof tool?.name !== 'string' || !tool.name) return null;
        record(spec.name, tool.name);
      }
    } else {
      record(spec.namespace, spec.name);
    }
  }
  return names;
}

// An embedded header cannot establish where the copied prefix ends. Until
// verified replay, declarations on either side can rule out a short-name
// inference, but cannot prove execution. Retain only recognized namesakes
// and script identifiers, not a growing union of arbitrary catalogs.
class UnverifiedCatalog extends Set {
  // C can copy B's header, then A's, then a snapshot written by B.
  // Match only thread IDs already seen in this physical history.
  threads = new Set();

  include(names) {
    for (const key of names || []) {
      if (key.startsWith('nested:')) {
        if (isDeclaredCodeModeTool(key.slice(7))) this.add(key);
        continue;
      }
      const dot = key.indexOf('.');
      const scope = key.slice(0, dot), tool = key.slice(dot + 1);
      if ((scope === 'functions' || coordinationScopes.has(scope))
          && tool.trim() === tool && nativeNamesake(tool)) this.add(key);
    }
  }
}

// Capture the decision at the request. A verified replay omits copied
// headers so normal replacements and clears apply to the continuation.
function catalogCursor() {
  let names, thread;
  return raw => {
    const p = raw.parsed?.payload;
    if (raw.recordType === 'session_meta') {
      thread = p?.id;
      if (thread && thread === raw.sessionId && !(names instanceof UnverifiedCatalog)) {
        names = catalogNames(p.dynamic_tools);
      } else {
        if (!(names instanceof UnverifiedCatalog)) {
          const conflicts = new UnverifiedCatalog();
          conflicts.include(names);
          names = conflicts;
        }
        if (typeof thread === 'string' && thread.trim()) names.threads.add(thread);
        names.include(catalogNames(p?.dynamic_tools));
      }
    } else {
      const snapshot = raw.recordType === 'dynamic_tools_updated' ? p
        : raw.recordType === 'compacted' ? p?.resume_metadata?.dynamic_tools : null;
      if (snapshot?.thread_id && names instanceof UnverifiedCatalog) {
        if (snapshot.thread_id === raw.sessionId || names.threads.has(snapshot.thread_id)) {
          names.include(catalogNames(snapshot.tools));
        }
      } else if (thread && thread === raw.sessionId && snapshot?.thread_id === thread) {
        names = catalogNames(snapshot.tools) ?? names;
      }
    }
    return names instanceof UnverifiedCatalog || (thread && thread === raw.sessionId) ? names : undefined;
  };
}

function requiresGenericCall(raw, catalog, dynamicCandidate, verifiedQuestion = false) {
  const p = raw.parsed.payload;
  const name = raw.toolName;
  const scope = scopeOf(p.namespace);
  const fn = raw.payloadType === 'function_call';
  if (!name) return false;
  const qualified = displayName(scope, name);
  if (scope !== 'functions') {
    if (fn && extensions.has(qualified)) return false;
    if ((catalog === undefined || catalog instanceof UnverifiedCatalog) && qualifiedNativeFunction(raw)) return true;
    const coordination = coordinationScopes.has(scope)
      && (isAgentCoordinationTool(name) || ['stop_agent', 'resume_agent', 'wait'].includes(name));
    if (!fn || (!coordination && !qualifiedNativeFunction(raw))) return true;
  }
  if (!nativeNamesake(name)) return false;
  if (!fn) return name !== 'apply_patch' && name !== 'js_repl';
  if (p.name !== name || name.trim() !== name) return true;
  if (scope === 'functions' && reserved.has(name)) return false;
  return Boolean(dynamicCandidate || (catalog?.has(qualified) && !verifiedQuestion));
}

// The restricted projection is not a runtime registry. Preserve the whole
// source instead of inferring native actions from a disputed nested short name.
function ambiguousScript(raw, catalog) {
  if (!catalog?.size || raw.payloadType !== 'custom_tool_call' || raw.toolName !== 'exec'
      || scopeOf(raw.parsed.payload.namespace) !== 'functions') return false;
  const projection = projectDeclaredCodeModeCalls(raw.parsed.payload.input);
  return projection.supported && projection.calls.some(call => catalog.has('nested:' + call.toolName));
}

function genericToolEvent(event) {
  return event?.kind === 'other_tool_call' && ['dynamic_tool_call', 'unresolved_tool_call'].includes(event.subtype);
}

module.exports = { genericToolEvent, ambiguousScript, catalogNames, catalogCursor, displayName, nativeNamesake,
  qualifiedNativeFunction, requiresGenericCall };
