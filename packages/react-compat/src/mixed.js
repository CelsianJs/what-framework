/**
 * what-react/mixed — native What components and React components in one tree.
 *
 * What the what-react Vite plugin compiles plain JSX to when an app mixes the
 * two (see MIXED.md):
 *
 * - In a native file, a JSX element whose tag comes from React (an npm
 *   package that depends on react, or a file of the app that imports react)
 *   becomes an island: `<ReactIsland view={() => createElement(...)} />`.
 *   Everything inside that element follows React's rules: props are values,
 *   built again whenever a signal they read changes, and the React tree is
 *   reconciled, so its state survives.
 * - A native component rendered inside a React tree (in an island, or in a
 *   file that imports react) becomes `createElement(native(Comp), props)`.
 *   It runs once, as native components do, and keeps its state; each React
 *   render hands it the new prop values, which it reads as live props.
 *
 * Context crosses both ways: a React tree inside a native component inside a
 * React tree finds the providers above it, and a native component inside a
 * React tree finds the What context of the native code around the island.
 */

import { h, signal, batch, untrack, getOwner, runWithOwner, createRoot, onCleanup } from 'what-core';
import { isVNode, _provide, isHydrating, _claimRegion, _placedNamespace, _svgOnlyTag, __DEV__ } from 'what-core/internal';
import { _$createComponent, _installVNodeRuntime, _installForeignRows, _$childrenChanged, _setForeignComponent, _delegatedWalk } from 'what-core/render';
import { createElement as element, Fragment } from './index.js';
import {
  HOST, _island, _claimIsland, _setIslandClaim, _getCurrentInstance, _outsideRender, runInCommit, _flushUnmounted, _nativeBuilder, nativeType,
  _vnodeIsland, renderInstance, _flushPendingPassive, _mountMarked, _flushWithin, unmountIsland, _hostInstance, _commitPlaced, _whenCommitted,
  _adoptIsland, _childPlaces, _setPlaces, SVG_NS, MATH_NS, MATH,
} from './runtime.js';
import { serverIsland } from './server.js';
import { installIslandHydration, unwrapRows, unwrapSlot } from './hydrate.js';
import { tree, slotTree } from './tree-id.js';
import { _setNativeWalk } from './events.js';

// A binding of this module's own, not a re-export: a React file imports it
// (what-react's plugin lowers its JSX to it), and with it keeps this module's
// install of the hole rows below, also where no native file renders a React
// tag.
export const createElement = element;
export { Fragment };
export { _$effect, _$memo, _$callback, _$context, _$style, _$handler, _$ref, _$hostProps, _$dispatch } from './translated.js';

/**
 * Hydrating islands by adopting the server's HTML: an island takes the
 * elements and text the server rendered for it instead of building them
 * again (hydrate.js), so focus, typed text and whatever else hangs on those
 * nodes survive. The entry that hydrates a server-rendered page calls it
 * once, before hydrate(); what-react's Vite plugin adds the call to the
 * modules what-compiler compiles for hydration. A page that never hydrates
 * does not carry the code. Without it, an island renders in the browser and
 * replaces the server's HTML.
 */
export function _hydrateIslands() {
  installIslandHydration();
  // A hole's React elements take the server's nodes too (holeRows), and so do
  // the ones a native component places (CompatSlot).
  adoptHole = (value, scope, open, close) => {
    const rowIds = unwrapRows(value, open, close);
    if (rowIds === null) return null;
    // Markers of its own around the server's nodes, which it takes once the
    // walk is done.
    const host = /** @type {Node} */ (close.parentNode);
    const start = host.insertBefore(document.createComment('w$'), open.nextSibling);
    const end = host.insertBefore(document.createComment('/w$'), close);
    return holeRows(false, scope, (view) => {
      const inst = _adoptIsland(view, start, end, _hostInstance(), scope, placeMode(host));
      // Each row is the island it was on the server (hydrate.js claimNode).
      inst._rowIds = rowIds;
      return inst;
    }, value);
  };
  adoptSlot = (view, region, parent, owner, path) => {
    unwrapSlot(region[0], region[1]);
    const inst = _adoptIsland(view, region[0], region[1], parent, owner, placeMode(region[1].parentNode));
    // Its tree ids start where the server's for what the slot holds did
    // (hydrate.js adopt).
    inst._tree = path;
    return inst;
  };
  slotPath = (index) => slotTree(tree, index);
  _claimIslands();
}

