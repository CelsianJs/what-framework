// Components: the vnodes compiled JSX and h() make for them, building one
// under its own owner, and what happens when one throws or suspends while it
// is built. Part of the renderer (../render.js).

import { untrack, _componentOwner, _holdUser, _releaseUser, _runOwned, _disposeOwner, _handleError, _handlePending, _isNotReady, _adoptOwner, _isDisposed, HANDLED, _devAnchor, _devError, _devMounted, _devNewContent, memo, onCleanup, runWithOwner, __DEV__, __devtools } from '../reactive.js';
import { _installLazyChildren, _copyProps, _copyProp, _setOwnProp, _isOwnProps, _markProps, _ownProps, PROPS, _handleNavigationSignal, _selectsFor, _installVNodeLazyProps } from '../dom.js';
import { FIELD_TAGS } from '../markup-rules.js';
import { report, _thrownMessage } from '../diagnostics.js';
import { VNode } from '../vnode-renderer.js';
import { hotRecordOf, renderAsSelf, hotOf, hotInstance, hotHeld } from './hot-replace.js';
import { insert } from './insert.js';
import { valuesToNodes } from './vnode-rows.js';
import { _$spread as spread, _$controlled } from './props.js';
import { claimedTag } from './hydrate.js';
import { tagElement } from './namespace.js';

// --- Vnodes ---

export function vnodeRuntimeMissing(what) {
  return Object.assign(new Error(__DEV__
    ? _thrownMessage('ERR_NO_VNODE_RENDERER', `${what} reached the compiled-JSX runtime, but no vnode renderer is installed. ` +
      'Compiled JSX builds DOM directly; the renderer for vnodes is installed by importing h, ' +
      'Fragment or html from what-framework, by the automatic JSX runtime, or by a component ' +
      'that returns vnodes (ErrorBoundary, Suspense, Portal, lazy, Island).')
    : '[what] no vnode renderer installed'), { code: 'ERR_NO_VNODE_RENDERER' });
}

// A compiled children factory returns an array; a component reads a single
// child as the child itself.
function lazyChildren(factory) {
  const lazy = () => {
    const kids = factory();
    return kids.length === 1 ? kids[0] : kids;
  };
  lazy._lazyChildren = true;
  return lazy;
}

// `children` (an array, or the factory of compiled JSX) and the slots of
// `props` (_$slots) on `merged`, the copy a compiled component runs with:
// what ends the burst of their reads, or null.
export function lazyProps(Component, merged, props, children) {
  const slots = props != null ? props._$slots : undefined;
  if (typeof children === 'function') return _installLazyChildren(Component, merged, lazyChildren(children), slots);
  if (children != null && children.length > 0) _setOwnProp(merged, 'children', children.length === 1 ? children[0] : children);
  return slots !== undefined ? _installLazyChildren(Component, merged, null, slots) : null;
}

// --- _$componentVNode(Component, props, children) ---
// The VNode half of _$createComponent: same argument protocol, stopping one step
// short of building anything.
//
// The JSX handed straight to hydrate() in a hydratable build lowers to this:
// written as the call's argument it is evaluated before hydrate() runs, and a
// component that ran then would have nothing to claim. hydrate() runs it when
// its walk reaches it, as it runs a component vnode from h().

export function _$componentVNode(Component, props, children, devLoc) {
  const vnode = componentVNode(Component, props, children);
  if (__DEV__ && devLoc) /** @type {any} */ (vnode)._loc = devLoc;
  return vnode;
}

/**
 * _$componentVNode for a root whose tag may be a string held in a binding
 * (`hydrate(<Tag />)`): hydrate() runs it as the component that claims the
 * server's element where its walk stands (claimedTag), as _$hcreateComponent
 * runs such a tag anywhere else.
 */
export function _$hcomponentVNode(Component, props, children, devLoc) {
  return _$componentVNode(typeof Component === 'string' ? claimedTag(Component) : Component, props, children, devLoc);
}

