// Lists: mapArray, a scope per row, and keyed reconciliation of the rows.
// Part of the renderer (../render.js).

import { effect, untrack, _itemScope, _runScope, _rowItem, _readRowItem, _setRowItem, onCleanup, __DEV__ } from '../reactive.js';
import { report, setNextBinding } from '../diagnostics.js';
import { hotRecordOf, hotHeld } from './hot-replace.js';
import { optionsChanged, sweepFields, _listFragment } from './insert.js';
import { valuesToNodes } from './vnode-rows.js';

// --- mapArray(source, mapFn, options?) ---
// Reactive list rendering with a scope per row.
// - key + raw: mapFn receives (item, index), the raw item; rows are identified
//   by key, so a row survives its item being replaced by one with the same key,
//   and keeps what it built from the first one.
// - key, not raw: mapFn receives (itemAccessor, index, item); when a key
//   persists with a new item, the row's accessor updates in place. `item` is
//   the one the row was built from, for what it reads that cannot change while
//   the row lives: its key.
// - key + follow: mapFn receives (itemCell, index, item) and reads the cell with
//   _$item(itemCell), which bindings track. A row that read its item as a value
//   while it was built (a component's prop, a statement in its body:
//   reactive.js _rowItem) is built again from a new item instead, since what
//   it built cannot follow the cell. what-compiler lowers `.map()` with a key
//   prop to this whenever the row reads the item for more than its key.
// - no key: mapFn receives (item, index); rows are identified by the item
//   itself, so a new reference is a new row.
//
// Both kinds share one reconciler: without a key, the item is its own key. A
// key may repeat: every occurrence gets a row of its own, and from one update
// to the next the rows of a repeated key are matched in order of appearance,
// so no row is ever left behind. Repeated items are ordinary in an unkeyed
// list; a repeated key in a keyed list is a mistake, reported in development
// (ERR_DUPLICATE_KEY) with `options.loc` when the compiler supplies it.
//
// `source` is an accessor, or an array for a list that never changes (what
// `<For each={rows}>` passes for a plain value).

export function mapArray(source, mapFn, options) {
  if (typeof source !== 'function') {
    const items = source;
    source = () => items;
  }
  const keyFn = options?.key;
  return keyFn
    ? listInserter(source, mapFn, keyFn, options.raw ? RAW : options.follow ? FOLLOW : ACCESSOR, options)
    : listInserter(source, mapFn, itemKey, RAW, null);
}

// What a keyed list hands each row (`keyedSignals` below): the raw item, an
// accessor, or (`follow`) the item's cell, which compiled code reads with
// _$item, for a row that is built again from a new item when it read its item
// as a value while it was built.
export const RAW = 0;
const ACCESSOR = 1;
export const FOLLOW = 2;

export function itemKey(item) {
  return item;
}

// --- _$mapKeyed(source, mapFn, { key, follow? }) ---
// The compiler's list for `.map()` with a key prop: keyed, raw items, or with
// `follow` the rows mapArray's follow mode builds. A module whose lists are
// all of that kind imports this instead of mapArray.
export function _$mapKeyed(source, mapFn, options) {
  return listInserter(source, mapFn, options.key, options.follow ? FOLLOW : RAW, options);
}

