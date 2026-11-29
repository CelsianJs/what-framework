// what-react's react-reconciler: a renderer's host config driven by
// what-react's components, hooks, scheduler and effects. The host here is a
// tree of plain objects that records every call; no DOM is installed. The
// orders asserted are React 19's, checked against react-reconciler 0.34 with
// the same host (reconciler-packages.mjs runs real renderers on both).
// Run: node --test packages/react-compat/test/reconciler.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

const React = await import('../src/index.js');
const { default: createReconciler } = await import('../src/reconciler.js');
const { ConcurrentRoot, LegacyRoot, DiscreteEventPriority } = await import('../src/reconciler-constants.js');
const {
  createElement: h, useState, useEffect, useLayoutEffect, useInsertionEffect, useContext, useId, createContext,
  Suspense, Activity, StrictMode, Component, startTransition, act, use,
} = React;

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

// A host whose instances are plain objects: { type, props, children, hidden }
// and { text, hidden }. `log` has every call, in order.
function recordingHost(overrides = {}) {
  const log = [];
  const name = (n) => (n.text !== undefined ? JSON.stringify(n.text) : n.type ?? 'container');
  const unlink = (c) => {
    if (c.parent) c.parent.children.splice(c.parent.children.indexOf(c), 1);
    c.parent = null;
  };
  const insert = (p, c, before) => {
    unlink(c);
    c.parent = p;
    const at = before ? p.children.indexOf(before) : -1;
    if (before && at === -1) throw new Error(`${name(before)} is not a child of ${name(p)}`);
    if (at >= 0) p.children.splice(at, 0, c);
    else p.children.push(c);
  };
  const own = (props) => {
    const out = {};
    for (const k in props) if (k !== 'children' && k !== 'ref' && typeof props[k] !== 'function') out[k] = props[k];
    return out;
  };
  const host = {
    supportsMutation: true,
    createInstance(type, props, root, ctx) { log.push(`create ${type}${ctx.inside ? ' (inside)' : ''}`); return { type, props: own(props), children: [], hidden: false, parent: null }; },
    createTextInstance(text, root, ctx) { log.push(`text ${JSON.stringify(text)}${ctx.inside ? ' (inside)' : ''}`); return { text, hidden: false, parent: null }; },
    appendInitialChild(p, c) { log.push(`appendInitial ${name(p)} ${name(c)}`); insert(p, c, null); },
    appendChild(p, c) { log.push(`append ${name(p)} ${name(c)}`); insert(p, c, null); },
    appendChildToContainer(r, c) { log.push(`appendToContainer ${r.name} ${name(c)}`); insert(r, c, null); },
    insertBefore(p, c, b) { log.push(`insertBefore ${name(p)} ${name(c)} ${name(b)}`); insert(p, c, b); },
    insertInContainerBefore(r, c, b) { log.push(`insertInContainerBefore ${r.name} ${name(c)} ${name(b)}`); insert(r, c, b); },
    removeChild(p, c) { log.push(`remove ${name(p)} ${name(c)}`); if (c.parent !== p) throw new Error('not a child'); unlink(c); },
    removeChildFromContainer(r, c) { log.push(`removeFromContainer ${r.name} ${name(c)}`); if (c.parent !== r) throw new Error('not a child'); unlink(c); },
    commitUpdate(i, type, oldProps, newProps, handle) { log.push(`update ${type} ${JSON.stringify(own(oldProps))} -> ${JSON.stringify(own(newProps))}`); assert.equal(handle.alternate, null); i.props = own(newProps); },
    commitTextUpdate(t, before, after) { log.push(`updateText ${JSON.stringify(before)} -> ${JSON.stringify(after)}`); t.text = after; },
    finalizeInitialChildren(i, type, props) { return props.mountMe === true; },
    commitMount(i, type) { log.push(`commitMount ${type}`); },
    prepareForCommit(r) { log.push(`prepareForCommit ${r.name}`); return null; },
    resetAfterCommit(r) { log.push(`resetAfterCommit ${r.name}`); },
    getRootHostContext() { return { inside: false }; },
    getChildHostContext(parent, type) { return type === 'label' ? { inside: true } : parent; },
    shouldSetTextContent(type, props) { return type === 'textarea' && typeof props.children === 'string'; },
    resetTextContent(i) { log.push(`resetText ${name(i)}`); },
    clearContainer(r) { log.push(`clearContainer ${r.name}`); },
    getPublicInstance(i) { return i.public ?? (i.public = { of: i }); },
    hideInstance(i) { log.push(`hide ${name(i)}`); i.hidden = true; },
    unhideInstance(i, props) { log.push(`unhide ${name(i)} ${JSON.stringify(own(props))}`); i.hidden = false; },
    hideTextInstance(t) { log.push(`hideText ${name(t)}`); t.hidden = true; },
    unhideTextInstance(t, text) { log.push(`unhideText ${JSON.stringify(text)}`); t.hidden = false; },
    detachDeletedInstance(i) { log.push(`detach ${name(i)}`); },
    preparePortalMount(r) { log.push(`preparePortalMount ${r.name}`); },
    ...overrides,
  };
  const show = (n) => (n.text !== undefined ? (n.hidden ? '' : n.text)
    : `<${n.type}${Object.entries(n.props).map(([k, v]) => ` ${k}=${JSON.stringify(v)}`).join('')}${n.hidden ? ' hidden' : ''}>${n.children.map(show).join('')}</${n.type}>`);
  return { host, log, show: (container) => container.children.map(show).join('') };
}

