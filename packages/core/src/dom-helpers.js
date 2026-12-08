// What Framework - Low-level DOM, props, and form field helpers (leaf module)
//
// Shared by dom.js (vnode rendering) and render-dom.js (compiled JSX &
// hydration) so neither imports the other in a cycle.

import { _thrownMessage } from './diagnostics.js';
import {
  untrack,
  getOwner,
  _currentComponent,
  _serverComponentOwner,
  _enterFrame,
  _exitFrame,
  _tracking,
  runWithOwner,
  _runOwned,
  __DEV__,
} from './reactive.js';
import {
  REFUSED_ATTRS,
  URL_ATTRS,
  ATTRIBUTE_VALUE_TYPES,
  isAriaAttr,
  isUnsafeUrl,
  selectedOptions,
} from './markup-rules.js';
import { _afterWalk, _installOptionsChanged } from './hydration-hooks.js';

/** @internal Whether `value` is a DOM node (or looks like one: a node of another realm). */
export function _isDomNode(value) {
  if (!value || typeof value !== 'object') return false;
  if (typeof Node !== 'undefined' && value instanceof Node) return true;
  return typeof value.nodeType === 'number' && typeof value.nodeName === 'string';
}

// --- Attribute sanitization (shared by both setProp implementations) ---

export function _isEventProp(key) {
  // Setting bit 5 folds the ASCII uppercase and lowercase pairs.
  return key.length > 2 && (key.charCodeAt(0) | 32) === 111 && (key.charCodeAt(1) | 32) === 110;
}

export function _isUnsafeAttr(key, value) {
  const lower = key.toLowerCase();
  return REFUSED_ATTRS.has(lower) || (URL_ATTRS.has(lower) && isUnsafeUrl(value));
}

export { isAriaAttr as _isAriaAttr };

// --- _liveRegionNodes(tracked) ---

export function _liveRegionNodes(tracked) {
  /** @type {any[] | null} */
  let out = null;
  for (const node of tracked) {
    const end = /** @type {any} */ (node)._rangeEnd;
    if (!end || end.parentNode !== node.parentNode) continue;
    if (!out) out = tracked.slice();
    const buf = /** @type {any[]} */ (out);
    for (let n = node.nextSibling; n; n = n.nextSibling) {
      buf.push(n);
      if (n === end) break;
    }
  }
  return out || tracked;
}

// --- Mount target & root tracking ---

export function _mountTarget(container, fn) {
  const el = typeof container === 'string' ? document.querySelector(container) : container;
  if (el == null || typeof el.nodeType !== 'number') {
    throw Object.assign(new Error(__DEV__
      ? _thrownMessage('ERR_MOUNT_TARGET_MISSING', `${fn}() got no container element: ${typeof container === 'string' ? `no element matches "${container}"` : `it was ${String(container)}`}`)
      : `[what] ${fn}() got no container element`), { code: 'ERR_MOUNT_TARGET_MISSING' });
  }
  return el;
}

// The root mounted or hydrated into each container.
const mountedRoots = /* @__PURE__ */ new WeakMap();

/**
 * Record `dispose` as the root of `container`, disposing the root it held
 * before. Returns the unmount function: it disposes the root and, while that
 * root is still the container's, empties the container.
 */
export function _trackRoot(container, dispose) {
  const previous = mountedRoots.get(container);
  const unmount = () => {
    const current = mountedRoots.get(container) === unmount;
    if (current) mountedRoots.delete(container);
    dispose();
    if (current) container.textContent = '';
  };
  mountedRoots.set(container, unmount);
  previous?.();
  return unmount;
}

// --- Component SSR frames ---

export function getCurrentComponent() {
  return _currentComponent();
}

export function _beginComponentSSR(Component, parent) {
  const frame = _serverComponentOwner(Component, parent);
  if (parent !== undefined) frame._parentCtx = parent;
  else {
    const o = frame.owner;
    frame._parentCtx = o !== null && o.Component !== undefined ? o : parentFrame(frame);
  }
  _enterFrame(frame);
  return frame;
}

