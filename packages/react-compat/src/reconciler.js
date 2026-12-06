/**
 * what-react/reconciler — React's `react-reconciler` on what-react. A
 * renderer for a host that is not the DOM (a terminal, a 3D scene, a PDF, a
 * canvas) hands its host config to the default export and gets back what
 * renderers call: createContainer, updateContainer and the rest. The Vite
 * plugin aliases `react-reconciler` here, and gives this one to a package
 * that bundles its own copy of React's reconciler (reconciler-transform.js).
 *
 * The components of such a tree are what-react's, with the same instances,
 * hooks, scheduler, effect queues, Suspense and error boundaries
 * (runtime.js): runtime.js renders every component through renderOutput,
 * and a component of a custom renderer's tree is handed here instead. What
 * it renders into are the host config's instances, made, placed, updated
 * and removed in React 19's mutation mode:
 *
 * - A new element's children are made first, then the element
 *   (createInstance), its children appended (appendInitialChild) and
 *   finalized (finalizeInitialChildren; true: commitMount in the layout
 *   phase); then it is placed. A node placed in a parent already in the
 *   tree goes in with appendChild or insertBefore, at the top of a root or
 *   a portal with the container's calls.
 * - An element that renders with new props gets commitUpdate(instance,
 *   type, oldProps, newProps, handle) after its children's changes (React
 *   19's signature; a host config that has prepareUpdate gets React 18's
 *   two steps), a text commitTextUpdate.
 * - What leaves goes with the commit's mutations: its cleanups run and its
 *   refs detach, then its nodes leave their parent (removeChild,
 *   removeChildFromContainer) and each element gets detachDeletedInstance.
 * - A root calls prepareForCommit before its first change of a commit, and
 *   resetAfterCommit once its changes are done (content a boundary hides
 *   included), before refs attach and layout effects run.
 * - Content a <Suspense> hides, or a hidden <Activity>, is hidden with
 *   hideInstance and hideTextInstance and shown again with unhideInstance
 *   and unhideTextInstance.
 *
 * As in what-react's DOM renderer, an urgent update renders and changes the
 * host in one pass, and a transition renders in the background first
 * (concurrent.js). Hydration and persistence mode are not supported.
 */

import {
  _wrapRender, renderInstance, runInCommit, scheduleUpdate, flushUpdates, _flushPassive, _flushPendingPassive,
  _whenCommitted, _canFlushSynchronously, _getCurrentInstance, _setCurrentInstance, _componentStack, _strictMode, _vnodeOf,
  renderTracked, newInstance, mountComponent, patchComponent, stays, handleRenderError, dropPending, rendersTwice,
  teardown, detachRef, flatten, flatIds, flatLists, kindOf, idOf, slotOf, canPatch,
  dirtyQueue, mutations, insertionQueue, layoutQueue, passiveQueue, concurrent, commitDepth, RE_RENDER_LIMIT, tooManyReRenders,
  KIND_HOLE, KIND_TEXT, KIND_ELEMENT, KIND_COMPONENT, NO_RNODES, nativeType,
} from './runtime.js';
import { _fiberOf, _classInstance, _installFibers, Offscreen, HOST_COMPONENT } from './fibers.js';
import { ConcurrentRoot, NoEventPriority, DiscreteEventPriority } from './reconciler-constants.js';
import { __DEV__ } from 'what-core/internal';

const EMPTY_OBJ = {};
const HOLE_KIDS = [null];
const NO_ELEMENT = { children: null };
/** The tag of a portal's element (createPortal): no host type is spelled so. */
const PORTAL = '\0portal';
const REACT_PORTAL_TYPE = Symbol.for('react.portal');
// React's lanes, which updateContainer returns.
const SYNC_LANE = 2;
const DEFAULT_LANE = 32;

// What a host config may leave out, and what React does then.
const noop = () => {};
const OPTIONAL = {
  getRootHostContext: () => null,
  getChildHostContext: (parentHostContext) => parentHostContext,
  shouldSetTextContent: () => false,
  finalizeInitialChildren: () => false,
  commitMount: noop,
  getPublicInstance: (instance) => instance,
  prepareForCommit: () => null,
  resetAfterCommit: noop,
  preparePortalMount: noop,
  clearContainer: noop,
  resetTextContent: noop,
  detachDeletedInstance: noop,
  hideInstance: noop,
  unhideInstance: noop,
  hideTextInstance: noop,
  unhideTextInstance: noop,
  getCurrentUpdatePriority: () => NoEventPriority,
  setCurrentUpdatePriority: noop,
};

/**
 * React's reconciler for a host config: what its renderer calls.
 * @param {any} config
 */
