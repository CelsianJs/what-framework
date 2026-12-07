// Props on elements: spread, attributes, properties, class, style and refs.
// Part of the renderer (../render.js).

import { signal, effect, untrack, createRoot, onCleanup, getOwner, runWithOwner, __DEV__ } from '../reactive.js';
import { _setFieldProp, _showControlled, _writableProp, _isUnsafeAttr, _isEventProp, _copyProp, _isOwnProps, _controlFields, _selectsFor, _onChange } from '../dom.js';
import { isEnumeratedAttr } from '../markup-rules.js';
import { report, setNextBinding } from '../diagnostics.js';
import { NAMESPACES } from './namespace.js';
import { _hasSVGElement } from './insert.js';
import { on } from './events.js';

// --- spread(el, props) ---
// Fine-grained prop effects. Function props create individual effects.
// Event props use direct assignment.

function spread(el, props, after, options) {
  // A props object What built (forwarded props, a rest element) may hold live
  // props (dom.js _isLiveProp): each is bound like a reactive attribute,
  // reading the getter again when what it read changes.
  const live = props != null && _isOwnProps(props);
  // Own keys only, as React spreads props: a key written onto Object.prototype
  // is no prop. A key named `__proto__` is never written (setProp).
  const keys = Object.keys(Object(props));
  // An event is one whatever the case of its name (`onClick`, `onclick`):
  // the last name the props hold for it is its handler (`last`, by each
  // key's name: an event's in lower case).
  const last = {};
  for (const key of keys) last[_isEventProp(key) ? key.toLowerCase() : key] = key;
  for (const key of keys) {
    const event = _isEventProp(key);
    const name = event ? key.toLowerCase() : key;
    // Children are never an attribute: compiled JSX places a spread's
    // children in an element that has none of its own (common.js
    // spreadChildren), as React renders `<a {...props} />`.
    // A key an attribute written after the spread sets is that attribute's
    // (`<a {...rest} href="/x" />`, compiled JSX's `after`, an event's name
    // in lower case), as in React.
    if (key === 'children' || after?.includes(name) || last[name] !== key) continue;
    // A getter is bound as an accessor of it: a live prop, and a prop handed
    // on to the component that spreads it (`<Tag href={rest.href} />`, a lazy
    // slot that forwards the live prop: dom.js readLazy reads it again).
    const get = live && key !== 'ref' && /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(props, key)).get;
    const value = get ? () => props[key] : props[key];

    // A field's value or checked that follows state is bound as an attribute
    // of the field binds it, so the field shows it after its events.
    if (fieldSpread && typeof value === 'function' && (key === 'value' || key === 'checked')) fieldSpread(el, key, value);
    // An event handler: a listener the current owner removes. A live one
    // (`onClick={open() ? close : show}` handed through a rest) is the
    // current handler, bound again when the parent hands another, as React
    // calls the handler of its last render.
    else if (event) {
      if (get) effect(() => listen(el, name, value(), options));
      else listen(el, name, value, options);
    }
    // Anything else is written as setProp writes a prop: a ref is handed the
    // element (a function ref is a callback, never an accessor: a
    // `{...register('email')}` ref once saw undefined), a classList its
    // classes, and any other function is an accessor bound as a binding of
    // its own, owned like every binding. An input's type and a select's
    // multiple write the field's value again when they change it (retype).
    else retype(el, key, value);
  }
}

/**
 * @internal setProp() for a spread's props, and for an input's `type` and a
 * select's `multiple` as compiled JSX writes them. Those two decide what the
 * field's value can be (`date` drops `abc`, `text` keeps it; one option or
 * several), so a write that changes one writes the value and checked the
 * field's props hold again, as React writes them after its type, whether a
 * new writer, an accessor's next value or a writer's removal changed it. A
 * field the user edited and no prop controls keeps the edit. What changed is
 * read from the element's `type`, which a select's multiple changes too
 * (`select-one`, `select-multiple`), so a name in any case is one (`TYPE`,
 * which an HTML element folds; on an SVG element it is an attribute of its
 * own, which changes no `type`). An accessor is bound here, so each of its
 * values is compared, except where setProp takes a function as it is (a ref's
 * callback, a classList's, a key).
 */
