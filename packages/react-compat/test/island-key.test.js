// A React tag with a key in a native file, outside a list: the key is
// React's, so a new one remounts the element in the island's next commit
// (React's order: the old tree's layout cleanups, the new tree's layout
// effects, then the passive ones the same way), and the island keeps its
// root. An island whose native owner goes takes its own nodes with it, also
// the ones React put in place of what native code placed (a boundary that
// rendered its fallback, then its children again).
// Run: node --test packages/react-compat/test/island-key.test.js
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

const { window } = installDOM();
globalThis.__WHAT_DEV__ = true;

const { mixedApp } = await import('./_helpers/mixed-app.mjs');
const { mount, flushSync, h } = await import('what-core');

const settle = async () => { flushSync(); await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); };
const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
const apps = [];
after(() => { for (const app of apps) app.dispose(); });

const KIT = `import { Component, createElement as h } from 'react';
export class Boundary extends Component {
  constructor(p) { super(p); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  render() {
    return this.state.error
      ? h('b', { id: 'retry', onClick: () => { this.props.onReset(); this.setState({ error: null }); } }, 'failed')
      : this.props.children;
  }
}`;

async function page() {
  const app = await mixedApp({
    'src/App.jsx': `import { signal } from 'what-framework';
import { Boundary } from 'kit';
import { Late, EffectBomb, Tracker } from './parts.jsx';
export const b = signal(0);
const armed = signal(false);
export function App() {
  return <div><i id="arm" onClick={() => armed(true)}>a</i>
    <Boundary key={b()} onReset={() => armed(false)}><Tracker /><EffectBomb armed={armed()} /><Late /></Boundary></div>;
}`,
    'src/parts.jsx': `import { useState, useEffect, useLayoutEffect } from 'react';
export const life = [];
export function Tracker() {
  useLayoutEffect(() => { life.push('layout+'); return () => life.push('layout-'); }, []);
  useEffect(() => { life.push('effect+'); return () => life.push('effect-'); }, []);
  return null;
}
export function Late() { const [n, setN] = useState(0); return <button id="count" onClick={() => setN(n + 1)}>count {n}</button>; }
export function EffectBomb({ armed }) { useEffect(() => { if (armed) throw new Error('boom'); }, [armed]); return <span>ok</span>; }`,
  }, { packages: { kit: KIT } });
  apps.push(app);
  return { ...(await app.load('src/App.jsx')), ...(await app.load('src/parts.jsx')) };
}

test('a new key on a React tag outside a list remounts it in one React commit, in React\'s order', async () => {
  const { App, b, life } = await page();
  const el = document.createElement('div');
  document.body.appendChild(el);
  const stop = mount(h(App, {}), el); await settle();
  click(el.querySelector('#count')); await settle();
  assert.equal(el.querySelector('#count').textContent, 'count 1');
  life.length = 0;
  b(1); await settle();
  assert.equal(el.querySelector('#count').textContent, 'count 0', 'what is inside mounts fresh');
  assert.deepEqual(life, ['layout-', 'layout+', 'effect-', 'effect+']);
  assert.equal(el.querySelectorAll('#count').length, 1);
  stop();
  el.remove();
});

test('an island takes its own nodes out when its owner goes, after a boundary in it recovered', async () => {
  const { App, b } = await page();
  const el = document.createElement('div');
  document.body.appendChild(el);
  const stop = mount(h(App, {}), el); await settle();
  click(el.querySelector('#arm'));
  for (let i = 0; i < 50 && el.querySelector('#retry') === null; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(el.querySelector('#retry')?.textContent, 'failed', 'the boundary caught the effect\'s error');
  click(el.querySelector('#retry')); await settle();
  assert.equal(el.querySelector('#count').textContent, 'count 0');
  b(2); await settle();
  assert.equal(el.querySelectorAll('#count').length, 1, 'nothing of the old tree stays');
  stop(); await settle();
  assert.equal(el.querySelector('#count'), null, 'unmounting the page takes the island\'s nodes out');
});