export default function createReconciler(config) {
  if (config.supportsMutation === false) {
    throw Object.assign(
      new Error('[what-react] This renderer uses persistence mode (supportsMutation: false), which what-react\'s react-reconciler does not support.' + (__DEV__ ? ' It renders in mutation mode, which React DOM, ink, react-three-fiber, react-konva and @react-pdf/renderer use. A persistent host (React Native\'s Fabric) needs React\'s own reconciler: leave `react` unaliased for it.' : '')),
      { code: 'ERR_RECONCILER_PERSISTENCE' },
    );
  }
  install();
  /** @type {any} */
  const host = {};
  for (const name in OPTIONAL) host[name] = typeof config[name] === 'function' ? config[name] : OPTIONAL[name];
  for (const name in config) if (!(name in host)) host[name] = config[name];
  /** @type {Set<Root>} Legacy roots updated in a batch (batchedUpdates): rendered when it ends. */
  const batched = new Set();
  let batching = 0;

  return {
    /**
     * A root in `containerInfo`. The arguments after the tag are React's
     * (19.2 and later put onDefaultTransitionIndicator before
     * transitionCallbacks; both are left alone): isStrictMode, and the
     * error callbacks.
     */
    createContainer(containerInfo, tag, _hydrationCallbacks, isStrictMode, _concurrentUpdatesByDefault, _identifierPrefix, onUncaughtError, onCaughtError) {
      return new Root(host, containerInfo, tag === ConcurrentRoot ? ConcurrentRoot : 0, isStrictMode === true, onUncaughtError, onCaughtError);
    },
    /**
     * Render `element` in `root`: a concurrent root with the page's updates,
     * after the event; a legacy root now, or at the end of the batch it is
     * in (React 18's legacy mode, which renderers made for it rely on:
     * what-react says it is React 18.3).
     */
    updateContainer(element, root, _parentComponent, callback) {
      setElement(root, element, callback);
      if (root.tag === ConcurrentRoot) {
        scheduleUpdate(root.inst);
        return DEFAULT_LANE;
      }
      if (batching > 0) batched.add(root);
      else commitRoot(root);
      return SYNC_LANE;
    },
    /** Render `element` in `root` now; its passive effects run with flushSyncWork, or after the commit. */
    updateContainerSync(element, root, _parentComponent, callback) {
      setElement(root, element, callback);
      commitRoot(root);
      return SYNC_LANE;
    },
    /** The passive effects of the last commit, then what waits to render, now (not inside a render, a commit or an effect). */
    flushSyncWork() {
      if (_canFlushSynchronously()) flushUpdates();
    },
    flushSyncFromReconciler: flushSync,
    flushPassiveEffects() {
      const pending = passiveQueue.length > 0;
      _flushPassive();
      return pending;
    },
    batchedUpdates(fn, a) {
      batching++;
      try {
        return fn(a);
      } finally {
        if (--batching === 0 && batched.size > 0) {
          const roots = [...batched];
          batched.clear();
          for (const root of roots) commitRoot(root);
        }
      }
    },
    discreteUpdates(fn, a, b, c, d) {
      const previous = host.getCurrentUpdatePriority();
      try {
        host.setCurrentUpdatePriority(DiscreteEventPriority);
        return fn(a, b, c, d);
      } finally {
        host.setCurrentUpdatePriority(previous);
      }
    },
    /** The public instance of what the root renders first (React's container.current.child). */
    getPublicRootInstance(container) {
      const child = container.current.child;
      if (child == null) return null;
      return child.tag === HOST_COMPONENT ? host.getPublicInstance(child.stateNode) : child.stateNode;
    },
    createPortal,
    isAlreadyRendering() {
      return _getCurrentInstance() !== null || commitDepth > 0;
    },
    // There are no React DevTools to tell about a renderer here.
    injectIntoDevTools() {
      return false;
    },
  };
}

// React DOM's flushSync, for one renderer's roots and the page's: run `fn`,
// then render what it asked for and run its passive effects.
function flushSync(fn) {
  let result;
  if (fn) result = fn();
  if (!_canFlushSynchronously()) return result;
  flushUpdates();
  _flushPassive();
  flushUpdates();
  return result;
}

/**
 * A portal: what it holds renders into `containerInfo`, a container of the
 * renderer's own (React's createPortal, which renderers export).
 */
function createPortal(children, containerInfo, implementation, key = null) {
  return Object.assign(_vnodeOf(PORTAL, key == null ? EMPTY_OBJ : { key }), {
    $$typeof: REACT_PORTAL_TYPE,
    type: PORTAL,
    containerInfo,
    implementation,
    children: Array.isArray(children) ? children : [children],
    _compat: true,
  });
}

// ---- Roots ----

// What a root renders: the element updateContainer gave it.
function HostRoot(props) {
  return props.children;
}
// Not a frame of a component stack.
HostRoot._hidden = true;

/** A root, in a container of the renderer's (React's FiberRoot). */
class Root {
  constructor(host, container, tag, strict, onUncaughtError, onCaughtError) {
    this.host = host;
    this.container = container;
    this.containerInfo = container;
    this.tag = tag;
    /** What a node placed at its top goes into, as a portal is (insertHost). */
    this.root = this;
    this.onUncaughtError = onUncaughtError;
    this.onCaughtError = onCaughtError;
    /** @type {Array<() => void>} updateContainer's callbacks, called when their commit is done. */
    this.callbacks = [];
    /** It holds no element: its next commit clears the container (clearContainer). */
    this.empty = true;
    /** The commit in progress clears the container before its first change. */
    this.clear = false;
    /** prepareForCommit ran in the commit in progress. */
    this.touched = false;
    /** @type {any} */
    this.inst = newInstance(HostRoot, NO_ELEMENT, null, null, null, null, host.getRootHostContext(container));
    this.inst._hostRoot = this;
    this.inst._parentHost = this;
    if (__DEV__ && strict) _strictMode(this.inst);
  }

