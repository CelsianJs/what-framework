/**
 * what-react on the server: a React island's HTML (mixed.js ReactIsland).
 *
 * The island's React elements are rendered once, with React's server rules:
 * hooks give their initial values, effects never run, a <Suspense> whose
 * children suspend shows its fallback. What comes out is a tree of what-core
 * vnodes (host elements and text, and native What components as vnodes), which
 * what-server renders and escapes as it renders any other tree, native
 * components inside included.
 *
 * A hydratable render (what-server's renderToHydratableString, the stream)
 * also writes what the browser needs to take that HTML for its own
 * (hydrate.js), and nothing more:
 *
 *   <!--$--><!--/$-->     between two texts, which the HTML parser would
 *                         otherwise read as one text node (React writes
 *                         <!-- --> there)
 *   <!--[]-->…<!--/[]-->  around what native What renders inside the island
 *                         (a native component, a What vnode) and around a
 *                         <Suspense>'s content
 *   <!--$-->…<!--/$-->    around a <Suspense>'s fallback: the browser renders
 *                         that boundary afresh, as React does
 *
 * An <Activity mode="hidden"> writes nothing, as with React: the browser
 * builds its content, hidden (hydrate.js).
 *
 * A plain renderToString writes none of them.
 */

import { h, getOwner } from 'what-core';
import { isVNode, _provide, _currentOwnerPath, getServerContext } from 'what-core/internal';
import { Suspense } from './index.js';
import { _islandIds } from './hooks.js';
import { _serverInstance, _renderOnServer, _childPlaces, nativeType } from './runtime.js';
import { HOST, _hostInstance } from './host.js';
import { attrOf, styleText } from './markup.js';
import { resourceKey, resourceProps } from './host-resources.js';
import { collectResource, withResources, imagePreload } from './resources.js';
import { resourceMarkup } from './server-markup.js';
import { tree, idRoot, idChild, withTree, treeId, afterComponent, slotTree } from './tree-id.js';

/**
 * The vnodes what-server renders for an island's elements `element` (what-react
 * elements), under the compat instance `parent`: a flat list, each text
 * separated from the next.
 */
function serverTree(element, parent) {
  _islandIds(treeId);
  // The island's own instance names its components' ids from
  // its owner path, which a hydratable render gives it. It stands where the
  // island does in native code, so React's useContext of a What context
  // reads the What providers around it, as in the browser.
  const root = _serverInstance(serverTree, null, parent);
  /** @type {any} */ (root)._nativeOwner = getOwner();
  const path = _currentOwnerPath();
  const head = getServerContext()?.head;
  if (head === undefined) return withTree(path === undefined ? null : idRoot('', path.replace(/~/g, '')), () => childList(expand(element, root, false)));
  const resources = new Map();
  const nodes = withResources(resources, () => withTree(path === undefined ? null : idRoot('', path.replace(/~/g, '')), () => childList(expand(element, root, false))));
  if (resources.size !== 0) {
    const hoisted = head.hoisted ??= new Map();
    for (const [key, { tag, props }] of resources) {
      if (!hoisted.has(key)) hoisted.set(key, resourceMarkup(tag, props));
    }
  }
  return nodes;
}

/**
 * An island's HTML when it renders on the server (mixed.js ReactIsland), as
 * a flat array; undefined in the browser, where the island mounts. What-server's
 * hydratable renderers bracket an array a component returns
 * (<!--[]-->…<!--/[]-->), also when it is empty, and hydration hands that
 * bracket to the island whole (runtime.js adoptIsland), a keyed row's
 * included.
 * @param {() => any} view
 * @returns {any[] | undefined}
 */
