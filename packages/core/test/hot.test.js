// The hot replacement runtime (src/hot.js, render.js hotInstance): a module's
// versions, as what-compiler's Vite plugin registers them, driven by a stand-in
// for Vite's HMR client. A changed component is built again where each of its
// instances stands, with its parent, siblings and the nodes around it kept;
// code that fails leaves the instance as it was.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

installDOM();

const core = await import('../src/index.js');
const { h, mount, hydrate, signal, flushSync, onMount, onCleanup, createContext, useContext, ErrorBoundary, getDiagnostics, clearDiagnostics } = core;
const { _$hot, _hotIdentity } = await import('../src/hot.js');
const { _$createComponent, insert } = await import('../src/render.js');
const { __resetHydrationData } = await import('../src/hydration-data.js');
const server = await import('../../server/src/index.js');

// Vite's HMR client, as far as a module's hot context sees it: data kept per
// module, listeners dropped when the module's next version starts, the accept
// callback of the version that registered it.
function hotClient() {
  const data = new Map();
  const listeners = new Map();
  const accepts = new Map();
  const invalidated = [];
  const context = (path) => {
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
  return {
    invalidated,
    load(path, version) { return version(context(path)); },
    // One update: every module of it runs, then the accept callbacks, then
    // the update ends.
    update(path, version) {
      const payload = { type: 'update', updates: [{ type: 'js-update', path, acceptedPath: path }] };
      emit('vite:beforeUpdate', payload);
      const old = accepts.get(path);
      let module;
      try {
        module = version(context(path));
      } finally {
        if (module !== undefined) old?.(module);
        emit('vite:afterUpdate', payload);
      }
      return module;
    },
  };
}

// A module that declares <Counter>, registered as the compiler registers it.
// `sig` stands for its source: a version with another one is an edit.
function counterModule(label, sig = label, extra = {}) {
  return (hot) => {
    const ctx = _$hot(hot, 1, hot.ownerPath);
    hot.accept(ctx.accept);
    function Counter() {
      const n = signal(0, 'n');
      if (extra.mounted) onMount(() => extra.mounted(document.querySelector('.counter')?.isConnected));
      if (extra.cleanup) onCleanup(extra.cleanup);
      if (extra.read) extra.read();
      if (extra.throws) throw new Error('broken render');
      return h('p', { class: 'counter', onclick: () => n(n() + 1) }, () => `${label} ${n()}`);
    }
    ctx.component('Counter', Counter, sig, () => []);
    ctx.done([]);
    return { default: Counter };
  };
}

function click(el) {
  el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  flushSync();
}

beforeEach(() => {
  document.body.innerHTML = '<div id="app"></div>';
  clearDiagnostics();
  __resetHydrationData();
});

describe('a component edit replaces each instance in place', () => {
  it('keeps the parent, the siblings and their state, and their nodes', () => {
    const client = hotClient();
    const { default: Counter } = client.load('/Counter.jsx', counterModule('v1'));
    const parentClicks = signal(0);
    function App() {
      return h('main', null,
        h('button', { id: 'parent', onclick: () => parentClicks(parentClicks() + 1) }, () => `parent ${parentClicks()}`),
        h(Counter),
        h('input', { id: 'field' }));
    }
    mount(h(App), '#app');
    click(document.querySelector('#parent'));
    click(document.querySelector('.counter'));
    const field = document.querySelector('#field');
    field.value = 'typed';
    const parentButton = document.querySelector('#parent');
    assert.equal(document.querySelector('.counter').textContent, 'v1 1');

    client.update('/Counter.jsx', counterModule('v2'));
    assert.equal(document.querySelector('.counter').textContent, 'v2 0', 'the edited component starts again');
    assert.equal(document.querySelector('#parent'), parentButton);
    assert.equal(document.querySelector('#parent').textContent, 'parent 1');
    assert.equal(document.querySelector('#field'), field);
    assert.equal(field.value, 'typed');
    // The parent still reacts, and holds the instance's place.
    click(document.querySelector('#parent'));
    assert.equal(document.querySelector('#parent').textContent, 'parent 2');
    assert.deepEqual([...document.querySelector('main').children].map((el) => el.localName), ['button', 'p', 'input']);
  });

  it('builds every instance again, and a parent that holds an older version renders the current one', () => {
    const client = hotClient();
    const { default: CounterV1 } = client.load('/Counter.jsx', counterModule('v1'));
    const more = signal(false);
    mount(h('div', null, h(CounterV1), h(CounterV1), () => (more() ? h(CounterV1) : null)), '#app');
    client.update('/Counter.jsx', counterModule('v2'));
    more(true);
    flushSync();
    assert.deepEqual([...document.querySelectorAll('.counter')].map((p) => p.textContent), ['v2 0', 'v2 0', 'v2 0']);
  });

  it('leaves the running code alone when the source is unchanged', () => {
    const client = hotClient();
    const { default: Counter } = client.load('/Counter.jsx', counterModule('v1', 'same'));
    mount(h(Counter), '#app');
    click(document.querySelector('.counter'));
    client.update('/Counter.jsx', counterModule('v2', 'same'));
    assert.equal(document.querySelector('.counter').textContent, 'v1 1');
  });

  it('disposes the old instance: its effects stop and its cleanups run', () => {
    const client = hotClient();
    const tick = signal(0);
    let reads = 0;
    let cleaned = 0;
    const { default: Counter } = client.load('/Counter.jsx', counterModule('v1', 'v1', { cleanup: () => cleaned++, read: () => core.effect(() => { tick(); reads++; }) }));
    mount(h(Counter), '#app');
    client.update('/Counter.jsx', counterModule('v2'));
    assert.equal(cleaned, 1);
    const before = reads;
    tick(1);
    flushSync();
    assert.equal(reads, before, 'the old version\'s effect does not run again');
  });

  it('runs the new version\'s onMount with its nodes in the document', () => {
    const client = hotClient();
    const seen = [];
    const { default: Counter } = client.load('/Counter.jsx', counterModule('v1', 'v1', { mounted: (connected) => seen.push(connected) }));
    mount(h(Counter), '#app');
    flushSync();
    client.update('/Counter.jsx', counterModule('v2', 'v2', { mounted: (connected) => seen.push(connected) }));
    flushSync();
    assert.deepEqual(seen, [true, true]);
  });

  it('keeps the context and the owner it was built under', () => {
    const client = hotClient();
    const Theme = createContext('none');
    const seen = [];
    const version = (label) => counterModule(label, label, { read: () => seen.push(useContext(Theme)) });
    const { default: Counter } = client.load('/Counter.jsx', version('v1'));
    mount(h(Theme.Provider, { value: 'dark' }, h(Counter)), '#app');
    client.update('/Counter.jsx', version('v2'));
    assert.deepEqual(seen, ['dark', 'dark']);
  });
});

describe('the range of an instance', () => {
  it('goes with the region that holds it, whatever version it shows', () => {
    const client = hotClient();
    const { default: Counter } = client.load('/Counter.jsx', counterModule('v1'));
    const shown = signal(true);
    mount(h('section', null, h('b', null, 'before'), () => (shown() ? h(Counter) : null), h('b', null, 'after')), '#app');
    client.update('/Counter.jsx', counterModule('v2'));
    shown(false);
    flushSync();
    assert.equal(document.querySelector('section').textContent, 'beforeafter');
    assert.equal(document.querySelector('.counter'), null);
    shown(true);
    flushSync();
    assert.equal(document.querySelector('section').textContent, 'beforev2 0after');
  });

  it('moves and leaves with its keyed row', () => {
    const client = hotClient();
    const { default: Counter } = client.load('/Counter.jsx', counterModule('v1'));
    const rows = signal(['a', 'b', 'c']);
    mount(h('ul', null, () => rows().map((key) => h('li', { key, 'data-key': key }, key, h(Counter)))), '#app');
    client.update('/Counter.jsx', counterModule('v2'));
    rows(['c', 'a']);
    flushSync();
    assert.deepEqual([...document.querySelectorAll('li')].map((li) => li.textContent), ['cv2 0', 'av2 0']);
    assert.equal(document.querySelectorAll('.counter').length, 2);
  });

  it('is placed again from the fragment JSX held', () => {
    const client = hotClient();
    const { default: Counter } = client.load('/Counter.jsx', counterModule('v1'));
    const shown = signal(true);
    function App() {
      const kept = h(Counter);
      return h('div', null, () => (shown() ? kept : null));
    }
    mount(h(App), '#app');
    shown(false);
    flushSync();
    client.update('/Counter.jsx', counterModule('v2'));
    shown(true);
    flushSync();
    assert.equal(document.querySelector('.counter').textContent, 'v2 0');
  });
});

// A module declaring <Name>, whose output is what `render(label)` returns
// (a DOM element, as compiled JSX returns one, or anything else).
function shapeModule(name, label, render) {
  return (hot) => {
    const ctx = _$hot(hot, 1, hot.ownerPath);
    hot.accept(ctx.accept);
    const fn = { [name]: () => render(label) }[name];
    ctx.component('default', fn, label, () => []);
    ctx.done([]);
    return { default: fn };
  };
}

function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.textContent = text;
  return el;
}

