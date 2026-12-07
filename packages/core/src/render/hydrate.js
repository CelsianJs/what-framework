// Hydration: the walk that adopts the DOM a server rendered. Its state (the
// cursor `cur` and the `session`) lives here, with every part that moves it.
// Attribute reconciliation, mismatch reporting and keyed-row digests live
// in separate modules.

import { effect, untrack, batch, createRoot, _itemScope, _runScope, _rowItem, _readRowItem, _tracking, _componentOwner, _holdUser, _releaseUser, _runOwned, _disposeOwner, _handlePending, _currentComponent, _isDisposed, HANDLED, _devAnchor, _devMounted, __ownerPath, onCleanup, getOwner, runWithOwner, __DEV__, __devtools } from '../reactive.js';
import { __resetIdCounter } from '../a11y.js';
import { _trackRoot, _changedFields, _restoreFields, _installLazyChildren, _place, _placeFlat, _takeFlat, _copyProps, _setOwnProp, PROPS, _setOutsideRead, _mountTarget, _selectsFor } from '../dom.js';
import { FIELD_TAGS } from '../markup-rules.js';
import { report, setNextBinding, recordObservation } from '../diagnostics.js';
import { isVNode, vnodeRenderer, vnodeRows } from '../vnode-renderer.js';
import { adoptVNodeKinds, adoptVNodeRows, fieldCarry } from '../vnode-adoption.js';
import { _assignHydrationOwnerPath, _hydrationRoot, _ownerCounter, _installSeeding, _swapArrived, _caughtError } from '../hydration-data.js';
import { textWritten, optionsChanged, insert, fieldText, symbolChild, bindField, writeField, _$field, _$plain, _isDomNode, _isSvgParent } from './insert.js';
import { lazyProps, _signalKeyed, _$createLazyFn, asComponent, tagComponent, ownProps, _toFunctionComponent, _adoptDetached, componentFailed, parentComponent } from './component.js';
import { NAMESPACES, tagElement } from './namespace.js';
import { hotRecordOf, hotOf, adoptHot } from './hot-replace.js';
import { parseTemplate } from './template.js';
import { keyedVNodes, reconcileInsert } from './vnode-rows.js';
import { RAW, FOLLOW, itemKey, disposeRows, reconcileKeyed } from './list.js';
import { _$spread as spread, _$controlled } from './props.js';
import { DIGEST_LENGTH, _rowKeyDigest, _rowKeysInOrder } from './row-keys.js';
import { keepTemplateAttrs, templateWants, sameAttr, hydrateElementProps } from './hydrate-attributes.js';
import { describe, short, domPath, regionOf, frozen, mismatch, recover } from './mismatch.js';

// hydrate() adopts the DOM a server rendered from the same tree instead of
// building it again. One walk serves every producer: h() and JSX-runtime
// vnodes, compiled JSX built for hydration (what-compiler's `hydratable`
// option: a template claims the node the walk stands on instead of cloning
// one, see _$claim), and trees that mix the two. The server's half of the
// protocol is what-server's (compiled.js):
//
//   data-hk="PATH"        a component's owner path (hydration-data.js), on the
//                         first element of its output: checked, then removed
//   <!--$-->…<!--/$-->    a reactive child; the region keeps both markers
//   <!--[]-->…<!--/[]-->  an array; a keyed list keeps the closing marker as
//                         its end
//   <!--b-->…<!--/b-->    a boundary showing its children, <!--b!--> one
//                         showing its fallback; <template id="pl-ID"> right
//                         after the opening marker: one still streaming
//
// The markers make adoption exact and free of new nodes. Markup without them
// (renderToString, a page written by hand) is adopted by position: the
// client's own values say how much of the server's DOM each part takes, and a
// region makes the markers it needs. Text the HTML parser merged (a static run
// next to a plain value) is read across, never split: a value in it that can
// change keeps its part of the server's node until it first does
// (claimOwnText).
//
// Where the server's DOM is not what the client renders, the walk reports one
// ERR_HYDRATION_MISMATCH per region in development (kind, owner path, DOM
// path, expected, found), calls options.onHydrationError in every build, and
// client-renders the smallest part it can: the element, the text, the nodes
// left over, the content of a region. Nothing the server wrote outlives the
// walk unless the client renders it too: a claimed element keeps only the
// attributes its template or vnode has (the bindings then write the dynamic
// ones through the client's sanitizing setters), its text is the client's
// text, and raw inner HTML is the client's value.

const REGION_OPEN = '$';
const REGION_CLOSE = '/$';
const ARRAY_OPEN = '[]';
const ARRAY_CLOSE = '/[]';
const BOUNDARY_OPEN = 'b';
const BOUNDARY_FALLBACK = 'b!';
const BOUNDARY_CLOSE = '/b';

// Region and array markers belong to whichever value wants them: a region or
// a list consumes its own, and every other claim steps over them, so a value
// the server rendered from a reactive child is adopted the same way whether
// the client's is reactive or not.
// So is a keyed list's keys comment (inServerOrder), where a client that renders
// no keyed list there meets it.
function transparent(data) {
  return data === REGION_OPEN || data === REGION_CLOSE || data === ARRAY_OPEN || data === ARRAY_CLOSE || isRowKeys(data);
}

// The comment after a keyed list's opening marker (what-server rowKeys): its
// render's salt and its rows' key digests, or `k!` when a key was one
// hydrate() cannot compare.
function isRowKeys(data) {
  return data.startsWith('k:') || data === 'k!';
}

// The walk's position: the parent (p), the next node to claim (n, null at the
// parent's end), how far a text claim has read into it (o), whether the
// server's text at it begins with a value's that differed from the client's
// (x: true, see replaceText) or may begin with the server's value for an
// empty one (x: 1, see adoptRegion), where the region it walks ends (e: its
// closing marker, or null for the parent's end),
// whether it claims server DOM (h) or steps through a client clone, and, in
// compiled template code, the template node it stands on (t).
/** @type {any} */
export let cur = null;
/** @type {any[]} */
const outer = [];
// One hydrate() call: its container, the onHydrationError hook, the regions
// already reported (one report each), what was built before the walk could
// claim it (_$outside), the compiled arrays whose members were adopted as they
// were built (_$members), the <Suspense> records whose children are being
// adopted (once a component under one suspends, its walk is dropped, and what
// the walk finds out of place is not reported), the counter of its root-level
// components (hydration-data.js), and whether the walk has matched the
// server's structure so far (`ordered`). A boundary that resumes later walks
// in a session of its own with the same container, hook and counter.
/** @type {any} */
export let session = null;

function newSession(container, onError, ownerRoot) {
  _setOutsideRead(_$outside);
  return {
    root: container,
    onError,
    reported: new WeakSet(),
    prebuilt: new WeakSet(),
    built: new WeakSet(),
    warned: false,
    lenient: false,
    dropping: [],
    ownerRoot,
    ordered: true,
    // The fields the user changed before the walk claimed them, and what
    // runs once it is done (dom.js: What the user changed before hydration).
    fields: [],
    radios: new WeakSet(),
    after: [],
  };
}

// The walk `walk` is done: what waited for it runs, then the fields the user
// changed show what they showed. Called inside the walk's batch, so that the
// mount callbacks and effects the walk queued, which run when the batch ends,
// read every field as the user left it.
function walkDone(walk) {
  for (const fn of walk.after) fn();
  if (walk.fields.length > 0) /** @type {Function} */ (restoreFields)(walk.fields);
}

// What the user changed before hydration is kept for the form controls a walk
// claims, before the claim or the props write anything: compiled JSX claims
// one with _$control (_$claimControl for a template's root), and a vnode's
// element claim keeps one (adoptVNode). (dom.js: What the user changed
// before hydration.)
/** @type {((fields: any[]) => void) | null} */
let restoreFields = null;

/** The server's form control `el`, which the walking hydration claims: what the user changed in it stays. */
function _keepControl(el) {
  restoreFields = _restoreFields;
  _changedFields(el, session.fields, session.radios);
}

// The server's element at the cursor, when it is the form control about to be claimed.
function keepControlAt(c) {
  const n = next(c);
  if (n !== null && n.nodeType === 1) _keepControl(n);
}

/** _$next for a form control (what the user changed in it stays). */
export function _$control(k, flags) {
  const c = cur;
  if (c !== null && c.h) {
    while (k-- > 0) stepStatic(c);
    k = 0;
    keepControlAt(c);
  }
  return _$next(k, flags);
}

/** _$claim for a template whose root is a form control. */
export function _$claimControl(tmpl, flags) {
  if (cur !== null && cur.h) keepControlAt(cur);
  return _$claim(tmpl, flags);
}
// The owner path of the component whose output has not written its first node
// yet: the server put it on that node if it is an element.
/** @type {string | null} */
let pendingKey = null;
// A client build inside a hydration (a recovery, a boundary arm, JSX built
// before it is placed): compiled code clones rather than claims.
const CLIENT = { h: false };

export function isHydrating() {
  return cur !== null && cur.h;
}

/**
 * @internal Run `fn` when the hydration walking now is done; false when none
 * is. A client build inside the walk waits for it too: what it builds may
 * take a claimed node's place (placeBuilt), whose user changes are shown
 * once the walk is done.
 */
export function _afterWalk(fn) {
  if (cur === null || session === null) return false;
  session.after.push(fn);
  return true;
}

/**
 * @internal While hydrating: the nodes the server bracketed at the cursor
 * (`<!--[]-->`…`<!--/[]-->`, or a region's `<!--$-->`…`<!--/$-->`), taken
 * whole for a renderer of its own: what-react's islands, whose HTML the
 * server rendered with React's rules and always brackets. They stay where
 * they are, and the walk continues after the closing marker. A keyed row
 * starts past its opening marker (adoptListRows steps over it to find the
 * row's first node), so the marker just before the cursor counts as well.
 * Returns [open, close], or null when there is no bracket there (or nothing
 * is hydrating).
 */
export function _claimRegion() {
  const c = cur;
  if (c === null || !c.h) return null;
  pendingKey = null;
  let open = nextOwn(c);
  if (!isBracket(open)) {
    const before = c.o > 0 || c.x ? null : anchorOf(c);
    open = isBracket(before) ? before : null;
  }
  if (open === null) return null;
  const close = closeOf(open, open.data === ARRAY_OPEN ? ARRAY_CLOSE : REGION_CLOSE);
  if (close === null || close === c.e) return null;
  c.n = close.nextSibling;
  c.o = 0;
  c.x = false;
  return [open, close];
}

function isBracket(node) {
  return node !== null && node !== undefined && (isMarker(node, ARRAY_OPEN) || isMarker(node, REGION_OPEN));
}

/**
 * @internal what-react (hydrate.js unwrapRows): while hydrating, the owner
 * path the next component adopted here would take, its step taken. A hole's
 * React rows take one each, as the island the server rendered each one as
 * did, so the components after them keep the server's paths.
 */
export function _takeOwnerStep() {
  const ctx = { owner: getOwner() };
  _assignHydrationOwnerPath(ctx, session.ownerRoot, '', session.ordered);
  return ctx._ownerPath;
}

/**
 * @internal A hydration walk of the server's nodes between the markers `open`
 * and `close` (exclusive, in one parent), as hydrate() walks a container:
 * what `fn` builds claims them (compiled JSX, _$hcreateComponent, a vnode it
 * returns), a node the client does not render is reported to `onError` and
 * removed, and what waited for the walk (_afterWalk: an island inside) runs
 * at its end. For what-react: a native component a React island renders
 * hydrates in the bracket the server wrote for it, after what-core's own walk
 * is done. Returns what `fn` returned.
 */
export function _hydrateRange(open, close, fn, onError) {
  const parent = close.parentNode;
  const saved = { cur, depth: outer.length, session, pendingKey };
  const walk = (session = newSession(parent, onError || null, _hydrationRoot(parent)));
  let value;
  batch(() => {
    cur = { p: parent, n: open.nextSibling, o: 0, x: false, e: close, h: true, t: null };
    pendingKey = null;
    try {
      value = fn();
      adopt(value);
      finish(cur);
    } finally {
      cur = saved.cur;
      outer.length = saved.depth;
      session = saved.session;
      pendingKey = saved.pendingKey;
      if (saved.depth === 0) releaseCursors();
    }
    walkDone(walk);
  });
  return value;
}

