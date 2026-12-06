/**
 * The signals devtools lists (what_signals) follow the components that hold
 * them: a component's go when it unmounts, so a long session of navigation
 * and hot edits lists what is live. A signal made outside any component stays,
 * a signal a hot update's new version kept as its state moves to it, and one
 * that outlived its component and is still written is listed again.
 *
 * Runs in its own file: installDevTools is a process-wide singleton.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

installDOM();
globalThis.__WHAT_DEV__ = true;
const core = await import('../../core/src/index.js');
const internal = await import('../../core/src/entries/internal.js');
const { _$hot } = await import('../../core/src/hot.js');
const { installDevTools, getSnapshot } = await import('../src/index.js');
installDevTools(internal);

const { h, mount, signal, flushSync } = core;

// Vite's HMR client, as far as a module's hot context sees it (core's hot.test.js).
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

// <Counter label>: its `n` is a state call the next version takes back while
// `stateSig` stays the same; `throwsFor` lists the labels this version fails for.
function counterModule(version, { stateSig = 'n', throwsFor = [] } = {}) {
  return (hot) => {
    const ctx = _$hot(hot, 1, hot.ownerPath);
    hot.accept(ctx.accept);
    function Counter(props) {
      const n = ctx.state(stateSig, () => signal(0, 'n'));
      if (throwsFor.includes(props.label)) throw new Error(`boom for ${props.label}`);
      return h('p', { class: 'c', onclick: () => n(n() + 1) }, () => `${version} ${props.label} ${n()}`);
    }
    ctx.component('Counter', Counter, version, () => [], stateSig);
    ctx.done([]);
    return { default: Counter };
  };
}

const named = (name) => getSnapshot().signals.filter((s) => s.name === name);
const componentIds = (name) => new Set(getSnapshot().components.filter((c) => c.name === name).map((c) => c.id));
const quiet = (fn) => {
  const error = console.error;
  console.error = () => {};
  try { return fn(); } finally { console.error = error; }
};

test('the signals devtools lists follow their components', async (t) => {
  await t.test('a component\'s signals go when it unmounts; a module-scope signal stays', () => {
    document.body.innerHTML = '<div id="app"></div>';
    const route = signal('home', 'route');
    function Home() {
      const draft = signal('', 'homeDraft');
      return h('input', { value: draft });
    }
    function About() {
      const open = signal(false, 'aboutOpen');
      return h('p', null, () => String(open()));
    }
    const stop = mount(h('main', null, () => (route() === 'home' ? h(Home) : h(About))), '#app');
    try {
      for (let i = 0; i < 3; i++) {
        route('about');
        flushSync();
        route('home');
        flushSync();
      }
      assert.equal(named('homeDraft').length, 1, 'one Home is mounted, one draft listed');
      assert.equal(named('aboutOpen').length, 0, 'no About is mounted');
      assert.equal(named('route').length, 1);
      assert.equal(named('route')[0].componentId, null);
      assert.ok(componentIds('Home').has(named('homeDraft')[0].componentId));
    } finally {
      stop();
    }
    assert.equal(named('homeDraft').length, 0);
    assert.equal(named('route').length, 1, 'a signal made outside any component stays listed');
  });

  await t.test('hot edits list each instance\'s state once, under the instance that holds it now', () => {
    document.body.innerHTML = '<div id="app"></div>';
    const client = hotClient();
    const { default: Counter } = client.load('/Counter.jsx', counterModule('v1'));
    const stop = mount(h('main', null, h(Counter, { label: 'A' }), h(Counter, { label: 'B' })), '#app');
    try {
      for (const el of document.querySelectorAll('.c')) el.click();
      flushSync();
      for (let i = 2; i <= 6; i++) client.update('/Counter.jsx', counterModule(`v${i}`));
      assert.equal(document.querySelector('.c').textContent, 'v6 A 1', 'the state was kept');
      const ns = named('n');
      assert.equal(ns.length, 2, 'two instances, two signals');
      const live = componentIds('Counter');
      for (const n of ns) assert.ok(live.has(n.componentId), 'held by a mounted instance');

      // A changed state call starts it again: the old signal goes.
      client.update('/Counter.jsx', counterModule('v7', { stateSig: 'n2' }));
      assert.equal(document.querySelector('.c').textContent, 'v7 A 0');
      assert.equal(named('n').length, 2);

      // An edit that fails for one instance is applied to none: the state stays listed, under the running instances.
      quiet(() => client.update('/Counter.jsx', counterModule('v8', { stateSig: 'n2', throwsFor: ['B'] })));
      assert.equal(document.querySelector('.c').textContent, 'v7 A 0');
      const kept = named('n');
      assert.equal(kept.length, 2);
      const running = componentIds('Counter');
      for (const n of kept) assert.ok(running.has(n.componentId));
    } finally {
      stop();
    }
    assert.equal(named('n').length, 0);
  });

  await t.test('a signal that outlived its component is listed again when it is written', () => {
    document.body.innerHTML = '<div id="app"></div>';
    let escaped;
    function Leaky() {
      escaped = signal(1, 'escaped');
      return h('p', null, 'leaky');
    }
    const stop = mount(h(Leaky), '#app');
    assert.equal(named('escaped').length, 1);
    stop();
    assert.equal(named('escaped').length, 0);
    escaped(2);
    const again = named('escaped');
    assert.equal(again.length, 1);
    assert.equal(again[0].value, 2);
    assert.equal(again[0].componentId, null);
  });

  // The router makes a signal for each view it shows (its preparation, which
  // the page's `data` follows), in a computed of the Router, which never
  // unmounts: each navigation listed, and held, one more.
  await t.test('a router\'s navigations leave as many signals listed as they found', async () => {
    document.body.innerHTML = '<div id="app"></div>';
    window.scrollTo = () => {};
    const { Router, navigate } = await import('../../router/src/index.js');
    const routes = [
      { path: '/', component: () => h('p', { id: 'home' }, 'home') },
      { path: '/about', component: () => h('p', { id: 'about' }, 'about') },
    ];
    const stop = mount(h(Router, { routes }), '#app');
    try {
      await navigate('/about', { transition: false });
      await navigate('/', { transition: false });
      flushSync();
      const total = getSnapshot().signals.length;
      for (let i = 0; i < 4; i++) {
        await navigate('/about', { transition: false });
        await navigate('/', { transition: false });
      }
      flushSync();
      assert.ok(document.getElementById('home'));
      assert.equal(getSnapshot().signals.length, total, 'no signal added by a round trip');
      // A query alone keeps the view, and the signal of its preparation, written.
      const home = document.getElementById('home');
      await navigate('/?tab=1', { transition: false });
      flushSync();
      assert.equal(document.getElementById('home'), home, 'the page is kept');
      assert.equal(getSnapshot().signals.length, total);
    } finally {
      stop();
    }
  });
});
