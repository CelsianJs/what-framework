/**
 * What a React component translate mode made native calls (translate.js,
 * MIXED.md "Translate mode"): React's deps and context on What's engine.
 * what-react's Vite plugin resolves `what-react/translated` here; an app
 * that translates nothing does not import it. Nothing here imports the
 * runtime that renders React trees, so a program whose components all
 * translated does not carry it: a program with a React tree loads
 * what-react/mixed, which in translate mode installs how React code renders
 * a translated component (mixed-translate.js).
 */

import { signal, computed, effect, untrack, useEffect, useId, onCleanup, mount } from 'what-core';
import { _contextOf } from 'what-core/internal';
import { _$merge } from 'what-core/render';
import { _hostInstance, _effectError, rootContainer } from './host.js';
import { SVG_ATTR_MAP } from './svg-attrs.js';
import { unitless } from './markup.js';

/**
 * How React code renders a translated component (mixed-translate.js
 * installs it): whether what-react is rendering `Comp` as a React component
 * now (an element of it in a React tree), and its native leaf there.
 * @type {{ renders: (Comp: Function) => boolean, render: (Comp: Function, props: any) => any } | null}
 */
let react = null;

/** @internal mixed-translate.js */
export function _setReactRender(renders, render) {
  react = { renders, render };
}

/**
 * A component translate mode made native (translate.js): marked as native,
 * so React code that renders it (an element of it, by value, on the server
 * and while hydrating) mounts it once, as mixed.js native() mounts a
 * component.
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
 * which case it returns _$renderNative(Comp, props), its native leaf. Never
 * in a program without a React tree.
 * @param {Function} Comp
 */
export function _$inReact(Comp) {
  return react !== null && react.renders(Comp);
}

/** @param {Function} Comp @param {any} props */
export function _$renderNative(Comp, props) {
  return /** @type {NonNullable<typeof react>} */ (react).render(Comp, props);
}

/**
 * A React root translate mode mounts natively (mixed-plugin.js nativeRoots):
 * `createRoot(container).render(<App />)` where `App` is native code. The
 * container is checked as createRoot() checks it and emptied, as React's
 * root empties it before it renders (`<App />` is built before render() is
 * called: while it builds, and after an error it throws, the container is
 * empty, as under React's root). render() mounts what the element built, as
 * mount() does.
 * @param {any} container
 */
export function _$root(container) {
  rootContainer(container, 'createRoot');
  if (container.nodeType === 9) container.documentElement?.remove();
  else container.textContent = '';
  return {
    render(/** @type {any} */ node) {
      mount(node, container);
    },
  };
}

// Native leaves of a React tree render in independent native server scopes.
// Use a leaf's React path plus a local index for matching, distinct ids.
export function _$id() {
  const host = /** @type {{ _nativeIdTree?: import('./tree-id.js').TreeId | null, _nativeIdIndex?: number } | null} */ (_hostInstance());
  if (host === null || host._nativeIdTree == null) return useId();
  const path = host._nativeIdTree;
  const index = host._nativeIdIndex ?? 0;
  host._nativeIdIndex = index + 1;
  const island = path.island === undefined ? '' : path.island + '_';
  return '_' + path.prefix + 'W_' + island + path.bits.toString(32) + '_' + index.toString(32) + '_';
}