// `keyed` is the options object of a list with a key of its own, null for an
// unkeyed one.
//
// The list's effect belongs to the owner the list is inserted under. Its rows
// are item scopes that outlive the runs of that effect, so they are not owned
// by it: the reconciler disposes a row when its key goes, and the cleanup
// registered here disposes the rest with the list's owner.
function listInserter(source, mapFn, keyFn, keyedSignals, keyed) {
  if (__DEV__) source = checkedSource(source, keyFn, keyed);
  const inserter = (parent, marker) => {
    let items = [];
    const mappedNodes = [];
    const disposeFns = [];

    const endMarker = document.createComment('/list');
    parent.insertBefore(endMarker, marker || null);

    if (__DEV__) setNextBinding(endMarker, keyed?.loc ? `list@${keyed.loc}` : 'list');
    effect(() => {
      const newItems = source() || [];
      // Resolve the LIVE parent from the end marker each run: a list built into
      // a fragment (`<>{items().map(...)}</>`) moves with that fragment, and the
      // captured `parent` goes stale.
      const host = endMarker.parentNode || parent;
      reconcileKeyed(host, endMarker, items, newItems, mappedNodes, disposeFns, mapFn, keyFn, keyedSignals);
      optionsChanged(host);
      // Snapshot for the next diff, defended against in-place mutation.
      items = newItems.length > 0 ? newItems.slice() : newItems;
    });
    onCleanup(() => {
      disposeRows(disposeFns, disposeFns.length);
      mappedNodes.length = 0;
      disposeFns.length = 0;
    });
    return endMarker;
  };
  // The mark of a list inserter, and what renders one as a value: a program
  // without a list does not carry _listFragment, which only a list reaches.
  inserter._mapArray = _listFragment;
  // The server has no DOM to insert into, so it renders the rows from the
  // inserter's inputs instead (_mapArrayToArray), in the same order and with
  // the same item protocol the client uses; hydrate() adopts the rows it
  // rendered (adoptList). The inserter itself comes fifth: a copy of these
  // properties on another inserter is not this list. Last is the number
  // what-compiler gave the list (hydration-data.js _enterRow).
  inserter._list = [source, mapFn, keyFn, keyedSignals, inserter, keyed?.slot];
  return inserter;
}

// Development: a keyed list's source, checked for duplicate keys on every read.
// An unkeyed list may repeat its items, so its source is left as it is.
function checkedSource(source, keyFn, keyed) {
  if (keyed === null) return source;
  const read = () => {
    const items = source();
    if (items) reportDuplicateKey(items, keyFn, keyed);
    return items;
  };
  read._listLoc = keyed.loc;
  return read;
}

// A keyed list whose items repeat a key. Every row is still rendered and none
// is lost, but rows with the same key are told apart only by their order, so a
// reorder can hand one row's DOM and state to another item. The report names
// the scope it is made in: the list's effect, under its component.
export function reportDuplicateKey(items, keyFn, keyed) {
  if (items.length < 2) return;
  const seen = new Set();
  for (let i = 0; i < items.length; i++) {
    const key = keyFn(items[i], i);
    if (seen.size === seen.add(key).size) {
      report('ERR_DUPLICATE_KEY', {
        data: { key: describeKey(key) },
        loc: keyed.loc || null,
      });
      return;
    }
  }
}

