// A `key` on an h() vnode or an automatic-JSX-runtime one outside a list
// starts it again as compiled JSX's does (packages/compiler/test/lone-key.test.js):
// a new instance whenever the key's value changes, the old one disposed (its
// cleanups run, its DOM removed), the new one run fresh in the same place, and
// the same value rebuilding nothing. Where the vnode is made once (a component
// body), the key that can change is a signal: `h(Edit, { key: id })`,
// `<Edit key={id} />`. Where a reactive child makes it again on each run,
// `() => h(Edit, { key: id() })`, the vnode is the one row of a keyed list:
// the same key keeps the instance while its vnode renders what the last one
// did (the rule of a keyed vnode row), and another key builds it again. An
// element with a key is built again the same way. A key that cannot change
// costs nothing. The client, both server renderers, and hydration of each.
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { installDOM } from '../../../test-utils/dom.js';

const { document, window, cleanup } = installDOM();
after(cleanup);

const { h, Fragment, mount, flushSync, signal, useState, onCleanup, getDiagnostics, clearDiagnostics } = await import('what-framework');
const { jsx } = await import('what-framework/jsx-runtime');
const { hydrate } = await import('what-core/render');
const { renderToString, renderToHydratableString, renderToStringAsync } = await import('what-server');

const id = signal(1);
const tone = signal('x');
const show = signal(true);
const log = { built: [], cleaned: [] };

function reset() {
  id(1); tone('x'); show(true);
  flushSync();
  log.built.length = 0;
  log.cleaned.length = 0;
}

function Edit(props) {
  const [first] = useState(props.seed);
  log.built.push(first());
  const [text, setText] = useState(props.seed);
  onCleanup(() => log.cleaned.push(first()));
  return h('b', { class: 'e', 'data-tone': () => tone(), onClick: () => setText(text() + '!') }, () => text());
}
function Card(props) { return h('section', { class: 'card' }, props.header, props.children); }

// The same page written with h() and with the automatic JSX runtime
// (jsx(type, props, key), what a buildless JSX file compiles to).
const spellings = {
  'h()': (tag, props, key, ...children) => h(tag, key === undefined ? props : { ...props, key }, ...children),
  'the JSX runtime': (tag, props, key, ...children) => jsx(tag, children.length === 0 ? props : { ...props, children: children.length === 1 ? children[0] : children }, key),
};

function page(e) {
  const Root = () => e(Edit, { seed: 'r' }, id);
  const Field = () => e('input', { class: 'i' }, id);
  return () => e('main', {}, undefined,
    e('div', { class: 'child' }, undefined, e(Edit, { seed: 'c' }, id), 'tail'),
    e('div', { class: 'root' }, undefined, e(Root, {})),
    e('div', { class: 'tern' }, undefined, () => (show() ? e(Edit, { seed: 't' + id() }, id()) : e('em', {}, undefined, 'none'))),
    e('div', { class: 'and' }, undefined, () => show() && e(Edit, { seed: 'a' + id() }, id())),
    e('div', { class: 'reads' }, undefined, () => (tone(), e(Edit, { seed: 'w' }, id()))),
    e('div', { class: 'frag' }, undefined, e(Fragment, {}, undefined, e('i', {}, undefined, 'f'), e(Edit, { seed: 'f' }, id), e('i', {}, undefined, 'g'))),
    e('div', { class: 'kids' }, undefined, e(Card, {}, undefined, e(Edit, { seed: 'k' }, id))),
    e('div', { class: 'slot' }, undefined, e(Card, { header: e(Edit, { seed: 's' }, id) })),
    e('p', { class: 'el-child' }, undefined, e('input', { class: 'i' }, id), 'tail'),
    e('p', { class: 'el-root' }, undefined, e(Field, {})),
    e('p', { class: 'el-arm' }, undefined, () => (show() ? e('input', { class: 'i' }, id()) : null)),
    e('p', { class: 'fixed' }, undefined, e(Edit, { seed: 'x' }, 'a'), e('input', { class: 'i' }, 'b')),
  );
}

