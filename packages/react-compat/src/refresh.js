/**
 * what-react Fast Refresh: React files keep their state across an edit in the
 * dev server (MIXED.md and REACT-COMPAT.md, "Fast Refresh").
 *
 * What-react's Vite plugin rewrites each React file it serves in development
 * (refresh-transform.js) to call this module: every component the file
 * declares is registered under an id that stays the same across edits
 * (`register`), with the hooks it calls (`sign`), and a file that exports
 * only components accepts its own hot update (`accept`).
 *
 * The versions of one component are a family. When an edited file runs
 * again, each new version joins its family, and the refresh that follows
 * renders every mounted instance again with its newest version, keeping its
 * state; an instance whose hooks changed (also those of a custom hook it
 * calls), a class, and every component of a file marked `// @refresh reset`
 * mounts again instead, fresh. The runtime takes part through _setRefresh
 * (runtime.js): an instance renders the newest version of its component from
 * the moment it mounts, an element of another version of it keeps the
 * instance it is matched with, and what a render error past every boundary
 * left as it was or empty renders again at the next refresh. Each refresh is
 * a devtools `hmr:update` record (what-core hot.js _hotUpdated), as a native
 * hot update is.
 *
 * Nothing here reaches a production build: only the files the plugin
 * rewrites in the dev server import this module.
 */

import { _hotUpdated, _hotIdentity } from 'what-core/hot';
import { _setRefresh, scheduleUpdate, flushUpdates, runInCommit, patchChildren, KIND_ELEMENT, SVG_NS, MATH_NS, MATH } from './runtime.js';
import { createElement, memo, forwardRef } from './index.js';

const MEMO = Symbol.for('react.memo');
const FORWARD_REF = Symbol.for('react.forward_ref');
const LAZY = Symbol.for('react.lazy');

/** @typedef {{ current: any, id: string }} Family */
/** @typedef {{ key: string, reset: boolean, hooks: (() => any[]) | undefined, full: string | null }} Signature */

/** @type {Map<string, Family>} */
const families = new Map();
/** @type {WeakMap<object, Family>} */
const familyOf = new WeakMap();
/** A class component's render function (its wrapper, index.js) → the class. */
const classOf = new WeakMap();
/** @type {WeakMap<object, Signature>} */
const signatures = new WeakMap();
/** @type {Array<[Family, any]>} New versions, waiting for the refresh. */
let pending = [];

/** @type {Set<any>} The instances of components that have a family. */
const tracked = new Set();
/** How many of them were mounted when they were last counted. */
let live = 0;
/** Instance → the version of its component it renders. */
const typeOf = new WeakMap();
/** Instances whose next match with an element mounts them again. */
const remount = new WeakSet();
/** @type {Set<any>} Error boundaries that caught an error: the next refresh mounts them again. */
const caught = new Set();
/** @type {Set<any>} What the last refresh rendered when an error stopped it, or what an error no boundary took left as it was: the next one renders it again. */
let failed = new Set();
/** Instance at the top of a list (a root's) → the element it was made for. */
const topElements = new WeakMap();
/** @type {Map<any, any>} A root whose top instance's first render threw with no boundary to take it → that element: the next refresh renders it there. */
const stranded = new Map();
/** @type {ReturnType<typeof setTimeout> | null} */
let timer = null;

const active = _setRefresh({ mount, patchable, uncaught });
// A native file that renders a React component (an island) sees it as the
// same while only its version changes: the refresh renders it again in
// place, and the native component keeps its state and its other islands.
_hotIdentity((type) => familyOf.get(type));

function isClass(type) {
  return typeof type === 'function' && type.prototype != null
    && (Boolean(type.prototype.isReactComponent) || typeof type.prototype.render === 'function');
}

/** Whether `value` looks like a component (React's isLikelyComponentType). */
function isComponent(value) {
  if (typeof value !== 'function') return false;
  const kind = value.$$typeof;
  if (kind === MEMO || kind === FORWARD_REF || kind === LAZY) return true;
  const proto = value.prototype;
  if (proto != null) {
    if (proto.isReactComponent) return true;
    // A class of some other kind: methods of its own, or a parent class.
    const own = Object.getOwnPropertyNames(proto);
    if (own.length > 1 || (own.length === 1 && own[0] !== 'constructor')) return false;
    if (Object.getPrototypeOf(proto) !== Object.prototype) return false;
  }
  const name = value.name || value.displayName;
  return typeof name === 'string' && /^[A-Z]/.test(name);
}