/**
 * @internal The onHydrationError hook of the hydrate() walking now, or null:
 * what a hydration it defers (an island's) reports to.
 */
export function _hydrationErrorHook() {
  return cur !== null && cur.h && session !== null ? session.onError : null;
}

/**
 * @internal `fn(a, b, c, d)`, for code that catches what it throws and
 * carries on. Hydratable output enters its elements through the template
 * cursor, on the client too, so once a module of it has loaded
 * (_$htemplate) a throw leaves the cursor where it stood before the call.
 */
export function _withCursor(fn, a, b, c, d) {
  return keepCursor === null ? fn(a, b, c, d) : keepCursor(fn, a, b, c, d);
}

/** @type {typeof keepingCursor | null} */
let keepCursor = null;

function keepingCursor(fn, a, b, c, d) {
  const at = cur;
  const depth = outer.length;
  try {
    return fn(a, b, c, d);
  } catch (error) {
    cur = at;
    outer.length = depth;
    throw error;
  }
}

function clientBuild(fn, a, b, c) {
  const saved = cur;
  cur = CLIENT;
  try {
    return fn(a, b, c);
  } finally {
    cur = saved;
  }
}

/**
 * hydrate(tree, container, options?)
 * Adopt the server-rendered DOM in `container` as the DOM of `tree` (an h()
 * or JSX-runtime vnode, compiled JSX built with `hydratable`, or a mix):
 * bindings, events and components attach to the nodes the server wrote.
 * Returns the unmount function, as mount() does. The tree is built in a root
 * of its own (under the current owner, if any: an island hydrates under its
 * component); hydrating or mounting into a container that already holds a
 * root disposes that root first. `options.onHydrationError(info)` is called
 * for every mismatch, in production too.
 */
export function hydrate(tree, container, options) {
  container = _mountTarget(container, 'hydrate');
  return createRoot((dispose) => {
    const unmount = _trackRoot(container, dispose);
    const saved = { cur, depth: outer.length, session, pendingKey };
    if (__DEV__ && __devtools?.onRecord) /** @type {any} */ (saved).devNodes = devHydrationNodes(container);
    const walk = (session = newSession(container, (options && options.onHydrationError) || null, _hydrationRoot(container)));
    // The server counts useId from 1 for every render; the client restarts so
    // `for` and `aria-labelledby` keep pointing at the ids the server wrote.
    __resetIdCounter();
    // Async values made during the walk start from the server's values.
    _installSeeding();
    // Effects a write during the walk would re-run wait for its end, when
    // nothing claims any more.
    batch(() => {
      cur = { p: container, n: container.firstChild, o: 0, x: false, e: null, h: true, t: null };
      pendingKey = null;
      try {
        adopt(tree);
        // <body> and <html> also hold the page's scripts and data, which no
        // tree renders: only a container of its own is checked for leftovers.
        if (container !== document.body && container !== document.documentElement) finish(cur);
      } finally {
        cur = saved.cur;
        outer.length = saved.depth;
        session = saved.session;
        pendingKey = saved.pendingKey;
        if (saved.depth === 0) releaseCursors();
      }
      walkDone(walk);
    });
    _adoptDetached(container.childNodes);
    if (__DEV__ && /** @type {any} */ (saved).devNodes) devHydrationComplete(container, /** @type {any} */ (saved).devNodes);
    return unmount;
  });
}

// Count the completed tree by node identity. Comments are hydration protocol
// markers, not elements or text the app rendered.
function devHydrationNodes(container) {
  const nodes = new Set();
  const walk = container.ownerDocument.createTreeWalker(container, 5);
  for (let node = walk.nextNode(); node !== null; node = walk.nextNode()) nodes.add(node);
  return nodes;
}

function devHydrationComplete(container, before) {
  const after = devHydrationNodes(container);
  let adopted = 0;
  for (const node of after) if (before.has(node)) adopted++;
  recordObservation(__devtools, 'hydration:complete', container, { adopted, created: after.size - adopted });
}

// --- The cursor ---

function isMarker(node, data) {
  return node !== null && node.nodeType === 8 && /** @type {Comment} */ (node).data === data;
}

// The next node to claim, past empty text and the transparent markers; null
// at the end of the region.
export function next(c) {
  if (c.x) dropDiffering(c, '');
  if (c.o > 0) return c.n;
  const n = c.n = past(c);
  return n === c.e ? null : n;
}

// Where a keyed row starts: past empty text, the list's keys and the array
// markers between rows (a row of several nodes then starts at its own, the
// node before the cursor), but at a region's opening marker, the row's own
// when its output is a reactive child. Server text a value before it may have
// rendered (x) stays for the row's first claim to read.
function rowStart(c) {
  if (c.o > 0 || c.x) return;
  let n = c.n;
  while (n !== null && n !== c.e
    && (n.nodeType === 8 ? n.data !== REGION_OPEN && transparent(n.data) : n.nodeType === 3 && n.data === '')) n = n.nextSibling;
  c.n = n;
}

// Where next() would stand, without moving the cursor.
function past(c) {
  let n = c.n;
  while (n !== null && n !== c.e) {
    const type = n.nodeType;
    if (type === 8 ? !transparent(n.data) : type !== 3 || n.data !== '') break;
    n = n.nextSibling;
  }
  return n;
}

// What the server has where a component's output starts (hydration-data.js
// _assignHydrationOwnerPath): the key of the element there, '' when there is
// something without one, null when there is nothing.
function serverKeyAt(c) {
  if (c.o > 0 || c.x) return '';
  const n = past(c);
  if (n === c.e || n === null) return null;
  return n.nodeType === 1 ? /** @type {Element} */ (n).getAttribute('data-hk') || '' : '';
}

// The next node past empty text only: where a region or a list looks for its
// own markers. Text an empty value may have rendered on the server (x: 1)
// stays for the next claim of text to read.
function nextOwn(c) {
  if (c.x === true) dropDiffering(c, '');
  if (c.o > 0) return null;
  let n = c.n;
  while (n !== null && n !== c.e && n.nodeType === 3 && n.data === '') n = n.nextSibling;
  c.n = n;
  return n === c.e ? null : n;
}

// The marker closing `open`, counting the markers nested in between.
function closeOf(open, close) {
  const data = open.data;
  let depth = 0;
  for (let n = open.nextSibling; n !== null; n = n.nextSibling) {
    if (n.nodeType !== 8) continue;
    const d = n.data;
    if (d === data || (close === BOUNDARY_CLOSE && (d === BOUNDARY_OPEN || d === BOUNDARY_FALLBACK))) depth++;
    else if (d === close) {
      if (depth === 0) return n;
      depth--;
    }
  }
  return null;
}

// Walk the region between `open` and `close` (exclusive) with `fn`, then
// continue after `close`.
function within(open, close, fn, a) {
  const c = cur;
  outer.push(c);
  cur = { p: c.p, n: open.nextSibling, o: 0, x: false, e: close, h: true, t: null };
  try {
    fn(a);
    finish(cur);
  } finally {
    cur = outer.pop();
  }
  c.n = close.nextSibling;
  c.o = 0;
  c.x = false;
}

// Text a claim read only part of becomes a node of its own from here on.
// Text that may hold a value's server text (x) stays for the next claim.
export function splitHere(c) {
  if (c.o > 0) {
    c.n = /** @type {Text} */ (c.n).splitText(c.o);
    c.o = 0;
  }
}

// The node before the cursor. Claims and recoveries only touch what lies
// after it, so a value adopted from here holds the nodes from the one after
// the anchor up to the cursor.
export function anchorOf(c) {
  return c.n === null ? c.p.lastChild : c.n.previousSibling;
}

export function afterAnchor(c, anchor) {
  return anchor === null ? c.p.firstChild : anchor.nextSibling;
}

// The nodes left in a region after its last claim are server markup the
// client does not render: reported, and removed.
function finish(c) {
  splitHere(c);
  const top = c.p === session.root && c.e === null;
  for (let x = next(c); x !== null && x !== c.e;) {
    const following = x.nextSibling;
    if (frozen()) break;
    if (!top || !streamElement(x)) {
      mismatch('extra-nodes', 'nothing', describe(x), x);
      x.remove();
    }
    x = following;
  }
  c.n = c.e;
}

// What a stream writes after the page into the container it renders into,
// which no tree renders: its data elements, the content templates of
// boundaries not yet swapped in, and its inline scripts, all of which call
// the stream's _$W functions (what-server stream.js). Only the container's
// top level holds them.
function streamElement(x) {
  if (x.nodeType !== 1) return false;
  if (x.localName === 'template') return x.id !== '';
  if (x.localName !== 'script') return false;
  if (x.getAttribute('type') === 'application/json') return x.id === '__what_data' || x.hasAttribute('data-what-data');
  const code = x.textContent;
  return code.startsWith('_$W.') || code.startsWith('(self._$W=');
}

// --- Claims ---

// The element the cursor stands on, when it is a `tag` element. One that
// hosts a shadow root (a declarative one, <template shadowrootmode="open"> in
// the server's markup) is not what the client renders: what the page shows is
// the shadow tree, not the children the walk would claim.
function takeElement(c, tag) {
  // An element at the cursor is where next() would stand.
  let n = c.n;
  if (c.x || c.o > 0 || n === null || n.nodeType !== 1) {
    n = next(c);
    if (n === null || n.nodeType !== 1) return null;
  }
  const name = n.localName;
  if ((name !== tag && name !== tag.toLowerCase()) || /** @type {Element} */ (n).shadowRoot != null) return null;
  c.n = n.nextSibling;
  if (pendingKey !== null) settleKey(n);
  return n;
}

// The first node a component's output writes settles its key on the server:
// placed when it is an element, dropped otherwise. The client checks the key
// it finds against the component that claims the element; the attribute goes
// with the others the client does not render.
function settleKey(el) {
  const expected = pendingKey;
  pendingKey = null;
  const key = el.getAttribute('data-hk');
  if (key !== null && key !== expected && !session.lenient) {
    mismatch('key', `data-hk="${expected}"`, `data-hk="${key}"`, el, 'none');
  }
}

// `text`, read from the server's text at the cursor across the nodes the
// parser merged it into; the client's text where it differs.
function claimText(text) {
  pendingKey = null;
  if (text === '') return;
  if (text.indexOf('\r') >= 0) text = text.replace(/\r\n?/g, '\n');
  const c = cur;
  if (c.x) dropDiffering(c, text);
  for (let i = 0; i < text.length;) {
    const n = next(c);
    if (n === null || n.nodeType !== 3) {
      recover(c, document.createTextNode(text.slice(i)), JSON.stringify(short(text.slice(i))), n === null ? 'missing' : 'text');
      return;
    }
    const data = n.data;
    if (i === 0 && c.o === 0 && data === text) {
      c.n = n.nextSibling;
      return;
    }
    const take = Math.min(data.length - c.o, text.length - i);
    if (!data.startsWith(i === 0 && take === text.length ? text : text.slice(i, i + take), c.o)) {
      replaceText(c, text.slice(i));
      return;
    }
    i += take;
    c.o += take;
    if (c.o === data.length) {
      c.n = n.nextSibling;
      c.o = 0;
    }
  }
}

// The server's text node at the cursor, whose text differs from the client's
// `text`, takes the client's text in place (returned; null while frozen). Where
// the server's text for that value ends is not in the DOM when the parser
// merged it with the text that follows (a row's index and its label), so the
// server's text goes on in a node after it until the next claim shows where
// that starts (dropDiffering): what follows is still claimed, and the nodes
// after it kept.
function replaceText(c, text) {
  splitHere(c);
  const node = /** @type {Text} */ (c.n);
  if (frozen()) {
    c.n = node.nextSibling;
    return null;
  }
  mismatch('text', JSON.stringify(short(text)), describe(node), node);
  c.x = true;
  const rest = c.p.insertBefore(node.cloneNode(), node.nextSibling);
  node.data = text;
  c.n = rest;
  return node;
}

