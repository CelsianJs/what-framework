// Hot replacement of components in development: each instance of a component
// a dev-server module registered renders in a slot that a saved edit rebuilds
// in place. Part of the renderer (../render.js).

import { batch, createRoot, _disposeOwner, _isDisposed, _devHot, onCleanup, getOwner, runWithOwner, __DEV__ } from '../reactive.js';
import { _renderComponent, detach, parentComponent } from './component.js';
import { optionsChanged, _isSvgParent } from './insert.js';
import { valuesToNodes } from './vnode-rows.js';
import { cur, session, isHydrating, splitHere, anchorOf, afterAnchor, adopt, adoptComponent } from './hydrate.js';

// --- Hot replacement (development) ---
// A component that a module of the dev server registered (hot.js) renders
// under an owner of its own, the slot's wrapper, which keeps the instance's
// place among its parent's owners: the same owner, context and error
// boundaries for every version. A hot update builds the new code there first,
// and only then disposes the old instance and puts the new nodes where the
// old ones were, so its parent, its siblings and every node outside it keep
// their state, and code that fails to render leaves the old instance as it
// was. The new version takes back the old one's state (_hotState) while the
// component's state signature is unchanged.
//
// An instance whose output is one element is that element, as in production:
// `<Comp />` is the element, with no markers, and a version replaces it in
// place. What keeps the nodes it placed (a region, a list's row, a
// component's output of several nodes, keyed rows) would hold the old one, so
// it takes the instance as a range, <!--hot--> its output <!--/hot-->, from
// then on (hotHeld), as an instance whose output is anything else always is.
// The start marker holds the range's end (_liveRegionNodes), so a region or
// a list that holds the instance removes what a later version put there too.

/** @type {((Component: any) => any) | null} */
export let hotRecordOf = null;
// The component the next render runs as itself, not through its record: a
// hot instance's own code (hotBuild), and a suspended one rendered again.
/** @type {any} */
let hotSelf = null;
export function renderAsSelf(Component) {
  hotSelf = Component;
}
// Slots made so far: a flush skips the ones it made itself.
let hotSlots = 0;
// The handlers of the error boundaries that took an error thrown in an
// instance: the next hot update resets them (components.js `_reset`), so the
// save that fixes the error shows without a reload.
/** @type {Set<any>} */
let hotBoundaries;

/** @internal hot.js: how a component's hot record is found (undefined for none). */
export function _installHot(recordOf) {
  if (__DEV__) {
    hotRecordOf = recordOf;
    hotBoundaries = new Set();
  }
}

// The record `Component` renders through, or undefined.
export function hotOf(Component) {
  if (hotSelf === Component) {
    hotSelf = null;
    return undefined;
  }
  return /** @type {Function} */ (hotRecordOf)(Component);
}

// The instance's slot, registered with its record until its wrapper is
// disposed. While a hot update builds it (`building`), an error its new code
// throws stops at the wrapper instead of reaching an error boundary.
function hotSlot(record, props, endChildrenPass, isSvg, devLoc) {
  const slot = {
    record, props, endChildrenPass, isSvg, devLoc,
    // Its element, while its output is one element held by nothing that
    // keeps nodes; else its markers, and the nodes its version put between
    // them.
    top: /** @type {any} */ (null), start: /** @type {any} */ (null), end: /** @type {any} */ (null), tops: /** @type {any[]} */ ([]),
    frag: /** @type {any} */ (null), wrapper: /** @type {any} */ (null),
    root: /** @type {any} */ (null), next: /** @type {any} */ (null),
    // The state signature of the version that built `root`.
    state: record.state,
    building: false, error: /** @type {any} */ (null), made: ++hotSlots,
  };
  createRoot(() => {
    const wrapper = slot.wrapper = getOwner();
    wrapper._onError = (error) => {
      if (slot.building) {
        if (slot.error === null) slot.error = { error };
        return;
      }
      for (let o = wrapper.owner; o != null; o = o.owner) {
        if (!_isDisposed(o) && typeof o._onError === 'function' && o._onError._reset !== undefined) {
          hotBoundaries.add(o._onError);
          break;
        }
      }
      throw error;
    };
    onCleanup(() => record.slots.delete(slot));
  });
  record.slots.add(slot);
  return slot;
}