// The component a memo() or forwardRef() wrapper renders.
function innerOf(type) {
  return type.$$typeof === MEMO ? type.type : type.$$typeof === FORWARD_REF ? type.render : undefined;
}

function hasFamily(type) {
  for (let t = type; typeof t === 'function'; t = innerOf(t)) if (familyOf.has(t)) return true;
  return false;
}

// =====================================================================
// What a rewritten module calls
// =====================================================================

/**
 * Record the hooks function component (or custom hook) `type` calls: `key`
 * lists them, `reset` is `// @refresh reset`, and `hooks` returns the custom
 * hooks it calls, whose own keys count as part of its key.
 */
export function sign(type, key, reset, hooks) {
  if (typeof type === 'function') signatures.set(type, { key, reset: reset === true, hooks, full: null });
  return type;
}

/**
 * Register component `type` under `id` (the module's path and the
 * component's name). A new version schedules the refresh: the module that
 * accepts the update may be a native file's, which does not call update().
 */
export function register(type, id) {
  if (typeof type !== 'function' || familyOf.has(type)) return;
  let family = families.get(id);
  if (family === undefined) families.set(id, (family = { current: type, id }));
  else {
    pending.push([family, type]);
    schedule();
  }
  familyOf.set(type, family);
  if (isClass(type)) {
    try {
      classOf.set(renderOf(type), type);
    } catch {
      // A class with a render() method this bundle cannot render as a component.
    }
  }
  const inner = innerOf(type);
  if (inner !== undefined) register(inner, id + (type.$$typeof === MEMO ? '$type' : '$render'));
}

/**
 * The callback a module that exports only components hands to
 * `import.meta.hot.accept`: it takes the module's new exports after an edit.
 * `url` is the module's own (import.meta.url), `id` its path.
 */
export function accept(hot, id, url) {
  const data = hot.data;
  /** @type {any} */
  let exports = null;
  import(/* @vite-ignore */ url).then((own) => {
    exports = own;
    registerExports(own, id);
    // The last edit's module threw as it ran, and so never took an update:
    // this run of the module is that update.
    if (data.whatReactFailed === true && data.whatReactExports != null) {
      data.whatReactFailed = false;
      update(hot, id, data.whatReactExports, own);
    }
    data.whatReactExports = own;
  });
  return (next) => {
    // Vite reported why the new module did not run.
    if (next == null) {
      data.whatReactFailed = true;
      return;
    }
    update(hot, id, exports ?? data.whatReactExports, next);
  };
}

function registerExports(exports, id) {
  for (const key of Object.keys(exports)) {
    const value = exports[key];
    if (isComponent(value)) register(value, id + ' export ' + key);
  }
}

/**
 * The module `id` ran again after an edit (`prev` and `next` its exports):
 * a refresh, or, where the module is not a refresh boundary, the update goes
 * on to the modules that import it.
 */
export function update(hot, id, prev, next) {
  registerExports(next, id);
  const problem = !active ? 'what-react runs without its development code here'
    : prev == null ? null : boundaryProblem(prev, next);
  if (problem !== null) {
    hot.invalidate(`[what-react] ${id} cannot Fast Refresh: ${problem}. The modules that import it take the update.`);
    return;
  }
  schedule();
}

// One refresh for every module of an update.
function schedule() {
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(performRefresh, 16);
}

// Why the module whose exports went from `prev` to `next` is not a refresh
// boundary, or null: it exports components, and values that stayed the same.
function boundaryProblem(prev, next) {
  const after = Object.keys(next);
  if (after.length === 0) return 'it exports nothing';
  for (const key of Object.keys(prev)) if (!(key in next)) return `it no longer exports ${key}`;
  for (const key of after) {
    if (!(key in prev)) return `it exports ${key}, which it did not`;
    if (!isComponent(next[key]) && next[key] !== prev[key]) return `its export ${key} is not a component`;
  }
  return null;
}

// =====================================================================
// Versions
// =====================================================================

