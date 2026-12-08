// What Framework - Server: the streaming renderer.
//
// Out of order. The shell (everything outside a <Suspense> that is still
// waiting) goes out in one chunk as soon as it is rendered, with each waiting
// boundary's fallback in place. Every boundary then follows on its own as soon
// as its data is ready:
//
//   shell      ...<template id="pl-ID"></template>FALLBACK<!--pl-ID-->...
//   later      <script type="application/json" data-what-data>DATA</script>
//              <template id="ID">CONTENT</template>
//              <script nonce="N">_$W.s("ID")</script>
//
// DATA is the hydration data channel (what-core hydration-data.js): the
// resources that settled since the last chunk, sent before the swap so the
// client has them when the content appears. _$W.s is defined once, in the
// first boundary's script; it replaces the placeholder and the fallback with
// the template's content. A boundary nested in another one is sent after its
// parent, so its placeholder is always live when its swap runs. With noScripts
// the swap scripts are left out and what-core's applyStreamedBoundaries() does
// the same work from the client entry.
//
// Ids are `${idPrefix}${random}-${n}`: the random part is fresh for every
// stream, so markup on the page (a heading slug, a user's profile anchor) can
// never name a boundary. The swap does not trust ids alone either: the content
// is the <template> right before the running script, and the placeholder is
// looked up as a <template> with that id (an attribute selector: engines may
// answer `tag#id` from the first element with the id), so an element of any
// other kind carrying it is never touched. Ids hold only letters, digits, '_'
// and '-', so they go into a selector as they are.
//
// The output is hydratable (compiled.js has the protocol): components carry
// their owner path as data-hk, and reactive children, the arrays they return
// and boundaries are bracketed by comment markers. A boundary still waiting is
// <!--b--><template id="pl-ID"></template>FALLBACK<!--pl-ID--><!--/b-->, and
// its swap leaves <!--b-->CONTENT<!--/b-->.
//
// A boundary that could not be rendered sends its `failed` record and
// `_$W.s("ID", 1)`, which removes the placeholder and the end marker and turns
// <!--b--> into <!--b!-->, leaving the fallback standing alone exactly as if
// the server had rendered the fallback: the client hydrates it as one and
// renders the boundary itself. Either way the swap then calls `_$W.h(ID)` when
// the client has installed it, so a page that hydrated while the boundary was
// waiting hydrates the boundary now (what-core render.js).
// <Head> tags a boundary sets after the shell (and its <head>) went out travel
// with that boundary and are applied to document.head by _$W.t, or by
// applyStreamedBoundaries() with noScripts.
//
// The renderer is an explicit work stack. Everything a synchronous slice
// produces is appended to the buffer of the segment it belongs to (the shell
// or one boundary), and a segment becomes one chunk when it is complete. When
// a node has to wait (an async component, a suspended resource) inside a
// <Suspense>, the rest of that boundary's work is moved to a segment of its
// own and the shell carries on; outside any <Suspense>, the render waits in
// place.
//
// The same engine renders the buffered forms (renderToStringAsync,
// renderDocument): nothing is written, and once every boundary has settled the
// segments are stitched back together with each boundary's content in place of
// its fallback, so a buffered page and a streamed one are the same tree
// rendered by the same rules.
//
// Component frames are owners under the render's root, and a frame is never
// left current across an await. Each frame is created with an explicit parent
// and is current only for the synchronous call that needs it (the component
// body, a reactive child), so concurrent streams cannot read each other's
// context and leave no frame current behind them. An async component's code
// after an `await` finds its own frame through the async context (what-core's
// _runComponentAsync), never another stream's.
//
// A render ends exactly once (finished, failed or aborted), and ending it
// releases its context: the listener on the caller's signal is removed and the
// reactive root that owns every effect and computed its components created is
// disposed (see context.js).

import {
  _beginComponentSSR,
  _endComponentSSR,
  _runInComponentSSR,
  _runComponentAsync,
  _mapArrayToArray,
  _assignOwnerPath,
  _ownerCounter,
  _enterRow,
  _leaveRow,
  _tracksRows,
  runWithServerContext,
  __flushOutsideServerContext,
  isVNode,
  _signalKeyed,
  _thrownMessage,
  _errorSource,
  _errorFromRecord,
  __DEV__,
} from 'what-core/internal';
import { childNamespace, stripAndCollapse } from 'what-core/internal/markup-rules';
import { createRenderContext, ensureServerRuntime, resourcePayload, errorRecord } from './context.js';
import { getIslandStoresSnapshot } from './islands.js';
import { serializeState } from './serialize.js';
import {
  TAG_BOUNDARY,
  TAG_SKIPPED,
  TAG_VOID,
  tagInfo,
  startTag,
  VOID_ELEMENTS,
  _componentProps,
  _boundaryFallback,
  _isDevMode,
  _exposesErrorDetails,
  _resolveInnerHTML,
  _claimThrow,
  _isNavigationSignal,
  _rawText,
  _isTextContent,
  _afterOpen,
  _plainText,
  renderAttrs,
  _field,
  _selectScope,
  _optionSelected,
  _optionValue,
  _optionProps,
  ElementParts,
  escapeHtml,
  arrayKeys,
} from './html.js';
import {
  ARRAY_CLOSE,
  ARRAY_OPEN,
  BOUNDARY_CLOSE,
  BOUNDARY_FALLBACK,
  BOUNDARY_OPEN,
  REGION_CLOSE,
  REGION_OPEN,
  isHtml,
  placeKey,
} from './compiled.js';

// Same bound as renderToStringAsync's resolve passes.
const MAX_ATTEMPTS = 12;

// Work-stack markers. Vnodes, strings, arrays and functions are pushed as is.
const CLOSE = 1;     // emit fixed markup (a closing tag, a placeholder end)
const END = 2;       // a component's subtree is finished
const SCOPE_END = 3; // a <Suspense> / <ErrorBoundary> subtree is finished
const RETRY = 4;     // re-run a node that suspended
const AWAITED = 5;   // the settled result of an async component
const NS_END = 6;    // an element whose children sit in another namespace is finished
const SELECT_END = 7; // a <select> is finished: back to the select scope it was in
const OPTION_END = 8; // an option whose text is its value is finished: mark it
const ROW = 9;        // a keyed row or a slot begins (what-core hydration-data.js _enterRow)
const ROW_END = 10;   // a keyed row or a slot is finished
const FLOW = 11;      // the rest of compiled markup, after a part the stream rendered (pour)
const FALLBACK = 12;  // evaluate a boundary's fallback outside the scope that caught

// A marker is an instance of this module's own class, never a shape: a child
// can be any value a reactive child returns, JSON included, and a plain
// object reading { $m: 1, html } must render as the text it is, not as markup.
class Mark {
  constructor($m, fields) {
    this.$m = $m;
    if (fields !== undefined) Object.assign(this, fields);
  }
}

// These continuations are put on the stack for every compiled hole and
// component. Construct them directly, without a second object for fields.
class Flow extends Mark {
  constructor(node, at) {
    super(FLOW, undefined);
    this.node = node;
    this.at = at;
  }
}

class ComponentEnd extends Mark {
  constructor(frame, outer) {
    super(END, undefined);
    this.frame = frame;
    this.outer = outer;
  }
}

/** @returns {any} a marker, with the fields its kind carries */
function mark($m, fields) {
  return new Mark($m, fields);
}

