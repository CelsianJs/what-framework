// A native component inside a React tree gets a prop its React parent did
// not pass on the first render: the prop reaches it in place, and it keeps
// its state (mixed.js createLeaf). Compiled native files and h() alike.
// Run: node --test packages/react-compat/test/native-new-prop.test.js
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

const { window } = installDOM();
globalThis.__WHAT_DEV__ = true;

const { mixedApp } = await import('./_helpers/mixed-app.mjs');
const { h, signal, flushSync } = await import('what-core');
const React = await import('../src/index.js');
const { createRoot } = await import('../src/dom.js');
const { native } = await import('../src/mixed.js');
const { createElement: rce, useState, act } = React;

const settle = async () => { flushSync(); await new Promise((r) => setTimeout(r, 0)); };
const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
function container() {
  const el = document.createElement('div');
  document.body.appendChild(el);
  return el;
}

test('a prop the React parent passes later reaches an h() native component in place, with its state', async () => {
  const warnings = [];
  const warn = console.warn;
  console.warn = (...a) => warnings.push(a.join(' '));
  let seen = null;
  function Tag(props) {
    const k = signal(0);
    seen = props;
    return h('span', { class: 'tag', onclick: () => k(k() + 1), title: () => props.title ?? 'none' }, () => `${props.title ?? '-'}:${k()}`);
  }
  let setShow;
  function Parent() {
    const [show, set] = useState(false);
    setShow = set;
    return rce('div', null, show ? rce(native(Tag), { title: 'late', id: 1 }) : rce(native(Tag), { id: 1 }));
  }
  const el = container();
  try {
    act(() => createRoot(el).render(rce(Parent)));
    const span = el.querySelector('.tag');
    assert.equal(span.textContent, '-:0');
    assert.equal('title' in seen, false, 'a prop not passed yet is not in the props');
    assert.equal(Object.prototype.hasOwnProperty.call(seen, 'title'), false);
    click(span); click(span);
    await settle();
    assert.equal(span.textContent, '-:2');
    act(() => setShow(true));
    await settle();
    assert.equal(el.querySelector('.tag'), span, 'the same element: not rebuilt');
    assert.equal(span.textContent, 'late:2', 'the new prop, and the state it had');
    assert.equal(span.getAttribute('title'), 'late');
    assert.equal('title' in seen, true, 'and it is in the props once passed');
    assert.equal(Object.prototype.hasOwnProperty.call(seen, 'title'), true);
    assert.deepEqual(Object.keys(seen).sort(), ['id', 'title']);
    act(() => setShow(false));
    await settle();
    assert.equal(span.textContent, '-:2', 'a prop the parent stops passing reads undefined');
    assert.deepEqual(warnings, []);
  } finally {
    console.warn = warn;
  }
});

test('props are read-only in development, also those that arrive later', () => {
  let props = null;
  const Grab = (p) => { props = p; return h('i', null); };
  act(() => createRoot(container()).render(rce(native(Grab), { a: 1 })));
  assert.throws(() => { props.a = 2; }, TypeError);
  assert.throws(() => { props.b = 2; }, TypeError);
  assert.throws(() => { delete props.a; }, TypeError);
  assert.equal(props.a, 1);
});

const app = await mixedApp({
  'src/Card.jsx': `
import { signal } from 'what-framework';
export function Card(props) {
  const clicks = signal(0);
  return (
    <section class="card" title={props.title} onClick={() => clicks(clicks() + 1)}>
      <h2>{props.title}</h2>
      <p class="clicks">{clicks()}</p>
      {props.footer}
      {props.children}
    </section>
  );
}`,
  'src/Parent.jsx': `
import { useState } from 'react';
import { Card } from './Card.jsx';
export let more;
export function Parent() {
  const [n, setN] = useState(0);
  more = () => setN(n + 1);
  return n === 0 ? <Card /> : <Card title={'T' + n} footer={<em class="foot">f{n}</em>}><b class="kid">kid {n}</b></Card>;
}`,
});
after(() => app.dispose());

test('in compiled native code: a later prop placed as text, as an attribute and as React elements (children, a slot prop)', async () => {
  assert.deepEqual(app.kinds, { 'src/Card.jsx': 'native', 'src/Parent.jsx': 'react' });
  const { Parent } = await app.load('src/Parent.jsx');
  const mod = await app.load('src/Parent.jsx');
  const el = container();
  act(() => createRoot(el).render(rce(Parent)));
  const card = el.querySelector('.card');
  assert.equal(card.querySelector('h2').textContent, '');
  assert.equal(card.hasAttribute('title'), false);
  click(card); click(card); click(card);
  await settle();
  assert.equal(card.querySelector('.clicks').textContent, '3');
  act(() => mod.more());
  await settle();
  assert.equal(el.querySelector('.card'), card, 'the native component was not rebuilt');
  assert.equal(card.querySelector('.clicks').textContent, '3', 'its state is kept');
  assert.equal(card.querySelector('h2').textContent, 'T1');
  assert.equal(card.getAttribute('title'), 'T1');
  assert.equal(card.querySelector('.foot')?.textContent, 'f1', 'a slot prop placed where it reads it');
  assert.equal(card.querySelector('.kid')?.textContent, 'kid 1', 'children that came later');
  const foot = card.querySelector('.foot');
  act(() => mod.more());
  await settle();
  assert.equal(card.querySelector('h2').textContent, 'T2');
  assert.equal(card.querySelector('.foot'), foot, 'React patches the slot in place');
  assert.equal(foot.textContent, 'f2');
});