/**
 * Hydrating islands without adopting the server's HTML: each island claims
 * the server's region for its own and renders over it in the browser. What
 * `reactCompat({ hydrateIslands: false })` installs; _hydrateIslands()
 * includes it. A page that only mounts does not carry the code.
 */
export function _claimIslands() {
  hydrating = _claimIsland;
}

/**
 * The standalone entry's (mixed-entry.js) half: where no hydration was
 * installed, the first island a hydrating page reaches installs `install`.
 * @internal
 */
export function _installIslandHydration(install) {
  if (hydrating === null && isHydrating()) install();
}

// How an island is placed before it mounts (runtime.js _island): on the
// server, as its HTML (server.js; a client build does not carry the server
// renderer: what-react's Vite plugin puts a stand-in for server.js there,
// whose serverIsland renders nothing), and while a page hydrates, as the
// hydrating entry installed (_claimIslands). A React element native code
// places (a value a React file made) is an island the same way.
/** @type {((view: any, svg: any, parent: any, owner: any) => any) | null} */
let hydrating = null;
_setIslandClaim((view, svg, parent, owner) => {
  const html = serverIsland(view);
  if (html !== undefined) return html;
  if (hydrating !== null) return hydrating(view, svg, parent, owner);
  if (__DEV__ && isHydrating()) {
    console.warn('[what-react] A React island is hydrating without its hydration installed, so it is built again instead of claiming the server\'s HTML. what-react\'s Vite plugin installs it; a build without the plugin imports what-react/hydrate-islands (or what-react/claim-islands, to hydrate without adopting the server\'s HTML) before hydrate().');
  }
  return undefined;
});

// A hydrating page has what-core's vnode renderer: its walk claims with it a
// React element that native code placed in a hole (a value a React file
// made), which what-react's own elements do not install (runtime.js
// _vnodeOf). Holding what-core's vnode producer here keeps it in every page
// that hydrates.
/** @type {any} */ (_claimIslands)._vnode = h;

// =====================================================================
// React inside native
// =====================================================================

/**
 * A React element tree placed by native code. `view` returns what-react
 * elements; it is called again whenever a signal it read changes.
 * `svg` says the island stands inside an <svg> element.
 */
export function ReactIsland(props) {
  // On the server: the island's HTML (the island claim above).
  return _island(props.view, props.svg === true || placeMode(null));
}

/**
 * The host mode of a React tree native code places in `parent` (runtime.js
 * mountElement): the namespace of that element; where it is not one yet (a
 * fragment the tree is built in, null), the namespace compiled JSX placed the
 * native code in (what-core _$inNs: a component called inside an <svg> or a
 * <math>, and what it builds), else null: there an element only SVG has
 * (`g`, `path`, `circle`: what-core's SVG_TAG) is SVG, and so is what it
 * holds, and anything else HTML, as what-core's vnode renderer creates an
 * element it places with no parent.
 */
function placeMode(parent) {
  if (parent != null && parent.nodeType === 1) {
    const ns = parent.namespaceURI;
    return ns === SVG_NS ? parent.localName !== 'foreignObject' : ns === MATH_NS && MATH;
  }
  const ns = _placedNamespace();
  return ns === null ? null : ns === SVG_NS ? true : ns === MATH_NS ? MATH : false;
}
_setPlaces((tag) => (_svgOnlyTag.test(tag) ? SVG_NS : tag === 'math' ? MATH_NS : null), placeMode);

// A React root's listener runs native What's delegated handlers below it
// where they stand on the event's path, between React's own (events.js).
_setNativeWalk(_delegatedWalk);

