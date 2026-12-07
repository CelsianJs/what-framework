// Keyed vnode rows, and reconciling a region's array of nodes. Part of the
// renderer (../render.js).

import { createRoot, runWithOwner, __DEV__ } from '../reactive.js';
import { _liveRegionNodes } from '../dom.js';
import { isVNode, vnodeRenderer } from '../vnode-renderer.js';
import { vnodeRuntimeMissing } from './component.js';
import { hotRecordOf, hotPlacement, hotHeld } from './hot-replace.js';
import { optionsChanged, _isDomNode, _isSvgParent, _region, symbolChild } from './insert.js';
import { reportDuplicateKey, moveRow } from './list.js';

// --- Keyed vnode rows ---
// A region whose value is an array of vnodes that all carry a key (the h() and
// JSX-runtime spelling of a keyed list, and the runtime <For>), or one vnode
// with a key (React's way to start it again: a list of one), keeps a row per
// key from one run to the next, as a compiled keyed list does: a key that
// persists keeps its row, nodes and component while its new vnode renders what
// its old one did (sameVNode), a new key builds a row, and a key that is gone
// disposes and removes its row. A key whose vnode changed (its item was
// replaced by one with other fields) gets a row built from the new vnode, in
// place. A key may repeat: its rows are claimed in order.
//
// Only a program that can make vnodes needs this, so the regions reach it
// through the vnode-renderer slot, which h.js fills with _vnodeRows. It is not
// the compiled lists' reconciler, which an h() app would otherwise carry
// whole: rows are matched by key and put back in order with the fewest
// checks, not the fewest moves.
//
// A row is the range of nodes from `first` to `last`, the stable ends of what
// its vnode rendered (an element, a component's or region's markers), built in
// a root of its own under the owner the region was created under: the region's
// runs do not own it, the owner disposes it with everything else it owns, and
// the region disposes it when its key goes. The rows sit before their own
// <!--/list--> comment, and the region drops them when its value stops being a
// keyed list.

// The rows a region renders `value` through (`rows`, or new ones), or null
// when `value` is not a keyed list. An empty array still goes through rows the
// region holds, which clears them. With `end`, the rows hydrate() adopted
// (`adopted`, before `end`).
export function _vnodeRows(value, rows, isSvg, scope, end, adopted) {
  if (end !== undefined) return createVNodeRows(isSvg, scope, end, adopted);
  // A vnode with a key is the one row of a keyed list: the same key keeps
  // what it built, as a list's row does, and another one builds it again.
  if (isVNode(value) ? value.key == null : !keyedVNodes(value)) return null;
  if (value.length === 0 && (rows === null || !rows.live())) return null;
  return rows || createVNodeRows(isSvg, scope);
}

// An array of vnodes that all carry a key (the empty array included).
export function keyedVNodes(value) {
  if (!Array.isArray(value)) return false;
  for (const v of value) {
    if (!isVNode(v) || v.key == null) return false;
  }
  return true;
}

// For the duplicate-key check: a key <For> took from a primitive item is the
// item itself and may repeat, so it never counts as a duplicate.
function vnodeCheckedKey(vnode) {
  return vnode._itemKey === true ? vnode : vnode.key;
}

const VNODE_LIST = {};

// Whether a row built from vnode `x` renders what one built from `y` would: the
// same tag, and props and children that are equal, plain objects and arrays
// compared by their contents. A function (a handler, a binding, a reactive
// child) is made again by every run of the region, so one made by the same
// code counts as the same function: a kept row keeps the functions it was
// built with, and what they closed over. The item's fields the row renders
// directly are compared, so a row whose item was replaced by one with other
// fields is built again.
function sameVNode(x, y) {
  if (Object.is(x, y)) return true;
  if (typeof x === 'function') return typeof y === 'function' && String(x) === String(y);
  if (x === null || y === null || typeof x !== 'object' || typeof y !== 'object') return false;
  const proto = Object.getPrototypeOf(x);
  if (proto !== Object.getPrototypeOf(y)) return false;
  if (isVNode(x)) return x.tag === y.tag && x.key === y.key && sameVNode(x.props || {}, y.props || {}) && sameVNode(x.children, y.children);
  if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) return false;
  const keys = Object.keys(x);
  if (keys.length !== Object.keys(y).length) return false;
  for (const k of keys) if (!Object.hasOwn(y, k) || !sameVNode(x[k], y[k])) return false;
  return true;
}