// Swap one streamed boundary into place, or with `f` set, drop the placeholder
// of one that failed and keep its fallback. Kept in step with
// applyStreamedBoundaries in what-core's hydration-data.js.
const SWAP_FUNCTION = '(self._$W=self._$W||{}).s=function(i,f){'
  + 'var W=self._$W,d=document,p=d.querySelector(\'template[id="pl-\'+i+\'"]\'),c=d.currentScript,t=c&&c.previousElementSibling,n,e,b;'
  + 'if(!p)return;'
  + 'if(!f&&(!t||t.tagName!=="TEMPLATE"||t.id!==i))return;'
  + 'for(n=p.nextSibling;n&&!(n.nodeType===8&&n.data==="pl-"+i);n=e){e=n.nextSibling;if(!f)n.remove()}'
  + 'b=p.previousSibling;if(f&&b&&b.nodeType===8&&b.data==="b")b.data="b!";'
  + 'if(n)n.remove();if(f)p.remove();else{p.replaceWith(t.content);t.remove()}'
  + 'if(W.h)W.h(i)};';

// Apply <Head> tags a boundary set after the shell: the title, and each meta
// or link, replacing the head element with the same dedup key (head.js). The
// tags are built with setAttribute from data, never parsed as markup. Kept in
// step with applyLateHead in what-core's hydration-data.js.
const HEAD_FUNCTION = '(self._$W=self._$W||{}).t=function(h){'
  + 'var d=document,H=d.head,g=function(l,tag,m){(l||[]).forEach(function(a){'
  + 'var el=d.createElement(tag),k,v,o,w=m(a);'
  + 'for(k in a){v=a[k];if(v==null||v===false)continue;if(k==="httpEquiv")k="http-equiv";'
  + 'if(/^[a-zA-Z_:][a-zA-Z0-9:._-]*$/.test(k)&&!/^on./i.test(k))el.setAttribute(k,String(v))}'
  + 'if(w)for(o=H.firstChild;o;o=o.nextSibling)if(o.nodeType===1&&o.tagName===el.tagName&&w(o)){o.replaceWith(el);return}'
  + 'H.appendChild(el)})};'
  + 'if(h.title!=null)d.title=h.title;'
  + 'if(h.hoisted){var r=d.createRange();r.selectNodeContents(H);H.appendChild(r.createContextualFragment(h.hoisted))}'
  + 'g(h.meta,"meta",function(a){var n=a.name?"name":a.property?"property":a.httpEquiv?"http-equiv":null,'
  + 'v=String(a.name||a.property||a.httpEquiv);'
  + 'return n&&function(o){return o.getAttribute(n)===v}});'
  + 'g(h.link,"link",function(a){return function(o){return o.getAttribute("rel")===String(a.rel)'
  + '&&o.getAttribute("href")===(a.href==null?null:String(a.href))}})};';

const ID_PREFIX = /^[A-Za-z][\w-]*$/;

function isThenable(value) {
  return value != null && typeof value.then === 'function';
}

function inFrame(frame, fn) {
  return frame ? _runInComponentSSR(frame, fn) : fn();
}

// `--` cannot end the comment early: escapeHtml leaves it alone, so it is
// broken up here.
function errorComment(error) {
  if (!_exposesErrorDetails()) return '<!-- SSR Error -->';
  const message = escapeHtml(String((error && error.message) || 'Component error')).replace(/--/g, '- -');
  return `<!-- SSR Error: ${message} -->`;
}

function defaultOnError(error) {
  // A coded error leads with its code, as a diagnostic does: a development
  // message what-core wrote (_thrownMessage) already does.
  if (error != null && typeof error.code === 'string' && error.code.startsWith('ERR_')) {
    const message = String(error.message);
    console.error(message.startsWith(`[what] ${error.code} `) ? message : `${error.code} ${message}`);
  } else console.error('[what-server] Error during streaming SSR:', error);
}

function timeoutError() {
  return Object.assign(
    new Error(`[what-server] A resource was still pending after ${MAX_ATTEMPTS} attempts during streaming SSR.`),
    { code: 'ERR_SSR_SUSPENSE_TIMEOUT' },
  );
}

// A streamed boundary that cannot finish keeps its fallback; the client is
// told to render it.
class BoundaryFailure {
  constructor(error) {
    this.error = error;
  }
}

// --- Segments -------------------------------------------------------------
//
// A segment is the shell (id null) or one streamed boundary. `parent` is the
// segment whose output holds its placeholder: it is sent only after its parent.
// `detached` lists the boundaries whose placeholders sit in this segment's
// buffer, with the offset, so discarding that part of the buffer cancels them.

/**
 * @typedef {object} Segment
 * @property {any} r
 * @property {string | null} id
 * @property {Segment | null} parent
 * @property {any} inheritedBoundary
 * @property {any[]} items
 * @property {any[]} owners
 * @property {string} buf
 * @property {Array<{ suspense: boolean, vnode: any, owner: any, bufStart: number, itemIndex: number, ns: string | null }>} scopes
 * @property {Array<{ segment: Segment, at: number }>} detached
 * @property {Segment[]} waiting
 * @property {boolean} emitted
 * @property {boolean} cancelled
 * @property {unknown} failure
 * @property {string | null} ns      the namespace of the next item (enterNamespace)
 * @property {string | null} baseNs  the namespace the segment's content starts in
 * @property {string | null} key     the hydration key waiting for the next write (compiled.js)
 * @property {any} select      the scope of the select whose options are being placed (html.js Options)
 * @property {any} baseSelect  the select scope the segment's content starts in
 * @property {any} option      the OPTION_END marker of the option collecting its text, or null
 */

/** @returns {Segment} */
function createSegment(r, parent, id, inheritedBoundary, ns, baseNs, select = null) {
  return {
    r,
    id,
    parent,
    inheritedBoundary,
    items: [],
    owners: [],
    buf: '',
    scopes: [],
    detached: [],
    waiting: [],
    emitted: false,
    cancelled: false,
    failure: null,
    ns,
    baseNs,
    key: null,
    select,
    baseSelect: select,
    option: null,
  };
}

// Everything a segment's output gains goes through here, so a component's
// pending hydration key lands on the element its output opens with.
function put(seg, html) {
  if (seg.key !== null && html !== '') {
    html = placeKey(html, seg.key);
    seg.key = null;
  }
  seg.buf += html;
}

function push(seg, node, owner) {
  seg.items.push(node);
  seg.owners.push(owner);
}

// The members of an array or of an element's children, each with a key (a
// keyed list's, or a vnode's) between the markers of a keyed row, and any
// other that can hold a component or a list (takesSlot) between those of its
// slot (a null list, what-core hydration-data.js _enterRow), entered as the
// stream reaches it. A keyed list with no rows still takes its place. Rows
// and slots are entered once keyed rows are tracked (_tracksRows: an app's
// first server action); until then nothing reads them.
function pushChildren(seg, children, owner) {
  const keys = children._keys;
  const slots = _tracksRows();
  /** @type {object | null} */
  let list = null;
  if (slots && keys !== undefined && keys.length === 0) {
    const end = mark(ROW_END, { entered: false, saved: undefined });
    push(seg, end, owner);
    push(seg, mark(ROW, { list: { slot: children._slot }, key: undefined, end }), owner);
  }
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i];
    if (!slots) {
      push(seg, child, owner);
      continue;
    }
    const key = keys !== undefined ? keys[i] : isVNode(child) ? child.key : null;
    const keyed = key != null || keys !== undefined;
    if (!keyed && !takesSlot(child)) {
      push(seg, child, owner);
      continue;
    }
    // One object for the list's members: the first one reached gives it its place.
    if (keyed && list === null) list = { slot: children._slot };
    const end = mark(ROW_END, { entered: false, saved: undefined });
    push(seg, end, owner);
    push(seg, child, owner);
    push(seg, mark(ROW, keyed ? { list, key, end } : { list: null, key: i, end }), owner);
  }
}

/**
 * Whether a member of children the renderers walk can hold a component or a
 * keyed list in the frame rendering it, and so enters its slot (what-core
 * hydration-data.js _enterRow; hydration enters the same, render.js
 * takesSlot): a function or an array, a component (it takes its place in that
 * slot), or an element with a child that is not text. A component compiled
 * JSX renders (ssr-runtime.js ssrComponent) takes its place by its number:
 * the client builds it with the rest of the compiled JSX, in no slot.
 */
