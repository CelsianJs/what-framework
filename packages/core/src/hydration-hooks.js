// What Framework - Shared hydration hooks (leaf module)
//
// Holds the small mutable hooks that lower-level modules (dom-helpers.js,
// hydration-data.js) share with render-dom.js without creating a cycle.

/** @type {(parent: any, text?: 1) => void} */
export let optionsChanged = (parent) => {
  if (!parent._$select) parent = parent.parentNode;
  parent?._$select?.(parent, parent._$value);
};

/** @internal */
export function _installOptionsChanged(fn) {
  optionsChanged = fn;
}

/** @type {any} */
export let rowEntry = null;
/** @type {any} */
export let rowExit = null;

/** @internal What-core's keyed rows, for hydration to enter (hydration-data.js _installRowKeys). */
export function _installRowEntry(enter, exit) {
  rowEntry = enter;
  rowExit = exit;
}

/** @type {(fn: () => void) => boolean} */
export let _afterWalk = () => false;

/** @internal Wire the post-walk deferral hook when a hydration walk begins. */
export function _setAfterWalk(fn) {
  _afterWalk = fn;
}
