import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createKvStore } from '../src/stores/kv-store.js';
import { createKvStore as exported } from '../src/index.js';

const WEEK = 7 * 24 * 60 * 60;

const entry = (over = {}) => ({
  html: '<p>x</p>', head: '', state: null, tags: [], path: '/p', renderedAt: Date.now() - 1000, expiresAt: Infinity, swrWindow: 0, ...over,
});

// A Workers KV namespace in memory: get/put/delete, and a paged list().
function fakeKv({ pageSize = 2 } = {}) {
  const data = new Map();
  const puts = [];
  const lists = [];
  return {
    data,
    puts,
    lists,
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
      lists.push(prefix);
      const names = [...data.keys()].filter((name) => name.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const keys = names.slice(start, start + pageSize).map((name) => ({ name }));
      const next = start + pageSize;
      return next < names.length ? { keys, list_complete: false, cursor: String(next) } : { keys, list_complete: true };
    },
  };
}

function quietLogger() {
  const warnings = [];
  return { warnings, warn: (...args) => warnings.push(args.join(' ')), error: (...args) => warnings.push(args.join(' ')) };
}

/** A store in deployment d1, so names are predictable. */
const store = (ns, options = {}) => createKvStore({ namespace: ns, deployment: 'd1', ...options });

describe('kv store', () => {
  it('is exported from what-isr', () => {
    assert.equal(exported, createKvStore);
  });

  it('set/get round-trips, and get returns null for a missing key', async () => {
    const s = store(fakeKv());
    await s.set('k', entry({ html: '<i>kv</i>' }));
    assert.equal((await s.get('k')).html, '<i>kv</i>');
    assert.equal(await s.get('nope'), null);
  });

  it('reads a durable entry back with expiresAt Infinity, not the null JSON stores', async () => {
    const kv = fakeKv();
    const s = store(kv);
    await s.set('k', entry({ expiresAt: Infinity }));
    assert.match(kv.data.get('what:d1:cache:k'), /"expiresAt":null/);
    assert.equal((await s.get('k')).expiresAt, Infinity);
  });

  it('with no binding, logs once and serves uncached; it reads the binding lazily', async () => {
    let ns = null;
    const logger = quietLogger();
    const s = createKvStore({ namespace: () => ns, deployment: 'd1', logger });
    assert.equal(await s.get('k'), null);
    await s.set('k', entry());
    assert.deepEqual(await s.deleteByTag('t'), []);
    assert.equal(logger.warnings.length, 1);
    assert.match(logger.warnings[0], /binding is missing, so pages are served uncached/);
    ns = fakeKv();
    await s.set('k', entry());
    assert.equal((await s.get('k')).html, '<p>x</p>');
  });

  it('requires a namespace and a maxTtl KV accepts', () => {
    assert.throws(() => createKvStore(), /createKvStore requires \{ namespace \}/);
    assert.throws(() => createKvStore({ namespace: fakeKv(), maxTtl: 30 }), /maxTtl must be at least 60/);
  });

  it('deleteByTag writes one purge mark, lists nothing, and hides entries rendered before it', async () => {
    const kv = fakeKv({ pageSize: 1 });
    const s = store(kv);
    await s.set('a', entry({ tags: ['posts'], path: '/a' }));
    await s.set('b', entry({ tags: ['posts', 'home'], path: '/b' }));
    await s.set('c', entry({ tags: ['home'], path: '/c' }));
    const writes = kv.puts.length;

    assert.deepEqual(await s.deleteByTag('posts'), []);
    assert.equal(kv.puts.length, writes + 1);
    assert.deepEqual(kv.lists, []);
    assert.equal(await s.get('a'), null);
    assert.equal(await s.get('b'), null);
    assert.equal((await s.get('c')).path, '/c');

    // A page rendered after the purge is cached again.
    await s.set('a', entry({ tags: ['posts'], path: '/a', renderedAt: Date.now() + 1000 }));
    assert.equal((await s.get('a')).path, '/a');
  });

  it('deleteByPath hides the path\'s entries and no others', async () => {
    const s = store(fakeKv());
    await s.set('x1', entry({ path: '/blog/a:b' }));
    await s.set('x2', entry({ path: '/blog' }));
    assert.deepEqual(await s.deleteByPath('/blog/a:b'), []);
    assert.equal(await s.get('x1'), null);
    assert.equal((await s.get('x2')).path, '/blog');
  });

  it('a purge from one isolate hides the entry from another', async () => {
    const kv = fakeKv();
    const writer = store(kv);
    const reader = store(kv);
    await writer.set('k', entry({ tags: ['t'] }));
    assert.ok(await reader.get('k'));
    await writer.deleteByTag('t');
    assert.equal(await reader.get('k'), null);
  });

  it('clear() hides every entry with one write and leaves other prefixes alone', async () => {
    const kv = fakeKv();
    await kv.put('other:app', 'keep');
    const s = store(kv, { prefix: 'site' });
    await s.set('a', entry({ tags: ['t'] }));
    await s.set('b', entry());
    assert.deepEqual((await s.keys()).sort(), ['a', 'b']);
    const writes = kv.puts.length;
    await s.clear();
    assert.equal(kv.puts.length, writes + 1);
    assert.equal(await s.get('a'), null);
    assert.equal(await s.get('b'), null);
    assert.equal(kv.data.get('other:app'), 'keep');
  });

  it('expires an entry after its swr window, never under 60 seconds and never after maxTtl', async () => {
    const kv = fakeKv();
    const s = store(kv);
    const now = Date.now();
    await s.set('short', entry({ expiresAt: now + 5_000, swrWindow: 0 }));
    await s.set('long', entry({ expiresAt: now + 300_000, swrWindow: 60 }));
    await s.set('durable', entry({ expiresAt: Infinity }));
    await s.set('year', entry({ expiresAt: now + 365 * 86_400_000, swrWindow: 0 }));
    await s.deleteByTag('t');
    const ttl = (name) => kv.puts.find((put) => put.name === name).options.expirationTtl;
    assert.equal(ttl('what:d1:cache:short'), 60);
    assert.ok(ttl('what:d1:cache:long') >= 359 && ttl('what:d1:cache:long') <= 361);
    // maxTtl counts from when the render started, a second before the write.
    assert.ok(WEEK - 2 <= ttl('what:d1:cache:durable') && ttl('what:d1:cache:durable') <= WEEK - 1);
    assert.ok(WEEK - 2 <= ttl('what:d1:cache:year') && ttl('what:d1:cache:year') <= WEEK - 1);
    // A purge mark outlives every entry it hides.
    assert.equal(ttl('what:purged:tag:t'), WEEK + 3600);
  });

  it('takes a shorter maxTtl', async () => {
    const kv = fakeKv();
    await store(kv, { maxTtl: 3600 }).set('k', entry({ renderedAt: Date.now() }));
    assert.ok([3599, 3600].includes(kv.puts[0].options.expirationTtl));
  });

  it('scopes keys to VURA_DEPLOYMENT_ID, so each deployment reads only its own entries', async () => {
    const kv = fakeKv();
    const saved = process.env.VURA_DEPLOYMENT_ID;
    try {
      process.env.VURA_DEPLOYMENT_ID = 'dep-1';
      const first = createKvStore({ namespace: kv });
      await first.set('k', entry({ html: 'one' }));
      process.env.VURA_DEPLOYMENT_ID = 'dep-2';
      const second = createKvStore({ namespace: kv });
      assert.equal(await second.get('k'), null);
      await second.set('k', entry({ html: 'two' }));
      assert.equal((await first.get('k')).html, 'one');
      assert.deepEqual([...kv.data.keys()].sort(), ['what:dep-1:cache:k', 'what:dep-2:cache:k']);
    } finally {
      if (saved === undefined) delete process.env.VURA_DEPLOYMENT_ID;
      else process.env.VURA_DEPLOYMENT_ID = saved;
    }
  });

  it('falls back to the build id, and takes an explicit deployment', async () => {
    const kv = fakeKv();
    const saved = { dep: process.env.VURA_DEPLOYMENT_ID, build: process.env.WHAT_BUILD_ID };
    try {
      delete process.env.VURA_DEPLOYMENT_ID;
      process.env.WHAT_BUILD_ID = 'build-7';
      await createKvStore({ namespace: kv }).set('k', entry());
      await createKvStore({ namespace: kv, deployment: () => 'from-env' }).set('k', entry());
      assert.deepEqual([...kv.data.keys()].sort(), ['what:build-7:cache:k', 'what:from-env:cache:k']);
    } finally {
      for (const [name, value] of [['VURA_DEPLOYMENT_ID', saved.dep], ['WHAT_BUILD_ID', saved.build]]) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('redacts vary segments before they reach KV', async () => {
    const kv = fakeKv();
    const s = store(kv);
    const key = '/account\u0000vary:cookie=session=secret-token';
    await s.set(key, entry());
    assert.equal((await s.get(key)).html, '<p>x</p>');
    for (const name of kv.data.keys()) assert.doesNotMatch(name, /secret-token/);
  });

  it('names KV keys without control characters, and still returns the original keys', async () => {
    const kv = fakeKv();
    const s = store(kv);
    const key = '/a b\u0000q=1\u0000';
    await s.set(key, entry({ tags: ['t:1'] }));
    await s.deleteByTag('t:1');
    for (const name of kv.data.keys()) {
      assert.equal([...name].some((c) => c.charCodeAt(0) <= 0x20), false, name);
    }
    assert.deepEqual(await s.keys(), [key]);
    assert.equal(await s.get(key), null);
  });

  it('leaves a key, tag or path too long for KV uncached instead of failing', async () => {
    const kv = fakeKv();
    const s = store(kv);
    const long = 'x'.repeat(600);
    await s.set(`/${long}`, entry());
    await s.set('/t', entry({ tags: [long] }));
    await s.set('/p', entry({ path: `/${long}` }));
    assert.equal(await s.get(`/${long}`), null);
    assert.equal(kv.data.size, 0);
  });

  it('skips an entry over KV\'s 25 MiB value limit and logs it', async () => {
    const kv = fakeKv();
    const logger = quietLogger();
    const s = store(kv, { logger });
    await s.set('/big', entry({ path: '/big', html: 'x'.repeat(25 * 1024 * 1024) }));
    assert.equal(kv.data.size, 0);
    assert.match(logger.warnings[0], /not caching \/big: its entry is 25\.0 MiB, over KV's 25 MiB value limit/);
  });
});