// The server's text of a value that differed (replaceText): from the cursor
// to where `text`, what the next claim reads, starts in that node (where its
// beginning ends the node, when it runs on into the next one), or the whole
// node when the next claim is not text or `text` is not there. Removed.
// After an empty value (x: 1), that text was the server's value for it,
// reported here: none when `text` starts the node, or is not in it (the next
// claim's own text differs, and that claim reports it).
function dropDiffering(c, text) {
  const empty = c.x === 1;
  c.x = false;
  const node = c.n;
  if (node === null || node.nodeType !== 3) return;
  const data = /** @type {Text} */ (node).data;
  let end = text === '' ? data.length : data.indexOf(text);
  if (end < 0) {
    if (empty) return;
    end = data.length;
    for (let b = Math.max(1, data.length - text.length + 1); b < data.length; b++) {
      if (text.startsWith(data.slice(b))) {
        end = b;
        break;
      }
    }
  }
  if (end === 0) return;
  if (end < data.length) /** @type {Text} */ (node).splitText(end);
  if (empty) mismatch('text', '""', describe(node), node);
  c.n = node.nextSibling;
  node.remove();
}

// Development: a claimed element's attributes as the server wrote them, held
// against the client's once the walk `session` is done, when every binding
// has written its first value and nothing a write queued has run yet. `want`
// names the attributes the client writes for certain (a template's static
// ones and those its bindings own, or the attributes a vnode's props write):
// each differs when its value does, the server's or the client's left out
// included. Other server attributes are compared only when the client writes
// them again. Stale attributes are removed, except a custom element's own. Reported as the
// diagnostic only: onHydrationError hears the same records in every build.
export function watchAttrs(el, want) {
  const s = session;
  if (frozen()) return;
  let list = s.attrs;
  if (list === undefined) {
    list = s.attrs = [];
    s.after.push(() => checkAttrs(list, s));
  }
  const server = new Map();
  for (const name of el.getAttributeNames()) server.set(name, el.getAttribute(name));
  // An HTML element's attribute names are lower case (tabIndex is tabindex).
  if (el.namespaceURI === NAMESPACES[0]) want = new Set([...want].map((name) => name.toLowerCase()));
  list.push({ el, server, want, owner: _currentComponent(), at: getOwner() });
}

function checkAttrs(list, s) {
  // domPath reads the walk's container from `session`, which the walk has
  // already handed back.
  const saved = session;
  session = s;
  try {
    checkEach(list);
  } finally {
    session = saved;
  }
}

function checkEach(list) {
  for (const { el, server, want, owner, at } of list) {
    const custom = el.localName.includes('-');
    for (const name of new Set([...want, ...server.keys()])) {
      const now = el.getAttribute(name);
      const was = server.has(name) ? server.get(name) : null;
      if (!want.has(name) && (now === null || custom)) continue;
      if (sameAttr(el, name, was, now)) continue;
      const component = owner ? owner.Component.displayName || owner.Component.name || 'Anonymous' : 'root';
      const info = {
        kind: 'attribute',
        component,
        ownerPath: owner && owner._ownerPath !== undefined ? owner._ownerPath : null,
        path: domPath(el),
        attribute: name,
        expected: now === null ? `no ${name}` : `${name}="${short(now)}"`,
        found: was === null ? `no ${name}` : `${name}="${short(was)}"`,
        recovery: 'client-value',
      };
      const where = __ownerPath(owner || at);
      report('ERR_HYDRATION_MISMATCH', {
        data: info, owner: where, loc: where.loc,
        subject: { kind: 'hydration', id: `${info.ownerPath ?? 'root'}|${info.path}|attribute|${name}`, name: component },
      });
    }
  }
}

// --- Values ---

// Adopt `value` at the cursor: what the client renders for it claims the
// server's nodes for it, in document order.
export function adopt(value) {
  if (value == null || typeof value === 'boolean' || typeof value === 'symbol') {
    if (__DEV__ && typeof value === 'symbol') symbolChild(value);
    return;
  }
  const type = typeof value;
  if (type === 'string' || type === 'number') {
    claimText(String(value));
    return;
  }
  if (type === 'function') {
    // Compiled children placed among other members (a boundary's, an h()
    // element's): the server wrote them in place.
    if (value._lazyChildren) adopt(_placeFlat(value));
    else if (value._mapArray) adoptList(value);
    else adoptRegion(value);
    return;
  }
  if (Array.isArray(value)) {
    if (session.built.has(value)) return;
    // An array the server bracketed (one a component or a reactive child
    // returned) is walked between its markers, so what follows it starts
    // after its closing one: a boundary or a region after it finds its own
    // opening marker there. One whose first node claimed the server's in
    // place (the nodes a component adopted, which it returns, first in it or
    // in an array first in it) was walked as it was built: markers at the
    // cursor are the next value's.
    const at = nextOwn(cur);
    let first = value[0];
    while (Array.isArray(first)) first = first[0];
    const claimed = _isDomNode(first) && first.parentNode === cur.p;
    const close = isMarker(at, ARRAY_OPEN) && !claimed ? closeOf(at, ARRAY_CLOSE) : null;
    if (close !== null) within(at, close, adoptEach, value);
    else {
      adoptEach(value);
      // Its claims stepped past the server's opening marker (the first of
      // the nodes a component adopted, when its claim passed it): the
      // closing one, where the walk stands now, is passed too, so what
      // follows finds its own markers.
      const open = !claimed ? null : isMarker(first, ARRAY_OPEN) ? first : first.previousSibling;
      if (isMarker(open, ARRAY_OPEN) && nextOwn(cur) === closeOf(open, ARRAY_CLOSE)) cur.n = cur.n.nextSibling;
    }
    return;
  }
  if (isVNode(value)) {
    adoptVNode(value);
    return;
  }
  if (_isDomNode(value)) {
    adoptNode(value);
    return;
  }
  claimText(String(value));
}

// The members of an array or of an element's children, a vnode with a key
// as a keyed row (hydration-data.js _enterRow), and any other that can hold
// a component or a list in its slot (takesSlot), as what-server renders them.
function adoptEach(values) {
  /** @type {object | null} */
  let list = null;
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    const key = isVNode(value) ? value.key : null;
    if (key != null) adoptRow(list ??= {}, key, adopt, value);
    else if (takesSlot(value)) adoptRow(null, i, adopt, value);
    else adopt(value);
  }
}

// Whether a member can hold a component or a list in the frame adopting it,
// by what-server's rule (stream.js takesSlot): a function, an array, a
// component, or an element with a child that is not text. The factory of
// compiled children is the server's markup, which takes none.
function takesSlot(value) {
  if (typeof value === 'function') return !value._lazyChildren;
  if (Array.isArray(value)) return true;
  if (!isVNode(value)) return false;
  if (typeof value.tag === 'function') return true;
  const kids = value.children;
  if (kids) {
    for (let i = 0; i < kids.length; i++) {
      const kid = kids[i];
      if (typeof kid === 'function' || (typeof kid === 'object' && kid !== null)) return true;
    }
  }
  return false;
}

// The keyed rows hydration enters (hydration-data.js _enterRow and
// _leaveRow), for the keys of server actions' useActionState: installed by
// the first server action an app defines (what-server action()), so an app
// with none carries no row tracking.
/** @type {any} */
let rowEntry = null;
/** @type {any} */
let rowExit = null;

/** @internal What-core's keyed rows, for hydration to enter (hydration-data.js _installRowKeys). */
export function _installRowEntry(enter, exit) {
  rowEntry = enter;
  rowExit = exit;
}

// `fn(a)` as the keyed row `key` of `list`, in the component adopting it.
function adoptRow(list, key, fn, a) {
  if (rowEntry === null) return fn(a);
  const root = session.ownerRoot;
  const saved = rowEntry(undefined, root, list, key);
  try {
    return fn(a);
  } finally {
    rowExit(undefined, root, saved);
  }
}

// A node: one a compiled claim took in place (nothing left to do), or one the
// client built before the walk reached it, which takes the place of the
// server's rendering of it.
function adoptNode(node) {
  const c = cur;
  if (node.parentNode === c.p && node !== c.n) return;
  if (!session.prebuilt.has(node)) notHydratable();
  placeBuilt(c, node);
}

// Built DOM where the server rendered the same JSX: the server's nodes for it
// are consumed by the built nodes' structure and replaced by them. JSX built
// off the walk (_$outside) is reported where it replaces the server's nodes
// (kind prebuilt), and what the user changed in the server's form controls
// there goes to the built ones (_carryFields), once what can build a form
// field is in the program (vnode-adoption.js fieldCarry).
function placeBuilt(c, value) {
  if (frozen()) return;
  const nodes = value.nodeType === 11 ? Array.from(value.childNodes) : [value];
  splitHere(c);
  let same = true;
  let report = session.prebuilt.has(value);
  for (let i = 0; i < nodes.length && same; i++) {
    const b = nodes[i];
    if (b.nodeType === 1) {
      const s = next(c);
      if (s !== null && s.nodeType === 1 && s.localName === b.localName) {
        if (report) mismatch('prebuilt', describe(b), describe(s), s);
        report = false;
        fieldCarry?.(s, b);
        c.n = s.nextSibling;
        s.remove();
      } else {
        same = false;
      }
    } else if (b.nodeType === 3) {
      const s = next(c);
      if (report && b.data !== '' && s !== null && s.nodeType === 3) mismatch('prebuilt', describe(b), describe(s), s);
      report = false;
      same = dropText(c, b.data);
    } else if (b.nodeType === 8 && (b.data === 'fn' || b.data === 'list')) {
      const s = nextOwn(c);
      const close = s !== null && s.nodeType === 8 && (s.data === REGION_OPEN || s.data === ARRAY_OPEN)
        ? closeOf(s, s.data === REGION_OPEN ? REGION_CLOSE : ARRAY_CLOSE) : null;
      if (close !== null) {
        c.n = close.nextSibling;
        for (let x = s; x !== c.n;) {
          const following = x.nextSibling;
          x.remove();
          x = following;
        }
      }
    }
  }
  if (!same) mismatch('tag', describe(nodes[0]), describe(next(c)), next(c) || c.p);
  c.p.insertBefore(value, c.n);
}

// What the user changed in the server's form controls in `server` (the
// element and its descendants) goes to the built controls in `built` that
// correspond: the walk shows it once it is done (walkDone), and a file input
// gets the files chosen in it. Controls correspond when they have the same
// tag, type, name and form attribute (and value, for a checkbox or a radio),
// taken in document order where both trees hold as many such controls; where
// they do not, nothing is carried for them, never what another control
// holds. A control in a <noscript> corresponds to none: the server's document
// parsed that as text, a built tree (cloned from a template) as controls.
/** @internal Reached through vnode-adoption.js, as _adoptVNodeKinds is. */
export function _carryFields(server, built) {
  const from = controlsIn(server);
  if (from.size === 0) return;
  const to = controlsIn(built);
  restoreFields = _restoreFields;
  for (const [key, list] of from) {
    const into = to.get(key);
    if (into !== undefined && into.length === list.length) list.forEach((f, i) => carryField(f, into[i]));
  }
}

function carryField(f, t) {
  if (f.type === 'file') {
    if (f.files !== null && f.files.length > 0) t.files = f.files;
  } else if (f.type === 'radio') {
    if (f.checked !== f.defaultChecked) session.fields.push([t, f.checked]);
  } else {
    const changed = [];
    _changedFields(f, changed, session.radios);
    for (const [, shown, live] of changed) {
      if (live === undefined) session.fields.push([t, shown]);
      else if (t.options.length === shown.length) {
        t._$chosen = true;
        session.fields.push([t, [...t.options], live]);
      }
    }
  }
}

// The form controls of `el` and its descendants outside a <noscript>, by what
// makes them correspond (_carryFields), each list in document order, which a
// selector list on a detached tree does not give in every DOM (jsdom).
function controlsIn(el) {
  /** @type {Map<string, any[]>} */
  const found = new Map();
  for (const d of FIELD_TAGS.has(el.localName) ? [el] : el.getElementsByTagName('*')) {
    if (!FIELD_TAGS.has(d.localName) || d.closest('noscript') !== null) continue;
    const key = [d.localName, d.type, d.name, d.getAttribute('form'), d.type === 'checkbox' || d.type === 'radio' ? d.value : ''].join('\0');
    const list = found.get(key);
    if (list === undefined) found.set(key, [d]);
    else list.push(d);
  }
  return found;
}

// Remove `text` from the server's text at the cursor; false when it is not
// there.
function dropText(c, text) {
  if (c.x) dropDiffering(c, text);
  const n = next(c);
  if (n === null || n.nodeType !== 3 || !n.data.startsWith(text, c.o)) return text === '';
  splitHere(c);
  const node = /** @type {Text} */ (c.n);
  if (node.data.length > text.length) node.splitText(text.length);
  c.n = node.nextSibling;
  node.remove();
  return true;
}

