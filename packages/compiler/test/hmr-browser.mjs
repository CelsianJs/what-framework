// Hot replacement in a real Vite dev server and a real browser: files are
// edited on disk, and the page is checked after each edit.
//   node packages/compiler/test/hmr-browser.mjs                     Chromium, WebKit and Firefox
//   node packages/compiler/test/hmr-browser.mjs --browser=webkit    one of them
//   node packages/compiler/test/hmr-browser.mjs --measure=20        also time 20 edits (Chromium)
// WHAT_HMR_PORT picks the dev servers' first port (default 4720).
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(join(root, 'package.json'));
const playwright = require('playwright');
const { createServer } = await import(require.resolve('vite'));
const what = (await import(join(root, 'packages/compiler/src/vite-plugin.js'))).default;
const { reactCompat } = await import(join(root, 'packages/react-compat/src/vite-plugin.js'));

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const browsers = arg('browser') ? [arg('browser')] : ['chromium', 'webkit', 'firefox'];
const measure = Number(arg('measure') || 0);
let port = Number(process.env.WHAT_HMR_PORT || 4720);

const core = join(root, 'packages/core/src');
const alias = [
  { find: /^what-framework\/(render|hot)$/, replacement: join(core, '$1.js') },
  { find: /^what-framework\/server$/, replacement: join(root, 'packages/server/src/index.js') },
  { find: /^what-framework\/ssr-runtime$/, replacement: join(root, 'packages/server/src/ssr-runtime.js') },
  { find: /^what-framework\/router$/, replacement: join(root, 'packages/router/src/index.js') },
  { find: /^what-devtools$/, replacement: join(root, 'packages/devtools/src/index.js') },
  { find: /^what-framework$/, replacement: join(core, 'index.js') },
];

async function serve(fixture, plugins = [what({ production: false })]) {
  const server = await createServer({
    root: fixture,
    configFile: false,
    logLevel: 'silent',
    plugins,
    resolve: { alias },
    server: { host: '127.0.0.1', port: port++, strictPort: true, fs: { allow: [root, fixture] } },
  });
  await server.listen();
  return server;
}

