// Purge marks in the persistent stores (KV, Redis, filesystem): how long a
// mark lives, that it never moves back, what writes one, and the paths and
// renders a purge reaches.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { createCacheEngine } from '../src/isr.js';
import { createMemoryStore } from '../src/stores/memory-store.js';
import { createKvStore } from '../src/stores/kv-store.js';
import { createRedisStore } from '../src/stores/redis-store.js';
import { createFilesystemStore } from '../src/stores/filesystem-store.js';
import { cacheKey } from '../src/key.js';
import { newestTime } from '../src/stores/deployment.js';

const WEEK = 7 * 24 * 3600;
const MARK_TTL = WEEK + 3600;
const quiet = { warn() {}, error() {} };

function fakeKv() {
  const data = new Map();
  const puts = [];
  return {
    data,
    puts,
    async get(name) { return data.has(name) ? data.get(name) : null; },
    async put(name, value, options) { puts.push({ name, value, options }); data.set(name, value); },
    async delete(name) { data.delete(name); },
    async list({ prefix = '' } = {}) {
      return { keys: [...data.keys()].filter((name) => name.startsWith(prefix)).sort().map((name) => ({ name })), list_complete: true };
    },
  };
}

function fakeRedis() {
  const kv = new Map();
  const sets = new Map();
  const expires = new Map();
  return {
    kv,
    sets,
    expires,
    async get(k) { return kv.has(k) ? kv.get(k) : null; },
    async set(k, v) { kv.set(k, v); },
    async del(k) { kv.delete(k); sets.delete(k); },
    async sadd(k, m) { (sets.get(k) || sets.set(k, new Set()).get(k)).add(m); },
    async srem(k, m) { sets.get(k)?.delete(m); },
    async smembers(k) { return [...(sets.get(k) || [])]; },
    async expire(k, ttl) { expires.set(k, ttl); },
    async keys(pattern) {
      const prefix = pattern.replace(/\*$/, '');
      return [...kv.keys(), ...sets.keys()].filter((k) => k.startsWith(prefix));
    },
  };
}

let dir;
before(async () => { dir = await mkdtemp(join(tmpdir(), 'what-marks-')); });
after(async () => { await rm(dir, { recursive: true, force: true }); });

let fsCount = 0;
const stores = {
  memory: () => () => createMemoryStore(),
  kv: () => { const ns = fakeKv(); return (id = 'd', options = {}) => createKvStore({ namespace: ns, deployment: id, logger: quiet, ...options }); },
  redis: () => { const client = fakeRedis(); return (id = 'd', options = {}) => createRedisStore({ client, deployment: id, logger: quiet, ...options }); },
  filesystem: () => { const at = join(dir, `fs-${++fsCount}`); return (id = 'd', options = {}) => createFilesystemStore({ dir: at, deployment: id, logger: quiet, ...options }); },
};
const persistent = Object.entries(stores).filter(([name]) => name !== 'memory');
const tagMark = (root, tag) => join(root, 'purged', 'tag', createHash('sha256').update(tag).digest('hex'));

function counting(store) {
  let renders = 0;
  const engine = createCacheEngine({
    store,
    logger: quiet,
    render: async () => { renders++; return { html: `render ${renders}`, tags: ['post-1'] }; },
  });
  return { engine, renders: () => renders };
}

const page = (url) => ({ path: new URL(url).pathname, query: {}, config: { mode: 'static' }, request: new Request(url) });

describe('a path purge reaches a page first rendered with a trailing slash', () => {
  for (const [name, make] of Object.entries(stores)) {
    it(`${name}: revalidatePath('/about') after a render of /about/`, async () => {
      const h = counting(make()());
      assert.equal((await h.engine.handle(page('https://shop.example/about/'))).cacheStatus, 'MISS');
      assert.equal((await h.engine.handle(page('https://shop.example/about'))).cacheStatus, 'HIT');
      await h.engine.revalidatePath('/about');
      const next = await h.engine.handle(page('https://shop.example/about'));
      assert.equal(next.cacheStatus, 'MISS');
      assert.equal(next.html, 'render 2');
    });
  }
});