export function takesSlot(child) {
  if (typeof child === 'function' || Array.isArray(child)) return true;
  if (!isVNode(child)) return false;
  if (typeof child.tag === 'function') return /** @type {any} */ (child)._site === undefined;
  const kids = child.children;
  if (kids) {
    for (let i = 0; i < kids.length; i++) {
      const kid = kids[i];
      if (typeof kid === 'function' || (typeof kid === 'object' && kid !== null)) return true;
    }
  }
  return false;
}

// The row open in `owner`'s output now, which a row entered later leaves
// behind it: a boundary falling back, or a retry, puts it back.
function openRow(seg, owner) {
  return _enterRow(owner || null, seg.r.ctx, null, undefined);
}

// What a keyed row's end marker undoes, unless the row never began.
function leaveRow(seg, marker, owner) {
  if (!marker.entered) return;
  marker.entered = false;
  _leaveRow(owner || null, seg.r.ctx, marker.saved);
}

// Process work items until the segment is finished (returns null) or has to
// wait outside any <Suspense> (returns the thenable; the blocked item is back
// on the stack).
//
// Work that finishes as it runs does not go through the stack: a component's
// output, and a part of compiled markup that is a reactive child or a
// component, run in place (runInPlace), up to INLINE_DEPTH of them inside one
// another. What one of them leaves to do is on the stack above the
// continuation of what holds it, as the loop would have it.
function runSegment(seg) {
  const { r, items, owners } = seg;
  while (items.length) {
    if (r.aborted || seg.cancelled) return null;
    const node = items.pop();
    const owner = owners.pop();
    let blocker;
    try {
      blocker = step(seg, node, owner);
    } catch (error) {
      if (error instanceof BoundaryFailure) throw error;
      _claimThrow(error);
      handleError(seg, error, node);
      continue;
    }
    if (blocker && !detach(seg, blocker)) return blocker;
  }
  return null;
}

// How many nested runInPlace calls may be under way: deeper work goes on the
// stack, so no tree is too deep to stream.
const INLINE_DEPTH = 64;
let inPlace = 0;

// `node` run now, as the loop runs an item it pops: the thenable it waits
// for, or null. A blocker goes back to the loop, which detaches or waits.
function runInPlace(seg, node, owner) {
  inPlace++;
  try {
    return step(seg, node, owner);
  } catch (error) {
    if (error instanceof BoundaryFailure) throw error;
    _claimThrow(error);
    handleError(seg, error, node);
    return null;
  } finally {
    inPlace--;
  }
}

// Whether what was run in place over `top` (the item now last on the stack)
// left nothing else to do: then `top` comes off the stack, to be done here.
function takeBack(seg, top) {
  const items = seg.items;
  if (items[items.length - 1] !== top) return false;
  items.pop();
  seg.owners.pop();
  return true;
}

function step(seg, node, owner) {
  if (node == null || node === false || node === true) return null;
  const type = typeof node;
  if (type === 'string') {
    put(seg, escapeHtml(node));
    if (seg.option !== null) seg.option.text += node;
    return null;
  }
  if (type === 'number') {
    put(seg, String(node));
    if (seg.option !== null) seg.option.text += node;
    return null;
  }
  if (type === 'function') return stepFunction(seg, node, owner, 0);
  if (Array.isArray(node)) {
    put(seg, ARRAY_OPEN);
    push(seg, mark(CLOSE, { html: ARRAY_CLOSE }), owner);
    pushChildren(seg, node, owner);
    return null;
  }

  if (node instanceof Mark) {
    const marker = /** @type {any} */ (node);
    switch (marker.$m) {
      case CLOSE: put(seg, marker.html); return null;
      case END: componentEnded(seg, marker); return null;
      case SCOPE_END: seg.scopes.pop(); return null;
      case NS_END: seg.ns = marker.ns; return null;
      case SELECT_END: seg.select = marker.outer; return null;
      case OPTION_END: finishOption(seg, marker); return null;
      case ROW:
        marker.end.saved = _enterRow(owner || null, seg.r.ctx, marker.list, marker.key);
        marker.end.entered = true;
        return null;
      case ROW_END: leaveRow(seg, marker, owner); return null;
      case FLOW: return pour(seg, marker.node, marker.at, owner);
      case RETRY: return retry(seg, marker, owner);
      case FALLBACK:
        push(seg, _boundaryFallback(marker.vnode, marker.error), owner);
        return null;
      case AWAITED:
        // Its siblings in a keyed row number in that row, whatever ran while
        // it was awaited.
        _leaveRow(marker.owner || null, seg.r.ctx, marker.row);
        if (marker.failed) throw marker.error;
        push(seg, marker.value, marker.frame);
        return null;
    }
  }

  if (isVNode(node)) return stepVNode(seg, node, owner);

  if (node instanceof ElementParts) return stepElement(seg, node.tag, node.props, node.children, owner);

  // Compiled JSX (ssr-runtime.js, compiled.js): finished markup, or markup and
  // between it the thunks, vnodes and attributes rendered here in document
  // order, as the same children of an h() tree would be.
  if (isHtml(node)) {
    if (typeof node.edge === 'function') {
      node.edge(owner || null, seg.r.ctx);
      return null;
    }
    if (typeof node.pour === 'function') return pour(seg, node, 0, owner);
    const parts = node.parts(seg.ns);
    if (typeof parts === 'string') {
      put(seg, parts);
      return null;
    }
    enterNamespace(seg, node.childNs(seg.ns), owner);
    for (let i = parts.length - 1; i >= 0; i--) {
      const part = parts[i];
      push(seg, typeof part === 'string' ? mark(CLOSE, { html: part }) : part, owner);
    }
    return null;
  }

  put(seg, _plainText(node));
  if (seg.option !== null) seg.option.text += String(node);
  return null;
}

function stepVNode(seg, node, owner) {
  // A key that is a signal: the reactive child the client builds the vnode
  // in (what-core render.js _signalKeyed).
  if (typeof node.key === 'function') return stepFunction(seg, _signalKeyed(node), owner, 0);
  const tag = node.tag;
  if (typeof tag === 'function') return stepComponent(seg, node, owner, 0);

  // Throws for a name no element may have.
  const info = tagInfo(tag, node);
  if (info.kind === TAG_SKIPPED) return null;

  // A boundary's work items: its closing marker, SCOPE_END, then its children.
  // bufStart is where its content starts, right after <!--b-->.
  if (info.kind === TAG_BOUNDARY) {
    put(seg, BOUNDARY_OPEN);
    seg.scopes.push({
      suspense: tag === '__suspense',
      vnode: node,
      owner,
      row: openRow(seg, owner),
      bufStart: seg.buf.length,
      itemIndex: seg.items.length,
      ns: seg.ns,
      select: seg.select,
      found: seg.select !== null && seg.select.found,
      option: seg.option,
    });
    push(seg, mark(CLOSE, { html: BOUNDARY_CLOSE }), owner);
    push(seg, mark(SCOPE_END), owner);
    pushChildren(seg, node.children || [], owner);
    return null;
  }

  // An element whose name asks for no further rule (html.js TAG_PLAIN) is
  // written straight from its tag's record, its end tag through the one
  // marker the record keeps for it.
  if (seg.ns === null && info.kind <= TAG_VOID) {
    const props = node.props;
    put(seg, props ? startTag(info, props) : info.start);
    if (info.kind === TAG_VOID) return null;
    const rawInner = _resolveInnerHTML(props);
    if (rawInner != null) {
      seg.buf += String(rawInner) + info.close;
      return null;
    }
    push(seg, info.endMark ??= mark(CLOSE, { html: info.close }), owner);
    pushChildren(seg, node.children || [], owner);
    return null;
  }
  return stepElement(seg, tag, node.props, node.children, owner);
}