export function serverIsland(view) {
  if (typeof document !== 'undefined' && getServerContext() == null) return undefined;
  const parent = _hostInstance();
  try {
    return serverTree(view(), parent);
  } catch (error) {
    // A hook that found no component rendering was not called by this
    // runtime's render: the server loaded two copies of what-react (a bundle
    // that inlines one and imports another), or native code called a React
    // hook. Every island of the page would come out empty, so the render
    // fails instead.
    if (error && error.code === 'ERR_HOOK_OUTSIDE_RENDER') {
      error.message = `[what-react] A React island cannot render on the server. If the server bundle holds two copies of what-react, keep what-react in Vite's ssr.noExternal (reactCompat() puts it there). ${error.message}`;
      throw error;
    }
    // The island renders in the browser instead; the page still renders.
    // Said in production too: the server's HTML is missing this island.
    console.warn('[what-react] A React island could not render on the server, so it renders in the browser:', error && error.message ? error.message : error);
    return [null];
  }
}

/**
 * A vnode's tag as the compat runtime marks it: a compat component's bridge
 * carries the React function (runtime.js), a native wrapper its What
 * component (mixed.js).
 * @typedef {Function & { _compatType?: CompatTag, _whatNative?: unknown, _getNative?: () => unknown, _activity?: boolean }} CompatTag
 */

function expand(v, parent, svg) {
  if (v == null || typeof v === 'boolean') return null;
  const type = typeof v;
  if (type === 'string' || type === 'number' || type === 'bigint') return String(v);
  // A native accessor placed in React elements: what-server reads it.
  if (type === 'function') return v;
  if (Array.isArray(v)) return v.map((child, i) => withTree(idChild(tree, v.length, i), () => expand(child, parent, svg)));
  if (type !== 'object' || !isVNode(v)) return typeof v?.nodeType === 'number' ? null : String(v);
  const tag = v.tag;
  if (typeof tag === 'string') {
    if (tag === '__portal') return null; // portals render on the client, as in React
    if (tag === '__suspense' || tag === '__errorBoundary') return v; // What's own boundaries
    return element(v, parent, svg);
  }
  if (typeof tag !== 'function') return null;
  const compatTag = /** @type {CompatTag} */ (tag);
  const renderFn = compatTag._compatType;
  // A native vnode: what-server renders it, bracketed.
  if (renderFn === undefined && !/** @type {{ _compat?: boolean }} */ (v)._compat) return h(Native, { children: v });
  const component = renderFn || compatTag;
  const nativeTag = nativeType(component);
  if (nativeTag !== undefined) {
    const Comp = nativeTag._whatNative === true ? nativeTag._getNative() : nativeTag._whatNative;
    return nativeComponent(Comp, nativeTag, v.props || {}, parent, svg);
  }
  if (component._activity === true) return v.props?.mode === 'hidden' ? null : expand(v.props?.children, parent, svg);
  return reactComponent(component, v.props || {}, parent, svg);
}

function reactComponent(type, props, parent, svg) {
  const inst = _serverInstance(type, props, parent);
  if (type === Suspense) {
    // React's server rules: a <Suspense> whose children suspend shows its
    // fallback. Each is marked, so the browser knows which it hydrates.
    let content;
    try {
      content = childList(expand(props.children, inst, svg));
    } catch (error) {
      if (error === null || typeof error !== 'object' || typeof error.then !== 'function') throw error;
      const fallback = childList(expand(props.fallback ?? null, inst, svg));
      return () => fallback;
    }
    return h(Native, { children: content });
  }
  const children = _renderOnServer(inst);
  return withTree(afterComponent(tree, inst), () => expand(children, inst, svg));
}

