import { untrack } from 'what-core';
import { isVNode } from 'what-core/internal';
import { Suspense, version, use } from './index.js';
import { _islandIds } from './hooks.js';
import { VOID, RAW, escape, attributes, safeRaw, resourceMarkup } from './server-markup.js';
import { _serverInstance, _renderOnServer, nativeType } from './runtime.js';
import { withTree } from './tree-id.js';
import { pushId, serverId, afterServerComponent, mixedTreeId } from './server-tree-id.js';
import { resourceKey, resourceProps } from './host-resources.js';
import { withResources, imagePreload } from './resources.js';
import { FORM_GUARD, CAPTURE } from './form-capture.js';
import { nativeComponent } from './server.js';

export { version };

const json = (value) => JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const isThenable = (value) => value != null && typeof value.then === 'function';

function nonceAttr(options) {
  return options.nonce == null ? '' : ' nonce="' + escape(options.nonce) + '"';
}

function script(code, options) {
  return '<script' + nonceAttr(options) + '>' + code + '</script>';
}

function bootstrap(options) {
  let out = '';
  if (options.bootstrapScriptContent != null) out += script(String(options.bootstrapScriptContent).replace(/<\/?script/gi, (text) => text.replace(/s/i, (letter) => letter === 'S' ? '\\u0053' : '\\u0073')), options);
  for (const item of options.bootstrapScripts ?? []) out += bootstrapFile(item, false, options);
  for (const item of options.bootstrapModules ?? []) out += bootstrapFile(item, true, options);
  return out;
}

function bootstrapFile(item, module, options) {
  const { src, integrity, crossOrigin } = typeof item === 'string' ? { src: item } : item;
  return '<script ' + (module ? 'type="module"' : 'async=""') + nonceAttr(options) + ' src="' + escape(src) + '"'
    + (integrity == null ? '' : ' integrity="' + escape(integrity) + '"')
    + (crossOrigin == null ? '' : ' crossorigin="' + escape(crossOrigin) + '"') + '></script>';
}

function state(stream, options, hydratable = true) {
  return { options, prefix: options.identifierPrefix ?? '', stream, hydratable, next: 0, emitted: new Set(), imageCount: 0, buffered: false };
}

function segment() {
  return { resources: new Map(), pending: [], chunks: [], parts: [], unflushed: 0, text: false, images: 0, captureForms: false };
}

function sealChunks(out) {
  out.parts.push(out.chunks.join(''));
  out.chunks.length = 0;
}

function markup(out) {
  if (out.parts.length === 0) return out.chunks.join('');
  if (out.chunks.length !== 0) sealChunks(out);
  return out.parts.join('');
}

function appendText(out, text, request, raw) {
  if (text === '') return;
  if (out.text && request.hydratable && !raw) out.chunks.push('<!-- -->');
  out.chunks.push(raw ? text : escape(text));
  out.text = true;
}

function appendMarkup(out, markup) {
  if (markup === '') return;
  out.chunks.push(markup);
  out.text = false;
}