// Compiled markup that writes itself (ssr-runtime.js Markup): its HTML goes
// straight to the segment, its reactive attributes and its keyed rows' edges
// where they stand, up to the first part rendered here (a reactive child, a
// component, markup of another kind). That part runs in place over the rest
// of the markup (Flow), which pours on when the part is done; a part in
// another namespace, or past INLINE_DEPTH, is pushed over it instead. So
// nothing is queued for HTML that is already finished.
function pour(seg, node, from, owner) {
  const frame = owner || null;
  const ctx = seg.r.ctx;
  let at = node.pour(put, seg, from, frame, ctx, false);
  if (at < 0) return null;
  const flow = new Flow(node, at + 1);
  for (;;) {
    push(seg, flow, owner);
    const ns = node.childNs(seg.ns);
    if (ns !== seg.ns || inPlace >= INLINE_DEPTH || seg.r.aborted || seg.cancelled) {
      enterNamespace(seg, ns, owner);
      push(seg, node.held(at), owner);
      return null;
    }
    const blocker = runInPlace(seg, node.held(at), owner);
    if (blocker !== null || !takeBack(seg, flow)) return blocker;
    at = node.pour(put, seg, at + 1, frame, ctx, false);
    if (at < 0) return null;
    flow.at = at + 1;
  }
}

function stepElement(seg, tag, props, children, owner) {
  const html = seg.ns === null;
  if (tag === 'option' && html && seg.select !== null) return stepOption(seg, props, children, owner);
  const field = _field(tag, props);
  put(seg, `<${tag}${renderAttrs(field ? field.props : props || {})}>`);
  if (VOID_ELEMENTS.has(tag)) return null;
  const rawInner = _resolveInnerHTML(props);
  if (rawInner != null) {
    seg.buf += `${String(rawInner)}</${tag}>`;
    return null;
  }
  seg.buf += _afterOpen(tag, seg.ns);
  if (_isTextContent(tag, seg.ns)) {
    seg.buf += `${_rawText(tag, children, seg.ns, field)}</${tag}>`;
    return null;
  }
  enterNamespace(seg, childNamespace(seg.ns, tag, props && props.encoding), owner);
  push(seg, mark(CLOSE, { html: `</${tag}>` }), owner);
  // A select carries its scope down to its options (html.js Options).
  if (tag === 'select' && html) {
    push(seg, mark(SELECT_END, { outer: seg.select }), owner);
    seg.select = _selectScope(field);
  }
  pushChildren(seg, children || [], owner);
  return null;
}

// An option a select scope marks. With a value prop it is marked as it opens;
// one whose text is its value collects the text its children write (step) and
// is marked when they are done (finishOption).
function stepOption(seg, props, children, owner) {
  put(seg, `<option${renderAttrs(_optionProps(props || {}))}`);
  const value = _optionValue(props);
  const rawInner = _resolveInnerHTML(props);
  if (value !== null) {
    seg.buf += _optionSelected(seg.select, value) ? ' selected>' : '>';
  } else {
    seg.buf += '>';
    const option = mark(OPTION_END, { at: seg.buf.length - 1, text: '', outer: seg.option });
    seg.option = option;
    push(seg, mark(CLOSE, { html: '</option>' }), owner);
    push(seg, option, owner);
    if (rawInner != null) seg.buf += String(rawInner);
    else pushChildren(seg, children || [], owner);
    return null;
  }
  if (rawInner != null) {
    seg.buf += `${String(rawInner)}</option>`;
    return null;
  }
  push(seg, mark(CLOSE, { html: '</option>' }), owner);
  pushChildren(seg, children || [], owner);
  return null;
}

// The mark goes into the open tag, before its `>`; what the segment recorded
// past that point moves with the text after it.
function finishOption(seg, option) {
  seg.option = option.outer;
  if (seg.select === null || !_optionSelected(seg.select, stripAndCollapse(option.text))) return;
  const at = option.at;
  seg.buf = seg.buf.slice(0, at) + ' selected' + seg.buf.slice(at);
  for (const entry of seg.detached) if (entry.at > at) entry.at += 9;
  for (const scope of seg.scopes) if (scope.bufStart > at) scope.bufStart += 9;
}

// The items pushed next sit in namespace `ns` (what-core's childNamespace); the
// segment returns to its current one once they are done. The namespace decides
// whether a <script> or <style> holds raw text, and nothing else.
function enterNamespace(seg, ns, owner) {
  if (ns === seg.ns) return;
  push(seg, mark(NS_END, { ns: seg.ns }), owner);
  seg.ns = ns;
}

// A reactive child, a signal or a compiled keyed list: evaluated once, in the
// frame that owns it.
function stepFunction(seg, fn, owner, attempts) {
  const holder = _ownerCounter(owner || null, seg.r.ctx);
  const children = holder._ownerChildren;
  const resources = holder._ownerResources;
  let value;
  try {
    value = inFrame(owner, fn._mapArray ? () => _mapArrayToArray(fn) : fn);
  } catch (error) {
    if (isThenable(error)) return suspend(seg, fn, owner, attempts, [children, resources], error);
    if (!_claimThrow(error) && inErrorBoundary(seg)) throw error;
    // With no boundary the stream reports the failure and keeps the region
    // empty, as the browser does.
    report(seg.r, error, 'render', seg.id);
    put(seg, REGION_OPEN + REGION_CLOSE);
    return null;
  }
  // A primitive is already complete. Keep its region in the output without
  // putting an action to close it and a separate text item on the work stack.
  if (typeof value === 'string' || typeof value === 'number') {
    if (seg.option !== null) seg.option.text += value;
    put(seg, REGION_OPEN + (typeof value === 'string' ? escapeHtml(value) : String(value)) + REGION_CLOSE);
    return null;
  }
  if (value == null || typeof value === 'boolean') {
    put(seg, REGION_OPEN + REGION_CLOSE);
    return null;
  }
  put(seg, REGION_OPEN);
  push(seg, mark(CLOSE, { html: REGION_CLOSE }), owner);
  // An array is the region's rows, written with their keys when they are
  // keyed (arrayKeys), and a vnode with a key the one row of such a list, as
  // the client keeps it (what-core render.js _vnodeRows).
  if (isVNode(value) && value.key != null) value = [value];
  if (Array.isArray(value)) {
    put(seg, ARRAY_OPEN + arrayKeys(value));
    push(seg, mark(CLOSE, { html: ARRAY_CLOSE }), owner);
    pushChildren(seg, value, owner);
  } else {
    push(seg, value, owner);
  }
  return null;
}

function stepComponent(seg, node, owner, attempts) {
  const holder = _ownerCounter(owner || null, seg.r.ctx);
  const children = holder._ownerChildren;
  const resources = holder._ownerResources;
  const frame = _beginComponentSSR(node.tag, owner);
  // A built-in the compiler lowers away has no key (hydration-data.js).
  const stepped = _assignOwnerPath(frame, owner, seg.r.ctx, node._site);
  const outer = seg.key;
  if (stepped) seg.key = frame._ownerPath;
  let result;
  try {
    // In its frame for its code after an `await` too (an async component).
    result = _runComponentAsync(frame, callComponent, node);
  } catch (error) {
    seg.key = outer;
    if (isThenable(error)) return suspend(seg, node, owner, attempts, [children, resources], error);
    throw error;
  } finally {
    _endComponentSSR(frame);
  }
  const end = new ComponentEnd(frame, outer);
  push(seg, end, frame);
  if (isThenable(result)) {
    const awaited = mark(AWAITED, { frame, failed: false, value: undefined, error: undefined, owner, row: openRow(seg, owner) });
    push(seg, awaited, frame);
    return result.then(
      (value) => { awaited.value = value; },
      (error) => { awaited.failed = true; awaited.error = error; },
    );
  }
  if (inPlace >= INLINE_DEPTH) {
    push(seg, result, frame);
    return null;
  }
  const blocker = runInPlace(seg, result, frame);
  if (blocker === null && takeBack(seg, end)) componentEnded(seg, end);
  return blocker;
}

