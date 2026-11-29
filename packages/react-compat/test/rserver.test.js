import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { installDOM } from '../../../test-utils/dom.js';
import * as React from '../src/index.js';
import { hydrateRoot, flushSync, prefetchDNS, preconnect, preload, preloadModule, preinit, preinitModule } from '../src/dom.js';
import { renderToStaticMarkup, renderToString, renderToReadableStream, renderToPipeableStream } from '../src/dom-server.js';

const e = React.createElement;
installDOM();

import { idsScene, markupScene, resourceScene, activityScene, documentScene } from './_helpers/rserver-corpus.mjs';

test('synchronous rendering preserves fields and tree ids and writes hydratable boundaries', () => {
  const options = { identifierPrefix: 'app-' };
  const html = renderToString(markupScene(React), options);
  assert.match(html, /<p class="x" title="&quot;&lt;&amp;&#x27;" style="margin-top:4px">a<!-- -->2<!-- -->&amp;<\/p>/);
  assert.match(html, /<option value="two" selected="">Two<\/option>/);
  assert.match(html, /<!--\$--><main><section id="_app-R_7_"><input aria-describedby="_app-R_n_" id="_app-R_nH1_"\/>/);
  assert.doesNotMatch(renderToStaticMarkup(markupScene(React), options), /<!--/);
});

test('standalone form actions guard the form and submitter and share one nonce-bearing capture script', async () => {
  const action = () => {};
  const scene = e('form', { action }, e('button', { formAction: action }, 'save'), e('input', { type: 'submit', formAction: action }));
  const options = { nonce: 'form-script' };
  const stream = await renderToReadableStream(scene, options);
  for (const html of [renderToString(scene, options), await new Response(stream).text()]) {
    const box = document.createElement('div');
    box.innerHTML = html;
    const guard = box.querySelector('form').getAttribute('action');
    assert.match(guard, /^javascript:throw /);
    assert.equal(box.querySelector('button').getAttribute('formaction'), guard);
    assert.equal(box.querySelector('input').getAttribute('formaction'), guard);
    assert.equal(box.querySelectorAll('script').length, 1);
    assert.equal(box.querySelector('script').nonce, options.nonce);
  }
  assert.doesNotMatch(renderToStaticMarkup(scene), /<script/);
  assert.equal(renderToString(e('form', { action: '/save' })), '<form action="/save"></form>');
});

for (const deferred of ['submitter', 'removed submitter', 'form']) {
  test(`standalone hydration waits for the ${deferred} action owner under Suspense`, async (t) => {
    const box = document.createElement('div');
    document.body.append(box);
    t.after(() => box.remove());
    const calls = [];
    const record = (name) => (data) => calls.push([name, ...data.values()]);
    let pending = false;
    let resolve;
    const gate = new Promise(r => { resolve = r; });
    function Wait({ children }) {
      if (pending) throw gate;
      return children;
    }
    const boundary = (children) => e(React.Suspense, { fallback: 'loading' }, children);
    const buttonProps = { name: 'which', value: 'button' };
    const override = e('button', { ...buttonProps, formAction: record('button') });
    const button = deferred === 'form' ? e('button', buttonProps) : boundary(e(Wait, null, override));
    const form = e('form', { action: record('form') }, e('input', { name: 'field' }), button,
      e('button', { name: 'which', value: 'ordinary' }, 'ordinary'),
      deferred === 'form' ? e(Wait, null, 'ready') : null);
    const scene = deferred === 'form' ? boundary(form) : form;
    box.innerHTML = renderToString(scene);
    const script = box.querySelector('script');
    t.mock.getter(document, 'currentScript', () => script);
    const listen = (type, fn) => {
      window.addEventListener(type, fn);
      t.after(() => window.removeEventListener(type, fn));
    };
    delete document.$$whatForms;
    t.after(() => { delete document.$$whatForms; });
    new Function('document', 'addEventListener', 'FormData', script.textContent)(document, listen, window.FormData);
    const submit = (value, index = 0) => {
      box.querySelector('input').value = value;
      const event = new window.SubmitEvent('submit', { bubbles: true, cancelable: true, submitter: box.querySelectorAll('button')[index] });
      box.querySelector('form').dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
    };
    submit('first');
    submit('ordinary', 1);
    submit('third');
    pending = true;
    const root = hydrateRoot(box, scene);
    t.after(() => root.unmount());
    await new Promise(r => setTimeout(r, 0));
    assert.deepEqual(calls, []);
    if (deferred === 'removed submitter') box.querySelector('button').remove();
    else submit('fourth');
    assert.deepEqual(calls, []);
    pending = false;
    resolve();
    await new Promise(r => setTimeout(r, 0));
    const ordinary = ['form', 'ordinary', 'ordinary'];
    if (deferred === 'form') assert.deepEqual(calls, [['form', 'first', 'button'], ordinary, ['form', 'third', 'button'], ['form', 'fourth', 'button']]);
    if (deferred === 'submitter') assert.deepEqual(calls, [['button', 'first'], ordinary, ['button', 'third'], ['button', 'fourth']]);
    if (deferred === 'removed submitter') assert.deepEqual(calls, [ordinary]);
    assert.deepEqual(document.$$whatForms, []);
  });
}

