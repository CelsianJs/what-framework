// What Framework - Server: the render-scoped context every server renderer
// installs (see what-core's server-context.js). One per request; never shared.

import { createRoot, getOwner } from 'what-core';
import { beginHeadCollection, ERROR_CODES, getServerContext, runWithServerContext, __installServerContextStorage, __markServerProcess, __outsideServerContext, _engine } from 'what-core/internal';
import { _exposesErrorDetails } from './html.js';
import { _base } from './actions.js';
import { createResponse, isRenderResponse } from './response.js';

// What renderToStringAsync(vnode, init) accepts as `init`, checked: a render
// context made from it, or a TypeError that names what is wrong.
const INIT_KEYS = ['loaderData', 'signal', 'request', 'response'];

export function renderContextFrom(init, caller) {
  if (init == null) return createRenderContext(undefined);
  const wrong = (what) => new TypeError(`[what-server] ${caller}: ${what}. init is { loaderData?, signal?, request?, response? }, or nothing.`);
  if (typeof init !== 'object' || Array.isArray(init)) throw wrong(`init is ${Array.isArray(init) ? 'an array' : typeof init}`);
  for (const key of Object.keys(init)) {
    if (!INIT_KEYS.includes(key)) throw wrong(`"${key}" is not an init field`);
  }
  const { loaderData, signal, request, response } = init;
  if (signal != null && (typeof signal !== 'object' || typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function')) {
    throw wrong('signal is not an AbortSignal');
  }
  if (request != null && (typeof request !== 'object' || (request.signal != null && typeof request.signal.addEventListener !== 'function'))) {
    throw wrong('request is not a Request');
  }
  if (response != null && !isRenderResponse(response)) throw wrong('response is not one createResponse() made');
  return createRenderContext(loaderData, { signal: signal ?? undefined, request: request ?? undefined, response: response ?? undefined });
}

// `resources` holds resources created with a `key`, `owned` keyless ones under
// their owner key (what-core hydration-data.js). Entries are
// { status: 'pending', promise } | { status: 'ready', value } | { status: 'error', error },
// and keyless ones also carry `owner`, the name of the component that made
// them. `request` is what createResource hands its fetcher on the server;
// `response` is what getResponse() returns (response.js).
//
// Every render owns two things that must not outlive it:
//
// `signal` comes from the render's own AbortController. It follows the caller's
// signal (or the request's), and the render aborts it itself when its consumer
// stops reading, so the loader and every fetcher stop with the render. The
// listener on the caller's signal is removed when the render is released: a
// signal that outlives the request (a shutdown signal, a keep-alive
// connection's) must not collect one listener per render.
//
// `owner` is a reactive root, independent of any render that started this one.
// what-core's runWithServerContext makes it the owner of every synchronous
// slice of the render, and of code resuming after an `await` in it (when an
// async context provider is installed), so every component frame, effect() and
// computed() the render creates belongs to it, and releasing the render
// disposes them: a finished render leaves nothing subscribed to module-scope
// signals, and nothing it created can run later.
class RenderContext {
  constructor(loaderData, request, base, givenResponse, external, owner, disposeOwner) {
    /** @type {any} */
    this._head = null;
    this.loaderData = loaderData;
    /** @type {Map<any, any> | null} */
    this._resources = null;
    /** @type {Map<any, any> | null} */
    this._owned = null;
    /** @type {Map<any, any> | null} */
    this._caught = null;
    /** @type {Map<any, any> | null} */
    this._islandStores = null;
    /** @type {AbortController | null} */
    this._controller = null;
    /** @type {(() => void) | null} */
    this._unlink = null;
    if (external) {
      const controller = new AbortController();
      this._controller = controller;
      if (external.aborted) {
        controller.abort(external.reason);
      } else {
        const follow = () => controller.abort(external.reason);
        external.addEventListener('abort', follow, { once: true });
        this._unlink = () => external.removeEventListener('abort', follow);
      }
    }
    this.request = request;
    this._response = givenResponse || null;
    // The base the render's app is served below, the one its response
    // redirects below: what-router renders below it when the app set no
    // base of its own (the request handler's and exportStatic's `basePath`).
    this.base = base;
    // The nonce of a Content Security Policy the render's scripts carry
    // (a renderer's `nonce` option, stream.js startRender).
    /** @type {string | undefined} */
    this.nonce = undefined;
    /** @type {any} */
    this.actionState = undefined;
    this.owner = owner;
    this._disposeOwner = disposeOwner;
    // The root each other copy of what-core in the process holds its work in
    // for this render (rootFor), by that copy's engine.
    /** @type {Map<any, unknown> | null} */
    this._foreign = null;
    this._released = false;
  }

  get head() {
    return this._head ??= beginHeadCollection();
  }

  get resources() {
    return this._resources ??= new Map();
  }

  get owned() {
    return this._owned ??= new Map();
  }

  get caught() {
    return this._caught ??= new Map();
  }

  get islandStores() {
    return this._islandStores ??= new Map();
  }

  get response() {
    return this._response ??= createResponse(this.base);
  }

  get signal() {
    return (this._controller ??= new AbortController()).signal;
  }

  /** @param {unknown} [reason] */
  abort(reason) {
    (this._controller ??= new AbortController()).abort(reason ?? abortError('The render was aborted.'));
  }

  // The root `other`, a copy of what-core, holds what it creates in this
  // render with no owner current: this render's own for the copy that made
  // it, else one of that copy's own, which the release disposes too (made
  // after the release, it is disposed at once, as the render's own is).
  /** @param {any} other */
  rootFor(other) {
    if (other === _engine) return this.owner;
    const foreign = this._foreign ??= new Map();
    let root = foreign.get(other);
    if (root === undefined) {
      root = other.root();
      foreign.set(other, root);
      if (this._released) other.dispose(root);
    }
    return root;
  }

  release() {
    if (this._released) return;
    this._released = true;
    if (this._unlink !== null) this._unlink();
    if (this._disposeOwner !== null) this._disposeOwner();
    if (this._foreign !== null) {
      for (const [other, root] of this._foreign) other.dispose(root);
    }
  }
}

/**
 * @param {unknown} loaderData
 * @param {{ signal?: AbortSignal | null, request?: any, response?: any }} [options]
 */
export function createRenderContext(loaderData, { signal, request, response: given } = {}) {
  const base = given ? given._base : _base();
  const external = signal || (request && request.signal) || null;
  /** @type {any} */
  let owner = null;
  /** @type {(() => void) | null} */
  let disposeOwner = null;
  __outsideServerContext(() => createRoot((dispose) => {
    owner = getOwner();
    disposeOwner = dispose;
  }));
  return new RenderContext(loaderData, request, base, given, external, owner, disposeOwner);
}

function abortError(message) {
  return Object.assign(new Error(message), { name: 'AbortError' });
}

/** Throw the abort reason when the client has gone away. */
export function throwIfAborted(signal) {
  if (signal && signal.aborted) {
    throw signal.reason ?? abortError('The request was aborted.');
  }
}

const GENERIC_ERROR = 'An error occurred while rendering on the server.';

// Built on first use, so a bundle that never renders (a client build of the
// server actions) does not carry the catalogue.
/** @type {Set<string> | null} */
let frameworkCodes = null;

/** True for an error code from what-core's catalogue, the only codes that may reach a page. */
function isFrameworkErrorCode(code) {
  if (typeof code !== 'string') return false;
  frameworkCodes ??= new Set(Object.values(ERROR_CODES).map((entry) => entry.code));
  return frameworkCodes.has(code);
}

/**
 * What an error looks like on the wire. Unless development mode is positively
 * established (see _exposesErrorDetails), the message is generic, so server
 * internals (queries, hostnames, credentials in a driver message) never reach
 * the page. `code` travels only when it is one of the framework's ERR_* codes:
 * a library's code (a Postgres SQLSTATE, a socket errno) describes the
 * server's internals as surely as its message does.
 */
export function errorRecord(error) {
  const record = { message: _exposesErrorDetails() ? String((error && error.message) || error) : GENERIC_ERROR };
  if (error && isFrameworkErrorCode(error.code)) record.code = error.code;
  return record;
}

/**
 * The settled resources of a render as hydration-channel maps (see what-core
 * hydration-data.js). With `sent`, only entries not in it are included and
 * they are added to it, so a stream sends each value once. `owners` names the
 * component behind each owner path that has a keyless value, which the client
 * checks before it adopts one. `caught` holds what the error boundaries that
 * showed their fallback for a failed value caught.
 */
export function resourcePayload(ctx, sent) {
  const out = {};
  const resources = ctx._resources !== undefined ? ctx._resources : ctx.resources;
  if (resources) collect(resources, 'resources', 'errors', out, sent, false);
  const owned = ctx._owned !== undefined ? ctx._owned : ctx.owned;
  if (owned) collect(owned, 'owned', 'ownedErrors', out, sent, true);
  const caught = ctx._caught !== undefined ? ctx._caught : ctx.caught;
  if (caught) {
    for (const [path, record] of caught) {
      if (sent && sent.has(record)) continue;
      if (sent) sent.add(record);
      (out.caught ||= {})[path] = record;
    }
  }
  return out;
}

function collect(map, valuesName, errorsName, out, sent, owned) {
  for (const [key, entry] of map) {
    if (entry.status === 'pending' || (sent && sent.has(entry))) continue;
    if (sent) sent.add(entry);
    if (entry.status === 'ready') (out[valuesName] ||= {})[key] = entry.value;
    else (out[errorsName] ||= {})[key] = errorRecord(entry.error);
    if (owned) (out.owners ||= {})[key.slice(0, key.lastIndexOf(':'))] = entry.owner;
  }
}

/**
 * The request being answered: inside a server render, a page's loader, or a
 * server action the built-in endpoints run. Null anywhere else.
 */
export function getRequest() {
  const ctx = getServerContext();
  return ctx !== null && ctx.request != null ? ctx.request : null;
}

/**
 * Run `fn`, a server action's call, in a context of its own, as a render
 * runs: getRequest() is `request` there, getResponse() is the response the
 * call answers with (handed to `fn`), whose redirect goes below `base`, and
 * the query cache it reads is its own. Released when `fn` settles.
 * @param {any} request
 * @param {(response: any) => any} fn
 * @param {string} [base]
 */
export async function runInActionContext(request, fn, base) {
  ensureServerRuntime();
  const ctx = createRenderContext(undefined, { request, response: createResponse(base) });
  try {
    return await runWithServerContext(ctx, () => fn(ctx.response));
  } finally {
    ctx.release();
  }
}

let _runtimeReady = false;

/**
 * Install the async context provider that lets code resuming after an `await`
 * (async components, resources) find its own request's render context.
 *
 * Every render entry point calls this, so the install is reachable from the
 * code a bundler keeps: an import whose only job is a side effect can be
 * dropped (a `"sideEffects": false` package re-exporting this one did exactly
 * that under esbuild), a called function cannot. The provider is found at run
 * time, not imported, so this module still loads in browsers and edge
 * runtimes: Vercel's edge runtime exposes AsyncLocalStorage as a global, Node
 * (20.16+, 22.3+), Bun, Deno and Workers with nodejs_compat through
 * process.getBuiltinModule. Older Node 20 releases are covered by what-server's
 * Node entry, which installs it at import. Without a provider, the render
 * context is still correct for every synchronous slice; only code after an
 * `await` loses it.
 */
export function ensureServerRuntime() {
  if (_runtimeReady) return;
  _runtimeReady = true;
  __markServerProcess();
  const g = /** @type {any} */ (globalThis);
  const AsyncLocalStorage = g.AsyncLocalStorage
    // node-floor: feature-detected; older Node 20 releases get it from what-server's Node entry
    ?? (typeof g.process?.getBuiltinModule === 'function' ? g.process.getBuiltinModule('node:async_hooks')?.AsyncLocalStorage : undefined);
  if (AsyncLocalStorage) __installServerContextStorage(new AsyncLocalStorage(), new AsyncLocalStorage());
}