function retype(el, key, value) {
  if (typeof value === 'function' && key !== 'ref' && key !== 'key' && key !== 'classList') {
    if (__DEV__) setNextBinding(el, `${el.localName}.${key}`);
    return effect(() => retype(el, key, value()));
  }
  const was = el.type;
  setProp(el, key, value);
  if (el.type !== was) _showControlled(el);
}
export { retype as _$retype };

/**
 * Compiled JSX's spreads with other writers (`<button {...rest} {...{ title:
 * 'last', onClick: b }} />`, `<a title={t} {...rest} />`, `{...attrs()}`):
 * `sources` are the spreads and the attributes between them in source order,
 * an array, or a function that gives one, read again when what it read
 * changes, as React renders an object spread again with its new keys. Each
 * name has one writer, the last source that holds it, in the place the first
 * one put it; a name is one whatever its spelling (writerName). A name the
 * sources no longer hold is removed. Only what-compiler's output for such an
 * element imports it: an element with one plain spread calls _$spread.
 */
export function _$spreads(el, sources, after) {
  if (typeof sources !== 'function') return spread(el, winners(sources, el), after);
  // Read again: each name's writer is bound under a scope of its own, the
  // element's owner's, so a run rebinds only the names whose writer changed
  // (a getter of a props object What built that stays, which its binding
  // follows; the same plain value, each read once a run), and unbinds and
  // clears a name no source holds. A field's value and checked are bound
  // last, once its other props (`type`, `multiple`, `max`) are written; a
  // later change of its type or multiple writes them again (retype).
  const owner = getOwner();
  /** @type {Map<string, { key: string, src: any, get: any, value: any, field: any, dispose: () => void }>} */
  const shown = new Map();
  // The names the attributes after the spreads write, as the sources' names
  // are compared (`tabIndex` after `{...{ tabindex }}` on an HTML element).
  after = after?.map((key) => writerName(key, el));
  const bind = (name, src, key) => {
    const get = _isOwnProps(src) ? /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(src, key)).get : undefined;
    const value = get ? undefined : src[key];
    const was = shown.get(name);
    if (was !== undefined) {
      if (get ? was.get === get && was.src === src : !was.get && was.key === key && Object.is(was.value, value)) return;
      // A field's plain value or checked is state the spread holds: a new
      // plain value is written to it, and the field, bound to it, shows it
      // again after its events (render.js fieldSpread), as a binding that
      // read state does. A writer of another kind is bound anew.
      if (was.field !== null && !get && was.key === key && typeof value !== 'function') {
        was.field(was.value = value);
        return;
      }
      was.dispose();
    }
    // A function (a signal, an accessor) is bound as it is, as `value={v}`.
    const field = !get && (key === 'value' || key === 'checked') && typeof value !== 'function' ? signal(value) : null;
    const dispose = untrack(() => runWithOwner(owner, () => createRoot((dispose) => {
      const one = Object.create(null);
      // A getter is called on its own source, as reading `src[key]` would
      // (one that reads `this.label`).
      if (get) Object.defineProperty(one, key, { get: () => get.call(src), enumerable: true });
      else if (field !== null) Object.defineProperty(one, key, { get: field, enumerable: true });
      else one[key] = value;
      spread(el, one);
      // A ref is let go of when its writer changes and when the element goes.
      if (key === 'ref') {
        const ref = get ? one.ref : value;
        onCleanup(() => applyRef(ref, null));
      }
      return dispose;
    })));
    shown.set(name, { key, src, get, value, field, dispose });
  };
  effect(() => {
    const next = writers(sources(), el);
    for (const [name, was] of shown) {
      if (next.has(name)) continue;
      was.dispose();
      shown.delete(name);
      // The one writer of the markup is dangerouslySetInnerHTML's.
      if (!_isEventProp(name)) retype(el, name === 'innerhtml' ? 'dangerouslySetInnerHTML' : was.key, undefined);
    }
    for (const [name, [src, key]] of next) {
      if (name !== 'children' && name !== 'value' && name !== 'checked' && !after?.includes(name)) bind(name, src, key);
    }
    for (const name of ['value', 'checked']) {
      const w = next.get(name);
      if (w !== undefined && !after?.includes(name)) bind(name, w[0], w[1]);
    }
  });
}

// The last writer of each name among `sources`, as one props object (getters
// of a props object What built kept: render.js _$merge).
function winners(sources, el) {
  const out = Object.create(null);
  for (const [src, key] of writers(sources, el).values()) _copyProp(out, src, key, _isOwnProps(src));
  return out;
}