test('hydrateRoot claims the server fields and preserves their focus and live values on the first commit', async () => {
  const rootBox = document.createElement('div');
  document.body.append(rootBox);
  let attach;
  let set;
  function App() {
    const [count, update] = React.useState(0);
    set = update;
    return e('article', null, idsScene(React), e('input', { defaultValue: 'server', 'data-field': '', ref: attach }),
      e(React.Suspense, { fallback: 'wait' }, e('p', null, count, ' clicks')));
  }
  const node = e(App);
  const options = { identifierPrefix: 'one-' };
  rootBox.innerHTML = renderToString(node, options);
  const field = rootBox.querySelector('[data-field]');
  const ids = Array.from(rootBox.querySelectorAll('[id]'));
  field.value = 'typed';
  field.focus();
  const errors = [];
  let ref;
  attach = (value) => { ref = value; };
  const root = hydrateRoot(rootBox, node, { ...options, onRecoverableError: (error) => errors.push(error) });
  await Promise.resolve();
  assert.equal(ref, field);
  assert.deepEqual(Array.from(rootBox.querySelectorAll('[id]')), ids);
  assert.equal(document.activeElement, field);
  assert.equal(field.value, 'typed');
  flushSync(() => set(1));
  assert.equal(rootBox.querySelector('p').textContent, '1 clicks');
  assert.deepEqual(errors, []);
  root.unmount();
  assert.equal(rootBox.querySelector('article'), null);
  rootBox.remove();
});

test('identifierPrefix applies to client ids mounted after hydration too', async () => {
  const box = document.createElement('div');
  function Field() { return e('input', { id: React.useId() }); }
  const tree = (extra) => e('main', null, e(Field), extra ? e(Field) : null);
  const options = { identifierPrefix: 'client-' };
  box.innerHTML = renderToString(tree(false), options);
  const first = box.querySelector('input');
  const root = hydrateRoot(box, tree(false), options);
  await Promise.resolve();
  root.render(tree(true));
  assert.equal(box.querySelector('input'), first);
  assert.match(box.querySelectorAll('input')[1].id, /^_client-r_/);
  root.unmount();
});