function render(value, parent, path, env, out, request) {
  if (value == null || typeof value === 'boolean' || typeof value === 'symbol' || typeof value === 'function') return;
  if (typeof value !== 'object') {
    appendText(out, String(value), request, env.raw);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      render(value[i], parent, pushId(path, value.length, i), env, out, request);
      if (out.chunks.length >= 1024 && out.unflushed === 0) sealChunks(out);
    }
    return;
  }
  if (isThenable(value)) {
    if (value.status === 'fulfilled') return render(value.value, parent, path, env, out, request);
    if (value.status === 'rejected') throw value.reason;
    return render(use(value), parent, path, env, out, request);
  }
  if (!isVNode(value)) {
    if (typeof value[Symbol.iterator] === 'function') return render(Array.from(value), parent, path, env, out, request);
    throw new Error('Objects are not valid as a React child.');
  }
  const { tag, props, _compat } = /** @type {any} */ (value);
  if (tag === '__portal') throw new Error('Portals are not supported by the server renderer.');
  if (typeof tag === 'string') {
    host(tag, props, _compat ? props.children : value.children ?? props.children, parent, path, env, out, request);
    return;
  }
  if (typeof tag !== 'function') throw new Error('Invalid element type.');
  const type = tag._compatType || tag;
  if (type === Suspense) {
    boundary(props, parent, path, env, out, request);
    return;
  }
  if (type._activity === true) {
    // React's: hidden content is left out (the browser renders it, hidden),
    // and a hydratable render marks the shown content.
    if (props.mode === 'hidden') return;
    if (request.hydratable) appendMarkup(out, '<!--&-->');
    render(props.children, parent, path, env, out, request);
    if (request.hydratable) appendMarkup(out, '<!--/&-->');
    return;
  }
  const native = nativeType(type);
  if (native !== undefined) {
    const Comp = native._whatNative === true ? native._getNative() : native._whatNative;
    const renderHost = request.hydratable ? Comp._whatHydratable : Comp._whatString;
    if (renderHost !== undefined) {
      const host = withTree(mixedTreeId(path, request.prefix), () => nativeComponent(Comp, type, props, parent, env.svg));
      appendMarkup(out, renderHost(host));
      return;
    }
  }
  const inst = _serverInstance(type, props, parent, path, request.prefix);
  const children = _renderOnServer(inst);
  render(children, inst, afterServerComponent(path, inst), env, out, request);
}

function merge(out, child) {
  for (const [key, resource] of child.resources) {
    if (!out.resources.has(key)) out.resources.set(key, resource);
  }
  out.images += child.images;
  if (child.captureForms) out.captureForms = true;
  for (const pending of child.pending) out.pending.push(pending);
}

function branch(children, parent, path, env, request) {
  const out = segment();
  withResources(out.resources, () => withTree(null, () => untrack(() => render(children, parent, path, env, out, request))));
  return out;
}

function boundary(props, parent, path, env, out, request) {
  let content;
  try {
    content = branch(props.children, parent, path, env, request);
  } catch (error) {
    const pending = isThenable(error);
    if (pending && request.buffered) {
      const placeholder = '<!--what:prerender:' + (request.next++).toString(32) + '-->';
      out.pending.push({ placeholder, error, props, parent, path, env });
      appendMarkup(out, placeholder);
      return;
    }
    const fallback = branch(props.fallback, parent, path, env, request);
    const id = pending && request.stream !== null ? request.options.identifierPrefix ?? '' : null;
    const marker = id === null ? null : id + 'what-B:' + (request.next++).toString(32);
    if (marker !== null) out.pending.push({ marker, error, props, parent, path, env });
    if (!pending) request.options.onError?.(error);
    merge(out, fallback);
    appendMarkup(out, request.hydratable
      ? marker === null ? '<!--$!--><template></template>' + markup(fallback) + '<!--/$-->'
        : '<!--$?--><template id="' + escape(marker) + '"></template>' + markup(fallback) + '<!--/$-->'
      : markup(fallback));
    return;
  }
  merge(out, content);
  if (request.hydratable) appendMarkup(out, '<!--$-->' + markup(content) + '<!--/$-->');
  else appendMarkup(out, markup(content));
}

// The tags checked already (React caches them too), bounded.
const validTags = new Set();

