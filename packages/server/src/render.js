// What Framework - Server
// SSR, static site generation, server components.
// Zero-JS pages by default. Islands opt-in to client JS.

import { h } from 'what-core';
import {
  _beginComponentSSR,
  _endComponentSSR,
  _mapArrayToArray,
  _enterRow,
  _leaveRow,
  _tracksRows,
  getServerContext,
  runWithServerContext,
  endHeadCollection,
  _assignOwnerPath,
  _runComponentSync,
  _loadedQueries,
  _signalKeyed,
  isVNode,
  __DEV__,
} from 'what-core/internal';
import { childNamespace, SAFE_ATTR_NAME, isEnumeratedAttr, isRefusedAttr } from 'what-core/internal/markup-rules';
import { serializeState } from './serialize.js';
import { getIslandStoresSnapshot } from './islands.js';
import { csrfMetaTag } from './actions.js';
import { createRenderContext, ensureServerRuntime, renderContextFrom, resourcePayload, throwIfAborted } from './context.js';
import { startStream, renderBuffered, checkStreamOptions, takesSlot } from './stream.js';
import { createResponse } from './response.js';
import {
  TAG_BOUNDARY,
  TAG_SKIPPED,
  TAG_VOID,
  tagInfo,
  VOID_ELEMENTS,
  _componentProps,
  OWN_PROPS,
  NO_CHILDREN,
  _boundaryFallback,
  _rawText,
  _isTextContent,
  _afterOpen,
  _resolveInnerHTML,
  _claimThrow,
  _plainText,
  renderAttrs,
  startTag,
  _field,
  _enterSelect,
  _leaveSelect,
  _renderOption,
  _saveSelect,
  _restoreSelect,
  sink,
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
  claim,
  createHydrationKeys,
  isHtml,
} from './compiled.js';

// The namespace the node being rendered sits in: null for HTML, else 'svg',
// 'math' or 'foreign' (what-core's childNamespace). It decides whether a
// <script> or <style> holds raw text, and nothing else.
/** @type {'svg' | 'math' | 'foreign' | null} */
let _ns = null;
/** @type {any} Active server render context cached for the synchronous render. */
let _root = null;

function renderIn(render, child, ns, notHtml) {
  const outer = _ns;
  _ns = ns;
  try {
    return render(child, ns, notHtml);
  } finally {
    _ns = outer;
  }
}

// The pending hydration key of the component renderToHydratableString is
// rendering (compiled.js). Compiled markup settles it through the same object.
let HK = createHydrationKeys();

// An element's children, in the namespace its tag gives them.
// A select carries its scope down to its options (html.js Options): `field`
// is _field's for it.
function renderElementChildren(tag, props, children, render, field) {
  if (tag === 'select' && _ns === null) {
    const outer = _enterSelect(field);
    try {
      return renderChildren(children, render);
    } finally {
      _leaveSelect(outer);
    }
  }
  const ns = childNamespace(_ns, tag, props && props.encoding);
  if (ns === _ns) return renderChildren(children, render);
  const outer = _ns;
  _ns = ns;
  try {
    return renderChildren(children, render);
  } finally {
    _ns = outer;
  }
}

// What a component that threw renders: nothing, when the throw was a
// navigation signal (a redirect() in its body), which redirects the render's
// response as it does in the browser and in the streamed render; anything
// else goes on to the catcher above it.
function navigatedFrom(e) {
  if (_claimThrow(e)) return '';
  throw e;
}

// --- Render to Hydratable String ---
// Renders with the hydration protocol (compiled.js): data-hk owner-path keys
// and the region, array and boundary markers, so hydrate() adopts the
// server-rendered DOM. The stream writes the same protocol.

export function renderToHydratableString(vnode) {
  ensureServerRuntime();
  // Establish a render scope whenever one isn't already active. It is not
  // gated on `typeof document === 'undefined'` as a proxy for "are we on the
  // server": renderToString IS the server render, and the proxy is wrong under
  // any DOM shim (jsdom, happy-dom, a Workers polyfill), where SSR would run
  // with no scope at all and render-scoped state would fall back to module
  // globals. Every
  // other consumer of the context checks `typeof document` itself before reading
  // it, so a scope existing on the client changes nothing for them.
  const root = getServerContext();
  if (!root) {
    const ctx = createRenderContext(undefined);
    const prevRoot = _root;
    const prevHK = HK;
    _root = ctx;
    HK = createHydrationKeys();
    try {
      return runWithServerContext(ctx, () => _renderHydratable(vnode));
    } finally {
      _root = prevRoot;
      HK = prevHK;
      ctx.release();
    }
  }
  const prevRoot = _root;
  const prevHK = HK;
  _root = root;
  HK = createHydrationKeys();
  try {
    return _renderHydratable(vnode);
  } finally {
    _root = prevRoot;
    HK = prevHK;
  }
}

