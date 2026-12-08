// What Framework - Render-scoped server state (leaf module)
//
// Read-side accessors and shared store machinery for the active server render
// context. Kept separate from server-context.js so lower-level modules
// (id.js, hydration-data.js, render-dom.js) can read the active render
// without pulling in server seeding or creating a circular dependency with
// hydration-data.js.

import { _engine, _setOwnerFallback, _isDisposed, _serverStoreKey as STORE, __DEV__ } from './reactive.js';
import { _thrownMessage } from './diagnostics.js';

/** @typedef {{ getStore: () => any, run: (store: any, fn: () => any) => any }} AsyncStorage */
/** @type {{ current: any, storage: AsyncStorage | null, frames: AsyncStorage | null, server: boolean, withDocument: boolean, adopt?: typeof _adoptServerEngine, refuse?: typeof _refuseForeignEngine } | null} */
let shared = null;

// Made on first use, so importing the module writes no global. On first use
// this copy's engine also starts asking the active render for the root that
// holds what it creates with no owner current (renderOwner).
/** @internal */
export function _serverStore() {
  if (shared === null) _setOwnerFallback(renderOwner);
  return shared ??= /** @type {any} */ (globalThis)[STORE] ??= { current: null, storage: null, frames: null, server: false, withDocument: false };
}

// What a copy of the engine that never joined the render throws when it
// makes an async value in one (hydration-data.js _seedFor): that copy never
// reaches the render's resources, so the value would start over on every
// retry of the render and never reach the client. Said, not guessed.
/** @internal */
export function _refuseForeignEngine() {
  if (getServerContext() != null) {
    // ERROR_CODES.FOREIGN_ENGINE_IN_SSR
    throw Object.assign(new Error(__DEV__
      ? _thrownMessage('ERR_FOREIGN_ENGINE_IN_SSR', 'An async value was made by a second copy of what-core during a server render. Bundle one copy of what-framework.')
      : '[what] An async value was made by a second copy of what-core during a server render. Bundle one copy of what-framework.'), { code: 'ERR_FOREIGN_ENGINE_IN_SSR' });
  }
}

// What a copy of the engine that never reached this module takes as its owner
// lookup (reactive.js ownerNow), from the store of a render that started: the
// active render's root for that copy.
/** @internal */
export function _adoptServerEngine(setFallback, engine) {
  setFallback(() => {
    const ctx = getServerContext();
    return ctx != null && typeof ctx.rootFor === 'function' ? ctx.rootFor(engine) : null;
  });
}

// The owner of work this copy of the engine creates with no owner current, in
// a server render: the frame of the component whose code it is (code an async
// component runs after an `await`, which _runComponentAsync made findable), so
// what it reads by context (a Router's state, useContext) and what it creates
// are its component's; else the render's root, the render's own or one of
// this copy's for it.
function renderOwner() {
  const frames = /** @type {any} */ (shared).frames;
  const resumed = frames !== null ? frames.getStore() : undefined;
  if (resumed != null && resumed.engine === _engine && !_isDisposed(resumed.frame)) return resumed.frame;
  const ctx = getServerContext();
  return ctx != null && typeof ctx.rootFor === 'function' ? ctx.rootFor(_engine) : null;
}

/** @internal Whether code outside a render runs on a server. */
export function _isServerProcess() {
  const state = shared ?? /** @type {any} */ (globalThis)[STORE];
  return state != null && state.server && (!state.withDocument || state.storage === null);
}

/** @returns the active render context, or null on the client / outside a render. */
// Read without making the store (see isServerRender below): a browser that no
// render touched has none, and no context.
export function getServerContext() {
  const state = shared ?? /** @type {any} */ (globalThis)[STORE];
  if (state == null) return null;
  if (state.current != null) return state.current;
  return state.storage ? state.storage.getStore() ?? null : null;
}

/**
 * True while a server render is in progress.
 *
 * Prefer this over a bare `typeof document === 'undefined'` check. That test asks
 * "is there a DOM?" when the question is "am I rendering to a string?", and the
 * two answers diverge under every DOM shim (jsdom, happy-dom, a Workers
 * polyfill) and in any test that renders both ways in one process.
 */
export function isServerRender() {
  return typeof document === 'undefined' || getServerContext() != null;
}

// What getResponse() hands out where there is no server render (the client, a
// test): every call is accepted and does nothing, so a component can set its
// status without checking where it runs.
const NO_RESPONSE = /* @__PURE__ */ Object.freeze({
  status: 200,
  location: null,
  committed: false,
  setStatus() {},
  setHeader() {},
  redirect() {},
  redirectExternal() {},
});

/**
 * The response of the server render in progress: `setStatus(code)`,
 * `setHeader(name, value, { append })`, `redirect(path, status)` (same-origin
 * paths only) and `redirectExternal(url, status)`. They take effect until the
 * shell is sent; a redirect after that is sent to the browser as a script. On
 * the client it returns an inert object.
 */
export function getResponse() {
  const ctx = getServerContext();
  return (ctx && ctx.response) || NO_RESPONSE;
}
