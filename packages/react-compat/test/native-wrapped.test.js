// A native What component that a React tree renders through a memo() or a
// forwardRef() of it: react-window renders `memo(rowComponent)`, and a
// library can forward a ref to a component it was handed. The server renders
// it as the native component it is, hydration adopts it in the bracket the
// server wrote, and a transition does not build or update it before it
// commits, as each does for the native component itself (a custom
// renderer refuses it: reconciler.test.js). A forwardRef() hands it the ref
// as a prop.
// Run: node --test packages/react-compat/test/native-wrapped.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
import { fileURLToPath } from 'node:url';
import { installDOM } from '../../../test-utils/dom.js';

register('./_helpers/react-alias-loader.mjs', import.meta.url);
const { window } = installDOM();
globalThis.__WHAT_DEV__ = true;

const here = path.dirname(fileURLToPath(import.meta.url));
const pk = path.resolve(here, '../..');
const server = await import(path.join(pk, 'server/src/index.js'));
const { h, signal, flushSync, getDiagnostics, clearDiagnostics } = await import(path.join(pk, 'core/src/index.js'));
const { hydrate } = await import(path.join(pk, 'core/src/render.js'));
const React = await import('../src/index.js');
const { createRoot } = await import('../src/dom.js');
const { ReactIsland, native, nativeValue, nativeRef, _hydrateIslands } = await import('../src/mixed.js');
const { _$translated, _$inReact, _$renderNative } = await import('../src/translated.js');
const { createElement: e, memo, forwardRef, useState, startTransition, act } = React;

_hydrateIslands();

const settle = async () => { flushSync(); await new Promise((r) => setTimeout(r, 0)); flushSync(); await new Promise((r) => setTimeout(r, 0)); };

function quiet(fn) {
  const warnings = [];
  const warn = console.warn;
  console.warn = (...a) => warnings.push(a.join(' '));
  try {
    return { out: fn(), warnings };
  } finally {
    console.warn = warn;
  }
}

function Row(props) {
  return h('div', { class: 'row', 'data-index': props.index }, 'row ', props.index);
}
// A translated component (translate.js): native, and its own React leaf.
function Translated(props) {
  if (_$inReact(Translated)) return _$renderNative(Translated, props);
  return Row(props);
}
_$translated(Translated);

const KINDS = {
  'native()': native(Row),
  'nativeValue()': nativeValue(Row),
  'nativeRef()': nativeRef(() => Row, 'Row'),
  'a translated component': Translated,
};
const WRAPS = {
  'memo()': (C) => memo(C),
  'forwardRef()': (C) => forwardRef(C),
  'memo(forwardRef())': (C) => memo(forwardRef(C)),
  "react-window's memo() with a compare": (C) => memo(C, (a, b) => a.index === b.index),
};

test('the server renders a native component under memo() and forwardRef() as the native component it is', () => {
  const island = (C) => h(ReactIsland, { view: () => e('section', null, e(C, { index: 3 })) });
  for (const [kind, C] of Object.entries(KINDS)) {
    const plain = server.renderToHydratableString(island(C));
    assert.match(plain, /<section><!--\[\]--><div data-hk="\w+" class="row" data-index="3">row 3<\/div><!--\/\[\]--><\/section>/, kind);
    for (const [wrap, of] of Object.entries(WRAPS)) {
      const W = of(C);
      const hydratable = quiet(() => server.renderToHydratableString(island(W)));
      assert.deepEqual(hydratable.warnings, [], `${wrap} of ${kind}`);
      assert.equal(hydratable.out, plain, `${wrap} of ${kind}: the same HTML as the native component itself`);
      const string = quiet(() => server.renderToString(island(W)));
      assert.deepEqual(string.warnings, [], `${wrap} of ${kind}`);
      assert.equal(string.out, '<section><div class="row" data-index="3">row 3</div></section>', `${wrap} of ${kind}`);
    }
  }
});

const REACT_WINDOW = path.join(here, 'fixtures/mixed/node_modules/react-window/dist/react-window.js');
const reactWindowSkip = fs.existsSync(REACT_WINDOW)
  ? false
  : 'the mixed fixture is not installed (npm ci --prefix packages/react-compat/test/fixtures/mixed)';