// A component's output is finished: a hydration key it never placed goes
// back to the one it was handed (the component's own output had none).
function componentEnded(seg, end) {
  if (seg.key === end.frame._ownerPath) seg.key = end.outer;
}

// A component vnode's call, which stepComponent makes in its frame.
function callComponent(node) {
  return node.tag(_componentProps(node));
}

// Something suspended: wait for it, then run the same node again in place.
// `children` and `resources` are the owner's counters before the attempt (see
// hydration-data.js in what-core); restoring them gives the retry the same
// owner path and resource keys, so it finds what the first attempt started,
// and the same place among the keyed rows.
function suspend(seg, node, owner, attempts, [children, resources], thenable) {
  push(seg, mark(RETRY, { node, attempts: attempts + 1, children, resources, row: openRow(seg, owner) }), owner);
  return thenable;
}

function retry(seg, marker, owner) {
  const { node, attempts } = marker;
  if (attempts > MAX_ATTEMPTS) {
    const error = timeoutError();
    if (fallBackToSuspense(seg, error)) return null;
    if (seg.id !== null) throw new BoundaryFailure(error);
    throw error;
  }
  const holder = _ownerCounter(owner || null, seg.r.ctx);
  holder._ownerChildren = marker.children;
  holder._ownerResources = marker.resources;
  _leaveRow(owner || null, seg.r.ctx, marker.row);
  return typeof node === 'function'
    ? stepFunction(seg, node, owner, attempts)
    : stepComponent(seg, node, owner, attempts);
}

// Give up on the innermost <Suspense> still open in this segment: its fallback
// becomes its final content, as renderToStringAsync does once its passes run out.
function fallBackToSuspense(seg, error) {
  for (let i = seg.scopes.length - 1; i >= 0; i--) {
    const scope = seg.scopes[i];
    if (!scope.suspense) continue;
    unwindTo(seg, scope, i);
    report(seg.r, error, 'boundary', seg.id);
    renderFallback(seg, scope, null);
    return true;
  }
  return false;
}

// Drop everything a scope produced and everything still queued inside it.
function unwindTo(seg, scope, index) {
  _leaveRow(scope.owner || null, seg.r.ctx, scope.row);
  seg.items.length = scope.itemIndex;
  seg.owners.length = scope.itemIndex;
  seg.scopes.length = index;
  seg.buf = seg.buf.slice(0, scope.bufStart);
  seg.ns = scope.ns;
  seg.key = null;
  leaveScope(seg, scope);
  if (seg.select !== null) seg.select.found = scope.found;
  cancelDetachedFrom(seg, scope.bufStart);
}

// Back to the select and option a scope opened in.
function leaveScope(seg, scope) {
  seg.select = scope.select;
  seg.option = scope.option;
}

// The fallback in place of an unwound boundary's content, opened by
// <!--b!--> instead of the <!--b--> it was opened with.
function renderFallback(seg, scope, error) {
  seg.buf = seg.buf.slice(0, scope.bufStart - BOUNDARY_OPEN.length) + BOUNDARY_FALLBACK;
  push(seg, mark(CLOSE, { html: BOUNDARY_CLOSE }), scope.owner);
  push(seg, mark(FALLBACK, { vnode: scope.vnode, error }), scope.owner);
}

function cancelDetachedFrom(seg, offset) {
  const keep = [];
  for (const entry of seg.detached) {
    if (entry.at >= offset) cancel(entry.segment);
    else keep.push(entry);
  }
  seg.detached = keep;
}

function cancel(seg) {
  if (seg.cancelled) return;
  seg.cancelled = true;
  seg.r.pending--;
  for (const entry of seg.detached) cancel(entry.segment);
}

function inErrorBoundary(seg) {
  return !!seg.inheritedBoundary || seg.scopes.some((scope) => !scope.suspense);
}

// What the <ErrorBoundary> rendered by `frame` shows its fallback for. The
// client adopts a value that failed as failed, so for one the boundary's
// record goes to the hydration channel under its owner path (`caught`), and
// its fallback shows the error the client makes of that record: the client
// keeps the fallback, which then reads the same on both sides.
function caughtError(r, frame, error) {
  if (_errorSource(error) === null || !frame || typeof frame._ownerPath !== 'string') return error;
  const record = errorRecord(error);
  r.ctx.caught.set(frame._ownerPath, record);
  return _errorFromRecord(record);
}

// The innermost <ErrorBoundary> around scope `index` of `seg`, or the one the
// segment inherited from the segment it was detached from.
function enclosingErrorBoundary(seg, index) {
  for (let i = index - 1; i >= 0; i--) {
    const scope = seg.scopes[i];
    if (!scope.suspense) return { vnode: scope.vnode, owner: scope.owner, row: scope.row };
  }
  return seg.inheritedBoundary;
}

// A node inside a <Suspense> has to wait: move the rest of that boundary into a
// segment of its own and put a placeholder with the fallback in its place.
// Returns false when no <Suspense> is open, so the caller waits in place.
function detach(seg, blocker) {
  let index = seg.scopes.length - 1;
  while (index >= 0 && !seg.scopes[index].suspense) index--;
  if (index < 0) return false;

  const r = seg.r;
  const scope = seg.scopes[index];
  const id = boundaryId(r);
  // Its options decide their marks on the select scope it opened in, the one
  // the options after it use too: a value names one option however the page
  // streams (one the boundary opens itself goes with it). The fallback renders
  // on a copy, which its options do not use up.
  const boundary = createSegment(r, seg, id, enclosingErrorBoundary(seg, index), seg.ns, scope.ns, scope.select);
  if (seg.select !== scope.select) boundary.select = seg.select;
  // An option open inside it goes with it, its open tag now in its output.
  if (seg.option !== scope.option) {
    boundary.option = seg.option;
    seg.option.at -= scope.bufStart;
  }
  // The boundary's children move to the new segment; its closing marker stays
  // here, after the placeholder and the fallback.
  const first = scope.itemIndex + 2;
  boundary.items = seg.items.splice(first);
  boundary.owners = seg.owners.splice(first);
  seg.items.length = scope.itemIndex + 1;
  seg.owners.length = scope.itemIndex + 1;
  // A key still pending belongs to a component inside the boundary: the
  // boundary's <!--b--> settled any from outside.
  boundary.key = seg.key;
  seg.key = null;
  boundary.buf = seg.buf.slice(scope.bufStart);
  seg.buf = seg.buf.slice(0, scope.bufStart);
  for (let i = index + 1; i < seg.scopes.length; i++) {
    const inner = seg.scopes[i];
    boundary.scopes.push({ ...inner, itemIndex: inner.itemIndex - first, bufStart: inner.bufStart - scope.bufStart });
  }
  seg.scopes.length = index;
  seg.ns = scope.ns;
  leaveScope(seg, scope);
  if (seg.select !== null) seg.select.found = scope.found;
  const keep = [];
  for (const entry of seg.detached) {
    if (entry.at >= scope.bufStart) {
      entry.segment.parent = boundary;
      boundary.detached.push({ segment: entry.segment, at: entry.at - scope.bufStart });
    } else {
      keep.push(entry);
    }
  }
  seg.detached = keep;

  seg.detached.push({ segment: boundary, at: seg.buf.length });
  // The rows the boundary's children opened are its segment's now.
  _leaveRow(scope.owner || null, r.ctx, scope.row);
  seg.buf += `<template id="pl-${id}"></template>`;
  push(seg, mark(CLOSE, { html: `<!--pl-${id}-->` }), scope.owner);
  if (seg.select !== null) {
    push(seg, mark(SELECT_END, { outer: seg.select }), scope.owner);
    seg.select = { ...seg.select };
  }
  push(seg, mark(FALLBACK, { vnode: scope.vnode, error: null }), scope.owner);
  r.pending++;
  driveBoundary(boundary, blocker);
  return true;
}

