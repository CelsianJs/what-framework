// Edge adapters: Cloudflare worker + Vercel function are thin Web-Fetch
// handlers over the same core.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { h } from 'what-core';
import { createMemoryStore, createCacheEngine } from 'what-isr';
import { createCloudflareHandler } from '../src/adapter/cloudflare.js';
import { createVercelHandler, buildVercelOutput } from '../src/adapter/vercel.js';

const routes = [{ path: '/', component: () => h('main', {}, 'edge'), mode: 'server', page: { mode: 'server' } }];

describe('Cloudflare adapter', () => {
  it('exposes a fetch(request, env, ctx) that renders', async () => {
    const worker = createCloudflareHandler({ routes });
    const res = await worker.fetch(new Request('http://x/'), {}, { waitUntil() {} });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /<main data-hk="0">edge<\/main>/);
  });

  it('a cached page\'s loader sees request.__env and request.__ctx, behind a proxy that reports https too', async () => {
    const seen = [];
    const envRoutes = [{
      path: '/env',
      component: ({ loaderData }) => h('p', {}, loaderData.text),
      loader: ({ request }) => {
        seen.push({ url: request.url, env: request.__env, ctx: request.__ctx });
        return { text: 'ok' };
      },
      page: { mode: 'static', revalidate: 60 },
    }];
    const worker = createCloudflareHandler({ routes: envRoutes, cache: createCacheEngine({ store: createMemoryStore() }) });
    const env = { GREETING: 'hi' };
    const ctx = { waitUntil() {} };
    // An http URL with x-forwarded-proto: https: the handler rebuilds the
    // request at https for the cache, and the fields must survive that too.
    const res = await worker.fetch(new Request('http://x.test/env', { headers: { 'x-forwarded-proto': 'https' } }), env, ctx);
    assert.equal(res.status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'https://x.test/env');
    assert.equal(seen[0].env, env);
    assert.equal(seen[0].ctx, ctx);
  });

  it('hands ctx.waitUntil, bound to ctx, to a stale page\'s background regeneration', async () => {
    let t = 0;
    let renders = 0;
    const isrRoutes = [{
      path: '/isr',
      component: ({ loaderData }) => h('p', {}, loaderData.n),
      loader: () => ({ n: `render ${++renders}` }),
      page: { mode: 'static', revalidate: 60, swr: 600 },
    }];
    const cache = createCacheEngine({ store: createMemoryStore(), now: () => t });
    const worker = createCloudflareHandler({ routes: isrRoutes, cache });
    const handed = [];
    // Like a Workers ExecutionContext: waitUntil needs `this`.
    const ctx = { waitUntil(promise) { if (this !== ctx) throw new TypeError('Illegal invocation'); handed.push(promise); } };
    await worker.fetch(new Request('http://x/isr'), {}, ctx);
    t += 120_000;
    const stale = await worker.fetch(new Request('http://x/isr'), {}, ctx);
    assert.equal(stale.headers.get('x-what-cache'), 'STALE');
    assert.equal(handed.length, 1);
    await handed[0];
    const fresh = await worker.fetch(new Request('http://x/isr'), {}, ctx);
    assert.equal(fresh.headers.get('x-what-cache'), 'HIT');
    assert.match(await fresh.text(), /render 2/);
  });
});

describe('Vercel adapter', () => {
  it('createVercelHandler renders as a Web-Fetch function', async () => {
    const handler = createVercelHandler({ routes });
    const res = await handler(new Request('http://x/'));
    assert.match(await res.text(), /edge/);
  });

  it('buildVercelOutput emits a v3 config routing to the function', async () => {
    const { mkdtemp, readFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'whatvercel-'));
    await buildVercelOutput({ outDir: dir });
    const cfg = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
    assert.equal(cfg.version, 3);
    assert.ok(cfg.routes.some((r) => r.dest === '/render'));
    await rm(dir, { recursive: true, force: true });
  });
});