  /** React's HostRoot fiber (its-fine, react-three-fiber's test renderer). */
  get current() {
    return _fiberOf(this.inst);
  }
}

function setElement(root, element, callback) {
  root.inst.props = { children: element };
  if (typeof callback === 'function') root.callbacks.push(callback);
}

// Render `root` now, as a renderer that is not the page's renders its own
// roots: also from inside an effect of the page's. Asked for while a
// component renders or a commit changes the tree (a cleanup, a ref), once
// that commit is done (React defers it too).
function commitRoot(root) {
  if (_getCurrentInstance() !== null || commitDepth > 0) {
    _whenCommitted(() => commitRoot(root));
    return;
  }
  _flushPendingPassive();
  runInCommit(() => renderInstance(root.inst));
}

// ---- Rendering ----

let installed = false;

// Components of a custom renderer's tree render here: runtime.js
// renderOutput hands over an instance whose root is one of a reconciler's
// (`_hostRoot`, given to every instance mounted below it).
function install() {
  if (installed) return;
  installed = true;
  _installFibers();
  _wrapRender((render) => (inst, parent, before, mounting) => {
    let root = inst._hostRoot;
    if (root === undefined) {
      const owner = inst.parent;
      if (owner == null || owner._hostRoot === undefined) return render(inst, parent, before, mounting);
      root = inst._hostRoot = owner._hostRoot;
    }
    renderHosted(inst, root, parent, before, mounting);
  });
}

/**
 * Render `inst`, a component of `root`'s tree, and reconcile its output
 * into the host. `mounting`: its first render, placed in `parent` before
 * `before` (`parent` null: made, for the list that mounts it to place). As
 * runtime.js renderOutput renders a component: a background render's
 * result taken when it has one, render phase updates rendered again, an
 * error or a suspension handed to the boundary above.
 */
function renderHosted(inst, root, parent, before, mounting) {
  if (inst.unmounted) return;
  if (!mounting && dirtyQueue.size > 0) dirtyQueue.delete(inst);
  if (inst._parentHost === undefined) {
    // Where it stands in the host: the element or portal holding its entry, or its parent component's place.
    const into = inst._in;
    inst._parentHost = into.kind !== undefined ? into : into._parentHost;
  }
  if (inst.rendered === NO_RNODES && !mounting) {
    // A root's first commit.
    mounting = true;
    parent = root;
  }
  const isRoot = inst === root.inst;
  if (isRoot && root.empty) root.clear = true;

  let out;
  const wip = inst._wip;
  if (wip !== undefined && concurrent.take(inst, wip)) {
    out = wip.out;
  } else {
    let reRenders = 0;
    do {
      inst._renderPhaseUpdate = false;
      inst.hookIndex = 0;
      const prev = _getCurrentInstance();
      _setCurrentInstance(inst);
      try {
        if (reRenders > RE_RENDER_LIMIT) throw tooManyReRenders();
        out = renderTracked(inst);
      } catch (err) {
        _setCurrentInstance(prev);
        dropPending(inst);
        // A component that never rendered still needs an entry to stand at.
        if (mounting) inst.rendered = [holeOf(null)];
        fail(inst, root, err, false);
        return;
      }
      _setCurrentInstance(prev);
      reRenders++;
    } while (inst._renderPhaseUpdate || (__DEV__ && reRenders === 1 && rendersTwice(inst)));
  }
  // A class that is an error boundary has its handler once it rendered, before its children do.
  if (inst._errorHandler !== undefined && inst._hostCaught !== true && typeof root.onCaughtError === 'function') reportCaught(inst, root);

  try {
    let kids = flatten(out);
    let ids = flatIds;
    let lists = flatLists;
    // A component that renders nothing renders a hole: it keeps an entry.
    if (kids.length === 0) { kids = HOLE_KIDS; ids = null; lists = null; }
    inst.rendered = mounting
      ? mountAll(inst._parentHost, kids, ids, lists, 0, kids.length, new Array(kids.length), before, inst.svg, inst, inst, parent !== null)
      : reconcileHost(inst._parentHost, inst.rendered, kids, ids, lists, inst.svg, inst, inst, inst);
  } catch (err) {
    // A descendant threw: this output goes (with the commit's mutations), a
    // hole stands in its place, and the error goes to the boundary above.
    resetHosted(inst);
    dropPending(inst);
    fail(inst, root, err, true);
    return;
  }

  // Its own effects after the subtree's (children queued theirs as they rendered).
  moveAll(inst._pendingInsertion, insertionQueue);
  moveAll(inst._pendingLayout, layoutQueue);
  moveAll(inst._pendingPassive, passiveQueue);
  // Hidden or shown in the mutation phase, after its own insertion effect (index.js Offscreen) has.
  if (inst.type === Offscreen) insertionQueue.push(inst._hostSync || (inst._hostSync = { inst, slot: {}, fn: () => syncHidden(inst) }));
  if (isRoot) {
    if (root.clear) touch(root);
    root.empty = inst.props.children == null;
    if (root.callbacks.length > 0) {
      const callbacks = root.callbacks.splice(0);
      // As React calls them: in the layout phase, after the tree's.
      layoutQueue.push({ inst, slot: {}, fn: () => { for (let i = 0; i < callbacks.length; i++) callbacks[i](); } });
    }
  }
}

