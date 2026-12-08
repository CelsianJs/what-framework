// Static export adapter.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { h } from 'what-core';
import { exportStatic } from '../src/adapter/static.js';
import { renderDocument } from '../src/index.js';

let outDir;
before(async () => { outDir = await mkdtemp(join(tmpdir(), 'whatexport-')); });
after(async () => { await rm(outDir, { recursive: true, force: true }); });

describe('exportStatic', () => {
  for (const mode of ['static', 'hybrid']) {
    it(`shares one loader snapshot between ${mode} HTML and navigation data`, async () => {
      let calls = 0;
      const path = `/snapshot-${mode}`;
      await exportStatic({ outDir, routes: [{
        path, page: { mode },
        component: ({ loaderData }) => h('main', {}, `revision:${loaderData.revision}`),
        loader: async () => ({ revision: ++calls }),
      }] });
      const html = await readFile(join(outDir, path, 'index.html'), 'utf8');
      const inline = JSON.parse(html.match(/<script id="__what_data" type="application\/json">([\s\S]*?)<\/script>/)[1]);
      const data = JSON.parse(await readFile(join(outDir, path, '__what_data.json'), 'utf8'));
      assert.equal(calls, 1);
      assert.match(html, /<main data-hk="0">revision:1<\/main>/);
      assert.deepEqual(data.loaderData, inline.loaderData);
    });
  }

  it('isolates snapshots across concrete paths and repeated exports', async () => {
    let calls = 0;
    const route = {
      path: '/snapshots/:slug', page: { mode: 'static' },
      getStaticPaths: async () => ({ paths: [{ params: { slug: 'a' } }, { params: { slug: 'b' } }] }),
      loader: async ({ params }) => ({ slug: params.slug, revision: ++calls }),
      component: ({ loaderData }) => h('main', {}, `${loaderData.slug}:${loaderData.revision}`),
    };
    const originalLoader = route.loader;
    for (const round of [0, 1]) {
      await exportStatic({ outDir, routes: [route] });
      for (const [index, slug] of ['a', 'b'].entries()) {
        const data = JSON.parse(await readFile(join(outDir, `snapshots/${slug}/__what_data.json`), 'utf8'));
        assert.deepEqual(data.loaderData, { slug, revision: round * 2 + index + 1 });
      }
    }
    assert.equal(calls, 4);
    assert.equal(route.loader, originalLoader, 'do not replace the caller-owned loader');
  });

  it('shares the snapshot with a custom renderer even if it reads the loader repeatedly', async () => {
    let calls = 0;
    const render = async (page, ctx) => {
      const first = await page.loader(ctx);
      const second = await page.loader(ctx);
      assert.equal(first, second);
      return renderDocument(page, ctx);
    };
    await exportStatic({ outDir, render, routes: [{
      path: '/custom-snapshot', page: { mode: 'static' },
      loader: async () => ({ revision: ++calls }),
      component: ({ loaderData }) => h('main', {}, loaderData.revision),
    }] });
    assert.equal(calls, 1);
    const data = JSON.parse(await readFile(join(outDir, 'custom-snapshot/__what_data.json'), 'utf8'));
    assert.deepEqual(data.loaderData, { revision: 1 });
  });

  it('does not write an HTML artifact when its loader rejects', async () => {
    const error = new Error('snapshot unavailable');
    await assert.rejects(exportStatic({ outDir, routes: [{
      path: '/rejected-snapshot', page: { mode: 'static' },
      loader: async () => { throw error; },
      component: () => h('main', {}, 'unreachable'),
    }] }), error);
    await assert.rejects(readFile(join(outDir, 'rejected-snapshot/index.html')), { code: 'ENOENT' });
  });

  it('lets custom renderers prepare loader context before the first read', async () => {
    let calls = 0;
    await exportStatic({ outDir, routes: [{
      path: '/prepared-context', page: { mode: 'static' },
      loader: ({ query }) => {
        calls++;
        assert.equal(query.preview, true);
        return { preview: query.preview };
      },
      component: ({ loaderData }) => h('main', {}, String(loaderData.preview)),
    }], render: async (page, ctx) => {
      assert.equal(calls, 0, 'the renderer decides when to read its snapshot');
      ctx.query.preview = true;
      return renderDocument(page, ctx);
    } });
    const data = JSON.parse(await readFile(join(outDir, 'prepared-context/__what_data.json'), 'utf8'));
    assert.equal(calls, 1);
    assert.deepEqual(data.loaderData, { preview: true });
  });

  it('loads navigation data once even when a custom renderer does not read it', async () => {
    let calls = 0;
    await exportStatic({ outDir, render: () => '<main>custom</main>', routes: [{
      path: '/custom-no-read', page: { mode: 'static' },
      loader: () => { calls++; return undefined; },
    }] });
    assert.equal(calls, 1);
    const data = JSON.parse(await readFile(join(outDir, 'custom-no-read/__what_data.json'), 'utf8'));
    assert.deepEqual(data, {});
  });

  it('renders a static route to index.html', async () => {
    const routes = [{ path: '/', component: () => h('main', {}, 'home'), page: { mode: 'static' } }];
    const { pages } = await exportStatic({ routes, outDir });
    assert.deepEqual(pages, ['/']);
    const html = await readFile(join(outDir, 'index.html'), 'utf8');
    assert.match(html, /<main data-hk="0">home<\/main>/);
    assert.match(html, /<!DOCTYPE html>/i);
  });

  it('expands a dynamic route via getStaticPaths', async () => {
    const routes = [{
      path: '/blog/:slug',
      component: ({ loaderData }) => h('article', {}, loaderData.title),
      loader: ({ params }) => ({ title: `Post ${params.slug}` }),
      getStaticPaths: async () => ({ paths: [{ params: { slug: 'a' } }, { params: { slug: 'b' } }], fallback: false }),
      page: { mode: 'static', revalidate: 60 },
    }];
    const { pages } = await exportStatic({ routes, outDir });
    assert.deepEqual(pages.sort(), ['/blog/a', '/blog/b']);
    const html = await readFile(join(outDir, 'blog/a/index.html'), 'utf8');
    assert.match(html, /Post a/);
    const data = JSON.parse(await readFile(join(outDir, 'blog/a/__what_data.json'), 'utf8'));
    assert.deepEqual(data.loaderData, { title: 'Post a' });
  });

  it('refuses a getStaticPaths param that escapes outDir', async () => {
    const escaped = join(outDir, '..', 'whatexport-escaped');
    const routes = [{
      path: '/blog/:slug',
      component: () => h('article', {}, 'x'),
      getStaticPaths: async () => ({ paths: [{ params: { slug: '../../whatexport-escaped' } }] }),
      page: { mode: 'static' },
    }];
    await assert.rejects(() => exportStatic({ routes, outDir }), /outside outDir/);
    await assert.rejects(() => readFile(join(escaped, 'index.html'), 'utf8'), { code: 'ENOENT' });
  });

  it('renders each page at its own URL: a Router in it shows that page, and the loader gets the request', async () => {
    const { Router } = await import('what-router');
    const appRoutes = [
      { path: '/', component: () => h('p', {}, 'home') },
      { path: '/guide/:topic', component: ({ params }) => h('h1', {}, `guide ${params.topic}`) },
    ];
    const urls = [];
    const routes = [{
      path: '/guide/:topic',
      page: { mode: 'static' },
      getStaticPaths: async () => ({ paths: [{ params: { topic: 'intro' } }] }),
      loader: ({ request }) => { urls.push(request.url); return {}; },
      component: () => h(Router, { routes: appRoutes }),
    }];
    await exportStatic({ routes, outDir });
    const html = await readFile(join(outDir, 'guide/intro/index.html'), 'utf8');
    assert.match(html, /<h1[^>]*>guide intro<\/h1>/);
    assert.doesNotMatch(html, />home</);
    assert.deepEqual([...new Set(urls)], ['http://localhost/guide/intro/']);
  });

  it('renders each page below `basePath`, where a Router below that base shows it and links below it', async () => {
    const { Router, Link, setBase } = await import('what-router');
    setBase('/app/');
    try {
      const appRoutes = [
        { path: '/', component: () => h('p', {}, 'home') },
        { path: '/about', component: () => h('h1', {}, 'about') },
        { path: '/old', middleware: [() => '/about'], component: () => h('p', {}, 'old') },
      ];
      const App = () => h('div', {}, h(Link, { href: '/' }, 'contents'), h(Router, { routes: appRoutes, fallback: () => h('p', {}, 'not found') }));
      const urls = [];
      const routes = ['/about', '/old'].map((path) => ({ path, page: { mode: 'static' }, loader: ({ request }) => { urls.push(request.url); return {}; }, component: App }));
      const { pages, redirects } = await exportStatic({ routes, outDir, basePath: '/app/' });
      assert.deepEqual(pages, ['/about']);
      const html = await readFile(join(outDir, 'about/index.html'), 'utf8');
      assert.match(html, /<h1[^>]*>about<\/h1>/);
      assert.match(html, /<a [^>]*href="\/app\/"[^>]*>contents/);
      assert.doesNotMatch(html, /not found/);
      assert.deepEqual(redirects.map((r) => [r.path, r.location]), [['/old', '/app/about']]);
      assert.deepEqual([...new Set(urls)], ['http://localhost/app/about/', 'http://localhost/app/old/']);
    } finally {
      setBase('');
    }
  });

  it('skips server-mode and dynamic-without-getStaticPaths routes', async () => {
    const routes = [
      { path: '/srv', component: () => h('main', {}, 'x'), page: { mode: 'server' } },
      { path: '/d/:id', component: () => h('main', {}, 'x'), page: { mode: 'static' } },
    ];
    const { pages } = await exportStatic({ routes, outDir });
    assert.deepEqual(pages, []);
  });

  it('supports route-aware documentOptions function and per-page documentOptions overrides', async () => {
    const seenContexts = [];
    const routes = [
      {
        path: '/per-route-home',
        mode: 'static',
        component: () => h('main', {}, 'home'),
        page: {
          mode: 'static',
          documentOptions: {
            bodyAttrs: { 'data-section': 'marketing' },
          },
        },
      },
      {
        path: '/per-route-docs/:topic',
        mode: 'static',
        getStaticPaths: async () => ({ paths: [{ params: { topic: 'islands' } }] }),
        component: ({ params }) => h('main', {}, `topic:${params?.topic || 'doc'}`),
        documentOptions: ({ params }) => ({
          lang: 'de',
          bodyAttrs: { 'data-topic': params.topic },
        }),
      },
    ];

    const { pages } = await exportStatic({
      routes,
      outDir,
      documentOptions: async (ctx) => {
        seenContexts.push({ path: ctx.path, routePath: ctx.route.path, params: ctx.params, hasDefault: typeof ctx.pageModule.default === 'function' });
        if (ctx.path === '/per-route-home') {
          return {
            lang: 'en',
            htmlAttrs: { 'data-theme': 'light' },
            bodyClass: 'page-home',
            bodyAttrs: { 'data-layout': 'full' },
          };
        }
        return {
          lang: 'en',
          htmlAttrs: { 'data-theme': 'dark', dir: 'ltr' },
          bodyClass: 'page-docs',
          bodyAttrs: { 'data-layout': 'sidebar' },
        };
      },
    });

    assert.deepEqual(pages.sort(), ['/per-route-docs/islands', '/per-route-home']);
    assert.deepEqual(seenContexts, [
      { path: '/per-route-home', routePath: '/per-route-home', params: {}, hasDefault: true },
      { path: '/per-route-docs/islands', routePath: '/per-route-docs/:topic', params: { topic: 'islands' }, hasDefault: true },
    ]);

    const homeHtml = await readFile(join(outDir, 'per-route-home/index.html'), 'utf8');
    assert.match(homeHtml, /<html lang="en" data-theme="light">/);
    assert.match(homeHtml, /<body class="page-home" data-layout="full" data-section="marketing">/);

    const docsHtml = await readFile(join(outDir, 'per-route-docs/islands/index.html'), 'utf8');
    assert.match(docsHtml, /<html lang="de" data-theme="dark" dir="ltr">/);
    assert.match(docsHtml, /<body class="page-docs" data-layout="sidebar" data-topic="islands">/);
  });

  it('exposes path and route on reqCtx for custom render hooks', async () => {
    const inspected = [];
    const routes = [
      { path: '/custom-ctx/:id', mode: 'static', getStaticPaths: async () => ({ paths: [{ params: { id: '42' } }] }), component: () => h('main', {}, 'ok') },
    ];
    await exportStatic({
      routes,
      outDir,
      render: async (pageModule, reqCtx) => {
        inspected.push({ path: reqCtx.path, routePath: reqCtx.route.path, params: reqCtx.params, hasRequest: reqCtx.request instanceof Request });
        return renderDocument(pageModule, reqCtx, { bodyClass: `page-${reqCtx.params.id}` });
      },
    });
    assert.deepEqual(inspected, [
      { path: '/custom-ctx/42', routePath: '/custom-ctx/:id', params: { id: '42' }, hasRequest: true },
    ]);
    const html = await readFile(join(outDir, 'custom-ctx/42/index.html'), 'utf8');
    assert.match(html, /<body class="page-42">/);
  });
});
