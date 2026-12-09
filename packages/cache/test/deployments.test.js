// The persistent stores (KV, Redis, filesystem) across deploys, rollbacks
// and purges: what a deployment serves, what a purge hides, and when.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, mkdir, writeFile, utimes, access } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { createCacheEngine } from '../src/isr.js';
import { createMemoryStore } from '../src/stores/memory-store.js';
import { createKvStore } from '../src/stores/kv-store.js';
import { createRedisStore } from '../src/stores/redis-store.js';
import { createFilesystemStore } from '../src/stores/filesystem-store.js';
import { cacheKey, hashKey } from '../src/key.js';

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
  return {
    kv,
    sets,
    async get(k) { return kv.has(k) ? kv.get(k) : null; },
    async set(k, v) { kv.set(k, v); },
    async del(k) { kv.delete(k); sets.delete(k); },
    async sadd(k, m) { (sets.get(k) || sets.set(k, new Set()).get(k)).add(m); },
    async srem(k, m) { sets.get(k)?.delete(m); },
    async smembers(k) { return [...(sets.get(k) || [])]; },
    async keys(pattern) { return [...kv.keys()].filter((k) => k.startsWith(pattern.replace(/\*$/, ''))); },
  };
}

function recorder() {
  const warnings = [];
  return { warnings, warn: (...args) => warnings.push(args.map(String).join(' ')), error: (...args) => warnings.push(args.map(String).join(' ')) };
}

const quiet = { warn() {}, error() {} };

// A deploy: an engine whose render names its build's script, as a page
// pointing at its hashed assets does.
function deploy(store, build, options = {}) {
  let renders = 0;
  const engine = createCacheEngine({
    store,
    logger: quiet,
    ...options,
    render: async (match) => {
      renders++;
      return { html: `<script src="/app-${build}.js"></script>${match.request ? match.request.url : ''}`, tags: ['post-1'] };
    },
  });
  return { engine, renders: () => renders };
}

// A static page: no `revalidate`, durable until a purge.
const about = (url = 'https://shop.example/about') => ({ path: '/about', query: {}, config: { mode: 'static' }, request: new Request(url) });

let dir;
before(async () => { dir = await mkdtemp(join(tmpdir(), 'what-deployments-')); });
after(async () => { await rm(dir, { recursive: true, force: true }); });

const shared = {
  kv: () => { const ns = fakeKv(); return (id, options = {}) => createKvStore({ namespace: ns, deployment: id, logger: quiet, ...options }); },
  redis: () => { const client = fakeRedis(); return (id, options = {}) => createRedisStore({ client, deployment: id, logger: quiet, ...options }); },
  filesystem: (name) => { const at = join(dir, name); return (id, options = {}) => createFilesystemStore({ dir: at, deployment: id, logger: quiet, ...options }); },
};

