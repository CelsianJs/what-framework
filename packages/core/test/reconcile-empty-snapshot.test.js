import { it } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

installDOM();

const { flushSync, h, hydrate, mount, signal } = await import('what-framework');
const { mapArray } = await import('what-framework/render');
const { renderToHydratableString } = await import('what-framework/server');

for (const render of [mount, hydrate]) {
  for (const startsEmpty of [true, false]) {
    it(`${render === mount ? 'mount' : 'hydrate'}: refills a keyed list after mutating ${startsEmpty ? 'its initial' : 'a later'} empty array`, () => {
      const empty = [];
      const items = signal(startsEmpty ? empty : [{ id: 'old', label: 'Old' }]);
      const tree = () => h('ul', {}, mapArray(items,
        (item) => h('li', {}, () => item().label),
        { key: (item) => item.id },
      ));
      const host = document.createElement('main');
      if (render === hydrate) host.innerHTML = renderToHydratableString(tree());
      const stop = render(tree(), host);
      const publish = (next) => {
        items(next);
        flushSync();
      };
      const labels = () => Array.from(host.querySelectorAll('li'), (row) => row.textContent);

      try {
        if (!startsEmpty) {
          assert.deepEqual(labels(), ['Old']);
          publish(empty);
        }
        assert.deepEqual(labels(), []);

        empty.push({ id: 'a', label: 'A' });
        publish([...empty]);
        assert.deepEqual(labels(), ['A']);
        const first = host.querySelector('li');

        publish([{ id: 'b', label: 'B' }, { id: 'a', label: 'Updated A' }]);
        assert.deepEqual(labels(), ['B', 'Updated A']);
        assert.equal(host.querySelectorAll('li')[1], first);

        publish([]);
        assert.deepEqual(labels(), []);
      } finally {
        stop();
      }
    });
  }
}