// DOM built before the walk could claim the server's: compiled JSX built
// without the hydratable option, or nodes made by hand. One cause, so one
// report for the whole hydrate(); what the replacement leaves of the server's
// DOM in a region is its doing, not another mismatch.
function notHydratable() {
  const region = regionOf(cur);
  if (session.warned) {
    session.reported.add(region);
    return;
  }
  session.warned = true;
  splitHere(cur);
  const at = nextOwn(cur);
  mismatch('not-hydratable', 'DOM built before hydrate() could claim it', describe(at), at || cur.p);
  session.reported.add(region);
}

// A vnode. A component's is adopted here: the JSX handed to hydrate() lowers
// to one (_$componentVNode). Every other kind comes from a vnode producer
// (h.js) and is adopted by _adoptVNodeKinds, reached through
// vnode-adoption.js, so a build that compiles all of its JSX for hydration
// can leave that out (see there).
function adoptVNode(vnode) {
  if (typeof vnode.key === 'function') adoptRegion(_signalKeyed(vnode));
  else if (typeof vnode.tag === 'function') adoptComponent(...componentArgs(vnode), undefined, vnode._loc);
  else adoptVNodeKinds(vnode);
}

/** @internal An h() element, boundary or portal vnode, adopted at the cursor (adoptVNode). */
export function _adoptVNodeKinds(vnode) {
  const tag = vnode.tag;
  if (tag === '__errorBoundary') {
    hydrateErrorBoundary(vnode);
    return;
  }
  if (tag === '__suspense') {
    hydrateSuspense(vnode);
    return;
  }
  const c = cur;
  // An internal tag other than the boundaries' is a <Portal>, which renders
  // nothing on the server: its placeholder goes in here.
  if (tag.startsWith('__')) {
    const placeholder = clientBuild(vnodeRenderer, vnode, c.p);
    if (placeholder) c.p.insertBefore(placeholder, c.n);
    return;
  }
  const el = takeElement(c, tag);
  if (el === null) {
    recover(c, clientBuild(vnodeRenderer, vnode, c.p, _isSvgParent(c.p)), `<${tag}>`);
    return;
  }
  if (tag === 'input' || tag === 'select' || tag === 'textarea') _keepControl(el);
  const props = vnode.props || {};
  hydrateElementProps(el, props);
  const html = props.dangerouslySetInnerHTML ?? props.innerHTML;
  // A <noscript>'s content is not the client's: with scripts on, the browser
  // parsed what the server wrote there as text, and it stays (React's rule).
  if (html != null || tag === 'noscript') return;
  // An element the client leaves empty keeps what the server put in it only
  // where the client says it will: an island's host, which the island fills
  // from that markup when it hydrates. Anywhere else it is left over.
  const children = vnode.children;
  const empty = !children || children.length === 0;
  // A <textarea>'s text is its default: what the server wrote there showed
  // its value, and the props have written its default (dom.js Form fields).
  if (empty && tag === 'textarea') {
    if (props.defaultValue === undefined) el.defaultValue = '';
    return;
  }
  if (empty && (el.firstChild === null || props['data-island'] != null)) return;
  enterNode(el, null);
  try {
    if (!empty) adoptEach(children);
    finish(cur);
  } finally {
    cur = outer.pop();
  }
}

// The (Component, props, endChildrenPass) createDOM renders a component vnode
// with (dom.js createComponent).
function componentArgs(vnode) {
  const Component = _toFunctionComponent(vnode.tag);
  const props = vnode.props;
  const children = vnode.children || [];
  const merged = _copyProps(props);
  if (children.length > 0) _setOwnProp(merged, 'children', children.length === 1 ? children[0] : children);
  const lazy = props && props._$lazyChildren;
  const slots = props && props._$slots;
  return [Component, merged, lazy || slots ? _installLazyChildren(Component, merged, lazy, slots) : null];
}

// A component, hydrated: an owner of its own with the owner path the server
// gave its frame (hydration-data.js), so its keyless resources adopt the
// server's values; its body runs once and its output claims the server's
// nodes. Returns what it adopted, which is what compiled code receives
// (_$hcreateComponent): the element it returned when that is all it adopted,
// as a client render returns it (_renderComponent), else the top-level nodes,
// in an array. `site` is the compiled JSX's number
// (hydration-data.js _assignOwnerPath).
export function adoptComponent(Component, props, endChildrenPass, site, devLoc) {
  if (__DEV__ && hotRecordOf !== null) {
    const record = hotOf(Component);
    if (record !== undefined) return adoptHot(record, props, endChildrenPass, site, devLoc);
  }
  if (__DEV__ && props[PROPS] !== 2) Object.freeze(props);
  // What the placement building it said of the server's markers is for the
  // children it places, not for this component's output (dom.js _place).
  _takeFlat();
  const owner = _componentOwner(Component);
  if (__DEV__) {
    if (devLoc) owner.devLoc = devLoc;
    owner._parentCtx = parentComponent(owner);
    _devMounted(owner);
  }
  const c = cur;
  const outerKey = pendingKey;
  const serverKey = serverKeyAt(c);
  // A built-in the compiler lowers away has no key: the next component's, or
  // its parent's, still waits for the first element.
  const stepped = _assignHydrationOwnerPath(owner, session.ownerRoot, serverKey, session.ordered, site);
  const key = owner._ownerPath;
  if (stepped !== 0) pendingKey = key !== undefined && key[0] !== '~' ? key : null;
  if (stepped === 2 && !session.lenient) {
    // The server's component here is not this one: the markup may still
    // match, so only the report, and this component fetches.
    _runOwned(owner, () => mismatch('key', `data-hk="${key.slice(1)}"`, `data-hk="${serverKey}"`, past(c), 'none'));
  }
  splitHere(c);
  const anchor = anchorOf(c);
  const held = _holdUser();
  const depth = outer.length;
  /** @type {any} */
  let result;
  try {
    result = _runOwned(owner, Component, props);
    if (endChildrenPass !== null) endChildrenPass(owner);
    _runOwned(owner, adoptOutput, result);
  } catch (error) {
    // The walk goes on from what the component claimed: a throw inside an
    // element it entered left the cursor there.
    cur = c;
    outer.length = depth;
    pendingKey = outerKey;
    _disposeOwner(owner);
    // A throw while hydrating is classified as _renderComponent classifies it
    // (a thenable belongs to the nearest <Suspense>), but never escapes
    // hydrate(): the rest of the page still hydrates.
    const left = error != null && typeof error.then === 'function' && _handlePending(owner.owner, error) ? HANDLED : componentFailed(error, owner.owner);
    if (left !== HANDLED) console.error('[what] Error in component during hydration:', Component.name || 'Anonymous', left);
    return [];
  } finally {
    _releaseUser(held);
  }
  if (stepped !== 0 && pendingKey === key) pendingKey = outerKey;
  const start = afterAnchor(c, anchor);
  if (__DEV__ && start !== null && start !== c.n) {
    owner._wrapper = start;
    _devAnchor(start, owner);
  }
  if (result != null && start === result && start.nextSibling === c.n && start.nodeType === 1) return start;
  const nodes = [];
  for (let n = start; n !== null && n !== c.n; n = n.nextSibling) nodes.push(n);
  return nodes;
}

// A component's output. Children it returns as they came (the factory a
// component that defers its children gets) are its output, an array the
// server brackets as any a component returns.
function adoptOutput(result) {
  adopt(typeof result === 'function' && result._lazyChildren ? result() : result);
}

// --- Regions ---

// A reactive child: one effect whose first run adopts what the server
// rendered for it, between the server's markers, and whose later runs render
// before the closing marker as any region does. The child is evaluated once
// per run, the first included. A child whose first run read nothing reactive
// never runs again: it adopts what it renders and keeps nothing, neither a
// node nor a marker of its own. Without markers (markup the server wrote as
// plain text, as h() writes a text child), a region whose value is text is the
// text node it claimed, or its part of text the parser merged it with
// (claimOwnText), updated in place, until its value is anything but text: only
// then does it take the markers a region needs. Its text is compared with the
// text the node held when it was claimed, then with what the region wrote
// last (region()), so a first write corrects server text that differs. The
// place of a live prop (dom.js _place, `_forward`) has no markers: the server
// writes the prop's value, so markers there are those of what that value or
// what follows renders.
function adoptRegion(fn, devName) {
  const c = cur;
  const parent = c.p;
  pendingKey = null;
  const at = nextOwn(c);
  const close = at !== null && !fn._forward && isMarker(at, REGION_OPEN) ? closeOf(at, REGION_CLOSE) : null;
  /** @type {any} */
  let start = null;
  /** @type {any} */
  let end = close;
  // Without markers: where the region starts, in the server's text it starts
  // inside of when `startAt` > 0, which is split there only once the region
  // needs a node of its own.
  /** @type {any} */
  const startNode = c.n;
  const startAt = c.o;
  /** @type {any} */
  let anchor = null;
  if (close !== null) {
    start = /** @type {Node} */ (at);
    outer.push(c);
    cur = { p: parent, n: start.nextSibling, o: 0, x: false, e: close, h: true, t: null };
  } else {
    anchor = startAt > 0 ? startNode : anchorOf(c);
  }
  const scope = vnodeRows !== null ? getOwner() : null;
  // What the region shows: undefined once adopted, for everything between
  // its markers when it next runs.
  /** @type {any} */
  let current = null;
  /** @type {any} */
  let rows = null;
  let first = true;
  let keep = true;
  let text = false;
  /** @type {any} */
  let textNode = null;
  let written = '';
  try {
    effect(() => {
      if (first) {
        first = false;
        let value;
        try {
          value = fn();
        } catch (error) {
          // Held on an async value that has not landed (or failed): the
          // server's content stays between the markers, and the run that
          // renders replaces it.
          if (close !== null) {
            cur.n = close;
            cur.o = 0;
            cur.x = false;
          }
          throw error;
        }
        keep = _tracking();
        const w = cur;
        text = (typeof value === 'string' && value !== '') || typeof value === 'number';
        if (keep && text && close === null && w.n === startNode && w.o === startAt && (textNode = claimOwnText(w, written = String(value))) !== null) return;
        // Rows another runtime installed for its elements (_installForeignRows)
        // take the server's nodes between the markers, the walk none of them.
        if (close !== null && (rows = vnodeRows?.adopt?.(value, scope, start, close) ?? null) !== null) w.n = close;
        else if (vnodeRows !== null && (isVNode(value) ? value.key != null : keyedVNodes(value) && value.length > 0)) {
          const open = nextOwn(w);
          rows = adoptVNodeRows(Array.isArray(value) ? value : [value], scope);
          if (isMarker(open, ARRAY_OPEN)) current = open;
        } else if (close === null && (value == null || value === false || value === '') && nextOwn(w) !== null && w.n.nodeType === 3) {
          // Without markers, text where an empty region stands is either the
          // server's value for it or what follows it: the next claim decides
          // (dropDiffering), by where its own text starts in it.
          if (!frozen()) w.x = 1;
        } else {
          adopt(value);
        }
        return;
      }
      const value = fn();
      if (textNode !== null) {
        if (textNode.nodeType === 1) textNode = partNode(textNode);
        if (typeof value === 'string' || typeof value === 'number') {
          const data = String(value);
          if (data !== written) textNode.data = written = data;
          if (textNode.parentNode !== null) textWritten(textNode.parentNode, data);
          return;
        }
        const host = textNode.parentNode;
        if (host === null) return;
        start = host.insertBefore(document.createComment(REGION_OPEN), textNode);
        end = host.insertBefore(document.createComment(REGION_CLOSE), textNode.nextSibling);
        start._rangeEnd = end;
        current = textNode;
        textNode = null;
      }
      const host = end.parentNode;
      if (host === null) return;
      if (current === undefined) {
        // Read now, not when the region was adopted: text split off a part of
        // the server's text since (partNode), and the markers and nodes of a
        // region in it that now shows something else, are the region's too.
        const owned = [];
        for (let n = start.nextSibling; n !== null && n !== end; n = n.nextSibling) owned.push(n);
        current = owned.length === 0 ? null : owned.length === 1 ? owned[0] : owned;
      }
      if (vnodeRows !== null) {
        const keyed = vnodeRows(value, rows, false, scope);
        if (keyed !== null) {
          if (current !== null) current = reconcileInsert(host, null, current, end);
          rows = keyed;
          rows.update(host, end, value);
          return;
        }
        if (rows !== null) {
          rows.remove();
          optionsChanged(host);
        }
      }
      current = reconcileInsert(host, value, current, end);
    }, __DEV__ ? { name: devName || fn.name || 'region', binding: parent } : undefined);
    if (close !== null) finish(cur);
  } finally {
    if (close !== null) cur = outer.pop();
  }
  if (close !== null) {
    c.n = close.nextSibling;
    c.o = 0;
    c.x = false;
    if (!keep) return;
  } else {
    if (!keep || textNode !== null) return;
    // The server's text it starts inside of, split where it starts. The parts
    // of that text what it shows claimed go with the text they are in: both
    // halves share the list of parts, each part naming its own (partNode).
    if (startAt > 0 && startNode.data.length > startAt) {
      const rest = startNode.splitText(startAt);
      for (const p of (rest.$p = startNode.$p) || []) {
        if (p.a >= startAt) {
          p.n = rest;
          p.a -= startAt;
        }
      }
      if (c.n === startNode) {
        c.n = rest;
        c.o -= startAt;
      }
    }
    splitHere(c);
    const node = afterAnchor(c, anchor);
    if (text && rows === null && node !== c.n && node.nodeType === 3 && node.nextSibling === c.n) {
      textNode = /** @type {Text} */ (node);
      written = textNode.data;
      return;
    }
    start = parent.insertBefore(document.createComment(REGION_OPEN), node);
    end = parent.insertBefore(document.createComment(REGION_CLOSE), c.n);
  }
  // The region owns everything between its markers; keyed rows own theirs.
  if (rows === null) current = undefined;
  start._rangeEnd = end;
}

