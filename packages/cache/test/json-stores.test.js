// The engine against the stores that keep entries as JSON. JSON writes
// Infinity as null, so a page with no `revalidate` (expiresAt Infinity) has to
// come back durable, or every request re-renders it and writes it again.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCacheEngine } from '../src/isr.js';
import { createKvStore } from '../src/stores/kv-store.js';
import { createRedisStore } from '../src/stores/redis-store.js';
import { createFilesystemStore } from '../src/stores/filesystem-store.js';

function fakeKv() {
  const data = new Map();
  let writes = 0;
  return {
    writes: () => writes,
    async get(name) { return data.has(name) ? data.get(name) : null; },
    async put(name, value) { writes++; data.set(name, value); },
    async delete(name) { data.delete(name); },
    async list() { return { keys: [...data.keys()].map((name) => ({ name })), list_complete: true }; },
  };
}

function fakeRedis() {
  const kv = new Map();
  const sets = new Map();
  let writes = 0;
  return {
    writes: () => writes,
    async get(k) { return kv.has(k) ? kv.get(k) : null; },
    async set(k, v) { writes++; kv.set(k, v); },
    async del(k) { kv.delete(k); sets.delete(k); },
    async sadd(k, m) { (sets.get(k) || sets.set(k, new Set()).get(k)).add(m); },
    async srem(k, m) { sets.get(k)?.delete(m); },
    async smembers(k) { return [...(sets.get(k) || [])]; },
    async keys(pattern) { return [...kv.keys()].filter((k) => k.startsWith(pattern.replace(/\*$/, ''))); },
  };
}

function engineWith(store, logger = { warn() {}, error() {} }, options = {}) {
  let renders = 0;
  const render = async () => {
    renders++;
    return { html: `<p>render#${renders}</p>`, head: '', state: null };
  };
  const engine = createCacheEngine({ store, render, logger, ...options });
  return { engine, renders: () => renders };
}

// A static page: no `revalidate`, so it is durable until a purge.
const durable = { path: '/about', query: {}, config: { mode: 'static' } };

let dir;
before(async () => { dir = await mkdtemp(join(tmpdir(), 'what-json-stores-')); });
after(async () => { await rm(dir, { recursive: true, force: true }); });

describe('JSON stores keep a page with no revalidate durable', () => {
  const cases = [
    ['kv', () => { const ns = fakeKv(); return { store: createKvStore({ namespace: ns, deployment: 'd1' }), writes: ns.writes }; }],
    ['redis', () => { const client = fakeRedis(); return { store: createRedisStore({ client, deployment: 'd1' }), writes: client.writes }; }],
    ['filesystem', () => ({ store: createFilesystemStore({ dir: join(dir, 'fs'), deployment: 'd1' }), writes: null })],
  ];
  for (const [name, make] of cases) {
    it(`${name}: the second request is a HIT, rendered and written once`, async () => {
      const { store, writes } = make();
      const h = engineWith(store);
      assert.equal((await h.engine.handle(durable)).cacheStatus, 'MISS');
      const second = await h.engine.handle(durable);
      assert.equal(second.cacheStatus, 'HIT');
      assert.match(second.html, /render#1/);
      assert.equal(h.renders(), 1);
      if (writes) assert.equal(writes(), 1);
    });
  }
});

describe('a failing store never fails a request', () => {
  function failing({ get = false, set = false, keys = false } = {}) {
    const ns = fakeKv();
    const store = createKvStore({ namespace: ns, deployment: '' });
    return {
      ...store,
      get: get ? async () => { throw new Error('KV read timed out'); } : store.get,
      set: set ? async () => { throw new Error('KV write limit'); } : store.set,
      keys: keys ? async () => { throw new Error('KV list failed'); } : store.keys,
    };
  }
  const recorder = () => {
    const errors = [];
    return { errors, warn() {}, error: (...args) => errors.push(args.map(String).join(' ')) };
  };

  it('a failed read renders the page and logs it', async () => {
    const logger = recorder();
    const h = engineWith(failing({ get: true }), logger);
    const r = await h.engine.handle(durable);
    assert.equal(r.cacheStatus, 'MISS');
    assert.match(r.html, /render#1/);
    assert.match(logger.errors[0], /cache read failed, rendering the page: Error: KV read timed out/);
  });

  it('a failed write still serves the page and logs it', async () => {
    const logger = recorder();
    const h = engineWith(failing({ set: true }), logger);
    const r = await h.engine.handle(durable);
    assert.equal(r.status, 200);
    assert.match(r.html, /render#1/);
    assert.match(logger.errors[0], /cache write failed, the page is served uncached: Error: KV write limit/);
  });

  it('a failed listing still regenerates the default entry', async () => {
    const logger = recorder();
    const h = engineWith(failing({ keys: true }), logger, { origin: 'https://shop.example' });
    const entry = await h.engine.regenerate({ path: '/about', query: {}, config: { mode: 'static' } });
    assert.match(entry.html, /render#1/);
    assert.match(logger.errors[0], /listing the cache failed/);
  });

  it('a KV store with no binding serves every request uncached', async () => {
    const logger = recorder();
    const h = engineWith(createKvStore({ namespace: () => undefined, deployment: '', logger }), logger);
    assert.equal((await h.engine.handle(durable)).cacheStatus, 'MISS');
    assert.equal((await h.engine.handle(durable)).cacheStatus, 'MISS');
    assert.equal(h.renders(), 2);
  });
});