function parentFrame(frame) {
  for (let o = frame.owner; o != null; o = o.owner) {
    if (o.Component !== undefined) return o;
  }
  return null;
}

export function _endComponentSSR(frame) {
  _exitFrame(frame);
}

/** Run `fn` with an existing SSR frame as the current owner. */
export function _runInComponentSSR(frame, fn) {
  return runWithOwner(frame, fn);
}

// --- Lazy children, live props, and prop copying ---

let placing = false;

/** @type {((build: () => any) => any) | null} */
let outsideRead = null;

/** Hydration's off-walk build, for reads that do not place what they read (render.js). */
export function _setOutsideRead(fn) {
  outsideRead = fn;
}

let flat = false;

/**
 * Compiled code's read of `props[key]` where the value is placed. `inPlace`
 * is 1 where the server writes the value with no markers of its own around it.
 */
export function _place(props, key, inPlace, fallback) {
  const fallsBack = arguments.length > 3;
  if (_isLiveProp(props, key)) {
    /** @type {(() => any) & { _forward?: boolean }} */
    const read = fallsBack ? () => { const v = props[key]; return v === undefined ? fallback : v; } : () => props[key];
    read._forward = true;
    return read;
  }
  placing = true;
  const outer = flat;
  flat = inPlace === 1;
  try {
    const v = props[key];
    return fallsBack && v === undefined ? fallback : v;
  } finally {
    placing = false;
    flat = outer;
  }
}

export const PROPS = Symbol.for('what-core.props.v1');
const MARK = { value: 1 };
const HIDE = { enumerable: false };

/** `props`, a plain object, marked as a props object of What's (PROPS): its getters are kept by every copy. */
export function _markProps(props) {
  return Object.defineProperty(props, PROPS, MARK);
}

/** Compiled JSX's props object made the one its component sees, in place: Object.prototype, the mark hidden. */
export function _ownProps(props) {
  if (Object.getPrototypeOf(props) === null) return Object.defineProperty(Object.setPrototypeOf(props, Object.prototype), PROPS, MARK);
  if (Object.prototype.propertyIsEnumerable.call(props, PROPS)) Object.defineProperty(props, PROPS, HIDE);
  return props;
}

/** Whether the object `x` is a props object What built whose getters are What's (live props, lazy children): marked, or with no prototype. */
export function _isOwnProps(x) {
  return x[PROPS] > 0 || Object.getPrototypeOf(x) === null;
}

/** Whether `props[key]` is a live prop: a getter, not a lazy JSX one, of a props object What built. */
export function _isLiveProp(props, key) {
  if (props == null || typeof props !== 'object' || !_isOwnProps(props)) return false;
  const d = Object.getOwnPropertyDescriptor(props, key);
  return d === undefined ? props[PROPS] === 2 : d.get !== undefined && /** @type {any} */ (d.get)._lazy !== true;
}

export function _copyProps(props, omit) {
  if (props == null) return {};
  const own = _isOwnProps(props);
  if (!own && !omit) return { ...props };
  const out = {};
  let live = false;
  for (const key in props) {
    if (Object.hasOwn(props, key) && !(omit && omit.includes(key)) && _copyProp(out, props, key, own)) live = true;
  }
  return live ? _markProps(out) : out;
}

export function _copyProp(out, src, key, own) {
  const get = own ? /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(src, key)).get : undefined;
  if (get) {
    Object.defineProperty(out, key, { get, enumerable: true, configurable: true });
    return true;
  }
  _setOwnProp(out, key, src[key]);
  return false;
}

export function _setOwnProp(props, key, value) {
  if (key in props) Object.defineProperty(props, key, { value, writable: true, enumerable: true, configurable: true });
  else props[key] = value;
}

export function _placeFlat(build) {
  const outer = flat;
  flat = true;
  try {
    return build();
  } finally {
    flat = outer;
  }
}

export function _takeFlat() {
  const was = flat;
  flat = false;
  return was;
}