// Text and markup the hydratable renderer writes go through this, in the order
// they appear in the output, so a pending hydration key sees them (compiled.js).
function out(chunk) {
  return HK.key !== null ? claim(HK, chunk) : chunk;
}

// What a renderer writes and then throws away (a reactive child that threw,
// a boundary's subtree before its fallback) must not have settled a key, so
// the key is put back as it stood.
function saveKeys() {
  return HK.key;
}

function restoreKeys(saved) {
  HK.key = saved;
}

function renderArray(rows, keys) {
  const html = out(ARRAY_OPEN) + out(keys);
  return html + renderChildren(rows, _renderHydratable) + out(ARRAY_CLOSE);
}

// What a reactive child returned: an array is the region's rows, written with
// their keys when they are keyed (arrayKeys), and a vnode with a key the one
// row of such a list, as the client keeps it (what-core render.js _vnodeRows).
function renderRegionValue(value) {
  if (isVNode(value) && value.key != null) value = [value];
  return Array.isArray(value) ? renderArray(value, arrayKeys(value)) : _renderHydratable(value);
}

// `ns` when passed by compiled markup (compiled.js) switches namespace if it
// differs from `_ns`; `notHtml` true says the caller found `vnode` is no Html.
function _renderHydratable(vnode, ns, notHtml) {
  if (ns !== undefined && ns !== _ns) return renderIn(_renderHydratable, vnode, ns, notHtml);
  if (typeof vnode === 'object') {
    if (vnode === null) return '';
    if (isVNode(vnode)) {
      if (typeof vnode.key === 'function') return _renderHydratable(_signalKeyed(vnode));
      const tag = vnode.tag;
      if (typeof tag === 'function') {
        const ctx = _beginComponentSSR(tag);
        const site = /** @type {any} */ (vnode)._site;
        if (!_assignOwnerPath(ctx, ctx._parentCtx, _root, site)) {
          try {
            const output = !__DEV__ && vnode.children === OWN_PROPS
              ? (vnode.children = NO_CHILDREN, tag(vnode.props))
              : _runComponentSync(ctx, callComponent, vnode);
            return renderHydratableOutput(output, site);
          } catch (e) {
            return navigatedFrom(e);
          } finally {
            _endComponentSSR(ctx);
          }
        }
        const outer = HK.key;
        const key = /** @type {string} */ (ctx._ownerPath);
        HK.key = key;
        try {
          const output = !__DEV__ && vnode.children === OWN_PROPS
            ? (vnode.children = NO_CHILDREN, tag(vnode.props))
            : _runComponentSync(ctx, callComponent, vnode);
          return renderHydratableOutput(output, site);
        } catch (e) {
          return navigatedFrom(e);
        } finally {
          _endComponentSSR(ctx);
          if (HK.key === key) HK.key = outer;
        }
      }
      // Throws for a name no element may have.
      const info = tagInfo(tag, vnode);
      if (info.kind === TAG_SKIPPED) return '';
      if (info.kind === TAG_BOUNDARY) {
        const saved = saveKeys();
        const found = _saveSelect();
        try {
          return out(BOUNDARY_OPEN) + renderChildren(vnode.children, _renderHydratable) + out(BOUNDARY_CLOSE);
        } catch (e) {
          _claimThrow(e);
          const suspended = e && typeof e.then === 'function';
          if (suspended && vnode.tag === '__errorBoundary') throw e;
          if (!suspended && vnode.tag === '__suspense') throw e;
          restoreKeys(saved);
          _restoreSelect(found);
          const open = out(BOUNDARY_FALLBACK);
          return open + _renderHydratable(_boundaryFallback(vnode, suspended ? null : e)) + out(BOUNDARY_CLOSE);
        }
      }
      const { props, children } = vnode;
      if (_ns === null && info.kind <= TAG_VOID) {
        const open = out(props ? startTag(info, props) : info.start);
        if (info.kind === TAG_VOID) return open;
        const rawInner = _resolveInnerHTML(props);
        if (rawInner != null) return open + out(String(rawInner)) + out(info.close);
        return open + renderChildren(children, _renderHydratable) + out(info.close);
      }
      if (tag === 'option') {
        const option = _renderOption(props, out, () => optionContent(props, children, _renderHydratable));
        if (option !== null) return option;
      }
      const field = _field(tag, props);
      const open = out(`<${tag}${renderAttrs(field ? field.props : props || {})}>`);
      if (VOID_ELEMENTS.has(tag)) return open;
      const rawInner = _resolveInnerHTML(props);
      if (rawInner != null) return open + out(String(rawInner)) + out(`</${tag}>`);
      const lead = _afterOpen(tag, _ns);
      if (_isTextContent(tag, _ns)) return open + lead + out(_rawText(tag, children, _ns, field)) + out(`</${tag}>`);
      return open + lead + renderElementChildren(tag, props, children, _renderHydratable, field) + out(`</${tag}>`);
    }
    if (Array.isArray(vnode)) return renderArray(vnode, '');
    if (notHtml !== true && isHtml(vnode)) return vnode.render(_renderHydratable, HK, _ns);
    const text = _plainText(vnode);
    if (sink.text !== null) sink.text += String(vnode);
    return out(text);
  }
  if (typeof vnode === 'string') {
    if (sink.text !== null) sink.text += vnode;
    return out(escapeHtml(vnode));
  }
  if (typeof vnode === 'number') {
    if (sink.text !== null) sink.text += vnode;
    return out(String(vnode));
  }
  if (typeof vnode === 'function') {
    if (vnode._signal) {
      HK.key = null;
      const value = vnode();
      if (typeof value === 'number') {
        if (sink.text !== null) sink.text += value;
        return REGION_OPEN + value + REGION_CLOSE;
      }
      if (typeof value === 'string') {
        if (sink.text !== null) sink.text += value;
        return REGION_OPEN + escapeHtml(value) + REGION_CLOSE;
      }
      if (value == null || value === false || value === true) return REGION_OPEN + REGION_CLOSE;
      return REGION_OPEN + renderRegionValue(value) + REGION_CLOSE;
    }
    const saved = HK.key;
    try {
      const value = vnode._mapArray ? _mapArrayToArray(vnode) : vnode();
      HK.key = null;
      if (typeof value === 'number') {
        if (sink.text !== null) sink.text += value;
        return REGION_OPEN + value + REGION_CLOSE;
      }
      if (typeof value === 'string') {
        if (sink.text !== null) sink.text += value;
        return REGION_OPEN + escapeHtml(value) + REGION_CLOSE;
      }
      if (value == null || value === false || value === true) return REGION_OPEN + REGION_CLOSE;
      return REGION_OPEN + renderRegionValue(value) + REGION_CLOSE;
    } catch (e) {
      if (!_claimThrow(e)) throw e;
      HK.key = saved;
      HK.key = null;
      return REGION_OPEN + REGION_CLOSE;
    }
  }
  if (vnode === undefined || vnode === false || vnode === true) return '';
  const text = _plainText(vnode);
  if (sink.text !== null) sink.text += String(vnode);
  return out(text);
}

