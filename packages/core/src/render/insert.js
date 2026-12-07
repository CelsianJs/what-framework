// Placing children: text, nodes, arrays and reactive regions, and the plain
// fields of a list row. Part of the renderer (../render.js).

import { _symbolChild, _readRowItem, effect, _livesWithRow, _readAlone, _effectWhenNeeded, _ownerRecord, _handleError, _isDisposed, HANDLED, getOwner, runWithOwner, __DEV__ } from '../reactive.js';
import { _liveRegionNodes } from '../dom.js';
import { setNextBinding } from '../diagnostics.js';
import { vnodeRows } from '../vnode-renderer.js';
import { failures } from './component.js';
import { hotRecordOf, hotHeld, hotPlaced } from './hot-replace.js';
import { valuesToNodes, reconcileInsert } from './vnode-rows.js';
import { isHydrating } from './hydrate.js';
import { isServerRender } from '../server-context.js';

// --- Generic text insertion hook ---
// External text engines (e.g., what-text) register a callback here via
// _setTextInsertHook(). When null (default), zero cost — no module loaded,
// no branch taken. The hook receives (parentElement, textString) on every
// dynamic text insertion and update.
/** @type {((parent: any, text: string) => void) | null} */
let _onTextInsert = null;

export function _setTextInsertHook(fn) {
  _onTextInsert = typeof fn === 'function' ? fn : null;
}

// Dynamic text was written in `parent`: the text engine hears it, and a
// select follows an option whose text is its value, one with no `value`
// attribute (dom.js _optionsChanged, which passes over the text of an option
// with a value: its label, which changes nothing the select shows). `options`
// is inOptions(parent), which a binding whose parent stays the same asks once.
export function textWritten(parent, text, options = inOptions(parent)) {
  if (_onTextInsert !== null) _onTextInsert(parent, text);
  if (options) optionsChanged(parent, 1);
}

// Whether text written in `parent` can change what a select shows: text in
// an option, or directly in an optgroup or a select. Text anywhere else
// changes no option, and is not reported.
function inOptions(parent) {
  const tag = parent.localName;
  return tag === 'option' || tag === 'optgroup' || tag === 'select';
}

// --- insert(parent, child, marker?) ---
// Places `child` in `parent` before `marker`:
// - string/number → text
// - function → reactive region (an effect keeps it current)
// - mapArray inserter → a self-managing list
// - DOM node → inserted as is
// - array, vnode, anything else → reconciled
//
// `marker` undefined (not null) is the compiler saying "this child is the
// element's only content": a text value is then set with one textContent write
// instead of creating and inserting a text node. null means "append".
// `devName` is the compiler's development name for the binding,
// "li.children@src/App.jsx:15:11".

// What has a select a value controls select its options again when a region
// or list changes the children of `parent` (dom.js _optionsChanged): installed
// by the field code once a value controls a select, so a program without one
// carries none of it. Until then, a select another copy of what-core wrote the
// value of carries that copy's code (`_$select`, dom.js _setSelectValue): the
// options under it, or under one of its groups, changed, so it writes its
// value again. `text` 1: the text of `parent` was written.
/** @type {(parent: any, text?: 1) => void} */
export let optionsChanged = (parent) => {
  if (!parent._$select) parent = parent.parentNode;
  parent?._$select?.(parent, parent._$value);
};

/** @internal */
export function _installOptionsChanged(fn) {
  optionsChanged = fn;
}
// The same, called by keyed rows of another package (what-react's mixed.js).
export { optionsChanged as _$childrenChanged };