function componentVNode(Component, props, children) {
  // Deferred children (compiled JSX): the compiler passes a zero-arg factory
  // when children contain elements, so their DOM is not built before this
  // component runs, and the factories of the props it passed JSX in
  // (_$slots). hydrate() reads the _$lazyChildren and _$slots markers, so the
  // protocol survives the unbuilt route intact.
  const slots = props != null ? props._$slots : undefined;
  const lazy = typeof children === 'function';
  if (lazy || slots !== undefined) {
    // The vnode renderer reads the markers too (dom.js createComponent).
    _installVNodeLazyProps();
    // Copy first. The lazy marker is an expando, and `props` may be a
    // user-owned object (a lone JSX spread, or a hand-written call).
    props = _copyProps(props);
    if (lazy) Object.defineProperty(props, '_$lazyChildren', { value: lazyChildren(children), configurable: true });
    else if (children && children.length > 0) _setOwnProp(props, 'children', children.length === 1 ? children[0] : children);
    if (slots !== undefined) Object.defineProperty(props, '_$slots', { value: slots, configurable: true });
    return new VNode(Component, props, lazy ? [] : children || [], null);
  }
  if (children && children.length > 0) {
    const mergedChildren = children.length === 1 ? children[0] : children;
    // Never write onto the object we were handed. A lone spread is the
    // caller's value; writing `children` onto it leaks into the next call
    // that reuses the same object and permanently corrupts user state.
    // A props object What built keeps its getters (dom.js _copyProps); any
    // other object's getters are read once, as Object.assign reads them.
    props = _copyProps(props);
    _setOwnProp(props, 'children', mergedChildren);
  }
  return new VNode(Component, props || {}, children || [], null);
}

/**
 * Compiled JSX: a component with a key outside a list row whose value can
 * change (`<Form key={user().id} />`), React's way to start one again. A
 * reactive child whose run reads the key and builds the component with
 * `build`: the region owns what a run builds, so a key whose value changes
 * disposes the instance it shows and builds a new one in its place, fresh,
 * and a write that leaves the value as it was builds nothing (the key is a
 * memo). Nothing else the build reads runs it again.
 * @param {() => any} key
 * @param {() => any} build
 */
export function _$keyed(key, build) {
  const k = memo(key);
  return () => {
    k();
    // Development: a run is a new key, so what it builds is a new instance,
    // not one whose state was lost (ERR_REBUILT_COMPONENT).
    if (__DEV__) _devNewContent();
    return untrack(build);
  };
}

/**
 * @internal A vnode whose key is a signal or a getter (`h(Editor, { key: id })`,
 * `h(Editor, { key: () => doc().id })`, the automatic JSX runtime's
 * `<Editor key={id} />`), as every renderer renders
 * it: a reactive child that reads the key and shows the vnode keyed by its
 * value, which a region keeps as the one row of a keyed list (_vnodeRows):
 * the same value keeps what it built, and another builds it again in its
 * place. A key that is a value cannot change where the vnode stands and is
 * never read.
 * @param {any} vnode
 */
export function _signalKeyed(vnode) {
  return () => {
    const keyed = new VNode(vnode.tag, vnode.props, vnode.children, vnode.key());
    if (__DEV__ && vnode._loc !== undefined) /** @type {any} */ (keyed)._loc = vnode._loc;
    return keyed;
  };
}

/**
 * Compiled JSX: `props` with `slots`, the factories of the props its JSX
 * passed as JSX or forwarded (`header={<Nav />}`, `fallback={props.fallback}`),
 * which the component reads as lazy getters (dom.js _installLazyChildren).
 */
export function _$slots(props, slots) {
  Object.defineProperty(props, '_$slots', { value: slots });
  return props;
}

// --- _$createComponent(Component, props, children, devLoc) ---
// The compiler's target for `<Component />`. Runs the component once and
// returns its output: the element itself when the component returned one
// element, else a DocumentFragment, <!--c:start--> its output <!--c:end-->.
//
// `children` is an array, or a zero-arg factory when the children contain
// elements: building them waits until this component's owner is current, so a
// provider's context reaches its own subtree. `devLoc` is the compiler's
// development metadata, "Name@src/File.jsx:12:5".

export function _$createComponent(Component, props, children, devLoc) {
  return _$createLazyFn(asComponent(Component), props, children, devLoc);
}

/**
 * _$createComponent for a module whose every component is a plain function,
 * which what-compiler can tell (dom.js isPlainFunctionComponent): no class
 * component to run through its bridge, and no tag (asComponent below), so an
 * app none of whose modules may call one does not carry them. what-compiler
 * imports it under the same name, as it picks _$mapKeyed for a module of
 * keyed lists.
 */
