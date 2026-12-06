// Translate mode's React root (mixed-plugin.js nativeRoots): an entry's
// `createRoot(el).render(<App />)` whose element is a translated component
// mounts it natively, so a program whose components all translated carries
// none of what-react's runtime; any other root stays React's, and a React
// component that appears later (a lazy route) brings what-react with it.
// Each app goes through the mixed plugin and what-compiler as Vite runs them
// (_helpers/mixed-app.mjs); translate-root-build.test.js builds apps with Vite.
// Run: node --test packages/react-compat/test/translate-root.test.js
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

const { window } = installDOM();
globalThis.__WHAT_DEV__ = true;

const { mixedApp } = await import('./_helpers/mixed-app.mjs');
const { flushSync } = await import('what-core');

const apps = [];
after(() => {
  for (const app of apps) app.dispose();
});
const translateApp = async (files, options = {}) => {
  const app = await mixedApp(files, { ...options, plugin: { translate: true } });
  apps.push(app);
  return app;
};
const settle = async () => { flushSync(); await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); };
const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
let containers = 0;
function container() {
  const el = document.createElement('div');
  el.id = `root-${++containers}`;
  document.body.appendChild(el);
  return el;
}

const COUNTER = `import { useState } from 'react';
export default function App({ label }) {
  const [n, setN] = useState(0);
  return <button className="go" onClick={() => setN(n + 1)}>{label}:{n}</button>;
}
`;

