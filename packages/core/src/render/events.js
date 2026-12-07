// Events: delegation to one listener per type on a root, and the listener
// helper for events that do not bubble. Part of the renderer (../render.js).

import { _isDisposed, onCleanup, getOwner, __DEV__ } from '../reactive.js';
import { _onChange } from '../dom.js';
import { report } from '../diagnostics.js';

// --- delegateEvents(eventNames, root?) ---
// One native listener per event type on `root` (the document by default; a
// shadow root or an element works too); each element keeps its handler as
// `el.$$click`, `el.$$input` and so on. Calling this again for an event the
// root already delegates is a no-op, so the compiler can call it lazily from
// every module that needs it.
//
// A handler belongs to the owner it was set under (_$own: the component, list
// row or root that built or claimed the element): once that owner is disposed
// it never runs again, and goes the first time an event reaches it, also on an
// element that outlived its owner (a node the next hydrate() of the same
// container claims, one the app keeps and inserts again).
//
// The listener walks the event's propagation path, innermost node first, and
// calls each handler it finds until one stops propagation:
//   - The path is composedPath(), so handlers inside open shadow trees run.
//     e.target reads as the native target does at each handler's node: inside
//     a shadow tree it is the node the event came from, and leaving the shadow
//     tree that node lives in retargets it to that tree's host. A light-DOM
//     node slotted into a shadow tree is not inside it, so passing through
//     that tree does not retarget it.
//   - A handler on a disabled element is skipped, as a native listener would be.
//   - The walk runs up to and including `root`, and starts above any other
//     root on the path that delegates the same event (a shadow root or an
//     element delegating for its own subtree): that root's own listener has
//     already run those handlers.
//   - e.currentTarget reads as the element whose handler is running. Both
//     properties are handed back afterwards, also when a handler throws.
//   - A stop ends the walk when a handler made it: one made before the walk
//     began (onInput's, before onChange's walk) leaves it.
//   - `$$change` is the DOM's change event, and onChange, React's change
//     event, once a module of compiled JSX that binds one installs it
//     (_$changes): a text field's `input` then reaches the `$$change`
//     handlers on its path too, after the `$$input` ones, as React dispatches
//     onInput and then onChange.
// Technique credit: dom-expressions' delegated eventHandler (MIT, Ryan Carniato).
//
// Every copy of what-core on a page (a library that bundles its own beside
// the app's) keeps its handlers in the same `$$` properties, so the roots, the
// events each delegates and the listener delegating each are kept where every
// copy finds them (a global map, by a registered symbol): one listener per
// event and root runs each handler once, whichever copy set it, and React's
// change event replaces the plain `change` listener another copy put down.
const DELEGATION = Symbol.for('what-core.delegation.v1');
/** @type {WeakMap<EventTarget, Map<string, any>> | null} root -> event name -> its listener */
let delegatedRoots = null;

export function delegateEvents(eventNames, root = document) {
  /** @type {any} */
  const global = globalThis;
  const roots = delegatedRoots ??= __DEV__ ? devSharedRoots(global) : (global[DELEGATION] ??= new WeakMap());
  let names = roots.get(root);
  if (names === undefined) roots.set(root, (names = new Map()));
  for (const name of eventNames) {
    if (names.has(name)) continue;
    names.set(name, dispatchDelegated);
    root.addEventListener(name, dispatchDelegated);
  }
}

// Development: the record the copies share, read so that every copy after
// the first is reported (ERR_SECOND_CORE_COPY), whatever its build. A
// development copy reports itself. This one puts a getter in the record's
// place, which reports a copy that reads it: one that cannot report itself,
// a production build. A development copy takes the record from the getter
// without calling it.
function devSharedRoots(global) {
  const shared = Object.getOwnPropertyDescriptor(global, DELEGATION);
  if (shared !== undefined) report('ERR_SECOND_CORE_COPY');
  if (shared !== undefined && shared.get !== undefined) return /** @type {any} */ (shared.get).roots;
  const roots = shared === undefined ? new WeakMap() : shared.value;
  /** @type {any} */
  const get = () => {
    report('ERR_SECOND_CORE_COPY');
    return roots;
  };
  get.roots = roots;
  Object.defineProperty(global, DELEGATION, { configurable: true, get });
  return roots;
}

/**
 * @internal Compiler output, from a module that binds onChange: the `$$change`
 * handlers under `root` are React's change event (dom.js _onChange), which a
 * text field's `input` events reach, after the `$$input` handlers, as well as
 * its `change`.
 */
export function _$changes(root = document) {
  delegateEvents(['input'], root);
  const names = /** @type {any} */ (delegatedRoots).get(root);
  if (names.has('onchange')) return;
  root.removeEventListener('change', names.get('change'));
  names.set('onchange').set('change', dispatchChange);
  root.addEventListener('input', dispatchChange);
  root.addEventListener('change', dispatchChange);
}

/** @this {EventTarget} */
function dispatchChange(e) {
  dispatchDelegated.call(this, e, '$$change', _onChange);
}

/**
 * @this {EventTarget}
 * @param {any} e
 * @param {string} [key] the handlers' property: `$$` and the name delegated
 * @param {(e: any, handler: Function) => void} [call] what calls each handler (dispatchChange: dom.js _onChange)
 */