// A server that renders the page with Vite in middleware mode, its HMR
// socket on the same server.
async function serveRendered(fixture) {
  const http = await import('node:http');
  const httpServer = http.createServer();
  const vite = await createServer({
    root: fixture,
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    plugins: [what({ production: false })],
    resolve: { alias },
    server: { middlewareMode: true, hmr: { server: httpServer }, fs: { allow: [root, fixture] } },
  });
  httpServer.on('request', async (req, res) => {
    if (req.url === '/') {
      try {
        const { render } = await vite.ssrLoadModule('/entry-server.jsx');
        const html = await vite.transformIndexHtml('/', `<!doctype html><html><body><div id="app">${await render()}</div><script type="module" src="/entry-client.jsx"></script></body></html>`);
        res.setHeader('content-type', 'text/html');
        res.end(html);
      } catch (error) {
        res.statusCode = 500;
        res.end(String(error && error.stack));
      }
      return;
    }
    vite.middlewares(req, res, () => { res.statusCode = 404; res.end(); });
  });
  const listening = port++;
  await new Promise((r) => httpServer.listen(listening, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${listening}/`, watcher: vite.watcher, close: async () => { await vite.close(); httpServer.close(); } };
}

async function fixtureDir(files, under = tmpdir()) {
  // Vite keys its module graph by real paths; macOS's tmpdir() is a symlink.
  const dir = await realpath(await mkdtemp(join(under, 'what-hmr-')));
  for (const [file, text] of Object.entries(files)) {
    await import('node:fs').then((fs) => fs.mkdirSync(dirname(join(dir, file)), { recursive: true }));
    await writeFile(join(dir, file), text);
  }
  return dir;
}

// A save, and its arrival: the watcher's report, or (on a loaded machine,
// where FSEvents can report late or not at all) the change the watcher would
// have reported, so what is tested is the update and not the watcher.
async function save(server, file, text) {
  const seen = new Promise((resolve) => {
    const on = (changed) => { if (changed === file) { server.watcher.off('change', on); resolve(true); } };
    server.watcher.on('change', on);
  });
  await writeFile(file, text);
  const timer = new Promise((resolve) => setTimeout(resolve, 1500, false));
  if (!(await Promise.race([seen, timer]))) server.watcher.emit('change', file);
}

const counterSource = (label, body = `<h2 id="label">${label}</h2>`, initial = 0) => `import { signal } from 'what-framework';
import { count, increment } from './store.js';
export default function Counter() {
  const local = signal(${initial}, 'local');
  return <section id="counter">${body}<button id="local" onClick={() => local((v) => v + 1)}>local {local()}</button><button id="store" onClick={increment}>store {count()}</button></section>;
}
`;
const storeSource = (step) => `import { signal } from 'what-framework';
export const count = signal(0, 'count');
export function increment() { count((c) => c + ${step}); }
`;

const APP = {
  'index.html': '<!doctype html><html><body><div id="app"></div><script type="module" src="/main.jsx"></script></body></html>',
  'main.jsx': `import { installDevTools } from 'what-devtools';
import * as core from 'what-framework';
installDevTools(core);
import { mount } from 'what-framework';
import App from './App.jsx';
mount(<App />, '#app');
`,
  'App.jsx': `import { signal } from 'what-framework';
import Counter from './Counter.jsx';
import Sibling from './Sibling.jsx';
export default function App() {
  const clicks = signal(0, 'clicks');
  return <main><button id="clicks" onClick={() => clicks((c) => c + 1)}>app {clicks()}</button><Counter /><Sibling /></main>;
}
`,
  'Counter.jsx': counterSource('Count v1'),
  'Sibling.jsx': 'export default function Sibling() { return <div id="sibling"><input id="field" /></div>; }\n',
  'store.js': storeSource(1),
};

const ROUTED = {
  'index.html': '<!doctype html><html><body><div id="app"></div><script type="module" src="/main.jsx"></script></body></html>',
  'main.jsx': `import { mount } from 'what-framework';
import { FileRouter } from 'what-framework/router';
import { routes } from 'virtual:what-routes';
mount(<FileRouter routes={routes} />, '#app');
`,
  'src/pages/_layout.jsx': layoutSource('Layout v1'),
  'src/pages/index.jsx': pageSource('Home v1'),
};
function layoutSource(title) {
  return `import { signal } from 'what-framework';
export default function Layout(props) {
  const n = signal(0, 'layoutClicks');
  return <div><header><h1 id="layout-title">${title}</h1><button id="layout" onClick={() => n((v) => v + 1)}>layout {n()}</button><input id="layout-field" /></header>{props.children}</div>;
}
`;
}
function pageSource(title) {
  return `import { signal } from 'what-framework';
export default function Home() {
  const n = signal(0, 'pageClicks');
  return <article><p id="page-title">${title}</p><button id="page" onClick={() => n((v) => v + 1)}>page {n()}</button><input id="page-field" /></article>;
}
`;
}

const RENDERED = {
  'entry-server.jsx': `import { renderToString } from 'what-framework/server';
import App from './App.jsx';
export const render = () => renderToString(<App />);
`,
  'entry-client.jsx': `import { installDevTools } from 'what-devtools';
import * as core from 'what-framework';
installDevTools(core);
import { hydrate } from 'what-framework';
import App from './App.jsx';
hydrate(<App />, document.getElementById('app'));
`,
  'App.jsx': APP['App.jsx'],
  'Counter.jsx': APP['Counter.jsx'],
  'Sibling.jsx': APP['Sibling.jsx'],
  'store.js': APP['store.js'],
};

const text = (page, selector) => page.$eval(selector, (el) => el.textContent);
const waitText = (page, selector, want) => page.waitForFunction(([s, w]) => document.querySelector(s)?.textContent === w, [selector, want], { timeout: 20_000 });

async function appScenario(browserType) {
  const dir = await fixtureDir(APP);
  const server = await serve(dir);
  const browser = await browserType.launch();
  const failures = [];
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/`);
    await waitText(page, '#label', 'Count v1');
    await page.evaluate(() => {
      window.__marker = 'still here';
      window.__hmr = [];
      window.__WHAT_DEVTOOLS__.subscribe((event, data) => { if (event === 'hmr:update') window.__hmr.push(data); });
    });
    await page.click('#clicks');
    await page.click('#local');
    await page.click('#store');
    await page.click('#store');
    await page.fill('#field', 'typed');
    await page.focus('#field');
    await page.evaluate(() => { window.__siblingNode = document.querySelector('#sibling'); window.__appNode = document.querySelector('#clicks'); });
    const components = () => page.evaluate(() => window.__WHAT_DEVTOOLS__.getSnapshot().components.map((c) => c.name).sort());
    const mounted = await components();

    // Each component renders one element: no markers of hot replacement, as
    // in production, and `<Counter />` is its element.
    const markers = () => page.evaluate(() => {
      const walker = document.createTreeWalker(document.querySelector('#app'), NodeFilter.SHOW_COMMENT);
      let found = 0;
      while (walker.nextNode()) if (walker.currentNode.data === 'hot' || walker.currentNode.data === '/hot') found++;
      return found;
    });
    assert.equal(await markers(), 0);

    // 1. A component edit: replaced in place, its own state kept.
    await save(server, join(dir, 'Counter.jsx'), counterSource('Count v2'));
    await waitText(page, '#label', 'Count v2');
    const after1 = await page.evaluate(() => ({
      marker: window.__marker,
      field: document.querySelector('#field').value,
      focused: document.activeElement?.id,
      siblingKept: window.__siblingNode === document.querySelector('#sibling'),
      appKept: window.__appNode === document.querySelector('#clicks'),
      app: document.querySelector('#clicks').textContent,
      store: document.querySelector('#store').textContent,
      local: document.querySelector('#local').textContent,
    }));
    assert.deepEqual(after1, { marker: 'still here', field: 'typed', focused: 'field', siblingKept: true, appKept: true, app: 'app 1', store: 'store 2', local: 'local 1' });
    assert.equal(await markers(), 0, 'and none after it');
    assert.deepEqual(await components(), mounted, 'devtools holds the new instances and no disposed one');
    // One update, or two when the watcher reported the save after save()
    // delivered it; the second finds nothing changed.
    const event = await page.evaluate(() => window.__hmr[0]);
    assert.deepEqual(event.components, ['Counter']);
    assert.equal(event.instances, 1);
    assert.equal(event.kept, 1);

    // A changed state declaration starts the state again.
    await save(server, join(dir, 'Counter.jsx'), counterSource('Count v2b', undefined, 5));
    await waitText(page, '#label', 'Count v2b');
    assert.equal(await text(page, '#local'), 'local 5');
    await page.click('#local');

    // 2. A store's action edited: its signal keeps its value, the new action runs.
    const updates = await page.evaluate(() => window.__hmr.length);
    await save(server, join(dir, 'store.js'), storeSource(10));
    // The store hands its update to Counter.jsx, which builds <Counter> again
    // with the new action (a repeated report of the last save changes nothing).
    await page.waitForFunction((n) => window.__hmr.some((u, i) => i >= n && u.components.includes('Counter')), updates, { timeout: 20_000 });
    await page.click('#store');
    await waitText(page, '#store', 'store 12');
    assert.equal(await page.evaluate(() => window.__marker), 'still here');
    assert.equal(await page.evaluate(() => document.querySelector('#field').value), 'typed');

    // 3. A runtime error in the new code: the overlay and the diagnostics say
    // so, and the page keeps the instance it had.
    await save(server, join(dir, 'Counter.jsx'), counterSource('Count v3', '<h2 id="label">{missingName()}</h2>'));
    await page.waitForFunction(() => document.querySelector('vite-error-overlay') !== null, null, { timeout: 20_000 });
    const failed = await page.evaluate(() => ({
      marker: window.__marker,
      label: document.querySelector('#label').textContent,
      codes: window.__WHAT_DEVTOOLS__.getSnapshot ? (window.__WHAT_CORE__.getDiagnostics().events.map((e) => e.code)) : [],
    }));
    assert.equal(failed.marker, 'still here');
    assert.equal(failed.label, 'Count v2b');
    assert.ok(failed.codes.includes('ERR_HOT_UPDATE_FAILED'), `diagnostics: ${failed.codes}`);
    await save(server, join(dir, 'Counter.jsx'), counterSource('Count v3'));
    await waitText(page, '#label', 'Count v3');
    await page.waitForFunction(() => document.querySelector('vite-error-overlay') === null, null, { timeout: 20_000 });

    // 4. A syntax error: Vite's overlay; the fix applies without a reload.
    await save(server, join(dir, 'Counter.jsx'), counterSource('Count v4', '<h2 id="label">Count v4</h2'));
    await page.waitForFunction(() => document.querySelector('vite-error-overlay') !== null, null, { timeout: 20_000 });
    assert.equal(await text(page, '#label'), 'Count v3');
    await save(server, join(dir, 'Counter.jsx'), counterSource('Count v4'));
    await waitText(page, '#label', 'Count v4');
    const last = await page.evaluate(() => ({ marker: window.__marker, field: document.querySelector('#field').value, app: document.querySelector('#clicks').textContent, store: document.querySelector('#store').textContent }));
    assert.deepEqual(last, { marker: 'still here', field: 'typed', app: 'app 1', store: 'store 12' });
    assert.deepEqual(await components(), mounted);
    assert.deepEqual(errors, []);

    if (measure > 0) {
      const samples = [];
      const inPage = [];
      for (let i = 0; i < measure; i++) {
        const want = `Timed ${i}`;
        await page.evaluate((w) => {
          window.__seen = null;
          window.__started = null;
          const hot = window.__hmr;
          window.__startWatch = new MutationObserver(() => {
            if (document.querySelector('#label')?.textContent === w && window.__seen === null) window.__seen = performance.timeOrigin + performance.now();
          });
          window.__startWatch.observe(document.body, { subtree: true, childList: true, characterData: true });
          void hot;
        }, want);
        const started = Date.now();
        await save(server, join(dir, 'Counter.jsx'), counterSource(want));
        await waitText(page, '#label', want);
        const seen = await page.evaluate(() => { window.__startWatch.disconnect(); return window.__seen; });
        samples.push(seen - started);
        inPage.push(await page.evaluate(() => window.__hmr[window.__hmr.length - 1].ms));
      }
      const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
      console.log(`  measure: write → DOM median ${median(samples).toFixed(1)} ms (min ${Math.min(...samples).toFixed(1)}, max ${Math.max(...samples).toFixed(1)}, n=${samples.length}); swap in page median ${median(inPage)} ms`);
    }
  } catch (error) {
    failures.push(error);
  } finally {
    await browser.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
  if (failures.length) throw failures[0];
}

async function routedScenario(browserType) {
  const dir = await fixtureDir(ROUTED);
  const server = await serve(dir);
  const browser = await browserType.launch();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/`);
    await waitText(page, '#page-title', 'Home v1');
    await page.evaluate(() => { window.__marker = 'still here'; });
    await page.click('#layout');
    await page.click('#page');
    await page.fill('#layout-field', 'kept');

    // A page edit: the page is replaced with its state, the layout keeps its state.
    await save(server, join(dir, 'src/pages/index.jsx'), pageSource('Home v2'));
    await waitText(page, '#page-title', 'Home v2');
    assert.deepEqual(await page.evaluate(() => ({
      marker: window.__marker,
      layout: document.querySelector('#layout').textContent,
      field: document.querySelector('#layout-field').value,
      page: document.querySelector('#page').textContent,
    })), { marker: 'still here', layout: 'layout 1', field: 'kept', page: 'page 1' });

    // A layout edit: the layout is replaced with its state, and the page
    // inside it is kept: its state, its nodes, what was typed into it, and
    // the focus and the selection of the field being edited.
    await page.click('#page');
    await page.fill('#page-field', 'typed in the page');
    await page.focus('#page-field');
    await page.evaluate(() => {
      window.__pageNode = document.querySelector('#page');
      document.querySelector('#page-field').setSelectionRange(2, 7);
    });
    await save(server, join(dir, 'src/pages/_layout.jsx'), layoutSource('Layout v2'));
    await waitText(page, '#layout-title', 'Layout v2');
    const after = await page.evaluate(() => ({
      marker: window.__marker,
      title: document.querySelector('#page-title').textContent,
      page: document.querySelector('#page').textContent,
      same: window.__pageNode === document.querySelector('#page'),
      field: document.querySelector('#page-field').value,
      focused: document.activeElement?.id,
      selection: [document.querySelector('#page-field').selectionStart, document.querySelector('#page-field').selectionEnd],
      layout: document.querySelector('#layout').textContent,
      pages: document.querySelectorAll('article').length,
    }));
    assert.deepEqual(after, { marker: 'still here', title: 'Home v2', page: 'page 2', same: true, field: 'typed in the page', focused: 'page-field', selection: [2, 7], layout: 'layout 1', pages: 1 });
    await page.click('#page');
    await waitText(page, '#page', 'page 3');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}

// Two instances of one component, and an edit whose new code throws for one
// of them: neither takes it, and the page keeps running one version.
const PAIR = {
  'index.html': '<!doctype html><html><body><div id="app"></div><script type="module" src="/main.jsx"></script></body></html>',
  'main.jsx': `import { mount } from 'what-framework';
import Pair from './Pair.jsx';
mount(<Pair />, '#app');
`,
  'Pair.jsx': `import Tally from './Tally.jsx';
export default function Pair() { return <main><Tally label="A" /><Tally label="B" /></main>; }
`,
  'Tally.jsx': tallySource('v1'),
};
function tallySource(version, body = '') {
  return `import { signal } from 'what-framework';
export default function Tally({ label }) {
  const n = signal(0, 'n');
  ${body}
  return <button class="tally" onClick={() => n((v) => v + 1)}>${version} {label} {n()}</button>;
}
`;
}

async function pairScenario(browserType) {
  const dir = await fixtureDir(PAIR);
  const server = await serve(dir);
  const browser = await browserType.launch();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/`);
    await page.waitForFunction(() => document.querySelectorAll('.tally').length === 2, null, { timeout: 20_000 });
    await page.evaluate(() => { window.__marker = 'still here'; for (const el of document.querySelectorAll('.tally')) el.click(); });
    const tallies = () => page.evaluate(() => [...document.querySelectorAll('.tally')].map((el) => el.textContent));
    await save(server, join(dir, 'Tally.jsx'), tallySource('v2', "if (label === 'B') throw new Error('boom for B');"));
    await page.waitForFunction(() => document.querySelector('vite-error-overlay') !== null, null, { timeout: 20_000 });
    assert.deepEqual(await tallies(), ['v1 A 1', 'v1 B 1'], 'neither instance takes the new code');
    await save(server, join(dir, 'Tally.jsx'), tallySource('v3'));
    await page.waitForFunction(() => [...document.querySelectorAll('.tally')].every((el) => el.textContent.startsWith('v3')), null, { timeout: 20_000 });
    assert.deepEqual(await tallies(), ['v3 A 1', 'v3 B 1'], 'the fix applies to both, with their state');
    assert.equal(await page.evaluate(() => window.__marker), 'still here');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}