export function _installLazyChildren(Component, target, lazyChildren, slots) {
  /** @type {any[]} */
  const cache = [null];
  const define = (key, factory) => {
    if (cache.length === 1 && !_isOwnProps(target)) _markProps(target);
    const at = cache.push(factory, undefined, 0, null) - 4;
    /** @type {(() => any) & { _lazy?: boolean }} */
    const get = function () {
      const place = placing;
      placing = false;
      return readLazy(cache, at, place);
    };
    get._lazy = true;
    Object.defineProperty(target, key, { get, enumerable: true, configurable: true });
  };
  if (lazyChildren) {
    if (Component._deferChildren) target.children = lazyChildren;
    else define('children', lazyChildren);
  }
  if (slots) for (const key in slots) define(key, slots[key]);
  return cache.length === 1 ? null : (owner) => {
    if (__DEV__ && owner === null) for (let at = 1; at < cache.length; at += 4) cache.splice(at + 1, 3, undefined, 0, null);
    cache[0] = owner;
  };
}

const PLACED = {};
const FORWARDS = 3;

function readLazy(cache, at, place) {
  const home = cache[0];
  let value = cache[at + 1];
  const state = cache[at + 2];
  if (state === FORWARDS) return place ? value : value();
  if (place) {
    if (state !== 1) value = buildLazy(cache[at], home !== null && getOwner() === null ? home : null);
    cache[at + 1] = holdsNodes(value) ? PLACED : value;
    cache[at + 2] = value?._forward ? FORWARDS : 2;
    return value;
  }
  if (state === 0) {
    const build = () => buildLazy(cache[at], home);
    value = cache[at + 1] = outsideRead === null ? build() : outsideRead(build);
    cache[at + 2] = 1;
    if (value?._forward) return (cache[at + 2] = FORWARDS, value());
  }
  if (value !== PLACED && (home === null || !holdsNodes(value))) return value;
  if (cache[at + 3] === null) {
    const build = () => readLazy(cache, at, true);
    build._lazyChildren = true;
    cache[at + 3] = [build];
  }
  return cache[at + 3];
}

function buildLazy(factory, owner) {
  return owner !== null ? _runOwned(owner, factory) : untrack(factory);
}

function holdsNodes(value) {
  return _isDomNode(value) || (Array.isArray(value) && value.some(holdsNodes));
}

// --- Navigation signal ---

const NAV_SIGNAL = Symbol.for('what.navigation.signal.v1');

export function _handleNavigationSignal(error) {
  if (error == null) return false;
  const handler = error[NAV_SIGNAL];
  if (typeof handler !== 'function') return false;
  handler(error);
  return true;
}

// Compiled JSX's lazy children and slots (_$lazyChildren, _$slots) reach a
// component the vnode renderer runs only on a vnode render.js componentVNode
// made, which installs their reading here first.
/** @type {(...args: Parameters<typeof _installLazyChildren>) => ReturnType<typeof _installLazyChildren>} */
export let _vnodeLazyProps = () => null;

/** @internal What makes a component vnode with compiled JSX's lazy children or slots calls this first. */
export function _installVNodeLazyProps() {
  _vnodeLazyProps = _installLazyChildren;
}

// --- Form fields ---

/**
 * Write prop `key` of a form field `el` and return true, or return false
 * when `key` is not a field prop of `el`.
 */
