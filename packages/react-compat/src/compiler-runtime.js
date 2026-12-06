/**
 * what-react/compiler-runtime: `react/compiler-runtime`, what a library
 * built with React Compiler imports. `c(size)` is the component's memo cache:
 * an array kept for the component's life, every slot holding the sentinel
 * until the compiled code fills it. A background render (concurrent.js)
 * fills a copy, which is the cache only if it commits, as React's does.
 */
import { _requireInstance, _getHookSlot } from './runtime.js';

const SENTINEL = Symbol.for('react.memo_cache_sentinel');

export function c(size) {
  const slot = _getHookSlot(_requireInstance('c'));
  if (!slot.init) {
    slot.init = true;
    slot.value = new Array(size).fill(SENTINEL);
  } else if (slot._orig !== undefined && !Object.prototype.hasOwnProperty.call(slot, 'value')) {
    slot.value = slot.value.slice();
  }
  return slot.value;
}