// `build()` under the slot's wrapper, in a root of its own: the instance's
// version (`next` until it is placed, then `root`), which the next version's
// swap disposes. `kept`: the state calls of the version it replaces, whose
// values its own take back (_hotState), or null.
function hotBuild(slot, kept, build, a, b, c, d, e) {
  return runWithOwner(slot.wrapper, () => createRoot(() => {
    const version = slot.next = getOwner();
    version._hot = { slot, kept, run: null };
    hotSelf = a;
    return build(a, b, c, d, e);
  }));
}

/**
 * @internal hot.js: a state call of a component's body, `_$h.state(site,
 * () => call)` (what-compiler src/hot.js). In the body of a hot instance's
 * version it takes back the value the same call (`site`) made in the version
 * it replaces, while every call before it did; anywhere else, and from the
 * first call that differs on, it makes its own. `reducer` 1: the value is
 * useReducer()'s, whose state goes into the one it makes, so its dispatch
 * calls the new reducer.
 */
export function _hotState(site, init, reducer) {
  return __DEV__ ? hotState(site, init, reducer) : init();
}

function hotState(site, init, reducer) {
  const owner = getOwner();
  const version = owner !== null && owner.Component !== undefined && owner.owner !== null ? owner.owner._hot : undefined;
  if (version === undefined) return init();
  let run = version.run;
  // A body that runs again (it suspended) takes the same values back.
  if (run === null || run.owner !== owner) run = version.run = { owner, sites: [], values: [], kept: version.kept };
  const at = run.sites.length;
  const kept = run.kept;
  let value;
  if (kept !== null && at < kept.sites.length && kept.sites[at] === site) {
    value = kept.values[at];
    if (reducer === 1) {
      const was = value[0];
      value = init();
      value[0].set(() => was.peek());
    } else {
      _devHot.adopt(Array.isArray(value) ? value[0] : value);
    }
  } else {
    run.kept = null;
    value = init();
  }
  run.sites.push(site);
  run.values.push(value);
  return value;
}

export function hotInstance(record, props, endChildrenPass, isSvg, devLoc) {
  const slot = hotSlot(record, props, endChildrenPass, isSvg, devLoc);
  let out;
  try {
    out = hotBuild(slot, null, _renderComponent, record.impl, props, endChildrenPass, isSvg, devLoc);
  } catch (error) {
    _disposeOwner(slot.wrapper);
    throw error;
  }
  slot.root = slot.next;
  /** @type {any} */
  let value = out;
  if (out.nodeType === 1) {
    slot.top = out;
    // The instance whose element this is: the outermost one (a parent that returns it).
    out._hotSlot = slot;
  } else {
    hotMarkers(slot);
    slot.tops = topsOf(out);
    value = slot.frag = document.createDocumentFragment();
    // Placed again once emptied (a cached `const icon = <Icon />`), the
    // fragment places the range (valuesToNodes).
    value._hotSlot = slot;
    value.appendChild(slot.start);
    value.appendChild(out);
    value.appendChild(slot.end);
  }
  // Built under no owner (`mount(<App />, el)`): the root adopts the wrapper.
  if (slot.wrapper.owner === null) detach(slot.start ?? out, slot.wrapper);
  return value;
}

// The slot's markers, from now on.
function hotMarkers(slot) {
  const end = document.createComment('/hot');
  const start = document.createComment('hot');
  /** @type {any} */ (start)._rangeEnd = end;
  slot.start = start;
  slot.end = end;
  slot.top = null;
  if (slot.frag === null) slot.frag = document.createDocumentFragment();
}

// The top-level nodes of a version's output (a node, or a fragment of them).
function topsOf(out) {
  return out.nodeType === 11 ? [...out.childNodes] : [out];
}