describe('a mark outlives every entry it can hide', () => {
  it('redis: a week and an hour, whatever the purging store\'s maxTtl', async () => {
    const client = fakeRedis();
    const long = createRedisStore({ client, deployment: 'a', logger: quiet });
    const short = createRedisStore({ client, deployment: 'b', maxTtl: 86_400, logger: quiet });
    const t = Date.now();
    await long.set('/price', { html: '$10', path: '/price', tags: ['price'], renderedAt: t, expiresAt: Infinity }, t);
    await short.deleteByTag('price', t + 1);
    await short.deleteByPath('/price', t + 1);
    await short.clear(t + 1);
    for (const name of ['what:@purged:tag:price', 'what:@purged:path:/price', 'what:@purged:all']) {
      assert.equal(client.expires.get(name), MARK_TTL, name);
    }
    assert.ok(client.expires.get('what:a:cache:/price') < MARK_TTL);
  });

  it('kv: a week and an hour, whatever the purging store\'s maxTtl', async () => {
    const ns = fakeKv();
    await createKvStore({ namespace: ns, deployment: 'b', maxTtl: 3600, logger: quiet }).deleteByTag('price', Date.now());
    assert.equal(ns.puts.find((p) => p.name === 'what:purged:tag:price').options.expirationTtl, MARK_TTL);
  });

  it('no store takes a maxTtl over a week', () => {
    assert.throws(() => createRedisStore({ client: fakeRedis(), maxTtl: WEEK + 1 }), /maxTtl must be at least 1 second and at most a week/);
    assert.throws(() => createFilesystemStore({ dir: join(dir, 'x'), maxTtl: WEEK + 1 }), /at most a week/);
    assert.throws(() => createKvStore({ namespace: fakeKv(), maxTtl: WEEK + 1 }), /maxTtl must be at least 60 seconds and at most a week/);
    createRedisStore({ client: fakeRedis(), maxTtl: WEEK });
  });
});

