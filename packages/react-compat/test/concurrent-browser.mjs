// what-react's transitions in real browsers: a React app built with Vite and
// what-react's plugin alone (production), run in headless Chromium, WebKit
// and Firefox. In each:
// - a transition into content that suspends keeps the old screen (no
//   fallback, nothing hidden) with isPending true, then shows the new one;
// - a transition's render yields to the browser (time slicing): a click
//   dispatched during it is handled, and rendered, before the transition
//   commits.
//   node packages/react-compat/test/concurrent-browser.mjs
// The page is served on WHAT_RCONC_PORT (default: any free port).
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const require = createRequire(path.join(repo, 'package.json'));
const { build } = await import(require.resolve('vite'));
const { reactCompat } = await import(path.join(repo, 'packages/react-compat/src/vite-plugin.js'));
const playwright = require('playwright');

const core = path.join(repo, 'packages/core/src');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'what-react-concurrent-')));
const files = {
  'index.html': '<!doctype html><html><body><div id="app"></div><script type="module" src="./main.jsx"></script></body></html>',
  'main.jsx': `import { useState, useTransition, use, Suspense, startTransition } from 'react';
import { createRoot } from 'react-dom/client';

let resolveB;
const dataB = new Promise((r) => { resolveB = r; });
window.resolveB = () => resolveB('tab B');

function TabB() {
  return <p id="b">{use(dataB)}</p>;
}

function Tabs() {
  const [tab, setTab] = useState('a');
  const [isPending, start] = useTransition();
  return (
    <section>
      <button id="go" onClick={() => start(() => setTab('b'))}>B</button>
      <i id="pending">{isPending ? 'pending' : 'idle'}</i>
      <Suspense fallback={<em id="fallback">loading</em>}>
        {tab === 'a' ? <p id="a">tab A</p> : <TabB />}
      </Suspense>
    </section>
  );
}

// Rows that each take 1 ms to render.
function Row({ i }) {
  const t = performance.now();
  while (performance.now() - t < 1);
  return <li>{i}</li>;
}

function Slow() {
  const [n, setN] = useState(0);
  const [clicks, setClicks] = useState(0);
  window.fill = () => startTransition(() => setN(150));
  return (
    <section>
      <button id="click" onClick={() => setClicks((c) => c + 1)}>{clicks}</button>
      <ul id="rows">{Array.from({ length: n }, (_, i) => <Row key={i} i={i} />)}</ul>
    </section>
  );
}

createRoot(document.getElementById('app')).render(<><Tabs /><Slow /></>);
`,
};
for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text);

await build({
  configFile: false, root, base: './', logLevel: 'error', mode: 'production',
  plugins: [reactCompat()],
  resolve: {
    alias: [
      { find: /^what-(framework|core)\/render$/, replacement: path.join(core, 'render.js') },
      { find: /^what-core\/internal$/, replacement: path.join(core, 'entries/internal.js') },
      { find: /^what-(framework|core)$/, replacement: path.join(core, 'index.js') },
    ],
  },
  build: { outDir: path.join(root, 'dist'), modulePreload: false },
});

const dist = path.join(root, 'dist');
const server = http.createServer((req, res) => {
  const file = path.join(dist, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.setHeader('content-type', 'text/html');
    res.end(fs.readFileSync(path.join(dist, 'index.html')));
    return;
  }
  res.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : 'text/html');
  res.end(fs.readFileSync(file));
});
await new Promise((r) => server.listen(Number(process.env.WHAT_RCONC_PORT || 0), '127.0.0.1', r));
const url = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}/`;

let failed = false;
try {
  for (const name of ['chromium', 'webkit', 'firefox']) {
    const browser = await playwright[name].launch();
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.goto(url);
      await page.waitForSelector('#a');

      // The transition into content that suspends keeps the old screen.
      await page.click('#go');
      await page.waitForFunction(() => document.getElementById('pending').textContent === 'pending');
      await page.waitForTimeout(100);
      const held = await page.evaluate(() => ({
        a: document.getElementById('a')?.textContent ?? null,
        shown: document.getElementById('a') ? getComputedStyle(document.getElementById('a')).display : null,
        fallback: document.getElementById('fallback') !== null,
        pending: document.getElementById('pending').textContent,
      }));
      assert.deepEqual(held, { a: 'tab A', shown: 'block', fallback: false, pending: 'pending' }, name);
      await page.evaluate(() => window.resolveB());
      await page.waitForSelector('#b');
      assert.equal(await page.textContent('#b'), 'tab B', name);
      assert.equal(await page.textContent('#pending'), 'idle', name);
      assert.equal(await page.$('#fallback'), null, name);

      // Time slicing: 150 ms of rendering in slices; a click during it
      // renders before the transition commits.
      const sliced = await page.evaluate(() => new Promise((done) => {
        window.fill();
        let clickedWhileRendering = null;
        setTimeout(() => {
          document.getElementById('click').click();
          // The click's urgent update renders in its own task's microtasks.
          queueMicrotask(() => queueMicrotask(() => {
            clickedWhileRendering = {
              clicks: document.getElementById('click').textContent,
              rows: document.getElementById('rows').children.length,
            };
          }));
        }, 20);
        const wait = () => {
          if (document.getElementById('rows').children.length === 150) done({ clickedWhileRendering, clicks: document.getElementById('click').textContent });
          else setTimeout(wait, 10);
        };
        wait();
      }));
      assert.deepEqual(sliced, { clickedWhileRendering: { clicks: '1', rows: 0 }, clicks: '1' }, name);
      assert.deepEqual(errors, [], name);
      console.log(`  ✓ ${name}: a transition keeps the old screen while its content loads, and yields to a click`);
    } catch (e) {
      failed = true;
      console.error(`  ✗ ${name}:`, e.message);
    } finally {
      await browser.close();
    }
  }
} finally {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
}
if (failed) process.exit(1);
console.log('concurrent-browser: OK');