export function _setFieldProp(el, key, value) {
  if (key.length < 5) return false;
  const tag = el.tagName;
  if (tag === 'OPTION' || tag === 'SELECT') {
    if (selects !== null) return selects(el, tag, key, value);
    if (__DEV__) console.error(`[what] internal: a <${el.localName}>'s ${key} was written before what-core installed its select code.`);
    return false;
  }
  if (tag === 'INPUT' && key === 'checked') {
    const on = value == null ? undefined : !!value;
    if (el._$checked !== on) el.checked = (el._$checked = on) === true;
  } else if (tag === 'INPUT' && key === 'defaultChecked') {
    el.defaultChecked = !!value;
    if (value && el.type === 'radio' && el._$checked === undefined && el.form) {
      for (const other of _formMember(el.form, 'elements')) if (other._$checked && other.name === el.name) other.checked = true;
    }
  } else if ((key !== 'value' && key !== 'defaultValue')
    || (tag === 'INPUT' ? ATTRIBUTE_VALUE_TYPES.has(el.type) : tag !== 'TEXTAREA')) {
    return false;
  } else if (key === 'defaultValue') {
    el.defaultValue = value == null ? '' : String(value);
  } else {
    const str = value == null ? undefined : String(value);
    if (el._$value !== str) {
      el._$value = str;
      if (el.type === 'file' ? !str : str === undefined || el.type !== 'number' || el.validity.badInput || (el.value || NaN) != +str) writeValue(el, str ?? '');
    }
  }
  return true;
}

function writeValue(el, value) {
  const was = el._$seen;
  const seen = was === el.value;
  el.value = value;
  el._$seen = seen ? el.value : was;
}

/** @type {typeof selectProp | null} */
let selects = null;

/** @internal Install what the props of a <select> and its <option>s need. */
export function _installSelects() {
  selects = selectProp;
}

/** @internal Install the select code for `el` when it is a select or an option. */
export function _selectsFor(el) {
  if (selects === null && (el.tagName === 'SELECT' || el.tagName === 'OPTION')) selects = selectProp;
}

function selectProp(el, tag, key, value) {
  if (tag === 'OPTION') {
    if (key === 'value') {
      if (value == null) el.removeAttribute('value');
      else el.value = value;
      _optionsChanged(el);
    } else if (key === 'selected' || key === 'defaultSelected') {
      el.defaultSelected = !!value;
      _keepSelection(el);
    } else return false;
  } else if (key === 'defaultValue') setSelectDefault(el, value);
  else if (key === 'value') _setSelectValue(el, value);
  else return false;
  return true;
}

/**
 * @internal Called by a binding of `el`'s value or checked, in its run, with
 * the value read: when the run read state, `el` shows what its props hold
 * after each of its events.
 */
export function _controlFields(el) {
  if (!_tracking()) return;
  el._$kept = true;
  const win = el.ownerDocument.defaultView || globalThis.window;
  if (!win || win._$controlled) return;
  win._$controlled = true;
  for (const type of ['input', 'change', 'compositionend', 'reset']) {
    win.addEventListener(type, controlledChanged, true);
    win.addEventListener(type, controlledChanged);
  }
}

function controlledChanged(e) {
  const el = e.composedPath()[0];
  if (e.type !== 'reset' && (e.isComposing || !el?._$kept
    || (e.type !== 'change' && (el.options || el.type === 'checkbox' || el.type === 'radio')))) return;
  if (e.eventPhase === 1) setTimeout(showControlled, 0, el);
  else queueMicrotask(() => showControlled(el));
}

/** @internal Call `handler` with `e`, an `input` or `change` event, when it is React's change event. */
export function _onChange(e, handler) {
  const el = e.target;
  const change = e.type === 'change';
  const text = 'selectionStart' in el && !el.files && !ATTRIBUTE_VALUE_TYPES.has(el.type);
  e._$change ??= text ? el.value !== el._$seen : change;
  if (e._$change) handler(e);
  if (text) {
    el._$seen = change && e.isTrusted ? undefined : el.value;
    hearScriptWrites(el);
  }
}

function hearScriptWrites(el) {
  const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
  const set = desc?.set;
  if (set === undefined || Object.hasOwn(el, 'value')) return;
  Object.defineProperty(el, 'value', {
    configurable: true,
    get: /** @type {PropertyDescriptor} */ (desc).get,
    set(next) {
      set.call(this, next);
      this._$seen = undefined;
    },
  });
}

