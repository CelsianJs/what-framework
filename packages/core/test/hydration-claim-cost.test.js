// What a claim costs while hydrating. A cold page load runs the walk once,
// mostly before the engine has optimized it, so every call into the DOM and
// every object the walk makes for an ordinary claim counts:
//
//   - the key the server put on a component's first element goes without the
//     element's attributes being checked against the template one by one
//     (keepTemplateAttrs), when they are the template's;
//   - a component whose output is one element hands the code that placed it
//     that element, as a client render does, not an array to walk again;
//   - asking whether a DOM node or markup is a vnode asks no other copy of
//     what-core when no other copy has made one (an iterator per question).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';
import { loadCompiled } from '../../../test-utils/load-compiled.js';

installDOM();

const { h, hydrate, mount } = await import('../src/index.js');
const { isVNode } = await import('../src/vnode-renderer.js');
const { _$htemplate, _$claim, _$hcreateComponent } = await import('../src/render.js');
const server = await import('../../server/src/index.js');

const cardsSource = `
  function Card(props) {
    return <div class="card" id={'card-' + props.id}><h3 class="title">{props.title}</h3></div>;
  }
  export function Cards(props) {
    return <section class="cards">{props.cards.map((c) => <Card key={c.id} id={c.id} title={c.title} />)}</section>;
  }`;
const cardsClient = await loadCompiled(cardsSource, { pluginOptions: { hydratable: true } });
const cardsServer = await loadCompiled(cardsSource, { pluginOptions: { generate: 'ssr' } });

function host(html) {
  const el = document.body.appendChild(document.createElement('div'));
  el.innerHTML = html;
  return el;
}

describe('hydration claims', () => {
  it('a component\'s key goes, and its other attributes are the template\'s, with no lookup in the template per attribute', () => {
    const cards = [{ id: 1, title: 'a' }, { id: 2, title: 'b' }, { id: 3, title: 'c' }];
    const el = host(server.renderToHydratableString(h(cardsServer.Cards, { cards })));
    assert.equal(el.querySelectorAll('.card[data-hk]').length, 3);
    const proto = window.Element.prototype;
    const { hasAttribute } = proto;
    // Template nodes are never in the document.
    let templateLookups = 0;
    proto.hasAttribute = function (name) {
      if (!this.isConnected) templateLookups++;
      return hasAttribute.call(this, name);
    };
    const reports = [];
    let stop;
    try {
      stop = hydrate(h(cardsClient.Cards, { cards }), el, { onHydrationError: (r) => reports.push(r.kind) });
    } finally {
      proto.hasAttribute = hasAttribute;
    }
    try {
      assert.deepEqual(reports, []);
      // Template descriptors record data-hk once from t.attributes, so hydration
      // makes zero per-claim hasAttribute() lookups on template nodes.
      assert.equal(templateLookups, 0);
      for (const card of el.querySelectorAll('.card')) {
        assert.equal(card.hasAttribute('data-hk'), false);
        assert.deepEqual(card.getAttributeNames().sort(), ['class', 'id']);
      }
      assert.equal(el.querySelector('section').hasAttribute('data-hk'), false);
    } finally {
      stop();
      el.remove();
    }
  });

  it('a component whose output is one element hands that element to the code placing it, as a client render does', () => {
    const tmpl = _$htemplate('<div class=one>');
    const Card = () => _$claim(tmpl, 0);
    let placed;
    let mounted;
    const Page = () => (placed = _$hcreateComponent(Card, {}, [], undefined));
    const el = host(server.renderToHydratableString(h(() => h(() => h('div', { class: 'one' })))));
    const server0 = el.querySelector('.one');
    const stop = hydrate(h(Page), el);
    try {
      assert.equal(placed, server0);
      const fresh = document.body.appendChild(document.createElement('div'));
      const unmount = mount(h(() => (mounted = _$hcreateComponent(Card, {}, [], undefined))), fresh);
      assert.equal(mounted, fresh.querySelector('.one'));
      unmount();
      fresh.remove();
    } finally {
      stop();
      el.remove();
    }
  });

  it('asking whether a DOM node is a vnode asks no other copy\'s brand when none has made one', () => {
    h('i', null);
    const key = Symbol.for('what-core.vnode.v1');
    const brands = globalThis[key];
    assert.equal(brands.size, 1);
    let asked = 0;
    class Counting extends Set {
      [Symbol.iterator]() {
        asked++;
        return super[Symbol.iterator]();
      }
    }
    globalThis[key] = new Counting(brands);
    try {
      assert.equal(isVNode(document.createElement('div')), false);
      assert.equal(isVNode({ tag: 'div', props: {} }), false);
      assert.equal(isVNode(h('b', null)), true);
      assert.equal(asked, 0);
      // Another copy's vnode is still one.
      const foreign = { foreign: true };
      globalThis[key].add((value) => value === foreign);
      assert.equal(isVNode(foreign), true);
      assert.equal(asked, 1);
    } finally {
      globalThis[key] = brands;
    }
  });
});
