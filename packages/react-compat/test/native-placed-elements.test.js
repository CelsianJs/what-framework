// React elements that native code places itself (a value a React file made,
// `{rows(order())}`), with what-core's vnode renderer in the program: native
// code that calls h(), a native component inside a React tree, and a page
// that hydrates. React's reconciler keeps the rows (mixed.js holeRows, which
// what-core's regions hand such a value to: vnode-renderer.js
// _installForeignRows): a keyed row keeps its node, its state, typed text and
// the focus when its props change and when it moves, an unkeyed list is
// patched in place, and hydration adopts the server's nodes for them.
// (native-keyed-list.test.js has the production builds.)
// Run: node --test packages/react-compat/test/native-placed-elements.test.js
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

const { window } = installDOM();
globalThis.__WHAT_DEV__ = true;

const { mixedApp } = await import('./_helpers/mixed-app.mjs');
const { h, mount, flushSync, signal, getDiagnostics, clearDiagnostics } = await import('what-core');
const { hydrate } = await import('what-core/render');
const server = await import('../../server/src/index.js');
const React = await import('../src/index.js');
const { createRoot } = await import('../src/dom.js');
const { _hydrateIslands } = await import('../src/mixed.js');

const settle = async () => { flushSync(); for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0)); };
const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

const FILES = {
  // A React file: rows with state, made for native code to place.
  'src/rows.jsx': `
import { useState } from 'react';
export function Row({ id, label }) {
  const [count, setCount] = useState(0);
  return (
    <li data-row={id}>
      <button onClick={() => setCount(count + 1)}>{count}</button>
      <input defaultValue={id} />
      <i>{label}</i>
    </li>
  );
}
export const keyed = (order) => order.map((id) => <Row key={id} id={id} label={id + order.length} />);
export const unkeyed = (order) => order.map((id) => <Row id={id} label={id + order.length} />);`,
  // Native code places them, in compiled JSX.
  'src/Page.jsx': `
import { signal } from 'what-framework';
import { keyed, unkeyed } from './rows.jsx';
export const order = signal(['a', 'b']);
export const labels = signal(['p', 'q']);
export function Page() {
  return (
    <main>
      <ul id="keyed">{keyed(order())}</ul>
      <ul id="unkeyed">{unkeyed(labels())}</ul>
    </main>
  );
}`,
  // A React file that renders a native component, which places React rows.
  'src/Shell.jsx': `
import { useState } from 'react';
import { Holder } from './Holder.jsx';
export let tick;
export function Shell() {
  const [n, setN] = useState(0);
  tick = () => setN(n + 1);
  return <Holder n={n} />;
}`,
  'src/Holder.jsx': `
import { keyed } from './rows.jsx';
export function Holder(props) {
  return <ul id="held">{keyed(props.n % 2 ? ['b', 'a'] : ['a', 'b'])}</ul>;
}`,
  // A native component handed React elements: children (several) and a slot prop.
  'src/Card.jsx': `
import { signal } from 'what-framework';
export function Card(props) {
  const clicks = signal(0);
  return (
    <section class="card">
      <header>{props.header}</header>
      <div class="body">{props.children}</div>
      <b class="native" onClick={() => clicks(clicks() + 1)}>{clicks()}</b>
    </section>
  );
}`,
  // A React component that hands them over, inside an island of a native page.
  'src/Panel.jsx': `
import { useState } from 'react';
import { Card } from './Card.jsx';
export function Panel({ n }) {
  const [c, setC] = useState(0);
  return (
    <Card header={<input id="head" defaultValue="head" />}>
      <input id="kid" defaultValue="kid" />
      <button id="react" onClick={() => setC(c + 1)}>{c}</button>
      <span id="n">{n}</span>
    </Card>
  );
}`,
  'src/SlotPage.jsx': `
import { signal } from 'what-framework';
import { Panel } from './Panel.jsx';
export const n = signal(1);
export function SlotPage() {
  return <main><Panel n={n()} /></main>;
}`,
};

const app = await mixedApp(FILES);
after(() => app.dispose());

function rowsOf(list) {
  const ids = () => [...list.querySelectorAll('[data-row]')].map((el) => el.dataset.row).join('');
  const labels = () => [...list.querySelectorAll('i')].map((el) => el.textContent).join(' ');
  return { ids, labels, row: (id) => list.querySelector(`[data-row=${id}]`) };
}

// What React keeps of a keyed row a: its node, its state, the typed text and
// the focus, as its props change, when a row comes before it, and when it moves.
async function assertKeyed(list, order) {
  const r = rowsOf(list);
  const row = r.row('a');
  const input = row.querySelector('input');
  click(row.querySelector('button'));
  await settle();
  input.focus();
  input.value = 'typed';
  order(['x', 'a', 'b']);
  await settle();
  assert.equal(r.ids(), 'xab');
  assert.equal(r.labels(), 'x3 a3 b3', 'the new props, in the kept rows');
  assert.equal(r.row('a'), row, 'the same node, with props that changed');
  assert.equal(row.querySelector('button').textContent, '1', 'its state');
  assert.equal(input.value, 'typed', 'the typed text');
  assert.equal(document.activeElement, input, 'the focus');
  input.setSelectionRange(1, 3);
  order(['b', 'a', 'x']);
  await settle();
  assert.equal(r.ids(), 'bax');
  assert.equal(r.row('a'), row);
  assert.equal(document.activeElement, input, 'a moved row keeps the focus');
  assert.deepEqual([input.selectionStart, input.selectionEnd], [1, 3], 'and the selection');
}

