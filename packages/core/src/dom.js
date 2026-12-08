import { report, setNextBinding } from './diagnostics.js';
// What Framework - Fine-Grained DOM Runtime
// Components run ONCE. Signals create individual DOM effects.
// No VDOM diffing - direct DOM manipulation driven by signals.

import { _symbolChild, effect, untrack, createRoot, getOwner, onCleanup, _isDisposed, __DEV__ } from './reactive.js';
import { _renderComponent, _region, _signalKeyed, _listFragment, _valuesToNodes, _toFunctionComponent, _adoptDetached, applyRef, setClassList, setStyle, _writeClass } from './render-dom.js';
import { isEnumeratedAttr } from './markup-rules.js';
import { isVNode, SVG_TAG } from './vnode-renderer.js';
import {
  _isDomNode,
  _isEventProp,
  _isUnsafeAttr,
  _mountTarget,
  _trackRoot,
  _copyProps,
  _setOwnProp,
  _vnodeLazyProps,
  _setFieldProp,
  _installSelects,
  _onChange,
  _writableProp,
} from './dom-helpers.js';

export {
  _isEventProp,
  _isUnsafeAttr,
  _isAriaAttr,
  _liveRegionNodes,
  _mountTarget,
  _trackRoot,
  getCurrentComponent,
  _beginComponentSSR,
  _endComponentSSR,
  _runInComponentSSR,
  _setOutsideRead,
  _place,
  PROPS,
  _markProps,
  _ownProps,
  _isOwnProps,
  _isLiveProp,
  _copyProps,
  _copyProp,
  _setOwnProp,
  _placeFlat,
  _takeFlat,
  _installLazyChildren,
  _handleNavigationSignal,
  _installVNodeLazyProps,
  _setFieldProp,
  _installSelects,
  _selectsFor,
  _controlFields,
  _onChange,
  _showControlled,
  _selectionKeeper,
  _changedFields,
  _restoreFields,
  _writableProp,
  _formMember,
  _resetForm,
} from './dom-helpers.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

// Mount a tree into a DOM container: compiled DOM, a vnode from h() or the JSX
// runtime, a thunk, or an array of them. Returns the unmount function.
export function mount(node, container) {
  container = _mountTarget(container, 'mount');
  return createRoot((dispose) => {
    const unmount = _trackRoot(container, dispose);
    if (container.firstChild || container.nodeType !== 1) container.textContent = '';
    const collected = [];
    const nodes = _valuesToNodes(node, container, collected, false, true);
    _adoptDetached(nodes);
    if (__DEV__ && nodes !== collected) appendComponentRange(container, nodes);
    else for (let i = 0; i < nodes.length; i++) container.appendChild(nodes[i]);
    return unmount;
  });
}

// Insert a mount-ready component range as one DOM operation so connection
// callbacks and observers see its closing marker and element together.
function appendComponentRange(container, nodes) {
  const append = typeof window === 'undefined' ? undefined : window.Element?.prototype.append;
  if (append && container.nodeType === 1) {
    append.apply(container, nodes);
  } else {
    const fragment = document.createDocumentFragment();
    for (const node of nodes) fragment.appendChild(node);
    container.appendChild(fragment);
  }
}

// --- Create DOM from VNode ---