// A key that is a signal or a computed is described by its value, read
// untracked so the check subscribes the list to nothing: coercing the accessor
// would print its source text.
function describeKey(key) {
  const value = typeof key === 'function' && key._signal ? untrack(key) : key;
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

/**
 * Render a mapArray inserter's rows without a DOM. Server-side only.
 *
 * Mirrors the item protocol reconcileKeyed uses, because a row built here is
 * hydrated by one built there: keyed mode hands the mapFn an ACCESSOR (so
 * `item()` works), follow mode the item's cell, raw mode the raw item.
 * Getting this wrong produces server HTML that differs from the client's on
 * every row.
 */
export function _mapArrayToArray(inserter) {
  const [source, mapFn, keyFn, keyed, , slot] = inserter._list;
  const items = source() || [];
  const rows = items.map((item, index) => {
    if (keyed === RAW) return mapFn(item, index, item);
    const cell = _rowItem(item);
    cell.building = false;
    return mapFn(keyed === FOLLOW ? cell : () => _readRowItem(cell), index, item);
  });
  // A keyed list's keys, which the server writes with its rows (what-server
  // rowKeys) for hydrate() to adopt each row by its key.
  if (keyFn !== itemKey) {
    rows._keys = items.map(keyFn);
    rows._slot = slot;
  }
  return rows;
}

// --- Rows ---
//
// A row is built by buildKeyedRow inside its own item scope, and `disposeFns[i]` is
// that scope's dispose function. In keyed-signal mode it also carries `_item`,
// the signal behind the row's item accessor. Disposing the scope disposes
// everything the row built (bindings, components, nested lists, regions and
// what they render), so removing a row never walks its DOM.
//
// `mappedNodes[i]` is the row's first node. A row that renders one element or
// text node is that node; any other row is a <!--i--> comment followed by its
// nodes. Every row start carries `_$row` set to its list's end marker, which is
// how a scan finds where one row ends and the next begins without mistaking a
// nested list's rows, or a user comment, for a boundary.

// The row whose item `cell` holds is built.
function rowBuilt(cell) {
  cell.building = false;
  if (sweepFields !== null) sweepFields(cell);
}

// A row is normally one node already. Anything else (a string, an array, a
// thunk) is realized here, while the row's scope is still current.
function rowNode(value) {
  if (value != null && value.nodeType > 0 && !(__DEV__ && value._hotSlot !== undefined)) return value;
  let nodes = valuesToNodes(value, null, []);
  if (__DEV__ && hotRecordOf !== null) nodes = hotHeld(nodes);
  if (nodes.length === 1) return nodes[0];
  const frag = document.createDocumentFragment();
  for (let i = 0; i < nodes.length; i++) frag.appendChild(nodes[i]);
  return frag;
}

// Build a row and return what to insert: the row's own node, or a fragment
// holding its <!--i--> start comment and its nodes.
function buildKeyedRow(endMarker, item, idx, keyedSignals, mapFn, mappedArr, disposeArr) {
  if (keyedSignals === RAW) return markRow(_runScope(_itemScope(undefined, disposeArr, idx), mapFn, item, idx, item, rowNode), endMarker, idx, mappedArr);
  const cell = _rowItem(item);
  const node = _runScope(_itemScope(cell, disposeArr, idx), mapFn, keyedSignals === FOLLOW ? cell : () => _readRowItem(cell), idx, item, rowNode);
  rowBuilt(cell);
  disposeArr[idx]._item = cell;
  return markRow(node, endMarker, idx, mappedArr);
}

// The row's first node goes in `mappedArr[idx]`; returns what to insert.
function markRow(node, endMarker, idx, mappedArr) {
  if (node.nodeType === 1 || node.nodeType === 3) {
    node._$row = endMarker;
    mappedArr[idx] = node;
    return node;
  }
  const start = document.createComment('i');
  /** @type {any} */ (start)._$row = endMarker;
  const frag = document.createDocumentFragment();
  frag.appendChild(start);
  frag.appendChild(node);
  mappedArr[idx] = start;
  return frag;
}

// The node after a row's last node (the next row's start, or endMarker).
function rowEnd(start, endMarker) {
  if (start.nodeType !== 8) return start.nextSibling;
  let n = start.nextSibling;
  while (n !== null && n !== endMarker && n._$row !== endMarker) n = n.nextSibling;
  return n;
}

// moveBefore (Chromium, Firefox) moves a node without taking it out, so a
// field being edited in the row keeps the focus and its caret; insertBefore
// blurs it (and Chromium fires blur, which a form validating on blur reads
// as the visitor leaving the field). Only for a row in the document: a
// detached one holds no focus, and the first browsers to ship moveBefore
// threw for a parent outside it, as moveBefore does for a node outside it (a
// row just built, in its fragment).
export function moveRow(parent, start, end, ref) {
  const move = (start.isConnected && parent.moveBefore) || parent.insertBefore;
  let n = start;
  while (n !== null && n !== end) {
    const next = n.nextSibling;
    move.call(parent, n, ref);
    n = next;
  }
}

function removeRow(parent, start, end) {
  let n = start;
  while (n !== null && n !== end) {
    const next = n.nextSibling;
    parent.removeChild(n);
    n = next;
  }
}

export function disposeRows(disposeFns, len) {
  for (let i = 0; i < len; i++) {
    const dispose = disposeFns[i];
    if (dispose !== undefined) dispose();
  }
}

// Remove every row of a list at once: dispose the rows, then drop their nodes
// with a single DOM operation. When the list is all its parent holds, that is
// one textContent write; otherwise a Range over the rows.
// Technique credit: dom-expressions / Solid's list clearing (MIT, Ryan Carniato).
function clearRows(parent, endMarker, mappedNodes, disposeFns, len) {
  disposeRows(disposeFns, len);
  const first = mappedNodes[0];
  if (parent.firstChild === first && parent.lastChild === endMarker) {
    parent.textContent = '';
    parent.appendChild(endMarker);
  } else {
    const range = document.createRange();
    range.setStartBefore(first);
    range.setEndBefore(endMarker);
    range.deleteContents();
  }
}

// Longest Increasing Subsequence — returns indices into the input array.
// O(n log n) using patience sorting. Uses typed arrays for performance.
function _lis(arr, len) {
  if (len === 0) return [];
  if (len === 1) return [0];

  const tails = new Int32Array(len); // indices into arr
  const predecessors = new Int32Array(len);
  let tailLen = 1;
  tails[0] = 0;
  predecessors[0] = -1;

  for (let i = 1; i < len; i++) {
    if (arr[i] > arr[tails[tailLen - 1]]) {
      predecessors[i] = tails[tailLen - 1];
      tails[tailLen++] = i;
    } else {
      let lo = 0, hi = tailLen - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (arr[tails[mid]] < arr[i]) lo = mid + 1;
        else hi = mid;
      }
      tails[lo] = i;
      predecessors[i] = lo > 0 ? tails[lo - 1] : -1;
    }
  }

  const result = new Array(tailLen);
  let k = tails[tailLen - 1];
  for (let i = tailLen - 1; i >= 0; i--) {
    result[i] = k;
    k = predecessors[k];
  }
  return result;
}

