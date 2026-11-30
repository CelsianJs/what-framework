// what-react: React 18/19's concurrent rendering, hidden content, Activity,
// StrictMode and the moment a commit reads the page. Each test is one of
// React's own (ReactTransition, ReactDeferredValue, ReactSuspenseWithNoop,
// ReactSuspenseEffectsSemantics, Activity, StrictEffectsMode, ReactDOM
// getSnapshotBeforeUpdate), written against what-react's public API.
// Run: node --test packages/react-compat/test/concurrent.test.js
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

const { dom } = installDOM('<!DOCTYPE html><html><body></body></html>');
for (const k of ['HTMLElement', 'Element', 'Node', 'SVGElement', 'CustomEvent', 'Event', 'MouseEvent', 'MutationObserver', 'DocumentFragment', 'Text', 'Comment']) {
  try { if (!(k in global)) global[k] = dom.window[k]; } catch { /* read-only global */ }
}

const React = await import('../src/index.js');
const ReactDOM = await import('../src/dom.js');
const {
  createElement: h, useState, useEffect, useLayoutEffect, useTransition, useDeferredValue, startTransition,
  Suspense, Component, Activity, StrictMode, act, use, lazy,
} = React;
const { createRoot } = ReactDOM;

const roots = [];
function mount(element) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(element));
  return { container, root };
}
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.textContent = '';
});
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const settle = async () => { await tick(); act(() => {}); await tick(); act(() => {}); };
// A promise and the function that resolves it.
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}
// The pending work, rendered: urgent work in microtasks, a transition's in tasks of its own.
async function flushTasks(times = 20) {
  for (let i = 0; i < times; i++) await tick();
}

// ---------------------------------------------------------------
// Transitions (item 1)
// ---------------------------------------------------------------

test('a transition keeps the old screen while new content suspends: a boundary already showing does not fall back (ReactSuspenseWithNoopRenderer)', async () => {
  const data = deferred();
  let go;
  function Tab({ name }) {
    if (name === 'b') return h('b', null, use(data.promise));
    return h('b', null, 'A');
  }
  function App() {
    const [tab, setTab] = useState('a');
    go = () => startTransition(() => setTab('b'));
    return h(Suspense, { fallback: h('em', null, 'loading') }, h(Tab, { name: tab }));
  }
  const { container } = mount(h(App));
  const shown = container.querySelector('b');
  act(() => go());
  // React 19.3.0: the old tab stays, no fallback, nothing hidden.
  assert.equal(container.textContent, 'A');
  assert.equal(container.querySelector('em'), null);
  assert.equal(container.querySelector('b'), shown);
  assert.equal(shown.style.display, '');
  data.resolve('B');
  await settle();
  assert.equal(container.textContent, 'B');
});

test('an urgent update that suspends in a shown boundary still shows the fallback (the transition is what holds the screen)', async () => {
  const data = deferred();
  let go;
  function Tab({ name }) {
    return h('b', null, name === 'b' ? use(data.promise) : 'A');
  }
  function App() {
    const [tab, setTab] = useState('a');
    go = () => setTab('b');
    return h(Suspense, { fallback: h('em', null, 'loading') }, h(Tab, { name: tab }));
  }
  const { container } = mount(h(App));
  act(() => go());
  assert.equal(container.querySelector('em').textContent, 'loading');
  data.resolve('B');
  await settle();
  assert.equal(container.textContent, 'B');
});

