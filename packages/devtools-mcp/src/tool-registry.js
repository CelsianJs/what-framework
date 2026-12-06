/**
 * The single source of truth for what tools this MCP server actually exposes,
 * derived from registration by wrapping `server.tool` once before the three
 * register* functions run.
 *
 * The client already has the full list from tools/list, so no tool resends it.
 * What the registry answers is the one thing tools/list cannot: which tools can
 * answer with no browser attached.
 */

const registered = [];

// Tools that answer with no browser attached. Everything else needs a live page
// on the bridge, which is a stronger requirement than "the dev server is up" and
// is the single most common reason an agent's first call comes back empty.
export const OFFLINE_TOOLS = new Set([
  'what_connection_status',
  'what_lint',
  'what_scaffold',
  'what_fix',
  'what_docs',
]);

// MCP tool annotations: a client may run read-only tools without asking, in
// parallel, and ask before the ones that change the page. "Read-only" means
// the app is left as it was; what_snapshot's saved baseline lives in this
// server. Every tool talks only to this machine (openWorldHint false).
const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
export const TOOL_ANNOTATIONS = {
  what_connection_status: { title: 'Connection and app overview', ...READ },
  what_signals: { title: 'Signals', ...READ },
  what_effects: { title: 'Effects and computeds', ...READ },
  what_components: { title: 'Components', ...READ },
  what_snapshot: { title: 'Snapshot and diff', ...READ },
  what_errors: { title: 'Diagnostics and errors', ...READ },
  what_events: { title: 'Events since a cursor', ...READ },
  what_cache: { title: 'Query cache', ...READ },
  what_set_signal: { title: 'Set a signal', ...WRITE, idempotentHint: true },
  what_invalidate_cache: { title: 'Invalidate query cache', ...WRITE, idempotentHint: true },
  what_dependency_graph: { title: 'Dependency graph', ...READ },
  what_eval: { title: 'Evaluate in the page', readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  what_dom_inspect: { title: 'Component DOM', ...READ },
  what_route: { title: 'Current route', ...READ },
  what_diagnose: { title: 'Health check', ...READ },
  what_navigate: { title: 'Navigate', ...WRITE, idempotentHint: false },
  what_explain: { title: 'Explain a component', ...READ },
  what_why: { title: 'Why it ran', ...READ },
  what_signal_trace: { title: 'Signal write history', ...READ },
  what_look: { title: 'Component layout and styles', ...READ },
  what_page_map: { title: 'Page map', ...READ },
  what_screenshot: { title: 'Component screenshot', ...READ },
  what_lint: { title: 'Lint and compile code', ...READ, idempotentHint: true },
  what_scaffold: { title: 'Scaffold code', ...READ, idempotentHint: true },
  what_docs: { title: 'Docs and API lookup', ...READ, idempotentHint: true },
  what_fix: { title: 'Fix for an error code', ...READ, idempotentHint: true },
};

/**
 * Wrap `server.tool` so every registration is recorded and carries its
 * annotations. Call once, before any register* function runs. Idempotent.
 */
export function instrumentServer(server) {
  if (server.__whatToolRegistryInstalled) return server;
  const original = server.tool.bind(server);
  server.tool = (name, description, ...rest) => {
    registered.push({ name, desc: description });
    // tool(name, description, schema, handler) gains its annotations:
    // tool(name, description, schema, annotations, handler).
    if (rest.length === 2 && Object.hasOwn(TOOL_ANNOTATIONS, name)) rest.splice(1, 0, TOOL_ANNOTATIONS[name]);
    return original(name, description, ...rest);
  };
  server.__whatToolRegistryInstalled = true;
  return server;
}

/** Every tool registered so far, in registration order. */
export function getRegisteredTools() {
  return registered.map((t) => ({ ...t }));
}

/**
 * Split the catalogue by what can answer right now. An agent that learns this
 * by calling and failing pays a turn per tool.
 */
export function describeToolAvailability(connected) {
  const all = getRegisteredTools();
  const offline = all.filter((t) => OFFLINE_TOOLS.has(t.name));
  const needsBrowser = all.filter((t) => !OFFLINE_TOOLS.has(t.name));
  return {
    total: all.length,
    available: connected ? all : offline,
    requiresBrowser: connected ? [] : needsBrowser,
  };
}

/** Test hook: drop the recorded registrations. @internal */
export function __resetToolRegistry() {
  registered.length = 0;
}