/**
 * @internal h() keyed rows (_vnodeRows), adopted: each row hydrates its vnode
 * in a root of its own under the owner the region was created under, as a
 * built row would be, and the server's closing array marker is the rows' end.
 * Reached through vnode-adoption.js, as _adoptVNodeKinds is.
 */
export function _adoptVNodeRows(value, scope) {
  const c = cur;
  const at = nextOwn(c);
  const close = isMarker(at, ARRAY_OPEN) ? closeOf(at, ARRAY_CLOSE) : null;
  const order = close !== null ? inServerOrder(at, close, value, vnodeKey) : null;
  const vnodes = order === null ? value : order.map((i) => value[i]);
  const rows = [];
  const list = {};
  const adoptRows = () => {
    const rc = cur;
    for (let i = 0; i < vnodes.length; i++) {
      const vnode = vnodes[i];
      rows.push(runWithOwner(scope, () => createRoot((dispose) => {
        rowStart(rc);
        splitHere(rc);
        const anchor = anchorOf(rc);
        adoptRow(list, vnode.key, adopt, vnode);
        splitHere(rc);
        let first = afterAnchor(rc, anchor);
        let last = anchorOf(rc);
        // A row's ends are no text node: one a region without markers holds
        // is replaced once it shows anything else (adoptRegion).
        if (first === rc.n) first = last = rc.p.insertBefore(document.createComment(''), rc.n);
        else {
          if (first.nodeType === 3) first = rc.p.insertBefore(document.createComment(''), first);
          if (last.nodeType === 3) last = rc.p.insertBefore(document.createComment(''), rc.n);
        }
        return { key: vnode.key, vnode, dispose, first, last };
      })));
    }
  };
  let end;
  if (close !== null) {
    within(at, close, adoptRows);
    end = close;
  } else {
    adoptRows();
    splitHere(c);
    end = c.p.insertBefore(document.createComment('/list'), c.n);
  }
  const kept = /** @type {Function} */ (vnodeRows)(null, null, false, scope, end, rows);
  if (vnodes !== value) kept.update(end.parentNode, end, value);
  return kept;
}

function vnodeKey(vnode) {
  return vnode.key;
}

// --- Lists ---

// The client indexes of the items the server's rows (after `open`, up to
// `close`) are the rows of, in the server's order, read from the key digests
// the server wrote after the list's opening marker (what-server rowKeys),
// which come out of the DOM: null when they are the client's keys in the
// client's order (or the server wrote none), and the rows are `items` in
// order; the indexes of their keys' items in their order, when every server
// row's key is among the client's (the rows are adopted by key, then put in
// the client's order); else none, and the server's rows go (the client builds
// the list), as they do when the server marked a key it could not write, or
// when two different keys of the client have one digest. A row is adopted
// only for a key whose digest under the page's salt is the row's, which no
// other key of the client reaches by accident or without a preimage of the
// digest (_rowKeyDigest). Anything but null is reported: the two sides
// rendered the list from different data, or with keys hydration cannot
// compare.
function inServerOrder(open, close, items, keyFn) {
  const n = open.nextSibling;
  if (n === close || n.nodeType !== 8 || !isRowKeys(n.data)) return null;
  n.remove();
  const keys = items.map(keyFn);
  // k:<salt>:<digests>, each DIGEST_LENGTH digits.
  const salt = n.data.slice(2, 2 + DIGEST_LENGTH);
  const written = n.data.slice(3 + DIGEST_LENGTH);
  if (n.data[2 + DIGEST_LENGTH] === ':' && _rowKeysInOrder(keys, salt, written)) return null;
  return compareRowKeys(open, close, n.data, keys, salt, written);
}

// inServerOrder, digest by digest: the keys `data` (the keys comment) holds
// are not, in order, the digests of `keys`.
function compareRowKeys(open, close, data, keys, salt, written) {
  const mine = keys.map((key) => _rowKeyDigest(key, salt));
  const theirs = data === 'k!' || data[2 + DIGEST_LENGTH] !== ':' || written.length % DIGEST_LENGTH !== 0 ? null
    : Array.from({ length: written.length / DIGEST_LENGTH }, (_, i) => written.slice(i * DIGEST_LENGTH, (i + 1) * DIGEST_LENGTH));
  // The client's rows of each digest, in order: none for a digest of two
  // different keys, which cannot tell them apart.
  const byDigest = new Map();
  mine.forEach((digest, i) => {
    const list = byDigest.get(digest);
    if (list === undefined) byDigest.set(digest, [i]);
    else if (list.length > 0 && keys[list[0]] === keys[i]) list.push(i);
    else list.length = 0;
  });
  if (theirs !== null && theirs.length === mine.length && theirs.every((digest, i) => digest === mine[i] && byDigest.get(digest).length > 0)) return null;
  const order = [];
  for (const digest of theirs || []) {
    const list = byDigest.get(digest);
    if (list === undefined || list.length === 0) {
      order.length = 0;
      break;
    }
    order.push(list.shift());
  }
  if (order.length === 0) {
    while (open.nextSibling !== close) open.nextSibling.remove();
  }
  // The server's keys: those of the rows taken, in its order, when they all
  // were.
  const describeKeys = (list) => short(list.slice(0, 40).map(String).join());
  mismatch('key', describeKeys(keys), order.length > 0 ? describeKeys(order.map((i) => keys[i])) : theirs === null ? 'keys it cannot compare' : 'rows of other keys', open, order.length > 0 ? 'move' : 'client-render');
  return order;
}

// A compiled list (mapArray / _$mapKeyed), adopted: each item's row claims the
// server's nodes for it inside an item scope, as buildRow builds one, and the
// list's effect reconciles from there on. The source is read once per run,
// the first included. A <For fallback> pairs the list with the fallback's
// region (what-compiler's lowering); the server rendered one or the other,
// and each adopts what it renders: the rows, then the fallback after them.
function adoptList(inserter) {
  const [source, mapFn, keyFn, keyedSignals, list, slot] = inserter._list;
  const c = cur;
  const parent = c.p;
  pendingKey = null;
  const fallback = inserter._fallback;
  if (list !== inserter && fallback === undefined) {
    placeInserter(c, inserter);
    return;
  }
  /** @type {[any, any, any, any, any, any]} */
  const args = [source, mapFn, keyFn, keyedSignals, parent, slot];
  const adoptAll = fallback === undefined ? adoptListRows : () => {
    adoptListRows(args);
    adoptRegion(fallback);
  };
  const at = nextOwn(c);
  const regionClose = isMarker(at, REGION_OPEN) ? closeOf(at, REGION_CLOSE) : null;
  if (regionClose !== null) within(at, regionClose, adoptAll, args);
  else adoptAll(args);
}

function adoptListRows([source, mapFn, keyFn, keyedSignals, parent, slot]) {
  const c = cur;
  const at = nextOwn(c);
  const close = isMarker(at, ARRAY_OPEN) ? closeOf(at, ARRAY_CLOSE) : null;
  // The list's start, paired with its end (_liveRegionNodes): a region that
  // holds the list removes the rows it adds later too.
  let start = at;
  if (close === null) {
    splitHere(c);
    start = c.p.insertBefore(document.createComment('list'), c.n);
  }
  let items = [];
  const mappedNodes = [];
  const disposeFns = [];
  /** @type {any} */
  let endMarker = close;
  let first = true;
  // The client index of each adopted row, when the server's rows are in
  // another order (inServerOrder): the row's callback is given that index.
  /** @type {number[] | null} */
  let order = null;
  // A keyed list's rows are keyed rows (_enterRow), as the server rendered them.
  const list = keyFn !== itemKey ? { slot } : null;
  const adoptRows = (newItems) => {
    const rc = cur;
    for (let i = 0; i < newItems.length; i++) {
      const item = newItems[i];
      const cell = keyedSignals === RAW ? null : _rowItem(item);
      // The list's markers stay outside the rows (rowStart); a row of several
      // nodes the server bracketed as an array starts at its opening marker.
      rowStart(rc);
      splitHere(rc);
      const anchor = anchorOf(rc);
      const build = () => _runScope(_itemScope(undefined, disposeFns, i), mapFn, cell === null ? item : keyedSignals === FOLLOW ? cell : () => _readRowItem(cell), order === null ? i : order[i], item, adopt);
      if (list === null) build();
      else adoptRow(list, keyFn(item, i), build);
      if (cell !== null) {
        cell.building = false;
        disposeFns[i]._item = cell;
      }
      splitHere(rc);
      const first = afterAnchor(rc, anchor);
      // A row of one element is that element; a text node is not a row's
      // start, as one a region without markers holds is replaced once it
      // shows anything else (adoptRegion).
      const single = first !== rc.n && first.nextSibling === rc.n && first.nodeType === 1;
      mappedNodes[i] = single ? first
        : anchor !== start && isMarker(anchor, ARRAY_OPEN) ? anchor
          : rc.p.insertBefore(document.createComment('i'), first);
    }
  };
  // Whether the first run was held: the server's rows stay up until the run
  // that renders the list.
  let held = false;
  if (__DEV__) setNextBinding(endMarker || parent, source._listLoc ? `list@${source._listLoc}` : 'list');
  effect(() => {
    let newItems;
    if (first) {
      first = false;
      try {
        newItems = source() || [];
      } catch (error) {
        held = true;
        if (close !== null) {
          c.n = close.nextSibling;
          c.o = 0;
          c.x = false;
        }
        throw error;
      }
      order = close !== null ? inServerOrder(at, close, newItems, keyFn) : null;
      // The list takes its place with no rows too, as the server's does.
      if (list !== null && rowEntry !== null) rowEntry(undefined, session.ownerRoot, list, undefined);
      const adopted = order === null ? newItems : order.map((i) => newItems[i]);
      if (close !== null) within(at, close, adoptRows, adopted);
      else adoptRows(adopted);
      if (adopted !== newItems) {
        for (let i = 0; i < mappedNodes.length; i++) mappedNodes[i]._$row = endMarker;
        // The rows the server did not render are built as a client render
        // builds them.
        clientBuild(() => reconcileKeyed(endMarker.parentNode || parent, endMarker, adopted, newItems, mappedNodes, disposeFns, mapFn, keyFn, keyedSignals));
      }
    } else {
      newItems = source() || [];
      if (held) {
        held = false;
        while (start.nextSibling !== null && start.nextSibling !== endMarker) start.nextSibling.remove();
      }
      const host = endMarker.parentNode || parent;
      reconcileKeyed(host, endMarker, items, newItems, mappedNodes, disposeFns, mapFn, keyFn, keyedSignals);
      optionsChanged(host);
    }
    items = newItems.length > 0 ? newItems.slice() : newItems;
  });
  onCleanup(() => {
    disposeRows(disposeFns, disposeFns.length);
    mappedNodes.length = 0;
    disposeFns.length = 0;
  });
  if (endMarker === null) {
    splitHere(c);
    endMarker = c.p.insertBefore(document.createComment('/list'), c.n);
  }
  start._rangeEnd = endMarker;
  for (let i = 0; i < mappedNodes.length; i++) mappedNodes[i]._$row = endMarker;
}

