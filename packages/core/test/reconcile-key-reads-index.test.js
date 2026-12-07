// A key function that reads the index makes a row's key part position, as in
// key={`${t.term}-${i}`}: when an item moves, its key changes, so its row is
// built again. The reconciler told such keys apart by `keyFn.length > 1`, but
// a rest or default parameter does not count in `length` (`(...a) => …` is 0,
// `(item, i = 0) => …` is 1), and `arguments` not at all. Those keys took the
// paths that match rows by item, and kept rows whose keys had changed.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

installDOM();

const { signal, effect, flushSync } = await import('../src/reactive.js');
const { mapArray } = await import('../src/render.js');

function list(ids, key) {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const byId = new Map([...ids, 'f'].map((id) => [id, { id }]));
  const items = signal(ids.map((id) => byId.get(id)));
  const Row = (item) => {
    const row = document.createElement('p');
    row.appendChild(document.createTextNode(''));
    const text = row.firstChild;
    // The accessor form: the row stays and its item changes under it.
    effect(() => { text.data = item().id; });
    return row;
  };
  mapArray(items, (item) => Row(item), { key })(el, null);
  flushSync();
  return {
    rows: () => [...el.children],
    show(next) {
      items(next.map((id) => byId.get(id)));
      flushSync();
    },
    remove: () => el.remove(),
  };
}

describe('a key function that reads the index through a rest or default parameter or arguments', () => {
  const keys = {
    '(item, i) => …': (item, i) => `${item.id}-${i}`,
    '(...a) => …': (...a) => `${a[0].id}-${a[1]}`,
    '(item, i = 0) => …': (item, i = 0) => `${item.id}-${i}`,
    'function (item) { … arguments[1] }': function (item) { return `${item.id}-${arguments[1]}`; },
  };
  const cases = [
    // [next order, which rows keep their key (and so their node)]
    ['an item moved forward', ['b', 'c', 'a', 'd', 'e'], [false, false, false, true, true]],
    ['an item moved back', ['a', 'd', 'b', 'c', 'e'], [true, false, false, false, true]],
    ['the first dropped and one added at the end', ['b', 'c', 'd', 'e', 'f'], [false, false, false, false, false]],
  ];
  for (const [name, key] of Object.entries(keys)) {
    for (const [what, next, kept] of cases) {
      it(`${name}: ${what} rebuilds every row whose key changed`, () => {
        const l = list(['a', 'b', 'c', 'd', 'e'], key);
        try {
          const before = l.rows();
          l.show(next);
          const after = l.rows();
          assert.deepEqual(after.map((row) => row.textContent), next);
          assert.deepEqual(after.map((row, i) => row === before[i]), kept, `${next}: rows kept by position`);
          for (const [i, row] of after.entries()) {
            if (!kept[i]) assert.equal(before.includes(row), false, `${next}: row ${i} (${row.textContent}) reused under a changed key`);
          }
        } finally {
          l.remove();
        }
      });
    }
  }

  it('a key that ignores the index still moves the row with its item', () => {
    const l = list(['a', 'b', 'c', 'd', 'e'], (item) => item.id);
    try {
      const before = l.rows();
      l.show(['b', 'c', 'a', 'd', 'e']);
      assert.deepEqual(l.rows(), [before[1], before[2], before[0], before[3], before[4]]);
      assert.deepEqual(l.rows().map((row) => row.textContent), ['b', 'c', 'a', 'd', 'e']);
    } finally {
      l.remove();
    }
  });
});