// A React component object that native code renders where the plugin could
// not tell it is React's (a tag held in a binding, `<props.as />`, a
// component a store hands over): a memo(), forwardRef(), lazy(), a context
// or its provider (React's `$$typeof`), a class marked `isReactComponent`.
// what-core runs it through its bridge (render.js _toFunctionComponent),
// the island an element of it renders as in native code.
{
  const bridges = new WeakMap();
  _setForeignComponent((toFunction) => (type) => {
    if (type == null || (type.$$typeof === undefined && !type.prototype?.isReactComponent)) return toFunction(type);
    let bridge = bridges.get(type);
    if (bridge === undefined) {
      bridge = element(type, {}).tag;
      bridges.set(type, bridge);
    }
    return bridge;
  });
}

// React elements that native code places in a hole itself (a What component
// mapping an array to React elements, `{rows(order())}`) render as the
// children of a React container that stands in the hole: what-react's own
// reconciler renders the hole's value there, as a component renders what it
// returns (runtime.js _mountMarked), so keys, arrays, fragments, the SVG
// namespace, refs, the commit's order, error boundaries and Suspense follow
// React's rules as they do anywhere else in what-react.
//
// what-core's regions hand a value that holds a React element to these rows
// (vnode-renderer.js _installForeignRows), in every program: with what-core's
// own vnode renderer or without it (a client build whose native code makes
// no vnode, where this module installs what-react's: a vnode renders as an
// island, runtime.js _vnodeIsland), and whichever installed first. A value
// with none (native vnodes, text) is what-core's again. While a page
// hydrates, the rows take the server's nodes for the hole's elements
// (_hydrateIslands installs that: unwrapRows), as an island takes its own.
//
// Each run of the hole is a commit of its own, run untracked (a signal a
// React callback reads is not the hole's). What the commit queued inside the
// container (an error boundary's fallback, a Suspense boundary's) renders
// before the run returns; what waits elsewhere waits for its own flush. An
// error no boundary catches unmounts the container and is reported, as React
// unmounts a root, once the commit is done. The container goes with the
// owner the hole was created under, at once: what-core takes that owner's
// nodes out of the page as it goes, so a commit running then sets nothing
// more up on them, and a ref or effect that stopped it has its cleanup run
// as it returns. (React finishes such a commit on nodes in the page.)
// With no vnode renderer of what-core's in the program, what-react's: a vnode
// renders as an island of its own. First, so the rows below wrap the ones
// installed with it.
if (Object.getPrototypeOf(element('i', null))._$r === _vnodeIsland) _installVNodeRuntime(_vnodeIsland, null, undefined, undefined);
/** @type {(value: any, scope: any, open: Comment, close: Comment) => any} */
let adoptHole = () => null;
_installForeignRows((keyedRows) => {
  const rows = (/** @type {any} */ value, /** @type {any} */ last, /** @type {boolean} */ svg, /** @type {any} */ scope, /** @type {any} */ end, /** @type {any} */ adopted) => {
    if (end === undefined) {
      // The rows this module made, which a region hands back on its next run.
      const ours = last !== null && last.hole === true;
      if (hasElement(value)) {
        if (ours) return last;
        if (last !== null) last.remove();
        return holeRows(svg, scope);
      }
      if (ours) {
        last.remove();
        last = null;
      }
    }
    return keyedRows === null ? null : keyedRows(value, last, svg, scope, end, adopted);
  };
  rows.adopt = (/** @type {any} */ value, /** @type {any} */ scope, /** @type {Comment} */ open, /** @type {Comment} */ close) => (hasElement(value) ? adoptHole(value, scope, open, close) : null);
  return rows;
});

// Whether `value` (a hole's value) holds a what-react element.
function hasElement(value) {
  if (Array.isArray(value)) return value.some(hasElement);
  return value != null && value._compat === true;
}

