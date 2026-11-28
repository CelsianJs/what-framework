/**
 * what-react/fibers — React's fiber tree, as a view of what-react's
 * instances and rendered nodes, for code that walks React's internals to
 * reach across renderers. its-fine does: react-three-fiber's <Canvas> and
 * react-konva's <Stage> find the component that rendered them (by the
 * useId() it called, in a fiber's hook list), collect the context providers
 * above it, and render them again inside their own root, so context crosses
 * from the page into the scene. A class's `this._reactInternals`, a custom
 * root's `current` and getPublicRootInstance read the same view.
 *
 * Installed by react-reconciler (reconciler.js). It is read-only and made as
 * it is read: each field is the instance's state of that moment, and there
 * is no alternate tree.
 */

import { KIND_TEXT, KIND_ELEMENT, KIND_PORTAL, KIND_COMPONENT, _getCurrentInstance } from './runtime.js';
import { Component, Activity } from './index.js';

// What hides content and keeps it (index.js Offscreen, which it does not
// export: an Activity renders one).
export const Offscreen = Activity({ mode: 'visible' }).type;

// React's fiber tags, those the view has.
const FUNCTION_COMPONENT = 0;
const CLASS_COMPONENT = 1;
const HOST_ROOT = 3;
const HOST_PORTAL = 4;
export const HOST_COMPONENT = 5;
const HOST_TEXT = 6;
const CONTEXT_PROVIDER = 10;
const OFFSCREEN_COMPONENT = 22;

/** @type {WeakMap<object, any>} */
const fibers = new WeakMap();

let installed = false;

/** @internal reconciler.js: a class instance's `_reactInternals` is its fiber. */
export function _installFibers() {
  if (installed) return;
  installed = true;
  Object.defineProperty(Component.prototype, '_reactInternals', {
    configurable: true,
    get() {
      return this._compatInst != null ? _fiberOf(this._compatInst) : undefined;
    },
  });
}

/** @internal The class instance a component instance renders (index.js keeps it in its first hook), or null. */
export function _classInstance(inst) {
  const hooks = inst.hooks;
  const instance = hooks !== null && hooks.length > 0 && hooks[0] !== undefined && hooks[0].value != null ? hooks[0].value.current : null;
  return instance != null && instance._compatInst === inst ? instance : null;
}

/** @internal The fiber of the component instance `inst`. */
export function _fiberOf(inst) {
  let fiber = fibers.get(inst);
  if (fiber === undefined) {
    fiber = new ComponentFiber(inst);
    fibers.set(inst, fiber);
  }
  return fiber;
}

// The fiber of a rendered node: a component's is its instance's.
function fiberOfNode(rn) {
  if (rn.kind === KIND_COMPONENT) return _fiberOf(rn.inst);
  let fiber = fibers.get(rn);
  if (fiber === undefined) {
    fiber = new HostFiber(rn);
    fibers.set(rn, fiber);
  }
  return fiber;
}

// The fiber of what holds a list (an instance's or a rendered node's `_in`):
// a component, an element's or a portal's rendered node, or a page root
// (what-react's createRoot, which has its container and its nodes).
function fiberOfHolder(into) {
  if (into == null) return null;
  if (typeof into.hookIndex === 'number') return _fiberOf(into);
  if (into.kind !== undefined) return fiberOfNode(into);
  if (into.container !== undefined && Array.isArray(into.rns)) {
    let fiber = fibers.get(into);
    if (fiber === undefined) {
      fiber = new PageRootFiber(into);
      fibers.set(into, fiber);
    }
    return fiber;
  }
  return null;
}

// The list a fiber's children are in.
function listOf(fiber) {
  return fiber._inst !== undefined ? fiber._inst.rendered : fiber._rn !== undefined ? fiber._rn.children : fiber._root.rns;
}

// The fiber of the first node of `list` from `from` on that has one (a hole has none).
function fiberFrom(list, from) {
  for (let i = from; i < list.length; i++) {
    const rn = list[i];
    if (rn.kind === KIND_COMPONENT || rn.kind === KIND_ELEMENT || rn.kind === KIND_TEXT || rn.kind === KIND_PORTAL) return fiberOfNode(rn);
  }
  return null;
}

// The child of `subject` (an instance or an element's rendered node) on the
// way down to the component that renders now. React's tree has it as soon
// as that component renders (its-fine looks for the component from inside
// its render); here a list is the parent's once it has mounted.
function renderingChild(subject) {
  let node = _getCurrentInstance();
  while (node != null) {
    const into = node._in;
    if (into === subject) return typeof node.hookIndex === 'number' ? _fiberOf(node) : fiberOfNode(node);
    node = into;
  }
  return null;
}