export function insert(parent, child, marker, devName) {
  const type = typeof child;
  if (type === 'string' || type === 'number') {
    if (marker === undefined && child !== '' && parent.firstChild === null) {
      parent.textContent = child;
      return parent.firstChild;
    }
    return parent.insertBefore(document.createTextNode(String(child)), marker || null);
  }

  if (type === 'function') {
    if (child._mapArray) return child(parent, marker || null);
    // Deferred component children: realize once, no reactive wrapper.
    if (child._lazyChildren) return insert(parent, child(), marker);
    // insertReactive, written out: a frame fewer under each level of a
    // recursive component.
    effect(region(parent, child, marker, vnodeRows !== null ? getOwner() : null), __DEV__ ? { name: devName || 'children', binding: parent } : undefined);
    return;
  }

  if (child != null && type === 'object' && child.nodeType > 0) {
    if (__DEV__ && child._hotSlot !== undefined) {
      for (const node of hotPlaced(child)) parent.insertBefore(node, marker || null);
      return child;
    }
    return parent.insertBefore(child, marker || null);
  }

  return reconcileInsert(parent, child, null, marker || null);
}

// child() is evaluated exactly once per run, inside the effect. The first run
// decides between the text fast path (later runs write textNode.data, no
// allocation) and the general reconcile path. The effect owns what each run
// builds and disposes it before the next run, so a component or binding a run
// creates goes away with the content it belongs to.
// Compiled JSX calls it directly (`_$reactive`) for a function written in the
// hole itself, which insert() could only pass on.
function insertReactive(parent, child, marker, devName) {
  // Keyed vnode rows outlive the region's runs: they belong to the owner the
  // region is created under (see _vnodeRows).
  effect(region(parent, child, marker, vnodeRows !== null ? getOwner() : null), __DEV__ ? { name: devName || 'children', binding: parent } : undefined);
}

export { insertReactive as _$reactive };

// The function a region's effect runs. While its value is text, a run writes
// its text node when the text differs from the text the region wrote last,
// which it keeps (`text`), not from the node's: text something else wrote
// into the node stays until the value changes. Technique credit: Solid's
// insertExpression compares with the value it last inserted.
function region(parent, child, marker, scope) {
  const m = marker || null;
  /** @type {any} */
  let current = null;
  /** @type {Text | null} */
  let textNode = null;
  let text = '';
  let options = false;
  let mounted = false;
  /** @type {any} */
  let rows = null;

  return () => {
    const val = child();
    const vt = typeof val;
    if (!mounted) {
      mounted = true;
      if (vt === 'string' || vt === 'number') {
        const str = String(val);
        if (marker === undefined && str !== '' && parent.firstChild === null) {
          parent.textContent = str;
          textNode = /** @type {Text} */ (parent.firstChild);
        } else {
          textNode = parent.insertBefore(document.createTextNode(str), m);
        }
        text = str;
        textWritten(parent, str, options = inOptions(parent));
        current = textNode;
        return;
      }
    } else if (textNode !== null && (vt === 'string' || vt === 'number')) {
      const str = String(val);
      if (str !== text) textNode.data = text = str;
      textWritten(parent, str, options);
      return;
    }
    // Not text (or no longer text): this region holds content of its own.
    textNode = null;
    if (vnodeRows !== null) {
      const keyed = vnodeRows(val, rows, false, scope);
      if (keyed !== null) {
        if (current !== null) current = reconcileInsert(parent, null, current, m);
        rows = keyed;
        rows.update(parent, m, val);
        return;
      }
      if (rows !== null) {
        rows.remove();
        optionsChanged(parent);
      }
    }
    current = reconcileInsert(parent, val, current, m);
  };
}

// Text `str` as a child of `parent` before `marker`: its text node, or, with
// `marker` undefined (the element's only content) and nothing in it yet, one
// textContent write and `parent` itself: the node is then its first child,
// which is not looked up (the browser makes its object then) until someone
// needs it.
export function textAt(parent, str, marker) {
  if (marker === undefined && str !== '' && parent.firstChild === null) {
    parent.textContent = str;
    return parent;
  }
  return parent.insertBefore(document.createTextNode(str), marker || null);
}

// The text node of the row field at `i`. A field that is its element's only
// content holds the element (textAt) until its node is first needed. One
// hydration claimed inside the server's merged text holds its part of it
// (claimOwnText), which answers as such an element does: its first child is
// the node it becomes.
export function fieldText(value) {
  const type = typeof value;
  if (type === 'string') return value;
  if (type === 'number') return String(value);
  if (__DEV__ && type === 'symbol') symbolChild(value);
  return value == null || type === 'boolean' || type === 'symbol' ? '' : null;
}

