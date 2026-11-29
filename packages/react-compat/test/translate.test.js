// Translate mode (reactCompat({ translate: true }), MIXED.md "Translate
// mode"): the function components of a React file compile to native What
// components where they behave as React's, and the others stay on
// what-react, per component, with a coded diagnostic that says why. Each app
// here goes through the mixed plugin with translate on, then what-compiler,
// as Vite runs them (_helpers/mixed-app.mjs).
// Run: node --test packages/react-compat/test/translate.test.js
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { installDOM } from '../../../test-utils/dom.js';

const { window } = installDOM();
globalThis.__WHAT_DEV__ = true;

const { mixedApp } = await import('./_helpers/mixed-app.mjs');
const { mount, flushSync, h, getDiagnostics, clearDiagnostics } = await import('what-core');
const { createRoot } = await import('../src/dom.js');
const { createElement } = await import('../src/index.js');
const { analyzeModule, SVG_ATTR_NAMES, FOCUS_EVENTS } = await import('../src/translate.js');
const { FOCUS_PROPS } = await import('../src/translated.js');
const { SVG_ATTR_MAP } = await import('../src/runtime.js');
const babel = createRequire(createRequire(import.meta.url).resolve('what-compiler'))('@babel/core');
const pk = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const apps = [];
const roots = [];
after(() => {
  for (const root of roots) root.unmount();
  for (const app of apps) app.dispose();
});
const translateApp = async (files, options = {}) => {
  const app = await mixedApp(files, { ...options, plugin: { translate: true, ...options.plugin } });
  apps.push(app);
  return app;
};
const settle = async () => { flushSync(); await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
function container() {
  const el = document.createElement('div');
  document.body.appendChild(el);
  return el;
}
// Mounted as a React app mounts it: a React root renders the component.
async function renderReact(C, props = null) {
  const el = container();
  const root = createRoot(el);
  roots.push(root);
  root.render(createElement(C, props));
  await settle();
  return el;
}
const isTranslated = (C) => C._whatNative === C;

// What translate mode decides for `code`, by component name.
function verdicts(code) {
  const ast = babel.parseSync(code, { filename: 'App.jsx', configFile: false, babelrc: false, sourceType: 'module', parserOpts: { plugins: ['jsx'] } });
  let out = null;
  babel.traverse(ast, { Program(p) { out = analyzeModule(babel, p, code); p.stop(); } });
  return out;
}

test('React state, derived values, branches, lists and props run as native components', async () => {
  const app = await translateApp({ 'src/App.jsx': `
import { useState } from 'react';
const Btn = ({ go, children }) => <button className="go" onClick={go}>{children}</button>;
export function Counter() {
  const [count, setCount] = useState(1);
  const total = count * 2;
  return <div><Btn go={() => setCount(count + 1)}>+</Btn><p className="out">{count}:{total}</p></div>;
}
export function Gate() {
  const [n, setN] = useState(0);
  if (n === 0) return <div><Btn go={() => setN((c) => c + 1)}>+</Btn><p className="out">empty</p></div>;
  return <div><Btn go={() => setN((c) => c + 1)}>+</Btn><p className="out">has {n}</p></div>;
}
function Row({ todo }) { return <li>{todo.done ? 'done' : 'todo'}</li>; }
export function Todos() {
  const [todos, setTodos] = useState([{ id: 1, done: false }, { id: 2, done: true }]);
  const { length } = todos;
  return <div><Btn go={() => setTodos((ts) => ts.map((t) => ({ ...t, done: !t.done })))}>flip</Btn>
    <ul className="out">{todos.map((todo) => <Row key={todo.id} todo={todo} />)}</ul><i>{length}</i></div>;
}
` });
  const { Counter, Gate, Todos } = await app.load('src/App.jsx');
  for (const C of [Counter, Gate, Todos]) assert.ok(isTranslated(C), `${C.name} is translated`);
  assert.doesNotMatch(app.code('src/App.jsx'), /what-react: react source/, 'what-compiler compiles the file');

  const c = await renderReact(Counter);
  assert.equal(c.querySelector('.out').textContent, '1:2');
  click(c.querySelector('.go')); await settle();
  assert.equal(c.querySelector('.out').textContent, '2:4');

  const g = await renderReact(Gate);
  assert.equal(g.querySelector('.out').textContent, 'empty');
  click(g.querySelector('.go')); await settle();
  assert.equal(g.querySelector('.out').textContent, 'has 1');
  click(g.querySelector('.go')); await settle();
  assert.equal(g.querySelector('.out').textContent, 'has 2');

  const t = await renderReact(Todos);
  const first = t.querySelector('li');
  assert.equal(t.querySelector('.out').textContent, 'tododone');
  click(t.querySelector('.go')); await settle();
  assert.equal(t.querySelector('.out').textContent, 'donetodo');
  assert.equal(t.querySelector('li'), first, 'the keyed row kept its node');
  assert.equal(t.querySelector('i').textContent, '2');
});

test('a setter keeps React\'s semantics: the render\'s value, updaters in order, Object.is', async () => {
  const app = await translateApp({ 'src/App.jsx': `
import { useState, useEffect } from 'react';
export const log = [];
export function Twice() {
  const [count, setCount] = useState(0);
  const [other, setOther] = useState(0);
  useEffect(() => { log.push('count ' + count); }, [count]);
  return <div>
    <button className="value" onClick={() => { setCount(count + 1); setCount(count + 1); }}>v</button>
    <button className="updater" onClick={() => { setCount((c) => c + 1); setCount((c) => c + 1); }}>u</button>
    <button className="same" onClick={() => setCount(count)}>s</button>
    <button className="read" onClick={() => { setOther(count + 10); setCount(100); setOther((o) => o + count); }}>r</button>
    <p className="out">{count}/{other}</p>
  </div>;
}
` });
  const { Twice, log } = await app.load('src/App.jsx');
  assert.ok(isTranslated(Twice));
  const el = await renderReact(Twice);
  const out = () => el.querySelector('.out').textContent;
  assert.deepEqual(log, ['count 0']);
  click(el.querySelector('.value')); await settle();
  assert.equal(out(), '1/0', 'two setCount(count + 1) add one, as in React');
  click(el.querySelector('.updater')); await settle();
  assert.equal(out(), '3/0', 'two updaters add two');
  click(el.querySelector('.same')); await settle();
  assert.deepEqual(log, ['count 0', 'count 1', 'count 3'], 'the same value is no change: the effect does not run');
  click(el.querySelector('.read')); await settle();
  assert.equal(out(), '100/16', 'the handler reads the render\'s count after setting it');
});

test('a function React calls later sees the values of the render it came from', async () => {
  const app = await translateApp({ 'src/App.jsx': `
import { useState, useEffect } from 'react';
export const seen = [];
export function Later() {
  const [count, setCount] = useState(0);
  const report = () => { setTimeout(() => seen.push('timeout ' + count), 5); };
  const save = async () => { await Promise.resolve(); seen.push('after await ' + count); };
  useEffect(() => {
    let ticks = 0;
    const id = setInterval(() => { if (++ticks <= 3) setCount(count + 1); }, 2);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    seen.push('run ' + count);
    return () => seen.push('cleanup ' + count);
  }, [count]);
  return <div>
    <button className="report" onClick={() => { report(); setCount((c) => c + 5); }}>r</button>
    <button className="save" onClick={() => { save(); setCount((c) => c + 1); }}>s</button>
    <p className="out">{count}</p>
  </div>;
}
` });
  const { Later, seen } = await app.load('src/App.jsx');
  assert.ok(isTranslated(Later));
  const el = await renderReact(Later);
  await wait(30); await settle();
  // React's interval closes over the first render: count stays 1.
  assert.equal(el.querySelector('.out').textContent, '1');
  assert.deepEqual(seen, ['run 0', 'cleanup 0', 'run 1']);
  seen.length = 0;
  click(el.querySelector('.report')); await settle();
  await wait(20); await settle();
  assert.ok(seen.includes('timeout 1'), `the timeout reads the click's value: ${seen}`);
  assert.ok(seen.includes('cleanup 1') && seen.includes('run 6'), `each cleanup sees its run: ${seen}`);
  seen.length = 0;
  click(el.querySelector('.save')); await settle();
  await wait(5); await settle();
  assert.ok(seen.includes('after await 6'), `the continuation reads the click's value: ${seen}`);
});

test('useEffect, useLayoutEffect, useMemo and useCallback keep React\'s deps', async () => {
  const app = await translateApp({ 'src/App.jsx': `
import { useState, useEffect, useLayoutEffect, useMemo, useCallback } from 'react';
export const log = [];
export function Deps() {
  const [count, setCount] = useState(0);
  const [note, setNote] = useState('a');
  const big = count > 2;
  useEffect(() => { log.push('big ' + big + ' ' + note); }, [big]);
  useLayoutEffect(() => { log.push('layout ' + count); });
  const label = useMemo(() => note + count, [count]);
  const first = useCallback(() => note + ':' + count, []);
  const latest = useCallback(() => note + ':' + count, [note, count]);
  return <div>
    <button className="inc" onClick={() => setCount((c) => c + 1)}>+</button>
    <button className="note" onClick={() => setNote((n) => n + 'b')}>n</button>
    <p className="out">{label}|{first()}|{latest()}</p>
  </div>;
}
` });
  const { Deps, log } = await app.load('src/App.jsx');
  assert.ok(isTranslated(Deps));
  const el = await renderReact(Deps);
  const out = () => el.querySelector('.out').textContent;
  assert.equal(out(), 'a0|a:0|a:0');
  assert.deepEqual(log, ['big false a', 'layout 0']);
  log.length = 0;
  click(el.querySelector('.inc')); await settle();
  click(el.querySelector('.inc')); await settle();
  assert.deepEqual(log, ['layout 1', 'layout 2'], 'the effect waits for its dep to change');
  click(el.querySelector('.inc')); await settle();
  assert.deepEqual(log, ['layout 1', 'layout 2', 'big true a', 'layout 3']);
  click(el.querySelector('.note')); await settle();
  // The memo keeps `note` of its last run until `count` changes; the
  // callback with [] keeps the first render's values.
  assert.equal(out(), 'a3|a:0|ab:3');
});

// MIXED.md "What is not the same as React": a translated parent makes an
// object it writes in its JSX again when a value it reads changes, and a
// function once, where React makes new ones on each render of the parent.
test('a dep a parent writes inline changes with the values it reads; a parent on what-react makes a new object each render', async () => {
  const app = await translateApp({ 'src/App.jsx': `import { useState, useEffect } from 'react';
export const log = [];
export function Child({ options, onPick }) {
  useEffect(() => { log.push('options ' + options.size); }, [options]);
  useEffect(() => { log.push('pick'); }, [onPick]);
  return <b className="size">{options.size}</b>;
}
export function Parent() {
  const [n, setN] = useState(1);
  const [other, setOther] = useState(0);
  return <div>
    <button className="n" onClick={() => setN(n + 1)}>n</button>
    <button className="other" onClick={() => setOther(other + 1)}>{other}</button>
    <Child options={{ size: n }} onPick={() => n} />
  </div>;
}
export function ReactParent() {
  const [other, setOther] = useState(0);
  if (other < 0) log.push('never');
  return <div><button className="react-other" onClick={() => setOther(other + 1)}>{other}</button><Child options={{ size: 7 }} onPick={() => 7} /></div>;
}
` });
  const { Parent, ReactParent, Child, log } = await app.load('src/App.jsx');
  assert.ok(isTranslated(Parent) && isTranslated(Child) && !isTranslated(ReactParent));
  const el = await renderReact(Parent);
  assert.deepEqual(log.splice(0), ['options 1', 'pick']);
  click(el.querySelector('.other')); await settle();
  assert.deepEqual(log.splice(0), [], 'another state of the parent makes neither again');
  click(el.querySelector('.n')); await settle();
  assert.deepEqual(log.splice(0), ['options 2'], 'the object is made again with the value it reads, and the function is the one it was');
  assert.equal(el.querySelector('.size').textContent, '2');
  const fromReact = await renderReact(ReactParent);
  assert.deepEqual(log.splice(0), ['options 7', 'pick']);
  click(fromReact.querySelector('.react-other')); await settle();
  assert.deepEqual(log.splice(0), ['options 7'], 'a React render hands a new object, as React does, and a function that calls the latest');
});

test('a custom hook of the file translates with the components that call it', async () => {
  const app = await translateApp({ 'src/App.jsx': `
import { useState, useMemo, useCallback, useEffect } from 'react';
function useToggle(initial = false) {
  const [on, setOn] = useState(initial);
  const toggle = useCallback(() => setOn((v) => !v), []);
  return [on, toggle];
}
function useDouble(v) { return useMemo(() => v * 2, [v]); }
function useTitle({ title, count }) {
  const text = title + ' (' + count + ')';
  useEffect(() => { document.title = text; }, [text]);
  return text;
}
export function Panel({ title }) {
  const [open, toggle] = useToggle(true);
  const [n, setN] = useState(1);
  const d = useDouble(n);
  const text = useTitle({ title, count: n });
  return <div>
    <button className="toggle" onClick={toggle}>t</button>
    <button className="inc" onClick={() => setN(n + 1)}>+</button>
    {open ? <p className="out">{d} {text}</p> : <p className="out">closed</p>}
  </div>;
}
` });
  const { Panel } = await app.load('src/App.jsx');
  assert.ok(isTranslated(Panel));
  assert.match(app.code('src/App.jsx'), /function _useToggle/, 'the hook has a translated copy');
  const el = await renderReact(Panel, { title: 'T' });
  const out = () => el.querySelector('.out').textContent;
  assert.equal(out(), '2 T (1)');
  click(el.querySelector('.inc')); await settle();
  assert.equal(out(), '4 T (2)');
  assert.equal(document.title, 'T (2)');
  click(el.querySelector('.toggle')); await settle();
  assert.equal(out(), 'closed');
  click(el.querySelector('.toggle')); await settle();
  assert.equal(out(), '4 T (2)');
});

test('React context reaches translated components from React providers, and React components from translated ones', async () => {
  const app = await translateApp({ 'src/App.jsx': `
import { useState, useContext, createContext } from 'react';
import { PackageProvider, PackageContext, PackageReader } from 'ctx-kit';
export const Theme = createContext('light');
function Label() { const theme = useContext(Theme); return <b className="label">{theme}</b>; }
function Kept() { const theme = useContext(Theme); const shown = []; shown.push(theme); return <i className="kept">{shown}</i>; }
function ThemeRoot({ children }) {
  const [theme, setTheme] = useState('light');
  return <Theme.Provider value={theme}><button className="flip" onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}>f</button>{children}</Theme.Provider>;
}
function FromPackage() { const v = useContext(PackageContext); return <u className="pkg">{v}</u>; }
export function App() {
  return <ThemeRoot><Label /><Kept /><PackageProvider value="p1"><FromPackage /><PackageReader /></PackageProvider></ThemeRoot>;
}
` }, { packages: { 'ctx-kit': `
import { createElement as h, createContext, useContext } from 'react';
export const PackageContext = createContext('none');
export function PackageProvider({ value, children }) { return h(PackageContext.Provider, { value }, children); }
export function PackageReader() { return h('s', { className: 'reader' }, useContext(PackageContext)); }
` } });
  const mod = await app.load('src/App.jsx');
  assert.ok(isTranslated(mod.App));
  const el = await renderReact(mod.App);
  const text = (sel) => el.querySelector(sel).textContent;
  assert.equal(text('.label'), 'light');
  assert.equal(text('.kept'), 'light');
  assert.equal(text('.pkg'), 'p1', 'a translated component reads a React package\'s context');
  assert.equal(text('.reader'), 'p1');
  const label = el.querySelector('.label');
  click(el.querySelector('.flip')); await settle();
  assert.equal(text('.label'), 'dark', 'the translated reader follows the provider');
  assert.equal(text('.kept'), 'dark', 'the React reader renders again');
  assert.equal(el.querySelector('.label'), label, 'and the translated reader kept its node');
});

test('a component that cannot be shown to behave the same stays React, per component, and development says why', async () => {
  const cases = {
    UsesStore: ['useSyncExternalStore', 'import { useSyncExternalStore } from \'react\';\nexport function UsesStore() { const v = useSyncExternalStore(() => () => {}, () => 1); return <p>{v}</p>; }'],
    Pushes: ['shown.push', 'export function Pushes({ items }) { const shown = []; for (const i of items) shown.push(i); return <p>{shown}</p>; }'],
    Logs: ['console.log', 'export function Logs({ a }) { console.log(a); return <p>{a}</p>; }'],
    Reassigns: ['assigns its local `label` again', 'export function Reassigns({ a }) { let label = a; if (!a) label = \'none\'; return <p>{label}</p>; }'],
    SetsInRender: ['sets state while it renders', 'import { useState } from \'react\';\nexport function SetsInRender({ a }) { const [b, setB] = useState(a); if (a !== b) setB(a); return <p>{b}</p>; }'],
    ReadsRef: ['`ref.current` while it renders', 'import { useRef } from \'react\';\nexport function ReadsRef() { const ref = useRef(1); return <p>{ref.current}</p>; }'],
    TagValue: ['a tag held in a value', 'export function TagValue({ icon: Icon }) { return <p><Icon /></p>; }'],
    Forwarded: ['forwardRef', 'import { forwardRef } from \'react\';\nexport const Forwarded = forwardRef(function Forwarded(props, ref) { return <input ref={ref} />; });'],
    Compared: ['comparison function', 'import { memo } from \'react\';\nexport const Compared = memo(function Compared({ a }) { return <p>{a}</p>; }, () => true);'],
    Stale: ['hands on `onKey`, which reads `count`', 'import { useState, useEffect } from \'react\';\nexport function Stale() { const [count, setCount] = useState(0); const onKey = () => setCount(count + 1); useEffect(() => { window.addEventListener(\'keydown\', onKey); return () => window.removeEventListener(\'keydown\', onKey); }, []); return <p>{count}</p>; }'],
    PackageHook: ['useForm()', 'import { useForm } from \'form-kit\';\nexport function PackageHook() { const f = useForm(); return <p>{f}</p>; }'],
    ThisUser: ['`this`', 'export function ThisUser() { return <p>{this.x}</p>; }'],
    Portal: ['React\'s `createPortal()`', 'import { createPortal } from \'react-dom\';\nexport function Portal({ to }) { return <div>{createPortal(<b />, to)}</div>; }'],
    Transition: ['React\'s `startTransition()`', 'import { useState, startTransition } from \'react\';\nexport function Transition() { const [q, setQ] = useState(\'\'); return <input value={q} onChange={(e) => startTransition(() => setQ(e.target.value))} />; }'],
    Switches: ['two `<input>` elements', 'import { useState } from \'react\';\nexport function Switches() { const [on] = useState(true); return <p>{on ? <input value="a" onChange={() => {}} /> : <input />}</p>; }'],
  };
  for (const [name, [why, code]] of Object.entries(cases)) {
    const v = verdicts(code).get(name);
    assert.ok(v, `${name} is a component`);
    assert.equal(v.ok, false, `${name} stays React`);
    assert.ok(v.why.includes(why), `${name}: "${v.why}" names ${why}`);
  }

  clearDiagnostics();
  const app = await translateApp({ 'src/Mixed.jsx': `import { useState } from 'react';
export function Native({ step }) {
  const [n, setN] = useState(0);
  return <button className="native" onClick={() => setN(n + step)}>{n}<Kept label={n} /></button>;
}
export function Kept({ label }) {
  const parts = [];
  parts.push('kept ' + label);
  const [clicks, setClicks] = useState(0);
  return <span className="kept" onClick={(e) => { e.stopPropagation(); setClicks(clicks + 1); }}>{parts}:{clicks}</span>;
}
` });
  const mod = await app.load('src/Mixed.jsx');
  assert.ok(isTranslated(mod.Native));
  assert.ok(!isTranslated(mod.Kept), 'Kept stays a React component');
  const records = getDiagnostics().events.filter((e) => e.code === 'ERR_NOT_TRANSLATED');
  assert.equal(records.length, 1);
  assert.equal(records[0].data.component, 'Kept');
  assert.match(records[0].data.reason, /parts\.push/);
  assert.equal(records[0].loc, 'src/Mixed.jsx:8:3', 'the construct that keeps it');

  // The kept component inside the translated one, by React's rules, its state kept.
  const el = await renderReact(mod.Native, { step: 1 });
  const kept = () => el.querySelector('.kept');
  click(kept()); await settle();
  click(kept()); await settle();
  assert.equal(kept().textContent, 'kept 0:2');
  click(el.querySelector('.native')); await settle();
  assert.equal(kept().textContent, 'kept 1:2', 'a new prop renders the React component again, with its state');
});

test('a component whose markup what-compiler refuses stays React, and renders as React renders it', async () => {
  clearDiagnostics();
  const app = await translateApp({ 'src/Markup.jsx': `import { useState } from 'react';
export function Pixel() { return <img className="px" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="" />; }
export function Grid({ rows }) { return <table><tr><td className="cell">{rows}</td></tr></table>; }
export function Fine({ n }) { const [m] = useState(n); return <b className="fine">{m}<Grid rows={m} /></b>; }
` });
  const { Pixel, Grid, Fine } = await app.load('src/Markup.jsx');
  assert.ok(!isTranslated(Pixel));
  assert.ok(!isTranslated(Grid));
  assert.ok(isTranslated(Fine), 'the rest of the file is translated');
  const reasons = Object.fromEntries(getDiagnostics().events.filter((e) => e.code === 'ERR_NOT_TRANSLATED').map((e) => [e.data.component, e]));
  assert.match(reasons.Pixel.data.reason, /what-compiler does not compile its JSX as React renders it \(ERR_UNSAFE_STATIC_MARKUP/);
  assert.match(reasons.Grid.data.reason, /ERR_INVALID_HTML_NESTING/);
  assert.equal(reasons.Grid.loc, 'src/Markup.jsx:3:48', 'the <tr> what-compiler stopped at');
  const el = await renderReact(Fine, { n: 3 });
  assert.equal(el.querySelector('table > tr > td.cell').textContent, '3', 'React builds the <tr> where it was written');
  const px = await renderReact(Pixel);
  assert.match(px.querySelector('img').getAttribute('src'), /^data:image\/gif/);
});

test('a translated component\'s host elements keep React\'s DOM rules', async () => {
  const app = await translateApp({ 'src/App.jsx': `import { useState, useCallback } from 'react';
export const log = [];
export function Dom({ onOuter }) {
  const [shown, setShown] = useState(true);
  const ref = useCallback((el) => { log.push('attach ' + el.tagName); return () => log.push('cleanup'); }, []);
  return <div className="dom" onFocus={(e) => log.push('focus ' + e.type + ' ' + e.target.id)} onBlur={(e) => log.push('blur ' + e.type)}>
    <input id="field" />
    <button id="outer" onClick={onOuter}>o</button>
    <button id="hide" onClick={() => setShown(false)}>h</button>
    {shown && <b ref={ref}>ref</b>}
    <svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" strokeWidth={2} fillOpacity={0.5} /></svg>
  </div>;
}
` });
  const { Dom, log } = await app.load('src/App.jsx');
  assert.ok(isTranslated(Dom));
  let handed = null;
  const el = await renderReact(Dom, { onOuter: (e) => { handed = e; } });
  assert.deepEqual(log, ['attach B']);
  el.querySelector('#field').focus(); await settle();
  el.querySelector('#field').blur(); await settle();
  assert.deepEqual(log.slice(1), ['focus focus field', 'blur blur'], 'onFocus and onBlur bubble, with React\'s types');
  click(el.querySelector('#outer')); await settle();
  assert.equal(typeof handed.isPropagationStopped, 'function', 'a handler handed in gets React\'s event methods');
  assert.equal(handed.isPropagationStopped(), false);
  assert.equal(handed.nativeEvent, handed);
  click(el.querySelector('#hide')); await settle();
  assert.deepEqual(log.slice(3), ['cleanup'], 'a callback ref\'s cleanup runs when the element goes, as in React 19');
  const circle = el.querySelector('circle');
  assert.deepEqual([circle.getAttribute('stroke-width'), circle.getAttribute('fill-opacity')], ['2', '0.5']);
});

test('translate mode renames the SVG props what-react writes, and no others', () => {
  assert.deepEqual(SVG_ATTR_NAMES, SVG_ATTR_MAP);
  assert.deepEqual(FOCUS_EVENTS, FOCUS_PROPS);
});

// A wrapper that forwards its props to an element (`<div {...props} />`, an
// icon that spreads them on <svg>) hands the element the same rules.
const spreadSource = `import { useState, useCallback } from 'react';
export const log = [];
function Box({ tone, ...rest }) { return <div className={'box ' + tone} {...rest} />; }
function Wrap(props) { return <div {...props} />; }
function Field({ label, ...rest }) { return <label>{label}<input {...rest} /></label>; }
function Icon(props) { return <svg viewBox="0 0 4 4"><circle cx={2} cy={2} r={1} {...props} /></svg>; }
function Titled(props) { return <p {...props} title="own" />; }
export function App({ onOuter }) {
  const [n, setN] = useState(20);
  const [shown, setShown] = useState(true);
  const ref = useCallback((el) => { log.push('attach ' + el.tagName); return () => log.push('cleanup'); }, []);
  return <section>
    <button id="sp-grow" onClick={() => setN(n + 1)}>+</button>
    <button id="sp-hide" onClick={() => setShown(false)}>h</button>
    <Box id="sp-box" tone="plain" style={{ width: n, height: 3, opacity: 0.5, flexGrow: 2 }} />
    <Wrap id="sp-wrap" onFocus={(e) => log.push('focus ' + e.type + ' ' + e.target.id)} onBlur={(e) => log.push('blur ' + e.type)} onClick={onOuter}><input id="sp-inner" /></Wrap>
    {shown && <Field id="sp-field" label="L" ref={ref} />}
    <Icon id="sp-icon" strokeWidth={n + 1} fillOpacity={0.5} />
    <Titled id="sp-titled" title="theirs" style={{ margin: n }}>t</Titled>
  </section>;
}
`;

test('the props a spread hands a host element follow React\'s rules, as props written on the tag do', async () => {
  const app = await translateApp({ 'src/App.jsx': spreadSource });
  const { App, log } = await app.load('src/App.jsx');
  assert.ok(isTranslated(App));
  let handed = null;
  const el = await renderReact(App, { onOuter: (e) => { handed = e; } });
  const box = el.querySelector('#sp-box');
  assert.equal(box.className, 'box plain');
  assert.deepEqual([box.style.width, box.style.height, box.style.opacity, box.style.flexGrow], ['20px', '3px', '0.5', '2'], 'style numbers are pixels');
  const circle = el.querySelector('circle');
  assert.deepEqual([...circle.attributes].map((a) => a.name), ['cx', 'cy', 'r', 'id', 'stroke-width', 'fill-opacity'], 'SVG names');
  assert.equal(circle.getAttribute('stroke-width'), '21');
  const titled = el.querySelector('#sp-titled');
  assert.deepEqual([titled.title, titled.style.margin, titled.textContent], ['own', '20px', 't'], 'a later attribute wins, and the children are placed');

  el.querySelector('#sp-inner').focus(); await settle();
  el.querySelector('#sp-inner').blur(); await settle();
  assert.deepEqual(log, ['attach INPUT', 'focus focus sp-inner', 'blur blur'], 'onFocus and onBlur bubble from the children, with React\'s types');
  click(el.querySelector('#sp-inner')); await settle();
  assert.equal(typeof handed?.isPropagationStopped, 'function', 'a handler gets React\'s event methods');
  assert.equal(handed.nativeEvent, handed);

  click(el.querySelector('#sp-grow')); await settle();
  assert.equal(el.querySelector('#sp-box'), box);
  assert.equal(box.style.width, '21px', 'a live style stays live');
  assert.equal(circle.getAttribute('stroke-width'), '22');
  assert.equal(titled.style.margin, '21px');

  click(el.querySelector('#sp-hide')); await settle();
  assert.deepEqual(log.slice(3), ['cleanup'], 'a ref through a spread is kept as React 19 keeps it');
});

test('the server writes a spread\'s props by React\'s rules too, and hydration adopts them', async () => {
  const ssr = await translateApp({ 'src/App.jsx': spreadSource }, { compile: { generate: 'ssr' } });
  const client = await translateApp({ 'src/App.jsx': spreadSource }, { compile: { hydratable: true } });
  const server = await import(path.join(pk, 'server/src/index.js'));
  const { hydrate } = await import(path.join(pk, 'core/src/render.js'));
  const { App } = await ssr.load('src/App.jsx');
  const html = server.renderToHydratableString(h(App, {}));
  assert.match(html, /<div[^>]* style="width:20px;height:3px;opacity:0\.5;flex-grow:2"/);
  assert.match(html, /<circle cx="2" cy="2" r="1" id="sp-icon" stroke-width="21" fill-opacity="0\.5"/);
  assert.match(html, /<p[^>]* id="sp-titled" title="own" style="margin:20px">t<\/p>/);
  assert.doesNotMatch(html, /onfocus|focusin/i);
  const host = container();
  // The client render above holds the same ids: found by attribute, in this host.
  const at = (id) => host.querySelector(`[id="${id}"]`);
  host.innerHTML = html;
  const box = at('sp-box');
  assert.ok(box !== null);
  const { App: Hydrated, log } = await client.load('src/App.jsx');
  clearDiagnostics();
  hydrate(h(Hydrated, {}), host);
  await settle();
  assert.equal(at('sp-box'), box, 'the server\'s node is adopted');
  assert.deepEqual(getDiagnostics().events.filter((e) => e.code === 'ERR_HYDRATION_MISMATCH'), []);
  click(at('sp-grow')); await settle();
  assert.equal(box.style.width, '21px');
  at('sp-inner').focus(); await settle();
  assert.deepEqual(log.filter((l) => l.startsWith('focus')), ['focus focus sp-inner']);
});

test('errors of a translated component inside a React tree reach React\'s error boundary', async () => {
  const app = await translateApp({ 'src/App.jsx': `import { useState, useEffect, useReducer } from 'react';
import { Boundary } from 'kit';
function EffectBomb({ armed }) { useEffect(() => { if (armed) throw new Error('effect'); }, [armed]); return <i>effect ok</i>; }
function ReducerBomb() { const [n, dispatch] = useReducer((s, a) => { if (a === 'boom') throw new Error('reducer'); return s + 1; }, 0); return <button className="reduce" onClick={() => dispatch('boom')}>{n}</button>; }
export function App() {
  const [armed, setArmed] = useState(false);
  return <div><button className="arm" onClick={() => setArmed(true)}>a</button>
    <Boundary name="effects"><EffectBomb armed={armed} /></Boundary><Boundary name="reducers"><ReducerBomb /></Boundary></div>;
}
` }, { packages: { kit: `import { Component, createElement as h } from 'react';
export class Boundary extends Component {
  constructor(p) { super(p); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  render() { return this.state.error ? h('em', { className: 'caught-' + this.props.name }, this.state.error.message) : this.props.children; }
}` } });
  const { App } = await app.load('src/App.jsx');
  assert.ok(isTranslated(App));
  const el = await renderReact(App);
  click(el.querySelector('.arm')); await settle(); await settle();
  assert.equal(el.querySelector('.caught-effects')?.textContent, 'effect');
  click(el.querySelector('.reduce')); await settle(); await settle();
  assert.equal(el.querySelector('.caught-reducers')?.textContent, 'reducer');
});

test('React\'s flushSync shows a native component\'s new props before it returns', async () => {
  const app = await translateApp({ 'src/App.jsx': `import { useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
function Out({ id, children }) { return <output id={id}>{children}</output>; }
export function App() {
  useSyncExternalStore(() => () => {}, () => 0);
  const [count, setCount] = useState(5);
  const [seen, setSeen] = useState('');
  return <div><button onClick={() => { flushSync(() => setCount((c) => c + 1)); setSeen(document.querySelector('#count').textContent); }}>go</button>
    <Out id="count">{count}</Out><Out id="seen">{seen}</Out></div>;
}
` });
  const { App } = await app.load('src/App.jsx');
  assert.ok(!isTranslated(App), 'App stays React (useSyncExternalStore); Out is native');
  const el = await renderReact(App);
  click(el.querySelector('button')); await settle();
  assert.equal(el.querySelector('#seen').textContent, '6');
});

test('a React component of the file renders translated ones natively, which keep their state', async () => {
  const app = await translateApp({ 'src/App.jsx': `import { useState } from 'react';
export const runs = { Child: 0 };
export function Child({ label }) {
  const [n, setN] = useState(() => { runs.Child++; return 0; });
  return <button className="child" onClick={() => setN(n + 1)}>{label}:{n}</button>;
}
export function Parent() {
  const [tick, setTick] = useState(0);
  const items = [];
  items.push(tick);
  return <div><i className="tick" onClick={() => setTick(tick + 1)}>{items}</i><Child label={'t' + tick} /></div>;
}
` });
  const { Parent, Child, runs } = await app.load('src/App.jsx');
  assert.ok(isTranslated(Child));
  assert.ok(!isTranslated(Parent));
  const el = await renderReact(Parent);
  click(el.querySelector('.child')); await settle();
  assert.equal(el.querySelector('.child').textContent, 't0:1');
  const button = el.querySelector('.child');
  click(el.querySelector('.tick')); await settle();
  click(el.querySelector('.tick')); await settle();
  assert.equal(el.querySelector('.child').textContent, 't2:1', 'the React parent renders again; the native child takes the prop in place');
  assert.equal(el.querySelector('.child'), button);
  assert.equal(runs.Child, 1, 'the translated component mounted once');
});

test('another file sees a translated component as native and a kept one as React', async () => {
  const app = await translateApp({
    'src/parts.jsx': `import { useState, useSyncExternalStore } from 'react';
export function Fast({ label }) { const [n, setN] = useState(0); return <b className="fast" onClick={() => setN(n + 1)}>{label}{n}</b>; }
export function Slow() { const v = useSyncExternalStore(() => () => {}, () => 's'); return <i className="slow">{v}</i>; }
`,
    'src/Page.jsx': `import { signal } from 'what-framework';
import { Fast, Slow } from './parts.jsx';
export const label = signal('a');
export function Page() { return <main><Fast label={label()} /><Slow /></main>; }
`,
  });
  assert.equal(app.kinds['src/Page.jsx'], 'native');
  const code = app.code('src/Page.jsx');
  assert.doesNotMatch(code, /createElement\(Fast/, 'Fast is a native tag');
  assert.match(code, /createElement\(Slow/, 'Slow is a React island');
  const { Page, label } = await app.load('src/Page.jsx');
  const el = container();
  mount(h(Page, {}), el); await settle();
  assert.equal(el.querySelector('.fast').textContent, 'a0');
  assert.equal(el.querySelector('.slow').textContent, 's');
  const fast = el.querySelector('.fast');
  click(fast); await settle();
  label('b'); await settle();
  assert.equal(el.querySelector('.fast').textContent, 'b1');
  assert.equal(el.querySelector('.fast'), fast);
});

test('React\'s style numbers are pixels, and props keep defaults, rest and children live', async () => {
  const app = await translateApp({ 'src/App.jsx': `import { useState } from 'react';
function Box({ size = 10, tone = 'plain', children, ...rest }) {
  return <div className={'box ' + tone} style={{ width: size, flexGrow: 2, opacity: 0.5, margin: 0 }} {...rest}>{children}</div>;
}
export function App() {
  const [big, setBig] = useState(false);
  return <section><button className="grow" onClick={() => setBig(!big)}>g</button>
    <Box size={big ? 40 : undefined} data-big={String(big)}><span className="inner">{big ? 'big' : 'small'}</span></Box></section>;
}
` });
  const { App } = await app.load('src/App.jsx');
  assert.ok(isTranslated(App));
  const el = await renderReact(App);
  const box = el.querySelector('.box');
  assert.deepEqual([box.style.width, box.style.flexGrow, box.style.opacity, box.style.margin], ['10px', '2', '0.5', '0px']);
  assert.equal(box.getAttribute('data-big'), 'false');
  click(el.querySelector('.grow')); await settle();
  assert.equal(el.querySelector('.box'), box);
  assert.equal(box.style.width, '40px');
  assert.equal(box.getAttribute('data-big'), 'true');
  assert.equal(el.querySelector('.inner').textContent, 'big');
});

test('a translated component renders on the server and hydrates as a native component', async () => {
  const source = { 'src/App.jsx': `import { useState, useEffect } from 'react';
export const log = [];
export function App({ start }) {
  const [n, setN] = useState(start);
  useEffect(() => { log.push('effect ' + n); }, [n]);
  return <main><button className="inc" onClick={() => setN(n + 1)}>+</button><p className="out">{n * 10}</p></main>;
}
` };
  const ssr = await translateApp(source, { compile: { generate: 'ssr' } });
  const client = await translateApp(source, { compile: { hydratable: true } });
  const server = await import(path.join(pk, 'server/src/index.js'));
  const { hydrate } = await import(path.join(pk, 'core/src/render.js'));
  const ssrMod = await ssr.load('src/App.jsx');
  const html = server.renderToHydratableString(h(ssrMod.App, { start: 2 }));
  assert.match(html, /<p class="out"><!--\$-->20<!--\/\$--><\/p>/);
  assert.deepEqual(ssrMod.log, [], 'no effect on the server');
  const host = container();
  host.innerHTML = html;
  const p = host.querySelector('.out');
  const clientMod = await client.load('src/App.jsx');
  clearDiagnostics();
  hydrate(h(clientMod.App, { start: 2 }), host);
  await settle();
  assert.equal(host.querySelector('.out'), p, 'the server\'s node is adopted');
  assert.deepEqual(getDiagnostics().events.filter((e) => e.code === 'ERR_HYDRATION_MISMATCH'), []);
  click(host.querySelector('.inc')); await settle();
  assert.equal(p.textContent, '30');
  assert.deepEqual(clientMod.log, ['effect 2', 'effect 3']);
});

test('without translate, a React file compiles as it did', async () => {
  const app = await mixedApp({ 'src/App.jsx': `import { useState } from 'react';
export function App() { const [n, setN] = useState(0); return <b onClick={() => setN(n + 1)}>{n}</b>; }
` });
  apps.push(app);
  assert.equal(app.kinds['src/App.jsx'], 'react');
  const { App } = await app.load('src/App.jsx');
  assert.ok(!isTranslated(App));
});

test('translate takes the files it names', async () => {
  const app = await translateApp({
    'src/fast/A.jsx': `import { useState } from 'react';\nexport function A() { const [n] = useState(1); return <b>{n}</b>; }\n`,
    'src/slow/B.jsx': `import { useState } from 'react';\nexport function B() { const [n] = useState(2); return <b>{n}</b>; }\n`,
  }, { plugin: { translate: ['src/fast/'] } });
  assert.equal(app.kinds['src/fast/A.jsx'], 'native');
  assert.equal(app.kinds['src/slow/B.jsx'], 'react');
  assert.ok(isTranslated((await app.load('src/fast/A.jsx')).A));
  assert.ok(!isTranslated((await app.load('src/slow/B.jsx')).B));
});