async function renderedScenario(browserType) {
  const dir = await fixtureDir(RENDERED);
  const server = await serveRendered(dir);
  const browser = await browserType.launch();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(server.url);
    await page.waitForFunction(() => window.__WHAT_CORE__ !== undefined && document.querySelector('#label')?.textContent === 'Count v1');
    // Hydration adopted the server's nodes and reported nothing.
    const adopted = await page.evaluate(() => ({
      mismatches: window.__WHAT_CORE__.getDiagnostics().events.filter((e) => e.code === 'ERR_HYDRATION_MISMATCH').length,
    }));
    assert.deepEqual(adopted, { mismatches: 0 });
    await page.evaluate(() => { window.__marker = 'still here'; window.__siblingNode = document.querySelector('#sibling'); });
    await page.click('#clicks');
    await page.click('#store');
    await page.fill('#field', 'typed');
    await save(server, join(dir, 'Counter.jsx'), counterSource('Count v2'));
    await waitText(page, '#label', 'Count v2');
    assert.deepEqual(await page.evaluate(() => ({
      marker: window.__marker,
      field: document.querySelector('#field').value,
      siblingKept: window.__siblingNode === document.querySelector('#sibling'),
      app: document.querySelector('#clicks').textContent,
      store: document.querySelector('#store').textContent,
    })), { marker: 'still here', field: 'typed', siblingKept: true, app: 'app 1', store: 'store 1' });
    // The next request renders the new code on the server.
    const html = await (await fetch(server.url)).text();
    assert.match(html, /Count v2/);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}