const paragraph = (label) => shapeModule('Para', label, (l) => element('p', 'para', l));
const comments = (el) => [...el.childNodes].filter((n) => n.nodeType === 8).length;

describe('an instance whose output is one element', () => {
  it('is that element, with no markers, as in production, and is replaced in place', () => {
    const client = hotClient();
    const { default: Para } = client.load('/Para.jsx', paragraph('v1'));
    const el = _$createComponent(Para, {});
    assert.equal(el.nodeType, 1, '<Para /> is the element');
    assert.equal(el.className, 'para');
    mount(h('main', null, h('b', null, 'b'), h(Para), h('i', null, 'i')), '#app');
    const main = document.querySelector('main');
    assert.deepEqual([...main.childNodes].map((n) => n.nodeName), ['B', 'P', 'I']);
    const before = main.querySelector('.para');
    client.update('/Para.jsx', paragraph('v2'));
    assert.deepEqual([...main.childNodes].map((n) => n.nodeName), ['B', 'P', 'I']);
    assert.notEqual(main.querySelector('.para'), before);
    assert.equal(main.querySelector('.para').textContent, 'v2');
  });

  it('at the top of mount(), is placed as it is', () => {
    const client = hotClient();
    const { default: Para } = client.load('/Para.jsx', paragraph('v1'));
    mount(_$createComponent(Para, {}), '#app');
    const app = document.querySelector('#app');
    assert.deepEqual([...app.childNodes].map((n) => n.nodeName), ['P']);
    client.update('/Para.jsx', paragraph('v2'));
    assert.deepEqual([...app.childNodes].map((n) => n.textContent), ['v2']);
  });

  it('takes markers when a region holds it, so the region removes what a later version put there', () => {
    const client = hotClient();
    const { default: Para } = client.load('/Para.jsx', paragraph('v1'));
    const shown = signal(true);
    mount(h('section', null, () => (shown() ? _$createComponent(Para, {}) : null)), '#app');
    const section = document.querySelector('section');
    assert.ok([...section.childNodes].some((n) => n.nodeType === 8 && n.data === 'hot'));
    client.update('/Para.jsx', paragraph('v2'));
    assert.deepEqual([...section.querySelectorAll('.para')].map((p) => p.textContent), ['v2']);
    shown(false);
    flushSync();
    assert.equal(section.querySelector('.para'), null);
  });

  it('a parent that returns it follows its versions, and its own versions replace it', () => {
    const client = hotClient();
    const { default: Para } = client.load('/Para.jsx', paragraph('i1'));
    const outer = (label) => shapeModule('Outer', label, () => _$createComponent(Para, {}));
    const { default: Outer } = client.load('/Outer.jsx', outer('o1'));
    mount(h('main', null, h(Outer), h('i', null, 'after')), '#app');
    const main = document.querySelector('main');
    client.update('/Para.jsx', paragraph('i2'));
    assert.deepEqual([...main.childNodes].map((n) => n.textContent), ['i2', 'after']);
    client.update('/Outer.jsx', outer('o2'));
    assert.deepEqual([...main.childNodes].map((n) => n.textContent), ['i2', 'after']);
    client.update('/Para.jsx', paragraph('i3'));
    assert.deepEqual([...main.childNodes].map((n) => n.textContent), ['i3', 'after']);
    assert.equal(comments(main), 0);
  });

  it('becomes a range when a version renders several nodes, and the parent that returns it with it', () => {
    const client = hotClient();
    const shape = (label) => shapeModule('Shape', label, (l) => (l === 'two' ? [element('p', '', 'a'), element('p', '', 'b')] : element('p', '', l)));
    const { default: Shape } = client.load('/Shape.jsx', shape('one'));
    const holder = (label) => shapeModule('Holder', label, () => _$createComponent(Shape, {}));
    const { default: Holder } = client.load('/Holder.jsx', holder('h1'));
    mount(h('main', null, h(Holder), h('i', null, 'after')), '#app');
    const main = document.querySelector('main');
    client.update('/Shape.jsx', shape('two'));
    assert.deepEqual([...main.children].map((n) => n.textContent), ['a', 'b', 'after']);
    client.update('/Shape.jsx', shape('three'));
    assert.deepEqual([...main.children].map((n) => n.textContent), ['three', 'after']);
    client.update('/Holder.jsx', holder('h2'));
    assert.deepEqual([...main.children].map((n) => n.textContent), ['three', 'after']);
    client.update('/Shape.jsx', shape('four'));
    assert.deepEqual([...main.children].map((n) => n.textContent), ['four', 'after']);
  });

  it('cached, it is placed again as the version its instance shows now', () => {
    const client = hotClient();
    const { default: Para } = client.load('/Para.jsx', paragraph('v1'));
    const shown = signal(true);
    let cached = null;
    function App() {
      cached = _$createComponent(Para, {});
      return h('div', null, () => (shown() ? cached : null));
    }
    mount(h(App), '#app');
    shown(false);
    flushSync();
    client.update('/Para.jsx', paragraph('v2'));
    shown(true);
    flushSync();
    assert.deepEqual([...document.querySelectorAll('.para')].map((p) => p.textContent), ['v2']);
    // And through a place that keeps nothing.
    const other = document.createElement('div');
    client.update('/Para.jsx', paragraph('v3'));
    insert(other, cached, null);
    assert.deepEqual([...other.querySelectorAll('.para')].map((p) => p.textContent), ['v3']);
  });
});