/** @param {boolean} [isSvg] @param {Function} [mountRenderer] */
export function createDOM(vnode, parent, isSvg, mountRenderer) {
  if (vnode == null || typeof vnode === 'boolean' || typeof vnode === 'symbol') {
    if (__DEV__ && typeof vnode === 'symbol') _symbolChild(vnode, 'client');
    return document.createComment('');
  }

  if (typeof vnode === 'string' || typeof vnode === 'number') {
    return document.createTextNode(String(vnode));
  }

  if (_isDomNode(vnode)) {
    return vnode;
  }

  if (typeof vnode === 'function') {
    if (vnode._lazyChildren) return createDOM(vnode(), parent, isSvg);
    return vnode._mapArray ? _listFragment(vnode) : _region(vnode, isSvg);
  }

  if (Array.isArray(vnode)) {
    const frag = document.createDocumentFragment();
    for (const child of vnode) {
      const node = createDOM(child, parent, isSvg);
      if (node) frag.appendChild(node);
    }
    return frag;
  }

  if (!isVNode(vnode)) return document.createTextNode(String(vnode));

  if (typeof vnode.key === 'function') return _region(_signalKeyed(vnode), isSvg);

  if (typeof vnode.tag === 'function') {
    return __DEV__ ? createComponent(vnode, isSvg, mountRenderer) : createComponent(vnode, isSvg);
  }

  if (vnode.tag === '__errorBoundary' || vnode.tag === '__portal') return vnode.props.mount(vnode, parent);
  if (vnode.tag === '__suspense') return vnode.props.boundary.mount(vnode, parent);
  return createElementFromVNode(vnode, isSvg);
}

/** @param {Function} [mountRenderer] */
function createComponent(vnode, isSvg, mountRenderer) {
  const { props, children } = vnode;
  const Component = _toFunctionComponent(vnode.tag);

  const mergedProps = _copyProps(props);
  if (children.length > 0) _setOwnProp(mergedProps, 'children', children.length === 1 ? children[0] : children);
  const lazyChildren = props && props._$lazyChildren;
  const slots = props && props._$slots;
  const endChildrenPass = lazyChildren || slots ? _vnodeLazyProps(Component, mergedProps, lazyChildren, slots) : null;
  if (__DEV__ && mountRenderer) {
    return _renderComponent(Component, mergedProps, endChildrenPass, isSvg, vnode._loc, mountRenderer, createMountElement);
  }
  if (__DEV__ && vnode._loc) return _renderComponent(Component, mergedProps, endChildrenPass, isSvg, vnode._loc);
  return _renderComponent(Component, mergedProps, endChildrenPass, isSvg);
}

// <Portal>: its children are built into `container` under the portal's owner,
// so context and boundaries reach them, and removed from it when that owner
// is disposed.
export function createPortalDOM(vnode, _parent) {
  const { container } = vnode.props;
  const children = vnode.children;

  if (!container) {
    console.warn('[what] Portal: target container not found');
    return document.createComment('portal:empty');
  }

  const portalNodes = [];
  for (const child of children) {
    const node = createDOM(child, container);
    if (!node) continue;
    if (node.nodeType === 11) {
      for (let n = node.firstChild; n !== null; n = n.nextSibling) portalNodes.push(n);
    } else {
      portalNodes.push(node);
    }
    container.appendChild(node);
  }
  onCleanup(() => {
    for (const node of portalNodes) {
      if (node.parentNode) node.parentNode.removeChild(node);
    }
  });
  return document.createComment('portal');
}

// --- Create Element from VNode ---

/** Build an ordinary element vnode without a placement parent. */
function createMountElement(vnode, isSvg) {
  if (!isVNode(vnode) || typeof vnode.key === 'function') return null;
  const tag = vnode.tag;
  if (typeof tag !== 'string' || tag === '__errorBoundary' || tag === '__portal' || tag === '__suspense') return null;
  return createElementFromVNode(vnode, isSvg);
}

function createElementFromVNode(vnode, isSvg) {
  const { tag, props, children } = vnode;

  const svgContext = isSvg || SVG_TAG.test(tag);
  const el = svgContext
    ? document.createElementNS(SVG_NS, tag)
    : document.createElement(tag);

  for (const key in props) {
    if (key === 'key' || key === 'children') continue;
    if (key === 'ref') applyRef(props.ref, el);
    else setProp(el, key, props[key], svgContext);
  }

  if (tag === 'noscript') return el;
  const isSvgChildren = svgContext && tag !== 'foreignObject';
  for (let i = 0; i < children.length; i++) {
    const node = createDOM(children[i], el, isSvgChildren);
    if (node) el.appendChild(node);
  }

  return el;
}