test("react-window renders its rows on the server with a native rowComponent, as React DOM does (it memoizes the row)", { skip: reactWindowSkip }, async () => {
  const { List } = await import(REACT_WINDOW);
  const { out, warnings } = quiet(() => server.renderToString(h(ReactIsland, {
    view: () => e(List, { rowComponent: nativeValue(Row), rowCount: 100, rowHeight: 20, defaultHeight: 100, rowProps: {} }),
  })));
  assert.deepEqual(warnings, []);
  // React DOM 19.3.1 with react-window 2.5.4: rows 0 to 7 (100px, 20px rows, 3 overscan).
  assert.deepEqual([...out.matchAll(/data-index="(\d+)"/g)].map((m) => Number(m[1])), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.match(out, /^<div role="list"[^>]*><div class="row" data-index="0">row 0<\/div>/);
});

test('hydration adopts a memo() or forwardRef() of a native component in its bracket; it keeps its state and takes new props', async () => {
  for (const [wrap, of] of Object.entries(WRAPS)) {
    const count = signal(1);
    let runs = 0;
    function Badge(props) {
      runs++;
      const clicks = signal(0);
      return h('em', { class: 'badge', onClick: () => clicks(clicks() + 1) }, () => `${props.label}${count()}:${clicks()}`);
    }
    const Wrapped = of(native(Badge));
    let setLabel = null;
    let setOther = null;
    function Card() {
      const [label, set] = useState('n');
      const [other, setO] = useState(0);
      setLabel = set;
      setOther = setO;
      return e('div', { className: 'card' }, e('b', null, String(other)), e(Wrapped, { label, index: 0 }));
    }
    const Page = () => h('main', null, h(ReactIsland, { view: () => e(Card) }));
    const html = server.renderToHydratableString(h(Page));
    assert.match(html, /<div class="card"><b>0<\/b><!--\[\]--><em [^>]*class="badge"><!--\$-->n1:0<!--\/\$--><\/em><!--\/\[\]--><\/div>/, wrap);
    document.body.innerHTML = `<div id="app">${html}</div>`;
    const app = document.getElementById('app');
    const badge = app.querySelector('.badge');
    const known = new Set(app.querySelectorAll('*'));
    clearDiagnostics();
    runs = 0;
    const dispose = hydrate(h(Page), app);
    await settle();
    assert.deepEqual(getDiagnostics().events.filter((ev) => ev.code === 'ERR_HYDRATION_MISMATCH'), [], wrap);
    assert.equal(app.querySelector('.badge'), badge, `${wrap}: the server's element`);
    assert.deepEqual([...app.querySelectorAll('*')].filter((n) => !known.has(n)), [], `${wrap}: nothing created`);
    assert.equal(runs, 1, `${wrap}: built once`);
    badge.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await settle();
    assert.equal(badge.textContent, 'n1:1', `${wrap}: live`);
    setOther(1);
    await settle();
    count(2);
    setLabel('m');
    await settle();
    assert.equal(app.querySelector('.badge'), badge, `${wrap}: kept through React renders`);
    // A compare that sees only `index` skips the render with the new label, as React's memo does.
    const label = wrap.includes('compare') ? 'n' : 'm';
    assert.equal(badge.textContent, `${label}2:1`, `${wrap}: its props, its own state and a native signal`);
    assert.equal(runs, 1, `${wrap}: never built again`);
    dispose();
  }
});

test('a forwardRef() of a native component hands it the ref as a prop, as an element of the native component is given one', async () => {
  function Field(props) {
    return h('input', { ref: props.ref, class: 'field' });
  }
  for (const [kind, C] of Object.entries({ 'native()': native(Field), 'nativeRef()': nativeRef(() => Field, 'Field') })) {
    const ref = React.createRef();
    const Fwd = forwardRef(C);
    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    act(() => root.render(e(Fwd, { ref })));
    await settle();
    assert.equal(ref.current, el.querySelector('input.field'), kind);
    act(() => root.unmount());
  }
});

test('a transition does not build or update a memo() of a native component before it commits', async () => {
  let resolve;
  const data = new Promise((r) => { resolve = r; });
  let ready = false;
  function Slow({ text }) {
    if (text === 'two' && !ready) throw data;
    return e('i', null, text);
  }
  const Label = memo(native((props) => h('span', { class: 'native' }, () => props.text)));
  let go;
  function App() {
    const [text, setText] = useState('one');
    go = () => startTransition(() => setText('two'));
    return e('div', null, e(Label, { text }), e(React.Suspense, { fallback: 'wait' }, e(Slow, { text })));
  }
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  act(() => root.render(e(App)));
  const span = el.querySelector('.native');
  assert.equal(span.textContent, 'one');
  act(() => go());
  await settle();
  assert.equal(el.querySelector('i').textContent, 'one', 'the transition is suspended: the old UI stays');
  assert.equal(span.textContent, 'one', 'and the native component shows its committed props');
  ready = true;
  resolve();
  for (let i = 0; i < 100 && el.querySelector('i').textContent !== 'two'; i++) await settle();
  assert.equal(el.querySelector('.native'), span, 'kept');
  assert.equal(span.textContent, 'two', 'the props it commits with');
  act(() => root.unmount());
});