// An option's content in a select scope: its raw inner HTML, else its children.
function optionContent(props, children, render) {
  const rawInner = _resolveInnerHTML(props);
  return rawInner != null ? String(rawInner) : renderElementChildren('option', props, children, render, null);
}

// The members of an array or of an element's children, each with a key
// (a keyed list's, or a vnode's) as a keyed row (what-core hydration-data.js
// _enterRow), and any other that can hold a component or a list (stream.js
// takesSlot) in its slot (a null list), in the frame rendering them. A keyed
// list with no rows still takes its place. Rows and slots are entered once
// keyed rows are tracked (_tracksRows: an app's first server action); until
// then nothing reads them.
function renderChildren(children, render) {
  if (!children) return '';
  const keys = children._keys;
  let out = '';
  if (!_tracksRows()) {
    for (let i = 0; i < children.length; i++) out += render(children[i]);
    return out;
  }
  /** @type {object | null} */
  let list = null;
  if (keys !== undefined && keys.length === 0) _enterRow(undefined, /** @type {object} */ (getServerContext()), { slot: children._slot }, undefined);
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    const key = keys !== undefined ? keys[i] : isVNode(child) ? child.key : null;
    const keyed = key != null || keys !== undefined;
    if (!keyed && !takesSlot(child)) {
      out += render(child);
      continue;
    }
    if (keyed && list === null) list = { slot: children._slot };
    // A render always runs in a context: the root that counts its components.
    const root = /** @type {object} */ (getServerContext());
    const saved = keyed ? _enterRow(undefined, root, list, key) : _enterRow(undefined, root, null, i);
    try {
      out += render(child);
    } finally {
      _leaveRow(undefined, root, saved);
    }
  }
  return out;
}