// Mixed mode: native files beside React files (what-react), one of them a
// native component a React component renders.
const MIXED = {
  'index.html': APP['index.html'],
  'main.jsx': `import { mount } from 'what-framework';
import App from './App.jsx';
mount(<App />, '#app');
`,
  'App.jsx': `import Counter from './Counter.jsx';
import Panel from './Panel.jsx';
export default function App() { return <main><Panel /><Counter /></main>; }
`,
  'Panel.jsx': `import { useState } from 'react';
import Inner from './Inner.jsx';
import { ThemeBadge } from './ThemeContext.jsx';
export default function Panel() {
  const [n, setN] = useState(0);
  return <div id="panel"><button id="react" onClick={() => setN(n + 1)}>react {n}</button><Inner /><ThemeBadge /></div>;
}
`,
  // A React file named as what-compiler once reloaded every edit of.
  'ThemeContext.jsx': themeSource('theme v1'),
  'Inner.jsx': innerSource('inner v1'),
  'Counter.jsx': APP['Counter.jsx'],
  'store.js': APP['store.js'],
};
function themeSource(label) {
  return `import { useState } from 'react';
export function ThemeBadge() {
  const [on] = useState(true);
  return <em id="theme">{on ? '${label}' : ''}</em>;
}
`;
}
function innerSource(label) {
  return `import { signal } from 'what-framework';
export default function Inner() {
  const n = signal(0, 'inner');
  return <span id="inner"><b id="inner-label">${label}</b><button id="inner-btn" onClick={() => n((v) => v + 1)}>{n()}</button></span>;
}
`;
}