function moveAll(pending, queue) {
  if (pending === null || pending.length === 0) return;
  for (let i = 0; i < pending.length; i++) queue.push(pending[i]);
  pending.length = 0;
}

// An error or a suspension of `inst`: to the boundary above, or, with none,
// the root's (React 19's onUncaughtError), whose tree then unmounts.
function fail(inst, root, err, fromChildren) {
  try {
    handleRenderError(inst, err, fromChildren);
  } catch (error) {
    root.inst.props = NO_ELEMENT;
    scheduleUpdate(root.inst);
    const report = root.onUncaughtError;
    if (typeof report === 'function') report(error, { componentStack: _componentStack(inst) });
    else console.error(error);
  }
}

// React tells a root's onCaughtError about each error a boundary in its tree
// catches, before the boundary takes it.
function reportCaught(inst, root) {
  inst._hostCaught = true;
  const handle = inst._errorHandler;
  inst._errorHandler = (error, origin) => {
    root.onCaughtError(error, { componentStack: origin ? _componentStack(origin) : '', errorBoundary: _classInstance(inst) });
    handle(error, origin);
  };
}

// ---- Commits ----

/** @type {Root[]} The roots a commit in progress changes. */
const touched = [];
// The last of a commit's insertion effects (runtime.js flushInsertionQueue,
// which runs after the mutations): once every root's changes are done,
// hidden content's included, each root's resetAfterCommit.
const TAIL = { inst: { unmounted: false, parent: null }, slot: {}, fn: afterMutations };
let tailQueued = false;

// A change to `root`'s host is about to be made in this commit: the first
// one calls prepareForCommit (and clears the container of a root that held
// nothing), as React's commit starts.
function touch(root) {
  if (root.touched) return;
  root.touched = true;
  root.host.prepareForCommit(root.container);
  if (root.clear) {
    root.clear = false;
    root.host.clearContainer(root.container);
  }
  touched.push(root);
  if (!tailQueued) {
    tailQueued = true;
    insertionQueue.push(TAIL);
  }
}

function afterMutations() {
  if (insertionQueue.length > 0) {
    insertionQueue.push(TAIL);
    return;
  }
  tailQueued = false;
  const roots = touched.splice(0);
  for (let i = 0; i < roots.length; i++) {
    roots[i].touched = false;
    roots[i].host.resetAfterCommit(roots[i].container);
  }
}

// ---- Rendered nodes ----
// The shapes runtime.js gives an element, a text and a hole: its teardown
// (cleanups, refs), hidden content, StrictMode and background renders
// (concurrent.js) walk them the same way. A parent (`parent` below) is an
// element's rendered node, a portal's, or a Root.

/** @type {HostElement[]} Elements whose subtree left, for detachDeletedInstance once their nodes have. */
const released = [];

class HostElement {
  /** @param {Root} root @param {any} v @param {any} ref @param {any} into */
  constructor(root, v, ref, into) {
    this.kind = KIND_ELEMENT;
    this.vnode = v;
    this.key = v.key ?? null;
    /** @type {any} The host instance (createInstance). */
    this.node = null;
    this.id = 0;
    /** @type {string | null} */
    this.list = null;
    /** @type {any[]} */
    this.children = NO_RNODES;
    this.ref = ref;
    /** The host writes its children as its text (shouldSetTextContent): it holds no nodes for them. */
    this.text = false;
    /** @type {any} The host context its children are made in (getChildHostContext). */
    this.ctx = null;
    this.root = root;
    this._in = into;
    // runtime.js teardown releases an element's resource as it unmounts:
    // here, its host instance (release below).
    this.resource = this;
    // The handle the host config gets with the instance is this node (React
    // passes the fiber). A renderer that attaches the ref itself when it
    // replaces the object reads `ref`, `alternate` and `refCleanup`
    // (react-three-fiber).
    this.alternate = null;
    this._hidden = false;
  }

  /** What its ref gets and runtime.js reads as its node: the host's public instance. */
  get dom() {
    return this.root.host.getPublicInstance(this.node);
  }

  get refCleanup() {
    return this._refCleanup ?? null;
  }

  set refCleanup(fn) {
    this._refCleanup = fn;
  }

  release() {
    released.push(this);
  }
}

