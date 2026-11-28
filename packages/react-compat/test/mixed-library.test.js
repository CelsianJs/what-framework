// React packages used in a native file with plain JSX, where the component
// or the JSX is made in that file: a component made by calling a library
// (`styled.button\`…\``, `styled('span')(…)`), a native component handed to a
// React package as a prop (`components={{ a: Link }}`, `rowComponent={Row}`),
// and JSX handed to one from outside a React tag (`toast.custom(() => <b />)`).
// The packages here are small stand-ins of the real ones (the browser suite,
// mixed-browser.mjs, runs styled-components, Emotion, react-markdown,
// react-hot-toast and react-window).
// Run: node --test packages/react-compat/test/mixed-library.test.js
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

const { window } = installDOM();
globalThis.__WHAT_DEV__ = true;

const { mixedApp } = await import('./_helpers/mixed-app.mjs');
const { mount, flushSync } = await import('what-core');

const settle = async () => { flushSync(); await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); };
const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
function container() {
  const el = document.createElement('div');
  document.body.appendChild(el);
  return el;
}

const PACKAGES = {
  // styled-components' shape: styled.tag`css`, styled(Component)`css`,
  // .attrs(); each a forwardRef that reads the theme from context.
  styled: `
import { createElement as h, forwardRef, useContext, createContext } from 'react';
export const Theme = createContext({ main: 'red' });
export function ThemeProvider({ theme, children }) { return h(Theme.Provider, { value: theme }, children); }
let made = 0;
function make(tag, attrs) {
  const name = 'sc-' + (made++);
  const css = (strings) => {
    const Styled = forwardRef(function Styled(props, ref) {
      const theme = useContext(Theme);
      const { as, ...rest } = props;
      return h(as || tag, { ...attrs, ...rest, ref, className: [name, 'theme-' + theme.main, props.className].filter(Boolean).join(' '), 'data-css': strings.join('').trim() });
    });
    Styled.displayName = 'Styled(' + (typeof tag === 'string' ? tag : tag.displayName || 'C') + ')';
    return Styled;
  };
  css.attrs = (more) => make(tag, { ...attrs, ...more });
  return css;
}
const styled = (tag) => make(tag, {});
for (const tag of ['button', 'div', 'input', 'li']) styled[tag] = make(tag, {});
export default styled;`,
  // Emotion's shape: styled(tag)(styles object).
  emotion: `
import { createElement as h, forwardRef } from 'react';
export default function styled(tag) {
  return (styles) => forwardRef((props, ref) => h(tag, { ...props, ref, style: styles }));
}`,
  // react-markdown's shape: a component renders each node with the
  // component given for its tag, or the tag.
  md: `
import { createElement as h } from 'react';
export default function Markdown({ children, components = {} }) {
  const links = String(children).split(' ').filter((w) => w.startsWith('#'));
  return h('div', { className: 'md' }, links.map((href, i) => h(components.a || 'a', { key: i, href, node: { tag: 'a' } }, href.slice(1))));
}`,
  // react-hot-toast's shape: toast.custom(render) from anywhere; <Toaster>
  // renders render(t) for each toast and renders again as toasts change.
  toaster: `
import { createElement as h, useSyncExternalStore } from 'react';
let toasts = [];
const subs = new Set();
const emit = () => { for (const s of subs) s(); };
let ids = 0;
export const toast = {
  custom(render) { const id = 't' + (++ids); toasts = [...toasts, { id, render, visible: true }]; emit(); return id; },
  touch() { toasts = toasts.map((t) => ({ ...t })); emit(); },
  dismiss(id) { toasts = toasts.filter((t) => t.id !== id); emit(); },
};
export function Toaster() {
  const list = useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => toasts);
  return h('ol', { className: 'toaster' }, list.map((t) => h('li', { key: t.id }, typeof t.render === 'function' ? t.render(t) : t.render)));
}`,
  // react-window's shape: a list renders rowComponent for each visible row,
  // and calls a formatter it was given as a plain function.
  vlist: `
import { createElement as h, useState } from 'react';
export let scroll;
export function List({ rowComponent, rowCount, rowProps, format }) {
  const [start, setStart] = useState(0);
  scroll = setStart;
  const rows = [];
  for (let i = start; i < Math.min(rowCount, start + 3); i++) rows.push(h(rowComponent, { key: i, index: i, ...rowProps }));
  return h('div', { className: 'vlist', 'data-label': format ? format(start) : '' }, rows);
}`,
};