// Development: a Symbol child dropped here (ERR_SYMBOL_CHILD), on the path
// the render is on.
export function symbolChild(value) {
  _symbolChild(value, isHydrating() ? 'hydration' : isServerRender() ? 'server' : 'client');
}

export function writeField(fields, i, item) {
  const text = fieldText(fields[i + 1](item));
  if (text === null) return false;
  writeText(fields, i, text);
  return true;
}

// `text` in the field at `i`, written when it differs from the text the
// field wrote last (`fields[i + 4]`), not from its node's, as a region's text
// is: text something else wrote into the node stays until the value changes.
export function writeText(fields, i, text) {
  if (fields[i + 4] === text) return;
  fields[i + 4] = text;
  const node = fieldNode(fields, i);
  node.data = text;
  if (node.parentNode !== null) textWritten(node.parentNode, text);
}

// `node` shows a field of the row whose item `cell` holds, `text` at first:
// `write(fields, i, item)` shows it for the row's next item (reactive.js
// _setRowItem). `owner` is what a plain child belongs to (writePlain).
export function bindField(cell, node, read, write, owner, text) {
  const fields = cell.fields;
  if (fields === null) cell.fields = [node, read, write, owner, text];
  else fields.push(node, read, write, owner, text);
}

/**
 * A keyed row's plain field of its item, placed as insert() places a child
 * (`marker`). `elsewhere`: the compiler's 1 for a field that is not in the
 * template its row's callback returns.
 */
export function _$field(parent, cell, value, marker, read, elsewhere) {
  const text = fieldText(value);
  // Text that can go before its row does (in a region of the row that runs
  // again, in a row of a list inside the row) is not the row's to write: its
  // node would be held, and written, for as long as the row lives.
  if (text === null || (elsewhere === 1 && !fieldLives(cell, getOwner()))) {
    insert(parent, () => read(_readRowItem(cell)), marker);
    return;
  }
  bindField(cell, textAt(parent, text, marker), read, writeField, null, text);
  textWritten(parent, text);
}

export function fieldNode(fields, i) {
  const node = fields[i];
  if (node.nodeType !== 1) return node;
  const text = node.firstChild;
  return (fields[i] = text !== null && text.nodeType === 3 ? text : node.insertBefore(document.createTextNode(''), text));
}

// --- _$plain(parent, read, marker, devName) ---
// The compiler's form of a child that is an expression with no call in it
// (`{props.title}`, `{item.price * item.qty}`): reading it twice is reading it
// once, and nothing but what it reads can change it. It is read once, as the
// first run of an effect, and what it read decides how it is kept current:
// - nothing reactive (a prop handed a plain value): its text is written and
//   nothing is kept;
// - only the item of a list row being built (a row's component handed the
//   item, `<Row item={item} />`, reading `props.item.label`): its text node is
//   a field of the row, which the row's item cell writes when the row gets
//   another item (_$field), with no effect per field;
// - anything else, or a value that is not text: the region any reactive child
//   is, its first run this one.
export function _$plain(parent, read, marker, devName) {
  _effectWhenNeeded(read, bindPlain, parent, marker, __DEV__ ? { name: devName || 'children', binding: parent } : undefined);
}

// What _effectWhenNeeded hands the first value of a plain child to.
function bindPlain(value, source, read, parent, marker, owner) {
  if (source === null) {
    const type = typeof value;
    if (value == null || type === 'boolean' || type === 'symbol') {
      if (__DEV__ && type === 'symbol') symbolChild(value);
      return null;
    }
    if (type === 'string' || type === 'number') {
      const str = String(value);
      textAt(parent, str, marker);
      textWritten(parent, str);
      return null;
    }
  } else if (rowField !== null && rowField(value, source, read, parent, marker, owner)) return null;
  return plainRegion(value, read, parent, marker, owner);
}