function setup(options = {}) {
  const recording = recordingHost(options.host);
  const reconciler = createReconciler(recording.host);
  const container = { name: options.name ?? 'root', children: [] };
  const errors = [];
  const root = reconciler.createContainer(container, options.tag ?? LegacyRoot, null, options.strict === true, null, '',
    (error, info) => errors.push(['uncaught', error.message, info.componentStack]),
    (error, info) => errors.push(['caught', error.message, info.errorBoundary != null]),
    () => {}, null);
  const render = (element) => act(() => { reconciler.updateContainerSync(element, root, null, null); reconciler.flushSyncWork(); });
  return { ...recording, reconciler, container, root, errors, render, html: () => recording.show(container) };
}

test('mount: children before their parent, each appended, then the tree placed in the container in one commit (React 19 order)', () => {
  const { log, render, html } = setup();
  function Item({ n }) { return h('item', { n }, 'item ', n); }
  render(h('group', { size: 2 }, h(Item, { n: 1 }), h(Item, { n: 2 })));
  assert.equal(html(), '<group size=2><item n=1>item 1</item><item n=2>item 2</item></group>');
  assert.deepEqual(log, [
    'text "item "', 'text "1"', 'create item', 'appendInitial item "item "', 'appendInitial item "1"',
    'text "item "', 'text "2"', 'create item', 'appendInitial item "item "', 'appendInitial item "2"',
    'create group', 'appendInitial group item', 'appendInitial group item',
    'prepareForCommit root', 'clearContainer root', 'appendToContainer root group', 'resetAfterCommit root',
  ]);
});

test('update: commitUpdate with React 19 arguments after the children, commitTextUpdate, the same instances kept', () => {
  const { log, render, html, container } = setup();
  let set;
  function App() {
    const [count, setCount] = useState(0);
    set = setCount;
    return h('counter', { count, even: count % 2 === 0 }, 'count: ', count);
  }
  render(h(App));
  const counter = container.children[0];
  log.length = 0;
  act(() => set(1));
  assert.equal(html(), '<counter count=1 even=false>count: 1</counter>');
  assert.equal(container.children[0], counter);
  assert.deepEqual(log, [
    'prepareForCommit root', 'updateText "0" -> "1"', 'update counter {"count":0,"even":true} -> {"count":1,"even":false}', 'resetAfterCommit root',
  ]);
});