describe('a mark never moves back', () => {
  it('redis: two servers purging at once, the earlier time reaching Redis last', async () => {
    const client = fakeRedis();
    // Every read waits, so both purges read before either writes.
    for (const read of ['get', 'smembers']) {
      const original = client[read];
      client[read] = async (k) => { await new Promise((r) => setTimeout(r, 20)); return original(k); };
    }
    const a = createRedisStore({ client, deployment: 'd', logger: quiet });
    const b = createRedisStore({ client, deployment: 'd', logger: quiet });
    const t = Date.now();
    await Promise.all([b.deleteByTag('post', t + 5), a.deleteByTag('post', t)]);
    // A render that started between the two purges, stored afterwards.
    await a.set('/post', { html: 'between', path: '/post', tags: ['post'], renderedAt: t + 3, expiresAt: Infinity });
    assert.equal(await b.get('/post'), null);
    assert.deepEqual([...client.sets.get('what:@purged:tag:post')], [String(t + 5)]);
  });

  it('redis: a purge with an earlier time, later, keeps the later mark', async () => {
    const client = fakeRedis();
    const s = createRedisStore({ client, deployment: 'd', logger: quiet });
    const t = Date.now();
    await s.deleteByPath('/p', t + 5);
    await s.deleteByPath('/p', t);
    await s.set('/p', { html: 'x', path: '/p', renderedAt: t + 3, expiresAt: Infinity });
    assert.equal(await s.get('/p'), null);
  });

  it('redis: a read takes the newest of the times a mark holds', async () => {
    const client = fakeRedis();
    const s = createRedisStore({ client, deployment: 'd', logger: quiet });
    const t = Date.now();
    // Two purges' times, before either drops the other.
    client.sets.set('what:@purged:tag:post', new Set([String(t + 5), String(t)]));
    await s.set('/post', { html: 'between', path: '/post', tags: ['post'], renderedAt: t + 3, expiresAt: Infinity });
    assert.equal(await s.get('/post'), null);
    client.sets.set('what:@purged:tag:post', new Set([String(t), String(t + 5)]));
    assert.equal(await s.get('/post'), null, 'whatever the order');
    await s.set('/post', { html: 'after', path: '/post', tags: ['post'], renderedAt: t + 6, expiresAt: Infinity });
    assert.equal((await s.get('/post')).html, 'after');
  });

  it('filesystem: a purge with an earlier time, later, keeps the later mark', async () => {
    const root = join(dir, 'monotonic-sequential');
    const s = createFilesystemStore({ dir: root, deployment: 'd', logger: quiet });
    const t = Date.now();
    await s.deleteByTag('post', t + 5);
    await s.deleteByTag('post', t);
    assert.deepEqual(await readdir(tagMark(root, 'post')), [String(t + 5)]);
    await s.set('/post', { html: 'between', path: '/post', tags: ['post'], renderedAt: t + 3, expiresAt: Infinity });
    assert.equal(await s.get('/post'), null);
  });

  it('filesystem: a purge between two milliseconds hides a render started in the first', async () => {
    const root = join(dir, 'monotonic-fraction');
    const s = createFilesystemStore({ dir: root, deployment: 'd', logger: quiet });
    const t = Date.now();
    await s.deleteByTag('post', t + 0.5);
    await s.set('/post', { html: 'before', path: '/post', tags: ['post'], renderedAt: t + 0.3, expiresAt: Infinity });
    assert.equal(await s.get('/post'), null);
  });

  it('filesystem: two processes purging at once, and a sweep after', async () => {
    const root = join(dir, 'monotonic');
    const a = createFilesystemStore({ dir: root, deployment: 'd', logger: quiet });
    const b = createFilesystemStore({ dir: root, deployment: 'd', logger: quiet });
    const t = Date.now();
    for (let i = 0; i < 10; i++) {
      await Promise.all([b.deleteByTag(`post-${i}`, t + 5), a.deleteByTag(`post-${i}`, t)]);
      await a.set(`/post-${i}`, { html: 'between', path: `/post-${i}`, tags: [`post-${i}`], renderedAt: t + 3, expiresAt: Infinity });
      assert.equal(await b.get(`/post-${i}`), null, `round ${i}`);
      assert.deepEqual(await readdir(tagMark(root, `post-${i}`)), [String(t + 5)], `round ${i}: one time`);
    }
    // A sweep keeps the newest time.
    await createFilesystemStore({ dir: root, deployment: 'd', logger: quiet }).set('/k', { html: 'x', expiresAt: Infinity });
    await a.set('/post-0', { html: 'between', path: '/post-0', tags: ['post-0'], renderedAt: t + 3, expiresAt: Infinity });
    assert.equal(await b.get('/post-0'), null);
  });
});

describe('a mark stays small', () => {
  it('filesystem: a mark holds one time after many purges', async () => {
    const root = join(dir, 'pile-up');
    const s = createFilesystemStore({ dir: root, deployment: 'd', logger: quiet });
    const t = Date.now();
    for (let i = 0; i < 50; i++) await s.deleteByTag('post', t + i);
    assert.deepEqual(await readdir(tagMark(root, 'post')), [String(t + 49)]);
    await s.set('/post', { html: 'x', path: '/post', tags: ['post'], renderedAt: t + 48, expiresAt: Infinity });
    assert.equal(await s.get('/post'), null);
  });

  it('the newest of more times than a call takes as arguments', () => {
    const times = Array.from({ length: 300_000 }, (_, i) => String(i + 1));
    assert.equal(newestTime(times), 300_000);
    assert.equal(newestTime([]), 0);
    assert.equal(newestTime([null, 'x', '7', 3]), 7);
  });
});