// --- Plain children that are fields of a list row ---
// Reached only through _$rowFields, which what-compiler writes in the options
// of a keyed list whose rows can hold such a child (a component, or a plain
// child that is more than one field of the item): a program with no such list
// carries none of this, and a plain child that reads a row's item is then the
// region any reactive child is.

/** @type {((value: any, source: any, read: () => any, parent: Node, marker: any, owner: any) => boolean) | null} */
let rowField = null;
/** @type {((cell: any) => void) | null} */
export let sweepFields = null;
// Whether what `owner` holds lives exactly as long as the row whose item
// `cell` holds, for _$field: it is the row's scope, until a row can hold a
// component (the same call installs both), whose children's fields live as
// long as the row too.
/** @type {(cell: any, owner: any) => boolean} */
export let fieldLives = (cell, owner) => owner === cell.building;

/**
 * @internal Let a plain child (_$plain) that reads only the item of the list
 * row being built be a field of that row. Returns true: what-compiler writes
 * the call as the value of an option of the list (`fields: _$rowFields()`).
 */
export function _$rowFields() {
  rowField = bindRowField;
  sweepFields = dropFailedFields;
  fieldLives = _livesWithRow;
  return true;
}

// A plain child whose first value came from `source`, the item of a list row,
// alone: text that belongs to something that lives exactly as long as the row
// (reactive.js _livesWithRow) is a field of the row, kept with what it
// belongs to, under which it is read again. Anything else is not: a field of
// something that goes before its row (the run of a region, an inner list's
// row, a boundary's arm) would be held, and written, until the row's next
// item. Returns whether it bound one.
function bindRowField(value, source, read, parent, marker, owner) {
  const text = fieldText(value);
  if (text === null || !_livesWithRow(source, owner)) return false;
  bindField(source, textAt(parent, text, marker), read, writePlain, _ownerRecord(owner), text);
  textWritten(parent, text);
  return true;
}

// The row whose item `cell` holds is built. Once a component has suspended
// (`failures`), one may have done so while this row was built: the fields it
// bound before it did are not in the row and belong to nothing.
function dropFailedFields(cell) {
  const fields = cell.fields;
  if (failures === 0 || fields === null) return;
  for (let i = 0; i < fields.length; i += 5) {
    const owner = fields[i + 3];
    if (owner !== null && _isDisposed(owner)) dropField(fields, i);
  }
}

// The region a plain child is when it needs an effect, its first value shown:
// the region's first run is handed the value already read, and reads from
// then on.
function plainRegion(value, read, parent, marker, owner) {
  let first = true;
  const run = region(parent, () => {
    if (!first) return read();
    first = false;
    const v = value;
    value = undefined;
    return v;
  }, marker, vnodeRows !== null ? _ownerRecord(owner) : null);
  run();
  return run;
}

// A plain child that is a row's field (bindRowField): its row has another
// item. It is read again, creating nothing (reactive.js _readAlone), and text
// from the row's item alone is written to its node. Anything else (it read
// something reactive, its value is not text, it threw) is read once more as
// it was first read, as the first run of an effect under the owner it was
// created under, which becomes the region it then needs (rebindPlain); an
// error goes where an effect's goes, and the field is read again for the
// row's next item.
function writePlain(fields, i, item, cell) {
  const read = fields[i + 1];
  const owner = fields[i + 3];
  try {
    const text = fieldText(_readAlone(read, cell));
    if (text !== null) {
      writeText(fields, i, text);
      return true;
    }
  } catch { /* thrown again below, where an effect's first run fails or is held */ }
  try {
    runWithOwner(owner, () => _effectWhenNeeded(read, rebindPlain, fields, i));
  } catch (err) {
    const left = _handleError(owner, err);
    if (left !== HANDLED) {
      try { console.error('[what] Uncaught error in effect during update:', left); } catch { /* no console */ }
    }
  }
  return true;
}