// React's moves, for the same lists. (React removes before it places; what-react
// removes with the commit's mutations, after, as its DOM renderer does.)
test('reorder: a keyed list moves its nodes as React does (appendChild, insertBefore) and keeps instances and state', () => {
  const { log, render, html, container } = setup();
  const seen = new Map();
  function Row({ id }) {
    const [mine] = useState(() => `state-${id}`);
    return h('row', { id, mine });
  }
  const list = (ids) => h('list', null, ids.map((id) => h(Row, { key: id, id })));
  render(list(['a', 'b', 'c', 'd']));
  for (const node of container.children[0].children) seen.set(node.props.id, node);
  log.length = 0;
  render(list(['d', 'a', 'e', 'c']));
  assert.equal(html(), '<list><row id="d" mine="state-d"></row><row id="a" mine="state-a"></row><row id="e" mine="state-e"></row><row id="c" mine="state-c"></row></list>');
  for (const node of container.children[0].children) if (seen.has(node.props.id)) assert.equal(node, seen.get(node.props.id));
  const ops = () => log.splice(0).filter((l) => /^(create|append|insertBefore|remove)/.test(l));
  assert.deepEqual(ops(), ['create row', 'append list row', 'append list row', 'append list row', 'remove list row']);
  render(list(['c', 'd', 'a', 'e']));
  assert.deepEqual(ops(), ['append list row', 'append list row', 'append list row']);
  render(list(['b', 'c', 'a', 'e']));
  assert.deepEqual(ops(), ['create row', 'insertBefore list row row', 'remove list row']);
  assert.equal(html(), '<list><row id="b" mine="state-b"></row><row id="c" mine="state-c"></row><row id="a" mine="state-a"></row><row id="e" mine="state-e"></row></list>');
});

test('remove: cleanups run and refs detach before the top node leaves its parent; each removed element is detached in the passive phase', () => {
  const { log, render, html } = setup();
  const ref = { current: null };
  function Leaf() {
    useLayoutEffect(() => { log.push('layout'); return () => log.push('layout cleanup'); }, []);
    useEffect(() => () => log.push('passive cleanup'), []);
    return h('leaf', { ref });
  }
  render(h('box', null, h('branch', null, h(Leaf), 'text')));
  assert.equal(ref.current.of.type, 'leaf', 'the ref has the public instance');
  log.length = 0;
  render(h('box', null));
  assert.equal(html(), '<box></box>');
  assert.equal(ref.current, null);
  // (The passive phase: act() runs it.)
  assert.deepEqual(log.filter((l) => !l.startsWith('update')), ['prepareForCommit root', 'layout cleanup', 'remove box branch', 'resetAfterCommit root', 'passive cleanup', 'detach branch', 'detach leaf']);
});

test('text: text instances in their host context, shouldSetTextContent keeps none, and resetTextContent when it stops', () => {
  const { log, render, html, container } = setup();
  render(h('row', null, 'outside', h('label', null, 'inside', h('b', null, 'deep'))));
  assert.deepEqual(log.filter((l) => l.startsWith('text') || l.startsWith('create')), ['text "outside"', 'text "inside" (inside)', 'text "deep" (inside)', 'create b (inside)', 'create label', 'create row']);
  log.length = 0;
  render(h('textarea', null, 'own text'));
  assert.equal(log.some((l) => l.startsWith('text ')), false, 'the host writes the text itself');
  const area = container.children[0];
  log.length = 0;
  render(h('textarea', null, h('line', null, 'a')));
  assert.equal(container.children[0], area);
  assert.ok(log.indexOf('resetText textarea') < log.indexOf('append textarea line'));
  assert.equal(html(), '<textarea><line>a</line></textarea>');
});

test('Suspense: content that was shown is hidden with the fallback after it, and shown again with its props and text; a first mount shows only the fallback', async () => {
  const { log, render, html } = setup();
  let data = deferred();
  let ready = false;
  function Data() {
    if (!ready) use(data.promise);
    return h('data', { ready: true }, 'loaded');
  }
  render(h(Suspense, { fallback: h('spinner') }, h('panel', { side: 'left' }, 'text'), h(Data)));
  assert.equal(html(), '<spinner></spinner>');
  ready = true;
  data.resolve();
  await data.promise;
  await tick();
  act(() => {});
  assert.equal(html(), '<panel side="left">text</panel><data ready=true>loaded</data>');

  ready = false;
  data = deferred();
  log.length = 0;
  let show;
  function Again() {
    const [on, setOn] = useState(true);
    show = setOn;
    return on ? h(Data) : null;
  }
  render(h(Suspense, { fallback: h('spinner') }, h('panel', { side: 'left' }, 'text'), h(Again)));
  assert.equal(html(), '<panel side="left" hidden>text</panel><spinner></spinner>');
  assert.deepEqual(log.filter((l) => l.startsWith('hide')), ['hide panel']);
  ready = true;
  data.resolve();
  await data.promise;
  await tick();
  act(() => {});
  assert.equal(html(), '<panel side="left">text</panel><data ready=true>loaded</data>');
  assert.ok(log.includes('unhide panel {"side":"left"}'));
  assert.ok(log.indexOf('unhide panel {"side":"left"}') < log.lastIndexOf('resetAfterCommit root'), 'shown before resetAfterCommit');
  void show;
});

