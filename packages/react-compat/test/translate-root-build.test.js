// Translate mode's React root, in Vite builds run in the DOM: a program whose
// components all translated carries none of what-react's runtime; a React
// root the mixed plugin does not compile still renders a translated
// component natively; a mixed app that translates nothing carries none of
// what renders one; an edit in the dev server that keeps a translated
// component on what-react compiles its importers again. (translate-root.test.js
// has the rules, one by one.)
// Run: node --test packages/react-compat/test/translate-root-build.test.js
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installDOM } from '../../../test-utils/dom.js';

const { window } = installDOM();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const settle = () => new Promise((r) => setTimeout(r, 0));
const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
const COUNTER = `import { useState } from 'react';
export default function App({ label }) {
  const [n, setN] = useState(0);
  return <button className="go" onClick={() => setN(n + 1)}>{label}:{n}</button>;
}
`;

const { build, createServer } = await import('vite');
const what = (await import(path.join(REPO, 'packages/compiler/src/vite-plugin.js'))).default;
const { reactCompat } = await import('../src/vite-plugin.js');
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'what-translate-root-')));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const coreExports = JSON.parse(fs.readFileSync(path.join(REPO, 'packages/core/package.json'), 'utf8')).exports;
const alias = Object.entries(coreExports).flatMap(([sub, entry]) => ['what-core', 'what-framework'].map((name) => ({
  find: new RegExp(`^${name}${sub.slice(1)}$`), replacement: path.join(REPO, 'packages/core', entry.import),
})));

// A production build of `files` (index.html loads `entry`), loaded in the
// page; returns the what-react modules its chunks hold.
let builds = 0;
async function buildAndRun(files, entry, mountId) {
  const root = path.join(scratch, `app-${++builds}`);
  for (const [rel, text] of Object.entries({ ...files, 'index.html': `<!doctype html><script type="module" src="./${entry}"></script>` })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  const modules = new Set();
  const { log } = console;
  console.log = () => {};
  try {
    await build({
      configFile: false, root, base: './', logLevel: 'silent', mode: 'production',
      cacheDir: path.join(root, '.vite'),
      plugins: [what(), reactCompat({ translate: true }), {
        name: 'modules',
        generateBundle(_, bundle) {
          for (const chunk of Object.values(bundle)) {
            if (chunk.type === 'chunk') for (const id of Object.keys(chunk.modules)) modules.add(path.relative(REPO, id.split('?')[0]));
          }
        },
      }],
      resolve: { alias },
      build: { outDir: path.join(root, 'dist'), minify: false, modulePreload: false },
    });
  } finally {
    console.log = log;
  }
  const el = document.createElement('div');
  el.id = mountId;
  document.body.appendChild(el);
  const script = fs.readFileSync(path.join(root, 'dist/index.html'), 'utf8').match(/src="\.\/(assets\/[^"]+\.js)"/)[1];
  await import(pathToFileURL(path.join(root, 'dist', script)).href);
  return { el, compat: [...modules].filter((m) => m.startsWith('packages/react-compat/src/')).map((m) => m.slice('packages/react-compat/src/'.length)).sort() };
}

test('build: a program whose components all translated carries none of what-react\'s runtime', async () => {
  const { el, compat } = await buildAndRun({
    'App.jsx': COUNTER,
    'main.jsx': `import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
createRoot(document.getElementById('built-1')).render(<StrictMode><App label="built" /></StrictMode>);
`,
  }, 'main.jsx', 'built-1');
  assert.deepEqual(compat, ['host.js', 'translated.js'], 'what-react contributes translated code\'s helpers only');
  assert.equal(el.textContent, 'built:0');
  click(el.querySelector('.go')); await settle();
  assert.equal(el.textContent, 'built:1');
});

