// A keyed reorder moves the fewest rows it can: every row outside one longest
// run of rows that kept their relative order. A row moved without need loses
// what a move takes from it in browsers without Element.moveBefore (the focus
// and caret of a field, a playing video, an iframe's page) and costs layout.
// The order of the DOM alone cannot show an extra move, so this counts them,
// against a reference longest-increasing-subsequence, over seeded random
// permutations.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

installDOM();

const { signal, flushSync } = await import('../src/reactive.js');
const { mapArray } = await import('../src/render.js');

const moved = [];
let realInsertBefore;

before(() => {
  realInsertBefore = Node.prototype.insertBefore;
  Node.prototype.insertBefore = function insertBefore(node, ref) {
    if (node.isConnected && node.localName === 'p') moved.push(node.dataset.id);
    return realInsertBefore.call(this, node, ref);
  };
});

after(() => {
  Node.prototype.insertBefore = realInsertBefore;
});

// Length of the longest strictly increasing subsequence, O(n^2).
function lisLength(seq) {
  const best = seq.map(() => 1);
  for (let i = 0; i < seq.length; i++) {
    for (let j = 0; j < i; j++) if (seq[j] < seq[i] && best[j] + 1 > best[i]) best[i] = best[j] + 1;
  }
  return Math.max(0, ...best);
}

function random(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

function shuffled(ids, rand) {
  const out = ids.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function list(ids) {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const byId = new Map(ids.map((id) => [id, { id }]));
  const items = signal(ids.map((id) => byId.get(id)));
  const Row = (item) => {
    const row = document.createElement('p');
    row.dataset.id = item.id;
    return row;
  };
  mapArray(items, Row, { key: (item) => item.id, raw: true })(el, null);
  flushSync();
  return {
    order: () => [...el.children].map((n) => n.dataset.id),
    show(next) {
      moved.length = 0;
      items(next.map((id) => byId.get(id)));
      flushSync();
      return moved.slice();
    },
    remove: () => el.remove(),
  };
}

describe('keyed reorder: fewest moves', () => {
  it('moves only the rows outside a longest kept run, for 300 random permutations', () => {
    const rand = random(0x5eed);
    for (let round = 0; round < 300; round++) {
      const size = 2 + Math.floor(rand() * 11);
      const ids = Array.from({ length: size }, (_, i) => String(i));
      const next = shuffled(ids, rand);
      const l = list(ids);
      try {
        const rows = l.show(next);
        assert.deepEqual(l.order(), next, `order for ${next}`);
        const expected = size - lisLength(next.map(Number));
        assert.equal(rows.length, expected, `${ids} -> ${next}: moved ${rows} (${rows.length}), fewest is ${expected}`);
      } finally {
        l.remove();
      }
    }
  });

  it('keeps a run whose first row the binary search placed second', () => {
    // seq 2 3 0 1 4: the LIS 2 3 4 or 0 1 4 needs the predecessor of a row
    // placed at tails[1]; dropping it moves one row more than needed.
    const l = list(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    try {
      const rows = l.show(['a', 'd', 'e', 'b', 'c', 'f', 'g']);
      assert.deepEqual(l.order(), ['a', 'd', 'e', 'b', 'c', 'f', 'g']);
      assert.equal(rows.length, 2, `moved ${rows}`);
    } finally {
      l.remove();
    }
  });
});