describe('a failed update', () => {
  it('keeps the instance it had, reports ERR_HOT_UPDATE_FAILED, and the next good version applies', () => {
    const client = hotClient();
    const caught = [];
    const { default: Counter } = client.load('/Counter.jsx', counterModule('v1'));
    mount(h(ErrorBoundary, { onError: (e) => caught.push(e), fallback: () => h('p', null, 'fallback') }, h(Counter)), '#app');
    click(document.querySelector('.counter'));
    const errors = console.error;
    console.error = () => {};
    try {
      client.update('/Counter.jsx', counterModule('v2', 'v2', { throws: true }));
    } finally {
      console.error = errors;
    }
    assert.equal(document.querySelector('.counter').textContent, 'v1 1', 'the old instance, with its state');
    assert.deepEqual(caught, [], 'no error boundary took it');
    const report = getDiagnostics().events.find((e) => e.code === 'ERR_HOT_UPDATE_FAILED');
    assert.ok(report, 'reported');
    assert.equal(report.data.file, '/Counter.jsx');
    assert.match(report.message, /broken render/);
    client.update('/Counter.jsx', counterModule('v3'));
    assert.equal(document.querySelector('.counter').textContent, 'v3 0');
  });

  it('after it, a later error of the instance still reaches its boundary', () => {
    const client = hotClient();
    const caught = [];
    const boom = signal(false);
    const version = (label) => counterModule(label, label, { read: () => core.effect(() => { if (boom()) throw new Error('later'); }) });
    const { default: Counter } = client.load('/Counter.jsx', version('v1'));
    mount(h(ErrorBoundary, { onError: (e) => caught.push(e.message), fallback: () => h('p', null, 'fallback') }, h(Counter)), '#app');
    client.update('/Counter.jsx', version('v2'));
    boom(true);
    flushSync();
    assert.deepEqual(caught, ['later']);
  });
});

