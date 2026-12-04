// Fast Refresh for React files on what-react (src/refresh.js, the runtime, and
// src/refresh-transform.js, the dev server's rewrite of a React file). Each
// module version below is compiled the way the dev server serves it (the
// rewrite, then the JSX) and imported; an edit hands the new version's
// exports to refresh.js as the old version's hot-accept callback does.
// Run: node --test packages/react-compat/test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire, register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transformSync } from 'esbuild';
import { installDOM } from '../../../test-utils/dom.js';

register('./_helpers/react-alias-loader.mjs', import.meta.url);
installDOM('<!DOCTYPE html><html><body></body></html>');

const require = createRequire(import.meta.url);
const babel = createRequire(require.resolve('what-compiler'))('@babel/core');
const { addRefresh, REFRESH_RUNTIME } = await import('../src/refresh-transform.js');
const { lowerJsx, mixedJsx } = await import('../src/mixed-plugin.js');
const refresh = await import('../src/refresh.js');
const React = await import('../src/index.js');
const { createRoot } = await import('../src/dom.js');
const { act, createElement: h } = React;
const { __setDevToolsHooks } = await import('what-core/internal');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'what-refresh-'));
const runtimeUrl = pathToFileURL(fileURLToPath(new URL('../src/refresh.js', import.meta.url))).href;
let serial = 0;

// The dev server's rewrite of `source` (a React file at src/<name>.jsx).
function rewrite(name, source) {
  const ast = babel.parseSync(source, { filename: `${name}.jsx`, configFile: false, babelrc: false, sourceType: 'module', parserOpts: { plugins: ['jsx'] } });
  const added = addRefresh(babel, ast, { code: source, moduleId: `src/${name}.jsx` });
  const code = babel.transformFromAstSync(ast, source, { configFile: false, babelrc: false, parserOpts: { plugins: ['jsx'] } }).code;
  return { added, code };
}

// One version of the module `name`, compiled and imported.
async function importVersion(name, source) {
  const { code } = rewrite(name, source);
  const js = transformSync(code, { loader: 'jsx', jsx: 'automatic', jsxImportSource: 'react', format: 'esm' }).code
    .replace(JSON.stringify(REFRESH_RUNTIME), JSON.stringify(runtimeUrl));
  const file = path.join(dir, `${name}.${++serial}.mjs`);
  fs.writeFileSync(file, js);
  const exports = await import(pathToFileURL(file).href);
  return Object.assign(Object.create(null), { exports, url: pathToFileURL(file).href });
}

// A React file: load() its first version, edit() it to the next, which is
// handed to refresh.js as Vite hands it to the old version's accept callback.
function reactFile(name) {
  const hot = { data: {}, invalidated: /** @type {string | null} */ (null), invalidate(message) { this.invalidated = message; } };
  let current = null;
  return {
    hot,
    get url() { return current.url; },
    get exports() { return current.exports; },
    async load(source) {
      current = await importVersion(name, source);
      return current.exports;
    },
    async edit(source, { perform = true } = {}) {
      const next = await importVersion(name, source);
      refresh.update(hot, `src/${name}.jsx`, current.exports, next.exports);
      current = next;
      if (perform) act(() => refresh.performRefresh());
      return next.exports;
    },
  };
}

function render(element) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(element));
  return container;
}

const click = (el) => act(() => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })));

// Until `done()` (a dynamic import or a timer settles it), or two seconds.
async function until(done) {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
}

// ---------------------------------------------------------------------------
// The rewrite
// ---------------------------------------------------------------------------