const POSITIONS = ['child', 'root', 'tern', 'and', 'reads', 'frag', 'kids', 'slot'];
const FIELDS = ['el-child', 'el-root', 'el-arm'];

const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
const at = (host, position) => host.querySelector(`.${position} .e`);
const seedOf = (p) => (p === 'tern' || p === 'and' ? `${p[0]}1` : p === 'reads' ? 'w' : p === 'root' ? 'r' : p[0]);

// Every position: the key's change starts the component again there; a write
// that leaves its value as it was, a change of what it shows, and a run of
// the reactive child around it for another reason do not.
function checkRestarts(host) {
  const before = Object.fromEntries(POSITIONS.map((p) => [p, at(host, p)]));
  for (const p of POSITIONS) click(before[p]);
  flushSync();
  for (const p of POSITIONS) assert.match(before[p].textContent, /!$/, `${p}: its state changed`);
  log.built.length = 0;

  id(1); tone('y'); flushSync();
  for (const p of POSITIONS) {
    assert.equal(at(host, p), before[p], `${p}: the same key keeps the instance`);
    assert.match(before[p].textContent, /!$/, `${p}: and its state`);
    assert.equal(before[p].getAttribute('data-tone'), 'y', `${p}: what it shows follows`);
  }
  assert.deepEqual(log.built, []);
  assert.deepEqual(log.cleaned, []);

  id(2); flushSync();
  for (const p of POSITIONS) {
    const now = at(host, p);
    assert.notEqual(now, before[p], `${p}: a new key builds a new instance`);
    assert.equal(before[p].isConnected, false, `${p}: the old one's DOM is gone`);
    assert.doesNotMatch(now.textContent, /!/, `${p}: the new one runs fresh, with its own state`);
  }
  assert.deepEqual([...log.cleaned].sort(), POSITIONS.map(seedOf).sort(), 'every old instance ran its cleanups');
  assert.equal(log.built.length, POSITIONS.length);
  assert.equal(host.querySelector('.child').textContent, 'ctail', 'in the same place');
  assert.equal(host.querySelector('.frag').textContent, 'ffg');
  assert.equal(host.querySelector('.tern .e').textContent, 't2');
}

// An element with a key outside a list follows the same rule: a new key is a
// new element, what was typed in the old one gone.
function checkElements(host) {
  const field = (p) => host.querySelector(`.${p} .i`);
  const before = Object.fromEntries(FIELDS.map((p) => [p, field(p)]));
  for (const p of FIELDS) before[p].value = 'typed';
  id(id()); tone('z'); flushSync();
  for (const p of FIELDS) {
    assert.equal(field(p), before[p], `${p}: the same key keeps the element`);
    assert.equal(field(p).value, 'typed', `${p}: and what was typed`);
  }
  id(id() + 1); flushSync();
  for (const p of FIELDS) {
    assert.notEqual(field(p), before[p], `${p}: a new key builds a new element`);
    assert.equal(before[p].isConnected, false, `${p}: the old one is gone`);
    assert.equal(field(p).value, '', `${p}: the new one is fresh`);
  }
  assert.equal(host.querySelector('.el-child').lastChild.textContent, 'tail', 'in the same place');
}

// A key that cannot change (a value where the vnode is made once) is never
// read: the vnode renders as it does without one.
function checkFixed(host) {
  const fixed = host.querySelector('.fixed');
  const kept = [fixed.querySelector('.e'), fixed.querySelector('.i')];
  id(id() + 1); flushSync();
  assert.deepEqual([fixed.querySelector('.e'), fixed.querySelector('.i')], kept);
}

