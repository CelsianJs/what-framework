// The Vura Function runs as one Cloudflare Worker. Vura uploads
// dist/functions/_/index.js to its Workers for Platforms namespace with
// nodejs_compat on, so this builds a small server-rendered What app with
// buildVuraOutput and runs the bundle in workerd, the Workers runtime, set up
// the way the platform uploads it (test-utils/workerd.js).
//
// What it guards, beyond "the bundle loads and renders":
//   - a stale ISR page regenerates after its response is sent. A Worker stops
//     a request's work when the response goes out; before the adapter handed
//     ctx.waitUntil to the cache engine, the refresh died there ("This promise
//     was created by a request that has since ended") and the page never
//     refreshed, and a later visit was answered 500.
//   - dependencies resolve the way buildVuraOutput documents: the first key
//     of a package's exports that matches `workerd`, `worker`, `node` or
//     `module` (esbuild goes by the package's order, not the list's), and
//     `cloudflare:` modules stay external.
//   - a CommonJS dependency's require() of a Node builtin works in an ESM
//     Worker, with a literal name (made an import) and a computed one (the
//     createRequire banner).
//   - an ISR page's loader sees request.__env and request.__ctx, as an
//     uncached page's does.
//   - POST /__what_revalidate works inside the Worker with the secret, is
//     refused without it, and is not mounted when the app has no secret.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { buildVuraOutput } from '../src/adapter/vura.js';
import { startWorkerd } from '../../../test-utils/workerd.js';

const repoRoot = resolve(import.meta.dirname, '../../..');
const SECRET = 'vura-test-revalidate-secret';
const EDGE = { 'x-forwarded-host': 'demo.vura.app', 'x-forwarded-proto': 'https' };

const LINKS = {
  'packages/core': 'what-core',
  'packages/router': 'what-router',
  'packages/server': 'what-server',
  'packages/cache': 'what-isr',
  'node_modules/esbuild': 'esbuild',
};

// The app: a server-rendered page, an ISR page that takes a moment to render
// (its loader waits on a timer, as one waiting on a database does), an
// action, and the revalidate webhook when the environment holds a secret.
const FUNCTION = `
import { h } from 'what-core';
import { action, createVuraHandler } from 'what-server';
import { createCacheEngine, createMemoryStore, createRevalidateWebhook } from 'what-isr';
import { runtime } from 'fake-runtime';
import { runtime as nodeFirst } from 'fake-node-first';
import { flavor } from 'fake-module';
import shortHash from 'fake-cjs';
import joinComputed from 'fake-computed';

let renders = 0;
const Home = ({ loaderData }) => h('main', { id: 'home' }, loaderData.text);
const Isr = ({ loaderData }) => h('p', { id: 'isr' }, loaderData.text);
const routes = [
  {
    path: '/',
    component: Home,
    page: { mode: 'server' },
    loader: ({ request }) => ({
      text: [runtime, shortHash('what'), request.__env && request.__env.GREETING, process.env.GREETING].join(' '),
    }),
  },
  {
    path: '/isr',
    component: Isr,
    page: { mode: 'static', revalidate: 1 },
    loader: async () => {
      await new Promise((done) => setTimeout(done, 50));
      renders += 1;
      return { text: 'render ' + renders };
    },
  },
  {
    path: '/isr-env',
    component: ({ loaderData }) => h('p', { id: 'isr-env' }, loaderData.text),
    page: { mode: 'static', revalidate: 60 },
    loader: ({ request }) => ({
      text: [request.__env && request.__env.GREETING, typeof (request.__ctx && request.__ctx.waitUntil)].join(' '),
    }),
  },
  {
    path: '/deps',
    component: ({ loaderData }) => h('p', { id: 'deps' }, loaderData.text),
    page: { mode: 'server' },
    loader: () => ({ text: [nodeFirst, flavor, joinComputed('a', 'b')].join(' ') }),
  },
];

action(async (data) => ({ echoed: data }), { id: 'echo' });

const cache = createCacheEngine({ store: createMemoryStore() });
const secret = process.env.WHAT_REVALIDATE_SECRET;
export default createVuraHandler({
  routes,
  cache,
  ...(secret ? { revalidateWebhook: createRevalidateWebhook(cache, { secret }) } : {}),
});
`;