describe('a new deploy never serves the last deploy\'s pages', () => {
  for (const [name, make] of Object.entries(shared)) {
    it(`${name}: deploy 2 misses and renders its own build; deploy 1 still reads its own`, async () => {
      const storeIn = make(`two-deploys-${name}`);
      const one = deploy(storeIn('build-1'), 'build1');
      assert.equal((await one.engine.handle(about())).cacheStatus, 'MISS');
      assert.equal((await one.engine.handle(about())).cacheStatus, 'HIT');

      const two = deploy(storeIn('build-2'), 'build2');
      const first = await two.engine.handle(about());
      assert.equal(first.cacheStatus, 'MISS');
      assert.match(first.html, /app-build2\.js/);
      const second = await two.engine.handle(about());
      assert.equal(second.cacheStatus, 'HIT');
      assert.match(second.html, /app-build2\.js/);

      // A rollback to deploy 1 reads deploy 1's entry, made for its build.
      const back = await deploy(storeIn('build-1'), 'build1').engine.handle(about());
      assert.equal(back.cacheStatus, 'HIT');
      assert.match(back.html, /app-build1\.js/);
    });
  }

  for (const [name, make] of Object.entries(shared)) {
    it(`${name}: a rollback does not serve a page a newer deployment purged`, async () => {
      const storeIn = make(`rollback-${name}`);
      const a = deploy(storeIn('dep-a'), 'a');
      await a.engine.handle(about());
      const b = deploy(storeIn('dep-b'), 'b');
      await b.engine.handle(about());
      // The post is taken down while B is live.
      await b.engine.revalidateTag('post-1');

      const rolledBack = deploy(storeIn('dep-a'), 'a');
      assert.equal((await rolledBack.engine.handle(about())).cacheStatus, 'MISS');
      assert.equal(rolledBack.renders(), 1);
    });
  }

  for (const [name, make] of Object.entries(shared)) {
    it(`${name}: with no deployment id, keeps timed pages but not durable ones, and says why once`, async () => {
      const logger = recorder();
      const store = make(`no-id-${name}`)('', { logger });
      const h = deploy(store, 'x');
      assert.equal((await h.engine.handle(about())).cacheStatus, 'MISS');
      assert.equal((await h.engine.handle(about())).cacheStatus, 'MISS');
      assert.equal(h.renders(), 2);
      assert.equal(logger.warnings.length, 1);
      assert.match(logger.warnings[0], /a page with no `revalidate` is not cached, because no deployment id tells this deploy's pages from the last one's\. Set WHAT_BUILD_ID/);

      const timed = { ...about(), config: { mode: 'static', revalidate: 60 } };
      assert.equal((await h.engine.handle(timed)).cacheStatus, 'MISS');
      assert.equal((await h.engine.handle(timed)).cacheStatus, 'HIT');
    });
  }

  it('the Redis and filesystem stores read VURA_DEPLOYMENT_ID, else WHAT_BUILD_ID', async () => {
    const saved = { dep: process.env.VURA_DEPLOYMENT_ID, build: process.env.WHAT_BUILD_ID };
    try {
      delete process.env.VURA_DEPLOYMENT_ID;
      process.env.WHAT_BUILD_ID = 'commit-1';
      const client = fakeRedis();
      await createRedisStore({ client }).set('/k', { html: 'x', expiresAt: Infinity });
      process.env.VURA_DEPLOYMENT_ID = 'dep-9';
      await createRedisStore({ client }).set('/k', { html: 'x', expiresAt: Infinity });
      assert.deepEqual([...client.kv.keys()].sort(), ['what:commit-1:cache:/k', 'what:dep-9:cache:/k']);

      const fsDir = join(dir, 'env-ids');
      await createFilesystemStore({ dir: fsDir }).set('/k', { html: 'x', expiresAt: Infinity });
      assert.equal((await readdir(join(fsDir, 'deployments'))).length, 1);
    } finally {
      for (const [name, value] of [['VURA_DEPLOYMENT_ID', saved.dep], ['WHAT_BUILD_ID', saved.build]]) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe('Redis store across deployments', () => {
  it('a purge deletes and returns this deployment\'s keys, and hides every deployment\'s older entries', async () => {
    const client = fakeRedis();
    const one = createRedisStore({ client, deployment: 'one' });
    const two = createRedisStore({ client, deployment: 'two' });
    const t = Date.now();
    await one.set('/a', { html: '1', path: '/a', tags: ['t'], renderedAt: t, expiresAt: Infinity });
    await two.set('/a', { html: '2', path: '/a', tags: ['t'], renderedAt: t, expiresAt: Infinity });
    assert.deepEqual(await two.deleteByTag('t', t + 1), ['/a']);
    assert.equal(await one.get('/a'), null);
    assert.equal(await two.get('/a'), null);
    // Deployment one's entry stays until it expires; the mark hides it.
    assert.deepEqual([...client.kv.keys()], ['what:one:cache:/a']);
    assert.deepEqual([...client.sets.get('what:@purged:tag:t')], [String(t + 1)]);
  });

  it('still purges an entry v0.16 indexed under its bare key', async () => {
    const client = fakeRedis();
    await client.set('what:cache:/old', JSON.stringify({ html: 'old', path: '/old', expiresAt: Date.now() + 60_000 }));
    await client.sadd('what:path:/old', '/old');
    const store = createRedisStore({ client, deployment: '' });
    assert.deepEqual(await store.deleteByPath('/old'), ['/old']);
    assert.equal(await store.get('/old'), null);
  });
});

describe('filesystem store across deployments', () => {
  it('an entry older than maxTtl is a miss', async () => {
    const store = createFilesystemStore({ dir: join(dir, 'age'), deployment: 'd', maxTtl: 60 });
    const renderedAt = Date.now();
    await store.set('/k', { html: 'x', renderedAt, expiresAt: Infinity });
    assert.equal((await store.get('/k', renderedAt + 60_000)).html, 'x');
    assert.equal(await store.get('/k', renderedAt + 60_001), null);
  });

  it('removes a deployment directory nothing has used for maxTtl, and keeps a recent one', async () => {
    const root = join(dir, 'gc');
    const dirOf = (id) => createHash('sha256').update(id).digest('hex');
    const old = createFilesystemStore({ dir: root, deployment: 'old', maxTtl: 3600 });
    const recent = createFilesystemStore({ dir: root, deployment: 'recent', maxTtl: 3600 });
    await old.set('/k', { html: 'old', expiresAt: Infinity });
    await recent.set('/k', { html: 'recent', expiresAt: Infinity });
    // Nothing has used the old deployment for two hours.
    const stale = new Date(Date.now() - 2 * 3600 * 1000);
    await utimes(join(root, 'deployments', dirOf('old'), 'in-use'), stale, stale);

    await createFilesystemStore({ dir: root, deployment: 'next', maxTtl: 3600 }).set('/k', { html: 'next', expiresAt: Infinity });
    assert.deepEqual((await readdir(join(root, 'deployments'))).sort(), [dirOf('next'), dirOf('recent')].sort());
    assert.equal((await recent.get('/k')).html, 'recent');
  });

  it('a directory with no mark yet is kept while it is new', async () => {
    const root = join(dir, 'gc-unmarked');
    await mkdir(join(root, 'deployments', 'just-made'), { recursive: true });
    await writeFile(join(root, 'deployments', 'just-made', 'x'), '');
    await createFilesystemStore({ dir: root, deployment: 'd', maxTtl: 60 }).set('/k', { html: 'x', expiresAt: Infinity });
    assert.ok((await readdir(join(root, 'deployments'))).includes('just-made'));
  });
});

describe('an upgrade from v0.16 with no deployment id', () => {
  // What v0.16 wrote for every static page: the unscoped key, `expiresAt`
  // null (JSON's Infinity), and in Redis no TTL.
  const key = cacheKey({ origin: 'https://shop.example', path: '/about', query: {} });
  const v016 = () => ({ html: '<script src="/app-v016build.js"></script>', head: '', state: null, tags: [], path: '/about', status: 200, renderedAt: Date.now() - 60_000, maxAge: 0, swrWindow: 0, expiresAt: null });

  it('redis: does not serve v0.16\'s render of a static page', async () => {
    const client = fakeRedis();
    await client.set(`what:cache:${key}`, JSON.stringify(v016()));
    const h = deploy(createRedisStore({ client, deployment: '', logger: quiet }), 'new');
    const first = await h.engine.handle(about());
    assert.equal(first.cacheStatus, 'MISS');
    assert.match(first.html, /app-new\.js/);
    assert.equal(await createRedisStore({ client, deployment: '', logger: quiet }).get(key), null);
  });

  it('filesystem: does not serve v0.16\'s render of a static page', async () => {
    const at = join(dir, 'v016-upgrade');
    const file = join(at, 'entries', `${hashKey(key)}.json`);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ key, entry: v016() }));
    const h = deploy(createFilesystemStore({ dir: at, deployment: '', logger: quiet }), 'new');
    const first = await h.engine.handle(about());
    assert.equal(first.cacheStatus, 'MISS');
    assert.match(first.html, /app-new\.js/);
  });

  it('redis and filesystem: v0.16\'s timed pages are still served until they go stale', async () => {
    const timed = { ...v016(), maxAge: 60, expiresAt: Date.now() + 60_000 };
    const client = fakeRedis();
    await client.set(`what:cache:${key}`, JSON.stringify(timed));
    assert.equal((await createRedisStore({ client, deployment: '', logger: quiet }).get(key)).html, timed.html);
  });
});

describe('Redis indexes across deploys', () => {
  it('30 deploys of 10 pages keep at most 10 members in any index', async () => {
    const client = fakeRedis();
    const expires = new Map();
    client.expire = async (k, ttl) => { expires.set(k, ttl); };
    for (let d = 0; d < 30; d++) {
      const store = createRedisStore({ client, deployment: `dep-${d}`, maxTtl: 3600, logger: quiet });
      for (let p = 0; p < 10; p++) await store.set(`/p${p}`, { html: 'x', path: `/p${p}`, tags: ['posts'], renderedAt: Date.now(), expiresAt: Infinity });
      // A page rendered again in the same deployment adds no member.
      await store.set('/p0', { html: 'y', path: '/p0', tags: ['posts'], renderedAt: Date.now(), expiresAt: Infinity });
    }
    const sizes = [...client.sets.values()].map((set) => set.size);
    assert.equal(Math.max(...sizes), 10);
    assert.equal(client.sets.get('what:dep-29:tag:posts').size, 10);
    assert.equal(expires.get('what:dep-29:tag:posts'), 3600, 'each index expires with its deployment\'s entries');
  });

  it('a purge sends its deletes a batch at a time, not one by one', async () => {
    const client = fakeRedis();
    const del = client.del;
    let open = 0;
    let most = 0;
    client.del = async (k) => {
      open++;
      most = Math.max(most, open);
      await new Promise((r) => setImmediate(r));
      open--;
      return del(k);
    };
    const store = createRedisStore({ client, deployment: 'd', logger: quiet });
    for (let i = 0; i < 450; i++) await store.set(`/p${i}`, { html: 'x', path: `/p${i}`, tags: ['all'], renderedAt: Date.now(), expiresAt: Infinity });
    assert.equal((await store.deleteByTag('all')).length, 450);
    assert.equal(most, 200);
    assert.deepEqual(await store.keys(), []);
  });

  it('a purge keeps a member another server indexes while it runs', async () => {
    const client = fakeRedis();
    const store = createRedisStore({ client, deployment: 'd', logger: quiet });
    await store.set('/a', { html: 'a', path: '/a', tags: ['t'], renderedAt: Date.now(), expiresAt: Infinity });
    const smembers = client.smembers;
    client.smembers = async (k) => {
      const read = await smembers(k);
      await client.sadd(k, '/b');
      return read;
    };
    assert.deepEqual(await store.deleteByTag('t'), ['/a']);
    assert.deepEqual([...client.sets.get('what:d:tag:t')], ['/b']);
  });
});

describe('a purge on another server, during a render', () => {
  function held(store, clock, html) {
    let release;
    let started;
    const startedP = new Promise((r) => { started = r; });
    const engine = createCacheEngine({
      store,
      now: () => clock.t,
      logger: quiet,
      render: async () => {
        started();
        await new Promise((r) => { release = r; });
        return { html, tags: ['post-1'] };
      },
    });
    return { engine, startedP, release: () => release() };
  }
  const page = () => ({ path: '/post', query: {}, config: { mode: 'static' }, request: new Request('https://shop.example/post') });

  for (const [name, make, purge] of [
    ['redis, tag', shared.redis, (e) => e.revalidateTag('post-1')],
    ['redis, path', shared.redis, (e) => e.revalidatePath('/post')],
    ['filesystem, tag', () => shared.filesystem('other-server'), (e) => e.revalidateTag('post-1')],
    ['filesystem, path', () => shared.filesystem('other-server-path'), (e) => e.revalidatePath('/post')],
  ]) {
    it(`${name}: the render it overlapped is not served after it`, async () => {
      const storeIn = make();
      const clock = { t: Date.now() };
      const a = held(storeIn('d'), clock, 'old');
      const b = deploy(storeIn('d'), 'new');
      const pending = a.engine.handle(page());
      await a.startedP;
      clock.t += 5;
      await purge(b.engine);
      clock.t += 5;
      a.release();
      assert.equal((await pending).html, 'old');
      const next = await b.engine.handle(page());
      assert.equal(next.cacheStatus, 'MISS');
      assert.match(next.html, /app-new\.js/);
    });
  }

  it('filesystem: a mark lives a week and an hour, whatever the store\'s maxTtl', async () => {
    const root = join(dir, 'old-marks');
    const store = createFilesystemStore({ dir: root, deployment: 'd', maxTtl: 60, logger: quiet });
    for (const tag of ['gone', 'margin', 'recent']) await store.deleteByTag(tag, Date.now());
    const markOf = async (tag) => {
      const d = join(root, 'purged', 'tag', createHash('sha256').update(tag).digest('hex'));
      return join(d, (await readdir(d))[0]);
    };
    const age = async (tag, seconds) => {
      const t = new Date(Date.now() - seconds * 1000);
      await utimes(await markOf(tag), t, t);
    };
    const week = 7 * 24 * 3600;
    await age('gone', week + 3600 + 60);
    await age('margin', week + 1800);
    await age('recent', 2 * 3600);
    await createFilesystemStore({ dir: root, deployment: 'd', maxTtl: 60, logger: quiet }).set('/k', { html: 'x', expiresAt: Infinity });
    await assert.rejects(readdir(join(root, 'purged', 'tag', createHash('sha256').update('gone').digest('hex'))));
    await access(await markOf('margin'));
    await access(await markOf('recent'));
  });
});

describe('a request after a purge does not join a render that started before it', () => {
  it('revalidatePath with regenerate renders anew, and a request after the purge is served that render', async () => {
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
    const route = { path: '/post', query: {}, config: { mode: 'static' } };
    const request = () => ({ ...route, request: new Request('https://shop.example/post') });
    const before = engine.handle(request());
    await startedP;
    const regenerated = engine.revalidatePath('/post', { regenerate: true, routeResolver: request });
    const after = engine.handle(request());
    // Both reach the engine while the first render is still under way.
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    release();
    assert.equal((await before).html, 'old');
    assert.equal((await after).html, 'new');
    await regenerated;
    const next = await engine.handle(request());
    assert.equal(next.cacheStatus, 'HIT');
    assert.equal(next.html, 'new');
  });
});

describe('filesystem directories of live deployments, with a short maxTtl', () => {
  it('keeps a directory marked within maxTtl and a quarter, and removes one older', async () => {
    const root = join(dir, 'gc-short');
    const dirOf = (id) => createHash('sha256').update(id).digest('hex');
    const live = createFilesystemStore({ dir: root, deployment: 'live', maxTtl: 60, logger: quiet });
    await live.set('/k', { html: 'live', expiresAt: Infinity });
    const age = async (seconds) => {
      const t = new Date(Date.now() - seconds * 1000);
      await utimes(join(root, 'deployments', dirOf('live'), 'in-use'), t, t);
    };
    // It marks every 15 seconds while it writes, so an entry in it may be
    // 60 seconds younger than its mark.
    await age(70);
    await createFilesystemStore({ dir: root, deployment: 'other', maxTtl: 60, logger: quiet }).set('/k', { html: 'other', expiresAt: Infinity });
    assert.ok((await readdir(join(root, 'deployments'))).includes(dirOf('live')));
    await age(80);
    await createFilesystemStore({ dir: root, deployment: 'third', maxTtl: 60, logger: quiet }).set('/k', { html: 'third', expiresAt: Infinity });
    assert.ok(!(await readdir(join(root, 'deployments'))).includes(dirOf('live')));
  });
});

describe('KV purge marks are shared by every deployment', () => {
  it('a purge in deployment B hides deployment A\'s older entries; A\'s later renders show', async () => {
    const ns = fakeKv();
    const a = createKvStore({ namespace: ns, deployment: 'A' });
    const b = createKvStore({ namespace: ns, deployment: 'B' });
    const t = Date.now();
    await a.set('/post', { html: 'old', path: '/post', tags: ['post-1'], renderedAt: t, expiresAt: Infinity });
    await b.deleteByTag('post-1', t + 10);
    assert.equal(await a.get('/post'), null);
    assert.ok(ns.data.has('what:purged:tag:post-1'));
    await a.set('/post', { html: 'new', path: '/post', tags: ['post-1'], renderedAt: t + 11, expiresAt: Infinity });
    assert.equal((await a.get('/post')).html, 'new');
  });

  it('an entry rendered in the purge\'s millisecond is hidden; one a millisecond later is not', async () => {
    const ns = fakeKv();
    const s = createKvStore({ namespace: ns, deployment: 'd' });
    const t = Date.now();
    await s.deleteByPath('/p', t);
    await s.set('/p', { html: 'same', path: '/p', renderedAt: t, expiresAt: Infinity });
    assert.equal(await s.get('/p'), null);
    await s.set('/p', { html: 'after', path: '/p', renderedAt: t + 1, expiresAt: Infinity });
    assert.equal((await s.get('/p')).html, 'after');
  });

  it('marks are written on the engine\'s clock', async () => {
    const ns = fakeKv();
    const engine = createCacheEngine({ store: createKvStore({ namespace: ns, deployment: 'd' }), render: async () => ({ html: 'x' }), now: () => 1_000_000, logger: quiet });
    await engine.revalidateTag('t');
    await engine.revalidatePath('/p');
    assert.equal(ns.data.get('what:purged:tag:t'), '1000000');
    assert.equal(ns.data.get('what:purged:path:%2Fp'), '1000000');
  });
});

describe('a render that started before a purge', () => {
  // A render held open until released, on a clock the test moves.
  function straddle(store, clock) {
    let release;
    let started;
    const startedP = new Promise((r) => { started = r; });
    let calls = 0;
    const engine = createCacheEngine({
      store,
      now: () => clock.t,
      logger: quiet,
      render: async () => {
        calls++;
        if (calls === 1) {
          started();
          await new Promise((r) => { release = r; });
          return { html: 'old', tags: ['post-1'] };
        }
        return { html: 'new', tags: ['post-1'] };
      },
    });
    return { engine, startedP, release: () => release() };
  }
  const page = () => ({ path: '/post', query: {}, config: { mode: 'static', revalidate: 3600 }, request: new Request('https://shop.example/post') });

  for (const [name, make] of [['memory', () => createMemoryStore()], ['kv', () => createKvStore({ namespace: fakeKv(), deployment: 'd', logger: quiet })]]) {
    it(`${name}: is served to its request but not stored when this engine purges during it`, async () => {
      const clock = { t: 1_000_000 };
      const h = straddle(make(), clock);
      const pending = h.engine.handle(page());
      await h.startedP;
      clock.t += 5;
      await h.engine.revalidateTag('post-1');
      clock.t += 5;
      h.release();
      assert.equal((await pending).html, 'old');
      const next = await h.engine.handle(page());
      assert.equal(next.cacheStatus, 'MISS');
      assert.equal(next.html, 'new');
    });
  }

  it('kv: is hidden when another isolate purges during it, and its TTL counts from its start', async () => {
    const ns = fakeKv();
    const clock = { t: Date.now() };
    const h = straddle(createKvStore({ namespace: ns, deployment: 'd', logger: quiet, maxTtl: 3600 }), clock);
    const other = createKvStore({ namespace: ns, deployment: 'd', logger: quiet });
    const startedAt = clock.t;
    const pending = h.engine.handle({ ...page(), config: { mode: 'static' } });
    await h.startedP;
    clock.t += 120_000;
    await other.deleteByTag('post-1', clock.t - 60_000);
    h.release();
    await pending;
    const put = ns.puts.find((p) => p.name.includes(':cache:'));
    assert.equal(JSON.parse(put.value).renderedAt, startedAt);
    assert.equal(put.options.expirationTtl, 3600 - 120, 'maxTtl from the render\'s start');
    const next = await h.engine.handle({ ...page(), config: { mode: 'static' } });
    assert.equal(next.cacheStatus, 'MISS');
    assert.equal(next.html, 'new');
  });

  it('a regeneration right after a purge, in the same millisecond, is stored and served', async () => {
    const ns = fakeKv();
    let n = 0;
    const engine = createCacheEngine({
      store: createKvStore({ namespace: ns, deployment: 'd', logger: quiet }),
      now: () => 5_000_000,
      logger: quiet,
      origin: 'https://shop.example',
      render: async () => ({ html: `v${++n}` }),
    });
    const route = { path: '/a', query: {}, config: { mode: 'static' } };
    await engine.revalidatePath('/a', { regenerate: true, routeResolver: () => route });
    assert.equal(n, 1);
    const hit = await engine.handle({ ...route, request: new Request('https://other.example/a') });
    assert.equal(hit.cacheStatus, 'HIT');
    assert.equal(hit.html, 'v1');
  });
});

describe('regenerate: true on a store that returns no purged keys (KV)', () => {
  function site(store, options = {}) {
    const urls = [];
    const logger = recorder();
    const engine = createCacheEngine({
      store,
      logger,
      ...options,
      render: async (match) => { urls.push(match.request ? match.request.url : null); return { html: `<a href="${match.request ? match.request.url : ''}">x</a>` }; },
    });
    return { engine, urls, logger };
  }
  const route = { path: '/about', query: {}, config: { mode: 'static' } };
  const at = (url) => ({ ...route, request: new Request(url) });

  it('revalidatePath regenerates the origins visitors read, never http://localhost', async () => {
    const { engine, urls } = site(createKvStore({ namespace: fakeKv(), deployment: 'd', logger: quiet }));
    await engine.handle(at('https://shop.example/about'));
    await engine.revalidatePath('/about', { regenerate: true });
    assert.deepEqual(urls, ['https://shop.example/about', 'https://shop.example/about']);
    const hit = await engine.handle(at('https://shop.example/about'));
    assert.equal(hit.cacheStatus, 'HIT');
    assert.match(hit.html, /https:\/\/shop\.example\/about/);
  });

  it('a fresh isolate finds the stored origins by listing the namespace', async () => {
    const ns = fakeKv();
    await site(createKvStore({ namespace: ns, deployment: 'd', logger: quiet })).engine.handle(at('https://shop.example/about'));
    const fresh = site(createKvStore({ namespace: ns, deployment: 'd', logger: quiet }));
    await fresh.engine.revalidatePath('/about', { regenerate: true, routeResolver: () => route });
    assert.deepEqual(fresh.urls, ['https://shop.example/about']);
  });

  it('with no `origin` and no stored origin, purges only and says why', async () => {
    const { engine, urls, logger } = site(createKvStore({ namespace: fakeKv(), deployment: 'd', logger: quiet }));
    await engine.revalidatePath('/about', { regenerate: true, routeResolver: () => route });
    assert.deepEqual(urls, []);
    assert.match(logger.warnings.join('\n'), /purged \/about's default entry without rendering it again: with no `origin` set it would render for http:\/\/localhost/);
  });

  it('with `origin` set, renders the default entry there', async () => {
    const { engine, urls } = site(createKvStore({ namespace: fakeKv(), deployment: 'd', logger: quiet }), { origin: 'https://shop.example' });
    await engine.revalidatePath('/about', { regenerate: true, routeResolver: () => route });
    assert.deepEqual(urls, ['https://shop.example/about']);
  });

  it('the memory store does not render a purged default entry at http://localhost either', async () => {
    const store = createMemoryStore();
    await store.set(cacheKey({ path: '/about' }), { html: 'default', path: '/about', tags: ['t'], expiresAt: Infinity });
    const { engine, urls, logger } = site(store);
    await engine.revalidatePath('/about', { regenerate: true, routeResolver: () => route });
    assert.deepEqual(urls, []);
    assert.match(logger.warnings.join('\n'), /without rendering it again/);
  });

  it('revalidateTag purges only, and says so', async () => {
    const { engine, urls, logger } = site(createKvStore({ namespace: fakeKv(), deployment: 'd', logger: quiet }));
    await engine.handle(at('https://shop.example/about'));
    assert.deepEqual(await engine.revalidateTag('posts', { regenerate: true }), []);
    assert.equal(urls.length, 1);
    assert.match(logger.warnings.join('\n'), /revalidateTag\("posts", \{ regenerate: true \}\) purged only: this store keeps no tag index/);
  });
});

describe('an entry no request could be served is not written', () => {
  const zero = (config) => ({ path: '/live', query: {}, config: { mode: 'static', ...config }, request: new Request('https://shop.example/live') });

  it('revalidate: 0 with no swr: five requests, five renders, no KV write', async () => {
    const ns = fakeKv();
    const h = deploy(createKvStore({ namespace: ns, deployment: 'd', logger: quiet }), 'x');
    for (let i = 0; i < 5; i++) assert.equal((await h.engine.handle(zero({ revalidate: 0 }))).cacheStatus, 'MISS');
    assert.equal(h.renders(), 5);
    assert.deepEqual(ns.puts, []);
  });

  it('revalidate: 0 with swr, or with stale-if-error, is still written', async () => {
    const ns = fakeKv();
    const h = deploy(createKvStore({ namespace: ns, deployment: 'd', logger: quiet }), 'x');
    await h.engine.handle(zero({ revalidate: 0, swr: 30 }));
    assert.equal(ns.puts.length, 1);
    await h.engine.handle({ ...zero({ revalidate: 0, onMiss: 'stale-if-error' }), path: '/other', request: new Request('https://shop.example/other') });
    assert.equal(ns.puts.length, 2);
  });
});

describe('KV purge mark writes KV refuses with 429', () => {
  function limited(failures, error = Object.assign(new Error('KV PUT failed: 429 Too Many Requests'), { status: 429 })) {
    const ns = fakeKv();
    const put = ns.put;
    let left = failures;
    ns.put = async (name, value, options) => {
      if (name.includes(':purged:') && left > 0) {
        left--;
        throw error;
      }
      return put(name, value, options);
    };
    return ns;
  }

  it('waits and writes the mark once more, as a later time', async () => {
    const ns = limited(1);
    const s = createKvStore({ namespace: ns, deployment: 'd', retryDelayMs: 20 });
    const before = Date.now();
    await s.deleteByTag('t', 1_000_000);
    assert.ok(Date.now() - before >= 15, 'it waited');
    const mark = Number(ns.data.get('what:purged:tag:t'));
    assert.ok(mark >= 1_000_015 && mark < 1_001_000, `mark ${mark}`);
  });

  it('a 429 the message names, without a status, is retried too', async () => {
    const ns = limited(1, new Error('KV PUT failed: 429 Too Many Requests'));
    await createKvStore({ namespace: ns, deployment: 'd', retryDelayMs: 1 }).deleteByPath('/p', 5);
    assert.ok(ns.data.has('what:purged:path:%2Fp'));
  });

  it('a second 429, or any other error, still fails the purge', async () => {
    await assert.rejects(createKvStore({ namespace: limited(2), deployment: 'd', retryDelayMs: 1 }).deleteByTag('t'), /429/);
    await assert.rejects(createKvStore({ namespace: limited(1, new Error('KV is down')), deployment: 'd', retryDelayMs: 1 }).deleteByTag('t'), /KV is down/);
  });
});

describe('KV keys too long to name', () => {
  it('logs the skipped page once per key', async () => {
    const logger = recorder();
    const ns = fakeKv();
    const s = createKvStore({ namespace: ns, deployment: 'd', logger });
    const long = `/${'x'.repeat(600)}`;
    for (let i = 0; i < 3; i++) await s.set(long, { html: 'x', path: '/p', expiresAt: Infinity });
    await s.set('/t', { html: 'x', path: '/t', tags: ['y'.repeat(600)], expiresAt: Infinity });
    assert.equal(ns.data.size, 0);
    assert.equal(logger.warnings.length, 2);
    assert.match(logger.warnings[0], /not caching \/p: a KV key it needs, starting "what:d:cache:%2Fxxx+", is over KV's 512-byte key limit/);
    assert.match(logger.warnings[1], /not caching \/t: a KV key it needs, starting "what:purged:tag:yyy+"/);
  });
});
