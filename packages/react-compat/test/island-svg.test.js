// A React component that renders bare SVG children (`<g>`, `<path>`) draws
// as SVG wherever its DOM parent is SVG: under an <svg> written in another
// file, inside a native component that renders the <svg>, and as React
// children a native component places in one (runtime.js _placeMode).
// Run: node --test packages/react-compat/test/island-svg.test.js
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

installDOM();
globalThis.__WHAT_DEV__ = true;

const { mixedApp } = await import('./_helpers/mixed-app.mjs');
const { mount, flushSync } = await import('what-core');
const React = await import('../src/index.js');
const { createRoot } = await import('../src/dom.js');
const { createElement: rce, act } = React;

const SVG = 'http://www.w3.org/2000/svg';
const HTML = 'http://www.w3.org/1999/xhtml';
const MATHML = 'http://www.w3.org/1998/Math/MathML';
const settle = async () => { flushSync(); await new Promise((r) => setTimeout(r, 0)); };
function container() {
  const el = document.createElement('div');
  document.body.appendChild(el);
  return el;
}
const ns = (root, selector) => [...root.querySelectorAll(selector)].map((n) => n.namespaceURI);

const app = await mixedApp({
  // A native component that renders the <svg> its children go in.
  'src/Frame.jsx': `
export function Frame(props) {
  return <svg class="frame" width="20" height="20">{props.children}</svg>;
}`,
  // React tags with no <svg> around them in this file.
  'src/Shapes.jsx': `
import { Bars, Tip, Ident } from 'charts';
export function Layer() {
  return <Bars n={2} />;
}
export function Titled() {
  return <Tip />;
}
export function Formula() {
  return <Ident />;
}`,
  'src/Page.jsx': `
import { Bars } from 'charts';
import { Frame } from './Frame.jsx';
import { Layer, Titled, Formula } from './Shapes.jsx';
export function InFrame() {
  return <div><Frame><Bars n={3} /></Frame></div>;
}
export function InOtherFile() {
  return <svg class="other"><Layer /><Titled /></svg>;
}
export function InMath() {
  return <math><Formula /></math>;
}
export function Beside() {
  return <section><Bars n={1} /></section>;
}`,
  // A React file that hands React children to the native <Frame>.
  'src/Old.jsx': `
import { useState } from 'react';
import { Bars } from 'charts';
import { Frame } from './Frame.jsx';
export let grow;
export function Old() {
  const [n, setN] = useState(1);
  grow = () => setN(n + 1);
  return <Frame><Bars n={n} /></Frame>;
}`,
}, {
  packages: {
    charts: `
import { createElement as h } from 'react';
export function Bars({ n }) {
  return h('g', { className: 'bars' }, Array.from({ length: n }, (_, i) => h('path', { key: i, className: 'bar', d: 'M0 0h' + (i + 1), strokeWidth: 2 })));
}
export function Tip() {
  return h('title', { className: 'tip' }, 'a tip');
}
export function Ident() {
  return h('mi', { className: 'ident' }, 'x');
}`,
  },
});
after(() => app.dispose());

test('a React tag inside a native component that renders the <svg> (its children, another file) draws as SVG', async () => {
  const { InFrame } = await app.load('src/Page.jsx');
  const root = container();
  mount(InFrame(), root);
  await settle();
  assert.deepEqual(ns(root, 'g.bars, path.bar'), [SVG, SVG, SVG, SVG]);
  assert.equal(root.querySelector('path.bar').getAttribute('stroke-width'), '2');
});

test('a React tag in a native component called inside an <svg> written in another file draws as SVG, a <title> included', async () => {
  const { InOtherFile } = await app.load('src/Page.jsx');
  const root = container();
  mount(InOtherFile(), root);
  await settle();
  assert.deepEqual(ns(root, 'svg.other g.bars, svg.other path.bar'), [SVG, SVG, SVG]);
  assert.deepEqual(ns(root, 'title.tip'), [SVG], 'a tag SVG shares with HTML takes the namespace of its place');
});

test('and as MathML inside a <math> written in another file', async () => {
  const { InMath } = await app.load('src/Page.jsx');
  const root = container();
  mount(InMath(), root);
  await settle();
  assert.deepEqual(ns(root, 'mi.ident'), [MATHML]);
});

test('a React tag in HTML stays HTML', async () => {
  const { Beside } = await app.load('src/Page.jsx');
  const root = container();
  mount(Beside(), root);
  await settle();
  assert.equal(root.querySelector('section').namespaceURI, HTML);
  assert.deepEqual(ns(root, 'g.bars'), [SVG], 'an element only SVG has is SVG wherever it stands, as what-core creates one');
});

test('React children a native component places in its <svg> draw as SVG, also the rows that come later', async () => {
  const mod = await app.load('src/Old.jsx');
  const root = container();
  act(() => createRoot(root).render(rce(mod.Old)));
  assert.deepEqual(ns(root, 'g.bars, path.bar'), [SVG, SVG]);
  act(() => mod.grow());
  await settle();
  assert.deepEqual(ns(root, 'g.bars, path.bar'), [SVG, SVG, SVG]);
});
