// A hot update of a component changes all of its instances or none
// (render.js hotSwap): when the new code throws for one instance, every
// instance keeps the code it had, with its state, and so does an instance
// made after the update; the save that fixes it applies to all. The swap also
// gives the focus and the selection back to a field it carried across (a page
// an edited layout keeps, which goes into the layout's new version while that
// is built off the page).

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

installDOM();

const { h, mount, signal, flushSync, getDiagnostics, clearDiagnostics } = await import('../src/index.js');
const { _$hot } = await import('../src/hot.js');
const { _hotKeep } = await import('../src/render.js');

// Vite's HMR client, as far as a module's hot context sees it (hot.test.js).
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

// <Counter label>, whose version `label` throws for the labels in `throwsFor`.
function counterModule(version, throwsFor = []) {
  return (hot) => {
    const ctx = _$hot(hot, 1, hot.ownerPath);
    hot.accept(ctx.accept);
    function Counter(props) {
      // A state call, as the compiler wraps it: the instance's next version takes it back.
      const n = ctx.state('n', () => signal(0, 'n'));
      if (throwsFor.includes(props.label)) throw new Error(`boom for ${props.label}`);
      return h('p', { class: 'c', onclick: () => n(n() + 1) }, () => `${version} ${props.label} ${n()}`);
    }
    ctx.component('Counter', Counter, version, () => [], 'n');
    ctx.done([]);
    return { default: Counter };
  };
}

const texts = () => [...document.querySelectorAll('.c')].map((el) => el.textContent);

function click(el) {
  el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  flushSync();
}

function quietly(fn) {
  const error = console.error;
  console.error = () => {};
  try {
    return fn();
  } finally {
    console.error = error;
  }
}

beforeEach(() => {
  document.body.innerHTML = '<div id="app"></div>';
  clearDiagnostics();
});

describe('an edit whose new code throws for one instance', () => {
  it('is applied to none of them; an instance made later runs the old code too, and the fix applies to all', () => {
    const client = hotClient();
    const { default: Counter } = client.load('/Counter.jsx', counterModule('v1'));
    const third = signal(false);
    mount(h('main', null, h(Counter, { label: 'A' }), h(Counter, { label: 'B' }), () => (third() ? h(Counter, { label: 'C' }) : null)), '#app');
    for (const el of document.querySelectorAll('.c')) click(el);
    assert.deepEqual(texts(), ['v1 A 1', 'v1 B 1']);

    quietly(() => client.update('/Counter.jsx', counterModule('v2', ['B'])));
    assert.deepEqual(texts(), ['v1 A 1', 'v1 B 1'], 'both instances keep the code and the state they had');
    const reports = getDiagnostics().events.filter((e) => e.code === 'ERR_HOT_UPDATE_FAILED');
    assert.equal(reports.length, 1, 'reported once, for the component');
    assert.match(reports[0].message, /boom for B/);

    third(true);
    flushSync();
    assert.deepEqual(texts(), ['v1 A 1', 'v1 B 1', 'v1 C 0'], 'a new instance runs the code the page kept');

    client.update('/Counter.jsx', counterModule('v3'));
    assert.deepEqual(texts(), ['v3 A 1', 'v3 B 1', 'v3 C 0'], 'the fix applies to every instance, which take their state back');
  });

  it('saved again unchanged, it is tried again, and fails again', () => {
    const client = hotClient();
    const { default: Counter } = client.load('/Counter.jsx', counterModule('v1'));
    mount(h('main', null, h(Counter, { label: 'A' }), h(Counter, { label: 'B' })), '#app');
    quietly(() => client.update('/Counter.jsx', counterModule('v2', ['B'])));
    quietly(() => client.update('/Counter.jsx', counterModule('v2', ['B'])));
    assert.deepEqual(texts(), ['v1 A 0', 'v1 B 0']);
    assert.equal(getDiagnostics().events.find((e) => e.code === 'ERR_HOT_UPDATE_FAILED').count, 2);
  });
});

describe('a field the swap carries across', () => {
  // A layout that keeps what it shows across its own versions, as what-router's
  // levels do (_hotKeep), around a page with a field.
  function layoutModule(title) {
    return (hot) => {
      const ctx = _$hot(hot, 1, hot.ownerPath);
      hot.accept(ctx.accept);
      function Layout(props) {
        return h('div', null, h('h1', null, title), () => _hotKeep(props.holder, 'page', () => h('article', null, h('input', { id: 'field' }), h('textarea', { id: 'notes' }))));
      }
      ctx.component('Layout', Layout, title, () => []);
      ctx.done([]);
      return { default: Layout };
    };
  }

  for (const id of ['field', 'notes']) {
    it(`keeps the focus and the selection of the <${id === 'field' ? 'input' : 'textarea'}> in the kept page`, () => {
      const client = hotClient();
      const { default: Layout } = client.load('/Layout.jsx', layoutModule('v1'));
      const holder = {};
      mount(h(Layout, { holder }), '#app');
      const el = document.getElementById(id);
      el.value = 'typed text';
      el.focus();
      el.setSelectionRange(2, 7, 'backward');
      assert.equal(document.activeElement, el);

      client.update('/Layout.jsx', layoutModule('v2'));
      assert.equal(document.querySelector('h1').textContent, 'v2');
      assert.equal(document.getElementById(id), el, 'the page is kept');
      assert.equal(el.value, 'typed text');
      assert.equal(document.activeElement, el, 'the focus stays');
      assert.deepEqual([el.selectionStart, el.selectionEnd, el.selectionDirection], [2, 7, 'backward']);
    });
  }
});