export function _$createLazyFn(Component, props, children, devLoc) {
  const merged = ownProps(props);
  return _renderComponent(Component, merged, lazyProps(Component, merged, props, children), false, devLoc);
}

/**
 * _$createComponent for a module whose JSX hands no component children and no
 * JSX in a prop, and still passes the empty children array. With nothing to
 * build lazily, the lazy getters (dom.js _installLazyChildren, readLazy) are
 * not reached from here, so an app none of whose modules needs them does not
 * carry them.
 */
export function _$createLeaf(Component, props, _children, devLoc) {
  return _$createFn(asComponent(Component), props, _children, devLoc);
}

/** _$createLeaf for a module whose every component is a plain function (_$createLazyFn). */
export function _$createFn(Component, props, _children, devLoc) {
  return _renderComponent(Component, ownProps(props), null, false, devLoc);
}

// What a compiled component call runs `Component` as when what-compiler cannot
// tell it is a plain function: a class component through its bridge, and a
// string as the element it names, as React renders one
// (`const Tag = props.as || 'div'; <Tag {...rest} />`).
export function asComponent(Component) {
  return typeof Component === 'string' ? tagComponent(Component) : _toFunctionComponent(Component);
}

// The component a tag held in a binding renders as: its element, with its
// props spread on it as `<tag {...props}>` spreads them (a field's value and
// checked bound as a binding does, a select's or an option's with the select
// code) and its children inserted. what-compiler writes a tag it can read
// (`const Tag = 'select'`) as the element itself.
export function tagComponent(tag) {
  return (props) => {
    const el = tagElement(tag);
    _selectsFor(el);
    spread(FIELD_TAGS.has(el.localName) ? _$controlled(el) : el, props);
    const children = props.children;
    if (children != null) insert(el, children);
    return el;
  };
}

// The props object a compiled component runs with, a plain object as React's
// props are. Compiled JSX builds a fresh object when it passes live props
// (getters, dom.js _isLiveProp), marked (`_$marked({ … })`, or `[_$props]:
// true` in the literal) or with no prototype: that object is the component's
// own, made a plain one in place so its getters stay live (dom.js _ownProps).
// A props object What marked (a merge of spreads that kept a getter, _$merge;
// what-react's) is taken as it is. Any other object is copied: it may be the
// caller's (a hand-written call). The copy holds no getter, as a spread reads
// each one, so it is not marked (dom.js _copyProps); the lazy getters of the
// component's children mark it when they are defined (_installLazyChildren).
export function ownProps(props) {
  if (props == null) return {};
  // A spread defines `__proto__` as a key, where Object.assign would set the prototype.
  if (!_isOwnProps(props)) return { ...props };
  return Object.isExtensible(props) ? _ownProps(props) : props;
}

// The key a props object of compiled JSX is marked with (`{ [_$props]: true, … }`),
// and compiled JSX's mark of its props literal, hidden (`_$marked({ … })`).
export { PROPS as _$props, _markProps as _$marked };

/**
 * Compiled JSX's spread props (`<Box a {...s} b />`): the sources merged in
 * order into one plain object. A getter of a props object What marked (a
 * forwarded `{...props}`, a live prop) stays a getter, and the merge is
 * marked when it kept one, so a wrapper that forwards its props keeps them
 * live; any other object's properties are copied by value, as Object.assign
 * copies them.
 */
export function _$merge() {
  const out = {};
  let live = false;
  for (let i = 0; i < arguments.length; i++) {
    // As object spread takes a source: null, undefined, a boolean or a
    // number gives nothing, a string its characters (`{ ...(on && x) }`).
    const src = Object(arguments[i]);
    const own = _isOwnProps(src);
    // Every own enumerable key, symbols too, as Object.assign copies them.
    for (const key of Reflect.ownKeys(src)) if (Object.prototype.propertyIsEnumerable.call(src, key) && _copyProp(out, src, key, own)) live = true;
  }
  return live ? _markProps(out) : out;
}

// Compiled JSX's rest element of destructured props (`({ a, ...rest })`):
// `props` without the keys named, its getters kept, so `<button {...rest} />`
// and `<Inner {...rest} />` stay live.
export { _copyProps as _$omit };