// The newest version of `type` (a lazy() keeps the component it loaded).
function version(type) {
  if (type._lazy === true) return type;
  const family = familyOf.get(type);
  return family === undefined ? type : family.current;
}

/** @type {WeakMap<Function, { inner: Function, wrapped: Function }>} */
const rewrapped = new WeakMap();

// `type`'s newest version, with the component a memo() or forwardRef()
// wrapper renders brought up to date too: a wrapper made in a module that
// did not run again still holds the old one.
function latest(type) {
  const current = version(type);
  const inner = innerOf(current);
  if (typeof inner !== 'function') return current;
  const next = latest(inner);
  if (next === inner) return current;
  let made = rewrapped.get(current);
  if (made === undefined || made.inner !== next) {
    const wrapped = current.$$typeof === MEMO ? memo(next, current._memoCompare) : forwardRef(next);
    if (current.displayName !== undefined) wrapped.displayName = current.displayName;
    rewrapped.set(current, (made = { inner: next, wrapped }));
  }
  return made.wrapped;
}

// What the runtime calls to render `type`: a class through its wrapper.
function renderOf(type) {
  return isClass(type) ? /** @type {any} */ (createElement(type, null)).tag._compatType : type;
}

// `inst` renders `type` (a version of its component) from now on. Rendering
// another version than it did, it takes the deps of its hooks as changed,
// as React does for a type Fast Refresh swapped: each effect runs again
// (the last run's cleanup first) and each memo and callback is made again,
// so an edit to their code shows; the next render compares as before.
function track(inst, type) {
  const was = inst.type;
  typeOf.set(inst, type);
  inst.type = renderOf(latest(type));
  if (inst.type !== was && inst.hooks !== null) {
    // A slot with deps is a memo's, a callback's or an effect's (hooks.js);
    // undefined deps change, as a dropped effect's do (runtime.js dropEntries).
    for (const slot of inst.hooks) if (slot !== undefined && slot.init === true && 'deps' in slot) slot.deps = undefined;
  }
}

// =====================================================================
// The runtime's half (runtime.js _setRefresh)
// =====================================================================

/** A component instance is made, for `element`. */
function mount(inst, element) {
  const type = classOf.get(inst.type) ?? inst.type;
  if (hasFamily(type)) {
    track(inst, version(type));
    tracked.add(inst);
    // What unmounted goes when the list has doubled since it was counted.
    if (tracked.size > 2 * live + 64) {
      for (const t of tracked) if (t.unmounted) tracked.delete(t);
      live = tracked.size;
    }
  }
  if (isBoundary(element.type) || isBoundary(inst.type)) watchBoundary(inst);
  if (inst.parent == null) topElements.set(inst, element);
}

/** An error `inst` rendered went past every boundary: what it shows stays as it was, or empty, until the next refresh renders it again. */
function uncaught(inst) {
  failed.add(inst);
  const into = inst._in;
  // Its first render, at the top of a root: the root never held it.
  if (inst.parent == null && into != null && into.container != null && Array.isArray(into.rns) && topElements.has(inst) && !inTree(inst)) {
    stranded.set(into, topElements.get(inst));
  }
}

/** Whether the rendered component `rn` takes an element whose tag is `tag`. */
function patchable(rn, tag) {
  const inst = rn.inst;
  if (remount.has(inst)) return false;
  if (rn.bridge === tag) return true;
  const from = typeOf.get(inst);
  if (from === undefined) return false;
  const family = familyOf.get(from);
  const next = tag._compatType || tag;
  const to = classOf.get(next) ?? next;
  if (family === undefined || familyOf.get(to) !== family) return false;
  // Another version of the same component: the same instance.
  rn.bridge = tag;
  if (from._lazy !== true) track(inst, version(to));
  return true;
}

function isBoundary(type) {
  return typeof type === 'function'
    && (typeof type.getDerivedStateFromError === 'function' || (type.prototype != null && typeof type.prototype.componentDidCatch === 'function'));
}

// An error boundary notes each error it catches (React marks it the same
// way): the next refresh mounts it again, so it renders its children anew.
function watchBoundary(inst) {
  /** @type {any} */
  let handler;
  Object.defineProperty(inst, '_errorHandler', {
    configurable: true,
    enumerable: true,
    get: () => handler,
    set: (fn) => {
      handler = typeof fn !== 'function' ? fn : (error, origin) => {
        caught.add(inst);
        return fn(error, origin);
      };
    },
  });
}