// An inserter that is not a plain list: the server's region for it is
// replaced by the client's rendering.
function placeInserter(c, inserter) {
  const at = nextOwn(c);
  const close = isMarker(at, REGION_OPEN) ? closeOf(at, REGION_CLOSE) : null;
  if (close !== null) {
    for (let n = at.nextSibling; n !== close;) {
      const following = n.nextSibling;
      n.remove();
      n = following;
    }
    c.n = close;
  }
  clientBuild(inserter, c.p, c.n);
  if (close !== null) c.n = close.nextSibling;
}

// --- Boundaries ---
//
// An <ErrorBoundary> or a <Suspense> is a region between the server's
// boundary markers that holds its children or its fallback. The opening marker
// says which the server rendered:
//
//   - <!--b-->: the children, which hydrate against it under the boundary's
//     handler.
//   - <!--b!-->: the fallback (the server's children threw, or were still
//     waiting in a renderer that does not wait). The children are built on
//     the client first, as the server tried them first and numbered the
//     fallback's components after them. When they render they replace the
//     fallback; while they fail or wait, the fallback hydrates against the
//     server's.
//   - <!--b--> holding <template id="pl-ID">: a boundary still streaming. Its
//     fallback hydrates now, and its children hydrate against the content
//     when it arrives (_resumeBoundary, which the stream's swap calls).
//   - no marker (renderToString, markup written by hand): the boundary makes
//     its own. A <Suspense> whose fallback renders exactly what the cursor
//     stands on showed its fallback; anything else showed its children.
//
// Each kind reads its state synchronously, untracked, right after its
// children's first run, and keeps the arm the walk adopted until the walk is
// over. An <ErrorBoundary> then rebuilds the arm its error signal names
// whenever the signal changes, as components.js's createErrorBoundary does. A <Suspense>
// is driven by its boundary record (components.js) and keeps its children
// mounted, as mountSuspense does.

// The server's closing marker for a boundary whose opening marker is `at`.
// The node a boundary's own markers start at: the opening marker of an array
// around the boundary, which the walk has not entered (an array whose members
// claim where they are created), is passed, as an element's claim passes it.
function boundaryAt(c) {
  let at = nextOwn(c);
  while (isMarker(at, ARRAY_OPEN)) {
    c.n = at.nextSibling;
    at = nextOwn(c);
  }
  return at;
}

function boundaryClose(at) {
  return (isMarker(at, BOUNDARY_OPEN) || isMarker(at, BOUNDARY_FALLBACK)) ? closeOf(at, BOUNDARY_CLOSE) : null;
}

// A boundary the stream has not filled in yet: `adoptFallback` adopts its
// fallback now, between the placeholder and its <!--pl-ID--> comment. Once the
// content has been swapped in, `resume(walk)` runs under the boundary's owner;
// `walk(fn)` runs `fn` in a hydration walk of the region, with the children
// numbered as the server numbered them: from where their owner's count stood
// before the fallback. Returns false when the boundary is not waiting.
function awaitStream(at, close, adoptFallback, resume) {
  const placeholder = at.nextSibling;
  if (at.data !== BOUNDARY_OPEN || placeholder === null || placeholder.nodeType !== 1
      || placeholder.localName !== 'template' || !placeholder.id.startsWith('pl-') || _swapArrived(placeholder)) return false;
  const id = placeholder.id.slice(3);
  const fallbackEnd = commentAfter(placeholder, 'pl-' + id);
  const owner = getOwner();
  const holder = _ownerCounter(_currentComponent(), session.ownerRoot);
  const counter = holder._ownerChildren;
  const { root, onError, ownerRoot } = session;
  within(at, close, () => {
    const pc = cur;
    pc.n = placeholder.nextSibling;
    if (fallbackEnd !== null) pc.e = fallbackEnd;
    adoptFallback();
    if (fallbackEnd !== null) {
      finish(pc);
      pc.e = close;
      pc.n = fallbackEnd.nextSibling;
    }
  });
  const entry = () => {
    if (waiting.get(id) === entry) waiting.delete(id);
    if (at.parentNode === null || (owner !== null && _isDisposed(owner))) return;
    runWithOwner(owner, () => resume((fn) => resumeIn(newSession(root, onError, ownerRoot), at, close, () => {
      holder._ownerChildren = counter;
      fn();
    })));
  };
  waiting.set(id, entry);
  // Unmounted before its content arrives: nothing is left waiting for it, so
  // the boundary's DOM is not kept alive by an id the stream may never send.
  onCleanup(() => {
    if (waiting.get(id) === entry) waiting.delete(id);
  });
  installResumeHook();
  return true;
}

// The fallback, adopted. The server numbered its components after the
// children it tried first, so their keys are not checked.
function adoptLeniently(content) {
  session.lenient = true;
  try {
    return createRoot((dispose) => {
      adopt(content);
      return dispose;
    });
  } finally {
    session.lenient = false;
  }
}

/**
 * <ErrorBoundary>, hydrated. Its arm is the one its error signal names once
 * the walk is over; each later change of the signal (an error, reset())
 * builds the arm it names in the region, in a root of its own under the
 * boundary's owner.
 */
function hydrateErrorBoundary(vnode) {
  const { errorState, reset, handleError } = vnode.props;
  const children = vnode.children || [];
  const contentFor = (error) => {
    if (!error) return children;
    const fallback = vnode.props.fallback;
    return typeof fallback === 'function' ? _toFunctionComponent(fallback)({ error, reset }) : fallback;
  };
  const c = cur;
  const parent = c.p;
  const owner = getOwner();
  pendingKey = null;
  const at = boundaryAt(c);
  const close = boundaryClose(at);
  /** @type {any} */
  let startComment = at;
  /** @type {any} */
  let endComment = close;
  /** @type {(() => void) | null} */
  let arm = null;
  let armAfterWalk = untrack(errorState);
  // Whether the region holds the arm `armAfterWalk` names when the walk ends.
  let regionHoldsArm = true;

  // The children, built on the client; the signal says whether they rendered.
  const buildChildren = () => clientBuild(() => createRoot((dispose) => {
    getOwner()._onError = handleError;
    const nodes = [];
    const at = cur;
    const depth = outer.length;
    try {
      for (const child of children) {
        const node = /** @type {Function} */ (vnodeRenderer)(child, parent);
        if (node) nodes.push(node);
      }
    } catch (error) {
      cur = at;
      outer.length = depth;
      handleError(error);
    }
    return { dispose, nodes };
  }));

  const adoptFallback = () => {
    arm = adoptLeniently(contentFor(armAfterWalk || true));
  };

  // <!--b-->: the children hydrate against what the server rendered.
  const adoptChildren = (bracketed) => {
    const dispose = createRoot((dispose) => {
      getOwner()._onError = handleError;
      // A throw from the children's own JSX (not a component's, which
      // adoptComponent takes) may leave the cursor in an element it entered.
      const at = cur;
      const depth = outer.length;
      try {
        adoptEach(children);
      } catch (error) {
        cur = at;
        outer.length = depth;
        handleError(error);
      }
      return dispose;
    });
    armAfterWalk = untrack(errorState);
    if (armAfterWalk) {
      // A child threw on the client: the effect below renders the fallback
      // into the region in its place.
      dispose();
      regionHoldsArm = false;
      if (bracketed) {
        cur.n = cur.e;
        cur.o = 0;
        cur.x = false;
      }
    } else {
      arm = dispose;
    }
  };

  // <!--b!-->: children that render on the client replace the server's
  // fallback; children that throw there too keep it.
  const childrenOrFallback = () => {
    const built = buildChildren();
    armAfterWalk = untrack(errorState);
    if (armAfterWalk) {
      built.dispose();
      adoptFallback();
      return;
    }
    for (let n = cur.n; n !== null && n !== cur.e;) {
      const following = n.nextSibling;
      n.remove();
      n = following;
    }
    cur.n = cur.e;
    cur.o = 0;
    cur.x = false;
    for (const node of built.nodes) parent.insertBefore(node, cur.e);
    arm = built.dispose;
  };

  if (close === null) {
    splitHere(c);
    startComment = parent.insertBefore(document.createComment(BOUNDARY_OPEN), c.n);
    adoptChildren(false);
    splitHere(c);
    endComment = parent.insertBefore(document.createComment(BOUNDARY_CLOSE), c.n);
    watch();
    return;
  }
  if (awaitStream(at, close, adoptFallback, (walk) => {
    if (arm !== null) arm();
    arm = null;
    armAfterWalk = untrack(errorState);
    walk(() => {
      if (startComment.data === BOUNDARY_FALLBACK) childrenOrFallback();
      else adoptChildren(true);
    });
    watch();
  })) return;
  const caught = _caughtError(owner);
  if (caught !== undefined) {
    // The server's boundary showed its fallback for a value that failed,
    // which the children would adopt as failed: they are not tried. Its
    // fallback is kept, or, where the shell had already sent the children's
    // start (a streamed <Suspense> inside), built in their place.
    handleError(caught);
    armAfterWalk = untrack(errorState);
    within(at, close, at.data === BOUNDARY_FALLBACK ? adoptFallback : () => {
      regionHoldsArm = false;
      cur.n = cur.e;
      cur.o = 0;
      cur.x = false;
    });
    watch();
    return;
  }
  within(at, close, at.data === BOUNDARY_FALLBACK ? childrenOrFallback : () => adoptChildren(true));
  watch();

  function watch() {
    let claimedFromServer = true;
    effect(() => {
      const current = errorState();
      if (claimedFromServer) {
        claimedFromServer = false;
        if (regionHoldsArm && current === armAfterWalk) return;
      }
      const host = startComment.parentNode;
      if (!host) return;
      untrack(() => {
        if (arm !== null) arm();
        while (startComment.nextSibling && startComment.nextSibling !== endComment) host.removeChild(startComment.nextSibling);
        arm = runWithOwner(owner, () => createRoot((dispose) => {
          if (!current) getOwner()._onError = handleError;
          // Built, never claimed: the walk may still be under way.
          const content = clientBuild(contentFor, current);
          const vnodes = Array.isArray(content) ? content : [content];
          const depth = outer.length;
          try {
            for (const v of vnodes) {
              const node = clientBuild(/** @type {Function} */ (vnodeRenderer), v, host);
              if (node && endComment.parentNode) endComment.parentNode.insertBefore(node, endComment);
            }
          } catch (error) {
            // clientBuild put the cursor back; what the throw left entered is dropped.
            outer.length = depth;
            if (current) throw error;
            handleError(error);
          }
          return dispose;
        }));
      });
    });
  }
}

/**
 * <Suspense>, hydrated. Its boundary record (components.js) counts what the
 * children wait for, holds their onMount and useEffect until it reveals them,
 * and calls `show` and `conceal`, which this sets as mountSuspense does: the
 * children stay mounted, in the region or out of the document in `holder`
 * while the fallback stands in.
 *
 * Children the server rendered are adopted in place under the record, and
 * revealed when the walk is over: an async value read under them is the
 * server's, and a binding waiting on one the server did not send keeps the
 * server's content until it lands. Children the server did not render (it
 * showed the fallback), and children with a component that suspends while it
 * hydrates (code that has not loaded on the client: a lazy() chunk), are
 * built on the client into `holder`, and shown once nothing they wait for is
 * pending. In the first case the server's fallback is adopted meanwhile; in
 * the second, the walk's claims are dropped and the fallback is built.
 */