function host(tag, props, children, parent, path, env, out, request) {
  if (!validTags.has(tag)) {
    if (!/^[A-Za-z][A-Za-z0-9:_\-.]*$/.test(tag)) throw new Error('Invalid tag: ' + tag);
    if (validTags.size < 1024) validTags.add(tag);
  }
  const svg = env.svg || tag === 'svg';
  const foreign = svg || env.math || tag === 'math';
  const key = foreign || env.inert ? null : resourceKey(tag, props);
  if (key !== null) {
    if (!out.resources.has(key)) out.resources.set(key, { tag, props: resourceProps(tag, props), children });
    return;
  }
  if (!foreign && !env.inert && tag === 'img' && !env.picture
      && (props.fetchPriority === 'high' || request.imageCount + out.images < 10)
      && imagePreload(props)) out.images++;
  const raw = props.dangerouslySetInnerHTML;
  if (raw != null && (typeof raw !== 'object' || !('__html' in raw) || children != null)) {
    throw new Error('Only one of children or dangerouslySetInnerHTML may be set.');
  }
  if (tag === 'input') props = { ...props, checked: props.checked ?? props.defaultChecked, value: props.value ?? props.defaultValue };
  if (tag === 'textarea') {
    children = props.value ?? props.defaultValue ?? children;
    props = { ...props, value: undefined };
  }
  let select = env.select;
  if (tag === 'select') {
    select = props.value ?? props.defaultValue;
    props = { ...props, value: undefined };
  } else if (tag === 'option' && select != null) {
    const value = String(props.value ?? optionText(children));
    props = { ...props, selected: Array.isArray(select) ? select.some((item) => String(item) === value) : String(select) === value };
  }
  let action = '';
  if (tag === 'form' && typeof props.action === 'function') action = 'action';
  else if ((tag === 'button' || tag === 'input') && typeof props.formAction === 'function') action = 'formaction';
  if (action && request.hydratable && !env.inert) out.captureForms = true;
  const guard = action ? ' ' + action + '="' + escape(FORM_GUARD) + '"' : '';
  const open = '<' + tag + attributes(tag, props, svg) + guard;
  if (VOID.has(tag)) {
    if (children != null || raw != null) throw new Error(tag + ' is a void element.');
    appendMarkup(out, open + '/>');
    return;
  }
  if (raw == null && (children == null || typeof children === 'string' || typeof children === 'number')
      && !RAW.has(tag) && tag !== 'pre' && tag !== 'listing' && tag !== 'textarea') {
    appendMarkup(out, open + '>' + (children == null ? '' : escape(children)) + '</' + tag + '>');
    return;
  }
  appendMarkup(out, open + '>');
  const contentStart = out.chunks.length;
  const rawText = RAW.has(tag);
  const doubleLeadingNewline = tag === 'textarea' || tag === 'pre' || tag === 'listing';
  const keepChunks = rawText || doubleLeadingNewline;
  if (keepChunks) out.unflushed++;
  if (raw?.__html != null) appendMarkup(out, String(raw.__html));
  else {
    const childSvg = svg && tag !== 'foreignObject';
    const math = env.math || tag === 'math';
    const picture = env.picture || tag === 'picture';
    const inert = env.inert || tag === 'noscript' || tag === 'template';
    const changed = childSvg !== env.svg || math !== env.math || select !== env.select
      || picture !== env.picture || inert !== env.inert || rawText !== env.raw;
    render(children, parent, path, changed ? { svg: childSvg, math, select, picture, inert, raw: rawText } : env, out, request);
  }
  if (keepChunks) out.unflushed--;
  if (rawText) {
    const content = out.chunks.splice(contentStart).join('');
    out.chunks.push(safeRaw(tag, content));
  }
  if (doubleLeadingNewline && out.chunks[contentStart]?.[0] === '\n') {
    out.chunks[contentStart] = '\n' + out.chunks[contentStart];
  }
  appendMarkup(out, '</' + tag + '>');
}

function optionText(children) {
  if (Array.isArray(children)) return children.map(optionText).join('');
  return typeof children === 'string' || typeof children === 'number' ? String(children) : '';
}