describe('what writes a mark, and when', () => {
  for (const [name, make] of persistent) {
    it(`${name}: clear() marks the whole cache at the engine's time`, async () => {
      const s = make()();
      const t = Date.now() - 60_000;
      await s.clear(t);
      await s.set('/a', { html: 'during', path: '/a', renderedAt: t, expiresAt: Infinity });
      assert.equal(await s.get('/a'), null, 'a render that started before the clear');
      await s.set('/a', { html: 'after', path: '/a', renderedAt: t + 1, expiresAt: Infinity });
      assert.equal((await s.get('/a')).html, 'after', 'the mark is the engine\'s time, not the store\'s');
    });

    it(`${name}: a path purge marks the path at the engine's time`, async () => {
      const s = make()();
      const t = Date.now() - 60_000;
      await s.deleteByPath('/a', t);
      await s.set('/a', { html: 'during', path: '/a', renderedAt: t, expiresAt: Infinity });
      assert.equal(await s.get('/a'), null);
      await s.set('/a', { html: 'after', path: '/a', renderedAt: t + 1, expiresAt: Infinity });
      assert.equal((await s.get('/a')).html, 'after');
    });

    it(`${name}: an entry with no render time is hidden by any mark, and served with none`, async () => {
      const s = make()();
      await s.set('/a', { html: 'x', path: '/a', tags: ['t'], expiresAt: Date.now() + 60_000 });
      assert.equal((await s.get('/a')).html, 'x');
      await s.deleteByTag('other', Date.now());
      await s.set('/b', { html: 'y', path: '/b', tags: ['other'], expiresAt: Date.now() + 60_000 });
      assert.equal(await s.get('/b'), null);
    });
  }

  it('redis: the mark is written before any entry is deleted', async () => {
    const client = fakeRedis();
    const s = createRedisStore({ client, deployment: 'd', logger: quiet });
    await s.set('/a', { html: 'x', path: '/a', tags: ['t'], renderedAt: Date.now(), expiresAt: Infinity });
    const marked = [];
    const del = client.del;
    client.del = async (k) => { marked.push(client.sets.has('what:@purged:tag:t')); return del(k); };
    await s.deleteByTag('t', Date.now());
    assert.deepEqual(marked, [true]);
  });

  it('redis: a deployment named `purged` has no key named like a mark', async () => {
    const client = fakeRedis();
    const purged = createRedisStore({ client, deployment: 'purged', logger: quiet });
    const other = createRedisStore({ client, deployment: 'other', logger: quiet });
    const t = Date.now();
    await purged.set('/a', { html: 'a', path: '/a', tags: ['t'], renderedAt: t, expiresAt: Infinity });
    assert.deepEqual(await purged.deleteByTag('t', t + 1), ['/a']);
    await other.set('/b', { html: 'b', path: '/b', tags: ['t'], renderedAt: t, expiresAt: Infinity });
    assert.equal(await other.get('/b'), null, 'the purge\'s mark survives deleting its index');
    await purged.set('/c', { html: 'c', path: '/c', renderedAt: t + 10, expiresAt: Infinity });
    await purged.clear(t + 5);
    assert.equal(await purged.get('/c'), null, 'clear() deletes its entries');
  });

  it('redis and filesystem: clear() keeps the marks other purges wrote', async () => {
    const client = fakeRedis();
    const r = createRedisStore({ client, deployment: 'd', logger: quiet });
    await r.deleteByTag('t', Date.now());
    await r.clear(Date.now() - 60_000);
    assert.ok(client.sets.has('what:@purged:tag:t'));

    const root = join(dir, 'clear-keeps');
    const f = createFilesystemStore({ dir: root, deployment: 'd', logger: quiet });
    await f.deleteByTag('t', Date.now());
    await f.clear(Date.now() - 60_000);
    assert.equal((await readdir(join(root, 'purged', 'tag'))).length, 1);
  });

  it('kv: with no deployment id, a durable entry is a miss', async () => {
    const ns = fakeKv();
    const key = cacheKey({ origin: 'https://shop.example', path: '/about', query: {} });
    await ns.put(`what:cache:${encodeURIComponent(key)}`, JSON.stringify({ html: 'old', path: '/about', renderedAt: Date.now(), expiresAt: null }));
    assert.equal(await createKvStore({ namespace: ns, deployment: '', logger: quiet }).get(key), null);
  });
});

describe('a Redis purge and a server storing the page again', () => {
  it('leaves no entry its index does not name', async () => {
    const client = fakeRedis();
    const s = createRedisStore({ client, deployment: 'd', logger: quiet });
    const other = createRedisStore({ client, deployment: 'd', logger: quiet });
    const t = Date.now();
    await s.set('/a', { html: 'old', path: '/a', tags: ['t'], renderedAt: t, expiresAt: Infinity });
    // Another server stores the page again, rendered after the purge, while
    // the purge runs.
    const del = client.del;
    let once = false;
    client.del = async (k) => {
      await del(k);
      if (!once && k === 'what:d:cache:/a') {
        once = true;
        await other.set('/a', { html: 'new', path: '/a', tags: ['t'], renderedAt: t + 10, expiresAt: Infinity });
      }
    };
    await s.deleteByTag('t', t + 1);
    const stored = client.kv.has('what:d:cache:/a');
    const indexed = client.sets.get('what:d:tag:t')?.has('/a') ?? false;
    assert.ok(!stored || indexed, 'a stored entry stays indexed');
    if (stored) assert.deepEqual(await s.deleteByTag('t', t + 20), ['/a']);
  });
});