class HostPortal {
  /** @param {Root} root @param {any} v @param {any} into */
  constructor(root, v, into) {
    this.kind = KIND_ELEMENT;
    this.vnode = v;
    this.key = v.key ?? null;
    this.id = 0;
    /** @type {string | null} */
    this.list = null;
    /** @type {any[]} */
    this.children = NO_RNODES;
    this.ref = null;
    this.dom = null;
    this.container = v.containerInfo;
    this.ctx = root.host.getRootHostContext(this.container);
    this.root = root;
    this._in = into;
    this.resource = this;
  }

  release() {}
}

function holeOf(v) {
  return { kind: KIND_HOLE, vnode: v, key: null, dom: null, id: 0, list: null };
}

// ---- Mount ----

// Mount kids[from..to) of the list `into` holds, in `parent`: placed before
// `before` as each is made, or, with `place` false, only made.
function mountAll(parent, kids, ids, lists, from, to, result, before, ctx, owner, into, place) {
  let i = from;
  try {
    for (; i < to; i++) {
      const v = kids[i];
      const kind = kindOf(v);
      const rn = mountHost(v, kind, parent, place, before, ctx, owner, into);
      rn.id = ids !== null ? ids[i] : idOf(v, kind, i);
      if (lists !== null) rn.list = lists[i];
      result[i] = rn;
    }
  } catch (err) {
    // A child threw: what this list mounted before it leaves with it.
    for (let j = from; j < i; j++) {
      if (place) removeHost(result[j], parent);
      else discard(result[j]);
    }
    throw err;
  }
  return result;
}

function mountHost(v, kind, parent, place, before, ctx, owner, into) {
  switch (kind) {
    case KIND_TEXT:
      return mountText(v, parent, place, before, ctx);
    case KIND_ELEMENT:
      return v.tag === PORTAL ? mountPortal(v, parent.root, owner, into) : mountElement(v, parent, place, before, ctx, owner, into);
    case KIND_COMPONENT:
      // A native What component builds DOM (mixed.js): not in this host.
      if (nativeType(v.tag._compatType ?? v.tag) !== undefined) return foreign(v);
      // runtime.js makes the instance; renderOutput hands it to renderHosted.
      return mountComponent(v, place ? parent : null, before, ctx, owner, into);
    case KIND_HOLE:
      return holeOf(v);
  }
  return foreign(v);
}

function mountText(v, parent, place, before, ctx) {
  const text = typeof v === 'string' ? v : String(v);
  const root = parent.root;
  const rn = { kind: KIND_TEXT, vnode: v, key: null, dom: null, node: null, id: 0, list: null, text, root, _hidden: false };
  rn.node = rn.dom = root.host.createTextInstance(text, root.container, ctx, rn);
  if (place) insertHost(parent, rn.node, before);
  return rn;
}

function mountElement(v, parent, place, before, ctx, owner, into) {
  const root = parent.root;
  const host = root.host;
  const type = v.tag;
  const props = v.props || EMPTY_OBJ;
  const rn = new HostElement(root, v, props.ref || null, into);
  rn.ctx = host.getChildHostContext(ctx, type, root.container);
  // Its children first, then the element, as React completes them.
  if (host.shouldSetTextContent(type, props)) rn.text = true;
  else {
    const kids = flatten(v.children !== undefined ? v.children : props.children);
    if (kids.length > 0) rn.children = mountAll(rn, kids, flatIds, flatLists, 0, kids.length, new Array(kids.length), null, rn.ctx, owner, rn, false);
  }
  try {
    rn.node = host.createInstance(type, props, root.container, ctx, rn);
    for (let i = 0; i < rn.children.length; i++) placeHost(rn.children[i], rn, null, true);
    if (host.finalizeInitialChildren(rn.node, type, props, root.container, ctx)) {
      layoutQueue.push({ inst: owner, slot: {}, fn: () => host.commitMount(rn.node, type, props, rn) });
    }
  } catch (err) {
    for (let i = 0; i < rn.children.length; i++) discard(rn.children[i]);
    throw err;
  }
  if (rn.ref) layoutQueue.push(refEntry(rn, rn.ref, owner));
  if (place) insertHost(parent, rn.node, before);
  return rn;
}

// A portal's children go into its container now, wherever the portal is.
function mountPortal(v, root, owner, into) {
  const rn = new HostPortal(root, v, into);
  root.host.preparePortalMount(rn.container);
  const kids = flatten(v.children);
  rn.children = mountAll(rn, kids, flatIds, flatLists, 0, kids.length, new Array(kids.length), null, rn.ctx, owner, rn, true);
  return rn;
}

// A ref is attached in the layout phase, to the public instance it then has.
function refEntry(rn, ref, owner) {
  return { rn, ref, inst: owner, get el() { return this.rn.dom; } };
}