// An error escaped a node. Inside an <ErrorBoundary> the boundary's output so
// far is discarded and its fallback renders in its place, which is what
// renderToString does; a streamed boundary whose <ErrorBoundary> already went
// out with the shell carries that fallback as its content instead. Outside one,
// the error is contained to the component it came from and replaced by an
// error comment, so one broken component does not take the page with it.
function handleError(seg, error, node) {
  const r = seg.r;
  for (let i = seg.scopes.length - 1; i >= 0; i--) {
    const scope = seg.scopes[i];
    if (scope.suspense) continue;
    const caught = caughtError(r, scope.owner, error);
    unwindTo(seg, scope, i);
    report(r, error, 'boundary', seg.id);
    renderFallback(seg, scope, caught);
    return;
  }

  if (seg.inheritedBoundary) {
    const errorBoundary = seg.inheritedBoundary;
    seg.inheritedBoundary = null;
    seg.items.length = 0;
    seg.owners.length = 0;
    seg.scopes.length = 0;
    seg.buf = '';
    seg.key = null;
    seg.ns = seg.baseNs;
    seg.select = seg.baseSelect;
    seg.option = null;
    cancelDetachedFrom(seg, 0);
    _leaveRow(errorBoundary.owner || null, r.ctx, errorBoundary.row);
    report(r, error, 'boundary', seg.id);
    push(seg, mark(FALLBACK, { vnode: errorBoundary.vnode, error: caughtError(r, errorBoundary.owner, error) }), errorBoundary.owner);
    return;
  }

  if (node instanceof Mark && node.$m === FALLBACK) {
    report(r, error, 'boundary', seg.id);
    return;
  }

  if (node instanceof Mark ? node.$m === AWAITED || node.$m === RETRY : isVNode(node) && typeof node.tag === 'function') {
    report(r, error, 'render', seg.id);
    put(seg, errorComment(error));
    return;
  }
  while (seg.items.length) {
    const item = seg.items.pop();
    const itemOwner = seg.owners.pop();
    if (isHtml(item) && typeof item.edge === 'function') item.edge(itemOwner || null, r.ctx);
    if (!(item instanceof Mark)) continue;
    const marker = /** @type {any} */ (item);
    if (marker.$m === CLOSE) put(seg, marker.html);
    // The rest of compiled markup: its HTML and its rows' edges, as the parts
    // it would have queued one by one are handled here.
    else if (marker.$m === FLOW) marker.node.pour(put, seg, marker.at, itemOwner || null, r.ctx, true);
    else if (marker.$m === ROW_END) leaveRow(seg, marker, itemOwner);
    else if (marker.$m === SCOPE_END) seg.scopes.pop();
    else if (marker.$m === NS_END) seg.ns = marker.ns;
    else if (marker.$m === SELECT_END) seg.select = marker.outer;
    else if (marker.$m === OPTION_END) finishOption(seg, marker);
    else if (marker.$m === END) {
      if (seg.key === marker.frame._ownerPath) seg.key = marker.outer;
      report(r, error, 'render', seg.id);
      put(seg, errorComment(error));
      return;
    }
  }
  throw error;
}

// What a render reports to its `onError`. A navigation signal (a redirect()
// in a component, which the catcher has answered: html.js _claimThrow) is no
// error, and is not reported.
function report(r, error, phase, boundaryId) {
  if (_isNavigationSignal(error)) return;
  try {
    r.onError(error, boundaryId != null ? { phase, boundaryId } : { phase });
  } catch (hookError) {
    defaultOnError(hookError);
  }
}

// --- Driving segments -------------------------------------------------------

const ignore = () => {};

function settle(thenable) {
  return Promise.resolve(thenable).then(ignore, ignore);
}

async function driveShell(r, shell) {
  try {
    for (let blocker = runSlice(r, shell); blocker !== null; blocker = runSlice(r, shell)) {
      await settle(blocker);
      if (r.aborted) return;
    }
  } catch (error) {
    failRender(r, error, 'shell');
    return;
  }
  if (r.aborted) return;
  if (!r.buffered) {
    r.ctx.response._commit((location) => lateRedirect(r, location));
    write(r, r.document.open(r.ctx) + shell.buf + r.document.shellData(r.ctx, r.sent, r.options));
    if (r.document.head) r.headSent = headSnapshot(r.ctx.head);
    r.storesSent = storeSnapshots(r.ctx);
  }
  shell.emitted = true;
  r.resolveShell();
  emitWaiting(shell);
  maybeEnd(r);
}

async function driveBoundary(seg, blocker) {
  const r = seg.r;
  try {
    while (blocker !== null) {
      await settle(blocker);
      if (r.aborted || seg.cancelled) return;
      blocker = runSlice(r, seg);
    }
  } catch (error) {
    if (r.aborted || seg.cancelled) return;
    if (!(error instanceof BoundaryFailure)) {
      try {
        _claimThrow(error);
      } catch (fatal) {
        failRender(r, fatal, 'stream');
        return;
      }
    }
    const cause = error instanceof BoundaryFailure ? error.error : error;
    report(r, cause, 'boundary', seg.id);
    seg.failure = cause;
    cancelDetachedFrom(seg, 0);
  }
  if (r.aborted || seg.cancelled) return;
  if (seg.parent.emitted) emitBoundary(seg);
  else seg.parent.waiting.push(seg);
}

// One synchronous slice of the render, then the effect re-runs its writes
// queued, outside any render (see what-core's __flushOutsideServerContext).
function runSlice(r, seg) {
  try {
    return runWithServerContext(r.ctx, () => runSegment(seg));
  } finally {
    __flushOutsideServerContext();
  }
}

function emitBoundary(seg) {
  const r = seg.r;
  if (!r.buffered) {
    const payload = resourcePayload(r.ctx, r.sent);
    const stores = changedStores(r);
    if (stores) payload.islandStores = stores;
    let html;
    if (seg.failure) {
      payload.failed = { [seg.id]: errorRecord(seg.failure) };
      html = dataElement(payload, r.options) + swapScript(r, `_$W.s(${JSON.stringify(seg.id)},1)`);
    } else {
      const head = r.headSent ? lateHead(r, seg.id) : null;
      if (head && r.options.noScripts) payload.head = { [seg.id]: head };
      let code = `_$W.s(${JSON.stringify(seg.id)})`;
      if (head && !r.options.noScripts) {
        code += `;_$W.t(${serializeState(head)})`;
        if (!r.headDefined) {
          code = HEAD_FUNCTION + code;
          r.headDefined = true;
        }
      }
      html = dataElement(payload, r.options) + `<template id="${seg.id}">${seg.buf}</template>` + swapScript(r, code);
    }
    write(r, html);
  }
  seg.emitted = true;
  r.pending--;
  emitWaiting(seg);
  maybeEnd(r);
}

// The inline script for one boundary, carrying the swap function the first
// time. Nothing without scripts.
function swapScript(r, code) {
  if (r.options.noScripts) return '';
  if (r.swapDefined) return scriptElement(code, r.options);
  r.swapDefined = true;
  return scriptElement(SWAP_FUNCTION + code, r.options);
}

function emitWaiting(seg) {
  const waiting = seg.waiting;
  seg.waiting = [];
  for (const child of waiting) if (!child.cancelled) emitBoundary(child);
}

// A redirect from a streamed boundary: the status line has gone out, so the
// browser is told to navigate. Without inline scripts there is no way to.
function lateRedirect(r, location) {
  if (r.options.noScripts) {
    report(r, Object.assign(
      new Error(`[what-server] redirect(${JSON.stringify(location)}) after the shell was sent needs an inline script, and this stream has noScripts.`),
      { code: 'ERR_LATE_REDIRECT' },
    ), 'stream');
    return;
  }
  write(r, scriptElement(`location.replace(${serializeState(location)})`, r.options));
}