describe('module-scope values and exports', () => {
  it('keeps a value whose initializer and reads are unchanged, and makes a changed one again', () => {
    const client = hotClient();
    const store = (init, sig) => (hot) => {
      const ctx = _$hot(hot, 0, hot.ownerPath);
      const count = ctx.keep('count', sig, () => [], () => signal(init));
      ctx.done(['count']);
      return { count };
    };
    const first = client.load('/store.js', store(0, 'a'));
    first.count(5);
    const second = client.update('/store.js', store(0, 'a'));
    assert.equal(second.count, first.count);
    assert.equal(second.count(), 5);
    const third = client.update('/store.js', store(1, 'b'));
    assert.notEqual(third.count, first.count);
    assert.equal(third.count(), 1);
  });

  it('sends the update on to the importers when an export changed', () => {
    const client = hotClient();
    const version = (sig) => (hot) => {
      const ctx = _$hot(hot, 1, hot.ownerPath);
      hot.accept(ctx.accept);
      function Counter() { return h('p', null, 'x'); }
      function format(v) { return String(v); }
      ctx.component('Counter', Counter, 'c', () => []);
      ctx.fn('format', sig, () => []);
      ctx.done(['format']);
      return { default: Counter, format };
    };
    client.load('/Counter.jsx', version('f1'));
    client.update('/Counter.jsx', version('f1'));
    assert.deepEqual(client.invalidated, []);
    client.update('/Counter.jsx', version('f2'));
    assert.deepEqual(client.invalidated, ['/Counter.jsx']);
  });

  it('builds a component again when a value it reads was made again', () => {
    const client = hotClient();
    const version = (sig) => (hot) => {
      const ctx = _$hot(hot, 1, hot.ownerPath);
      hot.accept(ctx.accept);
      const label = ctx.keep('label', sig, () => [], () => ({ text: sig }));
      function Counter() { return h('p', { class: 'counter' }, label.text); }
      ctx.component('Counter', Counter, 'same', () => [label]);
      ctx.done([]);
      return { default: Counter };
    };
    const { default: Counter } = client.load('/Counter.jsx', version('one'));
    mount(h(Counter), '#app');
    client.update('/Counter.jsx', version('one'));
    assert.equal(document.querySelector('.counter').textContent, 'one');
    client.update('/Counter.jsx', version('two'));
    assert.equal(document.querySelector('.counter').textContent, 'two');
  });
});