// =====================================================================
// The refresh
// =====================================================================

// Whether the state of an instance of `prev` carries over to `next`.
function preserves(prev, next) {
  if (isClass(prev) || isClass(next)) return false;
  const a = signatures.get(prev);
  const b = signatures.get(next);
  if (a === undefined || b === undefined) return a === b;
  return fullKey(a) === fullKey(b) && !b.reset;
}

// A signature's key with the keys of the custom hooks it calls. A hook that
// cannot be read, or is not a function, mounts the component again.
function fullKey(sig) {
  if (sig.full !== null) return sig.full;
  let key = sig.key;
  // A hook that reaches itself again stops here.
  sig.full = key;
  if (sig.hooks !== undefined) {
    let hooks;
    try {
      hooks = sig.hooks();
    } catch {
      sig.reset = true;
      return key;
    }
    for (const hook of hooks) {
      if (typeof hook !== 'function') {
        sig.reset = true;
        break;
      }
      const inner = signatures.get(hook);
      // A library's hook: the same for the whole session.
      if (inner === undefined) continue;
      key += '\n---\n' + fullKey(inner);
      if (inner.reset) sig.reset = true;
    }
  }
  sig.full = key;
  return key;
}

const KEEP = 0;
const RENDER = 1;
const REMOUNT = 2;

// What the refresh does with an instance of `type`, a memo's or
// forwardRef's inner component included.
function fateOf(type, updated, stale) {
  let fate = KEEP;
  for (let t = type; typeof t === 'function'; t = innerOf(t)) {
    const family = familyOf.get(t);
    if (family === undefined) continue;
    if (stale.has(family)) return REMOUNT;
    if (updated.has(family)) fate = RENDER;
  }
  return fate;
}

/**
 * Take in the versions registered since the last refresh: render each
 * mounted instance of an updated component again, mount the others again,
 * and with them what an error stopped last time and the error boundaries
 * that caught one. Runs at once; an update schedules it.
 */