// Each name's last writer among `sources`: [source, key], in the order the
// names first appear.
function writers(sources, el) {
  /** @type {Map<string, [any, string]>} */
  const names = new Map();
  for (let src of sources) {
    src = Object(src);
    for (const key of Object.keys(src)) names.set(writerName(key, el), [src, key]);
  }
  return names;
}

// The name a key writes on `el`, as the element reads it. An event's is in
// lower case (`onClick` and `onclick` are one listener), and so is an
// attribute's on an HTML element, which folds their case (`tabIndex` and
// `tabindex` are one); SVG's are not (`viewBox` and `viewbox` are two).
// React's names for one property are made one on every element: `class` for
// `className`, `for` for `htmlFor`, `innerhtml` for `dangerouslySetInnerHTML`,
// and an XLink or XML name is the attribute the namespace writer (_$xlink)
// writes for it: `xlink:href` for `xlinkHref` and `xlink:Href`, `xml:lang` for
// `xmlLang` and `xml:Lang`.
function writerName(key, el) {
  const name = key.toLowerCase();
  const html = el.namespaceURI === NAMESPACES[0];
  const xml = XML_NAME.exec(html ? name : key);
  return xml ? xml[1] + ':' + xml[2].toLowerCase()
    : name === 'classname' ? 'class' : name === 'htmlfor' ? 'for' : name === 'dangerouslysetinnerhtml' ? 'innerhtml'
    : html || _isEventProp(key) ? name : key;
}

// An XLink or XML attribute's name (`xlinkHref`, `xlink:href`, `xmlLang`), as
// a prefix and a local name; `xmlns` is neither.
const XML_NAME = /^(xlink|xml(?!ns)):?(.+)/;

// `name`: an event prop's name in lower case (`onclick`). onDoubleClick is
// React's name for `dblclick`, and onChange is React's change event (dom.js
// _onChange): it hears a text field's `input` too.
// `options`: compiled JSX's for an onChange with modifiers (`onChange__once`).
function listen(el, name, handler, options) {
  if (typeof handler !== 'function') return;
  name = name.slice(2);
  if (name === 'doubleclick') name = 'dblclick';
  if (name === 'change') {
    const change = handler;
    on(el, 'input', handler = (e) => _onChange(e, change), options);
  }
  on(el, name, handler, options);
}

/** @type {((el: Element, key: string, value: any) => boolean) | null} */
let xlink = null;

/**
 * @internal Install the writer of SVG's XLink and XML attributes
 * (`xlinkHref`, `xlink:href`, `xmlLang`, `xml:lang`), in their namespace as
 * React writes them: compiled JSX calls it at module scope where an SVG
 * element has such an attribute or a spread, so an app with neither carries
 * none of it.
 */
export function _$xlink() {
  xlink = (el, key, value) => {
    const name = XML_NAME.exec(key);
    if (name === null) return false;
    const [, prefix, local] = name;
    const ns = prefix === 'xml' ? 'http://www.w3.org/XML/1998/namespace' : 'http://www.w3.org/1999/xlink';
    if (value == null || value === false) el.removeAttributeNS(ns, local.toLowerCase());
    else el.setAttributeNS(ns, prefix + ':' + local.toLowerCase(), value);
    return true;
  };
}

