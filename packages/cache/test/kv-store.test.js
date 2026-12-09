import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createKvStore } from '../src/stores/kv-store.js';
import { createKvStore as exported } from '../src/index.js';

const entry = (over = {}) => ({ html: '<p>x</p>', head: '', state: null, tags: [], path: '/p', ...over });

// A Workers KV namespace in memory: get/put/delete, and a paged list().
function fakeKv({ pageSize = 2 } = {}) {
  const data = new Map();
  const puts = [];
  return {
    data,
    puts,
    async get(name) {
      return data.has(name) ? data.get(name) : null;
    },
    async put(name, value, options) {
      puts.push({ name, options });
      data.set(name, value);
    },
    async delete(name) {
      data.delete(name);
    },
    async list({ prefix = '', cursor } = {}) {
      const names = [...data.keys()].filter((name) => name.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const keys = names.slice(start, start + pageSize).map((name) => ({ name }));
      const next = start + pageSize;
      return next < names.length ? { keys, list_complete: false, cursor: String(next) } : { keys, list_complete: true };
    },
  };
}

describe('kv store', () => {
  it('is exported from what-isr', () => {
    assert.equal(exported, createKvStore);
  });

  it('set/get round-trips, and get returns null for a missing key', async () => {
    const s = createKvStore({ namespace: fakeKv() });
    await s.set('k', entry({ html: '<i>kv</i>' }));
    assert.equal((await s.get('k')).html, '<i>kv</i>');
    assert.equal(await s.get('nope'), null);
  });

  it('reads the binding lazily from a function', async () => {
    let ns = null;
    const s = createKvStore({ namespace: () => ns });
    await assert.rejects(s.get('k'), /KV namespace binding is missing/);
    ns = fakeKv();
    await s.set('k', entry());
    assert.equal((await s.get('k')).html, '<p>x</p>');
  });

  it('requires a namespace', () => {
    assert.throws(() => createKvStore(), /createKvStore requires \{ namespace \}/);
  });

  it('deleteByTag removes every entry with the tag, across list pages, and returns their keys', async () => {
    const kv = fakeKv({ pageSize: 1 });
    const s = createKvStore({ namespace: kv });
    await s.set('a', entry({ tags: ['posts'], path: '/a' }));
    await s.set('b', entry({ tags: ['posts', 'home'], path: '/b' }));
    await s.set('c', entry({ tags: ['home'], path: '/c' }));

    assert.deepEqual((await s.deleteByTag('posts')).sort(), ['a', 'b']);
    assert.equal(await s.get('a'), null);
    assert.equal(await s.get('b'), null);
    assert.equal((await s.get('c')).path, '/c');
    // b's other markers went with it, so a later purge does not name it.
    assert.deepEqual(await s.deleteByTag('home'), ['c']);
  });

  it('deleteByPath removes the path\'s entries', async () => {
    const s = createKvStore({ namespace: fakeKv() });
    await s.set('x1', entry({ path: '/blog/a:b' }));
    await s.set('x2', entry({ path: '/blog' }));
    assert.deepEqual(await s.deleteByPath('/blog/a:b'), ['x1']);
    assert.deepEqual(await s.keys(), ['x2']);
  });

  it('re-setting a key moves its index entries', async () => {
    const s = createKvStore({ namespace: fakeKv() });
    await s.set('k', entry({ tags: ['old'] }));
    await s.set('k', entry({ tags: ['new'] }));
    assert.deepEqual(await s.deleteByTag('old'), []);
    assert.deepEqual(await s.deleteByTag('new'), ['k']);
  });

  it('expires an entry after its swr window, never under 60 seconds, and keeps durable entries', async () => {
    const kv = fakeKv();
    const s = createKvStore({ namespace: kv });
    const now = Date.now();
    await s.set('short', entry({ expiresAt: now + 5_000, swrWindow: 0 }));
    await s.set('long', entry({ expiresAt: now + 300_000, swrWindow: 60, tags: ['t'] }));
    await s.set('durable', entry({ expiresAt: Infinity }));
    const options = (name) => kv.puts.find((put) => put.name === name).options;
    assert.deepEqual(options('what:cache:short'), { expirationTtl: 60 });
    assert.ok(options('what:cache:long').expirationTtl >= 359);
    assert.deepEqual(options('what:tag:t:long'), options('what:cache:long'));
    assert.equal(options('what:cache:durable'), undefined);
  });

  it('redacts vary segments before they reach KV', async () => {
    const kv = fakeKv();
    const s = createKvStore({ namespace: kv });
    const key = '/account\u0000vary:cookie=session=secret-token';
    await s.set(key, entry());
    assert.equal((await s.get(key)).html, '<p>x</p>');
    for (const name of kv.data.keys()) assert.doesNotMatch(name, /secret-token/);
  });

  it('names KV keys without control characters, and still returns the original keys', async () => {
    const kv = fakeKv();
    const s = createKvStore({ namespace: kv });
    const key = '/a b\u0000q=1\u0000';
    await s.set(key, entry({ tags: ['t:1'] }));
    for (const name of kv.data.keys()) {
      assert.equal([...name].some((c) => c.charCodeAt(0) <= 0x20), false, name);
    }
    assert.deepEqual(await s.keys(), [key]);
    assert.deepEqual(await s.deleteByTag('t:1'), [key]);
  });

  it('leaves a key too long for KV uncached instead of failing', async () => {
    const kv = fakeKv();
    const s = createKvStore({ namespace: kv });
    const key = `/${'x'.repeat(600)}`;
    await s.set(key, entry());
    assert.equal(await s.get(key), null);
    assert.equal(kv.data.size, 0);
  });

  it('keys() lists cached keys and clear() empties the prefix only', async () => {
    const kv = fakeKv();
    await kv.put('other:app', 'keep');
    const s = createKvStore({ namespace: kv, prefix: 'site' });
    await s.set('a', entry({ tags: ['t'] }));
    await s.set('b', entry());
    assert.deepEqual((await s.keys()).sort(), ['a', 'b']);
    await s.clear();
    assert.deepEqual(await s.keys(), []);
    assert.deepEqual([...kv.data.keys()], ['other:app']);
  });
});