const app = await mixedApp({
  'src/styles.js': `
import styled from 'styled';
export const Fancy = styled.div\`padding: 2px;\`;`,
  'src/App.jsx': `
import { signal } from 'what-framework';
import styled, { ThemeProvider } from 'styled';
import emotionStyled from 'emotion';
import Markdown from 'md';
import { Toaster, toast } from 'toaster';
import { List } from 'vlist';
import { Fancy } from './styles.js';

const Button = styled.button\`color: \${(p) => p.theme};\`;
const Big = styled(Button)\`font-size: 30px;\`;
const Field = styled.input.attrs({ type: 'text' })\`border: 1px;\`;
const Pill = emotionStyled('span')({ color: 'blue' });

export const presses = signal(0);
export const source = signal('#one #two');
export const theme = signal('red');
export const live = { links: 0, rows: 0 };

// A native component with state of its own, handed to Markdown as its <a>.
function Link(props) {
  const hits = signal(0);
  live.links++;
  return <a class="link" href={props.href} onClick={(e) => { e.preventDefault(); hits(hits() + 1); }}>{props.children}:{hits()}</a>;
}
// A native row for the virtual list.
function Row(props) {
  const marked = signal(false);
  live.rows++;
  return <p class="row" data-index={props.index} onClick={() => marked(!marked())}>row {props.index} {props.tone} {marked() ? 'marked' : ''}</p>;
}
function Label(n) {
  return 'from ' + n;
}
export function Counter() {
  const n = signal(0);
  return <button class="counter" onClick={() => n(n() + 1)}>count {n()}</button>;
}

export function App() {
  return (
    <main>
      <ThemeProvider theme={{ main: theme() }}>
        <Button id="b" onClick={() => presses(presses() + 1)}>press {presses()}</Button>
        <Big id="big">big</Big>
        <Field id="field" />
      </ThemeProvider>
      <Pill id="pill">pill</Pill>
      <Fancy id="fancy">fancy</Fancy>
      <Markdown components={{ a: Link }}>{source()}</Markdown>
      <List rowComponent={Row} rowCount={10} rowProps={{ tone: theme() }} format={Label} />
      <Toaster />
      <button id="show" onClick={() => toast.custom((t) => <b class="custom" data-id={t.id}>custom <Counter /></b>)}>show</button>
    </main>
  );
}`,
}, { packages: PACKAGES });
after(() => app.dispose());