async function makeProject() {
  const root = await mkdtemp(join(tmpdir(), 'what-vura-workerd-'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'vura-worker-app', type: 'module' }));
  await writeFile(join(root, 'function.js'), FUNCTION);
  const modules = join(root, 'node_modules');
  await mkdir(modules, { recursive: true });
  for (const [dir, name] of Object.entries(LINKS)) {
    await symlink(join(repoRoot, dir), join(modules, name), 'dir');
  }
  // A dependency with a Workers build beside its Node build, the way database
  // drivers ship one. The Workers build imports a cloudflare: module.
  await mkdir(join(modules, 'fake-runtime'));
  await writeFile(join(modules, 'fake-runtime', 'package.json'), JSON.stringify({
    name: 'fake-runtime',
    type: 'module',
    exports: { '.': { workerd: './workerd.js', node: './node.js', default: './node.js' } },
  }));
  await writeFile(join(modules, 'fake-runtime', 'workerd.js'), "import { WorkerEntrypoint } from 'cloudflare:workers';\nexport const runtime = typeof WorkerEntrypoint === 'function' ? 'workerd-build' : 'broken';\n");
  await writeFile(join(modules, 'fake-runtime', 'node.js'), "export const runtime = 'node-build';\n");
  // The same builds listed the other way round: esbuild takes the package's
  // first matching key, so this one resolves to its Node build.
  await mkdir(join(modules, 'fake-node-first'));
  await writeFile(join(modules, 'fake-node-first', 'package.json'), JSON.stringify({
    name: 'fake-node-first',
    type: 'module',
    exports: { '.': { node: './node.js', workerd: './workerd.js', default: './node.js' } },
  }));
  await writeFile(join(modules, 'fake-node-first', 'workerd.js'), "export const runtime = 'node-first:workerd-build';\n");
  await writeFile(join(modules, 'fake-node-first', 'node.js'), "export const runtime = 'node-first:node-build';\n");
  // A bundler (`module`) entry before its `import` one: the bundle keeps
  // esbuild's own `module` condition, as before buildVuraOutput set any.
  await mkdir(join(modules, 'fake-module'));
  await writeFile(join(modules, 'fake-module', 'package.json'), JSON.stringify({
    name: 'fake-module',
    type: 'module',
    exports: { '.': { module: './module.js', import: './import.js' } },
  }));
  await writeFile(join(modules, 'fake-module', 'module.js'), "export const flavor = 'module-entry';\n");
  await writeFile(join(modules, 'fake-module', 'import.js'), "export const flavor = 'import-entry';\n");
  // A CommonJS dependency that requires a builtin by a computed name, which
  // no bundler can turn into an import.
  await mkdir(join(modules, 'fake-computed'));
  await writeFile(join(modules, 'fake-computed', 'package.json'), JSON.stringify({ name: 'fake-computed', main: 'index.js' }));
  await writeFile(join(modules, 'fake-computed', 'index.js'), "const name = ['pa', 'th'].join('');\nmodule.exports = (a, b) => require(name).join(a, b);\n");
  // A CommonJS dependency that requires a Node builtin, bare.
  await mkdir(join(modules, 'fake-cjs'));
  await writeFile(join(modules, 'fake-cjs', 'package.json'), JSON.stringify({ name: 'fake-cjs', main: 'index.js' }));
  await writeFile(join(modules, 'fake-cjs', 'index.js'), "const { createHash } = require('crypto');\nmodule.exports = (s) => createHash('sha256').update(s).digest('hex').slice(0, 8);\n");
  return root;
}

const textOf = (html, id) => (new RegExp(`id="${id}"[^>]*>([^<]*)<`).exec(html) || [])[1];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