export function performRefresh() {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  const started = performance.now();
  const updates = pending;
  pending = [];
  const updated = new Set();
  const stale = new Set();
  for (const [family, next] of updates) {
    const prev = family.current;
    family.current = next;
    if (stale.has(family)) continue;
    if (preserves(prev, next)) updated.add(family);
    else {
      updated.delete(family);
      stale.add(family);
    }
  }

  const render = new Set();
  const again = new Set();
  let kept = 0;
  for (const inst of tracked) {
    if (!inTree(inst)) {
      tracked.delete(inst);
      continue;
    }
    const type = typeOf.get(inst);
    const fate = fateOf(type, updated, stale);
    if (fate === REMOUNT) again.add(inst);
    else if (fate === RENDER) {
      track(inst, version(type));
      render.add(inst);
      kept++;
    }
  }
  live = tracked.size;
  for (const boundary of caught) if (inTree(boundary)) again.add(boundary);
  caught.clear();
  for (const inst of failed) {
    if (!inTree(inst)) continue;
    if (remount.has(inst)) again.add(inst);
    else render.add(inst);
  }
  failed = new Set();
  const roots = [...stranded];
  stranded.clear();

  // An instance mounts again where its parent renders it; one with no
  // parent (at the top of a root), where the list holding it renders again.
  const tops = [];
  for (const inst of again) {
    remount.add(inst);
    if (inst.parent != null) render.add(inst.parent);
    else tops.push(inst);
  }
  /** @type {any[]} */
  const errors = [];
  if (render.size > 0 || tops.length > 0 || roots.length > 0) {
    for (const inst of render) scheduleUpdate(inst);
    for (const inst of tops) {
      try {
        renderListAgain(inst);
      } catch (error) {
        errors.push(error);
      }
    }
    for (const [root, element] of roots) {
      try {
        renderRootAgain(root, element);
      } catch (error) {
        errors.push(error);
      }
    }
    // An error no boundary catches stops the flush; what else is queued
    // renders in the next one.
    for (let i = 0; i <= render.size; i++) {
      try {
        flushUpdates();
        break;
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      for (const inst of render) if (!inst.unmounted) failed.add(inst);
      for (const inst of tops) if (!inst.unmounted) failed.add(inst);
      for (const error of errors) {
        if (typeof reportError === 'function') reportError(error);
        else console.error(error);
      }
      showOverlay(errors[0]);
    }
  }
  if (updates.length > 0 || kept + again.size > 0) record(updates, updated, stale, kept + again.size, started, errors);
}

// The refresh as devtools and MCP tools read a hot update: the files whose
// new versions it took in, the components that rendered again with their
// state and those mounted fresh, the instances either touched.
function record(updates, updated, stale, instances, started, errors) {
  const files = new Set();
  for (const [family] of updates) {
    const file = /^(.*?) (?:export |%native )?\S+$/.exec(family.id);
    if (file !== null) files.add('/' + file[1]);
  }
  _hotUpdated({
    files: [...files],
    components: namesOf(updated),
    remounted: namesOf(stale),
    instances,
    ms: Math.round((performance.now() - started) * 10) / 10,
    ...(errors.length > 0 ? { failed: [...new Set(errors.map((error) => (error instanceof Error ? error.message : String(error))))].map((message) => ({ component: '', message })) } : {}),
  });
}

// The names of `families`' components, without the wrappers of native
// components a mixed React file renders (what-core reports those).
function namesOf(families) {
  const names = new Set();
  for (const family of families) if (!family.id.includes(' %native ')) names.add(nameOf(family.current));
  return [...names];
}

function nameOf(type) {
  const inner = innerOf(type);
  return type.displayName || (typeof inner === 'function' ? nameOf(inner) : type.name) || 'Anonymous';
}

// Whether `inst` stands in the tree. A mount that threw, with no error
// boundary to take the error, leaves an instance that is not unmounted and
// that no list holds.
function inTree(inst) {
  if (inst.unmounted) return false;
  const into = inst._in;
  if (into == null) return true;
  const list = into.kind !== undefined ? into.children : into.rns || into.rendered;
  if (!Array.isArray(list)) return false;
  for (let i = 0; i < list.length; i++) if (list[i].inst === inst) return true;
  return false;
}

// What holds `inst`, a component with no parent component, renders its
// children again, and `inst` (marked) mounts again among them: a root
// (createRoot), its children as they rendered, or a host element at the top
// of one, the children of its last element.
function renderListAgain(inst) {
  const into = inst._in;
  if (into == null) return;
  if (into.kind === KIND_ELEMENT) {
    const el = into.dom;
    const v = into.vnode;
    const ns = el.namespaceURI;
    const mode = ns === SVG_NS ? el.localName !== 'foreignObject' : ns === MATH_NS ? MATH : false;
    runInCommit(() => {
      into.children = patchChildren(el, into.children, v.children !== undefined ? v.children : v.props.children, null, mode, null, into);
    });
  } else if (into.container != null && Array.isArray(into.rns)) {
    const container = into.container;
    const svg = typeof SVGElement !== 'undefined' && container instanceof SVGElement;
    runInCommit(() => {
      into.rns = patchChildren(container, into.rns, into.rns.map((rn) => rn.vnode), null, svg, null, into);
    });
  }
}

// A root whose top instance's first render threw renders `element` again,
// unless the page rendered something else there since.
function renderRootAgain(root, element) {
  if (root.rns.length > 0) return;
  const container = root.container;
  const svg = typeof SVGElement !== 'undefined' && container instanceof SVGElement;
  runInCommit(() => {
    root.rns = patchChildren(container, root.rns, element, null, svg, null, root);
  });
}

// The error in the dev server's overlay (Vite's), which the next update
// takes away.
function showOverlay(error) {
  const Overlay = typeof customElements !== 'undefined' ? customElements.get('vite-error-overlay') : undefined;
  if (Overlay === undefined || typeof document === 'undefined') return;
  for (const shown of document.querySelectorAll('vite-error-overlay')) /** @type {any} */ (shown).close();
  const message = error != null && typeof error.message === 'string' ? error.message : String(error);
  document.body.appendChild(new Overlay({
    message: `${message}\n\nThe page kept its state: save a fix, and Fast Refresh renders it again.`,
    stack: error != null && typeof error.stack === 'string' ? error.stack : '',
  }));
}