for (const [spelling, e] of Object.entries(spellings)) {
  describe(`a key outside a list, written with ${spelling}`, () => {
    const view = page(e);

    it('in every position, a new key value starts the component or element again in place; the same value builds nothing', () => {
      reset();
      const host = document.body.appendChild(document.createElement('div'));
      clearDiagnostics();
      const stop = mount(view(), host);
      checkRestarts(host);
      checkElements(host);
      checkFixed(host);
      assert.deepEqual(getDiagnostics().events.map((d) => d.code), [], 'development reports nothing: a new key is a new instance, not lost state');
      show(false); flushSync();
      assert.equal(host.querySelector('.tern').textContent, 'none');
      assert.equal(host.querySelector('.and').textContent, '');
      id(9); show(true); flushSync();
      assert.equal(at(host, 'tern').textContent, 't9', 'an arm shown again is a new instance with the current key');
      const cleaned = log.cleaned.length;
      stop();
      assert.ok(log.cleaned.length > cleaned, 'unmounting disposes the keyed instances');
      host.remove();
    });

    it('a key that cannot change costs nothing: the same DOM as no key', () => {
      reset();
      const keyed = document.createElement('div');
      const plain = document.createElement('div');
      const stops = [
        mount(e('p', {}, undefined, e(Edit, { seed: 'x' }, 'a'), e('input', { class: 'i' }, 7)), keyed),
        mount(e('p', {}, undefined, e(Edit, { seed: 'x' }), e('input', { class: 'i' })), plain),
      ];
      assert.equal(keyed.innerHTML, plain.innerHTML);
      for (const stop of stops) stop();
    });

    it('the server renders what the unkeyed component renders; its hydratable output brackets a key that can change', async () => {
      reset();
      const html = renderToString(view());
      assert.match(html, /<div class="child"><b class="e" data-tone="x">c<\/b>tail<\/div>/);
      assert.match(html, /<p class="el-child"><input class="i">tail<\/p>/);
      assert.match(html, /<p class="fixed"><b class="e" data-tone="x">x<\/b><input class="i"><\/p>/);
      const hydratable = renderToHydratableString(view());
      const one = (position, inner) => new RegExp(`<div class="${position}"><!--\\$--><!--\\[\\]--><!--k:[^>]+-->${inner}<!--/\\[\\]--><!--/\\$-->`);
      assert.match(hydratable, one('child', '<b data-hk="\\d+" class="e" data-tone="x"><!--\\$-->c<!--/\\$--></b>'), 'a key that can change: a reactive child that shows a keyed list of one');
      assert.match(hydratable, one('reads', '<b data-hk="\\d+" class="e" data-tone="x"><!--\\$-->w<!--/\\$--></b>'));
      const salted = (text) => text.replace(/<!--k:[^>]*-->/g, '<!--k-->');
      assert.equal(salted((await renderToStringAsync(view())).body), salted(hydratable), 'the stream renderer writes the same, under a salt of its own');
    });

    for (const [renderer, render] of [['renderToHydratableString', async (v) => renderToHydratableString(v)], ['the stream renderer', async (v) => (await renderToStringAsync(v)).body]]) {
      it(`hydration of ${renderer}'s output adopts every keyed vnode with no mismatch, and a key change after it starts each one again`, async () => {
        reset();
        const html = await render(view());
        reset();
        const host = document.body.appendChild(document.createElement('div'));
        host.innerHTML = html;
        const before = [...host.querySelectorAll('*')];
        clearDiagnostics();
        const errors = [];
        const stop = hydrate(view, host, { onHydrationError: (err) => errors.push(err) });
        flushSync();
        assert.deepEqual(errors, []);
        assert.deepEqual(getDiagnostics().events.filter((d) => d.code === 'ERR_HYDRATION_MISMATCH'), []);
        assert.deepEqual([...host.querySelectorAll('*')], before, 'every server node adopted');
        assert.deepEqual(log.cleaned, []);
        checkRestarts(host);
        checkElements(host);
        checkFixed(host);
        stop();
        host.remove();
      });
    }
  });
}