function renderResources(out, request) {
  let html = '';
  if (out.captureForms && !request.emitted.has(CAPTURE)) {
    request.emitted.add(CAPTURE);
    html = script(CAPTURE + ';document.currentScript.remove()', request.options);
  }
  if (out.resources.size === 0) return html;
  const resources = [...out.resources].sort(([, a], [, b]) => order(a) - order(b));
  for (const [key, { tag, props, children }] of resources) {
    if (request.emitted.has(key)) continue;
    request.emitted.add(key);
    html += resourceMarkup(tag, props, children);
  }
  request.imageCount += out.images;
  return html;
}

function order({ tag, props }) {
  if (tag === 'meta' && props.charSet != null) return 0;
  if (tag === 'meta' && props.name === 'viewport') return 1;
  if (tag === 'link' && (props.rel === 'preconnect' || props.rel === 'dns-prefetch')) return 2;
  if (tag === 'link' && props.rel === 'preload' && props.as === 'image') return 3;
  if (props['data-precedence'] != null) return 4;
  return 5;
}

const ROOT_ENV = { raw: false, svg: false, math: false, select: null, picture: false, inert: false };

function assemble(out, request) {
  const head = renderResources(out, request);
  const html = markup(out);
  out.chunks.length = out.parts.length = 0;
  const firstTag = html.slice(0, 6).toLowerCase();
  if (firstTag !== '<html ' && firstTag !== '<html>') return { pending: out.pending, html: head + html };
  const withHead = /<\/head>/i.test(html)
    ? html.replace(/<\/head>/i, (end) => head + end)
    : html.replace(/^<html[^>]*>/i, (start) => start + '<head>' + head + '</head>');
  // A stream writes the document's doctype; a string render leaves it to its caller, as React's do.
  return { pending: out.pending, html: (request.stream === null ? '' : '<!DOCTYPE html>') + withHead };
}

function shell(element, request) {
  _islandIds(serverId);
  return assemble(branch(element, null, 1, ROOT_ENV, request), request);
}

function renderSync(children, options, hydratable) {
  try {
    return shell(children, state(null, options, hydratable)).html;
  } catch (error) {
    if (!isThenable(error)) throw error;
    throw new Error('A component suspended outside a Suspense boundary during a synchronous render.', { cause: error });
  }
}

export function renderToString(children, options = {}) {
  return renderSync(children, options, true);
}

export function renderToStaticMarkup(children, options = {}) {
  return renderSync(children, options, false);
}

// Each patch targets the template left by its own boundary. Contextual
// parsing matters for boundaries inside SVG, tables and selects.
function replaceBoundary(id, html, head) {
  if (head) {
    const headRange = document.createRange();
    headRange.selectNodeContents(document.head);
    document.head.appendChild(headRange.createContextualFragment(head));
  }
  const anchor = document.getElementById(id);
  if (anchor === null) return;
  const open = /** @type {Comment | null} */ (anchor.previousSibling);
  if (open?.nodeType !== 8 || open.data !== '$?') return;
  if (html === null) {
    open.data = '$!';
    return;
  }
  let depth = 0;
  let end = /** @type {Comment | null} */ (anchor.nextSibling);
  for (; end !== null; end = /** @type {Comment | null} */ (end.nextSibling)) {
    if (end.nodeType !== 8) continue;
    if (end.data === '/$' && depth-- === 0) break;
    if (end.data === '$' || end.data === '$?' || end.data === '$!') depth++;
  }
  if (end === null) return;
  const range = document.createRange();
  range.setStartAfter(open);
  range.setEndBefore(end);
  const fragment = range.createContextualFragment(html);
  range.deleteContents();
  end.parentNode?.insertBefore(fragment, end);
  open.data = '$';
}

function patch(marker, html, options, head = '') {
  return script('(' + replaceBoundary.toString() + ')(' + json(marker) + ',' + json(html) + ',' + json(head) + ');document.currentScript.remove()', options);
}