// The container of one hole. `update` renders `value` before `marker`;
// `remove` unmounts it (the hole's value holds no React element any more).
// With `adopt` (a hydrating region's, _hydrateIslands), the container is
// `adopt(view)`, which takes the server's nodes for the region's first value
// `first` once the walk is done, as an island does.
function holeRows(svg, scope, adopt, first) {
  /** @type {any} */
  let inst = null;
  let value;
  // A top-level unkeyed fragment stands for the children it holds, as React
  // reads a root's: `<><A /></>` and `[<A />]` keep the same A.
  const view = () => (value != null && value.type === Fragment && value.key == null ? value.props.children : value);
  const unmount = () => {
    const was = inst;
    if (was === null) return;
    inst = null;
    runInCommit(() => {
      unmountIsland(was);
      // Its nodes, and its markers, out of the page.
      for (let n = was.start, next; n !== null; n = next) {
        next = n === was.end ? null : n.nextSibling;
        n.remove();
      }
    });
    _flushUnmounted();
  };
  // Unmounting is a commit: the last one's passive effects run first.
  const remove = () => {
    _flushPendingPassive();
    unmount();
  };
  // The native owner went, and what-core took its nodes out of the page with
  // it: in a commit (a row's cleanup stopped it), what the commit has not set
  // up yet is never set up on nodes out of the page, and what it did is
  // cleaned up now.
  if (scope != null) runWithOwner(scope, () => onCleanup(remove));
  const reports = (i) => {
    i._errorHandler = (error) => {
      if (typeof reportError === 'function') reportError(error);
      else console.error(error);
      _whenCommitted(unmount);
    };
    return i;
  };
  const mount = (host, marker) => {
    inst = reports(_mountMarked(view, host, marker, _hostInstance(), scope, svg ? true : placeMode(host)));
  };
  if (adopt !== undefined) {
    value = first;
    inst = reports(adopt(view));
  }
  return {
    hole: true,
    update(host, marker, next) {
      value = next;
      untrack(() => {
        _flushPendingPassive();
        if (inst === null) mount(host, marker);
        const at = inst;
        _commitPlaced(at.end, () => renderInstance(at));
        _flushWithin(at);
      });
      // A select whose options these are writes its value again.
      _$childrenChanged(host);
    },
    remove,
  };
}

// =====================================================================
// Native inside React
// =====================================================================

const nativeWrappers = new WeakMap();

/**
 * The React component that renders the native What component `Comp`. The
 * same function for the same component, so React keeps its instance. Called
 * as a plain function (a library that calls what it was handed), it is
 * `Comp`.
 */
export function native(Comp) {
  let wrapper = nativeWrappers.get(Comp);
  if (wrapper === undefined) {
    /** @this {unknown} */
    const w = function NativeComponent(props, ref) {
      const inst = _getCurrentInstance();
      if (inst !== null && rendersAs(inst.type, w)) return renderNative(inst, Comp, withRef(props, ref));
      return new.target !== undefined ? Reflect.construct(Comp, arguments) : Comp.apply(this, arguments);
    };
    wrapper = w;
    wrapper.displayName = Comp.displayName || Comp.name || 'NativeComponent';
    wrapper._whatNative = Comp;
    nativeWrappers.set(Comp, wrapper);
  }
  return wrapper;
}

// Whether the compat component `type` renders `fn` as itself: `fn`, or a
// memo() or forwardRef() of it, at any depth.
function rendersAs(type, fn) {
  return nativeType(type) === fn;
}

// The props a native component gets from a forwardRef() of it, which hands
// the ref apart: the ref is one of them again, as when an element of the
// native component itself is given one.
function withRef(props, ref) {
  return ref == null ? props : { ...props, ref };
}

// Functions nativeValue() hands on as they are.
const asTheyAre = new WeakSet();

/**
 * A component translate mode made native (translate.js): marked as native,
 * so React code that renders it (an element of it, by value, on the server
 * and while hydrating) mounts it once, as native() mounts a component.
 * @template {Function} T
 * @param {T} Comp
 * @returns {T}
 */
export function _$translated(Comp) {
  /** @type {any} */ (Comp)._whatNative = Comp;
  return Comp;
}

/**
 * The first statement of a translated component: whether what-react is
 * rendering it as a React component (an element of it in a React tree), in
 * which case it returns _$renderNative(Comp, props), its native leaf.
 * @param {Function} Comp
 */
export function _$inReact(Comp) {
  const inst = _getCurrentInstance();
  return inst !== null && rendersAs(inst.type, Comp);
}

/** @param {Function} Comp @param {any} props */
export function _$renderNative(Comp, props) {
  return renderNative(_getCurrentInstance(), Comp, props);
}