// NOTE: this is the fine-grained-compiler path's setProp. A second
// implementation lives in dom.js (h()/diff path). See the longer note above
// the dom.js version. Key differences vs. dom.js setProp:
//   - assumes events are handled by the compiler (delegation or direct
//     addEventListener) — no el._events bookkeeping here.
//   - sanitizes URL attributes (href/src) against javascript: protocol.
//   - enforces innerHTML must be { __html: ... } — plain strings are warned.
function setProp(el, key, value) {
  // Ref handling — assign element to ref object/callback (defense in depth)
  if (key === 'ref') {
    applyRef(value, el);
    return;
  }

  // `key` identifies a list row and is never an attribute (defense in depth),
  // `__proto__` would set the element's prototype, and an event is the
  // compiler's (delegation, addEventListener).
  if (key === 'key' || key === '__proto__' || _isEventProp(key)) return;

  // A function classList, or an object with function entries, is reactive in
  // setClassList itself.
  if (key === 'classList') {
    setClassList(el, value);
    return;
  }

  // Reactive accessor: function values on non-event props are treated as
  // reactive getters. Wrap in an effect so the prop auto-updates.
  if (typeof value === 'function') {
    if (__DEV__) setNextBinding(el, `${el.localName}.${key}`);
    effect(() => setProp(el, key, value()));
    return;
  }

  // Sanitize URL attributes: reject dangerous protocols and srcdoc. A refused
  // value leaves no attribute, not even one an earlier write set.
  if (_isUnsafeAttr(key, value)) {
    el.removeAttribute(key);
    if (typeof console !== 'undefined') {
      console.warn(`[what] Blocked unsafe URL in "${key}" attribute:`, value);
    }
    return;
  }

  const isSvg = _hasSVGElement && el instanceof SVGElement;

  // An XLink or XML attribute (`xlinkHref`, `xlink:href`, `xmlLang`) in its
  // namespace, once a module whose JSX may write one installed the writer
  // (_$xlink).
  if (isSvg && xlink?.(el, key, value)) return;

  if (key === 'class' || key === 'className') {
    _writeClass(el, value, isSvg);
  } else if (key === 'dangerouslySetInnerHTML' || key === 'innerHTML') {
    // innerHTML takes { __html } only: a string is refused, { __html } marks
    // markup someone trusted.
    if (key === 'dangerouslySetInnerHTML' || (value && typeof value === 'object' && '__html' in value)) {
      const html = value?.__html ?? '';
      if (typeof __DEV__ !== 'undefined' && __DEV__ && typeof html === 'string' && /(<script|onerror\s*=|onload\s*=|javascript:)/i.test(html)) {
        console.warn('[what] dangerouslySetInnerHTML contains potential XSS vectors. Ensure content is sanitized.');
      }
      el.innerHTML = html;
    } else if (__DEV__ && value != null && value !== '') {
      report('ERR_UNSAFE_INNERHTML', { subject: { kind: 'element', name: el.localName } });
    }
  } else if (key === 'style') {
    setStyle(el, value);
  } else if (_setFieldProp(el, key, value)) {
    // A form field's state, before the nullish and boolean branches (dom.js
    // Form fields).
  } else if (value == null) {
    // null / undefined — attribute must be ABSENT (React/Solid semantics), not
    // stringified to "undefined"/"null". Caught before the data-*/aria-*, SVG
    // and property-reflected branches. Reflected props (e.g. el.title) are reset
    // first so removeAttribute() clears both the attribute and the property.
    if (_writableProp(el, key)) {
      try { el[key] = ''; } catch { /* a property '' does not fit (files) */ }
    }
    el.removeAttribute(key);
  } else if (isEnumeratedAttr(key)) {
    el.setAttribute(key, value);
  } else if (typeof value === 'boolean') {
    if (value) el.setAttribute(key, '');
    else el.removeAttribute(key);
  } else if (isSvg) {
    el.setAttribute(key, value);
  } else if (_writableProp(el, key)) {
    el[key] = value;
  } else {
    el.setAttribute(key, value);
  }
}

// --- Specialized attribute setters ---
// The compiler statically knows most attribute names, so it emits direct calls
// to these monomorphic helpers instead of routing everything through the
// generic setProp() dispatcher (which re-checks ref/key/url/class/style/...
// string-compares on every reactive update). setProp() remains the target for
// spreads, URL attributes (href/src/action — sanitization lives there) and any
// name the compiler can't classify.
//
// Function values are reactive ACCESSORS (e.g. `value={() => user().name}`),
// exactly like setProp treats them: wrap in an effect that re-applies the
// resolved value.

// The write is a binding's, which the last argument tells setValue and
// setChecked (the other setters take two).
function _wrapPropAccessor(el, accessor, apply) {
  if (__DEV__) setNextBinding(el, `${el.localName}.${apply.name}`);
  effect(() => apply(el, accessor(), 1));
}

// class / className — hottest dynamic attribute in real apps. The compiler emits
// className() for elements it knows are HTML (or MathML), which skips the SVG
// check; setClass() is for SVG elements and anything it cannot place.
export function className(el, value) {
  if (typeof value === 'function') return _wrapPropAccessor(el, value, className);
  _writeClass(el, value, false);
}

export function setClass(el, value) {
  if (typeof value === 'function') return _wrapPropAccessor(el, value, setClass);
  _writeClass(el, value, _hasSVGElement && el instanceof SVGElement);
}