test('build: a React root the mixed plugin does not compile renders a translated component natively', async () => {
  const { el, compat } = await buildAndRun({
    'App.jsx': COUNTER,
    'main.js': `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
createRoot(document.getElementById('built-2')).render(createElement(App, { label: 'js' }));
`,
  }, 'main.js', 'built-2');
  assert.ok(compat.includes('runtime.js') && compat.includes('mixed-translate.js'), 'the root brings what-react, with how it renders a translated component');
  await settle();
  assert.equal(el.textContent, 'js:0');
  const button = el.querySelector('.go');
  click(button); await settle();
  assert.equal(el.textContent, 'js:1');
  assert.equal(el.querySelector('.go'), button);
});

test('build: a mixed app that translates nothing does not carry what renders translated components', async () => {
  const root = path.join(scratch, 'plain');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><script type="module" src="./main.jsx"></script>');
  fs.writeFileSync(path.join(root, 'main.jsx'), `import { useState } from 'react';
import { createRoot } from 'react-dom/client';
function App() { const [n, setN] = useState(0); return <button onClick={() => setN(n + 1)}>{n}</button>; }
createRoot(document.body).render(<App />);
`);
  const modules = new Set();
  const { log } = console;
  console.log = () => {};
  try {
    await build({
      configFile: false, root, logLevel: 'silent', mode: 'production', cacheDir: path.join(root, '.vite'),
      plugins: [what(), reactCompat(), { name: 'modules', generateBundle(_, bundle) { for (const c of Object.values(bundle)) if (c.type === 'chunk') for (const id of Object.keys(c.modules)) modules.add(path.relative(REPO, id.split('?')[0])); } }],
      resolve: { alias },
      build: { write: false },
    });
  } finally {
    console.log = log;
  }
  const compat = [...modules].filter((m) => m.startsWith('packages/react-compat/src/'));
  assert.ok(compat.includes('packages/react-compat/src/runtime.js'));
  assert.ok(!compat.includes('packages/react-compat/src/translated.js') && !compat.includes('packages/react-compat/src/mixed-translate.js'));
});

test('dev server: an edit that keeps a translated component on what-react compiles the root that mounted it again', async () => {
  const root = path.join(scratch, 'dev');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><script type="module" src="./main.jsx"></script>');
  fs.writeFileSync(path.join(root, 'App.jsx'), COUNTER);
  fs.writeFileSync(path.join(root, 'main.jsx'), `import { createRoot } from 'react-dom/client';
import App from './App.jsx';
createRoot(document.getElementById('app')).render(<App label="dev" />);
`);
  const { log } = console;
  console.log = () => {};
  let server;
  try {
    server = await createServer({
      configFile: false, root, logLevel: 'silent', cacheDir: path.join(root, '.vite'),
      plugins: [what(), reactCompat({ translate: true })], resolve: { alias }, server: { middlewareMode: true, ws: false },
    });
  } finally {
    console.log = log;
  }
  try {
    assert.match((await server.transformRequest('/main.jsx')).code, /_\$root/, 'App translated: the root mounts natively');
    await server.transformRequest('/App.jsx');
    fs.writeFileSync(path.join(root, 'App.jsx'), COUNTER.replace("import { useState } from 'react';", "import { useState, useSyncExternalStore } from 'react';")
      .replace('  const [n, setN] = useState(0);', '  useSyncExternalStore(() => () => {}, () => 0);\n  const [n, setN] = useState(0);'));
    const mixed = server.config.plugins.find((p) => p.name === 'what-react-mixed-jsx');
    const sent = [];
    const ws = { send: (message) => sent.push(message) };
    assert.deepEqual(await mixed.handleHotUpdate.call({}, { file: path.join(root, 'App.jsx'), server: Object.assign(Object.create(server), { ws }), modules: [] }), []);
    assert.deepEqual(sent, [{ type: 'full-reload' }]);
    const main = (await server.transformRequest('/main.jsx')).code;
    assert.doesNotMatch(main, /_\$root/, 'App stays React now: the root is React\'s again');
    assert.match(main, /createRoot/);
  } finally {
    await server.close();
  }
});