function nonceAttr(options) {
  return options.nonce ? ` nonce="${escapeHtml(String(options.nonce))}"` : '';
}

function scriptElement(code, options) {
  return `<script${nonceAttr(options)}>${code}</script>`;
}

function dataElement(payload, options) {
  for (const _ in payload) {
    return `<script type="application/json" data-what-data${nonceAttr(options)}>${serializeState(payload)}</script>`;
  }
  return '';
}

// --- Head and island stores after the shell ---------------------------------

function headSnapshot(sink) {
  return { title: sink.title, metas: new Map(sink.metas), links: new Map(sink.links), hoisted: new Set(sink.hoisted?.keys()) };
}

// The <Head> writes made since the last chunk, or null. Reported once per
// stream in development: tags set inside a streamed boundary reach the page by
// script, so a crawler that runs none sees the shell's head without them.
function lateHead(r, boundaryId) {
  const sink = r.ctx.head;
  const sent = r.headSent;
  /** @type {{ title?: string, meta?: any[], link?: any[], hoisted?: string } | null} */
  let out = null;
  if (sink.title !== sent.title) {
    sent.title = sink.title;
    if (sink.title != null) (out ||= {}).title = String(sink.title);
  }
  for (const [key, attrs] of sink.metas) {
    if (sent.metas.get(key) === attrs) continue;
    sent.metas.set(key, attrs);
    ((out ||= {}).meta ||= []).push(attrs);
  }
  for (const [key, attrs] of sink.links) {
    if (sent.links.get(key) === attrs) continue;
    sent.links.set(key, attrs);
    ((out ||= {}).link ||= []).push(attrs);
  }
  if (sink.hoisted !== undefined) {
    for (const [key, markup] of sink.hoisted) {
      if (sent.hoisted.has(key)) continue;
      sent.hoisted.add(key);
      const head = out ||= {};
      head.hoisted = (head.hoisted ?? '') + markup;
    }
  }
  if (out && _isDevMode && !r.lateHeadReported) {
    r.lateHeadReported = true;
    console.warn(
      `[what-server] <Head> inside a streamed <Suspense> (boundary ${boundaryId}) set head tags after the shell was sent. ` +
      'They are sent with the boundary and applied by script, so the document\'s own <head> does not carry them. ' +
      'Set them outside the boundary (or from the loader\'s data) to have them in the server HTML. (ERR_SSR_LATE_HEAD)',
    );
  }
  return out;
}

function storeSnapshots(ctx) {
  if (ctx._islandStores === null) return null;
  if (!ctx.islandStores.size) return null;
  const out = new Map();
  const snapshot = getIslandStoresSnapshot(ctx);
  for (const name in snapshot) out.set(name, JSON.stringify(snapshot[name]));
  return out;
}

// Island stores written by a boundary after the shell was sent: only those
// whose snapshot changed since it was last sent.
function changedStores(r) {
  if (r.ctx._islandStores === null) return null;
  if (!r.ctx.islandStores.size) return null;
  const sent = r.storesSent || (r.storesSent = new Map());
  const snapshot = getIslandStoresSnapshot(r.ctx);
  /** @type {Record<string, any> | null} */
  let out = null;
  for (const name in snapshot) {
    const json = JSON.stringify(snapshot[name]);
    if (sent.get(name) === json) continue;
    sent.set(name, json);
    (out ||= {})[name] = snapshot[name];
  }
  return out;
}

// A body-only stream: no document around it, and the shell's data (loader
// data, resolved resources, island stores) in a data element after it.
const BODY = {
  head: false,
  open: () => '',
  shellData(ctx, sent, options) {
    const payload = resourcePayload(ctx, sent);
    if (ctx.loaderData !== undefined) payload.loaderData = ctx.loaderData;
    if (ctx._islandStores !== null) {
      const islandStores = getIslandStoresSnapshot(ctx);
      for (const _ in islandStores) {
        payload.islandStores = islandStores;
        break;
      }
    }
    return dataElement(payload, options);
  },
  close: '',
};

// --- Buffered output -------------------------------------------------------
//
// Each segment's buffer holds, for every boundary detached from it,
// `<template id="pl-ID"></template>FALLBACK<!--pl-ID-->` at the offset its
// `detached` entry records. Stitching replaces that range with the boundary's
// own stitched content, or, for a boundary that failed, with its fallback, so
// the result is what a browser shows once every swap has run.

function stitch(seg) {
  return stitchRange(seg, 0, seg.buf.length);
}

function stitchRange(seg, start, end) {
  const children = seg.detached
    .filter((entry) => !entry.segment.cancelled && entry.at >= start && entry.at < end)
    .sort((a, b) => a.at - b.at);
  let out = '';
  let at = start;
  for (const { segment, at: open } of children) {
    if (open < at) continue; // inside a fallback that was replaced
    const opening = `<template id="pl-${segment.id}"></template>`;
    const closing = `<!--pl-${segment.id}-->`;
    const close = seg.buf.indexOf(closing, open + opening.length);
    out += seg.buf.slice(at, open);
    out += segment.failure ? stitchRange(seg, open + opening.length, close) : stitch(segment);
    at = close + closing.length;
  }
  return out + seg.buf.slice(at, end);
}

// --- Output -----------------------------------------------------------------
//
// Writes made in one tick are coalesced into one chunk. Consumers pull chunks
// with nextChunk(); a slow consumer leaves them queued.

function write(r, html) {
  if (!html) return;
  r.out += html;
  if (!r.flushQueued) {
    r.flushQueued = true;
    queueMicrotask(() => flush(r));
  }
}

function flush(r) {
  r.flushQueued = false;
  if (r.out) {
    r.chunks.push(r.out);
    r.out = '';
  }
  if (r.endWhenFlushed && !r.ended) {
    r.ended = true;
    if (r.abortReason !== null) r.rejectAll(r.abortReason);
    else r.resolveAll();
  }
  wake(r);
}

function maybeEnd(r) {
  if (r.ended || r.endWhenFlushed || !r.shell.emitted || r.pending > 0) return;
  r.ctx.release();
  if (r.buffered) {
    r.ended = true;
    r.result = stitch(r.shell);
    r.resolveAll();
    return;
  }
  write(r, r.document.close);
  r.endWhenFlushed = true;
  if (!r.flushQueued) flush(r);
}

function wake(r) {
  const waiter = r.waiter;
  r.waiter = null;
  if (waiter) waiter();
}

function failRender(r, error, phase) {
  if (r.ended) return;
  report(r, error, phase);
  r.error = error;
  r.aborted = true;
  r.ended = true;
  r.ctx.release();
  r.rejectShell(error);
  r.rejectAll(error);
  wake(r);
}

// Stop the render: the consumer went away, or the caller's signal aborted. The
// render's own signal aborts with it, so the loader's and every fetcher's work
// stops too. Before the shell (or in a buffered render) every promise rejects
// with the reason. After the shell, what was rendered is closed off: the
// document's closing tags are written, boundaries still pending keep their
// fallbacks, and allReady rejects, because they were never sent.
function abortRender(r, reason) {
  if (r.ended || r.aborted || r.endWhenFlushed) return;
  r.aborted = true;
  const error = reason ?? Object.assign(new Error('The render was aborted.'), { name: 'AbortError' });
  r.ctx.abort(error);
  r.ctx.release();
  if (r.buffered || !r.shell.emitted) {
    r.error = error;
    r.ended = true;
    r.rejectShell(error);
    r.rejectAll(error);
    wake(r);
    return;
  }
  r.abortReason = error;
  const rest = r.out + r.document.close;
  r.out = '';
  if (rest) r.chunks.push(rest);
  r.endWhenFlushed = true;
  if (!r.flushQueued) flush(r);
}