test('compiled native code, with what-core\'s vnode renderer in the program: a keyed list of React elements keeps its rows', async () => {
  // This program has what-core's renderer: h() is defined (mixed.js and this
  // test import it) and has made a vnode.
  h('i', null);
  const { Page, order } = await app.load('src/Page.jsx');
  document.body.innerHTML = '<div id="app"></div>';
  const dispose = mount(Page(), document.getElementById('app'));
  await settle();
  await assertKeyed(document.getElementById('keyed'), order);
  dispose();
});

test('an unkeyed list of React elements is patched in place, not built again on every change', async () => {
  const { Page, labels } = await app.load('src/Page.jsx');
  document.body.innerHTML = '<div id="app"></div>';
  const dispose = mount(Page(), document.getElementById('app'));
  await settle();
  const list = document.getElementById('unkeyed');
  const r = rowsOf(list);
  const [first, second] = list.querySelectorAll('li');
  click(first.querySelector('button'));
  await settle();
  labels(['p', 'q', 'r']);
  await settle();
  assert.equal(r.labels(), 'p3 q3 r3');
  assert.equal(list.querySelectorAll('li')[0], first, 'the first row, by place');
  assert.equal(list.querySelectorAll('li')[1], second);
  assert.equal(first.querySelector('button').textContent, '1', 'with its state');
  dispose();
});

test('native h() code that places React elements keeps them as React does', async () => {
  const { keyed } = await app.load('src/rows.jsx');
  const order = signal(['a', 'b']);
  document.body.innerHTML = '<div id="app"></div>';
  const dispose = mount(h('ul', { id: 'h' }, () => keyed(order())), document.getElementById('app'));
  await settle();
  await assertKeyed(document.getElementById('h'), order);
  dispose();
});

test('a native component inside a React tree places React rows that its React parent\'s renders keep', async () => {
  const mod = await app.load('src/Shell.jsx');
  document.body.innerHTML = '<div id="app"></div>';
  React.act(() => createRoot(document.getElementById('app')).render(React.createElement(mod.Shell)));
  const list = document.getElementById('held');
  const r = rowsOf(list);
  const row = r.row('a');
  const input = row.querySelector('input');
  click(row.querySelector('button'));
  await settle();
  input.focus();
  React.act(() => mod.tick());
  await settle();
  assert.equal(r.ids(), 'ba');
  assert.equal(r.row('a'), row, 'moved, the same node');
  assert.equal(row.querySelector('button').textContent, '1');
  assert.equal(document.activeElement, input, 'with the focus');
});

// useId in React elements hydration adopts: rows native code places, and
// what a native component places (children, a slot prop).
FILES['src/ids.jsx'] = `
import { useId } from 'react';
import { Card } from './Card.jsx';
export function Field({ label }) { const id = useId(); return <p class="field"><label htmlFor={id}>{label}</label><input id={id} /></p>; }
export const fields = (list) => list.map((l) => <Field key={l} label={l} />);
export function Carded() { return <Card header={<Field label="head" />}><Field label="kid" /><Field label="kid2" /></Card>; }`;
FILES['src/IdPage.jsx'] = `
import { fields, Carded } from './ids.jsx';
function Tail() { return <b class="tail">tail</b>; }
export function IdPage() { return <main><section>{fields(['a', 'b'])}</section><Tail /><Carded /></main>; }`;

const ssr = await mixedApp(FILES, { compile: { generate: 'ssr' } });
const client = await mixedApp(FILES, { compile: { hydratable: true } });
after(() => { ssr.dispose(); client.dispose(); });