// The nodes the instance stands as now, pushed onto `out`: its element, or
// its markers and what is between them (what its version put there, when
// they are not together in a parent).
export function hotPlacement(slot, out) {
  if (slot.start === null) {
    out.push(slot.top);
    return out;
  }
  const { start, end } = slot;
  if (start.parentNode !== null && start.parentNode === end.parentNode) {
    for (let n = start; n !== null; n = n.nextSibling) {
      out.push(n);
      if (n === end) break;
    }
    return out;
  }
  out.push(start, ...slot.tops, end);
  return out;
}

// `nodes` as something that keeps the nodes it placed holds them: an
// instance's element (also one a cached `<Comp />` still names after a
// later version replaced it) as the instance's range, with its markers from
// now on.
export function hotHeld(nodes) {
  /** @type {any[] | null} */
  let out = null;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const slot = node.nodeType === 1 ? node._hotSlot : undefined;
    if (slot === undefined || _isDisposed(slot.wrapper)) {
      if (out !== null) out.push(node);
      continue;
    }
    if (out === null) out = nodes.slice(0, i);
    if (slot.start === null) {
      const top = slot.top;
      hotMarkers(slot);
      slot.tops = [top];
    }
    hotPlacement(slot, out);
  }
  return out === null ? nodes : out;
}

// What a place that keeps nothing (a template's hole) puts for an
// instance's element or range fragment: what the instance shows now.
export function hotPlaced(node) {
  const slot = node._hotSlot;
  return _isDisposed(slot.wrapper) ? [node] : hotPlacement(slot, []);
}

// The instance's output went from `old` to `nodes` in place: the instances
// around it whose output it was (a parent that returns it) follow, those that
// were one element too becoming ranges around it when it is not one now; the
// element is its outermost instance's.
function hotReplaced(slot, old, nodes) {
  let outermost = slot;
  for (let inner = slot; ;) {
    const outer = enclosing(inner);
    if (outer === null) break;
    if (outer.start !== null) {
      const at = outer.tops.indexOf(old);
      if (at !== -1) outer.tops.splice(at, 1, ...nodes);
      break;
    }
    if (outer.top !== old) break;
    if (nodes.length === 1 && nodes[0].nodeType === 1) {
      outer.top = nodes[0];
    } else {
      hotMarkers(outer);
      outer.tops = nodes;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (first.parentNode !== null) first.parentNode.insertBefore(outer.start, first);
      if (last.parentNode !== null) last.parentNode.insertBefore(outer.end, last.nextSibling);
      nodes = [outer.start, ...nodes, outer.end];
    }
    outermost = outer;
    inner = outer;
  }
  if (nodes.length === 1 && nodes[0].nodeType === 1) /** @type {any} */ (nodes[0])._hotSlot = outermost;
}

// The live instance that `slot`'s instance was built in, or null.
function enclosing(slot) {
  for (let o = slot.wrapper.owner; o != null; o = o.owner) {
    const hot = o._hot;
    if (hot !== undefined) return hot.slot.root === o ? hot.slot : null;
  }
  return null;
}

// The rebuild under way (buildVersion): its slot, and what _hotKeep handed
// its new version, moved to it once it is placed, or put back where it was.
/** @type {{ slot: any, claims: any[] } | null} */
let hotRebuilding = null;

/**
 * @internal what-router, development: what `render()` returns, built into
 * nodes in a root of their own under the current owner and held in `holder`
 * under `key` (a route's page, or a layout inside another). A hot update that
 * builds again what holds them (an edited layout) asks again with the same
 * key: it gets the same nodes, and their owner is moved to its new version
 * once that is placed, so they keep their state and their DOM, and find
 * context, error boundaries and Suspense from there on. When a context they
 * can read would have another value there, they are built again instead.
 * Without the dev server's hot runtime, `render()`'s value as it is.
 * `holder` is any object that lives as long as the place (its `kept`).
 * @param {any} holder
 * @param {any} key
 * @param {() => any} render
 */