// A failed render rejects its reader once the chunks already made are read;
// an aborted one simply ends.
function nextChunk(r) {
  if (r.chunks.length) return Promise.resolve({ value: r.chunks.shift(), done: false });
  if (r.error) return Promise.reject(r.error);
  if (r.ended) return Promise.resolve({ value: undefined, done: true });
  return new Promise((resolve) => { r.waiter = resolve; }).then(() => nextChunk(r));
}

function claim(r) {
  if (r.claimed) throw new Error('[what-server] This render stream is already being consumed; pipe, read or iterate it once.');
  r.claimed = true;
}

/** @returns {Promise<void>} */
function drained(writable) {
  return new Promise((resolve) => {
    const done = () => {
      writable.off('drain', done);
      writable.off('close', done);
      resolve();
    };
    writable.on('drain', done);
    writable.on('close', done);
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  promise.catch(ignore);
  return { promise, resolve, reject };
}

function randomIdPart() {
  const words = crypto.getRandomValues(new Uint32Array(2));
  return words[0].toString(36) + words[1].toString(36);
}

// A boundary's id: the render's prefix, its random part, drawn when the
// render detaches its first boundary, and a count.
function boundaryId(r) {
  if (r.idRandom === null) r.idRandom = randomIdPart();
  return `${r.idPrefix}${r.idRandom}-${r.nextId++}`;
}

/** The validated idPrefix option. @param {unknown} idPrefix */
function idPrefixOf(idPrefix) {
  if (idPrefix === undefined) return 'wb';
  if (typeof idPrefix !== 'string' || !ID_PREFIX.test(idPrefix)) {
    // ERROR_CODES.SSR_INVALID_ID_PREFIX
    const text = `idPrefix ${JSON.stringify(idPrefix)} is not a letter followed by letters, digits, "_" or "-".`;
    throw Object.assign(
      new TypeError(__DEV__ ? _thrownMessage('ERR_SSR_INVALID_ID_PREFIX', text) : `[what-server] ${text}`),
      { code: 'ERR_SSR_INVALID_ID_PREFIX' },
    );
  }
  return idPrefix;
}

/**
 * Check the options a stream is started with before any work is done for it.
 * @internal
 */
export function checkStreamOptions(options) {
  idPrefixOf(options.idPrefix);
}

// Start the render: shared by the streamed and the buffered forms. It owns
// `ctx` from here: every way the render ends releases it.
function startRender(vnode, ctx, options, document) {
  ensureServerRuntime();
  let idPrefix;
  try {
    idPrefix = idPrefixOf(options.idPrefix);
  } catch (error) {
    ctx.release();
    throw error;
  }
  const shellReady = deferred();
  const allReady = deferred();
  const r = {
    ctx,
    options,
    document,
    buffered: !!document.buffered,
    onError: options.onError || defaultOnError,
    idPrefix,
    /** @type {string | null} */
    idRandom: null,
    nextId: 0,
    sent: new Set(),
    pending: 0,
    aborted: false,
    swapDefined: false,
    headDefined: false,
    lateHeadReported: false,
    /** @type {{ title: any, metas: Map<string, any>, links: Map<string, any> } | null} */
    headSent: null,
    /** @type {Map<string, string> | null} */
    storesSent: null,
    shell: /** @type {Segment | null} */ (null),
    result: '',
    out: '',
    chunks: [],
    flushQueued: false,
    endWhenFlushed: false,
    ended: false,
    /** @type {unknown} what the reader is rejected with: a failure, or an abort before the shell */
    error: null,
    /** @type {unknown} an abort after the shell: allReady rejects with it */
    abortReason: null,
    waiter: null,
    claimed: false,
    resolveShell: () => shellReady.resolve(),
    rejectShell: shellReady.reject,
    resolveAll: () => allReady.resolve(),
    rejectAll: allReady.reject,
    shellReady: shellReady.promise,
    allReady: allReady.promise,
  };
  // What the scripts a component writes itself carry (what-react's form
  // capture script), as the stream's own do.
  if (options.nonce) ctx.nonce = String(options.nonce);
  r.shell = createSegment(r, null, null, null, null, null);
  push(r.shell, vnode, null);

  // The render's own signal follows the caller's (context.js); it dies with
  // the render, so this listener needs no removal.
  if (ctx.signal.aborted) abortRender(r, ctx.signal.reason);
  else ctx.signal.addEventListener('abort', () => abortRender(r, ctx.signal.reason), { once: true });
  if (!r.aborted) driveShell(r, r.shell);
  return r;
}

/**
 * Start a streaming render. `ctx` is the render context; `document` frames
 * the output (BODY for a bare body, see index.js for a whole document).
 * @internal
 */
export function startStream(vnode, ctx, options, document) {
  const r = startRender(vnode, ctx, options, document);
  return {
    shellReady: r.shellReady,
    allReady: r.allReady,
    /** The response components set through getResponse(). */
    get response() {
      return ctx.response;
    },
    abort(reason) {
      abortRender(r, reason);
    },
    pipe(writable) {
      claim(r);
      const onClose = () => {
        if (!r.ended) abortRender(r);
      };
      writable.on('close', onClose);
      (async () => {
        try {
          for (let chunk = await nextChunk(r); !chunk.done; chunk = await nextChunk(r)) {
            if (writable.destroyed) return;
            if (!writable.write(chunk.value)) await drained(writable);
          }
          writable.off('close', onClose);
          writable.end();
        } catch (error) {
          writable.off('close', onClose);
          writable.destroy(error);
        }
      })();
      return writable;
    },
    get readable() {
      claim(r);
      const encoder = new TextEncoder();
      return new ReadableStream({
        async pull(controller) {
          try {
            const chunk = await nextChunk(r);
            if (chunk.done) controller.close();
            else controller.enqueue(encoder.encode(chunk.value));
          } catch (error) {
            controller.error(error);
          }
        },
        cancel(reason) {
          abortRender(r, reason);
        },
      });
    },
    [Symbol.asyncIterator]() {
      claim(r);
      return {
        next: () => nextChunk(r),
        return() {
          abortRender(r);
          return Promise.resolve({ value: undefined, done: true });
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    },
  };
}

const BUFFERED = { buffered: true };

/**
 * Render with the streaming engine and resolve with the settled body, every
 * boundary's content in place. Rejects with the error that failed the render,
 * or with the abort reason.
 * @internal
 * @returns {Promise<string>}
 */
export function renderBuffered(vnode, ctx, options = {}) {
  const r = startRender(vnode, ctx, options, BUFFERED);
  return r.allReady.then(() => r.result);
}

/**
 * Stream a vnode tree as HTML, shell first and boundaries out of order.
 *
 * options.loaderData  what useLoaderData() returns during this render
 * options.request     handed to server resource fetchers
 * options.response    what getResponse() returns (a createResponse()); the
 *                     stream also exposes it as `stream.response`
 * options.signal      aborting it stops the render and ends the stream
 * options.nonce       set on every <script> the stream writes (CSP)
 * options.noScripts   no inline scripts: streamed boundaries are sent as
 *                     templates for what-core's applyStreamedBoundaries()
 * options.onError     called with (error, { phase, boundaryId? }) for every
 *                     error the render contains or fails on; default
 *                     console.error. Never silent.
 * options.idPrefix    prefix for boundary ids (default 'wb'): a letter, then
 *                     letters, digits, '_' or '-'
 *
 * Returns { shellReady, allReady, response, pipe(writable), readable,
 * abort(reason) }. It is also async-iterable (string chunks). Consume it one
 * way, once.
 */
export function renderToStream(vnode, options = {}) {
  checkStreamOptions(options);
  const ctx = createRenderContext(options.loaderData, { signal: options.signal, request: options.request, response: options.response });
  return startStream(vnode, ctx, options, BODY);
}