function dispatchDelegated(e, key = '$$' + e.type, call) {
  const root = this;
  const name = key.slice(2);
  const path = e.composedPath();
  const roots = /** @type {NonNullable<typeof delegatedRoots>} */ (delegatedRoots);
  let first = 0;
  let last = 0;
  for (; last < path.length && path[last] !== root; last++) {
    const names = roots.get(path[last]);
    if (names !== undefined && names.has(name)) first = last + 1;
  }
  let node = null;
  Object.defineProperty(e, 'currentTarget', {
    configurable: true,
    get() { return node || root; },
  });
  let target = path[0];
  let retargeted = false;
  const stopped = e.cancelBubble;
  try {
    for (let i = 0; i <= last && i < path.length; i++) {
      const n = path[i];
      if (n.nodeType === 11 && n.host) {
        // Leaving a shadow tree: a target inside it now reads as its host.
        if (target.getRootNode() === n) target = n.host;
        continue;
      }
      if (i < first) continue;
      const handler = n[key];
      if (typeof handler !== 'function' || n.disabled === true) continue;
      const owner = n.$$owner;
      if (owner != null && _isDisposed(owner)) {
        n[key] = undefined;
        continue;
      }
      node = n;
      if (target !== e.target) {
        Object.defineProperty(e, 'target', { configurable: true, value: target });
        retargeted = true;
      }
      if (call) call(e, handler);
      else handler(e);
      if (e.cancelBubble && !stopped) break;
    }
  } finally {
    // Hand the native properties back to later listeners.
    delete e.currentTarget;
    if (retargeted) delete e.target;
  }
}

/**
 * @internal what-react's mixed mode (events.js): the delegated handlers a
 * React root's listener on `container` runs for the event `e`, in the order
 * of the event's path, between React's own handlers: native code inside a
 * React tree runs before the React components around it and can stop them,
 * as React components inside native code run before the native code around
 * them. `change` takes the handlers of React's change event (`$$change`)
 * where the root above delegates it (_$changes), else the event's own.
 *
 * The function returned calls the handlers of the nodes after the last it
 * reached up to `node` (not its own: a React element's), or, given null, up
 * to and including the container; it returns true once one of them stopped
 * the event, and does nothing once the event was stopped after it was made. Each part is this what-core's walk of a root that ends it,
 * which starts after the node that ended the part before, a root that
 * delegates the event for as long as the walk runs. The container stands as
 * such a root from then on: the walk of the root above it starts above it.
 * Null where no root above the container delegates the event, or where this
 * what-core's own listener on the container does.
 * @param {Event} e
 * @param {EventTarget} container
 * @param {boolean} change
 * @returns {((node: EventTarget | null) => boolean) | null}
 */
export function _delegatedWalk(e, container, change) {
  const roots = delegatedRoots;
  if (roots === null) return null;
  const name = change ? 'change' : e.type;
  const path = e.composedPath();
  const at = path.indexOf(container);
  // The listener of the root above that delegates the event (dispatchDelegated
  // or dispatchChange), which walks each part as that root's listener would.
  let listener = null;
  for (let i = at + 1; at >= 0 && i < path.length && listener === null; i++) {
    const names = roots.get(path[i]);
    if (names === undefined) continue;
    const onchange = names.has('onchange');
    if (change ? onchange && (e.type === 'input' || e.type === 'change') : !(name === 'change' && onchange)) listener = names.get(name) ?? null;
  }
  if (listener === null || roots.get(container)?.get(name)) return null;
  // `node` delegates the event; true when it did not already.
  const delegates = (/** @type {EventTarget} */ node) => {
    let names = roots.get(node);
    if (names === undefined) roots.set(node, (names = new Map()));
    if (names.has(name)) return false;
    names.set(name, null);
    return true;
  };
  delegates(container);
  const begun = e.cancelBubble;
  let next = 0;
  return (node) => {
    const end = node === null ? at : path.indexOf(node, next);
    if (end < next || (!begun && e.cancelBubble)) return false;
    const last = node === null ? end : end - 1;
    const stopped = e.cancelBubble;
    // A part that ends at a root of its own (an inner island's container) was walked by that root's listener.
    if (last >= next && (node === null || !roots.get(path[last])?.has(name))) {
      const before = next > 0 ? path[next - 1] : null;
      const marked = before !== null && delegates(before);
      try {
        /** @type {Function} */ (listener).call(path[last], e);
      } finally {
        if (marked) /** @type {Map<string, any>} */ (roots.get(/** @type {EventTarget} */ (before))).delete(name);
      }
    }
    next = end + 1;
    return !stopped && e.cancelBubble;
  };
}

/** Mark `el`'s delegated handlers as the current owner's (compiler output). */
export function _$own(el) {
  el.$$owner = getOwner();
}

// --- addEventListener helper for non-delegated events ---
// The listener goes with the current owner, and the returned function removes
// it sooner. `event` is the DOM's: `on(el, 'change', fn)` hears the native
// change event, which a text field fires when the user commits an edit (on
// blur or Enter), where the onChange prop is React's (dom.js _onChange).
export function on(el, event, handler, options) {
  el.addEventListener(event, handler, options);
  const off = () => el.removeEventListener(event, handler, options);
  onCleanup(off);
  return off;
}