describe('a component another runtime refreshes', () => {
  // what-react's Fast Refresh knows a React component across its versions by
  // its family (refresh.js), and renders its instances again itself.
  it('is compared by what that runtime knows it by: its new version does not build the component that renders it again', () => {
    const family = {};
    _hotIdentity((fn) => fn.family);
    try {
      const client = hotClient();
      const foreign = (label) => Object.assign(() => h('i', null, label), { family });
      const version = (child) => (hot) => {
        const ctx = _$hot(hot, 1, hot.ownerPath);
        hot.accept(ctx.accept);
        function Page() {
          const n = signal(0, 'n');
          return h('p', { class: 'page', onclick: () => n(n() + 1) }, () => `page ${n()} `, h(child));
        }
        ctx.component('Page', Page, 'same', () => [child]);
        ctx.done([]);
        return { default: Page };
      };
      const { default: Page } = client.load('/Page.jsx', version(foreign('a')));
      mount(h(Page), '#app');
      const page = document.querySelector('.page');
      click(page);
      client.update('/Page.jsx', version(foreign('b')));
      assert.equal(document.querySelector('.page'), page, 'the same element, not built again');
      assert.equal(page.textContent, 'page 1 a', 'its state and what it shows kept: rendering the new version is the other runtime\'s');
      // A component no runtime knows is compared by itself.
      client.update('/Page.jsx', version(() => h('i', null, 'c')));
      assert.notEqual(document.querySelector('.page'), page, 'built again');
      assert.equal(document.querySelector('.page').textContent, 'page 0 c');
    } finally {
      _hotIdentity(() => undefined);
    }
  });
});