test('the plugin takes a library-made component (in the file, or exported by another) and JSX handed to a React call for React', () => {
  const code = app.code('src/App.jsx');
  assert.match(code, /_createElement\(Button, \{/, 'styled.button`…` is a React tag');
  assert.match(code, /_createElement\(Pill, \{/, "Emotion's styled('span')(…)");
  assert.match(code, /_createElement\(Fancy, \{/, 'a library-made component another file exports');
  assert.match(code, /\ba: _nativeValue\(Link\)/, 'a native component handed over as a value');
  assert.match(code, /"rowComponent": _nativeValue\(Row\)/);
  assert.match(code, /toast\.custom\(t => _createElement\("b", \{/, 'JSX handed to a React call is React elements');
  assert.match(code, /_createElement\(_native\(Counter\), null\)/, 'and a native tag in it a native component');
});

test('a component made by calling a library in a native file renders by React\'s rules: hooks, context, ref props, state kept', async () => {
  const mod = await app.load('src/App.jsx');
  const el = container();
  mount(mod.App(), el);
  await settle();
  const b = el.querySelector('#b');
  assert.ok(b, 'the styled button rendered');
  assert.match(b.className, /theme-red/, 'it read React context through its hook');
  assert.equal(b.textContent, 'press 0');
  click(b);
  await settle();
  assert.equal(el.querySelector('#b'), b, 'the same element after a native signal changed its children');
  assert.equal(b.textContent, 'press 1');
  mod.theme('blue');
  await settle();
  assert.match(el.querySelector('#b').className, /theme-blue/);
  assert.match(el.querySelector('#big').className, /theme-blue/, 'styled(Button)`…`');
  assert.equal(el.querySelector('#field').getAttribute('type'), 'text', '.attrs()');
  assert.equal(el.querySelector('#pill').style.color, 'blue', "Emotion's object styles");
  assert.ok(el.querySelector('#fancy'), 'the imported library-made component');
  globalThis.__app = { mod, el };
});

test('a native component handed to a React package as a prop runs once, keeps its state and reads its props live', async () => {
  const { mod, el } = globalThis.__app;
  const links = () => [...el.querySelectorAll('.md a.link')];
  assert.deepEqual(links().map((a) => a.textContent), ['one:0', 'two:0']);
  const first = links()[0];
  click(first); click(first);
  await settle();
  assert.equal(first.textContent, 'one:2');
  const made = mod.live.links;
  mod.source('#one #three');
  await settle();
  assert.equal(links()[0], first, 'kept by React: not rebuilt');
  assert.deepEqual(links().map((a) => a.textContent), ['one:2', 'three:0'], 'state kept, new props shown');
  assert.equal(links()[1].getAttribute('href'), '#three');
  assert.equal(mod.live.links, made, 'no component ran again for a row React kept');
});

test('a native row component of a virtual list keeps its state, gets new props, and a library may call a native function it was handed', async () => {
  const { mod, el } = globalThis.__app;
  const rows = () => [...el.querySelectorAll('.vlist .row')];
  assert.deepEqual(rows().map((r) => r.dataset.index), ['0', '1', '2']);
  assert.equal(el.querySelector('.vlist').dataset.label, 'from 0', 'format={Label} called as a plain function');
  click(rows()[1]);
  await settle();
  assert.match(rows()[1].textContent, /marked/);
  mod.theme('green');
  await settle();
  assert.match(rows()[1].textContent, /row 1 green marked/);
  const { scroll } = await import(app.root + '/node_modules/vlist/index.mjs');
  scroll(1);
  await settle();
  assert.deepEqual(rows().map((r) => r.dataset.index), ['1', '2', '3']);
  assert.match(rows()[0].textContent, /row 1 green marked/, 'a row that stayed kept its state');
  assert.equal(el.querySelector('.vlist').dataset.label, 'from 1');
});

test('JSX handed to a React package from a native handler is React\'s: rendered again in place, its native component kept', async () => {
  const { el } = globalThis.__app;
  click(el.querySelector('#show'));
  await settle();
  const custom = el.querySelector('.toaster b.custom');
  assert.ok(custom, 'the toast rendered the element');
  const counter = custom.querySelector('.counter');
  click(counter); click(counter);
  await settle();
  assert.equal(counter.textContent, 'count 2');
  const { toast } = await import(app.root + '/node_modules/toaster/index.mjs');
  toast.touch();
  await settle();
  assert.equal(el.querySelector('.toaster b.custom'), custom, 'the toast rendered again: the same element');
  assert.equal(el.querySelector('.counter'), counter);
  assert.equal(counter.textContent, 'count 2', 'and the native component in it kept its state');
});

test('native code that renders a React component object it holds in a binding goes through the bridge', async () => {
  const { mixedApp: again } = await import('./_helpers/mixed-app.mjs');
  const dyn = await again({
    'src/Dyn.jsx': `
import { signal } from 'what-framework';
import { pick } from 'kit';
export const n = signal(1);
export function Dyn() {
  const Tag = pick();
  return <section><Tag label={'n' + n()} /></section>;
}`,
  }, {
    packages: {
      kit: `
import { createElement as h, forwardRef, memo, useState } from 'react';
const Inner = memo(forwardRef(function Inner({ label }, ref) {
  const [c, setC] = useState(0);
  return h('button', { ref, className: 'inner', onClick: () => setC(c + 1) }, label + ':' + c);
}));
export function pick() { return Inner; }`,
    },
  });
  try {
    assert.doesNotMatch(dyn.code('src/Dyn.jsx'), /WhatReactIsland/, 'the plugin cannot tell: native code renders it');
    const mod = await dyn.load('src/Dyn.jsx');
    const el = container();
    mount(mod.Dyn(), el);
    await settle();
    const button = el.querySelector('.inner');
    assert.equal(button?.textContent, 'n1:0');
    click(button);
    await settle();
    assert.equal(el.querySelector('.inner').textContent, 'n1:1', 'its hooks ran in a render');
    mod.n(2);
    await settle();
    assert.equal(el.querySelector('.inner'), button);
    assert.equal(button.textContent, 'n2:1', 'a live prop reaches it, and its state stays');
  } finally {
    dyn.dispose();
  }
});

test('nativeValue hands on what is no native component as it is', async () => {
  const { nativeValue, native } = await import('../src/mixed.js');
  const React = await import('../src/index.js');
  class Shape {}
  const Memo = React.memo(() => null);
  const Fwd = React.forwardRef(() => null);
  for (const v of [Shape, Memo, Fwd, 'text', 3, null, { a: 1 }]) assert.equal(nativeValue(v), v);
  function Comp() { return 'x'; }
  assert.equal(nativeValue(Comp), native(Comp), 'the same wrapper as native()');
  assert.equal(nativeValue(Comp)(), 'x', 'called as a plain function, it is the function');
  function Point(x) { this.x = x; }
  assert.equal(new (nativeValue(Point))(3).x, 3, 'and constructed, the constructor');
});