// A native component a React tree renders: what-server renders it, under a
// frame that names its compat host, so a React island inside it finds the
// React context above.
export function nativeComponent(Comp, type, props, parent, svg) {
  _islandIds(treeId);
  const inst = _serverInstance(type, props, parent);
  const plain = {};
  const at = inst._nativeIdTree = tree;
  let slots = 0;
  // React elements a native component is handed, as the browser hands them
  // over (mixed.js createLeaf): one placeholder, or an array of one per
  // child. Each is a reactive child, which what-server writes between region
  // markers (<!--$-->…<!--/$-->), around what its elements render: the
  // browser's placeholder takes that region for its own as the native
  // component hydrates (mixed.js CompatSlot), and no list around it reads
  // its markers as its own (an array's are <!--[]-->). Each numbers its ids
  // behind a path of its own (slotTree), in the order the browser's
  // placeholders take theirs.
  const slot = (child) => {
    const content = withTree(slotTree(at, slots++), () => childList(expand(child, inst, svg)));
    return () => content;
  };
  for (const key in props) {
    const value = props[key];
    if (key === 'key' || key === 'ref') continue;
    plain[key] = !isElementLike(value) ? value : Array.isArray(value) ? _childPlaces(value).map((place) => slot(place.child)) : slot(value);
  }
  return h(NativeHost, { host: inst, Comp, props: plain });
}

// Its output is an array: what-server brackets it, and the browser finds
// where the native component's nodes end.
function NativeHost(props) {
  _provide(HOST, props.host);
  return [h(props.Comp, props.props)];
}

// What native What renders inside an island (a native vnode, a <Suspense>'s
// content), as an array: bracketed.
function Native(props) {
  const content = props.children;
  return Array.isArray(content) ? content : [content];
}

// Neither takes a step in the owner paths of the native components below
// (what-core hydration-data.js): they are this file's, not the app's.
/** @type {any} */ (NativeHost)._lowered = true;
/** @type {any} */ (Native)._lowered = true;