test("a concurrent root keeps a fallback it just showed for 300 ms, as React does; a legacy root shows the content at once", async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (const tag of [ConcurrentRoot, LegacyRoot]) {
    const { render, html } = setup({ tag });
    const data = deferred();
    function Data() { return h('data', null, use(data.promise)); }
    render(h(Suspense, { fallback: h('spinner') }, h(Data)));
    assert.equal(html(), '<spinner></spinner>');
    data.resolve('loaded');
    await sleep(30);
    if (tag === LegacyRoot) {
      assert.equal(html(), '<data>loaded</data>', 'legacy: at once');
      continue;
    }
    assert.equal(html(), '<spinner></spinner>', 'concurrent: the fallback it just showed stays');
    await sleep(320);
    assert.equal(html(), '<data>loaded</data>');
  }
});

test('a text Suspense hides is emptied with hideTextInstance and given its text back', async () => {
  const { log, render, html } = setup();
  const data = deferred();
  let suspend = false;
  function Maybe() {
    if (suspend) use(data.promise);
    return null;
  }
  let set;
  function App() {
    const [label, setLabel] = useState('first');
    set = setLabel;
    return h(Suspense, { fallback: 'wait' }, label, h(Maybe));
  }
  render(h('label', null, h(App)));
  suspend = true;
  log.length = 0;
  act(() => set('second'));
  assert.ok(log.includes('hideText "second"') || log.includes('hideText "first"'));
  assert.equal(html(), '<label>wait</label>');
  suspend = false;
  data.resolve();
  await data.promise;
  await tick();
  act(() => {});
  assert.equal(html(), '<label>second</label>');
  assert.ok(log.some((l) => l.startsWith('unhideText')));
});

test('effects order: insertion effects, resetAfterCommit, then refs and layout effects children first, commitMount, passive effects later', async () => {
  const { log, render } = setup();
  function Child() {
    useInsertionEffect(() => { log.push('insertion child'); }, []);
    useLayoutEffect(() => { log.push('layout child'); }, []);
    useEffect(() => { log.push('passive child'); }, []);
    return h('child', { ref: () => { log.push('ref child'); }, mountMe: true });
  }
  function Parent() {
    useInsertionEffect(() => { log.push('insertion parent'); }, []);
    useLayoutEffect(() => { log.push('layout parent'); }, []);
    useEffect(() => { log.push('passive parent'); }, []);
    return h('parent', null, h(Child));
  }
  render(h(Parent));
  const order = log.filter((l) => !/^(create|appendInitial|text)/.test(l));
  assert.deepEqual(order, [
    'prepareForCommit root', 'clearContainer root', 'appendToContainer root parent',
    'insertion child', 'insertion parent', 'resetAfterCommit root',
    'commitMount child', 'ref child', 'layout child', 'layout parent',
    'passive child', 'passive parent',
  ]);
});

test('a component that renders again by itself puts a new node before the host node that follows it', () => {
  const { render, html } = setup();
  let grow;
  function Part() {
    const [n, setN] = useState(1);
    grow = () => setN((x) => x + 1);
    return Array.from({ length: n }, (_, i) => h('part', { key: i, i }));
  }
  render(h('row', null, h(Part), h('tail')));
  act(() => grow());
  act(() => grow());
  assert.equal(html(), '<row><part i=0></part><part i=1></part><part i=2></part><tail></tail></row>');
});

test('updateContainer: a concurrent root renders after the event, a legacy root at once; updateContainerSync now, its passive effects with flushSyncWork; callbacks after the commit', async () => {
  for (const tag of [ConcurrentRoot, LegacyRoot]) {
    const { reconciler, root, log, html } = setup({ tag });
    function App({ v }) {
      useEffect(() => { log.push(`passive ${v}`); });
      return h('v', { v });
    }
    reconciler.updateContainer(h(App, { v: 1 }), root, null, () => log.push('callback 1'));
    assert.equal(html(), tag === ConcurrentRoot ? '' : '<v v=1></v>');
    await tick();
    assert.equal(html(), '<v v=1></v>');
    assert.ok(log.includes('callback 1'));
    log.length = 0;
    reconciler.updateContainerSync(h(App, { v: 2 }), root, null, () => log.push('callback 2'));
    assert.equal(html(), '<v v=2></v>');
    assert.deepEqual(log.filter((l) => !l.startsWith('update') && !/Commit/.test(l)), ['callback 2']);
    reconciler.flushSyncWork();
    assert.ok(log.includes('passive 2'));
  }
});