// A class component runs as a function component that constructs it and calls
// render(); any other component is returned as it is. Every path that runs a
// component it was handed asks here: compiled JSX (asComponent), the vnode
// renderer and hydration, memo(), and an <ErrorBoundary>'s fallback. It lives
// here rather than with the vnode renderer because compiled JSX renders class
// components too, and a bundle with no vnode producer has no vnode renderer.
// Another renderer can run its own components here (_setForeignComponent).
export let _toFunctionComponent = classComponent;

/**
 * @internal what-react/mixed: `wrap(toFunction)` runs in place of this
 * question from now on: what-react answers for a component of its own (one
 * that carries React's `$$typeof`: a memo(), a forwardRef(), a lazy(), a
 * context or its provider; a class marked `isReactComponent`) with the
 * native component it runs as (an island), and asks `toFunction` for any
 * other. Called as a function, such a component would run its hooks outside
 * a render, or not be a function at all.
 */
export function _setForeignComponent(wrap) {
  _toFunctionComponent = wrap(classComponent);
}

function classComponent(ClassComp) {
  const proto = ClassComp.prototype;
  if (proto == null || !(proto.isReactComponent || proto.render)) return ClassComp;
  const Bridge = function ClassComponentBridge(props) {
    const instance = new ClassComp(props);
    return instance.render();
  };
  Bridge.displayName = ClassComp.displayName || ClassComp.name || 'ClassComponent';
  return Bridge;
}

// --- _renderComponent(Component, props, endChildrenPass, isSvg, devLoc) ---
// The component lifecycle, shared by compiled JSX (above) and the vnode
// renderer (dom.js createComponent). `props` is the finished object the
// component receives, as is: there is nothing to keep reactive about a props
// object in a run-once model, so it is not wrapped.
//
// The component is an owner, created under the current one: its body and its
// output are built under it, untracked, so its hooks, context values and every
// effect, binding and nested component it creates belong to it, and whoever
// disposes the owner it was created under (a region's run, a list row, a
// boundary's arm, a mount root) disposes all of it.

export function _renderComponent(Component, props, endChildrenPass, isSvg, devLoc) {
  if (__DEV__ && hotRecordOf !== null) {
    const record = hotOf(Component);
    if (record !== undefined) return hotInstance(record, props, endChildrenPass, isSvg, devLoc);
  }
  // Props are read-only to the component; in development a write throws.
  // Props whose keys can still arrive refuse writes themselves, and freezing
  // them would take those keys away (dom.js _isLiveProp).
  if (__DEV__ && props[PROPS] !== 2) Object.freeze(props);
  const owner = _componentOwner(Component, props);
  if (__DEV__) devComponent(owner, devLoc);
  // Its output, and the node that opens it: the element, or its start comment.
  /** @type {any} */
  let out;
  /** @type {any} */
  let first;
  // Its useEffect and onMount first runs wait for its output, so its
  // children's come first, as in React (reactive.js _holdUser).
  const held = _holdUser();
  try {
    const result = _runOwned(owner, Component, props);
    if (__DEV__ && result != null && typeof result.then === 'function') devAsyncComponent(Component);
    // Its JSX props are read after its run from here on (dom.js
    // _installLazyChildren).
    if (endChildrenPass !== null) endChildrenPass(owner);
    // One element is its own range: nothing the component built can change
    // where its output starts or ends, so it needs no markers and no fragment
    // to carry them (a hydrated component has none either). Anything else (a
    // fragment, an array, a region, a list, text, nothing) is bracketed.
    if (result != null && result.nodeType === 1 && result._owner === undefined) out = first = result;
    else first = (out = _runOwned(owner, bracketOutput, result, isSvg)).firstChild;
  } catch (error) {
    _disposeOwner(owner);
    // Its markers with nothing between them: a component that suspended is
    // rendered again there.
    const container = bracketOutput(null, isSvg);
    const left = failComponent(error, owner.owner, /** @type {Comment} */ (container.firstChild), /** @type {Comment} */ (container.lastChild), Component, props, isSvg, devLoc);
    if (left !== HANDLED) {
      console.error('[what] Uncaught error in component:', Component.name || 'Anonymous', left);
      throw left;
    }
    return container;
  } finally {
    _releaseUser(held);
  }
  if (__DEV__) devOutput(owner, first);
  // Built under no owner: compiled `mount(<App />, el)` builds App before
  // mount() makes its root. The root adopts it (_adoptDetached).
  if (owner.owner === null) {
    first._owner = owner;
    detached++;
  }
  return out;
}