function isElementLike(value) {
  if (value == null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(isElementLike);
  return isVNode(value);
}

// Text that ends a hydratable render's text node: two texts in a row would
// be one in the browser's DOM. A plain render writes nothing for it.
const SEPARATOR = () => '';

// The elements whose content is raw text, in which no marker can stand.
const RAW_TEXT = new Set(['script', 'style', 'title', 'textarea', 'noscript', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext']);

// `kids` (expanded children, arrays nested as components returned them) as
// one flat list without holes, a separator between two texts unless
// `joined` (raw text). An empty text writes nothing, so it is left out.
function childList(kids, joined = false) {
  const out = [];
  pushChild(kids, out, joined);
  return out;
}

function pushChild(kid, out, joined) {
  if (kid == null || kid === '') return;
  if (Array.isArray(kid)) {
    for (let i = 0; i < kid.length; i++) pushChild(kid[i], out, joined);
    return;
  }
  if (!joined && typeof kid === 'string' && out.length > 0 && typeof out[out.length - 1] === 'string') out.push(SEPARATOR);
  out.push(kid);
}

// --- Host elements: React's props as HTML attributes ---

const DROPPED = new Set(['children', 'key', 'ref', 'suppressHydrationWarning', 'suppressContentEditableWarning', 'defaultValue', 'defaultChecked', 'innerHTML']);

function element(v, parent, svg) {
  const tag = v.tag;
  const inSvg = (svg || tag === 'svg') && tag !== 'foreignObject';
  const props = v.props || {};
  if (!svg && tag !== 'svg' && tag !== 'math') {
    const head = getServerContext()?.head;
    if (head !== undefined) {
      const key = resourceKey(tag, props);
      if (key !== null && collectResource(key, tag, resourceProps(tag, props))) return null;
      if (tag === 'img') imagePreload(props);
    }
  }
  const attrs = {};
  for (const key in props) {
    const value = props[key];
    if ((key === 'action' || key === 'formAction') && typeof value === 'function') {
      // A function action runs once the island has hydrated: until then the
      // guard (React's) keeps a submit from sending the fields to the page's
      // own URL, and the page's capture script keeps it for then.
      attrs[key] = FORM_GUARD;
      if (key === 'formAction') actions = true;
      continue;
    }
    if (DROPPED.has(key) || typeof value === 'function') continue; // handlers attach on the client
    if (key === 'dangerouslySetInnerHTML') {
      if (value && value.__html != null) attrs.innerHTML = { __html: String(value.__html) };
      continue;
    }
    if (key === 'style' && value !== null && typeof value === 'object') {
      const css = styleText(value);
      if (css) attrs.style = css;
      continue;
    }
    // A field's state: what-server writes it as a field shows it.
    if ((key === 'value' || key === 'checked') && FIELDS.has(tag)) {
      attrs[key] = value;
      continue;
    }
    const attr = attrOf(key, value, tag, inSvg);
    if (attr !== null) attrs[attr[0]] = attr[1];
  }
  // An uncontrolled field's initial value is its value in the HTML.
  if (props.value === undefined && props.defaultValue !== undefined && (tag === 'input' || tag === 'select')) attrs.value = props.defaultValue;
  if (props.checked === undefined && props.defaultChecked !== undefined && tag === 'input') attrs.checked = props.defaultChecked;
  let kids = v._compat ? props.children : v.children !== undefined ? v.children : props.children;
  if (tag === 'textarea') {
    const text = props.value ?? props.defaultValue;
    delete attrs.value;
    kids = text != null ? [String(text)] : kids;
  }
  if (tag === 'form') {
    const outer = actions;
    actions = false;
    const out = childList(expand(kids, parent, inSvg));
    // The capture script, once a page: its last child, which hydration
    // leaves where it is (a form keeps nodes the client does not render).
    if ((actions || attrs.action === FORM_GUARD) && captureScript()) out.push(h('script', captureProps()));
    actions = outer;
    return h(tag, attrs, ...out);
  }
  // What a <noscript> holds renders on the server only: its ids are apart.
  const out = tag === 'noscript' ? withTree(tree === null ? null : { ...tree, prefix: tree.prefix + 'N-' }, () => expand(kids, parent, inSvg)) : expand(kids, parent, inSvg);
  return h(tag, attrs, ...childList(out, RAW_TEXT.has(tag)));
}

// ---- A form submitted before its island hydrates ----
// React 19's way: the action is a javascript: URL that only throws, and a
// small script, once a page, takes a submit of such a form before the page
// has hydrated (preventDefault) and keeps its form, its submitter and its
// data. Once the island hydrates, what-react runs the action with that data
// (hydrate.js replaySubmits), as React replays it into useActionState.
const FORM_GUARD = "javascript:throw new Error('React form unexpectedly submitted.')";
const CAPTURE = `(function(){var d=document;if(d.$$whatForms)return;d.$$whatForms=[];addEventListener("submit",function(e){if(e.defaultPrevented)return;var f=e.target,s=e.submitter,a=f.getAttribute("action"),b;if(s&&s.getAttribute("formaction")!=null)a=s.getAttribute("formaction");if(a!==${JSON.stringify(FORM_GUARD)})return;e.preventDefault();try{b=new FormData(f,s)}catch(x){b=new FormData(f);if(s&&s.name)b.append(s.name,s.value)}d.$$whatForms.push(f,s,b)})})()`;

// Whether a function action was rendered since the enclosing <form> began.
let actions = false;
/** @type {WeakSet<object>} the server renders that wrote the capture script */
const captured = new WeakSet();

// True the first time a render asks (always, outside a request's context:
// the script does nothing a second time).
function captureScript() {
  const context = getServerContext();
  if (context == null || typeof context !== 'object') return true;
  if (captured.has(context)) return false;
  captured.add(context);
  return true;
}

// The capture script carries the render's nonce (what-server's `nonce`
// option), so a Content Security Policy that allows the page's scripts by
// their nonce runs it.
function captureProps() {
  const context = getServerContext();
  const nonce = context != null && typeof context === 'object' ? context.nonce : undefined;
  return nonce ? { nonce, innerHTML: { __html: CAPTURE } } : { innerHTML: { __html: CAPTURE } };
}

const FIELDS = new Set(['input', 'select', 'textarea', 'option']);
