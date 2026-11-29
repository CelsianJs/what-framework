/**
 * What native code shares with what-react's runtime without carrying it: the
 * React tree around native code (the compat instance a native subtree renders
 * inside, the error boundaries above it), and the check a React root makes of
 * its container. A module of its own, so a translated component
 * (translated.js) and a root translate mode mounts natively carry none of the
 * runtime that renders React trees.
 */

import { _contextOf, _thrownMessage, __DEV__ } from 'what-core/internal';

/**
 * The key a native What subtree finds its compat host under (what-core
 * context): the compat instance it renders inside, set by a native component
 * that a React tree renders (mixed.js). A React island or a bridged compat
 * component created in that subtree takes the host as its parent, so React
 * context, Suspense and error boundaries reach across the native layer.
 */
export const HOST = Symbol.for('what-react.host');

/** The compat instance the current native code renders inside, or null. */
export function _hostInstance() {
  const map = _contextOf(HOST);
  return map === null ? null : map.get(HOST) ?? null;
}

// An error thrown by an effect goes to the nearest error boundary above the
// component, as a render error does; with none, it is logged. (Also an
// effect of a translated component below `inst`: translated.js _$effect.)
export function _effectError(inst, error) {
  let handler = inst.parent;
  while (handler && !handler._errorHandler) handler = handler.parent;
  if (handler) {
    try { handler._errorHandler(error, inst); return; } catch (e) { error = e; }
  }
  console.error('[what-react] effect error:', error);
}

// A root renders into a DOM element; anything else is a coded error naming
// the function called, worded as mount() and hydrate() word it in
// development (what-core dom.js _mountTarget).
export function rootContainer(container, fn) {
  if (container == null || typeof container.nodeType !== 'number') {
    throw Object.assign(new Error(__DEV__
      ? _thrownMessage('ERR_MOUNT_TARGET_MISSING', `${fn}() got no container element: it was ${String(container)}`)
      : `[what] ${fn}() got no container element: it was ${String(container)}`), { code: 'ERR_MOUNT_TARGET_MISSING' });
  }
  return container;
}