// A component vnode's call, which the renderers make in its frame
// (_runComponentSync).
function callComponent(vnode) {
  return vnode.tag(_componentProps(vnode));
}

// What a component returned. The renderers ask whether a child is a vnode
// before asking whether it is compiled markup; a component compiled JSX
// placed (ssr-runtime.js gives its vnode a `site`, undefined for one h() or
// the JSX runtime made) mostly returns its compiled markup, so for its output
// the markup is asked first. Either order renders the same.
function renderStringOutput(output, site) {
  if (site === undefined) return _renderString(output);
  return isHtml(output) ? output.render(_renderString, null, _ns) : _renderString(output, _ns, true);
}

function renderHydratableOutput(output, site) {
  if (site === undefined) return _renderHydratable(output);
  return isHtml(output) ? output.render(_renderHydratable, HK, _ns) : _renderHydratable(output, _ns, true);
}

// --- Render to String ---
// Renders a VNode tree to an HTML string. Used for SSR and static gen.

// `options.response` (a createResponse()) is what getResponse() returns to
// the components it renders: read its status, headers and redirect after.
export function renderToString(vnode, options) {
  ensureServerRuntime();
  // See renderToHydratableString: the scope is established by "no scope yet",
  // not by "no document".
  const root = getServerContext();
  if (!root) {
    const response = options && options.response;
    const ctx = createRenderContext(undefined, response ? { response } : undefined);
    const prevRoot = _root;
    _root = ctx;
    try {
      return runWithServerContext(ctx, () => _renderString(vnode));
    } finally {
      _root = prevRoot;
      ctx.release();
    }
  }
  const prevRoot = _root;
  _root = root;
  try {
    return _renderString(vnode);
  } finally {
    _root = prevRoot;
  }
}

