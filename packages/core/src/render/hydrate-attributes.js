// Reconcile a claimed element's server attributes with its template or vnode.

import { __DEV__, getOwner } from '../reactive.js';
import { _selectionKeeper, _writableProp, _isEventProp } from '../dom.js';
import { markupName, FIELD_PROPS, FIELD_TAGS, ATTRIBUTE_VALUE_TYPES } from '../markup-rules.js';
import { vnodeProp, vnodeRefuses } from '../vnode-renderer.js';
import { _hasSVGElement } from './insert.js';
import { NAMESPACES } from './namespace.js';
import { applyRef } from './props.js';
import { watchAttrs } from './hydrate.js';

// A claimed element's attributes become its template node's: the server's
// that the template does not write are stale, and a static one the server
// left out or wrote otherwise takes the template's value. `owned` names the
// attributes the element's bindings write in full on their first run
// (what-compiler, separated by spaces): the server's stay for them to write.
// Every other attribute the server wrote goes, the bindings writing the
// dynamic ones again.
export function keepTemplateAttrs(el, t, owned) {
  const want = templateAttrs(t);
  // Names, not el.attributes: the attribute map is an object per element.
  const names = el.hasAttributes() ? el.getAttributeNames() : null;
  let left = names === null ? 0 : names.length;
  // The key the server put on a component's first element, which goes.
  let key = false;
  if (names !== null) {
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (owned !== undefined && owns(owned, name)) left--;
      else if (name === 'data-hk' && !t.hasAttribute(name)) {
        key = true;
        left--;
      }
    }
  }
  let same = left * 3 === want.length;
  for (let i = 0; same && i < want.length; i += 3) same = el.getAttribute(want[i]) === want[i + 1];
  if (same) {
    if (!key) return;
    el.removeAttribute('data-hk');
    if (_selectionKeeper !== null && el.localName === 'option') _selectionKeeper(el);
    return;
  }
  if (names !== null) {
    for (let i = 0; i < names.length; i++) {
      if (!t.hasAttribute(names[i]) && (owned === undefined || !owns(owned, names[i]))) el.removeAttribute(names[i]);
    }
  }
  for (let i = 0; i < want.length; i += 3) {
    if (el.getAttribute(want[i]) !== want[i + 1]) el.setAttributeNS(want[i + 2], want[i], want[i + 1]);
  }
  if (_selectionKeeper !== null && el.localName === 'option') _selectionKeeper(el);
}

// Whether attribute `name` is one of `owned` (keepTemplateAttrs).
function owns(owned, name) {
  return owned === name || (owned.length > name.length && (' ' + owned + ' ').includes(' ' + name + ' '));
}

// The template's static attributes and the `owned` ones (keepTemplateAttrs).
export function templateWants(t, owned) {
  const want = new Set();
  const attrs = templateAttrs(t);
  for (let i = 0; i < attrs.length; i += 3) want.add(attrs[i]);
  if (owned !== undefined) for (const name of owned.split(' ')) want.add(name);
  return want;
}

// HTML's boolean attributes: present is true whatever the value (made on
// the first comparison, in development).
/** @type {Set<string> | null} */
let booleanAttrs = null;
const booleanAttributes = () => booleanAttrs ??= new Set(['allowfullscreen', 'async', 'autofocus', 'autoplay', 'checked', 'controls', 'default', 'defer', 'disabled', 'formnovalidate', 'inert', 'ismap', 'itemscope', 'loop', 'multiple', 'muted', 'nomodule', 'novalidate', 'open', 'playsinline', 'readonly', 'required', 'reversed', 'selected']);

// Whether the server's value `was` of attribute `name` is the client's `now`
// as the DOM reads it: a boolean attribute by its presence, `style` by the
// declarations it holds, and a text field's value left out as the empty one.
// Anything else, class token order and a URL as written included, by its
// text.
export function sameAttr(el, name, was, now) {
  if (was === now) return true;
  if (el.namespaceURI !== NAMESPACES[0]) return false;
  if (name === 'value' && el.localName === 'input' && !ATTRIBUTE_VALUE_TYPES.has(/** @type {HTMLInputElement} */ (el).type)) return (was ?? '') === (now ?? '');
  if (was === null || now === null) return false;
  if (booleanAttributes().has(name)) return true;
  if (name !== 'style') return false;
  const probe = el.ownerDocument.createElement('div');
  probe.setAttribute('style', was);
  const before = probe.style.cssText;
  probe.setAttribute('style', now);
  return probe.style.cssText === before;
}

// A template node's attributes as [name, value, namespace, ...], read from
// the node once.
function templateAttrs(t) {
  const node = /** @type {any} */ (t);
  if (node._attrs === undefined) {
    node._attrs = [];
    for (const attr of t.attributes) node._attrs.push(attr.name, attr.value, attr.namespaceURI);
  }
  return node._attrs;
}

// Whether the setter for prop `key` would write `value` as the attribute
// value `current` the server wrote: a string or number it writes as it is.
// Not a value the URL and attribute rules refuse (dom.js _isUnsafeAttr, from
// the renderer slot: a vnode exists only where h.js installed it), `value` (a
// property, not the attribute), or an empty string for a property the element
// reads as a boolean (`disabled: ''` is not disabled, `disabled=""` is; any
// other string is true both ways).
function keepsAttr(el, key, value, current) {
  if ((typeof value !== 'string' && typeof value !== 'number') || current !== String(value)) return false;
  if (key === 'value' || /** @type {Function} */ (vnodeRefuses)(key, value)) return false;
  // A custom element's own property need not reflect its attribute (a setter
  // that keeps state of its own): it takes the prop as a mount does.
  if (el.localName.includes('-') && _writableProp(el, key)) return false;
  return current !== '' || !(key in el && typeof el[key] === 'boolean');
}