export { setProp as _setVNodeProp };

function setProp(el, key, value, isSvg) {
  if (key === '__proto__') return;
  if (key === 'classList') {
    setClassList(el, value);
    return;
  }

  const eventProp = _isEventProp(key);
  if (typeof value === 'function' && !eventProp && key !== 'ref') {
    if (__DEV__) setNextBinding(el, `${el.localName}.${key}`);
    effect(() => { setProp(el, key, value(), isSvg); });
    return;
  }

  if (eventProp) {
    if (typeof value !== 'function' && value != null) return;
    let eventName = key.slice(2);
    const useCapture = eventName.endsWith('Capture') && !eventName.endsWith('PointerCapture');
    if (useCapture) eventName = eventName.slice(0, -7);
    let event = eventName.toLowerCase();
    if (event === 'doubleclick') event = 'dblclick';
    const storageKey = useCapture ? event + '_capture' : event;
    const types = event === 'change' ? ['input', event] : [event];
    const old = el._events?.[storageKey];
    if (old && old._handler === value) return;
    if (old) for (const type of types) el.removeEventListener(type, old, useCapture);
    if (value == null) return;
    if (!el._events) el._events = {};
    const owner = getOwner();
    const opts = value._eventOpts || useCapture || undefined;
    const wrappedHandler = (e) => {
      if (owner !== null && _isDisposed(owner)) {
        for (const type of types) el.removeEventListener(type, wrappedHandler, opts);
        if (el._events[storageKey] === wrappedHandler) delete el._events[storageKey];
        return;
      }
      if (!e.nativeEvent) e.nativeEvent = e;
      return untrack(() => event === 'change' ? _onChange(e, wrappedHandler._handler) : wrappedHandler._handler(e));
    };
    wrappedHandler._handler = value;
    el._events[storageKey] = wrappedHandler;
    for (const type of types) el.addEventListener(type, wrappedHandler, opts);
    return;
  }

  if (key === 'dangerouslySetInnerHTML' || key === 'innerHTML') {
    if (key === 'innerHTML' && !(value && typeof value === 'object' && '__html' in value)) {
      if (__DEV__ && value != null) report('ERR_UNSAFE_INNERHTML', { subject: { kind: 'element', name: el.localName } });
      return;
    }
    const html = value?.__html ?? '';
    if (__DEV__ && typeof html === 'string' && /(<script|onerror\s*=|onload\s*=|javascript:)/i.test(html)) {
      console.warn('[what] dangerouslySetInnerHTML contains potential XSS vectors. Ensure content is sanitized.');
    }
    el.innerHTML = html;
    return;
  }

  if (_isUnsafeAttr(key, value)) {
    el.removeAttribute(key);
    if (typeof console !== 'undefined') {
      console.warn(`[what] Blocked unsafe URL in "${key}" attribute:`, value);
    }
    return;
  }

  if (key === 'className' || key === 'class') {
    _writeClass(el, value, isSvg);
    return;
  }

  if (key === 'style') {
    setStyle(el, value);
    return;
  }

  _installSelects();
  if (_setFieldProp(el, key, value)) return;

  if (value == null) {
    if (_writableProp(el, key)) {
      try { el[key] = ''; } catch { /* a property '' does not fit (files) */ }
    }
    el.removeAttribute(key);
    return;
  }

  if (isEnumeratedAttr(key)) {
    el.setAttribute(key, typeof value === 'boolean' ? String(value) : value);
    return;
  }

  if (typeof value === 'boolean') {
    if (value) el.setAttribute(key, '');
    else el.removeAttribute(key);
    return;
  }

  if (isSvg || !_writableProp(el, key)) el.setAttribute(key, isSvg ? String(value) : value);
  else el[key] = value;
}