// The recursion behind renderToString. Separate from the public entry so the
// render-context lookup above runs once per render, not once per node.
// `ns` when passed by compiled markup (compiled.js) switches namespace if it
// differs from `_ns`; `notHtml` true says the caller found `vnode` is no Html.
function _renderString(vnode, ns, notHtml) {
  if (ns !== undefined && ns !== _ns) return renderIn(_renderString, vnode, ns, notHtml);
  if (typeof vnode === 'object') {
    if (vnode === null) return '';
    if (isVNode(vnode)) {
      const tag = vnode.tag;
      if (typeof tag === 'function') {
        const ctx = _beginComponentSSR(tag);
        const site = /** @type {any} */ (vnode)._site;
        _assignOwnerPath(ctx, ctx._parentCtx, _root, site);
        try {
          const output = !__DEV__ && vnode.children === OWN_PROPS
            ? (vnode.children = NO_CHILDREN, tag(vnode.props))
            : _runComponentSync(ctx, callComponent, vnode);
          return renderStringOutput(output, site);
        } catch (e) {
          return navigatedFrom(e);
        } finally {
          _endComponentSSR(ctx);
        }
      }
      const info = tagInfo(tag, vnode);
      if (info.kind === TAG_SKIPPED) return '';
      if (info.kind === TAG_BOUNDARY) {
        const found = _saveSelect();
        try {
          return renderChildren(vnode.children, _renderString);
        } catch (e) {
          _claimThrow(e);
          const suspended = e && typeof e.then === 'function';
          if (suspended && vnode.tag === '__errorBoundary') throw e;
          if (!suspended && vnode.tag === '__suspense') throw e;
          _restoreSelect(found);
          return _renderString(_boundaryFallback(vnode, suspended ? null : e));
        }
      }
      const { props, children } = vnode;
      if (_ns === null && info.kind <= TAG_VOID) {
        const open = props ? startTag(info, props) : info.start;
        if (info.kind === TAG_VOID) return open;
        const rawInner = _resolveInnerHTML(props);
        if (rawInner != null) return open + String(rawInner) + info.close;
        return open + renderChildren(children, _renderString) + info.close;
      }
      if (tag === 'option') {
        const option = _renderOption(props, asIs, () => optionContent(props, children, _renderString));
        if (option !== null) return option;
      }
      const field = _field(tag, props);
      const attrs = renderAttrs(field ? field.props : props || {});
      const open = `<${tag}${attrs}>`;
      if (VOID_ELEMENTS.has(tag)) return open;
      const rawInner = _resolveInnerHTML(props);
      if (rawInner != null) return `${open}${String(rawInner)}</${tag}>`;
      const lead = _afterOpen(tag, _ns);
      if (_isTextContent(tag, _ns)) return `${open}${lead}${_rawText(tag, children, _ns, field)}</${tag}>`;
      return `${open}${lead}${renderElementChildren(tag, props, children, _renderString, field)}</${tag}>`;
    }
    if (Array.isArray(vnode)) return renderChildren(vnode, _renderString);
    if (notHtml !== true && isHtml(vnode)) return vnode.render(_renderString, null, _ns);
    const text = _plainText(vnode);
    if (sink.text !== null) sink.text += String(vnode);
    return text;
  }
  if (typeof vnode === 'string') {
    if (sink.text !== null) sink.text += vnode;
    return escapeHtml(vnode);
  }
  if (typeof vnode === 'number') {
    if (sink.text !== null) sink.text += vnode;
    return String(vnode);
  }
  if (typeof vnode === 'function') {
    if (vnode._signal) {
      const value = vnode();
      if (typeof value === 'number') {
        if (sink.text !== null) sink.text += value;
        return '' + value;
      }
      if (typeof value === 'string') {
        if (sink.text !== null) sink.text += value;
        return escapeHtml(value);
      }
      if (value == null || value === false || value === true) return '';
      return _renderString(value);
    }
    try {
      const value = vnode._mapArray ? _mapArrayToArray(vnode) : vnode();
      if (typeof value === 'number') {
        if (sink.text !== null) sink.text += value;
        return '' + value;
      }
      if (typeof value === 'string') {
        if (sink.text !== null) sink.text += value;
        return escapeHtml(value);
      }
      if (value == null || value === false || value === true) return '';
      return _renderString(value);
    } catch (e) {
      return navigatedFrom(e);
    }
  }
  if (vnode === undefined || vnode === false || vnode === true) return '';
  const text = _plainText(vnode);
  if (sink.text !== null) sink.text += String(vnode);
  return text;
}

const asIs = (html) => html;

// --- Render to String + collected <head> ---
// Like renderToString, but captures any <Head> tags declared anywhere in the
// tree into a render-scoped sink and returns them as escaped <head> HTML.
//
// Concurrency: renderToString is synchronous, so the render context set by
// runWithServerContext lives within one uninterrupted tick — safe under
// concurrent requests (no two renders interleave in the sync path).
export function renderToStringWithHead(vnode) {
  ensureServerRuntime();
  const ctx = createRenderContext(undefined);
  try {
    const body = runWithServerContext(ctx, () => renderToString(vnode));
    return { body, head: endHeadCollection(ctx.head) };
  } finally {
    ctx.release();
  }
}

// --- Render a page module (loader + component) ---
// Runs the page's `export const loader` (if any) BEFORE the synchronous render,
// so the resolved value is plain data by the time the render reads it. The
// loader receives { params, query, request, signal, response }. Its result is
// passed to the page component as a `loaderData` prop and is readable anywhere
// via useLoaderData(). `signal` aborts when the client goes away; once it has,
// no render starts. `response` (response.js) sets the status, headers or a
// redirect; pass your own as `reqCtx.response` to read them afterwards. A
// loader that redirects skips the render: the page body is left empty.
//
// `pageModule` is `{ default: Component, loader? }` (the shape file-router emits).
export async function renderPage(pageModule, reqCtx = {}) {
  ensureServerRuntime();
  const page = await loadPage(pageModule, reqCtx);
  try {
    const body = runWithServerContext(page.ctx, () => renderToString(page.vnode));
    return { body, head: endHeadCollection(page.ctx.head), loaderData: page.loaderData };
  } finally {
    page.ctx.release();
  }
}