// The field's new value: text from its row's item alone is written to its
// node; anything else makes it the region it would have been, in the node's
// place, from here on.
function rebindPlain(value, source, read, fields, i, owner) {
  // Gone since the read began (a held read that landed after an upgrade).
  if (fields[i] === null) return null;
  if (source === null || source.fields === fields) {
    const text = fieldText(value);
    if (text !== null) {
      writeText(fields, i, text);
      return null;
    }
  }
  const node = fieldNode(fields, i);
  dropField(fields, i);
  const parent = node.parentNode;
  // Not in the document any more: nothing to show it in.
  if (parent === null) return null;
  const marker = node.nextSibling;
  parent.removeChild(node);
  return plainRegion(value, read, parent, marker, owner);
}

// The field at `i` is no longer its row's: it holds nothing and writes nothing.
function dropField(fields, i) {
  fields[i] = fields[i + 1] = fields[i + 3] = fields[i + 4] = null;
  fields[i + 2] = fieldGone;
}

function fieldGone() {
  return true;
}

/** @internal Whether `value` is a DOM node (or looks like one: a node of another realm). */
export function _isDomNode(value) {
  if (!value || typeof value !== 'object') return false;
  if (typeof Node !== 'undefined' && value instanceof Node) return true;
  return typeof value.nodeType === 'number' && typeof value.nodeName === 'string';
}

// Check if parent is an SVG element. Cached typeof check avoids repeated lookups.
export const _hasSVGElement = typeof SVGElement !== 'undefined';
export function _isSvgParent(parent) {
  return _hasSVGElement
    && parent instanceof SVGElement
    && parent.tagName !== 'foreignObject';
}

// --- _region(fn, isSvg) ---
// A reactive region between two comment markers: <!--fn--> value <!--/fn-->.
// The effect re-reads the live parent from the end marker on every run, so the
// region survives being built in a fragment and moved into the document. Like
// insertReactive's, the effect owns what each run builds.
export function _region(fn, isSvg) {
  const startMarker = document.createComment('fn');
  const endMarker = document.createComment('/fn');
  const frag = document.createDocumentFragment();
  frag.appendChild(startMarker);
  frag.appendChild(endMarker);
  const scope = vnodeRows !== null ? getOwner() : null;
  /** @type {Node[]} */
  let current = [];
  /** @type {any} */
  let rows = null;
  if (__DEV__) setNextBinding(endMarker, fn.name || 'region');
  effect(() => {
    const val = fn();
    const host = endMarker.parentNode;
    if (host === null) return;
    if (vnodeRows !== null) {
      const keyed = vnodeRows(val, rows, isSvg, scope);
      if (keyed !== null) {
        removeRegionNodes(host, current);
        current = [];
        rows = keyed;
        rows.update(host, endMarker, val);
        return;
      }
      if (rows !== null) rows.remove();
    }
    removeRegionNodes(host, current);
    current = valuesToNodes(val, host, [], isSvg);
    if (__DEV__ && hotRecordOf !== null) current = hotHeld(current);
    for (let i = 0; i < current.length; i++) host.insertBefore(current[i], endMarker);
    optionsChanged(host);
  });
  // Everything between the markers is replaced on every run, so an OUTER
  // region that embeds this one removes the live range rather than trusting a
  // snapshot. See _liveRegionNodes.
  /** @type {any} */ (startMarker)._rangeEnd = endMarker;
  return frag;
}

// The removal set is the LIVE one: a list or a nested region inside the region
// has been replacing its own nodes since they were recorded.
function removeRegionNodes(host, current) {
  for (const old of _liveRegionNodes(current)) {
    if (old.parentNode === host) host.removeChild(old);
  }
}

// --- _listFragment(inserter) ---
// A mapArray inserter rendered as a value (a list inside a fragment root, a
// component's children, a region's value) rather than through insert(). The
// <!--list--> start marker pairs with the inserter's own <!--/list--> end
// marker, so whoever embeds the fragment can find every row the list ever
// inserts, not just the rows that existed when it was embedded.
export function _listFragment(inserter) {
  const frag = document.createDocumentFragment();
  const startMarker = document.createComment('list');
  frag.appendChild(startMarker);
  /** @type {any} */ (startMarker)._rangeEnd = inserter(frag, null);
  return frag;
}
