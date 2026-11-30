// A `key` on an h() or automatic-JSX-runtime vnode that is a getter, a
// function that takes nothing (`h(Edit, { key: () => doc().id })`), is read
// where the vnode is placed as a signal key is (vnode-lone-key.test.js): a new
// value builds it again in place, the same value keeps it. A function that
// takes an argument stays a prop: <For key={(item) => item.id}>. On the
// client, on the server, and through hydration.
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { installDOM } from '../../../test-utils/dom.js';

const { document, cleanup } = installDOM();
after(cleanup);

const { h, For, mount, flushSync, signal, useState } = await import('what-framework');
const { jsx } = await import('what-framework/jsx-runtime');
const { hydrate } = await import('what-core/render');
const { renderToHydratableString } = await import('what-server');

const doc = signal({ id: 1 });
let built = 0;
function Edit() {
  built++;
  const [text, setText] = useState('x');
  return h('b', { class: 'e', onClick: () => setText(text() + '!') }, () => text());
}

const spellings = {
  'h()': () => h('main', null, h(Edit, { key: () => doc().id })),
  'the JSX runtime': () => jsx('main', { children: jsx(Edit, {}, () => doc().id) }),
};

function steps(host) {
  const first = host.querySelector('.e');
  first.click();
  flushSync();
  assert.equal(first.textContent, 'x!');
  doc({ id: 1 });
  flushSync();
  assert.equal(host.querySelector('.e'), first, 'the same key keeps the instance');
  doc({ id: 2 });
  flushSync();
  const next = host.querySelector('.e');
  assert.notEqual(next, first, 'a new key builds it again');
  assert.equal(next.textContent, 'x');
  assert.equal(first.isConnected, false);
}

describe('a getter key', () => {
  for (const [name, page] of Object.entries(spellings)) {
    it(`${name}: a new value builds the vnode again in place, the same value keeps it`, () => {
      doc({ id: 1 });
      built = 0;
      const host = document.body.appendChild(document.createElement('div'));
      const stop = mount(h(page), host);
      try {
        assert.equal(built, 1);
        steps(host);
        assert.equal(built, 2);
      } finally {
        stop();
        host.remove();
      }
    });

    it(`${name}: the server brackets it as a key that can change, and hydration adopts it`, () => {
      doc({ id: 1 });
      const html = renderToHydratableString(h(page));
      assert.match(html, /<main[^>]*><!--\$-->.*<b[^>]*class="e"/);
      const host = document.body.appendChild(document.createElement('div'));
      host.innerHTML = html;
      const server = host.querySelector('.e');
      const problems = [];
      const stop = hydrate(h(page), host, { onHydrationError: (info) => problems.push(info) });
      try {
        assert.deepEqual(problems, []);
        assert.equal(host.querySelector('.e'), server, 'the server\'s node is adopted');
        steps(host);
      } finally {
        stop();
        host.remove();
      }
    });
  }

  it('a function that takes an argument is still a prop: <For key>', () => {
    const items = signal([{ id: 1, name: 'a' }, { id: 2, name: 'b' }]);
    const host = document.body.appendChild(document.createElement('div'));
    const stop = mount(h(For, { each: items, key: (item) => item.id }, (item) => h('li', null, () => item().name)), host);
    try {
      const rows = [...host.querySelectorAll('li')];
      items([{ id: 2, name: 'b' }, { id: 1, name: 'a' }]);
      flushSync();
      assert.deepEqual([...host.querySelectorAll('li')], [rows[1], rows[0]], 'rows keep their nodes by the key');
    } finally {
      stop();
      host.remove();
    }
  });
});