// Run the loader and set up the render: its context, and the vnode to render
// (null when the loader redirected, so nothing renders for nobody). The loader
// receives the render's own signal (context.js), which follows the request's.
// A loader that throws releases the context it would have rendered in.
async function loadPage(pageModule, reqCtx) {
  const Component = pageModule.default || pageModule;
  const { actionState, ...loaderCtx } = reqCtx;
  const response = reqCtx.response || createResponse();
  const ctx = createRenderContext(undefined, {
    signal: reqCtx.signal || (reqCtx.request && reqCtx.request.signal),
    request: reqCtx.request,
    response,
  });
  // What the action of a form posted to this page without JavaScript
  // returned, for that form's useActionState (actions.js formState).
  if (actionState) ctx.actionState = actionState;
  try {
    throwIfAborted(ctx.signal);
    if (typeof pageModule.loader === 'function') {
      // In the request's render context: the queries it prefetches are this
      // request's, and reach its page and its data channel.
      ctx.loaderData = await runWithServerContext(ctx, () => pageModule.loader({ ...loaderCtx, signal: ctx.signal, response }));
    }
    throwIfAborted(ctx.signal);
  } catch (error) {
    ctx.release();
    throw error;
  }
  const loaderData = ctx.loaderData;
  const vnode = response.location ? null : h(Component, { ...(reqCtx.params || {}), loaderData });
  return { ctx, vnode, loaderData };
}

// The query entries the loader filled, landed before the render begins: the
// render's hooks show them, and the document names them (`loaded`) so the
// hydration walk shows the same. Only a document carries them, so only a
// document's render asks.
function loadedPayload(ctx) {
  const keys = _loadedQueries(ctx);
  return keys.length ? { loaded: Object.fromEntries(keys.map((key) => [key, 1])) } : {};
}

// --- Async render (resolves Suspense / createResource data) ---
// Renders with the streaming engine and waits for everything it waits for: a
// resource read inside or outside a <Suspense>, an async component, a lazy()
// component. The body is the settled page, each boundary's content in place
// (or its fallback, for a boundary that could not finish), byte for byte what
// the streamed render shows once every swap has run. Returns the body, the
// collected head (including tags set inside boundaries), and the resolved
// resources for the hydration payload. Rejects with the Error that failed the
// render. `options.onError` is the stream's (default console.error).
export async function renderToStringAsync(vnode, init, options = {}) {
  ensureServerRuntime();
  return renderSettled(vnode, renderContextFrom(init, 'renderToStringAsync(vnode, init)'), options);
}

async function renderSettled(vnode, ctx, options) {
  const body = await renderBuffered(vnode, ctx, options);
  const { resources = {}, owned = {} } = resourcePayload(ctx);
  return { body, head: endHeadCollection(ctx.head), loaderData: ctx.loaderData, resources, owned, ctx, response: ctx.response };
}

// --- Render a complete HTML document (loader + data + head + hydration payload) ---
// The full-stack entry: runs the loader, renders (resolving async resources),
// and emits one consolidated <script id="__what_data"> with { loaderData,
// resources, islandStores } for the client to hydrate from without refetching.
export async function renderDocument(pageModule, reqCtx = {}, options = {}) {
  ensureServerRuntime();
  const { ctx, vnode, loaderData } = await loadPage(pageModule, reqCtx);
  const loaded = loadedPayload(ctx);
  const { body, head } = await renderSettled(vnode, ctx, options);
  ctx.response._commit();
  const payload = {
    loaderData: loaderData ?? null,
    resources: {},
    ...resourcePayload(ctx),
    ...loaded,
    islandStores: getIslandStoresSnapshot(ctx),
  };
  return wrapHtmlDocument({ body, head, payload, options });
}

// --- Streamed document ---
// The same document as renderDocument, streamed: the shell (head, everything
// outside a waiting <Suspense>, the hydration payload and the client entry)
// goes out first and each boundary follows when it is ready (see stream.js).
// Resolves once the loader has run. Await `shellReady` on the result before
// sending a status line; the loader and the shell are what decide it.
export async function renderDocumentStream(pageModule, reqCtx = {}, options = {}) {
  ensureServerRuntime();
  checkStreamOptions(options);
  const { ctx, vnode, loaderData } = await loadPage(pageModule, reqCtx);
  const loaded = loadedPayload(ctx);
  return startStream(vnode, ctx, options, {
    head: true,
    open: (renderCtx) => documentOpen(endHeadCollection(renderCtx.head), options),
    shellData: (renderCtx, sent) => documentData({
      loaderData: loaderData ?? null,
      resources: {},
      ...resourcePayload(renderCtx, sent),
      ...loaded,
      islandStores: getIslandStoresSnapshot(renderCtx),
    }, options),
    close: DOCUMENT_CLOSE,
  });
}