test('a page that hydrates adopts the server\'s nodes for React elements native code placed, and keeps them by React\'s rules after', async () => {
  const html = server.renderToHydratableString(h((await ssr.load('src/Page.jsx')).Page));
  assert.match(html, /<li data-row="a">/, 'the server renders them');
  document.body.innerHTML = `<div id="app">${html}</div>`;
  const app = document.getElementById('app');
  const serverRow = app.querySelector('#keyed [data-row=a]');
  const serverInput = serverRow.querySelector('input');
  // Before the page hydrates: focused, typed into.
  serverInput.focus();
  serverInput.value = 'typed early';
  const before = new Set(app.querySelectorAll('*'));
  _hydrateIslands();
  clearDiagnostics();
  const records = [];
  const mod = await client.load('src/Page.jsx');
  hydrate(h(mod.Page), app, { onHydrationError: (info) => records.push(info) });
  await settle();
  assert.deepEqual(records, [], 'no mismatch');
  assert.deepEqual(getDiagnostics().events.filter((e) => e.code === 'ERR_HYDRATION_MISMATCH'), []);
  assert.deepEqual([...app.querySelectorAll('*')].filter((el) => !before.has(el)).map((el) => el.outerHTML), [], 'nothing built again');
  assert.equal(app.querySelector('#keyed [data-row=a]'), serverRow, 'the server\'s row');
  assert.equal(document.activeElement, serverInput, 'the focus');
  assert.equal(serverInput.value, 'typed early', 'the typed text');
  // The rows are live, and kept by React's rules from here on.
  click(serverRow.querySelector('button'));
  await settle();
  assert.equal(serverRow.querySelector('button').textContent, '1');
  mod.order(['x', 'a', 'b']);
  await settle();
  assert.equal(app.querySelector('#keyed [data-row=a]'), serverRow, 'its props changed: the same node');
  assert.equal(rowsOf(app.querySelector('#keyed')).labels(), 'x3 a3 b3');
  assert.equal(serverRow.querySelector('button').textContent, '1');
  assert.equal(document.activeElement, serverInput);
  mod.order(['b', 'a', 'x']);
  await settle();
  assert.equal(app.querySelector('#keyed [data-row=a]'), serverRow);
  assert.equal(document.activeElement, serverInput, 'moved, with the focus');
  const unkeyed = app.querySelectorAll('#unkeyed li');
  mod.labels(['p', 'q', 'r']);
  await settle();
  assert.equal(app.querySelectorAll('#unkeyed li')[0], unkeyed[0], 'an unkeyed row is kept by place');
});

test('hydration adopts the React elements a native component places (its children, a slot prop), with focus and typed text', async () => {
  const html = server.renderToHydratableString(h((await ssr.load('src/SlotPage.jsx')).SlotPage));
  assert.match(html, /<header><!--\$--><!--\[\]--><input id="head" value="head"\/?><!--\/\[\]--><!--\/\$--><\/header>/, 'each slot between markers of its own');
  assert.match(html, /<div class="body"><!--\$--><!--\[\]--><input id="kid" value="kid"\/?><!--\/\[\]--><!--\/\$--><!--\$--><!--\[\]--><button id="react">0<\/button>/, 'a slot per child');
  document.body.innerHTML = `<div id="app">${html}</div>`;
  const app = document.getElementById('app');
  const theirs = { head: app.querySelector('#head'), kid: app.querySelector('#kid'), react: app.querySelector('#react'), card: app.querySelector('.card') };
  theirs.kid.focus();
  theirs.kid.value = 'typed early';
  const before = new Set(app.querySelectorAll('*'));
  clearDiagnostics();
  const records = [];
  const mod = await client.load('src/SlotPage.jsx');
  hydrate(h(mod.SlotPage), app, { onHydrationError: (info) => records.push(info) });
  await settle();
  assert.deepEqual(records, [], 'no mismatch');
  assert.deepEqual([...app.querySelectorAll('*')].filter((el) => !before.has(el)).map((el) => el.outerHTML), [], 'nothing built again');
  assert.equal(app.querySelector('.card'), theirs.card, 'the native component\'s nodes are the server\'s');
  assert.equal(app.querySelector('#head'), theirs.head, 'a slot prop\'s element');
  assert.equal(app.querySelector('#kid'), theirs.kid, 'a child');
  assert.equal(document.activeElement, theirs.kid, 'the focus');
  assert.equal(theirs.kid.value, 'typed early', 'the typed text');
  click(theirs.react);
  click(app.querySelector('.native'));
  await settle();
  assert.equal(theirs.react.textContent, '1', 'React state in the slot');
  assert.equal(app.querySelector('.native').textContent, '1', 'native state in the component');
  mod.n(2);
  await settle();
  assert.equal(app.querySelector('#n').textContent, '2', 'a new prop, patched in place');
  assert.equal(app.querySelector('#kid'), theirs.kid);
  assert.equal(app.querySelector('.card'), theirs.card);
  assert.equal(theirs.react.textContent, '1');
});

test('hydrated React rows and slots give the ids the server gave (useId), and what follows keeps its place', async () => {
  const html = server.renderToHydratableString(h((await ssr.load('src/IdPage.jsx')).IdPage));
  document.body.innerHTML = `<div id="app">${html}</div>`;
  const app = document.getElementById('app');
  const ids = () => [...app.querySelectorAll('.field input')].map((i) => i.id);
  const serverIds = ids();
  assert.equal(new Set(serverIds).size, 5, 'five fields, five ids');
  const before = new Set(app.querySelectorAll('*'));
  clearDiagnostics();
  const records = [];
  hydrate(h((await client.load('src/IdPage.jsx')).IdPage), app, { onHydrationError: (info) => records.push(info) });
  await settle();
  assert.deepEqual(records, [], 'no mismatch');
  assert.deepEqual(ids(), serverIds);
  for (const label of app.querySelectorAll('.field label')) assert.equal(label.htmlFor, label.nextSibling.id);
  assert.deepEqual([...app.querySelectorAll('*')].filter((el) => !before.has(el)).map((el) => el.outerHTML), [], 'nothing built again');
});