// React's comparison of two deps arrays: the same length, each `Object.is`.
function sameDeps(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

/**
 * useEffect and useLayoutEffect with React's deps. `deps` is a function that
 * returns the deps array (`() => [count(), props.id]`), null for `[]` (one
 * run), or undefined (no array: a run whenever a value the callback read
 * changes). The callback runs untracked when the deps change by `Object.is`,
 * after the previous run's cleanup, in What's user phase.
 * @param {() => any} fn
 * @param {(() => any[]) | null} [deps]
 */
export function _$effect(fn, deps) {
  // Inside a React tree, an error the callback throws goes to React's error
  // boundary above, as a React effect's does.
  const host = _hostInstance();
  if (host !== null) {
    const run = fn;
    fn = () => {
      try {
        return run();
      } catch (error) {
        // Once What's flush is done: the boundary renders in a commit of its own.
        queueMicrotask(() => _effectError(host, error));
        return undefined;
      }
    };
  }
  if (deps === null) return useEffect(fn, []);
  if (deps === undefined) return useEffect(fn);
  /** @type {any[] | null} */
  let last = null;
  let version = 0;
  const changed = computed(() => {
    const next = deps();
    if (last === null || !sameDeps(last, next)) {
      last = next;
      version++;
    }
    return version;
  });
  useEffect(() => {
    changed();
    return untrack(fn);
  });
}

/**
 * useMemo with React's deps, as the function a computed() evaluates: `fn`
 * runs again, untracked, only when the deps change by `Object.is`.
 * @template T
 * @param {() => T} fn
 * @param {() => any[]} deps
 * @returns {() => T}
 */
export function _$memo(fn, deps) {
  /** @type {any[] | null} */
  let last = null;
  /** @type {any} */
  let value;
  return () => {
    const next = deps();
    if (last === null || !sameDeps(last, next)) {
      last = next;
      value = untrack(fn);
    }
    return value;
  };
}

/**
 * useCallback with React's deps: `make` returns the callback of the render
 * where the deps last changed (it reads the values it uses when it is made),
 * made again when they change. The function returned is the same one each
 * time and calls the latest; a binding that calls it while it renders runs
 * again when that changes, as React renders with the new callback.
 * @param {() => Function} make
 * @param {() => any[]} deps
 */
export function _$callback(make, deps) {
  /** @type {any[] | null} */
  let last = null;
  /** @type {any} */
  const current = signal(null);
  effect(() => {
    const next = deps();
    if (last === null || !sameDeps(last, next)) {
      last = next;
      const made = untrack(make);
      current(() => made);
    }
  });
  /** @this {unknown} */
  return function (...args) {
    return current().apply(this, args);
  };
}

/**
 * useContext: the context's value as an accessor. A What context (made by
 * what-core's createContext) is read from the What providers above; a React
 * context from the nearest provider in the React tree this native code
 * renders in (a translated component inside a React island or tree), and the
 * accessor follows the provider's value.
 * @param {any} context
 * @returns {() => any}
 */
export function _$context(context) {
  if (typeof context === 'function') {
    const map = _contextOf(context);
    if (map === null) return () => context._defaultValue;
    /** @type {any} */
    const held = map.get(context);
    return held && held._signal ? () => held() : () => held;
  }
  for (let p = /** @type {any} */ (_hostInstance()); p != null; p = p.parent) {
    const provided = p._ctxProvided;
    if (provided != null && provided.has(context)) {
      const signals = p._ctxSignals ?? (p._ctxSignals = new Map());
      let held = signals.get(context);
      if (held === undefined) {
        held = signal(provided.get(context));
        signals.set(context, held);
      }
      const read = held;
      return () => read();
    }
  }
  return () => context._defaultValue;
}

/**
 * A `style` value as React writes it: a number is pixels, except for React's
 * unitless properties, custom properties and 0.
 * @param {any} value
 */
export function _$style(value) {
  if (value == null || typeof value !== 'object') return value;
  /** @type {Record<string, any>} */
  let out = value;
  for (const key in value) {
    const v = value[key];
    if (typeof v !== 'number' || v === 0 || key[0] === '-' || unitless(key)) continue;
    if (out === value) out = { ...value };
    out[key] = v + 'px';
  }
  return out;
}

// React's SyntheticEvent methods, given to a DOM event once.
const SYNTHETIC = Symbol.for('what-react.synthetic');
/** @param {any} e */
function synthetic(e) {
  if (e == null || typeof e !== 'object' || e[SYNTHETIC] === true) return e;
  Object.defineProperties(e, {
    [SYNTHETIC]: { value: true },
    nativeEvent: { value: e.nativeEvent ?? e, configurable: true, writable: true },
    persist: { value() {}, configurable: true },
    isDefaultPrevented: { value() { return e.defaultPrevented; }, configurable: true },
    isPropagationStopped: { value() { return e.cancelBubble; }, configurable: true },
  });
  return e;
}

/**
 * An event handler of a translated component's host element that hands its
 * event on (a prop, a React package's callback): called with the DOM event
 * carrying React's SyntheticEvent methods (`persist`, `isDefaultPrevented`,
 * `isPropagationStopped`, `nativeEvent`); `type`, React's for a focusin or
 * focusout handler of onFocus or onBlur (`focus`, `blur`).
 * @param {any} fn
 * @param {string} [type]
 */
export function _$handler(fn, type) {
  if (typeof fn !== 'function') return fn;
  if (type === undefined) {
    /** @this {unknown} */
    return function (/** @type {any} */ e) {
      return fn.call(this, synthetic(e));
    };
  }
  // A focusin or focusout handler of React's onFocus or onBlur reads the
  // event as React's type while it runs.
  /** @this {unknown} */
  return function (/** @type {any} */ e) {
    Object.defineProperty(e, 'type', { value: type, configurable: true });
    try {
      return fn.call(this, synthetic(e));
    } finally {
      delete e.type;
    }
  };
}

/**
 * A `ref` of a translated component's host element, as React 19 keeps it: a
 * callback is called with the element, and when the element goes, its
 * cleanup runs (the function it returned) or it is called with null; a ref
 * object holds the element until then.
 * @param {any} ref
 */
export function _$ref(ref) {
  if (ref == null || (typeof ref !== 'function' && typeof ref !== 'object')) return ref;
  return (/** @type {Element | null} */ el) => {
    // A spread's ref is handed null when its writer goes (render.js
    // _$spreads): the cleanup below is what lets go of the element.
    if (el === null) return;
    const cleanup = typeof ref === 'function' ? ref(el) : (ref.current = el, undefined);
    onCleanup(() => {
      if (typeof cleanup === 'function') cleanup();
      else if (typeof ref === 'function') ref(null);
      else if (ref.current === el) ref.current = null;
    });
  };
}

// React's focus props, as the DOM's events that bubble, with React's type
// (translate.js FOCUS_EVENTS, which test/translate.test.js checks against).
export const FOCUS_PROPS = {
  onFocus: ['onFocusIn', 'focus'],
  onBlur: ['onFocusOut', 'blur'],
  onFocusCapture: ['onFocusInCapture', 'focus'],
  onBlurCapture: ['onFocusOutCapture', 'blur'],
};

// The name and the value a host element of a translated component is given
// for the prop `key` by React's rules, as translate.js writes a prop on the
// tag: null for a prop written as it is.
/** @returns {[string, ((value: any) => any) | null] | null} */
function hostRule(/** @type {string} */ key, /** @type {boolean | undefined} */ svg) {
  if (key === 'style') return ['style', _$style];
  if (key === 'ref') return ['ref', _$ref];
  if (/^on[A-Z]/.test(key)) {
    const focus = Object.hasOwn(FOCUS_PROPS, key) ? FOCUS_PROPS[/** @type {keyof typeof FOCUS_PROPS} */ (key)] : undefined;
    return focus === undefined ? [key, _$handler] : [focus[0], (fn) => _$handler(fn, focus[1])];
  }
  if (svg === true && Object.hasOwn(SVG_ATTR_MAP, key)) return [/** @type {any} */ (SVG_ATTR_MAP)[key], null];
  return null;
}

/**
 * The props a spread hands a translated component's host element
 * (`<div {...rest} />`), by the rules translate mode writes a prop on the tag
 * with: a style's numbers are pixels, onFocus and onBlur bubble with React's
 * types, a handler gets React's event methods, a ref is kept as React 19
 * keeps it, and on an SVG element (`svg`) a camelCase SVG prop is its
 * attribute. The spread's own props are what a spread of `props` holds
 * (render.js _$merge): a live prop stays a getter, read where the element
 * reads it. what-compiler compiles `{..._$hostProps(x)}` as `{...x}`, and
 * hands the element this call's result.
 * @param {any} props
 * @param {boolean} [svg]
 */
export function _$hostProps(props, svg) {
  const src = _$merge(props);
  const keys = Reflect.ownKeys(src);
  if (!keys.some((key) => typeof key === 'string' && hostRule(key, svg) !== null)) return src;
  // In the order the props hold them, as the element reads them (the last of
  // two names for one event is its handler).
  const out = {};
  for (const key of keys) {
    const d = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(src, key));
    const rule = typeof key === 'string' ? hostRule(key, svg) : null;
    if (rule === null) {
      Object.defineProperty(out, key, d);
      continue;
    }
    const [name, map] = rule;
    const get = d.get;
    Object.defineProperty(out, name, get !== undefined
      ? { get: map === null ? get : () => map(get.call(src)), enumerable: true, configurable: true }
      : { value: map === null ? d.value : map(d.value), writable: true, enumerable: true, configurable: true });
  }
  return out;
}

/**
 * useReducer's dispatch: inside a React tree, an error the reducer throws
 * goes to React's error boundary above, as React runs a reducer while it
 * renders; elsewhere, dispatch throws it.
 * @param {(action: any) => void} dispatch
 */
export function _$dispatch(dispatch) {
  const host = _hostInstance();
  if (host === null) return dispatch;
  return (/** @type {any} */ action) => {
    try {
      dispatch(action);
    } catch (error) {
      queueMicrotask(() => _effectError(host, error));
    }
  };
}

// Only server-compiled components carry the native renderer. Standalone
// React SSR itself does not need to load what-server for a React-only tree.
/**
 * @template {Function} T
 * @param {T} Comp
 * @param {(tree: any) => string} renderString
 * @param {(tree: any) => string} renderHydratable
 */
export function _$translatedServer(Comp, renderString, renderHydratable) {
  /** @type {any} */ (Comp)._whatString = renderString;
  /** @type {any} */ (Comp)._whatHydratable = renderHydratable;
  return _$translated(Comp);
}
