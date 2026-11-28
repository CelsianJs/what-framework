// What the dev server's hot replacement writes into a module (src/hot.js),
// and what each kind of module does when it changes. The last part runs
// compiled versions of modules against what-core's hot runtime, with a
// stand-in for Vite's HMR client: keyed lists of a changed component, a store
// whose action changed, and an import that changed.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installDOM } from '../../../test-utils/dom.js';
import what from '../src/vite-plugin.js';

installDOM();

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function devPlugin(options) {
  const plugin = what({ production: false, ...options });
  plugin.configResolved({ root, command: 'serve' });
  return plugin;
}

function compile(source, file = 'src/App.jsx', transformOptions) {
  const out = devPlugin().transform(source, join(root, file), transformOptions);
  return out ? out.code : null;
}

describe('each module\'s hot code', () => {
  it('a component module accepts its own updates and registers each component', () => {
    const code = compile(`import { signal } from 'what-framework';
export function Counter() { const n = signal(0); return <p>{n()}</p>; }
export const Row = (props) => <li>{props.label}</li>;
export default function App() { return <main><Counter /><Row label="a" /></main>; }
`);
    assert.match(code, /import \{ _\$hot \} from "what-framework\/hot"/);
    assert.match(code, /const _\$h = _\$hot\(import\.meta\.hot, 1, "src\/App\.jsx"\)/);
    assert.match(code, /import\.meta\.hot\.accept\(_\$h\.accept\)/);
    for (const [key, name] of [['Counter', 'Counter'], ['Row', 'Row'], ['default', 'App']]) assert.match(code, new RegExp(`_\\$h\\.component\\("${key}", ${name}, "`));
    assert.match(code, /_\$h\.done\(\[\]\)/);
  });

  it('a store keeps its signals and sends the update on to its importers', () => {
    const code = compile(`import { signal, createStore } from 'what-framework';
export const count = signal(0, 'count');
export const todos = createStore({ items: [] });
export function increment() { count((c) => c + 1); }
`, 'src/store.js');
    assert.match(code, /_\$hot\(import\.meta\.hot, 0, "src\/[\w.]+"\)/);
    assert.doesNotMatch(code, /import\.meta\.hot\.accept/);
    assert.match(code, /const count = _\$h\.keep\("count", "\w+", \(\) => \[signal\], \(\) => signal\(0, 'count'/);
    assert.match(code, /const todos = _\$h\.keep\("todos", "\w+", \(\) => \[createStore\], \(\) => createStore\(/);
    assert.match(code, /_\$h\.fn\("increment", "\w+", \(\) => \[count\]\)/);
    assert.match(code, /_\$h\.done\(\["count", "todos", "increment"\]\)/);
  });

  it('a module that runs code at its top level gets none, and an edit of it reloads the page', async () => {
    const entry = `import { mount } from 'what-framework';
import App from './App.jsx';
mount(<App />, '#app');
`;
    const plugin = devPlugin();
    const file = join(root, 'src/main.jsx');
    const code = plugin.transform(entry, file).code;
    assert.doesNotMatch(code, /what-framework\/hot|import\.meta\.hot/);
    const sent = [];
    const result = await plugin.handleHotUpdate({ file, modules: [], read: async () => entry, server: { ws: { send: (m) => sent.push(m) } } });
    assert.deepEqual(result, []);
    assert.deepEqual(sent, [{ type: 'full-reload' }]);
  });

  it('an edit that reaches such a module on its way up reloads the page', async () => {
    const plugin = devPlugin();
    const store = join(root, 'src/store.js');
    const setup = join(root, 'src/setup.js');
    plugin.transform(`import { signal } from 'what-framework';\nexport const count = signal(0);\n`, store);
    plugin.transform(`import { effect } from 'what-framework';\nimport { count } from './store.js';\neffect(() => console.log(count()));\n`, setup);
    const app = { file: join(root, 'src/App.jsx'), isSelfAccepting: true, importers: new Set() };
    const setupNode = { file: setup, isSelfAccepting: false, importers: new Set() };
    const storeNode = { file: store, isSelfAccepting: false, importers: new Set([app, setupNode]) };
    const sent = [];
    const send = (m) => sent.push(m);
    const source = `import { signal } from 'what-framework';\nexport const count = signal(1);\n`;
    assert.deepEqual(await plugin.handleHotUpdate({ file: store, modules: [storeNode], read: async () => source, server: { ws: { send } } }), []);
    assert.deepEqual(sent, [{ type: 'full-reload' }]);
    // Only accepting modules above it: Vite's update goes ahead.
    storeNode.importers = new Set([app]);
    assert.equal(await plugin.handleHotUpdate({ file: store, modules: [storeNode], read: async () => source, server: { ws: { send } } }), undefined);
    assert.equal(sent.length, 1);
  });

  it('leaves a React file\'s updates to what-react, whatever the file is named, also once it was native', async () => {
    const plugin = devPlugin();
    const file = join(root, 'src/ThemeContext.jsx');
    const sent = [];
    const server = { ws: { send: (m) => sent.push(m) } };
    const react = "import { createContext } from 'react';\nexport const Theme = createContext('light');\nconsole.log('top-level');\n";
    const lowered = `${react}/* what-react: react source */`;
    assert.equal(plugin.transform(lowered, file), null);
    assert.equal(await plugin.handleHotUpdate({ file, modules: [], read: async () => react, server }), undefined);
    plugin.transform("import { signal } from 'what-framework';\nexport function Theme() { return <i />; }\n", file);
    plugin.transform(lowered, file);
    assert.equal(await plugin.handleHotUpdate({ file, modules: [], read: async () => react, server }), undefined);
    assert.deepEqual(sent, []);
  });

  it('a module that re-exports another\'s names does not accept its updates', () => {
    const code = compile(`export { Button } from './Button.jsx';\nexport function Card() { return <div />; }\n`, 'src/ui.jsx');
    assert.match(code, /_\$hot\(import\.meta\.hot, 0, "src\/[\w.]+"\)/);
    assert.doesNotMatch(code, /import\.meta\.hot\.accept/);
  });

  it('a component exported as an anonymous default is registered under "default"', () => {
    const code = compile('export default () => <main>home</main>;\n', 'src/pages/index.jsx');
    assert.match(code, /export default _\$h\.component\("default", \(\) => _tmpl\$0\(\), "\w+", \(\) => \[\]\)/);
    assert.match(code, /import\.meta\.hot\.accept/);
  });

  it('nothing in a server transform, a production build, with hot: false or without Vite\'s HMR', () => {
    const source = 'export function App() { return <div />; }\n';
    assert.doesNotMatch(compile(source, 'src/App.jsx', { ssr: true }), /hot/);
    const production = what({ production: true });
    production.configResolved({ root, command: 'build' });
    assert.doesNotMatch(production.transform(source, join(root, 'src/App.jsx')).code, /hot/);
    const off = devPlugin({ hot: false });
    assert.doesNotMatch(off.transform(source, join(root, 'src/App.jsx')).code, /hot/);
    const noHmr = what({ production: false });
    noHmr.configResolved({ root, command: 'serve', server: { hmr: false } });
    assert.doesNotMatch(noHmr.transform(source, join(root, 'src/App.jsx')).code, /hot/, 'a dev server with server.hmr: false');
  });

  it('a module-scope value read with await is made again by every version', () => {
    const code = compile(`import { signal } from 'what-framework';\nconst config = await fetch('/c').then((r) => r.json());\nexport function App() { return <p>{config.name}</p>; }\n`);
    assert.match(code, /const config = await fetch/);
  });
});

describe('signatures', () => {
  const sigs = (source) => Object.fromEntries([...compile(source).matchAll(/_\$h\.(?:component|keep|fn)\("([^"]+)", (?:[^,]+, )?(null|"\w+")/g)].map((m) => [m[1], m[2]]));

  it('change with the source of the binding and of the functions it calls, not with another component', () => {
    const v1 = sigs(`function format(v) { return '#' + v; }
function Badge() { return <b>badge</b>; }
export function Label(props) { return <span>{format(props.n)}<Badge /></span>; }
export function Other() { return <i>other</i>; }
`);
    const helper = sigs(`function format(v) { return '№' + v; }
function Badge() { return <b>badge</b>; }
export function Label(props) { return <span>{format(props.n)}<Badge /></span>; }
export function Other() { return <i>other</i>; }
`);
    const badge = sigs(`function format(v) { return '#' + v; }
function Badge() { return <b>badge 2</b>; }
export function Label(props) { return <span>{format(props.n)}<Badge /></span>; }
export function Other() { return <i>other</i>; }
`);
    assert.notEqual(helper.Label, v1.Label, 'a helper it calls changed');
    assert.equal(helper.Other, v1.Other);
    assert.equal(badge.Label, v1.Label, 'a component it renders is not part of it');
    assert.notEqual(badge.Badge, v1.Badge);
  });

  it('wraps each state call of a component\'s body and of the module\'s custom hooks, and signs the component\'s state', () => {
    const code = compile(`import { signal, useState, useReducer, useEffect } from 'what-framework';
function useToggle(start) { const on = signal(start); return on; }
export default function Panel(props) {
  const local = signal(0);
  const [n, setN] = useState(1);
  const [total, add] = useReducer((s, a) => s + a, 0);
  const on = useToggle(false);
  for (const x of props.items) { const each = signal(x); }
  useEffect(() => { const later = signal(1); });
  return <p>{local()}{n()}{total()}{on()}</p>;
}
`);
    assert.match(code, /const local = _\$h\.state\("\w+", \(\) => signal\(0, /);
    assert.match(code, /const \[n, setN\] = _\$h\.state\("\w+", \(\) => useState\(1, /);
    assert.match(code, /const \[total, add\] = _\$h\.state\("\w+", \(\) => useReducer\(\(s, a\) => s \+ a, 0\), 1\)/);
    assert.match(code, /function useToggle\(start\) \{\s*const on = _\$h\.state\("\w+", \(\) => signal\(start/);
    assert.match(code, /const each = signal\(x/, 'a call in a loop is not wrapped');
    assert.match(code, /const later = signal\(1/, 'a call in a function of the body is not wrapped');
    assert.match(code, /_\$h\.component\("default", Panel, "\w+", \(\) => \[[^\]]*\], "\w+"\)/);
    const plain = compile('export function Label() { return <b>label</b>; }\n');
    assert.match(plain, /_\$h\.component\("Label", Label, "\w+", \(\) => \[\]\);/, 'no state: no state signature');
    const reset = compile(`// @refresh reset
import { signal } from 'what-framework';
export function Counter() { const n = signal(0); return <b>{n()}</b>; }
`);
    assert.match(reset, /_\$h\.component\("Counter", Counter, "\w+", \(\) => \[signal\], null\)/);
  });

  it('a component\'s state signature changes with its state calls, not with the rest of its body', () => {
    const state = (source) => compile(source).match(/_\$h\.component\("App", App, "\w+", \(\) => \[[^\]]*\], "(\w+)"\)/)[1];
    const app = ({ init = '0', label = 'v1', name = 'n', hook = 'signal(on)' } = {}) => `import { signal } from 'what-framework';
function useFlag(on) { const flag = ${hook}; return flag; }
export function App() {
  const ${name} = signal(${init});
  const flag = useFlag(true);
  return <p>${label} {${name}()} {flag()}</p>;
}
`;
    const v1 = state(app());
    assert.equal(state(app({ label: 'v2' })), v1, 'its JSX changed');
    assert.notEqual(state(app({ init: '5' })), v1, 'an initial value changed');
    assert.notEqual(state(app({ name: 'count' })), v1, 'what it is assigned to changed');
    assert.notEqual(state(app({ hook: 'signal(!on)' })), v1, 'a custom hook\'s state call changed');
  });

  it('is null for a binding that reads a let the module assigns again', () => {
    const s = sigs(`let clicks = 0;
export function bump() { clicks++; }
export function App() { return <button onClick={bump}>{clicks}</button>; }
`);
    assert.equal(s.App, 'null');
    assert.equal(s.bump, 'null');
  });
});

// --- Compiled versions against the runtime ---

const coreSrc = join(root, 'packages/core/src');
let dir = null;
let count = 0;
function moduleUrl(code) {
  if (dir === null) {
    dir = mkdtempSync(join(tmpdir(), 'what-hot-modules-'));
    process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  }
  const file = join(dir, `m${++count}.mjs`);
  writeFileSync(file, code);
  return pathToFileURL(file).href;
}

// Vite's client for these modules: one hot context per module and version,
// its data kept, its listeners dropped when its next version starts.
const data = new Map();
const listeners = new Map();
const accepts = new Map();
const invalidated = [];
globalThis.__hotFor = (path) => {
  for (const [event, list] of listeners) listeners.set(event, list.filter((l) => l.path !== path));
  if (!data.has(path)) data.set(path, {});
  return {
    ownerPath: path,
    get data() { return data.get(path); },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push({ path, fn });
    },
    accept(fn) { accepts.set(path, fn); },
    invalidate() { invalidated.push(path); },
  };
};
const emit = (event, payload) => { for (const l of listeners.get(event) || []) l.fn(payload); };

// A version of `path`, compiled as the dev server compiles it, its imports of
// other modules of the test given as `deps` (specifier → url).
async function load(path, source, deps = {}) {
  let code = compile(source, path.slice(1));
  // One context per version, as Vite gives a module one `import.meta.hot`.
  code = `const __hot = __hotFor(${JSON.stringify(path)});\n` + code
    .replaceAll('import.meta.hot', '__hot')
    .replace(/(['"])what-framework\/(render|hot)\1/g, (_m, _q, sub) => JSON.stringify(pathToFileURL(join(coreSrc, `${sub}.js`)).href))
    .replace(/(['"])what-framework\1/g, JSON.stringify(pathToFileURL(join(coreSrc, 'index.js')).href));
  for (const [spec, url] of Object.entries(deps)) code = code.replaceAll(`'${spec}'`, JSON.stringify(url)).replaceAll(`"${spec}"`, JSON.stringify(url));
  const url = moduleUrl(code);
  return { url, module: await import(url) };
}

// One update: the modules it runs, in order, then the old versions' accept
// callbacks, then its end.
async function update(versions) {
  const payload = { type: 'update', updates: versions.map(([path]) => ({ type: 'js-update', path, acceptedPath: path })) };
  emit('vite:beforeUpdate', payload);
  const loaded = [];
  for (const [path, source, deps] of versions) {
    const old = accepts.get(path);
    const result = await load(path, source, typeof deps === 'function' ? deps(loaded) : deps);
    loaded.push(result);
    old?.(result.module);
  }
  emit('vite:afterUpdate', payload);
  return loaded;
}

const { mount, flushSync, h } = await import(pathToFileURL(join(coreSrc, 'index.js')).href);

function click(el) {
  el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  flushSync();
}

describe('compiled versions, in place', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="app"></div>';
  });

  it('a component in keyed rows is built again in each row with the row\'s state, and the rows keep their keys', async () => {
    const rowSource = (label) => `import { signal } from 'what-framework';
export default function Row(props) {
  const n = signal(0);
  return <li class="row" onClick={() => n((v) => v + 1)}>${label} {props.item.name} {n()}</li>;
}
`;
    const row = await load('/Row.jsx', rowSource('v1'));
    const list = await load('/List.jsx', `import { signal } from 'what-framework';
import Row from './Row.jsx';
export const items = signal([{ id: 1, name: 'a' }, { id: 2, name: 'b' }, { id: 3, name: 'c' }]);
export default function List() {
  return <ul>{items().map((item) => <Row key={item.id} item={item} />)}</ul>;
}
`, { './Row.jsx': row.url });
    mount(list.module.default, '#app');
    const ul = document.querySelector('ul');
    click(ul.children[1]);
    const items = list.module.items;
    await update([['/Row.jsx', rowSource('v2')]]);
    assert.deepEqual([...ul.querySelectorAll('.row')].map((li) => li.textContent), ['v2 a 0', 'v2 b 1', 'v2 c 0']);
    items([items()[2], items()[0]]);
    flushSync();
    assert.deepEqual([...ul.querySelectorAll('.row')].map((li) => li.textContent), ['v2 c 0', 'v2 a 0']);
    items([...items(), { id: 4, name: 'd' }]);
    flushSync();
    assert.deepEqual([...ul.querySelectorAll('.row')].map((li) => li.textContent), ['v2 c 0', 'v2 a 0', 'v2 d 0']);
  });

  it('an edited component keeps its state while its state calls are the same, and starts again when they change', async () => {
    const source = ({ label = 'v1', init = '0', fail = false } = {}) => `import { signal, useState, useSignal, useReducer } from 'what-framework';
function useFlag() { const flag = signal(false); return flag; }
export default function Panel() {
  const a = signal(${init});
  const [b, setB] = useState(0);
  const c = useSignal(0);
  const [d, add] = useReducer((sum, step) => sum + step * ${label === 'v1' ? 1 : 10}, 0);
  const flag = useFlag();
  ${fail ? "throw new Error('broken');" : ''}
  return <p id="panel" onClick={() => { a((v) => v + 1); setB(b() + 1); c(c() + 1); add(1); flag(true); }}>${label} {a()} {b()} {c()} {d()} {String(flag())}</p>;
}
`;
    const { module } = await load('/Panel.jsx', source());
    mount(h(module.default), '#app');
    click(document.querySelector('#panel'));
    const shown = () => document.querySelector('#panel').textContent;
    assert.equal(shown(), 'v1 1 1 1 1 true');
    const before = document.querySelector('#panel');

    await update([['/Panel.jsx', source({ label: 'v2' })]]);
    assert.equal(shown(), 'v2 1 1 1 1 true', 'every state call took its value back');
    assert.notEqual(document.querySelector('#panel'), before, 'its nodes are built again');
    click(document.querySelector('#panel'));
    assert.equal(shown(), 'v2 2 2 2 11 true', 'the kept signals work, and the reducer is the new one');

    // A new version that throws leaves the instance with its state; the fix keeps it.
    await update([['/Panel.jsx', source({ label: 'v3', fail: true })]]);
    assert.equal(shown(), 'v2 2 2 2 11 true');
    await update([['/Panel.jsx', source({ label: 'v3' })]]);
    assert.equal(shown(), 'v3 2 2 2 11 true');

    await update([['/Panel.jsx', source({ label: 'v4', init: '5' })]]);
    assert.equal(shown(), 'v4 5 0 0 0 false', 'a changed state call starts every one again');
  });

  it('`// @refresh reset` starts the state again on every edit', async () => {
    const source = (label) => `// @refresh reset
import { signal } from 'what-framework';
export default function Tally() {
  const n = signal(0);
  return <b id="tally" onClick={() => n((v) => v + 1)}>${label} {n()}</b>;
}
`;
    const { module } = await load('/Tally.jsx', source('v1'));
    mount(h(module.default), '#app');
    click(document.querySelector('#tally'));
    await update([['/Tally.jsx', source('v2')]]);
    assert.equal(document.querySelector('#tally').textContent, 'v2 0');
  });

  it('a default-exported component keeps its instances when the function is renamed', async () => {
    const v1 = await load('/Badge.jsx', 'export default function Badge() { return <b id="badge">badge</b>; }\n');
    mount(h(v1.module.default), '#app');
    await update([['/Badge.jsx', 'export default function Label() { return <b id="badge">label</b>; }\n']]);
    assert.equal(document.querySelector('#badge').textContent, 'label');
  });

  it('a store\'s edited action runs on the signal it had, through the components that import it', async () => {
    const storeSource = (step) => `import { signal } from 'what-framework';
export const count = signal(0, 'count');
export function increment() { count((c) => c + ${step}); }
`;
    const store = await load('/store.js', storeSource(1));
    const counterSource = `import { count, increment } from './store.js';
export default function Counter() { return <button id="inc" onClick={increment}>{count()}</button>; }
`;
    const counter = await load('/Counter.jsx', counterSource, { './store.js': store.url });
    const app = await load('/App.jsx', `import { signal } from 'what-framework';
import Counter from './Counter.jsx';
export default function App() {
  const n = signal(0);
  return <main><button id="parent" onClick={() => n((v) => v + 1)}>{n()}</button><Counter /></main>;
}
`, { './Counter.jsx': counter.url });
    mount(app.module.default, '#app');
    click(document.querySelector('#parent'));
    click(document.querySelector('#inc'));
    click(document.querySelector('#inc'));
    assert.equal(document.querySelector('#inc').textContent, '2');
    // The store does not accept its update: Vite runs it, then the module that
    // imports it again, which does.
    await update([
      ['/store.js', storeSource(10), {}],
      ['/Counter.jsx', counterSource, (loaded) => ({ './store.js': loaded[0].url })],
    ]);
    click(document.querySelector('#inc'));
    assert.equal(document.querySelector('#inc').textContent, '12', 'the kept signal, through the new action');
    assert.equal(document.querySelector('#parent').textContent, '1', 'the parent keeps its state');
  });
});