function streamRequest(children, options, callbacks) {
  const tasks = new Set();
  const request = state(tasks, options);
  let stopped = false;
  let ready = false;
  let closing = '';
  let abortReason;
  const signal = options.signal;
  const onAbort = () => abort(signal.reason);
  const cleanup = () => signal?.removeEventListener('abort', onAbort);

  function finish() {
    if (stopped || !ready || tasks.size !== 0) return;
    if (closing) callbacks.write(closing);
    callbacks.finish();
    stopped = true;
    cleanup();
  }

  function fatal(error) {
    if (stopped) return;
    stopped = true;
    cleanup();
    tasks.clear();
    callbacks.fail(error);
  }

  function enqueue(pending) {
    for (const task of pending) {
      tasks.add(task);
      wait(task, task.error);
    }
  }

  function wait(task, promise) {
    Promise.resolve(promise).then(
      () => retry(task),
      () => retry(task),
    );
  }

  function retry(task) {
    if (stopped || !tasks.has(task)) return;
    try {
      let content;
      try {
        content = branch(task.props.children, task.parent, task.path, task.env, request);
      } catch (error) {
        if (isThenable(error)) {
          if (task.error === error && task.retried) throw new Error('The boundary repeatedly suspended on the same settled thenable.', { cause: error });
          task.error = error;
          task.retried = true;
          wait(task, error);
          return;
        }
        options.onError?.(error);
        callbacks.write(patch(task.marker, null, options));
      }
      if (content !== undefined) {
        const head = renderResources(content, request);
        callbacks.write(patch(task.marker, markup(content), options, head));
        enqueue(content.pending);
      }
      tasks.delete(task);
      finish();
    } catch (error) {
      fatal(error);
    }
  }

  function abort(reason = new Error('The render was aborted.')) {
    if (stopped) return;
    abortReason = reason;
    try {
      options.onError?.(reason);
      if (!ready) {
        fatal(reason);
        return;
      }
      for (const { marker } of tasks) callbacks.write(patch(marker, null, options));
      tasks.clear();
      finish();
    } catch (error) {
      fatal(error);
    }
  }

  function failShell(error) {
    let failure = error;
    if (error !== abortReason) {
      try { options.onError?.(error); } catch (reported) { failure = reported; }
    }
    fatal(failure);
  }

  let rootWait;
  function start() {
    if (stopped) return;
    try {
      if (signal?.aborted) {
        onAbort();
        return;
      }
      const out = shell(children, request);
      const boot = bootstrap(options);
      if (out.html.startsWith('<!DOCTYPE html>')) {
        const tail = /<\/body><\/html>$/i.exec(out.html);
        if (tail !== null) {
          closing = tail[0];
          out.html = out.html.slice(0, tail.index);
        }
      }
      callbacks.write(out.html + boot);
      if (stopped) return;
      enqueue(out.pending);
      ready = true;
      callbacks.shell();
      finish();
    } catch (error) {
      if (isThenable(error) && !stopped) {
        if (rootWait !== error) {
          rootWait = error;
          Promise.resolve(rootWait).then(start, start);
          return;
        }
        failShell(new Error('The root repeatedly suspended on the same settled thenable.', { cause: error }));
      } else failShell(error);
    }
  }
  if (signal != null) signal.addEventListener('abort', onAbort, { once: true });
  queueMicrotask(start);

  return {
    abort,
    cancel() {
      stopped = true;
      tasks.clear();
      cleanup();
    },
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((pass, fail) => { resolve = pass; reject = fail; });
  return { promise, resolve, reject };
}

function createByteStream(children, options) {
  const shell = deferred();
  const all = deferred();
  // Either promise may be dropped when the caller only consumes the other.
  shell.promise.catch(() => {});
  all.promise.catch(() => {});
  const encoder = new TextEncoder();
  let request;
  let ready = false;
  const stream = new ReadableStream({
    start(controller) {
      request = streamRequest(children, options, {
        write: (html) => { if (html) controller.enqueue(encoder.encode(html)); },
        shell: () => {
          ready = true;
          shell.resolve(stream);
          options.onShellReady?.();
        },
        finish: () => {
          options.onAllReady?.();
          controller.close();
          all.resolve();
        },
        fail: (error) => {
          controller.error(error);
          shell.reject(error);
          all.reject(error);
          if (!ready) options.onShellError?.(error);
        },
      });
    },
    cancel() {
      request.cancel();
    },
  });
  return { shell: shell.promise, stream: Object.assign(stream, { allReady: all.promise }), request };
}

export function renderToReadableStream(children, options = {}) {
  return createByteStream(children, options).shell;
}

export function renderToPipeableStream(children, options = {}) {
  const { stream, request } = createByteStream(children, options);
  let started = false;
  return {
    pipe(destination) {
      if (started) throw new Error('The render stream can only be piped to one destination.');
      started = true;
      const reader = stream.getReader();
      const cancel = () => { void reader.cancel(); };
      destination.once('close', cancel);
      destination.once('error', cancel);
      const pump = async () => {
        try {
          while (!destination.destroyed) {
            const { done, value } = await reader.read();
            if (done) {
              if (!destination.destroyed) destination.end();
              break;
            }
            if (!destination.write(value)) await new Promise((resolve) => {
              const resume = () => {
                destination.off('drain', resume);
                destination.off('close', resume);
                destination.off('error', resume);
                resolve(undefined);
              };
              destination.once('drain', resume);
              destination.once('close', resume);
              destination.once('error', resume);
            });
          }
        } catch (error) {
          destination.destroy(error instanceof Error ? error : new Error(String(error), { cause: error }));
        } finally {
          destination.off('close', cancel);
          destination.off('error', cancel);
          reader.releaseLock();
        }
      };
      void pump();
      return destination;
    },
    abort: request.abort,
  };
}

async function complete(out, request) {
  const children = await Promise.all(out.pending.map(async (task) => {
    const { props, parent, path, env } = task;
    let wait = task.error;
    for (;;) {
      await settled(wait, request.options.signal);
      try {
        const content = branch(props.children, parent, path, env, request);
        await complete(content, request);
        return { placeholder: task.placeholder, html: '<!--$-->' + markup(content) + '<!--/$-->', content };
      } catch (error) {
        if (request.options.signal?.aborted) throw request.options.signal.reason;
        if (isThenable(error) && error !== wait) {
          wait = error;
          continue;
        }
        request.options.onError?.(error);
        const content = branch(props.fallback, parent, path, env, request);
        await complete(content, request);
        return { placeholder: task.placeholder, html: '<!--$!--><template></template>' + markup(content) + '<!--/$-->', content };
      }
    }
  }));
  out.pending.length = 0;
  if (children.length === 0) return;
  const replacements = new Map();
  for (const { placeholder, html, content } of children) {
    replacements.set(placeholder, html);
    merge(out, content);
  }
  for (const parts of [out.parts, out.chunks]) {
    for (let i = 0; i < parts.length; i++) {
      parts[i] = parts[i].replace(/<!--what:prerender:[0-9a-v]+-->/g, (marker) => replacements.get(marker) ?? marker);
    }
  }
}

function settled(promise, signal) {
  const ready = Promise.resolve(promise).then(() => {}, () => {});
  if (signal == null) return ready;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    ready.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(undefined);
    });
  });
}

export async function _prerender(children, options = {}) {
  const request = state(new Set(), options);
  request.buffered = true;
  _islandIds(serverId);
  if (options.signal?.aborted) throw options.signal.reason;
  const out = branch(children, null, 1, ROOT_ENV, request);
  await complete(out, request);
  const data = new TextEncoder().encode(assemble(out, request).html + bootstrap(options));
  const prelude = new ReadableStream({ start(controller) { controller.enqueue(data); controller.close(); } });
  return { prelude, postponed: null };
}

export default { renderToString, renderToStaticMarkup, renderToReadableStream, renderToPipeableStream, version };
