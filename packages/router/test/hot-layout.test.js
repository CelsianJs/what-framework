// In the dev server, an edited route layout is built again in place (what-core
// hot.js), and the page inside it, with the layouts inside it, is kept: its
// state, its DOM and what was typed into it survive, and it finds context,
// error boundaries and Suspense from the new layout on. A page that read a
// context whose value the new layout changes is built again instead.
//
// Own file: the router keeps module-scoped URL state.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

installDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/' });

const { h, mount, hydrate, signal, flushSync, onCleanup, createContext, useContext, ErrorBoundary } = await import('what-core');
const { _$hot } = await import('what-core/hot');
const { __resetHydrationData } = await import('what-core/internal');
const { nestedRoutes, navigate, Router } = await import('../src/index.js');
const server = await import('../../server/src/index.js');

const flush = (ms = 20) => new Promise((r) => setTimeout(r, ms));

// Vite's HMR client, as a module's hot context sees it (what-core
// test/hot.test.js has the same stand-in).
function hotClient() {
  const data = new Map();
  const listeners = new Map();
  const accepts = new Map();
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
      invalidate() {},
    };
  };
  const emit = (event, payload) => { for (const l of listeners.get(event) || []) l.fn(payload); };
  return {
    load(path, version) { return version(context(path)); },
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

// A module declaring one component, registered as what-compiler registers it.
function component(name, render, sig) {
  return (hot) => {
    const ctx = _$hot(hot, 1, hot.ownerPath);
    hot.accept(ctx.accept);
    const fn = { [name]: (props) => render(props, ctx) }[name];
    ctx.component('default', fn, sig, () => []);
    ctx.done([]);
    return { default: fn };
  };
}

const Theme = createContext('none');

function layout(title, { provide, fail = false } = {}) {
  return component('Layout', (props) => {
    if (fail) throw new Error('broken layout');
    const body = h('div', { id: 'layout' }, h('h1', { id: 'title' }, title), h('main', null, props.children));
    return provide === undefined ? body : h(Theme, { value: provide }, body);
  }, `layout ${title} ${fail}`);
}

let cleaned = 0;
const page = component('Page', () => {
  const n = signal(0);
  const theme = useContext(Theme);
  onCleanup(() => { cleaned++; });
  return h('article', null,
    h('button', { id: 'page', onClick: () => n(n() + 1) }, () => `page ${n()} ${typeof theme === 'function' ? theme() : theme}`),
    h('input', { id: 'field' }));
}, 'page');

const click = (id) => {
  document.getElementById(id).click();
  flushSync();
};

beforeEach(async () => {
  document.getElementById('app').textContent = '';
  cleaned = 0;
  await navigate('/');
});

async function setup(client, layoutVersion) {
  const Layout = client.load('/_layout.jsx', layoutVersion).default;
  const Page = client.load('/index.jsx', page).default;
  const routes = nestedRoutes('/', [{ path: '/', component: Page }, { path: '/other', component: () => h('p', { id: 'other' }, 'other') }], { layout: Layout });
  const dispose = mount(h(Router, { routes }), '#app');
  await flush();
  click('page');
  document.getElementById('field').value = 'typed';
  return dispose;
}

describe('an edited layout keeps the page inside it', () => {
  it('keeps the page\'s state, its DOM and what was typed into it', async () => {
    const client = hotClient();
    const dispose = await setup(client, layout('v1'));
    const button = document.getElementById('page');
    client.update('/_layout.jsx', layout('v2'));
    assert.equal(document.getElementById('title').textContent, 'v2');
    assert.equal(document.getElementById('page'), button, 'the page keeps its nodes');
    assert.equal(document.getElementById('page').textContent, 'page 1 none');
    assert.equal(document.getElementById('field').value, 'typed');
    assert.equal(document.querySelectorAll('#layout').length, 1);
    click('page');
    assert.equal(document.getElementById('page').textContent, 'page 2 none');
    assert.equal(cleaned, 0, 'the page was not disposed');
    // It belongs to the new layout now: a navigation disposes it once.
    await navigate('/other');
    await flush();
    assert.equal(document.getElementById('other').textContent, 'other');
    assert.equal(document.getElementById('page'), null);
    assert.equal(cleaned, 1);
    dispose();
  });

  it('keeps it when a context the layout provides keeps its value, and builds it again when the value changes', async () => {
    const client = hotClient();
    const theme = signal('dark');
    const dispose = await setup(client, layout('v1', { provide: theme }));
    assert.equal(document.getElementById('page').textContent, 'page 1 dark');
    const button = document.getElementById('page');
    client.update('/_layout.jsx', layout('v2', { provide: theme }));
    assert.equal(document.getElementById('page'), button, 'the same signal: kept');
    assert.equal(document.getElementById('page').textContent, 'page 1 dark');
    theme('light');
    flushSync();
    assert.equal(document.getElementById('page').textContent, 'page 1 light', 'and it still follows it');

    client.update('/_layout.jsx', layout('v3', { provide: 'plain' }));
    assert.notEqual(document.getElementById('page'), button, 'another value: built again');
    assert.equal(document.getElementById('page').textContent, 'page 0 plain');
    assert.equal(cleaned, 1);
    dispose();
  });

  it('leaves the page under the old layout when the new one throws, and keeps it on the fix', async () => {
    const client = hotClient();
    const dispose = await setup(client, layout('v1'));
    const button = document.getElementById('page');
    const logged = console.error;
    console.error = () => {};
    try {
      client.update('/_layout.jsx', layout('v2', { fail: true }));
    } finally {
      console.error = logged;
    }
    assert.equal(document.getElementById('title').textContent, 'v1');
    assert.equal(document.getElementById('page'), button);
    click('page');
    assert.equal(document.getElementById('page').textContent, 'page 2 none');
    client.update('/_layout.jsx', layout('v3'));
    assert.equal(document.getElementById('title').textContent, 'v3');
    assert.equal(document.getElementById('page'), button);
    assert.equal(document.getElementById('page').textContent, 'page 2 none');
    assert.equal(cleaned, 0);
    dispose();
  });

  it('keeps a layout inside the edited one, and the page inside that', async () => {
    const client = hotClient();
    const Outer = client.load('/outer.jsx', component('Outer', (props) => h('section', { id: 'outer' }, h('h1', { id: 'title' }, 'outer v1'), props.children), 'outer 1')).default;
    const Inner = client.load('/inner.jsx', component('Inner', (props) => {
      const n = signal(0);
      return h('div', null, h('button', { id: 'inner', onClick: () => n(n() + 1) }, () => `inner ${n()}`), props.children);
    }, 'inner')).default;
    const Page = client.load('/index.jsx', page).default;
    const routes = nestedRoutes('/', [{ path: '/', component: Page, layout: Inner }], { layout: Outer });
    const dispose = mount(h(Router, { routes }), '#app');
    await flush();
    click('inner');
    click('page');
    client.update('/outer.jsx', component('Outer', (props) => h('section', { id: 'outer' }, h('h1', { id: 'title' }, 'outer v2'), props.children), 'outer 2'));
    assert.equal(document.getElementById('title').textContent, 'outer v2');
    assert.equal(document.getElementById('inner').textContent, 'inner 1');
    assert.equal(document.getElementById('page').textContent, 'page 1 none');
    assert.equal(cleaned, 0);
    dispose();
  });

  it('a page hydrated from the server\'s HTML adopts it, and is kept as one rendered on the client', async () => {
    const client = hotClient();
    const Layout = client.load('/_layout.jsx', layout('v1')).default;
    const Page = client.load('/index.jsx', page).default;
    const routes = nestedRoutes('/', [{ path: '/', component: Page }], { layout: Layout });
    let html = '';
    for await (const chunk of server.renderToStream(h(Router, { routes }), { request: new Request('http://localhost/') })) html += chunk;
    // The server's render ran the page's cleanup when it was done.
    cleaned = 0;
    const app = document.getElementById('app');
    app.innerHTML = html;
    __resetHydrationData();
    const fromServer = document.getElementById('page');
    const mismatches = [];
    const dispose = hydrate(h(Router, { routes }), app, { onHydrationError: (info) => mismatches.push(info) });
    await flush();
    assert.deepEqual(mismatches, []);
    assert.equal(document.getElementById('page'), fromServer, 'the page is the server\'s element');
    click('page');
    client.update('/_layout.jsx', layout('v2'));
    assert.equal(document.getElementById('title').textContent, 'v2');
    assert.equal(document.getElementById('page'), fromServer, 'and is kept by the layout edit');
    assert.equal(document.getElementById('page').textContent, 'page 1 none');
    assert.equal(cleaned, 0);
    dispose();
  });

  it('an error the kept page throws later reaches the new layout\'s boundary', async () => {
    const client = hotClient();
    const boom = signal(false);
    const guarded = (title) => component('Layout', (props) => h('div', null,
      h('h1', { id: 'title' }, title),
      h(ErrorBoundary, { fallback: (e) => h('p', { id: 'caught' }, `${title} caught ${e.error.message}`) }, props.children)), `guarded ${title}`);
    const Layout = client.load('/_layout.jsx', guarded('v1')).default;
    const Page = client.load('/index.jsx', component('Page', () => h('p', { id: 'page' }, () => {
      if (boom()) throw new Error('late');
      return 'fine';
    }), 'throwing page')).default;
    const dispose = mount(h(Router, { routes: nestedRoutes('/', [{ path: '/', component: Page }], { layout: Layout }) }), '#app');
    await flush();
    const before = document.getElementById('page');
    client.update('/_layout.jsx', guarded('v2'));
    assert.equal(document.getElementById('page'), before);
    boom(true);
    flushSync();
    assert.equal(document.getElementById('caught').textContent, 'v2 caught late');
    dispose();
  });
});