// `end` and `rows` are given when the rows are adopted from server markup
// (adoptVNodeRows).
function createVNodeRows(isSvg, scope, end = document.createComment('/list'), rows = []) {
  const build = (vnode) => runWithOwner(scope, () => createRoot((dispose) => {
    const host = end.parentNode;
    const frag = document.createDocumentFragment();
    for (const n of __DEV__ && hotRecordOf !== null
      ? hotHeld(valuesToNodes(vnode, host, [], isSvg || _isSvgParent(host)))
      : valuesToNodes(vnode, host, [], isSvg || _isSvgParent(host))) frag.appendChild(n);
    if (frag.firstChild === null) frag.appendChild(document.createComment(''));
    return { key: vnode.key, vnode, dispose, first: frag.firstChild, last: frag.lastChild };
  }));
  const drop = (row) => {
    row.dispose();
    for (let n = row.first; ;) {
      const next = n.nextSibling;
      n.remove();
      if (n === row.last) return;
      n = next;
    }
  };
  return {
    live: () => rows.length > 0,
    update(host, marker, value) {
      const vnodes = Array.isArray(value) ? value : [value];
      if (end.parentNode !== host) host.insertBefore(end, marker);
      if (__DEV__) reportDuplicateKey(vnodes, vnodeCheckedKey, VNODE_LIST);
      const byKey = new Map();
      for (const row of rows) {
        const same = byKey.get(row.key);
        if (same === undefined) byKey.set(row.key, [row]);
        else same.push(row);
      }
      const stale = [];
      const next = vnodes.map((vnode) => {
        const same = byKey.get(vnode.key);
        if (same === undefined || same.length === 0) return build(vnode);
        const row = same.shift();
        if (sameVNode(row.vnode, vnode)) return row;
        stale.push(row);
        return build(vnode);
      });
      for (const same of byKey.values()) same.forEach(drop);
      stale.forEach(drop);
      // The first rows go in in document order (see reconcileNodes). A
      // kept row moves as a compiled list's row does, and one built for this
      // update goes in from its fragment (moveRow).
      if (rows.length === 0) {
        for (const row of next) moveRow(host, row.first, null, end);
      } else {
        let ref = end;
        for (let i = next.length - 1; i >= 0; i--) {
          const row = next[i];
          if (row.last.nextSibling !== ref) moveRow(host, row.first, row.last.nextSibling, ref);
          ref = row.first;
        }
      }
      rows = next;
      optionsChanged(host);
    },
    // The region's value is no longer a keyed list: drop the rows and their end.
    remove() {
      if (end.parentNode === null) return;
      rows.forEach(drop);
      rows = [];
      end.remove();
    },
  };
}

function asNodeArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

// Realize a render value as a flat list of DOM nodes (not yet inserted).
//
// A function is a reactive thunk: the compiler passes `() => x()` through
// component children and fragment roots, where there is no host element to
// insert() into, so it becomes a marked region of its own. DocumentFragments
// are flattened, because inserting a fragment empties it and a later reconcile
// must still be able to find and remove the nodes it carried.
export function valuesToNodes(value, parent, out, isSvg) {
  if (value == null || typeof value === 'boolean' || typeof value === 'symbol') {
    if (__DEV__ && typeof value === 'symbol') symbolChild(value);
    return out;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      valuesToNodes(value[i], parent, out, isSvg);
    }
    return out;
  }

  if (typeof value === 'function') {
    if (value._lazyChildren) return valuesToNodes(value(), parent, out, isSvg);
    // A list brings its own fragment (_listFragment, its `_mapArray`).
    const frag = value._mapArray ? value._mapArray(value) : _region(value, isSvg);
    for (let node = frag.firstChild; node !== null; node = node.nextSibling) out.push(node);
    return out;
  }

  if (typeof value === 'string' || typeof value === 'number') {
    out.push(document.createTextNode(String(value)));
    return out;
  }

  if (_isDomNode(value)) {
    if (value.nodeType === 11 && value.childNodes.length > 0) {
      for (let node = value.firstChild; node !== null; node = node.nextSibling) out.push(node);
    } else if (__DEV__ && value.nodeType === 11 && value._hotSlot !== undefined) {
      hotPlacement(value._hotSlot, out);
    } else {
      out.push(value);
    }
    return out;
  }

  // The renderer writes a vnode (by its brand) as DOM and any other object as
  // its text; it asks whether `parent` is an SVG element (h.js). With no
  // renderer installed no vnode producer is in the program, and a vnode
  // another copy of what-core made (a library bundled with its own) carries
  // that copy's renderer (vnode-renderer.js, `_$r`): anything else is text.
  // Development still explains a vnode that reaches a copy with neither.
  const render = vnodeRenderer !== null ? vnodeRenderer : value._$r;
  if (typeof render === 'function') return valuesToNodes(render(value, parent, isSvg, 1), parent, out, isSvg);
  if (__DEV__ && isVNode(value)) throw vnodeRuntimeMissing('A vnode');

  out.push(document.createTextNode(String(value)));
  return out;
}