async function mixedScenario(browserType) {
  const dir = await fixtureDir(MIXED);
  const server = await serve(dir, [what({ production: false }), reactCompat()]);
  const browser = await browserType.launch();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/`);
    await waitText(page, '#label', 'Count v1');
    await page.evaluate(() => { window.__marker = 'still here'; window.__reactButton = document.querySelector('#react'); });
    await page.click('#react');
    await page.click('#react');
    await waitText(page, '#react', 'react 2');

    // A native file beside a React component: the React state stays.
    await save(server, join(dir, 'Counter.jsx'), counterSource('Count v2'));
    await waitText(page, '#label', 'Count v2');
    assert.deepEqual(await page.evaluate(() => ({ marker: window.__marker, react: document.querySelector('#react').textContent, same: window.__reactButton === document.querySelector('#react') })), { marker: 'still here', react: 'react 2', same: true });

    // A native component a React component renders: replaced inside the React
    // tree, which keeps its state and renders on as before.
    await page.click('#inner-btn');
    await save(server, join(dir, 'Inner.jsx'), innerSource('inner v2'));
    await waitText(page, '#inner-label', 'inner v2');
    assert.equal(await text(page, '#react'), 'react 2');
    assert.equal(await page.evaluate(() => document.querySelectorAll('#inner').length), 1);
    await page.click('#react');
    await waitText(page, '#react', 'react 3');
    assert.deepEqual(await page.evaluate(() => ({ marker: window.__marker, inner: document.querySelectorAll('#inner').length, label: document.querySelector('#inner-label').textContent })), { marker: 'still here', inner: 1, label: 'inner v2' });

    // A React file named like a store: what-compiler leaves its update to
    // what-react and Vite, and does not reload the page.
    await save(server, join(dir, 'ThemeContext.jsx'), themeSource('theme v2'));
    await waitText(page, '#theme', 'theme v2');
    assert.equal(await page.evaluate(() => window.__marker), 'still here');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function reactPanelSource(label) {
  return `import { useState } from 'react';
export function Panel() {
  const [n, setN] = useState(0);
  return <button id="react-panel" onClick={() => setN(n + 1)}>{'${label} ' + n}</button>;
}
`;
}

// What an agent reads: the devtools-mcp client, its bridge and the tools.
async function mcpScenario(browserType) {
  const devtoolsPlugin = (await import(join(root, 'packages/devtools-mcp/src/vite-plugin.js'))).default;
  const { createBridge } = await import(join(root, 'packages/devtools-mcp/src/bridge.js'));
  const { registerAgentTools } = await import(join(root, 'packages/devtools-mcp/src/tools-agent.js'));
  const { connectTools } = await import(join(root, 'packages/devtools-mcp/test/helpers/fake-page.js'));
  // A native app with a React file in it (mixed mode): both kinds of update.
  const files = {
    ...APP,
    'main.jsx': "import { mount } from 'what-framework';\nimport App from './App.jsx';\nmount(<App />, '#app');\n",
    'App.jsx': `import Counter from './Counter.jsx';
import { Panel } from './Panel.jsx';
export default function App() { return <main><Counter /><Panel /></main>; }
`,
    'Panel.jsx': reactPanelSource('panel v1'),
  };
  // Under the repository: the devtools plugin injects its client where
  // what-devtools is installed above the app.
  const dir = await fixtureDir(files, join(root, 'packages/compiler/test/fixtures'));
  // The bridge takes two ports.
  const bridgePort = port;
  port += 2;
  const bridge = createBridge({ port: bridgePort, projectRoot: dir, onError: () => {} });
  await bridge.ready;
  const tools = await connectTools(bridge);
  registerAgentTools(tools.server, bridge);
  const call = async (name, args) => (await tools.call(name, args)).parsed;
  const server = await serve(dir, [what({ production: false }), reactCompat(), devtoolsPlugin({ port: bridgePort })]);
  const browser = await browserType.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/`);
    await waitText(page, '#label', 'Count v1');
    for (let end = Date.now() + 60_000; !(await call('what_connection_status')).connected;) {
      if (Date.now() > end) throw new Error('the page never connected to the bridge');
      await page.evaluate(() => window.__WHAT_MCP_RECONNECT__?.());
      await new Promise((r) => setTimeout(r, 100));
    }
    const { seq } = await call('what_events');
    const before = (await call('what_components', { filter: 'Counter' })).components;
    await save(server, join(dir, 'Counter.jsx'), counterSource('Count v2'));
    await waitText(page, '#label', 'Count v2');
    let lines = [];
    for (let end = Date.now() + 30_000; lines.length === 0 && Date.now() < end;) {
      lines = (await call('what_events', { after: seq, types: ['hmr'] })).events;
      if (lines.length === 0) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.match(lines[0], /^#\d+ hot update «\/Counter\.jsx»: <«Counter»> built again in 1 place, state kept \([\d.]+ ms\)$/);
    const after = (await call('what_components', { filter: 'Counter' })).components;
    assert.equal(after.length, before.length, 'one Counter before and after: the disposed one is gone');
    assert.notEqual(after[0].id, before[0].id, 'the new instance has a new id');

    // A React file's Fast Refresh is a hot update too.
    await page.click('#react-panel');
    const { seq: beforeRefresh } = await call('what_events');
    await save(server, join(dir, 'Panel.jsx'), reactPanelSource('panel v2'));
    await waitText(page, '#react-panel', 'panel v2 1');
    let refreshed = [];
    for (let end = Date.now() + 30_000; refreshed.length === 0 && Date.now() < end;) {
      refreshed = (await call('what_events', { after: beforeRefresh, types: ['hmr'] })).events;
      if (refreshed.length === 0) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(refreshed.length, 1, JSON.stringify(refreshed));
    assert.match(refreshed[0], /^#\d+ fast refresh «\/Panel\.jsx»: <«Panel»> rendered again with its state in 1 place \([\d.]+ ms\)$/);
  } finally {
    await browser.close();
    await server.close();
    await tools.close();
    bridge.close();
    await rm(dir, { recursive: true, force: true });
  }
}

let failed = false;
for (const name of browsers) {
  const type = playwright[name];
  for (const [label, scenario] of [['app', appScenario], ['file router', routedScenario], ['an edit one instance throws for', pairScenario], ['server render and hydration', renderedScenario], ['mixed mode', mixedScenario], ...(name === 'chromium' ? [['what_events (MCP)', mcpScenario]] : [])]) {
    const started = performance.now();
    try {
      await scenario(type);
      console.log(`ok ${name} ${label} (${Math.round(performance.now() - started)} ms)`);
    } catch (error) {
      failed = true;
      console.log(`FAIL ${name} ${label}: ${error.stack || error}`);
    }
  }
}
process.exit(failed ? 1 : 0);