// What a custom renderer's tree has no place for. A function renders
// nothing, as in React; a DOM node, a native What component or a DOM portal
// cannot go into the host.
function foreign(v) {
  if (typeof v !== 'function') {
    const what = typeof v.nodeType === 'number' ? 'a DOM node'
      : v.tag === '__portal' ? 'a react-dom portal'
      : typeof v.tag === 'function' && nativeType(v.tag._compatType ?? v.tag) !== undefined ? 'a native What component'
      : 'a native What element';
    throw Object.assign(
      new Error(`[what-react] A custom renderer's tree cannot render ${what}.` + (__DEV__ ? ' Its host (react-reconciler) holds only its own elements, texts and React components. Render DOM content outside it (beside a react-three-fiber <Canvas>, not in it), or with the renderer\'s own way into the page (drei\'s <Html>).' : '')),
      { code: 'ERR_RECONCILER_CHILD' },
    );
  }
  if (__DEV__) console.error('[what-react] Functions are not valid as a React child. This may happen if you return a component instead of <Component /> from render.');
  return holeOf(v);
}

// ---- Placing and removing host nodes ----

function insertHost(parent, node, before) {
  const root = parent.root;
  const host = root.host;
  touch(root);
  if (parent.container !== undefined) {
    if (before === null) host.appendChildToContainer(parent.container, node);
    else host.insertInContainerBefore(parent.container, node, before);
  } else if (before === null) host.appendChild(parent.node, node);
  else host.insertBefore(parent.node, node, before);
}

// Put the top-level nodes of `rn` into `parent` before `before`, or, with
// `initial`, append them to a parent that is being made.
function placeHost(rn, parent, before, initial) {
  if (rn.kind === KIND_COMPONENT) {
    const rendered = rn.inst.rendered;
    for (let i = 0; i < rendered.length; i++) placeHost(rendered[i], parent, before, initial);
  } else if (rn.kind === KIND_TEXT || (rn.kind === KIND_ELEMENT && rn.container === undefined)) {
    if (initial) parent.root.host.appendInitialChild(parent.node, rn.node);
    else insertHost(parent, rn.node, before);
  }
}

// The first host node of `rn` (none for a hole, nor for a portal, whose
// nodes are in another container).
function firstHost(rn) {
  if (rn.kind === KIND_COMPONENT) {
    const rendered = rn.inst.rendered;
    for (let i = 0; i < rendered.length; i++) {
      const node = firstHost(rendered[i]);
      if (node !== null) return node;
    }
    return null;
  }
  return rn.kind === KIND_TEXT || (rn.kind === KIND_ELEMENT && rn.container === undefined) ? rn.node : null;
}

function firstHostFrom(rns, from) {
  for (let i = from; i < rns.length; i++) {
    const node = firstHost(rns[i]);
    if (node !== null) return node;
  }
  return null;
}

// React's getHostSibling: the host node `inst`'s output goes before, the
// first node of what follows it, from its own list out to the element (or
// container) holding it; null at the end of that.
function hostAfter(inst) {
  let child = inst;
  let into = inst._in;
  while (into != null) {
    const list = into.kind === undefined ? into.rendered : into.children;
    let j = 0;
    while (j < list.length && list[j].inst !== child) j++;
    const node = firstHostFrom(list, j + 1);
    if (node !== null || into.kind !== undefined) return node;
    child = into;
    into = into._in;
  }
  return null;
}

// `rn` leaves `parent`: its cleanups and refs first (runtime.js teardown),
// then its top-level nodes leave their parent, a portal's its container;
// each of its elements gets detachDeletedInstance in the passive phase.
function removeHost(rn, parent) {
  /** @type {any[]} parent and node pairs */
  const leaving = [];
  removalsOf(rn, parent, leaving);
  teardown(rn);
  for (let i = 0; i < leaving.length; i += 2) {
    const from = leaving[i];
    const host = from.root.host;
    touch(from.root);
    if (from.container !== undefined) host.removeChildFromContainer(from.container, leaving[i + 1]);
    else host.removeChild(from.node, leaving[i + 1]);
  }
  if (released.length === 0) return;
  const gone = released.splice(0);
  passiveQueue.push({ inst: DETACHED, slot: {}, fn: () => { for (let i = 0; i < gone.length; i++) gone[i].root.host.detachDeletedInstance(gone[i].node); } });
}

/** The owner of the passive-phase entries that detach removed instances: never unmounted. */
const DETACHED = { unmounted: false, parent: null };

// What `rn` takes out of the host as it leaves `parent`: its top-level
// nodes, and what the portals inside it hold (React removes nothing else
// below a node that leaves).
function removalsOf(rn, parent, out) {
  if (rn.kind === KIND_COMPONENT) {
    const rendered = rn.inst.rendered;
    for (let i = 0; i < rendered.length; i++) removalsOf(rendered[i], parent, out);
  } else if (rn.kind === KIND_TEXT) out.push(parent, rn.node);
  else if (rn.kind === KIND_ELEMENT) {
    if (rn.container !== undefined) {
      for (let i = 0; i < rn.children.length; i++) removalsOf(rn.children[i], rn, out);
    } else {
      out.push(parent, rn.node);
      portalsIn(rn.children, out);
    }
  }
}

function portalsIn(rns, out) {
  for (let i = 0; i < rns.length; i++) {
    const rn = rns[i];
    if (rn.kind === KIND_COMPONENT) portalsIn(rn.inst.rendered, out);
    else if (rn.kind === KIND_ELEMENT) {
      if (rn.container !== undefined) removalsOf(rn, null, out);
      else portalsIn(rn.children, out);
    }
  }
}