function showControlled(el) {
  if (el.localName === 'form') {
    for (const field of _formMember(el, 'elements')) if (field._$kept) showControlled(field);
    return;
  }
  const value = el._$value;
  if (value !== undefined) {
    if (el._$select) el._$select(el, value);
    else if (!el.files && el.value !== value && (el.type !== 'number' || (!el.validity.badInput && (el.value || NaN) != +value))) writeValue(el, value);
  }
  if (el._$checked === undefined) return;
  const group = el.type !== 'radio' || !el.name ? [el]
    : el.form ? _formMember(el.form, 'elements') : el.getRootNode().querySelectorAll('input[type=radio]');
  for (const field of group) {
    if (field._$kept && field._$checked !== undefined && field.type === el.type && field.name === el.name) field.checked = field._$checked;
  }
}
export { showControlled as _showControlled };

function _setSelectValue(el, value) {
  if (value == null && el._$value === undefined) return;
  _selectionKeeper = _keepSelection;
  el._$value = value ?? undefined;
  el._$select = _setSelectValue;
  _installOptionsChanged(_optionsChanged);
  const write = (el._$selectWrite = (el._$selectWrite || 0) + 1);
  if (!markOptions(el, value, 'selected')) {
    const retry = () => el._$selectWrite === write && markOptions(el, value, 'selected');
    if (!_afterWalk(retry)) queueMicrotask(retry);
  }
}

function markOptions(el, value, prop) {
  const options = [...el.options];
  const values = options.map((option) => option.value);
  el._$marked = [options, values];
  const chosen = selectedOptions(values, value);
  for (let i = 0; i < options.length; i++) if (options[i][prop] !== chosen[i]) options[i][prop] = chosen[i];
  if (prop === 'selected' && !el.multiple && !chosen.includes(true)) el.selectedIndex = -1;
  return values.length > 0 && [value].flat().every((v) => values.includes(String(v)));
}

function _keepSelection(el) {
  const select = el.closest('select');
  if (select !== null) refollow(select, true);
}

function _optionsChanged(parent, text) {
  const tag = parent.localName;
  if (text === 1 && tag === 'option' && parent.hasAttribute('value')) return;
  const select = tag === 'select' ? parent : tag === 'optgroup' || tag === 'option' ? parent.closest('select') : null;
  if (select !== null) refollow(select, false);
}

function refollow(select, always) {
  if (select._$refollow !== undefined) {
    select._$refollow ||= always;
    return;
  }
  select._$refollow = always;
  const run = () => {
    const now = select._$refollow;
    select._$refollow = undefined;
    if (now || optionValuesChanged(select)) follow(select);
  };
  if (!_afterWalk(run)) run();
}

function optionValuesChanged(select) {
  const marked = select._$marked;
  if (marked === undefined) return true;
  const [options, values] = marked;
  const now = select.options;
  if (now.length !== options.length) return true;
  for (let i = 0; i < options.length; i++) {
    if (now[i] !== options[i] || now[i].value !== values[i]) return true;
  }
  return false;
}

function follow(select) {
  if (select._$value !== undefined) markOptions(select, select._$value, 'selected');
  else if (select._$default !== undefined && !select._$chosen && !select._$following) {
    select._$following = true;
    const mark = () => {
      select._$following = false;
      if (select._$value === undefined && !select._$chosen) markOptions(select, select._$default, 'defaultSelected');
    };
    if (!_afterWalk(mark)) mark();
  }
}

/** @type {((option: Element) => void) | null} */
export let _selectionKeeper = null;

function setSelectDefault(el, value) {
  if (value == null) return;
  if (el._$default === undefined) el.addEventListener('change', () => { el._$chosen = true; });
  el._$default = value;
  _selectionKeeper = _keepSelection;
  _installOptionsChanged(_optionsChanged);
  const apply = () => {
    if (el._$default !== value) return;
    markOptions(el, value, 'defaultSelected');
    _keepSelection(el);
  };
  apply();
  if (!_afterWalk(apply)) queueMicrotask(apply);
}

// --- What the user changed before hydration ---

