// What Framework - Hot replacement in the dev server
//
// what-compiler's Vite plugin, in development, adds calls to this module to
// each module of the app it compiles for the browser (what-compiler
// src/hot.js writes them), and nothing else imports it: a production build,
// a server render and a page without the dev server never load it.
//
//   import { _$hot } from 'what-framework/hot';
//   const _$h = _$hot(import.meta.hot, 1, 'src/Counter.jsx');
//   import.meta.hot.accept(_$h.accept);
//   _$h.component('Counter', Counter, 'k3x9a', () => [increment]);
//   const count = _$h.keep('count', 'p1q2b', () => [], () => signal(0, 'count'));
//   _$h.done(['count']);
//
// A module's state between its versions is in `import.meta.hot.data`:
//
// - Each component it declares has a record, which every version of the
//   function points to. A component renders through its record (render.js
//   hotInstance), so a parent that holds an older version renders the current
//   code. A new version whose source, or the source of the module's functions
//   it calls, or an import or a kept value it reads, differs from the running
//   one's builds each live instance again in place (render.js _hotSwap), once
//   every module of the update has run. The others keep running the code
//   they have, and their state.
// - An instance's state (each `signal()`, `useState()`, `useSignal()` and
//   `useReducer()` call in its body and in the module's custom hooks it
//   calls, which the compiler wraps as `_$h.state(site, () => call)`) goes
//   to the instance its new version builds while the component's state
//   signature (the source of those calls, in order) is unchanged, as React
//   keeps hook state (render.js _hotState).
// - A module-scope value that is not a function (`const count = signal(0)`,
//   `createStore(...)`, `new Map()`) is kept: the new version gets the old
//   value while its initializer's source and what it reads are unchanged, so
//   editing an action does not lose the state it acts on.
// - An export the new version changed, other than a component (an action
//   whose code changed, a value made again), cannot reach the modules that
//   imported the old one, so the update goes to them (`hot.invalidate()`),
//   and up to the entry, where Vite reloads the page.
//
// The plugin reloads the page for a module that runs statements at its top
// level (a mount(), an effect, a listener): running it again would run them
// twice. A failed update (a compile error, a throw while the new code runs)
// shows in Vite's overlay and in the diagnostics (ERR_HOT_UPDATE_FAILED), and
// the page keeps the code it had.

import { __DEV__, __devtools } from './reactive.js';
import { _installHot, _hotSwap, _hotState } from './render-dom.js';
import { report, recordObservation } from './diagnostics.js';

const HOT = Symbol('what.hot');

// Records whose code changed, waiting for the end of the update.
/** @type {Set<any>} */
const changed = new Set();
// The files whose new versions ran in the update now in flight.
/** @type {Set<string>} */
const updated = new Set();
// The payloads of each event already handled: every module's context listens.
/** @type {Map<string, WeakSet<object>>} */
const seen = new Map();
let installed = false;

function recordOf(Component) {
  return Component[HOT];
}

// What another runtime knows a component it refreshes by, across that
// component's versions (_hotIdentity), or undefined.
/** @type {((fn: Function) => unknown) | null} */
let identityOf = null;

// A dependency as a version compares it: a component by its record, or by
// what the runtime that refreshes it knows it by.
function stable(value) {
  if (typeof value !== 'function') return value;
  if (value[HOT] !== undefined) return value[HOT];
  const known = identityOf !== null ? identityOf(value) : undefined;
  return known === undefined ? value : known;
}

/**
 * @internal what-react's Fast Refresh (refresh.js): what a React component
 * is known by across its versions (its family), or undefined. A native
 * component that renders one (a React island in a native file) does not
 * change when only the React component's version does: Fast Refresh
 * renders the component's instances again in place, so the native one, and
 * the other islands it holds, keep their state.
 * @param {(fn: Function) => unknown} of
 */
export function _hotIdentity(of) {
  if (__DEV__) identityOf = of;
}