// The native children of a translated component, placed in a React tree.
function NativeChildren(/** @type {{ get: () => any }} */ props) {
  return props.get();
}

/**
 * The children a translated component hands a React element
 * (`<Ctx.Provider value={v}>{children}</Ctx.Provider>`): a React element of a
 * native leaf that builds them once, where React mounts it, so the native
 * components among them find the React context around them.
 * @param {() => any} get
 */
export function _$children(get) {
  return element(native(NativeChildren), { get });
}

/**
 * A native component of the app that native code (or a React file) hands
 * React code as a value, `components={{ a: Link }}` or `rowComponent={Row}`
 * (what-react's plugin wraps it): React renders it as native() renders it,
 * once, keeping its state. A React component, a class and anything that is
 * not a function are given as they are.
 */
export function nativeValue(value) {
  if (typeof value !== 'function' || asTheyAre.has(value)) return value;
  const known = nativeWrappers.get(value);
  if (known !== undefined) return known;
  const proto = value.prototype;
  if (value._compatType !== undefined || value.$$typeof !== undefined || value._whatNative !== undefined
    || (proto != null && (proto.isReactComponent || typeof proto.render === 'function'))
    || /^class\b/.test(Function.prototype.toString.call(value))) {
    asTheyAre.add(value);
    return value;
  }
  return native(value);
}

/**
 * `native()` for a component a React file imports: the import is read when
 * the element renders, never while the module is evaluated, so an import
 * cycle cannot hand over a binding that is not initialized yet.
 */
export function nativeRef(get, name) {
  const wrapper = function NativeComponent(props, ref) {
    return renderNative(_getCurrentInstance(), get(), withRef(props, ref));
  };
  wrapper.displayName = name || 'NativeComponent';
  wrapper._whatNative = true;
  wrapper._getNative = get;
  return wrapper;
}

function renderNative(inst, Comp, props) {
  let leaf = inst._leaf;
  if (leaf !== undefined && leaf.Comp === Comp) {
    leaf.update(props);
    return leaf.node;
  }
  // Another component (a hot update): build it again.
  if (leaf !== undefined) leaf.dispose();
  leaf = inst._leaf = createLeaf(inst, Comp, props);
  inst._dispose = () => leaf.dispose();
  return leaf.node;
}

// Whether a value is something React renders (an element, a node, or a list
// holding one), which a native component has to place through React's
// reconciler to keep React state and context.
function isRich(value) {
  if (value == null || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) if (isRich(value[i])) return true;
    return false;
  }
  return isVNode(value) || typeof value.nodeType === 'number';
}

// A function a native component should always call in its latest version (an
// event handler, an accessor), as opposed to a component it renders.
function isCallback(value) {
  return typeof value === 'function' && value._compatType === undefined && value.$$typeof === undefined
    && !(value.prototype != null && (value.prototype.isReactComponent || value.prototype.render));
}

function nativeOwnerOf(inst) {
  for (let p = inst; p != null; p = p.parent) {
    if (p._nativeOwner !== undefined) return p._nativeOwner;
  }
  return null;
}

// What what-core marks a props object of its own with (what-core dom.js
// PROPS): 2 for one whose keys can arrive after its component ran.
const PROPS_MARK = Symbol.for('what-core.props.v1');
const readOnly = (_target, key) => {
  throw new TypeError(`Cannot assign to read only property '${String(key)}' of props`);
};

/**
 * A native component mounted once for a compat instance. Its props object has
 * a getter per prop: a plain value reads a signal the next React render
 * writes; a callback is a stable function that calls the latest one; a React
 * element (children, a slot prop) is a placeholder the native component
 * places, filled by React's reconciler with the latest elements.
 *
 * A prop the React parent passes on a later render, and not on the first,
 * reaches the component where it reads it, in place: a read of a key the
 * props do not hold yet reads a signal of its own (undefined until the key
 * comes), what-core takes such a key for a live prop (the props are marked
 * 2: dom.js _isLiveProp), and the key's getter is defined once it comes. A
 * copy or spread of the props made before then (`{...props}`, a rest
 * element) holds the keys it saw.
 *
 * Several children (an array holding an element) are an array with one
 * placeholder per child, so the native component can count them, index them
 * and place each where it wants. As h() hands children to a native
 * component, nested arrays are flattened and empty children (null, false)
 * are left out. Each placeholder is keyed by the child's place in React's
 * list (its key, or its index), so what-core keeps the placed ones when the
 * list changes, and React state inside them survives.
 */