// Components built under no owner and not yet adopted.
let detached = 0;

// A hot instance built under no owner, whose output starts at `node`: the
// root that mounts it adopts it (_adoptDetached).
export function detach(node, owner) {
  node._owner = owner;
  detached++;
}

// Components that suspended while they were built, and were left to be
// rendered again in their place (renderWhenSettled). One that did so in a
// list row may have bound plain fields of the row before it did
// (bindRowField), which the row lets go of once it is built (rowBuilt,
// dropFailedFields). A component that fails any other way leaves no such
// field behind: the children of an error boundary inside the row are built
// under a root of their own, which is not a component, so nothing there is a
// field of the row; a boundary outside the row disposes the list; and a
// navigation leaves the page.
export let failures = 0;

/**
 * Give the components in `nodes` that were built under no owner to the
 * current owner (mount()'s or hydrate()'s root). Walks `nodes` only while such
 * a component exists.
 */
export function _adoptDetached(nodes) {
  for (let i = 0; i < nodes.length && detached > 0; i++) adoptIn(nodes[i]);
}

function adoptIn(node) {
  const owner = node._owner;
  if (owner !== undefined) {
    node._owner = undefined;
    detached--;
    _adoptOwner(owner);
  }
  // On: an element that is a component's whole output holds what the
  // component placed in it, which can be another component built under no
  // owner (a module-scope `const side = <Side />`). A start comment holds
  // nothing.
  for (let c = node.firstChild; c !== null && detached > 0; c = c.nextSibling) adoptIn(c);
}

// A component's output between its markers, in a fragment. Comment boundaries
// rather than a wrapper element: no DOM pollution, no CSS selector breakage.
function bracketOutput(result, isSvg) {
  const container = document.createDocumentFragment();
  container.appendChild(document.createComment('c:start'));
  let nodes = valuesToNodes(result, container, [], isSvg);
  if (__DEV__ && hotRecordOf !== null) nodes = hotHeld(nodes);
  for (let i = 0; i < nodes.length; i++) container.appendChild(nodes[i]);
  container.appendChild(document.createComment('c:end'));
  return container;
}

// A component suspended: it threw a promise (lazy() before its chunk, use()
// before its promise settles, or a not-ready read of an async value in its
// body). It renders nothing for now, between its own markers, and is rendered
// there again once the promise settles, unless its place is gone by then. The
// nearest Suspense waits for that retry; one that has shown its content shows
// its fallback again only for a promise that is not an async value's
// (`showsFallback`). A promise that already settled is
// not a suspension: thrown again it would loop, so it is a failure (its
// rejection, or an error saying so). Only what can suspend a component
// (lazy(), use(), Suspense, async values) installs this, so an app that uses
// none of them does not carry it: a promise thrown there is an error.
/** @type {(error: any, parentOwner: any, start: Comment, end: Comment, Component: any, props: any, isSvg: any, devLoc: any) => any} */
let failComponent = componentFailed;

/** @internal Let components suspend and be rendered again in place. */
export function _enableSuspense() {
  failComponent = renderWhenSettled;
}

/** @type {WeakMap<object, { failed: boolean, reason: any }> | null} */
let settledPromises = null;

