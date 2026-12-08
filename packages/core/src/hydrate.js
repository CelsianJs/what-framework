// What Framework - Hydration entrypoints
//
// Sits above render-dom.js and vnode-adoption.js so the hydration entrypoints
// wire vnode adoption and field carrying without render-dom.js importing
// vnode-adoption.js in a cycle.

import { _hydrate, __hydrateRange } from './render-dom.js';
import { adoptVNodeKinds, adoptVNodeRows, fieldCarry } from './vnode-adoption.js';

const adoption = (kind, a, b) => (kind === 0 ? adoptVNodeKinds(a) : kind === 1 ? adoptVNodeRows(a, b) : fieldCarry?.(a, b));

/**
 * hydrate(tree, container, options?)
 * Adopt the server-rendered DOM in `container` as the DOM of `tree`.
 */
export function hydrate(tree, container, options) {
  return _hydrate(tree, container, options, adoption);
}

/**
 * @internal A hydration walk of the server's nodes between the markers `open`
 * and `close` (exclusive, in one parent), as hydrate() walks a container.
 */
export function _hydrateRange(open, close, fn, onError) {
  return __hydrateRange(open, close, fn, onError, adoption);
}
