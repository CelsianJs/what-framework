import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installDOM } from '../../../test-utils/dom.js';

installDOM();
const { mount } = await import('../src/dom.js');
const { h } = await import('../src/h.js');
const { clearCache, getQueryData, prefetchQuery, setQueryData, useQuery } = await import('../src/data.js');

for (const liveCount of [40, 220]) {
  test(`cache eviction preserves ${liveCount} subscribed queries during churn`, async () => {
    clearCache();
    const queries = [];
    const unmount = mount(h(() => {
      for (let i = 0; i < liveCount; i++) {
        queries.push(useQuery({ queryKey: 'live-' + i, queryFn: async () => i, enabled: false }));
      }
      return h('p', {});
    }, {}), document.createElement('div'));
    try {
      for (let i = 0; i < 500; i++) setQueryData('inactive-' + i, i);
      const retained = Array.from({ length: 500 }, (_, i) => getQueryData('inactive-' + i))
        .filter(value => value !== undefined);
      assert.ok(retained.length <= Math.max(1, 200 - liveCount));
      assert.equal(getQueryData('inactive-499'), 499);
      for (let i = 0; i < liveCount; i++) {
        setQueryData('live-' + i, i);
        assert.equal(queries[i].data(), i);
      }
    } finally {
      unmount();
    }
    await Promise.resolve();
    const retainedAfterUnmount = queries.filter((_, i) => getQueryData('live-' + i) !== undefined);
    assert.ok(retainedAfterUnmount.length <= 200);
    clearCache();
  });
}

test('pending prefetch restores an evicted entry and respects a replacement entry', async () => {
  clearCache();
  let resolve;
  const response = new Promise(done => { resolve = done; });
  const restore = prefetchQuery('restore', () => response);
  const replaced = prefetchQuery('replaced', () => response);
  for (let i = 0; i < 250; i++) setQueryData('inactive-' + i, i);
  assert.equal(getQueryData('restore'), undefined);
  assert.equal(getQueryData('replaced'), undefined);
  setQueryData('replaced', 'new value');
  resolve(42);
  assert.deepEqual(await Promise.all([restore, replaced]), [42, 42]);
  assert.equal(getQueryData('restore'), 42);
  assert.equal(getQueryData('replaced'), 'new value');
});

test('clearing the cache while a prefetch is pending keeps its result out of the cache', async () => {
  let resolve;
  const pending = prefetchQuery('detail', () => new Promise(done => { resolve = done; }));
  clearCache();
  setQueryData('detail', 'new session');
  resolve('old session');
  assert.equal(await pending, 'old session');
  assert.equal(getQueryData('detail'), 'new session');
});