describe('a hydrated instance', () => {
  it('adopts the server\'s nodes and is replaced in place afterwards', async () => {
    const client = hotClient();
    const { default: Counter } = client.load('/Counter.jsx', counterModule('v1'));
    const tree = () => h('main', null, h('h1', null, 'Title'), h(Counter), h('input', { id: 'field' }));
    const html = await server.renderToString(tree());
    const app = document.querySelector('#app');
    app.innerHTML = html;
    const serverParagraph = app.querySelector('.counter');
    const field = app.querySelector('#field');
    hydrate(tree(), app);
    assert.equal(app.querySelector('.counter'), serverParagraph, 'the server\'s node was adopted');
    assert.equal(getDiagnostics().events.filter((e) => e.code === 'ERR_HYDRATION_MISMATCH').length, 0);
    click(serverParagraph);
    assert.equal(serverParagraph.textContent, 'v1 1');
    client.update('/Counter.jsx', counterModule('v2'));
    assert.equal(app.querySelector('.counter').textContent, 'v2 0');
    assert.equal(app.querySelector('#field'), field);
    assert.deepEqual([...app.querySelector('main').children].map((el) => el.localName), ['h1', 'p', 'input']);
  });
});

describe('an error boundary that took an error from replaceable code', () => {
  it('builds its children again with the next update', () => {
    const client = hotClient();
    const boom = signal(false);
    const version = (label, throws) => counterModule(label, label, { read: () => core.effect(() => { if (boom() && throws) throw new Error('later'); }) });
    const { default: Counter } = client.load('/Counter.jsx', version('v1', false));
    mount(h(ErrorBoundary, { onError: () => {}, fallback: () => h('p', { class: 'fallback' }, 'fallback') }, h(Counter)), '#app');
    client.update('/Counter.jsx', version('v2', true));
    boom(true);
    flushSync();
    assert.ok(document.querySelector('.fallback'));
    client.update('/Counter.jsx', version('v3', false));
    flushSync();
    assert.equal(document.querySelector('.fallback'), null);
    assert.equal(document.querySelector('.counter').textContent, 'v3 0');
  });
});

describe('a hydrated instance whose output is text', () => {
  it('takes its part of the text the parser merged, and is replaced in place', async () => {
    const client = hotClient();
    const version = (name) => (hot) => {
      const ctx = _$hot(hot, 1, hot.ownerPath);
      hot.accept(ctx.accept);
      function Name() { return name; }
      ctx.component('Name', Name, name, () => []);
      ctx.done([]);
      return { default: Name };
    };
    const { default: Name } = client.load('/Name.jsx', version('Ada'));
    const tree = () => h('p', null, 'Hello ', h(Name), '!');
    const app = document.querySelector('#app');
    app.innerHTML = await server.renderToString(tree());
    hydrate(tree(), app);
    assert.equal(app.textContent, 'Hello Ada!');
    assert.equal(getDiagnostics().events.filter((e) => e.code === 'ERR_HYDRATION_MISMATCH').length, 0);
    client.update('/Name.jsx', version('Grace'));
    assert.equal(app.textContent, 'Hello Grace!');
  });
});