export function _hotKeep(holder, key, render) {
  return __DEV__ && hotRecordOf !== null ? hotKeep(holder, key, render) : render();
}

function hotKeep(holder, key, render) {
  const kept = holder.kept;
  const to = getOwner();
  if (kept != null && kept.key === key && hotRebuilding !== null && to !== null && !kept.claimed && keepsIn(kept.root, to)) {
    const nodes = keptNodes(kept.nodes);
    kept.claimed = true;
    hotRebuilding.claims.push({
      kept, to, nodes,
      host: nodes.length > 0 ? nodes[0].parentNode : null,
      before: nodes.length > 0 ? nodes[nodes.length - 1].nextSibling : null,
    });
    return nodes;
  }
  const entry = { key, root: /** @type {any} */ (null), nodes: /** @type {Node[]} */ ([]), claimed: false };
  entry.nodes = createRoot(() => {
    entry.root = getOwner();
    onCleanup(() => { if (holder.kept === entry) holder.kept = null; });
    return isHydrating() ? adoptKept(render()) : hotHeld(valuesToNodes(render(), null, [], false));
  });
  holder.kept = entry;
  return entry.nodes;
}

// While hydrating: `value` claims the server's nodes where the walk stands,
// as a component's output does, and the nodes it claimed are what the
// region holding it adopts (session.built).
function adoptKept(value) {
  const c = cur;
  splitHere(c);
  const anchor = anchorOf(c);
  adopt(value);
  const nodes = [];
  for (let n = afterAnchor(c, anchor); n !== null && n !== c.n; n = n.nextSibling) nodes.push(n);
  session.built.add(nodes);
  return nodes;
}

// Whether what `root` holds can move from inside the version being replaced
// to `to` in the new one: every context it can read has the same value there.
function keepsIn(root, to) {
  if (_isDisposed(root)) return false;
  const { slot } = /** @type {any} */ (hotRebuilding);
  const was = [];
  for (let o = root.owner; o !== slot.root; o = o.owner) {
    if (o == null) return false;
    was.push(o);
  }
  was.push(slot.root);
  const now = [];
  for (let o = to; o !== slot.next; o = o.owner) {
    if (o == null) return false;
    now.push(o);
  }
  now.push(slot.next);
  for (const chain of [was, now]) {
    for (const o of chain) {
      if (o.context == null) continue;
      for (const key of o.context.keys()) {
        if (!Object.is(contextIn(was, key, slot.wrapper), contextIn(now, key, slot.wrapper))) return false;
      }
    }
  }
  return true;
}

// The value of context `key` from the owners of `chain` up, then from `above` up.
function contextIn(chain, key, above) {
  for (const o of chain) if (o.context != null && o.context.has(key)) return contextValue(o.context.get(key));
  for (let o = above; o != null; o = o.owner) if (o.context != null && o.context.has(key)) return contextValue(o.context.get(key));
  return undefined;
}

// A provider holds its value in a signal (hooks.js createContext).
function contextValue(value) {
  return value != null && value._signal ? value.peek() : value;
}

// The nodes a kept build stands as now: from its first node to its last,
// through the live ranges between (a region, a list, a boundary).
function keptNodes(nodes) {
  if (nodes.length === 0) return nodes;
  const first = nodes[0];
  const last = /** @type {any} */ (nodes[nodes.length - 1]);
  const end = last._rangeEnd && last._rangeEnd.parentNode === last.parentNode ? last._rangeEnd : last;
  if (first.parentNode === null || first.parentNode !== end.parentNode) return nodes;
  const out = [];
  for (let n = first; n !== null; n = n.nextSibling) {
    out.push(n);
    if (n === end) break;
  }
  return out;
}

// The claims of a rebuild that placed its new version: their owners go to it,
// and their components count their new parent as theirs (devtools).
function takeClaims(claims) {
  for (const { kept, to } of claims) {
    kept.claimed = false;
    _devHot.move(kept.root, to);
    topComponents(kept.root, parentComponent(kept.root));
  }
}