// What _renderComponent hands a failure to once anything can suspend, with
// the arguments it was called with. Returns what componentFailed returns.
function renderWhenSettled(thenable, parentOwner, start, end, Component, props, isSvg, devLoc) {
  if (thenable == null || typeof thenable.then !== 'function') return componentFailed(thenable, parentOwner);
  const settled = (settledPromises || (settledPromises = new WeakMap())).get(thenable);
  if (settled !== undefined) {
    const error = settled.failed ? settled.reason : new Error(__DEV__
      ? '[what] A component suspended on a promise that had already settled, so rendering it again would suspend again forever. Read a settled promise with use(promise), which returns its value.'
      : '[what] suspended on a settled promise');
    // A promise rejected with a thenable: that one goes to the nearest
    // Suspense as it is, before an error boundary.
    if (error != null && typeof error.then === 'function' && _handlePending(parentOwner, error)) return HANDLED;
    return componentFailed(error, parentOwner);
  }
  // The promise's callbacks hold only `job`, which lets go of the component
  // (its props, its place, its owner) once that place is disposed, so a
  // promise nobody waits for any more retains none of it. `retried` settles
  // when the component has been rendered again, or its place is gone: what
  // the nearest Suspense waits for.
  /** @type {{ retry: (() => void) | null }} */
  const job = { retry: retryIn(parentOwner, start, end, Component, props, isSvg, devLoc) };
  /** @type {any} */
  let release = null;
  /** @type {any} */
  const retried = new Promise((resolve) => { release = resolve; });
  const record = /** @type {WeakMap<object, any>} */ (settledPromises);
  const run = (outcome) => {
    record.set(thenable, outcome);
    const retry = job.retry;
    job.retry = null;
    if (retry !== null) retry();
    release();
  };
  Promise.resolve(thenable).then((value) => run({ failed: false, reason: value }), (reason) => run({ failed: true, reason }));
  if (parentOwner !== null) {
    runWithOwner(parentOwner, () => onCleanup(() => {
      job.retry = null;
      release();
    }));
  }
  failures++;
  retried.showsFallback = !_isNotReady(thenable);
  if (__DEV__) retried.component = Component.displayName || Component.name || 'Anonymous';
  if (!_handlePending(parentOwner, retried) && __DEV__) {
    report('ERR_ASYNC_WITHOUT_SUSPENSE', { data: { component: retried.component } });
  }
  return HANDLED;
}

// Render a suspended component again in its place, unless the place is gone.
// Made apart from the callbacks that call it, so they do not share its scope.
function retryIn(parentOwner, start, end, Component, props, isSvg, devLoc) {
  return () => {
    if ((parentOwner !== null && _isDisposed(parentOwner)) || end.parentNode === null) return;
    const host = end.parentNode;
    while (start.nextSibling !== end) host.removeChild(/** @type {ChildNode} */ (start.nextSibling));
    try {
      // A hot instance's code renders as itself again (hotOf).
      if (__DEV__ && hotRecordOf !== null) renderAsSelf(Component);
      host.insertBefore(runWithOwner(parentOwner, () => _renderComponent(Component, props, null, isSvg, devLoc)), end);
    } catch { /* reported by the attempt itself */ }
  };
}

// A component threw while it was built. A navigation signal carries its own
// handler. Anything else goes to the nearest error boundary (`_onError`).
// Returns HANDLED, or the error nothing took. A thrown thenable is a
// suspension, which renderWhenSettled takes before it gets here: only a
// Suspense has an `_onPending` handler, and it installs renderWhenSettled
// (_enableSuspense) before it creates the owner that has one, so a program
// that cannot suspend has no handler to look for and does not carry the walk
// (reactive.js _handlePending). What can still meet a thenable with a
// Suspense above it asks for itself: a suspension whose promise had settled
// (renderWhenSettled), and a component that throws one while it hydrates
// (adoptComponent).
export function componentFailed(error, owner) {
  if (_handleNavigationSignal(error)) return HANDLED;
  if (__DEV__ && __devtools) _devError(error, { type: 'component', owner });
  return _handleError(owner, error);
}

// Development: what devtools and the owner API know about a component: its
// name and source location, the nearest component above it, and its mount and
// unmount; then (devOutput) the node that opens its output.
function devComponent(owner, devLoc) {
  if (devLoc) owner.devLoc = devLoc;
  owner._parentCtx = parentComponent(owner);
  _devMounted(owner);
}

// An element that is the whole output of several components (`Outer` returns
// `<Inner />`) opens each one's output: it stays the innermost one's, which is
// built first, as a node between nested markers is.
function devOutput(owner, first) {
  owner._wrapper = first;
  _devAnchor(first, owner, first.nodeType === 1);
}

// Development: a component returned a promise, as an `async function`
// component does. Components run once and synchronously; its output is the
// promise's text.
function devAsyncComponent(Component) {
  report('ERR_ASYNC_COMPONENT', { data: { component: Component.displayName || Component.name || 'Anonymous' } });
}

// The nearest component owner above `owner`.
export function parentComponent(owner) {
  for (let o = owner.owner; o != null; o = o.owner) {
    if (o.Component !== undefined) return o;
  }
  return null;
}