// The fiber after `self` (an instance, or a rendered node) in its parent's list.
function siblingOf(parent, self) {
  if (parent === null) return null;
  const list = listOf(parent);
  for (let i = 0; i < list.length; i++) {
    if (list[i] === self || list[i].inst === self) return fiberFrom(list, i + 1);
  }
  return null;
}

// The hook list React keeps on a fiber: each slot's value, linked.
function hookList(hooks) {
  /** @type {{ memoizedState: any, next: any } | null} */
  let next = null;
  if (hooks === null) return null;
  for (let i = hooks.length - 1; i >= 0; i--) {
    if (hooks[i] !== undefined) next = { memoizedState: hooks[i].value, next };
  }
  return next;
}

class ComponentFiber {
  constructor(inst) {
    this._inst = inst;
    this.alternate = null;
  }

  get tag() {
    const inst = this._inst;
    const type = inst.type;
    if (inst._hostRoot !== undefined && inst._hostRoot.inst === inst) return HOST_ROOT;
    if (type === Offscreen) return OFFSCREEN_COMPONENT;
    if (type._context !== undefined && type._context.Provider === type) return CONTEXT_PROVIDER;
    return _classInstance(inst) !== null ? CLASS_COMPONENT : FUNCTION_COMPONENT;
  }

  // A provider's type is its context (React 19).
  get type() {
    const type = this._inst.type;
    return type._context !== undefined && type._context.Provider === type ? type._context : type;
  }

  get elementType() {
    return this.type;
  }

  get key() {
    return this._inst.key;
  }

  get stateNode() {
    const inst = this._inst;
    if (inst._hostRoot !== undefined && inst._hostRoot.inst === inst) return inst._hostRoot;
    // React's OffscreenInstance: bit 1 of `_visibility` is set while it shows.
    if (inst.type === Offscreen) return { _visibility: (inst._hideMask | 0) === 0 ? 1 : 0 };
    return _classInstance(inst);
  }

  get memoizedProps() {
    return this._inst.props;
  }

  get pendingProps() {
    return this._inst.props;
  }

  get memoizedState() {
    return hookList(this._inst.hooks);
  }

  get return() {
    const inst = this._inst;
    return fiberOfHolder(inst._in) ?? (inst.parent != null ? _fiberOf(inst.parent) : null);
  }

  get child() {
    return renderingChild(this._inst) ?? fiberFrom(this._inst.rendered, 0);
  }

  get sibling() {
    return siblingOf(this.return, this._inst);
  }
}

class HostFiber {
  constructor(rn) {
    this._rn = rn;
    this.alternate = null;
    this.memoizedState = null;
  }

  get tag() {
    const rn = this._rn;
    return rn.kind === KIND_TEXT ? HOST_TEXT : rn.kind === KIND_PORTAL || rn.container !== undefined ? HOST_PORTAL : HOST_COMPONENT;
  }

  get type() {
    return this.tag === HOST_COMPONENT ? this._rn.vnode.tag : null;
  }

  get elementType() {
    return this.type;
  }

  get key() {
    return this._rn.key ?? null;
  }

  // The host instance (a custom renderer's), the DOM node, or a portal's container.
  get stateNode() {
    const rn = this._rn;
    if (this.tag === HOST_PORTAL) return { containerInfo: rn.container };
    return rn.node !== undefined ? rn.node : rn.dom;
  }

  get memoizedProps() {
    const rn = this._rn;
    return rn.kind === KIND_TEXT ? rn.text : rn.vnode.props;
  }

  get pendingProps() {
    return this.memoizedProps;
  }

  get return() {
    return fiberOfHolder(this._rn._in);
  }

  get child() {
    const children = this._rn.children;
    return children === undefined ? null : renderingChild(this._rn) ?? fiberFrom(children, 0);
  }

  get sibling() {
    return siblingOf(this.return, this._rn);
  }
}

// A root of what-react's DOM renderer: its stateNode has the container, as
// React's FiberRoot has containerInfo.
class PageRootFiber {
  constructor(root) {
    this._root = root;
    this.tag = HOST_ROOT;
    this.type = null;
    this.elementType = null;
    this.key = null;
    this.alternate = null;
    this.memoizedState = null;
    this.memoizedProps = null;
    this.return = null;
    this.sibling = null;
    this.stateNode = { containerInfo: root.container };
  }

  get child() {
    return fiberFrom(this._root.rns, 0);
  }
}