test('the rewrite signs each function by the hooks it calls and registers each component', () => {
  const { added, code } = rewrite('Shapes', `
import { useState, useReducer, useRef, memo, forwardRef, Component } from 'react';
import { useTheme } from './theme.js';
import * as kit from 'kit';
export function Counter() {
  const [n, setN] = useState(0);
  const [total, add] = useReducer((s, a) => s + a, 10);
  const ref = useRef();
  const theme = useTheme();
  kit.useThing();
  return <b>{n}</b>;
}
function useLocal() { return useState(1); }
export const Fancy = memo(function FancyInner() { return <i />; });
export const Field = forwardRef((props, ref) => <input ref={ref} />);
export class Old extends Component { render() { return <p />; } }
const Styled = styled.div\`color: red\`;
export default function App() { return <Styled><Fancy /></Styled>; }
`);
  assert.equal(added, true);
  assert.match(code, /import \* as _refresh from "virtual:what-react-refresh";/);
  assert.match(code, /_refresh\.sign\(Counter, "useState\{\[n, setN\]\(0\)\}\\nuseReducer\{\[total, add\]\(10\)\}\\nuseRef\{ref\}\\nuseTheme\{theme\}\\nuseThing\{\}", false, \(\) => \[useTheme, kit\.useThing\]\);/);
  assert.match(code, /_refresh\.sign\(useLocal, "useState\{\(1\)\}"\);/, 'a custom hook is signed');
  assert.match(code, /export const Fancy = memo\(_c = function FancyInner\(\)/);
  assert.match(code, /export const Field = forwardRef\(_c2 = \(0, \(props, ref\) =>/, 'an anonymous function keeps no name of the handle');
  for (const [value, name] of [['Counter', 'Counter'], ['_c', 'Fancy\\$memo'], ['Fancy', 'Fancy'], ['_c2', 'Field\\$forwardRef'], ['Field', 'Field'], ['Old', 'Old'], ['Styled', 'Styled'], ['App', 'App']]) {
    assert.match(code, new RegExp(`_refresh\\.register\\(${value.replace('$', '\\$')}, "src/Shapes\\.jsx ${name}"\\)`), `registers ${name}`);
  }
  assert.doesNotMatch(code, /register\(useLocal/, 'a hook is not a component');
  assert.match(code, /if \(import\.meta\.hot\) import\.meta\.hot\.accept\(_refresh\.accept\(import\.meta\.hot, "src\/Shapes\.jsx", import\.meta\.url\)\);/);
});

test('the rewrite: a module that exports anything but components does not accept its own update', () => {
  assert.doesNotMatch(rewrite('Hook', "import { useState } from 'react';\nexport function Counter() { return <b />; }\nexport function useCount() { return useState(0); }\n").code, /accept/);
  assert.doesNotMatch(rewrite('Const', "export const label = 'x';\nexport function Label() { return <b>{label}</b>; }\n").code, /accept/);
  assert.doesNotMatch(rewrite('Entry', "import { createRoot } from 'react-dom/client';\nfunction App() { return <b />; }\ncreateRoot(document.body).render(<App />);\n").code, /accept/, 'an entry that exports nothing reloads');
  const none = rewrite('Plain', "export const label = 'x';\nexport function format(n) { return n + 1; }\n");
  assert.equal(none.added, false, 'a module with no component is left alone');
});

test('the rewrite: `// @refresh reset` marks every component of the file, hooks or not', () => {
  const { code } = rewrite('Reset', "// @refresh reset\nimport { useState } from 'react';\nexport function A() { const [n] = useState(0); return <b>{n}</b>; }\nexport function B() { return <i />; }\n");
  assert.match(code, /_refresh\.sign\(A, "useState\{\[n\]\(0\)\}", true\);/);
  assert.match(code, /_refresh\.sign\(B, "", true\);/);
});

test('the rewrite keeps TypeScript as it is, for the transform after it', () => {
  const source = "import { useState, type ReactNode } from 'react';\nexport type Props = { children?: ReactNode };\nexport interface Shape { n: number }\nexport const Box = ({ children }: Props): JSX.Element => { const [n, setN] = useState<number>(0); return <div onClick={() => setN(n + 1)}>{children}{n}</div>; };\n";
  const ast = babel.parseSync(source, { filename: 'Box.tsx', configFile: false, babelrc: false, sourceType: 'module', parserOpts: { plugins: ['jsx', 'typescript'] } });
  assert.equal(addRefresh(babel, ast, { code: source, moduleId: 'src/Box.tsx' }), true);
  const code = babel.transformFromAstSync(ast, source, { configFile: false, babelrc: false, parserOpts: { plugins: ['jsx', 'typescript'] } }).code;
  assert.match(code, /useState<number>\(0\)/);
  assert.match(code, /_refresh\.sign\(Box, "useState\{\[n, setN\]\(0\)\}"\);/);
  assert.match(code, /import\.meta\.hot\.accept/, 'type exports do not stop the module accepting its update');
  assert.doesNotThrow(() => transformSync(code, { loader: 'tsx', jsx: 'automatic', format: 'esm' }));
});

test('the rewrite, in a mixed React file: the wrapper of a native component it renders is registered', () => {
  const source = "import { useState } from 'react';\nimport { Badge } from './Badge.jsx';\nexport function Panel() { const [n] = useState(0); return <section><Badge n={n} /></section>; }\n";
  const ast = babel.parseSync(source, { filename: 'Panel.jsx', configFile: false, babelrc: false, sourceType: 'module', parserOpts: { plugins: ['jsx'] } });
  lowerJsx(babel, ast, { reactFile: true, reactTags: new Set(), nativeTags: new Set(['Badge']) });
  assert.equal(addRefresh(babel, ast, { code: source, moduleId: 'src/Panel.jsx' }), true);
  const code = babel.transformFromAstSync(ast, source, { configFile: false, babelrc: false }).code;
  assert.match(code, /_refresh\.register\(_n\$Badge, "src\/Panel\.jsx %native Badge"\)/);
  assert.match(code, /_refresh\.register\(Panel, "src\/Panel\.jsx Panel"\)/);
});

// ---------------------------------------------------------------------------
// Item 1: state kept with the same hooks; a fresh mount otherwise
// ---------------------------------------------------------------------------

const counter = (label, extra = '') => `
import { useState, useReducer, useRef, useMemo } from 'react';
export function Counter() {
  ${extra}
  const [n, setN] = useState(0);
  const [total, add] = useReducer((s, a) => s + a, 10);
  const renders = useRef(0);
  renders.current++;
  return <button onClick={() => { setN(n + 1); add(5); }} data-renders={renders.current}>{'${label} ' + n + ' ' + total}</button>;
}
`;

test('an edit with the same hooks keeps useState, useReducer and useRef state, and the DOM node', async () => {
  const file = reactFile('Same');
  const { Counter } = await file.load(counter('one'));
  const container = render(h(Counter));
  const button = container.querySelector('button');
  click(button);
  assert.equal(button.textContent, 'one 1 15');
  assert.equal(button.dataset.renders, '2');

  await file.edit(counter('two'));
  assert.equal(file.hot.invalidated, null);
  assert.equal(container.querySelector('button'), button, 'the same element');
  assert.equal(button.textContent, 'two 1 15', 'the new code, with the state it had');
  assert.equal(button.dataset.renders, '3', 'the ref kept its value');
  click(button);
  assert.equal(button.textContent, 'two 2 20', 'the new version runs its handlers');
});

test('an edit runs the new code of an effect and a memo: their deps count as changed, as React\'s Fast Refresh takes them', async () => {
  const file = reactFile('Deps');
  const log = [];
  globalThis.__depsLog = log;
  const source = (v) => `
import { useState, useMemo, useCallback, useEffect, useLayoutEffect } from 'react';
export function Deps() {
  const [n, setN] = useState(0);
  const memo = useMemo(() => 'memo-${v}', []);
  const label = useCallback(() => 'cb-${v}', []);
  useEffect(() => { globalThis.__depsLog.push('effect-${v}'); return () => globalThis.__depsLog.push('cleanup-${v}'); }, []);
  useLayoutEffect(() => { globalThis.__depsLog.push('layout-${v} ' + n); }, [n]);
  useEffect(() => { globalThis.__depsLog.push('every-${v}'); });
  return <button onClick={() => setN(n + 1)}>{'${v} ' + n + ' ' + memo + ' ' + label()}</button>;
}`;
  const { Deps } = await file.load(source(1));
  const container = render(h(Deps));
  const button = container.querySelector('button');
  click(button);
  assert.equal(button.textContent, '1 1 memo-1 cb-1');
  assert.deepEqual(log.splice(0), ['layout-1 0', 'effect-1', 'every-1', 'layout-1 1', 'every-1']);

  await file.edit(source(2));
  assert.equal(container.querySelector('button'), button, 'the same element');
  assert.equal(button.textContent, '2 1 memo-2 cb-2', 'the memo and the callback are made again, with the state kept');
  assert.deepEqual(log.splice(0), ['layout-2 1', 'cleanup-1', 'effect-2', 'every-2'], 'each effect runs again, after the last run\'s cleanup');

  click(button);
  assert.equal(button.textContent, '2 2 memo-2 cb-2');
  assert.deepEqual(log.splice(0), ['layout-2 2', 'every-2'], 'the next render compares the deps as before');
  delete globalThis.__depsLog;
});

test('hooks added, removed or reordered mount the component fresh', async () => {
  const file = reactFile('Changed');
  const { Counter } = await file.load(counter('a'));
  const container = render(h('main', null, h(Counter)));
  const press = () => click(container.querySelector('button'));
  press();
  assert.equal(container.textContent, 'a 1 15');

  await file.edit(counter('b', 'useMemo(() => 1, []);'));
  assert.equal(container.textContent, 'b 0 10', 'a hook added');
  press();
  await file.edit(counter('c', 'const x = useMemo(() => 1, []);'));
  assert.equal(container.textContent, 'c 0 10', 'what a hook is assigned to changed');
  press();
  await file.edit(counter('d', 'const x = useMemo(() => 1, []);'));
  assert.equal(container.textContent, 'd 1 15', 'the same hooks again: kept');
  await file.edit(counter('d').replace('useState(0)', 'useState(5)'));
  assert.equal(container.textContent, 'd 5 10', "a new initial state: useState's own, React's rule");
  press();
  await file.edit(`
import { useState } from 'react';
export function Counter() {
  const [n, setN] = useState(5);
  return <button onClick={() => setN(n + 1)}>{'e ' + n}</button>;
}`);
  assert.equal(container.textContent, 'e 5', 'hooks removed');
});

test('a component at the top of a root mounts fresh too, in its place', async () => {
  const file = reactFile('Top');
  const { Counter } = await file.load(counter('top'));
  const container = render(h(Counter));
  click(container.querySelector('button'));
  await file.edit(counter('top2', 'useRef(1);'));
  assert.equal(container.innerHTML, '<button data-renders="1">top2 0 10</button>');
});

test('a class component mounts fresh, and a function parent in its file keeps its state', async () => {
  const file = reactFile('Classy');
  const source = (label) => `
import { Component, useState } from 'react';
export class Tally extends Component {
  constructor(props) { super(props); this.state = { n: 0 }; }
  render() { return <button id="tally" onClick={() => this.setState({ n: this.state.n + 1 })}>{'${label} ' + this.state.n}</button>; }
}
export function Host() {
  const [m, setM] = useState(0);
  return <div><i id="host" onClick={() => setM(m + 1)}>{m}</i><Tally /></div>;
}`;
  const { Host } = await file.load(source('v1'));
  const container = render(h(Host));
  click(container.querySelector('#tally'));
  click(container.querySelector('#host'));
  assert.equal(container.textContent, '1v1 1');

  await file.edit(source('v2'));
  assert.equal(container.querySelector('#tally').textContent, 'v2 0', 'the class mounted again, with its new code');
  assert.equal(container.querySelector('#host').textContent, '1', 'the function keeps its state');
});

test('`// @refresh reset` forces a fresh mount', async () => {
  const file = reactFile('Marked');
  const { Counter } = await file.load(counter('x'));
  const container = render(h(Counter));
  click(container.querySelector('button'));
  await file.edit('// @refresh reset\n' + counter('y'));
  assert.equal(container.textContent, 'y 0 10');
  click(container.querySelector('button'));
  await file.edit(counter('z'));
  assert.equal(container.textContent, 'z 1 15', 'without the comment, state is kept again');
});

test('a module that exports anything other than components is not a refresh boundary: its importers take the update', async () => {
  const labels = reactFile('Labels');
  await labels.load("export const Names = { a: 'first' };\nexport function Badge() { return <b>badge</b>; }\n");
  const user = reactFile('User');
  const source = (url) => `
import { useState } from 'react';
import { Names, Badge } from ${JSON.stringify(url)};
export function User() {
  const [n, setN] = useState(0);
  return <p onClick={() => setN(n + 1)}><Badge />{Names.a + ' ' + n}</p>;
}`;
  const { User } = await user.load(source(labels.url));
  const container = render(h(User));
  click(container.querySelector('p'));
  assert.equal(container.textContent, 'badgefirst 1');

  await labels.edit("export const Names = { a: 'second' };\nexport function Badge() { return <b>BADGE</b>; }\n", { perform: false });
  assert.match(labels.hot.invalidated, /cannot Fast Refresh: its export Names is not a component/);
  // Vite hands the update on to the importer, which runs again with the new module.
  await user.edit(source(labels.url));
  assert.equal(container.textContent, 'BADGEsecond 1', 'the importer and the component of the edited module both refresh, with state');
});

test('a component with no name mounts fresh on an edit, and only it: its importer takes the update', async () => {
  const nameless = reactFile('Nameless');
  const source = (label) => `import { useState } from 'react';
export default () => {
  const [n, setN] = useState(0);
  return <i onClick={() => setN(n + 1)}>{'${label} ' + n}</i>;
};
`;
  const rewritten = rewrite('Nameless', source('a'));
  assert.equal(rewritten.added, true);
  assert.match(rewritten.code, /sign\(_c, "useState\{\[n, setN\]\(0\)\}", true\)/, 'it mounts fresh on every edit');
  assert.match(rewritten.code, /register\(_c, "src\/Nameless\.jsx %default"\)/);
  assert.equal(rewrite('Plain', 'export default (x) => x * 2;\n').added, false, 'a function that makes no element and calls no hook is no component');

  await nameless.load(source('a'));
  const user = reactFile('NamelessUser');
  const page = (url) => `
import { useState } from 'react';
import Nameless from ${JSON.stringify(url)};
export function Shelf() {
  const [n, setN] = useState(0);
  return <p><Nameless /><b onClick={() => setN(n + 1)}>{'b ' + n}</b></p>;
}`;
  const { Shelf } = await user.load(page(nameless.url));
  const container = render(h(Shelf));
  click(container.querySelector('i'));
  click(container.querySelector('i'));
  click(container.querySelector('b'));
  assert.equal(container.textContent, 'a 2b 1');

  await nameless.edit(source('A'), { perform: false });
  assert.match(nameless.hot.invalidated, /cannot Fast Refresh: its export default is not a component/);
  await user.edit(page(nameless.url));
  assert.equal(container.textContent, 'A 0b 1', 'the new code, mounted fresh, beside a component that kept its state');
});

test('an export removed or added, or no exports at all, is not a refresh boundary', async () => {
  const file = reactFile('Exports');
  await file.load('export function A() { return <b />; }\nexport function B() { return <i />; }\n');
  await file.edit('export function A() { return <b />; }\n', { perform: false });
  assert.match(file.hot.invalidated, /no longer exports B/);
  file.hot.invalidated = null;
  await file.edit('export function A() { return <b />; }\nexport function C() { return <i />; }\n', { perform: false });
  assert.match(file.hot.invalidated, /exports C, which it did not/);
  refresh.performRefresh();
});

// ---------------------------------------------------------------------------
// Item 2: custom hooks in the signature; memo, forwardRef and lazy
// ---------------------------------------------------------------------------

test('a custom hook counts in the signature: its hooks changing mounts the component fresh, its code changing does not', async () => {
  const file = reactFile('Custom');
  const source = (hook, label) => `
import { useState, useRef } from 'react';
function useCount() { ${hook} }
export function Counter() {
  const [n, setN] = useCount();
  return <button onClick={() => setN(n + 1)}>{'${label} ' + n}</button>;
}`;
  const { Counter } = await file.load(source('const s = useState(0); return s;', 'a'));
  const container = render(h(Counter));
  click(container.querySelector('button'));
  await file.edit(source('const s = useState(0); return [s[0], (v) => s[1](v + 1)];', 'b'));
  assert.equal(container.textContent, 'b 1', 'the hook\'s code changed, its hooks did not');
  click(container.querySelector('button'));
  assert.equal(container.textContent, 'b 3', 'the new hook code runs');
  await file.edit(source('useRef(); const s = useState(0); return s;', 'c'));
  assert.equal(container.textContent, 'c 0', 'a hook added inside the custom hook');
});

test('a custom hook from another module: an edit to it reaches the component through its importer', async () => {
  const hooks = reactFile('hooks');
  await hooks.load("import { useState } from 'react';\nexport function useCount() { return useState(0); }\n");
  const file = reactFile('UsesHook');
  const source = (url, label) => `
import { useCount } from ${JSON.stringify(url)};
export function Counter() {
  const [n, setN] = useCount();
  return <button onClick={() => setN(n + 1)}>{'${label} ' + n}</button>;
}`;
  const { Counter } = await file.load(source(hooks.url, 'a'));
  const container = render(h(Counter));
  click(container.querySelector('button'));

  await hooks.edit("import { useState } from 'react';\nexport function useCount() { const s = useState(0); return [s[0] + 100, s[1]]; }\n", { perform: false });
  await file.edit(source(hooks.url, 'b'));
  assert.equal(container.textContent, 'b 101', 'same hooks: state kept');
  await hooks.edit("import { useState, useId } from 'react';\nexport function useCount() { useId(); return useState(0); }\n", { perform: false });
  await file.edit(source(hooks.url, 'c'));
  assert.equal(container.textContent, 'c 0', 'the custom hook\'s hooks changed: a fresh mount');
});

test('memo and forwardRef wrappers refresh their inner component, keeping its state and the ref', async () => {
  const file = reactFile('Wrapped');
  const source = (label) => `
import { useState, memo, forwardRef } from 'react';
export const Fancy = memo(function Fancy() {
  const [n, setN] = useState(0);
  return <button id="fancy" onClick={() => setN(n + 1)}>{'${label} ' + n}</button>;
});
export const Field = forwardRef(function Field(props, ref) {
  const [v, setV] = useState('initial');
  return <input id="field" ref={ref} onClick={() => setV('clicked')} data-v={v} data-label="${label}" />;
});`;
  const { Fancy, Field } = await file.load(source('one'));
  const ref = React.createRef();
  const container = render(h('div', null, h(Fancy), h(Field, { ref })));
  click(container.querySelector('#fancy'));
  const input = container.querySelector('#field');
  assert.equal(ref.current, input);
  click(input);
  assert.equal(input.dataset.v, 'clicked');

  await file.edit(source('two'));
  assert.equal(container.querySelector('#fancy').textContent, 'two 1');
  assert.equal(container.querySelector('#field'), input, 'the same input');
  assert.equal(input.dataset.label, 'two');
  assert.equal(input.dataset.v, 'clicked', 'its state kept');
  assert.equal(ref.current, input, 'the ref still points at it');
});

test('a memo made in a module that did not run again renders the newest inner component', async () => {
  const inner = reactFile('Inner');
  const source = (label) => `
import { useState } from 'react';
export function Inner() {
  const [n, setN] = useState(0);
  return <button onClick={() => setN(n + 1)}>{'${label} ' + n}</button>;
}`;
  await inner.load(source('a'));
  const outer = reactFile('Outer');
  const { Memoized } = await outer.load(`import { memo } from 'react';\nimport { Inner } from ${JSON.stringify(inner.url)};\nexport const Memoized = memo(Inner);\n`);
  const container = render(h(Memoized));
  click(container.querySelector('button'));
  await inner.edit(source('b'));
  assert.equal(container.textContent, 'b 1');
});

test('lazy: the component it loaded refreshes, and the lazy wrapper of an edited module does not suspend again', async () => {
  const page = reactFile('Page');
  const source = (label) => `
import { useState } from 'react';
export default function Page() {
  const [n, setN] = useState(0);
  return <button onClick={() => setN(n + 1)}>{'${label} ' + n}</button>;
}`;
  await page.load(source('p1'));
  const app = reactFile('LazyApp');
  const appSource = (label) => `
import { lazy, Suspense } from 'react';
const LazyPage = lazy(() => import(${JSON.stringify(page.url)}));
export function App() { return <main><Suspense fallback={<i>loading</i>}><LazyPage /></Suspense>${label}</main>; }`;
  const { App } = await app.load(appSource('!'));
  const container = render(h(App));
  for (let i = 0; i < 200 && container.textContent.includes('loading'); i++) await act(() => new Promise((r) => setTimeout(r, 10)));
  click(container.querySelector('button'));
  assert.equal(container.textContent, 'p1 1!');

  await page.edit(source('p2'));
  assert.equal(container.textContent, 'p2 1!', 'the loaded page refreshed with its state');
  await app.edit(appSource('?'));
  assert.equal(container.textContent, 'p2 1?', 'no fallback, the page kept');
});

// ---------------------------------------------------------------------------
// Item 3: render errors, the overlay, error boundaries
// ---------------------------------------------------------------------------

class FakeOverlay extends window.HTMLElement {
  constructor(err) {
    super();
    this.err = err;
  }
  close() { this.remove(); }
}
window.customElements.define('vite-error-overlay', FakeOverlay);
globalThis.customElements = window.customElements;

test('a render error after an edit is reported and shown in the overlay, and the next good save recovers', async () => {
  const file = reactFile('Broken');
  const { Counter } = await file.load(counter('ok'));
  const container = render(h('section', null, h(Counter)));
  click(container.querySelector('button'));
  const logged = [];
  const error = console.error;
  console.error = (...args) => logged.push(args);
  try {
    await file.edit(counter('bad', "if (true) throw new Error('boom after an edit');"));
  } finally {
    console.error = error;
  }
  assert.ok(logged.some((args) => String(args[0] && args[0].message).includes('boom after an edit')), 'reported');
  const overlay = document.querySelector('vite-error-overlay');
  assert.ok(overlay, 'shown in the overlay');
  assert.match(overlay.err.message, /boom after an edit/);
  assert.equal(container.textContent, 'ok 1 15', 'the page as it was');

  overlay.close(); // what Vite does as the next update starts
  await file.edit(counter('fixed'));
  assert.equal(container.textContent, 'fixed 1 15', 'recovered, with its state');
  assert.equal(document.querySelector('vite-error-overlay'), null);
});

test('a component whose new hooks throw at the top of a root recovers on the next save', async () => {
  const file = reactFile('BrokenTop');
  const { Counter } = await file.load(counter('ok'));
  const container = render(h(Counter));
  const error = console.error;
  console.error = () => {};
  try {
    await file.edit(counter('bad', "useRef(); throw new Error('boom');"));
  } finally {
    console.error = error;
  }
  document.querySelector('vite-error-overlay').close();
  assert.equal(container.textContent, 'ok 0 10');
  await file.edit(counter('fixed', 'useRef();'));
  assert.equal(container.textContent, 'fixed 0 10');
});

test('an error no boundary took outside a refresh empties the tree, and the next save renders it again with its state', async () => {
  const kid = reactFile('Kid');
  const source = (body) => `export function Kid() { ${body} return <b>kid</b>; }`;
  const { Kid } = await kid.load(source("throw new Error('kid broke');"));
  function Host() {
    const [on, setOn] = React.useState(false);
    return h('div', null, h('button', { onClick: () => setOn(true) }), on ? h(Kid) : null);
  }
  const container = render(h(Host));
  assert.throws(() => click(container.querySelector('button')), /kid broke/);
  assert.equal(container.innerHTML, '', 'emptied, as React unmounts a root');
  await kid.edit(source(''));
  assert.equal(container.innerHTML, '<div><button></button><b>kid</b></div>', 'Host renders again, with the state it had, and a new Kid');
  assert.equal(document.body.innerHTML.match(/<b>kid<\/b>/g).length, 1, 'the instance whose mount threw is not rendered into the page');
  click(container.querySelector('button'));
  assert.equal(container.innerHTML, '<div><button></button><b>kid</b></div>');
});

test('a component whose own render throws outside a refresh renders again on the next save', async () => {
  const file = reactFile('Clicky');
  const source = (body) => `
import { useState } from 'react';
export function Clicky() {
  const [n, setN] = useState(0);
  ${body}
  return <button onClick={() => setN(n + 1)}>{'clicky ' + n}</button>;
}`;
  const { Clicky } = await file.load(source("if (n > 0) throw new Error('clicked');"));
  const container = render(h('section', null, h(Clicky)));
  assert.throws(() => click(container.querySelector('button')), /clicked/);
  await file.edit(source(''));
  assert.equal(container.textContent, 'clicky 1', 'the fix renders with the state the click set');
});

test('a first render that threw at the top of a root renders on the next save', async () => {
  const file = reactFile('Starter');
  const source = (body) => `export function Starter() { ${body} return <p>started</p>; }`;
  const { Starter } = await file.load(source("throw new Error('no start');"));
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  assert.throws(() => act(() => root.render(h(Starter))), /no start/);
  assert.equal(container.innerHTML, '');
  await file.edit(source(''));
  assert.equal(container.innerHTML, '<p>started</p>');
  act(() => root.unmount());
  assert.equal(container.innerHTML, '', 'the root holds what it rendered again');
});

test('each refresh is a devtools hmr:update record, as a native hot update is', async () => {
  const records = [];
  __setDevToolsHooks({ onRecord: (type, _subject, data) => { if (type === 'hmr:update') records.push(data); } });
  try {
    const file = reactFile('Recorded');
    const { Counter } = await file.load(counter('one'));
    const container = render(h('div', null, h(Counter), h(Counter)));
    click(container.querySelector('button'));
    await file.edit(counter('two'));
    assert.equal(records.length, 1);
    const [kept] = records;
    assert.deepEqual({ ...kept, ms: typeof kept.ms }, { kind: 'refresh', files: ['/src/Recorded.jsx'], components: ['Counter'], remounted: [], instances: 2, ms: 'number' });
    await file.edit(counter('three', 'useMemo(() => 1, []);'));
    assert.deepEqual(records[1].components, []);
    assert.deepEqual(records[1].remounted, ['Counter']);
    assert.equal(records[1].instances, 2);
    const error = console.error;
    console.error = () => {};
    try {
      await file.edit(counter('four', "useMemo(() => 1, []); throw new Error('recorded boom');"));
    } finally {
      console.error = error;
    }
    document.querySelector('vite-error-overlay')?.close();
    assert.deepEqual(records[2].failed, [{ component: '', message: 'recorded boom' }]);
  } finally {
    __setDevToolsHooks(null);
  }
});

test('an error boundary that caught an error from the edited component retries after the next save', async () => {
  const boundaries = reactFile('Boundary');
  await boundaries.load(`
import { Component } from 'react';
export class Boundary extends Component {
  constructor(props) { super(props); this.state = { failed: false }; }
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <em>fallback</em> : this.props.children; }
}`);
  const child = reactFile('Child');
  const source = (body) => `
import { useState } from 'react';
export function Child() {
  const [n, setN] = useState(0);
  ${body}
  return <button onClick={() => setN(n + 1)}>{'child ' + n}</button>;
}`;
  const { Child } = await child.load(source(''));
  const container = render(h(boundaries.exports.Boundary, null, h(Child)));
  const error = console.error;
  console.error = () => {};
  try {
    await child.edit(source("throw new Error('child broke');"));
    assert.equal(container.textContent, 'fallback', 'the boundary caught it');
    await child.edit(source(''));
    assert.equal(container.textContent, 'child 0', 'the boundary tried again, with the fixed child');

    // A boundary that caught an error outside a refresh (a click) retries too.
    await child.edit(source("if (n > 0) throw new Error('on click');"));
    click(container.querySelector('button'));
    assert.equal(container.textContent, 'fallback');
  } finally {
    console.error = error;
  }
  await child.edit(source(''));
  assert.equal(container.textContent, 'child 0');
});

test('a new version refreshes without an update call: a native file\'s boundary took the update', async () => {
  const file = reactFile('ViaNative');
  const { Counter } = await file.load(counter('before'));
  const container = render(h(Counter));
  click(container.querySelector('button'));
  // The module runs again because a native importer re-imported it; nothing calls update().
  await importVersion('ViaNative', counter('after'));
  await until(() => container.textContent === 'after 1 15');
  assert.equal(container.textContent, 'after 1 15');
});

test('an edit whose module throws as it runs: the next save that runs is checked as that edit\'s update', async () => {
  const hot = { data: {}, invalidated: null, invalidate(message) { this.invalidated = message; } };
  const first = await importVersion('Thrown', 'export function Thrown() { return <b>first</b>; }\n');
  // The module's own call, at its end (the rewrite's accept line).
  const take = refresh.accept(hot, 'src/Thrown.jsx', first.url);
  await until(() => hot.data.whatReactExports != null);
  // The next version threw as it ran: Vite calls the callback without a
  // module, and the run that threw never registered a callback of its own.
  take(undefined);
  const fixed = await importVersion('Thrown', "export const Names = { a: 1 };\nexport function Thrown() { return <b>fixed</b>; }\n");
  refresh.accept(hot, 'src/Thrown.jsx', fixed.url);
  await until(() => hot.invalidated !== null);
  assert.match(hot.invalidated, /it exports Names, which it did not/, 'compared with the last version that ran');
  refresh.performRefresh();
});

// ---------------------------------------------------------------------------
// The mixed plugin's hot updates
// ---------------------------------------------------------------------------

test('mixed mode: a React file takes same-kind edits as hot updates and invalidates importers when it becomes native', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'what-refresh-mixed-'));
  const file = path.join(root, 'src/Counter.jsx');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = (text) => fs.writeFileSync(file, text);
  write("import { useState } from 'react';\nexport function Counter() { const [n] = useState(0); return <b>{n}</b>; }\n");
  const plugin = mixedJsx();
  plugin.configResolved({ root, command: 'serve', isProduction: false, server: {} });
  const ctx = { resolve: async () => null, environment: null };
  const out = await plugin.transform.call(ctx, fs.readFileSync(file, 'utf8'), file, {});
  assert.match(out.code, /_refresh\.register\(Counter, "src\/Counter\.jsx Counter"\)/, 'the dev server adds Fast Refresh to a React file');
  const events = [];
  const server = {
    pluginContainer: { resolveId: ctx.resolve },
    moduleGraph: { invalidateAll: () => events.push('invalidate') },
    ws: { send: (message) => events.push(message) },
  };

  write("import { useState, useReducer } from 'react';\nexport function Counter() { const [n] = useState(0); useReducer((s) => s, 0); return <b>{n}</b>; }\n");
  assert.equal(await plugin.handleHotUpdate({ file, modules: [], server }), undefined);
  assert.deepEqual(events, [], 'no reload or invalidation');

  write("import { useState } from 'react';\nexport function Counter() { return <b>{</b>; }\n");
  assert.equal(await plugin.handleHotUpdate({ file, modules: [], server }), undefined, 'code that does not parse is left to the compile, which reports it');
  assert.deepEqual(events, [], 'no reload for a syntax error');

  write("export function Counter() { return <b>native now</b>; }\n");
  assert.deepEqual(await plugin.handleHotUpdate({ file, modules: [], server }), []);
  assert.deepEqual(events, ['invalidate', { type: 'full-reload' }], 'invalidate before reloading the page');

  const ssr = await plugin.transform.call(ctx, "import { useState } from 'react';\nexport function Counter() { return <b />; }\n", file, { ssr: true });
  assert.doesNotMatch(ssr.code, /_refresh/, 'a server transform has none');
});