test('flushSyncFromReconciler renders the updates its callback made before it returns; batchedUpdates holds a legacy root until it ends', () => {
  const { reconciler, root, render, html } = setup();
  let set;
  function App() {
    const [n, setN] = useState(0);
    set = setN;
    return h('n', { n });
  }
  render(h(App));
  reconciler.flushSyncFromReconciler(() => set(5));
  assert.equal(html(), '<n n=5></n>');
  reconciler.batchedUpdates(() => {
    reconciler.updateContainer(h('a'), root, null, null);
    assert.equal(html(), '<n n=5></n>');
  });
  assert.equal(html(), '<a></a>');
});

test('discreteUpdates runs with the discrete priority set on the host config, then puts back the one before', () => {
  let priority = 0;
  const { reconciler } = setup({ host: { getCurrentUpdatePriority: () => priority, setCurrentUpdatePriority: (p) => { priority = p; } } });
  const seen = reconciler.discreteUpdates((a, b) => [priority, a, b], 'x', 'y');
  assert.deepEqual(seen, [DiscreteEventPriority, 'x', 'y']);
  assert.equal(priority, 0);
});

test('a portal renders into a container of its own: preparePortalMount, the container calls, and its nodes leave it with it', () => {
  const { reconciler, render, html, log } = setup();
  const side = { name: 'side', children: [] };
  function App({ open }) {
    return h('main', null, open ? reconciler.createPortal(h('popup', null, 'hi'), side, null, 'p') : null);
  }
  render(h(App, { open: true }));
  assert.equal(html(), '<main></main>');
  assert.equal(side.children.length, 1);
  assert.ok(log.includes('preparePortalMount side'));
  assert.ok(log.includes('appendToContainer side popup'));
  log.length = 0;
  render(h(App, { open: false }));
  assert.equal(side.children.length, 0);
  assert.ok(log.includes('removeFromContainer side popup'));
});

test('context reaches through the tree, and a provider\'s new value reaches a consumer below a memo that skips', () => {
  const { render, html } = setup();
  const Theme = createContext('light');
  const Skip = React.memo(function Skip() { return h(Label); });
  function Label() { return h('label', null, useContext(Theme)); }
  render(h(Theme.Provider, { value: 'dark' }, h(Skip)));
  assert.equal(html(), '<label>dark</label>');
  render(h(Theme.Provider, { value: 'blue' }, h(Skip)));
  assert.equal(html(), '<label>blue</label>');
});

test('an error boundary in the tree takes a child\'s error (onCaughtError told first); with none, onUncaughtError and the tree unmounts', async () => {
  const { render, html, errors } = setup();
  class Boundary extends Component {
    constructor(props) { super(props); this.state = { error: null }; }
    static getDerivedStateFromError(error) { return { error }; }
    render() { return this.state.error ? h('error', { message: this.state.error.message }) : this.props.children; }
  }
  function Bad() { throw new Error('boom'); }
  render(h('app', null, h(Boundary, null, h(Bad))));
  await tick();
  act(() => {});
  assert.equal(html(), '<app><error message="boom"></error></app>');
  assert.deepEqual(errors, [['caught', 'boom', true]]);
  errors.length = 0;
  render(h('app', null, h(Bad)));
  await tick();
  act(() => {});
  assert.equal(html(), '');
  assert.equal(errors[0][0], 'uncaught');
  assert.equal(errors[0][1], 'boom');
  assert.match(errors[0][2], /at Bad/);
});

test('a transition in a custom tree renders in the background and commits once done; the urgent update shows first', async () => {
  const { render, html } = setup();
  let type;
  function App() {
    const [text, setText] = useState('a');
    const [query, setQuery] = useState('a');
    type = (v) => { setText(v); startTransition(() => setQuery(v)); };
    return h('search', { text, query });
  }
  render(h(App));
  type('b');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(html(), '<search text="b" query="a"></search>');
  await act(async () => { await tick(10); });
  assert.equal(html(), '<search text="b" query="b"></search>');
});