test('isPending is true while the transition renders, also while it is suspended, and false in the commit that shows it (ReactTransition)', async () => {
  const data = deferred();
  const frames = [];
  let go;
  function Tab({ name }) {
    return h('b', null, name === 'b' ? use(data.promise) : 'A');
  }
  function App() {
    const [tab, setTab] = useState('a');
    const [isPending, start] = useTransition();
    go = () => start(() => setTab('b'));
    frames.push(tab + (isPending ? ':pending' : ''));
    return h('div', null, h('i', null, isPending ? 'pending' : 'idle'), h(Suspense, { fallback: h('em', null, 'loading') }, h(Tab, { name: tab })));
  }
  const { container } = mount(h(App));
  act(() => go());
  assert.equal(container.textContent, 'pendingA');
  await flushTasks();
  act(() => {});
  assert.equal(container.textContent, 'pendingA', 'still pending while suspended');
  data.resolve('B');
  await settle();
  assert.equal(container.textContent, 'idleB');
  // React 19.3.0: a, a:pending, then b in one commit with pending false (the
  // suspended attempts render b:pending... never commit them).
  assert.deepEqual([...new Set(frames.filter((f) => !f.startsWith('b:')))], ['a', 'a:pending', 'b']);
});

test('useDeferredValue renders the old value first, then the new one in a background render (ReactDeferredValue)', async () => {
  const renders = [];
  function App({ text }) {
    const value = useDeferredValue(text);
    renders.push(text + '/' + value);
    return h('p', null, value);
  }
  const { container, root } = mount(h(App, { text: 'a' }));
  assert.deepEqual(renders, ['a/a']);
  root.render(h(App, { text: 'b' }));
  await Promise.resolve();
  await Promise.resolve();
  // The urgent render has committed with the old value.
  assert.equal(container.textContent, 'a');
  assert.deepEqual(renders, ['a/a', 'b/a']);
  await flushTasks();
  assert.equal(container.textContent, 'b');
  assert.deepEqual(renders, ['a/a', 'b/a', 'b/b']);
});

test('useDeferredValue: a transition renders the new value at once, and a deferred render that suspends keeps the old one on screen', async () => {
  const data = deferred();
  const renders = [];
  function Results({ query }) {
    return h('ul', null, query === 'old' ? 'old results' : use(data.promise));
  }
  let setQuery;
  function App() {
    const [query, s] = useState('old');
    setQuery = s;
    const deferredQuery = useDeferredValue(query);
    renders.push(query + '/' + deferredQuery);
    return h('div', null, h('input', { value: query, readOnly: true }), h(Suspense, { fallback: h('em', null, 'loading') }, h(Results, { query: deferredQuery })));
  }
  const { container } = mount(h(App));
  act(() => setQuery('new'));
  // The urgent part shows the new query, the results stay the old ones, no fallback.
  assert.equal(container.querySelector('input').value, 'new');
  assert.equal(container.querySelector('ul').textContent, 'old results');
  assert.equal(container.querySelector('em'), null);
  data.resolve('new results');
  await settle();
  assert.equal(container.querySelector('ul').textContent, 'new results');
  renders.length = 0;
  act(() => startTransition(() => setQuery('newer')));
  // Inside a transition the value is not deferred: no render shows the old one.
  assert.deepEqual(renders, ['newer/newer']);
});