// What a render made and never placed goes: its cleanups, nothing in the host.
function discard(rn) {
  const mark = released.length;
  teardown(rn);
  released.length = mark;
}

// The children of `old[from..to)` that leave (not marked `kept`), with the commit's mutations.
function leave(parent, old, from, to, kept) {
  mutations.push(() => {
    for (let i = from; i < to; i++) if (old[i]._kept !== kept) removeHost(old[i], parent);
  });
}

// What `inst` rendered goes, and a hole stands where it stood.
function resetHosted(inst) {
  const old = inst.rendered;
  const parent = inst._parentHost;
  inst.rendered = [holeOf(null)];
  if (old.length > 0) leave(parent, old, 0, old.length, 0);
}

// ---- Reconcile ----

let reconciles = 0;

/**
 * Diff the rendered nodes `old` in `parent` against the flat child list
 * `kids`, as runtime.js reconcile does: a child matches the old node in its
 * place (its key, or its index, in its own list) when the type is the same;
 * children render left to right; what leaves goes with the commit's
 * mutations; a new node is made whole and placed once, and a kept one is
 * moved only when the list's own order changed. `inst`: the component whose
 * output this is (its nodes go before what follows it, hostAfter); null for
 * an element's or a portal's children.
 */
function reconcileHost(parent, old, kids, ids, lists, ctx, owner, inst, into) {
  const oldLen = old.length;
  const newLen = kids.length;
  const result = new Array(newLen);
  if (oldLen === 0) return mountAll(parent, kids, ids, lists, 0, newLen, result, inst !== null ? hostAfter(inst) : null, ctx, owner, into, true);

  let start = 0;
  const min = oldLen < newLen ? oldLen : newLen;
  while (start < min) {
    const v = kids[start];
    const kind = kindOf(v);
    const rn = old[start];
    if (!stays(rn, v, kind, ids, lists, start)) break;
    result[start] = patchHost(rn, v, kind, ctx, owner);
    start++;
  }
  if (start === oldLen) {
    if (start === newLen) return result;
    return mountAll(parent, kids, ids, lists, start, newLen, result, inst !== null ? hostAfter(inst) : null, ctx, owner, into, true);
  }

  let oldEnd = oldLen;
  let newEnd = newLen;
  while (oldEnd > start && newEnd > start) {
    const at = newEnd - 1;
    const v = kids[at];
    if (!stays(old[oldEnd - 1], v, kindOf(v), ids, lists, at)) break;
    oldEnd--;
    newEnd--;
  }

  const kept = ++reconciles;
  if (newEnd === start) {
    patchTail(old, oldEnd, kids, newEnd, result, ctx, owner);
    leave(parent, old, start, oldEnd, kept);
    return result;
  }

  /** @type {Map<number | string, any>} */
  const byPlace = new Map();
  for (let i = start; i < oldEnd; i++) {
    const rn = old[i];
    rn._i = i;
    const place = slotOf(rn.list, rn.id);
    if (!byPlace.has(place)) byPlace.set(place, rn);
  }
  let lastPlaced = -1;
  try {
    for (let i = start; i < newEnd; i++) {
      const v = kids[i];
      const kind = kindOf(v);
      const id = ids !== null ? ids[i] : idOf(v, kind, i);
      const list = lists !== null ? lists[i] : null;
      const match = byPlace.get(slotOf(list, id));
      if (match !== undefined && match._kept !== kept && canPatch(match, v, kind)) {
        match._kept = kept;
        if (match._i < lastPlaced) match._move = true;
        else lastPlaced = match._i;
        result[i] = patchHost(match, v, kind, ctx, owner);
      } else {
        // Made whole, not placed yet.
        const rn = /** @type {any} */ (mountHost(v, kind, parent, false, null, ctx, owner, into));
        rn.id = id;
        rn.list = list;
        rn._i = -1;
        result[i] = rn;
      }
    }
    patchTail(old, oldEnd, kids, newEnd, result, ctx, owner);
  } catch (err) {
    for (let i = start; i < newEnd; i++) if (result[i]?._i === -1) discard(result[i]);
    throw err;
  }

  let ref = newEnd < newLen ? firstHostFrom(result, newEnd) : null;
  if (ref === null && inst !== null) ref = hostAfter(inst);
  leave(parent, old, start, oldEnd, kept);

  // What goes in (new, moved) goes before the first node after it that
  // stays: found right to left, placed left to right, as React places them.
  const places = [];
  for (let i = newEnd - 1; i >= start; i--) {
    const rn = result[i];
    if (rn._i === -1 || rn._move === true) {
      rn._move = false;
      places.push(ref, rn);
    } else {
      const first = firstHost(rn);
      if (first !== null) ref = first;
    }
  }
  while (places.length > 0) placeHost(places.pop(), parent, places.pop(), false);
  return result;
}

function patchTail(old, oldFrom, kids, newFrom, result, ctx, owner) {
  for (let i = oldFrom, at = newFrom; i < old.length; i++, at++) {
    const v = kids[at];
    result[at] = patchHost(old[i], v, kindOf(v), ctx, owner);
  }
}