describe('a render under way, and a purge after it starts', () => {
  function held() {
    let release;
    let started;
    const startedP = new Promise((r) => { started = r; });
    let renders = 0;
    const engine = createCacheEngine({
      store: createMemoryStore(),
      logger: quiet,
      origin: 'https://shop.example',
      render: async () => {
        renders++;
        if (renders === 1) {
          started();
          await new Promise((r) => { release = r; });
          return { html: 'old', tags: ['post-1'] };
        }
        return { html: 'new', tags: ['post-1'] };
      },
    });
    return { engine, startedP, release: () => release(), renders: () => renders };
  }
  const request = () => ({ path: '/post', query: {}, config: { mode: 'static' }, request: new Request('https://shop.example/post') });
  const ticks = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };

  for (const [what, purge] of [['tag', (e) => e.revalidateTag('unrelated')], ['path', (e) => e.revalidatePath('/elsewhere')]]) {
    it(`an unrelated ${what} purge: later requests still join it`, async () => {
      const h = held();
      const first = h.engine.handle(request());
      await h.startedP;
      await purge(h.engine);
      const later = Array.from({ length: 5 }, () => h.engine.handle(request()));
      await ticks();
      h.release();
      for (const res of await Promise.all([first, ...later])) assert.equal(res.html, 'old');
      assert.equal(h.renders(), 1);
    });
  }

  it('a purge of its path: a request after it renders at once', async () => {
    const h = held();
    const first = h.engine.handle(request());
    await h.startedP;
    await h.engine.revalidatePath('/post');
    const later = h.engine.handle(request());
    await ticks();
    assert.equal(h.renders(), 2, 'before the first render ends');
    h.release();
    assert.equal((await first).html, 'old');
    assert.equal((await later).html, 'new');
  });

  // The engine remembers the last MAX_PURGES (1,024) names it purged.
  const forget = async (engine) => { for (let i = 0; i < 1100; i++) await engine.revalidateTag(`other-${i}`); };

  it('a purge of its tag, then more purges than the engine remembers', async () => {
    const h = held();
    const first = h.engine.handle(request());
    await h.startedP;
    await h.engine.revalidateTag('post-1');
    const later = h.engine.handle(request());
    await ticks();
    await forget(h.engine);
    h.release();
    assert.equal((await first).html, 'old');
    assert.equal((await later).html, 'new');
    const next = await h.engine.handle(request());
    assert.equal(next.html, 'new', 'the render the purge raced is not stored');
  });

  it('a purge of its path, then more purges than the engine remembers, then a request', async () => {
    const h = held();
    const first = h.engine.handle(request());
    await h.startedP;
    await h.engine.revalidatePath('/post');
    await forget(h.engine);
    const later = h.engine.handle(request());
    await ticks();
    assert.equal(h.renders(), 2, 'it does not join the render the purge raced');
    h.release();
    assert.equal((await first).html, 'old');
    assert.equal((await later).html, 'new');
    assert.equal((await h.engine.handle(request())).html, 'new');
  });

  it('a purge of its tag: a request after it renders again once the render ends', async () => {
    const h = held();
    const first = h.engine.handle(request());
    await h.startedP;
    await h.engine.revalidateTag('post-1');
    const later = Array.from({ length: 3 }, () => h.engine.handle(request()));
    await ticks();
    h.release();
    assert.equal((await first).html, 'old');
    for (const res of await Promise.all(later)) assert.equal(res.html, 'new');
    assert.equal(h.renders(), 2, 'the requests after the purge share one render');
    const next = await h.engine.handle(request());
    assert.equal(next.cacheStatus, 'HIT');
    assert.equal(next.html, 'new');
  });
});