// --- class and classList ---
// `class` (or `className`) sets the class attribute and `classList` toggles
// classes over it, composed in prop order exactly as the server folds them into
// one attribute: a classList after class toggles over what class writes, then
// and on every later write of that class; a class after classList replaces the
// attribute, then and on every later write, and the classList no longer shows.
//
// `el._cl` is the classList's state, from the classList's first write: `on`,
// each key's resolved truthiness; `base`, the attribute as class last wrote it
// (or as it stood when the classList arrived), which a key that leaves the
// object falls back to; `overClass`, whether the element had a class attribute
// when the classList arrived, which a class prop before it always leaves (an
// empty one included), so that its later writes are toggled over; `replaced`,
// set once a class prop that came after the classList has written. A class
// write on an element without a classList touches nothing else.
//
// A class of null, undefined or false writes no attribute, as the server
// writes none; `el._cl` is then null until a classList arrives, which composes
// over an empty attribute, as the server folds the two. With a classList the
// attribute is empty, as the server folds it. Any other value is written as
// its text, as the server writes it.

// Every class write on every path goes through here.
export function _writeClass(el, value, svg) {
  const cl = el._cl;
  if (value == null || value === false) {
    if (cl == null) {
      el.removeAttribute('class');
      el._cl = null;
      return;
    }
    value = '';
  }
  const cls = String(value);
  if (svg) el.setAttribute('class', cls);
  else el.className = cls;
  if (cl == null) return;
  cl.base = cls;
  if (!cl.overClass) {
    cl.replaced = true;
    return;
  }
  const list = el.classList;
  for (const key in cl.on) toggleClasses(list, key, cl.on[key]);
}

// classList={{ active: isActive(), done: () => done() }}: each key is toggled
// by the truthiness of its value, and a key may name several space-separated
// classes. A function classList, or a function entry, is a reactive accessor:
// one effect re-applies the object whenever what it reads changes. A key an
// earlier object had and this one lacks falls back to the class attribute.
// A classList of null or undefined on an element without one is none, as the
// server folds none.
export function setClassList(el, value) {
  if (typeof value === 'function') return _wrapPropAccessor(el, value, applyClassList);
  if (value == null) {
    if (el._cl != null) applyClassList(el, value);
    return;
  }
  if (hasAccessorEntry(value)) return _wrapPropAccessor(el, () => value, applyClassList);
  applyClassList(el, value);
}

function hasAccessorEntry(value) {
  for (const key in value) {
    if (typeof value[key] === 'function') return true;
  }
  return false;
}

function applyClassList(el, value) {
  let cl = el._cl;
  if (cl == null) {
    if (cl === null) el.setAttribute('class', '');
    const base = el.getAttribute('class');
    el._cl = cl = { on: null, base, overClass: base !== null, replaced: false };
  }
  const prev = cl.on;
  /** @type {Record<string, boolean>} */
  const next = {};
  if (value != null) {
    for (const key in value) {
      const on = value[key];
      next[key] = !!(typeof on === 'function' ? on() : on);
    }
  }
  cl.on = next;
  if (cl.replaced) return;
  const list = el.classList;
  if (prev !== null) {
    for (const key in prev) {
      if (!(key in next)) restoreClasses(list, key, cl.base);
    }
  }
  for (const key in next) toggleClasses(list, key, next[key]);
}

function toggleClasses(list, key, on) {
  if (!/\s/.test(key)) {
    if (key) list.toggle(key, on);
    return;
  }
  for (const name of key.split(/\s+/)) {
    if (name) list.toggle(name, on);
  }
}

// A key gone from the classList: each of its classes goes back to whether the
// class attribute has it.
function restoreClasses(list, key, base) {
  const tokens = base ? base.split(/[\t\n\f\r ]+/) : [];
  for (const name of key.split(/\s+/)) {
    if (name) list.toggle(name, tokens.includes(name));
  }
}

// ref={...}: a callback is called with the element, a ref object gets
// `.current`. Anything else is left to the caller: an unassigned `let el`, or
// one that still holds the element of an earlier render, which is a node and
// not a ref object. The return value is what the compiler assigns back to a
// `let`/`var` ref.
export function applyRef(ref, el) {
  if (typeof ref === 'function') ref(el);
  else if (ref !== null && typeof ref === 'object' && ref.nodeType === undefined) ref.current = el;
  else return el;
  return ref;
}