describe('buildVuraOutput: the Function runs as a Cloudflare Worker (workerd)', () => {
  let root;
  let worker;
  const get = (path, service = 'app', headers = {}) => fetch(worker.url(service) + path, { headers: { ...EDGE, ...headers } });
  const isr = async () => {
    const res = await get('/isr');
    return { status: res.status, cache: res.headers.get('x-what-cache'), text: textOf(await res.text(), 'isr') };
  };

  before(async () => {
    root = await makeProject();
    await buildVuraOutput({ projectRoot: root, entry: 'function.js' });
    worker = await startWorkerd(join(root, 'dist', 'functions', '_'), {
      app: { env: { GREETING: 'from-env', WHAT_REVALIDATE_SECRET: SECRET } },
      nosecret: { env: { GREETING: 'from-env' } },
    });
  });
  after(async () => {
    await worker?.stop();
    await rm(root, { recursive: true, force: true });
  });

  it('serves the server-rendered page, with env on request.__env and process.env', async () => {
    const res = await get('/');
    const html = await res.text();
    assert.equal(res.status, 200, `${html}\n${worker.logs()}`);
    assert.match(html, /^<!DOCTYPE html>/i);
    const hash = createHash('sha256').update('what').digest('hex').slice(0, 8);
    assert.equal(textOf(html, 'home'), `workerd-build ${hash} from-env from-env`);
    assert.match(res.headers.get('set-cookie') || '', /what-csrf=[^;]+;.*Secure/, 'the public https origin, from the edge headers');
  });

  it('bundles a dependency\'s Workers build, with its cloudflare: import left to the runtime', async () => {
    const bundle = await readFile(join(root, 'dist', 'functions', '_', 'index.js'), 'utf8');
    // assert.ok, not assert.match: a failure should not print the bundle.
    assert.ok(/from ["']cloudflare:workers["']/.test(bundle), 'cloudflare:workers is imported, not bundled');
    assert.ok(!bundle.includes("'node-build'") && !bundle.includes('"node-build"'), 'fake-runtime lists workerd first: its Node build is not bundled');
  });

  it('resolves exports by the package\'s key order, keeps `module`, and runs a computed require()', async () => {
    const res = await get('/deps');
    const html = await res.text();
    assert.equal(res.status, 200, `${html}\n${worker.logs()}`);
    assert.equal(textOf(html, 'deps'), 'node-first:node-build module-entry a/b');
  });

  it('gives an ISR page\'s loader request.__env and request.__ctx', async () => {
    const res = await get('/isr-env');
    const html = await res.text();
    assert.equal(res.status, 200, `${html}\n${worker.logs()}`);
    assert.equal(res.headers.get('x-what-cache'), 'MISS');
    assert.equal(textOf(html, 'isr-env'), 'from-env function');
  });

  it('regenerates a stale ISR page after the response is sent (ctx.waitUntil)', async () => {
    assert.deepEqual(await isr(), { status: 200, cache: 'MISS', text: 'render 1' });
    await sleep(1100);
    assert.deepEqual(await isr(), { status: 200, cache: 'STALE', text: 'render 1' }, 'stale is served at once');
    // The refresh ran under the stale request's waitUntil: the next visit
    // reads it. Poll briefly rather than guess how long the render takes.
    let next;
    for (let i = 0; i < 20; i++) {
      await sleep(100);
      next = await isr();
      if (next.text !== 'render 1') break;
    }
    assert.deepEqual(next, { status: 200, cache: 'HIT', text: 'render 2' }, worker.logs());
    assert.doesNotMatch(worker.logs(), /background regenerate failed|request that has since ended/);
  });

  it('runs a server action, CSRF included', async () => {
    const page = await get('/');
    const token = decodeURIComponent((/what-csrf=([^;]+)/.exec(page.headers.get('set-cookie') || '') || [])[1] || '');
    assert.ok(token);
    const res = await fetch(worker.url('app') + '/__what_action', {
      method: 'POST',
      headers: {
        ...EDGE,
        'content-type': 'application/json',
        'x-what-action': 'echo',
        'x-csrf-token': token,
        cookie: `what-csrf=${encodeURIComponent(token)}`,
      },
      body: JSON.stringify({ args: [{ n: 1 }] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { echoed: { n: 1 } });
  });

  it('revalidates over POST /__what_revalidate with the secret, and refuses it without', async () => {
    const before = await isr();
    assert.equal(before.cache, 'HIT');
    const post = (headers) => fetch(worker.url('app') + '/__what_revalidate', {
      method: 'POST',
      headers: { ...EDGE, 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ paths: ['/isr'] }),
    });
    assert.equal((await post({})).status, 401, 'no secret');
    assert.equal((await post({ 'x-what-revalidate-secret': 'wrong' })).status, 401, 'wrong secret');
    assert.equal((await isr()).text, before.text, 'a refused call purges nothing');

    const ok = await post({ 'x-what-revalidate-secret': SECRET });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { revalidated: true, paths: ['/isr'], tags: [] });
    const after = await isr();
    assert.equal(after.cache, 'MISS', 'the purged page renders again');
    assert.notEqual(after.text, before.text);
  });

  it('does not mount the webhook when the app has no secret', async () => {
    const res = await fetch(worker.url('nosecret') + '/__what_revalidate', {
      method: 'POST',
      headers: { ...EDGE, 'content-type': 'application/json', 'x-what-revalidate-secret': SECRET },
      body: JSON.stringify({ paths: ['/isr'] }),
    });
    assert.equal(res.status, 404);
  });

  it('logs no uncaught exception', () => {
    assert.doesNotMatch(worker.logs(), /uncaught exception|Uncaught/i, worker.logs());
  });
});
