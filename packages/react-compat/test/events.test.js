import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { installDOM } from '../../../test-utils/dom.js';

const { dom } = installDOM('<!DOCTYPE html><html><body></body></html>');
const win = dom.window;
const { createElement: h, act } = await import('../src/index.js');
const { createRoot, createPortal } = await import('../src/dom.js');
const { h: nativeElement, mount } = await import('what-core');

const roots = [];
function container(parent = document.body) {
  return parent.appendChild(document.createElement('div'));
}
function render(element, host = container()) {
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(element));
  return { host, root };
}
afterEach(() => {
  for (const root of roots.splice(0).reverse()) act(() => root.unmount());
  document.body.replaceChildren();
});

test('capture and bubble are delegated to the root and portal containers', () => {
  const target = container();
  const host = container();
  const seen = [];
  const registered = [];
  for (const boundary of [host, target]) {
    const add = boundary.addEventListener;
    boundary.addEventListener = function (type, listener, options) {
      if (type === 'click') registered.push([boundary, Boolean(options?.capture)]);
      add.call(this, type, listener, options);
    };
  }

  const { root } = render(h('section', { onClickCapture: () => seen.push('parent:capture'), onClick: () => seen.push('parent:bubble') },
    h('button', { onClick: () => seen.push('local') }),
    createPortal(h('button', { onClickCapture: () => seen.push('portal:capture'), onClick: () => seen.push('portal:bubble') }), target)), host);
  host.querySelector('button').click();
  target.querySelector('button').click();
  assert.deepEqual(registered, [[host, true], [host, false], [target, true], [target, false]]);
  assert.deepEqual(seen, ['parent:capture', 'local', 'parent:bubble', 'parent:capture', 'portal:capture', 'portal:bubble', 'parent:bubble']);
  act(() => root.render(h('button')));
  host.querySelector('button').click();
  assert.equal(seen.length, 7);
  assert.equal(target.childElementCount, 0);
});

test('a stopped portal click still reaches native listeners below and on its container', () => {
  const seen = [];
  const target = container();
  const { host, root } = render(h('section', { onClick: () => seen.push('parent') },
    h('div', { id: 'target' })));
  const inside = host.querySelector('#target');
  act(() => root.render(h('section', { onClick: () => seen.push('parent'), onClickCapture: () => seen.push('capture') },
    h('div', { id: 'target', onClick: () => seen.push('DOM parent') }),
    createPortal(h('button', { onClick: (e) => { seen.push('react'); e.stopPropagation(); } }), inside),
    createPortal(h('button', { onClick: () => seen.push('sibling portal') }), target))));
  inside.addEventListener('click', () => seen.push('container'));
  inside.firstElementChild.addEventListener('click', () => seen.push('native'));
  host.addEventListener('click', () => seen.push('root'));
  inside.firstElementChild.click();
  assert.deepEqual(seen, ['capture', 'native', 'react', 'container']);

  // The ancestor root is physically above this portal, but should not
  // dispatch any phase twice or visit the portal container as a React host.
  act(() => root.render(h('section', { onClickCapture: () => seen.push('capture'), onClick: () => seen.push('parent') },
    h('div', { id: 'target', onClick: () => seen.push('DOM parent') }),
    createPortal(h('button', { onClick: () => seen.push('react') }), inside))));
  seen.length = 0;
  inside.firstElementChild.click();
  assert.deepEqual(seen, ['capture', 'native', 'react', 'parent', 'container', 'root']);
});

test('mouse and pointer enter and leave use the common React ancestor across portals', () => {
  const seen = [];
  const target = container();
  const props = (id) => ({
    id,
    onMouseEnter: (e) => seen.push([id, e.type, e.target.id, e.relatedTarget.id]),
    onMouseLeave: (e) => seen.push([id, e.type, e.target.id, e.relatedTarget.id]),
    onPointerEnter: (e) => seen.push([id, e.type, e.target.id, e.relatedTarget.id]),
    onPointerLeave: (e) => seen.push([id, e.type, e.target.id, e.relatedTarget.id]),
  });
  const { host } = render(h('section', props('parent'),
    h('div', props('a')),
    createPortal(h('div', props('b'), h('i', props('c'))), target)));
  const a = host.querySelector('#a');
  const c = target.querySelector('#c');
  for (const [prefix, Event] of [['mouse', win.MouseEvent], ['pointer', win.PointerEvent]]) {
    a.dispatchEvent(new Event(prefix + 'out', { bubbles: true, relatedTarget: c }));
    c.dispatchEvent(new Event(prefix + 'over', { bubbles: true, relatedTarget: a }));
    assert.deepEqual(seen.splice(0), [
      ['a', prefix + 'leave', 'a', 'c'],
      ['b', prefix + 'enter', 'c', 'a'],
      ['c', prefix + 'enter', 'c', 'a'],
    ]);
  }
});

test('wheel and touch listeners are passive in both phases', () => {
  const seen = [];
  const prevent = (e) => {
    e.preventDefault();
    seen.push([e.type, e.isDefaultPrevented()]);
  };
  const { host } = render(h('div', { onWheelCapture: prevent, onTouchStartCapture: prevent, onTouchMoveCapture: prevent },
    h('button', { onWheel: prevent, onTouchStart: prevent, onTouchMove: prevent })));
  for (const type of ['wheel', 'touchstart', 'touchmove']) {
    const e = new win.Event(type, { bubbles: true, cancelable: true });
    host.querySelector('button').dispatchEvent(e);
    assert.equal(e.defaultPrevented, false);
  }
  assert.deepEqual(seen, ['wheel', 'touchstart', 'touchmove'].flatMap((type) => [[type, true], [type, true]]));
});

