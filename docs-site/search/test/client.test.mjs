// The Headband half of docs/search.js, run in Node: the script exposes it when
// there is no document.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const SRC = readFileSync(new URL('../../docs/search.js', import.meta.url), 'utf8');

function load() {
  const sandbox = { setTimeout, clearTimeout, Promise, AbortController, JSON, Math, Date, Object, String };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(SRC, sandbox);
  return sandbox.__whatDocsSearch;
}

const PRE = '\uE000';
const POST = '\uE001';
const CONFIG = {
  key: 'hb_src_live_test',
  host: 'https://api.headband.dev/',
  index: 'what-docs',
  pages: { '/docs/learn/signals': ['Signals', 'Learn'], '/docs/reference/batch': ['batch()', 'Reference'] },
};

function answer(status, body, headers = {}) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, headers: { get: (k) => headers[k.toLowerCase()] ?? null } };
}

test('the unbuilt script has no config, and the Headband half is off without a key', () => {
  const lib = load();
  assert.equal(lib.config, null);
  assert.equal(lib.createHeadband(null).enabled, false);
  assert.equal(lib.createHeadband({ ...CONFIG, key: '' }).enabled, false);
  assert.equal(lib.createHeadband({ ...CONFIG, key: 'hb_adm_live_x' }).enabled, false);
  assert.equal(lib.createHeadband({ ...CONFIG, host: 'javascript:alert(1)' }, { fetch: async () => {} }).enabled, false);
  assert.equal(lib.createHeadband(CONFIG, { fetch: async () => {} }).enabled, true);
});

test('results keep only pages the build wrote and plain anchors, and escape everything', () => {
  const hb = load().createHeadband(CONFIG, { fetch: async () => {} });
  const out = hb.results([
    { page: '/docs/learn/signals', anchor: 'reading-signals', title: 'Reading', _formatted: { title: `${PRE}Read${POST}ing <b>`, body: `call ${PRE}it${POST} & go` } },
    { page: '/docs/learn/signals', anchor: 'reading-signals', title: 'Duplicate' },
    { page: '/docs/learn/signals', anchor: '', title: 'Signals' },
    { page: '/docs/reference/batch', anchor: 'x" onmouseover="alert(1)', title: 'Bad anchor' },
    { page: 'https://evil.example/', anchor: '', title: 'Unknown page' },
    { page: '/docs/reference/batch', anchor: 'no-title' },
    { page: '__proto__', anchor: '', title: 'Proto' },
    null,
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(out[0])), {
    href: '/docs/learn/signals#reading-signals',
    titleHtml: '<mark>Read</mark>ing &lt;b&gt;',
    label: 'Signals',
    snippetHtml: 'call <mark>it</mark> &amp; go',
  });
  assert.deepEqual(JSON.parse(JSON.stringify(out[1])), { href: '/docs/learn/signals', titleHtml: 'Signals', label: 'Learn', snippetHtml: '' });
});

test('search sends one request to /v1/search with the search key and the index', async () => {
  const calls = [];
  const hb = load().createHeadband(CONFIG, {
    fetch: async (url, init) => {
      calls.push({ url, init });
      return answer(200, { hits: [{ page: '/docs/learn/signals', anchor: '', title: 'Signals' }] });
    },
  });
  const a = await hb.search('  signl ');
  assert.equal(a.query, 'signl');
  assert.equal(a.results.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.headband.dev/v1/search');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer hb_src_live_test');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.index, 'what-docs');
  assert.equal(body.q, 'signl');
  assert.equal(body.highlightPreTag, PRE);
  assert.equal(body.highlightPostTag, POST);
});

test('zero usable hits, an error and an unreadable answer all say why, and never reject', async () => {
  const make = (fn) => load().createHeadband(CONFIG, { fetch: fn, sleep: async () => {} });
  assert.equal((await make(async () => answer(200, { hits: [] })).search('zz')).reason, 'no-hits');
  assert.equal((await make(async () => answer(200, { hits: [{ page: '/nope', title: 'x' }] })).search('zz')).reason, 'no-hits');
  assert.equal((await make(async () => answer(200, { nope: true })).search('zz')).reason, 'failed');
  assert.equal((await make(async () => answer(401, {})).search('zz')).reason, 'failed');
  assert.equal((await make(async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad'); } })).search('zz')).reason, 'failed');
  assert.equal((await make(async () => answer(200, {})).search('   ')).reason, 'empty-query');
});

test('a network error or a 503 is retried once, a 500 or a long Retry-After is not', async () => {
  const count = async (respond) => {
    let n = 0;
    const hb = load().createHeadband(CONFIG, { fetch: async () => { n++; return respond(n); }, sleep: async () => {}, now: () => n * 5000 });
    const a = await hb.search('signals');
    return { n, a };
  };
  let r = await count(() => { throw new TypeError('Failed to fetch'); });
  assert.equal(r.n, 2);
  assert.equal(r.a.reason, 'failed');
  r = await count((n) => (n === 1 ? answer(503, {}) : answer(200, { hits: [{ page: '/docs/learn/signals', anchor: '', title: 'S' }] })));
  assert.equal(r.n, 2);
  assert.equal(r.a.results.length, 1);
  r = await count(() => answer(500, {}));
  assert.equal(r.n, 1);
  r = await count(() => answer(503, {}, { 'retry-after': '30' }));
  assert.equal(r.n, 1);
});

test('warm asks once per window, and never throws', async () => {
  const calls = [];
  let t = 0;
  const hb = load().createHeadband(CONFIG, {
    fetch: async (url, init) => { calls.push(`${init.method} ${url}`); throw new Error('offline'); },
    now: () => t,
  });
  hb.warm();
  hb.warm();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, ['POST https://api.headband.dev/v1/warm', 'OPTIONS https://api.headband.dev/v1/search']);
  t = 20_000;
  hb.warm();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.length, 4);
});

test('resolveSearchScope isolates archived versions from latest Headband and /search-index.json', () => {
  const { resolveSearchScope } = load();
  const docWith = (metas) => ({
    querySelector: (sel) => {
      const m = sel.match(/meta\[name="([^"]+)"\]/);
      return m && metas[m[1]] ? { getAttribute: () => metas[m[1]] } : null;
    },
  });

  const latest = JSON.parse(JSON.stringify(resolveSearchScope(
    docWith({ 'what-search-index': '/search-index.json', 'what-docs-version': '0.15', 'what-docs-status': 'latest' }),
    { pathname: '/docs/learn/signals' },
  )));
  assert.deepEqual(latest, { indexUrl: '/search-index.json', version: '0.15', status: 'latest', useHeadband: true });

  const archived = JSON.parse(JSON.stringify(resolveSearchScope(
    docWith({ 'what-search-index': '/v/0.14/search-index.json', 'what-docs-version': '0.14', 'what-docs-status': 'archived' }),
    { pathname: '/v/0.14/learn/signals' },
  )));
  assert.deepEqual(archived, { indexUrl: '/v/0.14/search-index.json', version: '0.14', status: 'archived', useHeadband: false });

  const pathFallback = JSON.parse(JSON.stringify(resolveSearchScope(docWith({}), { pathname: '/v/0.14/reference/signal' })));
  assert.deepEqual(pathFallback, { indexUrl: '/v/0.14/search-index.json', version: '0.14', status: '', useHeadband: false });
});
