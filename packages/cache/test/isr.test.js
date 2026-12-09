import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createCacheEngine } from '../src/isr.js';
import { createMemoryStore } from '../src/stores/memory-store.js';
import { makeEntry } from '../src/stores/store-interface.js';

// Controllable clock + counting render so we can assert exactly how many renders
// happen under each cache state.
function harness({ revalidate = 60, swr = 600, onMiss, renderDelay = 0 } = {}) {
  let t = 1_000_000;
  const now = () => t;
  const advance = (sec) => { t += sec * 1000; };
  let renders = 0;
  const render = async () => {
    renders++;
    if (renderDelay) await new Promise((r) => setTimeout(r, renderDelay));
    return { html: `<p>render#${renders}</p>`, head: '', state: null, tags: ['posts'] };
  };
  const store = createMemoryStore();
  const engine = createCacheEngine({ store, render, now });
  const route = { path: '/p', query: {}, config: { mode: 'static', revalidate, swr, onMiss } };
  return { engine, route, advance, now, store, renders: () => renders };
}

describe('ISR engine', () => {
  it('cold miss renders once and serves MISS', async () => {
    const h = harness();
    const r = await h.engine.handle(h.route);
    assert.equal(r.cacheStatus, 'MISS');
    assert.match(r.html, /render#1/);
    assert.equal(h.renders(), 1);
  });

  it('serves a fresh entry from cache with no re-render (HIT)', async () => {
    const h = harness();
    await h.engine.handle(h.route);
    const r = await h.engine.handle(h.route);
    assert.equal(r.cacheStatus, 'HIT');
    assert.equal(h.renders(), 1, 'no second render within revalidate window');
  });

  it('serves stale immediately then regenerates in the background (STALE)', async () => {
    const h = harness({ revalidate: 60, swr: 600 });
    await h.engine.handle(h.route);   // render #1
    h.advance(120);                   // now stale (past 60s, within swr)
    const r = await h.engine.handle(h.route);
    assert.equal(r.cacheStatus, 'STALE');
    assert.match(r.html, /render#1/, 'stale content served immediately');
    // background regeneration happens; wait a tick
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(h.renders(), 2, 'one background regeneration fired');
    // next request is fresh again
    const r2 = await h.engine.handle(h.route);
    assert.equal(r2.cacheStatus, 'HIT');
    assert.match(r2.html, /render#2/);
  });

  it('hands a stale entry\'s background regeneration to routeMatch.waitUntil', async () => {
    // A Workers runtime stops a request's work when its response is sent; the
    // adapter passes ctx.waitUntil so the refresh outlives the response.
    const h = harness({ revalidate: 60, swr: 600, renderDelay: 10 });
    const handed = [];
    const route = { ...h.route, waitUntil: (promise) => handed.push(promise) };
    await h.engine.handle(route);
    assert.equal(handed.length, 0, 'a miss renders in the request, nothing to hand over');
    h.advance(120);
    const r = await h.engine.handle(route);
    assert.equal(r.cacheStatus, 'STALE');
    assert.equal(handed.length, 1);
    assert.equal(h.renders(), 2, 'the regeneration started');
    await handed[0];
    const fresh = await h.engine.handle(route);
    assert.equal(fresh.cacheStatus, 'HIT', 'the promise settles once the new entry is stored');
    assert.match(fresh.html, /render#2/);
  });

  it('a failed background regeneration settles the waitUntil promise, it never rejects', async () => {
    let fail = false;
    const store = createMemoryStore();
    const errors = [];
    const engine = createCacheEngine({
      store,
      render: async () => { if (fail) throw new Error('db down'); return { html: '<p>ok</p>' }; },
      logger: { error: (...args) => errors.push(args.join(' ')), warn() {} },
      now: (() => { let t = 0; return () => (t += 61_000); })(),
    });
    const handed = [];
    const route = { path: '/f', query: {}, config: { mode: 'static', revalidate: 60, swr: 600 }, waitUntil: (p) => handed.push(p) };
    await engine.handle(route);
    fail = true;
    assert.equal((await engine.handle(route)).cacheStatus, 'STALE');
    await handed[0];
    assert.match(errors.join('\n'), /background regenerate failed/);
  });

  it('dedupes concurrent regenerations (one render for N concurrent cold hits)', async () => {
    const h = harness({ renderDelay: 30 });
    const results = await Promise.all(Array.from({ length: 25 }, () => h.engine.handle(h.route)));
    assert.equal(h.renders(), 1, 'exactly one render despite 25 concurrent misses');
    for (const r of results) assert.match(r.html, /render#1/);
  });

  it('emits Cache-Control headers with the cache status', async () => {
    const h = harness();
    const r = await h.engine.handle(h.route);
    assert.match(r.headers['Cache-Control'], /s-maxage=60/);
    assert.equal(r.headers['X-What-Cache'], 'MISS');
    assert.equal(r.headers['Cache-Tag'], 'posts');
  });

  it('past the swr window, a cold-ish entry blocks and re-renders (MISS)', async () => {
    const h = harness({ revalidate: 60, swr: 60 });
    await h.engine.handle(h.route);  // #1
    h.advance(600);                  // way past expires+swr
    const r = await h.engine.handle(h.route);
    assert.equal(r.cacheStatus, 'MISS');
    assert.match(r.html, /render#2/);
  });

  it('never caches non-200 renders (soft-404s re-render on every request)', async () => {
    let t = 0; const now = () => t;
    let renders = 0;
    const render = async () => {
      renders++;
      return { html: '<p>Not found</p>', head: '', state: null, tags: [], status: 404 };
    };
    const store = createMemoryStore();
    const engine = createCacheEngine({ store, render, now });
    const route = { path: '/blog/nope', query: {}, config: { mode: 'static', revalidate: 60, swr: 600 } };

    const r1 = await engine.handle(route);
    assert.equal(r1.status, 404, 'real status passes through');
    assert.equal(r1.cacheStatus, 'MISS');
    assert.match(r1.headers['Cache-Control'], /no-store/, '404 must not be CDN-cacheable');
    assert.deepEqual(await store.keys(), [], '404 entry must not be stored');

    const r2 = await engine.handle(route);
    assert.equal(r2.cacheStatus, 'MISS', 'no HIT for a 404 — re-rendered');
    assert.equal(r2.status, 404);
    assert.equal(renders, 2, 'each request re-renders; nothing was cached');
  });

  it('never caches 5xx renders either', async () => {
    const store = createMemoryStore();
    const engine = createCacheEngine({
      store,
      render: async () => ({ html: '<p>boom</p>', status: 500, tags: [] }),
      now: () => 0,
    });
    const route = { path: '/err', query: {}, config: { mode: 'static', revalidate: 60 } };
    const r = await engine.handle(route);
    assert.equal(r.status, 500);
    assert.deepEqual(await store.keys(), []);
  });

  it('a non-200 background regeneration leaves the cached 200 entry intact', async () => {
    let t = 1_000_000; const now = () => t;
    let renders = 0;
    const render = async () => {
      renders++;
      return renders === 1
        ? { html: '<p>good</p>', head: '', state: null, tags: [] }          // 200
        : { html: '<p>Not found</p>', head: '', state: null, tags: [], status: 404 };
    };
    const store = createMemoryStore();
    const engine = createCacheEngine({ store, render, now });
    const route = { path: '/p', query: {}, config: { mode: 'static', revalidate: 60, swr: 600 } };

    await engine.handle(route);             // cache the 200
    t += 120_000;                           // stale, within swr
    const r = await engine.handle(route);   // serves stale, regen → 404 in background
    assert.equal(r.cacheStatus, 'STALE');
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(renders, 2, 'background regeneration ran');
    const [key] = await store.keys();
    assert.ok(key, 'good entry still stored');
    const entry = await store.get(key);
    assert.match(entry.html, /good/, '404 regen must not overwrite the cached 200');
    assert.equal(entry.status, 200);
  });

  it('never caches a vary route when the adapter supplied no headers', async () => {
    let renders = 0;
    const store = createMemoryStore();
    const engine = createCacheEngine({
      store,
      render: async () => { renders++; return { html: `<p>user#${renders}</p>`, tags: [] }; },
      now: () => 0,
      logger: { warn() {}, error() {} },
    });
    const route = { path: '/account', query: {}, config: { mode: 'hybrid', revalidate: 60, vary: ['cookie:session'] } };

    const r1 = await engine.handle(route);
    assert.equal(r1.cacheStatus, 'BYPASS');
    assert.match(r1.headers['Cache-Control'], /private, no-store/);
    assert.deepEqual(await store.keys(), [], 'a per-user render must never be stored');

    const r2 = await engine.handle(route);
    assert.match(r2.html, /user#2/, 'second visitor gets their own render, not the first one');
  });

  it('keys vary routes per user when the adapter supplies headers', async () => {
    const store = createMemoryStore();
    let renders = 0;
    const engine = createCacheEngine({
      store,
      render: async (rm) => { renders++; return { html: `<p>${rm.varyHeaders.cookie}</p>`, tags: [] }; },
      now: () => 0,
    });
    const config = { mode: 'hybrid', revalidate: 60, vary: ['cookie:session'] };
    const visit = (cookie) => engine.handle({ path: '/account', query: {}, config, varyHeaders: { cookie } });

    const alice = await visit('session=alice');
    const bob = await visit('session=bob');
    assert.match(alice.html, /alice/);
    assert.match(bob.html, /bob/, "Alice's HTML must not be served to Bob");
    assert.equal(renders, 2);
    assert.equal((await store.keys()).length, 2, 'one entry per user');

    const aliceAgain = await visit('session=alice');
    assert.equal(aliceAgain.cacheStatus, 'HIT');
    assert.match(aliceAgain.html, /alice/);
    assert.match(aliceAgain.headers['Cache-Control'], /private, no-store/, 'never shareable at the edge');
  });

  it('never advertises a routeMatch-level vary route as publicly shareable', async () => {
    const store = createMemoryStore();
    let renders = 0;
    const engine = createCacheEngine({
      store,
      render: async (rm) => { renders++; return { html: `<p>${rm.varyHeaders.cookie}</p>`, tags: [] }; },
      now: () => 0,
    });
    // vary declared on the routeMatch, not in the page config. The cache key
    // honours it; the headers must not disagree.
    const visit = (cookie) => engine.handle({
      path: '/account',
      query: {},
      config: { mode: 'hybrid', revalidate: 60 },
      vary: ['cookie:session'],
      varyHeaders: { cookie },
    });

    const alice = await visit('session=alice');
    const bob = await visit('session=bob');
    assert.match(alice.html, /alice/);
    assert.match(bob.html, /bob/);
    assert.equal((await store.keys()).length, 2, 'the key already varies per user');
    assert.equal(renders, 2, 'each distinct cookie must miss and render its own entry');

    for (const r of [alice, bob]) {
      assert.doesNotMatch(r.headers['Cache-Control'], /public/, `per-user HTML advertised as shareable: ${JSON.stringify(r.headers)}`);
      assert.match(r.headers['Cache-Control'], /private, no-store/);
    }
  });

  it('a hybrid route without an explicit revalidate is not fresh forever', async () => {
    let t = 0; const now = () => t;
    let renders = 0;
    const store = createMemoryStore();
    const engine = createCacheEngine({ store, render: async () => { renders++; return { html: `<p>#${renders}</p>`, tags: [] }; }, now });
    const route = { path: '/p', query: {}, config: { mode: 'hybrid' } };

    await engine.handle(route);
    t += 3600_000;
    const r = await engine.handle(route);
    assert.notEqual(r.cacheStatus, 'HIT', 'an hour later it must not still be fresh');
    assert.equal(renders, 2);
  });

  it('stale-if-error serves stale when regeneration throws', async () => {
    let t = 0; const now = () => t;
    let calls = 0;
    const render = async () => {
      calls++;
      if (calls === 1) return { html: '<p>ok</p>', head: '', state: null, tags: [] };
      throw new Error('upstream down');
    };
    const store = createMemoryStore();
    const engine = createCacheEngine({ store, render, now });
    const route = { path: '/p', query: {}, config: { mode: 'static', revalidate: 1, swr: 1, onMiss: 'stale-if-error' } };
    await engine.handle(route);     // cache ok
    t += 10_000;                    // expire beyond swr
    const r = await engine.handle(route);
    assert.match(r.html, /ok/, 'served stale despite regeneration failure');
  });
  it('without stale-if-error, an expired entry whose regeneration throws is not served: the error is', async () => {
    let t = 0; const now = () => t;
    let calls = 0;
    const render = async () => {
      calls++;
      if (calls === 1) return { html: '<p>ok</p>', head: '', state: null, tags: [] };
      throw new Error('upstream down');
    };
    const engine = createCacheEngine({ store: createMemoryStore(), render, now, logger: { warn() {}, error() {} } });
    const route = { path: '/p', query: {}, config: { mode: 'static', revalidate: 1, swr: 1 } };
    await engine.handle(route);
    t += 10_000;
    await assert.rejects(engine.handle(route), /upstream down/);
  });

  it('keyFor refuses a route that declares vary when the adapter supplied no headers, with its code', () => {
    const engine = createCacheEngine({ store: createMemoryStore(), render: async () => ({ html: '' }) });
    assert.throws(() => engine.keyFor({ path: '/p', query: {}, config: { vary: ['cookie:session'] } }), { code: 'ERR_ISR_VARY_NO_HEADERS' });
  });

  it('honours an explicit revalidate: 0 instead of falling back to the hybrid default', async () => {
    const e = makeEntry({ html: '<p>x</p>' }, { mode: 'hybrid', revalidate: 0 }, 1000);
    assert.equal(e.maxAge, 0, 'explicit 0 must not be coerced to the 60s hybrid default');
  });

  it('still applies the hybrid default when revalidate is absent', async () => {
    const e = makeEntry({ html: '<p>x</p>' }, { mode: 'hybrid' }, 1000);
    assert.equal(e.maxAge, 60);
  });

  it('revalidatePath resolves when the resolved route cannot be keyed', async () => {
    // keyFor() throws for a route that declares `vary` with no request headers.
    // Called as an argument expression, that rejection escaped the .catch().
    const store = createMemoryStore();
    const errors = [];
    const engine = createCacheEngine({
      store,
      render: async () => ({ html: '<p>x</p>', head: '', state: null, tags: [] }),
      logger: { warn() {}, error: (...a) => errors.push(a) },
      origin: 'https://site.test',
    });
    const routeResolver = () => ({ path: '/p', query: {}, config: { vary: ['cookie:session'] } });
    const deleted = await engine.revalidatePath('/p', { regenerate: true, routeResolver });
    assert.deepEqual(deleted, []);
    assert.equal(errors.length, 1, 'the failure is logged, not thrown');
  });

  it('revalidateTag resolves when a resolved route cannot be keyed', async () => {
    const store = createMemoryStore();
    await store.set('k', { html: '<p>x</p>', tags: ['t'], path: '/p', expiresAt: Infinity });
    const engine = createCacheEngine({
      store,
      render: async () => ({ html: '<p>x</p>', head: '', state: null, tags: [] }),
      logger: { warn() {}, error() {} },
    });
    const routeResolver = () => ({ path: '/p', query: {}, config: { vary: ['cookie:session'] } });
    await assert.doesNotReject(() => engine.revalidateTag('t', { regenerate: true, routeResolver }));
  });
});

// A stored render is made of what its key is made of. A request that carried an
// input the key ignores or reads differently (a tracking parameter, a repeated
// cookie name) stored, under the key every visitor shares, a page built from
// it.
describe('ISR engine: purges, and regeneration after one', () => {
  const route = (path, extra = {}) => ({ path, query: {}, config: { mode: 'static', revalidate: 60, tags: ['posts'] }, ...extra });
  function counting() {
    const rendered = [];
    const store = createMemoryStore();
    const engine = createCacheEngine({
      store,
      render: async (rm) => { rendered.push(rm.path); return { html: `<p>${rm.path} #${rendered.length}</p>`, tags: ['posts'] }; },
      logger: { warn() {}, error() {} },
      origin: 'https://site.test',
    });
    return { engine, store, rendered };
  }

  it('a purge without `regenerate` renders nothing: the next request does', async () => {
    const { engine, store, rendered } = counting();
    await engine.handle(route('/a'));
    await engine.revalidatePath('/a');
    await engine.revalidateTag('posts');
    assert.deepEqual(rendered, ['/a']);
    assert.deepEqual(await store.keys(), []);
  });

  it('revalidateTag with `regenerate` renders each purged entry again and stores it', async () => {
    const { engine, store, rendered } = counting();
    await engine.handle(route('/a'));
    await engine.handle(route('/b'));
    const deleted = await engine.revalidateTag('posts', { regenerate: true, routeResolver: (key) => route(key.includes('/a') ? '/a' : '/b') });
    assert.equal(deleted.length, 2);
    assert.deepEqual(rendered.sort(), ['/a', '/a', '/b', '/b']);
    assert.equal((await store.keys()).length, 2, 'both stored again');
    assert.equal((await engine.handle(route('/a'))).cacheStatus, 'HIT');
  });

  it('a route the resolver gives with a request regenerates that request\'s entry', async () => {
    const { engine, store, rendered } = counting();
    const at = (url) => route('/a', { request: new Request(url) });
    await engine.handle(at('https://one.test/a'));
    for (const purge of [() => engine.revalidatePath('/a', { regenerate: true, routeResolver: () => at('https://one.test/a') }),
      () => engine.revalidateTag('posts', { regenerate: true, routeResolver: () => at('https://one.test/a') })]) {
      await purge();
      assert.deepEqual(await store.keys(), [engine.keyFor(at('https://one.test/a'))]);
    }
    assert.equal(rendered.length, 3);
  });
});

describe('ISR engine: a request that leaves a shared regeneration', () => {
  function gated() {
    let release;
    const gate = new Promise((r) => { release = r; });
    let renderSignal = null;
    const engine = createCacheEngine({
      store: createMemoryStore(),
      render: async (_rm, ctx) => { renderSignal = ctx.signal; await gate; return { html: '<p>done</p>' }; },
    });
    return { engine, release, signal: () => renderSignal };
  }
  const route = (extra = {}) => ({ path: '/p', query: {}, config: { mode: 'static', revalidate: 60 }, ...extra });

  it('a request with no signal holds the render: the one that leaves does not abort it', async () => {
    const { engine, release, signal } = gated();
    const staying = engine.handle(route());
    const leaver = new AbortController();
    const leaving = engine.handle(route({ signal: leaver.signal }));
    await new Promise((r) => setImmediate(r));
    leaver.abort();
    await assert.rejects(leaving);
    assert.equal(signal().aborted, false);
    release();
    assert.equal((await staying).html, '<p>done</p>');
  });

  it('a request whose signal has already aborted is rejected at once', async () => {
    const { engine, release } = gated();
    const result = engine.handle(route({ signal: AbortSignal.abort() }));
    const outcome = await Promise.race([result.then(() => 'resolved', () => 'rejected'), new Promise((r) => setTimeout(r, 50, 'pending'))]);
    release();
    assert.equal(outcome, 'rejected');
  });
});

describe('ISR engine: the key and a stored render see the same request', () => {
  const firstCookie = (header, name) => (new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(header || '') || [])[1] ?? '';
  const engineFor = (render) => createCacheEngine({ store: createMemoryStore(), render });
  const request = (url, cookie) => new Request(url, { headers: cookie ? { cookie } : {} });

  it('a repeated cookie name counts once, its first value, in the key and in the render', async () => {
    const engine = engineFor(async (rm) => ({ html: `<p>${firstCookie(rm.request.headers.get('cookie'), 'theme')}</p>`, tags: [] }));
    const config = { mode: 'hybrid', revalidate: 60, vary: ['cookie:theme'] };
    const visit = (cookie) => engine.handle({ path: '/', query: {}, config, varyHeaders: { cookie }, request: request('https://shop.test/', cookie) });
    const attacker = await visit('theme=<b>paid-link</b>; theme=dark');
    assert.equal(attacker.html, '<p><b>paid-link</b></p>');
    const visitor = await visit('theme=dark');
    assert.equal(visitor.cacheStatus, 'MISS', 'the attacker\'s render is not under the dark-theme key');
    assert.equal(visitor.html, '<p>dark</p>');
  });

  // The other order: the key reads the first `theme`, the visitors' `dark`. A
  // render that parses cookies naively keeps the last value of a name (an
  // object built from the pairs), so without the canonical header it would
  // store the attacker's text under the key every dark-theme visitor shares.
  for (const method of ['GET', 'HEAD']) {
    it(`a render that reads the last value of a repeated cookie name sees the first one, from the request and from the headers (${method})`, async () => {
      const lastCookie = (header, name) => {
        const pairs = Object.fromEntries(String(header || '').split(';').map((p) => p.trim().split('=')).filter(([k]) => k));
        return pairs[name] ?? '';
      };
      const engine = engineFor(async (rm) => ({
        html: `<p>${lastCookie(rm.request.headers.get('cookie'), 'theme')}|${lastCookie(rm.headers.cookie, 'theme')}</p>`,
        tags: [],
      }));
      const config = { mode: 'hybrid', revalidate: 60, vary: ['cookie:theme'] };
      const visit = (cookie, m = 'GET') => engine.handle({
        path: '/', query: {}, config, varyHeaders: { cookie }, headers: { cookie },
        request: new Request('https://shop.test/', { method: m, headers: { cookie } }),
      });
      const attacker = await visit('theme=dark; theme=<b>paid-link</b>', method);
      assert.equal(attacker.html, '<p>dark|dark</p>', 'the render saw the value its key was made of');
      const visitor = await visit('theme=dark');
      assert.equal(visitor.cacheStatus, 'HIT');
      assert.equal(visitor.html, '<p>dark|dark</p>');
    });
  }

  it('a query parameter the key ignores reaches neither the render\'s query nor its request URL', async () => {
    const seen = [];
    const engine = engineFor(async (rm) => {
      seen.push([rm.query, new URL(rm.request.url).search]);
      return { html: `<p>${rm.query.utm_source ?? ''}${new URL(rm.request.url).searchParams.get('utm_source') ?? ''}</p>`, tags: [] };
    });
    const config = { mode: 'hybrid', revalidate: 60 };
    const attacker = await engine.handle({ path: '/landing', query: { utm_source: 'CALL-555-0100', page: '2' }, config, request: request('https://shop.test/landing?utm_source=CALL-555-0100&page=2') });
    assert.equal(attacker.html, '<p></p>');
    assert.deepEqual(seen, [[Object.assign(Object.create(null), { page: '2' }), '?page=2']]);
    const visitor = await engine.handle({ path: '/landing', query: { page: '2' }, config, request: request('https://shop.test/landing?page=2') });
    assert.equal(visitor.cacheStatus, 'HIT');
    assert.equal(visitor.html, '<p></p>');
  });
});
