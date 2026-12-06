import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';
import { chromium } from 'playwright';
import what from 'what-compiler/vite';
import { reactCompat } from '../src/vite-plugin.js';

const repo = fileURLToPath(new URL('../../../', import.meta.url));

async function fixture(t, files) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'what-translate-browser-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.symlink(path.join(repo, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  await Promise.all(Object.entries(files).map(([name, source]) => fs.writeFile(path.join(root, name), source)));
  return root;
}

function config(root, translate, hydratable = false) {
  return {
    root, configFile: false, logLevel: 'silent',
    plugins: [what({ hydratable }), reactCompat({ translate })],
  };
}

async function browse(t, dist, run) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('http://translate.test/**', (route) => {
    const name = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    return route.fulfill({ path: path.join(dist, name) });
  });
  await page.goto('http://translate.test/');
  await run(page);
  assert.deepEqual(errors, []);
}

test('standalone hydrateRoot adopts a translated tree, React slots and nested islands', async (t) => {
  const root = await fixture(t, {
    'App.jsx': `
      import { useEffect, useId, useState } from 'react';
      import Widget from './Widget.jsx';
      export default function App({ children }) {
        const [count, setCount] = useState(0);
        const id = useId();
        useEffect(() => { window.ready = true; }, []);
        return <form><input id={id} defaultValue="server" />
          <button type="button" onClick={() => setCount(count + 1)}>{count}</button>
          {children}<Widget /></form>;
      }
    `,
    'Widget.jsx': `
      import { useId, useSyncExternalStore } from 'react';
      const subscribe = () => () => {};
      const get = () => 'widget';
      export default function Widget({ slot }) {
        const id = useId();
        const label = useSyncExternalStore(subscribe, get, get);
        return <b id={id}>{slot ? 'slot' : label}</b>;
      }
    `,
    'server.jsx': `
      import { renderToString } from 'react-dom/server';
      import { Suspense } from 'react';
      import App from './App.jsx';
      import Widget from './Widget.jsx';
      export default renderToString(<Suspense><App><Widget slot /></App><App /></Suspense>, { identifierPrefix: 'page-' });
    `,
    'jsx.jsx': `
      import { hydrateRoot } from 'react-dom/client';
      import { Suspense } from 'react';
      import App from './App.jsx';
      import Widget from './Widget.jsx';
      hydrateRoot(document.querySelector('#root'), <Suspense><App><Widget slot /></App><App /></Suspense>,
        { identifierPrefix: 'page-', onRecoverableError: error => window.errors.push(error.message) });
    `,
    'elements.js': `
      import * as ReactDOM from 'react-dom/client';
      import { createElement as el, Suspense } from 'react';
      import App from './App.jsx';
      import Widget from './Widget.jsx';
      ReactDOM.hydrateRoot(document.querySelector('#root'), el(Suspense, null, el(App, null, el(Widget, { slot: true })), el(App)),
        { identifierPrefix: 'page-', onRecoverableError: error => window.errors.push(error.message) });
    `,
  });
  await build({
    ...config(root, true), ssr: { noExternal: true },
    build: { ssr: 'server.jsx', rollupOptions: { output: { entryFileNames: 'server.mjs' } } },
  });
  const { default: html } = await import(pathToFileURL(path.join(root, 'dist/server.mjs')).href);
  assert.match(html, /<!--\[\]--><form\b/);
  assert.match(html, /<b id="_page-S0-R_1_">slot<\/b>/);
  const fieldIds = Array.from(html.matchAll(/<input id="([^"]+)"/g), (match) => match[1]);
  assert.equal(new Set(fieldIds).size, 2);
  for (const entry of ['jsx.jsx', 'elements.js']) {
    await t.test(entry, async (sub) => {
      await fs.writeFile(path.join(root, 'index.html'), `<!doctype html><div id="root">${html}</div>
        <script>
          window.errors = [];
          window.nodes = [...document.querySelectorAll('input,b')];
          window.ids = nodes.map(n => n.id);
          nodes[0].value = 'typed';
          nodes[0].focus();
        </script><script type="module" src="./${entry}"></script>`);
      await build(config(root, true, true));
      await browse(sub, path.join(root, 'dist'), async (page) => {
        await page.waitForFunction(() => window.ready);
        assert.deepEqual(await page.evaluate(() => [
          [...document.querySelectorAll('input,b')].every((n, i) => n === window.nodes[i]),
          [...document.querySelectorAll('input,b')].every((n, i) => n.id === window.ids[i]),
          document.activeElement === window.nodes[0],
          window.nodes[0].value,
          window.errors,
        ]), [true, true, true, 'typed', []]);
        await page.locator('button').first().click();
        await page.waitForFunction(() => document.querySelector('button').textContent === '1');
      });
    });
  }
});

test('an island runs its first layout after native placement in mixed and translate modes', async (t) => {
  for (const translate of [false, true]) {
    await t.test(translate ? 'translate' : 'mixed', async (sub) => {
      const root = await fixture(sub, {
        'index.html': '<!doctype html><div id="root"></div><script type="module" src="./main.jsx"></script>',
        'Widget.jsx': `
          import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
          const subscribe = () => () => {};
          const get = () => 1;
          export default function Widget() {
            const ref = useRef(null);
            useSyncExternalStore(subscribe, get);
            useLayoutEffect(() => {
              window.layout = [ref.current.isConnected, getComputedStyle(ref.current).boxSizing, ref.current.offsetHeight];
            }, []);
            return <div ref={ref} style={{ boxSizing: 'border-box', height: 20 }} />;
          }
        `,
        'App.jsx': translate
          ? `import { useState } from 'react'; import Widget from './Widget.jsx';
              export default function App() { const [n] = useState(0); return <main>{n}<Widget /></main>; }`
          : `import Widget from './Widget.jsx'; export default function App() { return <main><Widget /></main>; }`,
        'main.jsx': translate
          ? `import { createRoot } from 'react-dom/client'; import App from './App.jsx';
              createRoot(document.getElementById('root')).render(<App />);`
          : `import { mount } from 'what-framework'; import App from './App.jsx';
              mount(<App />, document.getElementById('root'));`,
      });
      await build(config(root, translate));
      await browse(sub, path.join(root, 'dist'), async (page) => {
        await page.waitForFunction(() => window.layout);
        assert.deepEqual(await page.evaluate(() => window.layout), [true, 'border-box', 20]);
      });
    });
  }
});
