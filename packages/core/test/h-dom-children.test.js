// Regression: h(Component, props, ...children) where a child is a live DOM
// node (e.g. when JSX has been pre-realized by the compiler before being
// handed to a wrapper component like Link). Before the fix, the DOM node
// was stringified to "[object HTMLDivElement]".

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { h, _jsxVNode } from '../src/h.js';

describe('h() child handling', () => {
  it('preserves a DOM node child as-is (single-child path)', () => {
    // Fake DOM node — duck-typed via nodeType, matching the new contract.
    const fakeDom = { nodeType: 1, nodeName: 'DIV' };
    const vnode = h('a', { href: '/x' }, fakeDom);
    assert.equal(vnode.children.length, 1);
    assert.strictEqual(vnode.children[0], fakeDom);
  });

  it('preserves multiple DOM node children (multi-child path)', () => {
    const a = { nodeType: 1, nodeName: 'DIV' };
    const b = { nodeType: 1, nodeName: 'BUTTON' };
    const vnode = h('a', null, a, b);
    assert.equal(vnode.children.length, 2);
    assert.strictEqual(vnode.children[0], a);
    assert.strictEqual(vnode.children[1], b);
  });

  it('preserves a DOM node nested inside an array child', () => {
    const a = { nodeType: 1, nodeName: 'DIV' };
    const vnode = h('a', null, [a, 'literal']);
    assert.equal(vnode.children.length, 2);
    assert.strictEqual(vnode.children[0], a);
    assert.equal(vnode.children[1], 'literal');
  });

  it('keeps an empty array child independent after its proxy revokes during traversal', () => {
    for (const make of [child => h('div', null, child), child => _jsxVNode('div', {}, child, null)]) {
      const { proxy, revoke } = Proxy.revocable([], {
        get(target, prop) {
          if (prop === 'length') revoke();
          return target[prop];
        },
      });
      const { children } = make(proxy);
      assert.deepEqual(children, []);
      assert.notStrictEqual(children, make(undefined).children);
    }
  });

  it('keeps a plain object child as it is; renderers write it as text', async () => {
    const plain = { foo: 'bar' };
    const vnode = h('a', null, plain);
    assert.equal(vnode.children.length, 1);
    assert.strictEqual(vnode.children[0], plain);
    const { installDOM } = await import('../../../test-utils/dom.js');
    const env = installDOM();
    try {
      const { createDOM } = await import('../src/dom.js');
      const el = createDOM(vnode);
      assert.equal(el.outerHTML, '<a>[object Object]</a>');
    } finally {
      env.cleanup();
    }
  });

  it('passes vnodes through', () => {
    const child = h('span', null);
    const vnode = h('div', null, child);
    assert.strictEqual(vnode.children[0], child);
  });
});