// The claims of a rebuild whose new version is not placed: their nodes go
// back where they stood, under the old version, which keeps running.
function returnClaims(claims) {
  for (const { kept, nodes, host, before } of claims) {
    kept.claimed = false;
    if (host !== null) for (const n of nodes) host.insertBefore(n, before);
  }
}

function topComponents(o, parent) {
  for (let c = o.firstChild; c !== null; c = c.nextSibling) {
    if (c.Component !== undefined) c._parentCtx = parent;
    else topComponents(c, parent);
  }
}

/**
 * @internal hot.js: build every live instance of `records` again with its
 * record's current code, in place. An instance made during this call (inside
 * another one being built again) is already current and is skipped. A
 * record's instances change together: when its new code throws for one of
 * them, none is placed, and each keeps running the code it had. Returns how
 * many were built again, how many of those took their state back, and the
 * error of each record whose instances were not.
 * @param {any[]} records
 */
export function _hotSwap(records) {
  return __DEV__ ? hotSwap(records) : { swapped: 0, kept: 0, failed: [] };
}

function hotSwap(records) {
  const before = hotSlots;
  const focus = focusNow();
  let swapped = 0;
  let kept = 0;
  /** @type {Array<{ record: any, error: any }>} */
  const failed = [];
  for (const record of records) {
    const done = batch(() => swapRecord(record, before));
    if (done.error !== null) {
      failed.push({ record, error: done.error.error });
      continue;
    }
    swapped += done.swapped;
    kept += done.kept;
  }
  const boundaries = [...hotBoundaries];
  hotBoundaries.clear();
  batch(() => {
    for (const handler of boundaries) handler._reset();
  });
  refocus(focus);
  return { swapped, kept, failed };
}

// The focused element and where its selection stands. A kept page goes into
// its layout's new version while that is built off the page, and an element
// taken out of the document loses the focus, so the swap gives it back.
function focusNow() {
  /** @type {any} */
  const el = document.activeElement;
  if (el === null || el === document.body || el === document.documentElement) return null;
  /** @type {any} */
  const at = { el, start: null, end: null, direction: null, range: null };
  if (typeof el.selectionStart === 'number') {
    at.start = el.selectionStart;
    at.end = el.selectionEnd;
    at.direction = el.selectionDirection;
  } else if (el.isContentEditable) {
    const selection = document.getSelection();
    if (selection !== null && selection.rangeCount > 0) at.range = selection.getRangeAt(0).cloneRange();
  }
  return at;
}

function refocus(at) {
  if (at === null || !at.el.isConnected || document.activeElement === at.el) return;
  at.el.focus({ preventScroll: true });
  if (at.start !== null) at.el.setSelectionRange(at.start, at.end, at.direction);
  else if (at.range !== null) {
    const selection = /** @type {Selection} */ (document.getSelection());
    selection.removeAllRanges();
    selection.addRange(at.range);
  }
}

// Every new version is built before any is placed.
function swapRecord(record, before) {
  const built = [];
  for (const slot of [...record.slots]) {
    if (slot.made > before || _isDisposed(slot.wrapper)) continue;
    const version = buildVersion(slot);
    built.push(version);
    if (slot.error !== null) {
      for (const each of built) dropVersion(each);
      return { error: slot.error, swapped: 0, kept: 0 };
    }
  }
  let swapped = 0;
  let kept = 0;
  for (const version of built) {
    const slot = version.slot;
    // Inside an instance placed before it, without a kept page or layout to
    // carry it over: its new version went with the old one that held it.
    if (_isDisposed(slot.wrapper)) continue;
    placeVersion(version);
    swapped++;
    const run = slot.root._hot.run;
    if (run !== null && run.kept !== null) kept++;
  }
  return { error: null, swapped, kept };
}

