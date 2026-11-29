// Mixed mode: a native What file's delegated handlers (`el.$$click`, which
// what-core runs from one listener on the document) and a React tree's
// (which what-react runs from its root's container) run in the order of the
// event's path, in both directions, as they would if every layer were React
// or every layer native: a native button inside a React card runs before the
// card and its stopPropagation() keeps the card's onClick from running, and a
// React button inside a native box runs before the box and can stop it.
// React's change event follows its own event the same way.
// Run: node --test packages/react-compat/test/mixed-event-order.test.js
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

const { window } = installDOM();
globalThis.__WHAT_DEV__ = true;

const { mixedApp } = await import('./_helpers/mixed-app.mjs');
const { mount, flushSync } = await import('what-core');

const settle = async () => { flushSync(); await new Promise((r) => setTimeout(r, 0)); };
const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
const type = (el, value) => {
  el.value = value;
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
};

const app = await mixedApp({
  'src/log.js': `export const log = [];`,
  // Native: a button that stops its click, a box that places what it is
  // handed, a box that renders a React component of its own (an island), and
  // a field with native input and change handlers.
  'src/Native.jsx': `
import { log } from './log.js';
import { Inner } from './Inner.jsx';
export function DeleteButton(props) {
  return <span class="leafbox" onClick={() => log.push('native leafbox')}>
    <button class="delete" onClick={(e) => { log.push('native delete'); if (props.stop) e.stopPropagation(); }}>delete</button>
  </span>;
}
export function Box(props) {
  return <div class="box" onClick={(e) => { log.push('native box'); if (props.stop) e.stopPropagation(); }}>{props.children}</div>;
}
export function IslandBox() {
  return <div class="island-box" onClick={() => log.push('native island box')}><Inner /></div>;
}
export function Field() {
  return <input class="field" onInput={() => log.push('native input')} onChange={() => log.push('native change')} />;
}
export function ChangeBox(props) {
  return <div class="change-box" onChange={() => log.push('native box change')}>{props.children}</div>;
}`,
  'src/Inner.jsx': `
import { useState } from 'react';
import { log } from './log.js';
export function Inner() {
  const [n] = useState(0);
  return <i class="inner" onClick={() => log.push('react inner ' + n)}>inner</i>;
}`,
  // React: a clickable card around native content and React content placed
  // in a native box.
  'src/Card.jsx': `
import { useState } from 'react';
import { log } from './log.js';
import { DeleteButton, Box, IslandBox, Field, ChangeBox } from './Native.jsx';
export function Card(props) {
  const [opened, setOpened] = useState(0);
  return (
    <div class="card" onClick={() => { log.push('react card'); setOpened(opened + 1); }}
      onInput={() => log.push('react input')} onChange={() => log.push('react change')}>
      <DeleteButton stop={props.stop} />
      <Box stop={props.boxStop}>
        <button class="react-btn" onClick={(e) => { log.push('react button'); if (props.reactStop) e.stopPropagation(); }}>r</button>
      </Box>
      <IslandBox />
      <Field />
      <ChangeBox><input class="react-field" onChange={() => log.push('react field change')} /></ChangeBox>
      <b class="opened">{opened}</b>
    </div>
  );
}`,
  // Native: a page around the card.
  'src/Page.jsx': `
import { log } from './log.js';
import { Card } from './Card.jsx';
export function Page(props) {
  return <main class="outer" onClick={() => log.push('native outer')} onChange={() => log.push('native outer change')}><Card stop={props.stop} boxStop={props.boxStop} reactStop={props.reactStop} /></main>;
}`,
});
after(() => app.dispose());

const { log } = await app.load('src/log.js');
const { Page } = await app.load('src/Page.jsx');

async function page(props = {}) {
  const el = document.body.appendChild(document.createElement('div'));
  const dispose = mount(Page(props), el);
  await settle();
  log.length = 0;
  return { el, dispose };
}

test('the plugin compiled the native files with delegated handlers and the React file for what-react', () => {
  assert.equal(app.kinds['src/Native.jsx'], 'native');
  assert.equal(app.kinds['src/Card.jsx'], 'react');
  assert.match(app.code('src/Native.jsx'), /\$\$click = /, 'a native handler is delegated');
});

test("a native element inside a React component runs before it, and its stopPropagation() keeps the React component's onClick from running", async () => {
  const stopped = await page({ stop: true });
  click(stopped.el.querySelector('.delete'));
  await settle();
  assert.deepEqual(log, ['native delete']);
  assert.equal(stopped.el.querySelector('.opened').textContent, '0', 'the card did not open');
  stopped.dispose();

  const open = await page();
  click(open.el.querySelector('.delete'));
  await settle();
  assert.deepEqual(log, ['native delete', 'native leafbox', 'react card', 'native outer'], 'innermost first, through every layer');
  assert.equal(open.el.querySelector('.opened').textContent, '1');
  open.dispose();
});

