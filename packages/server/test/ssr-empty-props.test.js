// A component vnode made with no props (`h(Comp, null, child)`, compiled
// `<>...</>`) holds h()'s one shared empty props object. Every renderer hands
// the component a fresh plain object instead (html.js _componentProps), with
// its children, so a component that writes to its props changes nothing
// another vnode reads.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { h, Fragment } from 'what-core';
import { ssrFragment } from '../src/ssr-runtime.js';
import { renderToString, renderToHydratableString, renderToStream } from '../src/index.js';
import { collect, content } from './stream-helpers.js';

const RENDERERS = {
  string: (node) => renderToString(node),
  hydratable: (node) => content(renderToHydratableString(node)),
  stream: async (node) => content(await collect(renderToStream(node, { onError: () => {} }))),
};

describe('component props from a vnode made with none', () => {
  it('are a fresh plain object with the children, in every renderer', async () => {
    for (const [name, render] of Object.entries(RENDERERS)) {
      const seen = [];
      const Comp = (props) => {
        seen.push(props);
        return h('b', null, props.children);
      };
      assert.equal(await render(h('div', null, h(Comp, null, 'x'), h(Comp, null))), '<div><b>x</b><b></b></div>', name);
      assert.equal(seen.length, 2, name);
      assert.notEqual(seen[0], seen[1], name);
      assert.equal(Object.getPrototypeOf(seen[0]), Object.prototype, name);
      assert.deepEqual(Object.keys(seen[0]), ['children'], name);
      assert.deepEqual(Object.keys(seen[1]), [], name);
    }
  });

  it('can be written to without reaching another vnode', async () => {
    for (const [name, render] of Object.entries(RENDERERS)) {
      const Writer = (props) => {
        props.title = 'leaked';
        return h('i', null, props.children);
      };
      assert.equal(await render(h(Writer, null, 'w')), '<i>w</i>', name);
      assert.equal(await render(h(Writer, null)), '<i></i>', name);
      assert.equal(await render(h('p', null, 'clean')), '<p>clean</p>', name);
      assert.equal(h(Fragment, null).props.title, undefined, name);
    }
  });

  it('hand a compiled fragment its children as h() does', async () => {
    for (const [name, render] of Object.entries(RENDERERS)) {
      const thunk = () => 'reactive';
      assert.equal(await render(ssrFragment(['a', thunk])), await render(h(Fragment, null, 'a', thunk)), name);
      assert.equal(await render(ssrFragment([])), '', name);
    }
  });
});