/**
 * @param {object} args
 * @param {string} args.body
 * @param {string} args.head
 * @param {any} args.payload
 * @param {DocumentOptions} [args.options]
 */
function wrapHtmlDocument({ body, head, payload, options = {} }) {
  return documentOpen(head, options) + body + documentData(payload, options) + DOCUMENT_CLOSE;
}

/**
 * @typedef {Record<string, string | boolean | null | undefined>} DocumentAttrMap
 * @typedef {{ lang?: string, htmlAttrs?: DocumentAttrMap, clientEntry?: string, csrfToken?: string, head?: string, viewport?: string | false, bodyClass?: string, bodyAttrs?: DocumentAttrMap, nonce?: string }} DocumentOptions
 */

const DEFAULT_VIEWPORT = 'width=device-width, initial-scale=1';
const VIEWPORT_META_RE = /<meta\b[^>]*[\s/]name\s*=\s*(?:"viewport"|'viewport'|viewport(?=[\s/>]))/i;
const HTML_SKIP_ATTRS = new Set(['lang']);
const BODY_SKIP_ATTRS = new Set(['class']);

function isSafeDocumentAttrName(name) {
  if (typeof name !== 'string' || !SAFE_ATTR_NAME.test(name)) return false;
  const lower = name.toLowerCase();
  if (lower.length > 2 && lower.startsWith('on')) return false;
  if (isRefusedAttr(lower)) return false;
  return true;
}

function mergeClassStrings(a, b) {
  /** @type {string[]} */
  const parts = [];
  for (const raw of [a, b]) {
    if (typeof raw !== 'string') continue;
    for (const token of raw.trim().split(/\s+/)) {
      if (token && !parts.includes(token)) parts.push(token);
    }
  }
  return parts.join(' ');
}

function serializeDocumentAttrs(attrs, skipKeys) {
  if (!attrs || typeof attrs !== 'object') return '';
  /** @type {Map<string, { name: string, value: string | true }>} */
  const normalized = new Map();
  for (const [rawKey, val] of Object.entries(attrs)) {
    if (!isSafeDocumentAttrName(rawKey)) continue;
    const lower = rawKey.toLowerCase();
    if (skipKeys && skipKeys.has(lower)) continue;
    if (val == null) {
      normalized.delete(lower);
      continue;
    }
    if (val === false) {
      if (isEnumeratedAttr(lower)) normalized.set(lower, { name: rawKey, value: 'false' });
      else normalized.delete(lower);
      continue;
    }
    normalized.set(lower, { name: rawKey, value: val === true ? (isEnumeratedAttr(lower) ? 'true' : true) : String(val) });
  }
  let out = '';
  for (const { name, value } of normalized.values()) {
    if (value === true) out += ` ${name}`;
    else out += ` ${name}="${escapeHtml(value)}"`;
  }
  return out;
}

/** @param {string} head @param {DocumentOptions} options */
function documentOpen(head, options) {
  /** @type {string | undefined} */
  let htmlAttrLang;
  if (options.htmlAttrs && typeof options.htmlAttrs === 'object') {
    for (const [key, val] of Object.entries(options.htmlAttrs)) {
      if (key.toLowerCase() === 'lang' && typeof val === 'string' && val.length > 0) {
        htmlAttrLang = val;
      }
    }
  }
  const lang = htmlAttrLang ?? (options.lang || 'en');
  const htmlExtraAttrs = serializeDocumentAttrs(options.htmlAttrs, HTML_SKIP_ATTRS);

  // CSRF auto-provisioning: when the caller (e.g. the deploy adapter with
  // default-on CSRF) passes the per-request token, embed it as the meta tag
  // the client action() wrapper and plain <form> posts read it from.
  const csrfHead = options.csrfToken ? csrfMetaTag(options.csrfToken) : '';
  const extraHead = csrfHead + (options.head || '');
  const hasCustomViewport = VIEWPORT_META_RE.test(head || '') || VIEWPORT_META_RE.test(options.head || '');
  const viewportTag = hasCustomViewport || options.viewport === false
    ? ''
    : `<meta name="viewport" content="${escapeHtml(options.viewport ?? DEFAULT_VIEWPORT)}">`;

  /** @type {string | undefined} */
  let bodyAttrClass;
  if (options.bodyAttrs && typeof options.bodyAttrs === 'object') {
    for (const [key, val] of Object.entries(options.bodyAttrs)) {
      if (key.toLowerCase() === 'class' && typeof val === 'string') {
        bodyAttrClass = val;
      }
    }
  }
  const mergedBodyClass = mergeClassStrings(options.bodyClass, bodyAttrClass);
  const bodyClass = mergedBodyClass ? ` class="${escapeHtml(mergedBodyClass)}"` : '';
  const bodyExtraAttrs = serializeDocumentAttrs(options.bodyAttrs, BODY_SKIP_ATTRS);

  return (
    `<!DOCTYPE html><html lang="${escapeHtml(lang)}"${htmlExtraAttrs}><head>` +
    `<meta charset="utf-8">${viewportTag}` +
    `${head || ''}${extraHead}</head><body${bodyClass}${bodyExtraAttrs}>`
  );
}