function sameDeps(a, b) {
  if (a === null || b === null || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

function readDeps(deps) {
  try {
    return deps().map(stable);
  } catch {
    // A binding not initialized yet (an import cycle): compare as changed.
    return null;
  }
}

// A page served without Vite's hot updates: the module runs as written.
const INERT = {
  accept() {},
  component: (_name, fn) => fn,
  state: (_site, init) => init(),
  fn() {},
  keep: (_name, _sig, _deps, init) => init(),
  done() {},
};

/**
 * @internal A module's hot context: what-compiler writes the calls, from
 * the module's own source, in the dev server.
 * @param {any} hot the module's `import.meta.hot`
 * @param {number} accepts 1 for a module that replaces itself (it accepts its own updates), else 0
 * @param {string} file the module's path from the project root, for reports
 */
export function _$hot(hot, accepts, file) {
  return __DEV__ && hot != null ? hotModule(hot, accepts, file) : INERT;
}

function hotModule(hot, accepts, file) {
  if (!installed) {
    installed = true;
    _installHot(recordOf);
  }
  const listen = (event, fn) => {
    if (!seen.has(event)) seen.set(event, new WeakSet());
    const handled = /** @type {WeakSet<object>} */ (seen.get(event));
    hot.on(event, (payload) => {
      if (payload !== null && typeof payload === 'object') {
        if (handled.has(payload)) return;
        handled.add(payload);
      }
      fn(payload);
    });
  };
  // Every context listens, and the first to hear an event handles it: Vite
  // drops a module's listeners when its next version starts.
  listen('vite:beforeUpdate', () => updated.clear());
  listen('vite:afterUpdate', flush);
  listen('vite:error', (payload) => compileFailed(payload && payload.err));
  /** @type {any} */
  const prev = hot.data.what;
  const next = { records: new Map(), values: new Map(), fns: new Map(), verdict: 'accept' };
  /** @type {Array<{ record: any, fn: Function, sig: string | null, deps: () => any[], state: string | null }>} */
  const registered = [];

  return {
    /** The callback of `import.meta.hot.accept()`: the verdict of the version that ran. */
    accept(module) {
      if (module === undefined) return;
      const verdict = hot.data.what ? hot.data.what.verdict : 'accept';
      if (verdict === 'invalidate') hot.invalidate('an export changed; its importers update');
    },

    /**
     * `key`: the name it is exported under, else its own. `state`: its state
     * signature; null (or left out) keeps none.
     */
    component(key, fn, sig, deps, state = null) {
      let record = prev ? prev.records.get(key) : undefined;
      if (record === undefined) record = { name: fn.name || key, file, impl: fn, sig, deps: null, state, slots: new Set() };
      try {
        Object.defineProperty(fn, HOT, { value: record, configurable: true });
      } catch { /* a frozen function renders as it is */ }
      if (fn.name === '') Object.defineProperty(fn, 'name', { value: key, configurable: true });
      next.records.set(key, record);
      registered.push({ record, fn, sig, deps, state });
      return fn;
    },

    state: _hotState,

    fn(name, sig, deps) {
      next.fns.set(name, { sig, deps, read: /** @type {any[] | null} */ (null) });
    },

    keep(name, sig, deps, init) {
      const was = prev ? prev.values.get(name) : undefined;
      const read = readDeps(deps);
      if (was !== undefined && sig !== null && was.sig === sig && read !== null && sameDeps(was.deps, read)) {
        next.values.set(name, { sig, deps: read, value: was.value, same: true });
        return was.value;
      }
      let value;
      try {
        value = init();
      } catch (error) {
        runFailed(error, file, `running ${name}'s initializer`);
        throw error;
      }
      // A value no earlier version had is not held by an importer either.
      next.values.set(name, { sig, deps: read, value, same: was === undefined });
      return value;
    },

    /**
     * The module ran to its end: decide each component's update, and what
     * the old version's accept callback does. `exported` names the module's
     * own exports that are not components.
     * @param {string[]} exported
     */
    done(exported) {
      for (const { record, fn, sig, deps, state } of registered) {
        const read = readDeps(deps);
        if (record.impl === fn) {
          record.deps = read;
          continue;
        }
        if (sig !== null && sig === record.sig && read !== null && sameDeps(read, record.deps)) continue;
        // What the record goes back to when its instances cannot take the new code (flush).
        record.was = { impl: record.impl, name: record.name, sig: record.sig, deps: record.deps, state: record.state };
        record.impl = fn;
        record.name = fn.name;
        record.sig = sig;
        record.deps = read;
        record.state = state;
        changed.add(record);
      }
      for (const entry of next.fns.values()) entry.read = readDeps(entry.deps);
      if (prev) {
        for (const name of exported) {
          const value = next.values.get(name);
          if (value !== undefined ? !value.same : fnChanged(prev.fns.get(name), next.fns.get(name))) next.verdict = 'invalidate';
        }
        if (!accepts) next.verdict = 'invalidate';
      }
      hot.data.what = next;
      updated.add(file);
    },
  };
}

// Whether an exported function's new version differs from the one its
// importers hold: its source, or what it reads.
function fnChanged(was, now) {
  if (was === undefined) return false;
  if (now === undefined || now.sig === null || was.sig !== now.sig) return true;
  return was.read === null || now.read === null || !sameDeps(was.read, now.read);
}

// The update is in: build the changed components' instances again.
function flush(payload) {
  if (changed.size === 0 && updated.size === 0) return;
  const records = [...changed];
  changed.clear();
  const files = payload && Array.isArray(payload.updates) ? payload.updates.map((u) => u.path) : [...updated];
  updated.clear();
  const started = performance.now();
  const { swapped, kept, failed } = _hotSwap(records);
  const ms = Math.round((performance.now() - started) * 10) / 10;
  for (const { record, error } of failed) {
    // No instance took the new code, so none made later does either.
    Object.assign(record, record.was);
    runFailed(error, record.file, `rendering <${record.name}>`);
  }
  if (__devtools) {
    recordObservation(__devtools, 'hmr:update', null, {
      files,
      components: records.map((r) => r.name),
      instances: swapped,
      kept,
      ms,
      ...(failed.length ? { failed: failed.map(({ record, error }) => ({ component: record.name, message: messageOf(error) })) } : {}),
    });
  }
}

/**
 * @internal what-react's Fast Refresh (refresh.js): a refresh of React files
 * it applied, recorded as a hot update is (`hmr:update`, read with
 * what_events { types: ["hmr"] }): `files`, the components that rendered
 * again with their state and those `remounted` fresh, the `instances` either
 * touched, `ms`, and what `failed`.
 * @param {{ files: string[], components: string[], remounted: string[], instances: number, ms: number, failed?: Array<{ component: string, message: string }> }} record
 */
export function _hotUpdated(record) {
  if (__DEV__ && __devtools) recordObservation(__devtools, 'hmr:update', null, { kind: 'refresh', ...record });
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

// The new code threw while it ran: the overlay shows it, the diagnostics
// record it, and the page keeps the code it had.
function runFailed(error, file, phase) {
  report('ERR_HOT_UPDATE_FAILED', { data: { file, phase, message: messageOf(error) }, subject: { kind: 'module', name: file, id: file } });
  console.error(`[what] The edit to ${file} was not applied: ${phase} threw.`, error);
  const Overlay = typeof customElements !== 'undefined' ? customElements.get('vite-error-overlay') : undefined;
  if (Overlay === undefined) return;
  for (const open of document.querySelectorAll('vite-error-overlay')) /** @type {any} */ (open).close();
  const err = error instanceof Error ? error : new Error(String(error));
  document.body.appendChild(new Overlay({
    message: `${phase} threw: ${err.message}\nThe page keeps running the code it had. Save a fix to apply it in place.`,
    stack: err.stack || '',
    id: file,
    plugin: 'what-hot',
  }));
}

// A compile error: Vite's overlay shows it already.
function compileFailed(err) {
  if (err == null) return;
  const file = err.id || err.loc?.file || '';
  report('ERR_HOT_UPDATE_FAILED', { data: { file, phase: 'compiling it', message: String(err.message || '').split('\n')[0] }, subject: { kind: 'module', name: file, id: file } });
}