function patchHost(rn, v, kind, ctx, owner) {
  switch (kind) {
    case KIND_ELEMENT:
      return v.tag === PORTAL ? patchPortal(rn, v, owner) : patchElement(rn, v, ctx, owner);
    case KIND_COMPONENT:
      // runtime.js renders it again (renderOutput hands it back here).
      return patchComponent(rn, v);
    case KIND_TEXT: {
      const text = typeof v === 'string' ? v : String(v);
      if (rn.text !== text) {
        const host = rn.root.host;
        touch(rn.root);
        host.commitTextUpdate(rn.node, rn.text, text);
        rn.text = text;
      }
      rn.vnode = v;
      return rn;
    }
  }
  rn.vnode = v;
  return rn;
}

function patchElement(rn, v, ctx, owner) {
  const root = rn.root;
  const host = root.host;
  const type = v.tag;
  const oldProps = rn.vnode.props || EMPTY_OBJ;
  const newProps = v.props || EMPTY_OBJ;
  rn.vnode = v;
  patchHostChildren(rn, v, newProps, owner);
  if (oldProps === newProps) return rn;
  // React 19 updates an element whose props are a new object, after its children.
  touch(root);
  if (typeof host.prepareUpdate === 'function') {
    const payload = host.prepareUpdate(rn.node, type, oldProps, newProps, root.container, ctx);
    if (payload != null) host.commitUpdate(rn.node, payload, type, oldProps, newProps, rn);
  } else host.commitUpdate(rn.node, type, oldProps, newProps, rn);
  const ref = newProps.ref || null;
  if (rn.ref !== ref) {
    // The old one with the commit's mutations, the new one in the layout phase.
    if (rn.ref) mutations.push(() => detachRef(rn));
    if (ref) layoutQueue.push(refEntry(rn, ref, owner));
    rn.ref = ref;
  }
  return rn;
}

function patchHostChildren(rn, v, props, owner) {
  const host = rn.root.host;
  if (host.shouldSetTextContent(v.tag, props)) {
    if (!rn.text) {
      if (rn.children.length > 0) leave(rn, rn.children, 0, rn.children.length, 0);
      rn.children = NO_RNODES;
      rn.text = true;
    }
    return;
  }
  if (rn.text) {
    rn.text = false;
    touch(rn.root);
    host.resetTextContent(rn.node);
  }
  const kids = flatten(v.children !== undefined ? v.children : props.children);
  if (kids.length === 0 && rn.children.length === 0) return;
  rn.children = reconcileHost(rn, rn.children, kids, flatIds, flatLists, rn.ctx, owner, null, rn);
}

function patchPortal(rn, v, owner) {
  if (v.containerInfo !== rn.container) {
    // Into another container: a portal of its own (React makes a new one).
    const next = mountPortal(v, rn.root, owner, rn._in);
    next.id = rn.id;
    next.list = rn.list;
    mutations.push(() => removeHost(rn, null));
    return next;
  }
  rn.vnode = v;
  const kids = flatten(v.children);
  rn.children = reconcileHost(rn, rn.children, kids, flatIds, flatLists, rn.ctx, owner, null, rn);
  return rn;
}

// ---- Hidden content ----

// What the boundary `inst` (index.js Offscreen) renders, hidden or shown in
// the host as runtime.js _setHidden hid or showed it: its top-level nodes,
// those a portal right below it holds, not those of a boundary inside it
// that hides them itself (React's hideOrUnhideAllChildren). Also run when
// it renders while hidden: a node that came since is hidden too.
function syncHidden(inst) {
  if (inst.unmounted) return;
  let hidden = (inst._hideMask | 0) !== 0;
  for (let p = inst.parent; p != null && !hidden; p = p.parent) {
    if (p.type === Offscreen && (p._hideMask | 0) !== 0) hidden = true;
  }
  if (!hidden && inst._hostHidden !== true) return;
  inst._hostHidden = hidden;
  const root = inst._hostRoot;
  touch(root);
  setHidden(inst.rendered, hidden, root.host);
}

function setHidden(rns, hidden, host) {
  for (let i = 0; i < rns.length; i++) {
    const rn = rns[i];
    if (rn.kind === KIND_COMPONENT) {
      const c = rn.inst;
      if (c.type === Offscreen && (c._hideMask | 0) !== 0) continue;
      setHidden(c.rendered, hidden, host);
    } else if (rn.kind === KIND_ELEMENT && rn.container !== undefined) {
      setHidden(rn.children, hidden, host);
    } else if ((rn.kind === KIND_ELEMENT || rn.kind === KIND_TEXT) && rn._hidden !== hidden) {
      rn._hidden = hidden;
      if (rn.kind === KIND_TEXT) {
        if (hidden) host.hideTextInstance(rn.node);
        else host.unhideTextInstance(rn.node, rn.text);
      } else if (hidden) host.hideInstance(rn.node);
      else host.unhideInstance(rn.node, rn.vnode.props || EMPTY_OBJ);
    }
  }
}