export { valuesToNodes as _valuesToNodes };

function sameNodeArray(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function reconcileInsert(parent, value, current, marker) {
  const nodes = reconcileNodes(parent, value, current, marker);
  if (nodes !== current) optionsChanged(parent);
  return nodes;
}

function reconcileNodes(parent, value, current, marker) {
  // Guard: parent must be a node that supports child operations.
  // This catches cases where a stale DOM reference (e.g., a comment node from
  // shifted childNodes indices) is mistakenly passed as the parent.
  if (!parent || typeof parent.insertBefore !== 'function') {
    if (__DEV__) {
      console.warn('[what] reconcileInsert called with invalid parent:', parent);
    }
    return current;
  }

  const targetMarker = marker || null;

  // Nothing to show (null, undefined, a boolean) takes the general path below
  // with no new nodes: every live node of `current` is removed, in order.
  if ((typeof value === 'string' || typeof value === 'number')
      && current && !Array.isArray(current) && current.nodeType === 3) {
    const text = String(value);
    if (current.data !== text) current.data = text;
    optionsChanged(parent);
    return current;
  }

  // Fast path: single DOM node value with single current node — skip array allocations.
  //
  // DocumentFragments (nodeType 11) are deliberately EXCLUDED on both sides. A
  // component realizes to a fragment `[<!--c:start-->, ...content, <!--c:end-->]`;
  // inserting a fragment absorbs its children into the DOM and leaves the fragment
  // empty. If the fast path stored that emptied fragment as `current`, it would
  // lose the reference to the real inserted nodes, so the next switch away could
  // not remove them and copies would stack (the "doubled empty-state" bug). Route
  // fragments through valuesToNodes below, which flattens them to their child
  // nodes and tracks each one for correct removal on the next reconcile.
  if (typeof value === 'object' && value !== null && value.nodeType > 0
      && value.nodeType !== 11 && !Array.isArray(value) && !(__DEV__ && value._hotSlot !== undefined)) {
    if (value === current) return current;
    if (current && !Array.isArray(current) && current.nodeType > 0 && current.nodeType !== 11) {
      // Replace single node with single node
      if (current.parentNode === parent) {
        parent.replaceChild(value, current);
      } else {
        if (targetMarker) parent.insertBefore(value, targetMarker);
        else parent.appendChild(value);
      }
      return value;
    }
  }

  let newNodes = valuesToNodes(value, parent, []);
  if (__DEV__ && hotRecordOf !== null) newNodes = hotHeld(newNodes);
  const oldNodes = asNodeArray(current);

  if (sameNodeArray(oldNodes, newNodes)) {
    return current;
  }

  // Remove old nodes not in the new set. For small arrays (typical case),
  // linear scan is faster than Set allocation + hashing.
  //
  // The removal set is the LIVE one: an embedded list has been editing its own
  // rows since this region recorded them, and the rows it added late are just as
  // much this region's to remove as the ones it saw at mount.
  const staleNodes = _liveRegionNodes(oldNodes);
  const newLen = newNodes.length;
  for (let i = 0; i < staleNodes.length; i++) {
    const oldNode = staleNodes[i];
    if (oldNode.parentNode !== parent) continue;
    let found = false;
    for (let j = 0; j < newLen; j++) {
      if (newNodes[j] === oldNode) { found = true; break; }
    }
    if (!found) parent.removeChild(oldNode);
  }

  // Nodes none of which is in place yet go in in document order, as a parser
  // would put them: a single select that gains options selects as it would
  // if they had been there (the first, or the last one marked selected).
  let fresh = true;
  for (let i = 0; i < newLen && fresh; i++) fresh = newNodes[i].parentNode !== parent;
  if (fresh) {
    const at = targetMarker !== null && targetMarker.parentNode === parent ? targetMarker : null;
    for (let i = 0; i < newLen; i++) parent.insertBefore(newNodes[i], at);
  } else {
    let ref = targetMarker;
    for (let i = newNodes.length - 1; i >= 0; i--) {
      const node = newNodes[i];
      if (node.parentNode !== parent || node.nextSibling !== ref) {
        // Guard against stale ref from nested reconciliation
        if (ref && ref.parentNode !== parent) ref = null;
        if (ref) parent.insertBefore(node, ref);
        else parent.appendChild(node);
      }
      ref = node;
    }
  }

  if (newNodes.length === 0) return null;
  return newNodes.length === 1 ? newNodes[0] : newNodes;
}