test('a server render after a hydrateRoot with an identifierPrefix gives the server\'s ids', async () => {
  const box = document.createElement('div');
  function Field() { return e('input', { id: React.useId() }); }
  box.innerHTML = renderToString(e(Field), { identifierPrefix: 'p-' });
  const root = hydrateRoot(box, e(Field), { identifierPrefix: 'p-' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  root.unmount();
  assert.equal(renderToString(e('div', null, e(Field), e(Field))), '<div><input id="_R_1_"/><input id="_R_2_"/></div>');
  assert.equal(renderToString(e(Field), { identifierPrefix: 'p-' }), '<input id="_p-R_0_"/>');
});

test('a client-only empty component can call useId without shifting its siblings', async () => {
  let client = false;
  function Empty() { React.useId(); return null; }
  function Field() { return e('input', { id: React.useId() }); }
  function App() { return e('main', null, client && e(Empty), e(Field)); }
  const box = document.createElement('div');
  box.innerHTML = renderToString(e(App));
  const input = box.querySelector('input');
  const id = input.id;
  client = true;
  const root = hydrateRoot(box, e(App), { onRecoverableError: (error) => assert.fail(error) });
  await Promise.resolve();
  assert.equal(box.querySelector('input'), input);
  assert.equal(input.id, id);
  root.unmount();
});

test('render-scoped React 19 resource hints and hoisted tags deduplicate', () => {
  const hints = { prefetchDNS, preconnect, preload, preloadModule, preinit, preinitModule };
  const view = () => resourceScene(React, hints);
  const html = renderToString(e(React.Fragment, null, e(view), e(view)));
  assert.equal(html.match(/<title>Example<\/title>/g).length, 1);
  assert.equal(html.match(/href="\/theme.css"/g).length, 1);
  assert.match(html, /rel="preload" as="image" href="\/image.png"/);
  assert.match(html, /rel="modulepreload" href="\/module.js"/);
  assert.match(html, /src="\/module-init.js" async="" type="module"/);
  assert.equal(renderToString(e('small', null, 'next')), '<small>next</small>');
});

test('the readable stream sends fallbacks, nonce-bearing bootstrap, and out-of-order boundary patches', async () => {
  let first, second;
  const a = new Promise((resolve) => { first = resolve; });
  const b = new Promise((resolve) => { second = resolve; });
  function Item({ data }) { return e('b', null, React.use(data)); }
  const scene = e('main', null,
    e(React.Suspense, { fallback: 'slow one' }, e(Item, { data: a })),
    e(React.Suspense, { fallback: 'slow two' }, e(Item, { data: b })));
  const events = [];
  const stream = await renderToReadableStream(scene, {
    nonce: 'abc', bootstrapScripts: ['/client.js'], bootstrapModules: ['/module.js'],
    onShellReady: () => events.push('shell'), onAllReady: () => events.push('all'),
  });
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const next = async () => decoder.decode((await reader.read()).value);
  assert.match(await next(), /slow one.*slow two.*<script async="" nonce="abc" src="\/client.js"><\/script><script type="module" nonce="abc" src="\/module.js">/);
  second('second wins');
  assert.match(await next(), /<script nonce="abc">.*second wins/s);
  first('first next');
  assert.match(await next(), /<script nonce="abc">.*first next/s);
  await stream.allReady;
  assert.deepEqual(events, ['shell', 'all']);
  assert.equal((await reader.read()).done, true);
});

test('pipeable streams respect AbortSignal, finish and release the destination', async () => {
  const abort = new AbortController();
  const errors = [];
  const dest = new PassThrough({ highWaterMark: 10 });
  let html = '';
  const finished = new Promise((resolve, reject) => {
    dest.on('data', (chunk) => { html += chunk; if (html.includes('waiting')) abort.abort('stop'); });
    dest.on('end', resolve);
    dest.on('error', reject);
  });
  function Never() { return React.use(new Promise(() => {})); }
  renderToPipeableStream(e(React.Suspense, { fallback: 'waiting' }, e(Never)), {
    signal: abort.signal, onError: (error) => errors.push(error),
  }).pipe(dest);
  await finished;
  assert.match(html, /waiting/);
  assert.match(html, /what-B:0",null/);
  assert.deepEqual(errors, ['stop']);
});

test('a renderer with a fatal shell error rejects and reports exactly once', async () => {
  const error = new Error('shell');
  const errors = [];
  const Broken = () => { throw error; };
  await assert.rejects(renderToReadableStream(e(Broken), {
    onError: (failure) => errors.push(failure),
    onShellError: (failure) => errors.push(failure),
  }), (failure) => failure === error);
  assert.deepEqual(errors, [error, error]);
});

test('the first layout commit can update the root handle hydrateRoot returned', async () => {
  const box = document.createElement('div');
  let root;
  function Initial() {
    React.useLayoutEffect(() => root.render(e('p', null, 'next')), []);
    return e('p', null, 'initial');
  }
  const html = renderToString(e(Initial));
  box.innerHTML = html;
  root = hydrateRoot(box, e(Initial));
  assert.equal(box.textContent, 'initial');
  await Promise.resolve();
  flushSync();
  assert.equal(box.textContent, 'next');
  root.unmount();
});

test('a pre-commit render cancels hydration and reports the early update', async () => {
  const box = document.createElement('div');
  box.innerHTML = '<b>server</b>';
  const reports = [];
  const root = hydrateRoot(box, e('b', null, 'server'), { onRecoverableError: (error) => reports.push(error.message) });
  root.render(e('p', null, 'early update'));
  await Promise.resolve();
  assert.equal(box.innerHTML, '<p>early update</p>');
  assert.equal(reports.length, 1);
  assert.match(reports[0], /early update/);
  root.unmount();
});

test('client resource mounting reuses hoisted server nodes and releases metadata', async () => {
  const box = document.createElement('div');
  document.body.append(box);
  const view = (title) => e('main', null,
    e('title', null, title), e('title', null, title),
    e('meta', { name: 'rserver-test', content: 'value' }),
    e('link', { rel: 'stylesheet', href: '/rserver.css', precedence: 'theme' }),
    e('style', { href: '/rserver-inline', precedence: 'theme' }, 'h1{color:red}'),
    e('script', { async: true, src: '/rserver.js' }), e('h1', null, 'Page'));
  box.innerHTML = renderToString(view('First'));
  const title = box.querySelector('title');
  const scope = box.querySelector('main');
  const link = box.querySelector('link');
  const root = hydrateRoot(box, view('First'), { onRecoverableError: (error) => assert.fail(error) });
  await Promise.resolve();
  assert.equal(box.querySelector('main'), scope);
  assert.equal(document.head.querySelector('title'), title);
  assert.equal(document.head.querySelector('link[href="/rserver.css"]'), link);
  assert.equal(document.head.querySelectorAll('title').length, 1);
  root.render(view('Second'));
  assert.equal(document.title, 'Second');
  assert.equal(document.head.querySelectorAll('title').length, 1);
  root.unmount();
  assert.equal(document.head.querySelector('meta[name="rserver-test"]'), null);
  assert.equal(document.head.querySelector('title'), null);
  assert.equal(document.head.querySelector('link[href="/rserver.css"]'), link);
  box.remove();
});

test('Profiler records a mount and a descendant-only update with measured durations', async () => {
  const box = document.createElement('div');
  let update;
  const events = [];
  function Inner() {
    const [count, set] = React.useState(0);
    update = set;
    const until = performance.now() + 1;
    while (performance.now() < until) { /* measurable render work */ }
    return e('b', null, count);
  }
  const node = e(React.Profiler, { id: 'team', onRender: (...args) => events.push(args) }, e(Inner));
  box.innerHTML = renderToString(node);
  assert.deepEqual(events, []);
  const root = hydrateRoot(box, node);
  await Promise.resolve();
  flushSync(() => update(1));
  assert.deepEqual(events.map(([id, phase]) => [id, phase]), [['team', 'mount'], ['team', 'update']]);
  for (const [, , actual, base, start, commit] of events) {
    assert.ok(actual > 0 && base > 0);
    assert.ok(start <= commit);
  }
  root.unmount();
});

test('prerender waits for Suspense and emits finished markup with no fallback or swap', async () => {
  const { prerender } = await import('../src/dom-static.js');
  let release;
  const data = new Promise((resolve) => { release = resolve; });
  const Read = () => e('b', null, React.use(data));
  const tree = e('main', null,
    e(React.Suspense, { fallback: 'Outer' },
      e('section', null, e(React.Suspense, { fallback: 'Waiting' }, e(Read)))));
  let finished = false;
  const pending = prerender(tree).then((result) => { finished = true; return result; });
  await Promise.resolve();
  assert.equal(finished, false);
  release('Finished');
  const { prelude, postponed } = await pending;
  assert.equal(postponed, null);
  assert.equal(await new Response(prelude).text(), '<main><!--$--><section><!--$--><b>Finished</b><!--/$--></section><!--/$--></main>');
});

test('mixed server output uses the document head sink for React resources', async () => {
  const [{ renderToStringWithHead }, { h }, { ReactIsland }] = await Promise.all([
    import('../../server/src/index.js'), import('what-core'), import('../src/mixed.js'),
  ]);
  const view = () => e('main', null,
    e('title', null, 'Mixed title'), e('title', null, 'Mixed title'),
    e('style', { precedence: 'theme', href: '/inline' }, 'p{color:red}'),
    e('img', { src: '/mixed.png' }));
  const { body, head } = renderToStringWithHead(h(ReactIsland, { view }));
  assert.equal(body, '<main><img src="/mixed.png"></main>');
  assert.match(head, /<title>Mixed title<\/title>.*<style data-precedence="theme" data-href="\/inline">p\{color:red\}<\/style>/);
  assert.match(head, /<link.*rel="preload".*href="\/mixed.png"/);
  assert.equal(head.match(/<title>/g).length, 1);
});

test('a blocked root delays shell readiness until its data is available', async () => {
  let release;
  const data = new Promise((resolve) => { release = resolve; });
  const events = [];
  function Reader() { return e('p', null, React.use(data)); }
  const pending = renderToReadableStream(e(Reader), {
    onShellReady: () => events.push('shell'),
    onAllReady: () => events.push('all'),
  });
  await Promise.resolve();
  assert.deepEqual(events, []);
  release('Ready');
  const stream = await pending;
  assert.equal(await new Response(stream).text(), '<p>Ready</p>');
  assert.deepEqual(events, ['shell', 'all']);
});

test('responsive images can write a preload without a src attribute', () => {
  const srcSet = '/small.png 1x, /large.png 2x';
  const image = e('img', { srcSet, sizes: '50vw' });
  assert.equal(renderToString(image), '<link rel="preload" as="image" imageSrcSet="/small.png 1x, /large.png 2x" imageSizes="50vw"/><img srcSet="/small.png 1x, /large.png 2x" sizes="50vw"/>');
  assert.doesNotMatch(renderToString(e('picture', null, image)), /rel="preload"/);
  assert.doesNotMatch(renderToString(e('img', { src: 'lazy.png', loading: 'lazy' })), /rel="preload"/);
});

// React 19.3.1's bytes for the same scenes (benchmark/ssr/compat-corpus.mjs compares them live).
const ACTIVITY_HTML = '<div>x<!-- -->y<!--&--><b id="_R_c_">shown</b>text<!--/&--><b id="_R_5_">after</b></div>';
const ACTIVITY_STATIC = '<div>xy<b id="_R_c_">shown</b>text<b id="_R_5_">after</b></div>';

test("a hidden <Activity>'s content is left out of every server API's HTML, and a shown one's is marked, as React writes them", async () => {
  const { prerender } = await import('../src/dom-static.js');
  assert.equal(renderToString(activityScene(React)), ACTIVITY_HTML);
  assert.equal(renderToStaticMarkup(activityScene(React)), ACTIVITY_STATIC);
  const readable = await renderToReadableStream(activityScene(React));
  await readable.allReady;
  assert.equal(await new Response(readable).text(), ACTIVITY_HTML);
  const dest = new PassThrough();
  let piped = '';
  dest.on('data', (chunk) => { piped += chunk; });
  await new Promise((resolve) => {
    dest.on('end', resolve);
    const stream = renderToPipeableStream(activityScene(React), { onAllReady: () => stream.pipe(dest) });
  });
  assert.equal(piped, ACTIVITY_HTML);
  assert.equal(await new Response((await prerender(activityScene(React))).prelude).text(), ACTIVITY_HTML);
});

test('a string render of a whole document writes no doctype; a stream and prerender write one, as React does', async () => {
  const { prerender } = await import('../src/dom-static.js');
  const html = '<html><head></head><body>hi</body></html>';
  assert.equal(renderToString(documentScene(React)), html);
  assert.equal(renderToStaticMarkup(documentScene(React)), html);
  const readable = await renderToReadableStream(documentScene(React));
  await readable.allReady;
  assert.equal(await new Response(readable).text(), '<!DOCTYPE html>' + html);
  assert.equal(await new Response((await prerender(documentScene(React))).prelude).text(), '<!DOCTYPE html>' + html);
});

test("hydrateRoot builds a hidden <Activity>'s content, hidden, and claims a shown one's between its markers", async () => {
  const box = document.createElement('div');
  document.body.append(box);
  let show;
  function Tab({ name }) {
    const [n, set] = React.useState(0);
    return e('b', { id: React.useId(), onClick: () => set(n + 1) }, name + n);
  }
  function App() {
    const [mode, setMode] = React.useState('hidden');
    show = () => setMode('visible');
    return e('div', null, 'x', e(React.Activity, { mode }, e(Tab, { name: 'secret' })), 'y',
      e(React.Activity, { mode: 'visible' }, e(Tab, { name: 'shown' }), 'text'), e(Tab, { name: 'after' }));
  }
  box.innerHTML = renderToString(e(App));
  assert.doesNotMatch(box.innerHTML, /secret/);
  const server = [...box.querySelectorAll('b')];
  const errors = [];
  const root = hydrateRoot(box, e(App), { onRecoverableError: (error) => errors.push(error) });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(errors, []);
  const [secret, shown, after] = box.querySelectorAll('b');
  assert.deepEqual([shown, after], server, 'the server\'s elements, claimed');
  assert.equal(secret.textContent, 'secret0');
  assert.equal(secret.style.display, 'none', 'built in the browser, hidden');
  assert.deepEqual([shown.id, after.id], ['_R_c_', '_R_5_'], 'the server\'s ids');
  shown.dispatchEvent(new globalThis.window.MouseEvent('click', { bubbles: true }));
  flushSync(() => show());
  assert.equal(shown.textContent, 'shown1', 'live');
  assert.equal(secret.style.display, '', 'shown');
  root.unmount();
  box.remove();
});