// Keyed-signal mode: hand the row in `slot` the item at `index` now. Its
// bindings follow it; in follow mode, a row that took its item as a value
// while it was built (_rowItem) is built again from the new one, in its
// place. A row whose item did not change is left alone.
function renewItem(parent, endMarker, slot, index, item, mapFn, mappedNodes, disposeFns, follow) {
  if (!_setRowItem(disposeFns[slot]._item, item, follow)) return;
  const old = mappedNodes[slot];
  const oldDispose = disposeFns[slot];
  const cell = _rowItem(item);
  const node = _runScope(_itemScope(cell, disposeFns, slot), mapFn, cell, index, item, rowNode);
  rowBuilt(cell);
  disposeFns[slot]._item = cell;
  parent.insertBefore(markRow(node, endMarker, slot, mappedNodes), old);
  removeKeyedRow(parent, endMarker, old, oldDispose);
}


// --- reconcileKeyed ---
// Reconciliation by key: a row is kept, and moved if needed, for as long as its
// key is in the list. In keyed-signal mode, a kept row whose item reference
// changed gets the new item through its accessor, with no DOM rebuilt; only
// the effects reading the accessor re-run.

export function reconcileKeyed(parent, endMarker, oldItems, newItems, mappedNodes, disposeFns, mapFn, keyFn, keyedSignals) {
  const newLen = newItems.length;
  const oldLen = oldItems.length;

  // --- Fast path: clear all ---
  if (newLen === 0) {
    if (oldLen > 0) {
      clearRows(parent, endMarker, mappedNodes, disposeFns, oldLen);
      mappedNodes.length = 0;
      disposeFns.length = 0;
    }
    return;
  }

  // --- Fast path: all new --- (rows go straight into the live parent)
  if (oldLen === 0) {
    for (let i = 0; i < newLen; i++) {
      parent.insertBefore(buildKeyedRow(endMarker, newItems[i], i, keyedSignals, mapFn, mappedNodes, disposeFns), endMarker);
    }
    return;
  }
  reconcileRows(parent, endMarker, oldItems, newItems, mappedNodes, disposeFns, mapFn, keyFn, keyedSignals);
}

