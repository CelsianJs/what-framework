/**
 * what-react/dom — ReactDOM compatibility layer
 *
 * Renders through what-react's compat runtime (React semantics: re-renders,
 * keyed reconciliation, value hooks). Native What vnodes inside the tree are
 * delegated to what-core automatically by the runtime.
 */

import {
  _vnodeOf,
  _portalMount,
  _createRoot,
  flushUpdates,
  _flushPassive,
  _domNodes,
  _canFlushSynchronously,
  _getCurrentInstance,
  claim,
} from './runtime.js';
import { flushSync as whatFlushSync } from 'what-core';
import { _thrownMessage, __DEV__ } from 'what-core/internal';
import { useFormStatus, useActionState, _islandIds } from './hooks.js';
import { createElement } from './index.js';
import { claimRoot } from './hydrate.js';

// ---- createRoot (React 18) ----

// A root renders into a DOM element; anything else is a coded error naming
// the function called, worded as mount() and hydrate() word it in
// development (what-core dom.js _mountTarget).
function rootContainer(container, fn) {
  if (container == null || typeof container.nodeType !== 'number') {
    throw Object.assign(new Error(__DEV__
      ? _thrownMessage('ERR_MOUNT_TARGET_MISSING', `${fn}() got no container element: it was ${String(container)}`)
      : `[what] ${fn}() got no container element: it was ${String(container)}`), { code: 'ERR_MOUNT_TARGET_MISSING' });
  }
  return container;
}

// One root per handle (runtime.js _createRoot): render() and unmount() go
// as React's updateContainer schedules them.
export function createRoot(container) {
  return _createRoot(rootContainer(container, 'createRoot'));
}

// ---- hydrateRoot ----
let clientIds = 0;

// A server render's instances carry the render's own prefix (runtime.js
// _serverInstance) and take the server's ids.
function prefixedId(inst) {
  if (claim !== null || inst._server === true) return '';
  for (let p = inst; p != null; p = p.parent) {
    if (p._idPrefix !== undefined) return '_' + p._idPrefix + 'r_' + (clientIds++).toString(32) + '_';
  }
  return '';
}

function IdPrefix(props) {
  /** @type {any} */ (_getCurrentInstance())._idPrefix = props.prefix;
  return props.children;
}

export function hydrateRoot(container, initialChildren, options) {
  let pending = true;
  let early = false;
  const root = _createRoot(rootContainer(container, 'hydrateRoot'), (node, element, svg, owner) => claimRoot(node, element, svg, owner, options, early));
  const prefix = options != null ? options.identifierPrefix : undefined;
  if (prefix != null) _islandIds(prefixedId);
  const wrap = (element) => prefix == null ? element : createElement(IdPrefix, { prefix: String(prefix) }, element);
  const { render, unmount } = root;
  root.render = (element) => {
    if (pending) early = true;
    pending = false;
    render(wrap(element));
  };
  root.unmount = () => {
    pending = false;
    unmount();
  };
  queueMicrotask(() => {
    if (!pending) return;
    pending = false;
    render(wrap(initialChildren));
  });
  return root;
}

// ---- render (React 17 legacy) ----

const legacyRoots = new WeakMap();

export function render(element, container, callback) {
  let root = legacyRoots.get(rootContainer(container, 'render'));
  if (!root) {
    root = createRoot(container);
    legacyRoots.set(container, root);
  }
  root.render(element);
  if (callback) queueMicrotask(callback);
  return root;
}

// ---- unmountComponentAtNode (React 17 legacy) ----

export function unmountComponentAtNode(container) {
  const root = legacyRoots.get(container);
  if (root) {
    root.unmount();
    legacyRoots.delete(container);
    return true;
  }
  container.innerHTML = '';
  return true;
}

// ---- createPortal ----
// The compat runtime recognizes '__portal' vnodes and renders children into
// the target container while keeping context/ownership from the React tree.
// Where the portal reaches a native What tree, what-core's renderer calls its
// `mount`, which renders it as an island (runtime.js _portalMount), by this
// runtime and React's rules, as any React element there.

export function createPortal(children, container, key) {
  return Object.assign(_vnodeOf('__portal', { container, key, mount: _portalMount }), {
    type: '__portal',
    children: Array.isArray(children) ? children : [children],
    _compat: true,
  });
}

// ---- flushSync ----

export function flushSync(fn) {
  let result;
  if (fn) result = fn();
  // Inside a render, a commit or an effect: the update renders with the
  // flush already under way (React's rule), not in a flush of its own.
  if (!_canFlushSynchronously()) return result;
  flushUpdates();
  _flushPassive();
  flushUpdates();
  // The native components in the trees it rendered show their new props
  // before it returns too (their bindings run in What's flush).
  whatFlushSync();
  return result;
}

// ---- findDOMNode (deprecated but needed for legacy packages) ----

export function findDOMNode(component) {
  if (component == null) return null;
  if (typeof Element !== 'undefined' && component instanceof Element) return component;
  // A class component's instance: the first element or text it rendered.
  const inst = component._compatInst;
  if (inst) {
    const nodes = _domNodes(inst);
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].nodeType === 1 || nodes[i].nodeType === 3) return nodes[i];
    }
    return null;
  }
  if (component._domNode) return component._domNode;
  if (component._ref && component._ref.current instanceof Element) return component._ref.current;
  return null;
}

// ---- batching ----

// Every update is batched already (one render per microtask flush), so this
// only runs `fn`, as React 18's does. It does not render before it returns:
// the code after the call still sees the DOM of the last commit.
export function unstable_batchedUpdates(fn, a) {
  return fn(a);
}

// ---- React 19: form status, form actions, resource hints ----

export { useFormStatus } from './hooks.js';
// React 18's name for useActionState.
export { useActionState as useFormState } from './hooks.js';

/** Reset a form's uncontrolled fields, as React does after a form action. */
export function requestFormReset(form) {
  if (form && typeof form.reset === 'function') form.reset();
}

import { preload, preloadModule, preinit, preinitModule, preconnect, prefetchDNS } from './resources.js';
export { preload, preloadModule, preinit, preinitModule, preconnect, prefetchDNS };

// ---- Version ----
export const version = '18.3.1';

// ---- Default export ----
const ReactDOM = {
  createRoot,
  hydrateRoot,
  render,
  unmountComponentAtNode,
  createPortal,
  flushSync,
  findDOMNode,
  unstable_batchedUpdates,
  useFormStatus,
  useFormState: useActionState,
  requestFormReset,
  preload,
  preloadModule,
  preinit,
  preinitModule,
  preconnect,
  prefetchDNS,
  version,
};

export default ReactDOM;