function createLeaf(inst, Comp, first) {
  /** @type {Record<string, any>} */
  let current = first;
  /** @type {Set<string>} The keys the React parent passed, on any render. */
  const keys = new Set();
  /** @type {Map<string, any>} */
  const cells = new Map();
  /** @type {Map<string, any>} */
  const slots = new Map();
  /** @type {Map<string, { array: any[], slots: any[] }>} prop → its list of placeholders */
  const lists = new Map();
  /** @type {Map<string, Function>} */
  const callbacks = new Map();
  // How many slots it made: the next one's index (slotPath).
  let made = 0;
  // A plain object marked as what-core's props (dom.js _markProps): what-core
  // takes it as the component's own and keeps its getters (render.js
  // ownProps), and the component sees an ordinary object, as React's props are.
  const target = Object.defineProperty({}, PROPS_MARK, { value: 2 });
  const cellOf = (key) => {
    let cell = cells.get(key);
    if (cell === undefined) {
      cell = signal(undefined);
      cells.set(key, cell);
    }
    return cell;
  };
  const pass = (key) => {
    keys.add(key);
    Object.defineProperty(target, key, { get: () => cellOf(key)(), enumerable: true, configurable: true });
  };
  // A key it does not hold, nor Object.prototype: one the parent may pass
  // later. what-core's own markers (`_$slots`) are none.
  const later = (t, key) => typeof key === 'string' && !(key in t) && !key.startsWith('_$');
  /** @type {ProxyHandler<object>} */
  const handler = {
    get: (t, key, receiver) => (later(t, key) ? cellOf(/** @type {string} */ (key))() : Reflect.get(t, key, receiver)),
  };
  // Read-only, as what-core makes every component's props in development
  // (it freezes them; these can still grow).
  if (__DEV__) handler.set = handler.defineProperty = handler.deleteProperty = readOnly;
  const live = new Proxy(target, handler);

  const shown = (key, value) => {
    if (isRich(value)) return Array.isArray(value) ? listFor(key, value).array : slotFor(key, value).vnode;
    if (lists.has(key)) dropList(key);
    if (isCallback(value)) {
      let call = callbacks.get(key);
      if (call === undefined) {
        /** @this {unknown} */
        call = function (...args) {
          const fn = current[key];
          return typeof fn === 'function' ? fn.apply(this, args) : undefined;
        };
        callbacks.set(key, call);
      }
      return call;
    }
    return value;
  };

  // `rowKey`: the key of a placeholder that is one of a list.
  const slotFor = (key, value, rowKey) => {
    let slot = slots.get(key);
    if (slot === undefined) {
      slot = { key, inst, value, mounts: new Set(), vnode: null, path: slotPath !== null ? slotPath(made++) : null };
      // CompatSlot returns its DOM, as a compiled component does. what-core's
      // declared Component type admits vnode children only, hence the cast.
      const Slot = /** @type {import('what-core').Component<{ slot: object }>} */ (/** @type {unknown} */ (CompatSlot));
      slot.vnode = rowKey === undefined ? h(Slot, { slot }) : h(Slot, { slot, key: rowKey });
      slots.set(key, slot);
    } else {
      slot.value = value;
    }
    return slot;
  };

  // The placeholders for a list of children. The same array as last time
  // when the list has the same children in the same places, so the native
  // component sees a change only when one came, went or moved.
  const listFor = (key, values) => {
    const array = [];
    const used = [];
    for (const { child, id } of _childPlaces(values)) {
      const slot = slotFor(key + '\0' + id, child, id);
      used.push(slot);
      array.push(slot.vnode);
    }
    const last = lists.get(key);
    if (last !== undefined) {
      let same = last.array.length === array.length;
      for (let i = 0; same && i < array.length; i++) same = last.array[i] === array[i];
      if (same) return last;
      // A child that left: its elements unmount now, with this render.
      const kept = new Set(used);
      for (const slot of last.slots) if (!kept.has(slot)) dropSlot(slot);
    }
    const list = { array, slots: used };
    lists.set(key, list);
    return list;
  };

  const dropSlot = (slot) => {
    slots.delete(slot.key);
    slot.value = null;
    for (const m of slot.mounts) patchSlot(m);
  };

  const dropList = (key) => {
    const list = lists.get(key);
    if (list === undefined) return;
    lists.delete(key);
    for (const slot of list.slots) dropSlot(slot);
  };

  for (const key in first) {
    cells.set(key, signal(shown(key, first[key])));
    pass(key);
  }

  /** @type {(() => void) | null} */
  let dispose = null;
  const owner = nativeOwnerOf(inst.parent);
  const node = _outsideRender(() => untrack(() => runWithOwner(owner, () => createRoot((d) => {
    dispose = d;
    // The native subtree's compat host: React trees placed in it find their
    // context through this instance.
    _provide(HOST, inst);
    return _nativeBuilder !== null ? _nativeBuilder(Comp, live) : _$createComponent(Comp, live, null);
  }))));

  return {
    Comp,
    node,
    update(next) {
      current = next;
      untrack(() => batch(() => {
        for (const key in next) if (!keys.has(key)) pass(key);
        for (const key of keys) {
          const value = next[key];
          const cell = cellOf(key);
          if (isRich(value) && Array.isArray(value)) {
            const list = listFor(key, value);
            for (const slot of list.slots) for (const m of slot.mounts) patchSlot(m);
            if (cell.peek() !== list.array) cell(() => list.array);
          } else if (isRich(value)) {
            if (lists.has(key)) dropList(key);
            const slot = slotFor(key, value);
            for (const m of slot.mounts) patchSlot(m);
            if (cell.peek() !== slot.vnode) cell(() => slot.vnode);
          } else {
            const v = shown(key, value);
            cell(() => v);
          }
        }
      }));
    },
    dispose() {
      const d = dispose;
      dispose = null;
      if (d !== null) d();
    },
  };
}