test('a React element a native component places runs before it, and each can stop the other', async () => {
  const plain = await page();
  click(plain.el.querySelector('.react-btn'));
  assert.deepEqual(log, ['react button', 'native box', 'react card', 'native outer']);
  plain.dispose();

  const boxStops = await page({ boxStop: true });
  click(boxStops.el.querySelector('.react-btn'));
  assert.deepEqual(log, ['react button', 'native box'], 'the native box stops the React card around it');
  boxStops.dispose();

  const reactStops = await page({ reactStop: true });
  click(reactStops.el.querySelector('.react-btn'));
  assert.deepEqual(log, ['react button'], 'the React button stops the native box around it');
  reactStops.dispose();
});

test('a React island inside a native component inside a React component: each layer in turn', async () => {
  const { el, dispose } = await page();
  click(el.querySelector('.inner'));
  assert.deepEqual(log, ['react inner 0', 'native island box', 'react card', 'native outer']);
  dispose();
});

test("React's change event follows its own event, each in the order of the path", async () => {
  const { el, dispose } = await page();
  // A field React does not render has no React onChange, as in React.
  type(el.querySelector('.field'), 'y');
  await settle();
  assert.deepEqual(log, ['native input', 'react input', 'native change', 'native outer change']);
  log.length = 0;
  // React elements a native component places are a React root of their own
  // (MIXED.md): theirs first, then the card's, each its event and its change.
  type(el.querySelector('.react-field'), 'x');
  await settle();
  assert.deepEqual(log, ['react field change', 'react input', 'native box change', 'native outer change']);
  dispose();
});

test('a click outside every React handler reaches the native handlers once, in order', async () => {
  const { el, dispose } = await page();
  click(el.querySelector('.opened'));
  click(el.querySelector('.leafbox'));
  assert.deepEqual(log, ['react card', 'native outer', 'native leafbox', 'react card', 'native outer']);
  dispose();
});

test("a React root that hears onInput but not onChange leaves native onChange to the document's listener", async () => {
  const local = await mixedApp({
    'src/log.js': `export const log = [];`,
    'src/Field.jsx': `
import { log } from './log.js';
export function Field() {
  return <input class="box" type="checkbox" onChange={() => log.push('native change')} />;
}`,
    'src/Form.jsx': `
import { useState } from 'react';
import { log } from './log.js';
import { Field } from './Field.jsx';
export function Form() {
  const [n] = useState(0);
  return <div class="form" onInput={() => log.push('react input ' + n)}><Field /></div>;
}`,
    'src/Page.jsx': `
import { Form } from './Form.jsx';
export function Page() {
  return <main><Form /></main>;
}`,
  });
  try {
    const { log: seen } = await local.load('src/log.js');
    const { Page: Root } = await local.load('src/Page.jsx');
    const el = document.body.appendChild(document.createElement('div'));
    const dispose = mount(Root(), el);
    await settle();
    el.querySelector('.box').click();
    assert.deepEqual(seen, ['react input 0', 'native change']);
    dispose();
  } finally {
    local.dispose();
  }
});

test('a React root whose container is a native element right inside a React element: that element\'s handler runs once, in its place', async () => {
  const { delegateEvents } = await import('what-core/render');
  const React = await import('../src/index.js');
  const { createRoot } = await import('../src/dom.js');
  const { act } = React;
  const seen = [];
  delegateEvents(['click']);
  const outer = document.body.appendChild(document.createElement('main'));
  outer.$$click = () => seen.push('native outer');
  let card = null;
  const a = createRoot(outer.appendChild(document.createElement('div')));
  act(() => a.render(React.createElement('div', { className: 'card', ref: (el) => { card = el; }, onClick: () => seen.push('react card') })));
  // Native code puts an element of its own in the card and renders a React root in it.
  const holder = card.appendChild(document.createElement('p'));
  holder.$$click = () => seen.push('native holder');
  const d = createRoot(holder);
  act(() => d.render(React.createElement('i', { onClick: () => seen.push('react inner') }, 'inner')));
  click(holder.querySelector('i'));
  click(holder.querySelector('i'));
  assert.deepEqual(seen, ['react inner', 'native holder', 'react card', 'native outer', 'react inner', 'native holder', 'react card', 'native outer']);
  act(() => { d.unmount(); a.unmount(); });
  outer.remove();
});