test('a React root whose element is a translated component mounts it natively', async () => {
  const el = container();
  const app = await translateApp({
    'src/App.jsx': COUNTER,
    'src/main.jsx': `import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';

createRoot(document.getElementById('${el.id}')).render(
  <StrictMode>
    <App label="n" />
  </StrictMode>,
);
`,
  });
  const main = app.code('src/main.jsx');
  assert.doesNotMatch(main, /react-dom|what-react\/mixed|createRoot\(/, 'the entry imports nothing of what-react\'s runtime');
  assert.match(main, /_\$root/, 'it mounts through translated.js _$root');
  assert.doesNotMatch(main, /what-react: react source/, 'what-compiler compiles the entry');
  await app.load('src/main.jsx');
  assert.equal(el.innerHTML, '<button class="go">n:0</button>', 'mounted when the statement runs, as what-react\'s root renders at the top of a module');
  const button = el.querySelector('.go');
  click(button); await settle();
  assert.equal(el.textContent, 'n:1');
  assert.equal(el.querySelector('.go'), button);
});

test('the entry shapes that mount natively: a root held for one render, ReactDOM.createRoot, the file\'s own component', async () => {
  const el = container();
  const app = await translateApp({
    'src/main.jsx': `import React, { useState } from 'react';
import ReactDOM from 'react-dom/client';

function App() {
  const [n, setN] = useState(1);
  return <p className="out" onClick={() => setN(n * 2)}>{n}</p>;
}

const root = ReactDOM.createRoot(document.getElementById('${el.id}'));
root.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
`,
  });
  const main = app.code('src/main.jsx');
  assert.doesNotMatch(main, /react-dom|createRoot\(|StrictMode/);
  await app.load('src/main.jsx');
  assert.equal(el.textContent, '1');
  click(el.querySelector('.out')); await settle();
  assert.equal(el.textContent, '2');
});

test('a root that is not a translated component\'s, or that the app holds, stays React\'s', async () => {
  const els = Array.from({ length: 6 }, container);
  const app = await translateApp({
    'src/App.jsx': COUNTER,
    'src/Kept.jsx': `import { useState, useSyncExternalStore } from 'react';
export default function Kept() {
  useSyncExternalStore(() => () => {}, () => 0);
  const [n, setN] = useState(0);
  return <button className="kept" onClick={() => setN(n + 1)}>kept:{n}</button>;
}
`,
    'src/main.jsx': `import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import Kept from './Kept.jsx';
const $ = (i) => document.getElementById(['${els.map((e) => e.id).join("', '")}'][i]);

createRoot($(0), { identifierPrefix: 'p' }).render(<App label="options" />);
export const held = createRoot($(1));
held.render(<App label="held" />);
createRoot($(2)).render(<Kept />);
createRoot($(3)).render(<StrictMode><App label="a" /><App label="b" /></StrictMode>);
createRoot($(4)).render(<div><App label="div" /></div>);
const twice = createRoot($(5));
twice.render(<App label="first" />);
twice.render(<App label="second" />);
`,
  });
  const main = app.code('src/main.jsx');
  assert.doesNotMatch(main, /_\$root/, 'no root mounts natively');
  assert.match(main, /react-dom\/client|react-compat\/src\/dom\.js/);
  const { held } = await app.load('src/main.jsx');
  await settle();
  assert.deepEqual(els.map((e) => e.textContent), ['options:0', 'held:0', 'kept:0', 'a:0b:0', 'div:0', 'second:0']);
  click(els[2].querySelector('.kept')); await settle();
  assert.equal(els[2].textContent, 'kept:1');
  held.unmount(); await settle();
  assert.equal(els[1].textContent, '', 'the root the app held unmounts');
});

test('createRoot checks its container where it mounts natively', async () => {
  const app = await translateApp({
    'src/App.jsx': COUNTER,
    'src/main.jsx': `import { createRoot } from 'react-dom/client';
import App from './App.jsx';
createRoot(document.getElementById('no-such-element')).render(<App label="x" />);
`,
  });
  assert.match(app.code('src/main.jsx'), /_\$root/);
  await assert.rejects(app.load('src/main.jsx'), (error) => error.code === 'ERR_MOUNT_TARGET_MISSING' && /createRoot\(\) got no container element: it was null/.test(error.message));
});

test('the container is empty while the tree builds and after an error it throws, as under React\'s root', async () => {
  const el = container();
  el.innerHTML = '<p class="loading">loading</p>';
  const app = await translateApp({
    'src/App.jsx': `import { useState } from 'react';
export const seen = [];
const fail = (n) => { throw new Error('boom ' + n); };
export function Probe() {
  const [n] = useState(document.getElementById('${el.id}').childNodes.length);
  seen.push(n);
  return <i>{n}</i>;
}
export default function App() {
  const [n] = useState(0);
  return <p><Probe />{fail(n)}</p>;
}
`,
    'src/main.jsx': `import { createRoot } from 'react-dom/client';
import App from './App.jsx';
createRoot(document.getElementById('${el.id}')).render(<App />);
`,
  });
  assert.match(app.code('src/main.jsx'), /_\$root/);
  const errors = console.error;
  console.error = () => {};
  try {
    await assert.rejects(app.load('src/main.jsx'), /boom 0/);
  } finally {
    console.error = errors;
  }
  assert.deepEqual((await app.load('src/App.jsx')).seen, [0], 'the old content was gone while the tree built');
  assert.equal(el.innerHTML, '');
});

// A React component inside a translated root keeps React's rules. what-react's
// <StrictMode> checks the React components of its own tree, which a React
// root does not reach inside native code: taken off a root that mounts
// natively, it changes nothing for them (each effect runs once, as under
// what-react's root).
const KEPT_WIDGET = `import { useEffect, useSyncExternalStore } from 'react';
export const log = [];
export function Widget({ name }) {
  useSyncExternalStore(() => () => {}, () => 0);
  useEffect(() => {
    log.push('mount ' + name);
    return () => log.push('cleanup ' + name);
  }, []);
  return <i className="widget">{name}</i>;
}
`;
const WIDGET_APP = `import { useState } from 'react';
import { Widget } from './Widget.jsx';
export default function App({ name }) {
  const [shown, setShown] = useState(true);
  return <div className="app"><b onClick={() => setShown(!shown)}>toggle</b>{shown ? <Widget name={name} /> : null}</div>;
}
`;
for (const production of [false, true]) {
  test(`a React component inside a translated root keeps React's rules (${production ? 'production' : 'development'})`, async () => {
    const [strict, plain] = [container(), container()];
    const app = await translateApp({
      'src/Widget.jsx': KEPT_WIDGET,
      'src/App.jsx': WIDGET_APP,
      'src/main.jsx': `import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
createRoot(document.getElementById('${strict.id}')).render(<StrictMode><App name="strict" /></StrictMode>);
createRoot(document.getElementById('${plain.id}')).render(<App name="plain" />);
`,
    }, { compile: { production } });
    const main = app.code('src/main.jsx');
    const root = /_\$root as (\w+)/.exec(main)?.[1];
    assert.equal(root === undefined ? 0 : main.split(`${root}(`).length - 1, 2, 'both roots mount natively');
    assert.doesNotMatch(main, /StrictMode/);
    const { default: App } = await app.load('src/App.jsx');
    assert.equal(App._whatNative, App, 'App is translated');
    const { log } = await app.load('src/Widget.jsx');
    await app.load('src/main.jsx');
    await settle(); await settle();
    assert.equal(strict.textContent, 'togglestrict');
    assert.deepEqual(log, ['mount strict', 'mount plain']);
    click(strict.querySelector('b')); await settle(); await settle();
    assert.deepEqual(log.slice(2), ['cleanup strict'], 'the React component unmounts with its cleanup');
    click(strict.querySelector('b')); await settle(); await settle();
    assert.deepEqual(log.slice(3), ['mount strict']);
  });
}

test('a React component that appears later (a lazy route) brings what-react and renders by React\'s rules', async () => {
  const el = container();
  const app = await translateApp({
    'src/Settings.jsx': `import { useState, useSyncExternalStore } from 'react';
export default function Settings() {
  useSyncExternalStore(() => () => {}, () => 0);
  const [n, setN] = useState(0);
  return <button className="settings" onClick={() => setN(n + 1)}>settings:{n}</button>;
}
`,
    'src/App.jsx': `import { lazy, Suspense, useState } from 'react';
const Settings = lazy(() => import('./Settings.jsx'));
export default function App() {
  const [open, setOpen] = useState(false);
  return (
    <main>
      <button className="open" onClick={() => setOpen(true)}>open</button>
      {open ? <Suspense fallback={<p className="wait">loading</p>}><Settings /></Suspense> : null}
    </main>
  );
}
`,
    'src/main.jsx': `import { createRoot } from 'react-dom/client';
import App from './App.jsx';
createRoot(document.getElementById('${el.id}')).render(<App />);
`,
  });
  assert.match(app.code('src/main.jsx'), /_\$root/);
  const { default: App } = await app.load('src/App.jsx');
  assert.equal(App._whatNative, App, 'App is translated');
  await app.load('src/main.jsx');
  assert.equal(el.querySelector('.settings'), null);
  click(el.querySelector('.open')); await settle();
  for (let i = 0; i < 50 && el.querySelector('.settings') === null; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(el.querySelector('.settings')?.textContent, 'settings:0', 'the route loaded and rendered');
  assert.equal(el.querySelector('.wait'), null);
  click(el.querySelector('.settings')); await settle();
  assert.equal(el.querySelector('.settings').textContent, 'settings:1', 'and it re-renders as a React component');
});