// How the React elements of a slot take the server's nodes while the native
// component that places them hydrates (the region the server wrote for them,
// hydrate.js unwrapSlot), once the hydrating entry installed it
// (_hydrateIslands).
/** @type {((view: () => any, region: [Comment, Comment], parent: any, owner: any, path: any) => any) | null} */
let adoptSlot = null;
// The path the `index`th slot of a native component gives the tree ids of
// what it holds while the component hydrates: taken where the React render
// hands its elements over, at the component's place, as the server took it
// (server.js nativeComponent).
/** @type {((index: number) => any) | null} */
let slotPath = null;

/**
 * Where a native component places React elements it was handed: the slot's
 * latest elements, reconciled in place, under the compat instance that
 * handed them over and the What owner where they are placed (native
 * components below are created there). They render as an island's between
 * the slot's markers: a component in it that renders no node finds its place
 * there (runtime.js placeFromSiblings). Built before the native component
 * places it, in the namespace its place names, if any (placeMode).
 */
function CompatSlot(props) {
  const slot = props.slot;
  const view = () => slot.value;
  // While the native component hydrates: the region the server wrote
  // around what the elements render (server.js nativeComponent) is the
  // slot's, and they take its nodes once the walk is done, as an island
  // does.
  const region = adoptSlot !== null && isHydrating() ? _claimRegion() : null;
  /** @type {DocumentFragment | null} */
  let frag = null;
  /** @type {any} */
  let inst;
  if (region !== null) {
    inst = /** @type {NonNullable<typeof adoptSlot>} */ (adoptSlot)(view, region, slot.inst, getOwner(), slot.path);
  } else {
    frag = document.createDocumentFragment();
    inst = _mountMarked(view, frag, null, slot.inst, getOwner(), placeMode(null));
    untrack(() => runInCommit(() => renderInstance(inst)));
  }
  slot.mounts.add(inst);
  onCleanup(() => {
    slot.mounts.delete(inst);
    unmountIsland(inst);
  });
  return frag;
}

function patchSlot(inst) {
  if (inst.end.parentNode !== null) renderInstance(inst);
}