// The slot's next version, built off the page; `slot.error` says whether its
// code threw.
function buildVersion(slot) {
  const record = slot.record;
  // Its state goes to the new version while the component's state calls are the same.
  const kept = slot.state !== null && slot.state === record.state ? slot.root._hot.run : null;
  slot.error = null;
  slot.next = null;
  slot.building = true;
  const claims = [];
  hotRebuilding = { slot, claims };
  let out = null;
  try {
    // The props' JSX is built again, as on a first run (dom.js _installLazyChildren).
    if (slot.endChildrenPass !== null) slot.endChildrenPass(null);
    out = hotBuild(slot, kept, _renderComponent, record.impl, slot.props, slot.endChildrenPass, slot.isSvg, slot.devLoc);
  } catch (error) {
    slot.error ??= { error };
  } finally {
    slot.building = false;
    hotRebuilding = null;
  }
  return { slot, out, claims };
}

// A version that is not placed: what it claimed goes back where it stood,
// under the version that keeps running.
function dropVersion({ slot, claims }) {
  returnClaims(claims);
  if (slot.next !== null) _disposeOwner(slot.next);
  slot.next = null;
  // The state it took back is the running instance's again, for tools.
  const run = slot.root._hot.run;
  if (run !== null) runWithOwner(run.owner, () => { for (const value of run.values) _devHot.adopt(Array.isArray(value) ? value[0] : value); });
  // The instance running now reads its props' JSX as it did (its owner is its root's component).
  if (slot.endChildrenPass !== null && slot.root.firstChild !== null) slot.endChildrenPass(slot.root.firstChild);
}

function placeVersion({ slot, out, claims }) {
  const record = slot.record;
  takeClaims(claims);
  _disposeOwner(slot.root);
  slot.root = slot.next;
  slot.state = record.state;
  if (slot.start === null) {
    const old = slot.top;
    const host = old.parentNode;
    if (out.nodeType === 1) {
      slot.top = out;
      if (host !== null) host.replaceChild(out, old);
      hotReplaced(slot, old, [out]);
    } else {
      // Not one element now: a range from here on, where the element was.
      hotMarkers(slot);
      slot.tops = topsOf(out);
      const frag = document.createDocumentFragment();
      frag.appendChild(slot.start);
      frag.appendChild(out);
      frag.appendChild(slot.end);
      if (host !== null) host.replaceChild(frag, old);
      else slot.frag.appendChild(frag);
      hotReplaced(slot, old, [slot.start, ...slot.tops, slot.end]);
    }
    if (host !== null) optionsChanged(host);
    return;
  }
  const { start, end } = slot;
  const host = end.parentNode;
  slot.tops = topsOf(out);
  if (host !== null && start.parentNode === host) {
    for (let n = start.nextSibling; n !== null && n !== end; n = start.nextSibling) host.removeChild(n);
    host.insertBefore(out, end);
    optionsChanged(host);
  } else {
    // Out of the document (cached JSX shown nowhere now): the range waits
    // in its fragment for its next placement.
    slot.frag.appendChild(start);
    slot.frag.appendChild(out);
    slot.frag.appendChild(end);
  }
}

// Hydrating, the instance's markers go around the nodes it adopts, behind
// the walk's cursor: the walk claims what follows them as it would without.
export function adoptHot(record, props, endChildrenPass, site, devLoc) {
  const c = cur;
  const slot = hotSlot(record, props, endChildrenPass, _isSvgParent(c.p), devLoc);
  hotMarkers(slot);
  splitHere(c);
  c.p.insertBefore(slot.start, c.n);
  let nodes;
  try {
    nodes = hotBuild(slot, null, adoptComponent, record.impl, props, endChildrenPass, site, devLoc);
  } catch (error) {
    _disposeOwner(slot.wrapper);
    throw error;
  }
  slot.root = slot.next;
  splitHere(c);
  c.p.insertBefore(slot.end, c.n);
  // adoptComponent hands back the element itself when it adopted only that
  // element, as a client render does, else the array of adopted nodes.
  const tops = Array.isArray(nodes) ? nodes : [nodes];
  slot.tops = tops;
  return [slot.start, ...tops, slot.end];
}