test('StrictMode (development) sets refs and effects up again with the public instance; Activity hidden hides its nodes and keeps them', () => {
  const refs = [];
  const { render, html, log } = setup({ strict: true });
  render(h(StrictMode, null, h('thing', { ref: (value) => { refs.push(value === null ? null : value.of.type); } })));
  assert.deepEqual(refs, ['thing', null, 'thing']);
  log.length = 0;
  render(h(Activity, { mode: 'hidden' }, h('thing', { ref: (value) => { refs.push(value === null ? null : value.of.type); } })));
  assert.equal(html(), '<thing hidden></thing>');
  assert.ok(log.includes('hide thing'));
  render(h(Activity, { mode: 'visible' }, h('thing', { ref: (value) => { refs.push(value === null ? null : value.of.type); } })));
  assert.equal(html(), '<thing></thing>');
});

test('the fiber view: a class\'s _reactInternals, the hook list with useId, providers on the way up (type is the context), the root\'s container (its-fine)', () => {
  const { render, root, container } = setup();
  const Theme = createContext('light');
  let id;
  let provider;
  class FiberProvider extends Component {
    render() { provider = this._reactInternals; return this.props.children; }
  }
  function Probe() {
    id = useId();
    return h('probe');
  }
  render(h(Theme.Provider, { value: 'dark' }, h(FiberProvider, null, h('wrap', null, h(Probe)))));
  // Down from FiberProvider to the fiber whose hooks hold the id (its-fine's useFiber).
  const find = (fiber, match) => {
    if (fiber == null) return null;
    if (match(fiber)) return fiber;
    for (let child = fiber.child; child; child = child.sibling) {
      const found = find(child, match);
      if (found) return found;
    }
    return null;
  };
  const probe = find(provider, (f) => { for (let s = f.memoizedState; s; s = s.next) if (s.memoizedState === id) return true; return false; });
  assert.ok(probe, 'found by its useId');
  assert.equal(probe.return.type, 'wrap');
  assert.equal(probe.return.stateNode.type, 'wrap', 'a host fiber\'s stateNode is the host instance');
  const contexts = [];
  for (let f = probe; f; f = f.return) if (f.type?.$$typeof === Symbol.for('react.context')) contexts.push(f.type);
  assert.deepEqual(contexts, [Theme]);
  let top = probe;
  while (top.return) top = top.return;
  assert.equal(top.stateNode.containerInfo, container);
  assert.equal(root.current, top);
  assert.equal(root.current.child.type, Theme);
});

test('the fiber view has the way down to the component that renders now, as React\'s tree has it (its-fine\'s useFiber runs in the render of a component that is mounting)', () => {
  const { render } = setup();
  const found = [];
  let provider = null;
  class FiberProvider extends Component {
    render() { provider = this._reactInternals; return this.props.children; }
  }
  function Find() {
    const id = useId();
    const search = (fiber) => {
      if (fiber == null) return null;
      for (let s = fiber.memoizedState; s; s = s.next) if (s.memoizedState === id) return fiber;
      for (let child = fiber.child; child; child = child.sibling) {
        const hit = search(child);
        if (hit) return hit;
      }
      return null;
    };
    found.push(search(provider) !== null);
    return h('found');
  }
  render(h(FiberProvider, null, h('a'), h('wrap', null, h('b'), h(Find))));
  assert.deepEqual(found, [true]);
});

test('getPublicRootInstance: the public instance of a host node at the top', () => {
  const { reconciler, render, root } = setup();
  render(h('top'));
  assert.equal(reconciler.getPublicRootInstance(root).of.type, 'top');
});

test('a host config with prepareUpdate (React 18) gets commitUpdate(instance, payload, type, oldProps, newProps) when the payload is not null', () => {
  const calls = [];
  const { render } = setup({
    host: {
      prepareUpdate: (i, type, oldProps, newProps) => (oldProps.v === newProps.v ? null : ['v', newProps.v]),
      commitUpdate: (i, payload, type, oldProps, newProps) => { calls.push([payload, type, oldProps.v, newProps.v]); },
    },
  });
  render(h('x', { v: 1 }));
  render(h('x', { v: 1 }));
  render(h('x', { v: 2 }));
  assert.deepEqual(calls, [[['v', 2], 'x', 1, 2]]);
});