function hydrateSuspense(vnode) {
  const b = vnode.props.boundary;
  const children = vnode.children || [];
  const c = cur;
  const parent = c.p;
  const owner = getOwner();
  // The hydrate() call this walk belongs to, for the walk of the children
  // that reveals them later (settle): a boundary the stream fills in after
  // the page hydrated settles once that walk is over, outside any session.
  const { root, onError, ownerRoot } = session;
  pendingKey = null;
  const at = boundaryAt(c);
  const close = boundaryClose(at);
  /** @type {any} */
  let start = at;
  /** @type {any} */
  let end = close;
  const holder = document.createDocumentFragment();
  // Whether the region shows the fallback, and the root that holds it (none
  // for the server's fallback before it is adopted).
  let fallbackShown = false;
  /** @type {(() => void) | null} */
  let fallbackArm = null;
  /** @type {(() => void) | null} */
  let childrenArm = null;

  const clear = () => {
    for (let n = start.nextSibling; n !== null && n !== end; n = start.nextSibling) n.remove();
  };
  const buildFallback = () => {
    fallbackShown = true;
    const content = clientBuild(() => b.fallback);
    fallbackArm = runWithOwner(owner, () => createRoot((dispose) => {
      for (const v of Array.isArray(content) ? content : [content]) {
        const node = clientBuild(/** @type {Function} */ (vnodeRenderer), v, end.parentNode);
        if (node) end.parentNode.insertBefore(node, end);
      }
      return dispose;
    }));
  };
  b.show = () => {
    if (fallbackShown) {
      fallbackShown = false;
      if (fallbackArm !== null) fallbackArm();
      fallbackArm = null;
      clear();
    }
    end.parentNode.insertBefore(holder, end);
  };
  b.conceal = () => {
    for (let n = start.nextSibling; n !== null && n !== end; n = start.nextSibling) holder.appendChild(n);
    buildFallback();
  };

  // The children, built on the client into `holder`; shown at once when
  // nothing they read waits.
  const build = () => {
    childrenArm = runWithOwner(owner, () => clientBuild(() => createRoot((dispose) => {
      b.attach(getOwner(), false);
      for (const child of children) {
        const node = /** @type {Function} */ (vnodeRenderer)(child, parent);
        if (node) holder.appendChild(node);
      }
      return dispose;
    })));
    b.check();
  };

  const adoptFallback = () => {
    fallbackShown = true;
    fallbackArm = adoptLeniently(b.fallback);
  };

  // The children the server rendered, adopted in place.
  const adoptChildren = (bracketed) => {
    session.dropping.push(b);
    try {
      childrenArm = createRoot((dispose) => {
        b.attach(getOwner(), true);
        adoptEach(children);
        return dispose;
      });
    } finally {
      session.dropping.pop();
    }
    b.walked();
    if (!b.revealed && bracketed) {
      cur.n = cur.e;
      cur.o = 0;
      cur.x = false;
    }
  };

  // The server's fallback stands: the children are built first, and the
  // fallback is adopted while they wait.
  const childrenOrFallback = () => {
    fallbackShown = true;
    build();
    if (b.revealed) {
      cur.n = cur.e;
      cur.o = 0;
      cur.x = false;
    } else {
      adoptFallback();
    }
  };

  // After a walk of the children: a component that suspended there (code
  // that has not loaded on the client: a lazy() chunk) drops it, and the
  // server's content stays up, as the walk left it, until what the component
  // waits for has landed: the boundary's reveal then walks it again.
  const settle = () => {
    if (b.revealed || fallbackShown) return;
    if (childrenArm !== null) childrenArm();
    childrenArm = null;
    const show = b.show;
    const walk = newSession(root, onError, ownerRoot);
    b.show = () => {
      b.show = show;
      if (start.parentNode === null || (owner !== null && _isDisposed(owner))) return;
      runWithOwner(owner, () => resumeIn(walk, start, end, () => adoptChildren(true)));
    };
  };

  if (close === null) {
    splitHere(c);
    start = parent.insertBefore(document.createComment(BOUNDARY_OPEN), c.n);
    if (showsFallback(c, b)) {
      end = parent.insertBefore(document.createComment(BOUNDARY_CLOSE), /** @type {Node} */ (next(c)).nextSibling);
      within(start, end, childrenOrFallback);
    } else {
      // The children are adopted before the region they end has an end: what
      // they reveal or conceal while they are adopted waits for it.
      const { show, conceal } = b;
      let held = /** @type {(() => void) | null} */ (null);
      b.show = () => { held = show; };
      b.conceal = () => { held = conceal; };
      adoptChildren(false);
      splitHere(c);
      end = parent.insertBefore(document.createComment(BOUNDARY_CLOSE), c.n);
      b.show = show;
      b.conceal = conceal;
      if (held !== null) held();
      settle();
    }
    return;
  }
  if (awaitStream(at, close, adoptFallback, (walk) => {
    if (start.data === BOUNDARY_FALLBACK) {
      // The boundary failed on the server: its fallback stays up until the
      // children built here have rendered.
      build();
      return;
    }
    // The swap replaced the fallback with the content.
    if (fallbackArm !== null) fallbackArm();
    fallbackArm = null;
    fallbackShown = false;
    walk(() => adoptChildren(true));
    settle();
  })) return;
  within(at, close, at.data === BOUNDARY_FALLBACK ? childrenOrFallback : () => adoptChildren(true));
  settle();
}

// Whether the fallback a markerless <Suspense> would show is what the cursor
// stands on: the same tag, attributes and text.
function showsFallback(c, b) {
  const s = next(c);
  if (s === null || s.nodeType !== 1) return false;
  const built = clientBuild(() => createRoot((dispose) => {
    const fallback = b.fallback;
    if (fallback == null) return null;
    const node = typeof fallback === 'function' ? fallback() : fallback;
    const out = _isDomNode(node) ? node : /** @type {Function} */ (vnodeRenderer)(node, c.p);
    dispose();
    return out;
  }));
  return built != null && built.nodeType === 1 && built.isEqualNode(s);
}

// The `<!--pl-ID-->` comment closing a streaming boundary's fallback.
function commentAfter(placeholder, data) {
  for (let n = placeholder.nextSibling; n !== null; n = n.nextSibling) {
    if (n.nodeType === 8 && n.data === data) return n;
  }
  return null;
}

// Boundaries waiting for streamed content, by boundary id.
/** @type {Map<string, () => void>} */
const waiting = new Map();

// Hydrate the region between `start` and `end` in a walk of its own: a
// boundary whose content arrived after the page hydrated, reported to the
// hook of the hydrate() call it belongs to.
function resumeIn(walk, start, end, fn) {
  const saved = { cur, depth: outer.length, session, pendingKey };
  session = walk;
  batch(() => {
    cur = { p: start.parentNode, n: start.nextSibling, o: 0, x: false, e: end, h: true, t: null };
    pendingKey = null;
    try {
      fn();
      finish(cur);
    } finally {
      cur = saved.cur;
      outer.length = saved.depth;
      session = saved.session;
      pendingKey = saved.pendingKey;
      if (saved.depth === 0) releaseCursors();
    }
    walkDone(walk);
  });
}

/**
 * A streamed boundary's content arrived (or it failed): hydrate it now. The
 * stream's swap script calls this through `self._$W.h` once a page that
 * hydrated while the boundary was waiting has installed it, and
 * applyStreamedBoundaries() calls it for the boundaries it swaps.
 */
export function _resumeBoundary(id) {
  const resume = waiting.get(id);
  if (resume !== undefined) resume();
}

// Every tier of what-core the page loaded (each holds a copy of this module)
// waits for its own boundaries: the stream's script calls each of them.
function installResumeHook() {
  const W = /** @type {any} */ (globalThis)._$W || (/** @type {any} */ (globalThis)._$W = {});
  if (W.hs === undefined) {
    W.hs = new Set();
    W.h = (id) => { for (const resume of W.hs) resume(id); };
  }
  W.hs.add(_resumeBoundary);
}

// --- Compiled JSX built for hydration ---
//
// what-compiler's `hydratable` option compiles templates to the helpers below
// instead of cloning and walking each template with firstChild/nextSibling
// paths: the server's DOM holds what the client's holes render between the
// template's nodes, so a path computed from the template cannot reach them.
// An element's code takes its nodes in document order instead, through a
// cursor (one per entered element):
//
//   const el = _$claim(tmpl, 1);    // the template's root; 1: enter it
//   _$skip(1);                      // a static child (here, text)
//   const li = _$next(0, 1);        // the next child with bindings, entered
//   _$hole(li, () => label(), 3);   // a dynamic child, and where it goes
//   _$exit(); _$exit();
//
// While hydrating, each step claims the server's counterpart of the
// template's node: the cursor walks the template and the server's DOM in step
// (the server's text runs read across, the holes adopt what they render), and
// a node that does not match is reported and replaced by the template's own.
// Outside a hydration the same calls clone the template and step through the
// clone, so a hydratable build renders on the client too. A hole's flag says
// where a client render inserts: 0 before the next node, 1 before the `<!>`
// the template has for it, 2 at the end, 3 as the element's only content.

/** The compiler's template for hydratable output: _$template, plus the parsed root for claims. */
export function _$htemplate(html, flag) {
  keepCursor = keepingCursor;
  /** @type {Node | null} */
  let node = null;
  const root = () => (node === null ? (node = parseTemplate(html, flag === 2)) : node);
  const clone = () => root().cloneNode(true);
  clone.root = root;
  return clone;
}

// The cursors compiled code enters, one per depth and reused: at a depth only
// one is in use at a time, and template code enters and leaves an element for
// every template it runs.
const entered = [];

// Once the outermost walk is over, the pooled cursors let go of the nodes
// they last stood on.
function releaseCursors() {
  for (let i = 0; i < entered.length; i++) {
    const c = entered[i];
    if (c !== undefined) {
      c.p = null;
      c.n = null;
      c.e = null;
      c.t = null;
    }
  }
}

function enterNode(el, t) {
  outer.push(cur);
  const depth = outer.length;
  let c = entered[depth];
  if (c === undefined) entered[depth] = c = { p: null, n: null, o: 0, x: false, e: null, h: false, t: null };
  c.p = el;
  c.n = el.firstChild;
  c.o = 0;
  c.x = false;
  c.e = null;
  c.h = t !== undefined;
  c.t = t === undefined ? null : t;
  cur = c;
}

/** A template's root: the server's element while hydrating, a clone otherwise. `flags` 1: enter it; 2: a binding writes its content. `owned`: the attributes its bindings write (keepTemplateAttrs). */
export function _$claim(tmpl, flags, owned) {
  const c = cur;
  const t = c === null || !c.h ? null : tmpl.root();
  if (t === null || (headDepth > 0 && HEAD_TAGS.has(t.localName) && next(c)?.localName !== t.localName)) {
    const el = tmpl();
    if (flags & 1) enterNode(el, undefined);
    return el;
  }
  const el = takeElement(c, t.localName);
  if (el === null) {
    const built = recover(c, tmpl(), describe(t));
    if (flags & 1) enterNode(built, undefined);
    return built;
  }
  claimNode(el, t, flags, owned);
  return el;
}

// The server's counterpart of the template node the cursor stands on, which
// is static: text read, an element claimed (its subtree is the template's),
// a `<!>` placeholder passed (a region's closing marker stands in for it).
function stepStatic(c) {
  const t = c.t;
  c.t = t.nextSibling;
  if (t.nodeType === 3) claimText(t.data);
  else if (t.nodeType === 1) claimStatic(c, t);
}

function claimStatic(c, t) {
  const el = takeElement(c, t.localName);
  if (el === null) return recover(c, t.cloneNode(true), describe(t));
  claimNode(el, t, 0);
  return el;
}

// The server's element claimed for template node `t`, entered (`flags` 1)
// for the code that follows or else claimed with its subtree, which is all
// the template's: adopted whole when the server wrote exactly the template's
// node (isEqualNode, which does not see shadow roots: hasShadowRoot), and
// otherwise claimed node by node, so each difference is reported and
// replaced. An element the template leaves empty keeps what the server put in
// it only when a binding writes its content (`flags` 2: innerHTML); anything
// else in it is left over, apart from an empty <textarea>'s text: that is its
// default, which showed the server's value and which its props write again
// (dom.js Form fields), and a <noscript>'s: the compiler leaves its content
// out of a client template, and the browser keeps what the server wrote
// there as text. `owned`: the attributes its bindings write
// (keepTemplateAttrs).
function claimNode(el, t, flags, owned) {
  if (__DEV__) watchAttrs(el, templateWants(t, owned));
  if (flags & 1) {
    keepTemplateAttrs(el, t, owned);
    enterNode(el, t.firstChild);
  } else if (!el.isEqualNode(t) || hasShadowRoot(el)) {
    keepTemplateAttrs(el, t, owned);
    if (t.localName === 'noscript') return;
    if (t.firstChild === null && t.localName === 'textarea') {
      /** @type {HTMLTextAreaElement} */ (el).defaultValue = '';
    } else if (t.firstChild !== null || (el.firstChild !== null && (flags & 2) === 0)) {
      enterNode(el, t.firstChild);
      _$exit();
    }
  }
}

