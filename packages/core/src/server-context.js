// What Framework - Render-scoped server context (SSR keystone).
//
// Holds per-render SSR state that must NOT leak across concurrent requests:
// the head sink, the current page's loader data, and the resource cache.
// Read-side accessors live in server-state.js so lower-level modules can
// query the active render without creating a cycle with hydration-data.js.

import { runWithOwner, flushSync, _detached, _engine, __DEV__ } from './reactive.js';
import { _installServerSeeding } from './hydration-data.js';
import {
  _serverStore,
  _adoptServerEngine,
  _refuseForeignEngine,
  _isServerProcess,
  getServerContext,
  isServerRender,
  getResponse,
} from './server-state.js';

export { _isServerProcess, getServerContext, isServerRender, getResponse };

// What only a server render needs, installed by what can start one
// (__installServerContextStorage, setServerContext, runWithServerContext), so
// a browser bundle carries none of it: the server store seeding
// (hydration-data.js), and on the store what another copy of the engine
// takes from a render it never joined (adopt, refuse). Returns the store.
function serving() {
  _installServerSeeding();
  const state = _serverStore();
  state.adopt = _adoptServerEngine;
  state.refuse = _refuseForeignEngine;
  return state;
}

// Whether this copy of the module has wired the provider into its tier.
let installed = false;

/**
 * Install the async context providers used by the server renderer: `storage`
 * carries a render's context past an `await`, `frames` an async component's
 * frame (_runComponentAsync).
 *
 * @internal
 */
export function __installServerContextStorage(storage, frames) {
  if (installed) return;
  installed = true;
  const state = serving();
  if (state.storage === null) {
    state.storage = storage;
    state.frames = frames ?? null;
  }
}

// Development: a server component's frame knows while its function runs
// (`_inBody`).
function inBody(frame, fn, arg) {
  frame._inBody = true;
  try {
    return fn(arg);
  } finally {
    frame._inBody = false;
  }
}

/**
 * Call `fn(arg)`, which runs a server component's function, in its `frame` so
 * that the code it runs after an `await` still has the frame as its owner.
 *
 * @internal
 */
export function _runComponentAsync(frame, fn, arg) {
  const frames = _serverStore().frames;
  if (__DEV__) return frames === null ? inBody(frame, fn, arg) : frames.run({ engine: _engine, frame }, inBody, frame, fn, arg);
  return frames === null ? fn(arg) : frames.run({ engine: _engine, frame }, fn, arg);
}

/**
 * Call `fn(arg)`, which runs a server component's function, in the
 * component's `frame`, synchronously (renderToString).
 *
 * @internal
 */
export function _runComponentSync(frame, fn, arg) {
  return __DEV__ ? inBody(frame, fn, arg) : fn(arg);
}

/** @internal what-server: this process renders on the server. */
export function __markServerProcess() {
  const state = _serverStore();
  state.server = true;
  state.withDocument = typeof document !== 'undefined';
}

/**
 * Set the active context. Returns the PREVIOUS context so callers can restore it
 * manually (runWithServerContext does this for you).
 */
export function setServerContext(ctx) {
  const state = serving();
  const prev = state.current;
  state.current = ctx;
  return prev;
}

/**
 * Run `fn` with `ctx` as the active context, restoring the previous context
 * afterwards (even if `fn` throws). Returns whatever `fn` returns.
 */
export function runWithServerContext(ctx, fn) {
  const state = serving();
  const prev = state.current;
  state.current = ctx;
  const run = ctx && ctx.owner ? () => runWithOwner(ctx.owner, fn) : fn;
  try {
    return state.storage ? state.storage.run(ctx, run) : run();
  } finally {
    state.current = prev;
  }
}

/**
 * Run the effect re-runs that are waiting, outside every render context.
 *
 * @internal
 */
export function __flushOutsideServerContext() {
  __outsideServerContext(flushSync);
}

/**
 * Run `fn` outside every render: no render context visible and no owner
 * current, not even the one an active async context would supply.
 *
 * @internal
 */
export function __outsideServerContext(fn) {
  const state = _serverStore();
  const prev = state.current;
  const storage = state.storage;
  const frames = state.frames;
  state.current = null;
  const outside = frames ? () => frames.run(null, fn) : fn;
  try {
    return _detached(storage ? () => storage.run(null, outside) : outside);
  } finally {
    state.current = prev;
  }
}