test('change, double click, focus, blur and scroll map to React dispatch', () => {
  const seen = [];
  const { host } = render(h('div', {
    onChangeCapture: (e) => seen.push('capture:' + e.nativeEvent.type),
    onChange: (e) => seen.push('parent:' + e.type),
    onFocus: (e) => seen.push(e.type),
    onBlur: (e) => seen.push(e.type),
    onDoubleClick: (e) => seen.push(e.type),
    onScrollCapture: () => seen.push('scroll:capture'),
    onScroll: () => seen.push('scroll:parent'),
  },
  h('input', { type: 'checkbox', id: 'box', onClick: () => seen.push('click'), onChange: (e) => seen.push(String(e.target.checked)) }),
  h('input', { type: 'radio', id: 'radio', onChange: (e) => seen.push(String(e.target.checked)) }),
  h('input', { id: 'text', onChange: (e) => seen.push(e.target.value) }),
  h('div', { id: 'scroller', onScroll: () => seen.push('scroll:target') })));
  const box = host.querySelector('#box');
  box.addEventListener('change', () => seen.push('native:change'));
  box.checked = true;
  box.dispatchEvent(new win.Event('change', { bubbles: true }));
  assert.deepEqual(seen.splice(0), ['native:change']);
  box.checked = false;
  box.click();
  host.querySelector('#radio').click();
  const text = host.querySelector('#text');
  text.dispatchEvent(new win.FocusEvent('focusin', { bubbles: true }));
  text.value = 'typed';
  text.dispatchEvent(new win.Event('input', { bubbles: true }));
  text.dispatchEvent(new win.FocusEvent('focusout', { bubbles: true }));
  text.dispatchEvent(new win.MouseEvent('dblclick', { bubbles: true }));
  host.querySelector('#scroller').dispatchEvent(new win.Event('scroll'));
  assert.deepEqual(seen, ['click', 'capture:click', 'true', 'parent:change', 'native:change',
    'capture:click', 'true', 'parent:change', 'focus', 'capture:input', 'typed', 'parent:change',
    'blur', 'dblclick', 'scroll:capture', 'scroll:target']);
});

test('synthetic events retain nativeEvent and state, and scope currentTarget to each handler', () => {
  const seen = [];
  let saved;
  const { host } = render(h('section', { onClick: (e) => {
    seen.push(e.isDefaultPrevented(), e.currentTarget.localName);
    saved = e;
    e.persist();
    e.stopPropagation();
  } }, h('button', { onClick: (e) => {
    seen.push(e.isPropagationStopped(), e.currentTarget.localName);
    e.preventDefault();
  } })));
  const native = new win.MouseEvent('click', { bubbles: true, cancelable: true });
  host.querySelector('button').dispatchEvent(native);
  assert.deepEqual(seen, [false, 'button', true, 'section']);
  assert.equal(saved.nativeEvent, native);
  assert.equal(saved.currentTarget, null);
  assert.equal(saved.isPropagationStopped(), true);
});

test('nested and adjacent React roots keep their paths while native What handlers still run', () => {
  const seen = [];
  const nativeHost = container();
  const dispose = mount(nativeElement('section', { onClick: () => seen.push('native') },
    nativeElement('div', { id: 'react' }), nativeElement('button', { id: 'native-btn', onClick: () => seen.push('native button') })), nativeHost);
  try {
    const { host: outer } = render(h('div', { onClickCapture: () => seen.push('outer:capture'), onClick: () => seen.push('outer:bubble') },
      h('div', { id: 'nested' })), nativeHost.querySelector('#react'));
    const { host: inner } = render(h('button', { onClickCapture: () => seen.push('inner:capture'), onClick: () => seen.push('inner:bubble') }),
      outer.querySelector('#nested'));
    const { host: other } = render(h('button', { onClick: () => seen.push('other') }));
    const tunnel = render(h('section', { onClickCapture: () => seen.push('source:capture'), onClick: () => seen.push('source:bubble') },
      createPortal(h('button', { onClick: () => seen.push('portal') }), inner)));
    assert.equal(tunnel.host.querySelector('button'), null);
    inner.firstElementChild.click();
    inner.lastElementChild.click();
    other.firstElementChild.click();
    nativeHost.querySelector('#native-btn').click();
    assert.deepEqual(seen, [
      'outer:capture', 'inner:capture', 'inner:bubble', 'outer:bubble', 'native',
      'outer:capture', 'source:capture', 'portal', 'source:bubble', 'outer:bubble', 'native',
      'other', 'native button', 'native',
    ]);
  } finally {
    dispose();
  }
});

test('handler errors reach browser error reporting and dispatch continues', () => {
  const seen = [];
  const failure = new Error('input failed');
  function onError(e) {
    e.preventDefault();
    seen.push(e.error);
  }
  win.addEventListener('error', onError);
  try {
    const { host } = render(h('div', { onInput: () => seen.push('parent input'), onChange: () => seen.push('parent change') },
      h('input', { onInput: () => { throw failure; }, onChange: () => seen.push('field change') })));
    const field = host.querySelector('input');
    field.value = 'typed';
    field.dispatchEvent(new win.Event('input', { bubbles: true }));
    assert.deepEqual(seen, [failure, 'parent input', 'field change', 'parent change']);
  } finally {
    win.removeEventListener('error', onError);
  }
});