/** The hydration payload and the client entry. @param {any} payload @param {DocumentOptions} options */
function documentData(payload, options) {
  const nonce = options.nonce ? ` nonce="${escapeHtml(String(options.nonce))}"` : '';
  const dataScript = `<script id="__what_data" type="application/json"${nonce}>${serializeState(payload)}</script>`;
  const clientScript = options.clientEntry
    ? `<script type="module" src="${escapeHtml(options.clientEntry)}"${nonce}></script>`
    : '';
  return dataScript + clientScript;
}

const DOCUMENT_CLOSE = '</body></html>';

// --- Stream Render ---
export { renderToStream } from './stream.js';

export { ensureServerRuntime, getRequest } from './context.js';
export { createResponse } from './response.js';

// --- Static Site Generation ---

export function definePage(config) {
  return {
    // 'static' = pre-render at build time (default)
    // 'server' = render on each request
    // 'client' = render in browser (SPA)
    // 'hybrid' = static shell + islands
    mode: 'static',
    ...config,
  };
}

// Generate static HTML for a page
export function generateStaticPage(page, data = {}) {
  ensureServerRuntime();
  const ctx = createRenderContext(data);
  // Render the page as a vnode instead of calling the component and handing the
  // result over. `page.component(data)` ran BARE, outside the component frame
  // renderToString establishes, so no component was current and every
  // context-dependent hook threw: useState, useSignal, useEffect, useMemo,
  // useRef, onMount and <Ctx.Provider> all resolve through
  // getCurrentComponent(). One hook anywhere in the page component's own body
  // meant THE documented static-generation entry point could not render it at
  // all, which rules out most real pages.
  //
  // `data` still reaches the component as its props (the same convention
  // renderPage uses), and the body HTML this produces is byte-identical for a
  // page that does not use hooks, so what wrapDocument receives is unchanged.
  let html;
  try {
    html = runWithServerContext(ctx, () => renderToString(h(page.component, data)));
  } finally {
    ctx.release();
  }
  const islands = page.islands || [];

  return wrapDocument({
    title: page.title || '',
    meta: page.meta || {},
    body: html,
    islands,
    scripts: page.mode === 'static' ? [] : page.scripts || [],
    styles: page.styles || [],
    mode: page.mode,
  });
}

function wrapDocument({ title, meta, body, islands, scripts, styles, mode }) {
  const hasCustomViewport = Object.keys(meta).some((name) => name.toLowerCase() === 'viewport');
  const metaTags = Object.entries(meta)
    .map(([name, content]) => `<meta name="${escapeHtml(name)}" content="${escapeHtml(content)}">`)
    .join('\n    ');

  const styleTags = styles
    .map(href => `<link rel="stylesheet" href="${escapeHtml(href)}">`)
    .join('\n    ');

  const islandScript = islands.length > 0 ? `
    <script type="module">
      import { hydrateIslands } from '/@what/islands.js';
      hydrateIslands();
    </script>` : '';

  const scriptTags = scripts
    .map(src => `<script type="module" src="${escapeHtml(src)}"></script>`)
    .join('\n    ');

  const clientScript = mode === 'client' ? `
    <script type="module" src="/@what/client.js"></script>` : '';

  const defaultViewport = hasCustomViewport ? '' : '\n    <meta name="viewport" content="width=device-width, initial-scale=1.0">';

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8">${defaultViewport}
    ${metaTags}
    <title>${escapeHtml(title)}</title>
    ${styleTags}
  </head>
  <body>
    <div id="app">${body}</div>
    ${islandScript}
    ${scriptTags}
    ${clientScript}
  </body>
</html>`;
}

// --- Server Component ---
// Renders on the server, sends HTML to client. No JS shipped.

export function server(Component) {
  Component._server = true;
  return Component;
}
