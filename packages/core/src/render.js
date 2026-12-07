// What Framework - Fine-Grained Rendering Primitives
// Solid-style rendering: components run once, signals create individual DOM effects.
// No VDOM diffing — direct DOM manipulation with surgical signal-driven updates.
//
// This module is everything compiled JSX needs and nothing it does not: vnodes
// (h(), the automatic JSX runtime, boundaries, portals) are handed to the
// renderer in vnode-renderer.js, which only a vnode producer installs, so a
// compiled-only bundle never contains dom.js's createDOM.
//
// Render implementation modules live in render/. This entry keeps the
// compiler's helpers and the hand-written APIs on one import path.

import { effect, untrack, _readRowItem, _propField, memo, __DEV__ } from './reactive.js';
import { _place } from './dom.js';
import { report } from './diagnostics.js';

// The vnode renderer slot (vnode-renderer.js), for a renderer of another
// package's elements in a program that has none of what-core's: what-react's
// mixed mode places its elements, and keeps a hole's keyed rows, through it.
// Installed through vnode-adoption.js, as h.js installs what-core's, so where
// a build serves that module's stand-in, hydration adopts the vnodes it
// renders too.
export { installVNodeRuntime as _installVNodeRuntime } from './vnode-adoption.js';
export { _installForeignRows } from './vnode-renderer.js';
// Compiler output, once at module scope in a module whose JSX can build a form
// field: what the user changed before hydration goes to the fields built
// before the walk reached them (placeBuilt, vnode-adoption.js).
export { installFieldCarry as _$carryFields } from './vnode-adoption.js';
export { effect, untrack };
// The eager memo, for compiled output (branch memoization: the compiler emits
// _$memo(() => cond) so conditional branches only re-create DOM when the
// condition value actually changes, not on every dependency write). The root
// entry's `memo` is React's component memo.
export { memo as _$memo };
// The lazy one: the condition of a branch that may never be reached (an inner
// arm of a ternary chain, a <Show> fallback, a ternary handed to a component
// as JSX), evaluated on its first read, so a condition its outer arms guard
// (`q.data().items.length` behind `q.isLoading()`) is never read unguarded.
export { computed as _$lazyMemo } from './reactive.js';
export { _place as _$place };
// What `<Counter client:idle />` compiles to: an island that hydrates itself.
export { _$Island } from './components.js';

/**
 * @internal What what-compiler found while it compiled a module, in a
 * development build (ERR_PROP_READ_ONCE, ERR_STATE_READ_ONCE): reported on
 * the diagnostics channel when the module loads, so the console, the MCP
 * tools and getDiagnostics() show it beside what the runtime reports. The
 * component is the subject, so what_explain lists it under the component.
 * @param {Array<{ code: string, data: Record<string, any>, loc: string }>} records
 */
export function _$buildDiagnostics(records) {
  if (__DEV__) {
    for (const { code, data, loc } of records) report(code, { data, loc, owner: [], subject: { kind: 'component', name: data.component, id: loc } });
  }
}
// The compiler rewrites `sig() === row.key` in keyed .map() rows to a selector.
export { createSelector } from './selector.js';
// A compiled `.map()` row reads its item with _$item (mapArray's follow mode).
export { _readRowItem as _$item };
// A component body's member read of a prop (`props.item.id`): reactive.js _propField.
export { _propField as _$propField };

export {
  _$control, _$claimControl, isHydrating, _afterWalk, _claimRegion,
  _takeOwnerStep, _hydrateRange, _hydrationErrorHook, _withCursor, hydrate,
  _installRowEntry, _carryFields, _adoptVNodeKinds, _adoptVNodeRows, _resumeBoundary,
  _$htemplate, _$claim, _$skip, _$next, _$hole,
  _$hfield, _$hplain, _$exit, _$hcreateComponent, _$hcreateFn,
  _$members, _$member, _headChildren, _$outside,
} from './render/hydrate.js';
export {
  _$componentVNode, _$hcomponentVNode, _$keyed, _signalKeyed, _$slots,
  _$createComponent, _$createLazyFn, _$createLeaf, _$createFn,
  _$props, _$marked, _$merge, _$omit,
  _toFunctionComponent, _setForeignComponent, _renderComponent, _adoptDetached, _enableSuspense,
} from './render/component.js';
export { _$inNs, _placedNamespace } from './render/namespace.js';
export { _$template, template, svgTemplate } from './render/template.js';
export {
  _setTextInsertHook, _installOptionsChanged, _$childrenChanged, insert, _$reactive,
  _$plain, _$field, _$rowFields, _isDomNode, _isSvgParent,
  _region, _listFragment,
} from './render/insert.js';
export { _installHot, _hotState, _hotKeep, _hotSwap } from './render/hot-replace.js';
export { _vnodeRows, _valuesToNodes } from './render/vnode-rows.js';
export { mapArray, _$mapKeyed, _mapArrayToArray } from './render/list.js';
export {
  _$retype, _$spreads, _$xlink, className, setClass,
  _writeClass, setClassList, applyRef, setStyle, setAttr,
  setChecked, spread, setProp, setValue, _$spread,
  _$setProp, _$setValue, _$selects, _$controlled, classList,
} from './render/props.js';
export { delegateEvents, _$changes, _delegatedWalk, _$own, on } from './render/events.js';
export { _rowKeyDigest, _rowKeysInOrder, _rowKeySalt } from './render/row-keys.js';