// Whether an element below `el` hosts a shadow root (`el`'s own was checked
// when it was taken).
function hasShadowRoot(el) {
  for (let child = el.firstElementChild; child !== null; child = child.nextElementSibling) {
    if (child.shadowRoot != null || hasShadowRoot(child)) return true;
  }
  return false;
}

/** Step over `k` static children. */
export function _$skip(k) {
  const c = cur;
  if (c.h) {
    while (k-- > 0) stepStatic(c);
    return;
  }
  let n = c.n;
  while (k-- > 0) n = n.nextSibling;
  c.n = n;
}

/** The next child after `k` static ones: an element with bindings. `flags` 1: enter it; 2: a binding writes its content. `owned`: the attributes its bindings write (keepTemplateAttrs). */
export function _$next(k, flags, owned) {
  const c = cur;
  if (c.h) {
    while (k-- > 0) stepStatic(c);
    const t = c.t;
    c.t = t.nextSibling;
    const el = takeElement(c, t.localName);
    if (el === null) {
      const built = recover(c, t.cloneNode(true), describe(t));
      if (flags & 1) enterNode(built, undefined);
      return built;
    }
    claimNode(el, t, flags, owned);
    return el;
  }
  let n = c.n;
  while (k-- > 0) n = n.nextSibling;
  c.n = n.nextSibling;
  if (flags & 1) enterNode(n, undefined);
  return n;
}

// Hydratable output in a client-built template uses the current node as
// its insertion marker. An owned marker also advances the template cursor.
function clientHoleMarker(c, flag) {
  if (flag === 2) return null;
  if (flag === 3) return undefined;
  const marker = c.n;
  if (flag === 1) c.n = marker.nextSibling;
  return marker;
}

/** A dynamic child of `parent`: adopted while hydrating, inserted where `flag` says otherwise. */
export function _$hole(parent, value, flag, devName) {
  const c = cur;
  if (c.h) {
    if (typeof value === 'function' && !value._lazyChildren && !value._mapArray) adoptRegion(value, devName);
    else adopt(value);
    if (flag === 1) c.t = c.t.nextSibling;
    return;
  }
  const marker = clientHoleMarker(c, flag);
  insert(parent, value, marker, devName);
}

// --- Plain fields of a keyed row's item ---
//
// A keyed row's text that reads a plain field of the row's item (`{row.label}`
// in a keyed .map(), what-compiler's lowering) is a text node of its own,
// which the row's item cell rewrites when the row is handed a new item
// (reactive.js _setRowItem): no effect, region or markers per field. The
// server writes such a field as plain text when it is text (a string, a
// number; null, undefined and booleans render nothing), and the walk claims
// that text node. A value that is not text (a vnode, a function, an array) is
// a reactive child read through the cell, as any other read of the item is,
// and a later item whose field is not text has the row built again.

/** _$field for hydratable output: placed where `flag` says (_$hole), the server's text claimed while hydrating. */
export function _$hfield(parent, cell, value, flag, read, elsewhere) {
  const c = cur;
  const text = fieldText(value);
  if (text === null || !c.h) {
    if (c.h) {
      _$hole(parent, () => read(_readRowItem(cell)), flag);
      return;
    }
    const marker = clientHoleMarker(c, flag);
    _$field(parent, cell, value, marker, read, elsewhere);
    return;
  }
  bindField(cell, claimField(c, text), read, writeField, null, text);
  if (flag === 1) c.t = c.t.nextSibling;
}

/** _$plain for hydratable output: placed where `flag` says (_$hole); while hydrating it is the region the server rendered. */
export function _$hplain(parent, read, flag, devName) {
  const c = cur;
  if (c.h) {
    _$hole(parent, read, flag, devName);
    return;
  }
  const marker = clientHoleMarker(c, flag);
  _$plain(parent, read, marker, devName);
}

// The server's text for a field: its text node, or its part of text the
// parser merged it with (claimOwnText), which becomes a node of its own when the
// field is first written; the client's text in its place where it differs,
// and a node of its own where the server wrote none.
function claimField(c, text) {
  pendingKey = null;
  const want = text.indexOf('\r') >= 0 ? text.replace(/\r\n?/g, '\n') : text;
  const own = want === '' ? null : claimOwnText(c, want);
  if (own !== null) return own;
  splitHere(c);
  // An empty field's node goes where the walk stands, before the server's
  // text the next claim reads (x: replaceText, adoptRegion).
  const n = c.x ? c.n : next(c);
  if (want !== '' && n !== null && n.nodeType === 3 && !frozen()) return /** @type {Text} */ (replaceText(c, text));
  const node = document.createTextNode(text);
  if (want === '') c.p.insertBefore(node, c.n);
  else recover(c, node, JSON.stringify(short(text)), n === null ? 'missing' : 'text');
  return node;
}

// --- Parts of merged text ---
// The server writes a plain value as text with no markers, so the parser
// merges it with the text around it (`Card 1 of 3` is one text node). A field
// or a region whose text lies inside such a node claims its part of it in
// place: `{ n: node, a: offset, t: text, r: null }`, listed on the node
// (`$p`), with no node split off until the value is first written (partNode),
// so a value that never changes adds no node at all. A part answers as the
// element a field that is its element's only content holds does (fieldNode):
// `nodeType` 1, and its first child the node it becomes. The walk only splits
// text at the cursor, after every part already claimed, so a node keeps the
// text before the cursor and each part's offset into it.

/** The server's text at the cursor when it is `text` (not empty): its text node when that is all the node holds, else `text`'s part of it; the cursor moved past it. Null when the server's text there is not `text`. */
function claimOwnText(c, text) {
  if (c.x) dropDiffering(c, text);
  const n = next(c);
  const at = c.o;
  if (n === null || n.nodeType !== 3) return null;
  const data = n.data;
  if (at === 0 && data === text) {
    c.n = n.nextSibling;
    return n;
  }
  if (!data.startsWith(text, at)) return null;
  const part = { n, a: at, t: text, r: null, nodeType: 1, get firstChild() { return partNode(this); } };
  (n.$p ??= []).push(part);
  if ((c.o = at + text.length) === data.length) {
    c.n = n.nextSibling;
    c.o = 0;
  }
  return part;
}

// The node of its own a part becomes. Every part of its text node is split
// off at once, the last first, so each earlier part's offset still holds;
// the list also holds the parts of a node split off it (adoptRegion), which
// name that node. A part whose text is no longer there (something other than
// What changed the node) writes a node of its own, which is not in the
// document.
function partNode(part) {
  if (part.r === null) {
    const node = part.n;
    const parts = node.$p;
    node.$p = undefined;
    for (let k = parts.length - 1; k >= 0; k--) {
      const p = parts[k];
      if (p.n !== node) continue;
      const end = p.a + p.t.length;
      if (!node.data.startsWith(p.t, p.a)) p.r = document.createTextNode(p.t);
      else {
        if (end < node.data.length) node.splitText(end);
        p.r = p.a > 0 ? node.splitText(p.a) : node;
      }
    }
  }
  return part.r;
}

/** Leave the entered element: while hydrating, its remaining static children are claimed and leftovers removed. */
export function _$exit() {
  const c = cur;
  if (c.h) {
    while (c.t !== null) stepStatic(c);
    // At the element's end, there is nothing left over.
    if (c.n !== c.e || c.o > 0 || c.x) finish(c);
  }
  cur = outer.pop();
}

/** _$createComponent for hydratable output: while hydrating, the component adopts the server's nodes and the nodes come back as an array. `site` is the number what-compiler gave the JSX (hydration-data.js _assignOwnerPath). */
export function _$hcreateComponent(Component, props, children, site, devLoc) {
  return _$hcreateFn(typeof Component === 'string' ? claimedTag(Component) : asComponent(Component), props, children, site, devLoc);
}

// A tag held in a binding, in hydratable output: while hydrating, the
// server's element where the walk stands, claimed as compiled
// `<a {...props}>{props.children}</a>` claims its own (the attributes the
// props do not write go, its children are adopted); anything else is built
// as tagComponent builds it.
export function claimedTag(tag) {
  const build = tagComponent(tag);
  return (props) => {
    const c = cur;
    if (c === null || !c.h) return build(props);
    const fresh = tagElement(tag);
    let el = takeElement(c, tag);
    if (el === null) enterNode(el = recover(c, fresh, `<${tag}>`), undefined);
    else {
      keepTemplateAttrs(el, fresh);
      enterNode(el, null);
    }
    _selectsFor(el);
    spread(FIELD_TAGS.has(el.localName) ? _$controlled(el) : el, props);
    _$hole(el, _place(props, 'children', 1), 3);
    _$exit();
    return el;
  };
}

/** _$hcreateComponent for a module whose every component is a plain function (_$createLazyFn). */
export function _$hcreateFn(Component, props, children, site, devLoc) {
  const c = cur;
  if (c === null || !c.h) {
    // Hydratable output enters its elements through the cursor on the
    // client too: a throw between a claim and its exit that an error
    // boundary takes leaves the cursor in that element.
    const depth = outer.length;
    try {
      return _$createLazyFn(Component, props, children, devLoc);
    } finally {
      cur = c;
      outer.length = depth;
    }
  }
  const merged = ownProps(props);
  return adoptComponent(Component, merged, lazyProps(Component, merged, props, children), site, devLoc);
}

/**
 * A compiled array whose members claim the server's nodes in document order
 * as `build` creates them: an element or a component claims when it is
 * created, and `_$member` adopts each other member where it stands. While
 * hydrating it is built between the server's array markers, and placing it
 * afterwards adopts nothing again. `nested` 1: a member of an array other
 * code builds (a row a `.map()` callback returns), whose markers come first,
 * so the walk steps over them all. 2: a component's children, which have
 * markers of their own only where their placement is the whole value of a
 * component or a reactive child (dom.js _place).
 */
export function _$members(build, nested) {
  const c = cur;
  if (c === null || !c.h) return build();
  const at = nested === 2 ? (_takeFlat() ? null : nextOwn(c)) : nested === 1 ? null : nextOwn(c);
  const close = isMarker(at, ARRAY_OPEN) ? closeOf(at, ARRAY_CLOSE) : null;
  /** @type {any} */
  let value;
  if (close !== null) within(at, close, (fn) => { value = fn(); }, build);
  else value = build();
  session.built.add(value);
  return value;
}

/** A `_$members` member that is not an element or a component (text, a reactive child, a list, a value): while hydrating, adopted here, as member `index`. */
export function _$member(value, index) {
  const c = cur;
  if (c !== null && c.h) adoptRow(null, index, adopt, value);
  return value;
}

// While <Head> builds its compiled children (head.js), a <title>, <meta> or
// <link> among them goes to document.head, never where Head stands, and the
// server wrote none there: one the walk does not stand on is built on the
// client and claims nothing (_$claim). Head's other children claim the
// server's nodes where they render.
let headDepth = 0;
const HEAD_TAGS = /* @__PURE__ */ new Set(['title', 'meta', 'link']);

/** @internal <Head>'s compiled children, built where the walk stands, their head tags built on the client. */
export function _headChildren(children) {
  headDepth++;
  try {
    return children();
  } finally {
    headDepth--;
  }
}

/**
 * JSX built before the walk reaches the place it renders in (assigned to a
 * variable, passed as a prop other than children): built on the client while
 * hydrating, and it takes the place of the server's copy where it is placed.
 */
export function _$outside(build) {
  const c = cur;
  if (c === null || !c.h) return build();
  const value = clientBuild(build);
  builtOutside(value);
  return value;
}

function builtOutside(value) {
  if (value === null || typeof value !== 'object') return;
  session.prebuilt.add(value);
  if (Array.isArray(value)) for (const v of value) builtOutside(v);
}