// The attribute a prop writes on `el`, or null for a prop that writes none of
// its own: children, key, ref, a delegated handler ($$click), raw inner HTML,
// a listener, a classList (it writes class, which `fold` removed first), and
// a form field's value or checked (a property: the server's attribute there
// showed it, and goes unless a default prop writes it).
function attrOf(el, key) {
  if (key === 'children' || key === 'key' || key === 'ref' || key.startsWith('$$') || key === 'innerHTML'
    || key === 'dangerouslySetInnerHTML' || key === 'classList' || _isEventProp(key)) return null;
  if (FIELD_PROPS.has(key) && FIELD_TAGS.has(el.localName)) {
    if (el.localName !== 'input') return null;
    if (key === 'checked') return null;
    if (key === 'value' && !ATTRIBUTE_VALUE_TYPES.has(el.type)) return null;
  }
  return markupName(key);
}

// The server attributes no prop renders, removed: an event handler's name
// (a listener, not an attribute), a key, anything the client never writes.
function dropUnrendered(el, props, fold, names) {
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    let rendered = name === 'class' && fold;
    for (const k in props) {
      if (rendered) break;
      const a = attrOf(el, k);
      rendered = a !== null && (a === name || a.toLowerCase() === name);
    }
    if (!rendered) el.removeAttribute(name);
  }
  if (_selectionKeeper !== null && el.localName === 'option') _selectionKeeper(el);
}

// A reactive prop whose attribute the server wrote: the attribute stands
// until the effect's first run writes the client's value over it (every
// setter writes its attribute whole), and goes when that run is held on a
// value that has not landed, as a client render would show none yet.
function hydrateReactiveProp(el, key, value, svg, name) {
  let ran = false;
  /** @type {Function} */ (vnodeProp)(el, key, () => {
    const v = value();
    ran = true;
    return v;
  }, svg);
  if (!ran) el.removeAttribute(name);
}

// What a vnode element's props render, written onto the claimed element as
// createDOM writes them (dom.js _setVNodeProp, from the renderer slot), so
// that its attributes end exactly as a client render's: an attribute the
// server wrote stays as it is where a prop renders exactly that value
// (keepsAttr), every other prop is written by its setter, each of which
// writes its attribute whole (a refused URL removes it, a style object
// replaces the inline style), and an attribute no prop renders is removed.
// The server attributes the props name are counted on the way: when that is
// all of them, none is left over. `value` is a property, so its attribute
// goes first. With a classList the server folded class and classList into
// one attribute; writing them in prop order from no attribute ends on the
// attribute the server wrote. Raw inner HTML is the client's: written again
// only when it differs.
export function hydrateElementProps(el, props) {
  const fold = props.classList != null;
  if (__DEV__) {
    const want = new Set(fold ? ['class'] : []);
    for (const key in props) {
      const name = attrOf(el, key);
      if (name !== null) want.add(name);
    }
    watchAttrs(el, want);
  }
  if (fold) el.removeAttribute('class');
  // Whether it is an SVG element, read when a setter first needs it.
  /** @type {boolean | null} */
  let svg = null;
  const raw = props.dangerouslySetInnerHTML ?? props.innerHTML;
  const keepHtml = raw != null && typeof raw === 'object' && el.innerHTML === (raw.__html ?? '');
  // Names, not el.attributes: the attribute map is an object per element.
  const names = el.hasAttributes() ? el.getAttributeNames() : null;
  // The server attributes the props name, and whether two props name one.
  let named = 0;
  let twice = false;
  for (const key in props) {
    const value = props[key];
    const name = attrOf(el, key);
    if (name === null) {
      if (key === 'ref') applyRef(value, el);
      // `$$click` and the like: a delegated handler, assigned as compiled code does.
      else if (key.startsWith('$$')) {
        el[key] = value;
        el.$$owner = getOwner();
      } else if (key !== 'children' && key !== 'key' && !(keepHtml && (key === 'innerHTML' || key === 'dangerouslySetInnerHTML'))) {
        /** @type {Function} */ (vnodeProp)(el, key, value, svg ??= _hasSVGElement && el instanceof SVGElement);
      }
      continue;
    }
    const current = names === null ? null : el.getAttribute(name);
    if (current !== null) {
      named++;
      if (!twice && (name !== key || key !== key.toLowerCase())) {
        twice = (name !== key && Object.hasOwn(props, name)) || (name.toLowerCase() !== key && Object.hasOwn(props, name.toLowerCase()));
      }
      if (!(fold && name === 'class')) {
        if (keepsAttr(el, key, value, current)) continue;
        if (typeof value === 'function' && key !== 'value') {
          hydrateReactiveProp(el, key, value, svg ??= _hasSVGElement && el instanceof SVGElement, name);
          continue;
        }
        if (key === 'value') el.removeAttribute(name);
      }
    }
    /** @type {Function} */ (vnodeProp)(el, key, value, svg ??= _hasSVGElement && el instanceof SVGElement);
  }
  if (names !== null && (named !== names.length || twice)) dropUnrendered(el, props, fold, names);
}