test('a DOM node in a custom renderer\'s tree is ERR_RECONCILER_CHILD; persistence mode is ERR_RECONCILER_PERSISTENCE', () => {
  const { render, errors } = setup();
  render(h('scene', null, { nodeType: 1, tagName: 'DIV' }));
  assert.equal(errors[0][0], 'uncaught');
  assert.match(errors[0][1], /cannot render a DOM node/);
  assert.throws(() => createReconciler({ supportsMutation: false, supportsPersistence: true }), (e) => e.code === 'ERR_RECONCILER_PERSISTENCE');
});

test('a native What component in a custom renderer\'s tree (mixed mode) is refused before it builds its DOM', () => {
  const { render, errors } = setup();
  let built = false;
  // What mixed.js native() makes of a native file's component.
  function Score() { built = true; return null; }
  Score._whatNative = true;
  render(h('scene', null, h(Score)));
  assert.equal(built, false);
  assert.match(errors[0][1], /cannot render a native What component/);
});

test('a memo() or forwardRef() of a native What component is refused as the component is (react-window memoizes the row it is handed)', () => {
  for (const wrap of [React.memo, React.forwardRef, (C) => React.memo(React.forwardRef(C))]) {
    const { render, errors } = setup();
    let built = false;
    function Score() { built = true; return null; }
    Score._whatNative = true;
    render(h('scene', null, h(wrap(Score))));
    assert.equal(built, false);
    assert.match(errors[0][1], /cannot render a native What component/);
  }
});

test('a reconciler\'s root rendered from a layout effect of another root mounts at once (react-three-fiber mounts its scene so)', () => {
  const outer = setup({ name: 'outer' });
  const inner = setup({ name: 'inner' });
  let mounted = null;
  function Canvas() {
    useLayoutEffect(() => {
      inner.reconciler.updateContainerSync(h('mesh'), inner.root, null, null);
      inner.reconciler.flushSyncWork();
      mounted = inner.html();
    }, []);
    return h('canvas');
  }
  outer.render(h(Canvas));
  assert.equal(mounted, '<mesh></mesh>');
});

// ---- A package that bundles its own copy of React's reconciler ----

const { replaceBundledReconciler } = await import('../src/reconciler-transform.js');

// React's factory as bundlers keep it: production, development, React 18's
// named function; what a renderer gets from it.
const FACTORY_BODY = 'var api = {}; api.createContainer = 1; api.updateContainer = 2; api.injectIntoDevTools = 3; api.getPublicRootInstance = 4; return api;';
const bundled = (shape) => `/** @license React\n * react-reconciler.production.js\n */\nvar mod = { exports: {} };\n${shape}\nvar reconciler = mod.exports;\nvar made = reconciler({ host: true });\n`;

test('a bundled copy of React\'s reconciler hands its host config to what-react\'s: production, development and React 18 shapes, ES modules and CommonJS', () => {
  const shapes = [
    `(function (Ut) { Ut.exports = function (m) { ${FACTORY_BODY} }, Ut.exports.default = Ut.exports; })(mod);`,
    `process.env.NODE_ENV !== "production" && (mod.exports = function (m) { ${FACTORY_BODY} });`,
    `(i=mod).exports=function n(r){${FACTORY_BODY}};`,
  ];
  for (const shape of shapes) {
    const source = bundled(shape);
    const cjs = replaceBundledReconciler(source, false);
    assert.ok(cjs !== null);
    assert.equal(cjs.split('\n').length, source.split('\n').length, 'the module keeps its lines');
    const process = { env: { NODE_ENV: 'development' } };
    const seen = [];
    const run = new Function('require', 'process', `${cjs}\nreturn made;`);
    const made = run((id) => { assert.equal(id, 'react-reconciler'); return { default: (config) => { seen.push(config); return 'what-react'; } }; }, process);
    assert.equal(made, 'what-react');
    assert.deepEqual(seen, [{ host: true }]);
    const esm = replaceBundledReconciler(source, true);
    assert.match(esm, /\nimport __whatReactReconciler from 'react-reconciler';\n$/);
    assert.equal(esm.split('\n').slice(0, source.split('\n').length - 1).join('\n').includes('return __whatReactReconciler('), true);
  }
});

test('code that is not a bundled reconciler is left alone', () => {
  assert.equal(replaceBundledReconciler('module.exports = function (x) { return x; };', false), null);
  assert.equal(replaceBundledReconciler('// react-reconciler\nmodule.exports = function (x) { return injectIntoDevTools; };', false), null);
  assert.equal(replaceBundledReconciler("import createReconciler from 'react-reconciler'; export default createReconciler({});", true), null);
});