// style: a string is the element's whole inline style (cssText), and so is
// an object, written property by property: the first object replaces what
// the element had (a string's declarations, the server's), a later one
// clears the properties the previous one set and it does not. Anything else
// (null, undefined, false) clears the inline style. Every path writes it
// here: h() and runtime setProp (dom.js), compiled JSX, spreads, hydration.
// A custom property (`--accent`), like a dashed name, is not a property of
// the CSSOM object: it is set and removed by name, as React does.
export function setStyle(el, value) {
  if (typeof value === 'function') return _wrapPropAccessor(el, value, setStyle);
  const prev = el._lastStyleObj;
  if (value !== null && typeof value === 'object') {
    const style = el.style;
    if (prev != null) {
      for (const prop in prev) if (!(prop in value)) writeStyle(style, prop, '');
    } else if (el.hasAttribute('style')) {
      el.removeAttribute('style');
    }
    for (const prop in value) writeStyle(style, prop, value[prop] ?? '');
    el._lastStyleObj = { ...value };
    return;
  }
  el._lastStyleObj = null;
  if (typeof value === 'string') el.style.cssText = value;
  else if (el.hasAttribute('style')) el.removeAttribute('style');
}

function writeStyle(style, prop, value) {
  if (prop[0] === '-') style.setProperty(prop, value);
  else style[prop] = value;
}

// Plain attribute set — used for data-*/aria-* (statically recognizable).
// null/undefined removes the attribute rather than writing "null"/"undefined".
// Booleans are stringified ("true"/"false") because aria-* boolean strings are
// meaningful.
export function setAttr(el, name, value) {
  if (typeof value === 'function') {
    return _wrapPropAccessor(el, value, (e2, v) => setAttr(e2, name, v));
  }
  if (value == null) el.removeAttribute(name);
  else el.setAttribute(name, value);
}

// value and checked — a form field's state (dom.js Form fields): a property
// write that a default never moves, null releasing the field. On an element
// whose value is an attribute (an <option>, a checkbox's value), setProp.
// `bound`: 1 when the write is a binding's (the compiler's, in the effect it
// wraps an expression that can read state in; an accessor's, which
// _wrapPropAccessor applies). A field a binding that read state controls
// shows what the binding holds after each of its events (dom.js
// _controlFields).
function setValue(el, value, bound) {
  if (typeof value === 'function') return _wrapPropAccessor(el, value, setValue);
  if (bound === 1) _controlFields(el);
  if (!_setFieldProp(el, 'value', value)) setProp(el, 'value', value);
}

export function setChecked(el, value, bound) {
  if (typeof value === 'function') return _wrapPropAccessor(el, value, setChecked);
  if (bound === 1) _controlFields(el);
  if (!_setFieldProp(el, 'checked', value)) setProp(el, 'checked', value);
}

// spread(), setProp() and setValue() as code written by hand calls them: one
// given a <select> or an <option> brings the code that keeps their selection
// (dom.js _installSelects). Compiled JSX imports them without it (`_$spread`,
// `_$setProp`, `_$setValue`) and installs it from a module whose JSX has a
// select or an option (`_$selects()`), so an app that makes none carries none.
function handSpread(el, props) {
  _selectsFor(el);
  spread(el, props);
}

function handSetProp(el, key, value) {
  _selectsFor(el);
  setProp(el, key, value);
}

function handSetValue(el, value, bound) {
  _selectsFor(el);
  setValue(el, value, bound);
}

export { handSpread as spread, handSetProp as setProp, handSetValue as setValue, spread as _$spread, setProp as _$setProp, setValue as _$setValue };
export { _installSelects as _$selects } from '../dom.js';

// What spread() hands a value or checked that follows state (a live prop, an
// accessor) to, once a spread on a field exists: the binding an attribute of
// the field would be.
/** @type {((el: Element, key: string, accessor: () => any) => void) | null} */
let fieldSpread = null;

/** @internal Compiler output: `el`, an <input>, <textarea> or <select> whose props a spread sets (`_$spread(_$controlled(el), props)`). */
export function _$controlled(el) {
  fieldSpread = (field, key, accessor) => (key === 'value' ? setValue : setChecked)(field, accessor);
  return el;
}

// --- classList(el, classes): setClassList for hand-written code ---
export function classList(el, classes) {
  setClassList(el, classes);
}