export function _changedFields(el, out, seen) {
  if (el.type !== 'radio') {
    const changed = changedField(el);
    if (changed !== null) out.push(changed);
    return;
  }
  const group = el.form !== null ? _formMember(el.form, 'elements') : el.ownerDocument.getElementsByName(el.name);
  const radios = [];
  for (const radio of group) {
    if (radio.localName !== 'input' || radio.type !== 'radio' || radio.name !== el.name || radio.form !== el.form || seen.has(radio)) continue;
    seen.add(radio);
    radios.push(radio);
  }
  if (radios.length === 0 || radios.every((radio) => radio.checked === radio.hasAttribute('checked'))) return;
  const copies = untouched(radios);
  radios.forEach((radio, i) => { if (radio.checked !== copies[i].checked) out.push([radio, radio.checked]); });
}

function untouched(els) {
  const doc = els[0].ownerDocument;
  const form = doc.createElement('form');
  const copies = els.map((el) => copyOf(el, doc));
  _formMember(form, 'append')(...copies);
  _formMember(form, 'reset')();
  return copies;
}

function copyOf(el, doc) {
  const copy = doc.createElement(el.localName);
  for (const name of el.getAttributeNames()) if (name !== 'is') copy.setAttribute(name, el.getAttribute(name));
  if (el.localName === 'textarea') copy.textContent = el.defaultValue;
  else if (el.localName === 'select') {
    let group = null;
    let groupCopy = null;
    for (const option of el.options) {
      const parent = option.parentElement;
      let into = copy;
      if (parent !== el && parent !== null && parent.localName === 'optgroup') {
        if (parent !== group) {
          group = parent;
          groupCopy = copy.appendChild(copyOf(parent, doc));
        }
        into = groupCopy;
      }
      into.appendChild(copyOf(option, doc)).textContent = option.text;
    }
  }
  return copy;
}

function changedField(el) {
  if (el.type === 'file' || el.type === 'image') return null;
  if (el.tagName === 'SELECT') {
    const [copy] = untouched([el]);
    const options = [...el.options];
    const live = options.map((option) => option.selected);
    const reset = copy.options;
    if (!live.some((selected, i) => selected !== reset[i].selected)) return null;
    el._$chosen = true;
    return [el, options, live];
  }
  if (el.type === 'checkbox') {
    if (el.checked === el.hasAttribute('checked')) return null;
    return el.checked !== untouched([el])[0].checked ? [el, el.checked] : null;
  }
  if (el.value === (el.tagName === 'TEXTAREA' ? el.defaultValue : el.getAttribute('value') ?? '')) return null;
  return el.value !== untouched([el])[0].value ? [el, el.value] : null;
}

/** The fields a hydration claimed changed (_changedFields) show what they showed. */
export function _restoreFields(fields) {
  for (const [el, shown, live] of fields) {
    if (live !== undefined) {
      shown.forEach((option, i) => { if (!live[i]) option.selected = false; });
      shown.forEach((option, i) => { if (live[i]) option.selected = true; });
      if (!el.multiple && !live.includes(true)) el.selectedIndex = -1;
    } else if (shown === false) el.checked = false;
    else if (shown !== true && el.value !== shown) el.value = shown;
  }
  for (const [el, shown] of fields) if (shown === true) el.checked = true;
}

export function _writableProp(el, key) {
  for (let o = el; o !== null; o = Object.getPrototypeOf(o)) {
    const d = Object.getOwnPropertyDescriptor(o, key);
    if (d !== undefined) return d.writable === true || d.set !== undefined;
  }
  return false;
}

export function _formMember(form, name) {
  const value = Reflect.get(Object.getPrototypeOf(form), name, form);
  return typeof value === 'function' ? value.bind(form) : value;
}

export function _resetForm(form, onError) {
  const fields = [..._formMember(form, 'elements')];
  const held = fields.map((el) => [el._$value, el._$checked]);
  const attempt = (write) => {
    try { write(); } catch (error) { onError(error); }
  };
  attempt(_formMember(form, 'reset'));
  fields.forEach((el, i) => {
    const [value, checked] = held[i];
    if (value !== undefined) attempt(() => (el._$select ? el._$select(el, value) : (el.value = value)));
    if (checked !== undefined) attempt(() => { el.checked = checked; });
  });
}