// reconcileKeyed for a list that had rows and has rows. Kept out of it, so
// that the frame a row built into an empty list stands on is small: a
// recursive keyed tree holds one at each level, and this one has dozens of
// locals.
function reconcileRows(parent, endMarker, oldItems, newItems, mappedNodes, disposeFns, mapFn, keyFn, keyedSignals) {
  const newLen = newItems.length;
  const oldLen = oldItems.length;

  // The key of the item at `i`. A key function is handed the item's index:
  // a key that reads it (`key={`${t.term}-${i}`}`) keys the row by item and
  // position, as React does.
  const oldKey = (i) => keyFn(oldItems[i], i);
  const newKey = (i) => keyFn(newItems[i], i);

  // --- Common prefix: skip matching keys at the start ---
  let start = 0;
  const minLen = Math.min(oldLen, newLen);
  while (start < minLen) {
    if (oldItems[start] !== newItems[start]) {
      if (oldKey(start) !== newKey(start)) break;
      if (keyedSignals) renewItem(parent, endMarker, start, start, newItems[start], mapFn, mappedNodes, disposeFns, keyedSignals === FOLLOW);
    }
    start++;
  }

  // --- Common suffix: skip matching keys at the end ---
  let oldEnd = oldLen - 1;
  let newEnd = newLen - 1;
  // A key that reads the index (`key={`${t.term}-${i}`}`, `(item, i) => …`)
  // is the position's too: an item that moved is not its row, and the paths
  // below that match rows by item are off. `length` misses a rest or default
  // parameter and `arguments` (`(...a) => a[1]` reports 0), so a key function
  // of fewer parameters is asked for one item's key at two indexes, once,
  // and only when an answer is needed.
  let byIndex;
  const readsIndex = () => (byIndex ??= keyFn.length > 1 || newKey(0) !== keyFn(newItems[0], 1));
  const moved = oldEnd !== newEnd && readsIndex();
  while (oldEnd >= start && newEnd >= start) {
    if (moved || oldItems[oldEnd] !== newItems[newEnd]) {
      if (oldKey(oldEnd) !== newKey(newEnd)) break;
      if (keyedSignals) renewItem(parent, endMarker, oldEnd, newEnd, newItems[newEnd], mapFn, mappedNodes, disposeFns, keyedSignals === FOLLOW);
    }
    oldEnd--;
    newEnd--;
  }

  if (start > oldEnd && start > newEnd) return;

  const midNewLen = newEnd - start + 1;
  const midOldLen = oldEnd - start + 1;

  // --- Only removals in middle, or a window that slid --- The rows after
  // the removed ones move up, in place. A capped log (a chat, a log tail)
  // drops rows at the start as items arrive at the end, with nothing after
  // them: the rows that stay hold the same items in the same order, so the
  // dropped rows are removed the same way and the added items built after
  // the rest, with no map of keys and no positioning walk. Not when an added
  // item is a dropped one (it moved), or a dropped row's key is in the new
  // range (the general path keeps that row for it).
  let drop = midNewLen ? 0 : midOldLen;
  if (!drop && newEnd === newLen - 1 && !readsIndex()) {
    let p = start;
    while (++p <= oldEnd && oldItems[p] !== newItems[start]);
    const added = start + oldEnd - p + 1;
    let i = p;
    while (i <= oldEnd && oldItems[i] === newItems[start + i - p]) i++;
    if (p <= oldEnd && i > oldEnd && added <= newEnd) {
      for (i = start; i < p && oldItems[i] !== newItems[added]; i++);
      if (i === p) {
        const dropped = new Set();
        for (i = start; i < p; i++) dropped.add(oldKey(i));
        for (i = start; i <= newEnd && !dropped.has(newKey(i)); i++);
        if (i > newEnd) drop = p - start;
      }
    }
  }
  if (drop) {
    for (let i = start; i < start + drop; i++) {
      removeKeyedRow(parent, endMarker, mappedNodes[i], disposeFns[i]);
    }
    mappedNodes.splice(start, drop);
    disposeFns.splice(start, drop);
    for (let i = start + midOldLen - drop; i <= newEnd; i++) {
      parent.insertBefore(buildKeyedRow(endMarker, newItems[i], i, keyedSignals, mapFn, mappedNodes, disposeFns), endMarker);
    }
    return;
  }

  // --- Fast paths for common small-move cases ---
  // Detect swap (2 mismatches) or single-move (contiguous shift) cheaply
  // before falling through to the expensive LIS + backward-walk general case.
  // Count positions where keys differ. The same item has the same key, so
  // only a position whose item changed reads keys; one whose key stayed is
  // an item replaced under its key (`replaced`).
  const small = midNewLen === midOldLen && midNewLen >= 2;
  let mismatchCount = 0;
  let mm1 = -1, mm2 = -1; // first two mismatch indices (relative to start)
  let replaced = false;
  if (small) {
    for (let i = 0; i < midNewLen && mismatchCount <= 4; i++) {
      const oldItem = oldItems[start + i];
      const newItem = newItems[start + i];
      if (oldItem === newItem) continue;
      if (oldKey(start + i) !== newKey(start + i)) {
        if (mismatchCount === 0) mm1 = i;
        else if (mismatchCount === 1) mm2 = i;
        mismatchCount++;
      } else {
        replaced = true;
      }
    }
  }

  // --- Fast path A: Pure swap (exactly 2 key mismatches, keys exchanged) ---
  // The two rows trade places, in the DOM and in place in the row arrays.
  if (mismatchCount === 2) {
    const i1 = start + mm1, i2 = start + mm2;
    if (oldKey(i1) === newKey(i2) && oldKey(i2) === newKey(i1)) {
      // DOM moves: swap the two items' DOM ranges. Adjacent rows need one
      // move. For non-adjacent rows a placeholder remembers where the later
      // row was, and the earlier row's end is recomputed after the first move.
      const lo = Math.min(i1, i2), hi = Math.max(i1, i2);
      if (hi === lo + 1) {
        moveRow(parent, mappedNodes[hi], rowEnd(mappedNodes[hi], endMarker), mappedNodes[lo]);
      } else {
        const end2 = rowEnd(mappedNodes[i2], endMarker);
        const placeholder = document.createComment('tmp');
        parent.insertBefore(placeholder, mappedNodes[i2]);
        moveRow(parent, mappedNodes[i2], end2, mappedNodes[i1]);
        moveRow(parent, mappedNodes[i1], rowEnd(mappedNodes[i1], endMarker), placeholder);
        parent.removeChild(placeholder);
      }

      const tmpM = mappedNodes[i1]; mappedNodes[i1] = mappedNodes[i2]; mappedNodes[i2] = tmpM;
      const tmpD = disposeFns[i1]; disposeFns[i1] = disposeFns[i2]; disposeFns[i2] = tmpD;
      // The scan covered the whole range (two mismatches never stop it), so
      // the rows between the pair have new items only if it saw one.
      if (keyedSignals && (replaced || newItems[i1] !== oldItems[i2] || newItems[i2] !== oldItems[i1])) {
        for (let i = start; i <= newEnd; i++) {
          if (newItems[i] !== oldItems[i === i1 ? i2 : i === i2 ? i1 : i]) {
            renewItem(parent, endMarker, i, i, newItems[i], mapFn, mappedNodes, disposeFns, keyedSignals === FOLLOW);
          }
        }
      }
      return;
    }
  }

  const newMapped = new Array(newLen);
  const newDispose = new Array(newLen);
  for (let i = 0; i < start; i++) {
    newMapped[i] = mappedNodes[i];
    newDispose[i] = disposeFns[i];
  }
  for (let i = newEnd + 1; i < newLen; i++) {
    const oldI = oldEnd + 1 + (i - newEnd - 1);
    newMapped[i] = mappedNodes[oldI];
    newDispose[i] = disposeFns[oldI];
  }

  // --- Only additions in middle ---
  if (midOldLen === 0) {
    const ref = newEnd + 1 < newLen && newMapped[newEnd + 1] ? newMapped[newEnd + 1] : endMarker;
    for (let i = start; i <= newEnd; i++) {
      parent.insertBefore(buildKeyedRow(endMarker, newItems[i], i, keyedSignals, mapFn, newMapped, newDispose), ref);
    }
    _copyBack(mappedNodes, disposeFns, newMapped, newDispose, newLen);
    return;
  }

  if (small) {
    // --- Fast path B: Single item relocated ---
    // One item removed from position `from` and inserted at position `to`,
    // everything between shifted by one.
    if (mismatchCount >= 2 && mismatchCount <= midNewLen) {
      // Forward move: old[from] = new[to], old[from+1..to] = new[from..to-1]
      // Backward move: old[from] = new[to], old[to..from-1] = new[to+1..from]
      const fromRel = mm1; // first mismatch - the moved item was here in old OR went here in new
      let fromAbs = -1, toAbs = -1;
      let isMove = false;
      // Whether old row `o` and new item `n` have one key. The same item has
      // the same key when the key does not read the index, so the shifted
      // rows of a move (the same items, one place along) read no key.
      // At one index the same item has one key either way.
      const sameKey = (o, n) => (oldItems[o] === newItems[n] && (o === n || !readsIndex())) || oldKey(o) === newKey(n);

      // Check forward move: item at old[start+fromRel] moved later
      const candidateKey = oldKey(start + fromRel);
      let destRel = -1;
      for (let i = fromRel; i < midNewLen; i++) {
        if (newKey(start + i) === candidateKey) { destRel = i; break; }
      }
      if (destRel > fromRel) {
        let match = true;
        for (let i = fromRel; i < destRel; i++) {
          if (!sameKey(start + i + 1, start + i)) { match = false; break; }
        }
        if (match) {
          let afterMatch = true;
          for (let i = destRel + 1; i < midNewLen; i++) {
            if (!sameKey(start + i, start + i)) { afterMatch = false; break; }
          }
          if (afterMatch) {
            isMove = true;
            fromAbs = start + fromRel;
            toAbs = start + destRel;
          }
        }
      }

      if (!isMove) {
        // Check backward move: item from later in old moved to start+fromRel in new
        const candidateKey2 = newKey(start + fromRel);
        let srcRel = -1;
        for (let i = fromRel; i < midOldLen; i++) {
          if (oldKey(start + i) === candidateKey2) { srcRel = i; break; }
        }
        if (srcRel > fromRel) {
          let match = true;
          for (let i = fromRel; i < srcRel; i++) {
            if (!sameKey(start + i, start + i + 1)) { match = false; break; }
          }
          if (match) {
            let afterMatch = true;
            for (let i = srcRel + 1; i < midNewLen; i++) {
              if (!sameKey(start + i, start + i)) { afterMatch = false; break; }
            }
            if (afterMatch) {
              isMove = true;
              fromAbs = start + srcRel;
              toAbs = start + fromRel;
            }
          }
        }
      }

      if (isMove) {
        for (let i = start; i <= oldEnd; i++) {
          newMapped[i] = mappedNodes[i];
          newDispose[i] = disposeFns[i];
        }

        // Shift entries in newMapped/newDispose to reflect the move
        const movedStart = newMapped[fromAbs];
        const movedDispose = newDispose[fromAbs];
        if (fromAbs < toAbs) {
          for (let i = fromAbs; i < toAbs; i++) {
            newMapped[i] = newMapped[i + 1];
            newDispose[i] = newDispose[i + 1];
          }
        } else {
          for (let i = fromAbs; i > toAbs; i--) {
            newMapped[i] = newMapped[i - 1];
            newDispose[i] = newDispose[i - 1];
          }
        }
        newMapped[toAbs] = movedStart;
        newDispose[toAbs] = movedDispose;

        // Single DOM move: the moved row goes before the row that now follows it.
        const movedEnd = rowEnd(movedStart, endMarker);
        let ref = toAbs + 1 < newLen ? newMapped[toAbs + 1] : endMarker;
        if (toAbs >= newEnd + 1 || (ref && ref.parentNode !== parent)) ref = endMarker;
        moveRow(parent, movedStart, movedEnd, ref);

        _copyBack(mappedNodes, disposeFns, newMapped, newDispose, newLen);
        if (keyedSignals) {
          // Where the row now at i was: the moved row came from fromAbs, the
          // rows it passed shifted by one toward it.
          const lo = Math.min(fromAbs, toAbs), hi = Math.max(fromAbs, toAbs), shift = fromAbs < toAbs ? 1 : -1;
          for (let i = start; i <= newEnd; i++) {
            const was = i === toAbs ? fromAbs : i >= lo && i <= hi ? i + shift : i;
            if (newItems[i] !== oldItems[was]) {
              renewItem(parent, endMarker, i, i, newItems[i], mapFn, mappedNodes, disposeFns, keyedSignals === FOLLOW);
            }
          }
        }
        return;
      }
    }
  }

  // --- General case: reconcile middle section ---
  // Old rows by key. A key that repeats in the old range leaves the map short
  // of the range; then each occurrence is chained to the next one with the same
  // key, and new items claim them in order.
  const oldKeyMap = new Map();
  for (let i = start; i <= oldEnd; i++) oldKeyMap.set(oldKey(i), i);
  /** @type {Int32Array | null} */
  let nextSameKey = null;
  if (oldKeyMap.size !== midOldLen) {
    nextSameKey = new Int32Array(midOldLen).fill(-1);
    oldKeyMap.clear();
    for (let i = oldEnd; i >= start; i--) {
      const key = oldKey(i);
      const later = oldKeyMap.get(key);
      if (later !== undefined) nextSameKey[i - start] = later;
      oldKeyMap.set(key, i);
    }
  }

  const oldIndices = new Int32Array(midNewLen);
  oldIndices.fill(-1);
  let reusedCount = 0;

  for (let i = start; i <= newEnd; i++) {
    const key = newKey(i);
    const oldIdx = oldKeyMap.get(key);
    if (oldIdx === undefined) continue;
    const next = nextSameKey === null ? -1 : nextSameKey[oldIdx - start];
    if (next === -1) oldKeyMap.delete(key);
    else oldKeyMap.set(key, next);
    newMapped[i] = mappedNodes[oldIdx];
    newDispose[i] = disposeFns[oldIdx];
    oldIndices[i - start] = oldIdx;
    reusedCount++;
    if (keyedSignals && newItems[i] !== oldItems[oldIdx]) renewItem(parent, endMarker, i, i, newItems[i], mapFn, newMapped, newDispose, keyedSignals === FOLLOW);
  }

  // --- Replace all: no row survives, so clear in one operation and rebuild ---
  if (reusedCount === 0 && start === 0 && oldEnd === oldLen - 1 && newEnd === newLen - 1) {
    clearRows(parent, endMarker, mappedNodes, disposeFns, oldLen);
    mappedNodes.length = 0;
    disposeFns.length = 0;
    for (let i = 0; i < newLen; i++) {
      parent.insertBefore(buildKeyedRow(endMarker, newItems[i], i, keyedSignals, mapFn, mappedNodes, disposeFns), endMarker);
    }
    return;
  }

  // Remove the rows no new item claimed: every index left in the map, and the
  // occurrences chained behind it.
  for (const oldIdx of oldKeyMap.values()) {
    for (let i = oldIdx; i !== -1; i = nextSameKey === null ? -1 : nextSameKey[i - start]) {
      removeKeyedRow(parent, endMarker, mappedNodes[i], disposeFns[i]);
    }
  }

  // Create new items detached; they are positioned in the pass below.
  const created = new Array(midNewLen);
  for (let i = start; i <= newEnd; i++) {
    if (!newMapped[i]) {
      created[i - start] = buildKeyedRow(endMarker, newItems[i], i, keyedSignals, mapFn, newMapped, newDispose);
    }
  }

  // Position using LIS
  let alreadySorted = true;
  let lastOldIdx = -1;
  for (let i = 0; i < midNewLen; i++) {
    if (oldIndices[i] !== -1) {
      if (oldIndices[i] <= lastOldIdx) alreadySorted = false;
      lastOldIdx = oldIndices[i];
    }
  }

  const inLIS = new Uint8Array(midNewLen);

  if (alreadySorted) {
    for (let i = 0; i < midNewLen; i++) {
      if (oldIndices[i] !== -1) inLIS[i] = 1;
    }
  } else if (reusedCount > 1) {
    const seq = new Int32Array(reusedCount);
    const seqToMid = new Int32Array(reusedCount);
    let k = 0;
    for (let i = 0; i < midNewLen; i++) {
      if (oldIndices[i] !== -1) {
        seq[k] = oldIndices[i];
        seqToMid[k] = i;
        k++;
      }
    }
    const lisResult = _lis(seq, reusedCount);
    for (let i = 0; i < lisResult.length; i++) {
      inLIS[seqToMid[lisResult[i]]] = 1;
    }
  } else if (reusedCount === 1) {
    for (let i = 0; i < midNewLen; i++) {
      if (oldIndices[i] !== -1) { inLIS[i] = 1; break; }
    }
  }

  // Position: work backwards, moving rows not in the LIS and inserting new ones.
  _copyBack(mappedNodes, disposeFns, newMapped, newDispose, newLen);

  // Start ref at the first suffix row (not endMarker) so moved rows land before
  // the suffix, not after it.
  let ref = newEnd + 1 < newLen && mappedNodes[newEnd + 1]
    ? mappedNodes[newEnd + 1] : endMarker;
  for (let i = newEnd; i >= start; i--) {
    const mi = i - start;
    const rowStart = mappedNodes[i];
    if (oldIndices[mi] === -1) {
      parent.insertBefore(created[mi], ref);
    } else if (!inLIS[mi]) {
      moveRow(parent, rowStart, rowEnd(rowStart, endMarker), ref);
    }
    ref = rowStart;
  }
}

function removeKeyedRow(parent, endMarker, start, dispose) {
  if (dispose !== undefined) dispose();
  // The row's end is read from the live DOM: an adjacent removal earlier in the
  // same pass can already have detached the next row's start.
  removeRow(parent, start, rowEnd(start, endMarker));
}

function _copyBack(mappedNodes, disposeFns, newMapped, newDispose, newLen) {
  mappedNodes.length = newLen;
  disposeFns.length = newLen;
  for (let i = 0; i < newLen; i++) {
    mappedNodes[i] = newMapped[i];
    disposeFns[i] = newDispose[i];
  }
}