test('useDeferredValue(value, initialValue) commits the initial value, then the value in a background render (React 19)', async () => {
  const renders = [];
  function App() {
    const value = useDeferredValue('real', 'initial');
    renders.push(value);
    return h('i', null, value);
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  root.render(h(App));
  await Promise.resolve();
  assert.equal(container.textContent, 'initial');
  await flushTasks();
  assert.equal(container.textContent, 'real');
  assert.deepEqual(renders, ['initial', 'real']);
});

test('a transition\'s render yields to the browser: about 5 ms of rendering per task (time slicing)', async () => {
  // The components rendered in each task (a microtask queued in a task runs
  // before the next one).
  const perTask = [];
  let inTask = false;
  function Slow({ i }) {
    if (!inTask) {
      inTask = true;
      perTask.push(0);
      queueMicrotask(() => { inTask = false; });
    }
    perTask[perTask.length - 1]++;
    const t = performance.now();
    while (performance.now() - t < 1);
    return h('li', null, i);
  }
  let show;
  function App() {
    const [n, setN] = useState(0);
    show = setN;
    return h('ul', null, Array.from({ length: n }, (_, i) => h(Slow, { key: i, i })));
  }
  const { container } = mount(h(App));
  startTransition(() => show(40));
  await Promise.resolve();
  assert.equal(container.querySelectorAll('li').length, 0, 'nothing rendered in the task that started it');
  for (let i = 0; i < 400 && container.querySelectorAll('li').length === 0; i++) await tick();
  assert.equal(container.querySelectorAll('li').length, 40);
  // 40 components of 1 ms in slices of 5 ms: at most 6 a task (a loaded
  // machine makes slices shorter, never longer).
  assert.ok(perTask.length >= 7, `rendered in ${perTask.length} tasks: ${perTask.join(',')}`);
  assert.ok(Math.max(...perTask) <= 6, `components per task: ${perTask.join(',')}`);
});

test('an urgent update interrupts a transition\'s render, commits first, and the transition starts again (ReactTransition)', async () => {
  const renders = new Map();
  const shownWhenUrgent = [];
  let interrupt = null;
  function Item({ i }) {
    renders.set(i, (renders.get(i) || 0) + 1);
    // Between two of the render's tasks, an urgent update (as an event would).
    if (i === 3 && interrupt !== null) {
      const fire = interrupt;
      interrupt = null;
      queueMicrotask(fire);
    }
    const t = performance.now();
    while (performance.now() - t < 2);
    return h('li', null, i);
  }
  let setText;
  let setCount;
  function Input() {
    const [text, s] = useState('a');
    setText = s;
    useLayoutEffect(() => { shownWhenUrgent.push(text + ':' + document.querySelectorAll('li').length); });
    return h('input', { value: text, readOnly: true });
  }
  function App() {
    const [count, s] = useState(0);
    setCount = s;
    return h('div', null, h(Input), h('ul', null, Array.from({ length: count }, (_, i) => h(Item, { key: i, i }))));
  }
  const { container } = mount(h(App));
  interrupt = () => setText('b');
  startTransition(() => setCount(10));
  for (let i = 0; i < 400 && container.querySelectorAll('li').length === 0; i++) await tick();
  assert.equal(container.querySelectorAll('li').length, 10);
  assert.equal(container.querySelector('input').value, 'b');
  // The urgent update committed while the list was still the old one (then
  // the transition's commit renders the input again, with the list), and the
  // items rendered before it render again in the transition's new start.
  assert.deepEqual(shownWhenUrgent, ['a:0', 'b:0', 'b:10']);
  assert.ok(renders.get(0) >= 2, `item 0 rendered ${renders.get(0)} times`);
  assert.equal(renders.get(9), 1);
});

test('Suspense with lazy() and use() under a transition: the old screen stays until both have loaded', async () => {
  const module = deferred();
  const data = deferred();
  const Panel = lazy(() => module.promise);
  function Details() {
    return h('p', null, use(data.promise));
  }
  let go;
  function App() {
    const [open, setOpen] = useState(false);
    const [isPending, start] = useTransition();
    go = () => start(() => setOpen(true));
    return h('section', null, h('i', null, isPending ? '…' : ''), h(Suspense, { fallback: h('em', null, 'loading') }, open ? h(Panel) : h('p', null, 'closed')));
  }
  const { container } = mount(h(App));
  act(() => go());
  assert.equal(container.textContent, '…closed');
  module.resolve({ default: () => h('div', null, 'panel ', h(Details)) });
  await settle();
  assert.equal(container.textContent, '…closed', 'the lazy panel loaded, its data has not');
  data.resolve('details');
  await settle();
  assert.equal(container.textContent, 'panel details');
});

test('an urgent and a transition update in one component: the urgent render shows only the urgent one, the transition both (ReactIncrementalUpdates, rebasing)', async () => {
  const frames = [];
  let type;
  function App() {
    const [text, setText] = useState('');
    const [query, setQuery] = useState('');
    type = (v) => { setText(v); startTransition(() => setQuery(v)); };
    useLayoutEffect(() => { frames.push(text + '|' + query); });
    return h('p', null, text + '|' + query);
  }
  const { container } = mount(h(App));
  type('a');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(container.textContent, 'a|');
  type('ab');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(container.textContent, 'ab|');
  await flushTasks();
  assert.equal(container.textContent, 'ab|ab');
  // Never the query ahead of the text, never a query not typed.
  assert.ok(frames.every((f) => { const [t, q] = f.split('|'); return t.startsWith(q); }), frames.join(' '));
});

test('a boundary that mounts in a transition shows its fallback while its content loads (ReactSuspenseWithNoopRenderer)', async () => {
  const data = deferred();
  let open;
  function Content() { return h('b', null, use(data.promise)); }
  function App() {
    const [shown, setShown] = useState(false);
    open = () => startTransition(() => setShown(true));
    return h('div', null, 'page', shown ? h(Suspense, { fallback: h('em', null, 'loading') }, h(Content)) : null);
  }
  const { container } = mount(h(App));
  act(() => open());
  assert.equal(container.textContent, 'pageloading');
  data.resolve('content');
  await settle();
  assert.equal(container.textContent, 'pagecontent');
});

test('an error in a transition\'s render reaches the error boundary', () => {
  let go;
  function Bad({ fail }) {
    if (fail) throw new Error('bad');
    return h('b', null, 'fine');
  }
  class Boundary extends Component {
    state = { error: null };
    static getDerivedStateFromError(error) { return { error }; }
    render() { return this.state.error ? h('p', null, 'caught ' + this.state.error.message) : this.props.children; }
  }
  function App() {
    const [fail, setFail] = useState(false);
    go = () => startTransition(() => setFail(true));
    return h(Boundary, null, h(Bad, { fail }));
  }
  const { container } = mount(h(App));
  const spy = console.error;
  console.error = () => {};
  try {
    act(() => go());
  } finally {
    console.error = spy;
  }
  assert.equal(container.textContent, 'caught bad');
});

test('a context value changed in a transition reaches a consumer below a memo, in the same commit', () => {
  const Theme = React.createContext('light');
  const frames = [];
  let toggle;
  function Label() {
    const theme = React.useContext(Theme);
    return h('i', null, theme);
  }
  const Wall = React.memo(function Wall() { return h('div', null, h(Label)); });
  function App() {
    const [theme, setTheme] = useState('light');
    toggle = () => startTransition(() => setTheme('dark'));
    useLayoutEffect(() => { frames.push(theme + ':' + document.querySelector('i')?.textContent); });
    return h(Theme.Provider, { value: theme }, h(Wall));
  }
  const { container } = mount(h(App));
  act(() => toggle());
  assert.equal(container.textContent, 'dark');
  assert.deepEqual(frames, ['light:light', 'dark:dark']);
});

test('a keyed list reordered in a transition keeps its rows and their state', () => {
  let reorder;
  function Row({ id }) {
    const [mounted] = useState(() => id + '@' + Math.random());
    return h('li', { 'data-m': mounted }, id);
  }
  function App() {
    const [ids, setIds] = useState(['a', 'b', 'c']);
    reorder = () => startTransition(() => setIds(['c', 'a', 'b', 'd']));
    return h('ul', null, ids.map((id) => h(Row, { key: id, id })));
  }
  const { container } = mount(h(App));
  const before = new Map([...container.querySelectorAll('li')].map((li) => [li.textContent, li]));
  const marks = new Map([...container.querySelectorAll('li')].map((li) => [li.textContent, li.dataset.m]));
  act(() => reorder());
  const after = [...container.querySelectorAll('li')];
  assert.deepEqual(after.map((li) => li.textContent), ['c', 'a', 'b', 'd']);
  for (const id of ['a', 'b', 'c']) {
    const li = after.find((x) => x.textContent === id);
    assert.equal(li, before.get(id), id + ' kept its element');
    assert.equal(li.dataset.m, marks.get(id), id + ' kept its state');
  }
});

test('a class\'s setState in a transition renders in the background, with its callback after it commits', async () => {
  const log = [];
  let instance;
  class Counter extends Component {
    state = { n: 0 };
    componentDidMount() { instance = this; }
    componentDidUpdate() { log.push('didUpdate ' + this.state.n); }
    render() { return h('b', null, this.state.n); }
  }
  const { container } = mount(h(Counter));
  startTransition(() => instance.setState((s) => ({ n: s.n + 1 }), () => log.push('callback')));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(container.textContent, '0', 'not in an urgent render');
  await flushTasks();
  assert.equal(container.textContent, '1');
  assert.deepEqual(log, ['didUpdate 1', 'callback']);
});

test('the updates a component queues on itself while a background render renders it go with that render when an urgent update starts it again (React drops them)', async () => {
  const seen = [];
  let interrupt = null;
  let setText;
  let setValue;
  function Derived({ value }) {
    const [last, setLast] = useState(value);
    // Derived state: set while rendering.
    if (last !== value) setLast(value);
    seen.push(value + ':' + last);
    if (value === 'new' && interrupt !== null) {
      const fire = interrupt;
      interrupt = null;
      queueMicrotask(fire);
    }
    return h('b', null, last);
  }
  function App() {
    const [text, s] = useState('a');
    const [value, v] = useState('old');
    setText = s;
    setValue = v;
    return h('div', null, h('i', null, text), h(Derived, { value }));
  }
  const { container } = mount(h(App));
  interrupt = () => setText('b');
  startTransition(() => setValue('new'));
  for (let i = 0; i < 400 && container.querySelector('b').textContent !== 'new'; i++) await tick();
  assert.equal(container.textContent, 'bnew');
  // The urgent render after the interrupted one renders the old value with
  // the old derived state: the discarded render's setLast('new') went with it.
  assert.ok(!seen.includes('old:new'), seen.join(' '));
});

test('a native component in a React tree takes a transition\'s props when it commits (mixed mode)', async () => {
  const { native } = await import('../src/mixed.js');
  const { h: wh } = await import('what-core');
  function Label(props) { return wh('span', { class: 'native' }, () => props.text); }
  let go;
  function App() {
    const [text, setText] = useState('one');
    go = () => startTransition(() => setText('two'));
    return h('div', null, h(native(Label), { text }));
  }
  const { container } = mount(h(App));
  assert.equal(container.querySelector('.native').textContent, 'one');
  const span = container.querySelector('.native');
  act(() => go());
  // (What-core runs the native component's effects on the microtask after.)
  await tick();
  assert.equal(container.querySelector('.native'), span, 'kept');
  assert.equal(span.textContent, 'two');
});

// ---------------------------------------------------------------
// Hidden Suspense content (item 2)
// ---------------------------------------------------------------

test('content hidden behind a fallback detaches its refs and layout effects, keeps its passive ones, and sets them up again when it shows (ReactSuspenseEffectsSemantics)', async () => {
  const log = [];
  const data = deferred();
  let suspend;
  const ref = (el) => log.push(el ? 'ref attach' : 'ref detach');
  function Child() {
    useLayoutEffect(() => { log.push('layout mount'); return () => log.push('layout unmount'); }, []);
    useEffect(() => { log.push('passive mount'); return () => log.push('passive unmount'); }, []);
    return h('span', { ref }, 'child');
  }
  function Suspender({ wait }) {
    return wait ? use(data.promise) : 'x';
  }
  function App() {
    const [wait, setWait] = useState(false);
    suspend = () => setWait(true);
    return h(Suspense, { fallback: h('em', null, 'loading') }, h(Child), h(Suspender, { wait }));
  }
  const { container } = mount(h(App));
  assert.deepEqual(log.splice(0), ['ref attach', 'layout mount', 'passive mount']);
  const span = container.querySelector('span');
  act(() => suspend());
  assert.equal(container.querySelector('em').textContent, 'loading');
  assert.equal(span.style.display, 'none');
  // React 19.3.0: layout destroy and ref detach, parent first; no passive destroy.
  assert.deepEqual(log.splice(0), ['layout unmount', 'ref detach']);
  data.resolve('done');
  await settle();
  assert.equal(container.querySelector('span'), span);
  assert.equal(span.style.display, '');
  assert.deepEqual(log.splice(0), ['ref attach', 'layout mount']);
});

test('a class in hidden content: componentWillUnmount runs while it is hidden and componentDidMount when it shows, its state kept (ReactSuspenseEffectsSemantics)', async () => {
  const log = [];
  const data = deferred();
  let suspend;
  class Counter extends Component {
    state = { n: 1 };
    componentDidMount() { log.push('didMount ' + this.state.n); }
    componentWillUnmount() { log.push('willUnmount ' + this.state.n); }
    render() { return h('b', null, this.state.n); }
  }
  function Suspender({ wait }) { return wait ? use(data.promise) : null; }
  function App() {
    const [wait, setWait] = useState(false);
    suspend = () => setWait(true);
    return h(Suspense, { fallback: 'loading' }, h(Counter), h(Suspender, { wait }));
  }
  mount(h(App));
  act(() => suspend());
  data.resolve('x');
  await settle();
  assert.deepEqual(log, ['didMount 1', 'willUnmount 1', 'didMount 1']);
});

test('when a boundary catches an error, the siblings of the component that threw set up no refs or effects before the error UI replaces them (ReactErrorBoundaries)', () => {
  const log = [];
  function Sibling() {
    useLayoutEffect(() => { log.push('layout'); return () => log.push('layout cleanup'); });
    useEffect(() => { log.push('passive'); return () => log.push('passive cleanup'); });
    return h('span', { ref: (el) => log.push(el ? 'ref' : 'ref null') }, 'sibling');
  }
  function Bad() { throw new Error('bad'); }
  class Boundary extends Component {
    state = { error: null };
    static getDerivedStateFromError(error) { return { error }; }
    render() { return this.state.error ? h('p', null, 'caught') : this.props.children; }
  }
  const spy = console.error;
  console.error = () => {};
  try {
    const { container } = mount(h(Boundary, null, h(Sibling), h(Bad)));
    assert.equal(container.textContent, 'caught');
  } finally {
    console.error = spy;
  }
  assert.deepEqual(log, []);
});

test('when content suspends on its first mount, its siblings set up no refs or effects before the fallback replaces them (ReactSuspenseEffectsSemantics)', async () => {
  const log = [];
  const data = deferred();
  function Sibling() {
    useLayoutEffect(() => { log.push('layout'); return () => log.push('layout cleanup'); }, []);
    useEffect(() => { log.push('passive'); return () => log.push('passive cleanup'); }, []);
    return h('span', { ref: (el) => log.push(el ? 'ref' : 'ref null') }, 'sibling');
  }
  function Suspender() { return use(data.promise); }
  const { container } = mount(h(Suspense, { fallback: h('em', null, 'loading') }, h(Sibling), h(Suspender)));
  assert.equal(container.textContent, 'loading');
  assert.deepEqual(log, []);
  data.resolve('done');
  await settle();
  assert.equal(container.textContent, 'siblingdone');
  assert.deepEqual(log, ['ref', 'layout', 'passive']);
});

// ---------------------------------------------------------------
// Activity (item 3)
// ---------------------------------------------------------------

test('<Activity mode="hidden"> keeps its tree and state; its effects are cleaned up while hidden and run again when it shows (Activity, React 19.2)', () => {
  const log = [];
  let bump;
  let setMode;
  const ref = (el) => log.push(el ? 'ref' : 'ref null');
  function Counter() {
    const [n, setN] = useState(0);
    bump = () => setN((x) => x + 1);
    useEffect(() => { log.push('effect ' + n); return () => log.push('cleanup ' + n); }, [n]);
    useLayoutEffect(() => { log.push('layout'); return () => log.push('layout cleanup'); }, []);
    return h('b', { ref }, n);
  }
  function App() {
    const [mode, s] = useState('visible');
    setMode = s;
    return h(Activity, { mode }, h(Counter));
  }
  const { container } = mount(h(App));
  act(() => bump());
  const b = container.querySelector('b');
  log.length = 0;
  act(() => setMode('hidden'));
  assert.equal(container.querySelector('b'), b, 'still mounted');
  assert.equal(b.style.display, 'none');
  assert.deepEqual(log.splice(0), ['layout cleanup', 'ref null', 'cleanup 1']);
  // Updated while hidden: it renders, its effects wait.
  act(() => bump());
  assert.equal(b.textContent, '2');
  assert.deepEqual(log.splice(0), []);
  act(() => setMode('visible'));
  assert.equal(container.querySelector('b'), b);
  assert.equal(b.style.display, '');
  assert.equal(b.textContent, '2', 'the state survived');
  assert.deepEqual(log.splice(0), ['ref', 'layout', 'effect 2']);
});

test('<Activity mode="hidden"> on its first render renders its tree hidden and runs no effect until it shows', () => {
  const log = [];
  let setMode;
  function Child() {
    useEffect(() => { log.push('effect'); return () => log.push('cleanup'); }, []);
    return h('i', null, 'child');
  }
  function App() {
    const [mode, s] = useState('hidden');
    setMode = s;
    return h(Activity, { mode }, h(Child));
  }
  const { container } = mount(h(App));
  assert.equal(container.querySelector('i').style.display, 'none');
  assert.deepEqual(log, []);
  act(() => setMode('visible'));
  assert.deepEqual(log, ['effect']);
});

// ---------------------------------------------------------------
// StrictMode (item 4, development)
// ---------------------------------------------------------------

test('StrictMode in development: each component renders twice, initializers run twice, and a mount runs effects mount, unmount, mount (StrictEffectsMode)', () => {
  const log = [];
  function Child() {
    log.push('render');
    const [value] = useState(() => { log.push('init'); return 1; });
    useLayoutEffect(() => { log.push('layout mount'); return () => log.push('layout unmount'); }, []);
    useEffect(() => { log.push('passive mount'); return () => log.push('passive unmount'); }, []);
    return h('span', { ref: (el) => log.push(el ? 'ref' : 'ref null') }, value);
  }
  mount(h(StrictMode, null, h(Child)));
  // React 19.3.0 (development).
  assert.deepEqual(log, [
    'render', 'init', 'init', 'render',
    'ref', 'layout mount', 'passive mount',
    'layout unmount', 'ref null', 'passive unmount',
    'ref', 'layout mount', 'passive mount',
  ]);
  log.length = 0;
  mount(h(Child));
  assert.deepEqual(log, ['render', 'init', 'ref', 'layout mount', 'passive mount'], 'outside StrictMode nothing is doubled');
});

test('StrictMode in development: a class is constructed and rendered twice, its updater runs twice, and it mounts, unmounts and mounts', () => {
  const log = [];
  let bump;
  class Counter extends Component {
    constructor(props) {
      super(props);
      this.state = { n: 0 };
      log.push('constructor');
      bump = () => this.setState((s) => { log.push('updater'); return { n: s.n + 1 }; });
    }
    componentDidMount() { log.push('didMount'); }
    componentWillUnmount() { log.push('willUnmount'); }
    render() { log.push('render ' + this.state.n); return h('b', null, this.state.n); }
  }
  const { container } = mount(h(StrictMode, null, h(Counter)));
  assert.deepEqual(log.splice(0), ['constructor', 'constructor', 'render 0', 'render 0', 'didMount', 'willUnmount', 'didMount']);
  act(() => bump());
  assert.deepEqual(log.splice(0), ['updater', 'updater', 'render 1', 'render 1']);
  assert.equal(container.textContent, '1');
});

// ---------------------------------------------------------------
// What a commit reads of the page (item 5)
// ---------------------------------------------------------------

test('getSnapshotBeforeUpdate sees none of the commit\'s changes, not even those made earlier in the tree (ReactDOM)', () => {
  let snapshot = null;
  let setN;
  class Snap extends Component {
    getSnapshotBeforeUpdate() {
      const sibling = document.getElementById('sib');
      const box = document.getElementById('box');
      return `${sibling.textContent}|${box.checked}|${this.el.textContent}`;
    }
    componentDidUpdate(_props, _state, value) { snapshot = value; }
    render() { return h('p', { ref: (el) => { this.el = el; } }, this.props.n); }
  }
  function App() {
    const [n, s] = useState(1);
    setN = s;
    return h('div', null, h('i', { id: 'sib' }, n), h('input', { id: 'box', type: 'checkbox', checked: n % 2 === 0, onChange() {} }), h(Snap, { n }));
  }
  mount(h(App));
  act(() => setN(2));
  // React 19.3.0: "1|false|1".
  assert.equal(snapshot, '1|false|1');
  assert.equal(document.getElementById('sib').textContent, '2');
});

test('a custom element\'s connectedCallback does not see the rows the commit removes (ReactDOM mutation phase)', () => {
  const seen = [];
  class XRow extends HTMLElement {
    connectedCallback() { seen.push([this.textContent, [...this.parentNode.children].map((c) => c.textContent).join(',')]); }
  }
  if (!customElements.get('x-row')) customElements.define('x-row', XRow);
  let setRows;
  function App() {
    const [rows, s] = useState(['a', 'b', 'c']);
    setRows = s;
    return h('ul', null, rows.map((r) => h('x-row', { key: r }, r)));
  }
  mount(h(App));
  seen.length = 0;
  act(() => setRows(['d']));
  assert.deepEqual(seen, [['d', 'd']]);
  seen.length = 0;
  act(() => setRows(['e', 'd']));
  assert.deepEqual(seen, [['e', 'e,d']]);
});

// ---------------------------------------------------------------
// React's fallback throttle (FALLBACK_THROTTLE_MS, 300 ms)
// ---------------------------------------------------------------

test('content that resolves just after its fallback showed waits until 300 ms after the fallback came, as in React; act() shows it at once', async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const data = deferred();
  let suspend;
  function Kid() { return h('span', null, 'kid'); }
  function Sus({ on }) { if (on) use(data.promise); return h('i', null, 'sus'); }
  function App() {
    const [on, setOn] = useState(false);
    suspend = () => setOn(true);
    return h(Suspense, { fallback: h('em', null, 'fb') }, h(Kid), h(Sus, { on }));
  }
  const { container } = mount(h(App));
  suspend();
  await sleep(20);
  assert.equal(container.querySelector('em')?.textContent, 'fb');
  data.resolve('x');
  // react-dom 19.3.1, the same program: still the fallback 30 ms after the
  // data came (50 ms after the fallback showed), the content by 430 ms.
  await sleep(30);
  assert.equal(container.querySelector('em')?.textContent, 'fb', 'the fallback it just showed stays');
  assert.equal(container.querySelector('span').style.display, 'none');
  for (let i = 0; i < 40 && container.querySelector('em') !== null; i++) await sleep(20);
  assert.equal(container.querySelector('em'), null);
  assert.equal(container.querySelector('span').style.display, '', 'shown');

  // Inside act() the content shows at once (React flushes act's work unthrottled).
  const again = deferred();
  let load;
  function Later({ on }) { if (on) use(again.promise); return h('b', null, 'later'); }
  function Second() {
    const [on, setOn] = useState(false);
    load = () => setOn(true);
    return h(Suspense, { fallback: h('em', null, 'wait') }, h(Later, { on }));
  }
  const second = mount(h(Second));
  act(() => load());
  assert.equal(second.container.querySelector('em')?.textContent, 'wait');
  await act(async () => again.resolve('y'));
  assert.equal(second.container.querySelector('em'), null);
  assert.equal(second.container.querySelector('b').textContent, 'later');
});

test('content that resolves long after its fallback showed shows at once', async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const data = deferred();
  function Read() { return h('p', null, use(data.promise)); }
  const { container } = mount(h(Suspense, { fallback: h('em', null, 'fb') }, h(Read)));
  assert.equal(container.querySelector('em')?.textContent, 'fb');
  await sleep(340);
  data.resolve('ok');
  await sleep(15);
  assert.equal(container.querySelector('p')?.textContent, 'ok');
});
